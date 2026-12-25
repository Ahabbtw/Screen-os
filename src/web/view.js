// The page the PC's browser opens to watch the Mac. Served by the Mac itself.
import { Viewer } from './media.js';

const VERSION = 2; // matches net/protocol.js
const $ = (id) => document.getElementById(id);
const show = (id, on) => { $(id).hidden = !on; };

const id = (() => { // lets this browser come back after a hiccup without asking again
  const fresh = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  try { return localStorage.id ||= fresh(); } catch { return fresh(); }
})();

function browserName() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'A browser';
  const system = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Mac OS/.test(ua) ? 'a Mac' : /Linux/.test(ua) ? 'Linux' : 'another device';
  return `${browser} on ${system}`;
}

const SILENCE = 7000; // the Mac says something every 2 seconds, so this long means it's gone
let events = null;
let key = null;
let timer = null;
let retry = null;
let lastHeard = 0;
let code = '';

function say(title, detail, { button = 'Try again', basic = false, digits = false } = {}) {
  $('title').textContent = title;
  $('detail').textContent = detail;
  $('go').textContent = button || '';
  show('go', !!button);
  show('basic', basic);
  show('code', digits);
  $('code').querySelector('b').textContent = code;
}

const post = (message) => fetch(`/send?key=${key}`, { method: 'POST', body: JSON.stringify(message) }).catch(() => {});

const viewer = new Viewer({
  video: $('video'),
  onPicture: () => watch(true),
  send: (session, message) => post({ ...message, session }),
});

function watch(on) {
  show('viewer', on);
  show('home', !on);
  if (on) wake();
  else if (document.fullscreenElement) document.exitFullscreen();
}

function stopPicture() {
  viewer.stop();
  $('pictures').onload = null;
  $('pictures').removeAttribute('src');
  watch(false);
}

function hangUp() {
  if (events) events.close();
  events = null;
  key = null;
  clearInterval(timer);
  clearTimeout(retry);
}

/** Ends everything and shows why. */
function finish(...words) {
  hangUp();
  stopPicture();
  say(...words);
}

function lost(basic) {
  hangUp();
  stopPicture();
  say('Lost the Mac', 'Trying to reconnect. Check that Screen-os is open on the Mac and that both computers are on the same Wi-Fi.', { button: 'Try now' });
  retry = setTimeout(() => connect(basic, true), 2000);
}

function connect(basic, again = false) {
  hangUp();
  code = String(1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000));
  if (!again) say('Connecting to the Mac', 'This takes a second or two.', { button: null });
  const hello = { v: VERSION, id, name: browserName(), code, basic };
  events = new EventSource(`/events?hello=${encodeURIComponent(JSON.stringify(hello))}`);
  lastHeard = Date.now();
  events.onerror = () => lost(basic);
  timer = setInterval(() => {
    if (Date.now() - lastHeard > SILENCE) lost(basic);
    else if (key) post({ type: 'ping' });
  }, 2000);
  events.onmessage = ({ data }) => {
    lastHeard = Date.now();
    const message = JSON.parse(data);
    const mac = message.name || 'the Mac';
    switch (message.type) {
      case 'key': key = message.key; break;
      case 'pending': say(`Waiting for ${mac}`, 'On the Mac, choose Share screen.', { button: null, digits: true }); break;
      case 'offer':
        say('Starting the video', 'One moment.', { button: null });
        show('video', true); show('pictures', false); show('mute', true);
        viewer.offer({ session: message.session, message });
        break;
      case 'basic':
        say('Starting', 'One moment.', { button: null });
        show('video', false); show('pictures', true); show('mute', false);
        $('pictures').onload = () => watch(true);
        $('pictures').src = message.url;
        break;
      case 'denied': finish('The Mac didn’t share its screen', 'Ask again, then choose Share screen on the Mac.', { button: 'Ask again' }); break;
      case 'stopped': finish('Sharing has stopped', 'It was stopped on the Mac.', { button: 'Ask again' }); break;
      case 'busy': finish('The Mac is sharing with another device', 'Stop sharing there first, then try again.'); break;
      case 'version': finish('This page is out of date', 'Reload it, then try again.'); break;
      case 'failed': finish('The video couldn’t start', message.detail || 'Something went wrong on the Mac.', { basic: true }); break;
    }
  };
}

$('go').onclick = () => connect(false);
$('basic').onclick = () => connect(true);
$('leave').onclick = async () => {
  // Stop listening first: the Mac hangs up when it hears this, which must not look like a lost connection.
  events.onerror = null;
  events.onmessage = null;
  clearInterval(timer);
  stopPicture();
  say('Disconnecting', 'One moment.', { button: null });
  await Promise.race([post({ type: 'bye' }), new Promise((done) => setTimeout(done, 2000))]);
  finish('Disconnected', 'You’re no longer viewing the Mac.', { button: 'Connect' });
};
$('mute').onclick = () => {
  $('video').muted = !$('video').muted;
  $('mute').textContent = $('video').muted ? 'Unmute' : 'Mute';
};
const full = () => (document.fullscreenElement ? document.exitFullscreen() : $('viewer').requestFullscreen());
$('full').onclick = full;
$('video').ondblclick = full;
$('pictures').ondblclick = full;
document.onfullscreenchange = () => { $('full').textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen'; };

let idle;
function wake() {
  $('viewer').classList.remove('idle');
  clearTimeout(idle);
  idle = setTimeout(() => $('viewer').classList.add('idle'), 2500);
}
$('viewer').onpointermove = wake;
$('viewer').onpointerdown = wake;
$('viewer').onkeydown = wake;
