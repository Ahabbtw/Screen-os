// Screen capture and the video connection. Also used by the browser page, which only views.

const api = window.api;
const inApp = !!api;

export const PRESETS = {
  fast: { width: 1920, height: 1200, bitrate: 20_000_000 },
  balanced: { width: 2560, height: 1600, bitrate: 40_000_000 },
  sharp: { width: 3840, height: 2400, bitrate: 80_000_000 },
};
// Wi-Fi shares its air with everything else nearby, so ask less of it than of a cable.
const NETWORK_SHARE = 0.5;
const CONNECT_TIMEOUT = 8000;
const MAX_RETRIES = 2;

/** Keeps only the direct UDP route from one address. Throws if there isn't one. */
export function onlyFrom(sdp, address) {
  let kept = 0;
  const lines = sdp.split('\r\n').filter((line) => {
    if (!line.startsWith('a=candidate:')) return true;
    const [, , transport, , ip, , , type] = line.split(' ');
    const ok = transport.toLowerCase() === 'udp' && ip === address && type === 'host';
    if (ok) kept += 1;
    return ok;
  });
  if (!kept) throw new Error(`No video route from the address ${address}`);
  return lines.map((line) => line.replace(/^c=IN IP[46] .*/, 'c=IN IP4 0.0.0.0').replace(/^(a=rtcp:\d+) .*/, '$1 IN IP4 0.0.0.0')).join('\r\n');
}

/** Adds settings to the format line of every codec that `match` accepts. */
export function addFormat(sdp, kind, match, extra) {
  return sdp.split(/(?=^m=)/m).map((section) => {
    if (!section.startsWith(`m=${kind} `)) return section;
    for (const [, id, codec] of section.matchAll(/^a=rtpmap:(\d+) ([^/\r\n]+)/gm)) {
      if (!match.test(codec)) continue;
      const fmtp = new RegExp(`^a=fmtp:${id} [^\\r\\n]*`, 'm');
      section = fmtp.test(section)
        ? section.replace(fmtp, (line) => `${line};${extra}`)
        : section.replace(new RegExp(`^a=rtpmap:${id} [^\\r\\n]*`, 'm'), (line) => `${line}\r\na=fmtp:${id} ${extra}`);
    }
    return section;
  }).join('');
}

/** H.264 first: both computers have a dedicated chip for it. */
export function preferredCodecs(codecs) {
  const rank = ({ mimeType, sdpFmtpLine = '' }) => {
    const type = mimeType.toLowerCase();
    if (type === 'video/h264') {
      if (!sdpFmtpLine.includes('packetization-mode=1')) return 5;
      return /profile-level-id=64/i.test(sdpFmtpLine) ? 0 : /profile-level-id=42e0/i.test(sdpFmtpLine) ? 1 : 2;
    }
    if (type === 'video/vp9') return 3;
    if (type === 'video/vp8') return 4;
    return 6;
  };
  return codecs.map((c, i) => [rank(c), i, c]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((e) => e[2]);
}

function gathered(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); }
    });
  });
}

/** Reads the numbers shown under "Details". */
export function meter(pc, direction) {
  let last = null;
  return async () => {
    const report = await pc.getStats();
    const all = [...report.values()];
    const rtp = all.find((s) => s.type === `${direction}-rtp` && s.kind === 'video');
    const transport = all.find((s) => s.type === 'transport');
    const pair = transport && report.get(transport.selectedCandidatePairId);
    const local = pair && report.get(pair.localCandidateId);
    const codec = rtp && report.get(rtp.codecId);
    const bytes = rtp ? (rtp.bytesReceived ?? rtp.bytesSent ?? 0) : 0;
    const now = performance.now();
    const mbps = last ? ((bytes - last.bytes) * 8) / (now - last.now) / 1000 : 0;
    last = { bytes, now };
    return {
      width: rtp?.frameWidth, height: rtp?.frameHeight, fps: Math.round(rtp?.framesPerSecond || 0), mbps,
      frames: rtp?.framesDecoded ?? rtp?.framesEncoded ?? 0,
      codec: codec?.mimeType.split('/')[1],
      engine: rtp?.decoderImplementation || rtp?.encoderImplementation,
      buffer: rtp?.jitterBufferEmittedCount ? (rtp.jitterBufferDelay / rtp.jitterBufferEmittedCount) * 1000 : undefined,
      trip: pair?.currentRoundTripTime === undefined ? undefined : pair.currentRoundTripTime * 1000,
      route: local?.address,
    };
  };
}

