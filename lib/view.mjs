// A journey as a page: the app's real screens, step by step, in a browser.
//
// A terminal is made of characters. hstack first tried to show a screenshot
// there anyway, as coloured blocks, and the person it was built for called the
// result blurry and then scrambled — rightly: how block characters are drawn
// is each terminal's own business, and most terminals cannot show an image at
// all. A browser can. So the pictures are shown where pictures can be shown:
// one self-contained file, opened with a key from the pane.
//
// Self-contained means it: the images are inside the file, nothing is fetched,
// and it still opens after the next test run has deleted the screenshots.

import { existsSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
// Past this the page would be slow to open; a journey's frames are a few
// dozen small pictures, so it is a guard, not a budget.
const MOST_BYTES = 40 * 1024 * 1024;

/**
 * What the page needs of the journeys, with every picture read into it once.
 *
 * `start` names the journey and step to open on. Steps that are plumbing and
 * passed are left out, as they are in the pane.
 */
export function viewData({ journeys, start = {}, title = '', at = '' }) {
  const images = [];
  const seen = new Map();
  let bytes = 0;
  const image = (file) => {
    if (!file) return undefined;
    if (seen.has(file)) return seen.get(file);
    let index;
    try {
      const mime = MIME[extname(file).toLowerCase()];
      if (mime && existsSync(file)) {
        const data = readFileSync(file);
        if (bytes + data.length <= MOST_BYTES) {
          bytes += data.length;
          index = images.push(`data:${mime};base64,${data.toString('base64')}`) - 1;
        }
      }
    } catch { /* a picture that cannot be read is a step without one */ }
    seen.set(file, index);
    return index;
  };

  const tests = [];
  for (const journey of journeys) {
    for (const t of journey.tests || []) {
      const steps = (t.steps || [])
        .filter((s) => !s.quiet || s.status === 'failed')
        .map((s) => ({
          n: s.n,
          words: s.words || s.title,
          ...(s.words && s.words !== s.title ? { code: s.title } : {}),
          status: s.status,
          ...(s.error ? { error: s.error } : {}),
          ...(image(s.frame) !== undefined ? { image: image(s.frame) } : {}),
        }));
      tests.push({
        id: t.id, title: t.title, status: t.status,
        ...(typeof t.ms === 'number' ? { ms: t.ms } : {}),
        ...(t.error ? { error: t.error } : {}),
        steps,
        ...(image(t.screen) !== undefined ? { screen: image(t.screen) } : {}),
        ...(t.proof ? { proof: t.proof } : {}),
      });
    }
  }
  const test = Math.max(0, tests.findIndex((t) => t.id === start.test));
  return { title, at, tests, images, start: { test, ...(typeof start.step === 'number' ? { step: start.step } : {}) } };
}

const PAGE = String.raw`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
  :root {
    --paper: #f5f6f8; --surface: #ffffff; --ink: #14161b; --quiet: #626a78; --rule: #dce0e7;
    --pass: #16794d; --fail: #bf2f28; --fail-wash: #fbeceb;
    --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Helvetica Neue", sans-serif;
    --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body { margin: 0; background: var(--paper); color: var(--ink); font: 15px/1.45 var(--sans); -webkit-font-smoothing: antialiased; }
  button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-align: left; }
  :focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; border-radius: 3px; }

  .page { display: grid; grid-template-columns: minmax(250px, 330px) minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); height: 100%; }
  header { grid-column: 1 / -1; display: flex; align-items: baseline; gap: 24px; padding: 20px 28px 16px; border-bottom: 1px solid var(--rule); background: var(--surface); }
  h1 { margin: 0; font-size: 21px; line-height: 1.25; font-weight: 620; letter-spacing: -0.01em; flex: 1; }
  .outcome { font-size: 14px; white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--quiet); }
  .outcome b { font-weight: 620; color: var(--pass); }
  .outcome.failed b { color: var(--fail); }

  .side { overflow: auto; padding: 18px 12px 28px 16px; border-right: 1px solid var(--rule); background: var(--surface); }
  .side h2 { margin: 22px 12px 6px; font-size: 13px; font-weight: 560; color: var(--quiet); }
  .side h2:first-child { margin-top: 2px; }
  .journeys, .steps { list-style: none; margin: 0; padding: 0; }
  .journeys button, .steps button { display: grid; grid-template-columns: 26px 1fr; gap: 0 6px; width: 100%; padding: 5px 12px 5px 8px; border-radius: 6px; border-left: 3px solid transparent; }
  .journeys button:hover, .steps button:hover { background: var(--paper); }
  .steps .n { color: var(--quiet); font-variant-numeric: tabular-nums; text-align: right; padding-right: 4px; }
  .steps .current, .journeys .current { background: var(--paper); border-left-color: var(--ink); font-weight: 600; }
  .steps .failed .words, .steps .failed .n { color: var(--fail); }
  .steps .failed.current { border-left-color: var(--fail); background: var(--fail-wash); }
  .steps .why { grid-column: 2; color: var(--fail); font-weight: 400; font-size: 13.5px; margin-top: 2px; }
  .steps .code { grid-column: 2; font: 12px/1.5 var(--mono); color: var(--quiet); font-weight: 400; margin-top: 2px; overflow-wrap: anywhere; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--pass); margin: 7px 0 0 10px; }
  .failed > .dot { background: var(--fail); }

  .seen { margin: 0; padding: 0 12px; display: grid; grid-template-columns: 52px 1fr; gap: 5px 8px; font-size: 14px; }
  .seen dt { color: var(--quiet); }
  .seen dd { margin: 0; overflow-wrap: anywhere; }
  .seen .bad { color: var(--fail); }
  .seen .none { color: var(--quiet); }

  main { display: grid; grid-template-rows: minmax(0, 1fr) auto auto; gap: 14px; padding: 22px 28px 20px; min-height: 0; min-width: 0; }
  .screen { min-height: 0; display: flex; align-items: center; justify-content: center; }
  .screen img { display: block; max-width: 100%; max-height: 100%; background: var(--surface); border: 1px solid var(--rule); border-radius: 8px; box-shadow: 0 1px 2px rgba(20, 22, 27, .06), 0 12px 32px -12px rgba(20, 22, 27, .22); }
  .screen p { color: var(--quiet); max-width: 46ch; text-align: center; }

  .caption { display: flex; align-items: baseline; gap: 16px; }
  .where { color: var(--quiet); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .now { flex: 1; margin: 0; font-size: 19px; line-height: 1.3; font-weight: 560; letter-spacing: -0.005em; }
  .now.failed { color: var(--fail); }
  .walk { display: flex; gap: 6px; }
  .walk button { width: 34px; height: 30px; border: 1px solid var(--rule); border-radius: 6px; background: var(--surface); text-align: center; font-size: 17px; line-height: 1; }
  .walk button:hover { border-color: var(--quiet); }

  /* The film: every step's screen in a row, the one being looked at ringed. */
  .film { display: flex; gap: 8px; overflow-x: auto; padding: 4px 2px 6px; }
  .film button { flex: 0 0 auto; width: 104px; border-radius: 5px; border: 1px solid var(--rule); background: var(--surface); overflow: hidden; position: relative; opacity: .72; }
  .film button:hover { opacity: 1; }
  .film img { display: block; width: 100%; aspect-ratio: 16 / 10; object-fit: cover; object-position: top left; }
  .film .blank { display: block; width: 100%; aspect-ratio: 16 / 10; background: var(--paper); }
  .film .n { position: absolute; left: 4px; bottom: 3px; font-size: 11px; font-variant-numeric: tabular-nums; background: rgba(255, 255, 255, .88); padding: 0 4px; border-radius: 3px; color: var(--ink); }
  .film .current { opacity: 1; outline: 2px solid var(--ink); outline-offset: 1px; }
  .film .failed { border-color: var(--fail); }
  .film .failed .n { background: var(--fail); color: #fff; }

  @media (max-width: 820px) {
    .page { grid-template-columns: 1fr; grid-template-rows: auto auto auto; height: auto; }
    .side { border-right: 0; border-top: 1px solid var(--rule); order: 3; }
    main { order: 2; }
    .screen img { max-height: 62vh; }
  }
</style>
<div class="page">
  <header><h1 id="title"></h1><div class="outcome" id="outcome"></div></header>
  <nav class="side" aria-label="Journey">
    <h2>Steps</h2>
    <ol class="steps" id="steps"></ol>
    <h2>What each observer saw</h2>
    <dl class="seen" id="seen"></dl>
    <div id="journeys"></div>
  </nav>
  <main>
    <div class="screen" id="screen"></div>
    <div class="caption">
      <span class="where" id="where"></span>
      <p class="now" id="now"></p>
      <div class="walk"><button id="back" aria-label="Previous step">‹</button><button id="next" aria-label="Next step">›</button></div>
    </div>
    <div class="film" id="film" aria-label="Every step's screen"></div>
  </main>
</div>
<script type="application/json" id="data">__DATA__</script>
<script>
  const data = JSON.parse(document.getElementById('data').textContent);
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const isBad = (t) => t.status !== 'passed' && t.status !== 'skipped';
  const seconds = (ms) => ms === undefined ? '' : ms < 9950 ? (ms / 1000).toFixed(1) + 's' : Math.round(ms / 1000) + 's';

  let at = data.start.test || 0;
  let pos = 0;

  // What can be looked at in a journey: each step, then where it ended.
  function stops(t) {
    const list = t.steps.map((s) => ({ step: s, image: s.image !== undefined ? s.image : t.screen }));
    if (t.screen !== undefined) list.push({ end: true, image: t.screen });
    return list;
  }

  function open(index, step) {
    at = index;
    const t = data.tests[at];
    const list = stops(t);
    const asked = step === undefined ? -1 : list.findIndex((x) => x.step && x.step.n === step);
    const failed = list.findIndex((x) => x.step && x.step.status === 'failed');
    pos = asked >= 0 ? asked : failed >= 0 ? failed : Math.max(0, list.length - 1);
    draw();
  }

  function go(to) {
    const list = stops(data.tests[at]);
    if (!list.length) return;
    pos = (to + list.length) % list.length;
    draw();
  }

  function draw() {
    const t = data.tests[at];
    const list = stops(t);
    const now = list[pos];
    document.title = t.title;
    $('title').textContent = t.title;
    const outcome = $('outcome');
    outcome.className = 'outcome' + (isBad(t) ? ' failed' : '');
    outcome.replaceChildren(el('b', '', isBad(t) ? 'Failed' : t.status === 'skipped' ? 'Skipped' : 'Passed'), document.createTextNode(t.ms === undefined ? '' : '  ' + seconds(t.ms)));

    // Other journeys of the same run, when there are any.
    const journeys = $('journeys');
    journeys.replaceChildren();
    if (data.tests.length > 1) {
      journeys.append(el('h2', '', 'Other journeys in this run'));
      const ul = el('ul', 'journeys');
      data.tests.forEach((other, i) => {
        if (i === at) return;
        const b = el('button', isBad(other) ? 'failed' : '');
        b.append(el('span', 'dot'), el('span', '', other.title));
        b.onclick = () => open(i);
        const li = el('li'); li.append(b); ul.append(li);
      });
      journeys.append(ul);
    }

    const steps = $('steps');
    steps.replaceChildren();
    t.steps.forEach((s, i) => {
      const b = el('button', (now && now.step === s ? 'current ' : '') + (s.status === 'failed' ? 'failed' : ''));
      b.append(el('span', 'n', String(i + 1)), el('span', 'words', s.words));
      if (s.status === 'failed' && s.error) b.append(el('span', 'why', s.error));
      if (s.status === 'failed' && s.code) b.append(el('span', 'code', s.code));
      b.onclick = () => go(i);
      if (now && now.step === s) b.setAttribute('aria-current', 'step');
      const li = el('li'); li.append(b); steps.append(li);
    });
    if (!t.steps.length) steps.append(el('li', 'none', t.error || 'This journey recorded no steps.'));

    // The three observers, in their own words.
    const seen = $('seen');
    seen.replaceChildren();
    const row = (name, text, cls) => { seen.append(el('dt', '', name), el('dd', cls || '', text)); };
    row('Screen', t.screen !== undefined ? 'Final screen recorded' : 'No screenshot', t.screen !== undefined ? '' : 'none');
    const api = t.proof && t.proof.api;
    if (!api) row('API', 'Not recorded', 'none');
    else {
      const held = api.asserted.filter((a) => a.ok);
      const broke = isBad(t) ? api.asserted.find((a) => !a.ok) : undefined;
      const caught = api.asserted.length - held.length;
      const calls = '  (' + api.calls + (api.calls === 1 ? ' call' : ' calls') + (api.serverErrors ? ', ' + api.serverErrors + ' server error' + (api.serverErrors === 1 ? '' : 's') : '') + ')';
      if (broke) row('API', broke.method + ' ' + (broke.url || broke.pattern || '') + ' expected ' + broke.expected + ', got ' + (broke.actual === null || broke.actual === undefined ? 'no such call' : broke.actual) + calls, 'bad');
      else if (held.length) row('API', held.map((a) => a.method + ' ' + (a.url || '') + ' answered ' + a.expected).join(', ') + calls);
      else if (caught) row('API', caught + ' false claim' + (caught === 1 ? '' : 's') + ' caught, as the test meant' + calls, 'none');
      else row('API', 'Nothing asserted' + calls, 'none');
    }
    const store = t.proof && t.proof.data;
    if (!store) row('Data', 'Not recorded', 'none');
    else {
      const stored = store.stored.filter((d) => d.ok);
      const lost = isBad(t) ? store.stored.find((d) => !d.ok) : undefined;
      if (lost) row('Data', lost.path + ' was not stored (' + lost.status + ')', 'bad');
      else if (stored.length) row('Data', stored.map((d) => d.path).join(', ') + ' stored');
      else row('Data', store.reads.length ? store.reads.length + ' read, nothing asserted' : 'Nothing read back', 'none');
    }

    // The screen being looked at.
    const screen = $('screen');
    screen.replaceChildren();
    const sentence = !now ? '' : now.end ? 'Where the journey ended' : now.step.words;
    if (now && now.image !== undefined) {
      const img = el('img');
      img.src = data.images[now.image];
      img.alt = 'The page: ' + sentence;
      screen.append(img);
    } else {
      screen.append(el('p', '', list.length
        ? 'No picture was recorded for this step. The film needs the three-channel fixture and Chromium.'
        : 'This journey recorded no screens. Run it through hstack prove to record them.'));
    }
    $('where').textContent = !now ? '' : now.end ? 'End' : (t.steps.indexOf(now.step) + 1) + ' of ' + t.steps.length;
    const caption = $('now');
    caption.className = 'now' + (now && now.step && now.step.status === 'failed' ? ' failed' : '');
    caption.textContent = sentence;

    // The film strip.
    const film = $('film');
    film.replaceChildren();
    list.forEach((x, i) => {
      const b = el('button', (i === pos ? 'current ' : '') + (x.step && x.step.status === 'failed' ? 'failed' : ''));
      b.setAttribute('aria-label', x.end ? 'Where the journey ended' : 'Step ' + (i + 1) + ': ' + x.step.words);
      if (x.image !== undefined) { const img = el('img'); img.src = data.images[x.image]; img.alt = ''; img.loading = 'lazy'; b.append(img); }
      else b.append(el('span', 'blank'));
      b.append(el('span', 'n', x.end ? 'end' : String(i + 1)));
      b.onclick = () => go(i);
      film.append(b);
      if (i === pos) requestAnimationFrame(() => b.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    });
  }

  $('back').onclick = () => go(pos - 1);
  $('next').onclick = () => go(pos + 1);
  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'ArrowRight' || e.key === 'j' || e.key === '.') { go(pos + 1); e.preventDefault(); }
    else if (e.key === 'ArrowLeft' || e.key === 'k' || e.key === ',') { go(pos - 1); e.preventDefault(); }
    else if (e.key === 'Home') { go(0); e.preventDefault(); }
    else if (e.key === 'End') { go(stops(data.tests[at]).length - 1); e.preventDefault(); }
  });

  if (data.tests.length) open(at, data.start.step);
  else { $('title').textContent = 'No journey has run here yet'; $('screen').append(el('p', '', 'Screens appear here after a journey runs through hstack prove.')); }
</script>
</html>
`;

const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** The whole page, as one string. */
export function viewHtml(data) {
  // Inside a script element, only `<` can end it early; as < it cannot.
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  const title = data.tests[data.start.test]?.title || data.title || 'hstack';
  return PAGE.replace('__TITLE__', () => escapeHtml(title)).replace('__DATA__', () => json);
}
