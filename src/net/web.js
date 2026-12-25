'use strict';
// Lets the PC watch in an ordinary browser: a small web page served by the Mac.
// The page gets messages through a server-sent event stream and answers with POSTs.

const fs = require('fs');
const http = require('http');
const path = require('path');
const { randomBytes } = require('crypto');
const { EventEmitter } = require('events');
const { mayConnect } = require('./links');
const { WEB_PORT } = require('./protocol');

const SRC = path.join(__dirname, '..');
const PAGES = {
  '/': ['web/index.html', 'text/html; charset=utf-8'],
  '/view.js': ['web/view.js', 'text/javascript; charset=utf-8'],
  '/view.css': ['web/view.css', 'text/css; charset=utf-8'],
  '/media.js': ['ui/media.js', 'text/javascript; charset=utf-8'],
};
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; media-src blob: mediastream:; frame-ancestors 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};
const MAX_BODY = 512 * 1024;
const DEAD_AFTER = 15000;
const BOUNDARY = 'screen-os-frame';

/** One browser. Looks like a Channel to the rest of the app. */
class WebChannel {
  constructor(response) {
    this.key = randomBytes(16).toString('hex');
    this.response = response;
    this.closed = false;
    this.lastSeen = Date.now();
    this.timer = setInterval(() => {
      if (Date.now() - this.lastSeen > DEAD_AFTER) this.close('lost');
      else this.send({ type: 'ping' }); // the page uses these to notice a dead connection
    }, 2000);
    response.on('close', () => this.close('lost'));
    response.on('error', () => {});
    this.send({ type: 'key', key: this.key });
  }

  send(message) {
    if (!this.closed) this.response.write(`data: ${JSON.stringify(message)}\n\n`);
  }

  close(reason = 'closed') {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.response.end();
    if (this.talk) this.talk.onClose(reason);
  }
}

/** Events: 'change' when `url` changes, 'problem' message. */
class WebDoor extends EventEmitter {
  /** `converse(channel)` starts a conversation and returns { onMessage, onClose }. */
  constructor(link, converse) {
    super();
    this.link = link;
    this.converse = converse;
    this.channels = new Map(); // key -> WebChannel
    this.frames = null;        // { key, response }
    this.url = null;
    this.server = http.createServer((request, response) => this.onRequest(request, response));
    this.listen(WEB_PORT);
  }

  listen(port) {
    this.server.removeAllListeners('error');
    this.server.once('error', (err) => {
      if (this.closed) return;
      if (err.code === 'EADDRINUSE' && port < WEB_PORT + 9) return this.listen(port + 1);
      this.emit('problem', `The browser page could not be opened (${err.code}).`);
    });
    this.server.listen(port, this.link.address, () => {
      this.host = `${this.link.address}:${port}`;
      this.url = `http://${this.host}`;
      this.server.on('error', () => {});
      this.emit('change');
    });
  }

  close() {
    this.closed = true;
    this.url = null;
    this.closeFrames();
    for (const channel of this.channels.values()) channel.close('lost');
    this.server.close(() => {});
    this.server.closeAllConnections();
    this.emit('change');
  }

  onRequest(request, response) {
    const remote = (request.socket.remoteAddress || '').replace(/^::ffff:/, '');
    // Checking the host name stops other websites from reaching this page through the browser.
    const sameSite = request.headers.host === this.host && (!request.headers.origin || request.headers.origin === this.url);
    if (!mayConnect(this.link, remote) || !sameSite) return this.refuse(response, 403);

    const url = new URL(request.url, this.url);
    if (request.method === 'POST' && url.pathname === '/send') return this.onPost(request, response, url);
    if (request.method !== 'GET') return this.refuse(response, 405);
    // Only a page's event stream asks for this type, so a stray image tag can't trigger a request on the Mac.
    if (url.pathname === '/events' && request.headers.accept === 'text/event-stream') return this.onEvents(response, url);
    if (url.pathname === '/frames') return this.onFrames(response, url);
    const page = PAGES[url.pathname];
    if (!page) return this.refuse(response, 404);
    response.writeHead(200, { ...HEADERS, 'Content-Type': page[1] });
    response.end(fs.readFileSync(path.join(SRC, page[0])));
  }

  refuse(response, code) {
    response.writeHead(code, { ...HEADERS, 'Content-Type': 'text/plain' });
    response.end(http.STATUS_CODES[code]);
  }

  onEvents(response, url) {
    let hello;
    try { hello = JSON.parse(url.searchParams.get('hello')); } catch { /* refused below */ }
    if (!hello || typeof hello !== 'object' || this.channels.size >= 20) return this.refuse(response, 400);
    response.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream' });
    const channel = new WebChannel(response);
    this.channels.set(channel.key, channel);
    const talk = this.converse(channel);
    channel.talk = {
      onClose: (reason) => { this.channels.delete(channel.key); talk.onClose(reason); },
      onMessage: talk.onMessage,
    };
    talk.onMessage({ ...hello, type: 'hello' });
    if (channel.closed) this.channels.delete(channel.key);
  }

  onPost(request, response, url) {
    const channel = this.channels.get(url.searchParams.get('key'));
    if (!channel) return this.refuse(response, 403);
    channel.lastSeen = Date.now();
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; if (body.length > MAX_BODY) request.destroy(); });
    request.on('end', () => {
      let message;
      try { message = JSON.parse(body); } catch { return this.refuse(response, 400); }
      if (!message || typeof message.type !== 'string') return this.refuse(response, 400);
      response.writeHead(204, HEADERS);
      response.end();
      if (!channel.closed && message.type !== 'ping') channel.talk.onMessage(message);
    });
  }

  // ---------- basic mode: a stream of JPEG pictures, which passes where video is blocked ----------

  openFrames() {
    this.closeFrames();
    this.frames = { key: randomBytes(16).toString('hex'), response: null, last: null };
    return `${this.url}/frames?key=${this.frames.key}`;
  }

  closeFrames() {
    if (this.frames && this.frames.response) this.frames.response.end();
    this.frames = null;
  }

  onFrames(response, url) {
    const { frames } = this;
    if (!frames || frames.response || url.searchParams.get('key') !== frames.key) return this.refuse(response, 403);
    response.writeHead(200, { ...HEADERS, 'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}` });
    response.write(`--${BOUNDARY}\r\n`);
    response.on('error', () => {});
    response.on('close', () => { if (frames.response === response) { frames.response = null; frames.busy = false; } });
    frames.response = response;
    if (frames.last) this.sendFrame(frames.last);
  }

  sendFrame(jpeg) {
    const { frames } = this;
    if (!frames) return;
    frames.last = jpeg;
    const { response } = frames;
    // Still busy with an earlier picture: keep only the newest one, so the delay can't build up.
    if (!response || frames.busy) return;
    response.write(`Content-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
    response.write(jpeg);
    // Browsers show a picture once they see the boundary after it.
    if (!response.write(`\r\n--${BOUNDARY}\r\n`)) {
      frames.busy = true;
      response.once('drain', () => { frames.busy = false; if (frames.last !== jpeg) this.sendFrame(frames.last); });
    }
  }
}

module.exports = { WebDoor };
