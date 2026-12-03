import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { isUp, readViewer, serve, VIEWER } from '../lib/serve.mjs';
import { PAGE, SCRIPT, STYLE, viewData } from '../lib/view.mjs';

const dir = mkdtempSync(join(tmpdir(), 'hstack-view-'));
const file = (name, bytes) => { const p = join(dir, name); writeFileSync(p, Buffer.from(bytes)); return p; };
const ONE = file('frame-0001.jpg', [0xff, 0xd8, 0xff, 1]);
const TWO = file('frame-0002.jpg', [0xff, 0xd8, 0xff, 2]);
const END = file('hstack-screen.png', [0x89, 0x50, 0x4e, 0x47]);

const saved = {
  id: 'a', title: 'a saved item reaches the screen', status: 'passed', ms: 310, screen: END,
  steps: [
    { n: 1, title: "page.goto('/')", words: 'go to /', status: 'passed', frame: ONE },
    { n: 2, title: "page.getByRole('button', { name: 'Save' }).click()", words: 'click "Save"', status: 'passed', frame: TWO },
    { n: 3, title: 'api: POST /api/items → 201', words: 'POST /api/items → 201', status: 'passed', frame: TWO },
    { n: 4, title: 'ui: final screen captured', words: 'final screen captured', quiet: true, status: 'passed', frame: TWO },
  ],
  proof: { api: { calls: 2, serverErrors: 0, asserted: [] }, data: { reads: [], stored: [] } },
};
const deleting = {
  id: 'b', title: 'deleting removes it', status: 'failed', ms: 5100, error: 'Expected: 0 · Received: 1',
  steps: [{ n: 5, title: 'cleanup: remove what this journey created', words: 'clean up: remove what this journey created', quiet: true, status: 'failed', error: 'still there', frame: join(dir, 'gone.jpg') }],
};
const journey = { tests: [saved, deleting] };

// ───────────────────────────────────────────── what the page is given

test('a picture is named, never located: the page is told no path', () => {
  const { data, files } = viewData({ journeys: [journey], title: 'app', run: 'r1' });
  assert.deepEqual([data.title, data.run, data.tests.length], ['app', 'r1', 2]);
  // Three files, each named once however many steps show it.
  assert.equal(files.size, 3);
  const [first, second, third] = data.tests[0].steps;
  assert.match(first.image, /^[0-9a-f]{16}$/);
  assert.equal(second.image, third.image);
  assert.notEqual(first.image, second.image);
  assert.deepEqual([files.get(first.image), files.get(second.image), files.get(data.tests[0].screen)], [ONE, TWO, END]);
  assert.equal(JSON.stringify(data).includes(dir), false, 'no path reaches the page');
  // A picture written again is another picture: its name is safe to cache for good.
  const before = first.image;
  appendFileSync(ONE, Buffer.from([9]));
  assert.notEqual(viewData({ journeys: [journey] }).data.tests[0].steps[0].image, before);
});

test('plumbing that passed is left out; plumbing that failed is not; a picture that is gone is no picture', () => {
  const { data } = viewData({ journeys: [journey] });
  assert.deepEqual(data.tests[0].steps.map((s) => s.words), ['go to /', 'click "Save"', 'POST /api/items → 201']);
  // The words a person reads, and the code only where it says something else.
  assert.equal(data.tests[0].steps[0].code, "page.goto('/')");
  assert.equal(data.tests[0].steps[2].code, 'api: POST /api/items → 201');
  const [cleanup] = data.tests[1].steps;
  assert.deepEqual([cleanup.words, cleanup.status, cleanup.error, 'image' in cleanup], ['clean up: remove what this journey created', 'failed', 'still there', false]);
});

test('the same journey from two runs is one journey: the newer run first', () => {
  const older = { tests: [{ ...saved, status: 'failed' }] };
  const { data } = viewData({ journeys: [journey, older] });
  assert.deepEqual(data.tests.map((t) => [t.id, t.status]), [['a', 'passed'], ['b', 'failed']]);
});

