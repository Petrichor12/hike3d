// Map setup: basemaps, 3D terrain, hillshade, trail overlay, and the track layers.
/* global maplibregl */
import { gradeColor, rampColor, withAlpha, ELEVATION_RAMP } from './colors.js';

export const BASEMAPS = {
  topo: {
    label: 'Topo',
    tiles: ['a', 'b', 'c'].map((s) => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`),
    maxzoom: 17,
    attribution: 'Map data © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM · Style © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
  },
  satellite: {
    label: 'Satellite',
    tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
    maxzoom: 19,
    // Load imagery one zoom level deeper than the 256 px default: sharp on high-DPI screens and in the
    // foreground of tilted 3D views (topo/streets keep 256 so their labels stay readable).
    tileSize: 128,
    hillshade: false, // the photo has real shadows; extra hillshade only greys it out
    attribution: 'Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community',
  },
  streets: {
    label: 'Streets',
    tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
    maxzoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  },
};

const DEM = {
  type: 'raster-dem',
  tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
  tileSize: 256,
  maxzoom: 15,
  encoding: 'terrarium',
  attribution: 'Terrain: <a href="https://registry.opendata.aws/terrain-tiles/">Mapzen / AWS Terrain Tiles</a>',
};

const EMPTY = { type: 'FeatureCollection', features: [] };

export function createMap(container, settings) {
  const sources = {};
  const layers = [{ id: 'bg', type: 'background', paint: { 'background-color': '#d9dfd3' } }];
  for (const [key, bm] of Object.entries(BASEMAPS)) {
    sources[`bm-${key}`] = { type: 'raster', tiles: bm.tiles, tileSize: bm.tileSize || 256, maxzoom: bm.maxzoom, attribution: bm.attribution };
    layers.push({ id: `bm-${key}`, type: 'raster', source: `bm-${key}`, layout: { visibility: settings.basemap === key ? 'visible' : 'none' } });
  }
  sources.dem = DEM;
  const { attribution: _a, ...demNoAttr } = DEM;
  sources['dem-hs'] = demNoAttr; // separate instance for hillshade (recommended alongside terrain)
  sources.trails = {
    type: 'raster',
    tiles: ['https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png'],
    tileSize: 256,
    maxzoom: 18,
    attribution: 'Trails © <a href="https://hiking.waymarkedtrails.org">Waymarked Trails</a>',
  };
  layers.push({
    id: 'hillshade',
    type: 'hillshade',
    source: 'dem-hs',
    layout: { visibility: hillshadeOn(settings) ? 'visible' : 'none' },
    paint: { 'hillshade-shadow-color': '#3d3423', 'hillshade-highlight-color': '#ffffff', 'hillshade-exaggeration': 0.3 },
  });
  layers.push({ id: 'trails', type: 'raster', source: 'trails', layout: { visibility: settings.trails ? 'visible' : 'none' }, paint: { 'raster-opacity': 0.9 } });
  sources.osm = { type: 'vector', url: 'https://tiles.openfreemap.org/planet', attribution: 'Paths & peaks: <a href="https://openfreemap.org">OpenFreeMap</a> · © OpenStreetMap contributors' };
  layers.push(...osmTrailLayers(settings.osmTrails !== false));

  const map = new maplibregl.Map({
    container,
    style: {
      version: 8,
      projection: { type: 'globe' },
      glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
      sources,
      layers,
    },
    center: [20, 30],
    zoom: 1.6,
    maxPitch: 85,
    attributionControl: { compact: true },
    canvasContextAttributes: { antialias: true },
    localIdeographFontFamily: '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif', // Chinese/Japanese labels drawn locally
  });
  map.on('styleimagemissing', (e) => { if (e.id === 'peak') map.addImage('peak', peakIcon(), { pixelRatio: 2 }); });

  patchTerrainEaseElevation(map);
  keepMarkersOnTerrain(map);
  autoTerrain(map, settings.exaggeration);
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');

  map.on('load', () => {
    try {
      map.setSky({
        'sky-color': '#79aee6',
        'horizon-color': '#dbe8f4',
        'fog-color': '#e6edf2',
        'sky-horizon-blend': 0.6,
        'horizon-fog-blend': 0.7,
        'fog-ground-blend': 0.85,
        'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 9, 1, 12, 0],
      });
    } catch (e) {
      console.warn('Sky not supported', e);
    }
    addTrackLayers(map);
  });
  return map;
}

/* ── OpenStreetMap paths & peaks (OpenFreeMap vector tiles, OpenMapTiles schema) ── */
export const OSM_PATH_FILTER = ['all',
  ['in', ['get', 'class'], ['literal', ['path', 'track']]],
  ['!', ['in', ['coalesce', ['get', 'subclass'], ''], ['literal', ['platform', 'pedestrian', 'cycleway', 'corridor']]]],
];
export const OSM_TRAIL_LAYERS = ['osm-paths-casing', 'osm-paths', 'osm-paths-hit', 'osm-path-labels', 'osm-peaks'];

function osmTrailLayers(visible) {
  const visibility = visible ? 'visible' : 'none';
  const src = { source: 'osm', 'source-layer': 'transportation', filter: OSM_PATH_FILTER, minzoom: 12 };
  const width = (a, b) => ['interpolate', ['linear'], ['zoom'], 12, a, 16, b];
  return [
    { id: 'osm-paths-casing', type: 'line', ...src, layout: { visibility, 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': width(2.6, 6), 'line-opacity': ['interpolate', ['linear'], ['zoom'], 12, 0.55, 14, 0.85] } },
    {
      id: 'osm-paths', type: 'line', ...src,
      layout: { visibility, 'line-join': 'round' },
      paint: {
        // footpaths raspberry, steps darker, tracks brown — dashed like trail maps (Komoot/AllTrails style)
        'line-color': ['case', ['==', ['get', 'class'], 'track'], '#8a5a2b', ['==', ['get', 'subclass'], 'steps'], '#7a1538', '#c2255c'],
        'line-width': width(1.3, 3.2),
        'line-dasharray': [2, 1.2],
      },
    },
    { id: 'osm-paths-hit', type: 'line', ...src, layout: { visibility }, paint: { 'line-color': '#000', 'line-width': 16, 'line-opacity': 0 } },
    {
      id: 'osm-path-labels', type: 'symbol', source: 'osm', 'source-layer': 'transportation_name', minzoom: 13,
      filter: ['all', ['in', ['get', 'class'], ['literal', ['path', 'track']]], ['has', 'name']],
      layout: {
        visibility, 'symbol-placement': 'line', 'text-field': ['coalesce', ['get', 'name_en'], ['get', 'name']],
        'text-font': ['Noto Sans Regular'], 'text-size': 11.5, 'text-max-angle': 60, 'symbol-spacing': 280, // trails wind: allow sharper bends than road labels
      },
      paint: { 'text-color': '#5a0f2a', 'text-halo-color': '#ffffff', 'text-halo-width': 1.6 },
    },
    {
      id: 'osm-peaks', type: 'symbol', source: 'osm', 'source-layer': 'mountain_peak', minzoom: 10,
      filter: ['all', ['in', ['get', 'class'], ['literal', ['peak', 'volcano']]], ['has', 'name']],
      layout: {
        visibility, 'icon-image': 'peak', 'icon-size': 1, 'text-font': ['Noto Sans Bold'], 'text-size': 11,
        'text-field': ['case', ['has', 'ele'],
          ['format', ['coalesce', ['get', 'name_en'], ['get', 'name']], {}, '\n', {}, ['concat', ['to-string', ['round', ['get', 'ele']]], ' m'], { 'font-scale': 0.85 }],
          ['coalesce', ['get', 'name_en'], ['get', 'name']]],
        'text-anchor': 'top', 'text-offset': [0, 0.55], 'text-optional': true, 'symbol-sort-key': ['-', 0, ['coalesce', ['get', 'ele'], 0]],
      },
      paint: { 'text-color': '#2a2a2a', 'text-halo-color': '#ffffff', 'text-halo-width': 1.6 },
    },
  ];
}

function peakIcon() {
  const s = 24;
  const c = Object.assign(document.createElement('canvas'), { width: s, height: s });
  const x = c.getContext('2d');
  x.beginPath(); x.moveTo(s / 2, 3); x.lineTo(s - 3, s - 5); x.lineTo(3, s - 5); x.closePath();
  x.fillStyle = '#4a3b2a'; x.strokeStyle = '#ffffff'; x.lineWidth = 2.5; x.lineJoin = 'round';
  x.stroke(); x.fill();
  return x.getImageData(0, 0, s, s);
}

/**
 * Workaround for MapLibre 5.24.x: with terrain on, easeTo/flyTo compute the new centre elevation in
 * _updateElevation() and write it to map.transform, but the eased transform clone is applied right after
 * with the stale elevation. The camera then ends up inside mountains after any animated move.
 * Carry the freshly computed elevation over to the clone. No-op if the internals change.
 */
function patchTerrainEaseElevation(map) {
  const upd = map._updateElevation;
  const apply = map._applyUpdatedTransform;
  if (typeof upd !== 'function' || typeof apply !== 'function') return;
  let pending = null;
  map._updateElevation = function (k) {
    upd.call(this, k);
    pending = this.transform.elevation;
  };
  map._applyUpdatedTransform = function (tr) {
    if (pending != null && typeof tr?.setElevation === 'function') tr.setElevation(pending);
    pending = null;
    return apply.call(this, tr);
  };

  // Second 5.24.x quirk: jumpTo() looks the centre elevation up with the *fractional* target zoom, and
  // terrain.getElevationForLngLatZoom() returns 0 for fractional zooms — so jumpTo({zoom: 14.7}) in the
  // mountains drops the camera underground. Supply the elevation using the integer tile zoom instead.
  // (Always supplied when a zoom is given, so jumps never rely on the render loop to fix the elevation up.)
  const jump = map.jumpTo;
  map.jumpTo = function (options = {}, eventData) {
    if (this.terrain && options.zoom != null && !('elevation' in options)) {
      const center = options.center ? maplibregl.LngLat.convert(options.center) : this.getCenter();
      const elevation = this.terrain.getElevationForLngLatZoom(center, Math.floor(+options.zoom));
      if (Number.isFinite(elevation)) options = { ...options, elevation };
    }
    return jump.call(this, options, eventData);
  };

  // Third: the centre elevation has to follow the ground once the camera stops (easeTo/flyTo also leave
  // _elevationFreeze on, so it would never re-sync as finer DEM tiles arrive). But MapLibre's render loop
  // re-syncs it by moving the camera up/down to the new height, so the whole view lurches — right after
  // letting go of a drag, the point you grabbed jumps away from the cursor ("the map goes the wrong way").
  // Instead keep the camera where it is and move the centre along the line of sight down to the ground, with
  // the zoom that matches the new distance — the view doesn't move at all. (MapLibre's
  // transform.recalculateZoomAndCenter is meant for this, but with the globe projection it only updates
  // internal sub-transforms in 5.24, and calculateCameraOptionsFromCameraLngLatAltRotation returns NaN.)
  // Also when sharper terrain tiles arrive. Skipped while the flythrough holds its own smoothed elevation.
  const C = 40075016.686; // Earth's circumference, m
  const settle = () => {
    const terrain = map.terrain;
    if (!terrain || map.__holdElevation || !map.getCenterClampedToGround?.()) return;
    map._elevationFreeze = false;
    const tr = map.transform;
    const camAlt = (tr._mercatorTransform || tr).getCameraAltitude?.();
    if (!Number.isFinite(camAlt)) return;
    const cam = tr.getCameraLngLat();
    const p = (map.getPitch() * Math.PI) / 180, b = (map.getBearing() * Math.PI) / 180;
    // Centre and zoom for a centre at `alt` metres on the line of sight from the fixed camera.
    const solve = (alt) => {
      const dz = camAlt - alt, dh = dz * Math.tan(p);
      const lat = cam.lat + (dh * Math.cos(b)) / 111320;
      const lng = cam.lng + (dh * Math.sin(b)) / (111320 * Math.cos((cam.lat * Math.PI) / 180));
      return { lng, lat, zoom: Math.log2((tr.cameraToCenterDistance * C * Math.cos((lat * Math.PI) / 180)) / ((dz / Math.cos(p)) * 512)) };
    };
    const groundAt = (lng, lat) => terrain.getElevationForLngLatZoom(new maplibregl.LngLat(lng, lat), tr.tileZoom);
    // Where the line of sight meets the ground: start from the terrain under the middle of the view, refine.
    const loc = tr.screenPointToLocation(tr.centerPoint, terrain);
    let alt = loc ? groundAt(loc.lng, loc.lat) : groundAt(tr.center.lng, tr.center.lat);
    for (let i = 0; i < 3 && Number.isFinite(alt); i++) {
      const s = solve(alt), g = groundAt(s.lng, s.lat);
      if (Math.abs(g - alt) < 1) break;
      alt = g;
    }
    if (!Number.isFinite(alt) || Math.abs(alt - tr.elevation) < 2 || alt >= camAlt - 10) return;
    // Apply only the change between "solved at the old height" and "at the new height" (cancels approximation error).
    const from = solve(tr.elevation), to = solve(alt), c = map.getCenter();
    map.jumpTo({ center: [c.lng + to.lng - from.lng, c.lat + to.lat - from.lat], zoom: map.getZoom() + to.zoom - from.zoom, elevation: alt });
  };
  map.on('moveend', () => { if (!map.isEasing()) settle(); });
  map.on('data', (e) => { if (e.sourceId === 'dem' && e.tile && !map.isMoving()) settle(); });
  // And keep the render loop from doing its own camera-moving re-sync while the camera is still (it can run
  // before the moveend above, e.g. as a drag's inertia ends): report the elevation as frozen then. During
  // moves MapLibre's own logic is unchanged.
  let frozen = !!map._elevationFreeze;
  Object.defineProperty(map, '_elevationFreeze', {
    configurable: true,
    get() { return frozen || (!!map.terrain && !map.isMoving()); },
    set(v) { frozen = !!v; },
  });
}

/**
 * Markers (start/finish pins, hiker, photos, planner points…) are placed at the terrain height under them,
 * but MapLibre only re-places them on 'move' events. In 3D the view keeps shifting after a move ends without
 * another 'move': the centre elevation is re-synced in the render loop as finer terrain tiles arrive, the
 * projection settles a frame after a jump in steep terrain, and terrain switches on/off with the tilt. Pins
 * then float off the route. So re-place every marker on each redraw while the camera isn't moving (moves are
 * handled by MapLibre itself; the map only redraws while something changes, so this is cheap).
 */
function keepMarkersOnTerrain(map) {
  const markers = new Set();
  const P = maplibregl.Marker.prototype;
  const addTo = P.addTo, remove = P.remove;
  // (MapLibre's addTo() calls remove() first, so register after it.)
  P.addTo = function (m) { const r = addTo.call(this, m); markers.add(this); return r; };
  P.remove = function () { markers.delete(this); return remove.call(this); };
  const refresh = () => { for (const m of markers) if (m._map === map) m.setLngLat(m.getLngLat()); };
  map.on('render', () => { if (!map.isMoving()) refresh(); });
  map.on('moveend', refresh);
  map.on('terrain', refresh);
}

/* ── 3D terrain follows the tilt ─────────────────── */
// No on/off switch: terrain is on whenever the map is tilted (2D/3D button, Ctrl+drag or right-drag, two-finger
// drag, a hike's 3D overview, the flythrough) and off again once the map is back to flat 2D.
const FLAT_PITCH = 1; // degrees

function autoTerrain(map, exaggeration) {
  map.__exaggeration = exaggeration;
  const sync = () => {
    if (map.getPitch() > FLAT_PITCH || map.__holdElevation) ensureTerrain(map);
    else if (map.getTerrain() && !map.isMoving()) map.setTerrain(null);
  };
  map.on('pitchstart', () => ensureTerrain(map)); // before the camera starts tilting, so nothing jumps mid-move
  map.on('pitch', sync);
  map.on('moveend', sync);
  map.once('load', sync);
}

/** Turn 3D terrain on now (no-op if it already is). */
export function ensureTerrain(map) {
  if (map.getTerrain() || !map.getSource('dem')) return;
  map.setTerrain({ source: 'dem', exaggeration: map.__exaggeration ?? 1 });
}

/** How much mountain heights are stretched in 3D; applies now if the map is tilted, otherwise next time it is. */
export function setExaggeration(map, exaggeration) {
  map.__exaggeration = exaggeration;
  if (map.getTerrain()) map.setTerrain({ source: 'dem', exaggeration });
}

/** While held, MapLibre won't overwrite the centre elevation we pass to jumpTo (used by the flythrough). */
export function holdTerrainElevation(map, on) {
  if (on) ensureTerrain(map);
  map.__holdElevation = on;
  if (on) map._elevationFreeze = true;
  else if (!map.isEasing()) map._elevationFreeze = false;
}

function addTrackLayers(map) {
  map.addSource('tracks', { type: 'geojson', data: EMPTY });
  const lineWidth = ['interpolate', ['linear'], ['zoom'], 6, 2, 14, 4];
  const lineOpacity = ['case', ['boolean', ['feature-state', 'hover'], false], 1, 0.8];
  // Completed hikes: solid. Planned hikes: dashed.
  map.addLayer({
    id: 'tracks-line',
    type: 'line',
    source: 'tracks',
    filter: ['!=', ['get', 'status'], 'planned'],
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': ['get', 'color'], 'line-width': lineWidth, 'line-opacity': lineOpacity },
  });
  map.addLayer({
    id: 'tracks-line-planned',
    type: 'line',
    source: 'tracks',
    filter: ['==', ['get', 'status'], 'planned'],
    layout: { 'line-join': 'round' },
    paint: { 'line-color': ['get', 'color'], 'line-width': lineWidth, 'line-opacity': lineOpacity, 'line-dasharray': [1.6, 1.2] },
  });
  map.addLayer({ id: 'tracks-hit', type: 'line', source: 'tracks', paint: { 'line-width': 16, 'line-opacity': 0 } });

  // Trailhead pins so hikes stay findable when zoomed out (routes are only a few px long there).
  map.addSource('starts', { type: 'geojson', data: EMPTY });
  map.addLayer({
    id: 'starts',
    type: 'circle',
    source: 'starts',
    maxzoom: 13,
    paint: {
      'circle-color': ['case', ['==', ['get', 'status'], 'planned'], '#ffffff', ['get', 'color']],
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 5, 10, 7],
      'circle-stroke-color': ['case', ['==', ['get', 'status'], 'planned'], ['get', 'color'], '#ffffff'],
      'circle-stroke-width': ['case', ['boolean', ['feature-state', 'hover'], false], 3, 2],
      'circle-opacity': ['interpolate', ['linear'], ['zoom'], 11, 1, 13, 0],
      'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 11, 1, 13, 0],
      'circle-pitch-alignment': 'viewport',
    },
  });

  map.addSource('sel', { type: 'geojson', data: EMPTY, lineMetrics: true });
  map.addLayer({
    id: 'sel-casing',
    type: 'line',
    source: 'sel',
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 5, 14, 9], 'line-opacity': 0.95 },
  });
  map.addLayer({
    id: 'sel-line',
    type: 'line',
    source: 'sel',
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 3, 14, 5.5], 'line-gradient': solidGradient('#ff7a45') },
  });
  map.addLayer({ id: 'sel-hit', type: 'line', source: 'sel', paint: { 'line-width': 22, 'line-opacity': 0 } });
}

/** One-click switch between a flat, north-up 2D view and a tilted 3D view. */
export class ViewToggleControl {
  constructor({ onBefore } = {}) { this.onBefore = onBefore; }

  onAdd(map) {
    this.map = map;
    this.el = document.createElement('div');
    this.el.className = 'maplibregl-ctrl maplibregl-ctrl-group view-toggle';
    this.btn = document.createElement('button');
    this.btn.type = 'button';
    this.el.appendChild(this.btn);
    this.btn.addEventListener('click', () => {
      this.onBefore?.();
      const flat = map.getPitch() < 5;
      if (flat) ensureTerrain(map);
      map.easeTo(flat ? { pitch: 55, duration: 900 } : { pitch: 0, bearing: 0, duration: 900 });
    });
    this._update = () => {
      const flat = map.getPitch() < 5;
      this.btn.textContent = flat ? '3D' : '2D';
      this.btn.title = flat ? 'Tilt to a 3D view' : 'Back to a flat 2D view, north up';
      this.btn.setAttribute('aria-label', this.btn.title);
    };
    map.on('pitchend', this._update);
    map.on('moveend', this._update);
    this._update();
    return this.el;
  }

  onRemove() {
    this.map.off('pitchend', this._update);
    this.map.off('moveend', this._update);
    this.el.remove();
  }
}

/* ── Layer helpers ───────────────────────────────── */

export function setBasemap(map, key) {
  for (const k of Object.keys(BASEMAPS)) map.setLayoutProperty(`bm-${k}`, 'visibility', k === key ? 'visible' : 'none');
}
/** Hillshade is drawn when switched on, except over basemaps that don't want it (satellite). */
export function hillshadeOn(settings) {
  return !!settings.hillshade && BASEMAPS[settings.basemap]?.hillshade !== false;
}
export function setLayerVisible(map, id, on) {
  map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
}

export function solidGradient(color) {
  return ['interpolate', ['linear'], ['line-progress'], 0, color, 1, color];
}

/**
 * line-gradient for the selected route.
 * mode: 'solid' (route colour) | 'elevation' (blue ramp, low→high) | 'grade' (orange steepness classes).
 * p: flythrough progress 0..1 (or null) — the part not yet travelled is drawn faded.
 */
export function routeGradient(track, mode = 'solid', p = null) {
  const rs = track.rs;
  const useData = mode !== 'solid' && rs && rs.hasEle;
  if (!useData) {
    const full = track.color, faded = withAlpha(track.color, 0.45);
    if (p == null || p <= 0.0005) return solidGradient(p == null ? full : faded);
    if (p >= 0.9995) return solidGradient(full);
    return ['interpolate', ['linear'], ['line-progress'], 0, full, p, full, Math.min(1, p + 0.0005), faded, 1, faded];
  }
  let lo = Infinity, hi = -Infinity;
  for (const e of rs.ele) { if (e < lo) lo = e; if (e > hi) hi = e; }
  const span = Math.max(1, hi - lo);
  const colorAt = (f) => {
    const k = Math.round(f * (rs.m - 1));
    return mode === 'elevation' ? rampColor(ELEVATION_RAMP, (rs.ele[k] - lo) / span) : gradeColor(rs.grade[k]);
  };
  const K = 150;
  const fs = [];
  for (let k = 0; k <= K; k++) fs.push(k / K);
  const hasP = p != null && p > 0.0005 && p < 0.9995;
  if (hasP) fs.push(p, p + 0.0005);
  fs.sort((a, b) => a - b);
  const expr = ['interpolate', ['linear'], ['line-progress']];
  let last = -1;
  for (const f of fs) {
    if (f - last < 0.0002) continue; // stops must be strictly increasing
    const c = colorAt(f);
    expr.push(f, hasP && f > p ? withAlpha(c, 0.4) : p != null && p <= 0.0005 ? withAlpha(c, 0.4) : c);
    last = f;
  }
  return expr;
}

export function trackFeature(t) {
  return {
    type: 'Feature',
    id: t.fid,
    properties: { id: t.id, color: t.color, name: t.title, status: t.status },
    geometry: { type: 'LineString', coordinates: t.points.map((p) => [p[0], p[1]]) },
  };
}

export function setTracksData(map, tracks) {
  map.getSource('tracks')?.setData({ type: 'FeatureCollection', features: tracks.map(trackFeature) });
  map.getSource('starts')?.setData({
    type: 'FeatureCollection',
    features: tracks.map((t) => ({
      type: 'Feature',
      id: t.fid,
      properties: { id: t.id, color: t.color, name: t.title, status: t.status },
      geometry: { type: 'Point', coordinates: [t.points[0][0], t.points[0][1]] },
    })),
  });
}
export function setSelectedData(map, track) {
  map.getSource('sel')?.setData(track ? { type: 'FeatureCollection', features: [trackFeature(track)] } : EMPTY);
}

/** Fly to a set of bounds with a tilted 3D view, accounting for UI padding. */
export function flyToBounds(map, b, { pitch = 50, bearing, duration = 1800, padding } = {}) {
  const pad = padding || { top: 70, bottom: 50, left: 60, right: 270 };
  const cam = map.cameraForBounds(b, { padding: pad, bearing: bearing ?? map.getBearing() });
  if (!cam) return;
  // Pitched views see further at the top; back off a little so the whole route stays in frame.
  const zoom = Math.min(16, cam.zoom - (pitch / 85) * 0.7);
  map.flyTo({ center: cam.center, zoom, pitch, bearing: bearing ?? map.getBearing(), duration, essential: true });
}
