// Sample ground elevation for any coordinates straight from the terrain tiles (independent of the map view).
// Used to fill in elevation for files that have none, or to replace noisy GPS altitude.

const TILE_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const SIZE = 256;
const MAX_TILES = 48;
const cache = new Map(); // "z/x/y" → Promise<Uint8ClampedArray>

function loadTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (!cache.has(key)) {
    const p = (async () => {
      const res = await fetch(TILE_URL(z, x, y));
      if (!res.ok) throw new Error(`terrain tile ${key} → HTTP ${res.status}`);
      const bmp = await createImageBitmap(await res.blob());
      const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(SIZE, SIZE) : Object.assign(document.createElement('canvas'), { width: SIZE, height: SIZE });
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      return ctx.getImageData(0, 0, SIZE, SIZE).data;
    })();
    p.catch(() => cache.delete(key));
    cache.set(key, p);
    if (cache.size > 64) cache.delete(cache.keys().next().value); // ~17 MB of decoded tiles at most
  }
  return cache.get(key);
}

/** Fractional global pixel position of a lon/lat at zoom z (Web Mercator). */
function worldPx(lon, lat, z) {
  const n = SIZE * 2 ** z;
  const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
  return [((lon + 180) / 360) * n, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n];
}

/**
 * Elevation (m) for each [lon, lat, ...] point, bilinearly interpolated from Terrarium tiles.
 * Picks the most detailed zoom (≤ 13, ~15–20 m pixels) that keeps the download under MAX_TILES tiles.
 */
export async function sampleElevations(points) {
  let z = 13;
  const tilesAt = (zz) => {
    const set = new Set();
    for (const p of points) {
      const [x, y] = worldPx(p[0], p[1], zz);
      set.add(`${Math.floor(x / SIZE)}/${Math.floor(y / SIZE)}`);
    }
    return set;
  };
  let needed = tilesAt(z);
  while (z > 8 && needed.size > MAX_TILES) needed = tilesAt(--z);

  // Bilinear corners can spill into neighbouring tiles, so resolve every corner's tile up front.
  const corners = points.map((p) => {
    const [gx, gy] = worldPx(p[0], p[1], z);
    const x0 = Math.floor(gx - 0.5), y0 = Math.floor(gy - 0.5);
    return { x0, y0, tx: gx - 0.5 - x0, ty: gy - 0.5 - y0 };
  });
  const keys = new Set();
  for (const c of corners) for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) keys.add(`${Math.floor((c.x0 + dx) / SIZE)}/${Math.floor((c.y0 + dy) / SIZE)}`);
  const tiles = new Map();
  await Promise.all([...keys].map(async (k) => {
    const [x, y] = k.split('/').map(Number);
    tiles.set(k, await loadTile(z, x, y));
  }));

  const at = (px, py) => {
    const data = tiles.get(`${Math.floor(px / SIZE)}/${Math.floor(py / SIZE)}`);
    const i = (((py % SIZE) + SIZE) % SIZE) * SIZE + (((px % SIZE) + SIZE) % SIZE);
    return data[i * 4] * 256 + data[i * 4 + 1] + data[i * 4 + 2] / 256 - 32768;
  };
  const raw = corners.map(({ x0, y0, tx, ty }) => {
    const a = at(x0, y0), b = at(x0 + 1, y0), c = at(x0, y0 + 1), d = at(x0 + 1, y0 + 1);
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  });
  return smoothAlong(points, raw, 75).map((e) => Math.round(e * 10) / 10);
}

/**
 * Moving average over ±halfWindow metres along the path. Terrain pixels are 15–20 m wide, so a path cut into a
 * steep slope picks up the slope above and below it; without smoothing that noise inflates elevation gain by
 * 30–50% (e.g. Tiger Leaping Gorge: 1,797 m raw vs 1,288 m smoothed, ~1,280 m published).
 */
function smoothAlong(points, values, halfWindow) {
  const n = points.length;
  const dist = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const [lon1, lat1] = points[i - 1], [lon2, lat2] = points[i];
    const x = ((lon2 - lon1) * Math.PI / 180) * Math.cos(((lat1 + lat2) / 2) * Math.PI / 180);
    const y = ((lat2 - lat1) * Math.PI) / 180;
    dist[i] = dist[i - 1] + Math.hypot(x, y) * 6371008.8;
  }
  const out = new Array(n);
  let lo = 0, hi = 0, sum = 0;
  for (let i = 0; i < n; i++) {
    while (hi < n && dist[hi] <= dist[i] + halfWindow) sum += values[hi++];
    while (dist[lo] < dist[i] - halfWindow) sum -= values[lo++];
    out[i] = sum / (hi - lo);
  }
  return out;
}
