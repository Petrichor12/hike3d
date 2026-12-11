// App wiring: library (status, filters, sorting, editing, backup), selection, map, profile and flythrough.
/* global maplibregl */
import { toGPX } from './gpx.js';
import { parseTrackFile, detectFormat } from './formats.js';
import { resample, bounds, difficulty, fmtDist, fmtEle, fmtDuration, angleDiff } from './geo.js';
import {
  OSM_TRAIL_LAYERS, ViewToggleControl, createMap, BASEMAPS, setBasemap, hillshadeOn, setLayerVisible, setExaggeration, syncTrackSources, setTracksHidden, setSelectedData,
  routeGradient, flyToBounds,
} from './map.js';
import {
  PALETTE, buildTrack, toRecord, newId, routeId, isLoop, todayIso, splitName, hasGpsElevation, makeBackup, parseBackup,
} from './model.js';
import { sampleElevations } from './dem.js';
import { GRADE_CLASSES, ELEVATION_RAMP, cssGradient } from './colors.js';
import { statsHTML } from './stats-view.js';
import { ElevationProfile } from './profile.js';
import { Flythrough, CAMERA_MODES, easeInOut } from './flythrough.js';
import { FrameRenderer, smoothRenderSupported } from './frame-renderer.js';
import { readPhotoFile, locateOnTrack } from './photos.js';
import { MapRecorder, recordingSupported } from './recorder.js';
import { drawVideoOverlay } from './video-overlay.js';
import { initTools } from './tools.js';
import { pathAt, traceTrail } from './osmtrails.js';
import { buildShareLink, parseSharePayload, readHash, appBase } from './share.js';
import { SyncEngine, SupabaseRemote, syncConfigured } from './sync.js';
import * as store from './store.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c]);

const ICON_PLAY = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" class="fill"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" class="fill"/></svg>';
const ICON_CHECK = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="m7.5 12.3 3 3 6-6.3" /></svg>';
const ICON_TODO = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" stroke-dasharray="3.2 2.8" /></svg>';
const ICON_CHECK_SM = '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>';
const km = (m) => `${(m / 1000).toFixed(2)} km`;
const onMap = (marker) => marker.getElement().isConnected;
const isMobile = () => window.matchMedia('(max-width: 800px)').matches;
const fmtDate = (iso) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');

/* ── Settings ─────────────────────────────────────── */
const SETTINGS_KEY = 'hike3d.settings';
const settings = {
  basemap: 'topo', exaggeration: 1.3, hillshade: true, trails: false, showAll: true,
  layersOpen: !isMobile(), routeColor: 'solid', sort: 'region', statusFilter: 'all',
  osmTrails: true, listFilter: '', customLists: [], camMode: 'follow', pace: 'even', stopPhotos: true, stopWaypoints: true, summitOrbit: true, videoFormat: 'landscape', smoothVideo: true,
};
try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}); } catch { /* ignore */ }
const saveSettings = () => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ } };
if (!BASEMAPS[settings.basemap]) settings.basemap = 'topo';

/* ── State ────────────────────────────────────────── */
const tracks = new Map(); // id → track
let selected = null;
let view = 'library';
let lastGradientP = -1;

// Read the library before the map exists. The two compete: on its own the read takes ~0.2 s with a few hundred
// hikes, but 2–3 s once the map is downloading tiles. So it gets a short head start (not in embeds, which show
// one linked hike and no library).
performance.mark('h3d:start');
const recordsLoading = readHash().embed ? Promise.resolve([]) : store.getAllTracks().catch((e) => { console.error('Could not read the library', e); return []; });
await Promise.race([recordsLoading, new Promise((r) => setTimeout(r, 1200))]);

const hadSavedView = !!settings.view && !readHash().embed;
const map = createMap('map', hadSavedView ? settings : { ...settings, view: null });
// Ready = the map's style is in (layers can be added). Not its 'load' event, which waits for tiles to arrive.
const mapLoaded = new Promise((r) => map.once('style.load', r));

/** Remember the camera so the next visit opens on the same view. */
function rememberView() {
  let timer = 0;
  map.on('moveend', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (embedMode || fly.active || recorder) return; // not the flythrough's or a video's camera
      const c = map.getCenter();
      settings.view = { c: [+c.lng.toFixed(5), +c.lat.toFixed(5)], z: +map.getZoom().toFixed(2), p: Math.round(map.getPitch()), b: Math.round(map.getBearing()) };
      saveSettings();
    }, 800);
  });
}
// 2D / 3D toggle (leaves the flythrough first, since that locks the camera)
map.addControl(new ViewToggleControl({ onBefore: () => { if (fly.active) fly.stop(false); } }), 'bottom-right');
new ResizeObserver(() => map.resize()).observe($('#map'));
// Terrain goes blank if devicePixelRatio changes (e.g. window dragged to another monitor) — re-apply it.
(function watchDpr() {
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', () => {
    map.setPixelRatio(devicePixelRatio);
    watchDpr();
  }, { once: true });
})();

const fly = new Flythrough(map, {
  onProgress,
  onState: onFlyState,
  onBeat,
  onFinish: () => {
    if (!selected) return;
    zoomToTrack(selected, 2400);
    if (recorder && !recState.finishing) {
      recState.finishing = true;
      recState.finishTimer = setTimeout(() => finishRecording(true), 2400 + 1500); // keep the final overview in the video
    }
  },
});
fly.setMode(CAMERA_MODES[settings.camMode] ? settings.camMode : 'follow');
fly.setPace(settings.pace);

let selPhotos = []; // photos of the selected hike: { ...stored, url, thumbUrl, img, d, how, offRoute }
let photoMarkers = [];
let recorder = null;
let recState = null;
let videoBeat = null; // { beat, shownAt, hiddenAt } for overlay fades
let videoClock = null; // ms of video rendered so far while rendering frame by frame (else real time is used)
const videoNow = () => videoClock ?? performance.now();
let tools = null; // map tools (search, planner, trails, GPS) — set up in init()
const profile = new ElevationProfile($('#profile'), {
  onHover: showHover,
  onSeek: (d) => fly.seek(d),
});

const startMarker = new maplibregl.Marker({ element: el('div', 'mk-start') });
const endMarker = new maplibregl.Marker({ element: el('div', 'mk-end') });
const hikerMarker = new maplibregl.Marker({ element: el('div', 'mk-hiker') });
const hoverMarker = new maplibregl.Marker({ element: el('div', 'mk-hover') });
let wptMarkers = [];

/* ── Persistence helpers ──────────────────────────── */
/** Store a hike. Resolves to false if the browser refused (full or blocked storage) — the user is told. */
function save(t) {
  if (t.ephemeral) return Promise.resolve(true);
  return store.putTrack(toRecord(t)).then(() => true, (e) => {
    console.error('Save failed', e);
    toast('Couldn’t save to browser storage', true);
    return false;
  });
}

/** Apply field changes to a track, rebuild derived data, persist, and refresh whatever shows it. */
function updateTrack(t, changes, { geometry = false } = {}) {
  const next = buildTrack({ ...toRecord(t), ...changes, updatedAt: Date.now() }, t);
  if (!geometry) next.rs = t.rs;
  if (t.ephemeral) Object.assign(next, { ephemeral: true, returnTo: t.returnTo, previewLabel: t.previewLabel }); // an unsaved preview stays one
  tracks.set(t.id, next);
  if (selected?.id === t.id) selected = next;
  save(next);
  refreshLibrary();
  if (selected?.id === t.id) {
    if (geometry) select(t.id, { zoom: false, refresh: true });
    else renderDetail(next);
  }
  return next;
}

/* ── Import (track files + backups) ───────────────── */
async function importFiles(fileList) {
  const added = [];
  let skipped = 0;
  const failed = [];
  const images = [...fileList].filter((f) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name));
  if (images.length) {
    if (selected?.ephemeral) toast('Save this hike to your library first, then add photos', true);
    else if (selected) addPhotos(images);
    else toast('Open a hike first, then drop photos on it', true);
  }
  const files = [...fileList].filter((x) => !images.includes(x));
  // "Already in the library" = same name and number of points as a saved hike (previews don't count).
  const dupKey = (name, points) => `${name}\u0000${points.length}`;
  const have = new Set(libraryTracks().map((t) => dupKey(t.name, t.points)));
  let colorIdx = libraryTracks().length;
  const progress = files.length > 3 ? progressToast(`Importing ${files.length} files…`) : null;
  let lastYield = performance.now(), done = 0;
  for (const f of files) {
    // Big batches: keep the page responsive and show how far along it is.
    if (progress && performance.now() - lastYield > 60) {
      progress.update(`Importing… ${done} of ${files.length}`);
      await new Promise((r) => setTimeout(r));
      lastYield = performance.now();
    }
    done++;
    let text;
    try { text = await f.text(); } catch (e) { failed.push(`${f.name} (${e.message})`); continue; }
    const format = detectFormat(f.name, text);
    if (format === 'backup') { await restoreBackup(text, f.name); continue; }
    let parsed;
    try {
      parsed = parseTrackFile(text, f.name, format);
    } catch (e) {
      failed.push(`${f.name} (${e.message})`);
      continue;
    }
    for (const p of parsed) {
      if (have.has(dupKey(p.name, p.points))) { skipped++; continue; }
      const id = await routeId(p.points); // the same route already saved under another name counts too
      if (tracks.has(id)) { skipped++; continue; }
      have.add(dupKey(p.name, p.points));
      const rec = {
        id, name: p.name, desc: p.desc, fileName: f.name, format,
        color: PALETTE[colorIdx++ % PALETTE.length], addedAt: Date.now(),
        hasGpx: format === 'gpx' && parsed.length === 1, points: p.points, waypoints: p.waypoints,
        lists: settings.listFilter ? [settings.listFilter] : [],
      };
      if (!hasGpsElevation(p.points)) {
        try {
          rec.demEle = await sampleElevations(p.points);
          rec.eleSource = 'dem';
        } catch (e) {
          console.warn('Terrain elevation failed', e);
          toast(`${p.name}: no elevation in file and terrain lookup failed`, true);
        }
      }
      const t = buildTrack(rec);
      if (!(t.stats.distance > 1)) { failed.push(`${f.name} (“${p.name}” has no route — all its points are in one place)`); continue; }
      tracks.set(t.id, t);
      added.push(t);
      if (rec.hasGpx) store.putFile(rec.id, text).catch((e) => console.warn('Could not keep the original file', e)); // for "Download GPX"
      save(t);
    }
  }
  progress?.done();
  // Make sure what was just imported is visible: drop a status filter or search that would hide it.
  if (added.length) {
    const q = $('#search').value.trim().toLowerCase();
    if (settings.statusFilter !== 'all' && added.some((t) => t.status !== settings.statusFilter)) { settings.statusFilter = 'all'; saveSettings(); }
    if (q && added.some((t) => !matchesSearch(t, q))) $('#search').value = '';
  }
  refreshLibrary();
  if (added.length) {
    const fromDem = added.filter((t) => t.eleSource === 'dem').length;
    toast(`Imported ${added.length} hike${added.length > 1 ? 's' : ''}${settings.listFilter ? ` into \u201c${settings.listFilter}\u201d` : ''}${skipped ? ` · ${skipped} already in library` : ''}${fromDem ? ` · elevation for ${fromDem} taken from terrain` : ''}`);
  } else if (skipped) toast(`${skipped === 1 ? 'That hike is' : 'Those hikes are'} already in your library`);
  failed.forEach((m) => toast(`Couldn't read ${m}`, true));
  if (added.length === 1) select(added[0].id);
  else if (added.length > 1) { if (selected) deselect(); fitTracks(added); }
}

async function restoreBackup(text, fileName = 'backup') {
  let records, photos;
  try { ({ records, photos } = await parseBackup(text)); } catch (e) { return toast(`Couldn't restore ${fileName} (${e.message})`, true); }
  let restored = 0, kept = 0, photosAdded = 0;
  const havePhotos = new Set((await store.getAllPhotos().catch(() => [])).map((p) => p.id));
  for (const p of photos) {
    if (havePhotos.has(p.id)) continue;
    await store.putPhoto(p).catch((e) => console.error(e));
    photosAdded++;
  }
  for (const rec of records) {
    const existing = tracks.get(rec.id);
    if (existing && (existing.updatedAt || 0) >= (rec.updatedAt || 0)) { kept++; continue; }
    try {
      if (typeof rec.gpx === 'string') { await store.putFile(rec.id, rec.gpx).catch((e) => console.warn(e)); rec.hasGpx = true; }
      const t = buildTrack(rec, existing);
      tracks.set(t.id, t);
      if (selected?.id === t.id) selected = t;
      await save(t);
      restored++;
    } catch (e) {
      console.warn('Skipping broken backup record', rec?.name, e);
    }
  }
  refreshLibrary();
  if (selected && restored) select(selected.id, { zoom: false, refresh: true });
  toast(`Restored ${restored} hike${restored === 1 ? '' : 's'}${kept ? ` · ${kept} already up to date` : ''}${photosAdded ? ` · ${photosAdded} photo${photosAdded > 1 ? 's' : ''}` : ''}`);
  if (restored && !selected) fitTracks([...tracks.values()]);
}

