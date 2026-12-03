// Turn the reporter's journal — one event per line — into what a run looks
// like right now: its tests, each with its steps and what the channels saw.
//
// Fed a line at a time, so the same code follows a run while it is happening
// and reads one back after it has finished.

import { describe } from './words.mjs';

/**
 * Give each step the frame that shows what it did.
 *
 * That is the last frame before the next step began: a click's result is
 * often painted a moment after the click returns, and the picture the next
 * step started from is the one that shows it. The last step gets the last
 * frame. A step that began before the first frame gets the first.
 */
function frame(steps, film) {
  const frames = [...film].sort((a, b) => a.at - b.at);
  const timed = steps.filter((s) => typeof s.at === 'number').sort((a, b) => a.at - b.at);
  timed.forEach((step, i) => {
    const until = i + 1 < timed.length ? timed[i + 1].at : Infinity;
    let shown = frames[0];
    for (const f of frames) {
      if (f.at > until) break;
      shown = f;
    }
    step.frame = shown.file;
  });
}

export class Journey {
  constructor() {
    this.total = 0;
    this.status = 'running';
    this.ms = undefined;
    this.tests = new Map();
  }

  /** Take one journal line. Returns the id of the test it changed, if any. */
  feed(line) {
    let e;
    try { e = JSON.parse(line); } catch { return null; }
    if (!e || typeof e.j !== 'string') return null;
    switch (e.j) {
      case 'begin':
        // A new run in the same journal replaces the old one.
        this.total = e.total || 0;
        this.status = 'running';
        this.ms = undefined;
        this.began = e.at;
        this.tests = new Map();
        return null;
      case 'test':
        // A retry is the same test starting over: the earlier attempt's steps
        // are not what happened in the end.
        this.tests.set(e.id, {
          id: e.id, title: e.title, file: e.file, line: e.line, project: e.project || '',
          retry: e.retry || 0, status: 'running', steps: [],
        });
        return e.id;
      case 'step': {
        const t = this.tests.get(e.id);
        if (!t) return null;
        // `title` stays the test's own line: it is what the agent fixes from.
        // `words` is the same step as a person would say it, for the pane.
        const title = e.src || e.title;
        const said = describe(title);
        t.steps.push({
          n: e.n, title,
          ...(said.words && said.words !== title ? { words: said.words } : {}),
          ...(said.quiet ? { quiet: true } : {}),
          kind: e.kind, depth: e.depth || 0, status: 'running',
          ...(typeof e.at === 'number' ? { at: e.at } : {}),
        });
        return e.id;
      }
      case 'stepEnd': {
        const t = this.tests.get(e.id);
        const step = t && t.steps.find((s) => s.n === e.n);
        if (!step) return null;
        step.status = e.error ? 'failed' : 'passed';
        step.ms = e.ms;
        if (e.error) step.error = e.error;
        return e.id;
      }
      case 'testEnd': {
        const t = this.tests.get(e.id);
        if (!t) return null;
        t.status = e.status;
        t.ms = e.ms;
        if (e.error) t.error = e.error;
        if (e.screen) t.screen = e.screen;
        if (e.proof) t.proof = e.proof;
        if (Array.isArray(e.film) && e.film.length) frame(t.steps, e.film);
        // A step still open when its test ended did not finish: the test timed
        // out inside it, which is exactly the step worth pointing at.
        for (const s of t.steps) if (s.status === 'running') s.status = e.status === 'passed' ? 'passed' : 'failed';
        // In a test that passed, a step that threw was caught on purpose —
        // `expect(() => …).toThrow()` — and drawing it as a failure inside a
        // green test would send someone looking for a bug that is not there.
        if (e.status === 'passed') for (const s of t.steps) if (s.status === 'failed') { s.status = 'passed'; delete s.error; }
        return e.id;
      }
      case 'end':
        this.status = e.status;
        this.ms = e.ms;
        return null;
      default:
        return null;
    }
  }

  get done() {
    let n = 0;
    for (const t of this.tests.values()) if (t.status !== 'running') n += 1;
    return n;
  }

  /** `3 failed, 8 passed`, in the order that matters. */
  summary() {
    const count = {};
    for (const t of this.tests.values()) count[t.status] = (count[t.status] || 0) + 1;
    const failed = (count.failed || 0) + (count.timedOut || 0) + (count.interrupted || 0);
    const parts = [];
    if (failed) parts.push(`${failed} failed`);
    if (count.passed) parts.push(`${count.passed} passed`);
    if (count.skipped) parts.push(`${count.skipped} skipped`);
    if (count.running) parts.push(`${count.running} running`);
    return parts.join(', ') || 'no tests ran';
  }

  toJSON() {
    return { total: this.total, done: this.done, status: this.status, ms: this.ms, began: this.began, summary: this.summary(), tests: [...this.tests.values()] };
  }
}

/** A finished journal, read whole. */
export function readJourney(text) {
  const journey = new Journey();
  for (const line of text.split('\n')) if (line.trim()) journey.feed(line);
  return journey;
}
