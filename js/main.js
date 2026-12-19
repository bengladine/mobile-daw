import { db, uid } from './db.js';
import { Engine, UNITY, volToDb, projectEnd } from './engine.js';
import { Timeline, computePeaks, PEAK_SPP } from './timeline.js';
import { encodeWav } from './wav.js';
import { icons, hydrateIcons, setIcon } from './icons.js';

const COLORS = ['#FF7A6B', '#FFB547', '#4FD1A5', '#5AB0FF', '#A78BFA', '#FF7AB6', '#45C8DC', '#B8D86B'];
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------------------------------------------------------------- settings
const SETTINGS_KEY = 'overdub.settings';
const settings = Object.assign(
  { snap: true, monitoring: false, voiceProcessing: false, latencyMode: 'auto', latencyMs: 0, metroVolume: 0.7 },
  JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'),
);
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

// ---------------------------------------------------------------- app state
const engine = new Engine();
engine.metro.volume = settings.metroVolume;
engine.monitoring = settings.monitoring;

const state = {
  project: null,
  selected: null,
  zoom: 40,
  scrollX: 0,
  playhead: 0,
  recording: null,
  scrubbing: false,
  view: 'tracks',
  undo: [],
  redo: [],
};

const peaks = new Map();

const app = {
  state,
  settings,
  engine,
  peaks,
  headerWidth: () => $('.corner').offsetWidth || 112,
  contentEnd: () => Math.max(state.project ? projectEnd(state.project) : 0, state.playhead),
  select,
  seek,
  scrub,
  beginEdit,
  endEdit,
};

const timeline = new Timeline(app, {
  ruler: $('#ruler'),
  lanes: $('#lanes'),
  scroll: $('#tracksScroll'),
  playhead: $('#playhead'),
  root: $('#timeline'),
});

// ---------------------------------------------------------------- helpers
function toast(msg, ms = 2600) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), ms);
}

function showLoading(text) {
  $('#loadingText').textContent = text;
  $('#loading').hidden = false;
}
function hideLoading() { $('#loading').hidden = true; }

function fmtTime(t, tenths = true) {
  t = Math.max(0, t);
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  if (!tenths) return `${m}:${String(Math.floor(s)).padStart(2, '0')}`;
  const ss = Math.floor(s);
  const d = Math.floor((s - ss) * 10);
  return `${m}:${String(ss).padStart(2, '0')}.${d}`;
}

function fmtDb(v) {
  const d = volToDb(v);
  if (!isFinite(d) || d < -59.9) return '-inf';
  return `${d > 0.05 ? '+' : ''}${d.toFixed(1)} dB`;
}

function fmtPan(p) {
  const n = Math.round(p * 100);
  if (n === 0) return 'C';
  return n < 0 ? `L${-n}` : `R${n}`;
}

