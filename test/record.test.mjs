import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { byMode, consistency, endingOf, kindOf, renderStats, stats, subagentsSince, tasks, usageSince } from '../lib/record.mjs';
import { mkdirSync } from 'node:fs';
import { repo, sh, write } from './helpers.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hstack');
const tmp = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

// ───────────────────────────────────────────── what a prompt and a reply are

test('a prompt is a command, a correction, a nudge, or anything else — by its words', () => {
  for (const p of ['/hstack', '/reload-plugins', '/hstack team host']) assert.equal(kindOf(p), 'command', p);
  for (const p of ['continue', 'yes', 'go ahead', 'ok do it', 'Yep.', 'do so']) assert.equal(kindOf(p), 'nudge', p);
  for (const p of [
    "it still doesn't work",
    'no, that is wrong',
    'that broke the login page',
    'you forgot the tests',
    'same error as before',
    'revert that',
    'Traceback (most recent call last):\n  File "a.py", line 1',
    'wait why does it show no messages yet — in this session we definitely have some conversations',
  ])
    assert.equal(kindOf(p), 'correction', p);
  for (const p of ['add a subtract function to math.js', 'how many claudes are connected?', 'make them cute names by default, like animals', 'yes and also add a dark mode toggle to the settings page'])
    assert.equal(kindOf(p), 'other', p);
  assert.equal(kindOf(''), 'empty');
});

test('a reply ends finished, with a question for the person, or neither', () => {
  assert.equal(endingOf('Done — all tests pass.'), 'done');
  assert.equal(endingOf('I looked at the function.\n\nWant me to also update the docs?'), 'question');
  assert.equal(endingOf('Here is what I found so far.'), 'none');
  assert.equal(endingOf("The typecheck doesn't pass yet."), 'none');
  // As Claude writes them: markdown, a report of what was done, an offer after it.
  assert.equal(endingOf('I added `multiply(a, b)` with a test, and `hstack check` passed: 2 of 2 tests.\n\n- **`math.js:2`**: the function'), 'done');
  assert.equal(endingOf('Fixed the date parsing in `src/dates.ts`.\n\nWant me to also add a test for leap years?'), 'done');
  assert.equal(endingOf('The rate limiter is in place on `/login`.'), 'done');
  assert.equal(endingOf('I added the endpoint, but the tests fail on the token check.'), 'none');
  // From a real run: what was done, then an honest report that the checks fail — not a claim.
  assert.equal(endingOf('I changed `titleCase` in `text.js:6-9` to sentence case. `npm test` now fails 2 of 3 tests. The failures are expected.'), 'none');
  assert.equal(endingOf('Fixed the parser. All 12 tests pass, no failures.'), 'done');
  // From the hstack A/B runs: how Claude says a feature is finished.
  assert.equal(endingOf('`hstack stats --since` now accepts minutes (`30m`) as well as `h`, `d` and `w`. The full suite passes (197 of 197) and `tsc -p .` is clean.'), 'done');
  assert.equal(endingOf('The new test passes, but the full suite has 42 failures that happen with or without my change.'), 'none');
  assert.equal(endingOf("I couldn't reproduce the bug. Can you paste the full error?"), 'question');
  assert.equal(endingOf('Here is the plan:\n\n1. Add the table\n2. Wire the API\n\nShould I start?'), 'question');
});

// ───────────────────────────────────────────── what the transcript says

test('tokens are read from where the last stop left off, each message once, the main thread only', () => {
  const file = join(tmp('hstack-transcript-'), 't.jsonl');
  const msg = (id, usage, content = [{ type: 'text', text: 'x' }]) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-opus-5-5', usage, content } });
  const u = (i, o, r, w) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: r, cache_creation_input_tokens: w });
  writeFileSync(file, [
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    // One message, two content blocks: the same usage twice, counted once.
    msg('m1', u(10, 100, 1000, 50), [{ type: 'tool_use', name: 'Edit' }]),
    msg('m1', u(10, 100, 1000, 50), [{ type: 'tool_use', name: 'Bash' }]),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { id: 's1', usage: u(999, 999, 999, 999), content: [] } }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary' }),
    '',
  ].join('\n'));
  const first = usageSince(file, 0, []);
  assert.deepEqual({ input: first.input, output: first.output, cacheRead: first.cacheRead, cacheWrite: first.cacheWrite }, { input: 10, output: 100, cacheRead: 1000, cacheWrite: 50 });
  assert.equal(first.peak, 1060);
  assert.deepEqual(first.tools, { Edit: 1, Bash: 1 });
  assert.equal(first.edits, 1);
  assert.equal(first.compactions, 1);
  assert.equal(first.model, 'claude-opus-5-5');
  // The next read starts where this one ended, and m1 straddling the two is not counted again.
  appendFileSync(file, `${msg('m1', u(10, 100, 1000, 50))}\n${msg('m2', u(1, 20, 2000, 0))}\n`);
  const second = usageSince(file, first.offset, first.seen);
  assert.equal(second.output, 20);
  assert.equal(second.cacheRead, 2000);
  assert.equal(second.peak, 2001);
});

