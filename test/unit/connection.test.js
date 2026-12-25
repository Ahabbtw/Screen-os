'use strict';
// Host and Client talking over the loopback network.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { Host } = require('../../src/net/host');
const { Client, parseNeighbours } = require('../../src/net/client');
const { SIGNAL_PORT, cleanName } = require('../../src/net/protocol');

// Loopback has no broadcast on macOS, so these links "broadcast" straight to the Mac's address.
// Real broadcasts are covered by the end-to-end test.
const link = (address) => ({ name: 'lo', label: 'cable', kind: 'usb4', address, netmask: '255.0.0.0', broadcast: '127.0.0.2' });
const MAC = link('127.0.0.2');
const PC = link('127.0.0.3');

function pair(t, id = 'pc-1') {
  const host = new Host({ id: 'mac', name: 'Test Mac' });
  const client = new Client({ id, name: 'Test PC' });
  t.after(() => { client.close(); host.close(); });
  return { host, client };
}
const phase = async (client, wanted) => {
  while (client.phase.phase !== wanted) await once(client, 'phase', { signal: AbortSignal.timeout(8000) });
  return client.phase;
};

test('finds the Mac, asks, shares, and stops', async (t) => {
  const { host, client } = pair(t);
  host.setLinks([MAC]);
  const asked = once(host, 'request');
  client.setLinks([PC]);
  assert.deepEqual((await asked)[0], { name: 'Test PC' });
  assert.equal((await phase(client, 'pending')).name, 'Test Mac');

  const ready = once(host, 'ready');
  host.accept();
  const [info] = await ready;
  assert.equal(info.address, MAC.address);
  const offered = once(client, 'signal');
  host.signal(info.session, { type: 'offer', sdp: 'x' });
  assert.equal((await offered)[0].address, PC.address);
  const answered = once(host, 'signal');
  client.signal(info.session, { type: 'answer', sdp: 'y' });
  assert.equal((await answered)[0].message.sdp, 'y');

  host.end('stopped');
  await phase(client, 'stopped');
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(client.phase.phase, 'stopped', 'must not reconnect by itself after the Mac stops');
});

test('nothing is sent before the Mac says yes, and "no" is final', async (t) => {
  const { host, client } = pair(t);
  let started = false;
  host.on('ready', () => { started = true; });
  host.setLinks([MAC]);
  client.setLinks([PC]);
  await phase(client, 'pending');
  host.end('denied');
  await phase(client, 'denied');
  assert.equal(started, false);
});

test('comes back without asking after the cable drops, but asks again after a stop', async (t) => {
  const { host, client } = pair(t);
  host.setLinks([MAC]);
  client.setLinks([PC]);
  await phase(client, 'pending');
  let ready = once(host, 'ready');
  host.accept();
  await ready;

  const gone = once(host, 'gone');
  host.setLinks([]);
  client.setLinks([]);
  assert.equal((await gone)[0].reason, 'lost');
  assert.equal(client.phase.phase, 'no-cable');

  ready = once(host, 'ready');
  host.setLinks([MAC]);
  client.setLinks([PC]);
  await ready;
  host.end('stopped');
  await phase(client, 'stopped');

  const asked = once(host, 'request');
  client.retry();
  await asked;
});

test('a second PC is told the Mac is busy', async (t) => {
  const { host, client } = pair(t);
  const second = new Client({ id: 'pc-2', name: 'Other PC' });
  t.after(() => second.close());
  host.setLinks([MAC]);
  client.setLinks([PC]);
  await phase(client, 'pending');
  second.setLinks([link('127.0.0.4')]);
  await phase(second, 'busy');
  assert.equal(client.phase.phase, 'pending');
});

test('the HDMI tab keeps the cable side quiet', async (t) => {
  const { host, client } = pair(t);
  host.setLinks([MAC]);
  client.pause(true);
  client.setLinks([PC]);
  client.setLinks([]);
  client.setLinks([PC]);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(host.viewer, null);
  client.pause(false);
  await phase(client, 'pending');
});

test('a typed address works, and one from another network is refused', async (t) => {
  const { host, client } = pair(t);
  host.setLinks([MAC]);
  host.onProbe = () => {}; // discovery is blocked
  client.setLinks([PC]);
  assert.equal(client.connectTo('8.8.8.8'), false);
  assert.equal(client.connectTo(MAC.address), true);
  await phase(client, 'pending');
});

test('rubbish and wrong versions are dropped without harm', async (t) => {
  const { host } = pair(t);
  host.setLinks([MAC]);
  await once(host.servers.get(MAC.address).tcp, 'listening');
  const send = async (text) => {
    const socket = net.connect({ host: MAC.address, port: SIGNAL_PORT, localAddress: '127.0.0.9' });
    let out = '';
    socket.on('data', (d) => { out += d; });
    socket.on('error', () => {});
    socket.write(text);
    await once(socket, 'close');
    return out;
  };
  await send('not json\n');
  await send('null\n');
  await send('{"type":"answer"}\n');
  await send('x'.repeat(600 * 1024));
  assert.match(await send('{"type":"hello","v":99}\n'), /"version"/);
  assert.equal(host.viewer, null);
});

test('small helpers', () => {
  assert.equal(cleanName('  My\u202e PC\n '), 'My PC');
  assert.equal(cleanName(''), 'Unnamed computer');
  assert.equal(cleanName('x'.repeat(500)).length, 60);
  assert.deepEqual(parseNeighbours('Interface: 169.254.9.9 --- 0x5\n  169.254.1.2   aa-bb-cc-dd-ee-ff  dynamic\n'), ['169.254.9.9', '169.254.1.2']);
});
