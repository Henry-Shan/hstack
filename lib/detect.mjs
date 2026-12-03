// Work out what "the checks" are in a repository nobody has described to us.
//
// The rule is derive, don't configure. A project already says how it is
// linted, type-checked and tested — in package.json scripts, in go.mod, in
// Cargo.toml, in pyproject.toml — so a second description in a config file
// would be one more thing to fall out of date. `.hstack.json` exists for what
// cannot be derived, and stays optional.
//
// Two things this deliberately does not do. It does not run `build`: builds
// are slow, often need environment the laptop lacks, and a type error shows up
// in typecheck first. And it does not execute CI workflow steps: a `run:` block
// is written for a fresh runner with secrets and services, and replaying it on
// a laptop is how a "check" ends up deploying something. The workflow is read
// only to say what CI runs that this does not.

import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, delimiter, join, relative } from 'node:path';

const SKIP_DIRS = new Set([
  'node_modules', 'vendor', 'dist', 'build', 'target', 'out', 'coverage',
  'venv', '__pycache__', 'site-packages', 'Pods',
]);

/** Kinds run cheapest first, so a lint error does not wait behind a test suite. */
const ORDER = { lint: 0, vet: 0, typecheck: 1, build: 1, custom: 1, test: 2, e2e: 3 };

const SCRIPT_KINDS = [
  ['lint', ['lint']],
  ['typecheck', ['typecheck', 'type-check', 'check-types', 'tsc', 'check:types', 'types:check']],
  ['test', ['test', 'test:unit', 'test:ci']],
];

// ───────────────────────────────────────────────────────────── helpers

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function readText(path) {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
}

function isDir(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** PATH lookup without spawning anything. */
export function onPath(bin) {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    for (const ext of process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']) {
      try { accessSync(join(dir, bin + ext), constants.X_OK); return true; } catch { /* keep looking */ }
    }
  }
  return false;
}

/** Directories under root, to a depth, holding a file of one of these names. */
function dirsHolding(root, names, maxDepth) {
  const found = [];
  let visited = 0;
  const walk = (dir, depth) => {
    if ((visited += 1) > 4000) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.isFile() && names.includes(e.name))) found.push(relative(root, dir) || '.');
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      walk(join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  return found.sort();
}

/** Keep only directories that are not inside another one in the list. */
function topmost(dirs) {
  return dirs.filter((d) => !dirs.some((o) => o !== d && (o === '.' || d.startsWith(o + '/'))));
}

export const under = (path, dir) => dir === '.' || path === dir || path.startsWith(dir + '/');

function uniqueNames(items) {
  // basename first, since `lint:web` reads better than `lint:apps-web`; the
  // whole path only when two packages share a basename.
  const counts = {};
  for (const i of items) counts[basename(i.dir)] = (counts[basename(i.dir)] || 0) + 1;
  for (const i of items) i.short = counts[basename(i.dir)] > 1 ? i.dir.replace(/\//g, '-') : basename(i.dir);
}

// ─────────────────────────────────────────────────────────────── node

function packageManager(root, dir, rootPkg) {
  const declared = String(rootPkg?.packageManager || '').split('@')[0];
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(declared)) return declared;
  const locks = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['bun.lock', 'bun'], ['package-lock.json', 'npm']];
  for (const at of dir === '.' ? ['.'] : [dir, '.']) {
    for (const [file, pm] of locks) if (existsSync(join(root, at, file))) return pm;
  }
  return 'npm';
}

