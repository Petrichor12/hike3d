// Hike records: what's stored, defaults for older/imported records, and the derived in-memory track.
import { cumulativeDistances, computeStats, bounds, haversine, unwrapLongitudes } from './geo.js';

/** Identity colours for routes (assigned in order on import, never re-shuffled). */
export const PALETTE = ['#ff7a45', '#4cc9f0', '#f72585', '#b5e48c', '#ffd166', '#9b5de5', '#06d6a0', '#ef476f', '#00bbf9', '#fee440', '#f15bb5', '#90be6d'];

export const STATUSES = {
  completed: { label: 'Completed' },
  planned: { label: 'Planned' },
};

/** Fields persisted in IndexedDB and in backups. Everything else on a track is derived. */
const FIELDS = [
  'id', 'name', 'title', 'region', 'desc', 'notes', 'tags', 'status', 'completedOn',
  'fileName', 'format', 'color', 'addedAt', 'updatedAt', 'hasGpx', 'points', 'waypoints', 'eleSource', 'demEle', 'links', 'lists',
];
// hasGpx: the original GPX file's text is kept on this device (store.getFile) — it is not part of the record.

const pad = (n) => String(n).padStart(2, '0');
/** Local calendar date (YYYY-MM-DD) for a timestamp. */
export const isoDate = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
export const todayIso = () => isoDate(Date.now());

/** "Tengchong - Yunfeng Mountain" → { region: "Tengchong", title: "Yunfeng Mountain" } */
export function splitName(name) {
  const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(name || '');
  return m ? { region: m[1].trim(), title: m[2].trim() } : { region: '', title: (name || 'Untitled hike').trim() };
}

export const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);

/**
 * An id made from the route itself, for imported files and saved trails: the same file imported on two devices
 * gets the same id, so once both have synced it is one hike instead of two. Coordinates are rounded to ~10 cm;
 * the result is shaped like the random ids (a version-8 UUID).
 */
export async function routeId(points) {
  try {
    const parts = new Array(points.length);
    for (let i = 0; i < points.length; i++) parts[i] = `${Math.round(points[i][0] * 1e6)},${Math.round(points[i][1] * 1e6)}`;
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join(';'))));
    d[6] = (d[6] & 0x0f) | 0x80; // version 8 ("custom")
    d[8] = (d[8] & 0x3f) | 0x80; // RFC 4122 variant
    const h = [...d.subarray(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  } catch {
    return newId(); // no Web Crypto (a page that isn't https): a random id, as before
  }
}

