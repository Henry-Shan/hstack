import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

const PANE = {
  plugin: 'hstack',
  component: 'Pane',
  requestId: 'hstack',
  props: {
    title: 'hstack',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const

const ndjson = (...events: object[]) => events.map(e => JSON.stringify(e)).join('\n') + '\n'

const PROJECT = {
  instructions: [{ label: '~/.claude/CLAUDE.md', path: '/Users/someone/.claude/CLAUDE.md' }, { label: 'CLAUDE.md', path: '/repo/CLAUDE.md' }],
  checks: ['lint', 'typecheck', 'test:web'],
  journeys: [{ name: 'e2e:web', cwd: 'apps/web' }],
  map: { installed: true, exists: true, commitsSince: 6 },
  paused: false,
}

const PLAN = {
  t: 'plan', trigger: 'gate', changed: 3, cached: false, unavailable: [{ name: 'go-test', why: 'go is not installed' }],
  notes: ['CI runs `test:rbac` (pr_checks.yml) and hstack does not', 'CI runs `bench:test` (pr_checks.yml) and hstack does not'],
  at: '2026-12-02T22:15:00.000Z',
  checks: [
    { name: 'lint', kind: 'lint', command: 'npm run lint' },
    { name: 'typecheck', kind: 'typecheck', command: 'npm run typecheck' },
    { name: 'test:web', kind: 'test', command: 'vitest run', cwd: 'apps/web' },
  ],
}

const FAILING = ndjson(
  PLAN,
  { t: 'start', name: 'lint' },
  { t: 'end', name: 'lint', state: 'known', ms: 11200, tail: [], problems: [], old: 42, summary: '✖ 223 problems (42 errors, 181 warnings)' },
  { t: 'start', name: 'typecheck' },
  { t: 'end', name: 'typecheck', state: 'failed', ms: 6100, tail: ['noise'], problems: ['lib/badge.tsx(14,3): error TS2322: Type mismatch'] },
  { t: 'start', name: 'test:web' },
  { t: 'end', name: 'test:web', state: 'passed', ms: 23000, tail: [], summary: 'Tests 1324 passed (1324)' },
  { t: 'done', action: 'block', ok: false, failed: ['typecheck'], known: ['lint'], attempt: 1, maxAttempts: 3, ms: 29700, proof: { state: 'not-needed' } },
)

const PASSING = ndjson(
  { ...PLAN, unavailable: [], notes: [], checks: PLAN.checks.slice(0, 2) },
  { t: 'end', name: 'lint', state: 'passed', ms: 900, tail: [] },
  { t: 'end', name: 'typecheck', state: 'passed', ms: 3100, tail: [] },
  { t: 'done', action: 'pass', ok: true, failed: [], known: [], ms: 4000, proof: { state: 'not-needed' } },
)

// The checks pass, but the app changed and nothing ran in a browser.
const UNPROVED = ndjson(
  { ...PLAN, unavailable: [], notes: [], checks: PLAN.checks.slice(0, 1) },
  { t: 'end', name: 'lint', state: 'passed', ms: 900, tail: [] },
  { t: 'done', action: 'block', why: 'proof', ok: true, failed: [], known: [], attempt: 1, maxAttempts: 3, ms: 900, proof: { state: 'none', where: 'apps/web' } },
)

const SAVED = {
  id: 'a', title: 'a saved item reaches the screen, the API and the store', status: 'passed', ms: 310,
  screen: '/tmp/out/saved/hstack-screen.png',
  steps: [
    { n: 1, title: "page.goto('/inventory')", depth: 0, status: 'passed' },
    { n: 2, title: "page.getByRole('button', { name: 'Save' }).click()", depth: 0, status: 'passed' },
    { n: 3, title: 'api: POST /api/items → 201', depth: 0, status: 'passed' },
  ],
  proof: {
    api: { calls: 2, serverErrors: 0, asserted: [{ method: 'POST', expected: 201, actual: 201, url: '/api/items', ok: true }] },
    data: { reads: [{ method: 'GET', path: '/api/items/1', status: 200 }], stored: [{ path: '/api/items/1', status: 200, ok: true }] },
  },
}

const BROKEN = {
  id: 'b', title: 'saving against a broken API is caught on the wire', status: 'failed', ms: 180,
  screen: '/tmp/out/broken/hstack-screen.png',
  steps: [
    { n: 4, title: "page.getByRole('button', { name: 'Save' }).click()", depth: 0, status: 'passed' },
    { n: 5, title: 'api: POST /api/items?fail=1 → 201', depth: 0, status: 'failed', error: 'Expected: 201 · Received: 500' },
  ],
  proof: {
    api: { calls: 2, serverErrors: 1, asserted: [{ method: 'POST', expected: 201, actual: 500, url: '/api/items?fail=1', ok: false }] },
    data: { reads: [], stored: [] },
  },
}

const JOURNEY = ndjson(
  { ...PLAN, trigger: 'manual', unavailable: [], notes: [], checks: [{ name: 'e2e:web', kind: 'e2e', command: 'playwright test --workers=1', cwd: 'apps/web' }] },
  { t: 'start', name: 'e2e:web' },
  { t: 'journey', name: 'e2e:web', total: 2, done: 1, test: SAVED },
  { t: 'journey', name: 'e2e:web', total: 2, done: 2, test: BROKEN },
  { t: 'end', name: 'e2e:web', state: 'failed', ms: 1100, tail: ['1 failed'], summary: '1 failed, 1 passed' },
  { t: 'done', action: 'fail', ok: false, failed: ['e2e:web'], ms: 1100 },
)

// A browser suite that died before its first test: no journey, only output.
const DEAD = ndjson(
  { ...PLAN, trigger: 'manual', unavailable: [], notes: [], checks: [{ name: 'e2e:web', kind: 'e2e', command: 'playwright test --workers=1', cwd: 'apps/web' }] },
  { t: 'end', name: 'e2e:web', state: 'failed', ms: 400, tail: ['Error: http://localhost:3000 is already used'], problems: ['Error: http://localhost:3000 is already used'] },
  { t: 'done', action: 'fail', ok: false, failed: ['e2e:web'], ms: 400 },
)

type Spawned = { argv: readonly string[]; cwd?: string }

/** Everything beneath the plugin: each hook here stands for the engine. */
function host(on: On, stream: (argv: readonly string[]) => string, project: object = PROJECT) {
  const spawned: Spawned[] = []
  const ran: (readonly string[])[] = []
  const statuses: (string | undefined)[] = []
  const opened: string[] = []
  const answers = { journeys: 'null', project: JSON.stringify(project) }
  on('command.register', () => ({ value: { command: 'hstack' } }))
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('classic.Stop', () => ({}))
  on('classic.InstructionsLoaded', () => ({}))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }] }))
  on('process.run', (_, e) => {
    ran.push(e.argv)
    const stdout = e.argv.includes('journeys') ? answers.journeys : e.argv.includes('project') ? answers.project : ''
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', () => ({ result: {} }))
  on('process.spawn', async function* (_, e) {
    spawned.push({ argv: e.argv, cwd: e.cwd })
    yield { stream: 'stdout' as const, text: stream(e.argv) }
    return { value: { code: 0, signal: null } }
  })
  // Runs are started unawaited, so that the end of a turn is not held up by
  // drawing. `settle` is the step between starting one and looking at it.
  const clock = mock.clock(on)
  return { spawned, ran, statuses, opened, answers, settle: () => clock.settle() }
}

const STOP = { session_id: 's1', cwd: '/repo', stop_hook_active: false } as const
const PROMPT = { text: 'next task', wait: false, origin: { kind: 'composer' } } as const
const COMMAND = { command: 'hstack', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } } as const

