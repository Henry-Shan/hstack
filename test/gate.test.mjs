import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { gate, setPaused, status, turnStart, verify } from '../lib/engine.mjs';
import { repo, sh, write } from './helpers.mjs';

// A repository whose one check fails when any file under src/ contains BAD.
// The check counts its own runs in a file outside the repository, so counting
// does not itself change the tree being fingerprinted.
function gated(extraConfig = {}) {
  const tools = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-tools-')));
  const counter = join(tools, 'runs');
  write(tools, {
    'check.js': `
      const fs = require('fs'), path = require('path');
      fs.appendFileSync(${JSON.stringify(counter)}, 'x');
      const bad = fs.readdirSync('src').filter((f) => fs.readFileSync(path.join('src', f), 'utf8').includes('BAD'));
      for (const f of bad) console.error('src/' + f + '(1,1): error: contains BAD');
      process.exit(bad.length ? 1 : 0);`,
  });
  const root = repo({
    '.hstack.json': { replace: true, checks: [{ name: 'nobad', run: ['node', join(tools, 'check.js')], paths: ['src'] }], ...extraConfig },
    'src/a.txt': 'fine\n',
    'README.md': '# project\n',
  });
  return { root, runs: () => (existsSync(counter) ? readFileSync(counter, 'utf8').length : 0) };
}

const prompt = (root) => turnStart({ cwd: root, session: 's1' });
const stop = (root, opts = {}) => gate({ cwd: root, session: 's1', ...opts });

test('a turn that edited nothing is not gated — even over a tree that is already broken', async () => {
  const { root, runs } = gated();
  write(root, { 'src/a.txt': 'BAD, and it was like this before the turn began\n' });
  prompt(root);
  const r = await stop(root);
  assert.equal(r.action, 'idle');
  assert.equal(r.note, 'no edits this turn');
  assert.equal(runs(), 0, 'nothing was run');
});

test('edits that break a check send Claude back with the error', async () => {
  const { root } = gated();
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });
  const r = await stop(root);
  assert.equal(r.action, 'block');
  assert.equal(r.attempt, 1);
  assert.match(r.reason, /^hstack: 1 of 1 check failed after this turn's edits — nobad\./);
  assert.match(r.reason, /attempt 1 of 3/);
  assert.match(r.reason, /src\/a\.txt\(1,1\): error: contains BAD/, 'the output that says what to fix');
});

test('fixing it clears the gate, and the next turn starts with a clean slate', async () => {
  const { root } = gated();
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });
  assert.equal((await stop(root)).action, 'block');
  write(root, { 'src/a.txt': 'fixed\n' });
  assert.equal((await stop(root)).action, 'pass');
  prompt(root);
  assert.equal((await stop(root)).action, 'idle', 'the fixed file is not "edits this turn" next time');
});

test('a tree that comes back unchanged is not sent back a second time', async () => {
  const { root, runs } = gated();
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });
  assert.equal((await stop(root)).action, 'block');
  const again = await stop(root);
  assert.equal(again.action, 'release');
  assert.match(again.note, /nothing changed — left for you/);
  assert.equal(runs(), 1, 'and the check was not run again to find that out');
  assert.equal(status({ cwd: root }).last.gate.action, 'release', 'the failure stays on record for the pane');
});

test('real attempts that keep failing stop at the limit', async () => {
  const { root } = gated();
  prompt(root);
  const actions = [];
  for (let i = 1; i <= 5; i += 1) {
    write(root, { 'src/a.txt': `BAD attempt ${i}\n` });
    const r = await stop(root);
    actions.push(r.action + (r.attempt ? r.attempt : ''));
  }
  assert.deepEqual(actions, ['block1', 'block2', 'block3', 'release3', 'release3']);
});

test('the limit is per turn: a new prompt resets it', async () => {
  const { root } = gated({ maxAttempts: 1 });
  prompt(root);
  write(root, { 'src/a.txt': 'BAD 1\n' });
  assert.equal((await stop(root)).action, 'block');
  write(root, { 'src/a.txt': 'BAD 2\n' });
  assert.equal((await stop(root)).action, 'release');
  prompt(root);
  // A different file: the failure in a.txt was surfaced and left last turn, so
  // by now it is known. A new one gets its own attempt.
  write(root, { 'src/b.txt': 'BAD\n' });
  const r = await stop(root);
  assert.deepEqual([r.action, r.attempt], ['block', 1]);
});

