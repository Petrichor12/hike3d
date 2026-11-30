// Track file formats: GPX (gpx.js), KML, TCX and GeoJSON, plus detection of Hike3D backups.
// Every parser returns [{ name, desc, points: [[lon, lat, ele|null, timeMs|null]], waypoints }].
import { parseGPX, childText, all, dedupe } from './gpx.js';

export const ACCEPT = '.gpx,.kml,.tcx,.geojson,.json';
export const FORMAT_LABELS = { gpx: 'GPX', kml: 'KML', tcx: 'TCX', geojson: 'GeoJSON' };

export function detectFormat(fileName, text) {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const head = text.slice(0, 4000);
  if (ext === 'gpx' || /<gpx[\s>]/i.test(head)) return 'gpx';
  if (ext === 'kml' || /<kml[\s>]/i.test(head)) return 'kml';
  if (ext === 'tcx' || /<TrainingCenterDatabase/i.test(head)) return 'tcx';
  if (ext === 'geojson' || ext === 'json' || /^\s*\{/.test(head)) {
    if (/"app"\s*:\s*"hike3d"/.test(head)) return 'backup';
    return 'geojson';
  }
  if (ext === 'kmz') return 'kmz';
  if (ext === 'fit') return 'fit';
  return null;
}

export function parseTrackFile(text, fileName, format = detectFormat(fileName, text)) {
  switch (format) {
    case 'gpx': return parseGPX(text, fileName);
    case 'kml': return parseKML(text, fileName);
    case 'tcx': return parseTCX(text, fileName);
    case 'geojson': return parseGeoJSON(text, fileName);
    case 'kmz': throw new Error('KMZ is zipped — unzip it and import the .kml inside');
    case 'fit': throw new Error('FIT files aren’t supported yet — export GPX from your device app');
    default: throw new Error('unrecognised file type');
  }
}

/* ── shared ──────────────────────────────────────── */
const stripExt = (f) => f.replace(/\.[^.]+$/, '');
const num = (v) => (v == null || v === '' || !Number.isFinite(+v) ? null : +v);
const time = (v) => { const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };

function xml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('not valid XML');
  return doc;
}

function finalize(groups, waypoints, fileName) {
  const fallback = stripExt(fileName);
  const usable = groups
    .map((g) => ({ ...g, points: dedupe(g.points.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))) }))
    .filter((g) => g.points.length >= 2);
  if (!usable.length) throw new Error('no track or route with at least 2 points');
  return usable.map((g, i) => ({
    name: g.name || (usable.length === 1 ? fallback : `${fallback} (${i + 1})`),
    desc: g.desc || '',
    points: g.points,
    waypoints: i === 0 ? waypoints : [],
  }));
}

/* ── KML ─────────────────────────────────────────── */
const kmlCoords = (s) => (s || '').trim().split(/\s+/).filter(Boolean).map((t) => {
  const [lon, lat, ele] = t.split(',');
  return [+lon, +lat, num(ele), null];
});

function parseKML(text, fileName) {
  const doc = xml(text);
  const groups = [], waypoints = [];
  for (const pm of all(doc, 'Placemark')) {
    const name = childText(pm, 'name');
    const desc = (childText(pm, 'description') || '').replace(/<[^>]+>/g, ' ').trim();
    const pts = [];
    for (const ls of all(pm, 'LineString')) pts.push(...kmlCoords(all(ls, 'coordinates')[0]?.textContent));
    for (const tr of all(pm, 'Track')) { // gx:Track
      const whens = all(tr, 'when').map((w) => time(w.textContent.trim()));
      all(tr, 'coord').forEach((c, i) => {
        const [lon, lat, ele] = c.textContent.trim().split(/\s+/);
        pts.push([+lon, +lat, num(ele), whens[i] ?? null]);
      });
    }
    if (pts.length >= 2) groups.push({ name, desc, points: pts });
    else {
      const pt = all(pm, 'Point')[0];
      const c = pt && kmlCoords(all(pt, 'coordinates')[0]?.textContent)[0];
      if (c) waypoints.push({ lon: c[0], lat: c[1], ele: c[2], name: name || '', desc });
    }
  }
  return finalize(groups, waypoints, fileName);
}

/* ── TCX ─────────────────────────────────────────── */
function parseTCX(text, fileName) {
  const doc = xml(text);
  const groups = [];
  for (const c of [...all(doc, 'Activity'), ...all(doc, 'Course')]) {
    const pts = all(c, 'Trackpoint').map((tp) => {
      const pos = all(tp, 'Position')[0];
      if (!pos) return null;
      return [num(childText(pos, 'LongitudeDegrees')), num(childText(pos, 'LatitudeDegrees')), num(childText(tp, 'AltitudeMeters')), time(childText(tp, 'Time'))];
    }).filter((p) => p && p[0] != null && p[1] != null);
    const sport = c.getAttribute('Sport');
    const when = pts[0]?.[3] ? new Date(pts[0][3]).toLocaleDateString() : '';
    groups.push({ name: childText(c, 'Name') || (sport ? `${sport} ${when}`.trim() : ''), desc: childText(c, 'Notes') || '', points: pts });
  }
  const waypoints = all(doc, 'CoursePoint').map((cp) => {
    const pos = all(cp, 'Position')[0];
    return pos && { lon: num(childText(pos, 'LongitudeDegrees')), lat: num(childText(pos, 'LatitudeDegrees')), ele: num(childText(cp, 'AltitudeMeters')), name: childText(cp, 'Name') || '', desc: childText(cp, 'Notes') || '' };
  }).filter((w) => w && w.lon != null && w.lat != null);
  return finalize(groups, waypoints, fileName);
}

/* ── GeoJSON ─────────────────────────────────────── */
function parseGeoJSON(text, fileName) {
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('not valid JSON'); }
  const feats = j.type === 'FeatureCollection' ? j.features || [] : j.type === 'Feature' ? [j] : [{ type: 'Feature', properties: {}, geometry: j }];
  const groups = [], waypoints = [];
  for (const f of feats) {
    const g = f?.geometry, props = f?.properties || {};
    if (!g) continue;
    const name = props.name || props.title || '';
    const desc = props.desc || props.description || '';
    const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    if (lines.length) {
      // togeojson stores timestamps in properties.coordTimes (array, or array of arrays for multi-lines)
      const times = props.coordTimes ? (Array.isArray(props.coordTimes[0]) ? props.coordTimes : [props.coordTimes]) : [];
      const pts = lines.flatMap((line, li) => line.map((c, i) => [+c[0], +c[1], num(c[2]), time(times[li]?.[i])]));
      groups.push({ name, desc, points: pts });
    } else if (g.type === 'Point') {
      waypoints.push({ lon: +g.coordinates[0], lat: +g.coordinates[1], ele: num(g.coordinates[2]), name, desc });
    }
  }
  return finalize(groups, waypoints, fileName);
}
