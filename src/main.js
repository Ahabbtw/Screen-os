'use strict';
const {
  app, BrowserWindow, ipcMain, session, desktopCapturer, systemPreferences,
  powerSaveBlocker, protocol, net, shell, screen, Menu, clipboard,
} = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { pathToFileURL } = require('url');
const { execFile } = require('child_process');
const { LinkWatcher, hasUsb4Hardware } = require('./net/links');
const { Host } = require('./net/host');
const { Client } = require('./net/client');

const isMac = process.platform === 'darwin';
const role = app.commandLine.getSwitchValue('role') || (isMac ? 'send' : 'view');
const ORIGIN = 'app://screen-os';
const UI = path.join(__dirname, 'ui');

// The video connection must be able to name this computer's real address. Without this,
// Chromium hides it, and the other computer couldn't always find its way back.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

const firstCopy = app.requestSingleInstanceLock();
if (!firstCopy) app.quit(); // the copy that is already open comes to the front instead

let win;
let settings;
let blocker = null;
let pickedSource = null;
let friendlyName = os.hostname().replace(/\.local$/i, '');
const log = [];

const watcher = new LinkWatcher();
let host;
let client;

const state = {
  role,
  platform: process.platform,
  version: app.getVersion(),
  name: friendlyName,
  links: [],
  pending: false,
  usb4: null,          // true / false / null (unknown)
  permission: 'granted',
  phase: { phase: 'offline' },
  problem: null,       // why the last attempt failed, shown on the Mac
  web: [],             // addresses a browser on the PC can open
  settings: {},
};

function note(...parts) {
  const line = `${new Date().toISOString()} ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}`;
  log.push(line);
  if (log.length > 400) log.shift();
  if (process.env.SCREEN_OS_LOG) console.log(line);
}

// ---------- settings ----------

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const QUALITIES = ['fast', 'balanced', 'sharp'];

function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { /* first run */ }
  return {
    id: typeof saved.id === 'string' ? saved.id : randomUUID(),
    quality: QUALITIES.includes(saved.quality) ? saved.quality : 'balanced',
    sound: saved.sound !== false,
  };
}

function saveSettings() {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch (err) { note('settings not saved', String(err)); }
  state.settings = { quality: settings.quality, sound: settings.sound };
}

// ---------- state ----------

function push() {
  if (win && !win.isDestroyed()) win.webContents.send('state', state);
}

function setPhase(phase) {
  state.phase = phase;
  note('phase', phase);
  keepAwake('cable', phase.phase === 'sharing' || phase.phase === 'live');
  push();
}

const awakeFor = new Set();
function keepAwake(reason, wanted) {
  if (wanted) awakeFor.add(reason); else awakeFor.delete(reason);
  const on = awakeFor.size > 0;
  if (on && blocker === null) blocker = powerSaveBlocker.start('prevent-display-sleep');
  if (!on && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
}

// ---------- Mac: permission to record the screen ----------

function checkPermission() {
  const before = state.permission;
  state.permission = isMac ? systemPreferences.getMediaAccessStatus('screen') : 'granted';
  if (before !== state.permission) push();
  return state.permission === 'granted';
}

function askForPermission() {
  // Asking for the list of screens is what adds the app to the macOS permission list.
  // macOS may leave this unanswered until the user decides, so nothing waits for it.
  desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => {});
  shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
}

async function listScreens() {
  if (!checkPermission()) return [];
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 320, height: 200 } });
  const displays = screen.getAllDisplays();
  return sources.map((source, i) => {
    const display = displays.find((d) => String(d.id) === source.display_id);
    return {
      id: source.id,
      name: (display && display.label) || source.name || `Screen ${i + 1}`,
      thumbnail: source.thumbnail.isEmpty() ? null : source.thumbnail.toDataURL(),
    };
  });
}

// ---------- sending (Mac) ----------

