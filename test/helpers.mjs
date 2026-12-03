import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** A throwaway git repository holding the given files, with one commit. */
export function repo(files = {}, { commit = true } = {}) {
  // realpath: macOS hands out /var/... which git reports as /private/var/...
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-test-')));
  sh(root, 'git', 'init', '-q', '-b', 'main');
  sh(root, 'git', 'config', 'user.email', 'test@example.invalid');
  sh(root, 'git', 'config', 'user.name', 'hstack test');
  sh(root, 'git', 'config', 'commit.gpgsign', 'false');
  write(root, files);
  if (commit) {
    sh(root, 'git', 'add', '-A');
    sh(root, 'git', 'commit', '-q', '--allow-empty', '-m', 'initial');
  }
  return root;
}

export function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
}

export function sh(cwd, bin, ...args) {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${bin} ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}
