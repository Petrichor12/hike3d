// 3D flythrough: a camera that travels along the route over the terrain.
// - Camera modes (follow / drone / first person / orbit) with smooth transitions between them
// - "Beats": the playback holds at photos and waypoints, and can orbit once around the summit
// - Pace: even, or following the recorded speed of a timestamped track (breaks skipped)
// While active, the map's own gestures are swapped for orbit (drag), tilt (vertical drag) and zoom (wheel).
import { smoothHeadings, angleDiff } from './geo.js';
import { holdTerrainElevation } from './map.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** Centred moving average, run twice (a triangular kernel). The window shrinks at the ends so they stay put. */
function smoothSeries(arr, half) {
  let src = Float64Array.from(arr);
  const n = src.length;
  for (let pass = 0; pass < 2; pass++) {
    const cs = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + src[i];
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const h = Math.min(half, i, n - 1 - i);
      out[i] = (cs[i + h + 1] - cs[i - h]) / (2 * h + 1);
    }
    src = out;
  }
  return src;
}
const GESTURES = ['dragPan', 'dragRotate', 'scrollZoom', 'touchZoomRotate', 'doubleClickZoom', 'keyboard', 'touchPitch', 'boxZoom'];

export const CAMERA_MODES = {
  follow: { label: 'Follow', zoom: 15.3, pitch: 64, padTop: 0.3, heading: 'normal', tau: 0.6 },
  drone: { label: 'Drone', zoom: 13.9, pitch: 54, padTop: 0.12, heading: 'wide', tau: 1.4 },
  first: { label: 'First person', zoom: 16.7, pitch: 72, padTop: 0.4, heading: 'tight', tau: 0.35 },
  orbit: { label: 'Orbit', zoom: 15.1, pitch: 60, padTop: 0.05, heading: null, orbitRate: 10 },
};

export class Flythrough {
  constructor(map, { onProgress, onState, onFinish, onBeat } = {}) {
    this.map = map;
    this.onProgress = onProgress;
    this.onState = onState;
    this.onFinish = onFinish;
    this.onBeat = onBeat;
    this.rs = null;
    this.d = 0;
    this.speedMult = 1;
    this.pace = 'even';
    this.mode = 'follow';
    this.playing = false;
    this.active = false; // camera locked to the route
    this.beats = [];
    this.nextBeat = 0;
    this.hold = null; // { beat, t }
    // user tweaks on top of the mode preset
    this.dz = 0;
    this.dp = 0;
    this.orbit = 0;
    const p = CAMERA_MODES.follow;
    this.zoom = p.zoom;
    this.pitch = p.pitch;
    this.padTop = p.padTop;
    this.bearing = 0;
    this.spin = 0; // orbit-mode / summit-orbit rotation
    this._raf = 0;
    this._introRunning = false;
    this._introDone = false;
    this._bindGestures();
  }

  load(rs) {
    this.stop(false);
    this.rs = rs;
    this.d = 0;
    this._camEle = null;
    const w = clamp(rs.total * 0.04, 120, 450);
    this.headings = {
      tight: smoothHeadings(rs, 60),
      normal: smoothHeadings(rs, w),
      wide: smoothHeadings(rs, Math.max(300, w * 2.5)),
    };
    // The camera follows a smoothed copy of the route (GPS wiggles would jerk the view sideways); the hiker
    // marker stays on the real line. One per heading kind, so drone mode glides more than first person.
    const path = (metres) => {
      const half = Math.max(1, Math.round(metres / rs.step));
      return { lon: smoothSeries(rs.lon, half), lat: smoothSeries(rs.lat, half) };
    };
    this.camPaths = { tight: path(12), normal: path(35), wide: path(90) };
    this._center = null;
    // Whole route at 1× takes ~25 s + 7 s per km (capped at 4 min).
    this.baseSpeed = rs.total / clamp(25 + (rs.total / 1000) * 7, 25, 240);
    this.setBeats([]);
  }

  unload() {
    this.stop(false);
    this.rs = null;
  }

  get total() { return this.rs ? this.rs.total : 0; }
  get preset() { return CAMERA_MODES[this.mode]; }
  get canUseRecordedPace() { return !!this.rs?.pace; }

