// Tiny IndexedDB wrapper for the hike library. Falls back to memory if IndexedDB is unavailable.

const DB_NAME = 'hike3d';
const DB_VERSION = 1;
const STORE = 'tracks';

let dbPromise = null;
let memory = null; // Map fallback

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
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((e) => {
    console.warn('IndexedDB unavailable, library will not persist:', e);
    memory = new Map();
    return null;
  });
  return dbPromise;
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    const req = fn(store);
    t.oncomplete = () => resolve(req && req.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const isPersistent = async () => !!(await openDB());

export async function getAllTracks() {
  const db = await openDB();
  if (!db) return [...memory.values()];
  return tx(db, 'readonly', (s) => s.getAll());
}

export async function putTrack(rec) {
  const db = await openDB();
  if (!db) return void memory.set(rec.id, rec);
  return tx(db, 'readwrite', (s) => s.put(rec));
}

export async function deleteTrack(id) {
  const db = await openDB();
  if (!db) return void memory.delete(id);
  return tx(db, 'readwrite', (s) => s.delete(id));
}
