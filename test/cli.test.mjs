import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { repo, write } from './helpers.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hstack');

// Run as a person would, outside any session — unless a test says which
// session it is, as Claude's own shell does through CLAUDE_CODE_SESSION_ID.
// hstack's own folder, for these tests alone, with the session most of them
// run as already switched on: what a session that never asked for hstack gets
// is tested by name, further down.
const OWN = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-own-')));
spawnSync(process.execPath, [BIN, 'on', '--session', 's1'], { env: { ...process.env, HSTACK_HOME: OWN } });

function hstack(cwd, args, input, session = '') {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd, encoding: 'utf8', input: input === undefined ? '' : JSON.stringify(input),
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: session, HSTACK_HOME: OWN },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function gated({ slowMs = 0 } = {}) {
  const tools = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-tools-')));
  const counter = join(tools, 'runs');
  write(tools, { 'check.js': `
    const fs = require('fs');
    fs.appendFileSync(${JSON.stringify(counter)}, 'x');
    setTimeout(() => {
      const bad = fs.readFileSync('src/a.js', 'utf8').includes('BAD');
      if (bad) console.error('src/a.js(1,1): error: contains BAD');
      process.exit(bad ? 1 : 0);
    }, ${slowMs});` });
  const root = repo({
    '.hstack.json': { replace: true, checks: [{ name: 'nobad', run: ['node', join(tools, 'check.js')] }] },
    'src/a.js': '// fine\n',
  });
  return { root, runs: () => (existsSync(counter) ? readFileSync(counter, 'utf8').length : 0) };
}

const hook = (root, session = 's1') => ({ session_id: session, cwd: root, hook_event_name: 'Stop', stop_hook_active: false });

test('the snapshot hook prints nothing — its stdout would be fed to Claude', () => {
  const { root } = gated();
  const r = hstack(root, ['snapshot'], { ...hook(root), hook_event_name: 'UserPromptSubmit', prompt: 'hi' });
  assert.deepEqual([r.code, r.out, r.err], [0, '', '']);
});

test('the Stop contract: silent and 0 when there is nothing to say', () => {
  const { root } = gated();
  hstack(root, ['snapshot'], hook(root));
  const r = hstack(root, ['gate'], hook(root));
  assert.deepEqual([r.code, r.out], [0, '']);
});

test('the Stop contract: a failure is decision:block on stdout, with exit 0', () => {
  const { root } = gated();
  hstack(root, ['snapshot'], hook(root));
  write(root, { 'src/a.js': '// BAD\n' });
  const r = hstack(root, ['gate'], hook(root));
  assert.equal(r.code, 0, 'exit 2 is reserved for a missing script');
  const decision = JSON.parse(r.out);
  assert.equal(decision.decision, 'block');
  assert.match(decision.reason, /src\/a\.js\(1,1\): error: contains BAD/);
  assert.deepEqual(Object.keys(decision), ['decision', 'reason'], 'one JSON object and nothing around it');

  const again = JSON.parse(hstack(root, ['gate'], hook(root)).out);
  assert.match(again.systemMessage, /^hstack: nobad still failing — sent back once and nothing changed/);
  assert.equal(again.decision, undefined, 'released, with a line for the person rather than another block');
});

test('garbage on stdin, or none, does not break a hook', () => {
  const { root } = gated();
  const r = spawnSync(process.execPath, [BIN, 'gate'], { cwd: root, encoding: 'utf8', input: 'not json at all' });
  assert.equal(r.status, 0);
  assert.equal(spawnSync(process.execPath, [BIN, 'snapshot'], { cwd: root, encoding: 'utf8', input: '' }).status, 0);
});

test('--ndjson is events only, one per line, each of them JSON', () => {
  const { root } = gated();
  hstack(root, ['snapshot'], hook(root));
  write(root, { 'src/a.js': '// BAD\n' });
  const r = hstack(root, ['gate', '--prerun', '--ndjson', '--session', 's1']);
  const events = r.out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(events.map((e) => e.t), ['plan', 'start', 'end', 'done']);
  assert.deepEqual(events[0].checks.map((c) => c.name), ['nobad']);
  assert.equal(events[2].state, 'failed');
  assert.deepEqual([events[3].action, events[3].attempt, events[3].maxAttempts], ['block', 1, 3]);
  assert.equal(events[3].result, undefined, 'the stream does not carry the whole record');
});

