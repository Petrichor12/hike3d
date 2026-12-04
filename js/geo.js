// Geometry, statistics and formatting helpers. Points are [lon, lat, ele|null, timeMs|null].

const R = 6371008.8;
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

export function haversine(a, b) {
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function cumulativeDistances(points) {
  const d = new Float64Array(points.length);
  for (let i = 1; i < points.length; i++) d[i] = d[i - 1] + haversine(points[i - 1], points[i]);
  return d;
}

/** Shortest signed difference b - a in degrees, in (-180, 180]. */
export function angleDiff(a, b) {
  let d = ((b - a) % 360 + 540) % 360 - 180;
  return d === -180 ? 180 : d;
}

/** Fill missing values of point field `idx` by linear interpolation over distance. Null if too few are present. */
function filledField(points, dist, idx, minFrac) {
  const n = points.length;
  const out = new Float64Array(n);
  const known = [];
  for (let i = 0; i < n; i++) if (points[i][idx] != null) known.push(i);
  if (known.length < Math.max(2, n * minFrac)) return null;
  let k = 0;
  for (let i = 0; i < n; i++) {
    while (k < known.length - 1 && known[k + 1] <= i) k++;
    const a = known[k], b = known[Math.min(k + 1, known.length - 1)];
    if (i <= known[0]) out[i] = points[known[0]][idx];
    else if (i >= known[known.length - 1]) out[i] = points[known[known.length - 1]][idx];
    else if (a === b || dist[b] === dist[a]) out[i] = points[a][idx];
    else out[i] = points[a][idx] + ((points[b][idx] - points[a][idx]) * (dist[i] - dist[a])) / (dist[b] - dist[a]);
  }
  return out;
}
const filledElevations = (points, dist) => filledField(points, dist, 2, 0.5);

/** Distance-windowed moving average (only bites on dense, noisy GPS recordings). */
function smoothByDistance(values, dist, halfWindow) {
  const n = values.length;
  const out = new Float64Array(n);
  let lo = 0, hi = 0, sum = 0;
  for (let i = 0; i < n; i++) {
    while (hi < n && dist[hi] <= dist[i] + halfWindow) sum += values[hi++];
    while (dist[lo] < dist[i] - halfWindow) sum -= values[lo++];
    out[i] = sum / (hi - lo);
  }
  return out;
}

export function computeStats(points, dist) {
  const n = points.length;
  const distance = dist[n - 1] || 0;
  const s = { distance, gain: null, loss: null, minEle: null, maxEle: null, duration: null, movingTime: null, startTime: null, estTime: null, pointCount: n };

  const ele = filledElevations(points, dist);
  if (ele) {
    const sm = smoothByDistance(ele, dist, 25);
    const TH = 3; // hysteresis threshold (m) to ignore GPS jitter
    let gain = 0, loss = 0, ref = sm[0];
    for (let i = 1; i < n; i++) {
      const d = sm[i] - ref;
      if (d >= TH) { gain += d; ref = sm[i]; }
      else if (d <= -TH) { loss -= d; ref = sm[i]; }
    }
    let lo = Infinity, hi = -Infinity;
    for (const e of ele) { if (e < lo) lo = e; if (e > hi) hi = e; }
    Object.assign(s, { gain, loss, minEle: lo, maxEle: hi });
  }

  const t0 = points[0][3], t1 = points[n - 1][3];
  if (t0 != null && t1 != null && t1 > t0) {
    s.startTime = t0;
    s.duration = (t1 - t0) / 1000;
    let moving = 0;
    for (let i = 1; i < n; i++) {
      const a = points[i - 1][3], b = points[i][3];
      if (a == null || b == null || b <= a) continue;
      const dt = (b - a) / 1000;
      const v = (dist[i] - dist[i - 1]) / dt;
      if (v > 0.3 && dt < 600) moving += dt;
    }
    s.movingTime = moving || null;
  }

  // DAV/SAC hiking time: 4 km/h on the flat, 300 m/h up, 500 m/h down; total = larger + half of smaller.
  const tH = distance / 1000 / 4;
  const tV = (s.gain || 0) / 300 + (s.loss || 0) / 500;
  s.estTime = (Math.max(tH, tV) + Math.min(tH, tV) / 2) * 3600;
  return s;
}

export function difficulty(stats) {
  const effort = stats.distance / 1000 + (stats.gain || 0) / 100; // "effort km"
  if (effort < 8) return { key: 'easy', label: 'Easy' };
  if (effort < 16) return { key: 'moderate', label: 'Moderate' };
  if (effort < 26) return { key: 'hard', label: 'Hard' };
  return { key: 'veryhard', label: 'Very hard' };
}

/**
 * Resample a track to evenly spaced samples along its length.
 * Returns typed arrays lon/lat/ele plus the step (m) and total length.
 */
export function resample(points, dist, maxSamples = 4000) {
  points = unwrapLongitudes(points); // (so the flythrough doesn't swing round the world at the 180° meridian)
  const n = points.length;
  const total = dist[n - 1];
  const m = Math.max(2, Math.min(maxSamples, Math.ceil(total / 2) + 1));
  const step = total / (m - 1) || 1;
  const ele0 = filledElevations(points, dist);
  const time0 = filledField(points, dist, 3, 0.9);
  const lon = new Float64Array(m), lat = new Float64Array(m), ele = new Float64Array(m);
  const times = time0 ? new Float64Array(m) : null;
  let j = 0;
  for (let k = 0; k < m; k++) {
    const d = Math.min(total, k * step);
    while (j < n - 2 && dist[j + 1] < d) j++;
    const seg = dist[j + 1] - dist[j];
    const t = seg > 0 ? Math.min(1, Math.max(0, (d - dist[j]) / seg)) : 0;
    lon[k] = points[j][0] + (points[j + 1][0] - points[j][0]) * t;
    lat[k] = points[j][1] + (points[j + 1][1] - points[j][1]) * t;
    ele[k] = ele0 ? ele0[j] + (ele0[j + 1] - ele0[j]) * t : 0;
    if (times) times[k] = time0[j] + (time0[j + 1] - time0[j]) * t;
  }
  const rs = { lon, lat, ele, times, step, total, m, hasEle: !!ele0 };
  rs.grade = grades(rs, 40);
  if (times && times[m - 1] > times[0]) rs.pace = paceFactors(rs, 40);
  return rs;
}

/**
 * Recorded speed around each sample relative to the hike's average moving speed (1 = average).
 * Time spent slower than 0.3 m/s counts as a break and is skipped, so stops don't freeze the playback.
 */
function paceFactors(rs, halfWindow) {
  const { times, step, m } = rs;
  const maxDt = (step / 0.3) * 1000;
  const cum = new Float64Array(m); // cumulative moving time (ms)
  for (let k = 1; k < m; k++) cum[k] = cum[k - 1] + Math.min(Math.max(0, times[k] - times[k - 1]), maxDt);
  const mean = rs.total / (cum[m - 1] / 1000 || 1);
  const h = Math.max(1, Math.round(halfWindow / step));
  const out = new Float32Array(m);
  for (let k = 0; k < m; k++) {
    const a = Math.max(0, k - h), b = Math.min(m - 1, k + h);
    const dt = (cum[b] - cum[a]) / 1000;
    const v = dt > 0 ? ((b - a) * step) / dt : mean;
    out[k] = Math.min(3, Math.max(0.3, v / mean));
  }
  return out;
}

function grades(rs, halfWindow) {
  const { ele, step, m } = rs;
  const h = Math.max(1, Math.round(halfWindow / step));
  const g = new Float32Array(m);
  for (let k = 0; k < m; k++) {
    const a = Math.max(0, k - h), b = Math.min(m - 1, k + h);
    g[k] = b > a ? (ele[b] - ele[a]) / ((b - a) * step) : 0;
  }
  return g;
}

/** Box-filter a vector field in place-free fashion (returns new arrays). */
function boxFilter(vx, vy, r) {
  const m = vx.length;
  const px = new Float64Array(m + 1), py = new Float64Array(m + 1);
  for (let i = 0; i < m; i++) { px[i + 1] = px[i] + vx[i]; py[i + 1] = py[i] + vy[i]; }
  const ox = new Float64Array(m), oy = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const a = Math.max(0, i - r), b = Math.min(m, i + r + 1);
    ox[i] = px[b] - px[a];
    oy[i] = py[b] - py[a];
  }
  return [ox, oy];
}

