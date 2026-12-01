// 3D flythrough: a camera that travels along the route over the terrain.
// - Camera modes (follow / drone / first person / orbit) with smooth transitions between them
// - "Beats": the playback holds at photos and waypoints, and can orbit once around the summit
// - Pace: even, or following the recorded speed of a timestamped track (breaks skipped)
// While active, the map's own gestures are swapped for orbit (drag), tilt (vertical drag) and zoom (wheel).
import { smoothHeadings, angleDiff } from './geo.js';
import { holdTerrainElevation } from './map.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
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
  headingAt(d, kind = this.preset.heading || 'normal') {
    const h = this.headings[kind];
    const [i, t] = this._f(d);
    return h[i] + angleDiff(h[i], h[i + 1]) * t;
  }

  /* ── controls ───────────────────────────────────── */
  async play() {
    if (!this.rs) return;
    if (this.d >= this.total - 0.5 && !this.hold) this.seek(0);
    this.playing = true;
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
   * Ground elevation under the hiker, in the map's (exaggerated) metres, low-pass filtered so the camera
   * glides instead of bobbing over every DEM bump. MapLibre's jumpTo looks elevation up with the fractional
   * zoom and gets 0 at e.g. z15.3, which would put the camera inside the mountain, so we always pass it.
   */
  _groundElevation(pos, smoothing) {
    const terrain = this.map.getTerrain?.();
    if (!terrain) return undefined;
    let e = this.map.queryTerrainElevation(pos);
    if (!e && this.rs.hasEle) e = this.eleAt(this.d) * (terrain.exaggeration ?? 1); // DEM tile not loaded yet
    if (e == null) return undefined;
    this._camEle = this._camEle == null || smoothing >= 1 ? e : this._camEle + (e - this._camEle) * smoothing;
    return this._camEle;
  }

  _camera(smoothing = 1) {
    const h = this.map.getContainer().clientHeight;
    const center = this.posAt(this.d);
    const cam = {
      center,
      zoom: this.zoom,
      pitch: this.pitch,
      bearing: this.bearing + this.orbit,
      padding: { top: Math.round(h * this.padTop), bottom: 0, left: 0, right: 0 }, // hiker sits lower in the view
    };
    const elevation = this._groundElevation(center, smoothing);
    if (elevation != null) cam.elevation = elevation;
    return cam;
  }

  _apply(smoothing = 1) { this.map.jumpTo(this._camera(smoothing)); }

  _intro() {
    return new Promise((resolve) => {
      this._introRunning = true;
      const p = this.preset;
      this.zoom = p.zoom + this.dz;
      this.pitch = p.pitch + this.dp;
      this.padTop = p.padTop;
      if (this.mode === 'orbit') this.spin = this.headingAt(this.d, 'normal');
      this.bearing = this._targetBearing(true);
      const token = (this._introToken = {});
      const done = () => {
        if (this._introToken !== token) return resolve();
        this._introRunning = false;
        this._introDone = this.playing; // interrupted intros are re-run on next play
        resolve();
      };
      // flyTo() first stops any running animation, which fires its moveend synchronously —
      // so only start listening after the call, and handle the no-animation case.
      this.map.flyTo({ ...this._camera(), duration: 2600, curve: 1.3, essential: true });
      if (!this.map.isEasing()) done();
      else this.map.once('moveend', done);
    });
  }

  /** Run a frame loop if one isn't running (also used while paused to ease into a new camera mode). */
  _kick() {
    if (this.active && this._introDone) this._startLoop();
  }

  _startLoop() {
    if (this._raf) return;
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
        let v = this.baseSpeed * this.speedMult;
        if (this.pace === 'recorded' && this.rs.pace) v *= this.rs.pace[Math.round(this.d / this.rs.step)] || 1;
        let nd = Math.min(this.total, this.d + v * dt);
        const beat = this.beats[this.nextBeat];
        if (beat && beat.d <= nd) {
          nd = Math.max(this.d, beat.d);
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
    this._apply(1 - Math.exp(-dt / 0.35));

    if (this.playing && !this.hold && this.d >= this.total) {
      this.playing = false;
      this._emitState();
      setTimeout(() => { if (!this.playing && this.active) this.stop(true); }, 900);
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
    this._emitState();
  }

  _exit() {
    this.active = false;
    this._introRunning = false;
    this._introDone = false;
    this._introToken = null;
    this._saved?.forEach((g) => this.map[g].enable());
    holdTerrainElevation(this.map, false);
    // Drop the follow-cam padding without visually jumping: re-centre on what's in the middle of the screen.
    const c = this.map.getContainer();
    const mid = this.map.unproject([c.clientWidth / 2, c.clientHeight / 2]);
    this.map.jumpTo({ center: mid, padding: { top: 0, bottom: 0, left: 0, right: 0 } });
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

    let drag = null;
    el.addEventListener('pointerdown', (e) => {
      if (!this.active || !this._introDone) return;
      drag = { x: e.clientX, y: e.clientY, id: e.pointerId };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.x = e.clientX;
      drag.y = e.clientY;
      this.orbit -= dx * 0.35;
      this.dp = clamp(this.dp - dy * 0.25, -60, 30);
      // apply immediately for a direct feel, then let the loop settle
      this.pitch = clamp(this.preset.pitch + this.dp, 0, 82);
      if (!this.playing) this._apply();
      this._kick();
    });
    const up = (e) => { if (drag && e.pointerId === drag.id) drag = null; };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('dblclick', () => { if (this.active) this.resetView(); });
    el.addEventListener('contextmenu', (e) => { if (this.active) e.preventDefault(); });
  }
}
