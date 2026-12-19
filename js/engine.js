// Audio engine: playback scheduling, live mixing, metronome, recording, export.

const RECORDER_WORKLET = `
class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.started = false;
    this.buf = new Float32Array(4096);
    this.n = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'start') { this.on = true; this.started = false; this.n = 0; }
      else if (e.data === 'stop') { this.flush(); this.on = false; this.port.postMessage({ type: 'stopped' }); }
    };
  }
  flush() {
    if (this.n) { this.port.postMessage({ type: 'data', buf: this.buf.slice(0, this.n) }); this.n = 0; }
  }
  process(inputs) {
    if (!this.on) return true;
    const ch = inputs[0] && inputs[0][0];
    const len = ch ? ch.length : 128;
    if (!this.started) { this.started = true; this.port.postMessage({ type: 'start', time: currentTime }); }
    for (let i = 0; i < len; i++) {
      this.buf[this.n++] = ch ? ch[i] : 0;
      if (this.n === this.buf.length) this.flush();
    }
    return true;
  }
}
registerProcessor('recorder', RecorderProcessor);
`;

// Slider position (0..1) <-> gain. 0.909 = 0 dB, 1 = +6 dB, 0 = silence.
export const DB_RANGE = 66;
export function volToDb(v) { return v <= 0 ? -Infinity : -60 + v * DB_RANGE; }
export function volToGain(v) { return v <= 0.001 ? 0 : Math.pow(10, volToDb(v) / 20); }
export const UNITY = 60 / DB_RANGE;

const FADE = 0.004;

function makeTrackChain(ctx, dest) {
  const gain = ctx.createGain();
  const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
  if (pan) { gain.connect(pan); pan.connect(dest); } else gain.connect(dest);
  return { gain, pan };
}

function audibleGain(track, anySolo) {
  if (track.mute || (anySolo && !track.solo)) return 0;
  return volToGain(track.volume);
}

// Schedule all clips of a project, starting at timeline position `from`, at context time `t0`.
function scheduleClips(ctx, project, buffers, from, t0, nodeFor, until = Infinity) {
  const sources = [];
  for (const track of project.tracks) {
    const node = nodeFor(track);
    if (!node) continue;
    for (const clip of track.clips) {
      const buf = buffers.get(clip.audioId);
      if (!buf) continue;
      const clipEnd = clip.start + clip.duration;
      if (clipEnd <= from || clip.start >= until) continue;
      let when = t0 + (clip.start - from);
      let offset = clip.offset;
      let dur = Math.min(clip.duration, buf.duration - clip.offset);
      if (dur <= 0) continue;
      if (when < t0) {
        const skip = t0 - when;
        offset += skip;
        dur -= skip;
        when = t0;
      }
      if (dur <= 0.001) continue;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const env = ctx.createGain();
      env.gain.setValueAtTime(0, when);
      env.gain.linearRampToValueAtTime(1, when + Math.min(FADE, dur / 2));
      env.gain.setValueAtTime(1, when + dur - Math.min(FADE, dur / 2));
      env.gain.linearRampToValueAtTime(0, when + dur);
      src.connect(env);
      env.connect(node.gain);
      src.start(when, offset, dur);
      sources.push(src);
    }
  }
  return sources;
}

export function projectEnd(project) {
  let end = 0;
  for (const t of project.tracks) for (const c of t.clips) end = Math.max(end, c.start + c.duration);
  return end;
}

export class Engine {
  constructor() {
    this.ctx = null;
    this.buffers = new Map();
    this.trackNodes = new Map();
    this.sources = [];
    this.playing = false;
    this.t0 = 0;
    this.from = 0;
    this.metro = { on: false, volume: 0.7, countInEnd: -Infinity };
    this.stream = null;
    this.recorder = null;
    this.monitoring = false;
    this.onRecordStart = null;
    this.onRecordData = null;
  }

