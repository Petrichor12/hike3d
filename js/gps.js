// Record a hike with the device GPS. Points are saved to localStorage as they arrive, so a reload or crash
// doesn't lose the recording, and the screen is kept awake while recording (browsers stop GPS when it locks).
import { haversine } from './geo.js';

const KEY = 'hike3d.liveRecording';
const MAX_ACCURACY = 40; // m — ignore fixes worse than this
const MIN_STEP = 5; // m — ignore jitter while standing still
const SAVE_EVERY_MS = 15000; // the crash-safe copy is rewritten at most this often (and whenever recording pauses)
const SAVE_EVERY_POINTS = 20;

export class HikeRecorder {
  constructor({ onUpdate, onError } = {}) {
    this.onUpdate = onUpdate;
    this.onError = onError;
    this.state = 'idle'; // 'idle' | 'recording' | 'paused'
    this.points = [];
    this.distance = 0; // m, kept up to date as points arrive
    this.activeMs = 0;
    this.lastFix = null;
    this.error = null; // the last GPS problem, until a good fix arrives
    this._savedAt = 0;
    this._unsaved = 0;
    this._onVisible = () => {
      if (this.state !== 'recording') return;
      if (document.visibilityState === 'visible') this._wake();
      else this._persist(); // going to the background: the page may be killed without warning
    };
    this._onHide = () => { if (this.state !== 'idle') this._persist(); };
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
    this.distance = 0;
    for (let i = 1; i < this.points.length; i++) this.distance += haversine(this.points[i - 1], this.points[i]);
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
    this.error = null;
    this.watchId = navigator.geolocation.watchPosition((p) => this._fix(p), (e) => this._error(e), { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
    this._wake();
    document.addEventListener('visibilitychange', this._onVisible);
    window.addEventListener('pagehide', this._onHide);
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

  /**
   * Stop recording and hand back the points ([lon, lat, ele|null, timeMs]). The crash-safe copy is kept until
   * clear() — call that once the hike is safely stored, so a failed save doesn't lose the recording.
   */
  stop() {
    this.pause();
    return this.points;
  }

  /** Forget the recording (after it was saved, or to throw it away). */
  clear() {
    this.pause();
    this._reset();
  }

  discard() { this.clear(); }

  get elapsedMs() { return this.activeMs + (this.state === 'recording' ? Date.now() - this.resumedAt : 0); }

  /* ── internals ─────────────────────────────────── */
  _fix(pos) {
    const { latitude, longitude, altitude, accuracy } = pos.coords;
    this.lastFix = { lon: longitude, lat: latitude, accuracy, altitude };
    this.error = null;
    if (accuracy > MAX_ACCURACY) { this.onUpdate?.(this); return; }
    const p = [longitude, latitude, Number.isFinite(altitude) ? Math.round(altitude * 10) / 10 : null, pos.timestamp || Date.now()];
    const last = this.points[this.points.length - 1];
    const step = last ? haversine(last, p) : 0;
    if (last && step < MIN_STEP) { this.onUpdate?.(this); return; }
    this.points.push(p);
    this.distance += step;
    // Rewriting the whole recording on every fix gets slow over a long hike; a short delay loses at most seconds.
    if (++this._unsaved >= SAVE_EVERY_POINTS || Date.now() - this._savedAt > SAVE_EVERY_MS) this._persist();
    this.onUpdate?.(this);
  }

  _error(e) {
    this.error = e.code === 1 ? 'Location permission was denied — allow it for this site, then press Resume'
      : e.code === 2 ? 'No GPS signal' : 'GPS timed out — still trying';
    if (e.code === 1) this.pause();
    this.onError?.(this.error);
    this.onUpdate?.(this);
  }

  async _wake() {
    try { this.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not supported or denied */ }
  }

  _release() {
    this.wakeLock?.release?.().catch(() => {});
    this.wakeLock = null;
    document.removeEventListener('visibilitychange', this._onVisible);
    window.removeEventListener('pagehide', this._onHide);
  }

  _persist() {
    this._savedAt = Date.now();
    this._unsaved = 0;
    try { localStorage.setItem(KEY, JSON.stringify({ points: this.points, activeMs: this.elapsedMs, startedAt: this.startedAt })); } catch { /* storage full */ }
  }

  _reset() {
    this.points = [];
    this.distance = 0;
    this.activeMs = 0;
    this.startedAt = null;
    this.error = null;
    this.state = 'idle';
    try { localStorage.removeItem(KEY); } catch { /* ignore */ }
    this.onUpdate?.(this);
  }
}
