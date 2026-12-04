// Sync engine checks with fake devices and a fake server (no network, no account needed).
// Open tests/index.html from the dev server (python serve.py → http://localhost:8765/tests/) to run them.
import { SyncEngine } from '../js/sync.js';

function makeServer() {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  return { tables: { hikes: new Map(), photos: new Map() }, files: new Map(), tick() { clock += 1000; return new Date(clock).toISOString(); } };
}

function makeRemote(server, userId) {
  const r = {
    user: { id: userId }, failUpload: null, failDownload: null, onPush: null, uploads: 0,
    async pull(table, since) {
      return [...server.tables[table].values()].filter((x) => !since || x.updated_at > since)
        .sort((a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : String(a.id).localeCompare(String(b.id))))
        .map((x) => JSON.parse(JSON.stringify(x)));
    },
    async push(table, rows) {
      if (r.onPush) await r.onPush(table, rows);
      const ts = server.tick(); // one timestamp per batch, like a database transaction
      for (const row of rows) server.tables[table].set(row.id, { ...JSON.parse(JSON.stringify(row)), updated_at: ts });
    },
    async upload(path, blob) { if (r.failUpload?.(path)) throw new Error('upload failed'); r.uploads++; server.files.set(path, blob); },
    async download(path) {
      if (r.failDownload?.(path)) throw new Error('download failed');
      if (!server.files.has(path)) throw new Error('not found');
      return server.files.get(path);
    },
    async remove(paths) { for (const p of paths) server.files.delete(p); },
    async signOut() { r.user = null; },
  };
  return r;
}

function makeDevice(server, userId = 'u1') {
  const tracks = new Map(), photos = new Map(), listeners = new Set(), mem = {};
  const emit = (e, o) => { if (!o?.silent) for (const f of listeners) f(e); };
  const local = {
    onChange: (f) => listeners.add(f),
    async getAllTracks() { return [...tracks.values()].map((x) => ({ ...x })); },
    async putTrack(rec, o) { tracks.set(rec.id, { ...rec }); emit({ kind: 'track', op: 'put', id: rec.id }, o); },
    async deleteTrack(id, o) { tracks.delete(id); emit({ kind: 'track', op: 'delete', id }, o); },
    async getAllPhotos() { return [...photos.values()].map((x) => ({ ...x })); },
    async putPhoto(p, o) { photos.set(p.id, { ...p }); emit({ kind: 'photo', op: 'put', id: p.id }, o); },
    async deletePhoto(id, o) { photos.delete(id); emit({ kind: 'photo', op: 'delete', id }, o); },
  };
  const storage = { getItem: (k) => mem[k] ?? null, setItem: (k, v) => { mem[k] = String(v); } };
  const remote = makeRemote(server, userId);
  let remoteChanges = 0;
  const engine = new SyncEngine({ local, remote, storage, locks: null, onRemoteChange: () => { remoteChanges++; } });
  engine.schedule = () => {}; // the tests start every sync themselves
  return { local, remote, engine, tracks, photos, get remoteChanges() { return remoteChanges; }, meta: () => JSON.parse(mem['hike3d.sync'] || '{}') };
}

const hike = (id, updatedAt, extra = {}) => ({ id, name: id, updatedAt, points: [[1, 2, 3, null], [1.1, 2.1, 4, null]], ...extra });
const blob = new Blob(['x'], { type: 'image/jpeg' });