  /* ── sampling helpers ──────────────────────────── */
  _f(d) {
    const { step, m } = this.rs;
    const f = clamp(d / step, 0, m - 1);
    const i = Math.min(m - 2, Math.floor(f));
    return [i, f - i];
  }
  posAt(d) {
    const { lon, lat } = this.rs;
    const [i, t] = this._f(d);
    return [lon[i] + (lon[i + 1] - lon[i]) * t, lat[i] + (lat[i + 1] - lat[i]) * t];
  }
  eleAt(d) {
    const { ele } = this.rs;
    const [i, t] = this._f(d);
    return ele[i] + (ele[i + 1] - ele[i]) * t;
  }
  timeAt(d) {
    const { times } = this.rs;
    if (!times) return null;
    const [i, t] = this._f(d);
    return times[i] + (times[i + 1] - times[i]) * t;
  }
  /** Where the camera looks: the smoothed route for the current mode. */
  camPosAt(d) {
    const { lon, lat } = this.camPaths[this.preset.heading || 'normal'];
    const [i, t] = this._f(d);
    return [lon[i] + (lon[i + 1] - lon[i]) * t, lat[i] + (lat[i + 1] - lat[i]) * t];
  }
  headingAt(d, kind = this.preset.heading || 'normal') {
    const h = this.headings[kind];
    const [i, t] = this._f(d);
    return h[i] + angleDiff(h[i], h[i + 1]) * t;
  }

  /* ── controls ───────────────────────────────────── */
  async play() {
    if (!this.rs || this._introRunning || this._manual) return; // (a second click while flying in must not cut the intro)
    if (this.d >= this.total - 0.5 && !this.hold) this.seek(0);
    this.playing = true;
    this._v = 0; // ease in from standstill
    this._emitState();
    if (!this.active) this._enter();
    if (!this._introDone) {
      await this._intro();
      if (!this.playing || !this.active) return;
    }
    this._startLoop();
  }

  pause() {
    this.playing = false;
    if (this._introRunning) this.map.stop();
    this._emitState();
  }

  toggle() { this.playing ? this.pause() : this.play(); }

  seek(d) {
    if (!this.rs) return;
    this.d = clamp(d, 0, this.total);
    this._endHold();
    this.nextBeat = this.beats.findIndex((b) => b.d > this.d + 0.5);
    if (this.nextBeat < 0) this.nextBeat = this.beats.length;
    if (this.active && this._introDone) {
      this.bearing = this._targetBearing(true);
      this._camEle = null;
      this._center = null;
      if (!this.playing) this._apply();
    }
    this.onProgress?.(this.d);
  }

  setSpeed(mult) { this.speedMult = mult; }
  setPace(pace) { this.pace = pace === 'recorded' ? 'recorded' : 'even'; }

  setMode(mode) {
    if (!CAMERA_MODES[mode] || mode === this.mode) return;
    this.mode = mode;
    this.dz = 0;
    this.dp = 0;
    this.orbit = 0;
    if (mode === 'orbit') this.spin = this.bearing;
    this._kick();
  }

  /** Points where playback holds: [{ d, kind: 'photo'|'waypoint'|'summit', hold (s), ... }]. */
  setBeats(beats) {
    this.beats = [...beats].sort((a, b) => a.d - b.d);
    this.nextBeat = this.beats.findIndex((b) => b.d >= this.d - 0.5);
    if (this.nextBeat < 0) this.nextBeat = this.beats.length;
  }

  /** Leave the follow camera. With finale=true the app gets onFinish (e.g. to show the whole route). */
  stop(finale = true) {
    const wasActive = this.active;
    this.playing = false;
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._endHold();
    if (this._introRunning) this.map.stop();
    if (this.active) this._exit();
    this._emitState();
    if (wasActive && finale) this.onFinish?.();
  }

  resetView() {
    this.dz = 0;
    this.dp = 0;
    this.orbit = 0;
    this._kick();
  }

  /* ── internals ─────────────────────────────────── */

  _targetBearing(snap = false) {
    if (this.mode === 'orbit') return this.spin;
    const base = this.headingAt(this.d);
    if (this.hold?.beat.kind === 'summit') return base + this.hold.spin;
    return snap ? base : base;
  }

