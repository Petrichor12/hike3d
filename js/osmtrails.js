// Trace OpenStreetMap paths from the loaded vector tiles into whole trails.
// Vector tiles cut every way at tile edges (with a small overlap), so pieces are joined by "nearest point"
// matching rather than shared nodes. Named trails follow every piece with that name; unnamed paths are
// followed until a junction. If the trail runs off the loaded area, the map pans along it to load more.
import { OSM_PATH_FILTER } from './map.js';

const LINK = 40; // m — max gap/overlap bridged between pieces
const SAME = 4; // m — "touching" for junction detection

const KIND_LABELS = { path: 'Path', footway: 'Footpath', steps: 'Steps', bridleway: 'Bridleway', track: 'Track' };
export const kindLabel = (cls, sub) => (cls === 'track' ? 'Track' : KIND_LABELS[sub] || 'Path');

/* small planar geometry in metres around a reference latitude */
function projector(lat0) {
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180), ky = 110540;
  return { kx, ky, d: (a, b) => Math.hypot((a[0] - b[0]) * kx, (a[1] - b[1]) * ky) };
}

/** Distance (m) from p to polyline, and index of the nearest vertex. */
function nearestOnLine(line, p, P) {
  let best = Infinity, bi = 0;
  for (let i = 0; i < line.length; i++) {
    const d = P.d(line[i], p);
    if (d < best) { best = d; bi = i; }
  }
  // refine against segments next to the nearest vertex
  let seg = best;
  for (const j of [bi - 1, bi]) {
    if (j < 0 || j + 1 >= line.length) continue;
    const a = line[j], b = line[j + 1];
    const ax = (b[0] - a[0]) * P.kx, ay = (b[1] - a[1]) * P.ky, px = (p[0] - a[0]) * P.kx, py = (p[1] - a[1]) * P.ky;
    const t = Math.max(0, Math.min(1, (px * ax + py * ay) / (ax * ax + ay * ay || 1)));
    seg = Math.min(seg, Math.hypot(px - t * ax, py - t * ay));
  }
  return { dist: seg, index: bi };
}

const lineKey = (l) => `${l[0][0].toFixed(5)},${l[0][1].toFixed(5)}|${l[l.length - 1][0].toFixed(5)},${l[l.length - 1][1].toFixed(5)}|${l.length}`;

function featureLines(f) {
  const g = f.geometry;
  if (g.type === 'LineString') return [g.coordinates];
  if (g.type === 'MultiLineString') return g.coordinates;
  return [];
}

/** Path pieces in the loaded tiles. With `name`, only pieces of that trail (from transportation_name). */
function collectPieces(map, name, into = new Map()) {
  const feats = name
    ? map.querySourceFeatures('osm', { sourceLayer: 'transportation_name', filter: ['all', ['in', ['get', 'class'], ['literal', ['path', 'track']]], ['any', ['==', ['get', 'name'], name], ['==', ['get', 'name_en'], name]]] })
    : map.querySourceFeatures('osm', { sourceLayer: 'transportation', filter: OSM_PATH_FILTER });
  for (const f of feats) {
    for (const line of featureLines(f)) {
      if (line.length < 2) continue;
      const k = lineKey(line);
      if (!into.has(k)) into.set(k, { line, cls: f.properties.class, sub: f.properties.subclass || '', surface: f.properties.surface || '' });
    }
  }
  return into;
}

/** What path is under a screen point: { name, cls, sub, surface, lngLat } or null. */
export function pathAt(map, point) {
  if (!map.getLayer('osm-paths')) return null;
  const hit = map.queryRenderedFeatures([[point.x - 9, point.y - 9], [point.x + 9, point.y + 9]], { layers: ['osm-paths'] })[0];
  if (!hit) return null;
  const ll = map.unproject(point);
  const p = [ll.lng, ll.lat];
  const P = projector(ll.lat);
  const tol = Math.max(8, metersPerPixel(map) * 12);
  // names live in a separate layer: find the nearest named path line
  let name = null, best = Infinity;
  for (const f of map.querySourceFeatures('osm', { sourceLayer: 'transportation_name', filter: ['in', ['get', 'class'], ['literal', ['path', 'track']]] })) {
    for (const line of featureLines(f)) {
      const { dist } = nearestOnLine(line, p, P);
      if (dist < best && dist < tol) { best = dist; name = f.properties.name_en || f.properties.name || null; }
    }
  }
  return { name, cls: hit.properties.class, sub: hit.properties.subclass || '', surface: hit.properties.surface || '', lngLat: p };
}