function fmtDate(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

function latency() {
  return settings.latencyMode === 'manual' ? settings.latencyMs / 1000 : engine.autoLatency();
}

function nextColor(p) {
  const used = new Set(p.tracks.map((t) => t.color));
  return COLORS.find((c) => !used.has(c)) || COLORS[p.tracks.length % COLORS.length];
}

function newTrack(p, name) {
  let n = p.tracks.length + 1;
  while (p.tracks.some((t) => t.name === `Track ${n}`)) n++;
  const t = {
    id: uid(), name: name || `Track ${n}`, color: nextColor(p),
    volume: UNITY, pan: 0, mute: false, solo: false, armed: false, clips: [],
  };
  p.tracks.push(t);
  return t;
}

function createProject(name) {
  const p = {
    id: uid(), name, created: Date.now(), updated: Date.now(),
    bpm: 100, beatsPerBar: 4, metronome: false, countIn: 1, masterVolume: UNITY,
    takeCount: 0, tracks: [], view: null,
  };
  const t = newTrack(p);
  t.armed = true;
  return p;
}

const armedTrack = () => state.project.tracks.find((t) => t.armed);
const findClip = (id) => {
  for (const t of state.project.tracks) {
    const c = t.clips.find((c) => c.id === id);
    if (c) return { track: t, clip: c };
  }
  return null;
};

// Put a clip on a track; whatever it overlaps is trimmed away (newest wins).
function placeClip(track, clip) {
  const s = clip.start, e = clip.start + clip.duration;
  const out = [];
  for (const c of track.clips) {
    if (c === clip || c.id === clip.id) continue;
    const cs = c.start, ce = c.start + c.duration;
    if (ce <= s + 1e-6 || cs >= e - 1e-6) { out.push(c); continue; }
    if (cs >= s && ce <= e) continue; // fully covered
    if (cs < s && ce > e) {
      out.push({ ...c, duration: s - cs });
      const cut = e - cs;
      out.push({ ...c, id: uid(), start: e, offset: c.offset + cut, duration: c.duration - cut });
      continue;
    }
    if (cs < s) { out.push({ ...c, duration: s - cs }); continue; }
    const cut = e - cs;
    out.push({ ...c, start: e, offset: c.offset + cut, duration: c.duration - cut });
  }
  out.push(clip);
  out.sort((a, b) => a.start - b.start);
  track.clips = out;
}

// ---------------------------------------------------------------- persistence & undo
let saveTimer;
function save(now = false) {
  const p = state.project;
  if (!p) return;
  p.updated = Date.now();
  p.view = { zoom: state.zoom, scrollX: state.scrollX, playhead: state.playhead };
  clearTimeout(saveTimer);
  const doSave = () => db.saveProject(JSON.parse(JSON.stringify(p))).catch(() => toast('Could not save project'));
  if (now) return doSave();
  saveTimer = setTimeout(doSave, 400);
}

function snapshot() {
  const { id, created, updated, view, ...rest } = state.project;
  return JSON.stringify(rest);
}

function pushUndo(snap = snapshot()) {
  state.undo.push(snap);
  if (state.undo.length > 60) state.undo.shift();
  state.redo = [];
}

function restore(snap) {
  Object.assign(state.project, JSON.parse(snap));
  if (state.selected && !findClip(state.selected)) state.selected = null;
  changed();
}

function undo() {
  if (state.recording || !state.undo.length) return;
  state.redo.push(snapshot());
  restore(state.undo.pop());
}

function redo() {
  if (state.recording || !state.redo.length) return;
  state.undo.push(snapshot());
  restore(state.redo.pop());
}

function commit(fn, { restart = true } = {}) {
  pushUndo();
  fn();
  changed({ restart });
}

function changed({ restart = true } = {}) {
  save();
  renderHeaders();
  timeline.resize();
  engine.applyMix(state.project);
  if (state.view === 'mix') renderMixer();
  updateChrome();
  if (restart && engine.playing && !state.recording) engine.play(state.project, Math.max(0, engine.position));
}

// ---------------------------------------------------------------- clip editing (called by timeline)
function select(id) {
  state.selected = id;
  updateChrome();
  timeline.draw();
}

let editSnap = null;
function beginEdit() { editSnap = snapshot(); }
function endEdit(clip, track) {
  placeClip(track, clip);
  const snap = editSnap;
  editSnap = null;
  if (snap && snap !== snapshot()) {
    pushUndo(snap);
    changed();
  } else timeline.draw();
}

function clipAction(action) {
  const found = state.selected && findClip(state.selected);
  if (!found || state.recording) return;
  const { track, clip } = found;
  if (action === 'delete') {
    commit(() => { track.clips = track.clips.filter((c) => c !== clip); state.selected = null; });
  } else if (action === 'duplicate') {
    commit(() => {
      const copy = { ...clip, id: uid(), start: clip.start + clip.duration };
      placeClip(track, copy);
      state.selected = copy.id;
    });
  } else if (action === 'split') {
    const t = state.playhead;
    if (t <= clip.start + 0.01 || t >= clip.start + clip.duration - 0.01) {
      toast('Move the playhead over the clip to split it');
      return;
    }
    commit(() => {
      const cut = t - clip.start;
      const right = { ...clip, id: uid(), start: t, offset: clip.offset + cut, duration: clip.duration - cut };
      clip.duration = cut;
      placeClip(track, right);
      state.selected = right.id;
    });
  }
}

// ---------------------------------------------------------------- transport
function seek(t) {
  state.playhead = Math.max(0, t);
  if (engine.playing && !state.recording) engine.play(state.project, state.playhead);
  updateTime();
  timeline.updatePlayhead();
}

function scrub(t, final) {
  state.scrubbing = !final;
  state.playhead = Math.max(0, t);
  if (final && engine.playing && !state.recording) engine.play(state.project, state.playhead);
  updateTime();
  timeline.updatePlayhead();
}

async function togglePlay() {
  if (state.recording) return stopRecording();
  await engine.resume();
  if (engine.playing) {
    engine.stop();
    state.playhead = Math.max(0, engine.position);
  } else {
    engine.metro.on = state.project.metronome;
    engine.play(state.project, state.playhead);
  }
  startLoop();
  updateChrome();
  save();
}

function goToStart() {
  if (state.recording) return;
  seek(0);
  timeline.setScroll(0);
}

let wakeLock = null;

async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('Recording needs a secure (https) connection');
    return;
  }
  await engine.resume();
  const p = state.project;
  let track = armedTrack();
  if (!track) {
    commit(() => { track = newTrack(p); track.armed = true; }, { restart: false });
  }
  try {
    await engine.openMic({ processing: settings.voiceProcessing });
  } catch (err) {
    toast('Microphone access was blocked. Allow it in your browser settings.', 4000);
    return;
  }
  const wasPlaying = engine.playing;
  const punch = wasPlaying ? Math.max(0, engine.position) : state.playhead;
  const rec = {
    trackId: track.id, punch, startPos: null, samples: 0, sampleRate: engine.sampleRate,
    peaks: new Float32Array(4096), peakCount: 0, acc: { mn: 1, mx: -1, n: 0 },
  };
  state.recording = rec;
  state.selected = null;
  engine.onRecordStart = (time) => { rec.startPos = engine.posAt(time) - latency(); };
  engine.onRecordData = (buf) => {
    rec.samples += buf.length;
    const a = rec.acc;
    for (let i = 0; i < buf.length; i++) {
      const s = buf[i];
      if (s < a.mn) a.mn = s;
      if (s > a.mx) a.mx = s;
      if (++a.n === PEAK_SPP) {
        if (rec.peakCount * 2 + 2 > rec.peaks.length) {
          const bigger = new Float32Array(rec.peaks.length * 2);
          bigger.set(rec.peaks);
          rec.peaks = bigger;
        }
        rec.peaks[rec.peakCount * 2] = a.mn;
        rec.peaks[rec.peakCount * 2 + 1] = a.mx;
        rec.peakCount++;
        a.mn = 1; a.mx = -1; a.n = 0;
      }
    }
  };
  engine.metro.on = p.metronome;
  engine.startRecording();
  if (!wasPlaying) {
    const spb = 60 / p.bpm;
    const countIn = (p.countIn || 0) * (p.beatsPerBar || 4) * spb;
    engine.play(p, punch - countIn, { countInEnd: punch });
  } else {
    engine.metro.countInEnd = -Infinity;
  }
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
  startLoop();
  updateChrome();
  timeline.draw();
}

