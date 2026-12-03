// A Playwright reporter that writes what a run is doing, as it does it, to a
// journal the hstack pane can draw from: each test, each step inside it, and
// what the three-channel fixture recorded at the end.
//
// It is added to a run through PW_TEST_REPORTER, beside whatever reporters the
// project configures, so nothing about the project's own output changes. That
// also means it is loaded into test runs it knows nothing about, so every
// method is wrapped: a reporter that throws fails somebody's test suite, and
// this one must never be the reason a suite fails.
//
// CommonJS, with no dependencies, because Playwright loads it with require
// from inside the project under test.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const STEP_KINDS = new Set(['test.step', 'pw:api', 'expect']);
// What Playwright does around every test, whatever the test is about.
const PLUMBING = new Set(['Launch browser', 'Create context', 'Create page', 'Close context', 'Close page', 'Close browser']);
// Titles that say nothing unless the test's own line is there to explain them:
// a bare "GET" is a fixture reading something back, and the assertion beside
// it already says what and why.
const BARE = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'Screenshot', 'Evaluate']);
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function journalPath() {
  if (process.env.HSTACK_JOURNAL) return process.env.HSTACK_JOURNAL;
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const dir = path.join(gitDir, 'hstack');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, 'journal.live.ndjson');
  } catch {
    return null;
  }
}

const firstLines = (text, n = 3) => String(text || '').replace(ANSI, '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, n).join(' · ');

/**
 * What went wrong, without what the reader already has.
 *
 * Playwright's message opens with the assertion's name — which is the step's
 * title, printed just to the left — and its matcher signature. What is worth
 * the room is what was expected and what came back.
 */
function errorOf(message, title) {
  const lines = String(message || '').replace(ANSI, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const facts = lines.filter((l) => /^(Expected|Received|Timeout|Locator|Call log)\b/i.test(l) && !/^Call log/i.test(l));
  if (facts.length) return facts.slice(0, 3).join(' · ').slice(0, 300);
  const rest = lines.filter((l) => l !== title && l !== `Error: ${title}` && !/^expect\(/.test(l));
  return (rest[0] || lines[0] || '').replace(/^Error:\s*/, '').slice(0, 300);
}

class HstackReporter {
  constructor() {
    this.file = journalPath();
    this.steps = new Map();
    this.sources = new Map();
    this.counter = 0;
    this.started = Date.now();
  }

  // Not a printer: Playwright adds its own terminal reporter only when no
  // other reporter claims the terminal, and this one must not suppress it.
  printsToStdio() { return false; }

  write(event) {
    if (!this.file) return;
    try { fs.appendFileSync(this.file, JSON.stringify(event) + '\n'); } catch { /* a journal is not worth a failed run */ }
  }

  onBegin(config, suite) {
    try {
      // One run at a time in a journal: start it clean, so a reader never
      // mistakes the last run's tests for this one's.
      if (this.file) fs.writeFileSync(this.file, '');
      this.root = config && config.rootDir;
      this.write({ j: 'begin', run: `${process.pid}-${this.started}`, total: suite.allTests().length, at: new Date().toISOString() });
    } catch { /* see write */ }
  }

  onTestBegin(test, result) {
    try {
      const file = this.root ? path.relative(this.root, test.location.file) : test.location.file;
      const project = test.parent && test.parent.project && test.parent.project() ? test.parent.project().name : '';
      this.write({ j: 'test', id: test.id, title: test.title, file, line: test.location.line, project, retry: result.retry });
    } catch { /* see write */ }
  }

  depthOf(step) {
    let depth = 0;
    for (let p = step.parent; p; p = p.parent) if (STEP_KINDS.has(p.category)) depth += 1;
    return depth;
  }

  /**
   * The line of the test that made this step, when it is the test's own line.
   *
   * Playwright titles an action "Click" or "Navigate" and keeps the rest to
   * itself; the line that called it — `page.getByRole('button', { name:
   * 'Save' }).click()` — says what was clicked. Only for steps written in the
   * test file: one made inside a fixture would show the fixture's plumbing.
   */
  sourceOf(test, step) {
    const at = step.location;
    if (!at || at.file !== test.location.file) return undefined;
    let lines = this.sources.get(at.file);
    if (!lines) {
      try { lines = fs.readFileSync(at.file, 'utf8').split('\n'); } catch { lines = []; }
      this.sources.set(at.file, lines);
    }
    const line = (lines[at.line - 1] || '').trim()
      .replace(/\s*\/\/[^'"`]*$/, '')            // a trailing comment, never a // inside a string
      .replace(/^(const|let|var)\s+[^=]+=\s*/, '')
      .replace(/^await\s+/, '')
      .replace(/;$/, '');
    return line ? line.slice(0, 160) : undefined;
  }

  onStepBegin(test, result, step) {
    try {
      if (!STEP_KINDS.has(step.category) || PLUMBING.has(step.title)) return;
      const depth = this.depthOf(step);
      // An action inside an assertion inside a step is noise by the third
      // level; two is enough to see what a named step did.
      if (depth > 1) return;
      const src = this.sourceOf(test, step);
      if (!src && BARE.has(step.title)) return;
      const n = (this.counter += 1);
      this.steps.set(step, n);
      // When it began: what matches a frame of the film to this step.
      const at = step.startTime instanceof Date ? step.startTime.getTime() : Date.now();
      this.write({ j: 'step', id: test.id, n, at, title: firstLines(step.title, 1).slice(0, 160), kind: step.category, depth, ...(src ? { src } : {}) });
    } catch { /* see write */ }
  }

  onStepEnd(test, result, step) {
    try {
      const n = this.steps.get(step);
      if (n === undefined) return;
      this.steps.delete(step);
      this.write({ j: 'stepEnd', id: test.id, n, ms: step.duration, ...(step.error ? { error: errorOf(step.error.message, step.title) } : {}) });
    } catch { /* see write */ }
  }

  onTestEnd(test, result) {
    try {
      const event = { j: 'testEnd', id: test.id, status: result.status, ms: result.duration };
      if (result.errors && result.errors.length) event.error = errorOf(result.errors[0].message, '');
      for (const a of result.attachments || []) {
        // The fixture's own screenshot first; Playwright's on-failure one if
        // the project takes those and the fixture's is missing.
        if (a.name === 'hstack-screen' && a.path) event.screen = a.path;
        else if (a.name === 'screenshot' && a.path && !event.screen) event.screen = a.path;
        else if (a.name === 'hstack-proof' && a.body) {
          try { event.proof = JSON.parse(a.body.toString('utf8')); } catch { /* not ours after all */ }
        } else if (a.name === 'hstack-film' && a.body) {
          try {
            const frames = JSON.parse(a.body.toString('utf8'));
            if (Array.isArray(frames)) event.film = frames.filter((f) => f && typeof f.at === 'number' && typeof f.file === 'string');
          } catch { /* not ours after all */ }
        }
      }
      this.write(event);
    } catch { /* see write */ }
  }

  onEnd(result) {
    try { this.write({ j: 'end', status: result.status, ms: Date.now() - this.started }); } catch { /* see write */ }
  }
}

module.exports = HstackReporter;
