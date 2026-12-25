'use strict';
// Finds the networks the two computers could share: a direct cable, Wi-Fi, or a router.
//
// A Thunderbolt/USB4 cable between two computers shows up as an ordinary network
// adapter ("Thunderbolt Bridge" on macOS, a USB4/Thunderbolt P2P adapter on Windows).
// Each link is marked route: 'cable' or 'network'; cables are preferred when both exist.

const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');

/** Adapter kinds: 'usb4' (Thunderbolt/USB4 cable), 'wired' (Ethernet-like), 'wifi', 'other'. */

function run(file, args, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, windowsHide: true, encoding: 'utf8', maxBuffer: 4 << 20 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

// ---------- macOS ----------

/** Parses `networksetup -listallhardwareports`. */
function parseMacPorts(text) {
  const adapters = [];
  const re = /Hardware Port:\s*(.+?)\s*\r?\nDevice:\s*(\S+)/g;
  for (let m; (m = re.exec(text));) {
    const [, label, name] = m;
    let kind = 'wired';
    if (/^Thunderbolt (Bridge|\d+)$/i.test(label)) kind = 'usb4';
    else if (/wi-?fi|airport/i.test(label)) kind = 'wifi';
    else if (/bluetooth|iphone|ipad|vlan/i.test(label)) kind = 'other';
    adapters.push({ name, label, kind });
  }
  return adapters;
}

// ---------- Windows ----------

const WIN_USB4 = /usb4.*(p2p|network)|thunderbolt.*networking|usb4p2pnetadapter|tbtp2p/i;
const WIN_WIFI = /wi-?fi|wireless|802\.11|wlan/i;
const WIN_VIRTUAL = /bluetooth|hyper-v|vethernet|vmware|virtualbox|\btap\b|tap-|wintun|wireguard|tailscale|zerotier|vpn|loopback|npcap|docker|\bwsl\b|wi-?fi direct/i;

function windowsKind(a) {
  const text = [a.Name, a.InterfaceDescription, a.DriverFileName].filter(Boolean).join(' | ');
  if (WIN_USB4.test(text)) return 'usb4';
  if (a.NdisPhysicalMedium === 9 || a.NdisPhysicalMedium === 1 || WIN_WIFI.test(text)) return 'wifi';
  if (a.NdisPhysicalMedium === 10 || a.Virtual === true || WIN_VIRTUAL.test(text)) return 'other';
  return 'wired';
}

/** Parses the JSON printed by the Get-NetAdapter query below. */
function parseWindowsAdapters(text) {
  const clean = text.replace(/^\uFEFF/, '').trim();
  if (!clean) return [];
  const parsed = JSON.parse(clean);
  return (Array.isArray(parsed) ? parsed : [parsed]).map((a) => ({
    name: a.Name,
    label: a.InterfaceDescription || a.Name,
    mac: (a.MacAddress || '').replace(/-/g, ':').toLowerCase(),
    kind: windowsKind(a),
  }));
}

// UTF-8 output matters: adapter names are translated on non-English Windows.
const PS_UTF8 = 'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}; ';
const PS_ADAPTERS = PS_UTF8 +
  'Get-NetAdapter | Select-Object Name,InterfaceDescription,DriverFileName,MacAddress,' +
  "@{n='NdisPhysicalMedium';e={[int]$_.NdisPhysicalMedium}},@{n='Virtual';e={[bool]$_.Virtual}} | ConvertTo-Json -Compress";
const PS_HARDWARE = PS_UTF8 +
  "@(Get-PnpDevice -PresentOnly | Where-Object { $_.FriendlyName -match 'USB4|Thunderbolt' } | ForEach-Object { $_.FriendlyName }) | ConvertTo-Json -Compress";

function powershell(command) {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const exe = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return run(exe, ['-NoProfile', '-NonInteractive', '-Command', command]);
}

// ---------- Linux (used by the automated tests) ----------

function linuxAdapters(interfaces) {
  return Object.keys(interfaces).map((name) => {
    let kind = 'other';
    if (/^thunderbolt\d+$/.test(name)) kind = 'usb4';
    else if (/^wl/.test(name)) kind = 'wifi';
    else if (/^(eth|en)/.test(name)) kind = 'wired';
    return { name, label: name, kind };
  });
}

async function describeAdapters(platform, interfaces) {
  if (platform === 'darwin') return parseMacPorts(await run('/usr/sbin/networksetup', ['-listallhardwareports']));
  if (platform === 'win32') return parseWindowsAdapters(await powershell(PS_ADAPTERS));
  return linuxAdapters(interfaces);
}

/** Does this computer have a Thunderbolt/USB4 port? true, false, or null when unknown. */
async function hasUsb4Hardware(platform = process.platform) {
  try {
    if (platform === 'darwin') {
      const out = JSON.parse(await run('/usr/sbin/system_profiler', ['SPThunderboltDataType', '-json'], 30000));
      return (out.SPThunderboltDataType || []).length > 0;
    }
    if (platform === 'win32') {
      const text = (await powershell(PS_HARDWARE)).trim();
      const found = text ? [].concat(JSON.parse(text)).filter(Boolean) : [];
      // Some PCs power the Thunderbolt chip down until something is plugged in,
      // so an empty list means "not seen", never a definite "no".
      return found.length > 0 ? true : null;
    }
  } catch { /* fall through */ }
  return null;
}

// ---------- shared logic ----------

const toInt = (ip) => ip.split('.').reduce((n, part) => ((n << 8) | Number(part)) >>> 0, 0);
const toIp = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');
const isLinkLocal = (ip) => ip.startsWith('169.254.');
const broadcastOf = (address, netmask) => toIp((toInt(address) | ~toInt(netmask)) >>> 0);

/** True when `ip` is on the other end of `link`, not somewhere beyond it. */
function onLink(link, ip) {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  const mask = toInt(link.netmask);
  return ((toInt(ip) & mask) >>> 0) === ((toInt(link.address) & mask) >>> 0);
}

const isPrivate = (ip) => /^(10|127)\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);