/**
 * Add a hike created inside the app (route planner, OSM trail, GPS recording) and open it.
 * mustSave: return null (and add nothing) if it could not be stored — for data that exists nowhere else.
 */
async function addTrack(partial, { mustSave = false } = {}) {
  const rec = {
    id: newId(), addedAt: Date.now(), color: PALETTE[libraryTracks().length % PALETTE.length], fileName: null, hasGpx: false, waypoints: [], ...partial,
  };
  if (!hasGpsElevation(rec.points)) {
    try { rec.demEle = await sampleElevations(rec.points); rec.eleSource = 'dem'; } catch (e) { console.warn('Terrain elevation failed', e); }
  }
  const t = buildTrack(rec);
  tracks.set(t.id, t);
  const stored = await save(t);
  if (!stored && mustSave) { tracks.delete(t.id); return null; }
  refreshLibrary();
  select(t.id);
  return t;
}

function downloadFile(name, data, type) {
  const a = el('a');
  a.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ── Library: filter, sort, render ────────────────── */
function matchesSearch(t, q) {
  if (!q) return true;
  return `${t.title} ${t.region} ${t.desc} ${t.notes} ${t.tags.join(' ')}`.toLowerCase().includes(q);
}

const SORTERS = {
  region: (a, b) => (a.region || '￿').localeCompare(b.region || '￿') || a.title.localeCompare(b.title),
  name: (a, b) => a.title.localeCompare(b.title),
  distance: (a, b) => b.stats.distance - a.stats.distance,
  gain: (a, b) => (b.stats.gain || 0) - (a.stats.gain || 0),
  completed: (a, b) => {
    const ra = a.status === 'completed' ? (a.completedOn ? 0 : 1) : 2;
    const rb = b.status === 'completed' ? (b.completedOn ? 0 : 1) : 2;
    return ra - rb || (b.completedOn || '').localeCompare(a.completedOn || '') || a.title.localeCompare(b.title);
  },
  added: (a, b) => b.addedAt - a.addedAt,
};

/** Saved hikes (previews of OSM paths / shared links aren't part of the library until saved). */
const libraryTracks = () => [...tracks.values()].filter((t) => !t.ephemeral);

/** Hikes matching the search box (before the status filter) and after it. */
function filteredTracks() {
  const q = $('#search').value.trim().toLowerCase();
  const inList = (t) => !settings.listFilter || t.lists.includes(settings.listFilter);
  const searched = libraryTracks().filter((t) => inList(t) && matchesSearch(t, q));
  const shown = settings.statusFilter === 'all' ? searched : searched.filter((t) => t.status === settings.statusFilter);
  return { searched, shown: shown.sort(SORTERS[settings.sort] || SORTERS.region) };
}

/** Run several library edits and refresh the list and map once at the end, not after each. */
let batchDepth = 0, refreshQueued = false;
function batch(fn) {
  batchDepth++;
  try { fn(); } finally {
    batchDepth--;
    if (!batchDepth && refreshQueued) { refreshQueued = false; refreshLibrary(); }
  }
}

function refreshLibrary() {
  if (batchDepth) { refreshQueued = true; return; }
  renderSummary();
  renderList();
  updateMapTracks();
  if (view === 'stats') renderStats();
  const regions = [...new Set(libraryTracks().map((t) => t.region).filter(Boolean))].sort();
  $('#region-list').innerHTML = regions.map((r) => `<option value="${esc(r)}"></option>`).join('');
}

function renderSummary() {
  renderListBar();
  const everything = libraryTracks();
  const all = settings.listFilter ? everything.filter((t) => t.lists.includes(settings.listFilter)) : everything;
  const done = all.filter((t) => t.status === 'completed');
  const dist = done.reduce((a, t) => a + t.stats.distance, 0);
  $('#lib-summary').innerHTML = all.length
    ? `${settings.listFilter ? `<b>${esc(settings.listFilter)}</b>: ` : ''}<b>${done.length}</b> of <b>${all.length}</b> hikes completed${done.length ? ` · <b>${fmtDist(dist)}</b> hiked` : ''}`
    : settings.listFilter ? `<b>${esc(settings.listFilter)}</b> is empty — hikes you import now go into it, or add hikes from their page.` : '';
  $('#lib-empty').hidden = everything.length > 0;
}

function renderList() {
  const { searched, shown } = filteredTracks();
  const counts = { all: searched.length, completed: 0, planned: 0 };
  for (const t of searched) counts[t.status]++;
  for (const chip of $$('#status-chips .chip')) {
    chip.classList.toggle('active', chip.dataset.status === settings.statusFilter);
    chip.querySelector('.n').textContent = counts[chip.dataset.status];
  }

  const grouped = settings.sort === 'region' && shown.some((t) => t.region);
  const html = [];
  let lastRegion = null;
  for (const t of shown) {
    if (grouped && t.region !== lastRegion) {
      html.push(`<li class="group-label">${esc(t.region || 'No region')}</li>`);
      lastRegion = t.region;
    }
    const s = t.stats;
    const done = t.status === 'completed';
    const meta = [
      fmtDist(s.distance),
      s.gain != null ? `↑ ${fmtEle(s.gain)}` : null,
      done && t.completedOn ? `<span class="done-date">✓ ${esc(fmtDate(t.completedOn))}</span>` : fmtDuration(s.movingTime || s.estTime),
      !grouped && t.region ? esc(t.region) : null,
    ].filter(Boolean).join(' · ');
    html.push(`<li class="trk" data-id="${esc(t.id)}" tabindex="0">
      <span class="swatch" style="--c:${esc(t.color)}"></span>
      <div class="trk-main">
        <div class="trk-name">${esc(t.title)}</div>
        <div class="trk-meta">${meta}</div>
      </div>
      <button class="trk-check${done ? ' done' : ''}" title="${done ? 'Completed — click to mark as planned' : 'Planned — click to mark as completed'}" aria-label="${done ? 'Mark as planned' : 'Mark as completed'}" aria-pressed="${done}">${done ? ICON_CHECK : ICON_TODO}</button></li>`);
  }
  if (libraryTracks().length && !shown.length) html.push('<li class="lib-empty muted">No hikes match</li>');
  const list = $('#track-list');
  list.innerHTML = html.join('');
  list.classList.remove('cached');
  cacheListSoon();
}

/* The list as last shown is kept in localStorage and put on screen the moment the app starts; the real library
   (which has to be read from the browser's database first) replaces it a moment later. */
const LIST_CACHE = 'hike3d.list';
let listCacheTimer = 0;
let pendingOpen = null; // a hike clicked in the cached list before the library was loaded

function cacheListSoon() {
  clearTimeout(listCacheTimer);
  listCacheTimer = setTimeout(() => {
    try {
      if (embedMode || $('#search').value.trim()) return; // only the plain, unsearched view
      const html = $('#track-list').innerHTML;
      if (html.length > 1.5e6) { localStorage.removeItem(LIST_CACHE); return; }
      localStorage.setItem(LIST_CACHE, JSON.stringify({
        html, summary: $('#lib-summary').innerHTML, lists: $('#sel-list').innerHTML, list: settings.listFilter,
        chips: $$('#status-chips .chip .n').map((n) => n.textContent),
      }));
    } catch { /* storage full: no cached list */ }
  }, 1500);
}

function showCachedList() {
  try {
    const c = JSON.parse(localStorage.getItem(LIST_CACHE));
    if (!c?.html || c.list !== settings.listFilter) return;
    const list = $('#track-list');
    list.innerHTML = c.html;
    list.classList.add('cached');
    $('#lib-summary').innerHTML = c.summary || '';
    if (c.lists) { $('#sel-list').innerHTML = c.lists; $('#sel-list').value = settings.listFilter; }
    $$('#status-chips .chip').forEach((chip, i) => {
      chip.classList.toggle('active', chip.dataset.status === settings.statusFilter);
      chip.querySelector('.n').textContent = c.chips?.[i] ?? '';
    });
  } catch { /* no cache */ }
}

/** One set of listeners for the whole list (rows are plain HTML, so the cached copy works the same way). */
function bindList() {
  const list = $('#track-list');
  const rowOf = (e) => (e.target instanceof Element ? e.target.closest('.trk') : null);
  const open = (row, e) => {
    const id = row.dataset.id;
    const t = tracks.get(id);
    if (!t) { pendingOpen = id; $$('.trk.pending').forEach((n) => n.classList.remove('pending')); row.classList.add('pending'); return; } // library still loading: opens when it's there
    if (e.target.closest('.trk-check')) setStatus(id, t.status === 'completed' ? 'planned' : 'completed');
    else select(id);
  };
  list.addEventListener('click', (e) => { const row = rowOf(e); if (row) open(row, e); });
  list.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target instanceof Element && e.target.classList.contains('trk')) { e.preventDefault(); open(e.target, e); }
  });
  let over = null;
  list.addEventListener('mouseover', (e) => {
    const row = rowOf(e);
    if (row === over) return;
    over = row;
    setHoverFeature(row ? tracks.get(row.dataset.id) || null : null);
  });
  list.addEventListener('mouseleave', () => { over = null; setHoverFeature(null); });
}

function setStatus(id, status) {
  const t = tracks.get(id);
  if (!t || t.status === status) return;
  const completedOn = status === 'completed' ? t.completedOn || todayIso() : null;
  updateTrack(t, { status, completedOn });
  toast(status === 'completed' ? `✓ ${t.title} marked as completed` : `${t.title} moved back to planned`);
}

let hoverFid = null;
function setHoverFeature(t) {
  const fid = t ? t.fid : null;
  if (fid === hoverFid) return;
  const set = (id, hover) => ['tracks', 'starts'].forEach((source) => map.getSource(source) && map.setFeatureState({ source, id }, { hover }));
  if (hoverFid != null) set(hoverFid, false);
  hoverFid = fid;
  if (hoverFid != null) set(hoverFid, true);
}

let mapTracks = []; // the hikes currently shown on the map (lines + trailhead pins)
let mapTrackIds = new Set();
/** Show the hikes that pass the filters (minus the open one). The map keeps the whole library loaded and only
 *  hides/shows features, so this is cheap enough to call on every click and keystroke. */
function updateMapTracks() {
  if (!map.getSource('tracks')) return;
  const library = embedMode ? [] : libraryTracks(); // an embedded hike shows only itself, never the visitor's library
  syncTrackSources(map, library);
  mapTracks = settings.showAll && !embedMode ? filteredTracks().shown.filter((t) => t !== selected) : [];
  mapTrackIds = new Set(mapTracks.map((t) => t.id));
  setTracksHidden(map, new Set(library.filter((t) => !mapTrackIds.has(t.id)).map((t) => t.fid)));
}

function showView(name) {
  view = name;
  for (const v of ['library', 'stats', 'track', 'plan', 'trails']) $(`#view-${v}`).hidden = name !== v;
  if (name === 'stats') renderStats();
}

function renderStats() {
  const body = $('#stats-body');
  body.innerHTML = statsHTML(libraryTracks());
  body.querySelectorAll('[data-id]').forEach((b) => b.addEventListener('click', () => select(b.dataset.id)));
}

/* ── Selection & detail view ──────────────────────── */
/**
 * Open a hike. refresh: the hike that is already open is shown again because its data changed (elevation source,
 * sync, restore) — the sidebar, an open edit form and the playback position are left alone.
 */
function select(id, { zoom = true, refresh = false } = {}) {
  const t = tracks.get(id);
  if (!t) return;
  refresh = refresh && selected?.id === id;
  const keepD = refresh ? fly.d : 0;
  if (tools?.active) tools.close();
  if (recorder) finishRecording(true);
  fly.stop(false);
  showBeatCard(null);
  if (selected?.ephemeral && selected.id !== t.id) tracks.delete(selected.id);
  selected = t;
  if (!t.ephemeral) setHash(`id=${encodeURIComponent(t.id)}`);
  if (!t.rs) t.rs = resample(t.pts, t.dist);

  setSelectedData(map, t);
  lastGradientP = -1;
  applyRouteGradient(null);
  updateMapTracks();
  setHoverFeature(null);

  const first = t.points[0], last = t.points[t.points.length - 1];
  startMarker.setLngLat([first[0], first[1]]).addTo(map);
  if (isLoop(t)) endMarker.remove();
  else endMarker.setLngLat([last[0], last[1]]).addTo(map);
  wptMarkers.forEach((m) => m.remove());
  wptMarkers = t.waypoints.map((w) => {
    const e = el('div', 'mk-wpt');
    e.title = w.name + (w.desc ? ` — ${w.desc}` : '');
    return new maplibregl.Marker({ element: e }).setLngLat([w.lon, w.lat]).addTo(map);
  });
  hikerMarker.remove();
  hoverMarker.remove();

  if (!refresh) closeEditForm();
  renderDetail(t);
  showView('track');
  $('#bottom').hidden = false;
  profile.setData(t.rs);
  fly.load(t.rs);
  $('#pace-wrap').hidden = !fly.canUseRecordedPace;
  $('#ro-total').textContent = km(t.rs.total);
  updateReadout(0);
  if (keepD > 0 && keepD < t.rs.total) fly.seek(keepD);
  renderRouteLegend();
  loadPhotos(t);
  // Phones: show the map, details stay one tap away. Desktop: open the details even if the sidebar was hidden.
  if (!refresh) setSidebar(!isMobile());
  if (zoom) zoomToTrack(t);
}

