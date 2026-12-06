import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { claimsDone, diagnose, errorLine, lastReply } from '../lib/diagnose.mjs';
import { gate, status, turnStart } from '../lib/engine.mjs';
import { repo, write } from './helpers.mjs';

// ───────────────────────────────────────────── the pieces

test('a reply that says the work is done or passing is a claim; one that reports a failure is not', () => {
  for (const s of ['All checks pass.', 'Done — the typecheck passes now.', 'Fixed it, everything is green.', "It's done.", 'Tests passed, ready to merge.', 'The build is green.'])
    assert.equal(claimsDone(s), true, s);
  for (const s of ['The typecheck does not pass yet.', "Tests don't pass: nobad is red.", 'nobad still fails; it was already broken before this turn.', 'I could not make the tests pass.', 'Here is the plan.', ''])
    assert.equal(claimsDone(s), false, s);
});

test('the error line is the first that names an error, else the first line', () => {
  assert.equal(errorLine(['> tsc -p .', '', 'src/a.ts(3,1): error TS2322: nope', 'more']), 'src/a.ts(3,1): error TS2322: nope');
  assert.equal(errorLine(['something odd', 'else']), 'something odd');
  assert.equal(errorLine([]), '');
});

test("the last reply is the agent's text after its last tool call, from the main thread only", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-transcript-')));
  const file = join(dir, 't.jsonl');
  const line = (o) => JSON.stringify(o);
  writeFileSync(file, [
    line({ type: 'user', message: { role: 'user', content: 'fix the bug' } }),
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Step one is done.' }, { type: 'tool_use', id: 't1', name: 'Edit', input: {} }] } }),
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'All checks pass.' }] } }),
    line({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'a subagent talking' }] } }),
    line({ type: 'system', content: 'hook ran' }),
  ].join('\n') + '\n');
  assert.equal(lastReply(file), 'All checks pass.');
  assert.equal(lastReply(join(dir, 'missing.jsonl')), '', 'no transcript is no reply, not an error');
  assert.equal(lastReply(undefined), '');
});

test('diagnose: same error after a change, a claim with or without a run of its own, or nothing to say', () => {
  const failed = [{ name: 'nobad', tail: ['src/a.txt(1,1): error: contains BAD'] }];
  assert.equal(diagnose({ failed, previous: { nobad: 'src/a.txt(1,1): error: contains BAD' } }).type, 'causal_misattribution');
  assert.equal(diagnose({ failed, reply: 'All checks pass.', ranItself: true }).type, 'outcome_misinterpretation');
  assert.equal(diagnose({ failed, reply: 'All checks pass.' }).type, 'progress_misjudge');
  assert.equal(diagnose({ failed, reply: 'nobad still fails, and it is not mine.' }), null);
  assert.equal(diagnose({ failed, previous: { nobad: 'some other error' } }), null, 'a new error is progress, not a miss');
});

// ───────────────────────────────────────────── in the gate

// A repository whose one check fails for each file under src/ containing BAD.
function gated(extraConfig = {}) {
  const tools = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-tools-')));
  write(tools, {
    'check.js': `
      const fs = require('fs'), path = require('path');
      const bad = fs.readdirSync('src').filter((f) => fs.readFileSync(path.join('src', f), 'utf8').includes('BAD'));
      for (const f of bad) console.error('src/' + f + '(1,1): error: contains BAD');
      process.exit(bad.length ? 1 : 0);`,
  });
  return repo({
    '.hstack.json': { replace: true, checks: [{ name: 'nobad', run: ['node', join(tools, 'check.js')], paths: ['src'] }], ...extraConfig },
    'src/a.txt': 'fine\n',
    'src/b.txt': 'fine\n',
  });
}
const prompt = (root) => turnStart({ cwd: root, session: 's1' });
const stop = (root, opts = {}) => gate({ cwd: root, session: 's1', ...opts });

