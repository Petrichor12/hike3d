// Tiny IndexedDB wrapper for the hike library and hike photos. Falls back to memory if IndexedDB is unavailable.
// Every write can notify listeners (used by sync); writes coming *from* sync pass { silent: true }.
//
// Storage format
// - Route points are stored packed in typed arrays (rec.pp) instead of one small array per point: the browser
//   reads and writes those ~10× faster, which is most of the app's start-up time with a few hundred hikes.
//   Callers never see this: records go in and come out with a plain `points` array.
// - The original GPX text of an imported file lives in a separate database (FILES_DB), fetched only when you
//   download the file again. It used to sit inside every hike record and was loaded into memory at start-up.
// - Older records (plain points, inline gpx) are still read fine and are converted in the background.

const DB_NAME = 'hike3d';
const DB_VERSION = 2; // v2 adds the photos store
const TRACKS = 'tracks';
const PHOTOS = 'photos';
const FILES_DB = 'hike3d-files'; // separate database, so adding it needed no upgrade of the main one
const FILES = 'gpx';

let dbPromise = null;
let filesPromise = null;
let memory = null; // { tracks: Map, photos: Map, gpx: Map } fallback
const listeners = new Set();

// Other tabs of the app (or the installed app next to a browser tab) hear about changes too.
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('hike3d-store') : null;
const remoteListeners = new Set();
if (channel) channel.onmessage = (e) => { for (const fn of remoteListeners) { try { fn(e.data); } catch (err) { console.error(err); } } };

/** Subscribe to local changes: fn({ kind: 'track' | 'photo', op: 'put' | 'delete', id }). */
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
/** Subscribe to changes made in another tab of the app (same event shape). */
export function onOtherTabChange(fn) { remoteListeners.add(fn); return () => remoteListeners.delete(fn); }

function emit(e, opts) {
  try { channel?.postMessage(e); } catch { /* closed */ }
  if (opts?.silent) return;
  for (const fn of listeners) { try { fn(e); } catch (err) { console.error(err); } }
}

function open(name, version, upgrade) {
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(name, version);
    } catch (e) {
      reject(e);
      return;
    }
    req.onupgradeneeded = () => upgrade(req.result);
    req.onsuccess = () => {
      // Let a future version of the app upgrade the database even while this tab is open.
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => console.warn('Hike3D database upgrade is waiting for another open tab to close');
  });
}

function ensureMemory() {
  memory ||= { [TRACKS]: new Map(), [PHOTOS]: new Map(), [FILES]: new Map() };
  return null;
}

function openDB() {
  dbPromise ||= open(DB_NAME, DB_VERSION, (db) => {
    if (!db.objectStoreNames.contains(TRACKS)) db.createObjectStore(TRACKS, { keyPath: 'id' });
    if (!db.objectStoreNames.contains(PHOTOS)) db.createObjectStore(PHOTOS, { keyPath: 'id' }).createIndex('trackId', 'trackId');
  }).catch((e) => {
    console.warn('IndexedDB unavailable, library will not persist:', e);
    return ensureMemory();
  });
  return dbPromise;
}

function openFiles() {
  filesPromise ||= open(FILES_DB, 1, (db) => {
    if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES, { keyPath: 'id' });
  }).catch((e) => {
    console.warn('File store unavailable:', e);
    return ensureMemory();
  });
  return filesPromise;
}

