// Stats dashboard: progress, totals for completed and planned hikes, by region, by year, and records.
import { fmtDist, fmtEle, fmtDuration } from './geo.js';

const esc = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c]);
const sum = (arr, f) => arr.reduce((a, t) => a + (f(t) || 0), 0);
const timeOf = (t) => t.stats.movingTime || t.stats.estTime;

function tile(k, v) {
  const [num, ...unit] = String(v).split(' ');
  return `<div class="tile"><div class="k">${k}</div><div class="v">${esc(num)}${unit.length ? `<small>${esc(unit.join(' '))}</small>` : ''}</div></div>`;
}

function totals(list, { time = true } = {}) {
  const hi = list.reduce((m, t) => Math.max(m, t.stats.maxEle ?? -Infinity), -Infinity);
  return [
    tile('Distance', fmtDist(sum(list, (t) => t.stats.distance))),
    tile('Elevation gain', fmtEle(sum(list, (t) => t.stats.gain))),
    time ? `<div class="tile"><div class="k">${list.some((t) => !t.stats.movingTime) ? 'Time on trail (est.)' : 'Moving time'}</div><div class="v">${fmtDuration(sum(list, timeOf))}</div></div>` : '',
    tile('Highest point', Number.isFinite(hi) ? fmtEle(hi) : '—'),
  ].join('');
}

export function statsHTML(tracks) {
  const all = [...tracks];
  if (!all.length) return '<p class="st-empty">Import some hikes to see stats here.</p>';
  const done = all.filter((t) => t.status === 'completed');
  const todo = all.filter((t) => t.status !== 'completed');
  const pct = Math.round((done.length / all.length) * 100);
  const html = [];

  html.push(`<div class="st-section st-progress">
    <div class="big">${done.length} <small>of ${all.length} hikes completed</small></div>
    <div class="meter" role="meter" aria-valuemin="0" aria-valuemax="${all.length}" aria-valuenow="${done.length}" aria-label="Hikes completed"><i style="width:${pct}%"></i></div>
  </div>`);

  html.push(`<div class="st-section"><h3>Completed</h3>${done.length
    ? `<div class="tiles">${totals(done)}</div>`
    : '<p class="st-empty">Nothing yet. Mark a hike as <b>Completed</b> on its page, or tick the circle next to it in the library.</p>'}</div>`);

  if (todo.length) {
    html.push(`<div class="st-section"><h3>Still to do · ${todo.length} hike${todo.length > 1 ? 's' : ''}</h3><div class="tiles">${totals(todo)}</div></div>`);
  }

  // By region
  const regions = new Map();
  for (const t of all) {
    const key = t.region || 'No region';
    const r = regions.get(key) || { total: 0, done: 0, km: 0, kmDone: 0 };
    r.total++;
    r.km += t.stats.distance;
    if (t.status === 'completed') { r.done++; r.kmDone += t.stats.distance; }
    regions.set(key, r);
  }
  if (regions.size > 1 || !regions.has('No region')) {
    const rows = [...regions.entries()].sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0])).map(([name, r]) => `
      <div class="reg-row" title="${esc(name)}: ${r.done} of ${r.total} completed · ${fmtDist(r.kmDone)} of ${fmtDist(r.km)}">
        <span class="name">${esc(name)}</span>
        <div class="meter" role="meter" aria-valuemin="0" aria-valuemax="${r.total}" aria-valuenow="${r.done}" aria-label="${esc(name)} completed"><i style="width:${(r.done / r.total) * 100}%"></i></div>
        <span class="val">${r.done}/${r.total} done</span>
      </div>`);
    html.push(`<div class="st-section"><h3>By region</h3>${rows.join('')}</div>`);
  }

  // By year (completed hikes, bar length = distance)
  if (done.length) {
    const years = new Map();
    for (const t of done) {
      const y = t.completedOn ? t.completedOn.slice(0, 4) : 'No date';
      const v = years.get(y) || { n: 0, km: 0, gain: 0, names: [] };
      v.n++;
      v.km += t.stats.distance;
      v.gain += t.stats.gain || 0;
      v.names.push(t.title);
      years.set(y, v);
    }
    const max = Math.max(...[...years.values()].map((v) => v.km));
    const rows = [...years.entries()].sort((a, b) => (a[0] === 'No date' ? 1 : b[0] === 'No date' ? -1 : b[0].localeCompare(a[0]))).map(([y, v]) => `
      <div class="year-row" title="${esc(v.names.join(', '))}">
        <span class="yr">${esc(y)}</span>
        <div>
          <div class="bar" style="width:${Math.max(2, (v.km / max) * 100)}%"></div>
          <div class="lbl">${v.n} hike${v.n > 1 ? 's' : ''} · ${fmtDist(v.km)} · ↑ ${fmtEle(v.gain)}</div>
        </div>
      </div>`);
    html.push(`<div class="st-section"><h3>Distance by year</h3>${rows.join('')}</div>`);
  }

  // Records (completed hikes)
  if (done.length) {
    const best = (f) => done.reduce((a, t) => ((f(t) ?? -Infinity) > (f(a) ?? -Infinity) ? t : a), done[0]);
    const rec = (k, t, v) => `<div><span class="r-k">${k}</span><button class="r-name" data-id="${esc(t.id)}" title="${esc(t.title)} · ${esc(v)}">${esc(t.title)} <span class="muted">· ${esc(v)}</span></button></div>`;
    const longest = best((t) => t.stats.distance);
    const climb = best((t) => t.stats.gain);
    const high = best((t) => t.stats.maxEle);
    html.push(`<div class="st-section"><h3>Records</h3><div class="records">
      ${rec('Longest', longest, fmtDist(longest.stats.distance))}
      ${climb.stats.gain != null ? rec('Most climbing', climb, `↑ ${fmtEle(climb.stats.gain)}`) : ''}
      ${high.stats.maxEle != null ? rec('Highest', high, fmtEle(high.stats.maxEle)) : ''}
    </div></div>`);
  }
  return html.join('');
}