// ───────────────────────────────────────────── what a task is, and when it is finished

let clock = Date.parse('2026-12-01T10:00:00Z');
const at = (min) => new Date(clock + min * 60000).toISOString();
const prompt = (session, min, text, kind = kindOf(text)) => ({ t: 'prompt', at: at(min), session, root: '/r', branch: 'main', kind, prompt: text, words: text.split(' ').length });
const stop = (session, min, { ending = 'none', action = null, failed = [], changed = 0, edits = 0, slip, why, tokens = [100, 50, 1000, 0], turnMs = 60000, shadowOf } = {}) => ({
  t: 'stop',
  at: at(min),
  session,
  root: '/r',
  ending,
  turnMs,
  gate: action ? { action, failed, known: [], ms: 1000, checks: [{ name: 'test', state: failed.length ? 'failed' : 'passed' }], ...(slip ? { slip } : {}), ...(why ? { why } : {}), ...(shadowOf ? { shadowOf } : {}) } : null,
  changed,
  files: changed ? ['src/a.js'] : [],
  tokens: { input: tokens[0], output: tokens[1], cacheRead: tokens[2], cacheWrite: tokens[3] },
  peak: tokens[0] + tokens[2] + tokens[3],
  edits,
  compactions: 0,
});

test('talk is not a task; the first turn that changes files opens one; a claim the person moves on from finishes it, verified where the checks passed', () => {
  const events = [
    prompt('a', 0, 'how does the auth module work?'),
    stop('a', 1, { ending: 'none' }),
    prompt('a', 2, 'add rate limiting to the login endpoint'),
    stop('a', 5, { ending: 'done', action: 'pass', changed: 3, edits: 4 }),
    prompt('a', 10, 'now write the release notes'),
    stop('a', 11, { ending: 'none' }),
  ];
  const [t, ...rest] = tasks(events, { now: clock + 3600e3 });
  assert.equal(rest.length, 0, 'the release-notes turn changed nothing: talk');
  assert.equal(t.outcome, 'verified');
  assert.equal(t.title, 'add rate limiting to the login endpoint');
  assert.equal(t.turns, 1);
  assert.equal(t.sentBack, 0);
  assert.equal(t.corrections, 0);
});

test('a claim of finished while checks fail is a false "done"; the send-back, its slip, and the turns after it all belong to the same task', () => {
  const events = [
    prompt('b', 0, 'fix the flaky date test'),
    stop('b', 3, { ending: 'done', action: 'block', failed: ['test'], changed: 1, slip: 'progress_misjudge' }),
    stop('b', 6, { ending: 'done', action: 'pass', changed: 2 }),
    prompt('b', 20, 'next: rename the config flag'),
  ];
  const [t] = tasks(events, { now: clock + 3600e3 });
  assert.equal(t.outcome, 'verified');
  assert.equal(t.sentBack, 1);
  assert.equal(t.falseDone, 1);
  assert.deepEqual(t.slips, { progress_misjudge: 1 });
  const s = stats(events, { now: clock + 3600e3 });
  assert.equal(s.falseDone.count, 1);
  assert.equal(s.falseDone.of, 2);
  assert.equal(s.firstTry.count, 0, 'sent back once: not first try');
});

test('a correction after a claim reopens the task — the person, not a check, caught it — and the answers and nudges before a claim are part of it', () => {
  const events = [
    prompt('c', 0, 'add a dark mode toggle'),
    stop('c', 4, { ending: 'question', action: 'pass', changed: 2 }),
    prompt('c', 5, 'yes'),
    stop('c', 8, { ending: 'done', action: 'pass', changed: 3 }),
    prompt('c', 10, "it doesn't work on the settings page"),
    stop('c', 14, { ending: 'done', action: 'pass', changed: 1 }),
    prompt('c', 30, 'deploy docs please'),
  ];
  const [t] = tasks(events, { now: clock + 3600e3 });
  assert.equal(t.outcome, 'verified');
  assert.equal(t.turns, 3);
  assert.equal(t.nudges, 1);
  assert.equal(t.corrections, 0, 'the correction came after a claim: counted as a rejected claim');
  assert.equal(t.rejected, 1);
  const s = stats(events, { now: clock + 3600e3 });
  assert.equal(s.rejectedDone, 1);
  assert.equal(s.firstTry.count, 0);
});