  init() {
    if (this.ctx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = (this.ctx = new AC({ latencyHint: 'interactive' }));
    this.master = ctx.createGain();
    this.master.connect(ctx.destination);
    this.clickBus = ctx.createGain();
    this.clickBus.connect(ctx.destination);
    const url = URL.createObjectURL(new Blob([RECORDER_WORKLET], { type: 'application/javascript' }));
    this.workletReady = ctx.audioWorklet ? ctx.audioWorklet.addModule(url) : Promise.reject(new Error('AudioWorklet not supported'));
    this.workletReady.catch(() => {});
  }

  async resume() {
    this.init();
    if (this.ctx.state !== 'running') {
      try { await this.ctx.resume(); } catch { /* ignore */ }
    }
  }

  get sampleRate() { this.init(); return this.ctx.sampleRate; }

  async decode(arrayBuffer) {
    this.init();
    return new Promise((resolve, reject) => {
      const p = this.ctx.decodeAudioData(arrayBuffer, resolve, reject);
      if (p && p.then) p.then(resolve, reject);
    });
  }

  // ---------- Mixing ----------
  nodeFor(track) {
    let n = this.trackNodes.get(track.id);
    if (!n) {
      n = makeTrackChain(this.ctx, this.master);
      this.trackNodes.set(track.id, n);
    }
    return n;
  }

  applyMix(project) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const anySolo = project.tracks.some((t) => t.solo);
    const live = new Set();
    for (const t of project.tracks) {
      live.add(t.id);
      const n = this.nodeFor(t);
      n.gain.gain.setTargetAtTime(audibleGain(t, anySolo), now, 0.015);
      if (n.pan) n.pan.pan.setTargetAtTime(t.pan, now, 0.015);
    }
    for (const [id, n] of this.trackNodes) {
      if (!live.has(id)) {
        n.gain.disconnect();
        this.trackNodes.delete(id);
      }
    }
    this.master.gain.setTargetAtTime(volToGain(project.masterVolume ?? UNITY), now, 0.015);
  }

  // ---------- Transport ----------
  play(project, from, { countInEnd = -Infinity } = {}) {
    this.stopSources();
    const ctx = this.ctx;
    this.project = project;
    this.applyMix(project);
    const t0 = ctx.currentTime + 0.06;
    this.t0 = t0;
    this.from = from;
    this.playing = true;
    this.sources = scheduleClips(ctx, project, this.buffers, from, t0, (t) => this.nodeFor(t));
    this.metro.countInEnd = countInEnd;
    const spb = 60 / project.bpm;
    this.metro.next = Math.ceil(from / spb - 1e-6);
    clearInterval(this.metroTimer);
    this.metroTimer = setInterval(() => this.tickMetronome(), 25);
    this.tickMetronome();
  }

  stop() {
    this.stopSources();
    clearInterval(this.metroTimer);
    this.playing = false;
  }

  stopSources() {
    for (const s of this.sources) { try { s.stop(); } catch { /* already stopped */ } }
    this.sources = [];
  }

  posAt(ctxTime) { return this.from + (ctxTime - this.t0); }
  get position() { return this.posAt(this.ctx.currentTime); }

  // ---------- Metronome ----------
  tickMetronome() {
    if (!this.playing) return;
    const p = this.project;
    const spb = 60 / p.bpm;
    const bpb = p.beatsPerBar || 4;
    const now = this.ctx.currentTime;
    const horizon = now + 0.12;
    for (;;) {
      const pos = this.metro.next * spb;
      const t = this.t0 + (pos - this.from);
      if (t > horizon) break;
      const inCountIn = pos < this.metro.countInEnd - 1e-6;
      if (t >= now - 0.005 && (this.metro.on || inCountIn)) {
        const idx = ((this.metro.next % bpb) + bpb) % bpb;
        this.click(Math.max(t, now), idx === 0);
      }
      this.metro.next++;
    }
  }