function setSidebar(open) {
  $('#app').classList.toggle('sidebar-collapsed', !open);
}

function deselect() {
  if (recorder) finishRecording(true);
  fly.unload();
  if (selected?.ephemeral) tracks.delete(selected.id);
  selected = null;
  if (!embedMode) setHash('');
  setSelectedData(map, null);
  [startMarker, endMarker, hikerMarker, hoverMarker, ...wptMarkers].forEach((m) => m.remove());
  wptMarkers = [];
  clearPhotos();
  showBeatCard(null);
  profile.setData(null);
  closeEditForm();
  $('#bottom').hidden = true;
  showView('library');
  updateMapTracks();
  renderRouteLegend();
}

function renderDetail(t) {
  const s = t.stats;
  const done = t.status === 'completed';
  const preview = !!t.ephemeral;
  $('#d-region').textContent = t.region;
  $('#d-name').textContent = t.title;
  const diff = difficulty(s);
  $('#d-badges').innerHTML = [
    t.ephemeral ? '' : done ? `<span class="badge done">${ICON_CHECK_SM}Completed${t.completedOn ? ` ${esc(fmtDate(t.completedOn))}` : ''}</span>` : '<span class="badge planned">Planned</span>',
    `<span class="badge diff-${diff.key}">${diff.label}</span>`,
    `<span class="badge">${isLoop(t) ? 'Loop' : 'One way'}</span>`,
  ].join('');

  for (const b of $$('#status-seg button')) b.setAttribute('aria-checked', String(b.dataset.status === t.status));
  $('#completed-date-wrap').hidden = !done || preview;
  $('#inp-completed').value = t.completedOn || '';
  $('#inp-completed').max = todayIso();

  $('#d-desc').textContent = t.desc || '';
  $('#d-desc').hidden = !t.desc;
  $('#d-links').innerHTML = (t.links || []).filter((l) => /^https?:\/\//.test(l.url)).map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join('');
  $('#d-preview').hidden = !preview;
  $('#d-preview-title').textContent = t.previewLabel || 'Not in your library';
  $('#d-preview-sub').textContent = preview ? 'Not saved yet \u2014 save it to track it, edit it or add photos' : '';
  for (const id of ['#status-box', '#btn-edit', '#btn-delete', '#d-photos', '#d-elev-src']) $(id).hidden = preview;
  renderHikeLists(t);
  $('#d-tags').innerHTML = t.tags.map((g) => `<button class="tag" data-tag="${esc(g)}" title="Show hikes tagged “${esc(g)}”">${esc(g)}</button>`).join('');
  $('#d-notes').textContent = t.notes || '';

  const stat = (k, v) => {
    const [num, unit] = String(v).split(' ');
    return `<div class="stat"><div class="k">${k}</div><div class="v">${esc(num)}${unit ? `<small>${esc(unit)}</small>` : ''}</div></div>`;
  };
  const cells = [stat('Distance', fmtDist(s.distance))];
  if (s.movingTime) cells.push(`<div class="stat"><div class="k">Moving time</div><div class="v">${fmtDuration(s.movingTime)}</div></div>`);
  else cells.push(`<div class="stat"><div class="k">Est. hiking time</div><div class="v">${fmtDuration(s.estTime)}</div></div>`);
  cells.push(stat('Elevation gain', fmtEle(s.gain)), stat('Elevation loss', fmtEle(s.loss)), stat('Highest point', fmtEle(s.maxEle)), stat('Lowest point', fmtEle(s.minEle)));
  if (s.duration) cells.push(`<div class="stat"><div class="k">Total time</div><div class="v">${fmtDuration(s.duration)}</div></div>`);
  $('#d-stats').innerHTML = cells.join('');

  const gps = hasGpsElevation(t.points);
  const src = $('#d-elev-src');
  if (t.eleSource === 'dem') {
    src.innerHTML = `Elevation from the terrain model${gps ? ' · <button class="linkish" data-ele="gpx">use GPS elevation from the file</button>' : ' (the file had none)'}`;
  } else if (gps) {
    src.innerHTML = `Elevation from ${t.format === 'planned' ? 'the route planner' : 'GPS in the file'} · <button class="linkish" data-ele="dem">use terrain model instead</button>`;
  } else {
    src.innerHTML = 'No elevation data · <button class="linkish" data-ele="dem">get it from the terrain model</button>';
  }

  $('#d-waypoints').innerHTML = t.waypoints.length
    ? `<h3>Waypoints</h3>${t.waypoints.map((w) => `<div>${esc(w.name || 'Waypoint')}${w.ele != null ? ` <span class="muted">· ${fmtEle(w.ele)}</span>` : ''}</div>`).join('')}`
    : '';
}

async function setElevationSource(source, button) {
  const t = selected;
  if (!t || t.ephemeral) return;
  if (source === 'dem' && !(Array.isArray(t.demEle) && t.demEle.length === t.points.length)) {
    if (button) { button.disabled = true; button.textContent = 'fetching terrain elevation…'; }
    let demEle = null;
    try {
      demEle = await sampleElevations(t.points);
    } catch (e) {
      console.error(e);
      toast('Couldn’t get terrain elevation (offline?)', true);
    }
    // The fetch can take a while: apply it to the hike as it is *now* (it may have been edited or deleted meanwhile).
    const now = tracks.get(t.id);
    if (now && demEle) updateTrack(now, { demEle, eleSource: 'dem' }, { geometry: true });
    else if (selected?.id === t.id) renderDetail(selected);
    return;
  }
  updateTrack(t, { eleSource: source }, { geometry: true });
}

/* ── Edit form ────────────────────────────────────── */
function openEditForm() {
  if (!selected) return;
  const f = $('#edit-form');
  f.elements.title.value = selected.title;
  f.elements.region.value = selected.region;
  f.elements.tags.value = selected.tags.join(', ');
  f.elements.notes.value = selected.notes;
  f.hidden = false;
  $('#d-notes').hidden = true;
  f.elements.title.focus();
}
function closeEditForm() {
  $('#edit-form').hidden = true;
  $('#d-notes').hidden = false;
}
function submitEditForm(e) {
  e.preventDefault();
  if (!selected) return;
  const f = $('#edit-form');
  let title = f.elements.title.value.trim();
  let region = f.elements.region.value.trim();
  if (!region && !selected.region) { const s = splitName(title); if (s.region) ({ title, region } = s); } // "Region - Name" typed in one go
  const tags = [...new Set(f.elements.tags.value.split(',').map((x) => x.trim()).filter(Boolean))];
  closeEditForm();
  updateTrack(selected, { title: title || selected.title, region, tags, notes: f.elements.notes.value.trim() });
  toast('Saved');
}

/* ── Photos ───────────────────────────────────────── */
function clearPhotos() {
  for (const p of selPhotos) { URL.revokeObjectURL(p.url); URL.revokeObjectURL(p.thumbUrl); }
  selPhotos = [];
  photoMarkers.forEach((m) => m.remove());
  photoMarkers = [];
  $('#photo-grid').innerHTML = '';
  $('#photo-count').textContent = '';
}

let photoLoad = 0;
async function loadPhotos(t) {
  const load = ++photoLoad;
  clearPhotos();
  let stored = [];
  try { stored = await store.getPhotos(t.id); } catch (e) { console.error(e); }
  if (load !== photoLoad || selected?.id !== t.id) return; // a newer load started, or the user moved on
  t = selected; // the hike may have been edited (a new object) while reading
  clearPhotos();
  selPhotos = stored.map((p) => {
    const url = URL.createObjectURL(p.image), thumbUrl = URL.createObjectURL(p.thumb);
    const img = new Image();
    img.src = url;
    const loc = locateOnTrack(t.rs, p) || { d: 0, how: 'manual' };
    return { ...p, url, thumbUrl, img, d: loc.d, how: loc.how, offRoute: loc.offRoute };
  }).sort((a, b) => a.d - b.d);
  renderPhotos();
  rebuildBeats();
}

function renderPhotos() {
  const grid = $('#photo-grid');
  grid.innerHTML = '';
  $('#photo-count').textContent = selPhotos.length ? `· ${selPhotos.length}` : '';
  $('#photos-hint').hidden = selPhotos.length > 3;
  for (const p of selPhotos) {
    const where = p.how === 'gps' ? (p.offRoute > 250 ? `GPS · ${fmtDist(p.offRoute)} off route` : 'GPS') : p.how === 'time' ? 'by time' : 'placed by hand';
    const item = el('div', 'photo-item', `
      <button class="thumb" title="Show on the route"><img src="${p.thumbUrl}" alt="" loading="lazy" /><span class="where${p.offRoute > 250 ? ' warn' : ''}">${esc(where)} · ${fmtDist(p.d)}</span></button>
      <input type="text" maxlength="140" placeholder="Add a caption…" value="${esc(p.caption || '')}" />
      <div class="ph-actions"><button class="move" title="Put this photo where the flythrough marker is (scrub the profile first)">Move here</button><button class="del" title="Remove photo">Remove</button></div>`);
    item.querySelector('.thumb').addEventListener('click', () => showPhoto(p));
    item.querySelector('input').addEventListener('change', (e) => updatePhoto(p, { caption: e.target.value.trim() }));
    item.querySelector('.move').addEventListener('click', () => updatePhoto(p, { source: 'manual', placedD: fly.d }, true));
    item.querySelector('.del').addEventListener('click', () => removePhoto(p));
    grid.appendChild(item);
  }
  photoMarkers.forEach((m) => m.remove());
  photoMarkers = selPhotos.map((p) => {
    const e = el('div', 'mk-photo');
    e.style.backgroundImage = `url("${p.thumbUrl}")`;
    e.title = p.caption || 'Photo';
    e.addEventListener('click', (ev) => { ev.stopPropagation(); showPhoto(p); });
    return new maplibregl.Marker({ element: e }).setLngLat(fly.posAt(p.d)).addTo(map);
  });
}

const storedPhoto = (p) => {
  const { url, thumbUrl, img, d, how, offRoute, ...rest } = p;
  return rest;
};

async function updatePhoto(p, changes, relocate = false) {
  Object.assign(p, changes, { updatedAt: Date.now() });
  await store.putPhoto(storedPhoto(p)).catch((e) => console.error(e));
  if (relocate && selected) {
    const loc = locateOnTrack(selected.rs, p);
    if (loc) Object.assign(p, { d: loc.d, how: loc.how, offRoute: loc.offRoute });
    selPhotos.sort((a, b) => a.d - b.d);
    renderPhotos();
    toast(`Photo moved to ${fmtDist(p.d)}`);
  }
  rebuildBeats();
}

async function removePhoto(p) {
  await store.deletePhoto(p.id).catch((e) => console.error(e));
  URL.revokeObjectURL(p.url);
  URL.revokeObjectURL(p.thumbUrl);
  selPhotos = selPhotos.filter((x) => x !== p);
  renderPhotos();
  rebuildBeats();
}

async function addPhotos(files) {
  const t = selected;
  if (!t || t.ephemeral || !files.length) return;
  const counts = { gps: 0, time: 0, manual: 0 };
  const failed = [];
  for (const file of files) {
    try {
      const info = await readPhotoFile(file);
      const photo = { id: newId(), trackId: t.id, caption: '', addedAt: Date.now(), ...info };
      const loc = locateOnTrack(t.rs, photo);
      if (loc) photo.source = loc.how;
      else Object.assign(photo, { source: 'manual', placedD: fly.d });
      counts[photo.source]++;
      await store.putPhoto(photo);
    } catch (e) {
      failed.push(`${file.name}: ${e.message}`);
    }
  }
  if (selected?.id === t.id) await loadPhotos(selected);
  const added = counts.gps + counts.time + counts.manual;
  if (added) {
    const how = [counts.gps && `${counts.gps} by GPS`, counts.time && `${counts.time} by time`, counts.manual && `${counts.manual} at the marker (no GPS/time)`].filter(Boolean).join(', ');
    toast(`Added ${added} photo${added > 1 ? 's' : ''} · placed ${how}`);
  }
  failed.forEach((m) => toast(`Couldn't add ${m}`, true));
}

function showPhoto(p) {
  fly.seek(p.d);
  if (!fly.active) map.easeTo({ center: fly.posAt(p.d), zoom: Math.max(map.getZoom(), 14.5), duration: 900 });
  showBeatCard({ kind: 'photo', photo: p });
  clearTimeout(showPhoto.timer);
  showPhoto.timer = setTimeout(() => { if (!fly.hold) showBeatCard(null); }, 5000);
}

/* ── Beats: where the flythrough pauses ───────────── */
function rebuildBeats() {
  if (!selected?.rs) return;
  const rs = selected.rs;
  const beats = [];
  if (settings.stopPhotos) for (const p of selPhotos) beats.push({ d: p.d, kind: 'photo', hold: 3.5, photo: p });
  if (settings.stopWaypoints) {
    for (const w of selected.waypoints) {
      const loc = locateOnTrack(rs, { lat: w.lat, lon: w.lon });
      if (loc && loc.offRoute < 200) beats.push({ d: loc.d, kind: 'waypoint', hold: 2.5, title: w.name || 'Waypoint', sub: w.desc || (w.ele != null ? fmtEle(w.ele) : '') });
    }
  }
  if (settings.summitOrbit && rs.hasEle) {
    let k = 0;
    for (let i = 1; i < rs.m; i++) if (rs.ele[i] > rs.ele[k]) k = i;
    const d = k * rs.step;
    if (d > rs.total * 0.03 && d < rs.total * 0.97) beats.push({ d, kind: 'summit', hold: 7, title: 'Summit', sub: fmtEle(rs.ele[k]) });
  }
  fly.setBeats(beats);
}

function onBeat(beat) {
  if (beat) videoBeat = { beat, shownAt: videoNow() };
  else if (videoBeat) videoBeat.hiddenAt = videoNow();
  showBeatCard(beat);
}

function showBeatCard(beat) {
  const card = $('#beat-card');
  if (!beat) { card.hidden = true; return; }
  const img = $('#beat-img');
  if (beat.kind === 'photo') {
    img.src = beat.photo.url;
    img.hidden = false;
    $('#beat-title').textContent = beat.photo.caption || '';
    $('#beat-sub').textContent = beat.photo.time ? new Date(beat.photo.time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';
  } else {
    img.hidden = true;
    img.removeAttribute('src');
    $('#beat-title').textContent = (beat.kind === 'summit' ? '▲ ' : '') + beat.title;
    $('#beat-sub').textContent = beat.sub || '';
  }
  card.hidden = false;
  card.style.animation = 'none';
  void card.offsetWidth; // restart the fade-in
  card.style.animation = '';
}

/* ── Video recording ──────────────────────────────── */
const clockFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }); // (one formatter: creating one per call is slow)
const fmtClock = (ms) => (ms == null ? null : clockFormat.format(ms));
const stripTags = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

