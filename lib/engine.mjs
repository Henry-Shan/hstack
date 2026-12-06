// The two things hstack does: run the checks somebody asked for (`verify`), and
// decide at the end of a turn whether Claude may stop (`gate`).

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { detect, isDoc, loadConfig, select, under } from './detect.mjs';
import { changedBetween, changedOnBranch, fingerprint, gitRoot, snapshot, stateDir } from './git.mjs';
import { readJourney } from './journey.mjs';
import { DEFAULT_TIMEOUT_MS, runChecks, runPlaywright } from './run.mjs';
import { ctx, isCtxCommand, liveDir, setLive } from './live.mjs';
import { diagnose, errorLine } from './diagnose.mjs';
import { dashboardHtml } from './dashboard.mjs';
import { loadEvents, recordInterrupt, recordMark, recordPrompt, recordStop, stats, workedElsewhere } from './record.mjs';
import { mergeCheck } from './merge.mjs';
import { abRun } from './ab.mjs';
import { rebuild, writeOut } from './request.mjs';
import { isUp, readViewer, serve, viewerUrl } from './serve.mjs';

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

/** What a reader needs to draw a check before it has run: its name, and the command behind it. */
const describe = (c) => ({
  name: c.name, kind: c.kind, source: c.source,
  command: c.command || (c.builtin ? 'built in' : (c.argv || []).map((a) => (a.includes('/node_modules/.bin/') ? a.split('/').pop() : a)).join(' ')),
  ...(c.cwd && c.cwd !== '.' ? { cwd: c.cwd } : {}),
});

async function execute({ root, dir, selected, detected, changed, reason, trigger, onEvent, before, baseline = null, session = null }) {
  const { concurrency, timeoutMs } = settings(detected.config);
  const started = Date.now();
  onEvent({
    t: 'plan', trigger, changed: changed.length, cached: false,
    checks: selected.map(describe), unavailable: detected.unavailable, notes: detected.notes,
    at: new Date(started).toISOString(),
  });
  const ran = await runChecks(selected, { root, concurrency, timeoutMs, onEvent, baseline });
  if (dir) remember(dir, ran);
  // The signatures are for remembering, not for reading: one per problem line
  // would make every record the size of the lint output.
  const commands = new Map(selected.map((c) => [c.name, describe(c)]));
  const checks = ran.map(({ sig, ...c }) => ({ ...c, command: commands.get(c.name)?.command, ...(commands.get(c.name)?.cwd ? { cwd: commands.get(c.name).cwd } : {}) }));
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
    checks: result.checks.map((c) => ({ name: c.name, kind: c.kind, source: c.source, command: c.command, ...(c.cwd ? { cwd: c.cwd } : {}) })),
    unavailable: result.unavailable, notes: result.notes, at: result.at,
  });
  for (const c of result.checks) {
    for (const t of c.journey?.tests || []) onEvent({ t: 'journey', name: c.name, total: c.journey.total, done: c.journey.done, test: t, cached: true });
    onEvent({
      t: 'end', name: c.name, state: c.state, ms: c.ms, tail: c.tail, cached: true,
      ...(c.summary ? { summary: c.summary } : {}),
      ...(c.problems ? { problems: c.problems } : {}), ...(c.old ? { old: c.old } : {}),
    });
  }
}

/**
 * Run the checks for what this branch touches. The one a person or a skill
 * calls; it never blocks anything, it reports.
 */
export async function verify({ cwd, all = false, only = [], kind = null, onEvent = () => {} }) {
  const root = gitRoot(cwd);
  const at = root || cwd;
  const detected = detect(at);
  // Outside a repository there is no "what changed", so the honest scope is
  // everything.
  const changed = root ? changedOnBranch(root) : [];
  const { selected, reason } = select(detected.checks, changed, { all: all || !root, only, kind });
  const before = root ? fingerprint(snapshot(root), VERSION) : 'no-repository';
  const dir = root ? stateDir(root) : null;
  // No baseline here on purpose: a run somebody asked for reports the tree as
  // it is. It also records what it found, so running `hstack check --all`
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
  writeState(dir, `turn.${safe(session)}.json`, { ...snapshot(root), baseline, seen: Object.keys(record), at: new Date().toISOString() });
  // A new prompt is a new turn: whatever was tried last time is not held
  // against this one.
  rmSync(join(dir, `attempts.${safe(session)}.json`), { force: true });
  prune(dir);
  return true;
}

