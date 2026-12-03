// Map tools: place search, route planner, marked-trail discovery and GPS recording.
// Talks to the rest of the app through a small context object (see initTools in main.js).
/* global maplibregl */
import { bindPlaceSearch } from './search.js';
import { RoutePlanner, PLAN_MODES } from './planner.js';
import { listTrails, trailDetails, trailCoords, describeTrail, symbolUrl, osmUrl, wmtUrl, GROUP_LABELS } from './trails.js';
import { namedPathsInView } from './osmtrails.js';
import { HikeRecorder } from './gps.js';
import { cumulativeDistances, computeStats, resample, fmtDist, fmtEle, fmtDuration } from './geo.js';
import { toGPX } from './gpx.js';
import { addDrapedLayer, ROUTE_SOURCE } from './map.js';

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
  // (hidden until there is something to draw: a visible layer keeps its source in MapLibre's per-frame work)
  map.addSource('live', { type: 'geojson', data: EMPTY, ...ROUTE_SOURCE });
  addDrapedLayer(map, { id: 'live-line', type: 'line', source: 'live', layout: { visibility: 'none', 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#e5484d', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 3, 15, 5], 'line-opacity': 0.95 } });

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
  let trailsCtrl = null, trailsTimer = 0, trailsOverlayWas = null, trailResults = [];
  const onMoveEnd = () => { clearTimeout(trailsTimer); trailsTimer = setTimeout(refreshTrails, 600); };
  const onTrailClick = (e) => findTrailsAt(e.point);

  function startTrails() {
    trailsOverlayWas = ctx.settings.trails;
    if (!ctx.settings.trails) ctx.setTrailsOverlay(true);
    map.on('moveend', onMoveEnd);
    map.on('click', onTrailClick);
    refreshTrails();
  }
  function stopTrails() {
    map.off('moveend', onMoveEnd);
    map.off('click', onTrailClick);
    trailsCtrl?.abort();
    clearTimeout(trailsTimer);
    if (trailsOverlayWas === false) ctx.setTrailsOverlay(false);
  }

  const PATH_ICON = '<span class="trail-sym path"><svg viewBox="0 0 24 24"><path d="M3 18c4-1 5-6 9-7s5-6 9-7" stroke-dasharray="3 2.4" /></svg></span>';
  let pathResults = [];

  const routeItem = (r) => {
    const sym = r.symbol_id ? `<img class="trail-sym" src="${symbolUrl(r.symbol_id)}" alt="" loading="lazy" />` : '<span class="trail-sym none"></span>';
    const meta = [GROUP_LABELS[r.group], r.ref, (r.itinerary || []).slice(0, 2).join(' → '), r.local_name && r.local_name !== r.name ? r.local_name : ''].filter(Boolean).join(' · ');
    return `<li class="trail-item" data-kind="route" data-id="${r.id}">${sym}<div><div class="t-name">${esc(r.name || r.ref || `Route ${r.id}`)}</div><div class="t-meta">${esc(meta || 'Waymarked route')}</div></div></li>`;
  };
  const pathItem = (pth, i) => `<li class="trail-item" data-kind="path" data-i="${i}">${PATH_ICON}<div><div class="t-name">${esc(pth.name)}</div><div class="t-meta">${esc(pth.kind)} · ~${fmtDist(pth.length)} mapped in view</div></div></li>`;

  async function refreshTrails() {
    if (tool !== 'trails') return;
    const status = $('#trails-status');
    const z = map.getZoom();
    trailsCtrl?.abort(); // whatever was being fetched is for an older view
    if (z < 8.5) {
      status.textContent = 'Zoom in closer to see the trails here.';
      $('#trail-list').innerHTML = '';
      return;
    }
    trailsCtrl = new AbortController();
    status.textContent = 'Looking for trails…';
    const b = map.getBounds();
    let routesFailed = false;
    try {
      trailResults = await listTrails([[b.getWest(), b.getSouth()], [b.getEast(), b.getNorth()]], { limit: 50, signal: trailsCtrl.signal });
      const order = { LOC: 0, REG: 1, NAT: 2, INT: 3 };
      trailResults.sort((a, b2) => (order[a.group] ?? 4) - (order[b2.group] ?? 4) || String(a.name).localeCompare(String(b2.name)));
    } catch (e) {
      if (e.name === 'AbortError') return;
      trailResults = [];
      routesFailed = true;
    }
    if (tool !== 'trails') return;
    // Named footpaths straight from the map data that's already loaded (needs a closer zoom).
    pathResults = z >= 12.5 && ctx.settings.osmTrails !== false ? namedPathsInView(map).slice(0, 40) : [];
    const parts = [];
    if (trailResults.length) parts.push(`<li class="trail-section">Waymarked routes</li>${trailResults.map(routeItem).join('')}`);
    if (pathResults.length) parts.push(`<li class="trail-section">Named paths in view</li>${pathResults.map(pathItem).join('')}`);
    $('#trail-list').innerHTML = parts.join('');
    const bits = [];
    if (trailResults.length) bits.push(`${trailResults.length}${trailResults.length >= 50 ? '+' : ''} waymarked route${trailResults.length === 1 ? '' : 's'}`);
    if (pathResults.length) bits.push(`${pathResults.length} named path${pathResults.length === 1 ? '' : 's'}`);
    status.textContent = bits.length
      ? `${bits.join(' and ')} here. Tap any path on the map too — unnamed ones work as well.`
      : z < 12.5
        ? `${routesFailed ? 'Route data is unavailable right now. ' : 'No waymarked routes here. '}Zoom in further to list footpaths, or tap a path on the map.`
        : 'No named trails mapped here. Tap any dashed path on the map to open it, or plan your own route.';
  }

  async function findTrailsAt(point) {
    // OSM paths under the click are opened by the app's own path handler.
    if (map.queryRenderedFeatures([[point.x - 9, point.y - 9], [point.x + 9, point.y + 9]], { layers: ['osm-paths'] }).length) return;
    const pad = 10;
    const sw = map.unproject([point.x - pad, point.y + pad]), ne = map.unproject([point.x + pad, point.y - pad]);
    const mine = ++openSeq;
    try {
      const hits = await listTrails([[sw.lng, sw.lat], [ne.lng, ne.lat]], { limit: 5 });
      if (mine !== openSeq || tool !== 'trails') return; // something else was opened meanwhile
      if (hits.length) openRoute(hits[0].id);
    } catch { /* ignore: clicking empty map */ }
  }

  let openSeq = 0; // the latest "open this" request; slower, older answers are dropped

  $('#trail-list').addEventListener('click', (e) => {
    const li = e.target.closest('.trail-item');
    if (!li) return;
    if (li.dataset.kind === 'route') openRoute(+li.dataset.id);
    else {
      openSeq++;
      const pth = pathResults[+li.dataset.i];
      if (pth) ctx.openPath({ name: pth.name, lngLat: pth.at }, { returnTo: 'trails' });
    }
  });

  /** Open a waymarked route as a full hike page (preview until saved). */
  async function openRoute(id) {
    const mine = ++openSeq;
    toast('Loading trail…');
    let details;
    try { details = await trailDetails(id); } catch { if (mine === openSeq) toast('Could not load this trail', true); return; }
    if (mine !== openSeq || tool !== 'trails') return; // the user opened something else, or left the tool
    const info = describeTrail(details);
    if ((info.length || 0) > 400000) { toast(`${info.name} is a long-distance route — too long to open as one hike. Plan a section with the route planner.`, true); return; }
    const coords = trailCoords(details);
    if (coords.length < 2) { toast('This trail has no usable geometry', true); return; }
    const links = [{ label: 'OpenStreetMap', url: osmUrl(id) }, { label: 'Waymarked Trails', url: wmtUrl(id) }];
    if (info.website) links.push({ label: 'Website', url: info.website });
    await ctx.previewTrack({
      name: info.name, title: info.name, region: '', format: 'osm',
      desc: [info.localName, info.difficulty && `Difficulty: ${info.difficulty}`, info.from || info.to ? [info.from, info.to].filter(Boolean).join(' → ') : '', info.description, info.operator && `Maintained by ${info.operator}`].filter(Boolean).join(' · '),
      points: coords.map((c) => [c[0], c[1], null, null]), links,
    }, { previewLabel: `${info.group ? `${info.group} ` : ''}waymarked route`, returnTo: 'trails' });
  }

  /* ── GPS recording ────────────────────────────── */
  let gpsTimer = 0;
  let liveDrawn = -1; // points in the line last sent to the map
  const gps = new HikeRecorder({ onUpdate: renderGps });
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
    // A GPS problem stays on show until a good fix arrives (it used to be overwritten within a second).
    if (gps.error) {
      $('#gps-status').textContent = gps.error;
    } else if (st === 'recording') {
      $('#gps-status').textContent = !fix ? 'Waiting for GPS…' : fix.accuracy > 40 ? `Weak GPS (±${Math.round(fix.accuracy)} m)` : `±${Math.round(fix.accuracy)} m`;
    } else if (st === 'paused') {
      $('#gps-status').textContent = gps.points.length ? 'Paused' : 'Paused · no points yet';
    }
    $('#gps-status').classList.toggle('warn', !!gps.error);
    $('#btn-gps-pause').textContent = st === 'recording' ? 'Pause' : 'Resume';
    // Redraw the recorded line only when a point was added (not every second), and keep its layer out of the
    // map's work while there is nothing to draw.
    const n = gps.points.length;
    if (n !== liveDrawn) {
      liveDrawn = n;
      map.getSource('live')?.setData(n > 1 ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: gps.points.map((p) => [p[0], p[1]]) } } : EMPTY);
      if (map.getLayer('live-line')) map.setLayoutProperty('live-line', 'visibility', n > 1 ? 'visible' : 'none');
    }
    clearInterval(gpsTimer);
    if (st === 'recording') gpsTimer = setInterval(renderGps, 1000);
  }

  $('#tool-record').addEventListener('click', () => {
    if (gps.state !== 'idle') { bar.animate([{ transform: 'translateX(-50%) scale(1.06)' }, { transform: 'translateX(-50%) scale(1)' }], 250); return; }
    if (!window.isSecureContext) return toast('GPS needs the site to be served over https', true);
    if (gps.start()) {
      toast('Recording started — keep this page open; the screen stays on while recording');
      // show "my location" too — unless it is already on (trigger() would switch it off again)
      try { if (!geolocate._watchState || geolocate._watchState === 'OFF') geolocate.trigger(); } catch { /* control not ready */ }
    }
  });
  $('#btn-gps-pause').addEventListener('click', () => (gps.state === 'recording' ? gps.pause() : gps.start()));
  $('#btn-gps-discard').addEventListener('click', () => {
    if (gps.points.length > 1 && !confirm('Throw away this recording?')) return;
    gps.discard();
    toast('Recording discarded');
  });
  let finishing = false;
  $('#btn-gps-finish').addEventListener('click', async () => {
    if (finishing) return;
    const pts = [...gps.stop()]; // paused; the crash-safe copy stays until the hike is stored
    if (pts.length < 2) { gps.clear(); return toast('Not enough GPS points to save a hike', true); }
    finishing = true;
    try {
      const when = new Date(pts[0][3]);
      const title = `Recorded hike ${when.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`;
      if (tool) close();
      const saved = await ctx.addTrack({ name: title, title, region: '', desc: 'Recorded with Hike3D', format: 'recorded', points: pts, waypoints: [] }, { mustSave: true });
      if (!saved) return toast('Couldn’t store the hike — the recording is kept. Free up browser storage and press Finish again.', true);
      gps.clear();
      toast(`Saved “${title}” — ${fmtDist(cumulativeDistances(pts).at(-1))}`);
    } finally {
      finishing = false;
    }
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