function workspaceDirs(root, rootPkg) {
  let patterns = [];
  if (Array.isArray(rootPkg?.workspaces)) patterns = rootPkg.workspaces;
  else if (Array.isArray(rootPkg?.workspaces?.packages)) patterns = rootPkg.workspaces.packages;
  const pnpm = readText(join(root, 'pnpm-workspace.yaml'));
  if (pnpm) {
    // The one YAML shape that file takes: a `packages:` list of quoted globs.
    const block = pnpm.split(/^packages:\s*$/m)[1] || '';
    for (const line of block.split('\n')) {
      const m = line.match(/^\s+-\s*['"]?([^'"#\n]+?)['"]?\s*$/);
      if (m) patterns.push(m[1]);
      else if (/^\S/.test(line)) break;
    }
  }
  const dirs = new Set();
  for (const raw of patterns) {
    if (typeof raw !== 'string' || raw.startsWith('!')) continue;
    const pattern = raw.replace(/^\.\//, '').replace(/\/$/, '');
    const star = pattern.indexOf('*');
    if (star < 0) {
      if (existsSync(join(root, pattern, 'package.json'))) dirs.add(pattern);
      continue;
    }
    const base = pattern.slice(0, star).replace(/\/$/, '') || '.';
    const depth = pattern.includes('**') ? 3 : 1;
    for (const d of dirsHolding(join(root, base), ['package.json'], depth)) {
      if (d === '.') continue;
      dirs.add(base === '.' ? d : `${base}/${d}`);
    }
  }
  return [...dirs].sort();
}

function scriptFor(pkg, names) {
  for (const name of names) {
    const body = pkg?.scripts?.[name];
    if (typeof body === 'string' && body.trim()) return { name, body };
  }
  return null;
}

function nodeChecks(root, has, foreignDirs) {
  const checks = [];
  const unavailable = [];
  const rootPkg = readJson(join(root, 'package.json'));
  const workspaces = rootPkg ? workspaceDirs(root, rootPkg) : [];

  // No root manifest: every package.json near the top is its own project, as
  // in a repository with `frontend/` beside a Go or Python backend.
  const loose = rootPkg ? [] : topmost(dirsHolding(root, ['package.json'], 2));

  const packages = [
    ...(rootPkg ? [{ dir: '.', pkg: rootPkg, isRoot: true }] : []),
    ...workspaces.map((dir) => ({ dir, pkg: readJson(join(root, dir, 'package.json')) || {} })),
    ...loose.map((dir) => ({ dir, pkg: readJson(join(root, dir, 'package.json')) || {}, isRoot: true })),
  ];
  if (!packages.length) return { checks, unavailable, scripts: new Set() };
  uniqueNames(packages);

  // A workspace's checks must also run when something it depends on changes:
  // editing a shared package is exactly how an app that was not touched breaks.
  const byName = new Map(packages.filter((p) => p.pkg.name).map((p) => [p.pkg.name, p]));
  const depsOf = (p, seen = new Set()) => {
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
      for (const name of Object.keys(p.pkg[field] || {})) {
        const dep = byName.get(name);
        if (dep && dep !== p && !seen.has(dep)) { seen.add(dep); depsOf(dep, seen); }
      }
    }
    return seen;
  };

  const scripts = new Set();
  const rootCovers = new Set();
  const add = (p, kind, name, argv, source) => {
    const pm = packageManager(root, p.dir, rootPkg);
    const hasDeps = Object.keys({ ...p.pkg.dependencies, ...p.pkg.devDependencies }).length > 0;
    const installed = existsSync(join(root, p.dir, 'node_modules')) || existsSync(join(root, 'node_modules'));
    const entry = { name, kind, source };
    if (argv[0] !== 'node' && !argv[0].includes('/') && !has(argv[0])) return unavailable.push({ ...entry, why: `${argv[0]} is not installed` });
    if (hasDeps && !installed) return unavailable.push({ ...entry, why: `dependencies are not installed — run \`${pm} install\`` });
    const isWholeRepo = p.dir === '.';
    checks.push({
      ...entry, argv, cwd: p.dir,
      scope: isWholeRepo ? ['.'] : [p.dir, ...[...depsOf(p)].map((d) => d.dir)],
      // A root script in a mixed repository should not fire for a change that
      // only touched the Go service or the Python tool sitting beside it.
      except: isWholeRepo ? foreignDirs.filter((d) => d !== '.' && !packages.some((q) => q.dir !== '.' && under(q.dir, d))) : [],
    });
  };

  for (const [kind, names] of SCRIPT_KINDS) {
    for (const p of packages) {
      if (!p.isRoot && rootCovers.has(kind)) continue;
      const script = scriptFor(p.pkg, names);
      if (!script) continue;
      const label = p.dir === '.' ? kind : `${kind}:${p.short}`;
      const source = `${p.dir === '.' ? '' : p.dir + '/'}package.json scripts.${script.name}`;
      if (kind === 'test' && /no test specified/.test(script.body)) continue;
      if (kind === 'test' && /--watch(?!All=false)\b/.test(script.body)) {
        unavailable.push({ name: label, kind, source, why: 'the test script runs in watch mode and would never finish' });
        continue;
      }
      scripts.add(script.name);
      add(p, kind, label, [packageManager(root, p.dir, rootPkg), 'run', script.name], source);
      if (p.dir === '.' && workspaces.length) rootCovers.add(kind);
    }
  }

  // TypeScript with no typecheck script: the single most useful check for
  // edits made by an agent, so derive it rather than go without. Only where
  // the answer is unambiguous — one tsconfig, no project references, a local
  // compiler — because a guessed invocation that checks nothing is worse than
  // an honest gap.
  for (const p of packages) {
    if (rootCovers.has('typecheck') || scriptFor(p.pkg, SCRIPT_KINDS[1][1])) continue;
    if (p.dir === '.' && workspaces.length) continue;
    const tsconfig = readText(join(root, p.dir, 'tsconfig.json'));
    if (!tsconfig || /"references"\s*:/.test(tsconfig)) continue;
    const tsc = [join(p.dir, 'node_modules/.bin/tsc'), 'node_modules/.bin/tsc'].find((b) => existsSync(join(root, b)));
    if (!tsc) continue;
    add(p, 'typecheck', p.dir === '.' ? 'typecheck' : `typecheck:${p.short}`,
      [join(root, tsc), '--noEmit', '-p', 'tsconfig.json'], `${p.dir === '.' ? '' : p.dir + '/'}tsconfig.json (no typecheck script, so tsc --noEmit)`);
  }

  // A test runner that is configured but was never given a `test` script. CI
  // in such projects calls `npx vitest run` directly, so the script list alone
  // would report no tests where there are hundreds. Same bar as tsc above: a
  // config file that names the runner, and a local binary to run it with.
  const RUNNERS = [
    ['vitest', /^vitest\.config\.[cm]?[jt]s$/, ['run']],
    ['jest', /^jest\.config\.[cm]?[jt]s(on)?$/, ['--ci']],
  ];
  for (const p of packages) {
    if (scriptFor(p.pkg, SCRIPT_KINDS[2][1])) continue;
    if (p.dir === '.' && rootCovers.has('test')) continue;
    let entries = [];
    try { entries = readdirSync(join(root, p.dir)); } catch { /* unreadable: no runner */ }
    for (const [runner, config, args] of RUNNERS) {
      const file = entries.find((f) => config.test(f)) || (runner === 'jest' && p.pkg.jest ? 'package.json "jest"' : null);
      if (!file) continue;
      const bin = [join(p.dir, `node_modules/.bin/${runner}`), `node_modules/.bin/${runner}`].find((b) => existsSync(join(root, b)));
      if (!bin) continue;
      add(p, 'test', p.dir === '.' ? 'test' : `test:${p.short}`, [join(root, bin), ...args],
        `${p.dir === '.' ? '' : p.dir + '/'}${file} (no test script, so ${runner} ${args.join(' ')})`);
      break;
    }
  }

  // Playwright. Found, named and runnable — but only when asked for
  // (`demand`): a browser suite takes minutes, usually wants a running app and
  // often credentials, and none of that belongs at the end of every turn. A
  // project that wants some of it there says which in .hstack.json.
  for (const p of packages) {
    let entries = [];
    try { entries = readdirSync(join(root, p.dir)); } catch { /* unreadable: no suite */ }
    const config = entries.find((f) => /^playwright\.config\.[cm]?[jt]s$/.test(f));
    if (!config) continue;
    const bin = [join(p.dir, 'node_modules/.bin/playwright'), 'node_modules/.bin/playwright'].find((b) => existsSync(join(root, b)));
    const name = p.dir === '.' ? 'e2e' : `e2e:${p.short}`;
    const source = `${p.dir === '.' ? '' : p.dir + '/'}${config}`;
    if (!bin) { unavailable.push({ name, kind: 'e2e', source, why: 'Playwright is configured but not installed here' }); continue; }
    // One worker. Journeys share one backend and usually one account, and run
    // side by side they throttle and trip over each other's data; a project
    // that knows its suite is safe in parallel says so with its own check.
    add(p, 'e2e', name, [join(root, bin), 'test', '--workers=1'], source);
    const made = checks[checks.length - 1];
    if (made && made.name === name) made.demand = true;
  }

  return { checks, unavailable, scripts };
}

