// Share links: a hike packed into the URL fragment (#hike=…), so links work on any static host, need no account,
// and the route never touches a server (browsers don't send the part after # to the web server).
//
// Format: "z" + base64url(deflate-raw(JSON)) — or "j" + base64url(JSON) where CompressionStream is missing.
// JSON: { v: 1, t: title, r: region, d: description, p: polyline(lat, lon ×1e5), e: polyline(elevation deltas, m),
//         w: [[lat, lon, name]], l: [[label, url]] }

const MAX_LINK = 4000; // characters — comfortably below what chat apps and browsers handle

/* ── polyline varints (Google encoded polyline algorithm) ── */
function encodeInts(values) {
  let out = '';
  for (let v of values) {
    v = v < 0 ? ~(v << 1) : v << 1;
    while (v >= 0x20) { out += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>>= 5; }
    out += String.fromCharCode(v + 63);
  }
  return out;
}

function decodeInts(str) {
  const out = [];
  let i = 0;
  while (i < str.length) {
    let shift = 0, result = 0, b;
    do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20 && i < str.length);
    out.push(result & 1 ? ~(result >> 1) : result >> 1);
  }
  return out;
}

function encodeCoords(points) {
  const ints = [];
  let plat = 0, plon = 0;
  for (const p of points) {
    const lat = Math.round(p[1] * 1e5), lon = Math.round(p[0] * 1e5);
    ints.push(lat - plat, lon - plon);
    plat = lat; plon = lon;
  }
  return encodeInts(ints);
}

function decodeCoords(str) {
  const ints = decodeInts(str);
  const out = [];
  let lat = 0, lon = 0;
  for (let i = 0; i + 1 < ints.length; i += 2) { lat += ints[i]; lon += ints[i + 1]; out.push([lon / 1e5, lat / 1e5]); }
  return out;
}

/* ── Douglas–Peucker simplification (planar metres, keeps elevation of kept points) ── */
function simplify(points, tol) {
  if (points.length < 3 || tol <= 0) return points;
  const lat0 = points[0][1] * Math.PI / 180;
  const kx = 111320 * Math.cos(lat0), ky = 110540;
  const xy = points.map((p) => [p[0] * kx, p[1] * ky]);
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = xy[a], [bx, by] = xy[b];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy || 1;
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const t = Math.max(0, Math.min(1, ((xy[i][0] - ax) * dx + (xy[i][1] - ay) * dy) / len2));
      const d = Math.hypot(xy[i][0] - ax - t * dx, xy[i][1] - ay - t * dy);
      if (d > best) { best = d; bi = i; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return points.filter((_, i) => keep[i]);
}

/* ── bytes ↔ base64url ── */
function toB64url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

async function pack(obj) {
  const json = new TextEncoder().encode(JSON.stringify(obj));
  if (typeof CompressionStream === 'undefined') return `j${toB64url(json)}`;
  return `z${toB64url(await pipe(json, new CompressionStream('deflate-raw')))}`;
}

async function unpack(s) {
  const kind = s[0], body = fromB64url(s.slice(1));
  if (kind === 'j') return JSON.parse(new TextDecoder().decode(body));
  if (kind === 'z') return JSON.parse(new TextDecoder().decode(await pipe(body, new DecompressionStream('deflate-raw'))));
  throw new Error('unknown link format');
}

/** The app's own address (works both at the site root and in a sub-folder, e.g. GitHub Pages). */
export const appBase = () => `${location.origin}${location.pathname.replace(/index\.html$/, '')}`;

/**
 * Pack a hike into a link. Simplifies the line just enough to stay under MAX_LINK characters.
 * Returns { url, payload, points, tolerance }.
 */
export async function buildShareLink(track, { fly = false, camera = null, embed = false } = {}) {
  const pts = track.pts || track.points;
  const withEle = pts.every((p) => p[2] != null);
  const base = {
    v: 1,
    t: (track.title || track.name || 'Hike').slice(0, 120),
    r: (track.region || '').slice(0, 60) || undefined,
    d: (track.desc || '').slice(0, 300) || undefined,
    w: (track.waypoints || []).slice(0, 25).map((w) => [Math.round(w.lat * 1e5) / 1e5, Math.round(w.lon * 1e5) / 1e5, String(w.name || '').slice(0, 60)]),
    l: (track.links || []).filter((l) => /^https?:\/\//.test(l.url)).slice(0, 3).map((l) => [String(l.label).slice(0, 40), l.url]),
  };
  if (!base.w.length) delete base.w;
  if (!base.l.length) delete base.l;
  const opts = [fly && 'fly=1', camera && camera !== 'follow' && `cam=${camera}`, embed && 'embed=1'].filter(Boolean);
  const suffix = opts.length ? `&${opts.join('&')}` : '';
  let result = null;
  for (const tol of [0, 1.5, 3, 5, 8, 12, 20, 35]) {
    const simple = simplify(pts, tol);
    const obj = { ...base, p: encodeCoords(simple) };
    if (withEle) {
      let prev = 0;
      obj.e = encodeInts(simple.map((p) => { const e = Math.round(p[2]); const d = e - prev; prev = e; return d; }));
    }
    const payload = await pack(obj);
    const url = `${appBase()}#hike=${payload}${suffix}`;
    result = { url, payload, points: simple.length, tolerance: tol };
    if (url.length <= MAX_LINK) break;
  }
  return result;
}

/** Decode a #hike= payload into a hike record (points with elevation if the link carried it). */
export async function parseSharePayload(payload) {
  let o;
  try { o = await unpack(payload); } catch { throw new Error('this link is damaged or incomplete (was it cut off when pasting?)'); }
  if (!o || o.v !== 1 || typeof o.p !== 'string') throw new Error('not a Hike3D hike link');
  const coords = decodeCoords(o.p);
  if (coords.length < 2) throw new Error('the link has no route');
  let ele = null;
  if (typeof o.e === 'string') {
    let acc = 0;
    ele = decodeInts(o.e).map((d) => (acc += d));
    if (ele.length !== coords.length) ele = null;
  }
  return {
    name: String(o.t || 'Shared hike'),
    title: String(o.t || 'Shared hike'),
    region: String(o.r || ''),
    desc: String(o.d || ''),
    format: 'shared',
    points: coords.map((c, i) => [c[0], c[1], ele ? ele[i] : null, null]),
    waypoints: (o.w || []).map(([lat, lon, name]) => ({ lat, lon, ele: null, name: String(name || ''), desc: '' })),
    links: (o.l || []).filter(([, url]) => /^https?:\/\//.test(url)).map(([label, url]) => ({ label: String(label), url })),
  };
}

/** Read the link options from the current URL fragment. */
export function readHash() {
  const q = new URLSearchParams(location.hash.slice(1));
  return {
    hike: q.get('hike'),
    gpx: q.get('gpx'),
    id: q.get('id'),
    fly: q.get('fly') === '1',
    cam: q.get('cam'),
    map: q.get('map'),
    embed: q.get('embed') === '1' || new URLSearchParams(location.search).get('embed') === '1',
  };
}
