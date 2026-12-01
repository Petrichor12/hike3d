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

  const close = () => { list.hidden = true; active = -1; };
  const render = () => {
    list.innerHTML = results.length
      ? results.map((r, i) => `<li class="${i === active ? 'active' : ''}" data-i="${i}"><b>${esc(r.name)}</b><span>${esc([r.kind, r.where].filter(Boolean).join(' · '))}</span></li>`).join('')
      : '<li class="empty">No places found</li>';
    list.hidden = false;
  };
  const pick = (r) => {
    if (!r) return;
    input.value = r.name;
    close();
    input.blur();
    onPick(r);
  };

  async function search(q) {
    const coords = parseCoords(q);
    if (coords) {
      results = [{ name: `${coords[1].toFixed(5)}, ${coords[0].toFixed(5)}`, kind: 'Coordinates', where: '', center: coords }];
      return render();
    }
    ctrl?.abort();
    ctrl = new AbortController();
    const params = new URLSearchParams({ q, limit: '7', lang: 'en' });
    const bias = getBias?.();
    if (bias) { params.set('lon', bias[0].toFixed(3)); params.set('lat', bias[1].toFixed(3)); params.set('location_bias_scale', '0.3'); }
    try {
      const res = await fetch(`${PHOTON}?${params}`, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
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
      active = results.length ? 0 : -1;
      render();
    } catch (e) {
      if (e.name === 'AbortError') return;
      results = [];
      list.innerHTML = '<li class="empty">Search is unavailable right now (offline?)</li>';
      list.hidden = false;
    }
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) { close(); return; }
    timer = setTimeout(() => search(q), 350);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!results.length) return;
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
      render();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const q = input.value.trim();
      if (parseCoords(q)) { search(q).then(() => pick(results[0])); return; }
      pick(results[active] || results[0]);
    } else if (e.key === 'Escape') {
      close();
      input.blur();
    }
  });
  input.addEventListener('focus', () => { if (results.length && input.value.trim().length >= 2) render(); });
  list.addEventListener('mousedown', (e) => {
    const li = e.target.closest('li[data-i]');
    if (li) { e.preventDefault(); pick(results[+li.dataset.i]); }
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.place-search')) close(); });
}