// ---------- sending ----------

export class Sender {
  /** `onHint` gets 'ask-screen' or 'ask-sound' while macOS seems to be asking, 'no-sound', or ''. */
  constructor({ onStats, onHint }) {
    Object.assign(this, { onStats, onHint });
    this.run = null;
    this.retries = 0;
  }

  async start({ session, address, route, basic }, settings) {
    this.stop();
    const run = { session, address, route };
    this.run = run;
    const preset = PRESETS[settings.quality];
    this.onHint('');
    // macOS answers only once the user has dealt with its permission message, which is easy to miss.
    run.hint = setTimeout(() => this.onHint('ask-screen'), 4000);
    run.timer = setTimeout(() => {
      api.call('note', 'capture never started');
      api.call('failed', 'macOS didn’t let Screen-os record the screen. On the Mac, quit Screen-os, open it again, and choose Allow if macOS asks.');
    }, 60000);
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { max: preset.width }, height: { max: preset.height }, frameRate: { ideal: 60, max: 60 } },
      });
      if (this.run !== run) return stream.getTracks().forEach((t) => t.stop());
      run.stream = stream;
    } catch (err) {
      if (this.run !== run) return;
      api.call('note', `capture failed: ${err.name}: ${err.message}`);
      return api.call('failed', 'The Mac could not record its screen. On the Mac, check System Settings, Privacy & Security, Screen & System Audio Recording.');
    } finally {
      clearTimeout(run.hint);
      clearTimeout(run.timer);
    }
    this.onHint('');

    if (basic) return this.startBasic(run);
    const share = route === 'cable' ? 1 : NETWORK_SHARE;
    run.bitrate = preset.bitrate * share;
    try {
      const [video] = run.stream.getVideoTracks();
      video.contentHint = 'motion';
      video.onended = () => { if (this.run === run) api.call('stop'); };

      const pc = new RTCPeerConnection({ iceServers: [] });
      run.pc = pc;
      const transceiver = pc.addTransceiver(video, {
        direction: 'sendonly', streams: [run.stream],
        sendEncodings: [{ maxBitrate: run.bitrate, maxFramerate: 60, priority: 'high', networkPriority: 'high' }],
      });
      transceiver.setCodecPreferences(preferredCodecs(RTCRtpSender.getCapabilities('video').codecs));
      if (settings.sound) { // empty for now, see addSound
        run.sound = pc.addTransceiver('audio', { direction: 'sendonly', streams: [run.stream], sendEncodings: [{ maxBitrate: 256_000 }] }).sender;
      }

      const retry = (why) => {
        if (this.run !== run || run.over) return;
        run.over = true;
        api.call('note', `video connection: ${why}`);
        if (this.retries++ < MAX_RETRIES) return api.call('restart-video');
        this.retries = 0;
        api.call('failed', 'The computers found each other, but the video was blocked. On the Mac, turn on Screen-os in System Settings, Privacy & Security, Local Network. Then try again, or use basic mode.');
      };
      run.timer = setTimeout(() => retry('timed out'), CONNECT_TIMEOUT);
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') retry('failed');
        if (pc.connectionState === 'connected') {
          clearTimeout(run.timer);
          this.retries = 0;
          this.watch(run);
          if (run.sound && !run.soundPage) this.prepareSound(run);
        }
      };

      await pc.setLocalDescription();
      const parameters = transceiver.sender.getParameters();
      parameters.degradationPreference = route === 'cable' ? 'maintain-resolution' : 'balanced';
      await transceiver.sender.setParameters(parameters).catch(() => {});
      await gathered(pc);
      if (this.run !== run) return;
      api.call('signal', { session, message: { type: 'offer', sdp: onlyFrom(pc.localDescription.sdp, address) } });
    } catch (err) {
      if (this.run !== run) return;
      api.call('note', `could not start video: ${err.name}: ${err.message}`);
      api.call('failed', `The video could not start: ${err.message}`);
    }
  }

  async prepareSound(run) {
    run.soundPage = Object.assign(document.createElement('iframe'), { src: 'sound.html', hidden: true });
    const loaded = new Promise((resolve) => { run.soundPage.onload = resolve; });
    document.body.append(run.soundPage);
    await loaded;
    if (this.run === run) api.call('want-sound', run.session);
  }

  /**
   * Adds the sound once the picture is up. macOS has a separate permission for sound, and
   * asking for both at once would hold back the picture until the user answers. A page also
   * handles one request at a time, so this one gets a page of its own that can be thrown away.
   */
  async addSound(session) {
    const run = this.run;
    if (!run || run.session !== session) return;
    const hint = setTimeout(() => { if (this.run === run) this.onHint('ask-sound'); }, 3000);
    let track;
    try {
      const stream = await run.soundPage.contentWindow.navigator.mediaDevices.getDisplayMedia({ // sound only comes along with a picture
        video: { width: { max: 320 }, height: { max: 200 }, frameRate: { max: 1 } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      stream.getVideoTracks().forEach((t) => t.stop());
      [track] = stream.getAudioTracks();
    } catch (err) {
      api.call('note', `no sound: ${err.name}: ${err.message}`);
    }
    clearTimeout(hint);
    if (this.run !== run) return track && track.stop();
    // A track that is already over means macOS refused to record sound.
    if (!track || track.readyState !== 'live') return this.onHint('no-sound');
    run.soundTrack = track;
    await run.sound.replaceTrack(track).catch(() => {});
    if (this.run === run) this.onHint('');
  }

  async answer({ session, message }) {
    const run = this.run;
    if (!run || !run.pc || run.session !== session) return;
    // Start at a high rate instead of slowly working up to it: a cable has room to spare.
    const top = run.bitrate / 1000;
    const first = run.route === 'cable' ? top / 2 : 5000;
    const sdp = addFormat(message.sdp, 'video', /^(H264|VP8|VP9|AV1)$/i, `x-google-start-bitrate=${first};x-google-max-bitrate=${top}`);
    try {
      await run.pc.setRemoteDescription({ type: 'answer', sdp });
    } catch (err) {
      if (this.run !== run) return;
      api.call('note', `answer refused: ${err.message}`);
      api.call('failed', 'The two computers could not agree on a video format. Install the same Screen-os version on both.');
    }
  }

  watch(run) {
    const read = meter(run.pc, 'outbound');
    clearInterval(run.statsTimer);
    run.statsTimer = setInterval(async () => {
      const stats = await read().catch(() => null);
      if (!stats || this.run !== run) return;
      if (run.route === 'cable' && stats.route && stats.route !== run.address) {
        api.call('note', `video left the cable (${stats.route})`);
        api.call('failed', 'The video tried to leave the cable, so sharing was stopped.');
        return;
      }
      this.onStats(stats);
    }, 1000);
  }

  /** Basic mode: sends plain pictures over the web connection, for networks that block video. */
  async startBasic(run) {
    const [track] = run.stream.getVideoTracks();
    track.onended = () => { if (this.run === run) api.call('stop'); };
    const canvas = new OffscreenCanvas(1, 1);
    const picture = canvas.getContext('2d', { alpha: false });
    let count = 0;
    run.statsTimer = setInterval(() => {
      this.onStats({ width: canvas.width, height: canvas.height, fps: count });
      count = 0;
    }, 1000);
    const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader();
    try {
      while (this.run === run) {
        const { value: frame, done } = await reader.read(); // waits until the screen changes
        if (done) break;
        const began = performance.now();
        const scale = Math.min(1, 1920 / frame.displayWidth);
        canvas.width = Math.round(frame.displayWidth * scale);
        canvas.height = Math.round(frame.displayHeight * scale);
        picture.drawImage(frame, 0, 0, canvas.width, canvas.height);
        frame.close();
        const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.75 });
        if (this.run !== run) break;
        await api.call('frame', { session: run.session, jpeg: new Uint8Array(await jpeg.arrayBuffer()) });
        count += 1;
        await new Promise((r) => setTimeout(r, Math.max(0, 50 - (performance.now() - began)))); // 20 a second at most
      }
    } catch (err) {
      if (this.run !== run) return;
      api.call('note', `basic mode stopped: ${err.name}: ${err.message}`);
      api.call('failed', 'Basic mode stopped working. Try again.');
    }
  }

  stop() {
    const run = this.run;
    this.run = null;
    if (!run) return;
    clearTimeout(run.hint);
    clearTimeout(run.timer);
    clearInterval(run.statsTimer);
    if (run.pc) run.pc.close();
    if (run.soundTrack) run.soundTrack.stop();
    if (run.soundPage) run.soundPage.remove(); // also withdraws a request macOS hasn't answered
    if (run.stream) run.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
  }

  /** Called when sharing ends for good, so the next viewer starts fresh. */
  reset() {
    this.stop();
    this.retries = 0;
    this.onHint('');
  }
}

