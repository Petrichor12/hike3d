// Sync across devices through Supabase (optional — see config.js and supabase/schema.sql).
//
// How it works
// - Every local change is noted ("dirty" ids, plus tombstones for deletions) even while signed out.
// - A sync run pushes dirty hikes/photos, then pulls everything the server has changed since the last pull.
// - Conflicts: the copy with the newer `updatedAt` wins (last edit wins), per hike / per photo.
// - Photos: the image files go to a private storage bucket (one folder per user), metadata to a table.
// The engine talks to a `local` store and a `remote` through small interfaces, so it can be tested with fakes.
import { SYNC } from '../config.js';

const SUPABASE_ESM = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.0/+esm';
const META_KEY = 'hike3d.sync';

export const syncConfigured = () => !!(SYNC.supabaseUrl && SYNC.supabaseAnonKey);

/* ── Supabase remote ──────────────────────────────── */
export class SupabaseRemote {
  async init() {
    const { createClient } = await import(SUPABASE_ESM);
    this.client = createClient(SYNC.supabaseUrl, SYNC.supabaseAnonKey, {
      auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'hike3d-auth' },
    });
    const { data } = await this.client.auth.getSession(); // also completes a sign-in link (?code=…)
    if (/[?&]code=/.test(location.search)) history.replaceState(null, '', location.pathname + location.hash);
    this.user = data.session?.user || null;
    return this;
  }

  onAuth(cb) {
    this.client.auth.onAuthStateChange((_event, session) => {
      this.user = session?.user || null;
      cb(this.user);
    });
  }

  async signIn(email, redirectTo) {
    const { error } = await this.client.auth.signInWithOtp({ email, options: { emailRedirectTo: redirectTo, shouldCreateUser: true } });
    if (error) throw error;
  }

  async verifyCode(email, token) {
    const { data, error } = await this.client.auth.verifyOtp({ email, token, type: 'email' });
    if (error) throw error;
    this.user = data.user;
    return data.user;
  }

  async signOut() { await this.client.auth.signOut(); this.user = null; }

  async pull(table, since) {
    const rows = [];
    for (let from = 0; ; from += 500) {
      let q = this.client.from(table).select('*').order('updated_at', { ascending: true }).range(from, from + 499);
      if (since) q = q.gt('updated_at', since);
      const { data, error } = await q;
      if (error) throw error;
      rows.push(...data);
      if (data.length < 500) break;
    }
    return rows;
  }

  async push(table, rows) {
    for (let i = 0; i < rows.length; i += 50) {
      const { error } = await this.client.from(table).upsert(rows.slice(i, i + 50), { onConflict: 'user_id,id' });
      if (error) throw error;
    }
  }

  async upload(path, blob) {
    const { error } = await this.client.storage.from('photos').upload(path, blob, { upsert: true, contentType: blob.type || 'image/jpeg' });
    if (error) throw error;
  }

  async download(path) {
    const { data, error } = await this.client.storage.from('photos').download(path);
    if (error) throw error;
    return data;
  }

  async remove(paths) {
    if (!paths.length) return;
    const { error } = await this.client.storage.from('photos').remove(paths);
    if (error) throw error;
  }
}

/* ── Engine ───────────────────────────────────────── */
const photoMeta = ({ image, thumb, ...rest }) => rest;
const hikeData = ({ gpx, ...rest }) => rest; // the original file text stays on the device that imported it

export class SyncEngine {
  /**
   * local: { getAllTracks, putTrack(rec, {silent}), deleteTrack(id, {silent}), getAllPhotos, putPhoto, deletePhoto, onChange }
   * remote: SupabaseRemote-like. onState({ state, user, lastSync, error }). onRemoteChange() after pulled changes.
   */
  constructor({ local, remote, onState, onRemoteChange, metaKey = META_KEY, storage = localStorage }) {
    Object.assign(this, { local, remote, onState, onRemoteChange, metaKey, storage });
    this.state = 'signed-out';
    this.meta = this._loadMeta();
    this._timer = 0;
    this._running = null;
    local.onChange((e) => this._noteLocal(e));
  }

  get user() { return this.remote.user; }

  /* meta: { userId, lastPull: { hikes, photos }, dirty: { hikes: {}, photos: {} }, tomb: { hikes: {}, photos: {} }, lastSync } */
  _loadMeta() {
    let m = null;
    try { m = JSON.parse(this.storage.getItem(this.metaKey)); } catch { /* ignore */ }
    return Object.assign({ userId: null, lastPull: {}, dirty: { hikes: {}, photos: {} }, tomb: { hikes: {}, photos: {} }, lastSync: null }, m || {});
  }
  _saveMeta() { try { this.storage.setItem(this.metaKey, JSON.stringify(this.meta)); } catch { /* ignore */ } }

  _noteLocal({ kind, op, id }) {
    if (String(id).startsWith('preview-')) return;
    const table = kind === 'track' ? 'hikes' : 'photos';
    if (op === 'put') { this.meta.dirty[table][id] = 1; delete this.meta.tomb[table][id]; }
    else { this.meta.tomb[table][id] = 1; delete this.meta.dirty[table][id]; }
    this._saveMeta();
    this.schedule(2500);
  }

  _emit(extra = {}) {
    this.onState?.({ state: this.state, user: this.user, lastSync: this.meta.lastSync, ...extra });
  }

