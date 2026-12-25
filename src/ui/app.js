import { Sender, Viewer, Adapter } from './media.js';

const api = window.api;
const $ = (id) => document.getElementById(id);
const show = (id, on) => { $(id).hidden = !on; };

let state = await api.call('get-state');
const sending = state.role === 'send';
let sendStats = '';
const HINTS = {
  'ask-screen': 'Still waiting for macOS. If it’s asking whether Screen-os may record the screen, choose Allow.',
  'ask-sound': 'The picture is shared. If macOS is asking whether Screen-os may record sound, choose Allow to add the sound.',
  'no-sound': 'The picture is shared, but not the sound. To add it, allow Screen-os under System Audio Recording in System Settings, then share again.',
};
let hint = '';           // what the Mac's owner may need to do, see Sender
let screens = [];
let pickedScreen = null;
let searchingSince = 0;

// ---------- words ----------

/** What the window says in each situation: [title, detail, buttons]. */
function wording() {
  const { phase, name, detail } = state.phase;
  if (sending && state.permission !== 'granted' && phase !== 'sharing') {
    return ['Allow screen recording first',
      'In System Settings, turn on Screen-os under Screen & System Audio Recording. Then reopen the app here.',
      [['Open System Settings', 'ask-permission', true], ['Reopen Screen-os', 'relaunch']]];
  }
  if (phase === 'offline') {
    if (state.pending) return ['Cable found', 'Getting the connection ready. This can take up to a minute the first time.', []];
    return ['Connect to Wi-Fi', `Join the same Wi-Fi as the ${sending ? 'PC' : 'MacBook'}. No Wi-Fi? Turn on Mobile hotspot in the PC’s settings and join it from the Mac.`, []];
  }
  if (sending) {
    switch (phase) {
      case 'waiting': return state.web.length
        ? ['Ready to share', 'On the PC, open Edge or Chrome and type this address. Both computers need to be on the same Wi-Fi.', []]
        : ['Ready to share', 'Now open Screen-os on the PC.', []];
      case 'request': return [`Share your screen with ${name}?`,
        `Everything on the screen will be visible there until you stop.${state.phase.basic ? ' Basic mode has no sound, and the picture is not encrypted, so only use it on a network you trust.' : ''}`,
        [['Share screen', 'accept', true], ['Don’t share', 'decline']]];
      case 'sharing': return [`${name} can see your screen`, sendStats || 'Starting the video…', [['Stop sharing', 'stop', true]]];
    }
  }
  const mac = name || 'the Mac';
  const Mac = name || 'The Mac';
  switch (phase) {
    case 'searching': return ['Looking for your Mac', 'Open Screen-os on the MacBook. Both computers need to be on the same Wi-Fi, or joined by a Thunderbolt or USB4 cable.', []];
    case 'connecting': return [`Connecting to ${mac}`, 'This takes a second or two.', []];
    case 'pending': return [`Waiting for ${mac}`, 'On the MacBook, choose Share screen.', [['Cancel', 'leave']]];
    case 'live': return ['Starting the video', `${Mac} is sharing its screen.`, [['Cancel', 'leave']]];
    case 'denied': return [`${Mac} didn’t share its screen`, 'Ask again, then choose Share screen on the MacBook.', [['Ask again', 'retry', true]]];
    case 'stopped': return ['Sharing has stopped', `It was stopped on ${mac}.`, [['Ask again', 'retry', true]]];
    case 'busy': return [`${Mac} is sharing with another computer`, 'Stop sharing there first, then try again.', [['Try again', 'retry', true]]];
    case 'failed': return ['The video couldn’t start', detail || 'Something went wrong on the Mac.', [['Try again', 'retry', true], ['Use basic mode', 'retry-basic']]];
    case 'version': return ['The two apps don’t match', 'Install the same version of Screen-os on both computers.', [['Try again', 'retry', true]]];
    case 'left': return ['Disconnected', `You’re no longer viewing ${mac}.`, [['Connect', 'retry', true]]];
  }
  return ['Screen-os', '', []];
}

// ---------- drawing ----------

let drawnButtons = '';