// ---------- viewing ----------

export class Viewer {
  /** `send(session, message)` carries the answer back to the Mac. */
  constructor({ video, onPicture, send }) {
    Object.assign(this, { video, onPicture, send });
    this.pc = null;
  }

  async offer({ session, message, address }) {
    this.stop();
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    this.read = meter(pc, 'inbound');
    pc.ontrack = ({ receiver, streams: [stream] }) => {
      receiver.jitterBufferTarget = 0; // show each frame as soon as it arrives
      if (this.video.srcObject !== stream) {
        this.video.srcObject = stream;
        this.video.play().catch(() => {});
        const shown = () => { if (this.pc === pc) this.onPicture(); };
        if (this.video.requestVideoFrameCallback) this.video.requestVideoFrameCallback(shown);
        else this.video.addEventListener('loadeddata', shown, { once: true });
      }
    };
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: message.sdp });
      const answer = await pc.createAnswer();
      answer.sdp = addFormat(answer.sdp, 'audio', /^opus$/i, 'stereo=1;maxaveragebitrate=256000');
      await pc.setLocalDescription(answer);
      await gathered(pc);
      if (this.pc !== pc) return;
      // A browser hides its own address, but it knows the Mac's, and that is enough to connect.
      const { sdp } = pc.localDescription;
      this.send(session, { type: 'answer', sdp: address ? onlyFrom(sdp, address) : sdp });
    } catch (err) {
      if (inApp) api.call('note', `could not answer: ${err.name}: ${err.message}`);
      else console.error('could not answer', err);
    }
  }

  stop() {
    if (this.pc) this.pc.close();
    this.pc = null;
    this.read = null;
    if (this.video.srcObject) this.video.srcObject = null;
  }
}