  /**
   * Ground elevation for the camera, in the map's (exaggerated) metres. Averaged over a stretch of route around
   * the hiker and eased over time, so the camera glides instead of bobbing over every bump or jumping when
   * sharper terrain tiles arrive. MapLibre's jumpTo looks elevation up with the fractional zoom and gets 0 at
   * e.g. z15.3, which would put the camera inside the mountain, so we always pass it.
   * dt: seconds since the last frame, or null to snap.
   */
  _groundElevation(dt) {
    const terrain = this.map.getTerrain?.();
    if (!terrain) return undefined;
    let sum = 0, n = 0;
    for (const off of [-80, -40, 0, 40, 80]) {
      const e = this.map.queryTerrainElevation(this.camPosAt(clamp(this.d + off, 0, this.total)));
      if (e) { sum += e; n++; }
    }
    let e = n ? sum / n : null;
    if (e == null && this.rs.hasEle) e = this.eleAt(this.d) * (terrain.exaggeration ?? 1); // DEM tiles not loaded yet
    if (e == null) return undefined;
    const k = dt == null || this._camEle == null ? 1 : 1 - Math.exp(-dt / 0.6);
    this._camEle = this._camEle == null ? e : this._camEle + (e - this._camEle) * k;
    return this._camEle;
  }

  /** Camera for the current state. dt: seconds since the last frame (eases the centre), or null to snap. */
  _camera(dt = null) {
    const h = this.map.getContainer().clientHeight;
    const target = this.camPosAt(this.d);
    if (dt == null || !this._center) this._center = target;
    else {
      const k = 1 - Math.exp(-dt / 0.2);
      this._center = [this._center[0] + (target[0] - this._center[0]) * k, this._center[1] + (target[1] - this._center[1]) * k];
    }
    const cam = {
      center: this._center,
      zoom: this.zoom,
      pitch: this.pitch,
      bearing: this.bearing + this.orbit,
      padding: { top: Math.round(h * this.padTop), bottom: 0, left: 0, right: 0 }, // hiker sits lower in the view
    };
    const elevation = this._groundElevation(dt);
    if (elevation != null) cam.elevation = elevation;
    return cam;
  }

  _apply(dt = null) { this.map.jumpTo(this._camera(dt)); }

  /** Set the camera state for the start of the flythrough and return where the intro should end. */
  introCamera() {
    const p = this.preset;
    this.zoom = p.zoom + this.dz;
    this.pitch = p.pitch + this.dp;
    this.padTop = p.padTop;
    if (this.mode === 'orbit') this.spin = this.headingAt(this.d, 'normal');
    this.bearing = this._targetBearing(true);
    this._center = null;
    this._camEle = null;
    return this._camera();
  }

  /* ── frame-by-frame mode (smooth video) ──────────── */
  /** The caller advances time with stepManual(dt) instead of the screen's frame clock; no intro animation. */
  beginManual() {
    if (!this.active) this._enter();
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._manual = true;
    this._introDone = true;
    this.playing = true;
    this._v = 0;
    this._emitState();
  }

  /** Advance by dt seconds and move the camera. Returns false once the end of the route is reached. */
  stepManual(dt) {
    this._step(dt);
    return this.playing;
  }

  endManual() {
    this._manual = false;
    this.stop(false);
  }

  _intro() {
    return new Promise((resolve) => {
      this._introRunning = true;
      const cam = this.introCamera();
      const token = (this._introToken = {});
      const done = () => {
        if (this._introToken !== token) return resolve();
        this._introRunning = false;
        this._introDone = this.playing; // interrupted intros are re-run on next play
        resolve();
      };
      // flyTo() first stops any running animation, which fires its moveend synchronously —
      // so only start listening after the call, and handle the no-animation case.
      this.map.flyTo({ ...cam, duration: 2600, curve: 1.3, essential: true });
      if (!this.map.isEasing()) done();
      else this.map.once('moveend', done);
    });
  }

  /** Run a frame loop if one isn't running (also used while paused to ease into a new camera mode). */
  _kick() {
    if (this.active && this._introDone) this._startLoop();
  }

  _startLoop() {
    if (this._raf || this._manual) return;
    this._last = performance.now();
    const frame = (now) => {
      this._raf = 0;
      if (!this.active) return;
      const dt = Math.min(0.2, (now - this._last) / 1000); // clamp so a backgrounded tab doesn't jump ahead
      this._last = now;
      const keepGoing = this._step(dt);
      if (keepGoing) this._raf = requestAnimationFrame(frame);
    };
    this._raf = requestAnimationFrame(frame);
  }