test('verify: rows, then the failure, then the verdict last; exit 1', () => {
  const { root } = gated();
  write(root, { 'src/a.js': '// BAD\n' });
  const r = hstack(root, ['verify']);
  assert.equal(r.code, 1);
  const lines = r.out.trimEnd().split('\n');
  assert.match(lines[0], /^✗ nobad\s+\d/);
  assert.equal(lines.at(-1), '✗ 1 of 1 check failed: nobad');
  assert.ok(r.out.includes('    src/a.js(1,1): error: contains BAD'));
  assert.ok(!/\x1b\[/.test(r.out), 'no colour codes when stdout is not a terminal');
});

test('verify --json is a single parseable document', () => {
  const { root } = gated();
  write(root, { 'src/a.js': '// BAD\n' });
  const r = hstack(root, ['verify', '--json']);
  const doc = JSON.parse(r.out);
  assert.deepEqual([doc.ok, doc.failed, doc.checks[0].state], [false, ['nobad'], 'failed']);
  assert.equal(doc.fingerprints, undefined);
});

test('verify passes with exit 0 and says how many', () => {
  const { root } = gated();
  const r = hstack(root, ['verify', '--all']);
  assert.equal(r.code, 0);
  assert.match(r.out.trimEnd().split('\n').at(-1), /^✓ 1 check passed/);
});

test('pause and resume are visible in status and honoured by the gate', () => {
  const { root, runs } = gated();
  hstack(root, ['snapshot'], hook(root));
  write(root, { 'src/a.js': '// BAD\n' });
  assert.match(hstack(root, ['pause']).out, /Gate paused/);
  assert.equal(JSON.parse(hstack(root, ['status', '--json']).out).paused, true);
  assert.equal(hstack(root, ['gate'], hook(root)).out, '');
  assert.equal(runs(), 0);
  hstack(root, ['resume']);
  assert.equal(JSON.parse(hstack(root, ['gate'], hook(root)).out).decision, 'block');
});

test('two gates at once for one stop run the checks once', async () => {
  const { root, runs } = gated({ slowMs: 700 });
  hstack(root, ['snapshot'], hook(root));
  write(root, { 'src/a.js': '// BAD\n' });
  const start = (args) => new Promise((done) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, HSTACK_HOME: OWN } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => done(out));
    child.stdin.end(JSON.stringify(hook(root)));
  });
  const pre = start(['gate', '--prerun', '--ndjson', '--session', 's1']);
  await new Promise((r) => setTimeout(r, 200));
  const decided = await start(['gate']);
  await pre;
  assert.equal(JSON.parse(decided).decision, 'block');
  assert.equal(runs(), 1, 'the second waited for the first and used its result');
});

test('an unknown command prints help and exits 2; no command prints help and exits 0', () => {
  const { root } = gated();
  assert.equal(hstack(root, ['frobnicate']).code, 2);
  assert.equal(hstack(root, []).code, 0);
});

test('list names every check with the command and its origin', () => {
  const root = repo({ 'package.json': { name: 'x', scripts: { lint: 'eslint .' } } });
  const r = hstack(root, ['list']);
  assert.match(r.out, /○ lint\s+npm run lint/);
  assert.match(r.out, /from package\.json scripts\.lint/);
  const doc = JSON.parse(hstack(root, ['list', '--json']).out);
  assert.deepEqual(doc.checks.map((c) => c.name), ['lint', 'syntax']);
});

// ───────────────────────────────────────────────────────── journeys