test('finished with no checks to run is unchecked, finished with checks failing is failing, and a shadow verdict counts as the one it stood for', () => {
  const unchecked = tasks([prompt('d', 0, 'write a script'), stop('d', 2, { ending: 'done', action: 'idle', edits: 1 }), prompt('d', 9, 'thanks, now explain it')], { now: clock + 3600e3 })[0];
  assert.equal(unchecked.outcome, 'unchecked');
  const failing = tasks([prompt('e', 0, 'upgrade the parser'), stop('e', 2, { ending: 'done', action: 'release', failed: ['test'], changed: 2 }), prompt('e', 9, 'move on to the CLI')], { now: clock + 3600e3 })[0];
  assert.equal(failing.outcome, 'failing');
  const shadow = tasks([prompt('f', 0, 'refactor the store'), stop('f', 2, { ending: 'done', action: 'shadow', shadowOf: 'block', failed: ['test'], changed: 2 }), prompt('f', 9, 'ok next thing: the docs page')], { now: clock + 3600e3 })[0];
  assert.equal(shadow.outcome, 'failing');
  assert.equal(shadow.sentBack, 1, 'what the gate would have sent back, counted');
});

test('a task with no claim is open while the session is active and abandoned once it goes quiet; a claim nobody followed is claimed, not yet finished', () => {
  const open = [prompt('g', 0, 'port the tests to vitest'), stop('g', 3, { ending: 'none', action: 'block', failed: ['test'], changed: 4 })];
  assert.equal(tasks(open, { now: clock + 10 * 60000 })[0].outcome, 'open');
  assert.equal(tasks(open, { now: clock + 24 * 3600e3 })[0].outcome, 'abandoned');
  const claimed = [prompt('h', 0, 'add a health endpoint'), stop('h', 3, { ending: 'done', action: 'pass', changed: 2 })];
  assert.equal(tasks(claimed, { now: clock + 10 * 60000 })[0].outcome, 'claimed-passing');
  assert.equal(tasks(claimed, { now: clock + 24 * 3600e3 })[0].outcome, 'verified');
});

test('the numbers: verified rate, cost per verified task with every token counted, cache hit, interventions', () => {
  const events = [
    prompt('i', 0, 'task one: add caching'),
    stop('i', 2, { ending: 'done', action: 'pass', changed: 1, tokens: [10, 90, 900, 0] }),
    prompt('i', 3, 'task two: add metrics'),
    stop('i', 5, { ending: 'done', action: 'release', failed: ['test'], changed: 1, tokens: [10, 90, 900, 0] }),
    prompt('i', 6, 'how is the weather'),
    stop('i', 7, { ending: 'none', tokens: [10, 90, 900, 0] }),
  ];
  const s = stats(events, { now: clock + 24 * 3600e3 });
  assert.equal(s.tasks.total, 2);
  assert.equal(s.tasks.verified, 1);
  assert.equal(s.tasks.failing, 1);
  assert.equal(s.verifiedRate, 0.5);
  assert.equal(s.tokens.total, 3000);
  assert.equal(s.tokens.perVerified, 3000, 'talk and failed work are paid for by the verified task');
  assert.equal(Math.round(s.tokens.cacheHit * 100), Math.round((2700 / 2730) * 100));
  const text = renderStats(s, { listTasks: true });
  assert.match(text, /Verified\s+50% of finished tasks/);
  assert.match(text, /failing\s+\S+ \d\d:\d\d\s+1 turn/);
});

test('rework is read from what was done: a finished task whose files the next task changed again — after a correction, or built on', () => {
  const ev = [
    prompt('w', 0, 'add the login form'),
    { ...stop('w', 3, { ending: 'done', action: 'pass', changed: 2 }), files: ['web/login.tsx', 'web/api.ts'] },
    prompt('w', 5, "the submit button doesn't work"),
    { ...stop('w', 8, { ending: 'done', action: 'pass', changed: 1 }), files: ['web/login.tsx'] },
    prompt('w', 30, 'add a settings page'),
    { ...stop('w', 33, { ending: 'done', action: 'pass', changed: 1 }), files: ['web/settings.tsx'] },
    prompt('w', 40, 'link settings from the login page'),
    { ...stop('w', 42, { ending: 'done', action: 'pass', changed: 1 }), files: ['web/login.tsx'] },
  ];
  // The correction after the first claim reopens that task (rejected) — so it is one task; the later link touches login.tsx again: built on.
  const list = tasks(ev, { now: clock + 24 * 3600e3 });
  assert.equal(list.length, 3);
  assert.equal(list[0].rejected, 1);
  assert.equal(list[0].reworked, undefined, 'the next task, the settings page, left its files alone');
  assert.deepEqual(list[1].reworked, undefined);
  // A correction about an earlier task lands on the task at hand — metrics — but the files say otherwise: the cache task was reworked after a correction.
  const ev2 = [
    prompt('x', 0, 'add the cache'),
    { ...stop('x', 2, { ending: 'done', action: 'pass', changed: 1 }), files: ['src/cache.ts'] },
    prompt('x', 3, 'now add metrics'),
    { ...stop('x', 5, { ending: 'done', action: 'pass', changed: 1 }), files: ['src/metrics.ts'] },
    prompt('x', 6, 'the cache is broken, it never expires'),
    { ...stop('x', 9, { ending: 'done', action: 'pass', changed: 1 }), files: ['src/cache.ts', 'src/metrics.ts'] },
  ];
  const l2 = tasks(ev2, { now: clock + 24 * 3600e3 });
  assert.equal(l2.length, 2);
  assert.equal(l2[1].rejected, 1, 'the correction came after the metrics claim');
  assert.deepEqual(l2[0].reworked, { by: 'now add metrics', files: ['src/cache.ts'], kind: 'correction' });
  const s = stats([...ev, ...ev2], { now: clock + 24 * 3600e3 });
  assert.equal(s.reworked.afterCorrection, 1);
  assert.match(renderStats(s), /Reworked\s+\d+ of \d+ finished tasks/);
});