  /** Advance one frame. Returns whether another frame is needed. */
  _step(dt) {
    const p = this.preset;
    let moving = false;

    if (this.playing) {
      if (this.hold) {
        this.hold.t += dt;
        if (this.hold.beat.kind === 'summit') this.hold.spin = 360 * easeInOut(Math.min(1, this.hold.t / this.hold.beat.hold));
        if (this.hold.t >= this.hold.beat.hold) {
          this._endHold();
          this.nextBeat++;
        }
      } else {
        const cruise = this.baseSpeed * this.speedMult;
        let v = cruise;
        if (this.pace === 'recorded' && this.rs.pace) v *= this.rs.pace[Math.round(this.d / this.rs.step)] || 1;
        // Brake smoothly into the next pause (photo, waypoint, summit) and the end of the route.
        const beat = this.beats[this.nextBeat];
        const stopAt = Math.min(beat ? beat.d : Infinity, this.total);
        const decel = cruise / 1.2; // from cruising speed to a stop in about 1.2 s
        v = Math.min(v, Math.max(cruise * 0.04, Math.sqrt(2 * decel * Math.max(0, stopAt - this.d))));
        // Ease speed changes (start, recorded pace, speed buttons) instead of jumping.
        this._v = (this._v ?? v) + (v - (this._v ?? v)) * (1 - Math.exp(-dt / 0.45));
        let nd = Math.min(this.total, this.d + this._v * dt);
        if (beat && beat.d <= nd) {
          nd = Math.max(this.d, beat.d);
          this._v = 0; // ease out of the pause afterwards
          this.hold = { beat, t: 0, spin: 0 };
          this.onBeat?.(beat);
          this._emitState();
        }
        this.d = nd;
        this.onProgress?.(this.d);
      }
      if (this.mode === 'orbit') this.spin += (p.orbitRate || 10) * dt;
      moving = true;
    }

    // Ease zoom / pitch / framing towards the current mode (and user tweaks).
    const k = 1 - Math.exp(-dt / 0.5);
    // During the summit orbit, pull back a little and lower the camera for a wider panorama.
    const summit = this.hold?.beat.kind === 'summit' ? Math.sin(Math.PI * Math.min(1, this.hold.t / this.hold.beat.hold)) : 0;
    const tz = clamp(p.zoom + this.dz - 0.8 * summit, 11, 18.5), tp = clamp(p.pitch + this.dp + 6 * summit, 0, 82);
    this.zoom += (tz - this.zoom) * k;
    this.pitch += (tp - this.pitch) * k;
    this.padTop += (p.padTop - this.padTop) * k;
    const kb = this.mode === 'orbit' ? 1 : 1 - Math.exp(-dt / (this.hold?.beat.kind === 'summit' ? 0.15 : p.tau || 0.6));
    this.bearing += angleDiff(this.bearing, this._targetBearing()) * kb;
    this._apply(dt);

    if (this.playing && !this.hold && this.d >= this.total) {
      this.playing = false;
      this._emitState();
      if (!this._manual) setTimeout(() => { if (!this.playing && this.active) this.stop(true); }, 900);
      return false;
    }
    const settling = Math.abs(tz - this.zoom) > 0.002 || Math.abs(tp - this.pitch) > 0.05 || Math.abs(p.padTop - this.padTop) > 0.002
      || Math.abs(angleDiff(this.bearing, this._targetBearing())) > 0.05;
    return moving || settling;
  }

  _endHold() {
    if (!this.hold) return;
    this.hold = null;
    this.onBeat?.(null);
    this._emitState();
  }

  _enter() {
    this.active = true;
    this._camEle = null;
    holdTerrainElevation(this.map, true);
    this._introDone = false;
    this._saved = GESTURES.filter((g) => this.map[g]?.isEnabled());
    this._saved.forEach((g) => this.map[g].disable());
    // With MapLibre's touch handlers off the canvas would fall back to the browser's own gestures
    // (pull-to-refresh, page pinch-zoom) in the middle of a flythrough.
    this.map.getCanvasContainer().style.touchAction = 'none';
    this._emitState();
  }