test('claiming a pass without having checked is named in the block, and kept on record', async () => {
  const root = gated();
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });
  const r = await stop(root, { reply: 'Done. All checks pass.' });
  assert.equal(r.action, 'block');
  assert.match(r.reason, /^Likely slip \(progress_misjudge\): Your reply says the work is done or passing, but nobad failed and you had not run `hstack check`/m);
  assert.match(r.reason, /attempt 1 of 3/, 'the rest of the block is as it was');
  assert.match(r.reason, /src\/a\.txt\(1,1\): error: contains BAD/);
  assert.equal(status({ cwd: root }).last.gate.slip, 'progress_misjudge');
});

test('claiming a pass after its own red run of the same tree is a misread result', async () => {
  const root = gated();
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });
  const own = await stop(root, { prerun: true, force: true });
  assert.equal(own.action, 'block', 'its own run saw the failure');
  const r = await stop(root, { reply: 'Fixed — the checks pass now.' });
  assert.equal(r.action, 'block');
  assert.match(r.reason, /Likely slip \(outcome_misinterpretation\): You ran `hstack check` on this exact tree and it reported nobad failing/);
});

test('a second block with the same error after a change says the change missed the cause', async () => {
  const root = gated();
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });
  const first = await stop(root);
  assert.equal(first.action, 'block');
  assert.doesNotMatch(first.reason, /Likely slip/, 'nothing to say the first time without a claim');
  write(root, { 'src/a.txt': 'BAD, edited around\n' });
  const second = await stop(root);
  assert.equal(second.action, 'block');
  assert.equal(second.attempt, 2);
  assert.match(second.reason, /Likely slip \(causal_misattribution\): Your last change did not reach the cause: nobad fails with the same error as when you were last sent back — `src\/a\.txt\(1,1\): error: contains BAD`/);
});

test('moving on to a different error is not called a miss, and an honest report gets no label', async () => {
  const root = gated();
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });
  await stop(root);
  write(root, { 'src/a.txt': 'fine\n', 'src/b.txt': 'BAD\n' });
  const r = await stop(root, { reply: 'nobad still fails on b.txt; I have not fixed that yet.' });
  assert.equal(r.action, 'block');
  assert.doesNotMatch(r.reason, /Likely slip/);
  assert.equal(status({ cwd: root }).last.gate.slip, undefined);
});

test('"diagnose": false in .hstack.json leaves the block as it was', async () => {
  const root = gated({ diagnose: false });
  prompt(root);
  write(root, { 'src/a.txt': 'BAD\n' });
  const r = await stop(root, { reply: 'All checks pass.' });
  assert.equal(r.action, 'block');
  assert.doesNotMatch(r.reason, /Likely slip/);
});

// ───────────────────────────────────────────── as Claude Code runs it

test('the Stop hook reads the reply from the transcript Claude Code names', () => {
  const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hstack');
  const OWN = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-own-')));
  const env = { ...process.env, CLAUDE_CODE_SESSION_ID: '', HSTACK_HOME: OWN };
  const run = (cwd, args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', input: JSON.stringify(input), env });
  spawnSync(process.execPath, [BIN, 'on', '--session', 's1'], { env });

  const root = gated();
  const transcript = join(realpathSync(mkdtempSync(join(tmpdir(), 'hstack-transcript-'))), 't.jsonl');
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done, all tests pass.' }] } }) + '\n');
  const hook = { session_id: 's1', cwd: root, hook_event_name: 'Stop', stop_hook_active: false, transcript_path: transcript };
  run(root, ['snapshot'], { ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  write(root, { 'src/a.txt': 'BAD\n' });
  const r = run(root, ['gate'], hook);
  assert.equal(r.status, 0);
  const decision = JSON.parse(r.stdout);
  assert.equal(decision.decision, 'block');
  assert.match(decision.reason, /Likely slip \(progress_misjudge\)/);
});
