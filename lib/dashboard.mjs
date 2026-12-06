// The session record as a page: what `hstack stats` says, drawn. One file,
// no network — the record never leaves the machine, and neither does the page.

const OUTCOMES = [
  // State, not identity: the status inks, each with its own mark and word.
  { key: 'verified', label: 'verified', icon: '✓', color: 'var(--good)', of: (t) => t.verified },
  { key: 'failing', label: 'failing', icon: '✗', color: 'var(--critical)', of: (t) => t.failing },
  { key: 'unchecked', label: 'unchecked', icon: '?', color: 'var(--warning)', of: (t) => t.unchecked },
  { key: 'progress', label: 'not yet confirmed', icon: '…', color: 'var(--series-1)', of: (t) => t.claimed + t.open },
  { key: 'gone', label: 'abandoned or dropped', icon: '–', color: 'var(--neutral)', of: (t) => t.abandoned + t.dropped },
];
const outcomeOf = (o) => (o === 'claimed' || o === 'open' ? 'progress' : o === 'abandoned' || o === 'dropped' ? 'gone' : o);
const MODES = { gate: 'gate on', shadow: 'shadow (no send-back)', off: 'hstack off' };

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pct = (r) => (r === null || r === undefined || Number.isNaN(r) ? '—' : `${Math.round(r * 100)}%`);
const tok = (n) => (!n ? '—' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));
const dur = (ms) => (!ms ? '—' : ms < 60e3 ? `${Math.round(ms / 1e3)}s` : ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : `${(ms / 3600e3).toFixed(1)} h`);
const one = (n) => (n === null || n === undefined ? '—' : (Math.round(n * 10) / 10).toFixed(1));
const sumTokens = (t) => (typeof t === 'number' ? t : Object.values(t || {}).reduce((a, b) => a + (Number(b) || 0), 0));
const day = (iso) => String(iso || '').slice(0, 10);

function tile(label, value, sub) {
  return `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value">${esc(value)}</div><div class="tile-sub">${esc(sub)}</div></div>`;
}

/** Tasks started per day — per hour over a short span — stacked by how they ended. */
function byDay(list) {
  if (!list.length) return '';
  const times = list.map((t) => Date.parse(t.start)).filter(Number.isFinite).sort((a, b) => a - b);
  const hourly = times.at(-1) - times[0] <= 2 * 86400e3;
  const unit = hourly ? 3600e3 : 86400e3;
  const keyOf = (ms) => new Date(Math.floor(ms / unit) * unit).toISOString();
  // Every bucket from the first to the last, empty ones too, so gaps read as gaps — the latest 60.
  const all = [];
  for (let at = Math.floor(times[0] / unit) * unit; at <= times.at(-1); at += unit) all.push(new Date(at).toISOString());
  all.splice(0, Math.max(0, all.length - 60));
  const label = (k) => (hourly ? `${k.slice(11, 13)}:00` : k.slice(5, 10));
  const counts = all.map((d) => {
    const here = list.filter((t) => keyOf(Date.parse(t.start)) === d);
    return { d, n: here.length, parts: OUTCOMES.map((o) => ({ ...o, n: here.filter((t) => outcomeOf(t.outcome) === o.key).length })) };
  });
  const peak = Math.max(1, ...counts.map((c) => c.n));
  const step = peak <= 5 ? 1 : Math.ceil(peak / 4);
  const max = Math.ceil(peak / step) * step;
  const W = 1100, H = 240, L = 32, B = 28, T = 8;
  const slot = (W - L) / all.length;
  const bw = Math.max(4, Math.min(28, slot - 6));
  const y = (n) => T + (H - T - B) * (1 - n / max);
  let grid = '';
  for (let v = 0; v <= max; v += step) grid += `<line class="grid" x1="${L}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  let bars = '';
  counts.forEach((c, i) => {
    const x = L + i * slot + (slot - bw) / 2;
    let base = 0;
    const live = c.parts.filter((p) => p.n > 0);
    live.forEach((p, j) => {
      const top = y(base + p.n);
      const bottom = y(base);
      // A 2px gap of surface between stacked parts; the top end rounded.
      const h = Math.max(1, bottom - top - (j > 0 ? 2 : 0));
      const isTop = j === live.length - 1;
      const r = isTop ? Math.min(4, bw / 2, h) : 0;
      const tip = `${hourly ? `${c.d.slice(5, 10)} ${label(c.d)}` : label(c.d)} · ${p.icon} ${p.n} ${p.label} of ${c.n}`;
      bars += isTop
        ? `<path class="mark" data-tip="${esc(tip)}" fill="${p.color}" d="M${x},${top + h} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${top + h} Z"/>`
        : `<rect class="mark" data-tip="${esc(tip)}" fill="${p.color}" x="${x}" y="${top}" width="${bw}" height="${h}"/>`;
      base += p.n;
    });
    const every = Math.ceil(all.length / 8);
    if (i % every === 0 || i === all.length - 1) bars += `<text class="axis" x="${x + bw / 2}" y="${H - 8}" text-anchor="middle">${label(c.d)}</text>`;
  });
  const present = OUTCOMES.filter((o) => counts.some((c) => c.parts.find((p) => p.key === o.key).n > 0));
  const legend = present.map((o) => `<span class="key"><i style="background:${o.color}"></i>${o.icon} ${esc(o.label)}</span>`).join('');
  return `<section class="card wide"><h2>Tasks by ${hourly ? 'hour' : 'day'}</h2><div class="legend">${legend}</div>
<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Tasks started per ${hourly ? 'hour' : 'day'}, stacked by outcome">${grid}<line class="base" x1="${L}" x2="${W}" y1="${y(0)}" y2="${y(0)}"/>${bars}</svg></section>`;
}

