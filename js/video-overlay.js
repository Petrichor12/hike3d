// Draws the video overlay onto a recorded frame. Sizes scale with the frame (u = 1% of the short side),
// so landscape and portrait videos look the same.
import { fmtInt } from './geo.js';

const FONT = 'Inter, "Segoe UI", system-ui, sans-serif';
const ACCENT = '#ff7a45';

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

function fitText(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > maxW) t = t.slice(0, -1);
  return `${t}…`;
}

/**
 * state: { title, subtitle, d, total, ele, clock, rs, hiker: [x, y] (CSS px) | null,
 *          beat: { kind, title, sub, img, alpha } | null, attribution, brand }
 */
export function drawVideoOverlay(ctx, w, h, cssToPx, state) {
  const u = Math.min(w, h) / 100;
  ctx.save();
  ctx.textBaseline = 'alphabetic';

  // ── Hiker on the route ──
  if (state.hiker) {
    const [x, y] = [state.hiker[0] * cssToPx, state.hiker[1] * cssToPx];
    if (x > -50 && y > -50 && x < w + 50 && y < h + 50) {
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 1.2 * u;
      ctx.fillStyle = ACCENT;
      ctx.beginPath(); ctx.arc(x, y, 1.15 * u, 0, Math.PI * 2); ctx.fill();
      ctx.shadowBlur = 0;
      ctx.lineWidth = 0.42 * u;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
    }
  }

  // ── Top band: title ──
  let g = ctx.createLinearGradient(0, 0, 0, 17 * u);
  g.addColorStop(0, 'rgba(0,0,0,0.55)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, 17 * u);
  ctx.fillStyle = '#fff';
  ctx.font = `700 ${4.2 * u}px ${FONT}`;
  ctx.fillText(fitText(ctx, state.title || '', w - 22 * u), 4 * u, 7.4 * u);
  if (state.subtitle) {
    ctx.font = `500 ${2.3 * u}px ${FONT}`;
    ctx.fillStyle = 'rgba(255,255,255,0.8)';
    ctx.fillText(fitText(ctx, state.subtitle, w - 22 * u), 4 * u, 11 * u);
  }
  if (state.brand) {
    ctx.font = `700 ${2 * u}px ${FONT}`;
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.fillText(state.brand, w - 4 * u, 6.6 * u);
    ctx.fillStyle = ACCENT;
    const bw = ctx.measureText(state.brand).width;
    ctx.beginPath();
    ctx.moveTo(w - 4 * u - bw - 3.4 * u, 6.6 * u);
    ctx.lineTo(w - 4 * u - bw - 2.2 * u, 4.6 * u);
    ctx.lineTo(w - 4 * u - bw - 1.4 * u, 5.8 * u);
    ctx.lineTo(w - 4 * u - bw - 0.8 * u, 6.6 * u);
    ctx.fill();
    ctx.textAlign = 'left';
  }

  // ── Bottom band: stats + mini elevation profile ──
  const bandH = 24 * u;
  g = ctx.createLinearGradient(0, h - bandH, 0, h);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, 'rgba(0,0,0,0.65)');
  ctx.fillStyle = g;
  ctx.fillRect(0, h - bandH, w, bandH);

  const px0 = 4 * u, px1 = w - 4 * u, py0 = h - 13 * u, py1 = h - 4.5 * u;
  ctx.fillStyle = '#fff';
  ctx.font = `700 ${3.1 * u}px ${FONT}`;
  const dist = `${(state.d / 1000).toFixed(2)} km`;
  ctx.fillText(dist, px0, py0 - 2.2 * u);
  let x = px0 + ctx.measureText(dist).width;
  ctx.font = `500 ${2.2 * u}px ${FONT}`;
  ctx.fillStyle = 'rgba(255,255,255,0.75)';
  ctx.fillText(` / ${(state.total / 1000).toFixed(1)} km`, x, py0 - 2.2 * u);
  x += ctx.measureText(` / ${(state.total / 1000).toFixed(1)} km`).width + 2.5 * u;
  if (state.ele != null) {
    ctx.font = `700 ${3.1 * u}px ${FONT}`;
    ctx.fillStyle = '#fff';
    ctx.fillText(`${fmtInt(state.ele)} m`, x, py0 - 2.2 * u);
  }
  if (state.clock) {
    ctx.textAlign = 'right';
    ctx.font = `600 ${2.6 * u}px ${FONT}`;
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    ctx.fillText(state.clock, px1, py0 - 2.2 * u);
    ctx.textAlign = 'left';
  }

  const rs = state.rs;
  if (rs && rs.hasEle) {
    let lo = Infinity, hi = -Infinity;
    for (const e of rs.ele) { if (e < lo) lo = e; if (e > hi) hi = e; }
    const span = Math.max(30, hi - lo);
    const X = (k) => px0 + (k / (rs.m - 1)) * (px1 - px0);
    const Y = (k) => py1 - ((rs.ele[k] - lo) / span) * (py1 - py0);
    const stride = Math.max(1, Math.floor(rs.m / (px1 - px0)));
    const path = () => {
      ctx.beginPath();
      ctx.moveTo(px0, py1);
      for (let k = 0; k < rs.m; k += stride) ctx.lineTo(X(k), Y(k));
      ctx.lineTo(X(rs.m - 1), Y(rs.m - 1));
      ctx.lineTo(px1, py1);
      ctx.closePath();
    };
    path();
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.fill();
    const pxNow = px0 + (state.d / rs.total) * (px1 - px0);
    ctx.save();
    ctx.beginPath(); ctx.rect(px0, py0 - u, pxNow - px0, py1 - py0 + 2 * u); ctx.clip();
    path();
    ctx.fillStyle = 'rgba(255,122,69,0.6)';
    ctx.fill();
    ctx.restore();
    ctx.beginPath();
    for (let k = 0; k < rs.m; k += stride) (k ? ctx.lineTo(X(k), Y(k)) : ctx.moveTo(X(k), Y(k)));
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 0.3 * u;
    ctx.stroke();
    const k = Math.min(rs.m - 1, Math.round(state.d / rs.step));
    ctx.fillStyle = ACCENT;
    ctx.beginPath(); ctx.arc(pxNow, Y(k), 0.8 * u, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 0.3 * u; ctx.stroke();
  } else {
    // no elevation: a simple progress bar
    roundRect(ctx, px0, py1 - u, px1 - px0, u, u / 2);
    ctx.fillStyle = 'rgba(255,255,255,0.25)'; ctx.fill();
    roundRect(ctx, px0, py1 - u, (px1 - px0) * (state.d / state.total), u, u / 2);
    ctx.fillStyle = ACCENT; ctx.fill();
  }

  // ── Attribution (required by the map/tile licences) ──
  if (state.attribution) {
    ctx.font = `400 ${1.35 * u}px ${FONT}`;
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.fillText(fitText(ctx, state.attribution, w - 8 * u), px1, h - 1.6 * u);
    ctx.textAlign = 'left';
  }

  // ── Beat: photo card, waypoint or summit ──
  const b = state.beat;
  if (b && b.alpha > 0) {
    ctx.globalAlpha = b.alpha;
    if (b.kind === 'photo' && b.img && b.img.width) {
      const maxW = w * (w > h ? 0.56 : 0.84), maxH = h * (w > h ? 0.5 : 0.42);
      const s = Math.min(maxW / b.img.width, maxH / b.img.height);
      const iw = b.img.width * s, ih = b.img.height * s;
      const ix = (w - iw) / 2, iy = h * 0.43 - ih / 2 + (1 - b.alpha) * 2 * u;
      const pad = 0.7 * u;
      ctx.shadowColor = 'rgba(0,0,0,0.5)';
      ctx.shadowBlur = 3 * u;
      ctx.fillStyle = '#fff';
      roundRect(ctx, ix - pad, iy - pad, iw + 2 * pad, ih + 2 * pad + (b.title ? 5 * u : 0), 0.8 * u);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.drawImage(b.img, ix, iy, iw, ih);
      if (b.title) {
        ctx.fillStyle = '#1b2420';
        ctx.font = `600 ${2.3 * u}px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.fillText(fitText(ctx, b.title, iw), w / 2, iy + ih + 3.6 * u);
        ctx.textAlign = 'left';
      }
    } else if (b.title) {
      ctx.font = `700 ${2.8 * u}px ${FONT}`;
      const label = (b.kind === 'summit' ? '▲  ' : '●  ') + b.title;
      const sub = b.sub || '';
      const tw = Math.max(ctx.measureText(label).width, sub ? (ctx.font = `500 ${2 * u}px ${FONT}`, ctx.measureText(sub).width) : 0);
      const bw = Math.min(w - 8 * u, tw + 5 * u), bh = sub ? 9 * u : 6.4 * u;
      const bx = (w - bw) / 2, by = 16 * u;
      ctx.fillStyle = 'rgba(14,19,17,0.82)';
      roundRect(ctx, bx, by, bw, bh, bh / 2.4);
      ctx.fill();
      ctx.textAlign = 'center';
      ctx.fillStyle = b.kind === 'summit' ? '#ffd3c3' : '#fff';
      ctx.font = `700 ${2.8 * u}px ${FONT}`;
      ctx.fillText(fitText(ctx, label, bw - 3 * u), w / 2, by + 4.2 * u);
      if (sub) {
        ctx.font = `500 ${2 * u}px ${FONT}`;
        ctx.fillStyle = 'rgba(255,255,255,0.8)';
        ctx.fillText(fitText(ctx, sub, bw - 3 * u), w / 2, by + 7.3 * u);
      }
      ctx.textAlign = 'left';
    }
    ctx.globalAlpha = 1;
  }
  ctx.restore();
}