function metersPerPixel(map) {
  const lat = map.getCenter().lat;
  return (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** map.getZoom());
}

/**
 * Grow a chain from the piece nearest `start`, appending the best-matching piece at each open end.
 * For unnamed paths, stop at junctions (more than one other piece touching the end).
 */
function chainFrom(pieces, start, named) {
  const P = projector(start[1]);
  const list = [...pieces.values()];
  if (!list.length) return null;
  let first = null, best = Infinity;
  for (const pc of list) {
    const { dist } = nearestOnLine(pc.line, start, P);
    if (dist < best) { best = dist; first = pc; }
  }
  if (!first || best > 60) return null;
  const used = new Set([first]);
  let chain = [...first.line];
  const ends = { head: false, tail: false }; // true = reached a real end/junction (not the loaded-area edge)

  const extend = (atEnd) => {
    for (let guard = 0; guard < 4000; guard++) {
      const end = atEnd ? chain[chain.length - 1] : chain[0];
      const near = [];
      for (const pc of list) {
        if (used.has(pc)) continue;
        const r = nearestOnLine(pc.line, end, P);
        if (r.dist <= LINK) near.push({ pc, ...r });
      }
      if (!near.length) return 'open';
      near.sort((a, b) => a.dist - b.dist);
      if (!named) {
        const touching = near.filter((n) => n.dist <= SAME);
        // a tile-edge continuation overlaps our end; a junction has 2+ pieces touching
        if (touching.length > 1) return 'junction';
        if (!touching.length && near.length > 1) return 'junction';
      }
      const { pc, index } = near[0];
      used.add(pc);
      const line = pc.line;
      // continue away from where we joined: take the longer side from the join point
      const fwd = line.slice(index), back = line.slice(0, index + 1).reverse();
      const add = fwd.length >= back.length ? fwd : back;
      if (atEnd) chain.push(...add.slice(1));
      else chain = [...add.slice(1).reverse(), ...chain];
      if (chain.length > 20000) return 'limit';
    }
    return 'limit';
  };
  ends.tail = extend(true) !== 'open';
  ends.head = extend(false) !== 'open';
  return { coords: chain, closedHead: ends.head, closedTail: ends.tail, kind: { cls: first.cls, sub: first.sub, surface: first.surface } };
}

const lengthOf = (coords) => {
  if (coords.length < 2) return 0;
  const P = projector(coords[0][1]);
  let d = 0;
  for (let i = 1; i < coords.length; i++) d += P.d(coords[i - 1], coords[i]);
  return d;
};