test('the page writes what a journey says as text, and carries none of it itself', () => {
  // A title or an error is whatever a test printed. Nothing in the script
  // can turn one into markup, and the markup holds no data to break out of.
  for (const way of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) assert.equal(SCRIPT.includes(way), false, way);
  assert.equal(/<script(?![^>]* src="app\.js")/.test(PAGE), false, 'no script but the served one');
  assert.match(PAGE, /<link rel="stylesheet" href="app\.css">/);
  assert.equal(/https?:\/\//.test(PAGE + STYLE), false, 'nothing is fetched from elsewhere');
  assert.doesNotThrow(() => new Function(SCRIPT));
});

// ───────────────────────────────────────────── the server

const state = () => mkdtempSync(join(tmpdir(), 'hstack-serve-'));
const text = async (url, init) => { const r = await fetch(url, init); return [r.status, await r.text()]; };

/** The `data:` lines of an event stream, one at a time. */
function listen(url) {
  const stop = new AbortController();
  const lines = [];
  const waiting = [];
  (async () => {
    const res = await fetch(url, { signal: stop.signal });
    let held = '';
    for await (const chunk of res.body) {
      held += Buffer.from(chunk).toString('utf8');
      for (let at = held.indexOf('\n'); at >= 0; at = held.indexOf('\n')) {
        const line = held.slice(0, at);
        held = held.slice(at + 1);
        if (line.startsWith('data: ')) (waiting.shift() || ((v) => lines.push(v)))(line.slice(6));
      }
    }
  })().catch(() => {});
  return {
    next: () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((resolve, reject) => { waiting.push(resolve); setTimeout(() => reject(new Error('no event arrived')), 4000).unref(); })),
    stop: () => stop.abort(),
  };
}

test('the viewer serves the journeys to this machine, and nothing else to anyone', async () => {
  const at = state();
  const up = await serve({ dir: at, read: () => ({ journeys: [journey], title: 'app', run: 'r1' }) });
  try {
    assert.match(up.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/);
    const page = await fetch(up.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'.*script-src 'self'.*frame-ancestors 'none'/);
    assert.deepEqual([page.headers.get('x-content-type-options'), page.headers.get('referrer-policy'), page.headers.get('cache-control')], ['nosniff', 'no-referrer', 'no-store']);
    assert.equal(await page.text(), PAGE);
    assert.deepEqual(await text(`${up.url}app.css`), [200, STYLE]);
    assert.deepEqual(await text(`${up.url}app.js`), [200, SCRIPT]);

    const data = await (await fetch(`${up.url}data`)).json();
    assert.deepEqual([data.title, data.run, data.tests.map((t) => t.id)], ['app', 'r1', ['a', 'b']]);
    assert.match(data.rev, /^[0-9a-f]{12}$/);

    // A picture, by the name the data gave it: the file's own bytes, kept for good.
    const picture = await fetch(`${up.url}img/${data.tests[0].steps[1].image}`);
    assert.deepEqual([picture.status, picture.headers.get('content-type'), picture.headers.get('cache-control')], [200, 'image/jpeg', 'private, max-age=31536000, immutable']);
    assert.deepEqual([...new Uint8Array(await picture.arrayBuffer())], [0xff, 0xd8, 0xff, 2]);

    // Everything else is refused: no address without the token, no name but
    // this machine's own, no path where a picture's name goes, no writing.
    const base = `http://127.0.0.1:${up.port}`;
    assert.equal((await text(`${base}/`))[0], 404);
    assert.equal((await text(`${base}/${'0'.repeat(32)}/`))[0], 404);
    assert.equal((await text(`${base}/${up.token}`))[0], 404);
    assert.equal((await text(`${up.url}img/0123456789abcdef`))[0], 404);
    assert.equal((await text(`${up.url}img/..%2F..%2F..%2Fetc%2Fpasswd`))[0], 404);
    assert.equal((await text(`${up.url}img/${encodeURIComponent(ONE)}`))[0], 404);
    assert.equal((await text(`${up.url}data`, { method: 'POST' }))[0], 405);
    const { request } = await import('node:http');
    const asAnother = await new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: up.port, path: `/${up.token}/data`, headers: { Host: 'somewhere.example' } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
    });
    assert.equal(asAnother, 403, 'a hostname pointed at this machine from elsewhere gets nothing');
  } finally { up.close(); await up.closed; }
});