/** Horizontal bars, one series: a label, a bar, its value. */
function barRows(rows, { format = String, max } = {}) {
  const top = max ?? Math.max(1, ...rows.map((r) => r.value));
  return `<div class="rows">${rows
    .map(
      (r) =>
        `<div class="row" data-tip="${esc(r.tip || `${r.label}: ${format(r.value)}`)}"><span class="row-label">${esc(r.label)}</span><span class="track"><span class="bar" style="width:${Math.max(r.value > 0 ? 1 : 0, (r.value / top) * 100)}%;background:${r.color || 'var(--series-1)'}"></span></span><span class="row-value">${esc(format(r.value))}</span></div>`,
    )
    .join('')}</div>`;
}

/** The gate against no gate: verified and false "done", as shares, side by side. */
function modes(s) {
  const here = Object.entries(s.byMode || {}).filter(([, m]) => m.tasks > 0);
  if (here.length < 2) return '';
  const color = { gate: 'var(--series-1)', shadow: 'var(--series-2)', off: 'var(--series-3)' };
  const legend = here.map(([m]) => `<span class="key"><i style="background:${color[m]}"></i>${esc(MODES[m] || m)}</span>`).join('');
  const group = (label, f) => `<div class="group"><div class="group-label">${esc(label)}</div>${barRows(
    here.map(([m, x]) => ({ label: MODES[m] || m, value: f(x) ?? 0, color: color[m], tip: `${MODES[m] || m} · ${label}: ${pct(f(x))} of ${x.tasks} tasks` })),
    { format: pct, max: 1 },
  )}</div>`;
  const table = `<table><thead><tr><th>mode</th><th>tasks</th><th>verified</th><th>first try</th><th>false "done"</th><th>sent back / task</th><th>tokens / verified</th><th>Claude working</th></tr></thead><tbody>${here
    .map(([m, x]) => `<tr><td>${esc(MODES[m] || m)}</td><td>${x.tasks}</td><td>${pct(x.verifiedRate)}</td><td>${x.firstTry}/${x.finished}</td><td>${pct(x.falseDone)}</td><td>${one(x.sentBack)}</td><td>${tok(x.tokensPerVerified)}</td><td>${dur(x.activeMs)}</td></tr>`)
    .join('')}</tbody></table>`;
  return `<section class="card wide"><h2>Gate on vs shadow</h2>${m(s) ? `<p class="note">${m(s)}</p>` : ''}<div class="legend">${legend}</div><div class="groups">${group('verified', (x) => x.verifiedRate)}${group('said finished while checks failed', (x) => x.falseDone)}</div>${table}</section>`;
}
const m = (s) => {
  const c = s.consistency || {};
  const parts = Object.entries(c)
    .filter(([, x]) => x && x.runs > 1)
    .map(([mode, x]) => {
      const ks = Object.keys(x.passK || {}).map(Number).sort((a, b) => a - b);
      const k = ks.at(-1);
      return `${MODES[mode] || mode}: pass^1 ${pct(x.passK['1'])}, pass^${k} ${pct(x.passK[String(k)])}`;
    });
  return parts.length ? esc(parts.join(' · ')) : '';
};

/** Where the person stepped in, and where the gate did. */
function steppedIn(s) {
  const i = s.interventions || {};
  const rows = [
    { label: 'corrections in your words', value: i.corrections || 0 },
    { label: 'claims of finished you rejected', value: s.rejectedDone || 0 },
    { label: 'you edited its files', value: i.humanEdits || 0 },
    { label: 'you stopped it (Esc)', value: i.interrupts || 0 },
    { label: 'nudges ("continue")', value: i.nudges || 0 },
    { label: 'other follow-ups', value: i.answers || 0 },
  ];
  const gate = Math.round((s.sentBack?.perTask || 0) * (s.tasks?.total || 0));
  return `<section class="card"><h2>Where you stepped in</h2><p class="note">${one(i.perTask)} per task · the gate sent Claude back ${gate}×</p>${barRows(rows)}</section>`;
}