  _exit() {
    this.active = false;
    this._introRunning = false;
    this._introDone = false;
    this._introToken = null;
    this._saved?.forEach((g) => this.map[g].enable());
    this.map.getCanvasContainer().style.touchAction = '';
    holdTerrainElevation(this.map, false);
    this._dropPadding();
  }

  /**
   * Remove the follow-cam padding (the hiker sits below the middle of the screen) without moving the camera:
   * the new centre is the ground in the middle of the screen, and zoom and pitch are whatever the camera's
   * actual distance and angle to that point are. (Keeping zoom and pitch made the camera hop forward by up to
   * 0.7× its distance on leaving the flythrough.)
   */
  _dropPadding() {
    const map = this.map, tr = map.transform;
    const none = { top: 0, bottom: 0, left: 0, right: 0 };
    const c = map.getContainer();
    const mid = map.unproject([c.clientWidth / 2, c.clientHeight / 2]);
    const opts = { center: mid, padding: none };
    try {
      const camAlt = (tr._mercatorTransform || tr).getCameraAltitude?.();
      const cam = tr.getCameraLngLat?.();
      const midEle = map.terrain ? map.terrain.getElevationForLngLatZoom(mid, tr.tileZoom) : 0;
      if (cam && Number.isFinite(camAlt) && Number.isFinite(midEle) && camAlt > midEle + 5) {
        const dOld = Math.hypot(cam.distanceTo(map.getCenter()), camAlt - tr.elevation);
        const flat = cam.distanceTo(mid), dNew = Math.hypot(flat, camAlt - midEle);
        if (dOld > 0 && dNew > 0 && Math.abs(Math.log2(dOld / dNew)) < 2.5) { // (a wild value means the lookup failed: plain re-centre)
          opts.zoom = map.getZoom() + Math.log2(dOld / dNew);
          opts.pitch = Math.min(map.getMaxPitch(), (Math.atan2(flat, camAlt - midEle) * 180) / Math.PI);
          opts.elevation = midEle;
        }
      }
    } catch (e) {
      console.warn('Could not keep the camera in place while leaving the flythrough', e);
    }
    map.jumpTo(opts);
  }

  _emitState() { this.onState?.({ playing: this.playing, active: this.active, holding: !!this.hold }); }

  _bindGestures() {
    const el = this.map.getCanvasContainer();
    el.addEventListener('wheel', (e) => {
      if (!this.active) return;
      e.preventDefault();
      this.dz = clamp(this.dz - e.deltaY * 0.0025, -4, 3);
      this._kick();
    }, { passive: false });

    // One finger (or the mouse): drag to orbit and tilt. Two fingers: pinch to zoom, like the wheel.
    const fingers = new Map(); // pointerId → last position
    let spread = 0; // distance between two fingers at the last move
    const spreadNow = () => {
      const [a, b] = fingers.values();
      return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
    };
    el.addEventListener('pointerdown', (e) => {
      if (!this.active || !this._introDone) return;
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      spread = spreadNow();
      try { el.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    });
    el.addEventListener('pointermove', (e) => {
      const f = fingers.get(e.pointerId);
      if (!f) return;
      const dx = e.clientX - f.x, dy = e.clientY - f.y;
      f.x = e.clientX;
      f.y = e.clientY;
      if (fingers.size >= 2) {
        const s = spreadNow();
        if (spread > 20 && s > 20) this.dz = clamp(this.dz + Math.log2(s / spread), -4, 3); // twice as far apart = 1 zoom level
        spread = s;
      } else {
        this.orbit -= dx * 0.35;
        this.dp = clamp(this.dp - dy * 0.25, -60, 30);
        // apply immediately for a direct feel, then let the loop settle
        this.pitch = clamp(this.preset.pitch + this.dp, 0, 82);
        if (!this.playing) this._apply();
      }
      this._kick();
    });
    const up = (e) => {
      if (!fingers.delete(e.pointerId)) return;
      spread = spreadNow(); // lifting one of two fingers mustn't make the other one jump
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('dblclick', () => { if (this.active) this.resetView(); });
    el.addEventListener('contextmenu', (e) => { if (this.active) e.preventDefault(); });
  }
}
