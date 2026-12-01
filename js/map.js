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
    sources[`bm-${key}`] = { type: 'raster', tiles: bm.tiles, tileSize: 256, maxzoom: bm.maxzoom, attribution: bm.attribution };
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
    layout: { visibility: settings.hillshade ? 'visible' : 'none' },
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
      terrain: settings.terrain ? { source: 'dem', exaggeration: settings.exaggeration } : undefined,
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
  const jump = map.jumpTo;
  map.jumpTo = function (options = {}, eventData) {
    if (this.terrain && options.zoom != null && !('elevation' in options) && !Number.isInteger(+options.zoom)) {
      const center = options.center ? maplibregl.LngLat.convert(options.center) : this.getCenter();
      const elevation = this.terrain.getElevationForLngLatZoom(center, Math.floor(+options.zoom));
      if (Number.isFinite(elevation)) options = { ...options, elevation };
    }
    return jump.call(this, options, eventData);
  };

  // Third: easeTo/flyTo set _elevationFreeze and only clear it for freezeElevation eases, so afterwards the
  // render loop never re-syncs the centre elevation as finer DEM tiles arrive. Release it once movement ends
  // (unless the flythrough is holding it to apply its own smoothed elevation).
  map.on('moveend', () => {
    if (map._elevationFreeze && !map.isEasing() && !map.__holdElevation) map._elevationFreeze = false;
  });
}

/** While held, MapLibre won't overwrite the centre elevation we pass to jumpTo (used by the flythrough). */
export function holdTerrainElevation(map, on) {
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
export function setLayerVisible(map, id, on) {
  map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
}
export function setTerrain(map, on, exaggeration) {
  map.setTerrain(on ? { source: 'dem', exaggeration } : null);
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