export async function runSyncTests() {
  const results = [];
  const ok = (name, cond, detail) => results.push({ name, pass: !!cond, detail: cond ? undefined : detail });
  const now = Date.now();

  { // 1 basic push and pull
    const s = makeServer(), A = makeDevice(s), B = makeDevice(s);
    await A.engine.handleUser(A.remote.user);
    await A.local.putTrack(hike('h1', now, { hasGpx: true }));
    await A.engine.syncNow();
    await B.engine.handleUser(B.remote.user);
    ok('basic: hike reaches the server', s.tables.hikes.get('h1')?.deleted === false);
    ok('basic: second device gets it', B.tracks.has('h1'));
    ok('basic: screen refresh requested on the second device', B.remoteChanges === 1);
    ok('basic: device-only flags are not uploaded', !('hasGpx' in s.tables.hikes.get('h1').data));
  }
  { // 2 a device that was offline must not overwrite a newer edit
    const s = makeServer(), A = makeDevice(s), B = makeDevice(s);
    await A.engine.handleUser(A.remote.user);
    await A.local.putTrack(hike('h', now - 50000, { notes: 'v0' }));
    await A.engine.syncNow();
    await B.engine.handleUser(B.remote.user);
    await B.local.putTrack(hike('h', now - 30000, { notes: 'B offline edit' }));
    await A.local.putTrack(hike('h', now - 10000, { notes: 'A newer edit' }));
    await A.engine.syncNow();
    await B.engine.syncNow();
    ok('stale device: server keeps the newer edit', s.tables.hikes.get('h').data.notes === 'A newer edit', s.tables.hikes.get('h').data.notes);
    ok('stale device: takes the newer edit itself', B.tracks.get('h').notes === 'A newer edit');
    ok('stale device: nothing left to push', !B.meta().dirty.hikes.h);
    await B.local.putTrack(hike('h', now + 5000, { notes: 'B newest' }));
    await A.local.putTrack(hike('h', now - 5000, { notes: 'A older' }));
    await A.engine.syncNow(); await B.engine.syncNow(); await A.engine.syncNow();
    ok('newest edit wins everywhere', s.tables.hikes.get('h').data.notes === 'B newest' && A.tracks.get('h').notes === 'B newest');
  }
  { // 3 deleted here, edited later elsewhere → the edit wins
    const s = makeServer(), A = makeDevice(s), B = makeDevice(s);
    await A.engine.handleUser(A.remote.user);
    await A.local.putTrack(hike('h', now - 50000));
    await A.engine.syncNow();
    await B.engine.handleUser(B.remote.user);
    await B.local.deleteTrack('h');
    await A.local.putTrack(hike('h', now + 60000, { notes: 'edited after the delete' }));
    await A.engine.syncNow(); await B.engine.syncNow();
    ok('edit after a delete: hike comes back', B.tracks.get('h')?.notes === 'edited after the delete');
    ok('edit after a delete: server keeps it', s.tables.hikes.get('h').deleted === false);
  }
  { // 4 edited, then deleted later elsewhere → the delete wins
    const s = makeServer(), A = makeDevice(s), B = makeDevice(s);
    await A.engine.handleUser(A.remote.user);
    await A.local.putTrack(hike('h', now - 50000));
    await A.engine.syncNow();
    await B.engine.handleUser(B.remote.user);
    await A.local.putTrack(hike('h', now - 40000, { notes: 'older edit' }));
    await A.engine.syncNow();
    await B.local.deleteTrack('h');
    await B.engine.syncNow(); await A.engine.syncNow();
    ok('delete after an edit: deleted on the server', s.tables.hikes.get('h').deleted === true);
    ok('delete after an edit: deleted on the other device', !A.tracks.has('h'));
  }
  { // 5 deleted on the server vs an unsynced edit here
    const s = makeServer(), A = makeDevice(s), B = makeDevice(s);
    await A.engine.handleUser(A.remote.user);
    await A.local.putTrack(hike('h', now - 50000));
    await A.local.putTrack(hike('g', now - 50000));
    await A.engine.syncNow();
    await B.engine.handleUser(B.remote.user);
    await B.local.putTrack(hike('h', Date.parse('2027-01-01'), { notes: 'edited later than the delete' }));
    await B.local.putTrack(hike('g', 1000, { notes: 'edited long before' }));
    await A.local.deleteTrack('h'); await A.local.deleteTrack('g');
    await A.engine.syncNow(); await B.engine.syncNow();
    ok('unsynced edit newer than a remote delete survives', B.tracks.has('h') && s.tables.hikes.get('h').deleted === false);
    ok('unsynced edit older than a remote delete is dropped', !B.tracks.has('g') && s.tables.hikes.get('g').deleted === true);
  }
  { // 6 a failure in the middle of a batch must not skip the rest for good
    const s = makeServer(), A = makeDevice(s), B = makeDevice(s);
    await A.engine.handleUser(A.remote.user);
    await A.local.putTrack(hike('h', now));
    for (const id of ['p1', 'p2', 'p3']) await A.local.putPhoto({ id, trackId: 'h', addedAt: now, image: blob, thumb: blob });
    await A.engine.syncNow();
    B.remote.failDownload = (p) => p.includes('p2');
    await B.engine.handleUser(B.remote.user);
    ok('failed download: the others still arrive, problem reported', B.photos.size === 2 && B.engine.state === 'error', [B.photos.size, B.engine.state]);
    B.remote.failDownload = null;
    await B.engine.syncNow();
    ok('failed download: fetched on the next sync', B.photos.size === 3 && B.engine.state === 'idle', [B.photos.size, B.engine.state]);
  }
  { // 7 an edit made while a push is on its way stays marked for the next run
    const s = makeServer(), A = makeDevice(s);
    await A.engine.handleUser(A.remote.user);
    await A.local.putTrack(hike('h', now - 1000, { notes: 'first' }));
    A.remote.onPush = async (table) => {
      if (table !== 'hikes') return;
      A.remote.onPush = null;
      await A.local.putTrack(hike('h', now + 1000, { notes: 'edited mid-push' }));
    };
    await A.engine.syncNow();
    ok('edit during a push stays marked', !!A.meta().dirty.hikes.h);
    await A.engine.syncNow();
    ok('edit during a push goes up next time', s.tables.hikes.get('h').data.notes === 'edited mid-push');
  }
  { // 8 deleting while signed out stays local
    const s = makeServer(), A = makeDevice(s);
    await A.engine.handleUser(A.remote.user);
    await A.local.putTrack(hike('h', now));
    await A.engine.syncNow();
    const user = A.remote.user;
    A.remote.user = null;
    await A.engine.handleUser(null, { signedOut: true });
    await A.local.deleteTrack('h');
    ok('signed out: a delete is not recorded for the account', !A.meta().tomb.hikes.h);
    A.remote.user = user;
    await A.engine.handleUser(user);
    ok('signed out: server untouched, hike back after signing in', s.tables.hikes.get('h').deleted === false && A.tracks.has('h'));
  }
  { // 9 changes are noted before the sync service is connected
    const s = makeServer(), A = makeDevice(s);
    const remote = A.remote;
    A.engine.remote = null;
    await A.local.putTrack(hike('early', now));
    ok('no connection yet: change is noted', !!A.meta().dirty.hikes.early);
    A.engine.attach(remote);
    await A.engine.handleUser(remote.user);
    ok('no connection yet: uploaded once connected', s.tables.hikes.has('early'));
  }
  { // 10 one photo that won't upload doesn't block the rest; 11 caption edits don't re-upload files
    const s = makeServer(), A = makeDevice(s);
    await A.engine.handleUser(A.remote.user);
    await A.local.putTrack(hike('h', now));
    await A.local.putPhoto({ id: 'good', trackId: 'h', addedAt: now, image: blob, thumb: blob });
    await A.local.putPhoto({ id: 'bad', trackId: 'h', addedAt: now, image: blob, thumb: blob });
    A.remote.failUpload = (p) => p.includes('bad');
    await A.engine.syncNow();
    ok('failed upload: hike and other photo still go up', s.tables.hikes.has('h') && s.tables.photos.has('good') && !s.tables.photos.has('bad') && !!A.meta().dirty.photos.bad && A.engine.state === 'error');
    A.remote.failUpload = null;
    await A.engine.syncNow();
    ok('failed upload: retried next time', s.tables.photos.has('bad') && A.engine.state === 'idle');
    const before = A.remote.uploads;
    await A.local.putPhoto({ ...A.photos.get('good'), caption: 'hello', updatedAt: now + 1 });
    await A.engine.syncNow();
    ok('caption edit syncs without re-uploading the image', s.tables.photos.get('good').data.caption === 'hello' && A.remote.uploads === before);
  }
  { // 12 a different account on a device that holds someone's hikes
    const s = makeServer(), A = makeDevice(s, 'u1');
    await A.engine.handleUser(A.remote.user);
    await A.local.putTrack(hike('mine', now));
    await A.engine.syncNow();
    let asked = 0;
    A.engine.confirmAccountSwitch = async () => { asked++; return false; };
    A.remote.user = { id: 'u2' };
    await A.engine.handleUser(A.remote.user);
    ok('other account: asks first; declining signs out again', asked === 1 && A.engine.state === 'signed-out' && A.remote.user === null);
  }
  { // 13 the same file imported on two devices (same route → same id): one hike, and what was done to it elsewhere survives
    const s = makeServer(), A = makeDevice(s), B = makeDevice(s);
    await A.engine.handleUser(A.remote.user);
    await B.engine.handleUser(B.remote.user);
    await A.local.putTrack(hike('route', now - 60000, { addedAt: now - 60000, color: '#111111' }));
    await A.engine.syncNow();
    await A.local.putTrack(hike('route', now - 30000, { addedAt: now - 60000, color: '#111111', status: 'completed', notes: 'did it' }));
    await A.engine.syncNow();
    ok('untouched hike: its own upload coming back is not re-applied', A.remoteChanges === 0, A.remoteChanges);
    await B.local.putTrack(hike('route', now, { addedAt: now, color: '#222222', hasGpx: true })); // imported later, not edited
    await B.engine.syncNow(); await A.engine.syncNow();
    const notes = [A.tracks.get('route')?.notes, B.tracks.get('route')?.notes, s.tables.hikes.get('route').data.notes];
    ok('same file on two devices: one hike, the edits made elsewhere win', B.tracks.size === 1 && notes.every((n) => n === 'did it'), notes);
    ok('same file on two devices: the original file kept on this device stays linked', B.tracks.get('route').hasGpx === true);
  }
  { // 14 deleted on one device; the same file imported again on another device later → it comes back
    const s = makeServer(), A = makeDevice(s), C = makeDevice(s);
    await A.engine.handleUser(A.remote.user);
    await A.local.putTrack(hike('route', now - 60000, { addedAt: now - 60000 }));
    await A.engine.syncNow();
    await A.local.deleteTrack('route');
    await A.engine.syncNow();
    await C.local.putTrack(hike('route', now, { addedAt: now })); // imported before signing in on that device
    await C.engine.handleUser(C.remote.user);
    await A.engine.syncNow();
    ok('re-import after a delete elsewhere: the new import stays', C.tracks.has('route') && s.tables.hikes.get('route').deleted === false && A.tracks.has('route'));
  }
  return results;
}