function blockReason(result, attempt, max, seen, slip) {
  const failed = result.checks.filter((c) => c.state === 'failed');
  const total = result.checks.length;
  const lines = [
    `hstack: ${failed.length} of ${total} check${total === 1 ? '' : 's'} failed after this turn's edits — ${failed.map((c) => c.name).join(', ')}.`,
    `These are this repository's own checks, so the same failure would stop the change in CI. Fix what the output points at and the gate clears by itself (attempt ${attempt} of ${max}). If a failure was already there before this turn and is not yours to fix, say so plainly instead of working around it.`,
    // What went wrong in the agent's own steps, where the gate can tell (lib/diagnose.mjs).
    ...(slip ? [`Likely slip (${slip.type}): ${slip.line}`] : []),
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
 * Has this turn's change to the app been shown working in a browser?
 *
 * The checks above answer "does it compile, lint and pass its tests". They do
 * not answer "does the button work", and the answer to that used to be a
 * person clicking it. Where a project has Playwright, the gate asks Claude for
 * the second answer too — once, for a turn that touched the app — and reads
 * the answer from the journal any Playwright run in the session leaves.
 *
 *   off         switched off in .hstack.json
 *   not-needed  no Playwright here, or the turn did not touch the app
 *   none        the app changed and no journey has run this turn
 *   stale       a journey ran, and then the code was edited again
 *   failed      the journey that ran is failing
 *   passed      a journey ran after the last edit, and passed
 */
/**
 * How far the gate goes for a browser run, from `proof` in .hstack.json:
 *
 *   optional  (the default) the agent decides; the gate only sends back a
 *             journey that ran and failed
 *   required  a turn that changed the app and ran no journey is sent back for
 *             one, once
 *   off       journeys are not the gate's business at all
 */
export function proofMode(config) {
  return config?.proof === false || config?.proof === 'off' ? 'off' : config?.proof === 'required' ? 'required' : 'optional';
}

function proofOf({ root, dir, detected, changed, start, result }) {
  if (proofMode(detected.config) === 'off') return { state: 'off' };
  const suites = detected.checks.filter((c) => c.kind === 'e2e');
  if (!suites.length) return { state: 'not-needed' };
  const dirs = [...new Set(suites.map((c) => c.cwd || '.'))];
  const touched = changed.filter((f) => !isDoc(f) && dirs.some((d) => under(f, d)));
  if (!touched.length) return { state: 'not-needed' };
  const where = dirs.find((d) => touched.some((f) => under(f, d)));

  // A suite the gate ran itself this time is the freshest evidence there is.
  const own = result.checks.filter((c) => c.journey);
  if (own.length) {
    const failing = own.flatMap((c) => c.journey.tests).filter((t) => !['passed', 'skipped'].includes(t.status));
    return failing.length ? { state: 'failed', where, run: result.at, failing: failing.map(brief) } : { state: 'passed', where, run: result.at };
  }

  const file = join(dir, 'journal.live.ndjson');
  if (!existsSync(file)) return { state: 'none', where };
  const journey = readJourney(readFileSync(file, 'utf8')).toJSON();
  const began = journey.began ? Date.parse(journey.began) : 0;
  // Before the turn began is somebody else's run, about somebody else's code.
  if (!journey.tests.length || !start?.at || began < Date.parse(start.at)) return { state: 'none', where };

  // Edited after the browser last looked: what it saw is not what is here now.
  const finished = statSync(file).mtimeMs;
  const lastEdit = Math.max(0, ...touched.map((f) => { try { return statSync(join(root, f)).mtimeMs; } catch { return 0; } }));
  if (lastEdit > finished + 1000) return { state: 'stale', where, run: journey.began };

  const failing = journey.tests.filter((t) => !['passed', 'skipped'].includes(t.status));
  if (journey.status === 'running') return { state: 'none', where };
  return failing.length ? { state: 'failed', where, run: journey.began, failing: failing.map(brief) } : { state: 'passed', where, run: journey.began, tests: journey.tests.length };
}

/** A failing journey in one line: the test, the step it died on, and why. */
function brief(t) {
  const step = [...t.steps].reverse().find((s) => s.status === 'failed');
  return { title: t.title, step: step?.title, error: step?.error || t.error, screen: t.screen };
}

function proofReason(proof) {
  const from = proof.where && proof.where !== '.' ? ` (the journeys are under ${proof.where})` : '';
  if (proof.state === 'failed') {
    const lines = proof.failing.slice(0, 4).map((f) => `✗ ${f.title}${f.step ? `\n    at: ${f.step}` : ''}${f.error ? `\n    ${f.error}` : ''}${f.screen ? `\n    screenshot: ${f.screen}` : ''}`);
    return `hstack: the checks pass, but the journey that ran in the browser is failing.\nFix the code — or the journey, if the journey is what is wrong — and run it again with \`hstack prove <journey file>\`${from}. Read the screenshot if the step does not explain it.\n\n${lines.join('\n')}`;
  }
  if (proof.state === 'stale') {
    return `hstack: the checks pass, but the code was edited after the journey last ran, so what the browser saw is not what is here now. Run it again: \`hstack prove <journey file>\`${from}.`;
  }
  // The command named here is the one the workflow names everywhere else. An
  // earlier version said \`npx playwright test\` in this message alone; Claude
  // did as this message said, and the run stopped at a permission prompt that
  // \`hstack prove\` would never have raised.
  return `hstack: the checks pass, but this turn changed the app and nothing has shown it working in a browser.\nProve it: run the journey that covers what you changed — \`hstack prove <journey file>\`${from}, exactly that with nothing appended. If no journey covers it, write one (the prove skill has the fixture), or say plainly why this change needs none. This is asked once: stop again without a run and it is left for the person.`;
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
export async function gate({ cwd, session, prerun = false, force = false, reply = '', shadowed = false, elsewhere = false, onEvent = () => {} }) {
  const done = (action, extra = {}) => {
    onEvent({ t: 'done', action, ...extra });
    return { action, ...extra };
  };

  const root = gitRoot(cwd);
  if (!root) return done('idle', { note: 'not a git repository' });
  const dir = stateDir(root);
  const { config } = loadConfig(root);
  // `force` is the agent running its own pre-flight: pausing the gate stops
  // hstack interrupting at the end of a turn, not Claude checking its work.
  if (!force && config.gate === false) return done('idle', { note: 'the gate is switched off in .hstack.json' });
  if (!force && existsSync(join(dir, 'paused'))) return done('idle', { note: 'paused' });

  const now = snapshot(root);
  const start = readState(dir, `turn.${safe(session)}.json`);
  // With no record of where the turn began — the plugin was installed
  // mid-session, say — the dirty tree is the best available answer.
  // Work done in another worktree has no start of turn there: what its branch
  // holds against the base, committed or not, is the work to check.
  const changed = start ? changedBetween(root, start, now) : elsewhere ? changedOnBranch(root) : Object.keys(now.files).sort();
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

  const proof = proofOf({ root, dir, detected, changed, start, result });
  // What a block is remembered by: the tree, and for a proof block, which
  // state of the evidence it was about. A journey that ran and failed is a
  // different thing to send back than no journey at all, on the same tree.
  // Whether a browser run is the agent's call or the gate's is the project's
  // to say. By default it is the agent's: a journey is worth its minutes on a
  // change of some size, not on a renamed variable, and only the agent knows
  // which this was. What is never optional is a journey that ran and failed.
  const needsProof = proof.state === 'failed' || (proofMode(detected.config) === 'required' && ['none', 'stale'].includes(proof.state));
  const proofKeys = result.fingerprints.map((f) => `${f}|proof:${proof.state}:${proof.run || ''}`);

  let decision;
  if (result.ok && !needsProof) decision = { action: 'pass' };
  else if (result.ok && proofKeys.some((k) => attempts.blockedFor.includes(k))) {
    decision = {
      action: 'release', attempt: attempts.count,
      note: proof.state === 'failed' ? 'the journey is still failing and nothing changed — left for you' : 'not shown working in a browser — left for you',
    };
  } else if (result.ok && attempts.count >= maxAttempts) {
    decision = { action: 'release', attempt: attempts.count, note: `still not proved after ${maxAttempts} attempt${maxAttempts === 1 ? '' : 's'} — left for you` };
  } else if (result.ok) {
    decision = { action: 'block', attempt: attempts.count + 1, why: 'proof' };
  } else if (result.fingerprints.some((f) => attempts.blockedFor.includes(f))) {
    // Sent back once already for exactly this tree, and it came back
    // unchanged. Saying the same thing again cannot produce a different
    // answer; the failure stays on screen and the person decides.
    decision = { action: 'release', attempt: attempts.count, note: 'sent back once and nothing changed — left for you' };
  } else if (attempts.count >= maxAttempts) {
    decision = { action: 'release', attempt: attempts.count, note: `still failing after ${maxAttempts} attempt${maxAttempts === 1 ? '' : 's'} — left for you` };
  } else {
    decision = { action: 'block', attempt: attempts.count + 1 };
  }

  // Shadow: the checks run and the verdict is recorded, but nothing is ever
  // sent back — the same sessions measured with the gate's eyes and without
  // its hands, which is what an honest with/without comparison needs.
  const shadow = !force && !prerun && (shadowed || config.gate === 'shadow' || process.env.HSTACK_GATE === 'shadow');
  if (shadow) {
    const failedNow = result.checks.filter((c) => c.state === 'failed');
    const slip = decision.action === 'block' && !decision.why && config.diagnose !== false
      ? diagnose({ failed: failedNow, reply, ranItself: result.agentRanFor === fp, previous: {} }) || undefined
      : undefined;
    writeState(dir, 'last.json', { ...result, proof, gate: { action: 'shadow', shadowOf: decision.action, why: decision.why, slip: slip?.type } });
    return done('shadow', { ...summary, shadowOf: decision.action, why: decision.why, slip, proof, result, changed });
  }

  if (!prerun) {
    if (decision.action === 'pass') rmSync(join(dir, attemptsFile), { force: true });
    if (decision.action === 'block') {
      const keys = decision.why === 'proof' ? proofKeys : result.fingerprints;
      // For a failure, what it said: the next block can then tell a fix that
      // missed the cause from one that moved on to the next error.
      const failedNow = decision.why ? [] : result.checks.filter((c) => c.state === 'failed');
      const errors = Object.fromEntries(failedNow.map((c) => [c.name, errorLine(c.tail)]));
      if (!decision.why && config.diagnose !== false) {
        decision.slip = diagnose({ failed: failedNow, reply, ranItself: result.agentRanFor === fp, previous: attempts.errors || {} }) || undefined;
      }
      writeState(dir, attemptsFile, { count: attempts.count + 1, blockedFor: [...attempts.blockedFor, ...keys], errors: { ...(attempts.errors || {}), ...errors } });
      decision.reason = decision.why === 'proof' ? proofReason(proof) : blockReason(result, decision.attempt, maxAttempts, start?.seen, decision.slip);
    }
    writeState(dir, 'last.json', { ...result, proof, gate: { action: decision.action, attempt: decision.attempt, maxAttempts, note: decision.note, why: decision.why, slip: decision.slip?.type } });
  } else {
    // A run made ahead of the decision still says what it found about proof,
    // so whoever reads the record — the pane, the agent — sees the whole of it.
    // agentRanFor: the agent has seen this tree's result itself, which the
    // gate's diagnosis needs to tell a misread result from an unchecked one.
    writeState(dir, 'last.json', { ...result, proof, agentRanFor: fp });
    if (decision.action === 'block' && decision.why === 'proof') decision.reason = proofReason(proof);
  }
  return done(decision.action, { ...summary, ...decision, proof, result, changed });
}

/** Whether this session has a recorded start of turn in this checkout. */
export function turnExists({ cwd, session }) {
  const root = gitRoot(cwd);
  return Boolean(root && session && existsSync(join(stateDir(root), `turn.${safe(session)}.json`)));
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

// ───────────────────────────────────────────── journeys Claude runs itself

/**
 * At the start of a session: arrange for any Playwright run made from it to
 * report to hstack, whoever starts it.
 *
 * Claude runs journeys with plain `npx playwright test`, not through this
 * engine, and those are the runs most worth watching. CLAUDE_ENV_FILE is
 * sourced before each command Claude runs, so one line there adds the reporter
 * to all of them.
 *
 * The line points at a copy kept in the plugin's data directory, and tests
 * that the copy exists before exporting it. A plugin's own directory moves on
 * every update, and an exported path to a reporter that is no longer there
 * does not degrade quietly — it makes Playwright refuse to start.
 */
export function sessionStart({ envFile = process.env.CLAUDE_ENV_FILE, dataDir = process.env.CLAUDE_PLUGIN_DATA } = {}) {
  if (!envFile || !dataDir) return false;
  // Something else already owns the slot — the VS Code Playwright extension
  // uses the same variable — and it was here first.
  if (process.env.PW_TEST_REPORTER) return false;
  mkdirSync(dataDir, { recursive: true });
  const reporter = join(dataDir, 'pw-reporter.cjs');
  copyFileSync(join(HERE, 'pw-reporter.cjs'), reporter);
  const quoted = `'${reporter.replace(/'/g, `'\\''`)}'`;
  appendFileSync(envFile, `[ -f ${quoted} ] && [ -z "\${PW_TEST_REPORTER:-}" ] && export PW_TEST_REPORTER=${quoted}\n`);
  return true;
}

/** The last Playwright run made in this checkout outside the engine, folded. */
export function liveJourney({ cwd }) {
  const root = gitRoot(cwd);
  if (!root) return null;
  const file = join(stateDir(root), 'journal.live.ndjson');
  if (!existsSync(file)) return null;
  const journey = readJourney(readFileSync(file, 'utf8')).toJSON();
  return journey.tests.length ? { ...journey, at: statSync(file).mtime.toISOString(), file } : null;
}

/**
 * Follow the journal of a Playwright run Claude started, reporting each test
 * as it moves, until the run ends.
 *
 * Reads the whole journal each time it changes rather than tailing it: the
 * reporter starts every run by emptying the file, so "where I had got to" is
 * not a position that survives, and the file is small.
 */
export async function followJourneys({ cwd, onEvent, maxMs = 20 * 60 * 1000, since = Date.now() }) {
  const root = gitRoot(cwd);
  if (!root) return;
  const file = join(stateDir(root), 'journal.live.ndjson');
  const sent = new Map();
  const deadline = Date.now() + maxMs;
  let seen = 0;
  for (;;) {
    let mtime = 0;
    try { mtime = statSync(file).mtimeMs; } catch { /* no run yet */ }
    if (mtime > seen) {
      seen = mtime;
      const journey = readJourney(readFileSync(file, 'utf8')).toJSON();
      // Only a run that began after this follower did: an old journal is the
      // last run, not this one.
      if (journey.began && Date.parse(journey.began) >= since - 3000) {
        for (const test of journey.tests) {
          const text = JSON.stringify(test);
          if (sent.get(test.id) === text) continue;
          sent.set(test.id, text);
          onEvent({ t: 'journey', name: 'claude', total: journey.total, done: journey.done, at: journey.began, test });
        }
        if (journey.status !== 'running') { onEvent({ t: 'journeyEnd', status: journey.status, at: journey.began }); return; }
      }
    }
    if (Date.now() > deadline) return;
    // A beat even when nothing moved, so whoever is reading can decide to stop.
    onEvent({ t: 'tick' });
    await new Promise((r) => setTimeout(r, 300));
  }
}

/**
 * The CLAUDE.md files in force for work in a directory, outermost first: the
 * person's own, then each one from the top of the disk down to the directory.
 *
 * Each is a layer, and says which: `global` for the person's own, `above` for
 * a directory outside the repository, `repo` for the repository's root, and
 * `folder` for one inside it. Only files named for Claude are listed — an
 * AGENTS.md is another tool's file, and the person this was built for did not
 * want it shown as part of Claude's context.
 *
 * Read from the disk rather than waited for. The pane hears each file as
 * Claude Code loads it, but only from the moment the pane itself exists — and
 * a pane opened in a running session then says "no CLAUDE.md here" about a
 * session that has had its instructions for an hour. The first version looked
 * in the working directory alone, and missed both the person's global file
 * and the one a directory above.
 */
export function instructionFiles(cwd, home = homedir()) {
  const root = gitRoot(cwd);
  const found = [];
  const add = (path, layer) => {
    if (!existsSync(path) || found.some((f) => f.path === path)) return;
    const inside = relative(cwd, path);
    const label = !inside.startsWith('..') ? inside : path.startsWith(home + '/') ? `~/${relative(home, path)}` : path;
    found.push({ label, path, layer });
  };
  add(join(home, '.claude', 'CLAUDE.md'), 'global');
  const chain = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    chain.unshift(dir);
    if (dirname(dir) === dir) break;
  }
  for (const dir of chain) {
    // Without a repository, the directory being worked in is the project.
    const layer = root ? (dir === root ? 'repo' : dir.startsWith(root + '/') ? 'folder' : 'above') : dir === cwd ? 'repo' : 'above';
    for (const name of ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md']) add(join(dir, name), layer);
  }
  return found;
}

/** What the pane needs to know about a project before anything has run. */
export function projectFacts({ cwd }) {
  const root = gitRoot(cwd);
  const at = root || cwd;
  const detected = detect(at);
  const dir = root ? stateDir(root) : null;
  const instructions = instructionFiles(cwd);
  // The last run on record, and whether the tree is still the one it ran on.
  // This is what lets a pane that has just been opened — or reloaded, or
  // started in a new session a day later — show the last result lit or grey
  // truthfully, instead of starting from nothing. It is also a better answer
  // than the pane can work out for itself: the fingerprint sees edits made by
  // a shell command or by hand, which the pane never hears about.
  let last = null;
  let journey = null;
  if (dir) {
    const now = fingerprint(snapshot(root), VERSION);
    const record = readState(dir, 'last.json');
    if (record) {
      const { fingerprints = [], selected, ...rest } = record;
      last = { ...rest, isCurrent: fingerprints.includes(now) };
    }
    const live = liveJourney({ cwd });
    // A journey Claude ran counts as current only if the gate has since
    // judged this same tree and accepted that run as its proof.
    if (live) journey = { ...live, isCurrent: Boolean(last?.isCurrent && last.proof?.run && last.proof.run === live.began) };
  }
  return {
    last, journey,
    root: at, isRepository: Boolean(root),
    checks: detected.checks.filter((c) => !c.floor && c.kind !== 'e2e').map((c) => c.name),
    journeys: detected.checks.filter((c) => c.kind === 'e2e').map((c) => ({ name: c.name, cwd: c.cwd || '.' })),
    proof: proofMode(detected.config),
    paused: dir ? existsSync(join(dir, 'paused')) : false,
    gateOff: detected.config.gate === false,
    instructions,
    context: contextPolicy(detected.config),
  };
}

/**
 * What a project says about live context in `.hstack.json`, under `context`:
 * a `budget` in tokens (else where the engine compacts by itself),
 * `reminders` as fractions of it, the `gate` — `fit` (an edit may grow the
 * context if it still fits) or `shrink` — and `retryOnLimit`. Anything not
 * said, or said wrongly, is left to the defaults.
 */
export function contextPolicy(config) {
  const said = config && typeof config.context === 'object' && config.context !== null ? config.context : {};
  const policy = {};
  if (Number.isFinite(said.budget) && said.budget >= 1000) policy.budget = Math.floor(said.budget);
  if (Array.isArray(said.reminders) && said.reminders.every((f) => typeof f === 'number' && f > 0 && f < 1)) policy.reminders = [...said.reminders].sort((a, b) => a - b);
  if (said.gate === 'fit' || said.gate === 'shrink') policy.gate = said.gate;
  // The original's `max_num_retry_on_limit`: how many times, at the limit with
  // no edit of Claude's waiting, the newest turns are rolled back and a
  // compaction demanded, before the engine is left to summarize.
  if (Number.isInteger(said.retryOnLimit) && said.retryOnLimit >= 0 && said.retryOnLimit <= 50) policy.retryOnLimit = said.retryOnLimit;
  // The original's final turn: with no retry left, one more request with a
  // notice, before the engine summarizes.
  if (said.finalTurn === true) policy.finalTurn = true;
  return policy;
}

// ─────────────────────────────────────────────── the agent's proof step

/**
 * Run the journeys the agent names: the ones that cover what it just changed.
 *
 * Which journeys those are is the agent's to know — it made the change — so
 * this takes files and runs exactly those, one worker, in the suite they
 * belong to. The result lands in the live journal, where the pane draws it
 * and the gate counts it as proof.
 */
export async function prove({ cwd, files }) {
  const root = gitRoot(cwd) || cwd;
  const suites = detect(root).checks.filter((c) => c.kind === 'e2e' && c.argv?.[1] === 'test');
  if (!suites.length) return { ok: false, error: 'this project has no Playwright suite hstack can find (no playwright.config, or Playwright is not installed)' };
  // Paths as given, from where the command was run, placed in the suite that
  // holds them; with several suites, the deepest directory that contains the
  // first file is the one.
  const given = files.map((f) => relative(root, join(cwd, f)));
  const outside = given.find((f) => f.startsWith('..'));
  if (outside) return { ok: false, error: `${outside} is outside this repository` };
  const missing = given.find((f) => !existsSync(join(root, f)));
  if (missing) return { ok: false, error: `${missing} does not exist` };
  const suite = [...suites].sort((a, b) => (b.cwd || '.').length - (a.cwd || '.').length)
    .find((c) => !given.length || under(given[0], c.cwd || '.')) || suites[0];
  const dir = join(root, suite.cwd || '.');
  const args = given.map((f) => relative(dir, join(root, f)));
  const started = Date.now();
  const ran = await runPlaywright([suite.argv[0], 'test', ...args, '--workers=1'], { cwd: dir });
  const journey = liveJourney({ cwd: root });
  // Only a journal written by this run: an old one is the last run, not this.
  const mine = journey && Date.parse(journey.at) >= started - 1000 ? journey : null;
  return { ok: ran.state === 'passed', suite: suite.name, tail: ran.tail, journey: mine };
}

const SAFE_ARG = /^[\w@%+=:,./-]+$/;
const VERIFY_FLAGS = new Set(['--all', '--branch', '--json', '--ndjson', '--no-color']);

/**
 * Is this exactly one of hstack's own workflow commands, and nothing else?
 *
 * hstack approves these so that the agent's closing workflow does not stop to
 * ask the person to click "allow" — a workflow that waits for a click is not
 * one the agent runs. It grants nothing the end-of-turn gate does not already
 * do unasked: run this project's own checks and journeys.
 *
 * The test is on the whole command, not a prefix. `hstack check; rm -rf x`
 * is not `hstack check`, and neither is anything with a pipe, a redirect, a
 * substitution or a second command in it.
 */
export function isOwnCommand(command) {
  // The model's edits to its own context: the one form that carries free
  // text, in a here-document the shell does not read. Checked by itself.
  if (isCtxCommand(command)) return true;
  if (typeof command !== 'string' || /[;&|<>$`\\(){}\n"'*?~#!]/.test(command)) return false;
  const words = command.trim().split(/\s+/);
  if (words[0] !== 'hstack' || !words.slice(1).every((w) => SAFE_ARG.test(w))) return false;
  const [, sub, ...rest] = words;
  switch (sub) {
    case 'check':
    case 'verify': {
      for (let i = 0; i < rest.length; i += 1) {
        if (VERIFY_FLAGS.has(rest[i])) continue;
        if ((rest[i] === '--only' || rest[i] === '--kind') && rest[i + 1] && !rest[i + 1].startsWith('-')) { i += 1; continue; }
        return false;
      }
      return true;
    }
    case 'prove':
      return rest.length > 0 && rest.every((w) => !w.startsWith('-'));
    case 'list':
    case 'status':
    case 'journeys':
      return rest.every((w) => w === '--json' || w === '--all' || w === '--no-color');
    default:
      return false;
  }
}

/** The PreToolUse answer for a command hstack will vouch for, or null. */
export function approval({ cwd, input }) {
  if (input?.tool_name !== 'Bash' || !isOwnCommand(input?.tool_input?.command)) return null;
  const root = gitRoot(input.cwd || cwd);
  if (root && loadConfig(root).config.autoApprove === false) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: "hstack's own workflow command: it runs this project's checks and journeys, as the end-of-turn gate already does",
    },
  };
}

// ─────────────────────────────────────────────── the screens, in a browser

/**
 * The journeys there are to look at here: the ones the pane shows — the run
 * Claude made itself, then any the last gate run made — and the files whose
 * changing means there is something new to see.
 */
export function viewing({ cwd }) {
  const root = gitRoot(cwd);
  if (!root) return null;
  const dir = stateDir(root);
  const journeys = [];
  const live = liveJourney({ cwd });
  if (live) journeys.push(live);
  const record = readState(dir, 'last.json');
  const gated = (record?.checks || []).filter((c) => c.journey?.tests?.length).map((c) => c.journey);
  journeys.push(...gated);
  // Which run this is: a page that was looking at the last one goes to this.
  const run = `${live?.began ?? live?.at ?? ''}/${gated.map((j) => j.began ?? '').join(',')}`;
  return { dir, title: basename(root), run, journeys, watch: [join(dir, 'journal.live.ndjson'), join(dir, 'last.json')] };
}

/**
 * Serve this checkout's journeys as a page, until nobody has looked for a
 * while. Runs in the foreground: `viewer`, below, is what starts it aside.
 */
export async function serveViewer({ cwd, port, idleMs }) {
  const at = viewing({ cwd });
  if (!at) return { error: 'not a git repository: hstack keeps no journeys here' };
  return serve({ dir: at.dir, watch: at.watch, read: () => viewing({ cwd }), ...(port !== undefined ? { port } : {}), ...(idleMs !== undefined ? { idleMs } : {}) });
}

/**
 * Where this checkout's journeys can be looked at: the viewer already
 * running here, or one started now and left running by itself.
 *
 * The page is not a file. It was one at first — written when asked for,
 * opened from disk — and was out of date as soon as the next journey ran.
 * Served, it follows the journeys: a page left open shows the next run as it
 * happens, with nothing to press.
 */
export async function viewer({ cwd, bin = join(HERE, '..', 'bin', 'hstack'), waitMs = 6000 }) {
  const root = gitRoot(cwd);
  if (!root) return { error: 'not a git repository: hstack keeps no journeys here' };
  const dir = stateDir(root);
  const running = readViewer(dir);
  if (await isUp(running)) return { url: viewerUrl(running), port: running.port, pid: running.pid, started: false };
  mkdirSync(dir, { recursive: true });
  let child;
  try {
    child = spawn(process.execPath, [bin, 'serve'], { cwd: root, detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch { return { error: 'the viewer could not be started' }; }
  for (const until = Date.now() + waitMs; Date.now() < until;) {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const noted = readViewer(dir);
    if (noted && noted.pid === child.pid && (await isUp(noted))) return { url: viewerUrl(noted), port: noted.port, pid: noted.pid, started: true };
  }
  return { error: 'the viewer did not start' };
}

/** Stop the viewer running here, if one is. Asked, not killed: no process id is trusted. */
export async function stopViewer({ cwd }) {
  const root = gitRoot(cwd);
  const running = root ? readViewer(stateDir(root)) : null;
  if (!(await isUp(running))) return false;
  try { await fetch(`${viewerUrl(running)}stop`, { signal: AbortSignal.timeout(2000) }); } catch { /* it went as it answered */ }
  for (let i = 0; i < 40 && (await isUp(running, 300)); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  return true;
}

// ─────────────────────────────────────────────── a copy, before a file is changed

/**
 * Keep a copy of a file as it stands, and say where.
 *
 * The pane lets a person edit their instruction files, and Enter saves. One
 * such file — a person's global CLAUDE.md, the instructions for everything
 * they do — was found empty after the editor had been used on it, with no
 * copy anywhere but a transcript. So nothing is written from the pane until
 * the file's current contents have been put somewhere first. The copies live
 * under the person's own Claude folder, never beside the file: a backup in a
 * repository gets committed. The last twenty of each file are kept.
 */
export function keep({ file, home = homedir(), at = new Date() }) {
  if (!file || !existsSync(file) || !statSync(file).isFile()) return { error: 'there is no such file to keep a copy of' };
  const dir = process.env.HSTACK_BACKUPS || join(own(home), 'backups');
  const base = file.replace(/^[/\\]+/, '').replace(/[^\w.-]+/g, '_');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${base}.${at.toISOString().replace(/[:.]/g, '-')}`);
  copyFileSync(file, path);
  const older = readdirSync(dir).filter((n) => n.startsWith(`${base}.`)).sort();
  for (const name of older.slice(0, Math.max(0, older.length - 20))) rmSync(join(dir, name), { force: true });
  return { path };
}

// ─────────────────────────────────────────────── on, in this session

/** Where hstack keeps what belongs to the person rather than to one repository. */
function own(home = homedir()) {
  return process.env.HSTACK_HOME || join(home, '.claude', 'hstack');
}

/** The metrics page, drawn from the record (lib/dashboard.mjs), written where hstack keeps the person's own files. */
export function writeStatsPage({ cwd, all = false, sinceMs = 0, title, home }) {
  const s = sessionStats({ cwd, all, sinceMs, home });
  const file = join(own(home), 'stats.html');
  mkdirSync(own(home), { recursive: true });
  writeFileSync(file, dashboardHtml(s, { title }));
  return { file, stats: s };
}

/**
 * Is hstack switched on in this session?
 *
 * It is not, until the person asks for it there: `/hstack`. Installed, it
 * used to start with every session — a snapshot at each prompt, the gate at
 * each stop, its workflow in Claude's instructions — and the person it was
 * built for did not want a tool they had not asked for in the session at hand
 * working on it. So the hooks Claude Code runs by themselves look here first,
 * and do nothing for a session that is not marked. The mark is kept under the
 * person's own Claude folder, by session, so that it holds across a resume and
 * in whatever directory the session moves to.
 */
export function isSessionOn(session, { home } = {}) {
  return Boolean(session) && existsSync(join(own(home), 'sessions', safe(session)));
}

/** Make, or remove, the file a session's context is mirrored in. */
export function live({ session, on, home }) {
  return setLive({ home: own(home), session, on });
}

/** The last request as it was sent, written out beside the session's mirror: see lib/request.mjs. */
export async function sent({ transcript, session, home }) {
  const request = await rebuild(transcript);
  if (request.error) return { error: request.error };
  return writeOut(join(liveDir(own(home), session), 'request'), request);
}

/** One of the model's own edits to its context: see lib/live.mjs. */
export function editContext({ session, op, spec, note, home }) {
  return ctx({ home: own(home), session, op, spec, note });
}

/**
 * Is the gate in shadow for this session — set when it was switched on with
 * `--shadow`? Kept in the session's own mark, not the environment, so the
 * code a session works on (its tests, its own gate) never inherits it.
 */
export function isSessionShadow(session, { home } = {}) {
  try {
    return Boolean(session) && readFileSync(join(own(home), 'sessions', safe(session)), 'utf8').includes('shadow');
  } catch {
    return false;
  }
}

/** Switch hstack on, or off, for one session; `shadow`: its gate records and never sends back. */
export function setSession({ session, on, home, at = new Date(), shadow = false }) {
  if (!session) return false;
  const dir = join(own(home), 'sessions');
  const file = join(dir, safe(session));
  if (!on) { rmSync(file, { force: true }); return false; }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${at.toISOString()}\n${shadow ? 'shadow\n' : ''}`);
  // Sessions end and nothing says so: marks a month old are cleared here.
  for (const name of readdirSync(dir)) {
    try { if (at.getTime() - statSync(join(dir, name)).mtimeMs > 30 * 24 * 3600 * 1000) rmSync(join(dir, name), { force: true }); } catch { /* gone already */ }
  }
  return true;
}

// ─────────────────────────────────────────────── the record

/** Where sessions are recorded: lib/record.mjs. */
export function recordDir(home) {
  return join(own(home), 'record');
}

/** The prompt that starts a turn, recorded. */
export function recordTurnStart({ session, cwd, prompt, transcript, watched = true, home, at }) {
  return recordPrompt({ dir: recordDir(home), session, cwd, prompt, transcript, watched, at, version: VERSION });
}

/** How a turn ended — the gate's verdict, Claude's last words, the cost — recorded. */
export function recordTurnEnd({ session, cwd, transcript, reply, gate: verdict, changed = null, isContinuation, home, at }) {
  return recordStop({ dir: recordDir(home), session, cwd, transcript, reply, gate: verdict, changed, isContinuation, at, version: VERSION });
}

/**
 * Is every session recorded — those hstack was not switched on in too, with
 * no gate, writing nothing into their repositories? Yes, until the person
 * says `hstack record off`.
 */
export function isRecordingOn({ home } = {}) {
  return !existsSync(join(own(home), 'record-off'));
}

export function setRecording({ on, home }) {
  const file = join(own(home), 'record-off');
  if (on) rmSync(file, { force: true });
  else {
    mkdirSync(own(home), { recursive: true });
    writeFileSync(file, `${new Date().toISOString()}\n`);
  }
  return on;
}

/** Claude was stopped mid-turn by the person: lib/record.mjs. */
export function interruptTurn({ session, cwd, home, at }) {
  return recordInterrupt({ dir: recordDir(home), session, cwd, at, version: VERSION });
}

/** What a branch holds against its base, for a turn that worked in another worktree of a session hstack does not watch. */
export function branchChanges(root) {
  return changedOnBranch(root);
}

/** The repository this turn's edits went into, where it is not the session's own: lib/record.mjs. */
export function turnWorkedIn({ session, cwd, transcript, home }) {
  return workedElsewhere({ dir: recordDir(home), session, cwd, transcript });
}

/** The person's own word on the task at hand: lib/record.mjs MARKS. */
export function markTask({ session, cwd, mark, note, home, at }) {
  return recordMark({ dir: recordDir(home), session, cwd, mark, note, at, version: VERSION });
}

/** The same task run several times, gate on and in shadow, headless, in throwaway clones: lib/ab.mjs. */
export function abTest({ cwd, task, runs, modes, model, parallel, keep, onRun }) {
  return abRun({ cwd, task, runs, modes, model, parallel, keep, onRun, bin: join(HERE, '..', 'bin', 'hstack') });
}

/** The numbers: for this repository, or `all` of them, since `sinceMs`. */
export function sessionStats({ cwd, all = false, sinceMs = 0, sessions = null, home, now = Date.now() }) {
  const root = all || sessions ? null : gitRoot(cwd);
  const events = loadEvents(recordDir(home), { since: sinceMs, root }).filter((e) => !sessions || sessions.includes(e.session));
  return { root, ...stats(events, { now }) };
}

/** The branches merged in a scratch worktree, and every check run on the result: lib/merge.mjs. */
export function mergeAndCheck({ cwd, branches, into }) {
  return mergeCheck({ cwd, branches, into, check: (at) => verify({ cwd: at, all: true }) });
}