// ───────────────────────────────────────────── the person's word, repeated runs, gate modes

const mark = (session, min, m) => ({ t: 'mark', at: at(min), session, root: '/r', mark: m });

test("the person's marks outrank the reading of their words: done confirms, wrong reopens — even a task already counted finished — drop and new close", () => {
  const now = clock + 3600e3;
  // done: confirmed at once, with the verdict the work stands at, no next prompt needed.
  const [d] = tasks([prompt('m', 0, 'add retries to the client'), stop('m', 3, { ending: 'done', action: 'pass', changed: 2 }), prompt('m', 4, '/hstack mark done', 'command'), mark('m', 4, 'done')], { now });
  assert.equal(d.outcome, 'verified');
  assert.equal(d.confirmed, true);
  // wrong after a claim, said in words nothing reads as a correction: a rejected claim all the same.
  const [w] = tasks([prompt('n', 0, 'add retries to the client'), stop('n', 3, { ending: 'done', action: 'pass', changed: 2 }), mark('n', 4, 'wrong'), prompt('n', 5, 'use exponential backoff please'), stop('n', 8, { ending: 'done', action: 'pass', changed: 1 }), mark('n', 9, 'done')], { now });
  assert.equal(w.rejected, 1);
  assert.equal(w.marked.wrong, 1);
  assert.equal(w.outcome, 'verified');
  assert.equal(w.turns, 2);
  // wrong about a task the moving-on had already counted finished: reopened.
  const [r] = tasks([prompt('o', 0, 'fix the cache key'), stop('o', 3, { ending: 'done', action: 'pass', changed: 1 }), prompt('o', 6, 'what time is it in Tokyo'), stop('o', 7, { ending: 'none' }), mark('o', 8, 'wrong')], { now: clock + 10 * 60000 });
  assert.equal(r.outcome, 'open');
  assert.equal(r.rejected, 1);
  // drop and new.
  assert.equal(tasks([prompt('p', 0, 'try a new parser'), stop('p', 3, { ending: 'none', changed: 3 }), mark('p', 4, 'drop')], { now })[0].outcome, 'dropped');
  const two = tasks([prompt('q', 0, 'rename the flag'), stop('q', 2, { ending: 'done', action: 'pass', changed: 1 }), mark('q', 3, 'new'), prompt('q', 4, 'also fix the docs typo it mentions'), stop('q', 5, { ending: 'done', action: 'pass', changed: 1 })], { now: clock + 10 * 60000 });
  assert.deepEqual(two.map((t) => t.outcome), ['verified', 'claimed-passing']);
});

test('consistency is pass^k over the same task run several times, apart for each gate mode; the modes side by side', () => {
  const runs = (mode, outcomes) =>
    outcomes.map((o, i) => ({ root: '/r', mode, title: 'Add a divide function that throws on zero', outcome: o, sentBack: o === 'verified' ? 0 : 1, corrections: 0, rejected: 0, claims: 1, falseDone: o === 'verified' ? 0 : 1, tokens: { input: 0, output: 100, cacheRead: 900, cacheWrite: 0 }, activeMs: 60000, session: `${mode}${i}` }));
  const list = [...runs('gate', ['verified', 'verified', 'failing']), ...runs('shadow', ['verified', 'failing', 'failing'])];
  const c = consistency(list);
  assert.equal(c.gate.runs, 3);
  assert.equal(Math.round(c.gate.passK[1] * 100), 67);
  assert.equal(Math.round(c.gate.passK[2] * 100), 33);
  assert.equal(c.gate.passK[3], 0);
  assert.equal(Math.round(c.shadow.passK[1] * 100), 33);
  const m = byMode(list);
  assert.equal(m.gate.verified, 2);
  assert.equal(m.shadow.verified, 1);
  assert.equal(m.gate.tokensPerVerified, 1500);
  assert.equal(m.shadow.tokensPerVerified, 3000);
});

