import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { detect, isDoc, select, splitCommand } from '../lib/detect.mjs';
import { write } from './helpers.mjs';

function project(files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hstack-detect-')));
  write(root, files);
  return root;
}

const everything = () => true;
// The built-in floor is offered everywhere; its own tests are at the bottom.
const names = (list) => list.filter((c) => !c.floor).map((c) => c.name);
const derived = (root, opts = { has: everything }) => {
  const r = detect(root, opts);
  return { ...r, checks: r.checks.filter((c) => !c.floor) };
};
const pkg = (extra = {}) => ({ name: 'app', ...extra });

test('a package with the usual scripts yields them, cheapest first', () => {
  const root = project({
    'package.json': pkg({ scripts: { test: 'vitest run', lint: 'eslint .', typecheck: 'tsc --noEmit', build: 'next build', dev: 'next dev' } }),
  });
  const { checks } = derived(root);
  assert.deepEqual(names(checks), ['lint', 'typecheck', 'test']);
  assert.deepEqual(checks[0].argv, ['npm', 'run', 'lint']);
  assert.equal(checks[0].source, 'package.json scripts.lint');
  assert.ok(!names(checks).includes('build'), 'build is never derived');
});

test("npm's placeholder test script is not a test", () => {
  const root = project({ 'package.json': pkg({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
  assert.deepEqual(derived(root).checks, []);
});

test('a watch-mode test script is named as unusable rather than run', () => {
  const root = project({ 'package.json': pkg({ scripts: { test: 'jest --watch' } }) });
  const { checks, unavailable } = derived(root);
  assert.deepEqual(checks, []);
  assert.match(unavailable[0].why, /watch mode/);
});

test('the lockfile decides the package manager', () => {
  const root = project({ 'package.json': pkg({ scripts: { lint: 'eslint .' } }), 'pnpm-lock.yaml': '' });
  assert.deepEqual(derived(root).checks[0].argv, ['pnpm', 'run', 'lint']);
});

test('dependencies that were never installed make a check unavailable, with the fix', () => {
  const root = project({ 'package.json': pkg({ scripts: { lint: 'eslint .' }, devDependencies: { eslint: '^9' } }), 'yarn.lock': '' });
  const { checks, unavailable } = derived(root);
  assert.deepEqual(checks, []);
  assert.match(unavailable[0].why, /run `yarn install`/);
});

test('a missing package manager is reported, not attempted', () => {
  const root = project({ 'package.json': pkg({ scripts: { lint: 'eslint .' } }), 'pnpm-lock.yaml': '' });
  const { checks, unavailable } = derived(root, { has: (bin) => bin !== 'pnpm' });
  assert.deepEqual(checks, []);
  assert.equal(unavailable[0].why, 'pnpm is not installed');
});

test('root scripts in a workspace monorepo stand for the workspaces', () => {
  const root = project({
    'package.json': pkg({ workspaces: ['apps/*', 'packages/*'], scripts: { lint: 'turbo run lint', typecheck: 'turbo run typecheck' } }),
    'apps/web/package.json': { name: 'web', scripts: { lint: 'eslint .', typecheck: 'tsc', test: 'vitest run' } },
    'packages/core/package.json': { name: 'core', scripts: { test: 'vitest run' } },
  });
  const { checks } = derived(root);
  assert.deepEqual(names(checks), ['lint', 'typecheck', 'test:core', 'test:web']);
});

test("a workspace's checks also cover the workspaces it depends on", () => {
  const root = project({
    'package.json': pkg({ workspaces: ['apps/*', 'packages/*'] }),
    'apps/web/package.json': { name: 'web', scripts: { test: 'vitest run' }, dependencies: { '@x/react': '*' } },
    'packages/react/package.json': { name: '@x/react', scripts: { test: 'vitest run' }, dependencies: { '@x/core': '*' } },
    'packages/core/package.json': { name: '@x/core', scripts: { test: 'vitest run' } },
    'node_modules/.keep': '',
  });
  const { checks } = derived(root);
  const web = checks.find((c) => c.name === 'test:web');
  assert.deepEqual(web.scope.sort(), ['apps/web', 'packages/core', 'packages/react'], 'transitively');
  const hit = (file) => names(select(checks, [file]).selected);
  assert.deepEqual(hit('packages/core/src/x.ts'), ['test:core', 'test:react', 'test:web']);
  assert.deepEqual(hit('apps/web/page.tsx'), ['test:web']);
});

test('pnpm workspaces are read from pnpm-workspace.yaml', () => {
  const root = project({
    'package.json': pkg(),
    'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - \"tools/cli\"\n",
    'apps/api/package.json': { name: 'api', scripts: { lint: 'eslint .' } },
    'tools/cli/package.json': { name: 'cli', scripts: { lint: 'eslint .' } },
  });
  assert.deepEqual(names(derived(root).checks), ['lint:api', 'lint:cli']);
});

test('two packages sharing a folder name stay distinguishable', () => {
  const root = project({
    'package.json': pkg({ workspaces: ['apps/*', 'packages/*'] }),
    'apps/web/package.json': { name: 'a', scripts: { lint: 'x' } },
    'packages/web/package.json': { name: 'b', scripts: { lint: 'x' } },
  });
  assert.deepEqual(names(derived(root).checks), ['lint:apps-web', 'lint:packages-web']);
});

test('TypeScript without a typecheck script gets tsc --noEmit, when unambiguous', () => {
  const root = project({ 'package.json': pkg(), 'tsconfig.json': '{ "compilerOptions": {} }', 'node_modules/.bin/tsc': '' });
  const { checks } = derived(root);
  assert.deepEqual(names(checks), ['typecheck']);
  assert.deepEqual(checks[0].argv.slice(1), ['--noEmit', '-p', 'tsconfig.json']);
  assert.ok(checks[0].argv[0].endsWith('node_modules/.bin/tsc'));

  const refs = project({ 'package.json': pkg(), 'tsconfig.json': '{ "files": [], "references": [{ "path": "./a" }] }', 'node_modules/.bin/tsc': '' });
  assert.deepEqual(derived(refs).checks, [], 'project references are not guessed at');
});

test('a Go module beside a Node root: each is scoped to its own files', () => {
  const root = project({
    'package.json': pkg({ scripts: { lint: 'eslint .' } }),
    'server/go.mod': 'module example.com/server\n',
  });
  const { checks } = derived(root);
  assert.deepEqual(names(checks), ['go-vet', 'lint', 'go-build', 'go-test']);
  assert.equal(checks.find((c) => c.name === 'go-test').cwd, 'server');
  const hit = (file) => names(select(checks, [file]).selected);
  assert.deepEqual(hit('server/main.go'), ['go-vet', 'go-build', 'go-test'], 'a Go change does not lint the web app');
  assert.deepEqual(hit('src/index.ts'), ['lint'], 'and a web change does not build the server');
});

test('several Go modules are told apart by name', () => {
  const root = project({ 'a/go.mod': 'module a\n', 'b/go.mod': 'module b\n' });
  assert.deepEqual(names(derived(root).checks),
    ['go-vet:a', 'go-vet:b', 'go-build:a', 'go-build:b', 'go-test:a', 'go-test:b']);
});

test('a toolchain that is not installed is reported, not run', () => {
  const root = project({ 'go.mod': 'module a\n', 'Cargo.toml': '[package]\nname = "a"\n' });
  const { checks, unavailable } = derived(root, { has: () => false });
  assert.deepEqual(checks, []);
  assert.deepEqual(names(unavailable), ['go-vet', 'go-build', 'go-test', 'cargo-check', 'cargo-test']);
  assert.equal(unavailable[0].why, 'go is not installed');
});

test('Rust yields check and test', () => {
  const root = project({ 'Cargo.toml': '[package]\nname = "a"\n', 'crates/x/Cargo.toml': '[package]\nname = "x"\n' });
  assert.deepEqual(names(derived(root).checks), ['cargo-check', 'cargo-test'], 'the workspace root only');
});

test('Python: configured linters, and pytest when there are tests', () => {
  const root = project({
    'pyproject.toml': '[project]\nname = "a"\n\n[tool.ruff]\nline-length = 100\n\n[tool.mypy]\nstrict = true\n',
    'tests/test_thing.py': 'def test_x():\n    assert True\n',
  });
  const { checks } = derived(root);
  assert.deepEqual(names(checks), ['ruff', 'mypy', 'pytest']);
  assert.deepEqual(checks.find((c) => c.name === 'ruff').argv, ['ruff', 'check', '.']);
});

test("Python: the project's own virtualenv wins over a global tool", () => {
  const root = project({ 'pyproject.toml': '[tool.ruff]\n', '.venv/bin/ruff': '' });
  assert.equal(derived(root).checks[0].argv[0], join(root, '.venv/bin/ruff'));
});

test('Python: no pytest falls back to unittest only for unittest suites', () => {
  const noPytest = (bin) => bin !== 'pytest';
  const real = project({ 'setup.py': '', 'tests/test_a.py': 'import unittest\n\nclass T(unittest.TestCase):\n    pass\n' });
  assert.deepEqual(names(derived(real, { has: noPytest }).checks), ['unittest']);

  // unittest discovery over pytest-style functions collects nothing and exits
  // 0. That must surface as "cannot run", never as a pass.
  const functions = project({ 'setup.py': '', 'tests/test_a.py': 'def test_x():\n    assert 1\n' });
  const { checks, unavailable } = derived(functions, { has: noPytest });
  assert.deepEqual(checks, []);
  assert.equal(unavailable[0].why, 'pytest is not installed');
});

test('a Makefile fills in only what nothing else provided', () => {
  const only = project({ Makefile: 'lint:\n\tgolangci-lint run\n\ntest:\n\tgo test ./...\n' });
  assert.deepEqual(names(derived(only).checks), ['make-lint', 'make-test']);

  const both = project({ Makefile: 'test:\n\tnpm test\n', 'package.json': pkg({ scripts: { test: 'vitest run' } }) });
  assert.deepEqual(names(derived(both).checks), ['test'], 'the same suite is not run twice');
});

test('.hstack.json adds, replaces by name, and skips', () => {
  const root = project({
    'package.json': pkg({ scripts: { lint: 'eslint .', test: 'vitest run' } }),
    '.hstack.json': {
      checks: [
        { name: 'i18n', run: 'node scripts/check-i18n.mjs --strict', paths: ['locales/'] },
        { name: 'lint', run: ['npx', 'eslint', '--max-warnings', '0', '.'] },
      ],
      skip: ['test'],
    },
  });
  const { checks, unavailable } = derived(root);
  assert.deepEqual(names(checks), ['i18n', 'lint']);
  assert.deepEqual(checks[0].argv, ['node', 'scripts/check-i18n.mjs', '--strict']);
  assert.deepEqual(checks[0].scope, ['locales']);
  assert.deepEqual(checks[1].argv, ['npx', 'eslint', '--max-warnings', '0', '.'], 'the config wins over the derived one');
  assert.deepEqual(unavailable, [{ name: 'test', kind: 'test', source: 'package.json scripts.test', why: 'skipped in .hstack.json' }]);
});

test('.hstack.json: shell syntax needs to be asked for', () => {
  const root = project({
    '.hstack.json': { checks: [
      { name: 'piped', run: 'cat a | grep b' },
      { name: 'asked', run: 'cat a | grep b', shell: true },
    ] },
  });
  const { checks, notes } = derived(root);
  assert.deepEqual(names(checks), ['asked']);
  assert.deepEqual(checks[0].argv, ['sh', '-c', 'cat a | grep b']);
  assert.match(notes[0], /"piped" uses shell syntax/);
});

test('.hstack.json: replace drops everything derived; broken JSON is ignored aloud', () => {
  const root = project({
    'package.json': pkg({ scripts: { lint: 'eslint .' } }),
    '.hstack.json': { replace: true, checks: [{ name: 'only', run: 'true' }] },
  });
  assert.deepEqual(names(derived(root).checks), ['only']);

  const broken = project({ 'package.json': pkg({ scripts: { lint: 'eslint .' } }), '.hstack.json': '{ not json' });
  const r = derived(broken);
  assert.deepEqual(names(r.checks), ['lint']);
  assert.match(r.notes[0], /not valid JSON/);
});

test('what CI runs and this does not is said, never run', () => {
  const root = project({
    'package.json': pkg({ scripts: { lint: 'eslint .', 'test:e2e': 'playwright test', build: 'next build' } }),
    '.github/workflows/ci.yml': 'jobs:\n  a:\n    steps:\n      - run: npm ci\n      - run: npm run lint\n      - run: npm run build\n      - run: npm run test:e2e\n',
  });
  const { checks, notes } = derived(root);
  assert.deepEqual(names(checks), ['lint']);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /CI runs `test:e2e` \(ci\.yml\)/);
});

test('an empty directory has no checks and says nothing', () => {
  const r = derived(project({ 'README.md': '# hi' }));
  assert.deepEqual([r.checks, r.unavailable, r.notes], [[], [], []]);
});

test('select: documentation alone runs nothing', () => {
  const checks = [{ name: 'lint', scope: ['.'], except: [] }];
  assert.deepEqual(select(checks, ['README.md', 'docs/guide/setup.png', 'CHANGELOG']), { selected: [], reason: 'only documentation changed' });
  assert.deepEqual(select(checks, []), { selected: [], reason: 'nothing has changed' });
  assert.deepEqual(names(select(checks, ['README.md', 'src/a.ts']).selected), ['lint']);
});

test('select: --all and --only override the scope', () => {
  const checks = [{ name: 'a', scope: ['x'], except: [] }, { name: 'b', scope: ['y'], except: [] }];
  assert.deepEqual(names(select(checks, [], { all: true }).selected), ['a', 'b']);
  assert.deepEqual(names(select(checks, [], { only: ['b'] }).selected), ['b']);
  assert.equal(select(checks, ['z/file.ts']).reason, 'no check covers the files that changed');
});

test('select: a path is only inside a scope at a directory boundary', () => {
  const checks = [{ name: 'a', scope: ['apps/web'], except: [] }];
  assert.deepEqual(select(checks, ['apps/website/x.ts']).selected, []);
  assert.deepEqual(names(select(checks, ['apps/web/x.ts']).selected), ['a']);
});

test('isDoc', () => {
  for (const p of ['README.md', 'docs/guide.mdx', 'LICENSE', 'LICENSE.txt', 'a/CHANGELOG', 'docs/setup.png']) assert.ok(isDoc(p), p);
  // Code that happens to live under docs/, and .txt files that are really
  // manifests, are checked like any other code.
  for (const p of ['docs/conf.py', 'requirements.txt', 'CMakeLists.txt', 'src/docs.ts', 'package.json', 'main.go', 'icon.svg']) assert.ok(!isDoc(p), p);
});

test('splitCommand', () => {
  assert.deepEqual(splitCommand('node "a b.js" --x=\'1 2\' ""').argv, ['node', 'a b.js', '--x=1 2', '']);
  assert.equal(splitCommand('a && b').shell, true);
  assert.equal(splitCommand('echo "a && b"').shell, false, 'operators inside quotes are text');
  assert.equal(splitCommand('echo "oops').unterminated, true);
});

test('nested Go modules: the outer one does not claim the inner one\'s files', () => {
  const root = project({ 'server/go.mod': 'module s\n', 'server/lambda/go.mod': 'module l\n' });
  const { checks } = derived(root);
  const hit = (file) => names(select(checks, [file]).selected);
  assert.deepEqual(hit('server/lambda/main.go'), ['go-vet:lambda', 'go-build:lambda', 'go-test:lambda']);
  assert.deepEqual(hit('server/main.go'), ['go-vet:server', 'go-build:server', 'go-test:server']);
});

test('a configured test runner with no test script is still found', () => {
  const root = project({
    'package.json': pkg({ scripts: { lint: 'eslint .' } }),
    'vitest.config.ts': 'export default {}',
    'node_modules/.bin/vitest': '',
  });
  const test_ = derived(root).checks.find((c) => c.name === 'test');
  assert.ok(test_.argv[0].endsWith('node_modules/.bin/vitest'));
  assert.deepEqual(test_.argv.slice(1), ['run']);
  assert.match(test_.source, /vitest\.config\.ts \(no test script/);

  const noBinary = project({ 'package.json': pkg(), 'jest.config.js': '' });
  assert.deepEqual(derived(noBinary).checks, [], 'not without a local binary to run');
});

test('the syntax floor takes only files nothing else covers', () => {
  const bare = project({ 'server.js': 'x', 'scripts/run.sh': 'x', 'notes.md': 'x' });
  const r = detect(bare, { has: everything });
  const picked = select(r.checks, ['server.js', 'scripts/run.sh', 'notes.md', 'data/a.csv']).selected;
  assert.equal(picked.length, 1);
  assert.equal(picked[0].builtin, 'syntax');
  assert.deepEqual(picked[0].files, ['server.js', 'scripts/run.sh'], 'parseable code only');

  const linted = project({ 'package.json': pkg({ scripts: { lint: 'eslint .' } }), 'server.js': 'x' });
  const l = detect(linted, { has: everything });
  assert.deepEqual(select(l.checks, ['server.js']).selected.map((c) => c.name), ['lint'], 'a real check owns the file');

  const mixed = project({ 'package.json': pkg({ workspaces: ['web'] }), 'web/package.json': { name: 'w', scripts: { lint: 'x' } }, 'tools/x.py': '' });
  const m = detect(mixed, { has: everything });
  const both = select(m.checks, ['web/a.js', 'tools/x.py']).selected;
  assert.deepEqual(both.map((c) => c.name), ['syntax', 'lint:web']);
  assert.deepEqual(both[0].files, ['tools/x.py']);
});

test('the syntax floor can be switched off, and has nothing to do under --all', () => {
  const off = project({ 'server.js': 'x', '.hstack.json': { skip: ['syntax'] } });
  assert.deepEqual(detect(off, { has: everything }).checks, []);
  const bare = project({ 'server.js': 'x' });
  assert.deepEqual(select(detect(bare, { has: everything }).checks, [], { all: true }).selected, []);
});

// ───────────────────────────────────────────────────────── Playwright

test('a Playwright suite is found, and waits to be asked for', () => {
  const root = project({
    'package.json': pkg({ scripts: { lint: 'eslint .' } }),
    'playwright.config.ts': 'export default {}',
    'node_modules/.bin/playwright': '',
  });
  const { checks } = derived(root);
  const e2e = checks.find((c) => c.name === 'e2e');
  assert.deepEqual([e2e.kind, e2e.demand, e2e.argv.slice(1)], ['e2e', true, ['test', '--workers=1']]);
  assert.equal(e2e.source, 'playwright.config.ts');
  const picked = (opts) => names(select(checks, ['src/a.ts'], opts).selected);
  assert.deepEqual(picked({}), ['lint'], 'an ordinary run does not start a browser');
  assert.deepEqual(picked({ all: true }), ['lint', 'e2e']);
  assert.deepEqual(picked({ kind: 'e2e' }), ['e2e']);
  assert.deepEqual(picked({ only: ['e2e'] }), ['e2e']);
});

test('Playwright configured but not installed is said, not attempted', () => {
  const root = project({ 'package.json': pkg(), 'playwright.config.js': '' });
  const { checks, unavailable } = derived(root);
  assert.deepEqual(checks, []);
  assert.deepEqual([unavailable[0].name, unavailable[0].why], ['e2e', 'Playwright is configured but not installed here']);
});

test('runAtGate promotes a suite; a configured Playwright command is a journey too', () => {
  const root = project({
    'package.json': pkg(),
    'apps/web/package.json': { name: 'web' },
    'playwright.config.ts': '',
    'node_modules/.bin/playwright': '',
    '.hstack.json': { runAtGate: ['e2e'], checks: [{ name: 'journeys', run: 'npx playwright test features/ --workers=1', cwd: 'apps/web' }] },
  });
  const { checks } = derived(root);
  assert.equal(checks.find((c) => c.name === 'e2e').demand, undefined, 'named in runAtGate, so it runs with the rest');
  const journeys = checks.find((c) => c.name === 'journeys');
  assert.deepEqual([journeys.kind, journeys.demand], ['e2e', undefined], 'asked for by name: it is a journey, and it is not on demand');
  assert.deepEqual(names(select(checks, ['apps/web/x.ts']).selected), ['e2e', 'journeys']);
});

test('asking for a kind the project does not have says so', () => {
  const r = select(detect(project({ 'package.json': pkg({ scripts: { lint: 'x' } }) }), { has: everything }).checks, [], { kind: 'e2e' });
  assert.deepEqual([r.selected, r.reason], [[], 'this project has no e2e checks']);
});

test('a manifest that does not parse is reported', () => {
  const r = detect(project({ 'package.json': '{ "name": "x", ' }), { has: everything });
  assert.match(r.notes[0], /package\.json is not valid JSON/);
});

test('a check that names its paths runs for them even when they are documentation', () => {
  const root = project({
    'package.json': pkg({ scripts: { lint: 'eslint .' } }),
    '.hstack.json': { checks: [{ name: 'validate', run: 'claude plugin validate .', paths: ['skills'] }] },
  });
  const { checks } = derived(root);
  const hit = (...files) => names(select(checks, files).selected);
  assert.deepEqual(hit('skills/verify/SKILL.md'), ['validate'], 'named paths are meant');
  assert.deepEqual(hit('README.md'), [], 'a README still runs nothing');
  assert.deepEqual(hit('docs/guide.md', 'src/a.ts'), ['lint'], 'and derived checks still ignore prose');
});
