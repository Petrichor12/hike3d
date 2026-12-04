// Hike photos: read GPS position and capture time from JPEG EXIF, shrink for storage, place along a route.

/* ── EXIF ─────────────────────────────────────────── */
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

/** Minimal EXIF reader: { lat, lon, alt, time, timeIsUtc } or null. Only JPEG carries EXIF this way. */
export function readExif(buf) {
  const v = new DataView(buf);
  if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return null;
  let off = 2;
  while (off + 4 <= v.byteLength) {
    const marker = v.getUint16(off);
    if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) break; // not a marker / start of image data
    const len = v.getUint16(off + 2);
    if (marker === 0xffe1 && off + 10 <= v.byteLength && v.getUint32(off + 4) === 0x45786966) {
      try { return parseTiff(v, off + 10); } catch (e) { console.warn('EXIF parse failed', e); return null; }
    }
    off += 2 + len;
  }
  return null;
}

function parseTiff(v, start) {
  const le = v.getUint16(start) === 0x4949;
  const u8 = (o) => v.getUint8(start + o);
  const u16 = (o) => v.getUint16(start + o, le);
  const u32 = (o) => v.getUint32(start + o, le);
  const i32 = (o) => v.getInt32(start + o, le);

  const readIfd = (o) => {
    const tags = {};
    if (!o || start + o + 2 > v.byteLength) return tags;
    const n = u16(o);
    for (let i = 0; i < n; i++) {
      const e = o + 2 + i * 12;
      const type = u16(e + 2), count = u32(e + 4);
      const size = (TYPE_SIZE[type] || 1) * count;
      const at = size > 4 ? u32(e + 8) : e + 8;
      tags[u16(e)] = { type, count, at };
    }
    return tags;
  };
  const value = (t) => {
    if (!t) return undefined;
    const { type, count, at } = t;
    switch (type) {
      case 2: { let s = ''; for (let i = 0; i < count; i++) { const c = u8(at + i); if (!c) break; s += String.fromCharCode(c); } return s.trim(); }
      case 3: return count === 1 ? u16(at) : Array.from({ length: count }, (_, i) => u16(at + 2 * i));
      case 4: return count === 1 ? u32(at) : Array.from({ length: count }, (_, i) => u32(at + 4 * i));
      case 5: return Array.from({ length: count }, (_, i) => u32(at + 8 * i) / (u32(at + 8 * i + 4) || 1));
      case 10: return Array.from({ length: count }, (_, i) => i32(at + 8 * i) / (i32(at + 8 * i + 4) || 1));
      default: return count === 1 ? u8(at) : Array.from({ length: count }, (_, i) => u8(at + i));
    }
  };

  const ifd0 = readIfd(u32(4));
  const exif = readIfd(value(ifd0[0x8769]));
  const gps = readIfd(value(ifd0[0x8825]));
  const out = {};

  const dms = (a) => (Array.isArray(a) && a.length >= 3 ? a[0] + a[1] / 60 + a[2] / 3600 : null);
  const lat = dms(value(gps[2])), lon = dms(value(gps[4]));
  if (lat != null && lon != null && (lat !== 0 || lon !== 0)) {
    out.lat = value(gps[1]) === 'S' ? -lat : lat;
    out.lon = value(gps[3]) === 'W' ? -lon : lon;
    const alt = value(gps[6]);
    if (alt?.[0] != null) out.alt = value(gps[5]) === 1 ? -alt[0] : alt[0];
  }

  // Capture time: GPS stamp is UTC; DateTimeOriginal is wall-clock, made absolute with OffsetTimeOriginal if present.
  const gDate = value(gps[0x1d]), gTime = value(gps[7]);
  const dto = value(exif[0x9003]) || value(ifd0[0x0132]);
  const offset = value(exif[0x9011]);
  if (gDate && Array.isArray(gTime)) {
    const [y, mo, d] = gDate.split(':').map(Number);
    out.time = Date.UTC(y, mo - 1, d, gTime[0], gTime[1], Math.floor(gTime[2]));
    out.timeIsUtc = true;
  } else if (dto) {
    const m = /^(\d{4}):(\d\d):(\d\d)[ T](\d\d):(\d\d):(\d\d)/.exec(dto);
    if (m) {
      const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
      const t = Date.parse(/^[+-]\d\d:\d\d$/.test(offset || '') ? iso + offset : iso); // no offset → browser's time zone
      if (Number.isFinite(t)) { out.time = t; out.timeIsUtc = !!offset; }
    }
  }
  return out;
}

/* ── Images ───────────────────────────────────────── */
async function toJpeg(bmp, maxDim, quality) {
  const s = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h);
    c.getContext('2d').drawImage(bmp, 0, 0, w, h);
    return { blob: await c.convertToBlob({ type: 'image/jpeg', quality }), w, h };
  }
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  return { blob: await new Promise((r) => c.toBlob(r, 'image/jpeg', quality)), w, h };
}

/** Read a photo file: EXIF metadata plus a storage-friendly copy (≤1600 px) and a thumbnail (≤320 px). */
export async function readPhotoFile(file) {
  if (/\.(heic|heif)$/i.test(file.name) || /heic|heif/i.test(file.type)) {
    throw new Error('HEIC photos can’t be read by browsers — export them as JPEG first');
  }
  const exif = readExif(await file.arrayBuffer()) || {};
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new Error('not an image this browser can open');
  }
  const big = await toJpeg(bmp, 1600, 0.85);
  const thumb = await toJpeg(bmp, 320, 0.8);
  bmp.close?.();
  return { image: big.blob, thumb: thumb.blob, width: big.w, height: big.h, ...exif };
}

/* ── Placement on the route ───────────────────────── */
/**
 * Where along the track (metres) a photo belongs.
 * GPS → nearest point on the route; else capture time → matching moment of a timestamped track; else null.
 */
export function locateOnTrack(rs, photo) {
  if (photo.source === 'manual' && Number.isFinite(photo.placedD)) return { d: Math.min(photo.placedD, rs.total), how: 'manual' };
  if (Number.isFinite(photo.lat) && Number.isFinite(photo.lon)) {
    const c = Math.cos((photo.lat * Math.PI) / 180);
    let best = Infinity, bi = 0;
    for (let k = 0; k < rs.m; k++) {
      const dx = ((((rs.lon[k] - photo.lon) % 360) + 540) % 360 - 180) * c, dy = rs.lat[k] - photo.lat; // (wrapped: routes across 180°)
      const q = dx * dx + dy * dy;
      if (q < best) { best = q; bi = k; }
    }
    return { d: bi * rs.step, how: 'gps', offRoute: Math.sqrt(best) * 111320 };
  }
  if (Number.isFinite(photo.time) && rs.times) {
    const t0 = rs.times[0], t1 = rs.times[rs.m - 1];
    if (photo.time < t0 - 30 * 60e3 || photo.time > t1 + 30 * 60e3) return null; // not taken on this hike
    let lo = 0, hi = rs.m - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (rs.times[mid] <= photo.time) lo = mid; else hi = mid; }
    return { d: lo * rs.step, how: 'time' };
  }
  return null;
}
