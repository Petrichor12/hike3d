// Marked hiking routes from OpenStreetMap, via the Waymarked Trails API (hiking.waymarkedtrails.org).
// The API speaks Web Mercator metres, so coordinates are converted both ways here.
import { haversine } from './geo.js';

const WMT = 'https://hiking.waymarkedtrails.org/api/v1';
export const GROUP_LABELS = { INT: 'International', NAT: 'National', REG: 'Regional', LOC: 'Local' };

const R = 6378137;
const toMerc = (lon, lat) => [(lon * Math.PI / 180) * R, Math.log(Math.tan(Math.PI / 4 + (Math.max(-85, Math.min(85, lat)) * Math.PI) / 360)) * R];
const fromMerc = ([x, y]) => [(x / R) * 180 / Math.PI, ((2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * 180) / Math.PI];

export const symbolUrl = (id) => `${WMT}/symbols/id/${encodeURIComponent(id)}.svg`;
export const osmUrl = (id) => `https://www.openstreetmap.org/relation/${id}`;
export const wmtUrl = (id) => `https://hiking.waymarkedtrails.org/#route?id=${id}`;

async function getJson(url, signal) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, 25000);
  signal?.addEventListener('abort', () => ctrl.abort());
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (e) {
    // our own timeout is a failure to report, not "the caller moved on"
    if (timedOut) throw Object.assign(new Error('The trail service took too long to answer'), { name: 'TimeoutError' });
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Routes intersecting a lon/lat box [[w, s], [e, n]]. */
export async function listTrails([[w, s], [e, n]], { limit = 40, signal } = {}) {
  const [x0, y0] = toMerc(w, s), [x1, y1] = toMerc(e, n);
  const j = await getJson(`${WMT}/list/by_area?bbox=${x0.toFixed(0)},${y0.toFixed(0)},${x1.toFixed(0)},${y1.toFixed(0)}&limit=${limit}`, signal);
  return (j.results || []).filter((r) => r.type === 'relation');
}

export async function trailDetails(id, signal) {
  return getJson(`${WMT}/details/relation/${encodeURIComponent(id)}`, signal);
}

/** Leaf way geometries (Web Mercator) in route order; takes the forward branch of split sections. */
function collectWays(node, out) {
  if (!node) return;
  if (Array.isArray(node)) { node.forEach((n) => collectWays(n, out)); return; }
  if (node.geometry?.type === 'LineString') { out.push(node.geometry.coordinates); return; }
  for (const key of ['main', 'ways', 'forward']) if (node[key]) collectWays(node[key], out);
}

/**
 * One continuous line [[lon, lat]] from a route's ways: each way is flipped as needed so it continues
 * from the previous one; small gaps between sections are bridged with a straight jump.
 */
export function trailCoords(details) {
  const ways = [];
  collectWays(details.route, ways);
  const lines = ways.map((w) => w.map(fromMerc)).filter((w) => w.length >= 2);
  if (!lines.length) return [];
  const out = [];
  lines.forEach((line, i) => {
    let seg = line;
    if (i === 0 && lines.length > 1) {
      const next = lines[1];
      const dStart = Math.min(haversine(line[0], next[0]), haversine(line[0], next[next.length - 1]));
      const dEnd = Math.min(haversine(line[line.length - 1], next[0]), haversine(line[line.length - 1], next[next.length - 1]));
      if (dStart < dEnd) seg = [...line].reverse();
    } else if (out.length) {
      const last = out[out.length - 1];
      if (haversine(last, line[line.length - 1]) < haversine(last, line[0])) seg = [...line].reverse();
    }
    for (const c of seg) {
      const prev = out[out.length - 1];
      if (prev && Math.abs(prev[0] - c[0]) < 1e-7 && Math.abs(prev[1] - c[1]) < 1e-7) continue;
      out.push(c);
    }
  });
  return out;
}

export function describeTrail(details) {
  const t = details.tags || {};
  return {
    id: details.id,
    name: details.name || t.name || `Route ${details.id}`,
    localName: details.local_name && details.local_name !== details.name ? details.local_name : '',
    ref: details.ref || t.ref || '',
    group: GROUP_LABELS[details.group] || '',
    length: details.route?.length || null,
    symbolId: details.symbol_id,
    difficulty: t.sac_scale ? t.sac_scale.replace(/_/g, ' ') : '',
    operator: t.operator || '',
    description: t.description || t['description:en'] || '',
    website: details.url || t.website || '',
    from: t.from || '',
    to: t.to || '',
    roundtrip: t.roundtrip === 'yes',
  };
}