/**
 * Smoothed heading (degrees, 0 = north) for every resample point, looking a bit ahead.
 * Double box filter ≈ triangular kernel, so switchbacks don't make the camera spin.
 */
export function smoothHeadings(rs, windowMeters) {
  const { lon, lat, m, step } = rs;
  let vx = new Float64Array(m), vy = new Float64Array(m);
  for (let k = 0; k < m - 1; k++) {
    const dx = (lon[k + 1] - lon[k]) * Math.cos(toRad(lat[k]));
    const dy = lat[k + 1] - lat[k];
    const len = Math.hypot(dx, dy);
    if (len > 0) { vx[k] = dx / len; vy[k] = dy / len; }
  }
  vx[m - 1] = vx[m - 2]; vy[m - 1] = vy[m - 2];
  // Shift forward so the camera anticipates turns.
  const lead = Math.round((windowMeters * 0.35) / step);
  const sx = new Float64Array(m), sy = new Float64Array(m);
  for (let k = 0; k < m; k++) { const j = Math.min(m - 1, k + lead); sx[k] = vx[j]; sy[k] = vy[j]; }
  const r = Math.max(1, Math.round(windowMeters / 2 / step));
  let [ax, ay] = boxFilter(sx, sy, r);
  [ax, ay] = boxFilter(ax, ay, r);
  const h = new Float64Array(m);
  let last = 0;
  for (let k = 0; k < m; k++) {
    if (Math.hypot(ax[k], ay[k]) > 1e-9) last = (toDeg(Math.atan2(ax[k], ay[k])) + 360) % 360;
    h[k] = last;
  }
  return h;
}