test('a page is told when there is something new, and what it missed while away', async () => {
  const at = state();
  const journal = join(at, 'journal.live.ndjson');
  writeFileSync(journal, '1');
  let seen = { journeys: [{ tests: [{ ...saved, status: 'running', steps: saved.steps.slice(0, 1) }] }], title: 'app', run: 'r1' };
  const up = await serve({ dir: at, read: () => seen, watch: [journal], pollMs: 20 });
  const page = listen(`${up.url}events`);
  try {
    // At once, the revision held now: a page that was cut off compares.
    const first = await page.next();
    assert.equal(first, (await (await fetch(`${up.url}data`)).json()).rev);
    // The journey moves on, and the journal is written: one message.
    seen = { ...seen, journeys: [journey] };
    appendFileSync(journal, '2');
    const second = await page.next();
    assert.notEqual(second, first);
    const data = await (await fetch(`${up.url}data`)).json();
    assert.deepEqual([data.rev, data.tests[0].status], [second, 'passed']);
    // Written again with nothing different to show: nothing is said.
    appendFileSync(journal, '3');
    await assert.rejects(Promise.race([page.next(), new Promise((_, no) => setTimeout(() => no(new Error('quiet')), 200))]), /quiet/);
  } finally { page.stop(); up.close(); await up.closed; }
});

test('a viewer leaves its address behind, the next one takes it, and one nobody is looking at ends by itself', async () => {
  const at = state();
  const read = () => ({ journeys: [], title: 'app', run: '' });
  const first = await serve({ dir: at, read });
  const noted = readViewer(at);
  assert.deepEqual(noted, { port: first.port, token: first.token, pid: process.pid });
  if (process.platform !== 'win32') assert.equal(statSync(join(at, VIEWER)).mode & 0o777, 0o600, 'the token is the owner\'s to read');
  assert.equal(await isUp(noted), true);
  first.close();
  await first.closed;
  // Stopped: the address stays, with no process named as holding it.
  assert.deepEqual(JSON.parse(readFileSync(join(at, VIEWER), 'utf8')), { port: first.port, token: first.token });
  assert.equal(await isUp(readViewer(at), 300), false);

  // The next viewer here is at the same address — a page left open finds it.
  const second = await serve({ dir: at, read, idleMs: 120 });
  assert.equal(second.url, first.url);
  // With a page listening it stays, however long nothing is asked of it.
  const page = listen(`${second.url}events`);
  await page.next();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await isUp(readViewer(at)), true);
  // The page goes: nobody is looking, and soon it is gone by itself.
  page.stop();
  await Promise.race([second.closed, new Promise((_, no) => setTimeout(() => no(new Error('still running')), 3000).unref())]);
  assert.equal(await isUp(readViewer(at), 300), false);

  // A port someone else holds is not waited for: any other will do.
  const { createServer } = await import('node:http');
  const squatter = createServer(() => {}).listen(first.port, '127.0.0.1');
  await new Promise((resolve) => squatter.once('listening', resolve));
  const third = await serve({ dir: at, read });
  assert.notEqual(third.port, first.port);
  assert.equal(third.token, first.token);
  third.close();
  await third.closed;
  await new Promise((resolve) => squatter.close(resolve));
});

// ───────────────────────────────────────────── the page, in a browser