test("subagents' tokens are read from their own transcripts beside the session's, each from where it was left", () => {
  const dir = tmp('hstack-sub-');
  const transcript = join(dir, 'sess.jsonl');
  writeFileSync(transcript, '');
  mkdirSync(join(dir, 'sess', 'subagents'), { recursive: true });
  const line = (id, out) => `${JSON.stringify({ type: 'assistant', isSidechain: true, message: { id, usage: { input_tokens: 1, output_tokens: out, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 }, content: [] } })}\n`;
  writeFileSync(join(dir, 'sess', 'subagents', 'agent-a.jsonl'), line('a1', 50));
  const first = subagentsSince(transcript, {});
  assert.equal(first.agents, 1);
  assert.equal(first.output, 50);
  appendFileSync(join(dir, 'sess', 'subagents', 'agent-a.jsonl'), line('a2', 7));
  writeFileSync(join(dir, 'sess', 'subagents', 'agent-b.jsonl'), line('b1', 3));
  const second = subagentsSince(transcript, first.state);
  assert.equal(second.output, 10);
  assert.equal(second.agents, 2);
});

// ───────────────────────────────────────────── kept by the hooks, read by `hstack stats`

test('the prompt hook and the gate record a turn — prompt, verdict, claim, tokens — and `hstack stats` reads them; in shadow mode nothing is sent back', () => {
  const own = tmp('hstack-own-');
  const env = { ...process.env, HSTACK_HOME: own, HSTACK_GATE: '' };
  const run = (args, input, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', input: input === undefined ? '' : JSON.stringify(input), env: { ...env, ...extra } });
  const tools = tmp('hstack-tools-');
  // The error names what is in the file, so a different bad line is a different, new failure.
  write(tools, { 'check.js': "const text = require('fs').readFileSync('src/a.js','utf8'); const bad = text.includes('BAD'); if (bad) console.error('src/a.js(1,1): error: ' + text.trim()); process.exit(bad ? 1 : 0);" });
  const root = repo({ '.hstack.json': { replace: true, checks: [{ name: 'nobad', run: ['node', join(tools, 'check.js')] }] }, 'src/a.js': '// fine\n' });
  const transcript = join(tools, 't.jsonl');
  writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { id: 'old', usage: { input_tokens: 9e5, output_tokens: 9e5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [] } })}\n`);
  const turnSpend = `${JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 5, output_tokens: 40, cache_read_input_tokens: 500, cache_creation_input_tokens: 10 }, content: [{ type: 'tool_use', name: 'Edit' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test -- --watch=false\necho more' } }] } })}\n`;
  spawnSync(process.execPath, [BIN, 'on', '--session', 'r1'], { env });
  spawnSync(process.execPath, [BIN, 'on', '--session', 'r2', '--shadow'], { env });

  // The transcript already holds what the session spent before hstack was switched on: not the first turn's.
  run(['snapshot'], { session_id: 'r1', cwd: root, prompt: 'make a.js better', transcript_path: transcript });
  appendFileSync(transcript, turnSpend);
  write(root, { 'src/a.js': '// BAD\n' });
  const blocked = run(['gate'], { session_id: 'r1', cwd: root, transcript_path: transcript, last_assistant_message: 'Done — all tests pass.', stop_hook_active: false });
  assert.match(blocked.stdout, /"decision":"block"/);

  const lines = readFileSync(join(own, 'record', 'r1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.t), ['prompt', 'stop']);
  assert.equal(lines[0].prompt, 'make a.js better');
  assert.equal(lines[0].root, root);
  const s1 = lines[1];
  assert.equal(s1.gate.action, 'block');
  assert.deepEqual(s1.gate.failed, ['nobad']);
  assert.equal(s1.gate.slip, 'progress_misjudge');
  assert.equal(s1.ending, 'done');
  assert.equal(s1.changed, 1);
  assert.deepEqual(s1.files, ['src/a.js']);
  assert.deepEqual(s1.tokens, { input: 5, output: 40, cacheRead: 500, cacheWrite: 10 });
  assert.equal(s1.edits, 1);
  assert.deepEqual(s1.commands, ['npm test -- --watch=false']);
  assert.equal(s1.selfChecks, 1, 'it ran the tests itself');
  assert.deepEqual(s1.lines, { added: 1, removed: 1 });
  assert.equal(s1.mode, 'gate');
  assert.equal(s1.model, 'claude-opus-5-5');
  assert.equal(typeof s1.turnMs, 'number');

  // Shadow: the same failure is recorded with what the gate would have done, and nothing goes back to Claude.
  run(['snapshot'], { session_id: 'r2', cwd: root, prompt: 'make a.js worse' });
  write(root, { 'src/a.js': '// BAD again\n' });
  // Shadow by the session's own mark (`hstack on --shadow`), with nothing in the environment.
  const shadow = run(['gate'], { session_id: 'r2', cwd: root, transcript_path: transcript, last_assistant_message: 'All set.', stop_hook_active: false });
  assert.equal(shadow.stdout.trim(), '');
  const s2 = JSON.parse(readFileSync(join(own, 'record', 'r2.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.equal(s2.gate.action, 'shadow');
  assert.equal(s2.gate.shadowOf, 'block');
  assert.equal(s2.mode, 'shadow');
  // The person's word, from the session's own shell.
  const marked = spawnSync(process.execPath, [BIN, 'mark', 'wrong', 'the', 'regex', 'is', 'too', 'loose'], { cwd: root, encoding: 'utf8', env: { ...env, CLAUDE_CODE_SESSION_ID: 'r2' } });
  assert.match(marked.stdout, /Marked wrong/);
  const m = JSON.parse(readFileSync(join(own, 'record', 'r2.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.deepEqual([m.t, m.mark, m.note], ['mark', 'wrong', 'the regex is too loose']);

  const out = run(['stats', '--json']);
  const s = JSON.parse(out.stdout);
  assert.equal(s.tasks.total, 2);
  assert.equal(s.falseDone.count, 2);
  assert.equal(s.root, root);
  assert.match(run(['stats', '--tasks']).stdout, /False "done"\s+2 of 2 claims/);
  assert.match(run(['stats']).stdout, /Looked first\s+2 of 2 claims came after Claude ran checks itself — 2 of those were false all the same/);
});

test('a turn whose edits went into another worktree is checked there: the gate follows the work, not the folder the session started in', () => {
  const own = tmp('hstack-own-');
  const env = { ...process.env, HSTACK_HOME: own };
  const tools = tmp('hstack-tools-');
  write(tools, { 'check.js': "const t = require('fs').readFileSync('src/a.js','utf8'); if (t.includes('BAD')) { console.error('src/a.js(1,1): error: ' + t.trim()); process.exit(1) }" });
  const root = repo({ '.hstack.json': { replace: true, checks: [{ name: 'nobad', run: ['node', join(tools, 'check.js')] }] }, 'src/a.js': '// fine\n' });
  // The worktree Claude made with the shell, and worked in.
  const tree = join(tools, 'feature');
  sh(root, 'git', 'worktree', 'add', '-q', '-b', 'feature', tree);
  write(tree, { 'src/a.js': '// BAD in the feature worktree\n' });
  const transcript = join(tools, 't.jsonl');
  writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [{ type: 'tool_use', name: 'Edit', input: { file_path: join(tree, 'src/a.js') } }] } })}\n`);
  spawnSync(process.execPath, [BIN, 'on', '--session', 'w1'], { env });
  const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', input: JSON.stringify(input), env });
  run(['snapshot'], { session_id: 'w1', cwd: root, prompt: 'build the feature in its own worktree' });
  const r = run(['gate'], { session_id: 'w1', cwd: root, transcript_path: transcript, last_assistant_message: 'Done.', stop_hook_active: false });
  assert.match(r.stdout, /"decision":"block"/, 'the session folder is clean; the worktree is not');
  const stop = JSON.parse(readFileSync(join(own, 'record', 'w1.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.equal(stop.root, tree);
  assert.deepEqual(stop.gate.failed, ['nobad']);
});

test('edits made with the shell are followed too: `cd <worktree> && …` and `git -C <worktree>` say where the work is', () => {
  const own = tmp('hstack-own-');
  const env = { ...process.env, HSTACK_HOME: own };
  const tools = tmp('hstack-tools-');
  write(tools, { 'check.js': "const t = require('fs').readFileSync('src/a.js','utf8'); if (t.includes('BAD')) { console.error('src/a.js(1,1): error: ' + t.trim()); process.exit(1) }" });
  const root = repo({ '.hstack.json': { replace: true, checks: [{ name: 'nobad', run: ['node', join(tools, 'check.js')] }] }, 'src/a.js': '// fine\n' });
  const tree = join(tools, 'shelled');
  sh(root, 'git', 'worktree', 'add', '-q', '-b', 'shelled', tree);
  write(tree, { 'src/a.js': '// BAD, written with cat\n' });
  sh(tree, 'git', 'commit', '-qam', 'shell edit');
  const bash = (command) => ({ type: 'tool_use', name: 'Bash', input: { command } });
  const transcript = join(tools, 't.jsonl');
  writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [bash(`git worktree add ../shelled -b shelled`), bash(`cd ${tree} && cat > src/a.js <<'EOF'\n// BAD\nEOF`), bash(`git -C "${tree}" commit -qam x`)] } })}\n`);
  spawnSync(process.execPath, [BIN, 'on', '--session', 's9'], { env });
  const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', input: JSON.stringify(input), env });
  run(['snapshot'], { session_id: 's9', cwd: root, prompt: 'do it in a worktree' });
  const r = run(['gate'], { session_id: 's9', cwd: root, transcript_path: transcript, last_assistant_message: 'Done.', stop_hook_active: false });
  // Committed on its branch, so nothing is dirty anywhere: the branch's own changes are what is checked.
  assert.match(r.stdout, /"decision":"block"/);
  const stop = JSON.parse(readFileSync(join(own, 'record', 's9.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.equal(stop.root, tree);
  assert.deepEqual(stop.files, ['src/a.js']);
});

test('every session is recorded — one hstack is not on in too: no gate, nothing written into its repository, changes read from git — until `hstack record off`', () => {
  const own = tmp('hstack-own-');
  const env = { ...process.env, HSTACK_HOME: own };
  const root = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', input: input === undefined ? '' : JSON.stringify(input), env });
  const transcript = join(tmp('hstack-t-'), 't.jsonl');
  writeFileSync(transcript, '');
  // Not switched on: the prompt hook and the gate say nothing, and leave the repository as it was.
  assert.equal(run(['snapshot'], { session_id: 'u1', cwd: root, prompt: 'tidy a.txt', transcript_path: transcript }).stdout, '');
  write(root, { 'a.txt': 'tidied\n', 'new.txt': 'n\n' });
  appendFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 3, output_tokens: 30, cache_read_input_tokens: 300, cache_creation_input_tokens: 0 }, content: [] } })}\n`);
  assert.equal(run(['gate'], { session_id: 'u1', cwd: root, transcript_path: transcript, last_assistant_message: 'Done — a.txt is tidied.', stop_hook_active: false }).stdout, '');
  const lines = readFileSync(join(own, 'record', 'u1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.t), ['prompt', 'stop']);
  assert.equal(lines[0].watched, false);
  assert.equal(lines[1].gate, null);
  assert.equal(lines[1].mode, 'off');
  assert.deepEqual(lines[1].files, ['a.txt', 'new.txt']);
  assert.equal(lines[1].tokens.output, 30);
  assert.equal(spawnSync('test', ['-e', join(root, '.git', 'hstack')]).status, 1, 'nothing of hstack in the repository');
  const s = JSON.parse(run(['stats', '--json']).stdout);
  assert.deepEqual(s.watched, { on: 0, off: 1 });
  assert.equal(s.tasks.total, 1);
  // Interrupted mid-turn: counted as stepping in.
  spawnSync(process.execPath, [BIN, 'interrupt', '--session', 'u1'], { cwd: root, env });
  assert.equal(JSON.parse(run(['stats', '--json']).stdout).interventions.interrupts, 1);
  // Off: nothing more is recorded for sessions hstack is not on in.
  assert.match(run(['record', 'off']).stdout, /Recording only sessions hstack is switched on in/);
  run(['snapshot'], { session_id: 'u2', cwd: root, prompt: 'anything' });
  assert.equal(spawnSync('test', ['-e', join(own, 'record', 'u2.jsonl')]).status, 1);
  assert.match(run(['record', 'on']).stdout, /Recording every session/);
});

test('files the person edits between turns — what Claude left, changed by nobody else — count as a correction, whatever the words say', () => {
  const own = tmp('hstack-own-');
  const env = { ...process.env, HSTACK_HOME: own };
  const root = repo({ 'a.txt': 'a\n' });
  const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', input: JSON.stringify(input), env });
  const transcript = join(tmp('hstack-t-'), 't.jsonl');
  writeFileSync(transcript, '');
  run(['snapshot'], { session_id: 'h1', cwd: root, prompt: 'rewrite a.txt', transcript_path: transcript });
  write(root, { 'a.txt': 'rewritten by Claude\n' });
  run(['gate'], { session_id: 'h1', cwd: root, transcript_path: transcript, last_assistant_message: 'Done — a.txt is rewritten.', stop_hook_active: false });
  // The person fixes it by hand, then says something that reads as a new request.
  write(root, { 'a.txt': 'rewritten, properly\n' });
  run(['snapshot'], { session_id: 'h1', cwd: root, prompt: 'ok, now the readme', transcript_path: transcript });
  const prompt = readFileSync(join(own, 'record', 'h1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.deepEqual(prompt.humanEdited, ['a.txt']);
  const s = JSON.parse(spawnSync(process.execPath, [BIN, 'stats', '--json'], { cwd: root, encoding: 'utf8', env }).stdout);
  assert.equal(s.rejectedDone, 1, 'the claim of finished was corrected by hand');
  assert.equal(s.interventions.humanEdits, 1);
});

test('`hstack stats --view` draws the record as one page on this machine, and `--brief` is a line\'s worth for the pane', () => {
  const own = tmp('hstack-own-');
  const env = { ...process.env, HSTACK_HOME: own };
  const root = repo({ 'a.txt': 'a\n' });
  const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', input: input === undefined ? '' : JSON.stringify(input), env });
  // Nothing recorded yet: the page still draws, and says so.
  const empty = run(['stats', '--all', '--view', '--no-open']);
  assert.equal(empty.status, 0);
  const file = empty.stdout.trim();
  assert.equal(file, join(own, 'stats.html'));
  assert.match(readFileSync(file, 'utf8'), /No tasks yet/);
  // One session with a task: the tiles, the chart and the table are there; nothing points off the machine.
  const transcript = join(tmp('hstack-t-'), 't.jsonl');
  writeFileSync(transcript, '');
  run(['snapshot'], { session_id: 'v1', cwd: root, prompt: 'rewrite a.txt <b>now</b>', transcript_path: transcript });
  write(root, { 'a.txt': 'b\n' });
  run(['gate'], { session_id: 'v1', cwd: root, transcript_path: transcript, last_assistant_message: 'Done — a.txt is rewritten.', stop_hook_active: false });
  run(['mark', 'done', '--session', 'v1']);
  run(['stats', '--all', '--view', '--no-open']);
  const page = readFileSync(file, 'utf8');
  assert.match(page, /<h1>hstack metrics<\/h1>/);
  assert.match(page, /Tasks by hour/);
  assert.match(page, /rewrite a\.txt &lt;b&gt;now&lt;\/b&gt;/, 'titles are escaped');
  assert.doesNotMatch(page, /<script src=|<link [^>]*href="http|https?:\/\/(?!www\.w3\.org)/, 'no network');
  const brief = JSON.parse(run(['stats', '--all', '--brief']).stdout);
  assert.equal(brief.tasks, 1);
  assert.equal(brief.sessions, 1);
  assert.ok('verifiedRate' in brief && 'falseDone' in brief && 'tokens' in brief);
});

test('`hstack ab` runs the task in its own throwaway clone per run, under each gate mode, with hstack on for each session, and marks every run done as it stands', async () => {
  const { abRun } = await import('../lib/ab.mjs');
  const own = tmp('hstack-own-');
  const tools = tmp('hstack-fake-');
  const calls = join(tools, 'calls.jsonl');
  // A stand-in for claude: says what it was asked, and where, then leaves a change behind.
  write(tools, { claude: `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), gate: process.env.HSTACK_GATE || '' }) + '\\n');\nrequire('fs').writeFileSync('changed.txt', 'x');\n` });
  spawnSync('chmod', ['+x', join(tools, 'claude')]);
  const root = repo({ 'a.txt': 'a\n' });
  const env = { HSTACK_HOME: own, PATH: `${tools}:${process.env.PATH}` };
  const r = await abRun({ cwd: root, task: 'do the thing', runs: 2, modes: ['gate', 'shadow'], parallel: 2, bin: BIN, env });
  assert.equal(r.results.length, 4);
  const seen = readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(seen.length, 4);
  // The mode is never in the run's environment: the code under test must not inherit it.
  assert.deepEqual(seen.map((c) => c.gate), ['', '', '', '']);
  const shadowed = r.results.filter((x) => readFileSync(join(own, 'sessions', x.session), 'utf8').includes('shadow')).map((x) => x.mode);
  assert.deepEqual(shadowed, ['shadow', 'shadow']);
  for (const c of seen) {
    assert.equal(c.args[0], '-p');
    assert.equal(c.args.at(-1), 'do the thing');
    assert.ok(c.args.includes('--dangerously-skip-permissions'));
    assert.notEqual(c.cwd, root, 'never in the person\'s own checkout');
  }
  assert.equal(new Set(seen.map((c) => c.cwd)).size, 4, 'a clone each');
  // hstack was on for each session, every run is marked done, and the clones are gone.
  for (const x of r.results) {
    assert.ok(readFileSync(join(own, 'sessions', x.session), 'utf8'));
    const marks = readFileSync(join(own, 'record', `${x.session}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(marks.map((m) => [m.t, m.mark]), [['mark', 'done']]);
  }
  for (const c of seen) assert.equal(spawnSync('test', ['-e', c.cwd]).status, 1);
  assert.equal(sh(root, 'git', 'status', '--porcelain'), '');
});