async function stopRecording() {
  const rec = state.recording;
  if (!rec || rec.stopping) return;
  rec.stopping = true;
  const result = await engine.stopRecording();
  engine.stop();
  engine.onRecordData = null;
  engine.onRecordStart = null;
  state.recording = null;
  try { wakeLock?.release(); } catch { /* ignore */ }
  wakeLock = null;

  const { data, startTime, sampleRate } = result;
  if (startTime != null && data.length) {
    let start = engine.posAt(startTime) - latency();
    let offset = Math.max(0, rec.punch - start);
    start += offset;
    let duration = data.length / sampleRate - offset;
    if (start < 0) { offset -= start; duration += start; start = 0; }
    if (duration >= 0.05) {
      const buffer = engine.ctx.createBuffer(1, data.length, sampleRate);
      buffer.copyToChannel(data, 0);
      const audioId = uid();
      engine.buffers.set(audioId, buffer);
      peaks.set(audioId, computePeaks(buffer));
      const p = state.project;
      try {
        await db.saveAudio({ id: audioId, projectId: p.id, blob: encodeWav([data], sampleRate), created: Date.now() });
      } catch {
        toast('Could not store the recording. Storage may be full.', 4000);
      }
      const track = p.tracks.find((t) => t.id === rec.trackId) || p.tracks[0];
      commit(() => {
        p.takeCount = (p.takeCount || 0) + 1;
        placeClip(track, { id: uid(), audioId, start, offset, duration, name: `Take ${p.takeCount}` });
      }, { restart: false });
    } else toast('Take too short');
  }
  state.playhead = rec.punch;
  if (timeline.xOf(rec.punch) < 0) timeline.setScroll(rec.punch - 1);
  updateChrome();
  timeline.draw();
}

function toggleRecord() {
  if (state.recording) stopRecording();
  else startRecording();
}

// ---------------------------------------------------------------- render loop
let looping = false;
function startLoop() {
  if (looping) return;
  looping = true;
  requestAnimationFrame(frame);
}

function frame() {
  const p = state.project;
  if (!p) { looping = false; return; }
  if (engine.playing && !state.scrubbing) {
    const pos = engine.position;
    state.playhead = Math.max(0, pos);
    timeline.follow();
    if (!state.recording && !p.metronome && pos > projectEnd(p) + 0.6 && projectEnd(p) > 0) {
      engine.stop();
      state.playhead = projectEnd(p);
      updateChrome();
    }
  }
  if (state.recording) timeline.draw();
  else timeline.updatePlayhead();
  updateTime();
  updateMeter();
  if (engine.playing || state.recording || engine.micOpen) requestAnimationFrame(frame);
  else looping = false;
}

let meterLevel = 0;
function updateMeter() {
  const el = document.querySelector('.th.armed .th-meter i');
  if (!el) return;
  const lvl = engine.micOpen ? engine.inputLevel() : 0;
  meterLevel = Math.max(lvl, meterLevel * 0.9);
  const db = 20 * Math.log10(Math.max(meterLevel, 1e-5));
  const w = Math.max(0, Math.min(1, (db + 54) / 54));
  el.style.transform = `scaleX(${w})`;
  el.classList.toggle('hot', meterLevel > 0.89);
}

// ---------------------------------------------------------------- UI: chrome
function updateTime() {
  const p = state.project;
  if (!p) return;
  const spb = 60 / p.bpm;
  const bpb = p.beatsPerBar || 4;
  const rec = state.recording;
  const pos = engine.playing ? engine.position : state.playhead;
  $('#timeMain').textContent = fmtTime(Math.max(0, pos));
  let sub;
  if (rec && pos < rec.punch - 1e-3) {
    const beatsLeft = Math.ceil((rec.punch - pos) / spb - 1e-6);
    sub = `Count-in ${beatsLeft}`;
  } else {
    const beats = Math.floor(Math.max(0, pos) / spb + 1e-6);
    sub = `${Math.floor(beats / bpb) + 1}.${(beats % bpb) + 1}`;
  }
  const subEl = $('#timeSub');
  if (subEl.textContent !== sub) subEl.textContent = sub;
}

function updateChrome() {
  const p = state.project;
  if (!p) return;
  const playing = engine.playing;
  const rec = !!state.recording;
  const playBtn = $('#playBtn');
  const want = playing ? 'stop' : 'play';
  if (playBtn.dataset.icon !== want) setIcon(playBtn, want);
  playBtn.setAttribute('aria-label', playing ? 'Stop' : 'Play');
  $('#recBtn').classList.toggle('on', rec);
  $('#recBtn').setAttribute('aria-label', rec ? 'Stop recording' : 'Record');
  $('#metroBtn').classList.toggle('on', !!p.metronome);
  $('#mixBtn').classList.toggle('on', state.view === 'mix');
  $('#undoBtn').disabled = !state.undo.length || rec;
  $('#redoBtn').disabled = !state.redo.length || rec;
  $('#tempoLabel').textContent = `${p.bpm} BPM`;
  $('#projectName').textContent = p.name;
  $('#clipBar').hidden = !state.selected || rec || state.view !== 'tracks';
  const hasClips = p.tracks.some((t) => t.clips.length);
  $('#emptyHint').hidden = hasClips || rec || state.view !== 'tracks';
  document.body.classList.toggle('is-recording', rec);
  updateTime();
}

function renderHeaders() {
  const p = state.project;
  $('#headers').innerHTML = p.tracks.map((t) => `
    <div class="th${t.armed ? ' armed' : ''}" data-id="${t.id}" style="--c:${t.color}">
      <button class="th-name" data-act="edit"><span class="th-dot"></span><span class="th-label">${esc(t.name)}</span></button>
      <div class="th-btns">
        <button class="tb tb-m${t.mute ? ' on' : ''}" data-act="mute" aria-label="Mute">M</button>
        <button class="tb tb-s${t.solo ? ' on' : ''}" data-act="solo" aria-label="Solo">S</button>
        <button class="tb tb-r${t.armed ? ' on' : ''}" data-act="arm" aria-label="Arm for recording"><span></span></button>
      </div>
      <div class="th-meter"><i></i></div>
    </div>`).join('');
}