/** Fill in defaults so records from Stage 1 (or fresh imports) have every Stage 2 field. */
export function normalizeRecord(rec) {
  const r = { ...rec };
  if (r.title == null) {
    const s = splitName(r.name);
    r.title = s.title;
    if (r.region == null) r.region = s.region;
  }
  r.region = r.region || '';
  r.desc = r.desc || '';
  r.notes = r.notes || '';
  r.tags = Array.isArray(r.tags) ? r.tags : [];
  r.lists = Array.isArray(r.lists) ? r.lists.filter(Boolean) : [];
  r.waypoints = Array.isArray(r.waypoints) ? r.waypoints : [];
  if (!STATUSES[r.status]) {
    // A recording with timestamps was almost certainly hiked; a plain route is a plan.
    const t0 = r.points?.[0]?.[3];
    r.status = t0 ? 'completed' : 'planned';
    r.completedOn = t0 ? isoDate(t0) : null;
  }
  if (r.status !== 'completed') r.completedOn = null;
  r.completedOn = r.completedOn || null;
  r.eleSource = r.eleSource === 'dem' && Array.isArray(r.demEle) ? 'dem' : 'gpx';
  r.format = r.format || 'gpx';
  r.hasGpx = !!r.hasGpx;
  delete r.gpx; // older records/backups carried the file text inline; callers move it to the file store first
  if (typeof r.color !== 'string' || !/^#[0-9a-f]{3,8}$/i.test(r.color)) r.color = PALETTE[0]; // only ever a hex colour
  r.addedAt = r.addedAt || Date.now();
  r.updatedAt = r.updatedAt || r.addedAt;
  return r;
}

/** Does the file carry usable elevation? (All zeros — e.g. KML "lon,lat,0" — is a placeholder, not elevation.) */
export function hasGpsElevation(points) {
  let known = 0, nonZero = false;
  for (const p of points) if (p[2] != null) { known++; if (p[2] !== 0) nonZero = true; }
  return nonZero && known >= points.length * 0.5;
}

/** Points with the elevation source the user picked (GPS from the file, or sampled from the terrain model). */
export function effectivePoints(rec) {
  if (rec.eleSource === 'dem' && Array.isArray(rec.demEle) && rec.demEle.length === rec.points.length) {
    return rec.points.map((p, i) => [p[0], p[1], rec.demEle[i], p[3]]);
  }
  return rec.points;
}

let fidSeq = 1;
/** Build the in-memory track: record fields + derived geometry/stats. `prev` keeps the map feature id stable. */
export function buildTrack(rec, prev) {
  const r = normalizeRecord(rec);
  const pts = effectivePoints(r);
  const dist = cumulativeDistances(pts);
  // (bounds of a route across the 180° meridian run past 180 instead of spanning the whole world)
  return { ...r, pts, dist, fid: prev?.fid ?? fidSeq++, stats: computeStats(pts, dist), bounds: bounds(unwrapLongitudes(pts)), rs: null };
}

export function toRecord(t) {
  const out = {};
  for (const k of FIELDS) if (t[k] !== undefined) out[k] = t[k];
  return out;
}

export const isLoop = (t) => t.stats.distance > 500 && haversine(t.points[0], t.points[t.points.length - 1]) < 120;
export const displayName = (t) => (t.region ? `${t.region} - ${t.title}` : t.title);

/* ── Backup ────────────────────────────────────────── */
const blobToDataURL = (b) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(b);
});
const dataURLToBlob = async (u) => (await fetch(u)).blob();

/**
 * Whole library as a Blob of JSON. Photos are embedded as data URLs (they're already resized to ≤1600 px);
 * `files` (id → original GPX text) is folded back into the records. Built in pieces, one photo at a time, so a
 * photo-heavy library doesn't have to fit in a single string or in memory twice.
 */
export async function makeBackup(tracks, photos = [], files = new Map()) {
  const parts = [`{"app":"hike3d","version":3,"exportedAt":${JSON.stringify(new Date().toISOString())},"tracks":[`];
  tracks.forEach((t, i) => {
    const rec = toRecord(t);
    const gpx = files.get(t.id);
    if (typeof gpx === 'string') rec.gpx = gpx;
    parts.push((i ? ',' : '') + JSON.stringify(rec));
  });
  parts.push('],"photos":[');
  let n = 0;
  for (const p of photos) {
    if (!(p.image instanceof Blob)) continue;
    const item = { ...p, image: await blobToDataURL(p.image), thumb: await blobToDataURL(p.thumb instanceof Blob ? p.thumb : p.image) };
    parts.push((n++ ? ',' : '') + JSON.stringify(item));
  }
  parts.push(']}');
  return new Blob(parts, { type: 'application/json' });
}

export async function parseBackup(text) {
  const j = JSON.parse(text);
  if (j?.app !== 'hike3d' || !Array.isArray(j.tracks)) throw new Error('not a Hike3D backup');
  const records = j.tracks.filter((r) => r && r.id && Array.isArray(r.points) && r.points.length >= 2);
  const photos = [];
  for (const p of Array.isArray(j.photos) ? j.photos : []) {
    if (!p?.id || !p.trackId || typeof p.image !== 'string') continue;
    try {
      photos.push({ ...p, image: await dataURLToBlob(p.image), thumb: await dataURLToBlob(p.thumb || p.image) });
    } catch (e) {
      console.warn('Skipping unreadable photo in backup', e);
    }
  }
  return { records, photos };
}
