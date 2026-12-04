// Sync across devices through Supabase (optional — see config.js and supabase/schema.sql).
//
// How it works
// - Every local change is noted ("dirty" ids; deletions as timestamped tombstones) from the moment the app
//   starts — the engine exists before the sync service is reachable, so nothing made offline is forgotten.
// - A sync run first pulls what the server changed since the last pull and merges it record by record: the copy
//   edited last wins (`updatedAt`), and an edit made after a deletion elsewhere wins over the deletion (and the
//   other way round). Only then does it push what is still newer here. A device that was offline for a week
//   therefore can't overwrite newer edits from another device.
// - The pull position only moves forward once a whole batch has been applied; anything that failed or was edited
//   here mid-run is simply looked at again next time.
// - Photos: the image files go to a private storage bucket (one folder per user), metadata to a table. One photo
//   that won't upload doesn't hold up the rest.
// - The bookkeeping lives in localStorage and is re-read before every change, so two open tabs don't lose each
//   other's notes; only one tab syncs at a time.
// The engine talks to a `local` store and a `remote` through small interfaces, so it can be tested with fakes.
import { SYNC } from '../config.js';

const SUPABASE_ESM = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.0/+esm';
const META_KEY = 'hike3d.sync';

export const syncConfigured = () => !!(SYNC.supabaseUrl && SYNC.supabaseAnonKey);

/* ── Supabase remote ──────────────────────────────── */
let importTries = 0;

