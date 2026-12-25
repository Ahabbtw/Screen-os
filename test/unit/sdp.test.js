'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = async () => {
  globalThis.window = globalThis.window || { api: {} };
  return import(pathToFileURL(path.join(__dirname, '../../src/ui/media.js')).href);
};
const SDP = [
  'v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111 9', 'c=IN IP4 192.168.1.5', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1', 'a=rtpmap:9 G722/8000',
  'm=video 5000 UDP/TLS/RTP/SAVPF 96 97', 'c=IN IP4 192.168.1.5', 'a=rtcp:9 IN IP4 192.168.1.5',
  'a=candidate:1 1 udp 2122260223 192.168.1.5 5000 typ host generation 0',
  'a=candidate:2 1 udp 2122194687 169.254.7.7 5001 typ host generation 0',
  'a=candidate:3 1 tcp 1518280447 169.254.7.7 9 typ host tcptype active',
  'a=rtpmap:96 VP8/90000', 'a=rtpmap:97 H264/90000', 'a=fmtp:97 packetization-mode=1', '',
].join('\r\n');

test('only the cable address survives in the video description', async () => {
  const { cableOnly } = await load();
  const out = cableOnly(SDP, '169.254.7.7');
  assert.equal(out.match(/a=candidate/g).length, 1);
  assert.doesNotMatch(out, /192\.168/);
  assert.throws(() => cableOnly(SDP, '169.254.1.1'), /No video route/);
});

test('format settings are added to the right codecs', async () => {
  const { addFormat } = await load();
  const out = addFormat(SDP, 'video', /^(H264|VP8)$/i, 'a=1');
  assert.match(out, /a=fmtp:97 packetization-mode=1;a=1\r\n/);
  assert.match(out, /a=rtpmap:96 VP8\/90000\r\na=fmtp:96 a=1\r\n/);
  assert.match(out, /a=fmtp:111 minptime=10;useinbandfec=1\r\n/);
  assert.equal(addFormat(SDP, 'video', /^none$/, 'a=1'), SDP);
});

test('H.264 is preferred', async () => {
  const { preferredCodecs } = await load();
  const order = preferredCodecs([
    { mimeType: 'video/VP8' }, { mimeType: 'video/rtx' }, { mimeType: 'video/VP9' },
    { mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' },
    { mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1;profile-level-id=640c1f' },
  ]).map((c) => c.mimeType + (c.sdpFmtpLine || '').slice(-6));
  assert.deepEqual(order, ['video/H264640c1f', 'video/H26442e01f', 'video/VP9', 'video/VP8', 'video/rtx']);
});
