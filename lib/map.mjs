// `hstack map` — build, and report on, a code knowledge graph of the project.
//
// The graph itself is graphify's; this is the part that makes it derived
// rather than configured, and that says plainly when it has gone stale. A map
// nobody rebuilds is worse than no map, because it answers confidently.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { gitRoot } from './git.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/** The interpreter graphify was installed into, read from its launcher. */
function graphifyPython() {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    const launcher = join(dir, 'graphify');
    if (!dir || !existsSync(launcher)) continue;
    try {
      const shebang = readFileSync(launcher, 'utf8').split('\n')[0];
      if (shebang.startsWith('#!')) return shebang.slice(2).trim().split(' ')[0];
    } catch { /* a binary launcher: not one we can read */ }
  }
  return null;
}

export function mapStatus(cwd) {
  const root = gitRoot(cwd) || cwd;
  const graph = join(root, 'graphify-out', 'graph.json');
  const python = graphifyPython();
  if (!existsSync(graph)) return { root, installed: Boolean(python), exists: false };
  const builtAt = statSync(graph).mtime;
  // How many commits have landed since: the honest measure of staleness.
  const since = spawnSync('git', ['rev-list', '--count', `--since=${builtAt.toISOString()}`, 'HEAD'], { cwd: root, encoding: 'utf8' });
  const commitsSince = since.status === 0 ? Number(since.stdout.trim()) : null;
  return { root, installed: Boolean(python), exists: true, builtAt: builtAt.toISOString(), commitsSince, graph };
}

export function mapBuild(cwd, { stdio = 'inherit' } = {}) {
  const root = gitRoot(cwd) || cwd;
  const python = graphifyPython();
  if (!python) return { ok: false, why: 'graphify is not installed. Install it with: uv tool install graphifyy' };
  const r = spawnSync(python, [join(HERE, 'map.py')], { cwd: root, stdio });
  return { ok: r.status === 0, why: r.status === 0 ? null : `the build exited with code ${r.status}` };
}
