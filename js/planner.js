// Route planner: click to add points; segments snap to trails via BRouter (OpenStreetMap routing) or are straight lines.
// Straight segments get elevation from the terrain model so stats and the profile stay right.
/* global maplibregl */
import { haversine } from './geo.js';
import { sampleElevations } from './dem.js';
import { addDrapedLayer, ROUTE_SOURCE } from './map.js';

const BROUTER = 'https://brouter.de/brouter';
const MAX_SNAP = 250; // m — if BRouter has to start/end further than this from a clicked point, use a straight line

export const PLAN_MODES = {
  trails: { label: 'Trails', profile: 'hiking-mountain' },
  shortest: { label: 'Any path', profile: 'shortest' },
  straight: { label: 'Straight', profile: null },
};

const EMPTY = { type: 'FeatureCollection', features: [] };

function densify(a, b, step = 25) {
  const d = haversine(a, b);
  const n = Math.max(1, Math.ceil(d / step));
  const out = [];
  for (let i = 0; i <= n; i++) out.push([a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n, null]);
  return out;
}

export class RoutePlanner {
  constructor(map, { onChange, onMessage } = {}) {
    this.map = map;
    this.onChange = onChange;
    this.onMessage = onMessage;
    this.mode = 'trails';
    this.points = []; // { lngLat: [lon, lat], marker }
    this.segments = []; // segments[i] joins points i and i+1: { coords: [[lon, lat, ele]], mode, pending, fallback }
    this.active = false;
    this.cache = new Map();
    this._onClick = (e) => this._mapClick(e);
  }

  start() {
    if (this.active) return;
    this.active = true;
    this._ensureLayers();
    this.map.on('click', this._onClick);
    this.map.getCanvas().style.cursor = 'crosshair';
    this._render();
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.map.off('click', this._onClick);
    this.map.getCanvas().style.cursor = '';
    this.clear(true);
  }

  clear(silent = false) {
    this.points.forEach((p) => p.marker.remove());
    this.points = [];
    this.segments = [];
    this._gen = (this._gen || 0) + 1; // invalidates in-flight routing
    this._render();
    if (!silent) this._emit();
  }

  setMode(mode) { if (PLAN_MODES[mode]) this.mode = mode; }

  get busy() { return this.segments.some((s) => s.pending); }

  /** Concatenated route coordinates [[lon, lat, ele|null]] (joints de-duplicated). */
  coords() {
    const out = [];
    for (const s of this.segments) {
      for (const c of s.coords) {
        const last = out[out.length - 1];
        if (last && Math.abs(last[0] - c[0]) < 1e-7 && Math.abs(last[1] - c[1]) < 1e-7) continue;
        out.push(c);
      }
    }
    if (!out.length && this.points.length === 1) out.push([...this.points[0].lngLat, null]);
    return out;
  }

  async add(lngLat) {
    this.points.push(this._makePoint(lngLat));
    this._renumber();
    const i = this.points.length - 1;
    if (i > 0) {
      this.segments.push({ coords: [], mode: this.mode, pending: true });
      this._render();
      this._emit();
      await this._route(i - 1);
    } else {
      this._render();
      this._emit();
    }
  }

  async move(i, lngLat) {
    this.points[i].lngLat = lngLat;
    const jobs = [];
    if (i > 0) jobs.push(this._route(i - 1));
    if (i < this.points.length - 1) jobs.push(this._route(i));
    this._render();
    await Promise.all(jobs);
  }

  async remove(i) {
    const n = this.points.length;
    this.points[i].marker.remove();
    this.points.splice(i, 1);
    if (n === 1) this.segments = [];
    else if (i === 0) this.segments.shift();
    else if (i === n - 1) this.segments.pop();
    else {
      // Merge the two segments around the removed point into one new segment.
      const mode = this.segments[i - 1].mode;
      this.segments.splice(i - 1, 2, { coords: [], mode, pending: true });
    }
    this._renumber();
    this._render();
    this._emit();
    if (i > 0 && i < n - 1) await this._route(i - 1);
  }

  undo() { if (this.points.length) this.remove(this.points.length - 1); }

  reverse() {
    this.points.reverse();
    this.segments.reverse();
    // a copy: the arrays are shared with the routing cache, which must keep its A→B order
    for (const s of this.segments) s.coords = [...s.coords].reverse();
    this._renumber();
    this._render();
    this._emit();
    // a segment that was still being routed would get its answer in the old direction: route it again
    this.segments.forEach((s, i) => { if (s.pending) this._route(i); });
  }

  closeLoop() {
    if (this.points.length >= 2) this.add([...this.points[0].lngLat]);
  }

  /* ── internals ─────────────────────────────────── */

  _mapClick(e) {
    if (e.originalEvent?.target?.closest?.('.plan-pt')) return; // clicks on markers are handled by the marker
    this.add([e.lngLat.lng, e.lngLat.lat]);
  }

