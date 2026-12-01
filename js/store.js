// Tiny IndexedDB wrapper for the hike library and hike photos. Falls back to memory if IndexedDB is unavailable.

const DB_NAME = 'hike3d';
const DB_VERSION = 2; // v2 adds the photos store
const TRACKS = 'tracks';
const PHOTOS = 'photos';

let dbPromise = null;
let memory = null; // { tracks: Map, photos: Map } fallback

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

export async function putTrack(rec) {
  const db = await openDB();
  if (!db) return void memory[TRACKS].set(rec.id, rec);
  return tx(db, TRACKS, 'readwrite', (s) => s.put(rec));
}

export async function deleteTrack(id) {
  const db = await openDB();
  if (!db) return void memory[TRACKS].delete(id);
  await deletePhotosForTrack(id);
  return tx(db, TRACKS, 'readwrite', (s) => s.delete(id));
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

export async function putPhoto(photo) {
  const db = await openDB();
  if (!db) return void memory[PHOTOS].set(photo.id, photo);
  return tx(db, PHOTOS, 'readwrite', (s) => s.put(photo));
}

export async function deletePhoto(id) {
  const db = await openDB();
  if (!db) return void memory[PHOTOS].delete(id);
  return tx(db, PHOTOS, 'readwrite', (s) => s.delete(id));
}

export async function deletePhotosForTrack(trackId) {
  const db = await openDB();
  if (!db) {
    for (const [id, p] of memory[PHOTOS]) if (p.trackId === trackId) memory[PHOTOS].delete(id);
    return;
  }
  const ids = (await getPhotos(trackId)).map((p) => p.id);
  if (!ids.length) return;
  await tx(db, PHOTOS, 'readwrite', (s) => { let r; for (const id of ids) r = s.delete(id); return r; });
}
