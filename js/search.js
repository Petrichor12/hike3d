// Place search box: Photon (OpenStreetMap geocoder by Komoot), debounced, plus typed coordinates ("25.13, 98.46").

const PHOTON = 'https://photon.komoot.io/api/';
const esc = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c]);

const KIND_LABELS = {
  peak: 'Peak', volcano: 'Volcano', saddle: 'Pass', mountain_range: 'Mountains', ridge: 'Ridge', valley: 'Valley',
  city: 'City', town: 'Town', village: 'Village', hamlet: 'Hamlet', suburb: 'Area', locality: 'Place',
  national_park: 'National park', nature_reserve: 'Nature reserve', protected_area: 'Protected area', park: 'Park',
  lake: 'Lake', water: 'Water', waterfall: 'Waterfall', glacier: 'Glacier', alpine_hut: 'Hut', wilderness_hut: 'Hut',
  viewpoint: 'Viewpoint', camp_site: 'Campsite', parking: 'Parking', information: 'Info',
};

/** "25.13, 98.46" / "25.13 98.46" → [lon, lat] (lat first, as people usually write it). */
export function parseCoords(q) {
  const m = /^\s*(-?\d{1,2}(?:\.\d+)?)[\s,;]+(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(q);
  if (!m) return null;
  const lat = +m[1], lon = +m[2];
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lon, lat] : null;
}

export function bindPlaceSearch({ input, list, getBias, onPick }) {
  let timer = 0, ctrl = null, results = [], active = -1;
  let resultsFor = null; // the query the current results answer
  let seq = 0; // newest search; older answers are dropped
  let pickWhenReady = false; // Enter was pressed before the answer arrived

  const close = () => { list.hidden = true; active = -1; };
  const cancel = () => { clearTimeout(timer); ctrl?.abort(); ctrl = null; seq++; };
  const render = () => {
    list.innerHTML = results.length
      ? results.map((r, i) => `<li class="${i === active ? 'active' : ''}" data-i="${i}"><b>${esc(r.name)}</b><span>${esc([r.kind, r.where].filter(Boolean).join(' · '))}</span></li>`).join('')
      : '<li class="empty">No places found</li>';
    list.hidden = false;
  };
  const pick = (r) => {
    if (!r) return;
    cancel(); // nothing still on its way may reopen the list
    pickWhenReady = false;
    input.value = r.name;
    resultsFor = r.name;
    close();
    input.blur();
    onPick(r);
  };

  async function search(q) {
    cancel();
    const mine = seq;
    const coords = parseCoords(q);
    if (coords) {
      results = [{ name: `${coords[1].toFixed(5)}, ${coords[0].toFixed(5)}`, kind: 'Coordinates', where: '', center: coords }];
      resultsFor = q;
      active = 0;
      return render();
    }
    ctrl = new AbortController();
    const params = new URLSearchParams({ q, limit: '7', lang: 'en' });
    const bias = getBias?.();
    if (bias) { params.set('lon', bias[0].toFixed(3)); params.set('lat', bias[1].toFixed(3)); params.set('location_bias_scale', '0.3'); }
    try {
      const res = await fetch(`${PHOTON}?${params}`, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (mine !== seq) return; // a newer search (or a pick) took over
      results = (j.features || []).map((f) => {
        const p = f.properties || {};
        const where = [p.city !== p.name ? p.city : null, p.county, p.state, p.country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).slice(0, 3).join(', ');
        return {
          name: p.name || p.street || 'Unnamed place',
          kind: KIND_LABELS[p.osm_value] || (p.osm_value || '').replace(/_/g, ' '),
          where,
          center: f.geometry.coordinates,
          extent: p.extent, // [minLon, maxLat, maxLon, minLat]
          osmValue: p.osm_value,
        };
      });
      resultsFor = q;
      active = results.length ? 0 : -1;
      if (pickWhenReady && results.length) return pick(results[0]);
      pickWhenReady = false;
      render();
    } catch (e) {
      if (e.name === 'AbortError' || mine !== seq) return;
      pickWhenReady = false;
      results = [];
      resultsFor = null;
      list.innerHTML = '<li class="empty">Search is unavailable right now (offline?)</li>';
      list.hidden = false;
    }
  }

  input.addEventListener('input', () => {
    cancel();
    pickWhenReady = false;
    const q = input.value.trim();
    if (q.length < 2) { results = []; resultsFor = null; close(); return; }
    timer = setTimeout(() => search(q), 350);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!results.length || list.hidden) return;
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
      render();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const q = input.value.trim();
      if (q.length < 2) return;
      // Only pick from results that answer what is typed *now*; otherwise search first and take the top hit.
      if (resultsFor === q && results.length) { pick(results[active] || results[0]); return; }
      pickWhenReady = true;
      search(q);
      if (resultsFor === q && results.length) pick(results[0]); // coordinates answer at once
    } else if (e.key === 'Escape') {
      cancel();
      pickWhenReady = false;
      close();
      input.blur();
    }
  });
  input.addEventListener('focus', () => { if (results.length && resultsFor === input.value.trim()) render(); });
  list.addEventListener('mousedown', (e) => {
    const li = e.target.closest('li[data-i]');
    if (li) { e.preventDefault(); pick(results[+li.dataset.i]); }
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.place-search')) close(); });
}
