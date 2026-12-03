// A journey as a page: the app's real screens, step by step, in a browser.
//
// A terminal is made of characters. hstack first tried to show a screenshot
// there anyway, as coloured blocks, and the person it was built for called the
// result blurry and then scrambled — rightly: how block characters are drawn
// is each terminal's own business, and most terminals cannot show an image at
// all. A browser can. So the pictures are shown where pictures can be shown.
//
// The first page was one file, written when asked for and opened from disk: a
// snapshot, out of date as soon as the next journey ran, at an address
// beginning file://. It is now served — by lib/serve.mjs, to this machine
// only — and follows the journeys as they run. This module is what is served:
// the data, and the page's three parts.

import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { extname } from 'node:path';

export const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

/**
 * What the page needs of the journeys, and the pictures it may ask for.
 *
 * A picture is named by a hash of which file it is and when it was written:
 * the page is never told a path, and can ask only for a name `files` holds.
 * The name changes when the file does, so a picture can be cached for good.
 *
 * Steps that are plumbing and passed are left out, as they are in the pane.
 */
export function viewData({ journeys, title = '', run = '' }) {
  const files = new Map();
  const named = new Map();
  const image = (file) => {
    if (!file) return undefined;
    if (named.has(file)) return named.get(file);
    let id;
    try {
      const is = statSync(file);
      if (MIME[extname(file).toLowerCase()] && is.isFile()) {
        id = createHash('sha256').update(`${file}\0${is.mtimeMs}\0${is.size}`).digest('hex').slice(0, 16);
        files.set(id, file);
      }
    } catch { /* a picture that cannot be read is a step without one */ }
    named.set(file, id);
    return id;
  };

  const tests = [];
  const listed = new Set();
  for (const journey of journeys) {
    for (const t of journey.tests || []) {
      // The run Claude made comes first; the same journey from an older run
      // of the gate is the same journey, less recent.
      if (listed.has(t.id)) continue;
      listed.add(t.id);
      const steps = (t.steps || [])
        .filter((s) => !s.quiet || s.status === 'failed')
        .map((s) => ({
          n: s.n,
          words: s.words || s.title,
          ...(s.words && s.words !== s.title ? { code: s.title } : {}),
          status: s.status,
          ...(typeof s.ms === 'number' ? { ms: s.ms } : {}),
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
  return { data: { title, run, tests }, files };
}

export const PAGE = String.raw`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>hstack</title>
<link rel="stylesheet" href="app.css">
<div class="page">
  <header>
    <div class="what">
      <p class="project" id="project"></p>
      <h1 id="title"></h1>
    </div>
    <p class="outcome" id="outcome"></p>
    <p class="live" id="live"><i></i><span id="when"></span></p>
  </header>
  <nav class="side" aria-label="The journey, step by step">
    <ol class="steps" id="steps"></ol>
    <dl class="seen" id="seen"></dl>
    <div id="journeys"></div>
  </nav>
  <main>
    <div class="screen" id="screen"></div>
    <div class="caption">
      <button class="play" id="play" aria-label="Play the journey"></button>
      <p class="now" id="now"></p>
      <span class="where" id="where"></span>
    </div>
    <div class="track" id="track" role="group" aria-label="Every step of the journey"></div>
  </main>
</div>
<script src="app.js"></script>
</html>
`;

export const STYLE = String.raw`
:root {
  --paper: #f3f4f6; --surface: #ffffff; --ink: #14161b; --quiet: #5c6472; --faint: #8b93a1; --rule: #dfe3ea; --rule-strong: #c5cbd6;
  --pass: #12764a; --fail: #be2d26; --fail-wash: #fbeceb; --busy: #8a5a00;
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Helvetica Neue", sans-serif;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 15px/1.45 var(--sans); -webkit-font-smoothing: antialiased; }
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-align: left; }
p { margin: 0; }
:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; border-radius: 3px; }

.page { display: grid; grid-template-columns: minmax(260px, 330px) minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); height: 100%; }

header { grid-column: 1 / -1; display: flex; align-items: flex-end; gap: 28px; padding: 20px 28px 17px; background: var(--surface); border-bottom: 1px solid var(--rule); }
.what { flex: 1; min-width: 0; }
.project { font-size: 13px; color: var(--faint); margin-bottom: 1px; }
h1 { margin: 0; font-size: 23px; line-height: 1.22; font-weight: 640; letter-spacing: -0.014em; text-wrap: balance; }
.outcome, .live { white-space: nowrap; font-size: 14px; font-variant-numeric: tabular-nums; color: var(--quiet); padding-bottom: 2px; }
.outcome b { font-weight: 640; color: var(--pass); margin-right: 7px; }
.outcome.failed b { color: var(--fail); }
.outcome.running b { color: var(--busy); }
.live { color: var(--faint); display: flex; align-items: center; gap: 8px; }
.live i { width: 7px; height: 7px; border-radius: 50%; background: var(--rule-strong); }
.live.on i { background: var(--pass); }
.live.fresh i { animation: heard 1.3s ease-out 1; }
@keyframes heard { from { box-shadow: 0 0 0 0 rgba(18, 118, 74, .55); } to { box-shadow: 0 0 0 10px rgba(18, 118, 74, 0); } }

.side { overflow: auto; padding: 14px 12px 28px 16px; background: var(--surface); border-right: 1px solid var(--rule); }
.steps, .journeys { list-style: none; margin: 0; padding: 0; }
.steps button, .journeys button { display: grid; grid-template-columns: 24px minmax(0, 1fr); column-gap: 8px; width: 100%; padding: 5px 12px 5px 6px; border-radius: 6px; border-left: 3px solid transparent; }
.steps button:hover, .journeys button:hover { background: var(--paper); }
.steps .n { color: var(--faint); font-variant-numeric: tabular-nums; text-align: right; }
.steps .current { background: var(--paper); border-left-color: var(--ink); font-weight: 620; }
.steps .current .n { color: var(--ink); }
.steps .failed .words, .steps .failed .n { color: var(--fail); }
.steps .failed.current { background: var(--fail-wash); border-left-color: var(--fail); }
.steps .running .words { color: var(--busy); }
.steps .why { grid-column: 2; color: var(--fail); font-weight: 400; font-size: 13.5px; margin-top: 2px; overflow-wrap: anywhere; }
.steps .code { grid-column: 2; font: 12px/1.5 var(--mono); color: var(--quiet); font-weight: 400; margin-top: 3px; overflow-wrap: anywhere; }
.steps .none { padding: 5px 12px; color: var(--quiet); }

.seen { margin: 16px 12px 0 9px; padding-top: 14px; border-top: 1px solid var(--rule); display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: 6px 8px; font-size: 14px; }
.seen dt { color: var(--faint); }
.seen dd { margin: 0; overflow-wrap: anywhere; }
.seen .bad { color: var(--fail); }
.seen .none { color: var(--faint); }

.side h2 { margin: 22px 12px 6px 9px; padding-top: 14px; border-top: 1px solid var(--rule); font-size: 13px; font-weight: 500; color: var(--faint); }
.journeys .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--pass); margin: 7px 0 0 12px; }
.journeys .failed .dot { background: var(--fail); }
.journeys .running .dot { background: var(--busy); }

main { display: grid; grid-template-rows: minmax(0, 1fr) auto auto; gap: 14px; padding: 24px 32px 22px; min-height: 0; min-width: 0; }
.screen { min-height: 0; display: grid; place-items: center; }
.screen img { grid-area: 1 / 1; display: block; max-width: 100%; max-height: 100%; background: var(--surface); border-radius: 8px; box-shadow: 0 0 0 1px var(--rule), 0 1px 2px rgba(20, 22, 27, .05), 0 18px 40px -18px rgba(20, 22, 27, .28); }
.screen img.leaving { opacity: 0; transition: opacity .16s ease-out; }
.screen p { color: var(--quiet); max-width: 44ch; text-align: center; text-wrap: balance; }

.caption { display: flex; align-items: center; gap: 14px; min-height: 36px; }
.play { width: 34px; height: 34px; flex: none; border-radius: 50%; background: var(--surface); box-shadow: 0 0 0 1px var(--rule-strong); display: grid; place-items: center; }
.play:hover { box-shadow: 0 0 0 1px var(--quiet); }
.play::before { content: ""; display: block; margin-left: 3px; border-style: solid; border-width: 6px 0 6px 10px; border-color: transparent transparent transparent var(--ink); }
.play.on::before { margin: 0; border: 0; width: 10px; height: 12px; background: linear-gradient(90deg, var(--ink) 0 3.5px, transparent 3.5px 6.5px, var(--ink) 6.5px 10px); }
.play[hidden] { display: none; }
.now { flex: 1; min-width: 0; font-size: 19px; line-height: 1.3; font-weight: 580; letter-spacing: -0.008em; }
.now.failed { color: var(--fail); }
.where { color: var(--faint); font-variant-numeric: tabular-nums; white-space: nowrap; }

/* The journey as a strip of its own screens: where one is, and one press to anywhere. */
.track { display: flex; gap: 6px; overflow-x: auto; padding: 3px 3px 7px; scrollbar-width: thin; touch-action: pan-x; }
.track button { flex: 0 0 auto; width: 96px; border-radius: 5px; background: var(--surface); box-shadow: 0 0 0 1px var(--rule); overflow: hidden; position: relative; opacity: .62; transition: opacity .12s; }
.track button:hover { opacity: 1; }
.track img, .track .blank { display: block; width: 100%; aspect-ratio: 16 / 10; }
.track img { object-fit: cover; object-position: top left; }
.track .blank { background: var(--paper); }
.track .n { position: absolute; left: 4px; bottom: 4px; font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; padding: 0 5px; border-radius: 3px; background: rgba(255, 255, 255, .92); color: var(--ink); }
.track .current { opacity: 1; box-shadow: 0 0 0 2px var(--ink); }
.track .failed { box-shadow: 0 0 0 1px var(--fail); opacity: 1; }
.track .failed.current { box-shadow: 0 0 0 2px var(--fail); }
.track .failed .n { background: var(--fail); color: #fff; }
.track:empty { display: none; }

@media (prefers-reduced-motion: reduce) { .screen img.leaving, .track button { transition: none; } .live.fresh i { animation: none; } }
@media (max-width: 860px) {
  /* One column, the picture first: it is what the page is for. */
  .page { display: flex; flex-direction: column; height: auto; }
  header { flex-wrap: wrap; align-items: baseline; gap: 6px 20px; }
  .what { flex-basis: 100%; }
  main { padding: 18px 16px; }
  .side { order: 1; border-right: 0; border-top: 1px solid var(--rule); }
  .screen img { max-height: 64vh; }
}
`;

export const SCRIPT = String.raw`
'use strict';
var $ = function (id) { return document.getElementById(id); };
var el = function (tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
var isBad = function (t) { return t.status !== 'passed' && t.status !== 'skipped' && t.status !== 'running'; };
var seconds = function (ms) { return ms === undefined ? '' : ms < 9950 ? (ms / 1000).toFixed(1) + 's' : Math.round(ms / 1000) + 's'; };

var data = { title: '', run: '', rev: '', tests: [] };
var test = null;       // the journey on show, by id
var pos = 0;           // which of its stops
var picked = false;    // the person chose where to look: a change does not move them
var playing = null;
var heard = 0;
var isLinked = false;

// What there is to look at in a journey: each step, then where it ended.
function stops(t) {
  var list = t.steps.map(function (s) { return { step: s, image: s.image !== undefined ? s.image : t.screen }; });
  if (t.screen !== undefined) list.push({ end: true, image: t.screen });
  return list;
}
function current() {
  for (var i = 0; i < data.tests.length; i += 1) if (data.tests[i].id === test) return data.tests[i];
  return data.tests[0];
}

// Which journey to look at when nobody has said: one that failed, else the
// one running now, else the first.
function best() {
  var failed = null, running = null;
  data.tests.forEach(function (t) {
    if (!failed && isBad(t)) failed = t;
    if (!running && t.status === 'running') running = t;
  });
  return failed || running || data.tests[0] || null;
}

// Where in it to look when nobody has said: the step that failed, else the latest.
function settle(t, step) {
  var list = stops(t);
  var asked = -1, failed = -1;
  list.forEach(function (x, i) {
    if (x.step && step !== undefined && x.step.n === step) asked = i;
    if (x.step && x.step.status === 'failed' && failed < 0) failed = i;
  });
  return asked >= 0 ? asked : failed >= 0 ? failed : Math.max(0, list.length - 1);
}

function show(id, step, byHand) {
  var t = null;
  data.tests.forEach(function (x) { if (x.id === id) t = x; });
  t = t || data.tests[0];
  if (!t) return draw();
  test = t.id;
  pos = settle(t, step);
  picked = Boolean(byHand);
  draw();
}

function go(to, byHand) {
  var t = current();
  if (!t) return;
  var n = stops(t).length;
  if (!n) return;
  pos = Math.max(0, Math.min(n - 1, to));
  if (byHand) picked = true;
  draw();
}

function play(on) {
  if (!on && !playing) return;
  clearInterval(playing);
  playing = null;
  var t = current();
  if (on && t) {
    if (pos >= stops(t).length - 1) pos = 0;
    picked = true;
    draw();
    playing = setInterval(function () {
      var now = current();
      if (!now || pos >= stops(now).length - 1) return play(false);
      pos += 1;
      draw();
    }, 950);
  }
  $('play').className = 'play' + (playing ? ' on' : '');
  $('play').setAttribute('aria-label', playing ? 'Pause' : 'Play the journey');
}

function swap(holder, src, alt) {
  var old = holder.querySelector('img:not(.leaving)');
  if (old && old.getAttribute('src') === src) { old.alt = alt; return; }
  var img = el('img');
  img.src = src;
  img.alt = alt;
  Array.prototype.forEach.call(holder.querySelectorAll('p'), function (p) { p.remove(); });
  holder.append(img);
  if (old) { old.className = 'leaving'; setTimeout(function () { old.remove(); }, 180); }
}

function says(holder, text) {
  var p = holder.querySelector('p');
  if (p && p.textContent === text && !holder.querySelector('img')) return;
  holder.replaceChildren(el('p', '', text));
}

function draw() {
  var t = current();
  $('project').textContent = data.title;
  if (!t) {
    document.title = data.title ? data.title + ' — hstack' : 'hstack';
    $('title').textContent = 'No journey has run here yet';
    $('outcome').replaceChildren();
    $('steps').replaceChildren(); $('seen').replaceChildren(); $('journeys').replaceChildren(); $('track').replaceChildren();
    says($('screen'), 'When Claude runs a journey, its steps and screens appear here by themselves.');
    $('where').textContent = ''; $('now').textContent = ''; $('play').hidden = true;
    return;
  }
  var list = stops(t);
  pos = Math.max(0, Math.min(pos, Math.max(0, list.length - 1)));
  var now = list[pos];
  document.title = t.title;
  $('title').textContent = t.title;
  var outcome = $('outcome');
  outcome.className = 'outcome' + (isBad(t) ? ' failed' : t.status === 'running' ? ' running' : '');
  outcome.replaceChildren(el('b', '', t.status === 'running' ? 'Running' : isBad(t) ? 'Failed' : t.status === 'skipped' ? 'Skipped' : 'Passed'), document.createTextNode(seconds(t.ms)));

  var steps = $('steps');
  steps.replaceChildren();
  t.steps.forEach(function (s, i) {
    var isHere = Boolean(now && now.step === s);
    var b = el('button', (isHere ? 'current ' : '') + (s.status === 'failed' ? 'failed' : s.status === 'running' ? 'running' : ''));
    b.append(el('span', 'n', String(i + 1)), el('span', 'words', s.words));
    if (s.status === 'failed' && s.error) b.append(el('span', 'why', s.error));
    if (s.status === 'failed' && s.code) b.append(el('span', 'code', s.code));
    b.onclick = function () { play(false); go(i, true); };
    if (isHere) b.setAttribute('aria-current', 'step');
    var li = el('li'); li.append(b); steps.append(li);
    if (isHere) requestAnimationFrame(function () { b.scrollIntoView({ block: 'nearest' }); });
  });
  if (!t.steps.length) steps.append(el('li', 'none', t.error || (t.status === 'running' ? 'Starting.' : 'This journey recorded no steps.')));

  // The three observers, each in its own words.
  var seen = $('seen');
  seen.replaceChildren();
  var row = function (name, text, cls) { seen.append(el('dt', '', name), el('dd', cls || '', text)); };
  var wait = t.status === 'running' ? 'Still running' : null;
  row('Screen', t.screen !== undefined ? 'Final screen recorded' : wait || 'No screenshot', t.screen !== undefined ? '' : 'none');
  var api = t.proof && t.proof.api;
  if (!api) row('API', wait || 'Not recorded', 'none');
  else {
    var held = api.asserted.filter(function (a) { return a.ok; });
    var broke = isBad(t) ? api.asserted.filter(function (a) { return !a.ok; })[0] : undefined;
    var caught = api.asserted.length - held.length;
    var calls = ' (' + api.calls + (api.calls === 1 ? ' call' : ' calls') + (api.serverErrors ? ', ' + api.serverErrors + ' server error' + (api.serverErrors === 1 ? '' : 's') : '') + ')';
    if (broke) row('API', broke.method + ' ' + (broke.url || broke.pattern || '') + ' expected ' + broke.expected + ', got ' + (broke.actual === null || broke.actual === undefined ? 'no such call' : broke.actual) + calls, 'bad');
    else if (held.length) row('API', held.map(function (a) { return a.method + ' ' + (a.url || '') + ' answered ' + a.expected; }).join(', ') + calls);
    else if (caught) row('API', caught + ' false claim' + (caught === 1 ? '' : 's') + ' caught, as the test meant' + calls, 'none');
    else row('API', 'Nothing asserted' + calls, 'none');
  }
  var store = t.proof && t.proof.data;
  if (!store) row('Data', wait || 'Not recorded', 'none');
  else {
    var stored = store.stored.filter(function (d) { return d.ok; });
    var lost = isBad(t) ? store.stored.filter(function (d) { return !d.ok; })[0] : undefined;
    if (lost) row('Data', lost.path + ' was not stored (' + lost.status + ')', 'bad');
    else if (stored.length) row('Data', stored.map(function (d) { return d.path; }).join(', ') + ' stored');
    else row('Data', store.reads.length ? store.reads.length + ' read, nothing asserted' : 'Nothing read back', 'none');
  }

  // The other journeys of the run, when there are any.
  var journeys = $('journeys');
  journeys.replaceChildren();
  if (data.tests.length > 1) {
    journeys.append(el('h2', '', 'Other journeys in this run'));
    var ul = el('ul', 'journeys');
    data.tests.forEach(function (other) {
      if (other.id === t.id) return;
      var b = el('button', isBad(other) ? 'failed' : other.status === 'running' ? 'running' : '');
      b.append(el('span', 'dot'), el('span', '', other.title));
      b.onclick = function () { play(false); show(other.id, undefined, true); };
      var li = el('li'); li.append(b); ul.append(li);
    });
    journeys.append(ul);
  }

  // The screen being looked at, and what was happening on it.
  var sentence = !now ? '' : now.end ? 'Where the journey ended' : now.step.words;
  if (now && now.image !== undefined) swap($('screen'), 'img/' + now.image, 'The page: ' + sentence);
  else says($('screen'), t.status === 'running'
    ? 'The journey is running. Its screens arrive when it ends.'
    : list.length
      ? 'No picture was recorded for this step. The film needs the three-channel fixture and Chromium.'
      : 'This journey recorded no screens.');
  var isFailedHere = Boolean(now && now.step && now.step.status === 'failed');
  $('now').className = 'now' + (isFailedHere ? ' failed' : '');
  $('now').textContent = sentence;
  $('where').textContent = !now ? '' : now.end ? 'End' : (t.steps.indexOf(now.step) + 1) + ' of ' + t.steps.length;
  // Playing is for pictures: with none yet, there is nothing to play.
  var hasPictures = list.some(function (x) { return x.image !== undefined; });
  $('play').hidden = list.length < 2 || !hasPictures;
  if ($('play').hidden) play(false);

  var track = $('track');
  track.replaceChildren();
  if (hasPictures) list.forEach(function (x, i) {
    var b = el('button', (i === pos ? 'current ' : '') + (x.step && x.step.status === 'failed' ? 'failed' : ''));
    b.setAttribute('aria-label', x.end ? 'Where the journey ended' : 'Step ' + (i + 1) + ': ' + x.step.words);
    if (i === pos) b.setAttribute('aria-current', 'step');
    if (x.image !== undefined) { var img = el('img'); img.src = 'img/' + x.image; img.alt = ''; img.loading = 'lazy'; img.draggable = false; b.append(img); }
    else b.append(el('span', 'blank'));
    b.append(el('span', 'n', x.end ? 'end' : String(i + 1)));
    b.onclick = function () { play(false); go(i, true); };
    track.append(b);
    if (i === pos) requestAnimationFrame(function () { b.scrollIntoView({ block: 'nearest', inline: 'nearest' }); });
  });

  // Where one is, in the address: a reload, or a link sent on, lands here.
  var at = '#' + encodeURIComponent(t.id) + (now && now.step ? '/' + now.step.n : '');
  if (picked && location.hash !== at) history.replaceState(null, '', at);
}

// "Live, updated 12s ago", kept true by a clock.
function ago() {
  var live = $('live');
  live.className = 'live' + (isLinked ? ' on' : '') + (live.className.indexOf('fresh') >= 0 ? ' fresh' : '');
  if (!heard) { $('when').textContent = 'Connecting'; return; }
  if (!isLinked) { $('when').textContent = 'Not connected. Open it again from the hstack pane.'; return; }
  var s = Math.round((Date.now() - heard) / 1000);
  $('when').textContent = s < 5 ? 'Live, just updated' : s < 90 ? 'Live, updated ' + s + 's ago' : s < 5400 ? 'Live, updated ' + Math.round(s / 60) + 'm ago' : 'Live, updated ' + Math.round(s / 3600) + 'h ago';
}

function asked() {
  var w = location.hash.replace(/^#/, '').split('/');
  return w[0] ? { test: decodeURIComponent(w[0]), step: w[1] ? Number(w[1]) : undefined } : null;
}

function load(isFirst) {
  return fetch('data', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (next) {
    var isNewRun = next.run !== data.run;
    data = next;
    heard = Date.now();
    var live = $('live');
    live.classList.remove('fresh'); void live.offsetWidth; live.classList.add('fresh');
    var want = isFirst ? asked() : null;
    if (want) show(want.test, want.step, true);
    // A new run is what there is to see: the page goes to it, and a place
    // picked in the last run is not a place in this one. The same run,
    // further on, is followed — unless the person is reading, who is left
    // where they are.
    else if (isNewRun || isFirst || !picked) {
      if (isNewRun) play(false);
      var t = best();
      show(t ? t.id : null, undefined, false);
    }
    else draw();
    ago();
  });
}

function follow() {
  var events = new EventSource('events');
  events.onopen = function () { isLinked = true; ago(); };
  // Each message is the revision the server holds: one this page does not
  // have — a step that ran, or everything since a connection was lost.
  events.onmessage = function (e) { isLinked = true; if (e.data !== data.rev) load(false).catch(function () {}); else ago(); };
  events.onerror = function () { isLinked = false; ago(); };
}

$('play').onclick = function () { play(!playing); };
addEventListener('keydown', function (e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  var t = current();
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { play(false); go(pos + 1, true); e.preventDefault(); }
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { play(false); go(pos - 1, true); e.preventDefault(); }
  else if (e.key === 'Home') { play(false); go(0, true); e.preventDefault(); }
  else if (e.key === 'End' && t) { play(false); go(stops(t).length - 1, true); e.preventDefault(); }
  else if (e.key === ' ' && (document.activeElement === document.body || document.activeElement === $('play'))) { play(!playing); e.preventDefault(); }
});
addEventListener('hashchange', function () { var want = asked(); if (want) { play(false); show(want.test, want.step, true); } });
setInterval(ago, 5000);
ago();
load(true).catch(function () {}).then(follow);
`;
