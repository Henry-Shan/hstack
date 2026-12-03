// Run the checks.
//
// Each one is a child process started by argv with no shell in between, in its
// own process group so a timeout can take down whatever it spawned too — an
// `npm run test` that is killed while its vitest workers carry on is how a
// laptop ends up with forty orphaned node processes.

import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Journey } from './journey.mjs';

const REPORTER = join(dirname(fileURLToPath(import.meta.url)), 'pw-reporter.cjs');

export const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const TAIL_LINES = 40;
const HEADLINES = 8;
const KEEP_BYTES = 4 * 1024 * 1024;

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g;

/**
 * The part of a failing check's output worth reading.
 *
 * npm prints a multi-line epilogue after a failing script — "npm error command
 * sh -c tsc …" and the path of a debug log — and the last forty raw lines of a
 * type error were that epilogue, with the one line that mattered scrolled off
 * the top. Its chatter goes first, then the tail is taken.
 */
export function tailOf(output) {
  const lines = clean(output);
  if (lines.length <= TAIL_LINES) return lines;
  // Both ends. A test runner says what failed at the bottom; a compiler says
  // it at the top, and a crash says it once and then prints a hundred stack
  // frames — the last forty lines of which are forty copies of one frame.
  const head = 8;
  return [...lines.slice(0, head), `… ${lines.length - TAIL_LINES + 1} lines …`, ...lines.slice(-(TAIL_LINES - head - 1))];
}

/**
 * Output as lines worth keeping: no colour codes, no blanks, none of npm's
 * own commentary — including when a task runner has prefixed it, as turbo does
 * with `web:typecheck: npm error code 2`.
 */
function clean(output) {
  return output
    .replace(ANSI, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim() && !NOISE.some((re) => re.test(l.trim())));
}

const NOISE = [
  // npm's commentary on a failed script, bare or behind a task runner's prefix.
  /(^|:\s)npm (error|warn|notice|ERR!|WARN)(\s|$)/,
  // npm's banner before a script runs: `> web@1.0.0 typecheck`.
  /(^|:\s)> \S+@\S+ \S+$/,
  // A task runner's prefix with nothing after it: `web:typecheck:`.
  /^[@\w./-]+:[\w:.-]+:$/,
];

const PROBLEM = /error|fail|panic|exception|assert|expected|received|not ok|✗|✖|×|\S\.\w+[:(]\d+/i;

/**
 * A failing check's output as a list of problems, each with a key that stays
 * the same from one run to the next.
 *
 * This is what lets two runs be compared: "these 42 lint errors were here
 * before the turn, this one was not." The key drops what legitimately varies
 * between runs of the same failure — line and column numbers, which shift when
 * a file is edited above an old error; timings; hashes; the checkout's own
 * path — and keeps the file and the message. Lines that do not look like
 * problems at all (progress, summaries, timestamps) are left out, so a test
 * runner printing a different duration each time does not read as a new
 * failure.
 */
export function problemsOf(output, root = '') {
  const lines = clean(output);
  const looksLikeProblem = lines.filter((l) => PROBLEM.test(l));
  // Output with nothing recognisable in it still has to be comparable.
  return (looksLikeProblem.length ? looksLikeProblem : lines).map((text) => ({
    text,
    key: (root ? text.split(root).join('') : text)
      .replace(/\b[0-9a-f]{7,}\b/gi, '#')
      .replace(/\d+(\.\d+)?/g, '#')
      .replace(/\s+/g, ' ')
      .trim(),
  }));
}

const SUMMARY = /\b\d+\s+(passed|failed|problems?|errors?|warnings?|tests?|skipped|pending|todo)\b|^Tests?:|^ok\s/i;

/**
 * The one line of a run's output that says how it went: "3 failed | 1324
 * passed (1327)", "✖ 223 problems (42 errors, 181 warnings)", "5 passed in
 * 0.12s". Kept for passing checks too — a tick alone does not say whether a
 * test check ran two tests or two thousand.
 */
export function summaryOf(output) {
  const lines = clean(output);
  // node:test says it in three lines, word first: "ℹ pass 117".
  const node = Object.fromEntries(lines.map((l) => /^ℹ (tests|pass|fail) (\d+)$/.exec(l.trim())).filter(Boolean).map((m) => [m[1], Number(m[2])]));
  if (node.tests !== undefined) return `${node.fail ? `${node.fail} failed, ` : ''}${node.pass ?? 0} passed (${node.tests})`;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].replace(/^[@\w./-]+:[\w:.-]+:\s*/, '').trim();
    if (SUMMARY.test(line) && line.length <= 120) return line.replace(/\s+/g, ' ');
  }
  return undefined;
}

