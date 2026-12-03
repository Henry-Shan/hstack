// The two things hstack does: run the checks somebody asked for (`verify`), and
// decide at the end of a turn whether Claude may stop (`gate`).

import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { detect, loadConfig, select } from './detect.mjs';
import { changedBetween, changedOnBranch, fingerprint, gitRoot, snapshot, stateDir } from './git.mjs';
import { DEFAULT_TIMEOUT_MS, runChecks } from './run.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const VERSION = (() => {
  try { return JSON.parse(readFileSync(join(HERE, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version; } catch { return '0.0.0'; }
})();

const DEFAULT_MAX_ATTEMPTS = 3;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// ─────────────────────────────────────────────────────────────── state

const safe = (id) => String(id || 'none').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);

function readState(dir, name) {
  try { return JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { return null; }
}

function writeState(dir, name, value) {
  // Rename into place: a reader — the pane, a second gate — must never see half
  // a file.
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, join(dir, name));
}

function prune(dir) {
  for (const f of readdirSync(dir)) {
    if (!/^(turn|attempts)\./.test(f)) continue;
    try { if (Date.now() - statSync(join(dir, f)).mtimeMs > WEEK_MS) rmSync(join(dir, f)); } catch { /* raced */ }
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * One run per checkout at a time.
 *
 * Two gates for the same stop can exist: the pane runs the checks first so it
 * can draw them live, then the command hook runs to give the verdict. Normally
 * the second finds the first's result and returns it. The lock is for the case
 * where the first is still going — the second waits and then reads the result,
 * instead of running every check a second time beside it.
 */
function lock(dir, maxWaitMs = 20 * 60 * 1000) {
  const path = join(dir, 'lock');
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    try {
      writeFileSync(path, `${process.pid} ${Date.now()}`, { flag: 'wx' });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') break;
      const [pid, at] = (() => { try { return readFileSync(path, 'utf8').split(' ').map(Number); } catch { return [0, 0]; } })();
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch { /* owner is gone */ }
      if (!alive || Date.now() - at > maxWaitMs || Date.now() > deadline) { rmSync(path, { force: true }); continue; }
      sleep(150);
    }
  }
  const release = () => {
    try { if (readFileSync(path, 'utf8').startsWith(`${process.pid} `)) rmSync(path, { force: true }); } catch { /* not ours */ }
  };
  process.once('exit', release);
  return release;
}

// ────────────────────────────────────────────────────────────── running

function settings(config) {
  return {
    concurrency: Number(config.concurrency) > 0 ? Number(config.concurrency) : 3,
    timeoutMs: Number(config.timeoutSeconds) > 0 ? Number(config.timeoutSeconds) * 1000 : DEFAULT_TIMEOUT_MS,
    maxAttempts: Number.isInteger(config.maxAttempts) && config.maxAttempts >= 0 ? config.maxAttempts : DEFAULT_MAX_ATTEMPTS,
  };
}

const describe = (c) => ({ name: c.name, kind: c.kind, source: c.source });

async function execute({ root, dir, selected, detected, changed, reason, trigger, onEvent, before, baseline = null, session = null }) {
  const { concurrency, timeoutMs } = settings(detected.config);
  const started = Date.now();
  onEvent({
    t: 'plan', trigger, changed: changed.length, cached: false,
    checks: selected.map(describe), unavailable: detected.unavailable, notes: detected.notes,
  });
  const ran = await runChecks(selected, { root, concurrency, timeoutMs, onEvent, baseline });
  if (dir) remember(dir, ran);
  // The signatures are for remembering, not for reading: one per problem line
  // would make every record the size of the lint output.
  const checks = ran.map(({ sig, ...c }) => c);
  // A check may write into the tree — a report, a snapshot, a build-info file.
  // Both fingerprints are kept so the same result is recognised from either
  // side of that write.
  const after = dir ? fingerprint(snapshot(root), VERSION) : before;
  const failed = checks.filter((c) => c.state === 'failed').map((c) => c.name);
  return {
    // `known` failures were red before the turn and are no worse now. They are
    // reported, never hidden, and they are not this result's to answer for.
    ok: failed.length === 0,
    trigger, session, root, at: new Date(started).toISOString(), ms: Date.now() - started,
    checks, failed, known: checks.filter((c) => c.state === 'known').map((c) => c.name),
    selected: selected.map((c) => c.name).sort(),
    unavailable: detected.unavailable, notes: detected.notes,
    reason, changed: changed.length,
    fingerprints: [...new Set([before, after])],
  };
}

/**
 * What each check last reported, kept per checkout.
 *
 * This is the memory that makes "already failing" answerable. Without it the
 * gate, dropped into a repository where lint has been red for a month, sends
 * Claude after forty-two errors it did not write — which is what happened the
 * first time this ran on a real project. A turn begins by copying the failing
 * entries (see turnStart), and is then judged against that copy.
 */
function remember(dir, ran) {
  const record = readState(dir, 'checks.json') || {};
  const at = new Date().toISOString();
  for (const c of ran) record[c.name] = c.state === 'passed' ? { state: 'passed', at } : { state: 'failed', sig: c.sig || {}, at };
  writeState(dir, 'checks.json', record);
}

function replay(result, onEvent) {
  onEvent({
    t: 'plan', trigger: result.trigger, changed: result.changed, cached: true,
    checks: result.checks.map(describe), unavailable: result.unavailable, notes: result.notes,
  });
  for (const c of result.checks) {
    onEvent({
      t: 'end', name: c.name, state: c.state, ms: c.ms, tail: c.tail, cached: true,
      ...(c.problems ? { problems: c.problems } : {}), ...(c.old ? { old: c.old } : {}),
    });
  }
}

/**
 * Run the checks for what this branch touches. The one a person or a skill
 * calls; it never blocks anything, it reports.
 */
export async function verify({ cwd, all = false, only = [], onEvent = () => {} }) {
  const root = gitRoot(cwd);
  const at = root || cwd;
  const detected = detect(at);
  // Outside a repository there is no "what changed", so the honest scope is
  // everything.
  const changed = root ? changedOnBranch(root) : [];
  const { selected, reason } = select(detected.checks, changed, { all: all || !root, only });
  const before = root ? fingerprint(snapshot(root), VERSION) : 'no-repository';
  const dir = root ? stateDir(root) : null;
  // No baseline here on purpose: a run somebody asked for reports the tree as
  // it is. It also records what it found, so running `hstack verify --all`
  // once in a new checkout teaches the gate what was already failing.
  const result = await execute({ root: at, dir, selected, detected, changed, reason, trigger: 'manual', onEvent, before });
  if (dir) writeState(dir, 'last.json', result);
  onEvent({ t: 'done', ok: result.ok, failed: result.failed, ms: result.ms, reason: result.reason, action: result.ok ? 'pass' : 'fail' });
  return result;
}

/** The plan without running it: every check, where it came from, what is missing. */
export function plan({ cwd, all = false }) {
  const root = gitRoot(cwd);
  const at = root || cwd;
  const detected = detect(at);
  const changed = root ? changedOnBranch(root) : [];
  const { selected, reason } = select(detected.checks, changed, { all: all || !root });
  const dir = root ? stateDir(root) : null;
  return {
    root: at, isRepository: Boolean(root), changed, reason,
    checks: detected.checks, selected: selected.map((c) => c.name),
    unavailable: detected.unavailable, notes: detected.notes,
    paused: dir ? existsSync(join(dir, 'paused')) : false,
    gateOff: detected.config.gate === false,
  };
}

// ───────────────────────────────────────────────────────────── the turn

/**
 * Record the tree as a turn begins.
 *
 * The gate's question is "did this turn leave edits behind", and the only way
 * to answer it is to know what the tree looked like before. A dirty tree is not
 * the answer: people work with uncommitted changes, and a turn that only
 * answered a question must not be held responsible for a type error that was
 * sitting in somebody's half-finished file when it started.
 */
export function turnStart({ cwd, session }) {
  const root = gitRoot(cwd);
  if (!root) return false;
  const dir = stateDir(root);
  const record = readState(dir, 'checks.json') || {};
  const baseline = {};
  for (const [name, c] of Object.entries(record)) if (c.state === 'failed') baseline[name] = c.sig || {};
  // Frozen here, for the whole turn. Results recorded while the turn runs do
  // not move it, so a failure Claude introduces stays "new" through every
  // attempt at fixing it and cannot become its own excuse.
  writeState(dir, `turn.${safe(session)}.json`, { ...snapshot(root), baseline, seen: Object.keys(record) });
  // A new prompt is a new turn: whatever was tried last time is not held
  // against this one.
  rmSync(join(dir, `attempts.${safe(session)}.json`), { force: true });
  prune(dir);
  return true;
}

function blockReason(result, attempt, max, seen) {
  const failed = result.checks.filter((c) => c.state === 'failed');
  const total = result.checks.length;
  const lines = [
    `hstack: ${failed.length} of ${total} check${total === 1 ? '' : 's'} failed after this turn's edits — ${failed.map((c) => c.name).join(', ')}.`,
    `These are this repository's own checks, so the same failure would stop the change in CI. Fix what the output points at and the gate clears by itself (attempt ${attempt} of ${max}). If a failure was already there before this turn and is not yours to fix, say so plainly instead of working around it.`,
    '',
  ];
  let budget = 6000;
  for (const c of failed) {
    const body = c.tail.slice(-25).map((l) => `    ${l}`).join('\n').slice(-Math.max(400, Math.floor(budget / failed.length)));
    // Say how much of this is known to be new. On first sight nothing is
    // known, and pretending otherwise would send Claude to fix a backlog.
    const context = c.old
      ? `new since before this turn; ${c.old} other problem${c.old === 1 ? ' was' : 's were'} already there and ${c.old === 1 ? 'is' : 'are'} not shown`
      : seen && !seen.includes(c.name)
        ? 'first time hstack has run this check here, so some of this may predate the turn'
        : c.source;
    lines.push(`✗ ${c.name}  (${context})`, body, '');
    budget -= body.length;
  }
  if (result.known?.length) lines.push(`Already failing before this turn, and no worse now — not yours to fix: ${result.known.join(', ')}.`);
  return lines.join('\n').trimEnd();
}

/**
 * At the end of a turn: may Claude stop?
 *
 * Returns one of
 *   idle     nothing for the gate to do — no edits this turn, paused, no repository
 *   pass     the checks for what changed all passed (or there were none to run)
 *   block    something failed; `reason` is what Claude is sent back with
 *   release  something still fails, but sending it back again would not help
 *
 * `prerun` runs and records the checks without taking a decision. The pane uses
 * it to draw the run as it happens; the command hook that follows finds the
 * recorded result and decides. One run, one authority.
 */
export async function gate({ cwd, session, prerun = false, onEvent = () => {} }) {
  const done = (action, extra = {}) => {
    onEvent({ t: 'done', action, ...extra });
    return { action, ...extra };
  };

  const root = gitRoot(cwd);
  if (!root) return done('idle', { note: 'not a git repository' });
  const dir = stateDir(root);
  const { config } = loadConfig(root);
  if (config.gate === false) return done('idle', { note: 'the gate is switched off in .hstack.json' });
  if (existsSync(join(dir, 'paused'))) return done('idle', { note: 'paused' });

  const now = snapshot(root);
  const start = readState(dir, `turn.${safe(session)}.json`);
  // With no record of where the turn began — the plugin was installed
  // mid-session, say — the dirty tree is the best available answer.
  const changed = start ? changedBetween(root, start, now) : Object.keys(now.files).sort();
  if (!changed.length) return done('idle', { note: start ? 'no edits this turn' : 'the working tree is clean' });

  const detected = detect(root);
  const { selected, reason } = select(detected.checks, changed);
  const fp = fingerprint(now, VERSION);
  const wanted = selected.map((c) => c.name).sort();
  // Only this session's own gate runs are reused: a result is judged against
  // the turn's baseline, and one made by hand or by another session was not.
  const fresh = (r) => r && r.trigger === 'gate' && r.session === safe(session)
    && r.fingerprints?.includes(fp) && JSON.stringify(r.selected) === JSON.stringify(wanted);
  const run = () => execute({
    root, dir, selected, detected, changed, reason, trigger: 'gate', onEvent, before: fp,
    baseline: start?.baseline || null, session: safe(session),
  });

  let result = readState(dir, 'last.json');
  if (fresh(result)) replay(result, onEvent);
  else {
    const release = lock(dir);
    try {
      result = readState(dir, 'last.json');
      if (fresh(result)) replay(result, onEvent);
      else {
        result = await run();
        writeState(dir, 'last.json', result);
      }
    } finally { release(); }
  }

  // ── decide
  const { maxAttempts } = settings(config);
  const attemptsFile = `attempts.${safe(session)}.json`;
  const attempts = readState(dir, attemptsFile) || { count: 0, blockedFor: [] };
  const summary = { ok: result.ok, failed: result.failed, known: result.known || [], ms: result.ms, reason: result.reason, maxAttempts };

  let decision;
  if (result.ok) decision = { action: 'pass' };
  else if (result.fingerprints.some((f) => attempts.blockedFor.includes(f))) {
    // Sent back once already for exactly this tree, and it came back
    // unchanged. Saying the same thing again cannot produce a different
    // answer; the failure stays on screen and the person decides.
    decision = { action: 'release', attempt: attempts.count, note: 'sent back once and nothing changed — left for you' };
  } else if (attempts.count >= maxAttempts) {
    decision = { action: 'release', attempt: attempts.count, note: `still failing after ${maxAttempts} attempt${maxAttempts === 1 ? '' : 's'} — left for you` };
  } else {
    decision = { action: 'block', attempt: attempts.count + 1 };
  }

  if (!prerun) {
    if (decision.action === 'pass') rmSync(join(dir, attemptsFile), { force: true });
    if (decision.action === 'block') {
      writeState(dir, attemptsFile, { count: attempts.count + 1, blockedFor: result.fingerprints });
      decision.reason = blockReason(result, decision.attempt, maxAttempts, start?.seen);
    }
    writeState(dir, 'last.json', { ...result, gate: { action: decision.action, attempt: decision.attempt, maxAttempts, note: decision.note } });
  }
  return done(decision.action, { ...summary, ...decision, result });
}

// ──────────────────────────────────────────────────────── pause, status

export function setPaused({ cwd, paused }) {
  const root = gitRoot(cwd);
  if (!root) return null;
  const path = join(stateDir(root), 'paused');
  if (paused) writeFileSync(path, new Date().toISOString());
  else rmSync(path, { force: true });
  return paused;
}

export function status({ cwd }) {
  const root = gitRoot(cwd);
  if (!root) return { version: VERSION, isRepository: false, root: cwd, paused: false, last: null };
  const dir = stateDir(root);
  return { version: VERSION, isRepository: true, root, stateDir: dir, paused: existsSync(join(dir, 'paused')), last: readState(dir, 'last.json') };
}
