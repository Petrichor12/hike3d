// GPX 1.0/1.1 parser. Returns one entry per <trk> (segments concatenated), or per <rte> when there are no tracks.

export const childText = (el, tag) => {
  for (const c of el.children) if (c.localName === tag) return c.textContent.trim();
  return null;
};
export const all = (el, tag) => Array.from(el.getElementsByTagNameNS('*', tag));

function readPoint(el) {
  const lat = parseFloat(el.getAttribute('lat'));
  const lon = parseFloat(el.getAttribute('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const eleTxt = childText(el, 'ele');
  const ele = eleTxt != null && eleTxt !== '' && Number.isFinite(parseFloat(eleTxt)) ? parseFloat(eleTxt) : null;
  const timeTxt = childText(el, 'time');
  const t = timeTxt ? Date.parse(timeTxt) : NaN;
  return [lon, lat, ele, Number.isFinite(t) ? t : null];
}

export function dedupe(points) {
  const out = [];
  for (const p of points) {
    const q = out[out.length - 1];
    if (q && q[0] === p[0] && q[1] === p[1]) continue;
    out.push(p);
  }
  return out;
}

export function parseGPX(text, fileName = 'track.gpx') {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('not valid XML');
  const root = doc.documentElement;
  if (!root || root.localName !== 'gpx') throw new Error('not a GPX file');

  const meta = all(root, 'metadata')[0];
  const fileTitle = (meta && childText(meta, 'name')) || fileName.replace(/\.gpx$/i, '');
  const fileDesc = (meta && childText(meta, 'desc')) || '';

  const waypoints = all(root, 'wpt')
    .map((el) => {
      const p = readPoint(el);
      return p && { lon: p[0], lat: p[1], ele: p[2], name: childText(el, 'name') || '', desc: childText(el, 'desc') || '' };
    })
    .filter(Boolean);

  const groups = [];
  for (const trk of all(root, 'trk')) {
    const pts = all(trk, 'trkpt').map(readPoint).filter(Boolean);
    groups.push({ name: childText(trk, 'name'), desc: childText(trk, 'desc'), points: pts });
  }
  if (!groups.some((g) => g.points.length)) {
    for (const rte of all(root, 'rte')) {
      const pts = all(rte, 'rtept').map(readPoint).filter(Boolean);
      groups.push({ name: childText(rte, 'name'), desc: childText(rte, 'desc'), points: pts });
    }
  }

  const usable = groups.map((g) => ({ ...g, points: dedupe(g.points) })).filter((g) => g.points.length >= 2);
  if (!usable.length) throw new Error('no track or route with at least 2 points');

  return usable.map((g, i) => ({
    name: usable.length === 1 ? g.name || fileTitle : g.name || `${fileTitle} (${i + 1})`,
    desc: g.desc || fileDesc,
    points: g.points,
    waypoints: i === 0 ? waypoints : [],
  }));
}

/** Build a GPX document from a stored track (used for non-GPX imports or when the original text isn't kept). */
export function toGPX(track) {
  const esc = (v) => String(v ?? '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);
  const name = track.region ? `${track.region} - ${track.title}` : track.title || track.name;
  const pts = (track.pts || track.points)
    .map((p) => `<trkpt lat="${p[1]}" lon="${p[0]}">${p[2] != null ? `<ele>${p[2]}</ele>` : ''}${p[3] != null ? `<time>${new Date(p[3]).toISOString()}</time>` : ''}</trkpt>`)
    .join('\n');
  const wpts = (track.waypoints || [])
    .map((w) => `<wpt lat="${w.lat}" lon="${w.lon}">${w.ele != null ? `<ele>${w.ele}</ele>` : ''}<name>${esc(w.name)}</name>${w.desc ? `<desc>${esc(w.desc)}</desc>` : ''}</wpt>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Hike3D" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><name>${esc(name)}</name>${track.desc ? `<desc>${esc(track.desc)}</desc>` : ''}</metadata>
${wpts}
<trk><name>${esc(name)}</name><trkseg>
${pts}
</trkseg></trk>
</gpx>`;
}
