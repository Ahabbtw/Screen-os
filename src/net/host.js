'use strict';
// The Mac side: announces itself and waits for one viewer, either the app or a browser.
// The Mac listens and the PC dials in, because Windows Firewall blocks incoming
// connections by default but lets a program make outgoing ones.

const net = require('net');
const dgram = require('dgram');
const { EventEmitter } = require('events');
const { onLink, mayConnect } = require('./links');
const { WebDoor } = require('./web');
const { APP, VERSION, DISCOVERY_PORT, SIGNAL_PORT, Channel, cleanName, cleanCode } = require('./protocol');

// How long a PC that dropped out may come back without being approved again.
const COME_BACK_WITHIN = 5 * 60 * 1000;

/**
 * Events:
 *  'request' { name, code, basic }          a new PC asks to watch
 *  'ready'   { session, name, address, route, basic }   approved, start sending from `address`
 *  'signal'  { session, message }           WebRTC message from the viewer
 *  'gone'    { reason }                     the viewer left ('bye') or the connection dropped ('lost')
 *  'problem' { message }                    a port could not be opened
 *  'web'     [url]                          addresses a browser can open
 */
class Host extends EventEmitter {
  constructor({ id, name }) {
    super();
    this.id = id;
    this.name = name;
    this.links = [];
    this.servers = new Map(); // address -> { tcp, udp, web, link }
    this.viewer = null;       // { channel, id, name, link, basic, session, accepted }
    this.approved = null;     // { id, until }: lets the same PC back in after a hiccup
    this.session = 0;
  }

  setLinks(links) {
    this.links = links;
    if (this.viewer && !links.some((l) => l.address === this.viewer.link.address)) this.viewer.channel.close('lost');
    for (const [address, server] of this.servers) {
      if (!links.some((l) => l.address === address)) this.closeServer(address, server);
    }
    for (const link of links) if (!this.servers.has(link.address)) this.openServer(link);
    if (links.length && !this.listener) this.openListener();
    if (!links.length && this.listener) { this.listener.close(); this.listener = null; }
    clearInterval(this.announceTimer);
    if (links.length) {
      this.announce();
      this.announceTimer = setInterval(() => { if (!this.viewer) this.announce(); }, 3000);
    }
  }

  greeting() { return Buffer.from(JSON.stringify({ app: APP, v: VERSION, t: 'here', id: this.id, name: this.name })); }

  // Also makes macOS show its "find devices on your local network" question early.
  announce() {
    for (const { udp, link } of this.servers.values()) {
      if (udp.ready) udp.send(this.greeting(), DISCOVERY_PORT, link.broadcast, () => {});
    }
  }

  openServer(link) {
    const entry = { link };
    this.servers.set(link.address, entry);

    entry.tcp = net.createServer((socket) => this.onSocket(socket, link));
    entry.tcp.on('error', (err) => {
      this.emit('problem', { message: `Port ${SIGNAL_PORT} could not be opened (${err.code}).` });
      this.closeServer(link.address, entry); // the next link change or retry() opens it again
    });
    entry.tcp.listen(SIGNAL_PORT, link.address);

    // Replies must leave from the cable's own address, or macOS may route them to Wi-Fi.
    entry.udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    entry.udp.on('error', () => {});
    entry.udp.on('message', (data, from) => this.onProbe(data, from));
    entry.udp.bind(DISCOVERY_PORT, link.address, () => {
      try { entry.udp.setBroadcast(true); entry.udp.ready = true; this.announce(); } catch { /* closed meanwhile */ }
    });

    entry.web = new WebDoor(link, (channel, remote) => this.converse(channel, link, remote));
    entry.web.on('change', () => this.emit('web', this.webAddresses()));
    entry.web.on('problem', (message) => this.emit('problem', { message }));
  }

  webAddresses() {
    // Wi-Fi first: its address works from any computer nearby, a cable's only from the other end.
    const links = [...this.links].sort((a, b) => (a.route === 'cable') - (b.route === 'cable'));
    return links.map((l) => this.servers.get(l.address)?.web.url).filter(Boolean);
  }

  closeServer(address, entry) {
    if (this.servers.get(address) === entry) this.servers.delete(address);
    try { entry.tcp.close(); } catch { /* not listening */ }
    try { entry.udp.close(); } catch { /* already closed */ }
    entry.udp.ready = false;
    entry.web.close();
  }

  /** Reopens anything that failed to open, e.g. because the address was not ready yet. */
  retry() { if (this.links.length !== this.servers.size) this.setLinks(this.links); }