const DETAIL_Z = 13; // OSM tiles from this zoom on carry the paths and tracks
const tileXY = (lon, lat, z) => {
  const n = 2 ** z, s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
  return [((Math.floor(((lon + 180) / 360) * n) % n) + n) % n, Math.floor((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n)];
};

/**
 * A test "is the path data around this point loaded in full detail?". Not the same as "on screen": a tilted view
 * reaches towards the horizon, where only coarse tiles without paths are loaded — an end there is just the edge
 * of the data, not the end of the trail. So look at the loaded tiles themselves (the ones querySourceFeatures
 * reads). The tile bookkeeping is MapLibre-internal; without it, fall back to the screen with a margin.
 */
function detailLoaded(map) {
  const tm = map.style?.tileManagers?.osm || map.style?.sourceCaches?.osm;
  const ids = typeof tm?.getRenderableIds === 'function' ? tm.getRenderableIds() : null;
  if (!Array.isArray(ids)) {
    const b = map.getBounds(), mx = (b.getEast() - b.getWest()) * 0.06, my = (b.getNorth() - b.getSouth()) * 0.06;
    return (p) => p[0] > b.getWest() + mx && p[0] < b.getEast() - mx && p[1] > b.getSouth() + my && p[1] < b.getNorth() - my;
  }
  const have = new Set(), zooms = new Set();
  for (const id of ids) {
    const c = tm.getTileByID(id)?.tileID?.canonical;
    if (!c || c.z < DETAIL_Z) continue;
    have.add(`${c.z}/${c.x}/${c.y}`);
    zooms.add(c.z);
  }
  const covered = (lon, lat) => {
    for (const z of zooms) { const [x, y] = tileXY(lon, lat, z); if (have.has(`${z}/${x}/${y}`)) return true; }
    return false;
  };
  // the point and a margin around it (a continuation could start up to LINK metres away)
  return ([lon, lat]) => {
    const dy = (2 * LINK) / 111320, dx = dy / Math.max(0.05, Math.cos((lat * Math.PI) / 180));
    return covered(lon, lat) && covered(lon - dx, lat - dy) && covered(lon + dx, lat - dy) && covered(lon - dx, lat + dy) && covered(lon + dx, lat + dy);
  };
}

const waitIdle = (map) => new Promise((r) => { const t = setTimeout(r, 6000); map.once('idle', () => { clearTimeout(t); r(); }); });

/**
 * Trace the trail through `info.lngLat`. Pans along the trail (up to `maxPans` times) when it runs off the
 * loaded tiles, then returns { coords, name, kind, length, complete }.
 */
export async function traceTrail(map, info, { maxPans = 4, onProgress } = {}) {
  const named = !!info.name;
  const pieces = collectPieces(map, info.name);
  let result = chainFrom(pieces, info.lngLat, named);
  if (!result && named) return traceTrail(map, { ...info, name: null }, { maxPans, onProgress }); // name layer missing this bit
  if (!result) return null;
  // An open end well inside the loaded area is a genuine end of the trail (the data around it is all here);
  // only ends near or beyond the edge of what's loaded might continue.
  const settle = (r) => {
    const insideLoaded = detailLoaded(map);
    if (!r.closedHead && insideLoaded(r.coords[0])) r.closedHead = true;
    if (!r.closedTail && insideLoaded(r.coords[r.coords.length - 1])) r.closedTail = true;
    return r;
  };
  settle(result);
  const startView = { center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() };
  let pans = 0;
  while (pans < maxPans && (!result.closedHead || !result.closedTail)) {
    const open = !result.closedTail ? result.coords[result.coords.length - 1] : result.coords[0];
    onProgress?.(pans + 1);
    map.jumpTo({ center: open, zoom: Math.max(13, Math.min(map.getZoom(), 14)) });
    await waitIdle(map);
    collectPieces(map, info.name, pieces);
    const next = chainFrom(pieces, info.lngLat, named);
    if (!next || next.coords.length <= result.coords.length) {
      // nothing new appeared at that end: it really ends there
      if (!result.closedTail) result.closedTail = true; else result.closedHead = true;
      pans++;
      continue;
    }
    // keep ends already known to be closed; re-check the rest against the new view
    next.closedHead = next.closedHead || result.closedHead;
    next.closedTail = next.closedTail || result.closedTail;
    result = settle(next);
    pans++;
  }
  if (pans) map.jumpTo(startView);
  return {
    coords: result.coords,
    name: info.name,
    kind: kindLabel(result.kind.cls, result.kind.sub),
    surface: result.kind.surface,
    length: lengthOf(result.coords),
    complete: result.closedHead && result.closedTail,
  };
}

/** Named paths/tracks in the loaded tiles, merged by name: [{ name, kind, length, at: [lon, lat] }]. */
export function namedPathsInView(map) {
  const byName = new Map();
  for (const f of map.querySourceFeatures('osm', { sourceLayer: 'transportation_name', filter: ['all', ['in', ['get', 'class'], ['literal', ['path', 'track']]], ['has', 'name']] })) {
    const name = f.properties.name_en || f.properties.name;
    const e = byName.get(name) || { name, cls: f.properties.class, sub: f.properties.subclass || '', length: 0, keys: new Set(), at: null };
    for (const line of featureLines(f)) {
      const k = lineKey(line);
      if (e.keys.has(k)) continue;
      e.keys.add(k);
      e.length += lengthOf(line);
      if (!e.at) e.at = line[Math.floor(line.length / 2)];
    }
    byName.set(name, e);
  }
  return [...byName.values()]
    .filter((e) => e.length > 150)
    .map((e) => ({ name: e.name, kind: kindLabel(e.cls, e.sub), length: e.length, at: e.at }))
    .sort((a, b) => b.length - a.length);
}
