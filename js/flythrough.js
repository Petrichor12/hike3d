// 3D flythrough: a follow camera that travels along the route over the terrain.
// While active, the map's own gestures are swapped for orbit (drag), tilt (vertical drag) and zoom (wheel).
import { smoothHeadings, angleDiff } from './geo.js';
import { holdTerrainElevation } from './map.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const DEFAULT_ZOOM = 15.3;
const DEFAULT_PITCH = 64;
const GESTURES = ['dragPan', 'dragRotate', 'scrollZoom', 'touchZoomRotate', 'doubleClickZoom', 'keyboard', 'touchPitch', 'boxZoom'];

export class Flythrough {
  constructor(map, { onProgress, onState, onFinish } = {}) {
    this.map = map;
    this.onProgress = onProgress;
    this.onState = onState;
    this.onFinish = onFinish;
    this.rs = null;
    this.d = 0;
    this.speedMult = 1;
    this.playing = false;
    this.active = false; // camera locked to the route
    this.zoom = DEFAULT_ZOOM;
    this.pitch = DEFAULT_PITCH;
    this.orbit = 0;
    this.bearing = 0;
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
    this.headings = smoothHeadings(rs, clamp(rs.total * 0.04, 120, 450));
    // Whole route at 1× takes ~25 s + 7 s per km (capped at 4 min).
    this.baseSpeed = rs.total / clamp(25 + (rs.total / 1000) * 7, 25, 240);
  }

  unload() {
    this.stop(false);
    this.rs = null;
  }

  get total() { return this.rs ? this.rs.total : 0; }

  posAt(d) {
    const { lon, lat, step, m } = this.rs;
    const f = clamp(d / step, 0, m - 1);
    const i = Math.min(m - 2, Math.floor(f));
    const t = f - i;
    return [lon[i] + (lon[i + 1] - lon[i]) * t, lat[i] + (lat[i + 1] - lat[i]) * t];
  }

  headingAt(d) {
    const { step, m } = this.rs;
    const f = clamp(d / step, 0, m - 1);
    const i = Math.min(m - 2, Math.floor(f));
    const a = this.headings[i];
    return a + angleDiff(a, this.headings[i + 1]) * (f - i);
  }

  async play() {
    if (!this.rs) return;
    if (this.d >= this.total - 0.5) this.d = 0;
    this.playing = true;
    this._emitState();
    if (!this.active) this._enter();
    if (!this._introDone) {
      await this._intro();
      if (!this.playing || !this.active) return;
    }
    cancelAnimationFrame(this._raf);
    this._last = performance.now();
    this._tick();
  }

  pause() {
    this.playing = false;
    cancelAnimationFrame(this._raf);
    if (this._introRunning) this.map.stop();
    this._emitState();
  }

  toggle() { this.playing ? this.pause() : this.play(); }

  seek(d) {
    if (!this.rs) return;
    this.d = clamp(d, 0, this.total);
    if (this.active && this._introDone) {
      this.bearing = this.headingAt(this.d);
      if (!this.playing) this._apply();
    }
    this.onProgress?.(this.d);
  }

  setSpeed(mult) { this.speedMult = mult; }

  /** Leave the follow camera. With finale=true the app gets onFinish (e.g. to show the whole route). */
  stop(finale = true) {
    const wasActive = this.active;
    this.playing = false;
    cancelAnimationFrame(this._raf);
    if (this._introRunning) this.map.stop();
    if (this.active) this._exit();
    this._emitState();
    if (wasActive && finale) this.onFinish?.();
  }

  resetView() {
    this.zoom = DEFAULT_ZOOM;
    this.pitch = DEFAULT_PITCH;
    this.orbit = 0;
    if (this.active && !this.playing && this._introDone) this._apply();
  }

  /* ── internals ─────────────────────────────────── */

  eleAt(d) {
    const { ele, step, m } = this.rs;
    const f = clamp(d / step, 0, m - 1);
    const i = Math.min(m - 2, Math.floor(f));
    return ele[i] + (ele[i + 1] - ele[i]) * (f - i);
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
      padding: { top: Math.round(h * 0.3), bottom: 0, left: 0, right: 0 }, // hiker sits in the lower part of the view
    };
    const elevation = this._groundElevation(center, smoothing);
    if (elevation != null) cam.elevation = elevation;
    return cam;
  }

  _apply(smoothing = 1) { this.map.jumpTo(this._camera(smoothing)); }

  _intro() {
    return new Promise((resolve) => {
      this._introRunning = true;
      this.bearing = this.headingAt(this.d);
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

  _tick() {
    this._raf = requestAnimationFrame((now) => {
      const dt = Math.min(0.2, (now - this._last) / 1000); // clamp so a backgrounded tab doesn't jump ahead
      this._last = now;
      this.d = Math.min(this.total, this.d + this.baseSpeed * this.speedMult * dt);
      // Frame-rate independent low-pass on top of the pre-smoothed headings.
      const k = 1 - Math.exp(-dt / 0.6);
      this.bearing += angleDiff(this.bearing, this.headingAt(this.d)) * k;
      this._apply(1 - Math.exp(-dt / 0.35));
      this.onProgress?.(this.d);
      if (this.d >= this.total) {
        this.playing = false;
        this._emitState();
        setTimeout(() => { if (!this.playing && this.active) this.stop(true); }, 900);
        return;
      }
      if (this.playing) this._tick();
    });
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

  _emitState() { this.onState?.({ playing: this.playing, active: this.active }); }

  _bindGestures() {
    const el = this.map.getCanvasContainer();
    const refresh = () => { if (!this.playing && this._introDone) this._apply(); };

    el.addEventListener('wheel', (e) => {
      if (!this.active) return;
      e.preventDefault();
      this.zoom = clamp(this.zoom - e.deltaY * 0.0025, 11, 18.5);
      refresh();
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
      this.pitch = clamp(this.pitch - dy * 0.25, 0, 80);
      refresh();
    });
    const up = (e) => {
      if (drag && e.pointerId === drag.id) drag = null;
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('dblclick', () => { if (this.active) this.resetView(); });
    el.addEventListener('contextmenu', (e) => { if (this.active) e.preventDefault(); });
  }
}