async function begin($: Engine, seen: ReturnType<typeof host>) {
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await seen.settle()
}

const texts = async (ui: { findAll: (q: { type: 'Text' }) => Promise<{ text: string }[]> }) => (await ui.findAll({ type: 'Text' })).map(t => t.text)

test('all five stages are on screen from the start, each grey until it happens', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const lines = await texts(ui)
    // Hollow dot: not done this turn. The briefing is the one thing already true.
    expect(lines.filter(l => /^[○●◐] [A-Z-]+$/.test(l))).toEqual(['● BRIEFING', '○ MAP', '○ PRE-FLIGHT', '○ CLICKER', '○ PROOF'])
    expect(lines).toContain('~/.claude/CLAUDE.md, CLAUDE.md')
    expect(lines).toContain('not consulted this turn · graph is 6 commits old')
    expect(lines).toContain('runs when a turn leaves edits · lint, typecheck, test:web')
    expect(lines).toContain('no browser run this turn')
    expect(lines).toContain('nothing proved this turn')
    await ui.unmount()
  }
})

test('pre-flight lights up when the checks run, and shows each one', async ($, on) => {
  const seen = host(on, () => FAILING)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()

  expect(seen.spawned[0]?.argv.slice(2)).toEqual(['gate', '--prerun', '--session', 's1', '--ndjson'])
  expect(seen.opened).toEqual(['hstack'])
  expect(seen.statuses.at(-1)).toBe('✗ typecheck — fixing')

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const lines = await texts(ui)
    expect(lines).toContain('● PRE-FLIGHT')
    expect(lines).toContain('1 of 3 checks failed — sent back to be fixed (attempt 1 of 3) · 30s')
    expect(lines).toContain('✗ typecheck')
    expect(lines).toContain('npm run typecheck')
    expect(lines).toContain('  lib/badge.tsx(14,3): error TS2322: Type mismatch')
    // A check that was already red says so, with its own summary beside it.
    expect(lines).toContain('~ lint')
    expect(lines).toContain('already failing · ✖ 223 problems (42 errors, 181 warnings)')
    // A pass says how much passed, not just that it did.
    expect(lines).toContain('Tests 1324 passed (1324)')
    expect(lines).toContain('– go-test  go is not installed')
    // Two notes about CI become one short line.
    expect(lines).toContain('CI also runs test:rbac, bench:test — not mirrored here')
    expect(lines).not.toContain('noise')
    // The stages that did not happen stay grey.
    expect(lines).toContain('○ CLICKER')
    expect(lines).toContain('○ PROOF')
    await ui.unmount()
  }
})

