import assert from 'node:assert/strict';
import { existsSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { changedBetween, changedOnBranch, fingerprint, gitRoot, snapshot, stateDir } from '../lib/git.mjs';
import { repo, sh, write } from './helpers.mjs';

test('outside a repository there is no root', () => {
  assert.equal(gitRoot('/'), null);
});

test('a clean tree snapshots to no files, and the same fingerprint twice', () => {
  const root = repo({ 'a.txt': 'one' });
  const a = snapshot(root);
  assert.deepEqual(a.files, {});
  assert.equal(fingerprint(a), fingerprint(snapshot(root)));
});

test('an edit to a file that was already dirty is still seen', () => {
  // The case `git status` cannot distinguish: " M a.txt" before and after.
  const root = repo({ 'a.txt': 'one' });
  write(root, { 'a.txt': 'two' });
  const before = snapshot(root);
  write(root, { 'a.txt': 'three' });
  const after = snapshot(root);
  assert.deepEqual(changedBetween(root, before, after), ['a.txt']);
  assert.notEqual(fingerprint(before), fingerprint(after));
});

test('nothing touched means nothing changed, even on a dirty tree', () => {
  const root = repo({ 'a.txt': 'one' });
  write(root, { 'a.txt': 'two', 'new file.txt': 'x' });
  assert.deepEqual(changedBetween(root, snapshot(root), snapshot(root)), []);
});

test('work that was committed in between still counts as changed', () => {
  const root = repo({ 'a.txt': 'one' });
  const before = snapshot(root);
  write(root, { 'src/b.txt': 'new' });
  sh(root, 'git', 'add', '-A');
  sh(root, 'git', 'commit', '-q', '-m', 'second');
  const after = snapshot(root);
  assert.deepEqual(after.files, {}, 'the tree is clean again');
  assert.deepEqual(changedBetween(root, before, after), ['src/b.txt']);
});

test('untracked, deleted, renamed and awkwardly named paths are all seen', () => {
  const root = repo({ 'keep.txt': 'k', 'gone.txt': 'g', 'old name.txt': 'same content here\n' });
  const before = snapshot(root);
  rmSync(join(root, 'gone.txt'));
  sh(root, 'git', 'mv', 'old name.txt', 'new "name".txt');
  write(root, { 'dir with space/un tracked.txt': 'u' });
  symlinkSync('nowhere', join(root, 'dangling'));
  const changed = changedBetween(root, before, snapshot(root));
  assert.deepEqual(changed, ['dangling', 'dir with space/un tracked.txt', 'gone.txt', 'new "name".txt', 'old name.txt']);
});

test('ignored files never count', () => {
  const root = repo({ '.gitignore': 'node_modules/\n', 'a.txt': 'a' });
  write(root, { 'node_modules/x/index.js': 'x' });
  assert.deepEqual(snapshot(root).files, {});
});

test('a repository with no commits yet still snapshots', () => {
  const root = repo({ 'a.txt': 'a' }, { commit: false });
  const s = snapshot(root);
  assert.equal(s.head, null);
  assert.deepEqual(Object.keys(s.files), ['a.txt']);
});

test('state lives in the git directory, including inside a worktree', () => {
  const root = repo({ 'a.txt': 'a' });
  const dir = stateDir(root);
  assert.ok(dir.startsWith(join(root, '.git')));
  sh(root, 'git', 'worktree', 'add', '-q', join(root, '..', 'wt-' + Date.now()), '-b', 'side');
  const wt = sh(root, 'git', 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '))[1].slice(9);
  const wtState = stateDir(wt);
  assert.ok(existsSync(wtState), 'writable where .git is a file');
  assert.notEqual(wtState, dir, 'each worktree has its own');
  assert.equal(sh(wt, 'git', 'status', '--porcelain'), '', 'and it does not dirty the tree');
});

test('a branch scope includes commits ahead of upstream and the dirty tree', () => {
  const origin = repo({ 'a.txt': 'a' });
  const root = origin + '-clone';
  sh(origin, 'git', 'clone', '-q', origin, root);
  sh(root, 'git', 'config', 'user.email', 't@example.invalid');
  sh(root, 'git', 'config', 'user.name', 't');
  write(root, { 'committed.txt': 'c' });
  sh(root, 'git', 'add', '-A');
  sh(root, 'git', 'commit', '-q', '-m', 'ahead');
  write(root, { 'dirty.txt': 'd' });
  assert.deepEqual(changedOnBranch(root), ['committed.txt', 'dirty.txt']);
});