async function trackAction(track, act) {
  if (act === 'edit') return openTrackSheet(track);
  if (act === 'mute') commit(() => { track.mute = !track.mute; }, { restart: false });
  else if (act === 'solo') commit(() => { track.solo = !track.solo; }, { restart: false });
  else if (act === 'arm') {
    if (state.recording) return;
    const on = !track.armed;
    state.project.tracks.forEach((t) => { t.armed = false; });
    track.armed = on;
    changed({ restart: false });
    if (on) {
      try {
        await engine.resume();
        await engine.openMic({ processing: settings.voiceProcessing });
        startLoop();
      } catch {
        toast('Microphone access was blocked. Allow it in your browser settings.', 4000);
      }
    } else engine.closeMic();
  }
}

// ---------------------------------------------------------------- mixer view
function stripHtml(t) {
  return `
    <div class="strip" data-id="${t.id}" style="--c:${t.color}">
      <div class="strip-head">
        <span class="th-dot"></span><span class="strip-name">${esc(t.name)}</span>
        <button class="tb tb-m${t.mute ? ' on' : ''}" data-act="mute">M</button>
        <button class="tb tb-s${t.solo ? ' on' : ''}" data-act="solo">S</button>
      </div>
      ${sliderRows(t)}
    </div>`;
}

function sliderRows(t) {
  return `
    <label class="slider-row"><span class="slider-label">Volume</span>
      <input type="range" min="0" max="1" step="0.001" value="${t.volume}" data-k="volume">
      <output class="slider-val" data-reset="volume">${fmtDb(t.volume)}</output></label>
    <label class="slider-row"><span class="slider-label">Pan</span>
      <input type="range" min="-1" max="1" step="0.01" value="${t.pan}" data-k="pan" class="bipolar">
      <output class="slider-val" data-reset="pan">${fmtPan(t.pan)}</output></label>`;
}

function renderMixer() {
  const p = state.project;
  const m = $('#mixer');
  m.innerHTML = `
    <div class="strip master">
      <div class="strip-head"><span class="strip-name">Master</span></div>
      <label class="slider-row"><span class="slider-label">Volume</span>
        <input type="range" min="0" max="1" step="0.001" value="${p.masterVolume}" data-k="masterVolume">
        <output class="slider-val" data-reset="masterVolume">${fmtDb(p.masterVolume)}</output></label>
    </div>
    ${p.tracks.map(stripHtml).join('')}`;
  paintSliders(m);
}

// Filled portion of range inputs (WebKit has no native "progress" styling).
function paintSlider(input) {
  const min = parseFloat(input.min), max = parseFloat(input.max), v = parseFloat(input.value);
  const pct = ((v - min) / (max - min)) * 100;
  if (input.classList.contains('bipolar')) {
    const a = Math.min(50, pct), b = Math.max(50, pct);
    input.style.setProperty('--a', a + '%');
    input.style.setProperty('--b', b + '%');
  } else input.style.setProperty('--p', pct + '%');
}
function paintSliders(root) { root.querySelectorAll('input[type=range]').forEach(paintSlider); }
document.addEventListener('input', (e) => { if (e.target.matches?.('input[type=range]')) paintSlider(e.target); });

// Shared slider handling for mixer and track sheet.
function bindSliders(root, getTarget) {
  let pushed = false;
  root.addEventListener('input', (e) => {
    const input = e.target.closest('input[type=range][data-k]');
    if (!input) return;
    const target = getTarget(input);
    if (!target) return;
    if (!pushed) { pushUndo(); pushed = true; }
    const k = input.dataset.k;
    target[k] = parseFloat(input.value);
    const out = input.parentElement.querySelector('output');
    if (out) out.textContent = k === 'pan' ? fmtPan(target[k]) : fmtDb(target[k]);
    engine.applyMix(state.project);
    updateChrome();
  });
  root.addEventListener('change', (e) => {
    if (e.target.matches('input[type=range]')) { pushed = false; save(); }
  });
  root.addEventListener('dblclick', (e) => {
    const out = e.target.closest('output[data-reset]');
    if (!out) return;
    const input = out.parentElement.querySelector('input');
    const target = getTarget(input);
    const k = out.dataset.reset;
    pushUndo();
    target[k] = k === 'pan' ? 0 : UNITY;
    input.value = target[k];
    paintSlider(input);
    out.textContent = k === 'pan' ? fmtPan(0) : fmtDb(UNITY);
    engine.applyMix(state.project);
    save();
  });
}

function setView(v) {
  state.view = v;
  $('#timeline').hidden = v !== 'tracks';
  $('#mixer').hidden = v !== 'mix';
  if (v === 'mix') renderMixer();
  else timeline.resize();
  updateChrome();
}

// ---------------------------------------------------------------- sheets
let sheetClose = null;
let sheetHideTimer = null;
function openSheet({ title, body, onOpen, onClose, wide = false }) {
  clearTimeout(sheetHideTimer);
  const sheet = $('#sheet');
  sheet.classList.toggle('wide', wide);
  sheet.innerHTML = `
    <div class="sheet-grab"></div>
    <div class="sheet-head"><h2>${esc(title)}</h2><button class="icon-btn" data-close aria-label="Close">${icons.close}</button></div>
    <div class="sheet-body">${body}</div>`;
  hydrateIcons(sheet);
  paintSliders(sheet);
  sheet.hidden = false;
  $('#sheetBackdrop').hidden = false;
  requestAnimationFrame(() => { sheet.classList.add('open'); $('#sheetBackdrop').classList.add('open'); });
  sheetClose = onClose || null;
  onOpen?.(sheet);
}

