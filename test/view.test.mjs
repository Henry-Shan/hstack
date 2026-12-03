import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { viewData, viewHtml } from '../lib/view.mjs';

const dir = mkdtempSync(join(tmpdir(), 'hstack-view-'));
const file = (name, bytes) => { const p = join(dir, name); writeFileSync(p, Buffer.from(bytes)); return p; };
const ONE = file('frame-0001.jpg', [0xff, 0xd8, 0xff, 1]);
const TWO = file('frame-0002.jpg', [0xff, 0xd8, 0xff, 2]);
const END = file('hstack-screen.png', [0x89, 0x50, 0x4e, 0x47]);

const journey = {
  tests: [
    {
      id: 'a', title: 'a saved item reaches the screen', status: 'passed', ms: 310, screen: END,
      steps: [
        { n: 1, title: "page.goto('/')", words: 'go to /', status: 'passed', frame: ONE },
        { n: 2, title: "page.getByRole('button', { name: 'Save' }).click()", words: 'click "Save"', status: 'passed', frame: TWO },
        { n: 3, title: 'api: POST /api/items → 201', words: 'POST /api/items → 201', status: 'passed', frame: TWO },
        { n: 4, title: 'ui: final screen captured', words: 'final screen captured', quiet: true, status: 'passed', frame: TWO },
      ],
      proof: { api: { calls: 2, serverErrors: 0, asserted: [] }, data: { reads: [], stored: [] } },
    },
    {
      id: 'b', title: 'deleting removes it', status: 'failed', ms: 5100, error: 'Expected: 0 · Received: 1',
      steps: [{ n: 5, title: 'cleanup: remove what this journey created', words: 'clean up: remove what this journey created', quiet: true, status: 'failed', error: 'still there', frame: join(dir, 'gone.jpg') }],
    },
  ],
};

test('the page carries every picture inside it, each once', () => {
  const data = viewData({ journeys: [journey], title: 'app' });
  // Three files, though five steps point at them: a frame shared by steps is
  // read once. Each is in the page itself, so it opens after the next run has
  // deleted the screenshots, and fetches nothing.
  assert.deepEqual(data.images.map((i) => i.slice(0, 23)), ['data:image/jpeg;base64,', 'data:image/jpeg;base64,', 'data:image/png;base64,i']);
  const [a, b] = data.tests;
  assert.deepEqual(a.steps.map((s) => [s.words, s.image]), [['go to /', 0], ['click "Save"', 1], ['POST /api/items → 201', 1]], 'plumbing that passed is left out');
  assert.equal(a.screen, 2);
  // The test's own line is kept beside the words only where they differ.
  assert.equal(a.steps[1].code, "page.getByRole('button', { name: 'Save' }).click()");
  // Plumbing that failed is a step like any other; a frame that is gone is a
  // step without a picture, not an error.
  assert.deepEqual(b.steps.map((s) => [s.words, s.status, s.error, s.image]), [['clean up: remove what this journey created', 'failed', 'still there', undefined]]);
  assert.equal(b.screen, undefined);
});

test('the page opens on the journey and the step that were asked for', () => {
  assert.deepEqual(viewData({ journeys: [journey] }).start, { test: 0 });
  assert.deepEqual(viewData({ journeys: [journey], start: { test: 'b' } }).start, { test: 1 });
  assert.deepEqual(viewData({ journeys: [journey], start: { test: 'a', step: 2 } }).start, { test: 0, step: 2 });
  // A journey that is no longer there opens the first, not nothing.
  assert.deepEqual(viewData({ journeys: [journey], start: { test: 'zzz' } }).start, { test: 0 });
});

test('nothing in a journey can break out of the page it is written into', () => {
  const hostile = { tests: [{ id: 'x', title: '</script><script>alert(1)</script> & "more"', status: 'passed', steps: [{ n: 1, title: '</script><img src=x onerror=alert(2)>', status: 'passed' }] }] };
  const html = viewHtml(viewData({ journeys: [hostile] }));
  // One data block, closed once, by the template: a title cannot close it.
  assert.equal(html.split('</script>').length - 1, 2, 'the data block and the code, and no third');
  assert.ok(!html.includes('<script>alert(1)'));
  assert.ok(html.includes('<title>&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;more&quot;</title>'));
  // And what was written reads back as what went in.
  const json = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html)[1];
  assert.equal(JSON.parse(json).tests[0].steps[0].words, '</script><img src=x onerror=alert(2)>');
  // The page asks the network for nothing.
  assert.ok(!/(src|href)=["']https?:/.test(html) && !html.includes('@import') && !html.includes('url(http'));
});

test('a run with no journeys still makes a page that says so', () => {
  const html = viewHtml(viewData({ journeys: [], title: 'app' }));
  assert.ok(html.includes('No journey has run here yet'));
});
