// merge — do the branches still work once they are put together?
//
// Sessions that share a repository each work on their own branch, in their own
// worktree, so they cannot trip over each other while they work. What isolation
// cannot catch is the moment the branches meet: two changes that pass alone
// and fail together, or that do not merge at all. ("Effective Strategies for
// Asynchronous Software Engineering Agents", arXiv:2603.21489: real isolation,
// and a check where the work is merged, is what kept parallel agents from
// colliding.) So: a scratch worktree at the base, each branch merged into it
// in turn, and every check run on the result. Nothing in the person's own
// checkouts is touched, and the scratch is removed however it ends.

import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, gitRoot } from './git.mjs';

/** Where the base is: the remote's default branch, else main or master, else HEAD. */
export function baseOf(root) {
  const head = git(root, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  if (head.ok && head.out.trim()) return head.out.trim();
  for (const b of ['origin/main', 'origin/master', 'main', 'master']) if (git(root, ['rev-parse', '-q', '--verify', b]).ok) return b;
  return 'HEAD';
}

/** A branch as a ref this repository has: its own, else the remote's (fetched first). */
function resolve(root, branch) {
  if (git(root, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`]).ok) return branch;
  if (git(root, ['rev-parse', '-q', '--verify', branch]).ok) return branch;
  git(root, ['fetch', '-q', 'origin', branch]);
  if (git(root, ['rev-parse', '-q', '--verify', `origin/${branch}`]).ok) return `origin/${branch}`;
  return null;
}

/**
 * Merge `branches` onto `into` in a scratch worktree, and run `check` there.
 * `check(cwd)` is the caller's — `verify` with every check — so this file
 * knows git, not checks.
 */
export async function mergeCheck({ cwd, branches = [], into = null, check }) {
  const root = gitRoot(cwd);
  if (!root) return { ok: false, error: 'not a git repository' };
  const base = into || baseOf(root);
  const wanted = [...new Set(branches.filter(Boolean))];
  if (wanted.length === 0) {
    const current = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).out.trim();
    if (current && current !== 'HEAD') wanted.push(current);
  }
  const refs = [];
  const missing = [];
  for (const b of wanted) {
    const ref = resolve(root, b);
    if (ref) refs.push({ branch: b, ref });
    else missing.push(b);
  }
  if (missing.length) return { ok: false, base, branches: wanted, error: `no such branch here: ${missing.join(', ')}` };

  const scratch = mkdtempSync(join(tmpdir(), 'hstack-merge-'));
  rmSync(scratch, { recursive: true, force: true });
  const added = git(root, ['worktree', 'add', '-q', '--detach', scratch, base]);
  if (!added.ok) return { ok: false, base, branches: wanted, error: `could not make a scratch worktree: ${added.err.trim()}` };
  const merged = [];
  try {
    // A fresh worktree has none of what installing made: borrowed from the checkout it came from.
    for (const name of ['node_modules', '.venv', 'venv', 'vendor', 'target']) {
      if (existsSync(join(root, name)) && !existsSync(join(scratch, name))) {
        try {
          symlinkSync(join(root, name), join(scratch, name));
        } catch {
          /* checks that need it will say so */
        }
      }
    }
    const who = ['-c', 'user.name=hstack', '-c', 'user.email=hstack@localhost'];
    for (const { branch, ref } of refs) {
      const m = git(scratch, [...who, 'merge', '--no-edit', '--no-ff', '-q', ref]);
      if (!m.ok) {
        const files = git(scratch, ['diff', '--name-only', '--diff-filter=U']).out.split('\n').filter(Boolean);
        git(scratch, ['merge', '--abort']);
        return { ok: false, base, branches: wanted, merged, conflict: { branch, files, after: merged } };
      }
      merged.push(branch);
    }
    const result = await check(scratch);
    const checks = (result.checks || []).map((c) => ({ name: c.name, state: c.state, ms: c.ms }));
    return {
      ok: Boolean(result.ok),
      base,
      branches: wanted,
      merged,
      head: git(scratch, ['rev-parse', '--short', 'HEAD']).out.trim(),
      checks,
      failed: result.failed || checks.filter((c) => c.state === 'failed').map((c) => c.name),
      ms: result.ms ?? null,
      tails: Object.fromEntries((result.checks || []).filter((c) => c.state === 'failed').map((c) => [c.name, (c.tail || []).slice(-15)])),
    };
  } finally {
    git(root, ['worktree', 'remove', '--force', scratch]);
    rmSync(scratch, { recursive: true, force: true });
    git(root, ['worktree', 'prune']);
  }
}

/** The result as a person reads it. */
export function renderMerge(r) {
  if (r.error) return `hstack merge-check: ${r.error}`;
  const onto = `${r.branches.join(' + ')} onto ${r.base}`;
  if (r.conflict) {
    const after = r.conflict.after.length ? ` (after merging ${r.conflict.after.join(', ')})` : '';
    return `✗ ${onto}: ${r.conflict.branch} does not merge${after} — conflicts in ${r.conflict.files.join(', ') || 'files git did not name'}.`;
  }
  const lines = [`${r.ok ? '✓' : '✗'} ${onto} (${r.head}): ${r.checks.length} check${r.checks.length === 1 ? '' : 's'}, ${r.failed.length ? `failing: ${r.failed.join(', ')}` : 'all passing'}`];
  for (const [name, tail] of Object.entries(r.tails || {})) lines.push(`  ✗ ${name}`, ...tail.map((l) => `      ${l}`));
  return lines.join('\n');
}