function draw() {
  const { phase, name } = state.phase;
  const [title, detail, buttons] = wording();
  if ($('title').textContent !== title) $('title').textContent = title;
  if ($('detail').textContent !== detail) $('detail').textContent = detail;

  // Rebuilt only when they change, so a click never lands on a button that was just replaced.
  if (drawnButtons !== JSON.stringify(buttons)) {
    drawnButtons = JSON.stringify(buttons);
    $('actions').replaceChildren(...buttons.map(([label, call, primary]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.dataset.call = call;
      if (primary) button.className = 'primary';
      button.onclick = () => api.call(call);
      return button;
    }));
  }

  const waiting = sending && phase === 'waiting' && state.permission === 'granted' && state.web.length > 0;
  show('open-on-pc', waiting);
  $('web-address').textContent = waiting ? state.web[0].replace('http://', '') : '';
  drawCode();

  const live = phase === 'sharing' || phase === 'live';
  $('diagram').dataset.route = state.links[0]?.route || (state.pending ? 'cable' : 'network');
  $('diagram').dataset.link = live ? 'live' : state.links.length ? 'up' : 'none';
  $('mac-name').textContent = sending ? state.name : name || 'MacBook';
  $('pc-name').textContent = sending ? name || 'Windows PC' : state.name;

  show('options', sending && state.permission === 'granted' && phase !== 'sharing');
  $('quality').value = state.settings.quality;
  $('sound').checked = state.settings.sound;

  const notice = !sending ? ''
    : phase === 'sharing' && hint
      ? HINTS[hint]
      : phase === 'waiting' && state.problem ? `Last time: ${state.problem}` : '';
  $('notice').textContent = notice;
  show('notice', !!notice);

  drawScreens(phase === 'request');
  drawFacts();

  if (phase !== 'searching') searchingSince = 0;
  else if (!searchingSince) searchingSince = Date.now();
}

function drawCode() {
  const { phase, code } = state.phase;
  const on = !!code && ((sending && phase === 'request' && state.permission === 'granted') || (!sending && phase === 'pending'));
  show('code', on);
  if (!on) return;
  const digits = document.createElement('b');
  digits.textContent = code;
  $('code').replaceChildren(sending ? 'The PC should show this code:' : 'The Mac should show this code:', digits);
}

function drawFacts() {
  const facts = state.links.map((l) => [l.route === 'cable' ? 'Cable' : l.kind === 'wifi' ? 'Wi-Fi' : 'Network', `${l.address} (${l.label})`]);
  if (!state.links.length) facts.push(['Network', state.pending ? 'Cable connected, no address yet' : 'Not connected']);
  for (const url of state.web) facts.push(['Address for the PC’s browser', url]);
  facts.push(['Thunderbolt or USB4 port', state.usb4 === true ? 'Yes' : state.usb4 === false ? 'No' : 'Not seen']);
  $('facts').replaceChildren(...facts.flatMap(([term, value]) => {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = term;
    dd.textContent = value;
    return [dt, dd];
  }));
  show('manual', !sending && state.links.length > 0);
}

let screensFor = null;
async function drawScreens(wanted) {
  if (!wanted) { screensFor = null; show('screens', false); return; }
  if (screensFor === state.phase.name) return;
  screensFor = state.phase.name;
  screens = await api.call('list-screens').catch(() => []);
  if (state.phase.phase !== 'request') return;
  if (!screens.some((s) => s.id === pickedScreen)) pickedScreen = screens[0]?.id ?? null;
  if (pickedScreen) api.call('pick-screen', pickedScreen);
  $('screens').replaceChildren(...screens.map((screen) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-checked', String(screen.id === pickedScreen));
    if (screen.thumbnail) {
      const img = document.createElement('img');
      img.src = screen.thumbnail;
      img.alt = '';
      button.append(img);
    }
    button.append(screen.name);
    button.onclick = () => {
      pickedScreen = screen.id;
      api.call('pick-screen', screen.id);
      for (const other of $('screens').children) other.setAttribute('aria-checked', String(other === button));
    };
    return button;
  }));
  show('screens', screens.length > 1);
}