// Adapters that only ever reach programs on this same computer.
const INSIDE_ONLY = /\((wsl|nat|default switch)|virtualbox|vmware|docker|loopback/i;

/** May `remote` talk to us over `link`? Never lets in the wider internet. */
function mayConnect(link, remote) {
  return onLink(link, remote) || (link.route === 'network' && isPrivate(link.address) && isPrivate(remote));
}

/**
 * Picks the adapters worth using, best first.
 *  - Thunderbolt/USB4, or Ethernet with a self-assigned 169.254.x.x address (no router,
 *    so just the two computers), is a direct cable.
 *  - Wi-Fi or Ethernet with a normal address is a shared network.
 *  - Virtual and unusual adapters are used only when there is nothing else, because on some
 *    PCs (with Hyper-V, for example) the real network hides behind one.
 * `pending` is true while a USB4 link is up but has no IPv4 address yet.
 */
function pickLinks(interfaces, adapters) {
  const links = [];
  const lastResort = [];
  let pending = false;
  for (const [name, addresses] of Object.entries(interfaces)) {
    const external = addresses.filter((a) => !a.internal);
    if (!external.length) continue;
    const adapter = adapters.find((a) => a.name === name) ||
      adapters.find((a) => a.mac && a.mac !== '00:00:00:00:00:00' && external.some((e) => e.mac === a.mac));
    if (!adapter) continue;
    const ipv4 = external.filter((a) => a.family === 'IPv4' || a.family === 4);
    if (adapter.kind === 'usb4' && !ipv4.length) pending = true;
    for (const a of ipv4) {
      const cable = adapter.kind === 'usb4' || (adapter.kind === 'wired' && isLinkLocal(a.address));
      if (!cable && isLinkLocal(a.address)) continue; // Wi-Fi that hasn't really connected
      const link = {
        name, label: adapter.label, kind: adapter.kind, route: cable ? 'cable' : 'network',
        address: a.address, netmask: a.netmask, broadcast: broadcastOf(a.address, a.netmask),
      };
      if (adapter.kind !== 'other') links.push(link);
      else if (isPrivate(a.address) && !INSIDE_ONLY.test(`${name} ${adapter.label}`)) lastResort.push(link);
    }
  }
  const order = (l) => (l.kind === 'usb4' ? 0 : l.route === 'cable' ? 1 : l.kind === 'wifi' ? 2 : 3);
  links.sort((x, y) => order(x) - order(y));
  return { links: links.length ? links : lastResort, pending };
}

/** Used only when the operating system refuses to describe its adapters. */
function guessAdapters(platform, interfaces) {
  return Object.keys(interfaces).map((name) => {
    if (platform === 'darwin') return { name, label: name, kind: name === 'bridge0' ? 'usb4' : name === 'en0' ? 'wifi' : 'other' };
    return { name, label: name, kind: windowsKind({ Name: name }) };
  });
}

/** Watches for networks and cables coming and going. Emits 'change' with { links, pending }. */
class LinkWatcher extends EventEmitter {
  constructor({ platform = process.platform, list = os.networkInterfaces, describe = describeAdapters } = {}) {
    super();
    Object.assign(this, { platform, list, describe });
    this.adapters = [];
    this.current = { links: [], pending: false };
    this.signature = null;
    this.busy = false;
    this.error = null;
  }

  start(interval = 1500) {
    this.timer = setInterval(() => this.tick(), interval);
    return this.tick();
  }

  stop() { clearInterval(this.timer); }

  async tick(force = false) {
    if (this.busy) return;
    this.busy = true;
    try {
      const interfaces = this.list();
      const signature = JSON.stringify(interfaces);
      if (!force && signature === this.signature) return;
      const known = !this.error && Object.keys(interfaces).every((n) => this.adapters.some((a) => a.name === n));
      if (force || !known) {
        try {
          this.adapters = await this.describe(this.platform, interfaces);
          this.error = null;
        } catch (err) {
          this.error = String(err.message || err);
          this.adapters = guessAdapters(this.platform, interfaces);
        }
      }
      this.signature = this.error ? null : signature; // retry next time after a failure
      const next = pickLinks(interfaces, this.adapters);
      if (JSON.stringify(next) !== JSON.stringify(this.current)) {
        this.current = next;
        this.emit('change', next);
      }
    } finally {
      this.busy = false;
    }
  }
}

module.exports = {
  LinkWatcher, pickLinks, onLink, mayConnect, broadcastOf, hasUsb4Hardware,
  parseMacPorts, parseWindowsAdapters, guessAdapters, run,
};
