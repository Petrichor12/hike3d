// Map setup: basemaps, 3D terrain, hillshade, trail overlay, and the track layers.
/* global maplibregl */
import { gradeColor, rampColor, withAlpha, ELEVATION_RAMP } from './colors.js';
import { simplifyLine, unwrapLongitudes } from './geo.js';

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
    lodLevels: 12,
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
  // Declared as 512 px (the images are 256): MapLibre then covers the view with a quarter as many terrain and
  // hillshade tiles, which is what its per-frame terrain bookkeeping scales with. The finer TERRAIN_MESH below
  // keeps the same detail in the 3D surface.
  tileSize: 512,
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
  layers.push(...osmPathLayers(settings.osmTrails !== false));

  const map = new maplibregl.Map({
    container,
    style: {
      version: 8,
      projection: { type: 'globe' },
      glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
      sources,
      layers,
    },
    ...initialView(settings.view),
    maxPitch: 85,
    attributionControl: { compact: true },
    canvasContextAttributes: { antialias: true },
    localIdeographFontFamily: '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif', // Chinese/Japanese labels drawn locally
  });
  map.on('styleimagemissing', (e) => { if (e.id === 'peak') map.addImage('peak', peakIcon(), { pixelRatio: 2 }); });

  // (a view restored from last time is a "target" like any fly-to: it was computed without terrain, see settle())
  const start = initialView(settings.view);
  patchTerrainEaseElevation(map, settings.view && start.pitch != null ? start : null);
  keepMarkersOnTerrain(map);
  fixPitchedQueries(map);
  autoTerrain(map, settings.exaggeration);
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
  map.addControl(new ScaleBar(), 'bottom-left');

  // 'style.load', not 'load': the latter also waits for the first screenful of tiles, and a tile server that is
  // down or slow would hold up everything that hangs on it (it once took the whole app with it for ~30 s).
  map.once('style.load', () => {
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
    addOverlayLayers(map, settings);
    // Satellite loads double-density tiles (tileSize 128). In a tilted view let their detail fall off a little
    // faster with distance than MapLibre's default (9.3): ~60% fewer tiles to fetch and manage per frame, the
    // foreground stays just as sharp.
    for (const [key, bm] of Object.entries(BASEMAPS)) if (bm.lodLevels) map.setSourceTileLodParams(bm.lodLevels, 3, `bm-${key}`);
  });
  return map;
}

/** Camera to open on: the saved view ({ c: [lng, lat], z, p, b }) if it is sane, else the whole globe. */
function initialView(v) {
  const ok = v && Array.isArray(v.c) && [v.c[0], v.c[1], v.z].every(Number.isFinite) && Math.abs(v.c[1]) <= 85;
  if (!ok) return { center: [20, 30], zoom: 1.6 };
  return { center: [v.c[0], v.c[1]], zoom: Math.min(18, Math.max(1, v.z)), pitch: Math.min(80, Math.max(0, +v.p || 0)), bearing: +v.b || 0 };
}

/* ── OpenStreetMap paths & peaks (OpenFreeMap vector tiles, OpenMapTiles schema) ── */
export const OSM_PATH_FILTER = ['all',
  ['in', ['get', 'class'], ['literal', ['path', 'track']]],
  ['!', ['in', ['coalesce', ['get', 'subclass'], ''], ['literal', ['platform', 'pedestrian', 'cycleway', 'corridor']]]],
];
export const OSM_TRAIL_LAYERS = ['osm-paths-casing', 'osm-paths', 'osm-path-labels', 'osm-peaks'];

/** Path lines: draped on the terrain, so they go in the block of draped layers (see addOverlayLayers). */
function osmPathLayers(visible) {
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
  ];
}