// ───────────────────────────────────────────────────── go, rust, python

function toolchainChecks(root, has, { dirs, bin, missing, make }) {
  const checks = [];
  const unavailable = [];
  const items = dirs.map((dir) => ({ dir }));
  uniqueNames(items);
  for (const item of items) {
    const suffix = items.length > 1 ? `:${item.short === '.' ? 'root' : item.short}` : '';
    for (const c of make(item.dir)) {
      const entry = { name: c.name + suffix, kind: c.kind, source: c.source };
      if (!has(bin)) unavailable.push({ ...entry, why: missing });
      else checks.push({
        ...entry, argv: c.argv, cwd: item.dir, scope: [item.dir],
        // A module nested inside this one is its own build: `go test ./...`
        // here does not descend into it, so its files are not this check's.
        except: dirs.filter((d) => d !== item.dir && under(d, item.dir)),
      });
    }
  }
  return { checks, unavailable };
}

function pythonChecks(root, has, dirs) {
  const checks = [];
  const unavailable = [];
  const items = dirs.map((dir) => ({ dir }));
  uniqueNames(items);
  for (const item of items) {
    const at = (f) => join(root, item.dir, f);
    const suffix = items.length > 1 ? `:${item.short === '.' ? 'root' : item.short}` : '';
    const pyproject = readText(at('pyproject.toml'));
    const where = item.dir === '.' ? '' : item.dir + '/';

    // The project's own environment first: a global ruff or pytest may be a
    // different version, or see none of the project's dependencies.
    const tool = (name) => {
      for (const venv of ['.venv', 'venv']) if (existsSync(at(`${venv}/bin/${name}`))) return [at(`${venv}/bin/${name}`)];
      if (existsSync(at('uv.lock')) && has('uv')) return ['uv', 'run', name];
      if (existsSync(at('poetry.lock')) && has('poetry')) return ['poetry', 'run', name];
      return has(name) ? [name] : null;
    };
    const add = (name, kind, argv, source, why) => {
      const entry = { name: name + suffix, kind, source };
      if (!argv) unavailable.push({ ...entry, why });
      else checks.push({ ...entry, argv, cwd: item.dir, scope: [item.dir], except: [] });
    };

    if (/^\[tool\.ruff/m.test(pyproject) || existsSync(at('ruff.toml')) || existsSync(at('.ruff.toml'))) {
      const ruff = tool('ruff');
      add('ruff', 'lint', ruff && [...ruff, 'check', '.'], `${where}ruff configuration`, 'ruff is not installed');
    }
    if (/^\[tool\.mypy/m.test(pyproject) || existsSync(at('mypy.ini')) || existsSync(at('.mypy.ini'))) {
      const mypy = tool('mypy');
      add('mypy', 'typecheck', mypy && [...mypy, '.'], `${where}mypy configuration`, 'mypy is not installed');
    }

    const tests = findTests(at('.'));
    if (tests.length) {
      const pytest = tool('pytest');
      if (pytest) add('pytest', 'test', [...pytest, '-q'], `${where}${tests.length === 1 ? tests[0] : tests.length + ' test files'}`);
      else if (tests.some((f) => /^\s*(import unittest|from unittest)/m.test(readText(at(f))))) {
        // Only when the tests really are unittest's. Discovery over a
        // pytest-style suite collects nothing and exits 0 — a check that
        // passes because it ran no tests is the worst kind.
        const python = ['.venv/bin/python', 'venv/bin/python'].map(at).find(existsSync) || 'python3';
        add('unittest', 'test', has('python3') || python !== 'python3' ? [python, '-m', 'unittest', 'discover', '-q'] : null,
          `${where}unittest test files`, 'python3 is not installed');
      } else add('pytest', 'test', null, `${where}${tests.length} test files`, 'pytest is not installed');
    }
  }
  return { checks, unavailable };
}

function findTests(dir) {
  const found = [];
  const walk = (d, depth) => {
    if (depth > 4 || found.length >= 50) return;
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) walk(join(d, e.name), depth + 1);
      } else if (/^(test_.*|.*_test)\.py$/.test(e.name)) found.push(relative(dir, join(d, e.name)));
    }
  };
  walk(dir, 0);
  return found;
}

