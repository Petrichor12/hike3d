// Canvas elevation profile: line coloured by steepness class (legend lives in the HTML), hover readout, drag-to-scrub, flythrough progress.
import { fmtDist, fmtInt } from './geo.js';
import { gradeColor } from './colors.js';

function niceStep(raw) {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1; // a zero-length route must not give a step of 0 (endless loop)
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p;
}

export class ElevationProfile {
  constructor(canvas, { onHover, onSeek } = {}) {
    this.c = canvas;
    this.ctx = canvas.getContext('2d');
    this.onHover = onHover;
    this.onSeek = onSeek;
    this.rs = null;
    this.progress = null; // distance (m) or null
    this.hover = null; // distance (m) or null
    this.pad = { l: 50, r: 16, t: 14, b: 24 };
    this.dragging = false;
    this._raf = 0;

    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);

    canvas.addEventListener('pointerdown', (e) => {
      if (!this.rs) return;
      this.dragging = true;
      canvas.setPointerCapture(e.pointerId);
      this.onSeek?.(this._eventToDist(e));
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!this.rs) return;
      const d = this._eventToDist(e);
      if (this.dragging) this.onSeek?.(d);
      this.onHover?.(d);
    });
    const end = (e) => {
      this.dragging = false;
      if (canvas.hasPointerCapture?.(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('pointerleave', () => {
      if (!this.dragging) this.onHover?.(null);
    });
  }

  resize() {
    const r = this.c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = r.width;
    this.h = r.height;
    this.c.width = Math.max(1, Math.round(r.width * dpr));
    this.c.height = Math.max(1, Math.round(r.height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  setData(rs) {
    this.rs = rs;
    this.progress = null;
    this.hover = null;
    if (rs && rs.hasEle) {
      let lo = Infinity, hi = -Infinity;
      for (const e of rs.ele) { if (e < lo) lo = e; if (e > hi) hi = e; }
      const span = Math.max(40, hi - lo);
      this.yMin = lo - span * 0.08;
      this.yMax = hi + span * 0.12;
    }
    this.requestDraw();
  }
  setProgress(d) { this.progress = d; this.requestDraw(); }
  setHover(d) { this.hover = d; this.requestDraw(); }

  requestDraw() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.draw(); });
  }

  _eventToDist(e) {
    const r = this.c.getBoundingClientRect();
    return this.xToD(e.clientX - r.left);
  }
  dToX(d) { return this.pad.l + (d / this.rs.total) * (this.w - this.pad.l - this.pad.r); }
  xToD(x) {
    const t = (x - this.pad.l) / (this.w - this.pad.l - this.pad.r);
    return Math.min(1, Math.max(0, t)) * this.rs.total;
  }
  eToY(e) { return this.pad.t + (1 - (e - this.yMin) / (this.yMax - this.yMin)) * (this.h - this.pad.t - this.pad.b); }
  eleAt(d) {
    const { ele, step, m } = this.rs;
    const f = Math.min(m - 1, Math.max(0, d / step));
    const i = Math.min(m - 2, Math.floor(f));
    return ele[i] + (ele[i + 1] - ele[i]) * (f - i);
  }
  gradeAt(d) {
    const { grade, step, m } = this.rs;
    return grade[Math.min(m - 1, Math.max(0, Math.round(d / step)))];
  }

  draw() {
    const { ctx, w, h, rs, pad } = this;
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);
    if (!rs) return;
    ctx.font = '11px Inter, "Segoe UI", system-ui, sans-serif';

    if (!rs.hasEle) {
      ctx.fillStyle = '#8c9e95';
      ctx.textAlign = 'center';
      ctx.fillText('This GPX has no elevation data', w / 2, h / 2);
      return;
    }

    const x0 = pad.l, x1 = w - pad.r, y0 = pad.t, y1 = h - pad.b;

    // Grid + axes labels
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.fillStyle = '#7d8f86';
    ctx.lineWidth = 1;
    const yStep = niceStep((this.yMax - this.yMin) / 4);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let e = Math.ceil(this.yMin / yStep) * yStep; e <= this.yMax; e += yStep) {
      const y = Math.round(this.eToY(e)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
      ctx.fillText(`${fmtInt(e)} m`, x0 - 6, y);
    }
    const xStep = niceStep(rs.total / Math.max(2, Math.floor((x1 - x0) / 90)));
    const dec = xStep >= 1000 ? 0 : xStep >= 100 ? 1 : 2;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let d = 0; d <= rs.total + 1e-6; d += xStep) {
      const x = Math.round(this.dToX(d)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke();
      ctx.fillText(d === 0 ? '0' : `${(d / 1000).toFixed(dec)} km`, x, y1 + 6);
    }

    // Sample at roughly one point per pixel
    const stride = Math.max(1, Math.floor(rs.m / (x1 - x0)));
    const idx = [];
    for (let k = 0; k < rs.m; k += stride) idx.push(k);
    if (idx[idx.length - 1] !== rs.m - 1) idx.push(rs.m - 1);
    const X = (k) => this.dToX(k * rs.step);
    const Y = (k) => this.eToY(rs.ele[k]);

    const areaPath = () => {
      ctx.beginPath();
      ctx.moveTo(X(idx[0]), y1);
      for (const k of idx) ctx.lineTo(X(k), Y(k));
      ctx.lineTo(X(idx[idx.length - 1]), y1);
      ctx.closePath();
    };

    // Base area
    areaPath();
    ctx.fillStyle = 'rgba(140, 158, 149, 0.16)';
    ctx.fill();

    // Travelled area
    if (this.progress != null && this.progress > 0) {
      const px = this.dToX(this.progress);
      ctx.save();
      ctx.beginPath(); ctx.rect(x0, y0 - 10, px - x0, y1 - y0 + 10); ctx.clip();
      areaPath();
      const g = ctx.createLinearGradient(0, y0, 0, y1);
      g.addColorStop(0, 'rgba(231, 238, 233, 0.30)');
      g.addColorStop(1, 'rgba(231, 238, 233, 0.04)');
      ctx.fillStyle = g;
      ctx.fill();
      ctx.restore();
    }

    // Grade-coloured line, batched by colour
    ctx.lineWidth = 2.2;
    ctx.lineJoin = 'round';
    let cur = null;
    for (let i = 1; i < idx.length; i++) {
      const a = idx[i - 1], b = idx[i];
      const col = gradeColor(rs.grade[b]);
      if (col !== cur) {
        if (cur) ctx.stroke();
        ctx.strokeStyle = cur = col;
        ctx.beginPath();
        ctx.moveTo(X(a), Y(a));
      }
      ctx.lineTo(X(b), Y(b));
    }
    if (cur) ctx.stroke();

    // Progress cursor
    if (this.progress != null) this._cursor(this.progress, '#ff7a45', false);
    // Hover cursor + readout
    if (this.hover != null) this._cursor(this.hover, '#ffffff', true);
  }

  _cursor(d, color, withLabel) {
    const { ctx, pad, h, w } = this;
    const x = this.dToX(d);
    const e = this.eleAt(d);
    const y = this.eToY(e);
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x + 0.5, pad.t); ctx.lineTo(x + 0.5, h - pad.b); ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = color;
    ctx.strokeStyle = '#151c19';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(x, y, 4.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    if (!withLabel) return;

    const g = this.gradeAt(d);
    const text = `${fmtDist(d)}  ·  ${fmtInt(e)} m  ·  ${g >= 0 ? '+' : ''}${Math.round(g * 100)}%`;
    ctx.font = '600 12px Inter, "Segoe UI", system-ui, sans-serif';
    const tw = ctx.measureText(text).width + 16;
    let bx = x + 10;
    if (bx + tw > w - 4) bx = x - 10 - tw;
    const by = Math.max(4, Math.min(y - 28, h - pad.b - 26));
    ctx.fillStyle = 'rgba(14, 19, 17, 0.92)';
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(bx, by, tw, 22, 5) : ctx.rect(bx, by, tw, 22);
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#e7eee9';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + 8, by + 11);
  }
}
