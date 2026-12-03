// The two things hstack does: run the checks somebody asked for (`verify`), and
// decide at the end of a turn whether Claude may stop (`gate`).

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { detect, isDoc, loadConfig, select, under } from './detect.mjs';
import { changedBetween, changedOnBranch, fingerprint, gitRoot, snapshot, stateDir } from './git.mjs';
import { readJourney } from './journey.mjs';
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
  writeState(dir, `turn.${safe(session)}.json`, { ...snapshot(root), baseline, seen: Object.keys(record), at: new Date().toISOString() });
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
function proofOf({ root, dir, detected, changed, start, result }) {
  if (detected.config.proof === false) return { state: 'off' };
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
  const from = proof.where && proof.where !== '.' ? ` (from ${proof.where})` : '';
  if (proof.state === 'failed') {
    const lines = proof.failing.slice(0, 4).map((f) => `✗ ${f.title}${f.step ? `\n    at: ${f.step}` : ''}${f.error ? `\n    ${f.error}` : ''}${f.screen ? `\n    screenshot: ${f.screen}` : ''}`);
    return `hstack: the checks pass, but the journey that ran in the browser is failing.\nFix the code — or the journey, if the journey is what is wrong — and run it again${from}. Read the screenshot if the step does not explain it.\n\n${lines.join('\n')}`;
  }
  if (proof.state === 'stale') {
    return `hstack: the checks pass, but the code was edited after the journey last ran, so what the browser saw is not what is here now. Run the journey again${from}.`;
  }
  return `hstack: the checks pass, but this turn changed the app and nothing has shown it working in a browser.\nProve it: run the Playwright journey that covers what you changed${from} — \`npx playwright test <file> --workers=1\`. If no journey covers it, write one (the prove skill has the fixture), or say plainly why this change needs none. This is asked once: stop again without a run and it is left for the person.`;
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

  const proof = proofOf({ root, dir, detected, changed, start, result });
  // What a block is remembered by: the tree, and for a proof block, which
  // state of the evidence it was about. A journey that ran and failed is a
  // different thing to send back than no journey at all, on the same tree.
  const needsProof = ['none', 'stale', 'failed'].includes(proof.state);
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

  if (!prerun) {
    if (decision.action === 'pass') rmSync(join(dir, attemptsFile), { force: true });
    if (decision.action === 'block') {
      const keys = decision.why === 'proof' ? proofKeys : result.fingerprints;
      writeState(dir, attemptsFile, { count: attempts.count + 1, blockedFor: [...attempts.blockedFor, ...keys] });
      decision.reason = decision.why === 'proof' ? proofReason(proof) : blockReason(result, decision.attempt, maxAttempts, start?.seen);
    }
    writeState(dir, 'last.json', { ...result, proof, gate: { action: decision.action, attempt: decision.attempt, maxAttempts, note: decision.note, why: decision.why } });
  }
  return done(decision.action, { ...summary, ...decision, proof, result });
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
 * The instruction files in force for work in a directory: the person's own,
 * then every CLAUDE.md or AGENTS.md from the top of the disk down to it.
 *
 * Read from the disk rather than waited for. The pane hears each file as
 * Claude Code loads it, but only from the moment the pane itself exists — and
 * a pane opened in a running session then says "no CLAUDE.md here" about a
 * session that has had its instructions for an hour. The first version looked
 * in the working directory alone, and missed both the person's global file
 * and the one a directory above.
 */
export function instructionFiles(cwd, home = homedir()) {
  const found = [];
  const add = (path) => {
    if (!existsSync(path) || found.some((f) => f.path === path)) return;
    const inside = relative(cwd, path);
    const label = !inside.startsWith('..') ? inside : path.startsWith(home + '/') ? `~/${relative(home, path)}` : path;
    found.push({ label, path });
  };
  add(join(home, '.claude', 'CLAUDE.md'));
  const chain = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    chain.unshift(dir);
    if (dirname(dir) === dir) break;
  }
  for (const dir of chain) for (const name of ['CLAUDE.md', 'AGENTS.md', '.claude/CLAUDE.md', 'CLAUDE.local.md']) add(join(dir, name));
  return found;
}

/** What the pane needs to know about a project before anything has run. */
export function projectFacts({ cwd }) {
  const root = gitRoot(cwd);
  const at = root || cwd;
  const detected = detect(at);
  const dir = root ? stateDir(root) : null;
  const instructions = instructionFiles(cwd);
  return {
    root: at, isRepository: Boolean(root),
    checks: detected.checks.filter((c) => !c.floor && c.kind !== 'e2e').map((c) => c.name),
    journeys: detected.checks.filter((c) => c.kind === 'e2e').map((c) => ({ name: c.name, cwd: c.cwd || '.' })),
    proof: detected.config.proof !== false,
    paused: dir ? existsSync(join(dir, 'paused')) : false,
    gateOff: detected.config.gate === false,
    instructions,
  };
}
