'use strict';
// The small text protocol the two computers use to find each other and set up the video.
// Every message is one line of JSON.

const APP = 'screen-os';
const VERSION = 2;
const DISCOVERY_PORT = 47810; // UDP, on the Mac
const SIGNAL_PORT = 47811;    // TCP, on the Mac
const WEB_PORT = 8090;        // HTTP, on the Mac, for viewing in a browser
const MAX_LINE = 512 * 1024;
const PING_EVERY = 1500;
const DEAD_AFTER = 5000;

const cleanName = (name) => String(name || '').replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 60) || 'Unnamed computer';

/** Wraps a TCP socket: JSON lines in and out, plus a heartbeat that notices a pulled cable. */
class Channel {
  constructor(socket, { onMessage, onClose }) {
    this.socket = socket;
    this.closed = false;
    this.lastSeen = Date.now();
    let buffer = '';
    socket.setNoDelay(true);
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.lastSeen = Date.now();
      buffer += chunk;
      let end;
      while (!this.closed && (end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { return this.close('bad-data'); }
        if (!message || typeof message.type !== 'string') return this.close('bad-data');
        if (message.type !== 'ping') onMessage(message);
      }
      if (buffer.length > MAX_LINE) this.close('bad-data');
    });
    this.finish = (reason) => {
      if (this.closed) return;
      this.closed = true;
      clearInterval(this.timer);
      onClose(reason);
    };
    socket.on('error', () => {}); // 'close' always follows
    socket.on('close', () => this.finish('lost'));
    this.timer = setInterval(() => {
      if (Date.now() - this.lastSeen > DEAD_AFTER) {
        this.finish('lost');
        socket.destroy();
      } else {
        this.send({ type: 'ping' });
      }
    }, PING_EVERY);
  }

  send(message) {
    if (!this.closed && this.socket.writable) this.socket.write(JSON.stringify(message) + '\n');
  }

  /** Sends anything still queued, then closes. */
  close(reason = 'closed') {
    if (this.closed) return;
    this.finish(reason);
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1000).unref();
  }
}

/** The four digits shown on both computers, so you can tell you're approving your own PC. */
const cleanCode = (code) => (/^\d{4}$/.test(code) ? String(code) : '');

module.exports = { APP, VERSION, DISCOVERY_PORT, SIGNAL_PORT, WEB_PORT, Channel, cleanName, cleanCode };