// ───────────────────────────────────────────────────────── config, CI

/** Split a command line into argv. Reports shell syntax instead of guessing. */
export function splitCommand(line) {
  const argv = [];
  let cur = '';
  let quote = null;
  let started = false;
  let shell = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null; else cur += ch;
    } else if (ch === '"' || ch === "'") { quote = ch; started = true; }
    else if (/\s/.test(ch)) { if (started || cur) argv.push(cur); cur = ''; started = false; }
    else { if ('|&;<>$`*?~'.includes(ch)) shell = true; cur += ch; }
  }
  if (started || cur) argv.push(cur);
  return { argv, shell, unterminated: quote !== null };
}

function configChecks(config) {
  const checks = [];
  const problems = [];
  for (const c of Array.isArray(config.checks) ? config.checks : []) {
    if (!c || typeof c.name !== 'string' || !c.run) { problems.push('.hstack.json: every check needs a "name" and a "run"'); continue; }
    let argv;
    if (Array.isArray(c.run)) argv = c.run.map(String);
    else {
      const split = splitCommand(String(c.run));
      if (split.unterminated) { problems.push(`.hstack.json: check "${c.name}" has an unterminated quote`); continue; }
      if (split.shell && c.shell !== true) {
        // Named, not silently run through sh: a string that looks like a
        // command becomes one, and that should be somebody's decision.
        problems.push(`.hstack.json: check "${c.name}" uses shell syntax — set "shell": true to run it through sh, or pass "run" as an array`);
        continue;
      }
      argv = c.shell === true ? ['sh', '-c', String(c.run)] : split.argv;
    }
    const cwd = typeof c.cwd === 'string' ? c.cwd.replace(/\/$/, '') || '.' : '.';
    checks.push({
      // A configured check that runs Playwright is a journey like any other:
      // it gets the reporter, and its steps are drawn.
      name: c.name, kind: argv.some((a) => /(^|\/)playwright$/.test(a) || a === 'playwright') || /\bplaywright\s+test\b/.test(argv.join(' ')) ? 'e2e' : 'custom', argv, cwd,
      scope: Array.isArray(c.paths) && c.paths.length ? c.paths.map((p) => String(p).replace(/\/$/, '') || '.') : [cwd],
      // Paths somebody wrote down are meant: a check that names `skills/` is
      // about the Markdown in it, and "only documentation changed" is not a
      // reason to skip it. Found by hstack on its own SKILL.md files.
      ...(Array.isArray(c.paths) && c.paths.length ? { named: true } : {}),
      except: [], source: '.hstack.json',
      ...(Number(c.timeoutSeconds) > 0 ? { timeoutMs: Number(c.timeoutSeconds) * 1000 } : {}),
    });
  }
  return { checks, problems };
}