test('the page follows a run, goes to what failed, and leaves a reader where they are', async (t) => {
  let chromium;
  try { ({ chromium } = await import('@playwright/test')); } catch { return t.skip('Playwright is not installed here'); }
  let browser;
  try { browser = await chromium.launch(); } catch { return t.skip('no Chromium to run the page in'); }
  const at = state();
  const journal = join(at, 'journal.live.ndjson');
  writeFileSync(journal, '');
  const hostile = '<img src=x onerror="window.broken=1"><script>window.broken=1</script>';
  const running = { ...saved, status: 'running', ms: undefined, screen: undefined, steps: saved.steps.slice(0, 2).map((s, i) => ({ ...s, frame: undefined, status: i === 1 ? 'running' : 'passed' })) };
  let seen = { journeys: [{ tests: [running] }], title: hostile, run: 'r1' };
  const tell = (next) => { seen = next; appendFileSync(journal, '.'); };
  const up = await serve({ dir: at, read: () => seen, watch: [journal], pollMs: 20 });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const shown = () => page.evaluate(() => ({
    title: document.getElementById('title').textContent,
    outcome: document.querySelector('#outcome b')?.textContent,
    now: document.getElementById('now').textContent,
    where: document.getElementById('where').textContent,
    steps: [...document.querySelectorAll('#steps .words')].map((e) => e.textContent),
    picture: document.querySelector('#screen img:not(.leaving)')?.naturalWidth !== undefined,
    says: document.querySelector('#screen p')?.textContent,
  }));
  const until = (what, check) => page.waitForFunction(check, undefined, { timeout: 4000 }).catch(() => assert.fail(`the page never showed: ${what}`));
  try {
    await page.goto(up.url);
    // A journey under way: its steps as they run, and no picture yet.
    await until('the running journey', () => document.querySelector('#outcome b')?.textContent === 'Running');
    assert.deepEqual(await shown(), { title: saved.title, outcome: 'Running', now: 'click "Save"', where: '2 of 2', steps: ['go to /', 'click "Save"'], picture: false, says: 'The journey is running. Its screens arrive when it ends.' });
    await until('that it is live', () => document.getElementById('live').className.includes('on'));
    // A title is whatever the project is called: shown as text, run as nothing.
    assert.equal(await page.evaluate(() => document.getElementById('project').textContent), hostile);
    assert.equal(await page.evaluate(() => window.broken), undefined);

    // It ends, and another has failed: the page is on the one that failed,
    // at the step that failed, with nothing pressed.
    tell({ ...seen, journeys: [{ tests: [saved, { ...deleting, steps: [{ n: 5, title: 'expect', words: 'see no rows', status: 'passed', frame: ONE }, { n: 6, title: 'expect', words: 'see "0 items"', status: 'failed', error: 'Expected: 0 · Received: 1', frame: TWO }] }] }] });
    await until('the failed journey', () => document.getElementById('title').textContent === 'deleting removes it');
    const failed = await shown();
    assert.deepEqual([failed.outcome, failed.now, failed.where, failed.steps], ['Failed', 'see "0 items"', '2 of 2', ['see no rows', 'see "0 items"']]);
    assert.equal(await page.evaluate(() => document.querySelector('#steps .failed .why').textContent), 'Expected: 0 · Received: 1');
    await until('its picture', () => document.querySelector('#screen img:not(.leaving)')?.naturalWidth !== undefined);

    // A person goes to read the other journey, at its second step.
    await page.click('.journeys button');
    await page.click('#steps li:nth-child(2) button');
    assert.deepEqual([(await shown()).now, new URL(page.url()).hash], ['click "Save"', '#a/2']);
    await page.keyboard.press('ArrowLeft');
    assert.equal((await shown()).now, 'go to /');
    // The same run says something more: they are left where they are.
    tell({ ...seen, title: 'app' });
    await until('the new title', () => document.getElementById('project').textContent === 'app');
    assert.deepEqual([(await shown()).title, (await shown()).now], [saved.title, 'go to /']);

    // A new run is what there is to see: the page goes to it.
    tell({ journeys: [{ tests: [{ ...saved, title: 'a saved item reaches the screen, again' }] }], title: 'app', run: 'r2' });
    await until('the new run', () => document.getElementById('title').textContent.endsWith('again'));
    assert.deepEqual([(await shown()).now, (await shown()).where], ['Where the journey ended', 'End']);

    // An address with a journey and a step in it opens there.
    await page.goto(`${up.url}#a/3`);
    await page.reload();
    await until('the step asked for', () => document.getElementById('now').textContent === 'POST /api/items → 201');

    // The server goes: the page says so. One comes back at the address it
    // left: the page is live again, without being touched.
    up.close();
    await up.closed;
    await until('that it is cut off', () => document.getElementById('when').textContent.startsWith('Not connected'));
    const back = await serve({ dir: at, read: () => seen, watch: [journal], pollMs: 20 });
    try {
      assert.equal(back.url, up.url);
      await until('that it is live again', () => document.getElementById('when').textContent.startsWith('Live'));
    } finally { back.close(); await back.closed; }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); up.close(); await up.closed; }
});
