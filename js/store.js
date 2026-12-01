// Tiny IndexedDB wrapper for the hike library and hike photos. Falls back to memory if IndexedDB is unavailable.
// Every write can notify listeners (used by sync); writes coming *from* sync pass { silent: true }.

const DB_NAME = 'hike3d';
const DB_VERSION = 2; // v2 adds the photos store
const TRACKS = 'tracks';
const PHOTOS = 'photos';

let dbPromise = null;
let memory = null; // { tracks: Map, photos: Map } fallback
const listeners = new Set();

/** Subscribe to local changes: fn({ kind: 'track' | 'photo', op: 'put' | 'delete', id }). */
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(e, opts) {
  if (opts?.silent) return;
  for (const fn of listeners) { try { fn(e); } catch (err) { console.error(err); } }
}

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(e);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(TRACKS)) db.createObjectStore(TRACKS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(PHOTOS)) db.createObjectStore(PHOTOS, { keyPath: 'id' }).createIndex('trackId', 'trackId');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => console.warn('Hike3D database upgrade is waiting for another open tab to close');
  }).catch((e) => {
    console.warn('IndexedDB unavailable, library will not persist:', e);
    memory = { [TRACKS]: new Map(), [PHOTOS]: new Map() };
    return null;
  });
  return dbPromise;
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

/* ── Tracks ──────────────────────────────────────── */
export async function getAllTracks() {
  const db = await openDB();
  if (!db) return [...memory[TRACKS].values()];
  return tx(db, TRACKS, 'readonly', (s) => s.getAll());
}

export async function putTrack(rec, opts) {
  const db = await openDB();
  if (!db) memory[TRACKS].set(rec.id, rec);
  else await tx(db, TRACKS, 'readwrite', (s) => s.put(rec));
  emit({ kind: 'track', op: 'put', id: rec.id }, opts);
}

export async function deleteTrack(id, opts) {
  const db = await openDB();
  await deletePhotosForTrack(id, opts);
  if (!db) memory[TRACKS].delete(id);
  else await tx(db, TRACKS, 'readwrite', (s) => s.delete(id));
  emit({ kind: 'track', op: 'delete', id }, opts);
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
  const ids = (await getPhotos(trackId)).map((p) => p.id);
  for (const id of ids) await deletePhoto(id, opts);
}