  // Broadcasts only reach a socket that is bound to every address.
  openListener() {
    this.listener = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.listener.on('error', () => {});
    this.listener.on('message', (data, from) => this.onProbe(data, from));
    this.listener.bind(DISCOVERY_PORT);
  }

  onProbe(data, from) {
    let probe;
    try { probe = JSON.parse(data.toString()); } catch { return; }
    if (!probe || probe.app !== APP || probe.t !== 'probe') return;
    for (const { udp, link } of this.servers.values()) {
      if (udp.ready && onLink(link, from.address)) {
        udp.send(this.greeting(), from.port, from.address, () => {});
        return;
      }
    }
  }

  onSocket(socket, link) {
    const remote = (socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (!mayConnect(link, remote)) return socket.destroy();
    let talk;
    const channel = new Channel(socket, {
      onMessage: (message) => talk.onMessage(message),
      onClose: (reason) => talk && talk.onClose(reason),
    });
    talk = this.converse(channel, link);
  }

  /** Handles one viewer's side of the conversation, however it is connected. */
  converse(channel, link) {
    let viewer = null;
    return {
      onMessage: (message) => {
        if (!viewer) {
          if (message.type !== 'hello') return channel.close();
          if (message.v !== VERSION) { channel.send({ type: 'version' }); return channel.close(); }
          viewer = this.onHello(channel, message, link);
          return;
        }
        if (this.viewer !== viewer) return;
        if (message.type === 'bye') { this.approved = null; return channel.close('bye'); }
        if (viewer.accepted && message.type === 'answer') this.emit('signal', { session: message.session, message });
      },
      onClose: (reason) => {
        if (viewer && this.viewer === viewer) {
          this.viewer = null;
          if (viewer.accepted && reason !== 'bye') this.approved = { id: viewer.id, basic: viewer.basic, until: Date.now() + COME_BACK_WITHIN };
          this.emit('gone', { reason });
        }
      },
    };
  }

  onHello(channel, hello, link) {
    const id = String(hello.id || '').slice(0, 80);
    if (this.viewer && this.viewer.id !== id) {
      channel.send({ type: 'busy' });
      channel.close();
      return null;
    }
    if (this.viewer) { // same PC reconnecting before we noticed the old connection die
      const old = this.viewer;
      this.viewer = null;
      if (old.accepted) this.approved = { id, basic: old.basic, until: Date.now() + COME_BACK_WITHIN };
      old.channel.close();
      this.emit('gone', { reason: 'lost' });
    }
    const viewer = { channel, id, name: cleanName(hello.name), code: cleanCode(hello.code), basic: hello.basic === true, link, accepted: false };
    this.viewer = viewer;
    channel.send({ type: 'pending', name: this.name });
    const known = id && this.approved && this.approved.id === id && Date.now() < this.approved.until;
    if (known && this.approved.basic === viewer.basic) this.accept();
    else this.emit('request', { name: viewer.name, code: viewer.code, basic: viewer.basic });
    return viewer;
  }

  accept() {
    if (!this.viewer || this.viewer.accepted) return;
    this.viewer.accepted = true;
    this.begin(this.viewer);
  }

  /** Starts the video again on the same connection, e.g. after it stalled. */
  restart() { if (this.viewer && this.viewer.accepted) this.begin(this.viewer); }

  begin(viewer) {
    viewer.session = ++this.session;
    const { name, link, basic, session } = viewer;
    if (basic) viewer.channel.send({ type: 'basic', session, url: this.servers.get(link.address)?.web.openFrames() });
    this.emit('ready', { session, name, address: link.address, route: link.route, basic });
  }

  /** Basic mode: passes one JPEG picture on to the viewer. */
  frame(session, jpeg) {
    if (this.viewer && this.viewer.session === session && this.viewer.basic) this.servers.get(this.viewer.link.address)?.web.sendFrame(jpeg);
  }

  /** Sends a WebRTC message, dropping it if it belongs to an earlier attempt. */
  signal(session, message) {
    if (this.viewer && this.viewer.session === session) this.viewer.channel.send({ ...message, session });
  }

  /** Ends the current viewer. type: 'denied' | 'stopped' | 'failed' */
  end(type, detail) {
    this.approved = null;
    const viewer = this.viewer;
    if (!viewer) return;
    this.viewer = null;
    this.servers.get(viewer.link.address)?.web.closeFrames();
    viewer.channel.send({ type, detail });
    viewer.channel.close();
    this.emit('gone', { reason: type });
  }

  close() {
    this.end('stopped');
    this.setLinks([]);
  }
}

module.exports = { Host };