test('session-start prints nothing, and arms Playwright only through a copy that exists', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-env-')));
  const envFile = join(dir, 'env.sh');
  const dataDir = join(dir, 'data');
  const start = (session) => spawnSync(process.execPath, [BIN, 'session-start'], {
    cwd: dir, encoding: 'utf8', input: JSON.stringify({ session_id: session }),
    env: { ...process.env, CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: dataDir, PW_TEST_REPORTER: '', HSTACK_HOME: OWN },
  });
  // A session that has not asked for hstack is left as it was: nothing armed.
  assert.deepEqual([start('never-asked').status, existsSync(envFile)], [0, false]);
  // One that asked before, being resumed, is set up again.
  const r = start('s1');
  assert.deepEqual([r.status, r.stdout], [0, ''], 'SessionStart output would be fed to Claude');
  const line = readFileSync(envFile, 'utf8');
  assert.match(line, /^\[ -f '.*pw-reporter\.cjs' \] && \[ -z "\$\{PW_TEST_REPORTER:-\}" \] && export PW_TEST_REPORTER='.*data\/pw-reporter\.cjs'\n$/);
  assert.ok(existsSync(join(dataDir, 'pw-reporter.cjs')), 'the copy the line points at is there');

  // Sourced as Claude's shell would: set when the copy exists, absent when it
  // is gone — never a path to nothing, which would stop Playwright starting.
  const sourced = (extra = '') => spawnSync('bash', ['-c', `${extra} . "${envFile}"; printf %s "\${PW_TEST_REPORTER:-unset}"`], { encoding: 'utf8', env: { PATH: process.env.PATH } }).stdout;
  assert.ok(sourced().endsWith('data/pw-reporter.cjs'));
  assert.equal(sourced(`rm "${join(dataDir, 'pw-reporter.cjs')}";`), 'unset');
});

test('session-start leaves a reporter that is already set alone, and needs nothing to exit cleanly', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-env-')));
  const envFile = join(dir, 'env.sh');
  const taken = spawnSync(process.execPath, [BIN, 'session-start'], {
    cwd: dir, encoding: 'utf8', input: '{}',
    env: { ...process.env, CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: join(dir, 'data'), PW_TEST_REPORTER: '/someone/elses.js' },
  });
  assert.equal(taken.status, 0);
  assert.ok(!existsSync(envFile), 'another tool owns the slot');
  const bare = spawnSync(process.execPath, [BIN, 'session-start'], { cwd: dir, encoding: 'utf8', input: '', env: { PATH: process.env.PATH } });
  assert.deepEqual([bare.status, bare.stdout], [0, '']);
});

