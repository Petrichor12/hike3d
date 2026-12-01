// Map tools: place search, route planner, marked-trail discovery and GPS recording.
// Talks to the rest of the app through a small context object (see initTools in main.js).
/* global maplibregl */
import { bindPlaceSearch } from './search.js';
import { RoutePlanner, PLAN_MODES } from './planner.js';
import { listTrails, trailDetails, trailCoords, describeTrail, symbolUrl, osmUrl, wmtUrl, GROUP_LABELS } from './trails.js';
import { HikeRecorder } from './gps.js';
import { cumulativeDistances, computeStats, resample, bounds, fmtDist, fmtEle, fmtDuration } from './geo.js';
import { toGPX } from './gpx.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c]);
const EMPTY = { type: 'FeatureCollection', features: [] };
const today = () => new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

export function initTools(ctx) {
  const { map, fly, profile, toast } = ctx;
  let tool = null; // 'plan' | 'trails' | null
  const tools = {
    get active() { return tool; },
    open, close,
    undo: () => tool === 'plan' && planner.undo(),
  };

  /* ── Extra map layers ─────────────────────────── */
  map.addSource('trail-sel', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'trail-sel-casing', type: 'line', source: 'trail-sel', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#fff', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 5, 15, 9] } });
  map.addLayer({ id: 'trail-sel-line', type: 'line', source: 'trail-sel', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#9085e9', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 3, 15, 5.5] } });
  map.addSource('live', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'live-line', type: 'line', source: 'live', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#e5484d', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 3, 15, 5], 'line-opacity': 0.95 } });

  const geolocate = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true, showAccuracyCircle: true });
  map.addControl(geolocate, 'bottom-right');

  /* ── Place search ─────────────────────────────── */
  let searchPin = null;
  bindPlaceSearch({
    input: $('#place-input'),
    list: $('#place-results'),
    getBias: () => { const c = map.getCenter(); return map.getZoom() > 5 ? [c.lng, c.lat] : null; },
    onPick: (r) => {
      if (fly.active) fly.stop(false);
      searchPin?.remove();
      const pin = document.createElement('div');
      pin.className = 'mk-wpt';
      pin.title = r.name;
      searchPin = new maplibregl.Marker({ element: pin }).setLngLat(r.center).addTo(map);
      if (r.extent) {
        const [w, n, e, s] = r.extent;
        const cam = map.cameraForBounds([[w, s], [e, n]], { padding: 60 });
        if (cam) { map.flyTo({ ...cam, zoom: Math.min(cam.zoom, 15), pitch: 40, duration: 2200, essential: true }); return; }
      }
      const z = { peak: 14, volcano: 13.5, saddle: 14.5, viewpoint: 15, city: 11.5, town: 12.5, village: 14, hamlet: 14.5 }[r.osmValue] || 13;
      map.flyTo({ center: r.center, zoom: z, pitch: 45, duration: 2200, essential: true });
    },
  });

  /* ── Tool switching ───────────────────────────── */
  function open(name) {
    if (tool === name) return close();
    if (tool) close();
    ctx.leaveSelection();
    tool = name;
    $(`#tool-${name}`).classList.add('active');
    ctx.showView(name);
    if (ctx.isMobile()) document.getElementById('app').classList.add('sidebar-collapsed');
    if (name === 'plan') startPlanner();
    if (name === 'trails') startTrails();
  }

  function close() {
    if (!tool) return;
    if (tool === 'plan') stopPlanner();
    if (tool === 'trails') stopTrails();
    $(`#tool-${tool}`).classList.remove('active');
    tool = null;
    ctx.showView('library');
  }

  $('#tool-plan').addEventListener('click', () => open('plan'));
  $('#tool-trails').addEventListener('click', () => open('trails'));
  document.querySelectorAll('[data-close-tool]').forEach((b) => b.addEventListener('click', close));

  /* ── Route planner ────────────────────────────── */
  const planner = new RoutePlanner(map, {
    onChange: () => renderPlan(),
    onMessage: (m) => m && toast(m),
  });
  ctx.segmented($('#plan-mode-seg'), Object.entries(PLAN_MODES).map(([k, m]) => [k, m.label]), ctx.settings.planMode || 'trails', (k) => {
    ctx.settings.planMode = k;
    ctx.saveSettings();
    planner.setMode(k);
  });
  planner.setMode(ctx.settings.planMode || 'trails');

  let planRs = null;
  function startPlanner() {
    planner.start();
    $('#plan-form').elements.title.value = '';
    $('#plan-form').elements.region.value = '';
    renderPlan();
  }
  function stopPlanner() {
    planner.stop();
    planRs = null;
    fly.unload();
    profile.setData(null);
    $('#bottom').hidden = true;
    $('#bottom').classList.remove('plan-mode');
  }

  function planPoints() {
    return planner.coords().map((c) => [c[0], c[1], c[2] ?? null, null]);
  }

  function renderPlan() {
    const pts = planPoints();
    const busy = planner.busy;
    const statsBox = $('#plan-stats');
    if (pts.length < 2) {
      statsBox.innerHTML = '<div class="stat"><div class="k">Distance</div><div class="v">0<small>km</small></div></div><div class="stat"><div class="k">Points</div><div class="v">' + planner.points.length + '</div></div>';
      $('#bottom').hidden = true;
      planRs = null;
      return;
    }
    const dist = cumulativeDistances(pts);
    const s = computeStats(pts, dist);
    const cell = (k, v) => { const [n, u] = String(v).split(' '); return `<div class="stat${busy ? ' busy' : ''}"><div class="k">${k}</div><div class="v">${esc(n)}${u ? `<small>${esc(u)}</small>` : ''}</div></div>`; };
    statsBox.innerHTML = [
      cell('Distance', fmtDist(s.distance)),
      `<div class="stat${busy ? ' busy' : ''}"><div class="k">Est. hiking time</div><div class="v">${fmtDuration(s.estTime)}</div></div>`,
      cell('Elevation gain', fmtEle(s.gain)),
      cell('Elevation loss', fmtEle(s.loss)),
    ].join('');
    planRs = resample(pts, dist);
    $('#bottom').hidden = false;
    $('#bottom').classList.add('plan-mode');
    profile.setData(planRs);
    fly.load(planRs);
  }

  $('#btn-plan-undo').addEventListener('click', () => planner.undo());
  $('#btn-plan-reverse').addEventListener('click', () => planner.reverse());
  $('#btn-plan-loop').addEventListener('click', () => planner.closeLoop());
  $('#btn-plan-clear').addEventListener('click', () => { if (!planner.points.length || confirm('Clear this route?')) planner.clear(); });
  $('#btn-plan-gpx').addEventListener('click', () => {
    const pts = planPoints();
    if (pts.length < 2) return toast('Add at least two points first');
    const title = $('#plan-form').elements.title.value.trim() || `New route ${today()}`;
    ctx.downloadFile(`${title.replace(/[\\/:*?"<>|]/g, '_')}.gpx`, toGPX({ title, points: pts, waypoints: [] }), 'application/gpx+xml');
  });
  $('#plan-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (planner.busy) return toast('Still routing — try again in a moment');
    const pts = planPoints();
    if (pts.length < 2) return toast('Add at least two points first');
    const f = e.target.elements;
    const title = f.title.value.trim() || `New route ${today()}`;
    const rec = { name: title, title, region: f.region.value.trim(), desc: 'Planned in Hike3D', format: 'planned', points: pts, waypoints: [] };
    close();
    await ctx.addTrack(rec);
    toast(`Saved “${title}” as a planned hike`);
  });

  /* ── Marked trails ────────────────────────────── */
  let trailsCtrl = null, trailsTimer = 0, trailsOverlayWas = null, trailResults = [], shownTrail = null;
  const onMoveEnd = () => { clearTimeout(trailsTimer); trailsTimer = setTimeout(refreshTrails, 600); };
  const onTrailClick = (e) => findTrailsAt(e.point);

  function startTrails() {
    trailsOverlayWas = ctx.settings.trails;
    if (!ctx.settings.trails) ctx.setTrailsOverlay(true);
    map.on('moveend', onMoveEnd);
    map.on('click', onTrailClick);
    $('#trail-detail').hidden = true;
    refreshTrails();
  }
  function stopTrails() {
    map.off('moveend', onMoveEnd);
    map.off('click', onTrailClick);
    trailsCtrl?.abort();
    clearTimeout(trailsTimer);
    if (trailsOverlayWas === false) ctx.setTrailsOverlay(false);
    map.getSource('trail-sel').setData(EMPTY);
    shownTrail = null;
  }

  const trailItem = (r) => {
    const sym = r.symbol_id ? `<img class="trail-sym" src="${symbolUrl(r.symbol_id)}" alt="" loading="lazy" />` : '<span class="trail-sym none"></span>';
    const meta = [GROUP_LABELS[r.group], r.ref, (r.itinerary || []).slice(0, 2).join(' → '), r.local_name && r.local_name !== r.name ? r.local_name : ''].filter(Boolean).join(' · ');
    return `<li class="trail-item${shownTrail?.id === r.id ? ' active' : ''}" data-id="${r.id}">${sym}<div><div class="t-name">${esc(r.name || r.ref || `Route ${r.id}`)}</div><div class="t-meta">${esc(meta)}</div></div></li>`;
  };

  async function refreshTrails() {
    if (tool !== 'trails') return;
    const status = $('#trails-status');
    if (map.getZoom() < 8.5) {
      status.textContent = 'Zoom in closer to list the marked trails in view.';
      $('#trail-list').innerHTML = '';
      return;
    }
    trailsCtrl?.abort();
    trailsCtrl = new AbortController();
    status.textContent = 'Looking for trails…';
    const b = map.getBounds();
    try {
      trailResults = await listTrails([[b.getWest(), b.getSouth()], [b.getEast(), b.getNorth()]], { limit: 50, signal: trailsCtrl.signal });
      const order = { LOC: 0, REG: 1, NAT: 2, INT: 3 };
      trailResults.sort((a, b2) => (order[a.group] ?? 4) - (order[b2.group] ?? 4) || String(a.name).localeCompare(String(b2.name)));
      status.textContent = trailResults.length
        ? `${trailResults.length}${trailResults.length >= 50 ? '+' : ''} marked trail${trailResults.length === 1 ? '' : 's'} in view. Click one on the map or below.`
        : 'No marked trails mapped in this area. Try zooming out, or plan your own route.';
      $('#trail-list').innerHTML = trailResults.map(trailItem).join('');
    } catch (e) {
      if (e.name === 'AbortError') return;
      status.textContent = 'Trail data is unavailable right now (offline or service busy).';
    }
  }

  async function findTrailsAt(point) {
    const pad = 10;
    const sw = map.unproject([point.x - pad, point.y + pad]), ne = map.unproject([point.x + pad, point.y - pad]);
    try {
      const hits = await listTrails([[sw.lng, sw.lat], [ne.lng, ne.lat]], { limit: 5 });
      if (hits.length) showTrail(hits[0].id);
      else toast('No marked trail right there');
    } catch { toast('Trail data is unavailable right now', true); }
  }

  $('#trail-list').addEventListener('click', (e) => {
    const li = e.target.closest('[data-id]');
    if (li) showTrail(+li.dataset.id);
  });

  async function showTrail(id) {
    const box = $('#trail-detail');
    box.hidden = false;
    box.innerHTML = '<p class="hint-text">Loading trail…</p>';
    let details;
    try { details = await trailDetails(id); } catch { box.innerHTML = '<p class="hint-text">Couldn’t load this trail.</p>'; return; }
    if (tool !== 'trails') return;
    const info = describeTrail(details);
    const coords = trailCoords(details);
    shownTrail = { id, info, coords };
    document.querySelectorAll('.trail-item').forEach((n) => n.classList.toggle('active', +n.dataset.id === id));
    map.getSource('trail-sel').setData(coords.length ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } } : EMPTY);
    if (coords.length) {
      const cam = map.cameraForBounds(bounds(coords), { padding: { top: 80, bottom: 60, left: 60, right: 60 } });
      if (cam) map.flyTo({ ...cam, zoom: Math.min(cam.zoom - 0.3, 15.5), pitch: 45, duration: 1800, essential: true });
    }
    const tooLong = (info.length || 0) > 400000;
    box.innerHTML = `
      <h3>${info.symbolId ? `<img class="trail-sym" src="${symbolUrl(info.symbolId)}" alt="" />` : ''}${esc(info.name)}</h3>
      <div class="sub">${esc([info.group && `${info.group} trail`, info.ref, info.length ? fmtDist(info.length) : '', info.difficulty, info.roundtrip ? 'round trip' : ''].filter(Boolean).join(' · '))}</div>
      ${info.localName ? `<p>${esc(info.localName)}</p>` : ''}
      ${info.from || info.to ? `<p>${esc([info.from, info.to].filter(Boolean).join(' → '))}</p>` : ''}
      ${info.description ? `<p class="muted">${esc(info.description)}</p>` : ''}
      ${info.operator ? `<p class="muted">Maintained by ${esc(info.operator)}</p>` : ''}
      <div class="links">
        <a href="${osmUrl(id)}" target="_blank" rel="noopener">OpenStreetMap</a>
        <a href="${wmtUrl(id)}" target="_blank" rel="noopener">Waymarked Trails</a>
        ${info.website ? `<a href="${esc(info.website)}" target="_blank" rel="noopener">Website</a>` : ''}
      </div>
      <button class="btn btn-primary btn-block" id="btn-trail-save" ${tooLong || coords.length < 2 ? 'disabled' : ''}>Save as planned hike</button>
      ${tooLong ? '<p class="hint-text" style="margin-top:8px">This is a long-distance route — too long to save as one hike. Plan a section with the route planner instead.</p>' : ''}`;
    $('#btn-trail-save')?.addEventListener('click', saveShownTrail);
  }

  async function saveShownTrail() {
    if (!shownTrail) return;
    const btn = $('#btn-trail-save');
    btn.disabled = true;
    btn.textContent = 'Getting elevation…';
    const { info, coords, id } = shownTrail;
    // No elevation in OSM geometry: addTrack fills it from the terrain model.
    const rec = {
      name: info.name, title: info.name, region: '', format: 'osm',
      desc: [info.localName, info.description, `OpenStreetMap route ${id}`].filter(Boolean).join(' · '),
      points: coords.map((c) => [c[0], c[1], null, null]), waypoints: [],
    };
    await ctx.addTrack(rec);
    close();
    toast(`Saved “${info.name}” as a planned hike`);
  }

  /* ── GPS recording ────────────────────────────── */
  let gpsTimer = 0;
  const gps = new HikeRecorder({ onUpdate: renderGps, onError: (m) => { $('#gps-status').textContent = m; } });
  const bar = $('#gps-bar');

  function renderGps() {
    const st = gps.state;
    bar.hidden = st === 'idle';
    bar.classList.toggle('recording', st === 'recording');
    bar.classList.toggle('paused', st === 'paused');
    $('#tool-record').classList.toggle('active', st !== 'idle');
    const s = Math.floor(gps.elapsedMs / 1000);
    $('#gps-time').textContent = `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    $('#gps-dist').textContent = `${(gps.distance / 1000).toFixed(2)} km`;
    const fix = gps.lastFix;
    $('#gps-alt').textContent = fix?.altitude != null ? fmtEle(fix.altitude) : '';
    if (st === 'recording') {
      $('#gps-status').textContent = !fix ? 'Waiting for GPS…' : fix.accuracy > 40 ? `Weak GPS (±${Math.round(fix.accuracy)} m)` : `±${Math.round(fix.accuracy)} m`;
    } else if (st === 'paused') {
      $('#gps-status').textContent = gps.points.length ? 'Paused' : 'Paused · no points yet';
    }
    $('#btn-gps-pause').textContent = st === 'recording' ? 'Pause' : 'Resume';
    map.getSource('live')?.setData(gps.points.length > 1 ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: gps.points.map((p) => [p[0], p[1]]) } } : EMPTY);
    clearInterval(gpsTimer);
    if (st === 'recording') gpsTimer = setInterval(renderGps, 1000);
  }

  $('#tool-record').addEventListener('click', () => {
    if (gps.state !== 'idle') { bar.animate([{ transform: 'translateX(-50%) scale(1.06)' }, { transform: 'translateX(-50%) scale(1)' }], 250); return; }
    if (!window.isSecureContext) return toast('GPS needs the site to be served over https', true);
    if (gps.start()) {
      toast('Recording started — keep this page open; the screen stays on while recording');
      try { geolocate.trigger(); } catch { /* control not ready */ }
    }
  });
  $('#btn-gps-pause').addEventListener('click', () => (gps.state === 'recording' ? gps.pause() : gps.start()));
  $('#btn-gps-discard').addEventListener('click', () => {
    if (gps.points.length > 1 && !confirm('Throw away this recording?')) return;
    gps.discard();
    toast('Recording discarded');
  });
  $('#btn-gps-finish').addEventListener('click', async () => {
    const pts = gps.finish();
    if (pts.length < 2) return toast('Not enough GPS points to save a hike', true);
    const when = new Date(pts[0][3]);
    const title = `Recorded hike ${when.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`;
    if (tool) close();
    await ctx.addTrack({ name: title, title, region: '', desc: 'Recorded with Hike3D', format: 'recorded', points: pts, waypoints: [] });
    toast(`Saved “${title}” — ${fmtDist(cumulativeDistances(pts).at(-1))}`);
  });

  const saved = HikeRecorder.saved();
  if (saved && saved.points.length) {
    gps.restore(saved);
    $('#gps-status').textContent = `Unfinished recording from ${new Date(saved.startedAt || saved.points[0][3]).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
  }

  tools.gps = gps;
  tools.planner = planner;
  return tools;
}