test('a new prompt turns the lights off again', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await texts(ui)).toContain('● PRE-FLIGHT')
  expect(await texts(ui)).toContain('2 checks passed · 4.0s')
  expect(seen.statuses.at(-1)).toBeUndefined()

  await $.prompt.submit(PROMPT)
  const after = await texts(ui)
  expect(after).toContain('○ PRE-FLIGHT')
  expect(after).not.toContain('✓ lint')
  // Grey, not blank: what it found last time is still there to read.
  expect(after).toContain('last: 2 checks passed')
  // The briefing is not something done per turn: it stays.
  expect(after).toContain('● BRIEFING')
  await ui.unmount()
})

test('briefing lists instruction files as they load; map lights when Claude consults the graph', async ($, on) => {
  const seen = host(on, () => PASSING, { ...PROJECT, instructions: [] })
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await texts(ui)).toContain('○ BRIEFING')
  expect(await texts(ui)).toContain('no CLAUDE.md or AGENTS.md here')

  await $.classic.InstructionsLoaded({ file_path: '/repo/CLAUDE.md', memory_type: 'Project', load_reason: 'session_start', cwd: '/repo' })
  await $.classic.InstructionsLoaded({ file_path: '/repo/apps/web/CLAUDE.md', memory_type: 'Project', load_reason: 'nested_traversal', cwd: '/repo' })
  await $.classic.InstructionsLoaded({ file_path: '/Users/someone/.claude/CLAUDE.md', memory_type: 'User', load_reason: 'session_start', cwd: '/repo' })
  expect(await texts(ui)).toContain('● BRIEFING')
  expect(await texts(ui)).toContain('CLAUDE.md, apps/web/CLAUDE.md, ~/.claude/CLAUDE.md')

  // A file already known from the disk is not listed twice when it is heard.
  seen.answers.project = JSON.stringify(PROJECT)
  await $.prompt.submit(PROMPT)
  await seen.settle()
  expect(await texts(ui)).toContain('~/.claude/CLAUDE.md, CLAUDE.md, apps/web/CLAUDE.md')

  await $.tool.call({ tool: 'Bash', command: 'ls && git status' })
  await seen.settle()
  expect(await texts(ui)).toContain('○ MAP')

  await $.tool.call({ tool: 'Bash', command: 'cd /repo && graphify explain "ApiClient" | head -40' })
  await seen.settle()
  expect(await texts(ui)).toContain('● MAP')
  expect(await texts(ui)).toContain('graphify explain "ApiClient"')

  await $.prompt.submit(PROMPT)
  expect(await texts(ui)).toContain('○ MAP')
  await $.tool.call({ tool: 'Read', file_path: '/repo/graphify-out/GRAPH_REPORT.md' })
  await seen.settle()
  expect(await texts(ui)).toContain('read GRAPH_REPORT.md')
  await ui.unmount()
})

