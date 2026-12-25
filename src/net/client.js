'use strict';
// The PC app: finds the Mac on the shared networks and connects to it.

const net = require('net');
const dgram = require('dgram');
const fs = require('fs');
const { randomInt } = require('crypto');
const { EventEmitter } = require('events');
const { onLink, mayConnect, run } = require('./links');
const { APP, VERSION, DISCOVERY_PORT, SIGNAL_PORT, Channel, cleanName } = require('./protocol');

/** Addresses the operating system has recently seen on its networks. */
async function neighbours(platform = process.platform) {
  try {
    if (platform === 'linux') {
      return parseNeighbours(fs.readFileSync('/proc/net/arp', 'utf8'));
    }
    const arp = platform === 'win32' ? `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\arp.exe` : '/usr/sbin/arp';
    return parseNeighbours(await run(arp, ['-a'], 5000));
  } catch { return []; }
}

// Only the numbers are read, so this works in every Windows display language.
const parseNeighbours = (text) => [...new Set(text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) || [])];

/**
 * Events:
 *  'phase'  { phase, name, detail }   see PHASES
 *  'signal' { session, message, address, route }
 *  'basic'  { url }                   pictures to show in basic mode
 *
 * PHASES: 'offline' 'searching' 'connecting' 'pending' 'live'
 *         'denied' 'stopped' 'busy' 'failed' 'version' 'left' (these wait for the user)
 */
class Client extends EventEmitter {
  constructor({ id, name }) {
    super();
    this.id = id;
    this.name = name;
    this.links = [];
    this.probes = new Map(); // address -> udp socket
    this.phase = { phase: 'offline' };
    this.channel = null;
    this.dialing = null;
    this.manual = null;
    this.basic = false;
    this.searchTicks = 0;
    this.paused = false; // true while the HDMI tab is open
  }

  setPhase(phase, extra = {}) {
    this.phase = { phase, ...extra };
    this.emit('phase', this.phase);
  }

  setLinks(links) {
    this.links = links;
    if (this.manual && !this.linkTo(this.manual)) this.manual = null; // typed for a network we have left
    for (const [address, socket] of this.probes) {
      if (!links.some((l) => l.address === address)) { this.probes.delete(address); socket.close(); }
    }
    for (const link of links) if (!this.probes.has(link.address)) this.openProbe(link);
    if (this.localLink && !links.some((l) => l.address === this.localLink.address)) {
      this.dropConnection();
      if (!links.length) return this.setPhase('offline');
      return this.search();
    }
    if (!links.length) return this.setPhase('offline');
    if (this.phase.phase === 'offline') this.search();
  }

  /** The link to use for an address: the one it sits on, or one whose router may reach it. */
  linkTo(address) {
    return this.links.find((l) => onLink(l, address)) || this.links.find((l) => mayConnect(l, address));
  }

  openProbe(link) {
    const socket = dgram.createSocket('udp4');
    this.probes.set(link.address, socket);
    socket.on('error', () => {});
    socket.on('message', (data, from) => {
      let reply;
      try { reply = JSON.parse(data.toString()); } catch { return; }
      if (!reply || reply.app !== APP || reply.t !== 'here' || !onLink(link, from.address)) return;
      // Give a cable a few seconds' head start over Wi-Fi.
      if (link.route !== 'cable' && this.searchTicks < 3 && this.links.some((l) => l.route === 'cable')) return;
      if (this.phase.phase === 'searching') this.dial(from.address, link, cleanName(reply.name));
    });
    socket.bind(0, link.address, () => {
      try { socket.setBroadcast(true); socket.ready = true; this.probe(); } catch { /* closed meanwhile */ }
    });
  }

  pause(on) {
    this.paused = on;
    if (on) this.leave(); else this.retry();
  }

  search() {
    clearInterval(this.timer);
    if (this.paused) return;
    this.searchTicks = 0;
    this.setPhase('searching');
    this.probe();
    this.timer = setInterval(() => this.probe(), 1500);
  }

  probe() {
    if (this.phase.phase !== 'searching') return;
    this.searchTicks += 1;
    const message = Buffer.from(JSON.stringify({ app: APP, v: VERSION, t: 'probe' }));
    for (const link of this.links) {
      const socket = this.probes.get(link.address);
      if (socket && socket.ready) socket.send(message, DISCOVERY_PORT, link.broadcast, () => {});
    }
    if (this.manual) this.dialManual();
    else if (this.searchTicks % 3 === 0) this.tryNeighbours();
  }

