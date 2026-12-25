'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickLinks, onLink, mayConnect, broadcastOf, parseMacPorts, parseWindowsAdapters, guessAdapters, LinkWatcher } = require('../../src/net/links');

const v4 = (address, netmask = '255.255.0.0', mac = '02:00:00:00:00:01') => ({ address, netmask, mac, family: 'IPv4', internal: false });
const v6 = (address, mac = '02:00:00:00:00:01') => ({ address, netmask: 'ffff:ffff:ffff:ffff::', mac, family: 'IPv6', internal: false });

const MAC_PORTS = `
Hardware Port: Ethernet Adapter (en4)
Device: en4
Ethernet Address: 1a:2b:3c:4d:5e:01

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: 36:4d:5e:00:00:00

Hardware Port: Wi-Fi
Device: en0
Ethernet Address: 1a:2b:3c:4d:5e:02

Hardware Port: Thunderbolt 1
Device: en1
Ethernet Address: 36:4d:5e:00:00:01

Hardware Port: Thunderbolt Ethernet Slot 2
Device: en7
Ethernet Address: 36:4d:5e:00:00:09

VLAN Configurations
===================
`;

const WINDOWS = JSON.stringify([
  { Name: 'Wi-Fi', InterfaceDescription: 'Intel(R) Wi-Fi 7 BE200 320MHz', DriverFileName: 'Netwtw14.sys', MacAddress: 'AA-BB-CC-00-00-01', NdisPhysicalMedium: 9, Virtual: false },
  { Name: 'إيثرنت 2', InterfaceDescription: 'USB4(TM) P2P Network Adapter', DriverFileName: 'Usb4P2pNetAdapter.sys', MacAddress: '02-4D-5E-00-00-01', NdisPhysicalMedium: 0, Virtual: true },
  { Name: 'Ethernet', InterfaceDescription: 'Realtek PCIe GbE Family Controller', DriverFileName: 'rt640x64.sys', MacAddress: 'AA-BB-CC-00-00-02', NdisPhysicalMedium: 14, Virtual: false },
  { Name: 'vEthernet (WSL)', InterfaceDescription: 'Hyper-V Virtual Ethernet Adapter', DriverFileName: 'vmswitch.sys', MacAddress: 'AA-BB-CC-00-00-03', NdisPhysicalMedium: 0, Virtual: true },
  { Name: 'Bluetooth Network Connection', InterfaceDescription: 'Bluetooth Device (Personal Area Network)', DriverFileName: 'bthpan.sys', MacAddress: 'AA-BB-CC-00-00-04', NdisPhysicalMedium: 10, Virtual: false },
]);

test('macOS: sorts ports into cable, wired and Wi-Fi', () => {
  const kinds = Object.fromEntries(parseMacPorts(MAC_PORTS).map((a) => [a.name, a.kind]));
  assert.deepEqual(kinds, { en4: 'wired', bridge0: 'usb4', en0: 'wifi', en1: 'usb4', en7: 'wired' });
});

test('macOS: prefers Thunderbolt Bridge, then Wi-Fi, and ignores the rest', () => {
  const { links, pending } = pickLinks({
    lo0: [{ ...v4('127.0.0.1', '255.0.0.0'), internal: true }],
    en0: [v4('192.168.1.20', '255.255.255.0')],
    bridge0: [v6('fe80::1'), v4('169.254.10.20')],
    awdl0: [v6('fe80::2')],
  }, parseMacPorts(MAC_PORTS));
  assert.equal(pending, false);
  assert.deepEqual(links, [{
    name: 'bridge0', label: 'Thunderbolt Bridge', kind: 'usb4', route: 'cable',
    address: '169.254.10.20', netmask: '255.255.0.0', broadcast: '169.254.255.255',
  }, {
    name: 'en0', label: 'Wi-Fi', kind: 'wifi', route: 'network',
    address: '192.168.1.20', netmask: '255.255.255.0', broadcast: '192.168.1.255',
  }]);
});

test('macOS: a cable without an address yet is pending', () => {
  assert.deepEqual(pickLinks({ bridge0: [v6('fe80::1')] }, parseMacPorts(MAC_PORTS)), { links: [], pending: true });
});

test('Windows: finds the USB4 adapter under a translated name', () => {
  const adapters = parseWindowsAdapters('\uFEFF' + WINDOWS);
  const { links } = pickLinks({
    'Wi-Fi': [v4('192.168.1.30', '255.255.255.0')],
    'إيثرنت 2': [v4('169.254.99.1')],
    'vEthernet (WSL)': [v4('172.20.0.1', '255.255.240.0')],
  }, adapters);
  assert.deepEqual(links.map((l) => [l.label, l.address]), [
    ['USB4(TM) P2P Network Adapter', '169.254.99.1'], ['Intel(R) Wi-Fi 7 BE200 320MHz', '192.168.1.30']]);
});

test('Windows: falls back to the hardware address if the name was garbled', () => {
  const adapters = parseWindowsAdapters(WINDOWS.replace('إيثرنت 2', '??????? 2'));
  const { links } = pickLinks({ 'إيثرنت 2': [v4('169.254.99.1', '255.255.0.0', '02:4d:5e:00:00:01')] }, adapters);
  assert.equal(links.length, 1);
});