const describe = (s) => [s.width && `${s.width} × ${s.height}`, `${s.fps} fps`, s.mbps !== undefined && `${s.mbps.toFixed(1)} Mb/s`].filter(Boolean).join(', ');

// ---------- shared controls ----------

$('recheck').onclick = async () => {
  $('recheck').disabled = true;
  await api.call('recheck').catch(() => {});
  $('recheck').disabled = false;
};
$('copy').onclick = async () => {
  await api.call('copy-report');
  $('copy').textContent = 'Copied';
  setTimeout(() => { $('copy').textContent = 'Copy details for help'; }, 1500);
};
$('copy-address').onclick = async () => {
  await api.call('copy-address');
  $('copy-address').textContent = 'Copied';
  setTimeout(() => { $('copy-address').textContent = 'Copy address'; }, 1500);
};
api.on('state', (next) => { state = next; draw(); if (!sending) onViewState(); });

// ---------- the Mac ----------

if (sending) {
  document.title = 'Screen-os';
  const sender = new Sender({
    onStats: (stats) => { sendStats = describe(stats); draw(); },
    onHint: (value) => { hint = value; draw(); },
  });
  window.startSending = (info) => { sendStats = ''; sender.start(info, { ...state.settings }); };
  window.addSound = (session) => { sender.addSound(session); };
  api.on('signal', (info) => { if (info.message.type === 'answer') sender.answer(info); });
  api.on('stop-sending', () => { sender.reset(); sendStats = ''; });
  $('quality').onchange = () => api.call('set-settings', { quality: $('quality').value });
  $('sound').onchange = () => api.call('set-settings', { sound: $('sound').checked });
}

// ---------- the PC ----------

const video = $('video');
let mode = 'usb';       // which tab is open
let watching = null;    // 'mac' | 'hdmi' | null
let viewer;
let adapter;
let statsTimer;

function openViewer(kind, name) {
  watching = kind;
  $('viewer-name').textContent = name;
  show('viewer', true);
  show('home', false);
  wake();
}

function closeViewer() {
  if (!watching) return;
  watching = null;
  show('viewer', false);
  show('home', true);
  api.call('fullscreen', false);
}

function onViewState() {
  if (state.phase.phase !== 'live' && viewer) {
    viewer.stop();
    stopPictures();
    if (watching === 'mac') closeViewer();
  }
}

function stopPictures() {
  $('pictures').onload = null;
  $('pictures').removeAttribute('src');
  show('pictures', false);
  show('video', true);
}

let idleTimer;
function wake() {
  $('viewer').classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => $('viewer').classList.add('idle'), 2500);
}

