import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Journey, readJourney } from '../lib/journey.mjs';

const lines = (...events) => events.map((e) => JSON.stringify(e)).join('\n');

const RUN = lines(
  { j: 'begin', run: 'r1', total: 2 },
  { j: 'test', id: 'a', title: 'a saved item reaches the screen, the API and the store', file: 'journey.spec.ts', line: 12, project: 'chromium', retry: 0 },
  { j: 'step', id: 'a', n: 1, title: 'Navigate', src: "page.goto('/inventory')", kind: 'pw:api', depth: 0 },
  { j: 'stepEnd', id: 'a', n: 1, ms: 30 },
  { j: 'step', id: 'a', n: 2, title: 'api: POST /api/items → 201', kind: 'expect', depth: 0 },
  { j: 'stepEnd', id: 'a', n: 2, ms: 0 },
  { j: 'testEnd', id: 'a', status: 'passed', ms: 305, screen: '/tmp/out/hstack-screen.png', proof: { api: { calls: 2, serverErrors: 0, asserted: [{ method: 'POST', expected: 201, actual: 201, ok: true }] }, data: { reads: [], stored: [] } } },
  { j: 'test', id: 'b', title: 'deleting removes it', file: 'journey.spec.ts', line: 30, project: 'chromium', retry: 0 },
  { j: 'step', id: 'b', n: 3, title: 'Expect "toHaveCount"', kind: 'expect', depth: 0 },
  { j: 'stepEnd', id: 'b', n: 3, ms: 5000, error: 'Expected: 0 · Received: 1' },
  { j: 'testEnd', id: 'b', status: 'failed', ms: 5100, error: 'Expected: 0 · Received: 1' },
  { j: 'end', status: 'failed', ms: 5600 },
);

test('a finished run folds into tests with their steps, in order', () => {
  const j = readJourney(RUN).toJSON();
  assert.deepEqual([j.total, j.done, j.status, j.summary], [2, 2, 'failed', '1 failed, 1 passed']);
  const [a, b] = j.tests;
  assert.deepEqual(a.steps.map((s) => [s.title, s.status]), [["page.goto('/inventory')", 'passed'], ['api: POST /api/items → 201', 'passed']], 'the test\'s own line wins over "Navigate"');
  assert.equal(a.screen, '/tmp/out/hstack-screen.png');
  assert.equal(a.proof.api.asserted[0].ok, true);
  assert.deepEqual([b.status, b.steps[0].status, b.steps[0].error], ['failed', 'failed', 'Expected: 0 · Received: 1']);
});

test('fed a line at a time, it says which test changed and shows it mid-run', () => {
  const j = new Journey();
  const [begin, start, step] = RUN.split('\n');
  assert.equal(j.feed(begin), null);
  assert.equal(j.feed(start), 'a');
  assert.equal(j.feed(step), 'a');
  const mid = j.toJSON();
  assert.deepEqual([mid.done, mid.status, mid.tests[0].status, mid.tests[0].steps[0].status], [0, 'running', 'running', 'running']);
  assert.equal(mid.summary, '1 running');
});

test('a retry starts the test over; a step left open by a timeout is the failed one', () => {
  const j = readJourney(lines(
    { j: 'begin', total: 1 },
    { j: 'test', id: 'a', title: 't', retry: 0 },
    { j: 'step', id: 'a', n: 1, title: 'first attempt', kind: 'pw:api', depth: 0 },
    { j: 'testEnd', id: 'a', status: 'timedOut', ms: 30000 },
    { j: 'test', id: 'a', title: 't', retry: 1 },
    { j: 'step', id: 'a', n: 2, title: 'second attempt', kind: 'pw:api', depth: 0 },
    { j: 'stepEnd', id: 'a', n: 2, ms: 1 },
    { j: 'testEnd', id: 'a', status: 'passed', ms: 40 },
  )).toJSON();
  assert.deepEqual(j.tests.map((t) => [t.retry, t.status, t.steps.map((s) => s.title)]), [[1, 'passed', ['second attempt']]]);

  const hung = readJourney(lines(
    { j: 'begin', total: 1 }, { j: 'test', id: 'a', title: 't' },
    { j: 'step', id: 'a', n: 1, title: 'click that never returns', kind: 'pw:api', depth: 0 },
    { j: 'testEnd', id: 'a', status: 'timedOut', ms: 30000 },
  )).toJSON();
  assert.equal(hung.tests[0].steps[0].status, 'failed');
  assert.equal(hung.summary, '1 failed');
});

test('a second run in the same journal replaces the first; garbage lines are ignored', () => {
  const j = readJourney(RUN + '\nnot json\n{"no":"j"}\n' + lines({ j: 'begin', total: 1 }, { j: 'test', id: 'z', title: 'only' }));
  assert.deepEqual(j.toJSON().tests.map((t) => t.id), ['z']);
});

test('a step that threw inside a test that passed is not drawn as a failure', () => {
  const j = readJourney(lines(
    { j: 'begin', total: 1 }, { j: 'test', id: 'a', title: 'a call that never happened is reported' },
    { j: 'step', id: 'a', n: 1, title: 'api: a POST matching /nope/ was sent', kind: 'expect', depth: 0 },
    { j: 'stepEnd', id: 'a', n: 1, ms: 300, error: 'Expected length: not 0' },
    { j: 'testEnd', id: 'a', status: 'passed', ms: 320 },
  )).toJSON();
  assert.deepEqual([j.tests[0].steps[0].status, j.tests[0].steps[0].error], ['passed', undefined]);
});
