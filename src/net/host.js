'use strict';
// The Mac side: announces itself on the cable and waits for one viewer.
// The Mac listens and the PC dials in, because Windows Firewall blocks incoming
// connections by default but lets a program make outgoing ones.

const net = require('net');
const dgram = require('dgram');
const { EventEmitter } = require('events');
const { onLink } = require('./links');
const { APP, VERSION, DISCOVERY_PORT, SIGNAL_PORT, Channel, cleanName } = require('./protocol');

/**
 * Events:
 *  'request' { name }                       a new PC asks to watch
 *  'ready'   { session, name, address }     approved, start sending; `address` is our cable address
 *  'signal'  { session, message }           WebRTC message from the viewer
 *  'gone'    { reason }                     the viewer left ('bye') or the connection dropped ('lost')
 *  'problem' { message }                    a port could not be opened
 */
class Host extends EventEmitter {
  constructor({ id, name }) {
    super();
    this.id = id;
    this.name = name;
    this.links = [];
    this.servers = new Map(); // address -> { tcp, udp, link }
    this.viewer = null;       // { channel, id, name, address, session, accepted }
    this.approvedId = null;   // lets the same PC back in after a cable wobble
    this.session = 0;
  }

  setLinks(links) {
    this.links = links;
    if (this.viewer && !links.some((l) => l.address === this.viewer.address)) this.viewer.channel.close('lost');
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
  }

  closeServer(address, entry) {
    if (this.servers.get(address) === entry) this.servers.delete(address);
    try { entry.tcp.close(); } catch { /* not listening */ }
    try { entry.udp.close(); } catch { /* already closed */ }
    entry.udp.ready = false;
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
    if (!onLink(link, remote)) return socket.destroy();
    let viewer = null;
    const channel = new Channel(socket, {
      onMessage: (message) => {
        if (!viewer) {
          if (message.type !== 'hello') return channel.close();
          if (message.v !== VERSION) { channel.send({ type: 'version' }); return channel.close(); }
          viewer = this.onHello(channel, message, link);
          return;
        }
        if (this.viewer !== viewer) return;
        if (message.type === 'bye') { this.approvedId = null; return channel.close('bye'); }
        if (viewer.accepted && message.type === 'answer') this.emit('signal', { session: message.session, message });
      },
      onClose: (reason) => {
        if (viewer && this.viewer === viewer) {
          this.viewer = null;
          this.emit('gone', { reason });
        }
      },
    });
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
      old.channel.close();
      this.emit('gone', { reason: 'lost' });
    }
    const viewer = { channel, id, name: cleanName(hello.name), address: link.address, accepted: false };
    this.viewer = viewer;
    channel.send({ type: 'pending', name: this.name });
    if (id && this.approvedId === id) this.accept();
    else this.emit('request', { name: viewer.name });
    return viewer;
  }

  accept() {
    if (!this.viewer || this.viewer.accepted) return;
    this.viewer.accepted = true;
    this.approvedId = this.viewer.id;
    this.begin(this.viewer);
  }

  /** Starts the video again on the same connection, e.g. after it stalled. */
  restart() { if (this.viewer && this.viewer.accepted) this.begin(this.viewer); }

  begin(viewer) {
    viewer.session = ++this.session;
    this.emit('ready', { session: viewer.session, name: viewer.name, address: viewer.address });
  }

  /** Sends a WebRTC message, dropping it if it belongs to an earlier attempt. */
  signal(session, message) {
    if (this.viewer && this.viewer.session === session) this.viewer.channel.send({ ...message, session });
  }

  /** Ends the current viewer. type: 'denied' | 'stopped' | 'failed' */
  end(type, detail) {
    this.approvedId = null;
    const viewer = this.viewer;
    if (!viewer) return;
    this.viewer = null;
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