/** Shows an HDMI-to-USB capture adapter. */
export class Adapter {
  constructor({ video, onEnd }) {
    Object.assign(this, { video, onEnd });
    this.stream = null;
  }

  static async list() {
    const looksRight = (label) => /capture|hdmi|cam link|elgato|usb ?video|usb3|avermedia|magewell/i.test(label);
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'videoinput')
      .sort((a, b) => looksRight(b.label) - looksRight(a.label));
  }

  async start(deviceId) {
    this.stop();
    const devices = await navigator.mediaDevices.enumerateDevices();
    const camera = devices.find((d) => d.deviceId === deviceId);
    const sound = camera && camera.groupId && devices.find((d) => d.kind === 'audioinput' && d.groupId === camera.groupId);
    const video = { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } };
    const audio = sound && { deviceId: { exact: sound.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    const get = (a) => navigator.mediaDevices.getUserMedia({ video, audio: a || false });
    const stream = audio ? await get(audio).catch(() => get(false)) : await get(false);
    this.stream = stream;
    stream.getVideoTracks()[0].onended = () => { if (this.stream === stream) { this.stop(); this.onEnd(); } };
    this.video.srcObject = stream;
    await this.video.play();
  }

  stats() {
    const s = this.stream?.getVideoTracks()[0]?.getSettings() || {};
    return { width: s.width, height: s.height, fps: Math.round(s.frameRate || 0) };
  }

  stop() {
    if (!this.stream) return;
    this.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    this.stream = null;
    this.video.srcObject = null;
  }
}
