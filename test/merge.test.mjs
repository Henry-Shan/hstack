import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { mergeAndCheck } from '../lib/engine.mjs';
import { renderMerge } from '../lib/merge.mjs';
import { repo, sh, write } from './helpers.mjs';

/** A repository with a test, and three branches: one that adds, one that collides with it, one that touches nothing of theirs and breaks the test once merged. */
function project() {
  const tools = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-tools-')));
  write(tools, { 'check.js': "const fs = require('fs'); const m = require(process.cwd() + '/math.js'); if (m.add(2, 2) !== 4 || fs.existsSync('legacy.flag')) { console.error('math.js(1,1): error: add is wrong'); process.exit(1); }" });
  const root = repo({ '.hstack.json': { replace: true, checks: [{ name: 'math', run: ['node', join(tools, 'check.js')] }] }, 'math.js': 'exports.add = (a, b) => a + b\n' });
  const branch = (name, files) => {
    sh(root, 'git', 'checkout', '-q', '-b', name, 'main');
    write(root, files);
    sh(root, 'git', 'commit', '-qam', name);
  };
  branch('sub', { 'math.js': 'exports.add = (a, b) => a + b\nexports.sub = (a, b) => a - b\n' });
  branch('tidy', { 'math.js': 'exports.add = (a, b) => b + a\n' });
  // Touches no file the others do, merges cleanly, and breaks the check all the same.
  sh(root, 'git', 'checkout', '-q', '-b', 'rename', 'main');
  write(root, { 'legacy.flag': 'on\n' });
  sh(root, 'git', 'add', 'legacy.flag');
  sh(root, 'git', 'commit', '-qm', 'legacy');
  sh(root, 'git', 'checkout', '-q', 'main');
  return root;
}

const worktrees = (root) => sh(root, 'git', 'worktree', 'list').trim().split('\n').length;

test('branches that merge and still pass, together, in a scratch worktree that is gone afterwards', async () => {
  const root = project();
  const r = await mergeAndCheck({ cwd: root, branches: ['sub'] });
  assert.equal(r.ok, true, renderMerge(r));
  assert.equal(r.base, 'main');
  assert.deepEqual(r.merged, ['sub']);
  assert.deepEqual(r.checks.map((c) => [c.name, c.state]), [['math', 'passed']]);
  assert.equal(worktrees(root), 1);
  assert.equal(sh(root, 'git', 'status', '--porcelain'), '');
  assert.match(renderMerge(r), /^✓ sub onto main \(\w+\): 1 check, all passing/);
});

test('two branches that do not merge are named, with the files, and nothing is left half-merged', async () => {
  const root = project();
  const r = await mergeAndCheck({ cwd: root, branches: ['sub', 'tidy'] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.conflict, { branch: 'tidy', files: ['math.js'], after: ['sub'] });
  assert.equal(worktrees(root), 1);
  assert.match(renderMerge(r), /tidy does not merge \(after merging sub\) — conflicts in math\.js/);
});

test('branches that merge cleanly but fail together are caught by the checks run on the merge', async () => {
  const root = project();
  const r = await mergeAndCheck({ cwd: root, branches: ['sub', 'rename'] });
  assert.equal(r.ok, false);
  assert.equal(r.conflict, undefined);
  assert.deepEqual(r.failed, ['math']);
  assert.match(r.tails.math.join('\n'), /add is wrong/);
  assert.equal(worktrees(root), 1);
});

test('with no branch named it checks the current one, and a branch that is not there is said plainly', async () => {
  const root = project();
  sh(root, 'git', 'checkout', '-q', 'sub');
  const r = await mergeAndCheck({ cwd: root, branches: [] });
  assert.deepEqual(r.branches, ['sub']);
  assert.equal(r.ok, true);
  const missing = await mergeAndCheck({ cwd: root, branches: ['nope'] });
  assert.equal(missing.error, 'no such branch here: nope');
  assert.equal(spawnSync('git', ['worktree', 'list'], { cwd: root, encoding: 'utf8' }).stdout.trim().split('\n').length, 1);
});
