import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { endingOf, kindOf, renderStats, stats, tasks, usageSince } from '../lib/record.mjs';
import { repo, write } from './helpers.mjs';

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
  const turnSpend = `${JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 5, output_tokens: 40, cache_read_input_tokens: 500, cache_creation_input_tokens: 10 }, content: [{ type: 'tool_use', name: 'Edit' }] } })}\n`;
  spawnSync(process.execPath, [BIN, 'on', '--session', 'r1'], { env });
  spawnSync(process.execPath, [BIN, 'on', '--session', 'r2'], { env });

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
  assert.equal(s1.model, 'claude-opus-5-5');
  assert.equal(typeof s1.turnMs, 'number');

  // Shadow: the same failure is recorded with what the gate would have done, and nothing goes back to Claude.
  run(['snapshot'], { session_id: 'r2', cwd: root, prompt: 'make a.js worse' }, { HSTACK_GATE: 'shadow' });
  write(root, { 'src/a.js': '// BAD again\n' });
  const shadow = run(['gate'], { session_id: 'r2', cwd: root, transcript_path: transcript, last_assistant_message: 'All set.', stop_hook_active: false }, { HSTACK_GATE: 'shadow' });
  assert.equal(shadow.stdout.trim(), '');
  const s2 = JSON.parse(readFileSync(join(own, 'record', 'r2.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.equal(s2.gate.action, 'shadow');
  assert.equal(s2.gate.shadowOf, 'block');

  const out = run(['stats', '--json']);
  const s = JSON.parse(out.stdout);
  assert.equal(s.tasks.total, 2);
  assert.equal(s.falseDone.count, 2);
  assert.equal(s.root, root);
  assert.match(run(['stats', '--tasks']).stdout, /False "done"\s+2 of 2 claims/);
});