function attributionText() {
  const parts = [stripTags(BASEMAPS[settings.basemap]?.attribution)];
  if (settings.trails) parts.push('Trails © Waymarked Trails');
  parts.push('Terrain: Mapzen / AWS Terrain Tiles'); // 3D terrain is on whenever the view is tilted
  return parts.join(' · ');
}

function videoBeatState() {
  if (!videoBeat) return null;
  const now = videoNow();
  let alpha = Math.min(1, (now - videoBeat.shownAt) / 300);
  if (videoBeat.hiddenAt) {
    alpha = Math.min(alpha, 1 - (now - videoBeat.hiddenAt) / 300);
    if (alpha <= 0) { videoBeat = null; return null; }
  }
  const b = videoBeat.beat;
  return { kind: b.kind, title: b.kind === 'photo' ? b.photo.caption : b.title, sub: b.sub, img: b.photo?.img, alpha };
}

function drawOverlayNow(ctx, w, h, cssToPx) {
  const t = recState?.track;
  if (!t?.rs || !fly.rs) return;
  const d = fly.rs ? fly.d : 0;
  const pt = map.project(fly.posAt(d));
  const s = t.stats;
  drawVideoOverlay(ctx, w, h, cssToPx, {
    title: t.title,
    subtitle: [t.region, t.status === 'completed' && t.completedOn ? fmtDate(t.completedOn) : null, `${fmtDist(s.distance)}${s.gain != null ? ` · ↑ ${fmtEle(s.gain)}` : ''}`].filter(Boolean).join(' · '),
    d,
    total: t.rs.total,
    ele: t.rs.hasEle ? fly.eleAt(d) : null,
    clock: t.rs.times ? fmtClock(fly.timeAt(d)) : null,
    rs: t.rs,
    hiker: [pt.x, pt.y],
    beat: videoBeatState(),
    attribution: attributionText(),
    brand: 'Hike3D',
  });
}

function sizeMapForVideo(format) {
  const wrap = $('#map-wrap'), mapEl = $('#map');
  if (format === 'window') { mapEl.removeAttribute('style'); return; }
  const a = format === 'portrait' ? 9 / 16 : 16 / 9;
  const W = wrap.clientWidth - 24, H = wrap.clientHeight - 72; // leave room for the REC bar
  const w = Math.min(W, H * a), h = w / a;
  Object.assign(mapEl.style, {
    left: `${(wrap.clientWidth - w) / 2}px`, top: `${Math.max(8, (wrap.clientHeight - 64 - h) / 2)}px`,
    width: `${w}px`, height: `${h}px`, right: 'auto', bottom: 'auto',
  });
}