test('Windows: recognises the older Thunderbolt driver, one adapter, and no adapters', () => {
  const one = parseWindowsAdapters(JSON.stringify({ Name: 'Ethernet 3', InterfaceDescription: 'Thunderbolt(TM) Networking', NdisPhysicalMedium: 14, Virtual: false }));
  assert.deepEqual(one.map((a) => a.kind), ['usb4']);
  assert.deepEqual(parseWindowsAdapters(''), []);
});

test('Ethernet is a cable without a router and a network with one', () => {
  const adapters = parseWindowsAdapters(WINDOWS);
  const route = (address) => pickLinks({ Ethernet: [v4(address)] }, adapters).links.map((l) => l.route);
  assert.deepEqual(route('192.168.1.5'), ['network']);
  assert.deepEqual(route('169.254.3.4'), ['cable']);
});

test('a virtual adapter is used only when it is the only way out', () => {
  const adapters = parseWindowsAdapters(JSON.stringify([
    { Name: 'vEthernet (External)', InterfaceDescription: 'Hyper-V Virtual Ethernet Adapter #2', NdisPhysicalMedium: 0, Virtual: true },
    { Name: 'vEthernet (Default Switch)', InterfaceDescription: 'Hyper-V Virtual Ethernet Adapter', NdisPhysicalMedium: 0, Virtual: true },
    { Name: 'Wi-Fi', InterfaceDescription: 'Intel(R) Wi-Fi 7 BE200', NdisPhysicalMedium: 9, Virtual: false },
  ]));
  const virtual = { 'vEthernet (External)': [v4('192.168.1.8')], 'vEthernet (Default Switch)': [v4('172.20.0.1')] };
  const names = (interfaces) => pickLinks(interfaces, adapters).links.map((l) => l.name);
  assert.deepEqual(names(virtual), ['vEthernet (External)']);
  assert.deepEqual(names({ ...virtual, 'Wi-Fi': [v4('192.168.1.9')] }), ['Wi-Fi']);
});

test('Wi-Fi without a real address does not count', () => {
  assert.deepEqual(pickLinks({ 'Wi-Fi': [v4('169.254.8.8')] }, parseWindowsAdapters(WINDOWS)), { links: [], pending: false });
});

test('who may connect', () => {
  const home = { route: 'network', address: '192.168.1.5', netmask: '255.255.255.0' };
  assert.equal(mayConnect(home, '192.168.1.77'), true);
  assert.equal(mayConnect(home, '10.0.4.2'), true, 'another private network behind the same router');
  assert.equal(mayConnect(home, '8.8.8.8'), false);
  assert.equal(mayConnect(home, '172.32.0.1'), false);
  const open = { route: 'network', address: '81.2.69.10', netmask: '255.255.255.0' };
  assert.equal(mayConnect(open, '81.2.69.11'), true);
  assert.equal(mayConnect(open, '192.168.1.1'), false);
  const cable = { route: 'cable', address: '169.254.1.2', netmask: '255.255.0.0' };
  assert.equal(mayConnect(cable, '192.168.1.1'), false);
});

test('USB4 wins over Ethernet', () => {
  const { links } = pickLinks({ Ethernet: [v4('169.254.3.4')], 'إيثرنت 2': [v4('169.254.99.1')] }, parseWindowsAdapters(WINDOWS));
  assert.deepEqual(links.map((l) => l.kind), ['usb4', 'wired']);
});

test('fallback guesses', () => {
  const kinds = (platform, names) => guessAdapters(platform, Object.fromEntries(names.map((n) => [n, []]))).map((a) => a.kind);
  assert.deepEqual(kinds('win32', ['Wi-Fi', 'WLAN', 'vEthernet (WSL)', 'Ethernet 2']), ['wifi', 'wifi', 'other', 'wired']);
  assert.deepEqual(kinds('darwin', ['en0', 'bridge0', 'utun3']), ['wifi', 'usb4', 'other']);
});

test('address maths', () => {
  assert.equal(broadcastOf('169.254.1.2', '255.255.0.0'), '169.254.255.255');
  assert.equal(broadcastOf('192.168.2.1', '255.255.255.0'), '192.168.2.255');
  const link = { address: '169.254.1.2', netmask: '255.255.0.0' };
  assert.equal(onLink(link, '169.254.200.9'), true);
  assert.equal(onLink(link, '192.168.1.1'), false);
  assert.equal(onLink(link, 'nonsense'), false);
  assert.equal(onLink(link, ''), false);
});

test('watcher reports plug, unplug, and recovers after a failed lookup', async () => {
  let interfaces = {};
  let fail = true;
  const seen = [];
  const watcher = new LinkWatcher({
    platform: 'darwin', list: () => interfaces,
    describe: async () => { if (fail) throw new Error('nope'); return parseMacPorts(MAC_PORTS); },
  });
  watcher.on('change', ({ links }) => seen.push(links.map((l) => `${l.label} ${l.address}`)));
  await watcher.tick();
  interfaces = { en1: [v4('169.254.1.1')] };
  await watcher.tick();
  assert.deepEqual(seen, []);
  assert.match(watcher.error, /nope/);
  fail = false;
  await watcher.tick();
  await watcher.tick();
  interfaces = {};
  await watcher.tick();
  assert.deepEqual(seen, [['Thunderbolt 1 169.254.1.1'], []]);
});