test('work that was committed during the turn is still gated', async () => {
  const { root } = gated();
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });
  sh(root, 'git', 'add', '-A');
  sh(root, 'git', 'commit', '-q', '-m', 'ship it');
  assert.equal(sh(root, 'git', 'status', '--porcelain'), '', 'the tree is clean');
  assert.equal((await stop(root)).action, 'block');
});

test('documentation-only edits pass without running anything', async () => {
  const { root, runs } = gated();
  prompt(root);
  write(root, { 'README.md': '# project, renamed\n' });
  const r = await stop(root);
  assert.equal(r.action, 'pass');
  assert.equal(r.reason, 'only documentation changed');
  assert.equal(runs(), 0);
});

test('edits outside every check\'s scope pass without running it', async () => {
  const { root, runs } = gated();
  prompt(root);
  write(root, { 'assets/logo.svg': '<svg/>' });
  const r = await stop(root);
  assert.equal(r.action, 'pass');
  assert.equal(runs(), 0);
});

test('paused, or switched off in config, the gate stands aside', async () => {
  const { root, runs } = gated();
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });
  setPaused({ cwd: root, paused: true });
  assert.deepEqual([(await stop(root)).action, (await stop(root)).note], ['idle', 'paused']);
  setPaused({ cwd: root, paused: false });
  assert.equal((await stop(root)).action, 'block');
  assert.equal(runs(), 1);

  const off = gated({ gate: false });
  prompt(off.root);
  write(off.root, { 'src/a.txt': 'BAD\n' });
  assert.equal((await stop(off.root)).action, 'idle');
});

test('with no record of where the turn began, the dirty tree is what is checked', async () => {
  const { root } = gated();
  assert.equal((await stop(root)).note, 'the working tree is clean');
  write(root, { 'src/a.txt': 'BAD\n' });
  assert.equal((await stop(root)).action, 'block');
});

test('the pane\'s pre-run and the hook\'s decision share one run', async () => {
  const { root, runs } = gated();
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });

  const events = [];
  const pre = await stop(root, { prerun: true, onEvent: (e) => events.push(e) });
  assert.equal(pre.action, 'block', 'the pre-run says what the decision will be');
  assert.equal(runs(), 1);
  assert.deepEqual(events.map((e) => e.t), ['plan', 'start', 'end', 'done']);
  assert.equal(events[0].cached, false);

  const decided = await stop(root);
  assert.equal(decided.action, 'block');
  assert.equal(decided.attempt, 1, 'the pre-run did not use up an attempt');
  assert.equal(runs(), 1, 'the decision reused the result');

  const replayed = [];
  await stop(root, { prerun: true, onEvent: (e) => replayed.push(e) });
  assert.equal(replayed[0].cached, true, 'a replay still tells the pane what to draw');
  assert.equal(replayed.find((e) => e.t === 'end').state, 'failed');
});

test('a check that writes into the tree does not make its own result look stale', async () => {
  const tools = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-tools-')));
  write(tools, { 'check.js': `
    const fs = require('fs');
    fs.appendFileSync(${JSON.stringify(join(tools, 'runs'))}, 'x');
    fs.writeFileSync('report.out', 'same every time');
    process.exit(fs.readFileSync('src/a.txt', 'utf8').includes('BAD') ? 1 : 0);` });
  const root = repo({
    '.hstack.json': { replace: true, checks: [{ name: 'writes', run: ['node', join(tools, 'check.js')] }] },
    'src/a.txt': 'fine\n',
  });
  turnStart({ cwd: root, session: 's1' });
  write(root, { 'src/a.txt': 'BAD\n' });
  assert.equal((await gate({ cwd: root, session: 's1', prerun: true })).action, 'block');
  assert.equal((await gate({ cwd: root, session: 's1' })).action, 'block');
  assert.equal(readFileSync(join(tools, 'runs'), 'utf8').length, 1, 'report.out appearing did not force a second run');
  assert.equal((await gate({ cwd: root, session: 's1' })).action, 'release');
});

test('outside a repository the gate has nothing to say', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-norepo-')));
  assert.equal((await gate({ cwd: dir, session: 's1' })).action, 'idle');
  assert.equal(turnStart({ cwd: dir, session: 's1' }), false);
});