export class SupabaseRemote {
  async init() {
    // (a retry gets its own URL: some browsers remember a failed module load for the life of the page)
    const { createClient } = await import(importTries++ ? `${SUPABASE_ESM}?retry=${importTries}` : SUPABASE_ESM);
    this.client = createClient(SYNC.supabaseUrl, SYNC.supabaseAnonKey, {
      auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'hike3d-auth' },
    });
    const { data } = await this.client.auth.getSession(); // also completes a sign-in link (?code=…)
    if (/[?&]code=/.test(location.search)) history.replaceState(null, '', location.pathname + location.hash);
    this.user = data.session?.user || null;
    return this;
  }

  /** cb(user, event) on sign-in, sign-out and token refresh. */
  onAuth(cb) {
    this.client.auth.onAuthStateChange((event, session) => {
      this.user = session?.user || null;
      cb(this.user, event);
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

  async signOut() {
    // 'local': end the session on this device even when the server can't be reached
    const { error } = await this.client.auth.signOut({ scope: 'local' });
    if (error) throw error;
    this.user = null;
  }

  /** Rows changed after `since` (server time), oldest first. Hikes carry whole routes, so pages are small. */
  async pull(table, since) {
    const page = table === 'hikes' ? 40 : 500;
    const rows = [];
    for (let from = 0; ; from += page) {
      let q = this.client.from(table).select('*').order('updated_at', { ascending: true }).order('id', { ascending: true }).range(from, from + page - 1);
      if (since) q = q.gt('updated_at', since);
      const { data, error } = await q;
      if (error) throw error;
      rows.push(...data);
      if (data.length < page) break;
    }
    return rows;
  }

  async push(table, rows) {
    const size = table === 'hikes' ? 20 : 200;
    for (let i = 0; i < rows.length; i += size) {
      const { error } = await this.client.from(table).upsert(rows.slice(i, i + size), { onConflict: 'user_id,id' });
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
const hikeData = ({ gpx, hasGpx, ...rest }) => rest; // the original file stays on the device that imported it
const isPreview = (id) => String(id).startsWith('preview-');
const untouched = (rec) => (rec.updatedAt || 0) <= (rec.addedAt || 0); // never edited since it was added
const emptyMeta = () => ({
  userId: null, signedOut: false, lastPull: {}, lastSync: null,
  dirty: { hikes: {}, photos: {} }, // ids changed here since they were last pushed
  tomb: { hikes: {}, photos: {} }, // ids deleted here → when (ms)
  uploaded: {}, // photo ids whose image files are on the server (a caption edit doesn't re-upload them)
});

export class SyncEngine {
  /**
   * local: { getAllTracks, putTrack(rec, {silent}), deleteTrack(id, {silent}), getAllPhotos, putPhoto, deletePhoto, onChange }
   * remote: SupabaseRemote-like; may be attached later with attach() (local changes are noted from construction).
   * onState({ state, user, lastSync, error }). onRemoteChange() after pulled changes were stored.
   * confirmAccountSwitch(): async → false to refuse signing a different account into a device that holds another's hikes.
   */
  constructor({ local, remote = null, onState, onRemoteChange, confirmAccountSwitch, metaKey = META_KEY, storage = localStorage, locks = globalThis.navigator?.locks }) {
    Object.assign(this, { local, remote, onState, onRemoteChange, confirmAccountSwitch, metaKey, storage, locks });
    this.state = 'signed-out';
    this._timer = 0;
    this._running = null;
    this._touched = null; // ids changed locally while a run is in progress
    local.onChange((e) => this._noteLocal(e));
  }

  attach(remote) { this.remote = remote; }
  get user() { return this.remote?.user || null; }
  /** Bookkeeping, always read fresh (another tab may have written it). */
  get meta() { return this._loadMeta(); }

  _loadMeta() {
    let m = null;
    try { m = JSON.parse(this.storage.getItem(this.metaKey)); } catch { /* ignore */ }
    const base = emptyMeta();
    if (!m || typeof m !== 'object') return base;
    const out = { ...base, ...m };
    for (const k of ['dirty', 'tomb']) out[k] = { hikes: { ...(m[k]?.hikes || {}) }, photos: { ...(m[k]?.photos || {}) } };
    out.lastPull = { ...(m.lastPull || {}) };
    out.uploaded = { ...(m.uploaded || {}) };
    return out;
  }

  /** Read–change–write the bookkeeping in one go. */
  _update(fn) {
    const m = this._loadMeta();
    fn(m);
    try { this.storage.setItem(this.metaKey, JSON.stringify(m)); } catch { /* storage full/blocked: sync just retries more */ }
    return m;
  }

  _noteLocal({ kind, op, id }) {
    if (isPreview(id)) return;
    const table = kind === 'track' ? 'hikes' : 'photos';
    this._update((m) => {
      if (op === 'put') {
        m.dirty[table][id] = 1;
        delete m.tomb[table][id];
      } else {
        delete m.dirty[table][id];
        if (table === 'photos') delete m.uploaded[id];
        // A deletion is only passed on while this device is linked to an account. Deleted while signed out
        // stays a local matter ("your hikes stay on this device"); signing back in brings the hike back.
        if (m.userId && !m.signedOut) m.tomb[table][id] = Date.now();
      }
    });
    this._touched?.[table].add(id);
    this.schedule(2500);
  }

  _emit(extra = {}) {
    this.onState?.({ state: this.state, user: this.user, lastSync: this._loadMeta().lastSync, ...extra });
  }

  /** Called when someone signs in/out (signedOut: an explicit sign-out, not just "no session yet"). */
  async handleUser(user, { signedOut = false } = {}) {
    if (!user) {
      if (signedOut) this._update((m) => { m.signedOut = true; });
      this.state = 'signed-out';
      this._emit();
      return;
    }
    const m = this._loadMeta();
    if (m.userId !== user.id) {
      // Another account used this device before: its hikes are still here and would be added to this account.
      if (m.userId && this.confirmAccountSwitch && !(await this.confirmAccountSwitch())) {
        await this.remote.signOut().catch(() => {});
        this.state = 'signed-out';
        this._emit();
        return;
      }
      // First sync of this account on this device: pull everything, offer everything that is here.
      this._update((x) => Object.assign(x, { userId: user.id, signedOut: false, lastPull: {}, fullPush: true, uploaded: {}, tomb: { hikes: {}, photos: {} } }));
    } else if (m.signedOut) {
      // Back after signing out: look at everything again (hikes deleted here meanwhile come back).
      this._update((x) => Object.assign(x, { signedOut: false, lastPull: {} }));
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

  /** One full pull + push. Concurrent calls share the run in progress; only one tab runs at a time. */
  syncNow() {
    if (!this.user) return Promise.resolve(false);
    if (this._running) { this._again = true; return this._running; }
    const run = () => (this.locks?.request
      ? this.locks.request('hike3d-sync', { ifAvailable: true }, (lock) => (lock ? this._run() : false))
      : this._run());
    this._running = Promise.resolve().then(run).catch((e) => { console.error('Sync failed', e); return false; }).finally(() => {
      this._running = null;
      if (this._again) { this._again = false; this.schedule(500); }
    });
    return this._running;
  }

  async _run() {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) { this.state = 'offline'; this._emit(); return false; }
    const uid = this.user?.id;
    if (!uid) return false;
    this.state = 'syncing';
    this._emit();
    let changed = false;
    const problems = [];
    const touched = (this._touched = { hikes: new Set(), photos: new Set() });
    try {
      let meta = this._loadMeta();
      if (meta.fullPush) {
        const [ts, ps] = await Promise.all([this.local.getAllTracks(), this.local.getAllPhotos()]);
        meta = this._update((m) => {
          for (const t of ts) if (!isPreview(t.id)) m.dirty.hikes[t.id] = 1;
          for (const p of ps) if (!isPreview(p.trackId)) m.dirty.photos[p.id] = 1;
          m.fullPush = false;
        });
      }

      /* ── hikes: pull and merge ── */
      const hikesIn = await this.remote.pull('hikes', meta.lastPull.hikes);
      meta = this._loadMeta();
      let tracks = null;
      if (hikesIn.length || Object.keys(meta.dirty.hikes).length) tracks = new Map((await this.local.getAllTracks()).map((r) => [r.id, r]));
      let deferred = false;
      const settled = []; // ids where the server's version was taken: nothing of ours left to push
      for (const row of hikesIn) {
        if (touched.hikes.has(row.id)) { deferred = true; continue; } // being edited right now: decide next run
        const mine = tracks.get(row.id);
        const tomb = meta.tomb.hikes[row.id];
        if (row.deleted) {
          const deletedAt = Date.parse(row.updated_at) || 0;
          if (mine && meta.dirty.hikes[row.id] && (mine.updatedAt || 0) > deletedAt) continue; // edited here after it was deleted elsewhere: the edit wins
          if (mine) { await this.local.deleteTrack(row.id, { silent: true }); tracks.delete(row.id); changed = true; }
          settled.push(row.id);
        } else if (tomb) {
          // deleted here, still alive on the server: whichever happened last wins
          if ((row.data.updatedAt || 0) > (tomb === 1 ? Date.now() : tomb)) {
            const rec = { ...row.data, id: row.id };
            await this.local.putTrack(rec, { silent: true });
            tracks.set(row.id, rec);
            changed = true;
            settled.push(row.id);
          }
        } else if (!mine || (row.data.updatedAt || 0) > (mine.updatedAt || 0) || (untouched(mine) && (row.data.updatedAt || 0) !== (mine.updatedAt || 0))) {
          // (untouched: this device imported the same file as another one — same route, same id — and nobody
          // edited it here since. The copy on the server may carry edits, ticks and notes: it wins even if this
          // import happened later.)
          const rec = { ...row.data, id: row.id, ...(mine?.hasGpx ? { hasGpx: true } : {}) };
          await this.local.putTrack(rec, { silent: true });
          tracks.set(row.id, rec);
          changed = true;
          settled.push(row.id);
        }
        // otherwise ours is as new or newer: it stays as it is (and goes up below if it is dirty)
      }

      /* ── hikes: push what is still newer here ── */
      meta = this._update((m) => {
        for (const id of settled) if (!touched.hikes.has(id)) { delete m.dirty.hikes[id]; delete m.tomb.hikes[id]; }
      });
      const dirtyHikes = Object.keys(meta.dirty.hikes);
      const pushHikes = dirtyHikes.filter((id) => tracks?.has(id) && !isPreview(id));
      const hikeTombs = Object.keys(meta.tomb.hikes);
      const hikeRows = [
        ...pushHikes.map((id) => ({ user_id: uid, id, data: hikeData(tracks.get(id)), deleted: false })),
        ...hikeTombs.map((id) => ({ user_id: uid, id, data: {}, deleted: true })),
      ];
      if (hikeRows.length) await this.remote.push('hikes', hikeRows);
      this._update((m) => {
        // (ids marked dirty that no longer exist here are dropped too; anything touched mid-run keeps its mark)
        for (const id of dirtyHikes) if (!touched.hikes.has(id)) delete m.dirty.hikes[id];
        for (const id of hikeTombs) if (!touched.hikes.has(id)) delete m.tomb.hikes[id];
        if (!deferred && hikesIn.length) m.lastPull.hikes = hikesIn[hikesIn.length - 1].updated_at;
      });

      /* ── photos: pull and merge ── */
      meta = this._loadMeta();
      const photosIn = await this.remote.pull('photos', meta.lastPull.photos);
      meta = this._loadMeta();
      let photos = null;
      if (photosIn.length || Object.keys(meta.dirty.photos).length) photos = new Map((await this.local.getAllPhotos()).map((p) => [p.id, p]));
      let deferredP = false;
      const settledP = [], haveFiles = [];
      for (const row of photosIn) {
        if (touched.photos.has(row.id)) { deferredP = true; continue; }
        const mine = photos.get(row.id);
        try {
          if (row.deleted) {
            if (mine) { await this.local.deletePhoto(row.id, { silent: true }); photos.delete(row.id); changed = true; }
            settledP.push(row.id);
          } else if (!meta.tomb.photos[row.id]) {
            const theirs = row.data.updatedAt || row.data.addedAt || 0, ours = mine ? mine.updatedAt || mine.addedAt || 0 : -1;
            if (!mine || theirs > ours) {
              const image = mine?.image || (await this.remote.download(`${uid}/${row.id}.jpg`));
              const thumb = mine?.thumb || (await this.remote.download(`${uid}/${row.id}_t.jpg`).catch(() => image));
              const photo = { ...row.data, id: row.id, trackId: row.hike_id, image, thumb };
              await this.local.putPhoto(photo, { silent: true });
              photos.set(row.id, photo);
              changed = true;
              settledP.push(row.id);
            }
            haveFiles.push(row.id);
          }
        } catch (e) {
          problems.push(e); // e.g. one download failed: the rest still syncs, this batch is looked at again next time
          deferredP = true;
        }
      }

      /* ── photos: push (files first, then metadata) ── */
      meta = this._update((m) => {
        for (const id of settledP) if (!touched.photos.has(id)) { delete m.dirty.photos[id]; delete m.tomb.photos[id]; }
        for (const id of haveFiles) m.uploaded[id] = 1;
      });
      const dirtyPhotos = Object.keys(meta.dirty.photos);
      const photoRows = [], sent = [];
      for (const id of dirtyPhotos) {
        const p = photos?.get(id);
        if (!p) { sent.push(id); continue; } // gone locally: nothing to send
        if (isPreview(p.trackId)) continue; // belongs to a hike that isn't saved yet
        try {
          if (!meta.uploaded[id]) {
            if (p.image) await this.remote.upload(`${uid}/${id}.jpg`, p.image);
            if (p.thumb) await this.remote.upload(`${uid}/${id}_t.jpg`, p.thumb);
            this._update((m) => { m.uploaded[id] = 1; });
          }
          photoRows.push({ user_id: uid, id, hike_id: p.trackId, data: photoMeta(p), deleted: false });
          sent.push(id);
        } catch (e) {
          problems.push(e); // stays dirty; the other photos still go
        }
      }
      const photoTombs = Object.keys(meta.tomb.photos);
      photoRows.push(...photoTombs.map((id) => ({ user_id: uid, id, hike_id: '', data: {}, deleted: true })));
      if (photoRows.length) await this.remote.push('photos', photoRows);
      if (photoTombs.length) await this.remote.remove(photoTombs.flatMap((id) => [`${uid}/${id}.jpg`, `${uid}/${id}_t.jpg`])).catch(() => {});
      this._update((m) => {
        for (const id of sent) if (!touched.photos.has(id)) delete m.dirty.photos[id];
        for (const id of photoTombs) if (!touched.photos.has(id)) delete m.tomb.photos[id];
        if (!deferredP && photosIn.length) m.lastPull.photos = photosIn[photosIn.length - 1].updated_at;
        m.lastSync = Date.now();
      });

      if (problems.length) {
        console.warn('Sync finished with problems', problems);
        this.state = 'error';
        this._emit({ error: `${problems.length} photo${problems.length > 1 ? 's' : ''} couldn’t sync yet (${problems[0]?.message || problems[0]}) — will retry` });
        return false;
      }
      this.state = 'idle';
      this._emit({ pushed: hikeRows.length + photoRows.length, pulled: hikesIn.length + photosIn.length });
      return true;
    } catch (e) {
      console.error('Sync failed', e);
      this.state = 'error';
      this._emit({ error: e.message || String(e) });
      return false;
    } finally {
      this._touched = null;
      // Whatever was stored from the server must reach the screen, even if a later step failed.
      if (changed) { try { await this.onRemoteChange?.(); } catch (e) { console.error(e); } }
    }
  }
}