/** Scripts CI calls that nothing here mirrors. Informational, never run. */
function ciNotes(root, pkgScripts, mirrored) {
  const dir = join(root, '.github', 'workflows');
  if (!isDir(dir)) return [];
  const seen = new Map();
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    const text = readText(join(dir, file));
    for (const m of text.matchAll(/\b(?:npm run|pnpm run|pnpm|yarn run|yarn|bun run)\s+([A-Za-z][\w:.-]*)/g)) {
      const script = m[1];
      if (!pkgScripts.has(script) || mirrored.has(script)) continue;
      if (/^(build|dev|start|serve|deploy|release|publish|prepare|install|ci|format|fmt|clean|preview)/.test(script)) continue;
      if (!seen.has(script)) seen.set(script, file);
    }
  }
  return [...seen].map(([script, file]) => `CI runs \`${script}\` (${file}) and hstack does not — add it under "checks" in .hstack.json if it can run locally`);
}

// ─────────────────────────────────────────────────────────── detect

export function loadConfig(root) {
  const path = join(root, '.hstack.json');
  if (!existsSync(path)) return { config: {}, problems: [] };
  const config = readJson(path);
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { config: {}, problems: ['.hstack.json is not valid JSON — ignoring it'] };
  }
  return { config, problems: [] };
}

