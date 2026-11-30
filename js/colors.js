// Colour encodings for data (validated with the dataviz palette checker on the app's dark panel #151c19).

/** Steepness classes: one-hue (orange) ordinal ramp, light = gentle → deep = steep. */
export const GRADE_CLASSES = [
  { max: 0.05, label: '<5%', color: '#ffd3c3' },
  { max: 0.10, label: '5–10%', color: '#fea98a' },
  { max: 0.15, label: '10–15%', color: '#f67d50' },
  { max: 0.25, label: '15–25%', color: '#df591f' },
  { max: Infinity, label: '25%+', color: '#ba4203' },
];
export const gradeColor = (g) => GRADE_CLASSES.find((c) => Math.abs(g) < c.max).color;

/** Elevation: one-hue (blue) sequential ramp, light = low → dark = high. */
export const ELEVATION_RAMP = ['#b7d3f6', '#86b6ef', '#5598e7', '#2a78d6', '#1c5cab', '#104281'];

const hexRgb = (h) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const rgbHex = (c) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

/** Colour at t ∈ [0, 1] along a ramp. */
export function rampColor(ramp, t) {
  const x = Math.min(1, Math.max(0, t)) * (ramp.length - 1);
  const i = Math.min(ramp.length - 2, Math.floor(x));
  const a = hexRgb(ramp[i]), b = hexRgb(ramp[i + 1]);
  return rgbHex(a.map((v, k) => v + (b[k] - v) * (x - i)));
}

export function withAlpha(hex, a) {
  const [r, g, b] = hexRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export const cssGradient = (ramp) => `linear-gradient(90deg, ${ramp.join(', ')})`;
