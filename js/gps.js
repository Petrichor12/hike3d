// Record a hike with the device GPS. Points are saved to localStorage as they arrive, so a reload or crash
// doesn't lose the recording, and the screen is kept awake while recording (browsers stop GPS when it locks).
import { haversine } from './geo.js';

const KEY = 'hike3d.liveRecording';
const MAX_ACCURACY = 40; // m — ignore fixes worse than this
const MIN_STEP = 5; // m — ignore jitter while standing still

export class HikeRecorder {
  constructor({ onUpdate, onError } = {}) {
    this.onUpdate = onUpdate;
    this.onError = onError;
    this.state = 'idle'; // 'idle' | 'recording' | 'paused'
    this.points = [];
    this.activeMs = 0;
    this.lastFix = null;
    this._onVisible = () => { if (document.visibilityState === 'visible' && this.state === 'recording') this._wake(); };
  }

  static get supported() { return 'geolocation' in navigator; }

  /** A recording left over from a previous visit, if any. */
  static saved() {
    try {
      const j = JSON.parse(localStorage.getItem(KEY));
      return j && Array.isArray(j.points) ? j : null;
    } catch { return null; }
  }

  restore(saved) {
    this.points = saved.points;
    this.activeMs = saved.activeMs || 0;
    this.startedAt = saved.startedAt;
    this.state = 'paused';
    this.onUpdate?.(this);
  }

  start() {
    if (!HikeRecorder.supported) { this.onError?.('This device or browser has no GPS access'); return false; }
    if (this.state === 'recording') return true;
    if (!this.startedAt) this.startedAt = Date.now();
    this.resumedAt = Date.now();
    this.state = 'recording';
    this.watchId = navigator.geolocation.watchPosition((p) => this._fix(p), (e) => this._error(e), { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
    this._wake();
    document.addEventListener('visibilitychange', this._onVisible);
    this._persist();
    this.onUpdate?.(this);
    return true;
  }

  pause() {
    if (this.state !== 'recording') return;
    navigator.geolocation.clearWatch(this.watchId);
    this.activeMs += Date.now() - this.resumedAt;
    this.state = 'paused';
    this._release();
    this._persist();
    this.onUpdate?.(this);
  }

  /** Stop and hand back the points ([lon, lat, ele|null, timeMs]); clears the saved copy. */
  finish() {
    this.pause();
    const pts = this.points;
    this._reset();
    return pts;
  }

  discard() {
    this.pause();
    this._reset();
  }

  get elapsedMs() { return this.activeMs + (this.state === 'recording' ? Date.now() - this.resumedAt : 0); }
  get distance() {
    let d = 0;
    for (let i = 1; i < this.points.length; i++) d += haversine(this.points[i - 1], this.points[i]);
    return d;
  }

  /* ── internals ─────────────────────────────────── */
  _fix(pos) {
    const { latitude, longitude, altitude, accuracy } = pos.coords;
    this.lastFix = { lon: longitude, lat: latitude, accuracy, altitude };
    if (accuracy > MAX_ACCURACY) { this.onUpdate?.(this); return; }
    const p = [longitude, latitude, Number.isFinite(altitude) ? Math.round(altitude * 10) / 10 : null, pos.timestamp || Date.now()];
    const last = this.points[this.points.length - 1];
    if (last && haversine(last, p) < MIN_STEP) { this.onUpdate?.(this); return; }
    this.points.push(p);
    this._persist();
    this.onUpdate?.(this);
  }

  _error(e) {
    const msg = e.code === 1 ? 'Location permission was denied' : e.code === 2 ? 'No GPS signal' : 'GPS timed out — still trying';
    this.onError?.(msg);
    if (e.code === 1) this.pause();
  }

  async _wake() {
    try { this.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not supported or denied */ }
  }

  _release() {
    this.wakeLock?.release?.().catch(() => {});
    this.wakeLock = null;
    document.removeEventListener('visibilitychange', this._onVisible);
  }

  _persist() {
    try { localStorage.setItem(KEY, JSON.stringify({ points: this.points, activeMs: this.elapsedMs, startedAt: this.startedAt })); } catch { /* storage full */ }
  }

  _reset() {
    this.points = [];
    this.activeMs = 0;
    this.startedAt = null;
    this.state = 'idle';
    try { localStorage.removeItem(KEY); } catch { /* ignore */ }
    this.onUpdate?.(this);
  }
}