let recStarting = false; // between pressing Video and the recorder existing (a few seconds of preparation)
let smoothFailed = false; // the frame-by-frame encoder didn't start in this session: record live instead
async function startRecording() {
  if (!selected || recorder || recStarting) return;
  const smooth = settings.smoothVideo && !smoothFailed && smoothRenderSupported();
  if (!smooth && !recordingSupported()) return toast('This browser can’t record video (try Chrome, Edge or Firefox)', true);
  recStarting = true;
  $('#btn-record').disabled = true;
  const track = selected;
  closeFlyOptions();
  fly.stop(false);
  showBeatCard(null);
  if (isMobile()) $('#app').classList.add('sidebar-collapsed');
  $('#map-wrap').classList.add('recording');
  sizeMapForVideo(settings.videoFormat);
  // Render at ≥1080p on the long side, even on low-DPI screens.
  const mapEl = $('#map');
  const longSide = Math.max(mapEl.clientWidth, mapEl.clientHeight);
  map.setPixelRatio(Math.min(4, Math.max(devicePixelRatio, 1920 / longSide)));
  map.resize();
  await new Promise((r) => { map.once('idle', r); setTimeout(r, 4000); });
  recStarting = false;
  if (selected !== track) { restoreAfterRecording(); return; } // the hike was closed or changed while preparing
  fly.seek(0);
  recState = { track, finishing: false, smooth };
  videoBeat = null;
  if (smooth) return renderSmoothVideo();
  recorder = new MapRecorder(map, drawOverlayNow);
  try {
    recorder.start();
  } catch (e) {
    console.error(e);
    recorder = null;
    restoreAfterRecording();
    return toast(`Couldn’t start recording (${e.message})`, true);
  }
  $('#rec-label').textContent = 'REC';
  $('#rec-bar').hidden = false;
  $('#btn-record').disabled = true;
  recState.timer = setInterval(() => {
    const s = Math.floor(recorder?.elapsed || 0);
    $('#rec-time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 250);
  fly.play();
}

/* Frame-by-frame video: the app drives the camera itself, one exact 1/30 s step per frame — the intro glide,
   the flythrough, then the pull-back to the whole route — so the video is smooth however slowly frames draw. */
const lerp = (a, b, t) => a + (b - a) * t;
function cameraNow() {
  const c = map.getCenter();
  const p = map.getPadding();
  const cam = { center: [c.lng, c.lat], zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing(), padding: { top: p.top, bottom: p.bottom, left: p.left, right: p.right } };
  const e = map.getTerrain() ? map.queryTerrainElevation(c) : null;
  if (e != null) cam.elevation = e;
  return cam;
}
function lerpCamera(a, b, t) {
  const pad = (k) => lerp(a.padding?.[k] ?? 0, b.padding?.[k] ?? 0, t);
  const cam = {
    center: [a.center[0] + angleDiff(a.center[0], b.center[0]) * t, lerp(a.center[1], b.center[1], t)], // (the short way across 180°)
    zoom: lerp(a.zoom, b.zoom, t),
    pitch: lerp(a.pitch, b.pitch, t),
    bearing: a.bearing + angleDiff(a.bearing, b.bearing) * t,
    padding: { top: pad('top'), bottom: pad('bottom'), left: pad('left'), right: pad('right') },
  };
  if (a.elevation != null && b.elevation != null) cam.elevation = lerp(a.elevation, b.elevation, t);
  return cam;
}
/** The closing shot: the whole route, tilted, like zoomToTrack. */
function overviewCamera(t) {
  const padding = { top: 70, bottom: 60, left: 70, right: 70 };
  const cam = map.cameraForBounds(t.bounds, { padding, bearing: map.getBearing() });
  if (!cam) return null;
  const c = maplibregl.LngLat.convert(cam.center);
  return { center: [c.lng, c.lat], zoom: Math.min(16, cam.zoom - (52 / 85) * 0.7), pitch: 52, bearing: map.getBearing(), padding: { top: 0, bottom: 0, left: 0, right: 0 } };
}

async function renderSmoothVideo() {
  const state = recState;
  // intro + flythrough at the chosen speed (pauses add a little) + finale
  const expectedSeconds = 8 + fly.total / Math.max(1, fly.baseSpeed * fly.speedMult) + fly.beats.reduce((a, b) => a + (b.hold || 0), 0);
  const r = new FrameRenderer(map, drawOverlayNow, { expectedSeconds });
  try {
    await r.start();
  } catch (e) {
    console.error(e);
    restoreAfterRecording();
    toast(`Smooth render isn’t available here (${e.message}) — recording live instead`, true);
    smoothFailed = true; // for the rest of this session; the saved preference stays
    return startRecording();
  }
  recorder = r;
  state.rendering = true;
  document.body.classList.add('rendering'); // playback controls are off while frames are drawn one by one
  $('#rec-label').textContent = 'RENDERING';
  $('#rec-time').textContent = '0%';
  $('#rec-bar').hidden = false;
  $('#btn-record').disabled = true;

  const fps = r.fps;
  let phase = 0; // 0 intro, 1 flythrough, 2 finale — for the progress readout
  const shoot = async () => {
    videoClock = (r.frames * 1000) / fps;
    await r.frame();
    if (r.frames % 5 === 0) {
      const pct = phase === 0 ? 0 : phase === 1 ? 94 * (fly.d / fly.total) : 96;
      $('#rec-time').textContent = `${Math.floor(pct)}% · ${Math.floor(r.elapsed / 60)}:${String(Math.floor(r.elapsed % 60)).padStart(2, '0')}`;
    }
  };
  const glide = async (from, to, seconds) => {
    const n = Math.round(seconds * fps);
    for (let i = 1; i <= n && !state.request; i++) {
      map.jumpTo(lerpCamera(from, to, easeInOut(i / n)));
      await shoot();
    }
  };

  try {
    for (let i = 0; i < fps * 0.6 && !state.request; i++) await shoot(); // a moment on the overview first
    fly.beginManual();
    await glide(cameraNow(), fly.introCamera(), 2.6);
    phase = 1;
    while (!state.request && fly.stepManual(1 / fps)) await shoot();
    phase = 2;
    fly.endManual();
    const end = overviewCamera(state.track);
    if (end && !state.request) await glide(cameraNow(), end, 2.4);
    for (let i = 0; i < fps * 1.5 && !state.request; i++) await shoot(); // hold the overview
  } catch (e) {
    console.error(e);
    toast(`Rendering failed (${e.message})`, true);
    state.request = 'cancel';
  }
  if (fly.active) fly.endManual();
  state.rendering = false;
  document.body.classList.remove('rendering');
  videoClock = null;
  finishRecording(state.request !== 'cancel');
}

function restoreAfterRecording() {
  recStarting = false;
  document.body.classList.remove('rendering');
  $('#map-wrap').classList.remove('recording');
  $('#map').removeAttribute('style');
  $('#rec-bar').hidden = true;
  $('#btn-record').disabled = false;
  map.setPixelRatio(devicePixelRatio);
  map.resize();
}

async function finishRecording(save) {
  if (!recorder) return;
  const state = recState;
  // Frame-by-frame render in progress: let the loop stop after the current frame, then it calls back here.
  // (A Discard already asked for is never turned back into a save.)
  if (state.rendering) { if (state.request !== 'cancel') state.request = save ? 'save' : 'cancel'; return; }
  const rec = recorder;
  recorder = null;
  clearInterval(state.timer);
  clearTimeout(state.finishTimer);
  if (fly.active) fly.stop(false);
  let blob = null;
  if (save) {
    try { blob = await rec.stop(); } catch (e) { console.error(e); toast('Recording failed', true); }
  } else rec.cancel();
  restoreAfterRecording();
  if (blob?.size) {
    const ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
    downloadFile(`${state.track.title} - Hike3D.${ext}`.replace(/[\\/:*?"<>|]/g, '_'), blob);
    toast(`Video saved · ${(blob.size / 1e6).toFixed(1)} MB ${ext.toUpperCase()}`);
  } else if (save) toast('No video was recorded', true);
  else toast('Recording discarded');
}

/* ── Flythrough options popover ───────────────────── */
function closeFlyOptions() {
  $('#fly-options').hidden = true;
  $('#btn-fly-options').setAttribute('aria-expanded', 'false');
}

function bindFlyControls() {
  const cam = $('#sel-camera');
  cam.innerHTML = Object.entries(CAMERA_MODES).map(([k, m]) => `<option value="${k}">${m.label}</option>`).join('');
  cam.value = fly.mode;
  cam.addEventListener('change', () => { settings.camMode = cam.value; saveSettings(); fly.setMode(cam.value); });
  const pace = $('#sel-pace');
  pace.value = settings.pace;
  pace.addEventListener('change', () => { settings.pace = pace.value; saveSettings(); fly.setPace(pace.value); });

  $('#btn-fly-options').addEventListener('click', (e) => {
    e.stopPropagation();
    const panel = $('#fly-options');
    panel.hidden = !panel.hidden;
    $('#btn-fly-options').setAttribute('aria-expanded', String(!panel.hidden));
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#fly-options, #btn-fly-options')) closeFlyOptions(); });
  const chk = (id, key) => {
    const c = $(id);
    c.checked = !!settings[key];
    c.addEventListener('change', () => { settings[key] = c.checked; saveSettings(); rebuildBeats(); });
  };
  chk('#chk-stop-photos', 'stopPhotos');
  chk('#chk-stop-wpts', 'stopWaypoints');
  chk('#chk-summit', 'summitOrbit');
  const smoothChk = $('#chk-smooth-video');
  $('#smooth-video-row').hidden = !smoothRenderSupported();
  smoothChk.checked = !!settings.smoothVideo;
  smoothChk.addEventListener('change', () => { settings.smoothVideo = smoothChk.checked; saveSettings(); });
  segmented($('#video-format-seg'), [['landscape', '16:9'], ['portrait', '9:16'], ['window', 'Window']], settings.videoFormat, (k) => {
    settings.videoFormat = k;
    saveSettings();
  });

  $('#btn-record').addEventListener('click', startRecording);
  $('#btn-rec-stop').addEventListener('click', () => finishRecording(true));
  $('#btn-rec-cancel').addEventListener('click', () => finishRecording(false));
  $('#btn-add-photos').addEventListener('click', () => $('#photo-input').click());
  $('#photo-input').addEventListener('change', (e) => { addPhotos([...e.target.files]); e.target.value = ''; });
}

/* ── Lists (collections of hikes, like trail-app lists) ── */
const LIST_NEW = '__new_list__'; // value of the "New list…" option
function allLists() {
  const counts = new Map(settings.customLists.map((n) => [n, 0]));
  for (const t of libraryTracks()) for (const n of t.lists) counts.set(n, (counts.get(n) || 0) + 1);
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function renderListBar() {
  const lists = allLists();
  if (settings.listFilter && !lists.some(([n]) => n === settings.listFilter)) settings.listFilter = '';
  const sel = $('#sel-list');
  sel.innerHTML = [`<option value="">All hikes (${libraryTracks().length})</option>`,
    ...lists.map(([n, c]) => `<option value="${esc(n)}">${esc(n)} (${c})</option>`),
    `<option value="${LIST_NEW}">＋ New list…</option>`].join('');
  sel.value = settings.listFilter;
  $('#btn-list-rename').hidden = $('#btn-list-delete').hidden = !settings.listFilter;
}

function setListFilter(name) {
  settings.listFilter = name;
  saveSettings();
  refreshLibrary();
}

function createList(name) {
  name = String(name || '').trim().slice(0, 40);
  if (!name) return null;
  if (!settings.customLists.includes(name)) { settings.customLists.push(name); saveSettings(); }
  return name;
}

function addToList(t, name) {
  if (!t || t.ephemeral || !name || t.lists.includes(name)) return;
  createList(name);
  updateTrack(t, { lists: [...t.lists, name] });
  toast(`Added to “${name}”`);
}

function removeFromList(t, name) {
  if (!t) return;
  updateTrack(t, { lists: t.lists.filter((n) => n !== name) });
}

function renameList(from, to) {
  to = createList(to);
  if (!to || to === from) return;
  batch(() => {
    for (const t of libraryTracks()) if (t.lists.includes(from)) updateTrack(t, { lists: [...new Set(t.lists.map((n) => (n === from ? to : n)))] });
    settings.customLists = settings.customLists.filter((n) => n !== from);
    if (settings.listFilter === from) settings.listFilter = to;
    saveSettings();
    refreshLibrary();
  });
}

function deleteList(name) {
  batch(() => {
    for (const t of libraryTracks()) if (t.lists.includes(name)) updateTrack(t, { lists: t.lists.filter((n) => n !== name) });
    settings.customLists = settings.customLists.filter((n) => n !== name);
    if (settings.listFilter === name) settings.listFilter = '';
    saveSettings();
    refreshLibrary();
  });
}

function renderHikeLists(t) {
  const box = $('#d-lists');
  box.hidden = !!t.ephemeral;
  $('#d-new-list').hidden = true;
  if (t.ephemeral) return;
  $('#d-list-chips').innerHTML = t.lists.map((n) => `<span class="list-chip"><button class="go" data-list="${esc(n)}" title="Show the “${esc(n)}” list">${esc(n)}</button><button class="x" data-remove="${esc(n)}" title="Remove from this list" aria-label="Remove from ${esc(n)}">×</button></span>`).join('');
  const others = allLists().map(([n]) => n).filter((n) => !t.lists.includes(n));
  $('#sel-add-list').innerHTML = ['<option value="">＋ Add to list…</option>', ...others.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`), `<option value="${LIST_NEW}">New list…</option>`].join('');
}

function bindLists() {
  $('#sel-list').addEventListener('change', (e) => {
    if (e.target.value === LIST_NEW) {
      e.target.value = settings.listFilter;
      $('#new-list-form').hidden = false;
      $('#new-list-form').elements.name.focus();
      return;
    }
    setListFilter(e.target.value);
  });
  $('#new-list-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = createList(e.target.elements.name.value);
    e.target.reset();
    e.target.hidden = true;
    if (name) { setListFilter(name); toast(`List “${name}” created — hikes you import now go into it`); }
  });
  $('#btn-list-rename').addEventListener('click', () => {
    const to = prompt('Rename list', settings.listFilter);
    if (to) renameList(settings.listFilter, to);
  });
  $('#btn-list-delete').addEventListener('click', () => {
    const name = settings.listFilter;
    if (confirm(`Delete the list “${name}”?\n\nThe hikes themselves stay in your library.`)) { deleteList(name); toast(`List “${name}” deleted`); }
  });
  $('#sel-add-list').addEventListener('change', (e) => {
    const v = e.target.value;
    e.target.value = '';
    if (v === LIST_NEW) { $('#d-new-list').hidden = false; $('#d-new-list').elements.name.focus(); }
    else if (v) addToList(selected, v);
  });
  $('#d-new-list').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = createList(e.target.elements.name.value);
    e.target.reset();
    e.target.hidden = true;
    if (name) addToList(selected, name);
  });
  for (const f of ['#new-list-form', '#d-new-list']) $(f).querySelector('[data-cancel]').addEventListener('click', () => { $(f).reset(); $(f).hidden = true; });
  $('#d-list-chips').addEventListener('click', (e) => {
    const go = e.target.closest('[data-list]')?.dataset.list;
    const rm = e.target.closest('[data-remove]')?.dataset.remove;
    if (rm) removeFromList(selected, rm);
    else if (go) { deselect(); $('#search').value = ''; settings.statusFilter = 'all'; setListFilter(go); } // the whole list
  });
}

/* ── Previews: hikes opened without saving (OSM paths, trails, shared links) ── */
async function previewTrack(partial, { zoom = true, returnTo = null, previewLabel = '' } = {}) {
  const rec = {
    id: `preview-${newId()}`, addedAt: Date.now(), color: PALETTE[libraryTracks().length % PALETTE.length],
    fileName: null, hasGpx: false, waypoints: [], ...partial,
  };
  if (!hasGpsElevation(rec.points)) {
    try { rec.demEle = await sampleElevations(rec.points); rec.eleSource = 'dem'; } catch (e) { console.warn('Terrain elevation failed', e); }
  }
  const t = buildTrack(rec);
  Object.assign(t, { ephemeral: true, returnTo, previewLabel });
  tracks.set(t.id, t);
  select(t.id, { zoom });
  return t;
}

async function savePreview() {
  const t = selected;
  if (!t?.ephemeral) return;
  const id = await routeId(t.points); // the same trail saved on another device becomes the same hike
  if (selected !== t) return; // closed or replaced meanwhile
  if (tracks.has(id)) {
    select(id);
    toast(`“${tracks.get(id).title}” is already in your library`);
    return;
  }
  tracks.delete(t.id);
  const now = Date.now();
  const saved = buildTrack({ ...toRecord(t), id, addedAt: now, updatedAt: now }, t);
  saved.rs = t.rs;
  tracks.set(saved.id, saved);
  selected = saved;
  await save(saved);
  setHash(`id=${encodeURIComponent(saved.id)}`);
  refreshLibrary();
  renderDetail(saved);
  toast(`Saved \u201c${saved.title}\u201d to your library`);
}

let tracing = false;
/** Trace the OSM path under a screen point (or a known named path) and open it as a preview hike. */
async function openPath(info, opts = {}) {
  if (!info || tracing) return;
  tracing = true;
  const busy = setTimeout(() => toast('Tracing the trail\u2026'), 400);
  const wasTool = tools?.active, wasSelected = selected;
  const stillWanted = () => tools?.active === wasTool && selected === wasSelected; // not if the user moved on meanwhile
  try {
    const trace = await traceTrail(map, info);
    if (!stillWanted()) return;
    if (!trace || trace.coords.length < 2) { toast('Could not trace that path', true); return; }
    const title = trace.name || `Unnamed ${trace.kind.toLowerCase()}`;
    const c = trace.coords[Math.floor(trace.coords.length / 2)];
    await previewTrack({
      name: title, title, region: '', format: 'osm',
      desc: [trace.kind, trace.surface, trace.complete ? '' : 'may continue beyond the traced part'].filter(Boolean).join(' \u00b7 '),
      points: trace.coords.map((p) => [p[0], p[1], null, null]),
      links: [{ label: 'View on OpenStreetMap', url: `https://www.openstreetmap.org/#map=16/${c[1].toFixed(5)}/${c[0].toFixed(5)}` }],
    }, { previewLabel: 'Path from OpenStreetMap', ...opts });
  } finally {
    clearTimeout(busy);
    tracing = false;
  }
}

/* ── Links: share, open from URL, embed ───────────── */
let embedMode = false;
let ignoreHashChange = false;

function setHash(h) {
  const url = h ? `#${h}` : location.pathname + location.search;
  if ((h ? `#${h}` : '') === location.hash) return;
  ignoreHashChange = true;
  history.replaceState(null, '', url);
  setTimeout(() => { ignoreHashChange = false; }, 0);
}

let shareFor = null;
async function refreshShareLink() {
  if (!shareFor) return;
  const autoFly = $('#share-fly').checked;
  const link = await buildShareLink(shareFor, { fly: autoFly, camera: autoFly ? fly.mode : null });
  const embed = await buildShareLink(shareFor, { embed: true, fly: false });
  $('#share-url').value = link.url;
  const kb = (link.url.length / 1000).toFixed(1);
  $('#share-meta').textContent = `${link.url.length.toLocaleString()} characters (${kb} k)${link.tolerance ? ` · route simplified to ${link.points} points (±${link.tolerance} m) to keep the link short` : ''}${link.url.length > 2000 ? ' · a few chat apps shorten very long links — if one does, share the GPX instead' : ''}`;
  $('#share-embed').value = `<iframe src="${embed.url}" width="100%" height="520" style="border:0;border-radius:12px" allow="fullscreen; web-share" loading="lazy" title="${esc(shareFor.title)} — Hike3D"></iframe>`;
}

async function openShare() {
  if (!selected) return;
  shareFor = selected;
  $('#share-local').hidden = !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  $('#btn-share-native').hidden = !navigator.share;
  $('#share-url').value = 'Building link…';
  $('#share-dialog').showModal();
  await refreshShareLink();
  $('#share-url').select();
}

async function copyText(text, okMsg) {
  try { await navigator.clipboard.writeText(text); toast(okMsg); } catch { toast('Copy failed — select the text and copy it manually', true); }
}

/** Open whatever the URL fragment points at: #hike=… (shared), #gpx=URL, #id=… (own library), plus options. */
async function openFromLink() {
  const h = readHash();
  let opened = false;
  try {
    if (h.hike) {
      const rec = await parseSharePayload(h.hike);
      await previewTrack(rec, { previewLabel: 'Shared hike' });
      opened = true;
    } else if (h.gpx) {
      const url = new URL(h.gpx, appBase());
      if (!/^https?:$/.test(url.protocol)) throw new Error('unsupported link');
      const res = await fetch(url);
      if (!res.ok) throw new Error(`could not download the GPX (HTTP ${res.status})`);
      const text = await res.text();
      const fileName = decodeURIComponent(url.pathname.split('/').pop() || 'route.gpx');
      const [first] = parseTrackFile(text, fileName);
      // no title: it's derived from the name like on import ("Region - Name" → region + title)
      await previewTrack({ ...first, format: detectFormat(fileName, text) || 'gpx', fileName, links: [{ label: 'Source file', url: url.href }] }, { previewLabel: 'Linked hike' });
      opened = true;
    } else if (h.id) {
      if (tracks.has(h.id)) { select(h.id); opened = true; }
      else toast('That hike isn’t in this browser’s library — use Share to send hikes to other devices', true);
    }
  } catch (e) {
    console.error(e);
    toast(`Couldn’t open the link: ${e.message}`, true);
  }
  if (h.map && BASEMAPS[h.map]) $(`#basemap-seg button:nth-child(${Object.keys(BASEMAPS).indexOf(h.map) + 1})`)?.click();
  if (opened && h.cam && CAMERA_MODES[h.cam]) { $('#sel-camera').value = h.cam; fly.setMode(h.cam); }
  if (opened && h.fly) setTimeout(() => { if (selected && !fly.active) fly.play(); }, 2200);
  if (opened && embedMode) renderEmbedChip();
  return opened;
}

function enterEmbedMode() {
  embedMode = true;
  document.body.classList.add('embed');
  $('#app').classList.add('sidebar-collapsed');
  $('#layers').classList.add('collapsed');
}

function renderEmbedChip() {
  const t = selected;
  const chip = $('#embed-chip');
  if (!t) { chip.hidden = true; return; }
  $('#embed-title').textContent = t.title;
  $('#embed-sub').textContent = `${fmtDist(t.stats.distance)}${t.stats.gain != null ? ` · ↑ ${fmtEle(t.stats.gain)}` : ''}`;
  chip.href = location.href.replace(/[&#]embed=1/, '').replace(/#$/, '');
  chip.hidden = false;
}

/* ── Sync across devices ──────────────────────────── */
let syncRemote = null;
let syncState = { state: syncConfigured() ? 'signed-out' : 'off' };
// The engine exists from the first moment (not in embeds), so every local change is noted for the next sync even
// when the sync service can't be reached yet — it is connected to the service in initSync().
const sync = syncConfigured() && !readHash().embed
  ? new SyncEngine({
    local: store,
    onState: (st) => renderSync(st),
    onRemoteChange: () => reloadFromStore(),
    confirmAccountSwitch: async () => confirm('This device holds hikes from a different account.\n\nSign in anyway and add them to this account too?'),
  })
  : null;

let syncWired = false;
async function initSync() {
  renderSync(syncState);
  if (!sync) return;
  try {
    syncRemote = await new SupabaseRemote().init();
  } catch (e) {
    // Offline, or the sync library couldn't be downloaded. Keep working locally and try again later.
    console.warn('Sync service not reachable yet', e);
    renderSync({ state: navigator.onLine === false ? 'offline' : 'error', error: 'Could not reach the sync service — will keep trying' });
    const retry = () => { window.removeEventListener('online', retry); clearTimeout(timer); initSync(); };
    const timer = setTimeout(retry, 60e3);
    window.addEventListener('online', retry);
    return;
  }
  sync.attach(syncRemote);
  syncRemote.onAuth((user, event) => sync.handleUser(user, { signedOut: event === 'SIGNED_OUT' }));
  await sync.handleUser(syncRemote.user);
  if (syncWired) return;
  syncWired = true;
  window.addEventListener('online', () => sync.schedule(500));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync.schedule(1500); });
  setInterval(() => { if (document.visibilityState === 'visible') sync.schedule(0); }, 5 * 60e3);
}

const ago = (ms) => {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 10 ? 'just now' : s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};

function renderSync(st) {
  syncState = { ...syncState, ...st };
  const { state, user, lastSync, error } = syncState;
  $('#sync-dot').className = `sync-dot ${state}`;
  $('#btn-sync').title = state === 'off' ? 'Sync your hikes across devices (not set up yet)'
    : state === 'idle' ? `Synced ${ago(lastSync)}` : state === 'syncing' ? 'Syncing…' : state === 'error' ? `Sync problem: ${error || ''}` : state === 'offline' ? 'Offline — will sync when back online' : 'Sign in to sync across devices';
  if (!$('#sync-dialog').open) return;
  $('#sync-setup').hidden = state !== 'off';
  $('#sync-signin').hidden = state === 'off' || !!user;
  $('#sync-account').hidden = !user;
  if (user) {
    $('#sync-user').textContent = user.email || 'your account';
    $('#sync-status').textContent = state === 'syncing' ? 'Syncing…' : state === 'error' ? `Last sync failed: ${error}` : state === 'offline' ? 'Offline — changes will sync when you’re back online' : `Last synced ${ago(lastSync)}`;
  }
}

/** Changes arrived from sync or another tab: rebuild the in-memory library from storage and refresh the screen. */
let reloading = null;
function reloadFromStore() {
  // one at a time; a request during a reload runs once more afterwards
  if (reloading) { reloading.again = true; return reloading.done; }
  const state = (reloading = { again: false, done: null });
  state.done = reloadNow().catch((e) => console.error('Reload failed', e)).then(() => {
    reloading = null;
    if (state.again) return reloadFromStore();
  });
  return state.done;
}

async function reloadNow() {
  const records = await store.getAllTracks();
  const ids = new Set(records.map((r) => r.id));
  let selectedChanged = false;
  for (const rec of records) {
    const prev = tracks.get(rec.id);
    if (prev && !prev.ephemeral && (prev.updatedAt || 0) === (rec.updatedAt || 0)) continue;
    let t;
    try { t = buildTrack(rec, prev); } catch (e) { console.warn('Skipping broken record', rec?.name, e); continue; }
    // same route as before (only details changed): keep its geometry objects so nothing is recomputed or redrawn
    if (prev && prev.points.length === t.points.length && prev.eleSource === t.eleSource && samePoints(prev.points, t.points)) {
      t.points = prev.points;
      if (prev.pts.length === t.pts.length) Object.assign(t, { pts: prev.pts, dist: prev.dist, rs: prev.rs });
    }
    tracks.set(t.id, t);
    if (selected?.id === t.id) { selected = t; selectedChanged = true; }
  }
  for (const [id, t] of [...tracks]) {
    if (t.ephemeral || ids.has(id)) continue;
    if (selected?.id === id) deselect();
    tracks.delete(id);
  }
  refreshLibrary();
  if (selected && !selected.ephemeral) {
    if (!selectedChanged) loadPhotos(selected);
    else if (fly.active || recorder || !$('#edit-form').hidden) { renderDetail(selected); loadPhotos(selected); } // don't interrupt; just show the new details
    else select(selected.id, { zoom: false, refresh: true });
  }
}

function samePoints(a, b) {
  for (let i = 0; i < a.length; i += Math.max(1, Math.floor(a.length / 50))) {
    if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1] || a[i][2] !== b[i][2]) return false;
  }
  const i = a.length - 1;
  return a[i][0] === b[i][0] && a[i][1] === b[i][1];
}

function openSyncDialog() {
  $('#sync-dialog').showModal();
  $('#sync-code-row').hidden = true;
  renderSync({});
}

/* ── Camera helpers ───────────────────────────────── */
function zoomToTrack(t, duration = 1800) {
  flyToBounds(map, t.bounds, { pitch: 52, duration, padding: mapPadding() });
}

function fitTracks(list, duration = 2200) {
  if (!list.length) return;
  const b = bounds(list.flatMap((t) => [t.bounds[0], t.bounds[1]]));
  flyToBounds(map, b, { pitch: 35, bearing: 0, duration, padding: mapPadding() });
}

/** Room to leave around a route when framing it: the layers panel if it is open, small margins on a small map. */
function mapPadding() {
  const box = map.getContainer();
  const w = box.clientWidth, h = box.clientHeight;
  const layersOpen = !recorder && !$('#layers').classList.contains('collapsed') && !isMobile() && !embedMode && w > 760;
  const side = Math.round(Math.min(70, w * 0.1));
  return { top: Math.round(Math.min(70, h * 0.12)), bottom: Math.round(Math.min(50, h * 0.1)), left: side, right: layersOpen ? 270 : side };
}

/* ── Route colouring ──────────────────────────────── */
function applyRouteGradient(p) {
  if (!selected || !map.getLayer('sel-line')) return;
  map.setPaintProperty('sel-line', 'line-gradient', routeGradient(selected, settings.routeColor, p));
}

function renderRouteLegend() {
  const box = $('#route-legend');
  const mode = settings.routeColor;
  if (mode === 'elevation') {
    if (selected?.rs?.hasEle) {
      let lo = Infinity, hi = -Infinity;
      for (const e of selected.rs.ele) { if (e < lo) lo = e; if (e > hi) hi = e; }
      box.innerHTML = `<div class="legend-bar" style="background:${cssGradient(ELEVATION_RAMP)}"></div><div class="legend-ends"><span>${fmtEle(lo)}</span><span>${fmtEle(hi)}</span></div>`;
    } else box.innerHTML = selected ? 'This hike has no elevation data' : 'Select a hike to colour its route';
  } else if (mode === 'grade') {
    box.innerHTML = `<div class="legend-swatches">${GRADE_CLASSES.map((c) => `<span><i style="background:${c.color}"></i>${c.label}</span>`).join('')}</div>`;
  } else box.innerHTML = '';
}

/* ── Flythrough + profile glue ────────────────────── */
function onProgress(d) {
  if (!selected) return;
  profile.setProgress(d);
  hikerMarker.setLngLat(fly.posAt(d));
  if (!onMap(hikerMarker)) hikerMarker.addTo(map);
  progressGradient(d / selected.rs.total);
  updateReadout(d);
}

/* The travelled / still-to-go colouring of the route. Each change makes MapLibre redraw every terrain texture, so
   it is refreshed a few times a second (the edge is a soft fade, see routeGradient) rather than on every step. */
let gradientAt = -Infinity, gradientTimer = 0;
function progressGradient(p) {
  clearTimeout(gradientTimer);
  const now = videoNow(); // video time while rendering frame by frame, so the video's cadence is even
  const wait = (fly.playing ? 320 : 100) - (now - gradientAt);
  if (wait <= 0 || p <= 0 || p >= 1 || Math.abs(p - lastGradientP) > 0.05) {
    gradientAt = now;
    lastGradientP = p;
    applyRouteGradient(p > 0 ? p : null);
  } else if (videoClock == null) {
    gradientTimer = setTimeout(() => { if (selected && fly.rs) progressGradient(fly.d / fly.total); }, wait); // lands exactly when it stops
  }
}

const readoutEls = {};
/** Set a readout's text only when it changes (this runs every flythrough frame). */
function setReadout(id, text) {
  const node = (readoutEls[id] ||= { el: $(id), text: null });
  if (node.text !== text) { node.text = text; node.el.textContent = text; }
}
function updateReadout(d) {
  if (!selected) return;
  setReadout('#ro-dist', km(d));
  if (selected.rs.hasEle) {
    setReadout('#ro-ele', fmtEle(profile.eleAt(d)));
    const g = profile.gradeAt(d);
    setReadout('#ro-grade', `${g >= 0 ? '↗' : '↘'} ${Math.abs(Math.round(g * 100))}%`);
  } else {
    setReadout('#ro-ele', '');
    setReadout('#ro-grade', '');
  }
  setReadout('#ro-time', selected.rs.times ? fmtClock(fly.rs ? fly.timeAt(d) : selected.rs.times[0]) : '');
}

let layersBeforeFly = null;
function onFlyState({ playing, active }) {
  $('#btn-play').innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
  // Collapse the layers panel for a clean view while flying; restore it afterwards.
  const panel = $('#layers');
  if (active && layersBeforeFly == null) {
    layersBeforeFly = !panel.classList.contains('collapsed');
    panel.classList.add('collapsed');
  } else if (!active && layersBeforeFly != null) {
    panel.classList.toggle('collapsed', !layersBeforeFly);
    layersBeforeFly = null;
  }
  $('#btn-exit-fly').hidden = !active;
  $('#fly-hint').hidden = !active;
  if (active) {
    // fold the map credits down to their ⓘ button for a clear view (they open again with a tap)
    const credits = document.querySelector('.maplibregl-ctrl-attrib.maplibregl-compact');
    credits?.classList.remove('maplibregl-compact-show');
    credits?.removeAttribute('open');
  }
  $('#map-tooltip').hidden = true;
  if (active) hoverMarker.remove();
}

function showHover(d) {
  profile.setHover(d);
  if (d == null || !fly.rs) return hoverMarker.remove();
  hoverMarker.setLngLat(fly.posAt(d));
  if (!onMap(hoverMarker)) hoverMarker.addTo(map);
}

function nearestDistance(t, lngLat) {
  const { lon, lat, m, step } = t.rs;
  const c = Math.cos((lngLat.lat * Math.PI) / 180);
  let best = Infinity, bi = 0;
  for (let k = 0; k < m; k++) {
    const dx = ((((lon[k] - lngLat.lng) % 360) + 540) % 360 - 180) * c, dy = lat[k] - lngLat.lat; // (wrapped: routes across 180°)
    const q = dx * dx + dy * dy;
    if (q < best) { best = q; bi = k; }
  }
  return bi * step;
}

/* ── Map interactions ─────────────────────────────── */
/**
 * The hike whose trailhead pin is under the pointer. MapLibre hit-tests circle layers at sea level, so with 3D
 * terrain its hover area sits below the drawn pin (far off in high mountains). With terrain on, test against
 * where each pin is actually drawn instead.
 */
function startPinAt(pt) {
  if (!map.getTerrain()) {
    const f = map.queryRenderedFeatures(pt, { layers: ['starts'] }).find((x) => mapTrackIds.has(x.properties.id));
    return f ? tracks.get(f.properties.id) : null;
  }
  const z = map.getZoom();
  if (z >= 12.5) return null; // pins fade out by zoom 13
  const reach = 5 + 2 * Math.min(1, Math.max(0, (z - 3) / 7)) + 2 + 3; // radius (as in the layer) + stroke + slack
  let best = null, bestD = reach * reach;
  for (const t of mapTracks) {
    const ll = [t.points[0][0], t.points[0][1]];
    if (map.transform.isLocationOccluded?.(new maplibregl.LngLat(...ll))) continue; // far side of the globe
    const p = map.project(ll);
    const d = (p.x - pt.x) ** 2 + (p.y - pt.y) ** 2;
    if (d < bestD) { bestD = d; best = t; }
  }
  return best;
}

// One hover/click handler for everything you can point at, most specific first. (Separate per-layer
// mouseleave handlers used to undo each other's cursor and tooltip where layers overlap.)
function bindMapEvents() {
  const tip = $('#map-tooltip');
  const canvas = map.getCanvas();
  // Lines are hit-tested with a small box around the pointer on the visible layers (no invisible "hit" layers
  // for the map to build and drape).
  const near = (pt, r, layers) => map.queryRenderedFeatures([[pt.x - r, pt.y - r], [pt.x + r, pt.y + r]], { layers: layers.filter((id) => map.getLayer(id)) });

  let lastPath = null; // the path lookup is the costly one: reuse it while the pointer barely moves
  const hitAt = (pt, fresh = false) => {
    if (fly.active) return null;
    if (selected && near(pt, 10, ['sel-casing']).length) return { kind: 'route' }; // the open hike: scrub along it
    if (!tools?.active) {
      const line = () => near(pt, 8, ['tracks-line', 'tracks-line-planned']).find((f) => mapTrackIds.has(f.properties.id));
      const t = startPinAt(pt) || tracks.get(line()?.properties.id);
      if (t) return { kind: 'hike', t };
    }
    if (tools?.active !== 'plan') {
      const now = performance.now();
      const reuse = !fresh && lastPath && now - lastPath.at < 150 && Math.hypot(pt.x - lastPath.x, pt.y - lastPath.y) < 8;
      const info = reuse ? lastPath.info : pathAt(map, pt);
      if (!reuse) lastPath = { at: now, x: pt.x, y: pt.y, info };
      if (info) return { kind: 'path', info };
    }
    return null;
  };

  let over = null; // what the pointer was over on the last move
  const leave = () => {
    if (!over) return;
    if (over === 'route') showHover(null);
    if (over === 'hike') { setHoverFeature(null); $$('.trk.hover').forEach((n) => n.classList.remove('hover')); }
    canvas.style.cursor = '';
    tip.hidden = true;
    over = null;
  };
  const showTip = (html, pt) => {
    tip.innerHTML = html;
    tip.style.left = `${pt.x}px`;
    tip.style.top = `${pt.y}px`;
    tip.hidden = false;
  };

  // Hit-testing queries the map (and, in 3D, the terrain) — once per frame is plenty, and not at all while the
  // map is being dragged or animated.
  let pendingMove = null;
  map.on('mousemove', (e) => {
    if (map.isMoving()) return;
    const first = !pendingMove;
    pendingMove = e;
    if (first) requestAnimationFrame(() => { const ev = pendingMove; pendingMove = null; if (!map.isMoving()) hover(ev); });
  });
  const hover = (e) => {
    const hit = hitAt(e.point);
    if (!hit || hit.kind !== over) leave();
    if (!hit) return;
    over = hit.kind;
    canvas.style.cursor = 'pointer';
    if (hit.kind === 'route') {
      showHover(nearestDistance(selected, e.lngLat));
    } else if (hit.kind === 'hike') {
      const { t } = hit;
      setHoverFeature(t);
      $$('.trk.hover').forEach((n) => n.classList.remove('hover'));
      document.querySelector(`.trk[data-id="${t.id}"]`)?.classList.add('hover');
      const status = t.status === 'completed' ? `✓ Completed${t.completedOn ? ` ${fmtDate(t.completedOn)}` : ''}` : 'Planned';
      showTip(`<b>${esc(t.title)}</b> <span class="muted">· ${fmtDist(t.stats.distance)} · ${esc(status)}</span>`, e.point);
    } else {
      const { info } = hit;
      const kind = info.cls === 'track' ? 'Track' : info.sub === 'steps' ? 'Steps' : 'Path';
      showTip(`<b>${esc(info.name || 'Unnamed path')}</b> <span class="muted">· ${kind} · click to open</span>`, e.point);
    }
  };
  map.on('mouseout', leave);

  map.on('click', (e) => {
    const hit = hitAt(e.point, true);
    if (!hit) return;
    if (hit.kind === 'route') fly.seek(nearestDistance(selected, e.lngLat)); // sets the flythrough start point
    else if (hit.kind === 'hike') select(hit.t.id);
    else {
      leave();
      openPath(hit.info, { returnTo: tools?.active === 'trails' ? 'trails' : null });
    }
  });
}

/* ── Layers panel ─────────────────────────────────── */
function segmented(container, options, current, onPick) {
  for (const [key, label] of options) {
    const b = el('button', key === current ? 'active' : '', label);
    b.addEventListener('click', () => {
      container.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      onPick(key);
    });
    container.appendChild(b);
  }
}

function bindLayerPanel() {
  segmented($('#basemap-seg'), Object.entries(BASEMAPS).map(([k, b]) => [k, b.label]), settings.basemap, (key) => {
    settings.basemap = key;
    setBasemap(map, key);
    setLayerVisible(map, 'hillshade', hillshadeOn(settings));
    saveSettings();
  });
  segmented($('#routecolor-seg'), [['solid', 'Solid'], ['elevation', 'Elevation'], ['grade', 'Steepness']], settings.routeColor, (key) => {
    settings.routeColor = key;
    saveSettings();
    applyRouteGradient(fly.d > 0 ? fly.d / fly.total : null);
    renderRouteLegend();
  });
  renderRouteLegend();

  const chk = (id, key, apply) => {
    const c = $(id);
    c.checked = !!settings[key];
    c.addEventListener('change', () => { settings[key] = c.checked; apply(c.checked); saveSettings(); });
  };
  chk('#chk-hillshade', 'hillshade', () => setLayerVisible(map, 'hillshade', hillshadeOn(settings)));
  chk('#chk-trails', 'trails', (on) => setLayerVisible(map, 'trails', on));
  chk('#chk-osm', 'osmTrails', (on) => OSM_TRAIL_LAYERS.forEach((id) => setLayerVisible(map, id, on)));
  chk('#chk-all', 'showAll', () => updateMapTracks());

  const rng = $('#rng-exag'), out = $('#out-exag');
  rng.value = settings.exaggeration;
  out.textContent = `${Number(settings.exaggeration).toFixed(1)}×`;
  let exagFrame = 0;
  rng.addEventListener('input', () => {
    settings.exaggeration = parseFloat(rng.value);
    out.textContent = `${settings.exaggeration.toFixed(1)}×`;
    // changing it rebuilds the 3D terrain: once per frame is enough while the slider is dragged
    cancelAnimationFrame(exagFrame);
    exagFrame = requestAnimationFrame(() => { setExaggeration(map, settings.exaggeration); saveSettings(); });
  });

  const panel = $('#layers');
  panel.classList.toggle('collapsed', !settings.layersOpen || isMobile());
  $('#btn-layers').addEventListener('click', () => {
    const open = panel.classList.contains('collapsed');
    panel.classList.toggle('collapsed', !open);
    if (layersBeforeFly != null) layersBeforeFly = open; // toggled mid-flight: remember for restore
    settings.layersOpen = open;
    saveSettings();
  });

  $('#grade-legend').innerHTML = GRADE_CLASSES.map((c) => `<span><i style="background:${c.color}"></i>${c.label}</span>`).join('');
}

/* ── UI bindings ──────────────────────────────────── */
function bindUI() {
  bindList();
  $('#btn-add').addEventListener('click', () => $('#file-input').click());
  $('#file-input').addEventListener('change', (e) => { importFiles(e.target.files); e.target.value = ''; });
  $('#btn-restore').addEventListener('click', () => $('#restore-input').click());
  $('#restore-input').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try { await restoreBackup(await f.text(), f.name); } catch (err) { console.error(err); toast(`Couldn't restore ${f.name} (${err.message || err})`, true); }
  });
  $('#btn-backup').addEventListener('click', async () => {
    const hikes = libraryTracks();
    if (!hikes.length) return toast('Nothing to back up yet');
    const busy = progressToast('Preparing the backup…');
    try {
      const [photos, files] = await Promise.all([store.getAllPhotos().catch(() => []), store.getAllFiles().catch(() => new Map())]);
      const blob = await makeBackup(hikes, photos, files);
      downloadFile(`hike3d-backup-${todayIso()}.json`, blob);
      toast(`Backup downloaded · ${hikes.length} hikes${photos.length ? `, ${photos.length} photos` : ''} · ${(blob.size / 1e6).toFixed(1)} MB`);
    } catch (e) {
      console.error(e);
      toast(`Backup failed: ${e.message || e}`, true);
    } finally {
      busy.done();
    }
  });
  $('#btn-stats').addEventListener('click', () => {
    if (tools?.active) tools.close(); // a tool left running without its panel can't be reached any more
    if (selected) deselect();
    showView(view === 'stats' ? 'library' : 'stats');
  });
  $('#btn-stats-back').addEventListener('click', () => showView('library'));

  $('#search').addEventListener('input', () => { renderList(); updateMapTracks(); });
  $('#sel-sort').value = settings.sort;
  $('#sel-sort').addEventListener('change', (e) => { settings.sort = e.target.value; saveSettings(); renderList(); });
  for (const chip of $$('#status-chips .chip')) {
    chip.addEventListener('click', () => { settings.statusFilter = chip.dataset.status; saveSettings(); renderList(); updateMapTracks(); });
  }

  $('#btn-back').addEventListener('click', () => {
    const backTo = selected?.returnTo;
    deselect();
    if (backTo === 'trails') { tools?.open('trails'); return; }
    const { shown } = filteredTracks();
    if (shown.length) fitTracks(shown, 1600);
  });
  // Close a hike and stay on the map exactly as it is: no zooming out, no library list (the sidebar hides; it
  // reopens on the library). The flythrough bar has the same button, for when the sidebar is hidden.
  $('#btn-close-hike').addEventListener('click', () => {
    deselect();
    setSidebar(false);
  });
  $('#btn-sidebar').addEventListener('click', () => setSidebar($('#app').classList.contains('sidebar-collapsed')));
  $('#btn-hide-sidebar').addEventListener('click', () => setSidebar(false));

  // Hike page: status, date, tags, edit, elevation source
  for (const b of $$('#status-seg button')) b.addEventListener('click', () => selected && setStatus(selected.id, b.dataset.status));
  $('#inp-completed').addEventListener('change', (e) => {
    if (selected && e.target.value) updateTrack(selected, { completedOn: e.target.value });
  });
  $('#d-tags').addEventListener('click', (e) => {
    const tag = e.target.closest('[data-tag]')?.dataset.tag;
    if (!tag) return;
    $('#search').value = tag;
    settings.statusFilter = 'all';
    settings.listFilter = ''; // every hike with this tag, whatever list was open
    saveSettings();
    deselect();
    refreshLibrary();
  });
  $('#d-elev-src').addEventListener('click', (e) => {
    const b = e.target.closest('[data-ele]');
    if (b) setElevationSource(b.dataset.ele, b);
  });
  $('#btn-save-preview').addEventListener('click', savePreview);
  $('#btn-sync').addEventListener('click', openSyncDialog);
  $('#btn-sync-send').addEventListener('click', async () => {
    const email = $('#sync-email').value.trim();
    if (!/^\S+@\S+\.\S+$/.test(email)) return toast('Enter your email address', true);
    if (!syncRemote) return toast('The sync service isn’t reachable right now — check your connection and try again', true);
    const btn = $('#btn-sync-send');
    btn.disabled = true;
    try {
      await syncRemote.signIn(email, appBase());
      $('#sync-code-row').hidden = false;
      $('#sync-code').focus();
      toast('Sign-in email sent');
    } catch (e) {
      toast(`Couldn\u2019t send the email: ${e.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });
  $('#btn-sync-verify').addEventListener('click', async () => {
    if (!syncRemote) return toast('The sync service isn’t reachable right now — check your connection and try again', true);
    try {
      await syncRemote.verifyCode($('#sync-email').value.trim(), $('#sync-code').value.trim());
      toast('Signed in \u2014 syncing your hikes');
    } catch (e) {
      toast(`That code didn\u2019t work: ${e.message}`, true);
    }
  });
  const enterClicks = (input, button) => $(input).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $(button).click(); } });
  enterClicks('#sync-email', '#btn-sync-send');
  enterClicks('#sync-code', '#btn-sync-verify');
  $('#btn-sync-now').addEventListener('click', () => sync?.syncNow());
  $('#btn-sync-out').addEventListener('click', async () => {
    try {
      await syncRemote?.signOut();
    } catch (e) {
      return toast(`Couldn\u2019t sign out: ${e.message || e}`, true);
    }
    await sync?.handleUser(null, { signedOut: true });
    toast('Signed out \u2014 your hikes stay on this device');
    renderSync({ state: 'signed-out', user: null });
  });
  $('#btn-share').addEventListener('click', openShare);
  $('#share-fly').addEventListener('change', refreshShareLink);
  $('#btn-share-copy').addEventListener('click', () => copyText($('#share-url').value, 'Link copied'));
  $('#btn-embed-copy').addEventListener('click', () => copyText($('#share-embed').value, 'Embed code copied'));
  $('#btn-share-native').addEventListener('click', () => {
    navigator.share({ title: `${shareFor?.title} — Hike3D`, text: shareFor?.title, url: $('#share-url').value }).catch(() => {});
  });
  $('#btn-edit').addEventListener('click', () => ($('#edit-form').hidden ? openEditForm() : closeEditForm()));
  $('#btn-edit-cancel').addEventListener('click', closeEditForm);
  $('#edit-form').addEventListener('submit', submitEditForm);

  $('#btn-fly').addEventListener('click', () => {
    if (isMobile()) $('#app').classList.add('sidebar-collapsed');
    fly.play();
  });
  $('#btn-play').addEventListener('click', () => fly.toggle());
  $('#btn-restart').addEventListener('click', () => { fly.seek(0); if (!fly.playing) fly.play(); });
  $('#sel-speed').addEventListener('change', (e) => fly.setSpeed(parseFloat(e.target.value)));
  // Leaving the follow camera keeps the view where it is (the zoom-out to the whole route is only for when
  // the flythrough plays to the end).
  $('#btn-exit-fly').addEventListener('click', () => fly.stop(false));
  $('#btn-close-bar').addEventListener('click', () => { deselect(); setSidebar(false); }); // like ✕ on the hike page
  $('#btn-zoom').addEventListener('click', () => { fly.stop(false); selected && zoomToTrack(selected); });

  $('#btn-download').addEventListener('click', async () => {
    const t = selected;
    if (!t) return;
    // only a real file name has an extension to strip ("St. Mary's Loop" must not become "St")
    const name = (t.fileName ? t.fileName.replace(/\.[^.]+$/, '') : t.title).replace(/[\\/:*?"<>|]/g, '_');
    // Keep the original file when it's GPX and elevation wasn't swapped; otherwise export what's shown.
    const original = t.hasGpx && t.eleSource !== 'dem' ? await store.getFile(t.id).catch(() => null) : null;
    downloadFile(`${name}.gpx`, original || toGPX(t), 'application/gpx+xml');
  });
  $('#btn-delete').addEventListener('click', async () => {
    if (!selected) return;
    if (!confirm(`Delete "${selected.title}" from your library?\n\nTip: use Backup first if you might want it back.`)) return;
    const id = selected.id;
    deselect();
    tracks.delete(id);
    await store.deleteTrack(id).catch((e) => console.error(e));
    refreshLibrary();
    toast('Hike deleted');
  });

  // Drag & drop anywhere
  let depth = 0;
  const overlay = $('#drop-overlay');
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; overlay.hidden = false; });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) overlay.hidden = true; });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    overlay.hidden = true;
    importFiles(e.dataTransfer.files);
  });

  // Keyboard
  window.addEventListener('keydown', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest('input, select, textarea, [contenteditable]')) return; // typing
    if (document.querySelector('dialog[open]') || recState?.rendering) return;
    if (tools?.active) {
      if (e.key === 'Escape') tools.close();
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); tools.undo(); }
      return;
    }
    if (!selected) return;
    if (e.code === 'Space') {
      if (target?.closest('button, a, .trk')) return; // Space belongs to the focused button or list row
      e.preventDefault();
      fly.toggle();
    }
    else if (e.key === 'Escape' && fly.active) fly.stop(false);
    else if (fly.active && e.key === 'ArrowRight') fly.seek(fly.d + fly.total * 0.02);
    else if (fly.active && e.key === 'ArrowLeft') fly.seek(fly.d - fly.total * 0.02);
  });
}

/* ── Toasts ───────────────────────────────────────── */
function toast(msg, isError = false) {
  const t = el('div', `toast${isError ? ' error' : ''}`);
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), isError ? 6000 : 3200);
}

/** A toast that stays until done() — for work that takes a while. */
function progressToast(msg) {
  const t = el('div', 'toast progress');
  t.textContent = msg;
  $('#toasts').appendChild(t);
  return { update: (m) => { t.textContent = m; }, done: () => t.remove() };
}

/* ── Boot ─────────────────────────────────────────── */
async function init() {
  if (readHash().embed) enterEmbedMode();
  bindUI();
  bindLayerPanel();
  bindFlyControls();
  bindLists();
  if (embedMode) $('#layers').classList.add('collapsed'); // after bindLayerPanel, which restores the saved state
  onFlyState({ playing: false, active: false });
  if (!embedMode) showCachedList(); // instantly, from last time
  // The library list doesn't need the map: show it as soon as storage answers, the map catches up.
  performance.mark('h3d:init');
  const records = await recordsLoading;
  performance.mark('h3d:records');
  for (const rec of records) {
    try { const t = buildTrack(rec); tracks.set(t.id, t); } catch (e) { console.warn('Skipping broken record', rec?.name, e); }
  }
  refreshLibrary();
  performance.mark('h3d:library'); // the real list is on screen
  if (pendingOpen && tracks.has(pendingOpen) && location.hash.length <= 1) select(pendingOpen);
  pendingOpen = null;
  // Sync, offline support and the rest don't need the map either. Starting them now means a tab opened in the
  // background (where the map can't draw, so it never finishes loading until you look at it) still syncs.
  startServices();
  await mapLoaded;
  performance.mark('h3d:map');
  updateMapTracks();
  if (selected) { setSelectedData(map, selected); applyRouteGradient(null); } // a hike opened before the map was ready
  bindMapEvents();
  tools = initTools({
    map, fly, profile, settings, saveSettings, toast, segmented, downloadFile, addTrack, isMobile, previewTrack, openPath,
    showView: (name) => showView(name),
    leaveSelection: () => { if (selected) deselect(); if (view === 'stats') showView('library'); },
    setTrailsOverlay: (on) => { const c = $('#chk-trails'); if (c.checked !== on) c.click(); },
  });
  const linked = location.hash.length > 1 && (await openFromLink());
  // Start where you left off; only the very first visit flies in from the globe to show every hike.
  if (!linked && !selected && !hadSavedView) {
    const { shown } = filteredTracks();
    if (shown.length && !embedMode) fitTracks(shown, 3000);
  }
  rememberView();
  watchBasemap();
  foldCreditsOnPhones();
  window.addEventListener('hashchange', () => { if (!ignoreHashChange) openFromLink(); });
}

/**
 * On a phone the map credits cover a good part of the map, and MapLibre opens them again every time they change
 * (switching to 3D adds the terrain credit, a new layer adds its own). Show them, then fold them to their ⓘ
 * button after a few seconds — unless you opened them yourself. (A tap on ⓘ shows them any time.)
 */
function foldCreditsOnPhones() {
  const box = map.getContainer().querySelector('.maplibregl-ctrl-attrib'); // (it turns "compact" once credits arrive)
  if (!box) return;
  let timer = 0, byUser = false;
  box.addEventListener('click', (e) => { if (e.target.closest('.maplibregl-ctrl-attrib-button')) byUser = !box.classList.contains('maplibregl-compact-show'); }, true);
  const check = () => {
    clearTimeout(timer);
    if (!box.classList.contains('maplibregl-compact-show') || !box.classList.contains('maplibregl-compact') || byUser || map.getContainer().clientWidth > 640) return;
    timer = setTimeout(() => { if (!byUser) { box.classList.remove('maplibregl-compact-show'); box.removeAttribute('open'); } }, 5000);
  };
  new MutationObserver(check).observe(box, { attributes: true, attributeFilter: ['class'] });
  check();
}

/**
 * The basemap servers are free community services and are sometimes down. If the chosen one gives nothing but
 * errors, show another one for this visit (the saved choice is kept, so it is tried again next time) and say so.
 */
function watchBasemap() {
  const seen = {}; // source id → { ok, failed }
  const count = (id) => (seen[id] ||= { ok: 0, failed: 0 });
  let fellBack = false;
  map.on('data', (e) => { if (e.tile && e.sourceId?.startsWith('bm-') && e.tile.state === 'loaded') count(e.sourceId).ok++; });
  map.on('error', (e) => {
    const id = e.sourceId;
    if (!id) { console.error(e.error || e); return; } // not a tile: keep it visible in the console
    if (!id.startsWith('bm-')) return;
    const c = count(id);
    c.failed++;
    const key = id.slice(3);
    if (key === settings.basemap && !c.ok && c.failed >= 6) fallBack(key);
  });
  const fallBack = (key) => {
    if (fellBack || key !== settings.basemap || navigator.onLine === false) return;
    const other = key === 'streets' ? 'satellite' : 'streets';
    fellBack = true;
    setBasemap(map, other);
    setLayerVisible(map, 'hillshade', hillshadeOn({ ...settings, basemap: other }));
    $$('#basemap-seg button').forEach((b, i) => b.classList.toggle('active', Object.keys(BASEMAPS)[i] === other));
    toast(`The ${BASEMAPS[key].label} map server isn’t answering right now — showing ${BASEMAPS[other].label} instead. Switch back any time under Map layers.`, true);
  };
  // Ask the chosen basemap's server for one tiny tile straight away. If it can't be reached at all, switch now
  // rather than after the ~20 s a browser takes to give up on each tile. (A slow but living server passes.)
  (async () => {
    const key = settings.basemap;
    const url = `${BASEMAPS[key].tiles[0].replace('{z}', '0').replace('{x}', '0').replace('{y}', '0')}?probe=${Date.now()}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    let reachable = true;
    try {
      const res = await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal });
      reachable = res.type === 'opaque' || res.ok;
    } catch {
      reachable = false;
    } finally {
      clearTimeout(timer);
    }
    if (!reachable && !count(`bm-${key}`).ok) fallBack(key);
  })();
}

/** Everything that runs alongside the app and doesn't depend on the map. */
function startServices() {
  initSync();
  // Another tab of the app (or the installed app) changed the library: pick it up here too.
  let otherTab = 0;
  store.onOtherTabChange(() => { clearTimeout(otherTab); otherTab = setTimeout(reloadFromStore, 400); });
  if (!embedMode) store.isPersistent().then((ok) => { if (!ok) toast('Browser storage unavailable — hikes will not be saved between visits', true); });

  // Installable app + offline support
  if (!embedMode && 'serviceWorker' in navigator && (window.isSecureContext || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service worker not registered', e));
  }
  window.addEventListener('offline', () => toast('You’re offline — areas you’ve viewed before still show; search, routing and trails need a connection'));
  window.addEventListener('online', () => toast('Back online'));
  // Installed app opened with a GPX/KML file (file_handlers in the manifest)
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (params) => {
      if (!params.files?.length) return;
      importFiles(await Promise.all(params.files.map((h) => h.getFile())));
    });
  }

  // Dev/test hook: window.hike3d.importUrls(['GPX/a.gpx', ...])
  window.hike3d = {
    map, fly, tracks, select, setStatus, importFiles, restoreBackup, addPhotos, startRecording, finishRecording,
    setListFilter, createList, addToList,
    get selected() { return selected; }, get photos() { return selPhotos; }, get recorder() { return recorder; }, get tools() { return tools; },
    buildShareLink, openFromLink, get sync() { return sync; },
    async importUrls(urls) {
      const files = await Promise.all(urls.map(async (u) => new File([await (await fetch(u)).text()], decodeURIComponent(u.split('/').pop()))));
      await importFiles(files);
    },
  };
}

// MapLibre cancels tile downloads it no longer needs; those cancellations surface as unhandled "AbortError"
// rejections. They're expected — keep them out of the console so real errors stand out.
window.addEventListener('unhandledrejection', (e) => { if (e.reason?.name === 'AbortError') e.preventDefault(); });

init();