function startHost() {
  host = new Host({ id: settings.id, name: friendlyName });
  const idle = () => setPhase({ phase: state.links.length ? 'waiting' : 'offline' });

  host.on('request', ({ name, code, basic }) => {
    state.problem = null;
    setPhase({ phase: 'request', name, code, basic });
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (isMac) app.dock.bounce('critical');
  });
  host.on('ready', (info) => {
    setPhase({ phase: 'sharing', name: info.name, basic: info.basic });
    // Chromium only lets a page capture the screen in response to a click.
    // The second argument counts this call as one, which reconnecting needs.
    win.webContents.executeJavaScript(`window.startSending(${JSON.stringify(info)})`, true)
      .catch((err) => { note('startSending failed', String(err)); host.end('failed', 'The Mac could not start sharing.'); });
  });
  host.on('signal', (info) => win.webContents.send('signal', info));
  host.on('gone', ({ reason }) => {
    note('viewer gone', reason);
    if (win) win.webContents.send('stop-sending');
    idle();
  });
  host.on('problem', ({ message }) => note('problem', message));
  host.on('web', (urls) => { state.web = urls; push(); });

  watcher.on('change', ({ links }) => {
    host.setLinks(links);
    if (!host.viewer) idle();
  });
  setInterval(() => { host.retry(); checkPermission(); }, 3000);
}

// ---------- viewing (PC) ----------

function startClient() {
  client = new Client({ id: settings.id, name: friendlyName });
  client.on('phase', setPhase);
  client.on('signal', (info) => win.webContents.send('signal', info));
  client.on('basic', (info) => win.webContents.send('basic', info));
  watcher.on('change', ({ links }) => client.setLinks(links));
}

// ---------- requests from the window ----------

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('Not allowed');
    return fn(...args);
  });
}

function wireRequests() {
  handle('get-state', () => state);
  handle('set-settings', (next) => {
    if (QUALITIES.includes(next.quality)) settings.quality = next.quality;
    if (typeof next.sound === 'boolean') settings.sound = next.sound;
    saveSettings();
    push();
  });
  handle('recheck', async () => {
    state.usb4 = await hasUsb4Hardware();
    await watcher.tick(true);
    push();
  });
  handle('signal', ({ session: id, message }) => (role === 'send' ? host : client).signal(id, message));
  handle('note', (text) => note('window:', String(text).slice(0, 500)));
  handle('fullscreen', (on) => win.setFullScreen(typeof on === 'boolean' ? on : !win.isFullScreen()));
  handle('keep-awake', (on) => keepAwake('hdmi', !!on));
  handle('copy-report', () => clipboard.writeText(report()));
  handle('copy-address', () => clipboard.writeText(state.web[0] || ''));

  if (role === 'send') {
    handle('list-screens', listScreens);
    handle('pick-screen', (id) => { pickedSource = String(id); });
    handle('accept', () => {
      if (!checkPermission()) return false;
      host.accept();
      return true;
    });
    handle('decline', () => host.end('denied'));
    handle('stop', () => host.end('stopped'));
    handle('failed', (detail) => {
      state.problem = String(detail).slice(0, 300);
      host.end('failed', state.problem);
    });
    handle('restart-video', () => host.restart());
    handle('want-sound', (id) => { win.webContents.executeJavaScript(`window.addSound(${Number(id)})`, true).catch((err) => note('addSound failed', String(err))); });
    handle('frame', ({ session: id, jpeg }) => host.frame(id, Buffer.from(jpeg)));
    handle('ask-permission', askForPermission);
    handle('relaunch', () => { app.relaunch(); app.quit(); });
  } else {
    handle('leave', () => client.leave());
    handle('retry', () => client.retry());
    handle('retry-basic', () => client.retry(true));
    handle('pause', (on) => client.pause(!!on));
    handle('connect-to', (address) => client.connectTo(String(address).trim()));
  }
}