function closeSheet() {
  const sheet = $('#sheet');
  if (sheet.hidden) return;
  sheet.classList.remove('open');
  $('#sheetBackdrop').classList.remove('open');
  const fn = sheetClose;
  sheetClose = null;
  sheetHideTimer = setTimeout(() => { sheet.hidden = true; $('#sheetBackdrop').hidden = true; sheet.innerHTML = ''; }, 220);
  fn?.();
}

function confirmSheet(title, message, okLabel = 'Delete') {
  return new Promise((resolve) => {
    let answered = false;
    openSheet({
      title,
      body: `<p class="sheet-text">${esc(message)}</p>
        <div class="sheet-actions"><button class="btn" data-no>Cancel</button><button class="btn btn-danger" data-yes>${esc(okLabel)}</button></div>`,
      onOpen: (s) => {
        s.querySelector('[data-no]').onclick = () => closeSheet();
        s.querySelector('[data-yes]').onclick = () => { answered = true; closeSheet(); resolve(true); };
      },
      onClose: () => { if (!answered) resolve(false); },
    });
  });
}

function promptSheet(title, value, okLabel = 'Save') {
  return new Promise((resolve) => {
    let done = false;
    openSheet({
      title,
      body: `<form class="prompt-form"><input class="text-input" type="text" maxlength="60" value="${esc(value)}" autocomplete="off">
        <div class="sheet-actions"><button type="button" class="btn" data-no>Cancel</button><button class="btn btn-primary" type="submit">${esc(okLabel)}</button></div></form>`,
      onOpen: (s) => {
        const input = s.querySelector('input');
        setTimeout(() => { input.focus(); input.select(); }, 60);
        s.querySelector('[data-no]').onclick = () => closeSheet();
        s.querySelector('form').onsubmit = (e) => {
          e.preventDefault();
          const v = input.value.trim();
          if (!v) return;
          done = true;
          closeSheet();
          resolve(v);
        };
      },
      onClose: () => { if (!done) resolve(null); },
    });
  });
}

function openTrackSheet(track) {
  openSheet({
    title: 'Track',
    body: `
      <div class="field"><input class="text-input" type="text" maxlength="40" value="${esc(track.name)}" data-name></div>
      <div class="swatches">${COLORS.map((c) => `<button class="swatch${c === track.color ? ' on' : ''}" style="--c:${c}" data-color="${c}" aria-label="Colour"></button>`).join('')}</div>
      <div class="group">${sliderRows(track)}</div>
      <div class="list">
        <button class="list-item" data-dup><span data-icon="copy"></span>Duplicate track</button>
        <button class="list-item danger" data-del><span data-icon="trash"></span>Delete track</button>
      </div>`,
    onOpen: (s) => {
      const nameInput = s.querySelector('[data-name]');
      const commitName = () => {
        const v = nameInput.value.trim();
        if (v && v !== track.name) commit(() => { track.name = v; }, { restart: false });
      };
      nameInput.addEventListener('change', commitName);
      nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') nameInput.blur(); });
      s.querySelectorAll('[data-color]').forEach((b) => {
        b.onclick = () => {
          commit(() => { track.color = b.dataset.color; }, { restart: false });
          s.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('on', x === b));
        };
      });
      bindSliders(s.querySelector('.sheet-body'), () => track);
      s.querySelector('[data-dup]').onclick = () => {
        closeSheet();
        commit(() => {
          const p = state.project;
          const copy = JSON.parse(JSON.stringify(track));
          copy.id = uid();
          copy.name = `${track.name} copy`;
          copy.armed = false;
          copy.color = nextColor(p);
          copy.clips.forEach((c) => { c.id = uid(); });
          p.tracks.splice(p.tracks.indexOf(track) + 1, 0, copy);
        });
      };
      s.querySelector('[data-del]').onclick = async () => {
        closeSheet();
        await new Promise((r) => setTimeout(r, 230));
        if (track.clips.length && !(await confirmSheet('Delete track?', `"${track.name}" and its recordings will be removed. You can undo this.`))) return;
        commit(() => {
          state.project.tracks = state.project.tracks.filter((t) => t !== track);
          if (state.selected && !findClip(state.selected)) state.selected = null;
          if (track.armed) engine.closeMic();
        });
      };
    },
    onClose: () => {
      const v = $('#sheet [data-name]')?.value.trim();
      if (v && v !== track.name) commit(() => { track.name = v; }, { restart: false });
    },
  });
}

function toggleHtml(key, on, label, sub) {
  return `<label class="toggle-row"><span><span class="row-title">${label}</span>${sub ? `<span class="row-sub">${sub}</span>` : ''}</span>
    <input type="checkbox" class="switch" data-toggle="${key}"${on ? ' checked' : ''}></label>`;
}

function latencyLabel() {
  const ms = Math.round(latency() * 1000);
  return settings.latencyMode === 'manual' ? `${ms} ms` : `Auto, ${ms} ms`;
}

