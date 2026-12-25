'use strict';
// End-to-end test (Linux, root): two real copies of the app, or the app and a browser, in two
// separate networks joined by a pretend Wi-Fi, a pretend Thunderbolt cable, or both.
const { execSync, spawn } = require('child_process');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const sh = (cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const quiet = (cmd) => { try { return sh(cmd); } catch { return ''; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-os-e2e-'));
const shots = process.env.SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
const children = [];
const SIZE = process.env.SIZE || '1920x1200';

// The checks are split into lanes that share nothing, so they can run side by side.
const LANES = ['picture', 'cable', 'buttons', 'blocked', 'sound', 'screens', 'browser'];
const lane = process.argv[2];
if (!lane) {
  const runs = LANES.map((name) => new Promise((resolve) => {
    const child = spawn(process.execPath, [__filename, name], { stdio: ['ignore', 'pipe', process.env.VERBOSE ? 'inherit' : 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('exit', (code) => { console.log(`--- ${name}\n${out.trimEnd()}`); resolve(code); });
  }));
  Promise.all(runs).then((codes) => {
    const ok = codes.every((c) => c === 0);
    console.log(ok ? '\nAll end-to-end checks passed.' : '\nSome end-to-end checks FAILED.');
    process.exit(ok ? 0 : 1);
  });
  return;
}
const n = LANES.indexOf(lane);
// 'cable' has no Wi-Fi at all, 'picture' has both, and the rest have only Wi-Fi.
const [START, USED] = { cable: ['cable', 'cable'], picture: ['both', 'cable'] }[lane] || ['wifi', 'wifi'];
const [MAC_IP, REAL] = USED === 'cable' ? ['169.254.10.1', 'thunderbolt0'] : ['192.168.50.1', 'wlan0'];
const [MAC, PC] = [`mac${n}`, `pc${n}`];
const [MAC_SCREEN, PC_SCREEN] = [`:${91 + n * 2}`, `:${92 + n * 2}`];

function network() {
  for (const ns of [MAC, PC]) { quiet(`ip netns del ${ns}`); sh(`ip netns add ${ns}`); sh(`ip netns exec ${ns} ip link set lo up`); }
  const cable = (name, macIp, pcIp) => {
    sh(`ip link add ${name}a${n} type veth peer name ${name}b${n}`);
    const real = name === 'tb' ? 'thunderbolt0' : 'wlan0';
    sh(`ip link set ${name}a${n} netns ${MAC} name ${real} && ip link set ${name}b${n} netns ${PC} name ${real}`);
    sh(`ip netns exec ${MAC} ip addr add ${macIp} brd + dev ${real} && ip netns exec ${MAC} ip link set ${real} up`);
    sh(`ip netns exec ${PC} ip addr add ${pcIp} brd + dev ${real} && ip netns exec ${PC} ip link set ${real} up`);
  };
  cable('tb', '169.254.10.1/16', '169.254.77.2/16');
  cable('wl', '192.168.50.1/24', '192.168.50.2/24');
  sh(`ip netns exec ${MAC} ip route add default via 192.168.50.2`);
  sh(`ip netns exec ${PC} ip route add default via 192.168.50.1`);
  // Like Windows Firewall: the PC accepts only answers to what it sent first.
  sh(`ip netns exec ${PC} iptables -A INPUT -i lo -j ACCEPT`);
  sh(`ip netns exec ${PC} iptables -A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`);
  if (lane !== 'blocked') sh(`ip netns exec ${PC} iptables -A INPUT -p udp --sport 47810 -j ACCEPT`);
  sh(`ip netns exec ${PC} iptables -P INPUT DROP`);
}
const wifiBytes = () => Number(sh(`ip netns exec ${MAC} cat /sys/class/net/wlan0/statistics/tx_bytes`)) + Number(sh(`ip netns exec ${PC} cat /sys/class/net/wlan0/statistics/tx_bytes`));
const cableBytes = () => Number(sh(`ip netns exec ${MAC} cat /sys/class/net/thunderbolt0/statistics/tx_bytes`));
const plug = (name, up) => { for (const ns of [MAC, PC]) sh(`ip netns exec ${ns} ip link set ${name} ${up ? 'up' : 'down'}`); };
const connect = (up) => {
  if (START !== 'wifi') plug('thunderbolt0', up);
  if (START !== 'cable') plug('wlan0', up);
};

function start(cmd, args, env) {
  const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', cmd === 'Xvfb' ? 'ignore' : 'inherit'] });
  children.push(child);
  return child;
}

async function screen(display, size) {
  start('Xvfb', [display, '-screen', '0', `${size}x24`, '-nolisten', 'tcp', '-noreset']);
  for (let i = 0; i < 50; i++) { await sleep(100); if (quiet(`DISPLAY=${display} xset q`)) return; }
  throw new Error('no display');
}

// A private sound server for the pretend Mac that plays a steady 880 Hz tone.
async function soundServer() {
  const dir = path.join(work, 'pulse');
  fs.mkdirSync(dir);
  const socket = path.join(dir, 'native');
  start('pulseaudio', ['-n', '--exit-idle-time=-1', '--use-pid-file=no', '--disallow-exit',
    '--load=module-null-sink sink_name=speakers', '--load=module-sine sink=speakers frequency=880', `--load=module-native-protocol-unix auth-anonymous=1 socket=${socket}`],
  { PULSE_RUNTIME_PATH: dir, HOME: dir });
  const env = { PULSE_SERVER: `unix:${socket}`, EXTRA_ARGS: '--enable-features=PulseaudioLoopbackForScreenShare' };
  for (let i = 0; i < 40; i++) { await sleep(100); if (quiet(`PULSE_SERVER=${env.PULSE_SERVER} pactl info`)) return env; }
  throw new Error('no sound server');
}

async function open(ns, role, display, env = {}, address = '') {
  const child = start('ip', ['netns', 'exec', ns, process.execPath, path.join(__dirname, 'agent.js'), role, path.join(work, ns + role), address], { DISPLAY: display, ...env });
  const lines = readline.createInterface({ input: child.stdout });
  const waiting = new Map();
  let id = 0;
  await new Promise((resolve, reject) => {
    child.on('exit', () => reject(new Error(`${role} app did not start`)));
    lines.on('line', (line) => {
      const m = JSON.parse(line);
      if (m.ready) return resolve();
      const { resolve: ok, reject: no } = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) no(new Error(`${role}: ${m.error}`)); else ok(m.value);
    });
  });
  const call = (op, arg) => new Promise((resolve, reject) => {
    waiting.set(++id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, op, arg }) + '\n');
  });
  const self = {
    eval: (js) => call('eval', js), click: async (sel) => {
      // Move the mouse first, as a person would: the viewer hides its buttons when idle.
      if (/^#(stats-toggle|full|mute|disconnect|leave)$/.test(sel)) await call('move');
      return call('click', sel);
    },
    pixel: () => call('pixel'), fill: (sel, text) => call('fill', [sel, text]), quit: () => call('quit'), reload: () => call('reload'), slowReplies: () => call('slow-replies'),
    shot: async (name) => { if (shots) await call('shot', path.join(shots, `${lane}-${name}.png`)); },
    title: () => call('eval', "document.getElementById('title').textContent"),
    until: async (js, what, ms = 20000) => {
      const end = Date.now() + ms;
      for (;;) {
        const v = await call('eval', js);
        if (v) return v;
        if (Date.now() > end) throw new Error(`${role}: timed out waiting for ${what}; title is "${await self.title()}"`);
        await sleep(50);
      }
    },
    untilTitle: (text, ms) => self.until(`document.getElementById('title').textContent.includes(${JSON.stringify(text)})`, `"${text}"`, ms),
  };
  return self;
}

const PIXEL = `(() => { const v = document.getElementById('video'); if (!v.videoWidth) return null;
  const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
  const x = c.getContext('2d'); x.drawImage(v, 0, 0); return [...x.getImageData(12, 12, 1, 1).data].slice(0, 3); })()`;
const paint = (hex) => sh(`DISPLAY=${MAC_SCREEN} xsetroot -solid '${hex}'`);
const near = (a, b) => !!a && a.every((v, i) => Math.abs(v - b[i]) < 24);
async function seesColour(pc, rgb, ms = 5000) {
  const began = Date.now();
  for (;;) {
    if (near(await pc.eval(PIXEL), rgb)) return Date.now() - began;
    if (Date.now() - began > ms) throw new Error(`PC never showed ${rgb}; got ${await pc.eval(PIXEL)}`);
  }
}
const PICTURE = "!document.getElementById('viewer').hidden && document.getElementById('video').videoWidth > 0";

const PICTURES = "!document.getElementById('viewer').hidden && document.getElementById('pictures').naturalWidth > 0";
async function seesBasic(pc, hex, rgb) {
  // The pictures come from another address, which a page may show but not read, so look at the display itself.
  paint(hex);
  const end = Date.now() + 6000;
  let got;
  while (Date.now() < end) {
    await sleep(150);
    got = await pc.pixel();
    if (near(got, rgb)) return;
  }
  throw new Error(`basic mode never showed ${rgb}; got ${got}`);
}

/** The PC uses nothing but a browser. */
async function browserLane(step, mac, apps) {
  const url = `http://${MAC_IP}:8090`;
  let pc;
  await step('the Mac shows the address to type', async () => {
    await mac.untilTitle('Ready to share');
    assert.equal(await mac.until("document.getElementById('web-address').textContent", 'an address'), `${MAC_IP}:8090`);
    await mac.shot('mac-1-address');
  });
  await step('the page opens in a plain browser', async () => {
    pc = apps.pc = await open(PC, 'browser', PC_SCREEN, {}, url);
    await pc.untilTitle('View the MacBook');
    await pc.shot('pc-1-page');
  });
  const ask = async (button = '#go') => { await pc.click(button); await mac.untilTitle('Share your screen with'); };
  await step('asking shows the same code on both', async () => {
    await ask();
    await pc.untilTitle('Waiting for');
    const code = await mac.eval("document.querySelector('#code b').textContent");
    assert.match(code, /^\d{4}$/);
    assert.equal(await pc.eval("document.querySelector('#code b').textContent"), code);
    await mac.shot('mac-2-code'); await pc.shot('pc-2-code');
    return mac.title();
  });
  await step('the picture appears and follows the Mac', async () => {
    await mac.click('[data-call=accept]');
    await pc.until(PICTURE, 'a picture');
    await seesColour(pc, [42, 157, 143]);
    paint('#e63946');
    const ms = await seesColour(pc, [230, 57, 70]);
    await pc.shot('pc-3-viewing');
    return `${ms} ms incl. test overhead`;
  });
  await step('reloading the page carries on without asking the Mac again', async () => {
    await pc.reload(); await pc.untilTitle('View the MacBook'); await pc.click('#go');
    await pc.until(PICTURE, 'a picture');
  });
  await step('a Wi-Fi dropout recovers by itself', async () => {
    connect(false);
    await pc.untilTitle('Lost the Mac', 25000);
    connect(true); paint('#264653');
    await pc.until(PICTURE, 'a picture', 25000); await seesColour(pc, [38, 70, 83]);
  });
  await step('Stop on the Mac, Don’t share, and Disconnect all work', async () => {
    await mac.click('[data-call=stop]'); await pc.untilTitle('Sharing has stopped');
    await ask(); await mac.click('[data-call=decline]'); await pc.untilTitle('didn’t share');
    await ask(); await mac.click('[data-call=accept]'); await pc.until(PICTURE, 'a picture');
    await pc.click('#leave'); await pc.untilTitle('Disconnected'); await mac.untilTitle('Ready to share');
  });
  await step('Disconnect stays disconnected even when replies are slow', async () => {
    await pc.slowReplies();
    await ask(); await mac.click('[data-call=accept]'); await pc.until(PICTURE, 'a picture');
    await pc.click('#leave');
    await sleep(4000); // longer than the page waits before it reconnects after a lost connection
    assert.equal(await pc.title(), 'Disconnected');
    assert.equal(await mac.title(), 'Ready to share');
  });
  await step('when video is blocked, basic mode still works', async () => {
    sh(`ip netns exec ${MAC} iptables -A OUTPUT -p udp -j DROP`);
    await ask(); await mac.click('[data-call=accept]');
    await pc.untilTitle('couldn’t start', 40000);
    await ask('#basic'); await mac.click('[data-call=accept]');
    await pc.until(PICTURES, 'pictures');
    await seesBasic(pc, '#e63946', [230, 57, 70]);
    await seesBasic(pc, '#2a9d8f', [42, 157, 143]);
    await pc.shot('pc-4-basic');
  });
  await pc.quit();
}

(async () => {
  let failed = 0;
  let apps = {};
  const step = async (name, fn) => {
    const began = Date.now();
    try { const extra = await fn(); console.log(`ok   ${name}${extra ? ` (${extra})` : ''} ${Date.now() - began} ms`); }
    catch (err) {
      failed++;
      console.log(`FAIL ${name}\n     ${err.message}`);
      for (const [who, app] of Object.entries(apps)) await app.shot(`failed-${who}`).catch(() => {});
      throw err;
    }
  };
  try {
    network();
    plug('thunderbolt0', false); plug('wlan0', false);
    await screen(MAC_SCREEN, SIZE);
    await screen(PC_SCREEN, '1600x1000');
    if (lane === 'screens') { // one wide and one narrow display side by side
      sh(`DISPLAY=${MAC_SCREEN} xrandr --setmonitor wide 1280/300x1200/280+0+0 screen`);
      sh(`DISPLAY=${MAC_SCREEN} xrandr --setmonitor narrow 640/150x1200/280+1280+0 none`);
    }
    paint('#2a9d8f');
    const sound = lane === 'sound' ? await soundServer() : {};
    if (lane === 'browser') {
      connect(true);
      const mac = await open(MAC, 'send', MAC_SCREEN);
      apps = { mac };
      await browserLane(step, mac, apps);
      await mac.quit();
      return;
    }
    const [mac, pc] = await Promise.all([open(MAC, 'send', MAC_SCREEN, sound), open(PC, 'view', PC_SCREEN)]);
    apps = { mac, pc };

    await step('with no connection both say so', async () => {
      await mac.untilTitle('Connect to Wi-Fi'); await pc.untilTitle('Connect to Wi-Fi');
      await mac.shot('mac-1-offline'); await pc.shot('pc-1-offline');
    });
    await step('once connected it finds the Mac, asks there, and both show one code', async () => {
      connect(true);
      await mac.untilTitle('Share your screen with'); await pc.untilTitle('Waiting for');
      const code = await mac.eval("document.querySelector('#code b').textContent");
      assert.match(code, /^\d{4}$/);
      assert.equal(await pc.eval("document.querySelector('#code b').textContent"), code);
      await mac.shot('mac-2-request'); await pc.shot('pc-2-waiting');
    });
    await step('nothing is captured before the Mac agrees', async () => {
      assert.equal(await pc.eval("document.getElementById('video').srcObject === null"), true);
    });
    await step('the picture appears after Share screen', async () => {
      await mac.click('[data-call=accept]');
      await pc.until(PICTURE, 'a picture');
      return seesColour(pc, [42, 157, 143]).then(() => pc.eval("document.getElementById('video').videoWidth + 'x' + document.getElementById('video').videoHeight"));
    });
    if (lane === 'picture') {
      await step('changes on the Mac show up on the PC', async () => {
        const times = [];
        for (const [hex, rgb] of [['#e63946', [230, 57, 70]], ['#1d3557', [29, 53, 87]], ['#f1faee', [241, 250, 238]], ['#2a9d8f', [42, 157, 143]]]) {
          await sleep(400); paint(hex); times.push(await seesColour(pc, rgb));
        }
        return `delays incl. test overhead: ${times.join(', ')} ms`;
      });
      await step('with both available, all video uses the cable', async () => {
        const [w, c] = [wifiBytes(), cableBytes()];
        for (let i = 0; i < 12; i++) { paint(i % 2 ? '#2a9d8f' : '#e76f51'); await sleep(250); }
        const [dw, dc] = [wifiBytes() - w, cableBytes() - c];
        assert.ok(dc > 20000, `cable carried only ${dc} bytes`);
        assert.ok(dw < 2000, `Wi-Fi carried ${dw} bytes`);
        return `cable ${dc} bytes, Wi-Fi ${dw} bytes`;
      });
      await step('the details panel names the cable', async () => {
        await pc.click('#stats-toggle');
        const text = await pc.until("/Over thunderbolt0/.test(document.getElementById('stats').textContent) && document.getElementById('stats').textContent", 'stats');
        await pc.shot('pc-3-viewing'); await mac.shot('mac-3-sharing');
        await pc.click('#stats-toggle');
        return text.replace(/\n/g, '; ');
      });
      await step('pulling the cable carries on over Wi-Fi without asking', async () => {
        plug('thunderbolt0', false);
        await pc.until("document.getElementById('viewer').hidden", 'the drop', 8000);
        paint('#264653');
        await pc.until(PICTURE, 'a picture'); await seesColour(pc, [38, 70, 83]);
        paint('#2a9d8f'); await seesColour(pc, [42, 157, 143]);
        assert.match(await mac.title(), /can see your screen/);
      });
      await step('full screen turns on and off', async () => {
        await pc.click('#full'); await pc.until("document.getElementById('full').textContent === 'Exit full screen'", 'full screen');
        await pc.click('#full'); await pc.until("document.getElementById('full').textContent === 'Full screen'", 'windowed');
      });
      await pc.click('#disconnect'); await pc.untilTitle('Disconnected');
      await step('the HDMI tab shows a capture adapter', async () => {
        await pc.click('[data-source=hdmi]');
        await pc.until("!!document.getElementById('adapter').value", 'an adapter');
        await pc.shot('pc-5-hdmi');
        await pc.click('#hdmi-start'); await pc.until(PICTURE, 'the adapter picture');
        const size = await pc.eval("document.getElementById('video').videoWidth + 'x' + document.getElementById('video').videoHeight");
        await pc.click('#disconnect'); await pc.click('[data-source=usb]'); await mac.untilTitle('Share your screen with');
        return size;
      });
      await step('closing the PC app is noticed on the Mac', async () => {
        await mac.click('[data-call=accept]'); await pc.until(PICTURE, 'a picture');
        await pc.quit(); await mac.untilTitle('Ready to share', 8000);
      });
    }
    if (lane === 'cable') {
      await step('unplugging is noticed on both sides', async () => {
        connect(false);
        await pc.untilTitle('Connect to Wi-Fi', 8000); await mac.untilTitle('Connect to Wi-Fi', 8000);
        assert.equal(await pc.eval("document.getElementById('viewer').hidden"), true);
      });
      await step('plugging back in resumes by itself', async () => {
        paint('#264653'); connect(true);
        await pc.until(PICTURE, 'a picture'); await seesColour(pc, [38, 70, 83]);
      });
      await step('a cable that goes dead silently is noticed, then recovers', async () => {
        sh(`ip netns exec ${PC} iptables -I INPUT -i ${REAL} -j DROP`);
        await pc.untilTitle('Looking for your Mac', 15000);
        sh(`ip netns exec ${PC} iptables -D INPUT -i ${REAL} -j DROP`);
        paint('#e9c46a'); await pc.until(PICTURE, 'a picture'); await seesColour(pc, [233, 196, 106]);
      });
      await pc.quit();
    }
    if (lane === 'blocked') {
      // Discovery replies are already blocked in this lane, so reaching this point proves the fallback.
      await step('a typed address is checked and works', async () => {
        await pc.click('#disconnect'); await pc.untilTitle('Disconnected');
        await pc.eval("document.getElementById('check').open = true");
        await pc.fill('#address', '8.8.8.8'); await pc.click('#manual button');
        await pc.until("document.getElementById('manual-error').textContent.length > 0", 'an error');
        await pc.fill('#address', `http://${MAC_IP}:8090/`); await pc.click('#manual button');
        await mac.untilTitle('Share your screen with');
      });
      await step('blocked video gives up with an explanation on both sides', async () => {
        sh(`ip netns exec ${MAC} iptables -A OUTPUT -p udp -j DROP`);
        await mac.click('[data-call=accept]');
        await pc.untilTitle('couldn’t start', 40000);
        await mac.until("document.getElementById('notice').textContent.includes('Local Network')", 'an explanation');
        await pc.shot('pc-6-failed'); await mac.shot('mac-6-failed');
      });
      await step('basic mode gets through anyway, and says what it gives up', async () => {
        await pc.click('[data-call=retry-basic]'); await mac.untilTitle('Share your screen with');
        assert.match(await mac.eval("document.getElementById('detail').textContent"), /no sound.*not encrypted/);
        await mac.click('[data-call=accept]');
        await pc.until(PICTURES, 'pictures');
        await seesBasic(pc, '#e63946', [230, 57, 70]);
        await seesBasic(pc, '#2a9d8f', [42, 157, 143]);
        await pc.click('#disconnect'); await pc.untilTitle('Disconnected');
      });
      await step('and works again once unblocked', async () => {
        sh(`ip netns exec ${MAC} iptables -F OUTPUT`);
        await pc.click('[data-call=retry]'); await mac.untilTitle('Share your screen with');
        await mac.click('[data-call=accept]'); await pc.until(PICTURE, 'a picture');
      });
      await pc.quit();
    }
    if (lane === 'screens') {
      const width = () => pc.eval("document.getElementById('video').videoWidth");
      await step('the first screen is shared by default', async () => { assert.equal(await width(), 1280); });
      await step('choosing the second screen shares that one', async () => {
        await pc.click('#disconnect'); await pc.untilTitle('Disconnected');
        await pc.click('[data-call=retry]'); await mac.untilTitle('Share your screen with');
        await mac.until("document.querySelectorAll('#screens button').length === 2 && !document.getElementById('screens').hidden", 'two screens');
        await mac.click('#screens button:nth-child(2)');
        await mac.shot('mac-7-two-screens');
        await mac.click('[data-call=accept]'); await pc.until(PICTURE, 'a picture');
        assert.equal(await width(), 640);
      });
      await pc.quit();
    }
    if (lane === 'sound') {
      await step('sound arrives with the picture', async () => {
        const got = await pc.until(`(async () => { const s = document.getElementById('video').srcObject; const t = s && s.getAudioTracks()[0]; if (!t) return null;
          const c = window.ac ||= new AudioContext(); const a = window.an ||= (() => { const a = c.createAnalyser(); a.fftSize = 8192; c.createMediaStreamSource(s).connect(a); return a; })();
          const f = new Float32Array(a.frequencyBinCount); a.getFloatFrequencyData(f); const i = f.indexOf(Math.max(...f));
          const hz = Math.round(i * c.sampleRate / a.fftSize); return f[i] > -60 && Math.abs(hz - 880) < 12 ? hz : null; })()`, 'the 880 Hz tone', 8000);
        return `880 Hz played, ${got} Hz heard`;
      });
      await step('sharing without sound works', async () => {
        await pc.click('#disconnect'); await pc.untilTitle('Disconnected');
        await mac.click('#sound'); await pc.click('[data-call=retry]'); await mac.untilTitle('Share your screen with');
        await mac.click('[data-call=accept]'); await pc.until(PICTURE, 'a picture');
        assert.equal(await pc.eval("document.getElementById('video').srcObject.getAudioTracks().length"), 0);
      });
      await pc.quit();
    }
    if (lane === 'buttons') {
      await step('Stop on the Mac ends it, and the PC must ask again', async () => {
        await mac.click('[data-call=stop]');
        await pc.untilTitle('Sharing has stopped'); await mac.untilTitle('Ready to share');
        await sleep(2500);
        assert.match(await pc.title(), /Sharing has stopped/);
        await pc.shot('pc-4-stopped');
        await pc.click('[data-call=retry]'); await mac.untilTitle('Share your screen with');
      });
      await step('Don’t share is respected', async () => {
        await mac.click('[data-call=decline]'); await pc.untilTitle('didn’t share');
      });
      await step('Disconnect on the PC ends it on the Mac', async () => {
        await pc.click('[data-call=retry]'); await mac.untilTitle('Share your screen with');
        await mac.click('[data-call=accept]'); await pc.until(PICTURE, 'a picture');
        await pc.click('#disconnect'); await pc.untilTitle('Disconnected'); await mac.untilTitle('Ready to share');
      });
      for (const quality of ['fast', 'sharp']) {
        await step(`quality "${quality}" works`, async () => {
          await mac.eval(`(() => { const q = document.getElementById('quality'); q.value = '${quality}'; q.onchange(); })()`);
          await pc.click('[data-call=retry]'); await mac.untilTitle('Share your screen with');
          await mac.click('[data-call=accept]'); await pc.until(PICTURE, 'a picture');
          const size = await pc.eval("document.getElementById('video').videoWidth + 'x' + document.getElementById('video').videoHeight");
          await pc.click('#disconnect'); await pc.untilTitle('Disconnected');
          return size;
        });
      }
      await pc.quit();
    }
    await mac.quit();
  } catch (err) {
    if (!failed) console.log(`FAIL ${err.stack}`);
    process.exitCode = 1;
  } finally {
    for (const child of children) child.kill();
    for (const ns of [MAC, PC]) quiet(`ip netns del ${ns}`);
    await sleep(300);
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    setTimeout(() => process.exit(), 500);
  }
})();