/**
 * Douglas–Peucker simplification of a track to [lon, lat] pairs: drops points that sit within `tolerance`
 * metres of the simplified line. Used for the overview lines of the whole library (GPS recordings carry far
 * more points than a map line needs); the open hike keeps every point.
 */
export function simplifyLine(points, tolerance = 2.5) {
  const n = points.length;
  if (n <= 2) return points.map((p) => [p[0], p[1]]);
  // local flat projection (metres); fine for the few km a hike spans
  const k = Math.cos(toRad(points[0][1])) * 111320, ky = 111320;
  const x = new Float64Array(n), y = new Float64Array(n);
  for (let i = 0; i < n; i++) { x[i] = points[i][0] * k; y[i] = points[i][1] * ky; }
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const tol2 = tolerance * tolerance;
  const stack = [0, n - 1];
  while (stack.length) {
    const b = stack.pop(), a = stack.pop();
    const dx = x[b] - x[a], dy = y[b] - y[a];
    const len2 = dx * dx + dy * dy;
    let worst = -1, worstD = tol2;
    for (let i = a + 1; i < b; i++) {
      let px = x[i] - x[a], py = y[i] - y[a];
      if (len2 > 0) {
        const t = Math.max(0, Math.min(1, (px * dx + py * dy) / len2));
        px -= t * dx; py -= t * dy;
      }
      const d = px * px + py * py;
      if (d > worstD) { worstD = d; worst = i; }
    }
    if (worst > 0) { keep[worst] = 1; stack.push(a, worst, worst, b); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push([points[i][0], points[i][1]]);
  return out;
}

/**
 * A route that crosses the 180° meridian jumps from +179.9° to −179.9°. For anything that draws, frames or
 * interpolates it, make the longitudes continuous instead (e.g. 179.9 → 180.1; the map and terrain wrap them).
 * Returns the same array when the route doesn't cross (the usual case), so it costs one pass.
 */
export function unwrapLongitudes(points) {
  let i = 1;
  for (; i < points.length; i++) if (Math.abs(points[i][0] - points[i - 1][0]) > 180) break;
  if (i >= points.length) return points;
  const out = points.slice(0, i);
  let shift = 0;
  for (; i < points.length; i++) {
    const d = points[i][0] - points[i - 1][0];
    if (d > 180) shift -= 360; else if (d < -180) shift += 360;
    out.push(shift ? [points[i][0] + shift, ...points[i].slice(1)] : points[i]);
  }
  return out;
}

/** [[west, south], [east, north]]. (For one route, pass it through unwrapLongitudes first.) */
export function bounds(points) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const p of points) {
    if (p[0] < w) w = p[0];
    if (p[0] > e) e = p[0];
    if (p[1] < s) s = p[1];
    if (p[1] > n) n = p[1];
  }
  return [[w, s], [e, n]];
}

/* ── Formatting ───────────────────────────────────── */
const nf0 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
export const fmtInt = (v) => nf0.format(Math.round(v));
export function fmtDist(m, unit = true) {
  if (m == null) return '—';
  if (m < 1000) return `${Math.round(m)}${unit ? ' m' : ''}`;
  const km = m / 1000;
  return `${km.toFixed(km < 10 ? 2 : 1)}${unit ? ' km' : ''}`;
}
export const fmtEle = (m) => (m == null ? '—' : `${fmtInt(m)} m`);
export function fmtDuration(sec) {
  if (sec == null) return '—';
  const totalMin = Math.round(sec / 60);
  const h = Math.floor(totalMin / 60);
  const mm = totalMin % 60;
  if (h === 0) return `${mm} min`;
  return `${h}h ${String(mm).padStart(2, '0')}m`;
}
