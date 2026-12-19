// Timeline: ruler + track lanes drawn on canvas, with touch/mouse gestures.

export const LANE_H = 76;
export const PEAK_SPP = 128; // samples per peak bucket
const HANDLE = 18;
const MIN_CLIP = 0.05;

export function computePeaks(buffer) {
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const n = Math.ceil(ch0.length / PEAK_SPP);
  const peaks = new Float32Array(n * 2);
  let maxAbs = 0;
  for (let b = 0; b < n; b++) {
    let mn = 1, mx = -1;
    const end = Math.min(ch0.length, (b + 1) * PEAK_SPP);
    for (let i = b * PEAK_SPP; i < end; i++) {
      const s = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      if (s < mn) mn = s;
      if (s > mx) mx = s;
    }
    peaks[b * 2] = mn;
    peaks[b * 2 + 1] = mx;
    maxAbs = Math.max(maxAbs, -mn, mx);
  }
  return { peaks, count: n, sampleRate: buffer.sampleRate, norm: Math.min(4, 0.9 / Math.max(maxAbs, 1e-4)) };
}

function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function roundRect(g, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

export class Timeline {
  constructor(app, { ruler, lanes, scroll, playhead, root }) {
    this.app = app;
    this.ruler = ruler;
    this.lanes = lanes;
    this.scroll = scroll;
    this.playheadEl = playhead;
    this.root = root;
    this.width = 0;
    this.pointers = new Map();
    this.gesture = null;
    this.pending = false;
    this.momentum = null;

    new ResizeObserver(() => this.resize()).observe(lanes.parentElement);
    this.scroll.addEventListener('scroll', () => this.updatePlayhead());
    this.bindLanes();
    this.bindRuler();
  }

  get S() { return this.app.state; }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = this.lanes.parentElement.clientWidth - this.app.headerWidth();
    this.width = Math.max(50, w);
    const tracks = this.S.project ? this.S.project.tracks.length : 0;
    const h = Math.max(1, tracks * LANE_H);
    for (const [c, ch] of [[this.lanes, h], [this.ruler, 28]]) {
      c.style.width = this.width + 'px';
      c.style.height = ch + 'px';
      c.width = Math.round(this.width * dpr);
      c.height = Math.round(ch * dpr);
    }
    this.draw();
  }

  xOf(t) { return (t - this.S.scrollX) * this.S.zoom; }
  tOf(x) { return this.S.scrollX + x / this.S.zoom; }

  setScroll(sx) {
    const max = Math.max(0, this.app.contentEnd() + 20 - this.width / this.S.zoom);
    this.S.scrollX = Math.min(Math.max(0, sx), Math.max(max, 0));
    this.draw();
  }

  setZoom(z, anchorX = this.width / 2) {
    const t = this.tOf(anchorX);
    this.S.zoom = Math.min(1200, Math.max(4, z));
    this.S.scrollX = Math.max(0, t - anchorX / this.S.zoom);
    this.draw();
  }

  draw() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.drawRuler();
      this.drawLanes();
      this.updatePlayhead();
    });
  }

  // Pick a grid step (in beats) so lines are not closer than ~minPx.
  gridStep(minPx) {
    const p = this.S.project;
    const spb = 60 / p.bpm;
    const bpb = p.beatsPerBar || 4;
    const steps = [0.25, 0.5, 1, bpb, bpb * 2, bpb * 4, bpb * 8, bpb * 16, bpb * 32];
    for (const s of steps) if (s * spb * this.S.zoom >= minPx) return s;
    return steps[steps.length - 1];
  }

  drawRuler() {
    const c = this.ruler, g = c.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = this.width, h = 28;
    g.clearRect(0, 0, w, h);
    const p = this.S.project;
    if (!p) return;
    const spb = 60 / p.bpm;
    const bpb = p.beatsPerBar || 4;
    const labelStep = Math.max(1, this.gridStep(56));
    const tickStep = this.gridStep(9);
    const first = Math.floor(this.S.scrollX / spb / tickStep) * tickStep;
    g.font = '500 11px -apple-system, system-ui, sans-serif';
    g.textBaseline = 'middle';
    for (let b = first; ; b += tickStep) {
      const x = Math.round(this.xOf(b * spb)) + 0.5;
      if (x > w) break;
      if (x < -60) continue;
      const isBar = Math.abs(b % bpb) < 1e-6;
      const isLabel = Math.abs(b % labelStep) < 1e-6 && (labelStep < bpb || isBar);
      g.strokeStyle = isLabel ? 'rgba(255,255,255,0.32)' : 'rgba(255,255,255,0.13)';
      g.beginPath();
      g.moveTo(x, isLabel ? 8 : isBar ? 16 : 20);
      g.lineTo(x, h);
      g.stroke();
      if (isLabel) {
        const bar = Math.floor(b / bpb) + 1;
        const beat = Math.round(b % bpb) + 1;
        g.fillStyle = 'rgba(235,235,240,0.62)';
        g.fillText(beat === 1 ? String(bar) : `${bar}.${beat}`, x + 4, 13);
      }
    }
    // loop of recording punch marker
    const rec = this.S.recording;
    if (rec) {
      const x = this.xOf(rec.punch);
      g.fillStyle = 'rgba(255,69,58,0.9)';
      g.fillRect(Math.max(0, x), h - 3, w, 3);
    }
  }

  drawLanes() {
    const c = this.lanes, g = c.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const p = this.S.project;
    const w = this.width;
    const h = p ? p.tracks.length * LANE_H : 0;
    g.clearRect(0, 0, w, h);
    if (!p) return;

    // grid
    const spb = 60 / p.bpm;
    const bpb = p.beatsPerBar || 4;
    const step = this.gridStep(18);
    const first = Math.floor(this.S.scrollX / spb / step) * step;
    for (let b = first; ; b += step) {
      const x = Math.round(this.xOf(b * spb)) + 0.5;
      if (x > w) break;
      if (x < 0) continue;
      const isBar = Math.abs(b % bpb) < 1e-6;
      g.fillStyle = isBar ? 'rgba(255,255,255,0.075)' : 'rgba(255,255,255,0.03)';
      g.fillRect(x - 0.5, 0, 1, h);
    }
    for (let i = 0; i <= p.tracks.length; i++) {
      g.fillStyle = 'rgba(255,255,255,0.06)';
      g.fillRect(0, i * LANE_H - 0.5, w, 1);
    }

    p.tracks.forEach((track, i) => {
      const y = i * LANE_H;
      const anySolo = p.tracks.some((t) => t.solo);
      const dim = track.mute || (anySolo && !track.solo);
      for (const clip of track.clips) this.drawClip(g, track, clip, y, dim);
      const rec = this.S.recording;
      if (rec && rec.trackId === track.id && rec.startPos != null) this.drawLiveClip(g, track, rec, y);
    });
  }

  drawClip(g, track, clip, y, dim) {
    const x0 = this.xOf(clip.start);
    const x1 = this.xOf(clip.start + clip.duration);
    if (x1 < -2 || x0 > this.width + 2) return;
    const selected = this.S.selected === clip.id;
    const color = track.color;
    const top = y + 4, hh = LANE_H - 8;
    g.save();
    g.globalAlpha = dim ? 0.38 : 1;
    roundRect(g, x0 + 0.5, top + 0.5, Math.max(2, x1 - x0 - 1), hh - 1, 6);
    g.fillStyle = hexA(color, selected ? 0.34 : 0.2);
    g.fill();
    g.lineWidth = selected ? 2 : 1;
    g.strokeStyle = selected ? '#ffffff' : hexA(color, 0.75);
    g.stroke();
    g.clip();

    // name
    const label = clip.name || '';
    if (x1 - x0 > 46 && label) {
      g.font = '600 10.5px -apple-system, system-ui, sans-serif';
      g.fillStyle = hexA(color, 0.95);
      g.textBaseline = 'top';
      g.fillText(label, Math.max(x0, 0) + 7, top + 5);
    }

    const pk = this.app.peaks.get(clip.audioId);
    if (pk) {
      g.fillStyle = hexA(color, 0.95);
      const mid = top + hh / 2 + 5;
      const half = (hh - 18) / 2;
      this.drawPeaks(g, pk.peaks, pk.count, pk.sampleRate, pk.norm, clip.offset, clip.duration, x0, mid, half);
    }
    g.restore();

    if (selected) {
      g.fillStyle = '#ffffff';
      for (const hx of [x0, x1]) {
        roundRect(g, hx - 3, top + hh / 2 - 13, 6, 26, 3);
        g.fill();
      }
    }
  }

  drawPeaks(g, peaks, count, sr, norm, offset, duration, x0, mid, half) {
    const z = this.S.zoom;
    const px0 = Math.max(0, Math.floor(x0));
    const px1 = Math.min(this.width, Math.ceil(x0 + duration * z));
    const bucketsPerSec = sr / PEAK_SPP;
    for (let px = px0; px < px1; px++) {
      const t0 = offset + (px - x0) / z;
      const t1 = t0 + 1 / z;
      let i0 = Math.floor(t0 * bucketsPerSec);
      let i1 = Math.max(i0 + 1, Math.ceil(t1 * bucketsPerSec));
      if (i0 >= count) break;
      i1 = Math.min(i1, count);
      let mn = 0, mx = 0;
      for (let i = i0; i < i1; i++) {
        const a = peaks[i * 2], b = peaks[i * 2 + 1];
        if (a < mn) mn = a;
        if (b > mx) mx = b;
      }
      const top = mid - Math.min(1, mx * norm) * half;
      const bot = mid - Math.max(-1, mn * norm) * half;
      g.fillRect(px, top, 1, Math.max(1, bot - top));
    }
  }

  drawLiveClip(g, track, rec, y) {
    const sr = rec.sampleRate;
    const len = rec.samples / sr;
    const visStart = Math.max(rec.startPos, rec.punch);
    const x0 = this.xOf(visStart);
    const x1 = this.xOf(rec.startPos + len);
    if (x1 <= x0) return;
    const top = y + 4, hh = LANE_H - 8;
    g.save();
    roundRect(g, x0 + 0.5, top + 0.5, Math.max(2, x1 - x0 - 1), hh - 1, 6);
    g.fillStyle = 'rgba(255,69,58,0.18)';
    g.fill();
    g.strokeStyle = 'rgba(255,69,58,0.85)';
    g.lineWidth = 1;
    g.stroke();
    g.clip();
    g.fillStyle = 'rgba(255,120,110,0.95)';
    const peaks = rec.peaks;
    const count = rec.peakCount;
    const offset = visStart - rec.startPos;
    this.drawPeaks(g, peaks, count, sr, 2, offset, len - offset, x0, top + hh / 2 + 5, (hh - 18) / 2);
    g.restore();
  }

  updatePlayhead() {
    const S = this.S;
    const x = this.xOf(Math.max(0, S.playhead));
    const el = this.playheadEl;
    if (!S.project || x < -1 || x > this.width + 1) { el.style.display = 'none'; return; }
    el.style.display = 'block';
    el.style.transform = `translateX(${this.app.headerWidth() + x}px)`;
    el.classList.toggle('rec', !!S.recording);
  }

  // Keep the playhead in view while playing.
  follow() {
    if (this.gesture || this.momentum) return;
    const x = this.xOf(this.S.playhead);
    if (x > this.width * 0.85 || x < 0) this.setScroll(this.S.playhead - (this.width * 0.15) / this.S.zoom);
  }

  // ---------- Hit testing ----------
  hit(x, y) {
    const p = this.S.project;
    const ti = Math.floor(y / LANE_H);
    const track = p.tracks[ti];
    if (!track) return null;
    const sel = this.S.selected;
    if (sel) {
      const clip = track.clips.find((c) => c.id === sel);
      if (clip) {
        const x0 = this.xOf(clip.start), x1 = this.xOf(clip.start + clip.duration);
        const edge = Math.min(HANDLE, (x1 - x0) / 3);
        if (Math.abs(x - x0) <= edge) return { track, clip, part: 'left' };
        if (Math.abs(x - x1) <= edge) return { track, clip, part: 'right' };
      }
    }
    const t = this.tOf(x);
    for (let i = track.clips.length - 1; i >= 0; i--) {
      const c = track.clips[i];
      if (t >= c.start && t <= c.start + c.duration) return { track, clip: c, part: 'body' };
    }
    return { track, clip: null, part: 'empty' };
  }

  // ---------- Gestures ----------
  localXY(e, el) {
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  bindLanes() {
    const el = this.lanes;
    el.addEventListener('pointerdown', (e) => {
      if (!this.S.project) return;
      this.stopMomentum();
      try { el.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      const pt = this.localXY(e, el);
      this.pointers.set(e.pointerId, pt);
      if (this.pointers.size === 2) {
        this.cancelGesture();
        const [a, b] = [...this.pointers.values()];
        this.gesture = { type: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: this.S.zoom };
        return;
      }
      if (this.pointers.size > 2) return;
      const h = this.hit(pt.x, pt.y);
      this.gesture = {
        type: 'pending', hit: h, x0: pt.x, y0: pt.y, last: pt.x, lastT: performance.now(), vel: 0,
        scroll0: this.S.scrollX, id: e.pointerId,
      };
    });

    el.addEventListener('pointermove', (e) => {
      if (!this.pointers.has(e.pointerId)) return;
      const pt = this.localXY(e, el);
      this.pointers.set(e.pointerId, pt);
      const G = this.gesture;
      if (!G) return;
      if (G.type === 'pinch') {
        const [a, b] = [...this.pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (G.dist > 10) this.setZoom(G.zoom * (d / G.dist), (a.x + b.x) / 2);
        return;
      }
      if (e.pointerId !== G.id) return;
      const dx = pt.x - G.x0;
      if (G.type === 'pending') {
        if (Math.abs(dx) < 6 && Math.abs(pt.y - G.y0) < 6) return;
        const { hit } = G;
        if (hit && hit.clip && this.S.selected === hit.clip.id && !this.S.recording) {
          G.type = hit.part === 'body' ? 'move' : hit.part === 'left' ? 'trimL' : 'trimR';
          G.orig = { ...hit.clip };
          G.buf = this.app.engine.buffers.get(hit.clip.audioId);
          this.app.beginEdit();
        } else {
          G.type = 'pan';
        }
      }
      if (G.type === 'pan') {
        const now = performance.now();
        const dt = Math.max(1, now - G.lastT);
        G.vel = 0.8 * ((pt.x - G.last) / dt) + 0.2 * G.vel;
        G.last = pt.x;
        G.lastT = now;
        this.setScroll(G.scroll0 - dx / this.S.zoom);
      } else if (G.type === 'move' || G.type === 'trimL' || G.type === 'trimR') {
        this.editClip(G, dx / this.S.zoom);
      }
    });

    const end = (e) => {
      if (!this.pointers.has(e.pointerId)) return;
      this.pointers.delete(e.pointerId);
      const G = this.gesture;
      if (!G) return;
      if (G.type === 'pinch') {
        if (this.pointers.size === 0) this.gesture = null;
        else this.gesture = null;
        return;
      }
      if (e.pointerId !== G.id) return;
      this.gesture = null;
      if (e.type === 'pointercancel') {
        if (G.type === 'move' || G.type === 'trimL' || G.type === 'trimR') this.app.endEdit(G.hit.clip, G.hit.track);
        return;
      }
      if (G.type === 'pending') {
        const h = G.hit;
        if (h && h.clip) this.app.select(h.clip.id);
        else {
          this.app.select(null);
          if (!this.S.recording) this.app.seek(this.tOf(G.x0));
        }
      } else if (G.type === 'pan') {
        if (Math.abs(G.vel) > 0.15 && performance.now() - G.lastT < 80) this.startMomentum(G.vel);
      } else {
        this.app.endEdit(G.hit.clip, G.hit.track);
      }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);

    // Trackpad / mouse wheel
    this.root.addEventListener('wheel', (e) => {
      if (!this.S.project) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const r = this.lanes.getBoundingClientRect();
        this.setZoom(this.S.zoom * Math.exp(-e.deltaY * 0.01), e.clientX - r.left);
      } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
        e.preventDefault();
        const d = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
        this.setScroll(this.S.scrollX + d / this.S.zoom);
      }
    }, { passive: false });
  }

  cancelGesture() {
    const G = this.gesture;
    if (G && (G.type === 'move' || G.type === 'trimL' || G.type === 'trimR')) this.app.endEdit(G.hit.clip, G.hit.track);
    this.gesture = null;
  }

  editClip(G, dt) {
    const clip = G.hit.clip;
    const o = G.orig;
    const snap = this.app.settings.snap;
    const spb = 60 / this.S.project.bpm;
    const snapAbs = (t) => (snap ? Math.round(t / spb) * spb : t);
    const bufDur = G.buf ? G.buf.duration : o.offset + o.duration;
    if (G.type === 'move') {
      let d = snap ? Math.round(dt / spb) * spb : dt;
      clip.start = Math.max(0, o.start + d);
    } else if (G.type === 'trimL') {
      let ns = snapAbs(o.start + dt);
      const minStart = o.start - o.offset; // can't extend before audio begins
      ns = Math.max(ns, minStart, 0);
      ns = Math.min(ns, o.start + o.duration - MIN_CLIP);
      const delta = ns - o.start;
      clip.start = ns;
      clip.offset = o.offset + delta;
      clip.duration = o.duration - delta;
    } else {
      let ne = snapAbs(o.start + o.duration + dt);
      ne = Math.min(ne, o.start - o.offset + bufDur);
      ne = Math.max(ne, o.start + MIN_CLIP);
      clip.duration = ne - o.start;
    }
    // auto-scroll near edges
    const x = this.xOf(G.type === 'trimL' ? clip.start : clip.start + clip.duration);
    if (x > this.width - 24) this.setScroll(this.S.scrollX + 8 / this.S.zoom);
    this.draw();
  }

  startMomentum(vel) {
    let v = vel; // px per ms
    let last = performance.now();
    const step = (now) => {
      if (!this.momentum) return;
      const dt = now - last;
      last = now;
      this.setScroll(this.S.scrollX - (v * dt) / this.S.zoom);
      v *= Math.pow(0.994, dt);
      if (Math.abs(v) < 0.02) { this.momentum = null; return; }
      this.momentum = requestAnimationFrame(step);
    };
    this.momentum = requestAnimationFrame(step);
  }

  stopMomentum() {
    if (this.momentum) cancelAnimationFrame(this.momentum);
    this.momentum = null;
  }

  bindRuler() {
    const el = this.ruler;
    let active = false;
    el.addEventListener('pointerdown', (e) => {
      if (!this.S.project || this.S.recording) return;
      active = true;
      try { el.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      this.app.scrub(this.tOf(this.localXY(e, el).x), false);
    });
    el.addEventListener('pointermove', (e) => {
      if (!active) return;
      this.app.scrub(this.tOf(this.localXY(e, el).x), false);
    });
    const up = (e) => {
      if (!active) return;
      active = false;
      this.app.scrub(this.tOf(this.localXY(e, el).x), true);
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }
}
