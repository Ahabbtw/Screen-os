'use strict';
// Shares this computer's real screen, with the real capture and video chips, and watches it
// twice: in an ordinary browser, and in the viewing app. Runs on macOS, Windows and Linux.
// Usage: node test/real/run.js [folder for screenshots]
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { _electron, chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');

const root = path.join(__dirname, '../..');
const shots = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'screen-os-real'));
fs.mkdirSync(shots, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-os-'));
const sandbox = process.platform === 'linux' ? ['--no-sandbox'] : [];

async function openApp(role) {
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: [root, `--role=${role}`, `--user-data-dir=${path.join(work, role)}`, ...sandbox],
    env: { ...process.env, SCREEN_OS_LOG: '1' },
  });
  app.process().stdout.on('data', (d) => process.stdout.write(`    [${role}] ${d}`));
  return { app, page: await app.firstWindow() };
}

const title = (page, text) => page.waitForFunction((t) => document.getElementById('title').textContent.includes(t), text, { timeout: 30000 });

/** Waits for the picture, checks that it isn't blank, and that it keeps moving. */
async function checkPicture(page, name) {
  await page.waitForFunction(() => !document.getElementById('viewer').hidden && document.getElementById('video').videoWidth > 0, null, { timeout: 40000 });
  await page.waitForTimeout(4000);
  const seen = await page.evaluate(() => {
    const video = document.getElementById('video');
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 40;
    const context = canvas.getContext('2d');
    context.drawImage(video, 0, 0, 64, 40);
    const { data } = context.getImageData(0, 0, 64, 40);
    const colours = new Set();
    for (let i = 0; i < data.length; i += 4) colours.add(`${data[i] >> 4},${data[i + 1] >> 4},${data[i + 2] >> 4}`);
    return { width: video.videoWidth, height: video.videoHeight, frames: video.getVideoPlaybackQuality().totalVideoFrames, colours: colours.size };
  });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
  assert.ok(seen.colours > 3, `the picture is blank: ${JSON.stringify(seen)}`);
  assert.ok(seen.frames > 10, `the picture is stuck: ${JSON.stringify(seen)}`);
  return seen;
}

(async () => {
  const { app: macApp, page: mac } = await openApp('send');
  const step = async (name, fn) => {
    try { console.log(`ok   ${name}: ${JSON.stringify(await fn()) ?? ''}`); }
    catch (err) {
      display('failed-display');
      await mac.screenshot({ path: path.join(shots, 'failed-sender.png') }).catch(() => {}); console.log(`FAIL ${name}\n     ${err.message}`);
      throw err;
    }
  };
  const display = (name) => { // everything on the display, including questions from macOS itself
    if (process.platform === 'darwin') try { execFileSync('screencapture', ['-x', path.join(shots, `${name}.png`)], { timeout: 10000 }); } catch { /* not allowed */ }
  };
  const said = () => mac.evaluate(() => `${document.getElementById('detail').textContent} ${document.getElementById('notice').textContent}`.trim());
  try {
    let address;
    await step('the sharing app is ready and shows an address', async () => {
      await title(mac, 'Ready to share');
      address = `http://${await mac.waitForFunction(() => document.getElementById('web-address').textContent).then((h) => h.jsonValue())}`;
      await mac.screenshot({ path: path.join(shots, 'sender.png') });
      return address;
    });

    const browser = await chromium.launch(process.platform === 'linux' ? { args: sandbox } : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await step(`watching in ${process.platform === 'win32' ? 'Edge' : 'Chrome'}`, async () => {
      await page.goto(address);
      await page.click('#go');
      await title(mac, 'Share your screen with');
      await mac.click('[data-call=accept]');
      const seen = await checkPicture(page, 'browser');
      display('display');
      return { ...seen, sender: await said() };
    });
    await step('basic mode', async () => {
      await page.mouse.move(300, 300); await page.mouse.move(310, 310);
      await page.click('#leave');
      await title(page, 'Disconnected');
      await title(mac, 'Ready to share');
      await page.evaluate(() => document.getElementById('basic').click());
      await title(mac, 'Share your screen with');
      await mac.click('[data-call=accept]');
      await page.waitForFunction(() => document.getElementById('pictures').naturalWidth > 0, null, { timeout: 20000 });
      await page.screenshot({ path: path.join(shots, 'basic.png') });
      return page.evaluate(() => [document.getElementById('pictures').naturalWidth, document.getElementById('pictures').naturalHeight]);
    });
    await browser.close();
    await title(mac, 'Ready to share');

    const { app: pcApp, page: pc } = await openApp('view');
    await step('watching in the app, which finds the Mac by itself', async () => {
      await title(mac, 'Share your screen with');
      await mac.click('[data-call=accept]');
      const seen = await checkPicture(pc, 'app');
      return { ...seen, sender: await said() };
    });
    await pcApp.close();
    console.log('\nReal screen sharing works on this computer.');
  } catch { process.exitCode = 1; }
  await macApp.close();
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit();
})();