/** What the work cost: tokens and time per task, as a strip of tasks. */
function cost(s, list) {
  const done = list.filter((t) => sumTokens(t.tokens) > 0);
  if (!done.length) return '';
  const W = 560, H = 150, L = 8, R = 8;
  const max = Math.max(...done.map((t) => sumTokens(t.tokens)));
  const x = (n) => L + ((W - L - R) * n) / max;
  const rows = OUTCOMES.filter((o) => done.some((t) => outcomeOf(t.outcome) === o.key));
  const band = (H - 30) / Math.max(1, rows.length);
  let dots = '';
  rows.forEach((o, r) => {
    const cy = 12 + band * r + band / 2;
    dots += `<text class="axis" x="${L}" y="${cy - 9}">${o.icon} ${esc(o.label)}</text>`;
    for (const t of done.filter((t) => outcomeOf(t.outcome) === o.key)) {
      const n = sumTokens(t.tokens);
      dots += `<circle class="mark dot" cx="${x(n)}" cy="${cy + 4}" r="5" fill="${o.color}" data-tip="${esc(`${o.icon} ${o.label} · ${tok(n)} tokens · ${dur(t.activeMs || t.wallMs)} · ${t.title.slice(0, 90)}`)}"/>`;
    }
  });
  const axis = `<line class="base" x1="${L}" x2="${W - R}" y1="${H - 18}" y2="${H - 18}"/><text class="axis" x="${L}" y="${H - 4}">0</text><text class="axis" x="${W - R}" y="${H - 4}" text-anchor="end">${tok(max)} tokens</text>`;
  return `<section class="card"><h2>Tokens per task</h2><p class="note">${tok(s.tokens?.perTask)} per task · ${tok(s.tokens?.perVerified)} per verified · ${pct(s.tokens?.cacheHit)} cached</p>
<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Tokens per task, one dot per task, by outcome">${dots}${axis}</svg></section>`;
}