test('clicker and proof light up for a browser run: steps, the three observers, the screenshot', async ($, on) => {
  const seen = host(on, () => JOURNEY)
  await begin($, seen)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'journeys' })
    expect(seen.spawned.at(-1)?.argv.slice(2)).toEqual(['verify', '--kind', 'e2e', '--ndjson'])
    const lines = await texts(ui)

    expect(lines).toContain('● CLICKER')
    expect(lines).toContain('1 of 2 journeys failed')
    expect(lines).toContain('✓ a saved item reaches the screen, the API and the store')
    expect(lines).toContain('✗ saving against a broken API is caught on the wire')
    // The steps are the journey's own lines, and the one that failed says why.
    expect(lines).toContain("✓ page.goto('/inventory')")
    expect(lines).toContain('✗ api: POST /api/items?fail=1 → 201')
    expect(lines).toContain('  Expected: 201 · Received: 500')

    expect(lines).toContain('● PROOF')
    expect(lines).toContain('ui ✓ · api ✗ · data ✓')
    expect(lines).toContain('✓ POST /api/items → 201 · 2 calls')
    expect(lines).toContain('✓ /api/items/1 stored')
    expect(lines).toContain('✗ POST /api/items?fail=1 expected 201, got 500 · 2 calls · 1 server error')
    expect(lines).toContain('nothing read back')

    // The screenshot: a link everywhere, the picture where a surface draws one.
    const whole = (await ui.findAll({ text: /final screen/ }))[0]?.text ?? ''
    expect(whole.split('final screen ↗').length - 1).toBe(2)
    const picture = await ui.find({ key: 'screen' })
    if (surface === 'terminal') expect(picture).toBeDefined()
    else expect(picture).toBeUndefined()
    await ui.unmount()
  }
})

test('a browser suite that dies before its first test says why', async ($, on) => {
  const seen = host(on, () => DEAD)
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'journeys' })
  const lines = await texts(ui)
  expect(lines).toContain('✗ e2e:web')
  expect(lines).toContain('  Error: http://localhost:3000 is already used')
  await ui.unmount()
})

test('a run Claude starts itself is followed while it runs, and lights clicker and proof', async ($, on) => {
  const follow = ndjson(
    { t: 'tick' },
    { t: 'journey', name: 'claude', total: 1, done: 0, at: '2026-12-02T22:20:00.000Z', test: { ...SAVED, status: 'running', steps: SAVED.steps.slice(0, 1), proof: undefined, screen: undefined } },
    { t: 'journey', name: 'claude', total: 1, done: 1, at: '2026-12-02T22:20:00.000Z', test: SAVED },
    { t: 'journeyEnd', status: 'passed', at: '2026-12-02T22:20:00.000Z' },
  )
  const seen = host(on, argv => (argv.includes('--follow') ? follow : PASSING))
  await begin($, seen)

  // A command that could not be a test run starts nothing.
  await $.tool.call({ tool: 'Bash', command: 'ls -la' })
  await seen.settle()
  expect(seen.spawned.length).toBe(0)

  seen.answers.journeys = JSON.stringify({ total: 1, done: 1, status: 'passed', tests: [SAVED], at: '2026-12-02T22:20:00.000Z' })
  await $.tool.call({ tool: 'Bash', command: 'npx playwright test e2e/inventory.spec.ts --workers=1' })
  await seen.settle()
  expect(seen.spawned[0]?.argv.slice(2)).toEqual(['journeys', '--follow'])
  expect(seen.opened.length > 0).toBe(true)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const lines = await texts(ui)
  expect(lines).toContain('● CLICKER')
  expect(lines).toContain('1 journey passed')
  expect(lines).toContain("✓ page.goto('/inventory')")
  expect(lines).toContain('● PROOF')
  expect(lines).toContain('ui ✓ · api ✓ · data ✓')

  await $.prompt.submit(PROMPT)
  const next = await texts(ui)
  expect(next).toContain('○ CLICKER')
  expect(next).toContain('last: 1 journey passed')
  expect(next).not.toContain("✓ page.goto('/inventory')")
  await ui.unmount()
})

test('proof says when the gate asked for a browser run and none has happened', async ($, on) => {
  const seen = host(on, () => UNPROVED)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  expect(seen.statuses.at(-1)).toBe('asked to prove it in a browser')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const lines = await texts(ui)
  expect(lines).toContain('● PRE-FLIGHT')
  expect(lines).toContain('● PROOF')
  expect(lines).toContain('the app changed and no journey has run — asked to prove it')
  expect(lines).toContain('○ CLICKER')
  await ui.unmount()
})