  /** Called when someone signs in/out. A different account on this device starts from a clean slate. */
  async handleUser(user) {
    if (!user) { this.state = 'signed-out'; this._emit(); return; }
    if (this.meta.userId !== user.id) {
      this.meta = { ...this._loadMeta(), userId: user.id, lastPull: {}, fullPush: true };
      this._saveMeta();
    }
    this.state = 'idle';
    this._emit();
    await this.syncNow();
  }

  schedule(delay = 2500) {
    clearTimeout(this._timer);
    if (!this.user) return;
    this._timer = setTimeout(() => this.syncNow(), delay);
  }

  /** One full push + pull. Concurrent calls share the run in progress. */
  syncNow() {
    if (!this.user) return Promise.resolve(false);
    if (this._running) { this._again = true; return this._running; }
    this._running = this._run().finally(() => {
      this._running = null;
      if (this._again) { this._again = false; this.schedule(500); }
    });
    return this._running;
  }

  async _run() {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) { this.state = 'offline'; this._emit(); return false; }
    this.state = 'syncing';
    this._emit();
    const uid = this.user.id;
    let changed = false;
    try {
      /* ── push hikes ── */
      const tracks = new Map((await this.local.getAllTracks()).map((r) => [r.id, r]));
      const hikeIds = this.meta.fullPush ? [...tracks.keys()] : Object.keys(this.meta.dirty.hikes);
      const hikeRows = hikeIds.filter((id) => tracks.has(id)).map((id) => ({ user_id: uid, id, data: hikeData(tracks.get(id)), deleted: false }));
      const hikeTombs = Object.keys(this.meta.tomb.hikes);
      hikeRows.push(...hikeTombs.map((id) => ({ user_id: uid, id, data: {}, deleted: true })));
      if (hikeRows.length) await this.remote.push('hikes', hikeRows);
      for (const id of hikeIds) delete this.meta.dirty.hikes[id];
      for (const id of hikeTombs) delete this.meta.tomb.hikes[id];

      /* ── push photos (files first, then metadata) ── */
      const photos = new Map((await this.local.getAllPhotos()).map((p) => [p.id, p]));
      const photoIds = this.meta.fullPush ? [...photos.keys()] : Object.keys(this.meta.dirty.photos);
      const photoRows = [];
      for (const id of photoIds) {
        const p = photos.get(id);
        if (!p) continue;
        if (p.image) await this.remote.upload(`${uid}/${id}.jpg`, p.image);
        if (p.thumb) await this.remote.upload(`${uid}/${id}_t.jpg`, p.thumb);
        photoRows.push({ user_id: uid, id, hike_id: p.trackId, data: photoMeta(p), deleted: false });
      }
      const photoTombs = Object.keys(this.meta.tomb.photos);
      photoRows.push(...photoTombs.map((id) => ({ user_id: uid, id, hike_id: '', data: {}, deleted: true })));
      if (photoRows.length) await this.remote.push('photos', photoRows);
      if (photoTombs.length) await this.remote.remove(photoTombs.flatMap((id) => [`${uid}/${id}.jpg`, `${uid}/${id}_t.jpg`])).catch(() => {});
      for (const id of photoIds) delete this.meta.dirty.photos[id];
      for (const id of photoTombs) delete this.meta.tomb.photos[id];
      this.meta.fullPush = false;
      this._saveMeta();

      /* ── pull hikes ── */
      const hikesIn = await this.remote.pull('hikes', this.meta.lastPull.hikes);
      for (const row of hikesIn) {
        const mine = tracks.get(row.id);
        if (row.deleted) {
          if (mine) { await this.local.deleteTrack(row.id, { silent: true }); tracks.delete(row.id); changed = true; }
        } else if (!mine || (row.data.updatedAt || 0) > (mine.updatedAt || 0)) {
          const rec = { ...row.data, id: row.id, ...(mine?.gpx ? { gpx: mine.gpx } : {}) };
          await this.local.putTrack(rec, { silent: true });
          tracks.set(row.id, rec);
          changed = true;
        }
        this.meta.lastPull.hikes = row.updated_at;
      }

      /* ── pull photos ── */
      const photosIn = await this.remote.pull('photos', this.meta.lastPull.photos);
      for (const row of photosIn) {
        const mine = photos.get(row.id);
        if (row.deleted) {
          if (mine) { await this.local.deletePhoto(row.id, { silent: true }); changed = true; }
        } else {
          const theirs = row.data.updatedAt || row.data.addedAt || 0, ours = mine ? mine.updatedAt || mine.addedAt || 0 : -1;
          if (!mine || theirs > ours) {
            const image = mine?.image || (await this.remote.download(`${uid}/${row.id}.jpg`));
            const thumb = mine?.thumb || (await this.remote.download(`${uid}/${row.id}_t.jpg`).catch(() => image));
            await this.local.putPhoto({ ...row.data, id: row.id, trackId: row.hike_id, image, thumb }, { silent: true });
            changed = true;
          }
        }
        this.meta.lastPull.photos = row.updated_at;
      }

      this.meta.lastSync = Date.now();
      this._saveMeta();
      this.state = 'idle';
      this._emit({ pushed: hikeRows.length + photoRows.length, pulled: hikesIn.length + photosIn.length });
      if (changed) await this.onRemoteChange?.();
      return true;
    } catch (e) {
      console.error('Sync failed', e);
      this._saveMeta();
      this.state = 'error';
      this._emit({ error: e.message || String(e) });
      return false;
    }
  }
}