function openSettingsSheet() {
  const p = state.project;
  openSheet({
    title: 'Project',
    body: `
      <div class="group">
        <div class="stepper-row"><span class="row-title">Tempo</span>
          <div class="stepper"><button data-step="bpm:-1">${icons.minus}</button><input type="number" inputmode="numeric" min="30" max="300" value="${p.bpm}" data-num="bpm"><button data-step="bpm:1">${icons.plus}</button></div></div>
        <div class="stepper-row"><span class="row-title">Beats per bar</span>
          <div class="stepper"><button data-step="beatsPerBar:-1">${icons.minus}</button><input type="number" inputmode="numeric" min="1" max="12" value="${p.beatsPerBar}" data-num="beatsPerBar"><button data-step="beatsPerBar:1">${icons.plus}</button></div></div>
        <div class="seg-row"><span class="row-title">Count-in</span>
          <div class="seg">${[0, 1, 2].map((n) => `<button data-countin="${n}" class="${p.countIn === n ? 'on' : ''}">${n === 0 ? 'Off' : n === 1 ? '1 bar' : '2 bars'}</button>`).join('')}</div></div>
        <label class="slider-row"><span class="slider-label">Click level</span>
          <input type="range" min="0" max="1" step="0.01" value="${settings.metroVolume}" data-metro-vol><output class="slider-val">${Math.round(settings.metroVolume * 100)}%</output></label>
      </div>

      <h3 class="group-title">Recording</h3>
      <div class="group">
        ${toggleHtml('monitoring', settings.monitoring, 'Hear yourself', 'Plays your mic back while recording. Use headphones.')}
        ${toggleHtml('voiceProcessing', settings.voiceProcessing, 'Voice processing', 'Noise and echo reduction. Off gives the most natural sound.')}
        ${toggleHtml('snap', settings.snap, 'Snap to beats', 'When moving and trimming clips.')}
        <div class="stepper-row"><span><span class="row-title">Latency offset</span><span class="row-sub" data-lat-label>${latencyLabel()}</span></span>
          <div class="stepper"><button data-lat="-5">${icons.minus}</button><button class="text-btn" data-calibrate>Calibrate</button><button data-lat="5">${icons.plus}</button></div></div>
        <p class="hint">If new takes sound late, calibrate with the speaker on and headphones unplugged, in a quiet room.</p>
      </div>

      <h3 class="group-title">Audio</h3>
      <div class="list">
        <button class="list-item" data-export="mix"><span data-icon="share"></span>Export mixdown<span class="list-sub">WAV</span></button>
        <button class="list-item" data-export="stems"><span data-icon="tracks"></span>Export tracks separately<span class="list-sub">WAV</span></button>
        <button class="list-item" data-import><span data-icon="import"></span>Import audio file</button>
      </div>`,
    onOpen: (s) => {
      const setNum = (k, v) => {
        const lim = k === 'bpm' ? [30, 300] : [1, 12];
        v = Math.round(Math.min(lim[1], Math.max(lim[0], v)));
        if (!isFinite(v)) return;
        p[k] = v;
        s.querySelector(`[data-num="${k}"]`).value = v;
        save();
        updateChrome();
        timeline.draw();
      };
      s.querySelectorAll('[data-step]').forEach((b) => {
        b.onclick = () => { const [k, d] = b.dataset.step.split(':'); setNum(k, p[k] + Number(d)); };
      });
      s.querySelectorAll('[data-num]').forEach((inp) => { inp.onchange = () => setNum(inp.dataset.num, parseFloat(inp.value)); });
      s.querySelectorAll('[data-countin]').forEach((b) => {
        b.onclick = () => {
          p.countIn = Number(b.dataset.countin);
          s.querySelectorAll('[data-countin]').forEach((x) => x.classList.toggle('on', x === b));
          save();
        };
      });
      const mv = s.querySelector('[data-metro-vol]');
      mv.oninput = () => {
        settings.metroVolume = parseFloat(mv.value);
        engine.metro.volume = settings.metroVolume;
        mv.nextElementSibling.textContent = `${Math.round(settings.metroVolume * 100)}%`;
        saveSettings();
      };
      s.querySelectorAll('[data-toggle]').forEach((cb) => {
        cb.onchange = async () => {
          const k = cb.dataset.toggle;
          settings[k] = cb.checked;
          saveSettings();
          if (k === 'monitoring') engine.setMonitoring(cb.checked);
          if (k === 'voiceProcessing' && engine.micOpen) {
            try { await engine.openMic({ processing: cb.checked }); } catch { /* ignore */ }
          }
        };
      });
      const latLabel = s.querySelector('[data-lat-label]');
      s.querySelectorAll('[data-lat]').forEach((b) => {
        b.onclick = () => {
          const cur = Math.round(latency() * 1000);
          settings.latencyMode = 'manual';
          settings.latencyMs = Math.max(0, Math.min(1000, cur + Number(b.dataset.lat)));
          saveSettings();
          latLabel.textContent = latencyLabel();
        };
      });
      s.querySelector('[data-calibrate]').onclick = async (e) => {
        if (state.recording || engine.playing) return;
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Listening';
        try {
          const wasOpen = engine.micOpen;
          const res = await engine.calibrate();
          if (!wasOpen && !armedTrack()) engine.closeMic();
          if (res == null) toast('Could not hear the test clicks. Turn the volume up and try again.', 4000);
          else {
            settings.latencyMode = 'manual';
            settings.latencyMs = Math.round(res * 1000);
            saveSettings();
            toast(`Latency set to ${settings.latencyMs} ms`);
          }
        } catch {
          toast('Microphone access was blocked.');
        }
        btn.disabled = false;
        btn.textContent = 'Calibrate';
        latLabel.textContent = latencyLabel();
      };
      s.querySelector('[data-export="mix"]').onclick = () => { closeSheet(); exportAudio(false); };
      s.querySelector('[data-export="stems"]').onclick = () => { closeSheet(); exportAudio(true); };
      s.querySelector('[data-import]').onclick = () => { closeSheet(); $('#fileInput').click(); };
    },
  });
}