test('Claude is told about the stages this project actually has', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
  expect(composed.sections.map(s => s.id)).toEqual(['intro', 'hstack:stages'])
  const text = composed.sections[1]?.text ?? ''
  expect(text).toMatch(/^hstack is installed\. A pane shows five stages/)
  expect(text).toMatch(/Pre-flight: when you stop after editing, this project's checks \(lint, typecheck, test:web\)/)
  expect(text).toMatch(/Map: this project has a code graph\..*It is 6 commits old/)
  expect(text).toMatch(/run the journey that covers what you changed from apps\/web — `npx playwright test <file> --workers=1`/)
})

test('a project with nothing for hstack to do is told nothing', async ($, on) => {
  const seen = host(on, () => PASSING, { instructions: [], checks: [], journeys: [], map: { installed: false, exists: false }, paused: false })
  await begin($, seen)
  const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
  expect(composed.sections.map(s => s.id)).toEqual(['intro'])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await texts(ui)).toContain('graphify is not installed')
  expect(await texts(ui)).toContain('no Playwright here')
  await ui.unmount()
})

test('an answer about the project with pieces missing costs a detail, not the pane', async ($, on) => {
  // The bug hstack's own checks caught: no `map` in the answer, and nothing drew.
  const seen = host(on, () => PASSING, { paused: false })
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await texts(ui)).filter(l => /^[○●◐] [A-Z-]+$/.test(l)).length).toBe(5)
  await ui.unmount()
})

test('the buttons run the checks and pause the gate', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const before = seen.spawned.length
    await ui.press({ key: 'all' })
    expect(seen.spawned[before]?.argv.slice(2)).toEqual(['verify', '--all', '--ndjson'])
    await ui.press({ key: 'run' })
    expect(seen.spawned[before + 1]?.argv.slice(2)).toEqual(['verify', '--ndjson'])

    await ui.press({ key: 'pause' })
    expect(seen.ran.at(-1)?.slice(2)).toEqual(['pause'])
    expect((await ui.find({ key: 'pause' }))?.text).toBe('Resume gate')
    expect(seen.statuses.at(-1)).toBe('gate paused')

    await ui.press({ key: 'pause' })
    expect(seen.ran.at(-1)?.slice(2)).toEqual(['resume'])
    expect((await ui.find({ key: 'pause' }))?.text).toBe('Pause gate')
    await ui.unmount()
  }
})

test('while paused, the end of a turn starts nothing', async ($, on) => {
  const seen = host(on, () => FAILING)
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'pause' })
  await $.classic.Stop(STOP)
  await seen.settle()
  expect(seen.spawned.length).toBe(0)
  expect(await texts(ui)).toContain('gate paused')
  await ui.unmount()
})

test('/hstack opens the pane, runs the checks or the journeys, and pauses the gate', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)

  expect((await $.command.run({ ...COMMAND, args: '' })).text).toBe('Pane opened.')
  expect(seen.opened).toEqual(['hstack'])
  await $.command.run({ ...COMMAND, args: 'all' })
  await seen.settle()
  expect(seen.spawned.at(-1)?.argv.slice(2)).toEqual(['verify', '--all', '--ndjson'])
  expect((await $.command.run({ ...COMMAND, args: 'journeys' })).text).toBe('Running the Playwright journeys.')
  await seen.settle()
  expect(seen.spawned.at(-1)?.argv.slice(2)).toEqual(['verify', '--kind', 'e2e', '--ndjson'])
  await $.command.run({ ...COMMAND, args: ' Pause ' })
  expect(seen.ran.at(-1)?.slice(2)).toEqual(['pause'])
  expect(seen.statuses.at(-1)).toBe('gate paused')
})

test('an engine that cannot start says so instead of drawing nothing', async ($, on) => {
  on('command.register', () => ({ value: { command: 'hstack' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('classic.Stop', () => ({}))
  on('process.run', () => {
    throw new Error('spawn node ENOENT')
  })
  on('process.spawn', async function* () {
    throw new Error('spawn node ENOENT')
  })
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await $.classic.Stop(STOP)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const lines = await texts(ui)
  expect(lines).toContain('● PRE-FLIGHT')
  expect(lines).toContain('hstack could not start its engine. It needs Node 18 or newer on PATH.')
  await ui.unmount()
})
