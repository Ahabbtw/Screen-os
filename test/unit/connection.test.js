'use strict';
// Host and Client talking over the loopback network.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { Host } = require('../../src/net/host');
const { Client, parseNeighbours } = require('../../src/net/client');
const { SIGNAL_PORT, VERSION, cleanName, cleanCode } = require('../../src/net/protocol');

// Loopback has no broadcast on macOS, so these links "broadcast" straight to the Mac's address.
// Real broadcasts are covered by the end-to-end test.
const link = (address) => ({ name: 'lo', label: 'cable', kind: 'usb4', route: 'cable', address, netmask: '255.0.0.0', broadcast: '127.0.0.2' });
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
  const [{ name, code, basic }] = await asked;
  assert.deepEqual([name, basic], ['Test PC', false]);
  const pending = await phase(client, 'pending');
  assert.equal(pending.name, 'Test Mac');
  assert.match(code, /^\d{4}$/);
  assert.equal(pending.code, code, 'both computers must show the same code');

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
  assert.equal(client.phase.phase, 'offline');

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

test('approval runs out', async (t) => {
  const { host, client } = pair(t);
  host.setLinks([MAC]);
  client.setLinks([PC]);
  await phase(client, 'pending');
  const ready = once(host, 'ready');
  host.accept();
  await ready;
  host.setLinks([]);
  client.setLinks([]);
  host.approved.until = Date.now() - 1;
  const asked = once(host, 'request');
  host.setLinks([MAC]);
  client.setLinks([PC]);
  await asked;
});

// ---------- viewing in a browser ----------

async function door(t) {
  // Let fetch notice that the previous test's server closed, or it reuses that connection.
  await new Promise((r) => setTimeout(r, 50));
  const { host } = pair(t);
  const ready = once(host, 'web');
  host.setLinks([MAC]);
  await ready;
  return { host, url: host.webAddresses()[0] };
}

/** A minimal stand-in for the browser page. */
async function browse(url, hello = {}) {
  const query = encodeURIComponent(JSON.stringify({ v: VERSION, id: 'browser-1', name: 'Edge on Windows', code: '4821', ...hello }));
  const response = await fetch(`${url}/events?hello=${query}`, { headers: { accept: 'text/event-stream' } });
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  const self = {
    next: async () => { // the next message, or null at the end
      for (;;) {
        const end = text.indexOf('\n\n');
        if (end >= 0) {
          const block = text.slice(0, end);
          text = text.slice(end + 2);
          const message = JSON.parse(block.slice('data: '.length));
          if (message.type !== 'ping') return message;
          continue;
        }
        const { value, done } = await reader.read();
        if (done) return null;
        text += value;
      }
    },
    post: (message) => fetch(`${url}/send?key=${self.key}`, { method: 'POST', body: JSON.stringify(message) }),
    leave: () => reader.cancel(),
  };
  self.key = (await self.next()).key;
  return self;
}

test('a browser can open the page, ask, watch and leave', async (t) => {
  const { host, url } = await door(t);
  for (const [path, type] of [['/', 'text/html'], ['/view.js', 'text/javascript'], ['/view.css', 'text/css'], ['/media.js', 'text/javascript']]) {
    const page = await fetch(url + path);
    assert.equal(page.status, 200, path);
    assert.ok(page.headers.get('content-type').startsWith(type), path);
    assert.ok((await page.text()).length > 100, path);
  }
  const asked = once(host, 'request');
  const browser = await browse(url);
  assert.deepEqual((await asked)[0], { name: 'Edge on Windows', code: '4821', basic: false });
  assert.deepEqual(await browser.next(), { type: 'pending', name: 'Test Mac' });
  const ready = once(host, 'ready');
  host.accept();
  const [{ session }] = await ready;
  host.signal(session, { type: 'offer', sdp: 'x' });
  assert.equal((await browser.next()).type, 'offer');
  const answered = once(host, 'signal');
  assert.equal((await browser.post({ type: 'answer', sdp: 'y', session })).status, 204);
  assert.equal((await answered)[0].message.sdp, 'y');
  const gone = once(host, 'gone');
  await browser.post({ type: 'bye' });
  assert.equal((await gone)[0].reason, 'bye');
  assert.equal(host.approved, null);
});

test('closing the browser tab ends it', async (t) => {
  const { host, url } = await door(t);
  const browser = await browse(url);
  const gone = once(host, 'gone');
  await browser.leave();
  assert.equal((await gone)[0].reason, 'lost');
});

test('basic mode streams pictures only to the approved browser', async (t) => {
  const { host, url } = await door(t);
  const browser = await browse(url, { basic: true });
  await browser.next();
  assert.equal((await fetch(`${url}/frames?key=`)).status, 403);
  const ready = once(host, 'ready');
  host.accept();
  const [{ session, basic }] = await ready;
  assert.equal(basic, true);
  const { url: frames } = await browser.next();
  assert.equal((await fetch(frames.replace(/key=.*/, 'key=guess'))).status, 403);
  host.frame(session, Buffer.from('one'));
  const stream = await fetch(frames);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  while (!text.includes('one\r\n--')) text += (await reader.read()).value;
  host.frame(session, Buffer.from('two'));
  while (!text.includes('two\r\n--')) text += (await reader.read()).value;
  assert.equal((await fetch(frames)).status, 403, 'one watcher only');
  host.end('stopped');
  assert.equal((await browser.next()).type, 'stopped');
  while (!(await reader.read()).done);
});

test('other websites and stray requests are refused', async (t) => {
  const { host, url } = await door(t);
  const http = require('node:http');
  const status = (path, headers, method = 'GET') => new Promise((resolve, reject) => {
    http.request(url + path, { method, headers }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject).end();
  });
  const hello = `/events?hello=${encodeURIComponent(JSON.stringify({ v: VERSION, id: 'x' }))}`;
  const accept = 'text/event-stream';
  assert.equal(await status('/', { host: 'evil.example' }), 403);
  assert.equal(await status(hello, { accept, origin: 'https://evil.example' }), 403);
  assert.equal(await status(hello, { accept: 'image/*' }), 404);
  assert.equal(await status('/events?hello=junk', { accept }), 400);
  assert.equal(await status('/send?key=junk', {}, 'POST'), 403);
  assert.equal(await status('/../main.js', {}), 404);
  assert.equal(await status('/', {}, 'DELETE'), 405);
  assert.equal(host.viewer, null);
});

test('uses the next port when the usual one is taken', async (t) => {
  const http = require('node:http');
  const other = http.createServer().listen(8090, MAC.address);
  t.after(() => other.close());
  await once(other, 'listening');
  const { url } = await door(t);
  assert.equal(url, `http://${MAC.address}:8091`);
});

test('small helpers', () => {
  assert.equal(cleanCode('4821'), '4821');
  assert.equal(cleanCode('48211'), '');
  assert.equal(cleanCode({}), '');
  assert.equal(cleanName('  My\u202e PC\n '), 'My PC');
  assert.equal(cleanName(''), 'Unnamed computer');
  assert.equal(cleanName('x'.repeat(500)).length, 60);
  assert.deepEqual(parseNeighbours('Interface: 169.254.9.9 --- 0x5\n  169.254.1.2   aa-bb-cc-dd-ee-ff  dynamic\n'), ['169.254.9.9', '169.254.1.2']);
});