function report() {
  return [
    `Screen-os ${app.getVersion()} (${role}) on ${process.platform} ${os.release()} ${process.arch}`,
    `Thunderbolt/USB4 port: ${state.usb4 === null ? 'not seen' : state.usb4 ? 'yes' : 'no'}`,
    `Screen recording permission: ${state.permission}`,
    `Links: ${JSON.stringify(state.links)} pending=${state.pending}`,
    role === 'send' ? `Browser addresses: ${state.web.join(' ')}` : '',
    `Adapters: ${JSON.stringify(watcher.adapters.map(({ name, label, kind }) => ({ name, label, kind })))}`,
    watcher.error ? `Adapter lookup error: ${watcher.error}` : '',
    '', ...log.slice(-120),
  ].join('\n');
}

/** `Screen-os --report`: starts up, prints what it found, and quits. Fails if the window didn't load. */
async function printReport() {
  state.usb4 = await hasUsb4Hardware();
  await watcher.tick(true);
  await new Promise((resolve) => setTimeout(resolve, 500)); // let the ports open
  push();
  const title = await win.webContents.executeJavaScript("document.getElementById('title').textContent");
  console.log(`${report()}\nWindow says: ${title}`);
  app.exit(title && !watcher.error ? 0 : 1);
}

// ---------- window ----------

function secureSession() {
  const ses = session.defaultSession;
  const ours = (url) => typeof url === 'string' && url.startsWith(ORIGIN);
  const allowed = new Set(['media', 'display-capture', 'fullscreen', 'speaker-selection']);
  ses.setPermissionRequestHandler((contents, permission, callback, details) => callback(allowed.has(permission) && ours(details.requestingUrl)));
  ses.setPermissionCheckHandler((contents, permission, origin) => allowed.has(permission) && ours(origin));

  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      if (role !== 'send' || !host.viewer || !host.viewer.accepted) return callback(null);
      note('capture requested', request.audioRequested ? 'with sound' : 'picture');
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      note('screens found:', sources.length);
      const source = sources.find((s) => s.id === pickedSource) || sources[0];
      if (!source) return callback(null);
      callback(request.audioRequested ? { video: source, audio: 'loopback' } : { video: source });
    } catch (err) {
      note('capture request failed', String(err));
      callback(null);
    }
  });

  ses.protocol.handle('app', (request) => {
    const file = path.normalize(path.join(UI, decodeURIComponent(new URL(request.url).pathname)));
    if (!file.startsWith(UI + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: role === 'send' ? 620 : 1040,
    height: role === 'send' ? 640 : 700,
    minWidth: role === 'send' ? 520 : 640,
    minHeight: role === 'send' ? 560 : 480,
    title: 'Screen-os',
    show: false,
    backgroundColor: '#101316',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('render-process-gone', (event, details) => note('window crashed', details));
  win.on('enter-full-screen', () => win.webContents.send('fullscreen', true));
  win.on('leave-full-screen', () => win.webContents.send('fullscreen', false));
  win.on('closed', () => { win = null; app.quit(); });
  return win.loadURL(`${ORIGIN}/index.html`);
}

function buildMenu() {
  if (!isMac) return Menu.setApplicationMenu(null);
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
}

function macComputerName() {
  return new Promise((resolve) => {
    execFile('/usr/sbin/scutil', ['--get', 'ComputerName'], { timeout: 3000 }, (err, out) => resolve(err ? null : out.trim()));
  });
}

app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.whenReady().then(async () => {
  if (!firstCopy) return;
  settings = loadSettings();
  saveSettings();
  if (isMac) friendlyName = (await macComputerName()) || friendlyName;
  state.name = friendlyName;

  buildMenu();
  secureSession();
  checkPermission();
  watcher.on('change', ({ links, pending }) => {
    note('links', links, pending ? 'pending' : '');
    Object.assign(state, { links, pending });
    push();
  });
  if (role === 'send') startHost(); else startClient();
  wireRequests();
  await createWindow();
  if (app.commandLine.hasSwitch('report')) return printReport();
  watcher.start();
  hasUsb4Hardware().then((usb4) => { state.usb4 = usb4; push(); });
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  watcher.stop();
  if (host) host.close();
  if (client) client.close();
});
