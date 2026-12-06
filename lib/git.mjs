// What changed, and where to keep state about it.
//
// Everything here shells out to git by argv, never through a shell: a path
// with a space or a quote in it is then just a path.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

export function git(root, args, input) {
  const r = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    input,
    maxBuffer: 256 * 1024 * 1024,
    // Repo hooks and an fsmonitor have no business running under a status call
    // that fires on every prompt.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return { ok: r.status === 0, out: r.stdout || '', err: r.stderr || '' };
}

/** The repository's top level, or null outside one. */
export function gitRoot(cwd) {
  const r = git(cwd, ['rev-parse', '--show-toplevel']);
  return r.ok ? r.out.trim() : null;
}

/**
 * Where hstack keeps its state for this checkout: inside the git directory, so
 * it is never committed, never shows in `git status`, and dies with the clone.
 *
 * `--absolute-git-dir`, not a literal `.git`: in a worktree `.git` is a file
 * pointing at the real directory, and writing under it fails with ENOTDIR. A
 * worktree also gets its own state this way, which is right — two worktrees of
 * one repository are two different trees to verify.
 */
export function stateDir(root) {
  const r = git(root, ['rev-parse', '--absolute-git-dir']);
  if (!r.ok) return null;
  const dir = join(r.out.trim(), 'hstack');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The working tree as data: HEAD, plus every path that differs from it with a
 * hash of what is there now.
 *
 * Two snapshots compared tell you exactly what a stretch of work touched, which
 * `git status` alone cannot: a file that was already dirty before the turn and
 * was edited again during it looks identical in both statuses. The content hash
 * is what tells them apart.
 */
export function snapshot(root) {
  const head = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const files = {};
  if (!status.ok) return { head: head.ok ? head.out.trim() : null, files };

  const paths = [];
  const parts = status.out.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    // A rename or copy is followed by its source path as a separate field.
    if (code[0] === 'R' || code[0] === 'C') {
      const from = parts[i + 1];
      i += 1;
      if (from) files[from] = 'gone';
    }
    paths.push(path);
  }

  const regular = [];
  for (const path of paths) {
    let st;
    try { st = lstatSync(join(root, path)); } catch { files[path] = 'gone'; continue; }
    if (st.isSymbolicLink()) {
      // hash-object follows links and fails on a dangling one. The target
      // string is the link's content as far as git is concerned.
      files[path] = 'link:' + sha1(readlinkSync(join(root, path)));
    } else if (st.isFile()) {
      regular.push(path);
    } else {
      // A directory here is a nested repository or a submodule; its own HEAD
      // moving shows in the status code, which is enough.
      files[path] = 'dir:' + sha1(String(st.mtimeMs));
    }
  }

  if (regular.length) {
    // One process for every file, hashed without being written to the object
    // store — a snapshot must not leave anything behind in the repository.
    const hashed = git(root, ['hash-object', '--stdin-paths'], regular.join('\n') + '\n');
    const hashes = hashed.out.split('\n');
    regular.forEach((path, i) => { files[path] = hashes[i] || 'unreadable'; });
  }

  return { head: head.ok ? head.out.trim() : null, files };
}

/** One string that changes whenever HEAD or any dirty file's content does. */
export function fingerprint(snap, salt = '') {
  const lines = Object.keys(snap.files).sort().map((p) => `${p}\0${snap.files[p]}`);
  return sha1([salt, snap.head || 'unborn', ...lines].join('\n'));
}

/**
 * Paths that differ between two snapshots of the same checkout.
 *
 * Covers both ways work lands: edits left in the tree, and commits made in
 * between. Counting only the dirty tree would let a turn that commits its work
 * walk past unverified, with a clean status to show for it.
 */
export function changedBetween(root, before, after) {
  const changed = new Set();
  const names = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  for (const p of names) if (before.files[p] !== after.files[p]) changed.add(p);
  if (before.head !== after.head && before.head && after.head) {
    const diff = git(root, ['diff', '--name-only', '-z', before.head, after.head]);
    for (const p of diff.out.split('\0')) if (p) changed.add(p);
  }
  return [...changed].sort();
}

/**
 * What this branch touches: the dirty tree, plus commits not yet on the branch
 * it was cut from. The scope for a run somebody asked for by hand, where there
 * is no "start of the turn" to compare against.
 */
export function changedOnBranch(root) {
  const changed = new Set(Object.keys(snapshot(root).files));
  // The base the branch grew from: its upstream, the remote's default, else a local main or master (a repository with no remote).
  const current = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).out.trim();
  for (const base of ['@{upstream}', 'origin/HEAD', ...['main', 'master'].filter((b) => b !== current)]) {
    const mb = git(root, ['merge-base', 'HEAD', base]);
    if (!mb.ok) continue;
    const diff = git(root, ['diff', '--name-only', '-z', mb.out.trim(), 'HEAD']);
    for (const p of diff.out.split('\0')) if (p) changed.add(p);
    break;
  }
  return [...changed].sort();
}

export function sha1(text) {
  return createHash('sha1').update(text).digest('hex');
}