  click(t, accent) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.frequency.value = accent ? 1760 : 1175;
    const vol = this.metro.volume * (accent ? 0.9 : 0.6);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.001);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
    osc.connect(g);
    g.connect(this.clickBus);
    osc.start(t);
    osc.stop(t + 0.06);
  }

  // ---------- Microphone ----------
  get micOpen() { return !!this.stream; }

  async openMic({ processing = false } = {}) {
    this.init();
    if (this.stream && this.micProcessing === processing) return;
    if (this.stream) this.closeMic();
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch { /* ignore */ }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: processing,
        noiseSuppression: processing,
        autoGainControl: processing,
        channelCount: { ideal: 1 },
      },
    });
    await this.workletReady;
    const ctx = this.ctx;
    this.stream = stream;
    this.micProcessing = processing;
    this.micSrc = ctx.createMediaStreamSource(stream);
    this.recorder = new AudioWorkletNode(ctx, 'recorder', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    this.sink = ctx.createGain();
    this.sink.gain.value = 0;
    this.micSrc.connect(this.recorder);
    this.recorder.connect(this.sink);
    this.sink.connect(ctx.destination);
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.meterBuf = new Float32Array(this.analyser.fftSize);
    this.micSrc.connect(this.analyser);
    this.monitorGain = ctx.createGain();
    this.monitorGain.gain.value = this.monitoring ? 1 : 0;
    this.micSrc.connect(this.monitorGain);
    this.monitorGain.connect(ctx.destination);
    const settings = stream.getAudioTracks()[0]?.getSettings?.() || {};
    this.inputLatency = typeof settings.latency === 'number' ? settings.latency : 0;
    this.recorder.port.onmessage = (e) => this.onRecorderMessage(e.data);
  }

  closeMic() {
    if (!this.stream) return;
    this.stream.getTracks().forEach((t) => t.stop());
    for (const n of [this.micSrc, this.recorder, this.sink, this.analyser, this.monitorGain]) {
      try { n.disconnect(); } catch { /* ignore */ }
    }
    this.stream = null;
    this.recorder = null;
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* ignore */ }
  }

  setMonitoring(on) {
    this.monitoring = on;
    if (this.monitorGain) this.monitorGain.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.02);
  }

  inputLevel() {
    if (!this.analyser) return 0;
    this.analyser.getFloatTimeDomainData(this.meterBuf);
    let peak = 0;
    for (let i = 0; i < this.meterBuf.length; i++) {
      const a = Math.abs(this.meterBuf[i]);
      if (a > peak) peak = a;
    }
    return peak;
  }

  // Estimated round-trip latency in seconds (output + input).
  autoLatency() {
    if (!this.ctx) return 0;
    return (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0) + (this.inputLatency || 0);
  }

  startRecording() {
    this.recChunks = [];
    this.recStartTime = null;
    this.recorder.port.postMessage('start');
  }

  stopRecording() {
    return new Promise((resolve) => {
      this.onStopped = () => {
        const total = this.recChunks.reduce((n, c) => n + c.length, 0);
        const data = new Float32Array(total);
        let o = 0;
        for (const c of this.recChunks) { data.set(c, o); o += c.length; }
        this.recChunks = [];
        resolve({ data, startTime: this.recStartTime, sampleRate: this.ctx.sampleRate });
      };
      this.recorder.port.postMessage('stop');
    });
  }

  onRecorderMessage(m) {
    if (m.type === 'start') {
      this.recStartTime = m.time;
      this.onRecordStart?.(m.time);
    } else if (m.type === 'data') {
      this.recChunks.push(m.buf);
      this.onRecordData?.(m.buf);
    } else if (m.type === 'stopped') {
      this.onStopped?.();
      this.onStopped = null;
    }
  }

  // Loopback calibration: play clicks through the speaker, hear them in the mic,
  // measure the delay. Returns seconds, or null if the clicks were not detected.
  async calibrate() {
    await this.resume();
    await this.openMic({ processing: false });
    const ctx = this.ctx;
    const was = this.monitoring;
    this.setMonitoring(false);
    this.startRecording();
    const base = ctx.currentTime + 0.4;
    const times = [];
    for (let k = 0; k < 6; k++) {
      const t = base + k * 0.45;
      times.push(t);
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.frequency.value = 2000;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.9, t + 0.0005);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.03);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.04);
    }
    await new Promise((r) => setTimeout(r, (base - ctx.currentTime + 6 * 0.45 + 0.3) * 1000));
    const { data, startTime, sampleRate } = await this.stopRecording();
    this.setMonitoring(was);
    if (startTime == null) return null;

    let noise = 0;
    const pre = Math.min(data.length, Math.floor((base - startTime) * sampleRate));
    for (let i = 0; i < pre; i++) noise = Math.max(noise, Math.abs(data[i]));

    const deltas = [];
    for (const t of times) {
      const s0 = Math.floor((t - startTime) * sampleRate);
      const s1 = Math.min(data.length, s0 + Math.floor(0.4 * sampleRate));
      if (s0 < 0 || s0 >= data.length) continue;
      let max = 0;
      for (let i = s0; i < s1; i++) max = Math.max(max, Math.abs(data[i]));
      if (max < Math.max(0.02, noise * 3)) continue;
      const thr = max * 0.5;
      for (let i = s0; i < s1; i++) {
        if (Math.abs(data[i]) >= thr) { deltas.push((startTime + i / sampleRate) - t); break; }
      }
    }
    if (deltas.length < 3) return null;
    deltas.sort((a, b) => a - b);
    return deltas[Math.floor(deltas.length / 2)];
  }

  // ---------- Export ----------
  async render(project, { onlyTrackId = null } = {}) {
    const end = projectEnd(project);
    if (end <= 0) return null;
    const sr = this.sampleRate;
    const length = Math.ceil((end + 0.05) * sr);
    const off = new OfflineAudioContext(2, length, sr);
    const master = off.createGain();
    master.gain.value = onlyTrackId ? 1 : volToGain(project.masterVolume ?? UNITY);
    master.connect(off.destination);
    const anySolo = project.tracks.some((t) => t.solo);
    const nodes = new Map();
    for (const t of project.tracks) {
      if (onlyTrackId && t.id !== onlyTrackId) continue;
      const n = makeTrackChain(off, master);
      n.gain.gain.value = onlyTrackId ? volToGain(t.volume) : audibleGain(t, anySolo);
      if (n.pan) n.pan.pan.value = t.pan;
      nodes.set(t.id, n);
    }
    scheduleClips(off, project, this.buffers, 0, 0, (t) => nodes.get(t.id));
    const rendered = await off.startRendering();
    return rendered;
  }
}