/**
 * Every check this repository offers, each with where it came from, plus the
 * ones that exist but cannot run here and why.
 */
export function detect(root, { has = onPath } = {}) {
  const { config, problems } = loadConfig(root);
  let checks = [];
  let unavailable = [];
  const notes = [...problems];

  const goDirs = dirsHolding(root, ['go.mod'], 3);
  const rustDirs = topmost(dirsHolding(root, ['Cargo.toml'], 2));
  const pyDirs = topmost(dirsHolding(root, ['pyproject.toml', 'setup.py', 'setup.cfg', 'pytest.ini'], 2));
  const foreign = [...goDirs, ...rustDirs, ...pyDirs];

  if (existsSync(join(root, 'package.json')) && !readJson(join(root, 'package.json'))) {
    notes.push('package.json is not valid JSON, so none of its scripts could be read');
  }
  const node = nodeChecks(root, has, foreign);
  const go = toolchainChecks(root, has, {
    dirs: goDirs, bin: 'go', missing: 'go is not installed',
    make: (dir) => {
      const source = `${dir === '.' ? '' : dir + '/'}go.mod`;
      return [
        { name: 'go-vet', kind: 'vet', argv: ['go', 'vet', './...'], source },
        { name: 'go-build', kind: 'build', argv: ['go', 'build', './...'], source },
        { name: 'go-test', kind: 'test', argv: ['go', 'test', './...'], source },
      ];
    },
  });
  const rust = toolchainChecks(root, has, {
    dirs: rustDirs, bin: 'cargo', missing: 'cargo is not installed',
    make: (dir) => {
      const source = `${dir === '.' ? '' : dir + '/'}Cargo.toml`;
      return [
        { name: 'cargo-check', kind: 'typecheck', argv: ['cargo', 'check', '--all-targets'], source },
        { name: 'cargo-test', kind: 'test', argv: ['cargo', 'test'], source },
      ];
    },
  });
  const python = pythonChecks(root, has, pyDirs);

  for (const part of [node, go, rust, python]) {
    checks.push(...part.checks);
    unavailable.push(...part.unavailable);
  }

  // A Makefile is some projects' whole interface. Only for kinds nothing above
  // produced, so `make test` does not run the same suite a second time.
  const makefile = readText(join(root, 'Makefile'));
  for (const [target, kind] of [['lint', 'lint'], ['typecheck', 'typecheck'], ['test', 'test'], ['check', 'custom']]) {
    if (!new RegExp(`^${target}:`, 'm').test(makefile)) continue;
    if (kind !== 'custom' && [...checks, ...unavailable].some((c) => c.kind === kind)) continue;
    if (kind === 'custom' && checks.length) continue;
    const entry = { name: `make-${target}`, kind, source: `Makefile target ${target}` };
    if (!has('make')) unavailable.push({ ...entry, why: 'make is not installed' });
    else checks.push({ ...entry, argv: ['make', target], cwd: '.', scope: ['.'], except: [] });
  }

  const own = configChecks(config);
  notes.push(...own.problems);
  if (config.replace === true) { checks = []; unavailable = []; }
  for (const c of own.checks) {
    checks = checks.filter((d) => d.name !== c.name);
    checks.push(c);
  }

  // Checks that only run on request can be promoted to the gate by name.
  const atGate = new Set(Array.isArray(config.runAtGate) ? config.runAtGate.map(String) : []);
  for (const c of checks) if (c.demand && (atGate.has(c.name) || atGate.has(c.kind))) delete c.demand;

  const skip = new Set(Array.isArray(config.skip) ? config.skip.map(String) : []);
  for (const c of checks.filter((d) => skip.has(d.name) || skip.has(d.kind))) {
    unavailable.push({ name: c.name, kind: c.kind, source: c.source, why: 'skipped in .hstack.json' });
  }
  checks = checks.filter((c) => !skip.has(c.name) && !skip.has(c.kind));

  // The floor. Offered everywhere, used only for files no other check covers
  // (see select): a repository with no manifest at all still gets its changed
  // scripts parsed, which catches the unbalanced brace before anyone runs it.
  if (!skip.has('syntax') && config.replace !== true) {
    checks.push({ name: 'syntax', kind: 'lint', builtin: 'syntax', cwd: '.', scope: ['.'], except: [], floor: true,
      source: 'built in — parses changed .js, .py and .sh files that nothing else covers' });
  }

  checks.sort((a, b) => (ORDER[a.kind] ?? 1) - (ORDER[b.kind] ?? 1) || a.name.localeCompare(b.name));
  notes.push(...ciNotes(root, allScripts(root), node.scripts));
  return { checks, unavailable, notes, config };
}