if (!sending) {
  show('sources', true);
  viewer = new Viewer({
    video,
    onPicture: () => { if (mode === 'usb') openViewer('mac', state.phase.name || 'MacBook'); },
    send: (session, message) => api.call('signal', { session, message }),
  });
  adapter = new Adapter({
    video,
    onEnd: () => { closeViewer(); api.call('keep-awake', false); hdmiNotice('The adapter was unplugged.'); listAdapters(); },
  });

  api.on('signal', (info) => { if (info.message.type === 'offer' && mode === 'usb') viewer.offer(info); });
  api.on('basic', ({ url }) => {
    if (mode !== 'usb') return;
    $('pictures').onload = () => { if (!watching) openViewer('mac', state.phase.name || 'MacBook'); };
    $('pictures').src = url;
    show('pictures', true);
    show('video', false);
  });

  // tabs
  for (const tab of $('sources').children) {
    tab.onclick = () => {
      if (mode === tab.dataset.source) return;
      mode = tab.dataset.source;
      for (const other of $('sources').children) other.setAttribute('aria-pressed', String(other === tab));
      show('usb', mode === 'usb');
      show('hdmi', mode === 'hdmi');
      api.call('pause', mode === 'hdmi');
      if (mode === 'hdmi') listAdapters();
    };
  }

  // viewer controls
  $('viewer').onpointermove = wake;
  $('viewer').onpointerdown = wake;
  $('viewer').onkeydown = wake;
  video.ondblclick = () => api.call('fullscreen');
  $('full').onclick = () => api.call('fullscreen');
  api.on('fullscreen', (on) => { $('full').textContent = on ? 'Exit full screen' : 'Full screen'; });
  window.addEventListener('keydown', (event) => {
    if (!watching) return;
    if (event.key === 'F11') { event.preventDefault(); api.call('fullscreen'); }
    if (event.key === 'Escape') api.call('fullscreen', false);
  });
  $('mute').onclick = () => {
    video.muted = !video.muted;
    $('mute').textContent = video.muted ? 'Unmute' : 'Mute';
  };
  $('disconnect').onclick = () => {
    if (watching === 'mac') return api.call('leave');
    adapter.stop();
    api.call('keep-awake', false);
    closeViewer();
  };
  $('stats-toggle').onclick = () => {
    const on = $('stats').hidden;
    show('stats', on);
    $('stats-toggle').setAttribute('aria-pressed', String(on));
    clearInterval(statsTimer);
    if (on) { statsTimer = setInterval(drawStats, 1000); drawStats(); }
  };

  // manual address
  $('manual').onsubmit = async (event) => {
    event.preventDefault();
    const ok = await api.call('connect-to', $('address').value.trim().replace(/^https?:\/\//, '').replace(/[:/].*$/, ''));
    $('manual-error').textContent = ok ? '' : 'That isn’t an address on this network. Copy it from Connection check on the Mac.';
  };
  setInterval(() => { // offer help if the Mac isn't found on its own
    if (searchingSince && Date.now() - searchingSince > 10000 && !$('check').open) { $('check').open = true; searchingSince = Infinity; }
  }, 1000);

  // HDMI adapter
  $('hdmi-refresh').onclick = listAdapters;
  $('hdmi-start').onclick = async () => {
    const chosen = $('adapter').selectedOptions[0];
    if (!chosen || !chosen.value) return;
    hdmiNotice('');
    $('hdmi-start').disabled = true;
    try {
      await adapter.start(chosen.value);
      openViewer('hdmi', chosen.textContent);
      api.call('keep-awake', true);
    } catch (err) {
      adapter.stop();
      api.call('note', `adapter failed: ${err.name}: ${err.message}`);
      hdmiNotice(err.name === 'NotAllowedError'
        ? 'Windows blocked the adapter. In Settings, Privacy & security, Camera, turn on “Let desktop apps access your camera”.'
        : 'The adapter didn’t send a picture. Close other apps that use it, check the HDMI cable, then try again.');
    } finally {
      $('hdmi-start').disabled = !$('adapter').value;
    }
  };
  navigator.mediaDevices.addEventListener('devicechange', () => { if (mode === 'hdmi' && !watching) listAdapters(); });
}

function hdmiNotice(text) {
  $('hdmi-notice').textContent = text;
  show('hdmi-notice', !!text);
}

async function listAdapters() {
  const before = $('adapter').value;
  const devices = await Adapter.list().catch(() => []);
  $('adapter').replaceChildren(...(devices.length ? devices : [null]).map((d) => new Option(d ? d.label || 'Unnamed video device' : 'No adapter found', d ? d.deviceId : '')));
  if (devices.some((d) => d.deviceId === before)) $('adapter').value = before;
  $('hdmi-start').disabled = !devices.length;
}

async function drawStats() {
  if (watching === 'hdmi') { $('stats').textContent = describe(adapter.stats()); return; }
  if (!$('pictures').hidden) { $('stats').textContent = `Basic mode, ${$('pictures').naturalWidth} × ${$('pictures').naturalHeight}`; return; }
  const s = viewer.read && await viewer.read().catch(() => null);
  if (!s) return;
  const link = state.links.find((l) => l.address === s.route);
  $('stats').textContent = [
    describe(s),
    [s.codec, s.engine].filter(Boolean).join(', '),
    s.buffer !== undefined && `Buffer ${s.buffer.toFixed(0)} ms`,
    s.trip !== undefined && `Round trip ${s.trip.toFixed(1)} ms`,
    link ? `Over ${link.label}` : s.route && `Over ${s.route}`,
  ].filter(Boolean).join('\n');
}

draw();
