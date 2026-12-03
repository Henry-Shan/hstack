import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { problemsOf, runChecks, signatureOf, tailOf } from '../lib/run.mjs';
import { write } from './helpers.mjs';

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), 'hstack-run-')));
const node = (code) => [process.execPath, '-e', code];

test('a passing check passes and keeps no output', async () => {
  const [r] = await runChecks([{ name: 'ok', argv: node('console.log("noise")') }], { root: dir() });
  assert.equal(r.state, 'passed');
  assert.deepEqual(r.tail, []);
});

test('a failing check carries the end of its output, stderr included', async () => {
  const [r] = await runChecks([{ name: 'bad', argv: node('console.log("one"); console.error("src/a.ts(3,1): error TS2322"); process.exit(2)') }], { root: dir() });
  assert.equal(r.state, 'failed');
  assert.deepEqual(r.tail, ['one', 'src/a.ts(3,1): error TS2322']);
  assert.deepEqual(r.problems, ['src/a.ts(3,1): error TS2322'], 'and the short form: just the line that says what is wrong');
});

test('a command that does not exist fails with the reason, not a crash', async () => {
  const [r] = await runChecks([{ name: 'gone', argv: ['hstack-no-such-binary-xyz'] }], { root: dir() });
  assert.equal(r.state, 'failed');
  assert.match(r.tail[0], /was not found on PATH/);
});

test('a check runs in its own directory', async () => {
  const root = dir();
  write(root, { 'sub/marker.txt': 'x' });
  const [r] = await runChecks([{ name: 'cwd', cwd: 'sub', argv: node('require("fs").accessSync("marker.txt")') }], { root });
  assert.equal(r.state, 'passed');
});

test('CI=1 is set, so runners do not sit in watch mode', async () => {
  const [r] = await runChecks([{ name: 'env', argv: node('process.exit(process.env.CI === "1" ? 0 : 1)') }], { root: dir() });
  assert.equal(r.state, 'passed');
});

test('a hung check is stopped, along with what it spawned', async () => {
  const root = dir();
  // The child writes its own pid then sleeps; the parent sleeps too. Killing
  // only the parent would leave the grandchild running.
  const grandchild = `require("fs").writeFileSync("pid", String(process.pid)); setTimeout(() => {}, 60000)`;
  const parent = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit" }); setTimeout(() => {}, 60000)`;
  const started = Date.now();
  const [r] = await runChecks([{ name: 'hang', argv: node(parent), timeoutMs: 600 }], { root });
  assert.equal(r.state, 'failed');
  assert.match(r.tail.at(-1), /timed out after 1s and was stopped/);
  assert.ok(Date.now() - started < 5000, 'did not wait for the sleep');
  const pid = Number(spawnSync('cat', [join(root, 'pid')], { encoding: 'utf8' }).stdout);
  await new Promise((done) => setTimeout(done, 300));
  assert.throws(() => process.kill(pid, 0), 'the grandchild is gone too');
});

test('checks run concurrently, and results keep the order given', async () => {
  const slow = node('setTimeout(() => {}, 400)');
  const events = [];
  const started = Date.now();
  const results = await runChecks(
    [{ name: 'a', argv: slow }, { name: 'b', argv: slow }, { name: 'c', argv: node('process.exit(1)') }],
    { root: dir(), concurrency: 3, onEvent: (e) => events.push(`${e.t}:${e.name}`) },
  );
  assert.ok(Date.now() - started < 1100, 'three 400ms checks did not take 1200ms');
  assert.deepEqual(results.map((r) => [r.name, r.state]), [['a', 'passed'], ['b', 'passed'], ['c', 'failed']]);
  assert.deepEqual(events.slice(0, 3), ['start:a', 'start:b', 'start:c']);
  assert.equal(events.filter((e) => e.startsWith('end:')).length, 3);
});

test('tailOf drops npm chatter and colour, and keeps the last forty lines', () => {
  const out = ['\x1b[31msrc/x.ts(1,1): error TS1\x1b[0m', '', 'npm error code 2', 'npm error A complete log of this run can be found in: /x', 'npm ERR! old style'].join('\n');
  assert.deepEqual(tailOf(out), ['src/x.ts(1,1): error TS1']);
  // Long output keeps both ends: a compiler's first error and a crash's one
  // real line are at the top, a test runner's summary at the bottom.
  const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
  const kept = tailOf(long);
  assert.deepEqual([kept.length, kept[0], kept[7], kept[8], kept[9], kept.at(-1)], [40, 'line 0', 'line 7', '… 61 lines …', 'line 69', 'line 99']);
});