function allScripts(root) {
  const names = new Set();
  for (const dir of dirsHolding(root, ['package.json'], 3)) {
    for (const s of Object.keys(readJson(join(root, dir, 'package.json'))?.scripts || {})) names.add(s);
  }
  return names;
}

// ─────────────────────────────────────────────────────────── select

const DOC = /(^|\/)(LICEN[CS]E|CHANGELOG|NOTICE|AUTHORS)(\.[a-z]+)?$|\.(md|mdx|markdown|rst|adoc|png|jpe?g|gif|webp|ico|pdf)$/i;

/**
 * Prose and pictures: nothing a linter, a compiler or a test suite looks at.
 *
 * By extension and a few well-known names, never by directory or by `.txt` —
 * `docs/conf.py` is code, and so are requirements.txt and CMakeLists.txt. The
 * first version of this called a `.txt` fixture documentation and waved a
 * failing check through, which is the wrong direction to be wrong in.
 */
export const isDoc = (path) => DOC.test(path);

/**
 * The checks a set of changed files calls for.
 *
 * Scoped the way CI path filters are: a change to the Go service does not drag
 * the web suite along, and a README edit runs nothing at all.
 */
export function select(checks, changed, { all = false, only = [], kind = null } = {}) {
  const covers = (c, f) => c.scope.some((dir) => under(f, dir)) && !(c.except || []).some((dir) => under(f, dir));
  const code = changed.filter((f) => !isDoc(f));
  const real = checks.filter((c) => !c.floor);
  const floor = checks.find((c) => c.floor);

  let selected;
  if (kind) selected = real.filter((c) => c.kind === kind);
  else if (only.length) selected = real.filter((c) => only.includes(c.name));
  else if (all) selected = real;
  // `demand` checks wait to be asked for by name, by kind or by --all.
  else selected = real.filter((c) => !c.demand && (c.named ? changed : code).some((f) => covers(c, f)));
  if (kind) return { selected, reason: selected.length ? null : `this project has no ${kind} checks` };

  // The floor takes the changed files nothing selected looks at, and only the
  // ones it can parse. It never runs over files a real check already owns.
  if (floor && (!only.length || only.includes(floor.name))) {
    const files = code.filter((f) => SYNTAX.test(f) && !selected.some((c) => covers(c, f)));
    if (files.length) selected = [{ ...floor, files }, ...selected];
  }

  if (selected.length || all || only.length) return { selected, reason: null };
  if (!changed.length) return { selected, reason: 'nothing has changed' };
  if (!code.length) return { selected, reason: 'only documentation changed' };
  return { selected, reason: 'no check covers the files that changed' };
}

/** What the built-in syntax floor knows how to parse. */
export const SYNTAX = /\.(js|mjs|cjs|py|sh|bash)$/;
