// Run the checks.
//
// Each one is a child process started by argv with no shell in between, in its
// own process group so a timeout can take down whatever it spawned too — an
// `npm run test` that is killed while its vitest workers carry on is how a
// laptop ends up with forty orphaned node processes.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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
  return clean(output).slice(-TAIL_LINES);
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

function runProcess(argv, { cwd, timeoutMs }) {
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
        // the runner whose verdict this is trying to predict.
        env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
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
      if (code === 0) return resolve({ state: 'passed', ms, tail: [] });
      const tail = tailOf(output);
      const silent = `exited with ${signal || `code ${code}`} and printed nothing`;
      resolve({ state: 'failed', ms, output: tail.length ? output : silent, tail: tail.length ? tail : [silent] });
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
      const limit = check.timeoutMs || timeoutMs;
      const r = check.builtin === 'syntax'
        ? await syntaxCheck(check, { root, timeoutMs: limit })
        : await runProcess(check.argv, { cwd: join(root, check.cwd || '.'), timeoutMs: limit });
      const { output, ...rest } = r;
      const result = { name: check.name, kind: check.kind, source: check.source, ...rest };
      if (r.state === 'failed') Object.assign(result, compare(problemsOf(output || '', root), baseline?.[check.name]));
      results[i] = result;
      onEvent({
        t: 'end', name: check.name, state: result.state, ms: result.ms, tail: result.tail,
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
