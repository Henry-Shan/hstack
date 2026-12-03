import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { repo, write } from './helpers.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hstack');

function hstack(cwd, args, input) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', input: input === undefined ? '' : JSON.stringify(input) });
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
    const child = spawn(process.execPath, [BIN, ...args], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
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
  const r = spawnSync(process.execPath, [BIN, 'session-start'], {
    cwd: dir, encoding: 'utf8', input: '{}',
    env: { ...process.env, CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: dataDir, PW_TEST_REPORTER: '' },
  });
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

test('project names the instruction files in force: the person\'s own, and each one above', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-home-')));
  write(home, { '.claude/CLAUDE.md': 'mine', 'AGENTS.md': 'above', 'work/app/CLAUDE.md': 'project', 'work/app/src/x.js': '1' });
  const r = spawnSync(process.execPath, [BIN, 'project'], { cwd: join(home, 'work/app'), encoding: 'utf8', env: { ...process.env, HOME: home } });
  const labels = JSON.parse(r.stdout).instructions.map((i) => i.label);
  assert.deepEqual(labels, ['~/.claude/CLAUDE.md', '~/AGENTS.md', 'CLAUDE.md']);
});