test('verify runs what the branch touches and records it', async () => {
  const { root } = gated();
  let r = await verify({ cwd: root });
  assert.deepEqual([r.ok, r.checks.length, r.reason], [true, 0, 'nothing has changed']);
  write(root, { 'src/a.txt': 'BAD\n' });
  r = await verify({ cwd: root });
  assert.deepEqual([r.ok, r.failed], [false, ['nobad']]);
  assert.equal(status({ cwd: root }).last.failed[0], 'nobad');
  r = await verify({ cwd: root, only: ['nobad'] });
  assert.equal(r.checks.length, 1);
});

test('verify --all runs everything on an untouched tree', async () => {
  const { root, runs } = gated();
  const r = await verify({ cwd: root, all: true });
  assert.deepEqual([r.ok, r.checks.map((c) => c.name)], [true, ['nobad']]);
  assert.equal(runs(), 1);
});

// ─────────────────────────────────────────── what was already failing

test('first sight of a red check: sent back once, saying it cannot tell what is new', async () => {
  const { root } = gated();
  write(root, { 'src/old.txt': 'BAD since long before\n' });
  sh(root, 'git', 'add', '-A');
  sh(root, 'git', 'commit', '-q', '-m', 'the repository was already red');

  prompt(root);
  write(root, { 'src/a.txt': 'an innocent edit\n' });
  const first = await stop(root);
  assert.equal(first.action, 'block');
  assert.match(first.reason, /first time hstack has run this check here, so some of this may predate the turn/);
  assert.equal((await stop(root)).action, 'release', 'Claude says it is not theirs; nothing changes; it is left');
});

test('after that it is known: later turns are not blocked by it', async () => {
  const { root } = gated();
  write(root, { 'src/old.txt': 'BAD since long before\n' });
  prompt(root);
  write(root, { 'src/a.txt': 'edit one\n' });
  await stop(root);
  await stop(root);

  prompt(root);
  write(root, { 'src/a.txt': 'edit two\n' });
  const events = [];
  const r = await stop(root, { onEvent: (e) => events.push(e) });
  assert.equal(r.action, 'pass');
  assert.deepEqual(r.known, ['nobad']);
  assert.equal(events.find((e) => e.t === 'end').state, 'known', 'drawn as already failing, not as passed');
  assert.deepEqual(status({ cwd: root }).last.known, ['nobad'], 'and it stays on record, not hidden');
});

test('a new failure in an already-red check blocks, showing only what is new', async () => {
  const { root } = gated();
  write(root, { 'src/old.txt': 'BAD since long before\n' });
  await verify({ cwd: root, all: true });

  prompt(root);
  write(root, { 'src/fresh.txt': 'BAD, introduced this turn\n' });
  const r = await stop(root);
  assert.equal(r.action, 'block');
  assert.match(r.reason, /src\/fresh\.txt\(1,1\): error: contains BAD/);
  assert.ok(!r.reason.includes('src/old.txt'), 'the old problem is not put in front of Claude');
  assert.match(r.reason, /new since before this turn; 1 other problem was already there/);
});

test('running verify once teaches the gate what was already failing', async () => {
  const { root, runs } = gated();
  write(root, { 'src/old.txt': 'BAD since long before\n' });
  const primed = await verify({ cwd: root, all: true });
  assert.deepEqual(primed.failed, ['nobad'], 'verify itself reports the tree as it is');

  prompt(root);
  write(root, { 'src/a.txt': 'an innocent edit\n' });
  const r = await stop(root);
  assert.equal(r.action, 'pass', 'no wasted round trip on first use');
  assert.deepEqual(r.known, ['nobad']);
  assert.equal(runs(), 2);
});

test('a failure Claude introduces stays new for the whole turn', async () => {
  const { root } = gated();
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });
  assert.equal((await stop(root)).action, 'block');
  // Same failure, different tree: the result of the first attempt is on record
  // by now, but the turn is judged against where it started.
  write(root, { 'src/a.txt': 'BAD, still, after a try\n' });
  const second = await stop(root);
  assert.deepEqual([second.action, second.attempt], ['block', 2]);
});

test('fixing an old failure clears it from the record, so breaking it again blocks', async () => {
  const { root } = gated();
  write(root, { 'src/old.txt': 'BAD\n' });
  await verify({ cwd: root, all: true });
  prompt(root);
  write(root, { 'src/old.txt': 'fixed at last\n' });
  assert.deepEqual([(await stop(root)).action, status({ cwd: root }).last.known], ['pass', []]);
  prompt(root);
  write(root, { 'src/old.txt': 'BAD again\n' });
  assert.equal((await stop(root)).action, 'block');
});
