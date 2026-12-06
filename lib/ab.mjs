// ab — the same task, run several times with the gate on and with it in shadow.
//
// What hstack is worth is a with/without question, asked of the same task more
// than once: one run says little, and the gate's value is in the runs it turns
// around. So: a throwaway clone of this repository for every run, Claude run
// headless in each (`claude -p`) with hstack switched on for that session, the
// gate on in half of them and in shadow — checks run, verdict recorded, nothing
// sent back — in the other half. Every run is marked done as it stands when it
// ends, and the record then says, mode by mode: verified, first try, false
// "done", send-backs, tokens, time, and pass^k across the runs.
//
// Each run's clone is its own, so runs cannot touch the person's checkout or
// each other; inside it Claude runs without permission prompts, which is what
// lets a run finish with nobody there to answer.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, gitRoot } from './git.mjs';

/** One headless run: resolves with its session id and how claude exited. */
function runOne({ bin, root, task, mode, model, env, keep }) {
  const dir = mkdtempSync(join(tmpdir(), `hstack-ab-${mode}-`));
  rmSync(dir, { recursive: true, force: true });
  const cloned = git(root, ['clone', '-q', '--no-hardlinks', root, dir]);
  if (!cloned.ok) return Promise.resolve({ mode, error: `could not clone: ${cloned.err.trim()}` });
  const session = randomUUID();
  const runEnv = { ...process.env, ...env, ...(mode === 'shadow' ? { HSTACK_GATE: 'shadow' } : { HSTACK_GATE: '' }) };
  return new Promise((resolve) => {
    const on = spawn(process.execPath, [bin, 'on', '--session', session], { env: runEnv, stdio: 'ignore' });
    on.on('close', () => {
      // This very hstack, whichever copy launched the runs, so they measure the version being asked about.
      const args = ['-p', '--session-id', session, '--plugin-dir', join(bin, '..', '..'), '--dangerously-skip-permissions', ...(model ? ['--model', model] : []), task];
      const child = spawn('claude', args, { cwd: dir, env: runEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (b) => { out += b; });
      child.stderr.on('data', (b) => { out += b; });
      child.on('error', (err) => resolve({ mode, session, dir, error: err.message }));
      child.on('close', (code) => {
        // Marked done as it stands: the run is over, whatever it left.
        const mark = spawn(process.execPath, [bin, 'mark', 'done', '--session', session, '--cwd', dir], { env: runEnv, stdio: 'ignore' });
        mark.on('close', () => {
          if (!keep) rmSync(dir, { recursive: true, force: true });
          resolve({ mode, session, dir: keep ? dir : null, code, tail: out.trim().split('\n').slice(-3).join('\n') });
        });
      });
    });
  });
}

/**
 * Run `task` `runs` times under each of `modes`, at most `parallel` at once.
 * Returns each run's session, for the record to be read for exactly these.
 */
export async function abRun({ cwd, task, runs = 3, modes = ['gate', 'shadow'], model = '', parallel = 3, keep = false, bin, env = {}, onRun = () => {} }) {
  const root = gitRoot(cwd);
  if (!root) return { error: 'not a git repository' };
  if (!task || !task.trim()) return { error: 'give the task, in quotes' };
  const queue = modes.flatMap((mode) => Array.from({ length: runs }, () => mode));
  const results = [];
  const next = async () => {
    while (queue.length) {
      const mode = queue.shift();
      const r = await runOne({ bin, root, task, mode, model, env, keep });
      results.push(r);
      onRun(r, results.length, runs * modes.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, queue.length)) }, next));
  return { root, task, runs, modes, results };
}
