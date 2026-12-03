import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { gate, proofMode, status, turnStart } from '../lib/engine.mjs';
import { repo, write } from './helpers.mjs';

// A project with a web app that has Playwright, and a tool beside it that does
// not. Lint always passes: these tests are about the question the checks
// cannot answer. Most of them are about a project that has said a browser run
// is required; by default it is the agent's call, tested at the end.
function app(config = { proof: 'required' }) {
  const root = repo({
    'package.json': { name: 'mono', private: true, workspaces: ['apps/*'] },
    'apps/web/package.json': { name: 'web', scripts: { lint: 'node -e "process.exit(0)"' } },
    'apps/web/playwright.config.ts': 'export default {}',
    'apps/web/src/button.tsx': 'export const Button = () => null;\n',
    'tools/report.py': 'print("hi")\n',
    'node_modules/.bin/playwright': '',
    '.gitignore': 'node_modules/\n',
    ...(Object.keys(config).length ? { '.hstack.json': config } : {}),
  });
  return root;
}

const prompt = (root) => turnStart({ cwd: root, session: 's1' });
const stop = (root) => gate({ cwd: root, session: 's1' });

/** What the reporter leaves behind when Claude runs a journey itself. */
function journeyRan(root, { failed = false, at = new Date(Date.now() + 2000) } = {}) {
  const dir = join(root, '.git', 'hstack');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'journal.live.ndjson');
  const events = [
    { j: 'begin', total: 1, at: at.toISOString() },
    { j: 'test', id: 'a', title: 'the button saves' },
    { j: 'step', id: 'a', n: 1, title: 'api: POST /api/items → 201', kind: 'expect', depth: 0 },
    { j: 'stepEnd', id: 'a', n: 1, ms: 1, ...(failed ? { error: 'Expected: 201 · Received: 500' } : {}) },
    { j: 'testEnd', id: 'a', status: failed ? 'failed' : 'passed', ms: 200, screen: '/tmp/screen.png' },
    { j: 'end', status: failed ? 'failed' : 'passed', ms: 400 },
  ];
  writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  // The run finished a moment after it began — and after the edit it tested.
  utimesSync(file, new Date(at.getTime() + 1000), new Date(at.getTime() + 1000));
}

test('where it is required: app code changed and no journey ran, and Claude is asked to prove it', async () => {
  const root = app();
  prompt(root);
  write(root, { 'apps/web/src/button.tsx': 'export const Button = () => "save";\n' });
  const r = await stop(root);
  assert.deepEqual([r.action, r.why, r.proof.state, r.proof.where], ['block', 'proof', 'none', 'apps/web']);
  assert.match(r.reason, /^hstack: the checks pass, but this turn changed the app and nothing has shown it working in a browser\./);
  assert.match(r.reason, /`hstack prove <journey file>` \(the journeys are under apps\/web\), exactly that with nothing appended/);
  assert.ok(!r.reason.includes('npx playwright'), 'one name for the step, everywhere');
});

test('a journey that passed after the edit satisfies it', async () => {
  const root = app();
  prompt(root);
  write(root, { 'apps/web/src/button.tsx': 'export const Button = () => "save";\n' });
  assert.equal((await stop(root)).action, 'block');
  journeyRan(root);
  const r = await stop(root);
  assert.deepEqual([r.action, r.proof.state], ['pass', 'passed']);
  assert.equal(status({ cwd: root }).last.proof.state, 'passed', 'and the record says what proved it');
});

test('asked once: stopping again without a run leaves it for the person', async () => {
  const root = app();
  prompt(root);
  write(root, { 'apps/web/src/button.tsx': 'export const Button = () => "save";\n' });
  assert.equal((await stop(root)).action, 'block');
  const r = await stop(root);
  assert.deepEqual([r.action, r.note], ['release', 'not shown working in a browser — left for you']);
});

test('a journey that ran and failed is sent back with what failed', async () => {
  const root = app();
  prompt(root);
  write(root, { 'apps/web/src/button.tsx': 'export const Button = () => "save";\n' });
  journeyRan(root, { failed: true });
  const r = await stop(root);
  assert.deepEqual([r.action, r.why, r.proof.state], ['block', 'proof', 'failed']);
  assert.match(r.reason, /the journey that ran in the browser is failing/);
  assert.match(r.reason, /✗ the button saves\n    at: api: POST \/api\/items → 201\n    Expected: 201 · Received: 500\n    screenshot: \/tmp\/screen\.png/);
  const again = await stop(root);
  assert.deepEqual([again.action, again.note], ['release', 'the journey is still failing and nothing changed — left for you']);
});

test('no journey, then a failing one, are two different things to be told', async () => {
  const root = app();
  prompt(root);
  write(root, { 'apps/web/src/button.tsx': 'export const Button = () => "save";\n' });
  assert.equal((await stop(root)).proof.state, 'none');
  journeyRan(root, { failed: true });
  const r = await stop(root);
  assert.deepEqual([r.action, r.attempt, r.proof.state], ['block', 2, 'failed'], 'not released just because the tree is the same');
});