function taskTable(list) {
  if (!list.length) return '';
  const rows = [...list]
    .sort((a, b) => String(b.start).localeCompare(String(a.start)))
    .slice(0, 200)
    .map((t) => {
      const o = OUTCOMES.find((x) => x.key === outcomeOf(t.outcome)) || OUTCOMES[4];
      return `<tr><td class="nowrap">${esc(String(t.start).slice(0, 16).replace('T', ' '))}</td><td class="nowrap"><i class="pip" style="background:${o.color}"></i>${o.icon} ${esc(o.label)}</td><td class="nowrap">${esc(MODES[t.mode] || t.mode || '')}</td><td class="title" title="${esc(t.title)}">${esc(t.title.slice(0, 110))}</td><td>${t.turns}</td><td>${tok(sumTokens(t.tokens))}</td><td>${dur(t.activeMs || t.wallMs)}</td><td>${t.sentBack || 0}</td><td>${(t.corrections || 0) + (t.rejected || 0)}</td><td class="nowrap">+${t.lines?.added ?? 0} −${t.lines?.removed ?? 0}</td></tr>`;
    })
    .join('');
  return `<section class="card wide"><h2>Tasks, newest first</h2><div class="scroll"><table><thead><tr><th>started</th><th>outcome</th><th>gate</th><th>task</th><th>turns</th><th>tokens</th><th>time</th><th>sent back</th><th>corrected</th><th>lines</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

/** The whole page, from what `sessionStats` returns. */
export function dashboardHtml(s, { title = 'every repository' } = {}) {
  const t = s.tasks || { total: 0 };
  const finished = (t.verified || 0) + (t.failing || 0) + (t.unchecked || 0);
  const list = s.list || [];
  const tiles = [
    tile('Verified', pct(s.verifiedRate), `${t.verified || 0} of ${finished} finished`),
    tile('False "done"', pct(s.falseDone?.rate), `${s.falseDone?.count || 0} of ${s.falseDone?.of || 0} claims`),
    tile('First try', finished ? `${s.firstTry?.count || 0}/${finished}` : '—', 'no send-back, no correction'),
    tile('Interventions', one(s.interventions?.perTask), 'per task'),
    tile('Tokens', tok(s.tokens?.perVerified || s.tokens?.perTask), s.tokens?.perVerified ? 'per verified task' : 'per task'),
    tile('Time', dur(s.time?.medianWallMs), 'median per task'),
  ].join('');
  const empty = t.total
    ? ''
    : `<section class="card wide empty"><h2>No tasks yet</h2><p>A task starts at the first turn that changes files. Type <code>/hstack</code> in a coding session.</p></section>`;
  const sub = `${title} · ${s.sessions || 0} session${s.sessions === 1 ? '' : 's'} · ${t.total || 0} task${t.total === 1 ? '' : 's'}`;
  return `<!DOCTYPE html>
<html lang="en" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>hstack metrics</title>
<style>
.viz-root{color-scheme:light;--surface-0:#f6f6f6;--surface-1:#ffffff;--text-primary:#191919;--text-secondary:#666666;--grid:#e7e7e7;--axis:#c2c2c2;--border:rgba(11,11,11,0.10);--series-1:#257de0;--series-2:#f47230;--series-3:#00b894;--good:#0aac23;--warning:#fbb315;--critical:#dc3c3d;--neutral:#c2c2c2;--track:#f0f0f0}
*{box-sizing:border-box}
body{margin:0;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}
.viz-root{background:var(--surface-0);color:var(--text-primary);min-height:100vh;padding:32px clamp(16px,4vw,48px)}
header{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin-bottom:20px}
h1{font-size:20px;font-weight:600;margin:0}
h2{font-size:14px;font-weight:600;margin:0 0 4px}
.sub,.note,.tile-sub,.tile-label,.axis-text{color:var(--text-secondary)}
.sub{font-size:13px}.note{font-size:12.5px;margin:0 0 12px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:12px}
.tile,.card{background:var(--surface-1);border:1px solid var(--border);border-radius:10px;padding:16px}
.tile-label{font-size:12px}.tile-value{font-size:28px;font-weight:600;margin:2px 0;font-variant-numeric:tabular-nums}.tile-sub{font-size:12px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:12px}
.wide{grid-column:1/-1}
svg{width:100%;height:auto;display:block;overflow:visible}
.grid{stroke:var(--grid);stroke-width:1}.base{stroke:var(--axis);stroke-width:1}
.axis{fill:var(--text-secondary);font-size:11px}
.mark{cursor:default}.mark:hover{opacity:.82}.dot{stroke:var(--surface-1);stroke-width:2}
.legend{display:flex;flex-wrap:wrap;gap:14px;margin:6px 0 10px;font-size:12px;color:var(--text-primary)}
.key i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
.rows{display:flex;flex-direction:column;gap:6px}
.row{display:grid;grid-template-columns:minmax(150px,52%) 1fr 48px;align-items:center;gap:10px;font-size:12.5px}
.row:hover .bar{opacity:.82}
.row-label{color:var(--text-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row-value{text-align:right;font-variant-numeric:tabular-nums}
.track{height:10px;background:var(--track);border-radius:4px;overflow:hidden}
.bar{display:block;height:100%;border-radius:0 4px 4px 0}
.groups{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;margin-bottom:14px}
.group-label{font-size:12px;color:var(--text-secondary);margin-bottom:6px}
table{width:100%;border-collapse:collapse;font-size:12.5px;font-variant-numeric:tabular-nums}
th{text-align:left;font-weight:500;color:var(--text-secondary);border-bottom:1px solid var(--axis);padding:6px 8px}
td{border-bottom:1px solid var(--grid);padding:6px 8px;vertical-align:top}
.scroll{max-height:520px;overflow:auto}
.title{max-width:520px}.nowrap{white-space:nowrap}
.pip{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
.empty p{margin:4px 0 0;color:var(--text-secondary);max-width:70ch}
code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--track);padding:1px 4px;border-radius:4px}
#tip{position:fixed;pointer-events:none;background:var(--text-primary);color:var(--surface-1);font-size:12px;padding:6px 8px;border-radius:6px;max-width:340px;opacity:0;transition:opacity .08s;z-index:9}
</style></head>
<body><div class="viz-root">
<header><h1>hstack metrics</h1><div class="sub">${esc(sub)}</div></header>
<div class="tiles">${tiles}</div>
<div class="cards">${empty}${byDay(list)}${modes(s)}${steppedIn(s)}${cost(s, list)}${taskTable(list)}</div>
<div id="tip" role="tooltip"></div>
</div>
<script>
const tip = document.getElementById('tip');
document.addEventListener('mousemove', (e) => {
  const el = e.target.closest && e.target.closest('[data-tip]');
  if (!el) { tip.style.opacity = 0; return; }
  tip.textContent = el.getAttribute('data-tip');
  const x = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8);
  const y = e.clientY + 16 + tip.offsetHeight > innerHeight ? e.clientY - tip.offsetHeight - 10 : e.clientY + 16;
  tip.style.left = x + 'px'; tip.style.top = y + 'px'; tip.style.opacity = 1;
});
</script>
</body></html>
`;
}