function tx(db, storeName, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(storeName, mode);
    const req = fn(t.objectStore(storeName));
    t.oncomplete = () => resolve(req && req.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const isPersistent = async () => !!(await openDB());

/* ── Packed points ───────────────────────────────── */
const nan = (v) => (v == null ? NaN : v);
const nul = (v) => (Number.isNaN(v) ? null : v);

/** Record as stored: points → typed arrays, no inline GPX text. */
function pack(rec) {
  const { points, gpx, demEle, ...rest } = rec;
  const n = points.length;
  const lon = new Float64Array(n), lat = new Float64Array(n), ele = new Float64Array(n), time = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = points[i];
    lon[i] = p[0]; lat[i] = p[1]; ele[i] = nan(p[2]); time[i] = nan(p[3]);
  }
  const out = { ...rest, pp: { lon, lat, ele, time } };
  if (Array.isArray(demEle)) out.demEle = Float64Array.from(demEle, nan);
  return out;
}

/** Stored record → the plain record the app works with. Handles the older unpacked format too. */
function unpack(stored) {
  if (!stored || !stored.pp) {
    if (stored && typeof stored.gpx === 'string') { const { gpx, ...rest } = stored; return { ...rest, hasGpx: true }; }
    return stored;
  }
  const { pp, ...rec } = stored;
  const { lon, lat, ele, time } = pp;
  const n = lon.length;
  const points = new Array(n);
  for (let i = 0; i < n; i++) points[i] = [lon[i], lat[i], nul(ele[i]), nul(time[i])];
  rec.points = points;
  if (rec.demEle && !Array.isArray(rec.demEle)) rec.demEle = Array.from(rec.demEle, nul);
  return rec;
}

/* ── Tracks ──────────────────────────────────────── */
export async function getAllTracks() {
  const db = await openDB();
  if (!db) return [...memory[TRACKS].values()];
  const stored = await tx(db, TRACKS, 'readonly', (s) => s.getAll());
  const old = stored.filter((r) => r && !r.pp && Array.isArray(r.points));
  if (old.length) scheduleConversion(old.map((r) => r.id));
  return stored.map(unpack);
}

export async function putTrack(rec, opts) {
  const db = await openDB();
  // A record may still carry the original file's text (fresh import, old backup): it goes to the file store.
  if (typeof rec.gpx === 'string') {
    await putFile(rec.id, rec.gpx).catch((e) => console.warn('Could not keep the original file', e));
    rec = { ...rec, hasGpx: true };
    delete rec.gpx;
  }
  if (!db) memory[TRACKS].set(rec.id, rec);
  else await tx(db, TRACKS, 'readwrite', (s) => s.put(pack(rec)));
  emit({ kind: 'track', op: 'put', id: rec.id }, opts);
}

export async function deleteTrack(id, opts) {
  const db = await openDB();
  await deletePhotosForTrack(id, opts);
  if (!db) memory[TRACKS].delete(id);
  else await tx(db, TRACKS, 'readwrite', (s) => s.delete(id));
  await deleteFile(id).catch(() => {});
  emit({ kind: 'track', op: 'delete', id }, opts);
}

/** Convert old-format records to the packed format, a few at a time while the app is idle. */
function scheduleConversion(ids) {
  const idle = (fn) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(fn, { timeout: 4000 }) : setTimeout(fn, 1500));
  const step = async () => {
    const db = await openDB();
    if (!db) return;
    for (const id of ids.splice(0, 8)) {
      try {
        // Read and rewrite inside one transaction, so an edit made meanwhile is never overwritten by an old copy.
        const cur = await tx(db, TRACKS, 'readonly', (s) => s.get(id));
        if (!cur || cur.pp || !Array.isArray(cur.points)) continue;
        if (typeof cur.gpx === 'string') await putFile(id, cur.gpx);
        await new Promise((resolve, reject) => {
          const t = db.transaction(TRACKS, 'readwrite');
          const s = t.objectStore(TRACKS);
          const get = s.get(id);
          get.onsuccess = () => {
            const now = get.result;
            if (now && !now.pp && Array.isArray(now.points)) s.put(pack({ ...now, ...(typeof now.gpx === 'string' ? { hasGpx: true } : {}) }));
          };
          t.oncomplete = resolve;
          t.onerror = t.onabort = () => reject(t.error);
        });
      } catch (e) {
        console.warn('Could not convert a stored hike to the new format', id, e);
      }
    }
    if (ids.length) idle(step);
  };
  idle(step);
}

/* ── Original files (GPX text of imported hikes) ─── */
export async function putFile(id, text) {
  const db = await openFiles();
  if (!db) memory[FILES].set(id, text);
  else await tx(db, FILES, 'readwrite', (s) => s.put({ id, gpx: text }));
}

export async function getFile(id) {
  const db = await openFiles();
  if (!db) return memory[FILES].get(id) ?? null;
  const hit = (await tx(db, FILES, 'readonly', (s) => s.get(id)))?.gpx;
  if (hit != null) return hit;
  // not converted yet: older records carry the text inline
  const main = await openDB();
  const old = main ? await tx(main, TRACKS, 'readonly', (s) => s.get(id)) : null;
  return typeof old?.gpx === 'string' ? old.gpx : null;
}

export async function deleteFile(id) {
  const db = await openFiles();
  if (!db) memory[FILES].delete(id);
  else await tx(db, FILES, 'readwrite', (s) => s.delete(id));
}

/** id → GPX text for every stored original file (for backups). */
export async function getAllFiles() {
  const db = await openFiles();
  if (!db) return new Map(memory[FILES]);
  return new Map((await tx(db, FILES, 'readonly', (s) => s.getAll())).map((f) => [f.id, f.gpx]));
}

/* ── Photos ({ id, trackId, image: Blob, thumb: Blob, lat, lon, time, caption, placed }) ── */
export async function getPhotos(trackId) {
  const db = await openDB();
  if (!db) return [...memory[PHOTOS].values()].filter((p) => p.trackId === trackId);
  return tx(db, PHOTOS, 'readonly', (s) => s.index('trackId').getAll(trackId));
}

export async function getAllPhotos() {
  const db = await openDB();
  if (!db) return [...memory[PHOTOS].values()];
  return tx(db, PHOTOS, 'readonly', (s) => s.getAll());
}

export async function putPhoto(photo, opts) {
  const db = await openDB();
  if (!db) memory[PHOTOS].set(photo.id, photo);
  else await tx(db, PHOTOS, 'readwrite', (s) => s.put(photo));
  emit({ kind: 'photo', op: 'put', id: photo.id }, opts);
}

export async function deletePhoto(id, opts) {
  const db = await openDB();
  if (!db) memory[PHOTOS].delete(id);
  else await tx(db, PHOTOS, 'readwrite', (s) => s.delete(id));
  emit({ kind: 'photo', op: 'delete', id }, opts);
}

export async function deletePhotosForTrack(trackId, opts) {
  const db = await openDB();
  // keys only: no need to read the image blobs just to delete them
  const ids = db
    ? await tx(db, PHOTOS, 'readonly', (s) => s.index('trackId').getAllKeys(trackId))
    : [...memory[PHOTOS].values()].filter((p) => p.trackId === trackId).map((p) => p.id);
  for (const id of ids) await deletePhoto(id, opts);
}