  _makePoint(lngLat) {
    const el = document.createElement('div');
    el.className = 'plan-pt';
    el.title = 'Drag to move · click to remove';
    const p = { lngLat, marker: null, dragged: false };
    const marker = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(lngLat).addTo(this.map);
    marker.on('dragstart', () => { p.dragged = true; });
    marker.on('dragend', () => {
      const ll = marker.getLngLat();
      this.move(this.points.indexOf(p), [ll.lng, ll.lat]);
      setTimeout(() => { p.dragged = false; }, 50);
    });
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (!p.dragged) this.remove(this.points.indexOf(p));
    });
    p.marker = marker;
    return p;
  }

  _renumber() {
    this.points.forEach((p, i) => {
      const el = p.marker.getElement();
      el.textContent = String(i + 1);
      el.classList.toggle('first', i === 0);
      el.classList.toggle('last', i === this.points.length - 1 && i > 0);
    });
  }

  async _route(i) {
    const seg = this.segments[i];
    if (!seg) return;
    const a = this.points[i].lngLat, b = this.points[i + 1].lngLat;
    const gen = this._gen;
    const token = (seg.token = {});
    seg.pending = true;
    this._emit();
    let coords = null, fallback = false;
    const profile = PLAN_MODES[seg.mode]?.profile;
    if (profile) {
      try {
        coords = await this._brouter(a, b, profile);
        if (!coords) { fallback = true; this.onMessage?.('No trail found near that point — drew a straight line instead'); }
      } catch (e) {
        fallback = true;
        this.onMessage?.(e.name === 'AbortError' ? null : 'Routing service unavailable — drew a straight line instead');
      }
    }
    if (!coords) {
      coords = densify(a, b);
      try {
        const ele = await sampleElevations(coords);
        coords.forEach((c, k) => { c[2] = ele[k]; });
      } catch { /* offline: leave elevation empty */ }
    }
    if (seg.token !== token || gen !== this._gen) return; // superseded by a newer edit
    Object.assign(seg, { coords, pending: false, fallback });
    this._render();
    this._emit();
  }

  async _brouter(a, b, profile) {
    const key = `${profile}|${a[0].toFixed(6)},${a[1].toFixed(6)}|${b[0].toFixed(6)},${b[1].toFixed(6)}`;
    if (this.cache.has(key)) return this.cache.get(key);
    const url = `${BROUTER}?lonlats=${a[0]},${a[1]}|${b[0]},${b[1]}&profile=${profile}&alternativeidx=0&format=geojson`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    let res;
    try { res = await fetch(url, { signal: ctrl.signal }); } finally { clearTimeout(timer); }
    if (!res.ok) {
      // BRouter answers 500 with a message when a point is too far from any routable way.
      const msg = await res.text().catch(() => '');
      if (/not mapped|no route|position not/i.test(msg) || res.status === 500) { this.cache.set(key, null); return null; }
      throw new Error(`HTTP ${res.status}`);
    }
    const j = await res.json();
    const c = j.features?.[0]?.geometry?.coordinates;
    if (!c || c.length < 2) { this.cache.set(key, null); return null; }
    const coords = c.map((p) => [p[0], p[1], p[2] ?? null]);
    // Trail snapping can jump to a road far away; only accept it if it starts and ends near the clicked points.
    if (haversine(a, coords[0]) > MAX_SNAP || haversine(b, coords[coords.length - 1]) > MAX_SNAP) { this.cache.set(key, null); return null; }
    const out = [[a[0], a[1], coords[0][2]], ...coords, [b[0], b[1], coords[coords.length - 1][2]]];
    this.cache.set(key, out);
    return out;
  }

  _ensureLayers() {
    const map = this.map;
    if (map.getSource('plan')) return;
    map.addSource('plan', { type: 'geojson', data: EMPTY, ...ROUTE_SOURCE });
    addDrapedLayer(map, {
      id: 'plan-casing', type: 'line', source: 'plan',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 5, 15, 9], 'line-opacity': 0.9 },
    });
    addDrapedLayer(map, {
      id: 'plan-line', type: 'line', source: 'plan', filter: ['!=', ['get', 'kind'], 'straight'],
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#e5484d', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 3, 15, 5.5] },
    });
    addDrapedLayer(map, {
      id: 'plan-line-straight', type: 'line', source: 'plan', filter: ['==', ['get', 'kind'], 'straight'],
      layout: { 'line-join': 'round' },
      paint: { 'line-color': '#e5484d', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 3, 15, 5.5], 'line-dasharray': [1.4, 1.1] },
    });
  }

  _render() {
    const src = this.map.getSource('plan');
    if (!src) return;
    const features = this.segments.map((s, i) => {
      const coords = s.coords.length ? s.coords : [this.points[i].lngLat, this.points[i + 1]?.lngLat || this.points[i].lngLat];
      const straight = s.pending || s.mode === 'straight' || s.fallback;
      return { type: 'Feature', properties: { kind: straight ? 'straight' : 'trail' }, geometry: { type: 'LineString', coordinates: coords.map((c) => [c[0], c[1]]) } };
    });
    src.setData({ type: 'FeatureCollection', features });
  }

  _emit() { this.onChange?.(this); }
}