test('journeys shows the last Playwright run made outside the engine', () => {
  const { root } = gated();
  assert.equal(hstack(root, ['journeys', '--json']).out.trim(), 'null');
  const journal = join(root, '.git', 'hstack', 'journal.live.ndjson');
  write(root, {});
  hstack(root, ['status']);
  const events = [
    { j: 'begin', total: 1 },
    { j: 'test', id: 'a', title: 'a saved item reaches the store' },
    { j: 'step', id: 'a', n: 1, title: 'api: POST /api/items → 201', kind: 'expect', depth: 0 },
    { j: 'stepEnd', id: 'a', n: 1, ms: 0, error: 'Expected: 201 · Received: 500' },
    { j: 'testEnd', id: 'a', status: 'failed', ms: 120, screen: '/tmp/s.png' },
    { j: 'end', status: 'failed', ms: 300 },
  ];
  writeFileSync(journal, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const doc = JSON.parse(hstack(root, ['journeys', '--json']).out);
  assert.deepEqual([doc.total, doc.summary, doc.tests[0].steps[0].status], [1, '1 failed', 'failed']);
  const text = hstack(root, ['journeys']);
  assert.equal(text.code, 1);
  assert.match(text.out, /✗ a saved item reaches the store/);
  assert.match(text.out, /✗ api: POST \/api\/items → 201 — Expected: 201 · Received: 500/);
  assert.match(text.out, /screen: \/tmp\/s\.png/);
});

test('--version prints the version, as `version` does', () => {
  const { root } = gated();
  const flag = hstack(root, ['--version']);
  assert.match(flag.out.trim(), /^\d+\.\d+\.\d+$/);
  assert.equal(flag.out, hstack(root, ['version']).out);
});

test('project names the CLAUDE.md layers in force, outermost first, and nothing written for another tool', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-home-')));
  write(home, {
    '.claude/CLAUDE.md': 'mine', 'AGENTS.md': 'for another tool', 'CLAUDE.md': 'above',
    'work/app/CLAUDE.md': 'project', 'work/app/AGENTS.md': 'for another tool', 'work/app/CLAUDE.local.md': 'mine, here',
    'work/app/apps/web/CLAUDE.md': 'nested', 'work/app/apps/web/src/x.js': '1',
  });
  const app = join(home, 'work/app');
  spawnSync('git', ['init', '-q'], { cwd: app });
  const r = spawnSync(process.execPath, [BIN, 'project'], { cwd: join(app, 'apps/web'), encoding: 'utf8', env: { ...process.env, HOME: home } });
  const layers = JSON.parse(r.stdout).instructions.map((i) => [i.layer, i.label]);
  assert.deepEqual(layers, [
    ['global', '~/.claude/CLAUDE.md'],
    ['above', '~/CLAUDE.md'],
    ['repo', '~/work/app/CLAUDE.md'],
    ['repo', '~/work/app/CLAUDE.local.md'],
    ['folder', 'CLAUDE.md'],
  ]);

  // Outside any repository, the directory worked in is the project.
  const bare = spawnSync(process.execPath, [BIN, 'project'], { cwd: home, encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.deepEqual(JSON.parse(bare.stdout).instructions.map((i) => [i.layer, i.label]), [['global', '.claude/CLAUDE.md'], ['repo', 'CLAUDE.md']]);
});

test('project carries the last run, and says whether the tree has changed since', () => {
  const { root } = gated();
  assert.equal(JSON.parse(hstack(root, ['project']).out).last, null);
  hstack(root, ['snapshot'], hook(root));
  write(root, { 'src/a.js': '// edited, still fine\n' });
  hstack(root, ['gate'], hook(root));
  let last = JSON.parse(hstack(root, ['project']).out).last;
  assert.deepEqual([last.ok, last.isCurrent, last.checks[0].name, last.fingerprints], [true, true, 'nobad', undefined]);
  // An edit nobody told hstack about — a shell command, a person — is seen.
  write(root, { 'src/a.js': '// changed behind its back\n' });
  last = JSON.parse(hstack(root, ['project']).out).last;
  assert.equal(last.isCurrent, false);
});

// ─────────────────────────────────────── the agent's own closing step

test('run by Claude, verify checks what this turn changed — and the gate then reuses it', () => {
  const { root, runs } = gated();
  hstack(root, ['snapshot'], hook(root));
  // Nothing edited yet: nothing to check, and that is not a failure.
  const idle = hstack(root, ['verify'], undefined, 's1');
  assert.deepEqual([idle.code, idle.out.trim()], [0, '– nothing to check: no edits this turn']);

  write(root, { 'src/a.js': '// BAD\n' });
  const red = hstack(root, ['verify'], undefined, 's1');
  assert.equal(red.code, 1);
  assert.match(red.out, /✗ nobad/);
  assert.match(red.out, /src\/a\.js\(1,1\): error: contains BAD/);
  assert.equal(runs(), 1);

  // Claude fixes it and checks again; then the turn ends.
  write(root, { 'src/a.js': '// fixed\n' });
  const green = hstack(root, ['verify'], undefined, 's1');
  assert.deepEqual([green.code, green.out.trimEnd().split('\n').at(-1).startsWith('✓ 1 check passed')], [0, true]);
  assert.equal(runs(), 2);
  assert.equal(hstack(root, ['gate'], hook(root)).out, '', 'the gate has nothing to add');
  assert.equal(runs(), 2, 'and did not run the check a third time');
});

test("Claude's own verify did not spend an attempt, and works while the gate is paused", () => {
  const { root } = gated();
  hstack(root, ['snapshot'], hook(root));
  write(root, { 'src/a.js': '// BAD\n' });
  hstack(root, ['verify'], undefined, 's1');
  hstack(root, ['verify'], undefined, 's1');
  const decision = JSON.parse(hstack(root, ['gate'], hook(root)).out);
  assert.match(decision.reason, /attempt 1 of 3/, 'checking your own work is not being sent back');

  hstack(root, ['pause']);
  assert.equal(hstack(root, ['verify'], undefined, 's1').code, 1, 'paused stops the interruption, not the checking');
  assert.equal(hstack(root, ['gate'], hook(root)).out, '');
});

test('where a browser run is required, the check says when it is still owed, and when it is not', () => {
  const root = repo({
    'package.json': { name: 'app', scripts: { lint: 'node -e "process.exit(0)"' } },
    'playwright.config.ts': '', 'node_modules/.bin/playwright': '', '.gitignore': 'node_modules/\n',
    'src/button.js': '1\n', '.hstack.json': { proof: 'required' },
  });
  hstack(root, ['snapshot'], hook(root));
  write(root, { 'src/button.js': '2\n' });
  const owed = hstack(root, ['check'], undefined, 's1');
  assert.equal(owed.code, 1, 'not done yet');
  assert.match(owed.out, /✓ 1 check passed/);
  assert.match(owed.out, /the checks pass, but this turn changed the app and nothing has shown it working in a browser/);
  assert.match(owed.out, /`hstack prove <journey file>`, exactly that with nothing appended/);

  // The journey runs — the reporter leaves this behind — and verify is asked again.
  const journal = join(root, '.git', 'hstack', 'journal.live.ndjson');
  const at = new Date(Date.now() + 2000);
  writeFileSync(journal, [
    { j: 'begin', total: 1, at: at.toISOString() }, { j: 'test', id: 'a', title: 'the button works' },
    { j: 'testEnd', id: 'a', status: 'passed', ms: 100 }, { j: 'end', status: 'passed', ms: 200 },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  utimesSync(journal, new Date(at.getTime() + 1000), new Date(at.getTime() + 1000));
  const done = hstack(root, ['verify'], undefined, 's1');
  assert.equal(done.code, 0);
  assert.match(done.out, /proof: a journey ran after the last edit, and passed/);
});

test('outside a session, or asked for the branch, verify is what it always was', () => {
  const { root } = gated();
  hstack(root, ['snapshot'], hook(root));
  write(root, { 'src/a.js': '// BAD\n' });
  // A person at a terminal has no turn: the branch's changes are the scope.
  assert.match(hstack(root, ['verify']).out, /✗ 1 of 1 check failed: nobad/);
  assert.match(hstack(root, ['verify', '--branch'], undefined, 's1').out, /✗ 1 of 1 check failed: nobad/);
});

// ─────────────────────────────────────── approving its own commands, only

const ask = (root, command, tool = 'Bash') => hstack(root, ['allow'], { tool_name: tool, tool_input: { command }, cwd: root, hook_event_name: 'PreToolUse', session_id: 's1' }).out.trim();

test("hstack approves its own workflow commands, so the workflow does not stop to ask", () => {
  const { root } = gated();
  for (const command of ['hstack check', 'hstack check --all', 'hstack check --only lint,typecheck', 'hstack verify', 'hstack verify --all', 'hstack prove e2e/a.spec.ts', 'hstack status']) {
    const answer = JSON.parse(ask(root, command));
    assert.deepEqual([answer.hookSpecificOutput.hookEventName, answer.hookSpecificOutput.permissionDecision], ['PreToolUse', 'allow'], command);
  }
});

test('and nothing else: a command with anything more in it gets no answer at all', () => {
  const { root } = gated();
  const refused = [
    'hstack check; echo "exit=$?"', 'hstack check && rm -rf x', 'hstack check | tee log', 'hstack check > out', 'hstack check --only',
    'hstack verify; echo "exit=$?"', 'hstack verify && rm -rf x', 'hstack verify | tee log', 'hstack verify > out',
    'hstack verify $(whoami)', 'hstack prove `id`', 'hstack prove --config evil.js', 'hstack prove', 'hstack verify --only',
    'hstack pause', 'hstack gate', 'npx hstack verify', 'nothstack verify', 'rm -rf x # hstack verify', 'hstack verify\nrm x', 'ls',
  ];
  for (const command of refused) assert.equal(ask(root, command), '', command);
  // Silence is not a refusal: the person is asked about it as they would be anyway.
  assert.equal(ask(root, 'hstack verify', 'Write'), '', 'only for the shell');
});

test('the approval can be switched off', () => {
  const root = repo({ '.hstack.json': { autoApprove: false }, 'a.js': '1\n' });
  assert.equal(ask(root, 'hstack verify'), '');
});

// ─────────────────────────────────────── the agent's proof step

// A project with a stand-in for Playwright: it journals as the reporter would,
// to wherever the reporter would, and fails when the spec it is given says so.
function withPlaywright() {
  const root = repo({
    'package.json': { name: 'app', scripts: { lint: 'node -e "process.exit(0)"' } },
    'playwright.config.ts': '', '.gitignore': 'node_modules/\n',
    'src/button.js': '1\n', 'e2e/button.spec.ts': '// passes\n', 'e2e/broken.spec.ts': '// FAILS\n',
    'node_modules/.bin/playwright': `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), cp = require('child_process');
if (!String(process.env.PW_TEST_REPORTER).endsWith('pw-reporter.cjs') || process.env.CI !== undefined) process.exit(9);
const spec = process.argv[3];
const failed = fs.readFileSync(spec, 'utf8').includes('FAILS');
const dir = path.join(cp.execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim(), 'hstack');
fs.mkdirSync(dir, { recursive: true });
const out = (e) => fs.appendFileSync(path.join(dir, 'journal.live.ndjson'), JSON.stringify(e) + '\\n');
fs.writeFileSync(path.join(dir, 'journal.live.ndjson'), '');
out({ j: 'begin', total: 1, at: new Date().toISOString() });
out({ j: 'test', id: 'a', title: 'the button saves (' + spec + ' ' + process.argv.slice(4).join(' ') + ')' });
out({ j: 'step', id: 'a', n: 1, title: 'api: POST /api/items → 201', kind: 'expect', depth: 0 });
out({ j: 'stepEnd', id: 'a', n: 1, ms: 1, ...(failed ? { error: 'Expected: 201 · Received: 500' } : {}) });
out({ j: 'testEnd', id: 'a', status: failed ? 'failed' : 'passed', ms: 50 });
out({ j: 'end', status: failed ? 'failed' : 'passed', ms: 60 });
process.exit(failed ? 1 : 0);
`,
  });
  chmodSync(join(root, 'node_modules/.bin/playwright'), 0o755);
  return root;
}

test('prove runs the journeys it is given, serially, with the reporter attached', () => {
  const root = withPlaywright();
  const r = hstack(root, ['prove', 'e2e/button.spec.ts']);
  assert.equal(r.code, 0);
  assert.match(r.out, /✓ the button saves \(e2e\/button\.spec\.ts --workers=1\)/);
  assert.equal(r.out.trimEnd().split('\n').at(-1), '✓ 1 journey passed');
});

test('prove reports the step that failed, and exits 1', () => {
  const root = withPlaywright();
  const r = hstack(root, ['prove', 'e2e/broken.spec.ts']);
  assert.equal(r.code, 1);
  assert.match(r.out, /✗ api: POST \/api\/items → 201 — Expected: 201 · Received: 500/);
  assert.equal(r.out.trimEnd().split('\n').at(-1), '✗ 1 of 1 journey failed');
});

test('the agent may verify in a browser: check, prove, check again', () => {
  const root = withPlaywright();
  hstack(root, ['snapshot'], hook(root));
  write(root, { 'src/button.js': '2\n' });
  // By default the browser is the agent's call: the check passes, and says
  // that nothing has looked, so the call is made knowing it.
  const first = hstack(root, ['check'], undefined, 's1');
  assert.equal(first.code, 0);
  assert.match(first.out, /browser: not run this turn\. That is yours to judge: for a medium or hard change, run the journey that covers it — `hstack prove <journey file>`; for a small one, say in your report that it was not checked in a browser\./);
  assert.equal(hstack(root, ['prove', 'e2e/button.spec.ts']).code, 0);
  const done = hstack(root, ['verify'], undefined, 's1');
  assert.equal(done.code, 0);
  assert.match(done.out, /proof: a journey ran after the last edit, and passed/);
  assert.equal(hstack(root, ['gate'], hook(root)).out, '', 'and the turn may end');
});

test('prove refuses what is not a journey in this repository', () => {
  const root = withPlaywright();
  assert.deepEqual([hstack(root, ['prove', 'e2e/nope.spec.ts']).code, hstack(root, ['prove', 'e2e/nope.spec.ts']).out.trim()], [2, 'e2e/nope.spec.ts does not exist']);
  assert.match(hstack(root, ['prove', '../outside.spec.ts']).out, /is outside this repository/);
  const { root: plain } = gated();
  assert.match(hstack(plain, ['prove', 'src/a.js']).out, /no Playwright suite/);
});

// ─────────────────────────────────────── one command, under both its names

test('`check` is the command; `verify`, its first name, does the same thing', () => {
  const root = repo({ 'package.json': { name: 'app', scripts: { lint: 'node -e "process.exit(0)"' } }, 'a.js': '1\n' });
  const check = hstack(root, ['check', '--all']);
  const verify = hstack(root, ['verify', '--all']);
  assert.equal(check.code, 0);
  assert.equal(verify.code, 0);
  const rows = (out) => out.split('\n').filter((l) => /^[✓✗~–]/.test(l)).map((l) => l.replace(/\d+(\.\d+)?m?s/g, 'T'));
  assert.deepEqual(rows(check.out), rows(verify.out));
  assert.ok(rows(check.out).some((l) => l.includes('lint')));
});

// ─────────────────────────────────────── the screens, as a page

test('`hstack view` serves the journeys as a live page, from one viewer per checkout, and writes nothing into the project', async (t) => {
  const root = withPlaywright();
  t.after(() => hstack(root, ['view', '--stop']));
  // Nothing has run yet: there is still a page, which will show the first
  // journey when one does. A viewer is started for it, and left running.
  const first = hstack(root, ['view', '--json']);
  assert.equal(first.code, 0);
  const up = JSON.parse(first.out);
  assert.match(up.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/);
  assert.equal(up.started, true);
  assert.deepEqual((await (await fetch(`${up.url}data`)).json()).tests, []);

  // A journey runs: the same page has it, with nothing started or written anew.
  assert.equal(hstack(root, ['prove', 'e2e/button.spec.ts']).code, 0);
  const data = await (await fetch(`${up.url}data`)).json();
  assert.deepEqual([data.title.startsWith('hstack-'), data.tests.length, data.tests[0].steps[0].words], [true, 1, 'POST /api/items → 201']);
  assert.match(data.tests[0].title, /^the button saves/);

  // Asked again — for a journey and a step, as the pane asks: the viewer
  // that is running, at that place.
  const again = JSON.parse(hstack(root, ['view', '--json', '--test', 'a', '--step', '1']).out);
  assert.deepEqual([again.url, again.pid, again.started], [`${up.url}#a/1`, up.pid, false]);
  assert.equal(hstack(root, ['view']).out.trim(), up.url);

  // Its address is kept beside hstack's other state: not in the working tree.
  assert.equal(existsSync(join(realpathSync(root), '.git', 'hstack', 'viewer.json')), true);
  assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).stdout, '');

  // Stopped when asked; the next one is at the address the last one had.
  assert.equal(hstack(root, ['view', '--stop']).out.trim(), 'the viewer is stopped');
  await assert.rejects(fetch(`${up.url}data`, { signal: AbortSignal.timeout(1000) }));
  assert.equal(hstack(root, ['view', '--stop']).out.trim(), 'no viewer was running here');
  const next = JSON.parse(hstack(root, ['view', '--json']).out);
  assert.deepEqual([next.url, next.started, next.pid !== up.pid], [up.url, true, true]);

  // Outside a repository there are no journeys to serve.
  const nowhere = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-nowhere-')));
  assert.deepEqual([hstack(nowhere, ['view']).code, hstack(nowhere, ['view']).out.trim()], [1, 'not a git repository: hstack keeps no journeys here']);
});

test('`hstack view --open` hands the page\'s address to the system\'s opener', { skip: process.platform === 'win32' }, async (t) => {
  const root = withPlaywright();
  t.after(() => hstack(root, ['view', '--stop']));
  assert.equal(hstack(root, ['prove', 'e2e/button.spec.ts']).code, 0);
  // A stand-in for `open` and `xdg-open` first on PATH: what was asked to be
  // opened is written down, and no browser is started by a test.
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-open-')));
  const asked = join(bin, 'asked');
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s' "$1" > "${asked}"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const r = spawnSync(process.execPath, [BIN, 'view', '--open', '--test', 'a', '--step', '1'], { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.status, 0);
  assert.match(r.stdout.trim(), /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/#a\/1$/);
  // The opener is started and not waited for: give it a moment to write.
  for (let i = 0; i < 50 && !existsSync(asked); i += 1) await new Promise((done) => setTimeout(done, 40));
  assert.equal(readFileSync(asked, 'utf8'), r.stdout.trim());
});

// ─────────────────────────────────────── a copy, before a file is changed

test('`hstack keep` copies a file as it stands, outside the file\'s own folder, and keeps the last twenty', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-home-')));
  write(home, { '.claude/CLAUDE.md': 'Lead with the answer.\n' });
  const file = join(home, '.claude/CLAUDE.md');
  const run = () => spawnSync(process.execPath, [BIN, 'keep', file], { cwd: home, encoding: 'utf8', env: { ...process.env, HOME: home, HSTACK_BACKUPS: '', HSTACK_HOME: '' } });
  const first = run();
  assert.equal(first.status, 0);
  const copy = first.stdout.trim();
  // Under the person's Claude folder, named for the file and the moment.
  assert.ok(copy.startsWith(join(home, '.claude', 'hstack', 'backups') + '/'), copy);
  assert.match(copy, /CLAUDE\.md\.\d{4}-\d{2}-\d{2}T/);
  assert.equal(readFileSync(copy, 'utf8'), 'Lead with the answer.\n');
  // The file is emptied — as one was. The copy still says what it said.
  writeFileSync(file, '');
  assert.equal(readFileSync(copy, 'utf8'), 'Lead with the answer.\n');

  // No more than twenty of one file pile up.
  for (let i = 0; i < 24; i += 1) { writeFileSync(file, `version ${i}\n`); assert.equal(run().status, 0); }
  const kept = spawnSync('ls', [join(home, '.claude', 'hstack', 'backups')], { encoding: 'utf8' }).stdout.trim().split('\n');
  assert.equal(kept.length, 20);

  // A file that is not there is said to be not there.
  const none = spawnSync(process.execPath, [BIN, 'keep', join(home, 'gone.md')], { cwd: home, encoding: 'utf8', env: { ...process.env, HOME: home, HSTACK_BACKUPS: '' } });
  assert.deepEqual([none.status, none.stdout.trim()], [1, 'there is no such file to keep a copy of']);
});

// ─────────────────────────────────────── off until asked for

test('in a session that never asked for hstack, the hooks Claude Code runs by themselves do nothing', () => {
  const { root } = gated();
  const quiet = (session) => ({ session_id: session, cwd: root, hook_event_name: 'Stop', stop_hook_active: false });
  // A prompt, an edit that breaks the check, and the end of the turn: in a
  // session where hstack is on, that is sent back. Here nothing is recorded
  // at the prompt, nothing runs at the stop, and nothing is said.
  assert.equal(hstack(root, ['snapshot'], quiet('never-asked')).out, '');
  assert.equal(existsSync(join(root, '.git', 'hstack', 'turn.never-asked.json')), false);
  write(root, { 'src/a.js': '// BAD\n' });
  const stop = hstack(root, ['gate'], quiet('never-asked'));
  assert.deepEqual([stop.code, stop.out], [0, '']);
  // Nor does it vouch for its own commands there: the person is asked, as for any other.
  assert.equal(hstack(root, ['allow'], { tool_name: 'Bash', tool_input: { command: 'hstack check' }, cwd: root, session_id: 'never-asked' }).out, '');
  assert.equal(hstack(root, ['session-start'], quiet('never-asked')).out, '');

  // `/hstack` in that session switches it on, from the next prompt.
  assert.equal(hstack(root, ['on', '--session', 'never-asked']).code, 0);
  write(root, { 'src/a.js': '// fine again\n' });
  hstack(root, ['snapshot'], quiet('never-asked'));
  assert.equal(existsSync(join(root, '.git', 'hstack', 'turn.never-asked.json')), true);
  write(root, { 'src/a.js': '// BAD\n' });
  assert.match(hstack(root, ['gate'], quiet('never-asked')).out, /"decision":"block"/);
  assert.match(hstack(root, ['allow'], { tool_name: 'Bash', tool_input: { command: 'hstack check' }, cwd: root, session_id: 'never-asked' }).out, /"permissionDecision":"allow"/);

  // And off again, for that session and no other.
  assert.equal(hstack(root, ['off', '--session', 'never-asked']).code, 0);
  assert.equal(hstack(root, ['gate'], quiet('never-asked')).out, '');
  assert.match(hstack(root, ['allow'], { tool_name: 'Bash', tool_input: { command: 'hstack check' }, cwd: root, session_id: 's1' }).out, /"permissionDecision":"allow"/);
});