// ---------------------------------------------------------------- export / import
const safeName = (s) => s.replace(/[\\/:*?"<>|]+/g, '').trim() || 'Overdub';

async function exportAudio(stems) {
  const p = state.project;
  if (projectEnd(p) <= 0) { toast('Nothing to export yet'); return; }
  if (engine.playing) await togglePlay();
  showLoading('Rendering');
  try {
    const files = [];
    const toFile = (buf, name) => {
      const chans = [];
      for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
      return new File([encodeWav(chans, buf.sampleRate)], `${safeName(name)}.wav`, { type: 'audio/wav' });
    };
    if (stems) {
      for (const t of p.tracks) {
        if (!t.clips.length) continue;
        const buf = await engine.render(p, { onlyTrackId: t.id });
        if (buf) files.push(toFile(buf, `${p.name} - ${t.name}`));
      }
    } else {
      const buf = await engine.render(p);
      if (buf) files.push(toFile(buf, p.name));
    }
    hideLoading();
    showExportReady(files);
  } catch (err) {
    hideLoading();
    toast('Export failed');
    console.error(err);
  }
}

function showExportReady(files) {
  const canShare = !!(navigator.canShare && navigator.canShare({ files }));
  const size = files.reduce((n, f) => n + f.size, 0) / 1048576;
  openSheet({
    title: 'Export ready',
    body: `<p class="sheet-text">${files.length === 1 ? esc(files[0].name) : `${files.length} files`} &middot; ${size.toFixed(1)} MB</p>
      <div class="sheet-actions">
        <button class="btn" data-dl>${icons.download}Save</button>
        ${canShare ? `<button class="btn btn-primary" data-share>${icons.share}Share</button>` : ''}
      </div>`,
    onOpen: (s) => {
      s.querySelector('[data-dl]').onclick = () => {
        files.forEach((f, i) => setTimeout(() => {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(f);
          a.download = f.name;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        }, i * 400));
        closeSheet();
      };
      const sh = s.querySelector('[data-share]');
      if (sh) sh.onclick = async () => {
        try { await navigator.share({ files, title: state.project.name }); closeSheet(); } catch { /* cancelled */ }
      };
    },
  });
}

async function importFile(file) {
  const p = state.project;
  showLoading('Importing');
  try {
    const buffer = await engine.decode(await file.arrayBuffer());
    const audioId = uid();
    await db.saveAudio({ id: audioId, projectId: p.id, blob: file, created: Date.now() });
    engine.buffers.set(audioId, buffer);
    peaks.set(audioId, computePeaks(buffer));
    const name = file.name.replace(/\.[^.]+$/, '').slice(0, 40) || 'Audio';
    commit(() => {
      const t = newTrack(p, name);
      t.clips.push({ id: uid(), audioId, start: state.playhead, offset: 0, duration: buffer.duration, name });
    });
  } catch (err) {
    toast('That file could not be read');
  }
  hideLoading();
}

// ---------------------------------------------------------------- projects screen
async function renderProjects() {
  const list = (await db.listProjects()).sort((a, b) => b.updated - a.updated);
  const el = $('#projectList');
  if (!list.length) {
    el.innerHTML = `<div class="projects-empty"><div class="empty-art">${icons.tracks}</div>
      <p>No projects yet</p><p class="sub">Create one and start layering takes.</p></div>`;
    return;
  }
  el.innerHTML = list.map((p) => {
    const dur = projectEnd(p);
    const bars = p.tracks.slice(0, 4).map((t, i) => {
      const w = 40 + ((i * 37 + t.name.length * 13) % 55);
      return `<i style="--c:${t.color};width:${w}%;margin-left:${(i * 17) % 30}%"></i>`;
    }).join('');
    return `<div class="proj" data-id="${p.id}">
      <button class="proj-main" data-act="open">
        <span class="proj-art">${bars}</span>
        <span class="proj-text"><span class="proj-name">${esc(p.name)}</span>
        <span class="proj-meta">${p.tracks.length} track${p.tracks.length === 1 ? '' : 's'} &middot; ${fmtTime(dur, false)} &middot; ${fmtDate(p.updated)}</span></span>
      </button>
      <button class="icon-btn" data-act="menu" aria-label="Options">${icons.more}</button>
    </div>`;
  }).join('');
}

async function newProject() {
  const list = await db.listProjects();
  let n = list.length + 1;
  while (list.some((p) => p.name === `Session ${n}`)) n++;
  const p = createProject(`Session ${n}`);
  await db.saveProject(p);
  navigator.storage?.persist?.().catch(() => {});
  openProject(p.id);
}

async function projectMenu(id) {
  const p = await db.getProject(id);
  if (!p) return;
  openSheet({
    title: p.name,
    body: `<div class="list">
      <button class="list-item" data-a="rename"><span data-icon="edit"></span>Rename</button>
      <button class="list-item" data-a="dup"><span data-icon="copy"></span>Duplicate</button>
      <button class="list-item danger" data-a="del"><span data-icon="trash"></span>Delete</button></div>`,
    onOpen: (s) => {
      s.querySelectorAll('[data-a]').forEach((b) => {
        b.onclick = async () => {
          closeSheet();
          await new Promise((r) => setTimeout(r, 230));
          const a = b.dataset.a;
          if (a === 'rename') {
            const name = await promptSheet('Rename project', p.name);
            if (name) { p.name = name; await db.saveProject(p); }
          } else if (a === 'dup') {
            showLoading('Duplicating');
            const copy = JSON.parse(JSON.stringify(p));
            copy.id = uid();
            copy.name = `${p.name} copy`;
            copy.created = copy.updated = Date.now();
            const map = new Map();
            for (const t of copy.tracks) for (const c of t.clips) {
              if (!map.has(c.audioId)) {
                const rec = await db.getAudio(c.audioId);
                if (rec) {
                  const nid = uid();
                  await db.saveAudio({ ...rec, id: nid, projectId: copy.id });
                  map.set(c.audioId, nid);
                }
              }
              c.audioId = map.get(c.audioId) || c.audioId;
            }
            await db.saveProject(copy);
            hideLoading();
          } else if (a === 'del') {
            if (await confirmSheet('Delete project?', `"${p.name}" and all its recordings will be permanently deleted.`)) {
              await db.deleteProject(p.id);
            }
          }
          renderProjects();
        };
      });
    },
  });
}

async function openProject(id) {
  showLoading('Opening');
  const p = await db.getProject(id);
  if (!p) { hideLoading(); return; }
  engine.init();
  const referenced = new Set();
  for (const t of p.tracks) for (const c of t.clips) referenced.add(c.audioId);
  let failed = 0;
  for (const aid of referenced) {
    if (engine.buffers.has(aid)) continue;
    try {
      const rec = await db.getAudio(aid);
      if (!rec) { failed++; continue; }
      const buf = await engine.decode(await rec.blob.arrayBuffer());
      engine.buffers.set(aid, buf);
      peaks.set(aid, computePeaks(buf));
    } catch { failed++; }
  }
  // Remove audio no longer used by any clip.
  try {
    const stored = await db.audioIds(p.id);
    const orphans = stored.filter((k) => !referenced.has(k));
    if (orphans.length) db.deleteAudio(orphans);
  } catch { /* ignore */ }

  Object.assign(state, { project: p, selected: null, undo: [], redo: [], recording: null, scrubbing: false });
  state.playhead = p.view?.playhead || 0;
  state.scrollX = p.view?.scrollX || 0;
  $('#screen-projects').hidden = true;
  $('#screen-editor').hidden = false;
  setView('tracks');
  renderHeaders();
  state.zoom = p.view?.zoom || Math.max(20, timeline.width / 10);
  timeline.resize();
  engine.applyMix(p);
  updateChrome();
  hideLoading();
  if (failed) toast(`${failed} recording${failed > 1 ? 's' : ''} could not be loaded`);
}

async function closeProject() {
  if (state.recording) await stopRecording();
  if (engine.playing) engine.stop();
  engine.closeMic();
  await save(true);
  state.project = null;
  // free memory from decoded audio
  engine.buffers.clear();
  peaks.clear();
  $('#screen-editor').hidden = true;
  $('#screen-projects').hidden = false;
  renderProjects();
}

// ---------------------------------------------------------------- wiring
hydrateIcons();

$('#newProject').onclick = newProject;
$('#projectList').addEventListener('click', (e) => {
  const item = e.target.closest('.proj');
  const btn = e.target.closest('[data-act]');
  if (!item || !btn) return;
  if (btn.dataset.act === 'open') openProject(item.dataset.id);
  else projectMenu(item.dataset.id);
});

$('#backBtn').onclick = closeProject;
$('#projectName').onclick = async () => {
  if (state.recording) return;
  const name = await promptSheet('Rename project', state.project.name);
  if (name) commit(() => { state.project.name = name; }, { restart: false });
};
$('#undoBtn').onclick = undo;
$('#redoBtn').onclick = redo;
$('#moreBtn').onclick = openSettingsSheet;
$('#tempoBtn').onclick = openSettingsSheet;
$('#zoomIn').onclick = () => timeline.setZoom(state.zoom * 1.5);
$('#zoomOut').onclick = () => timeline.setZoom(state.zoom / 1.5);

$('#playBtn').onclick = togglePlay;
$('#recBtn').onclick = toggleRecord;
$('#startBtn').onclick = goToStart;
$('#metroBtn').onclick = () => {
  state.project.metronome = !state.project.metronome;
  engine.metro.on = state.project.metronome;
  save();
  updateChrome();
  toast(state.project.metronome ? 'Metronome on' : 'Metronome off', 1200);
};
$('#mixBtn').onclick = () => setView(state.view === 'mix' ? 'tracks' : 'mix');

$('#addTrack').onclick = () => {
  if (state.recording) return;
  commit(() => {
    const p = state.project;
    p.tracks.forEach((t) => { t.armed = false; });
    newTrack(p).armed = true;
  }, { restart: false });
  const sc = $('#tracksScroll');
  sc.scrollTop = sc.scrollHeight;
};
$('#importBtn').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) importFile(f);
};