  // If a firewall eats the discovery replies, try computers already seen on the cable.
  async tryNeighbours() {
    const seen = await neighbours();
    for (const link of this.links) {
      for (const ip of seen) {
        if (this.phase.phase !== 'searching' || this.dialing) return;
        if (ip !== link.address && ip !== link.broadcast && onLink(link, ip)) await this.dial(ip, link, null);
      }
    }
  }

  connectTo(address) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address) || !this.linkTo(address)) return false;
    this.manual = address;
    this.dropConnection();
    this.search();
    return true;
  }

  dialManual() {
    const link = this.linkTo(this.manual);
    if (link) this.dial(this.manual, link, null);
  }

  /** Resolves once the attempt has connected or failed. A named peer shows as 'connecting'. */
  dial(address, link, name) {
    if (this.dialing || this.channel) return Promise.resolve();
    if (name) this.setPhase('connecting', { name });
    return new Promise((resolve) => {
      const socket = net.connect({ host: address, port: SIGNAL_PORT, localAddress: link.address });
      this.dialing = socket;
      const fail = () => {
        socket.destroy();
        if (this.dialing !== socket) return resolve();
        this.dialing = null;
        if (this.phase.phase === 'connecting') this.search();
        resolve();
      };
      const timer = setTimeout(fail, 3000);
      socket.once('error', () => { clearTimeout(timer); fail(); });
      socket.once('connect', () => {
        clearTimeout(timer);
        if (this.dialing !== socket) { socket.destroy(); return resolve(); }
        this.dialing = null;
        this.onConnected(socket, link, name);
        resolve();
      });
    });
  }

  onConnected(socket, link, name) {
    clearInterval(this.timer);
    this.localLink = link;
    this.peerName = name;
    const code = String(randomInt(1000, 10000));
    let ended = false;
    const channel = new Channel(socket, {
      onMessage: (message) => {
        if (this.channel !== channel) return;
        switch (message.type) {
          case 'pending':
            this.peerName = cleanName(message.name);
            this.setPhase('pending', { name: this.peerName, code });
            break;
          case 'offer':
            this.setPhase('live', { name: this.peerName });
            this.emit('signal', { session: message.session, message, address: link.address, route: link.route });
            break;
          case 'basic':
            this.setPhase('live', { name: this.peerName, basic: true });
            this.emit('basic', { url: String(message.url) });
            break;
          case 'denied': case 'stopped': case 'busy': case 'failed': case 'version':
            ended = true;
            this.dropConnection();
            this.setPhase(message.type, { name: this.peerName, detail: typeof message.detail === 'string' ? message.detail.slice(0, 300) : undefined });
            break;
        }
      },
      onClose: () => {
        if (this.channel !== channel) return;
        this.channel = null;
        this.localLink = null;
        if (!ended) {
          if (this.links.length) this.search();
          else this.setPhase('offline');
        }
      },
    });
    this.channel = channel;
    if (!name) this.setPhase('connecting', { name: null });
    channel.send({ type: 'hello', v: VERSION, id: this.id, name: this.name, code, basic: this.basic });
  }

  dropConnection() {
    clearInterval(this.timer);
    const { channel, dialing } = this;
    this.channel = null;
    this.localLink = null;
    this.dialing = null;
    if (dialing) dialing.destroy();
    if (channel) channel.close();
  }

  signal(session, message) { if (this.channel) this.channel.send({ ...message, session }); }

  /** The user pressed Disconnect. */
  leave() {
    const name = this.peerName;
    if (this.channel) this.channel.send({ type: 'bye' });
    this.dropConnection();
    this.setPhase('left', { name });
  }

  /** The user pressed Connect / Try again, or chose basic mode. */
  retry(basic = false) {
    this.basic = basic;
    this.dropConnection();
    if (this.links.length) this.search();
    else this.setPhase('offline');
  }

  close() {
    if (this.channel) this.channel.send({ type: 'bye' });
    this.dropConnection();
    for (const socket of this.probes.values()) socket.close();
    this.probes.clear();
  }
}

module.exports = { Client, parseNeighbours };