function runProcess(argv, { cwd, timeoutMs, env = {} }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        // CI=1 is the convention test runners read to mean "run once, no
        // prompts, no watch mode" — and it is what these same commands see on
        // the runner whose verdict this is trying to predict. A caller can
        // take it back out by passing CI: undefined (see runJourney).
        env: Object.fromEntries(Object.entries({ ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1', ...env }).filter(([, v]) => v !== undefined)),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      const why = `could not start ${argv[0]}: ${err.message}`;
      return resolve({ state: 'failed', ms: 0, output: why, tail: [why] });
    }
    const keep = (chunk) => {
      output += chunk;
      if (output.length > KEEP_BYTES * 2) output = output.slice(-KEEP_BYTES);
    };
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);

    const kill = (signal) => {
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch { /* already gone */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill('SIGTERM');
      setTimeout(() => kill('SIGKILL'), 3000).unref();
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      const why = err.code === 'ENOENT' ? `${argv[0]} was not found on PATH` : err.message;
      resolve({ state: 'failed', ms: Date.now() - started, output: `could not start: ${why}`, tail: [`could not start: ${why}`] });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const ms = Date.now() - started;
      if (timedOut) {
        const note = `timed out after ${Math.round(timeoutMs / 1000)}s and was stopped`;
        return resolve({ state: 'failed', ms, output: `${output}\n${note}`, tail: [...tailOf(output).slice(-TAIL_LINES + 1), note] });
      }
      const summary = summaryOf(output);
      if (code === 0) return resolve({ state: 'passed', ms, tail: [], ...(summary ? { summary } : {}) });
      const tail = tailOf(output);
      const silent = `exited with ${signal || `code ${code}`} and printed nothing`;
      resolve({ state: 'failed', ms, output: tail.length ? output : silent, tail: tail.length ? tail : [silent], ...(summary ? { summary } : {}) });
    });
  });
}

/**
 * The built-in floor: parse each file with its own language's parser.
 *
 * Deliberately only what can be checked with nothing installed beyond the
 * language itself, and only "does this parse" — it is the check for a
 * repository that has no other, not a linter.
 */