$('#headers').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  const row = e.target.closest('.th');
  if (!btn || !row) return;
  const track = state.project.tracks.find((t) => t.id === row.dataset.id);
  if (track) trackAction(track, btn.dataset.act);
});

$('#mixer').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  const strip = e.target.closest('.strip[data-id]');
  if (!btn || !strip) return;
  const track = state.project.tracks.find((t) => t.id === strip.dataset.id);
  if (track) trackAction(track, btn.dataset.act);
});
bindSliders($('#mixer'), (input) => {
  if (input.dataset.k === 'masterVolume') return state.project;
  const strip = input.closest('.strip[data-id]');
  return strip && state.project.tracks.find((t) => t.id === strip.dataset.id);
});

$('#clipBar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-clip]');
  if (b) clipAction(b.dataset.clip);
});

$('#sheetBackdrop').onclick = closeSheet;
$('#sheet').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeSheet(); });

// Unlock audio on first touch (iOS).
document.addEventListener('pointerdown', () => { if (state.project) engine.resume(); }, { passive: true });

document.addEventListener('keydown', (e) => {
  if (!state.project || e.target.matches('input, textarea')) return;
  if (e.key === 'Escape') return closeSheet();
  if (!$('#sheet').hidden) return;
  const mod = e.metaKey || e.ctrlKey;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'r' && !mod) toggleRecord();
  else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if (e.key === 'Delete' || e.key === 'Backspace') clipAction('delete');
  else if (e.key === 's' && !mod) clipAction('split');
  else if (e.key === 'Enter') goToStart();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && state.project) save(true);
});

renderProjects();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