test('the syntax floor catches a broken script in each language, and leaves nothing behind', async () => {
  const root = dir();
  write(root, {
    'good.js': 'const a = 1;\n', 'bad.js': 'function (\n',
    'good.py': 'x = 1\n', 'bad.py': 'def f(:\n  pass\n',
    'good.sh': 'echo hi\n', 'bad.sh': 'if true; then\n',
    'component.js': "import React from 'react';\nexport const A = () => <div />;\n",
  });
  const check = (files) => ({ name: 'syntax', builtin: 'syntax', files });
  const [good] = await runChecks([check(['good.js', 'good.py', 'good.sh', 'component.js'])], { root });
  assert.equal(good.state, 'passed', 'JSX in a .js file is skipped, not failed');

  for (const [file, pattern] of [['bad.js', /SyntaxError/], ['bad.py', /bad\.py:1: SyntaxError/], ['bad.sh', /syntax error/]]) {
    const [r] = await runChecks([check([file])], { root });
    assert.equal(r.state, 'failed', file);
    assert.match(r.tail.join('\n'), pattern, file);
  }
  assert.ok(!existsSync(join(root, '__pycache__')), 'no bytecode written into the tree');
});

test('problemsOf: the key survives what varies between runs of one failure', () => {
  const a = problemsOf('/repo/src/a.ts(12,5): error TS2322: Type mismatch\n Duration  23.22s\n', '/repo');
  const b = problemsOf('/other/src/a.ts(40,9): error TS2322: Type mismatch\n Duration  9.01s\n', '/other');
  assert.equal(a.length, 1, 'the timing line is not a problem');
  assert.equal(a[0].key, b[0].key, 'line numbers and the checkout path do not make it a different error');
  assert.equal(a[0].text, '/repo/src/a.ts(12,5): error TS2322: Type mismatch', 'the text shown is untouched');
  assert.notEqual(a[0].key, problemsOf('/repo/src/b.ts(12,5): error TS2322: Type mismatch', '/repo')[0].key, 'another file is another problem');
});

test("problemsOf: a task runner's prefixed npm chatter is dropped; shapeless output is kept whole", () => {
  const turbo = problemsOf('web:typecheck: lib/x.ts(1,14): error TS2322: nope\nweb:typecheck: npm error code 2\nweb:typecheck: npm error command failed\n');
  assert.deepEqual(turbo.map((p) => p.text), ['web:typecheck: lib/x.ts(1,14): error TS2322: nope']);
  const banner = tailOf('web:typecheck:\nweb:typecheck: > web@1.0.0 typecheck\n> app@0.1.0 lint\nweb:typecheck: lib/x.ts(1,14): error TS1\n>  12 | code frame\n');
  assert.deepEqual(banner, ['web:typecheck: lib/x.ts(1,14): error TS1', '>  12 | code frame'], 'banners and bare prefixes go; a code frame stays');
  assert.deepEqual(problemsOf('something went sideways\nno idea what\n').map((p) => p.text), ['something went sideways', 'no idea what']);
});

test('against a baseline: nothing new is known, and a second identical problem is still new', async () => {
  const twice = node('console.error("x.js(1,1): error E"); console.error("x.js(9,9): error E"); process.exit(1)');
  const key = problemsOf('x.js(1,1): error E')[0].key;

  const [same] = await runChecks([{ name: 'c', argv: twice }], { root: dir(), baseline: { c: { [key]: 2 } } });
  assert.deepEqual([same.state, same.old, same.tail], ['known', 2, []]);

  const [more] = await runChecks([{ name: 'c', argv: twice }], { root: dir(), baseline: { c: { [key]: 1 } } });
  assert.deepEqual([more.state, more.old, more.tail], ['failed', 1, ['x.js(9,9): error E']]);

  const [unknown] = await runChecks([{ name: 'c', argv: twice }], { root: dir(), baseline: { other: {} } });
  assert.equal(unknown.state, 'failed', 'no record for this check: everything counts');
  assert.deepEqual(signatureOf(problemsOf('a.js(1,1): error E\na.js(2,2): error E')), { 'a.js(#,#): error E': 2 });
});

// ───────────────────────────────────────────────────────── summaries, journeys