async function syntaxCheck(check, { root, timeoutMs }) {
  const started = Date.now();
  const tail = [];
  const run = async (argv, label) => {
    const r = await runProcess(argv, { cwd: root, timeoutMs });
    if (r.state !== 'passed') tail.push(...(label ? [label] : []), ...r.tail.slice(-8));
  };
  const files = check.files || [];
  for (const f of files.filter((p) => /\.(js|mjs|cjs)$/.test(p))) {
    // JSX in a .js file is not a syntax error, it is a different language, and
    // node --check would fail every component in a React project that keeps
    // the .js extension. Those projects have a real linter; skip rather than
    // cry wolf.
    let text = '';
    try { text = readFileSync(join(root, f), 'utf8'); } catch { continue; }
    if (/from\s+['"]react['"]|require\(['"]react['"]\)/.test(text)) continue;
    await run([process.execPath, '--check', f]);
  }
  const py = files.filter((p) => p.endsWith('.py'));
  if (py.length) {
    // ast.parse, not py_compile: compiling writes __pycache__ into the tree,
    // and a check must not leave files behind.
    const code = 'import ast,sys\nbad=0\nfor f in sys.argv[1:]:\n  try: ast.parse(open(f,"rb").read(), f)\n  except SyntaxError as e:\n    bad=1; print(f"{f}:{e.lineno}: SyntaxError: {e.msg}")\nsys.exit(bad)';
    await run(['python3', '-c', code, ...py]);
  }
  for (const f of files.filter((p) => /\.(sh|bash)$/.test(p))) await run(['bash', '-n', f]);
  return { state: tail.length ? 'failed' : 'passed', ms: Date.now() - started, tail: tail.slice(-TAIL_LINES), ...(tail.length ? { output: tail.join('\n') } : {}) };
}

/**
 * Run a Playwright check with the hstack reporter attached, following its
 * journal so each test and step is reported while the browser is still open.
 *
 * The reporter is added through PW_TEST_REPORTER, beside the project's own, so
 * its configured output — the HTML report, the list on the terminal — is left
 * exactly as it was.
 */
async function runJourney(check, { root, timeoutMs, onEvent }) {
  const dir = mkdtempSync(join(tmpdir(), 'hstack-journal-'));
  const file = join(dir, 'journal.ndjson');
  const journey = new Journey();
  let offset = 0;
  let rest = '';
  const drain = () => {
    let size;
    try { size = statSync(file).size; } catch { return; }
    if (size <= offset) return;
    const buffer = Buffer.alloc(size - offset);
    const fd = openSync(file, 'r');
    try { readSync(fd, buffer, 0, buffer.length, offset); } finally { closeSync(fd); }
    offset = size;
    const lines = (rest + buffer.toString('utf8')).split('\n');
    rest = lines.pop();
    const changed = new Set();
    for (const line of lines) {
      const id = journey.feed(line);
      if (id) changed.add(id);
    }
    // One event per test that moved, however many steps it took in between.
    for (const id of changed) {
      onEvent({ t: 'journey', name: check.name, total: journey.total, done: journey.done, test: journey.tests.get(id) });
    }
  };
  const timer = setInterval(drain, 200);
  const r = await runProcess(check.argv, {
    cwd: join(root, check.cwd || '.'), timeoutMs,
    // Not CI. A Playwright config commonly reads CI to mean "start your own
    // server, do not reuse one" — and with a dev server already on the port,
    // which on a laptop is the normal state of things, the suite then refuses
    // to start at all. The first real project this ran on failed in 0.4
    // seconds for exactly that reason, with nothing on screen to say why.
    env: { PW_TEST_REPORTER: REPORTER, HSTACK_JOURNAL: file, CI: undefined },
  });
  clearInterval(timer);
  drain();
  rmSync(dir, { recursive: true, force: true });
  const told = journey.toJSON();
  // No journal at all means the reporter never loaded — an old Playwright, or
  // a wrapper that drops the environment. The check's own verdict stands; it
  // just cannot be shown step by step.
  return told.tests.length ? { ...r, journey: told, summary: told.summary } : r;
}

/**
 * Run chosen journeys with the reporter attached, writing the live journal —
 * the one the pane follows and the gate reads as proof.
 *
 * This is the agent's own run of the journey that covers its change. It goes
 * through here rather than a bare `npx playwright test` so the reporter is
 * attached whatever the session's environment says: a plugin loaded into a
 * session already under way never got to set it.
 */
export function runPlaywright(argv, { cwd, timeoutMs = 15 * 60 * 1000 }) {
  return runProcess(argv, { cwd, timeoutMs, env: { PW_TEST_REPORTER: REPORTER, HSTACK_JOURNAL: undefined, CI: undefined } });
}

/** Browser suites get a longer leash than a linter. */
const E2E_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Run checks with bounded concurrency, reporting each as it starts and ends.
 *
 * `onEvent` receives `{ t: 'start', name }` and `{ t: 'end', name, state, ms,
 * tail }`. Results come back in the order the checks were given, whatever
 * order they finished in.
 */
export async function runChecks(checks, { root, concurrency = 3, timeoutMs = DEFAULT_TIMEOUT_MS, onEvent = () => {}, baseline = null } = {}) {
  const results = new Array(checks.length);
  let next = 0;
  const worker = async () => {
    while (next < checks.length) {
      const i = next;
      next += 1;
      const check = checks[i];
      onEvent({ t: 'start', name: check.name });
      const limit = check.timeoutMs || (check.kind === 'e2e' ? Math.max(timeoutMs, E2E_TIMEOUT_MS) : timeoutMs);
      const r = check.builtin === 'syntax'
        ? await syntaxCheck(check, { root, timeoutMs: limit })
        : check.kind === 'e2e'
          ? await runJourney(check, { root, timeoutMs: limit, onEvent })
          : await runProcess(check.argv, { cwd: join(root, check.cwd || '.'), timeoutMs: limit });
      const { output, ...rest } = r;
      const result = { name: check.name, kind: check.kind, source: check.source, ...rest };
      if (r.state === 'failed') Object.assign(result, compare(problemsOf(output || '', root), baseline?.[check.name]));
      results[i] = result;
      onEvent({
        t: 'end', name: check.name, state: result.state, ms: result.ms, tail: result.tail,
        ...(result.summary ? { summary: result.summary } : {}),
        ...(result.problems ? { problems: result.problems } : {}), ...(result.old ? { old: result.old } : {}),
      });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, checks.length)) }, worker));
  return results;
}

/** Problems counted by key: the form a failure is remembered in. */
export function signatureOf(problems) {
  const sig = {};
  for (const p of problems) sig[p.key] = (sig[p.key] || 0) + 1;
  return sig;
}

/**
 * Set a failure beside what the same check reported before the turn began.
 *
 * With no earlier failure on record, everything is new. With one, a problem is
 * new only if it was not there before — counted, so a second identical error
 * in the same file is still noticed. A check that fails with nothing new is
 * `known`: red before this turn, red after it, and not this turn's doing.
 */
function compare(problems, before) {
  const sig = signatureOf(problems);
  // `problems` is the short form for somewhere narrow: the few lines that say
  // what is wrong, without the forty lines of context around them.
  if (!before) return { sig, problems: problems.slice(-HEADLINES).map((p) => p.text) };
  const allowance = { ...before };
  const fresh = [];
  // Newest last, so that when one of several identical problems is new, the
  // ones shown are the ones nearest the end of the output.
  for (const p of problems) {
    if (allowance[p.key] > 0) allowance[p.key] -= 1;
    else fresh.push(p.text);
  }
  const old = problems.length - fresh.length;
  if (!fresh.length) return { sig, state: 'known', old, tail: [], problems: [] };
  return { sig, old, tail: fresh.slice(-TAIL_LINES), problems: fresh.slice(-HEADLINES) };
}