test('code edited after the journey ran makes the evidence stale', async () => {
  const root = app();
  prompt(root);
  write(root, { 'apps/web/src/button.tsx': 'export const Button = () => "save";\n' });
  journeyRan(root, { at: new Date(Date.now() + 2000) });
  assert.equal((await stop(root)).action, 'pass');
  write(root, { 'apps/web/src/button.tsx': 'export const Button = () => "save!";\n' });
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(root, 'apps/web/src/button.tsx'), later, later);
  const r = await stop(root);
  assert.deepEqual([r.action, r.proof.state], ['block', 'stale']);
  assert.match(r.reason, /edited after the journey last ran/);
});

test('a journey from before the turn began proves nothing about this turn', async () => {
  const root = app();
  journeyRan(root, { at: new Date(Date.now() - 60_000) });
  prompt(root);
  write(root, { 'apps/web/src/button.tsx': 'export const Button = () => "save";\n' });
  assert.equal((await stop(root)).proof.state, 'none');
});

test('a change outside the app, or to its documentation, asks for nothing', async () => {
  const root = app();
  prompt(root);
  write(root, { 'tools/report.py': 'print("hello")\n', 'apps/web/README.md': '# web\n' });
  const r = await stop(root);
  assert.deepEqual([r.action, r.proof.state], ['pass', 'not-needed']);
});

test('it can be switched off, and a project without Playwright is never asked', async () => {
  const off = app({ proof: false });
  prompt(off);
  write(off, { 'apps/web/src/button.tsx': 'export const Button = () => "save";\n' });
  assert.deepEqual([(await stop(off)).action, (await stop(off)).proof.state], ['pass', 'off']);

  const plain = repo({ 'package.json': { name: 'x', scripts: { lint: 'node -e "process.exit(0)"' } }, 'src/a.js': '1\n' });
  turnStart({ cwd: plain, session: 's1' });
  write(plain, { 'src/a.js': '2\n' });
  const r = await gate({ cwd: plain, session: 's1' });
  assert.deepEqual([r.action, r.proof.state], ['pass', 'not-needed']);
});

test('failing checks come first: proof is not asked for code that does not pass them', async () => {
  const root = repo({
    'package.json': { name: 'x', scripts: { lint: 'node -e "process.exit(require(\'fs\').readFileSync(\'src/a.js\',\'utf8\').includes(\'BAD\')?1:0)"' } },
    'playwright.config.ts': '', 'node_modules/.bin/playwright': '', '.gitignore': 'node_modules/\n', 'src/a.js': '1\n',
  });
  turnStart({ cwd: root, session: 's1' });
  write(root, { 'src/a.js': 'BAD\n' });
  const r = await gate({ cwd: root, session: 's1' });
  assert.deepEqual([r.action, r.why, r.failed], ['block', undefined, ['lint']]);
});

test("by default a browser run is the agent's call: the gate asks for none", async () => {
  const root = app({});
  prompt(root);
  write(root, { 'apps/web/src/button.tsx': 'export const Button = () => "save";\n' });
  const r = await stop(root);
  // The turn may end. What the gate saw is still on the record, for the pane
  // and for the agent's own report.
  assert.deepEqual([r.action, r.proof.state, r.proof.where], ['pass', 'none', 'apps/web']);
});

test('by default, evidence gone stale is said, not sent back', async () => {
  const root = app({});
  prompt(root);
  write(root, { 'apps/web/src/button.tsx': 'export const Button = () => "save";\n' });
  journeyRan(root, { at: new Date(Date.now() - 60_000 + 2000) });
  const file = join(root, 'apps/web/src/button.tsx');
  utimesSync(file, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
  const r = await stop(root);
  assert.equal(r.action, 'pass');
});

test('a journey the agent chose to run, and that failed, is sent back whatever the setting', async () => {
  for (const config of [{}, { proof: 'required' }]) {
    const root = app(config);
    prompt(root);
    write(root, { 'apps/web/src/button.tsx': 'export const Button = () => "save";\n' });
    journeyRan(root, { failed: true });
    const r = await stop(root);
    assert.deepEqual([r.action, r.why, r.proof.state], ['block', 'proof', 'failed'], JSON.stringify(config));
    assert.match(r.reason, /the journey that ran in the browser is failing/);
  }
});

test('the setting is read as one of three, and anything else is the default', () => {
  assert.deepEqual([undefined, {}, { proof: true }, { proof: 'optional' }, { proof: 'sometimes' }].map(proofMode), ['optional', 'optional', 'optional', 'optional', 'optional']);
  assert.deepEqual([{ proof: 'required' }, { proof: false }, { proof: 'off' }].map(proofMode), ['required', 'off', 'off']);
});