/** Path names and peaks: symbols, drawn after everything that is draped on the terrain. */
function osmLabelLayers(visible) {
  const visibility = visible ? 'visible' : 'none';
  return [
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
function patchTerrainEaseElevation(map, startView = null) {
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
    target = null; // an explicit new camera: any earlier fly-to target is history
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

  // Where the last programmatic move (fly to a hike, a search result, a photo…) was heading. Those moves start
  // before the terrain at the destination is loaded, so MapLibre plans them for ground at sea level; when the
  // real height arrives the view has to be put where it was meant to be (centred on the target, at the target
  // zoom) — unlike after a drag, where the camera must stay exactly put.
  let target = startView ? { center: maplibregl.LngLat.convert(startView.center), zoom: startView.zoom, until: Infinity } : null;
  for (const fn of ['flyTo', 'easeTo']) {
    const orig = map[fn];
    map[fn] = function (options = {}, eventData) {
      target = options.center != null && options.zoom != null && !eventData?.originalEvent
        ? { center: maplibregl.LngLat.convert(options.center), zoom: +options.zoom, until: Infinity }
        : null;
      return orig.call(this, options, eventData);
    };
  }
  map.on('movestart', (e) => { if (e.originalEvent) target = null; }); // the user took over

  // (The jumps below fire 'moveend' synchronously, which calls settle() again. A solve that doesn't quite converge
  // — seen at extreme tilt — then recursed until the stack overflowed. One settle at a time; the next DEM tile or
  // move gets another go.)
  let settling = false;
  const settle = () => {
    if (settling) return;
    settling = true;
    try { settleNow(); } finally { settling = false; }
  };
  const settleNow = () => {
    const terrain = map.terrain;
    if (!terrain || map.__holdElevation || !map.getCenterClampedToGround?.()) return;
    map._elevationFreeze = false;
    const tr = map.transform;
    if (target) {
      if (performance.now() > target.until) target = null;
      else {
        if (target.until === Infinity) target.until = performance.now() + 5000; // sharper terrain keeps arriving for a few seconds
        const ground = terrain.getElevationForLngLatZoom(target.center, tr.tileZoom);
        if (Number.isFinite(ground) && Math.abs(ground - tr.elevation) >= 2) jump.call(map, { center: target.center, zoom: target.zoom, elevation: ground });
        return;
      }
    }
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
    // Where the line of sight meets the ground, from DEM lookups on the CPU. (Asking MapLibre for the terrain
    // under the middle of the screen reads pixels back from the GPU, which stalls rendering — and this runs
    // after every move.) above(alt) > 0 while the sight line at that height is above the ground.
    const above = (alt) => { const s = solve(alt); return alt - groundAt(s.lng, s.lat); };
    // The camera itself is in or under the terrain (ground rose under a view planned for lower ground): there is
    // no sight line to keep. Do what MapLibre would: put the centre on the ground, which lifts the camera with it.
    const lift = () => {
      const g = groundAt(tr.center.lng, tr.center.lat);
      if (Number.isFinite(g) && Math.abs(g - tr.elevation) >= 2) jump.call(map, { center: map.getCenter(), zoom: map.getZoom(), elevation: g });
    };
    let lo = tr.elevation, hLo = above(lo);
    if (!Number.isFinite(hLo) || Math.abs(hLo) < 1) return; // already on the ground (or no terrain data yet)
    // Step along the sight line (further away if we are above the ground, nearer if below) until it crosses…
    const dir = hLo > 0 ? -1 : 1;
    let hi = lo, hHi = hLo;
    for (let i = 0, step = 20; i < 14; i++, step *= 2) {
      hi = Math.min(lo + dir * step, camAlt - 10);
      hHi = above(hi);
      if (!Number.isFinite(hHi)) return;
      if ((hHi > 0) !== (hLo > 0)) break;
      if (hi >= camAlt - 10) return lift();
      lo = hi; hLo = hHi;
    }
    if ((hHi > 0) === (hLo > 0)) return; // no crossing found (sight line misses the terrain): leave things as they are
    // …then close in on the crossing.
    for (let i = 0; i < 14 && Math.abs(hi - lo) > 0.5; i++) {
      const mid = (lo + hi) / 2, hMid = above(mid);
      if ((hMid > 0) === (hLo > 0)) { lo = mid; hLo = hMid; } else { hi = mid; hHi = hMid; }
    }
    const alt = (lo + hi) / 2;
    if (Math.abs(alt - tr.elevation) < 2 || alt >= camAlt - 10) return;
    // Apply only the change between "solved at the old height" and "at the new height" (cancels approximation error).
    const from = solve(tr.elevation), to = solve(alt), c = map.getCenter();
    // A sight line that meets the ground right in front of the camera (the camera ended up inside a slope) would
    // "keep the view" by zooming far in on that spot. That is no view worth keeping: lift the camera instead.
    if (!Number.isFinite(to.zoom) || Math.abs(to.zoom - from.zoom) > 1.2) return lift();
    map.jumpTo({ center: [c.lng + to.lng - from.lng, c.lat + to.lat - from.lat], zoom: map.getZoom() + to.zoom - from.zoom, elevation: alt });
  };
  map.on('moveend', () => { if (!map.isEasing()) settle(); });
  // Sharper terrain tiles arriving: at most a few times a second, never mid-move, and not while a finger or
  // mouse button is down (re-placing the camera then would cancel a drag that is just starting).
  let pointerDown = false;
  const canvasBox = map.getCanvasContainer();
  canvasBox.addEventListener('pointerdown', () => { pointerDown = true; }, true);
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => { pointerDown = false; }, true);
  let settleTimer = 0;
  map.on('data', (e) => {
    if (e.sourceId !== 'dem' || !e.tile || settleTimer) return;
    settleTimer = setTimeout(() => { settleTimer = 0; if (!map.isMoving() && !pointerDown) settle(); }, 200);
  });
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
 * MapLibre 5.24 bug: in a steeply tilted view (sky in the top corner of the screen) transform.maxPitchScaleFactor()
 * comes out negative — it unprojects the top-left corner onto the ground, and above the horizon that point lies
 * behind the camera. Every map query multiplies its search margin by it, so the margin turns negative and
 * queryRenderedFeatures finds nothing at all: no hover or click on hikes or start pins, no picking a path to trace
 * (measured at 72° tilt: 0 of 26 route points hit; 26 of 26 at 45°). Replace an unusable value with a generous one
 * (it only widens the first, coarse search; the exact hit test still decides).
 */
function fixPitchedQueries(map) {
  const merc = map.transform?._mercatorTransform || map.transform;
  const proto = merc && Object.getPrototypeOf(merc);
  if (!proto || proto.__pitchScaleFixed || typeof proto.maxPitchScaleFactor !== 'function') return;
  proto.__pitchScaleFixed = true;
  const original = proto.maxPitchScaleFactor;
  proto.maxPitchScaleFactor = function () {
    const v = original.call(this);
    return v > 0 ? Math.min(v, 50) : 10;
  };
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
  // (not during the flythrough: its camera moves every frame, and MapLibre re-places markers on every move)
  const refresh = () => { if (map.__holdElevation) return; for (const m of markers) if (m._map === map) m.setLngLat(m.getLngLat()); };
  map.on('render', () => { if (!map.isMoving()) refresh(); });
  map.on('moveend', refresh);
  map.on('terrain', refresh);

  // MapLibre dims a marker hidden behind terrain by reading the depth buffer back from the GPU — once per marker,
  // forced on every 'moveend'. The flythrough ends a move every frame, so with a few photo pins that was dozens
  // of synchronous read-backs per frame (a third of all flythrough time). During the flythrough: skip it, pins
  // stay fully visible. Otherwise: at most a few times a second per marker.
  const updateOpacity = P._updateOpacity;
  if (typeof updateOpacity === 'function') {
    P._updateOpacity = function (force) {
      if (this._map?.__holdElevation) {
        if (this._element && this._element.style.opacity !== (this._opacity ?? '')) this._element.style.opacity = this._opacity ?? '';
        return undefined;
      }
      const now = performance.now();
      if (now - (this.__opacityAt || 0) < 250) return undefined;
      this.__opacityAt = now;
      return updateOpacity.call(this, force);
    };
  }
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
  map.on('pitch', sync);
  map.on('moveend', sync);
  map.once('style.load', sync);
}

// Vertices per terrain tile edge (MapLibre's default is 128). With the 512 px DEM tiles above, 240 gives the
// same surface detail as before with fewer tiles; phones get a lighter mesh.
const TERRAIN_MESH = matchMedia('(pointer: coarse)').matches ? 160 : 240;

function applyTerrain(map) {
  map.setTerrain({ source: 'dem', exaggeration: map.__exaggeration ?? 1 });
  if (map.terrain) map.terrain.meshSize = TERRAIN_MESH; // read when each tile's mesh is first built
  cacheTerrainZoom(map.terrain);
  cacheTerrainCoords(map.terrain);
}

/**
 * Every frame MapLibre works out, for every visible tile of every source, which terrain tiles it overlaps and the
 * matrix to draw it into each (allocating a tile id and a matrix per pair) — about a third of the frame in a 3D
 * view. The answer only changes when the set of terrain tiles on screen changes, so keep it until then.
 */
function cacheTerrainCoords(terrain) {
  const tm = terrain?.tileManager;
  if (!tm || tm.__coordsCached || typeof tm.getTerrainCoords !== 'function' || typeof tm.update !== 'function') return;
  tm.__coordsCached = true;
  const getCoords = tm.getTerrainCoords, update = tm.update;
  let tileSet = null, cache = new Map();
  tm.update = function (...args) {
    const result = update.apply(this, args);
    const now = Array.isArray(this._renderableTilesKeys) ? this._renderableTilesKeys.join() : null;
    if (now !== tileSet) { tileSet = now; cache = new Map(); }
    return result;
  };
  tm.getTerrainCoords = function (tileID, ranges) {
    if (ranges || tileSet == null || !tileID?.key) return getCoords.call(this, tileID, ranges); // image sources etc.: as before
    let coords = cache.get(tileID.key);
    if (!coords) { coords = getCoords.call(this, tileID, ranges); cache.set(tileID.key, coords); }
    return coords;
  };
}

/**
 * terrain.getElevationForLngLat() — behind map.project(), every marker placement and queryTerrainElevation() —
 * recomputes which terrain tiles cover the whole view on each call, only to pick their highest zoom. That depends
 * on the camera alone, so work it out once per camera position. (It was ~40% of flythrough time: several lookups
 * for the camera height plus one per marker, every frame.)
 */
function cacheTerrainZoom(terrain) {
  if (!terrain || terrain.__zoomCached || typeof terrain.getElevationForLngLat !== 'function' || typeof terrain.getElevationForLngLatZoom !== 'function') return;
  terrain.__zoomCached = true;
  const original = terrain.getElevationForLngLat;
  let key = '', zoom = 0;
  terrain.getElevationForLngLat = function (lnglat, tr) {
    const k = `${tr.zoom}|${tr.center.lng}|${tr.center.lat}|${tr.pitch}|${tr.bearing}|${tr.elevation}|${tr.width}|${tr.height}`;
    if (k !== key) {
      // run the original once with its last step swapped out, to learn the zoom it picks
      let picked = null;
      this.getElevationForLngLatZoom = (_ll, z) => { picked = z; return 0; };
      try { original.call(this, lnglat, tr); } finally { delete this.getElevationForLngLatZoom; }
      if (picked == null) return original.call(this, lnglat, tr); // internals changed: fall back
      key = k;
      zoom = picked;
    }
    return this.getElevationForLngLatZoom(lnglat, zoom);
  };
}

/** Turn 3D terrain on now (no-op if it already is). */
export function ensureTerrain(map) {
  if (map.getTerrain() || !map.getSource('dem')) return;
  applyTerrain(map);
}

/** How much mountain heights are stretched in 3D; applies now if the map is tilted, otherwise next time it is. */
export function setExaggeration(map, exaggeration) {
  map.__exaggeration = exaggeration;
  if (map.getTerrain()) applyTerrain(map);
}

/** While held, MapLibre won't overwrite the centre elevation we pass to jumpTo (used by the flythrough). */
export function holdTerrainElevation(map, on) {
  if (on) ensureTerrain(map);
  map.__holdElevation = on;
  if (on) map._elevationFreeze = true;
  else if (!map.isEasing()) map._elevationFreeze = false;
}

/**
 * Layer order matters for speed in 3D. MapLibre drapes line/raster/hillshade layers on the terrain by rendering
 * them into per-tile textures; a circle or symbol layer in between splits that into separate passes, each a full
 * extra terrain draw. So: every draped layer first (basemap, hillshade, paths, hike lines, the open hike, tool
 * lines), then the pins and labels on top. Add later line layers with addDrapedLayer() so they stay in the block.
 */
const FIRST_OVERLAY = 'starts';

/** Add a line layer under the pins and labels (keeps all terrain-draped layers in one block). */
export function addDrapedLayer(map, layer) {
  map.addLayer(layer, map.getLayer(FIRST_OVERLAY) ? FIRST_OVERLAY : undefined);
}

const HIDDEN = ['boolean', ['feature-state', 'hidden'], false]; // filtered out, or the hike that is open
const HOVER = ['boolean', ['feature-state', 'hover'], false];

// GeoJSON sources are cut into tiles like any other; past `maxzoom` the same tiles are simply magnified. Capping it
// means a zoomed-in 3D view is covered by a handful of route tiles instead of ~25 per source, and MapLibre's
// per-frame terrain bookkeeping scales with that number. (Tile coordinates still resolve well under a metre.)
export const ROUTE_SOURCE = { maxzoom: 14, tolerance: 0.05 }; // the open hike, planner and GPS lines: full detail
const OVERVIEW_SOURCE = { maxzoom: 13 }; // every other hike: already simplified to ~2.5 m

function addOverlayLayers(map, settings) {
  map.addSource('tracks', { type: 'geojson', data: EMPTY, ...OVERVIEW_SOURCE });
  const lineWidth = ['interpolate', ['linear'], ['zoom'], 6, 2, 14, 4];
  const lineOpacity = ['case', HIDDEN, 0, HOVER, 1, 0.8];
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

  map.addSource('sel', { type: 'geojson', data: EMPTY, lineMetrics: true, ...ROUTE_SOURCE });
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

  // ── not draped: pins and labels, always last ──
  // Trailhead pins so hikes stay findable when zoomed out (routes are only a few px long there).
  map.addSource('starts', { type: 'geojson', data: EMPTY, maxzoom: 10 });
  const pinOpacity = ['interpolate', ['linear'], ['zoom'], 11, ['case', HIDDEN, 0, 1], 13, 0];
  map.addLayer({
    id: 'starts',
    type: 'circle',
    source: 'starts',
    maxzoom: 13,
    paint: {
      'circle-color': ['case', ['==', ['get', 'status'], 'planned'], '#ffffff', ['get', 'color']],
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 5, 10, 7],
      'circle-stroke-color': ['case', ['==', ['get', 'status'], 'planned'], ['get', 'color'], '#ffffff'],
      'circle-stroke-width': ['case', HOVER, 3, 2],
      'circle-opacity': pinOpacity,
      'circle-stroke-opacity': pinOpacity,
      'circle-pitch-alignment': 'viewport',
    },
  });
  for (const layer of osmLabelLayers(settings.osmTrails !== false)) map.addLayer(layer);
}

/** A light scale bar. (MapLibre's own unprojects two screen points per frame, which with 3D terrain reads pixels
 *  back from the GPU on every frame of a move.) Shows the scale at the centre of the view. */
class ScaleBar {
  onAdd(map) {
    this.map = map;
    this.el = document.createElement('div');
    this.el.className = 'maplibregl-ctrl maplibregl-ctrl-scale';
    this._update = () => {
      const metresPerPx = (40075016.686 * Math.cos((map.getCenter().lat * Math.PI) / 180)) / (512 * 2 ** map.getZoom());
      const max = metresPerPx * 100; // the bar is at most 100 px wide
      const pow = 10 ** Math.floor(Math.log10(max));
      const lead = max / pow;
      const nice = (lead >= 5 ? 5 : lead >= 3 ? 3 : lead >= 2 ? 2 : 1) * pow;
      const text = nice >= 1000 ? `${nice / 1000} km` : `${nice} m`;
      const width = Math.round(nice / metresPerPx);
      if (text !== this._text) { this._text = text; this.el.textContent = text; }
      if (width !== this._width) { this._width = width; this.el.style.width = `${width}px`; }
    };
    map.on('move', this._update);
    this._update();
    return this.el;
  }

  onRemove() {
    this.map.off('move', this._update);
    this.el.remove();
  }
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
      if (flat === this._flat) return;
      this._flat = flat;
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
  if (!map.getLayer(id)) return; // overlay layers are added once the map has loaded
  map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
}

export function solidGradient(color) {
  return ['interpolate', ['linear'], ['line-progress'], 0, color, 1, color];
}

/**
 * line-gradient for the selected route.
 * mode: 'solid' (route colour) | 'elevation' (blue ramp, low→high) | 'grade' (orange steepness classes).
 * p: flythrough progress 0..1 (or null) — the part not yet travelled is drawn faded. The change-over is a soft
 * fade over ~80 m of route rather than a hard edge, so it can be redrawn a few times a second instead of every
 * few metres (every redraw makes MapLibre re-render all terrain textures).
 */
export function routeGradient(track, mode = 'solid', p = null) {
  const rs = track.rs;
  const FADED = 0.42;
  const edge = Math.min(0.08, Math.max(0.002, 80 / (rs?.total || 1e4)));
  // opacity of the route at fraction f for progress p
  const alphaAt = (f) => (p == null || f <= p ? 1 : f >= p + edge ? FADED : 1 - ((f - p) / edge) * (1 - FADED));
  const tint = (color, f) => { const a = alphaAt(f); return a >= 0.999 ? color : withAlpha(color, a); };
  const stops = new Set([0, 1]);
  if (p != null && p > 0 && p < 1) { stops.add(p); stops.add(Math.min(1, p + edge)); }

  const useData = mode !== 'solid' && rs && rs.hasEle;
  let colorAt = () => track.color;
  if (useData) {
    let lo = Infinity, hi = -Infinity;
    for (const e of rs.ele) { if (e < lo) lo = e; if (e > hi) hi = e; }
    const span = Math.max(1, hi - lo);
    colorAt = (f) => {
      const k = Math.round(f * (rs.m - 1));
      return mode === 'elevation' ? rampColor(ELEVATION_RAMP, (rs.ele[k] - lo) / span) : gradeColor(rs.grade[k]);
    };
    for (let k = 1; k < 150; k++) stops.add(k / 150);
  }
  const expr = ['interpolate', ['linear'], ['line-progress']];
  let last = -1;
  for (const f of [...stops].sort((x, y) => x - y)) {
    if (f - last < 0.0002) continue; // stops must be strictly increasing
    expr.push(f, tint(colorAt(f), f));
    last = f;
  }
  return expr;
}

export function trackFeature(t) {
  return {
    type: 'Feature',
    id: t.fid,
    properties: { id: t.id, color: t.color, name: t.title, status: t.status },
    geometry: { type: 'LineString', coordinates: unwrapLongitudes(t.points).map((p) => [p[0], p[1]]) }, // (continuous across 180°)
  };
}

/* ── Library hikes on the map ─────────────────────── */
// Every saved hike stays in the 'tracks' / 'starts' sources; opening a hike, filtering or searching only flips a
// per-feature "hidden" state (instant, nothing is re-sent). Sending the whole library's geometry to the map's
// worker on each click froze the app for up to a second with a few hundred hikes.
const lineCache = new WeakMap(); // t.points → simplified [lon, lat] line

function overviewLine(t) {
  let line = lineCache.get(t.points);
  if (!line) { line = simplifyLine(unwrapLongitudes(t.points), 2.5); lineCache.set(t.points, line); }
  return line;
}
const overviewProps = (t) => ({ id: t.id, color: t.color, status: t.status });
const lineFeature = (t) => ({ type: 'Feature', id: t.fid, properties: overviewProps(t), geometry: { type: 'LineString', coordinates: overviewLine(t) } });
const pinFeature = (t) => ({ type: 'Feature', id: t.fid, properties: overviewProps(t), geometry: { type: 'Point', coordinates: [t.points[0][0], t.points[0][1]] } });

/** Bring the map's hike sources in line with the library, sending only what changed. */
export function syncTrackSources(map, list) {
  const lines = map.getSource('tracks'), pins = map.getSource('starts');
  if (!lines || !pins) return;
  const known = (map.__tracks ||= new Map()); // fid → { points, color, status }
  const add = [], update = [], remove = [];
  const seen = new Set();
  for (const t of list) {
    seen.add(t.fid);
    const k = known.get(t.fid);
    if (!k || k.points !== t.points) add.push(t); // new, or its geometry changed
    else if (k.color !== t.color || k.status !== t.status) update.push(t);
  }
  for (const fid of known.keys()) if (!seen.has(fid)) remove.push(fid);
  if (!add.length && !update.length && !remove.length) return;

  if (!known.size || add.length > 20 || typeof lines.updateData !== 'function') {
    // first load or a bulk import: one full update is cheaper than a long diff
    lines.setData({ type: 'FeatureCollection', features: list.map(lineFeature) });
    pins.setData({ type: 'FeatureCollection', features: list.map(pinFeature) });
  } else {
    const diff = (feature) => ({
      remove,
      add: add.map(feature), // adding an id that exists replaces it
      update: update.map((t) => ({ id: t.fid, addOrUpdateProperties: Object.entries(overviewProps(t)).map(([key, value]) => ({ key, value })) })),
    });
    lines.updateData(diff(lineFeature));
    pins.updateData(diff(pinFeature));
  }
  for (const fid of remove) known.delete(fid);
  for (const t of list) known.set(t.fid, { points: t.points, color: t.color, status: t.status });
}

/** Hide these hikes' lines and pins (a Set of feature ids); everything else is shown. */
export function setTracksHidden(map, hidden) {
  if (!map.getSource('tracks')) return;
  const prev = map.__hidden || new Set();
  const set = (fid, value) => { for (const source of ['tracks', 'starts']) map.setFeatureState({ source, id: fid }, { hidden: value }); };
  for (const fid of hidden) if (!prev.has(fid)) set(fid, true);
  for (const fid of prev) if (!hidden.has(fid)) set(fid, false);
  map.__hidden = new Set(hidden);
}

export function setSelectedData(map, track) {
  map.getSource('sel')?.setData(track ? { type: 'FeatureCollection', features: [trackFeature(track)] } : EMPTY);
}

/** Fly to a set of bounds with a tilted 3D view, accounting for UI padding. */
export function flyToBounds(map, b, { pitch = 50, bearing, duration = 1800, padding } = {}) {
  const pad = padding || { top: 70, bottom: 50, left: 60, right: 270 };
  const cam = map.cameraForBounds(b, { padding: pad, bearing: bearing ?? map.getBearing() });
  if (!cam) return;
  if (pitch > 1) ensureTerrain(map); // on before the flight starts, not when the tilt first changes mid-way
  // Pitched views see further at the top; back off a little so the whole route stays in frame.
  const zoom = Math.min(16, cam.zoom - (pitch / 85) * 0.7);
  map.flyTo({ center: cam.center, zoom, pitch, bearing: bearing ?? map.getBearing(), duration, essential: true });
}