test('summaryOf finds the line that says how a run went', async () => {
  const { summaryOf } = await import('../lib/run.mjs');
  assert.equal(summaryOf(' Test Files  1 failed | 156 passed (157)\n      Tests  3 failed | 1324 passed (1327)\n   Duration  23.22s (tests 40.65s)\n'), 'Tests 3 failed | 1324 passed (1327)');
  assert.equal(summaryOf('client:lint: ✖ 223 problems (42 errors, 181 warnings)\n Tasks:    2 successful, 4 total\n'), '✖ 223 problems (42 errors, 181 warnings)');
  assert.equal(summaryOf('...\n5 passed in 0.12s\n'), '5 passed in 0.12s');
  assert.equal(summaryOf('ok  \texample.com/svc\t0.289s\n'), 'ok example.com/svc 0.289s');
  assert.equal(summaryOf('ℹ tests 117\nℹ suites 0\nℹ pass 115\nℹ fail 2\nℹ duration_ms 13000\n'), '2 failed, 115 passed (117)');
  assert.equal(summaryOf('compiled\n'), undefined);
});

test('a passing check keeps its summary, so a tick says how much passed', async () => {
  const [r] = await runChecks([{ name: 't', argv: node('console.log("Tests  12 passed (12)")') }], { root: dir() });
  assert.deepEqual([r.state, r.summary, r.tail], ['passed', 'Tests 12 passed (12)', []]);
});

test('a journey check reports each test as it moves, and carries the folded run', async () => {
  // Stands in for Playwright: writes what the reporter would, to the journal
  // it was pointed at, then fails as a suite with a failing test does.
  const fake = `
    const fs = require('fs');
    const out = (e) => fs.appendFileSync(process.env.HSTACK_JOURNAL, JSON.stringify(e) + '\\n');
    if (!process.env.PW_TEST_REPORTER.endsWith('pw-reporter.cjs')) process.exit(9);
    out({ j: 'begin', total: 2 });
    out({ j: 'test', id: 'a', title: 'saves' });
    out({ j: 'step', id: 'a', n: 1, title: 'Click', src: "page.getByRole('button').click()", kind: 'pw:api', depth: 0 });
    out({ j: 'stepEnd', id: 'a', n: 1, ms: 3 });
    out({ j: 'testEnd', id: 'a', status: 'passed', ms: 20, screen: '/tmp/s.png' });
    setTimeout(() => {
      out({ j: 'test', id: 'b', title: 'breaks' });
      out({ j: 'testEnd', id: 'b', status: 'failed', ms: 9, error: 'Expected: 201 · Received: 500' });
      out({ j: 'end', status: 'failed', ms: 40 });
      console.log('  1 failed'); process.exit(1);
    }, 450);`;
  const events = [];
  const [r] = await runChecks([{ name: 'e2e', kind: 'e2e', argv: node(fake) }], { root: dir(), onEvent: (e) => events.push(e) });
  assert.equal(r.state, 'failed');
  assert.equal(r.summary, '1 failed, 1 passed');
  assert.deepEqual(r.journey.tests.map((t) => [t.title, t.status]), [['saves', 'passed'], ['breaks', 'failed']]);
  assert.equal(r.journey.tests[0].steps[0].title, "page.getByRole('button').click()");
  const moved = events.filter((e) => e.t === 'journey');
  assert.ok(moved.length >= 2, 'reported while it ran, not only at the end');
  assert.deepEqual(moved[0].test.title, 'saves');
  assert.equal(events.find((e) => e.t === 'end').summary, '1 failed, 1 passed');
});

test('a browser suite is not told it is in CI; every other check is', async () => {
  // CI=1 makes many Playwright configs refuse a dev server that is already up.
  const seesCI = node('process.exit(process.env.CI === undefined ? 0 : 1)');
  const [journey] = await runChecks([{ name: 'e2e', kind: 'e2e', argv: seesCI }], { root: dir() });
  assert.equal(journey.state, 'passed', 'no CI in a journey\'s environment');
  const [lint] = await runChecks([{ name: 'lint', kind: 'lint', argv: seesCI }], { root: dir() });
  assert.equal(lint.state, 'failed', 'CI=1 everywhere else');
});

test('a journey check whose reporter never loaded still gives its verdict', async () => {
  const [r] = await runChecks([{ name: 'e2e', kind: 'e2e', argv: node('console.log("3 passed (1.2s)")') }], { root: dir() });
  assert.deepEqual([r.state, r.journey, r.summary], ['passed', undefined, '3 passed (1.2s)']);
});
