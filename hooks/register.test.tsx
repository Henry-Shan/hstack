import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { idOf, units } from './speak'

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
  instructions: [{ label: '~/.claude/CLAUDE.md', path: '/Users/someone/.claude/CLAUDE.md', layer: 'global' }, { label: 'CLAUDE.md', path: '/repo/CLAUDE.md', layer: 'repo' }],
  checks: ['lint', 'typecheck', 'test:web'],
  journeys: [{ name: 'e2e:web', cwd: 'apps/web' }],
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
  // As the engine sends them: the test's own line, and how it reads.
  steps: [
    { n: 1, title: "page.goto('/inventory')", words: 'go to /inventory', depth: 0, status: 'passed', frame: '/tmp/out/saved/hstack-film/frame-0001.png' },
    { n: 2, title: "page.getByRole('button', { name: 'Save' }).click()", words: 'click "Save"', depth: 0, status: 'passed', frame: '/tmp/out/saved/hstack-film/frame-0002.png' },
    { n: 3, title: 'api: POST /api/items → 201', words: 'POST /api/items → 201', depth: 0, status: 'passed', frame: '/tmp/out/saved/hstack-film/frame-0002.png' },
    { n: 4, title: 'ui: final screen captured', words: 'final screen captured', quiet: true, depth: 0, status: 'passed' },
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
    { n: 4, title: "page.getByRole('button', { name: 'Save' }).click()", words: 'click "Save"', depth: 0, status: 'passed' },
    { n: 5, title: 'api: POST /api/items?fail=1 → 201', words: 'POST /api/items?fail=1 → 201', depth: 0, status: 'failed', error: 'Expected: 201 · Received: 500' },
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

/** A loaded file's line in the card: where it comes from, what it costs, which file. */
const fileRow = async (ui: { find: (q: { key: string }) => Promise<{ text: string } | undefined> }, i: number) => ((await ui.find({ key: `edit-${i}` }))?.text ?? '').replace(/\s+/g, ' ').trim()

/** Everything beneath the plugin: each hook here stands for the engine. */
function host(on: On, stream: (argv: readonly string[]) => string, project: object = PROJECT) {
  const spawned: Spawned[] = []
  const ran: (readonly string[])[] = []
  const statuses: (string | undefined)[] = []
  const opened: string[] = []
  const opens: { columns?: number; placement?: string; focus?: true }[] = []
  const answers = { journeys: 'null', project: JSON.stringify(project), sleep: '', tailscale: '', openHubs: '0\n', clipboard: '', git: '', toplevel: '', merge: '', stats: '' }
  const keeping = { fails: false }
  on('command.register', () => ({ value: { command: 'hstack' } }))
  // Whether a surface draws the pane: it does, unless a test says why not —
  // `reason`, the engine's word for an open that is drawn nowhere; `stuck`,
  // a pane the engine holds open but shows nowhere until it is taken down.
  const seat: { reason?: string; stuck?: boolean } = {}
  const closed: string[] = []
  on('ui.open', (_, e) => {
    opened.push(e.id)
    opens.push({ ...(e.columns !== undefined ? { columns: e.columns } : {}), ...(e.placement !== undefined ? { placement: e.placement } : {}), ...(e.focus === true ? { focus: true } : {}) })
    return { value: seat.reason !== undefined ? { isPlaced: false, reason: seat.reason } : { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: opened.length > closed.length ? [{ id: opened.at(-1) ?? '', title: 'hstack', isShown: seat.stuck !== true, isFocused: false, isPlaced: seat.reason === undefined }] : [] }))
  // The status line's own figures: a third of a 200k window, to begin with.
  const context = { tokens: 68_000, window: 200_000, percent: 34 }
  // Asked for the breakdown, it also says what the window holds: the parts,
  // and each instruction or memory file with its size, as /context does.
  const breakdown = {
    categories: [
      { name: 'Messages', tokens: 41_000, kind: 'used' }, { name: 'System tools', tokens: 18_400, kind: 'used' },
      { name: 'Memory files', tokens: 2_300, kind: 'used' }, { name: 'Free space', tokens: 132_000, kind: 'free' },
    ],
    memoryFiles: [
      { path: '/repo/CLAUDE.md', type: 'Project', tokens: 1_800 },
      { path: '/Users/someone/.claude/projects/-repo/memory/MEMORY.md', type: 'AutoMem', tokens: 500 },
    ],
  }
  // Most tests are not about the window's files: they are listed when a test
  // turns this on.
  const windowFiles = { on: false }
  on('session.usage', (_, e) => ({
    value: { startedAt: 0, context: { ...context, ...(e.breakdown !== undefined ? { breakdown: { ...breakdown, memoryFiles: windowFiles.on ? breakdown.memoryFiles : [] } } : {}) }, rateLimits: [] } as never,
  }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  // The disk, for the editor: what each file holds and the version it stands at.
  const disk = new Map<string, { text: string; version: number }>([
    ['/repo/CLAUDE.md', { text: '# Project\n\nUse pnpm.\n', version: 7 }],
    ['/Users/someone/.claude/CLAUDE.md', { text: 'Lead with the answer.\n', version: 3 }],
    ['/Users/someone/.claude/projects/-repo/memory/MEMORY.md', { text: '- [Deploys](deploys.md)\n', version: 1 }],
  ])
  const written: { path: string; text: string; ifVersion?: number }[] = []

  on('fs.read', (_, e) => {
    const file = disk.get(e.path)
    if (file === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: file.text }
  })
  on('fs.stat', (_, e) => {
    const file = disk.get(e.path)
    if (file === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: { kind: 'file' as const, size: file.text.length, mtimeMs: 0, isLink: false, version: file.version } }
  })
  on('fs.write', (_, e) => {
    written.push({ path: e.path, text: e.text, ...(e.ifVersion !== undefined ? { ifVersion: e.ifVersion } : {}) })
    const file = disk.get(e.path)
    // Conditional, as the engine's is: a write lands only at the version named.
    if (e.ifVersion !== undefined && file !== undefined && file.version !== e.ifVersion) return { value: { isSet: false, version: file.version } }
    const version = (file?.version ?? 0) + 1
    disk.set(e.path, { text: e.text, version })
    return { value: { isSet: true, version } }
  })
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.id', () => ({ value: 's1' }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/Users/someone' : undefined }))
  on('ui.close', (_, e) => {
    closed.push(e.id)
    // Taken down, a stuck pane is stuck no longer: the next open seats it.
    seat.stuck = false
    return { value: undefined }
  })
  on('classic.Stop', () => ({}))
  on('classic.InstructionsLoaded', () => ({}))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }] }))
  // What each run was handed on stdin, by index of `ran`.
  const stdins: (string | undefined)[] = []
  // Where each reading of a session's place in git ran.
  const gitAt: (string | undefined)[] = []
  on('process.run', (_, e) => {
    ran.push(e.argv)
    stdins.push(e.init?.stdin)
    if (e.argv.join(' ').includes('echo "top=')) gitAt.push(e.init?.cwd)
    const stdout = e.argv.includes('journeys') ? answers.journeys : e.argv.includes('project') ? answers.project : e.argv.includes('keep') ? '/backups/copy' : e.argv.join(' ').includes('command -v cc-sleep') ? answers.sleep : e.argv.join(' ').includes('id -un') ? 'me@mac\n' : e.argv.join(' ').includes('tailscale ip') ? answers.tailscale : e.argv.join(' ').includes('lsof -nP') ? answers.openHubs : e.argv[0] === 'pbpaste' ? answers.clipboard : e.argv.includes('merge-check') ? answers.merge : e.argv.includes('stats') ? answers.stats : e.argv.join(' ').includes('echo "top=') ? answers.git : e.argv.join(' ').includes('--show-toplevel') ? answers.toplevel : ''
    const exitCode = e.argv.includes('keep') && keeping.fails ? 1 : 0
    return { value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  // A test can hold a tool call open, to look at the pane while it runs.
  const hold: { until?: Promise<void> } = {}
  on('tool.call', async () => {
    if (hold.until !== undefined) await hold.until
    return { result: {} }
  })
  on('process.spawn', async function* (_, e) {
    spawned.push({ argv: e.argv, cwd: e.cwd })
    yield { stream: 'stdout' as const, text: stream(e.argv) }
    return { value: { code: 0, signal: null } }
  })
  // Runs are started unawaited, so that the end of a turn is not held up by
  // drawing. `settle` is the step between starting one and looking at it.
  const clock = mock.clock(on)
  return { spawned, ran, stdins, gitAt, statuses, opened, opens, seat, closed, context, disk, written, windowFiles, keeping, answers, hold, settle: () => clock.settle(), advance: (ms: number) => clock.advance(ms) }
}

const STOP = { session_id: 's1', cwd: '/repo', stop_hook_active: false } as const
const COMMAND = { command: 'hstack', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } } as const
const EDIT = { tool: 'Edit', file_path: '/repo/src/a.ts', old_string: 'a', new_string: 'b' } as const

/**
 * A session with hstack switched on, as nearly every test wants one: started,
 * then `/hstack` typed in it. What a session gets before that is tested by
 * name. The switching on is cleared from what the test sees, so that each
 * test counts only what it did itself.
 */
async function begin($: Engine, seen: ReturnType<typeof host>) {
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...COMMAND, args: '' })
  await seen.settle()
  for (const list of [seen.opened, seen.opens, seen.ran, seen.statuses, seen.spawned]) list.length = 0
}

type Drawing = {
  find: (q: { key: string }) => Promise<{ text: string; props?: Record<string, unknown> } | undefined>
  findAll: (q: { type: 'Text' }) => Promise<{ text: string }[]>
}

/** One stage's row, as text: its dot, its name and its line. */
const row = async (ui: Drawing, id: string) => ((await ui.find({ key: `stage-${id}` }))?.text ?? '').replace(/\s+/g, ' ').trim()
const texts = async (ui: Drawing) => (await ui.findAll({ type: 'Text' })).map(t => t.text)
/** The line under Verify: what each observer saw, `ui ✓ api ✗ data ✓`. */
const observers = async (ui: Drawing) => (await texts(ui)).filter(t => /^(ui|api|data) [✓✗–·]/.test(t)).map(t => t.trim()).join(' ')
/** The stage the card is about, or undefined when there is no card. */
const carded = async (ui: Drawing) => (await texts(ui)).find(t => ABOUT.includes(t))
const ABOUT = ['the instructions Claude is working under', 'lint, types and tests on what this turn changed', 'the change, driven in a real browser']
const [CONTEXT, CHECKS, VERIFY] = ABOUT

test('three stages, one line each, all grey but the context, and no card before anything has happened', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await row(ui, 'context')).toBe('● Context 2 CLAUDE.md layers')
    expect(await row(ui, 'checks')).toBe('○ Checks not run yet · 3 checks')
    // A browser run is Claude's call here, and the row says so.
    expect(await row(ui, 'verify')).toBe('○ Verify not run · optional')
    expect(await observers(ui)).toBe('ui · api · data ·')
    // Nothing has happened, so there is nothing to read: four rows and no card.
    expect(await carded(ui)).toBeUndefined()
    // The names from before this layout are gone.
    for (const id of ['briefing', 'preflight', 'clicker', 'proof', 'map']) expect(await ui.find({ key: `stage-${id}` })).toBeUndefined()
    await ui.unmount()
  }
})

test('the card shows one stage at a time: the one pressed, and nothing when it is pressed again', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // The checks just ran, so they are what the card is about.
    expect(await row(ui, 'checks')).toBe('● Checks 2 checks passed')
    expect(await carded(ui)).toBe(CHECKS)
    expect(await texts(ui)).toContain('✓ lint')
    expect(await texts(ui)).toContain('npm run lint')
    expect(await texts(ui)).toContain('4.0s')

    // Another stage takes the card; the rows above it say what they said.
    await ui.press({ key: 'stage-context' })
    expect(await carded(ui)).toBe(CONTEXT)
    expect(await fileRow(ui, 0)).toBe('global ~/.claude/CLAUDE.md')
    expect(await fileRow(ui, 1)).toBe('repo CLAUDE.md')
    expect(await texts(ui)).not.toContain('✓ lint')
    expect(await row(ui, 'checks')).toBe('● Checks 2 checks passed')

    // Pressed again, the card closes.
    await ui.press({ key: 'stage-context' })
    expect(await carded(ui)).toBeUndefined()
    await ui.press({ key: 'stage-checks' })
    expect(await carded(ui)).toBe(CHECKS)
    await ui.press({ key: 'stage-checks' })
    await $.turn.start({ text: 'next', turnId: `next-${surface}` })
    await seen.settle()
    await ui.unmount()
  }
})

test('a pick holds through an edit and a run that passes; a new turn or a failure takes the card back', async ($, on) => {
  let stream = PASSING
  const seen = host(on, () => stream)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'stage-context' })

  // Someone reading the context is still reading it after Claude edits a
  // file and the checks pass again.
  await $.tool.call(EDIT)
  await $.classic.Stop(STOP)
  await seen.settle()
  expect(await carded(ui)).toBe(CONTEXT)

  // A new piece of work: the card follows what happens again.
  await $.turn.start({ text: 'next', turnId: 't2' })
  await seen.settle()
  expect(await carded(ui)).toBe(CHECKS)

  // And a failure is never left behind a pick.
  await ui.press({ key: 'stage-verify' })
  stream = FAILING
  await $.tool.call(EDIT)
  await $.classic.Stop(STOP)
  await seen.settle()
  expect(await carded(ui)).toBe(CHECKS)
  expect(await texts(ui)).toContain('✗ typecheck')
  await ui.unmount()
})

test('a failure takes the card by itself: nobody should have to press anything to see why it is red', async ($, on) => {
  const seen = host(on, () => FAILING)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()

  expect(seen.spawned[0]?.argv.slice(2)).toEqual(['gate', '--prerun', '--session', 's1', '--ndjson'])
  expect(seen.opened).toEqual(['hstack'])
  expect(seen.statuses.at(-1)).toBe('✗ typecheck — fixing')

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await row(ui, 'checks')).toBe('● Checks 1 of 3 checks failed')
    expect(await carded(ui)).toBe(CHECKS)
    const lines = await texts(ui)
    expect(lines).toContain('failing')
    // What the gate did about it is in the card, not crowding the row.
    expect(lines).toContain('sent back to be fixed · attempt 1 of 3')
    expect(lines).toContain('✗ typecheck')
    expect(lines).toContain('npm run typecheck')
    expect(lines).toContain('  lib/badge.tsx(14,3): error TS2322: Type mismatch')
    // A check that was already red says so, with its own summary beside it.
    expect(lines).toContain('~ lint')
    expect(lines).toContain('already failing · ✖ 223 problems (42 errors, 181 warnings)')
    // A pass says how much passed, not just that it did.
    expect(lines).toContain('Tests 1324 passed (1324)')
    expect(lines).toContain('– go-test  go is not installed')
    expect(lines).toContain('CI also runs test:rbac, bench:test — not mirrored here')
    expect(lines).not.toContain('noise')
    await ui.unmount()
  }
})

test('results stay lit across prompts and commands, and go grey when Claude edits a file', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'checks')).toBe('● Checks 2 checks passed')
  expect(await texts(ui)).toContain('checked')

  // The person opens the pane, asks something, a notification starts a turn:
  // none of that makes the checks untrue. This is what the first version got
  // wrong — it greyed everything on any new prompt, a slash command included.
  await $.command.run({ ...COMMAND, args: '' })
  await $.turn.start({ text: 'what does this do?', turnId: 't2' })
  await seen.settle()
  expect(await row(ui, 'checks')).toBe('● Checks 2 checks passed')

  // An edit does: the checks were about code that is no longer there.
  await $.tool.call(EDIT)
  await seen.settle()
  expect(await row(ui, 'checks')).toBe('○ Checks stale · 2 checks passed')
  expect(await texts(ui)).toContain('edited since')

  // And running them again lights it back up.
  await $.classic.Stop(STOP)
  await seen.settle()
  expect(await row(ui, 'checks')).toBe('● Checks 2 checks passed')
  await ui.unmount()
})

test('context lists instruction files as they load', async ($, on) => {
  const seen = host(on, () => PASSING, { ...PROJECT, instructions: [] })
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'context')).toBe('○ Context no CLAUDE.md here')

  await $.classic.InstructionsLoaded({ file_path: '/repo/CLAUDE.md', memory_type: 'Project', load_reason: 'session_start', cwd: '/repo' })
  await $.classic.InstructionsLoaded({ file_path: '/repo/apps/web/CLAUDE.md', memory_type: 'Project', load_reason: 'nested_traversal', cwd: '/repo' })
  await $.classic.InstructionsLoaded({ file_path: '/Users/someone/.claude/CLAUDE.md', memory_type: 'User', load_reason: 'session_start', cwd: '/repo' })
  expect(await row(ui, 'context')).toBe('● Context 3 CLAUDE.md layers')
  await ui.press({ key: 'stage-context' })
  // Each is a line, named for where it sits, with its own path beside it.
  const lines = [await fileRow(ui, 0), await fileRow(ui, 1), await fileRow(ui, 2)]
  for (const label of ['CLAUDE.md', 'apps/web/CLAUDE.md', '~/.claude/CLAUDE.md']) expect(lines.some(line => line.endsWith(` ${label}`))).toBe(true)
  // A file written for another tool is heard loading and not shown.
  await $.classic.InstructionsLoaded({ file_path: '/repo/AGENTS.md', memory_type: 'Project', load_reason: 'session_start', cwd: '/repo' })
  expect(await row(ui, 'context')).toBe('● Context 3 CLAUDE.md layers')

  // A file already known from the disk is not listed twice when it is heard.
  seen.answers.project = JSON.stringify(PROJECT)
  await $.turn.start({ text: 'next', turnId: 't2' })
  await seen.settle()
  expect(await row(ui, 'context')).toBe('● Context 3 CLAUDE.md layers')

  await ui.unmount()
})

test('verify lights for a browser run: the journeys, one journey’s steps in plain words, and what each observer saw', async ($, on) => {
  const seen = host(on, () => JOURNEY)
  await begin($, seen)

  await $.classic.Stop(STOP)
  await seen.settle()

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })

    // A failing journey takes the card, and it is the failing one whose
    // steps are shown.
    expect(await row(ui, 'verify')).toBe('● Verify 1 of 2 journeys failed')
    expect(await observers(ui)).toBe('ui ✓ api ✗ data ✓')
    expect(await carded(ui)).toBe(VERIFY)
    expect((await ui.find({ key: 'test-a' }))?.text).toBe('✓ a saved item reaches the screen, the API and the store')
    expect((await ui.find({ key: 'test-b' }))?.text).toBe('✗ saving against a broken API is caught on the wire')
    let lines = await texts(ui)
    // Steps are said the way a person would say them, and numbered.
    expect(lines).toContain('click "Save"')
    expect(lines).toContain('  1  ')
    // The one that failed says why, and shows the test's own line: that is
    // the line that has to be fixed.
    expect(lines).toContain('✗ 2  ')
    expect(lines).toContain('POST /api/items?fail=1 → 201')
    expect(lines).toContain('Expected: 201 · Received: 500')
    expect(lines).toContain('api: POST /api/items?fail=1 → 201')
    expect(lines).not.toContain("page.getByRole('button', { name: 'Save' }).click()")
    // What each observer saw of that journey.
    expect(lines).toContain('POST /api/items?fail=1 expected 201, got 500 · 2 calls · 1 server error')
    expect(lines).toContain('nothing read back')
    expect(lines).not.toContain('go to /inventory')

    // The other journey, picked: its steps, without the plumbing.
    await ui.press({ key: 'test-a' })
    lines = await texts(ui)
    expect(lines).toContain('go to /inventory')
    expect(lines).toContain('POST /api/items → 201')
    expect(lines).not.toContain('final screen captured')
    expect(lines).toContain('POST /api/items → 201 · 2 calls')
    expect(lines).toContain('/api/items/1 stored')
    expect(lines).not.toContain('Expected: 201 · Received: 500')

    // The screens themselves are a press away, in the browser.
    expect((await ui.find({ key: 'screen-a' }))?.text).toBe('view the screens ↗')

    // Another stage in the card: the journey is gone, the row is not.
    await ui.press({ key: 'stage-context' })
    expect(await texts(ui)).not.toContain('go to /inventory')
    expect(await row(ui, 'verify')).toBe('● Verify 1 of 2 journeys failed')
    await $.turn.start({ text: 'next', turnId: `next-${surface}` })
    await seen.settle()
    await ui.unmount()
  }
})

test('a browser suite that dies before its first test says why', async ($, on) => {
  const seen = host(on, () => DEAD)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const lines = await texts(ui)
  expect(lines).toContain('✗ e2e:web')
  expect(lines).toContain('  Error: http://localhost:3000 is already used')
  await ui.unmount()
})

test('a run Claude starts itself is followed while it runs, and lights verify', async ($, on) => {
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
  await $.tool.call({ tool: 'Bash', command: 'hstack prove e2e/inventory.spec.ts' })
  await seen.settle()
  expect(seen.spawned[0]?.argv.slice(2)).toEqual(['journeys', '--follow'])
  expect(seen.opened.length > 0).toBe(true)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'verify')).toBe('● Verify 1 journey passed')
  expect(await observers(ui)).toBe('ui ✓ api ✓ data ✓')
  // One journey: its title, its steps and its evidence, with nothing to pick.
  expect(await carded(ui)).toBe(VERIFY)
  expect(await ui.find({ key: 'test-a' })).toBeUndefined()
  expect(await texts(ui)).toContain('a saved item reaches the screen, the API and the store')
  expect(await texts(ui)).toContain('go to /inventory')

  // Edited after the browser looked: what it saw is no longer what is there.
  await $.tool.call(EDIT)
  await seen.settle()
  expect(await row(ui, 'verify')).toBe('○ Verify stale · 1 journey passed')
  expect(await observers(ui)).toBe('ui · api · data ·')
  await ui.unmount()
})

const RECORD = {
  trigger: 'gate', at: '2026-12-02T22:15:00.000Z', ms: 4000, ok: true, changed: 2, unavailable: [], notes: [],
  checks: [
    { name: 'lint', kind: 'lint', command: 'npm run lint', state: 'passed', ms: 900, tail: [] },
    { name: 'typecheck', kind: 'typecheck', command: 'npm run typecheck', state: 'passed', ms: 3100, tail: [] },
  ],
  proof: { state: 'passed' }, gate: { action: 'pass', maxAttempts: 3 },
}

test('a pane opened later shows the last run on record: lit if the code has not changed since', async ($, on) => {
  // A session that began before the pane, a reload, a new morning: the
  // answer to "did the checks pass" is on disk, and four grey dots is wrong.
  const seen = host(on, () => PASSING, { ...PROJECT, last: { ...RECORD, isCurrent: true }, journey: { total: 1, done: 1, tests: [SAVED], at: '2026-12-02T22:14:00.000Z', isCurrent: true } })
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'checks')).toBe('● Checks 2 checks passed')
  expect(await row(ui, 'verify')).toBe('● Verify 1 journey passed')
  expect(await observers(ui)).toBe('ui ✓ api ✓ data ✓')
  expect(await texts(ui)).toContain('verified')
  await ui.unmount()
})

test('a recorded run about code that has since changed is shown grey, with what it found', async ($, on) => {
  const seen = host(on, () => PASSING, { ...PROJECT, last: { ...RECORD, isCurrent: false }, journey: { total: 1, done: 1, tests: [SAVED], at: '2026-12-02T22:14:00.000Z', isCurrent: false } })
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'checks')).toBe('○ Checks stale · 2 checks passed')
  expect(await row(ui, 'verify')).toBe('○ Verify stale · 1 journey passed')
  expect(await texts(ui)).not.toContain('verified')
  // Nothing is current, so nothing takes the card; asked for, the old run is
  // there to read, and says it is old.
  expect(await carded(ui)).toBeUndefined()
  await ui.press({ key: 'stage-verify' })
  expect(await texts(ui)).toContain('from before the last edit')
  expect(await texts(ui)).toContain('go to /inventory')
  await ui.unmount()
})

test('what is on record never replaces a newer run the pane saw itself', async ($, on) => {
  const seen = host(on, () => FAILING, { ...PROJECT, last: { ...RECORD, at: '2026-12-02T22:00:00.000Z', isCurrent: true } })
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  await $.turn.start({ text: 'again', turnId: 't2' })
  await seen.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'checks')).toBe('● Checks 1 of 3 checks failed')
  await ui.unmount()
})

test('verify says when the gate asked for a browser run and none has happened', async ($, on) => {
  const seen = host(on, () => UNPROVED)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  expect(seen.statuses.at(-1)).toBe('asked to prove it in a browser')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'checks')).toBe('● Checks 1 check passed')
  expect(await row(ui, 'verify')).toBe('● Verify asked for a browser run')
  expect(await texts(ui)).toContain('not verified yet')
  expect(await carded(ui)).toBe(VERIFY)
  expect(await texts(ui)).toContain('The app changed and no journey has run since. Claude was asked for one.')
  await ui.unmount()
})

test('Claude is told the workflow: the checks always, the browser when the task was big enough', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
  expect(composed.sections.map(s => s.id)).toEqual(['intro', 'hstack:stages'])
  const text = composed.sections[1]?.text ?? ''
  // A workflow, in order, that Claude runs itself to close a task.
  expect(text).toMatch(/^hstack is installed\. A pane shows the person three stages — context, checks, verify —/)
  expect(text).toMatch(/Finish every task that changes code with this workflow, in order, before you report the task done\. Do it without being asked; the person should never have to run any of it\./)
  // The checks are for every change, and have one command.
  expect(text).toMatch(/\n1\. Checks — run `hstack check`\. It runs this project's checks \(lint, typecheck, test:web\) on what you changed this turn\./)
  // The browser is Claude's call, with the rule of thumb for making it, and
  // a journey written for it stays in the project as a test.
  expect(text).toMatch(/\n2\. Verify, when the task was medium or hard — if it changed what a user of the app can do or see, drive it in a browser: run the journey that covers the change with `hstack prove <journey file>` \(the journeys live under apps\/web\)\./)
  expect(text).toMatch(/If none covers it, write one with the prove skill; it stays in the project as an end-to-end test\./)
  expect(text).toMatch(/For a small change, skip this step\./)
  // What is asked in return for the freedom: the report says which it was.
  expect(text).toMatch(/\n3\. Report what you changed and what each step showed, and say plainly whether a browser checked it or not\./)
  expect(text).toMatch(/a gate runs the checks if you did not, and sends you back for a check that fails or a journey that ran and failed\./)
  // Alone, too: a live run wrote `ls e2e/ && hstack prove … | tail`, which is
  // not the command hstack approves, and the workflow stopped to ask.
  expect(text).toMatch(/Run each command exactly as written and alone: nothing before it, nothing appended, no `&&`, pipe or redirect\./)
  expect(text).toMatch(/Find a journey file with your file tools first, not inside the same command\./)
  expect(text).not.toMatch(/pre-flight|clicker|briefing|graph|\bmap\b/i)
})

test('a project that requires a browser run, or has none, is told so', async ($, on) => {
  const seen = host(on, () => PASSING, { ...PROJECT, proof: 'required' })
  await begin($, seen)
  const required = (await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })).sections[1]?.text ?? ''
  expect(required).toMatch(/\n2\. Verify — if you changed app code, drive it in a browser: run the journey that covers the change/)
  expect(required).toMatch(/`hstack check` tells you when this step is owed\./)
  expect(required).not.toMatch(/medium or hard|skip this step/)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'verify')).toBe('○ Verify no browser run yet')
  await ui.unmount()

  // Switched off, the browser is not mentioned at all: two steps.
  seen.answers.project = JSON.stringify({ ...PROJECT, proof: 'off' })
  await $.turn.start({ text: 'next', turnId: 't2' })
  await seen.settle()
  const off = (await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })).sections[1]?.text ?? ''
  expect(off).toMatch(/\n1\. Checks — /)
  expect(off).toMatch(/\n2\. Report what you changed and what each step showed\./)
  expect(off).not.toMatch(/hstack prove|browser/)
})

test('a project with nothing for hstack to do is told nothing', async ($, on) => {
  const seen = host(on, () => PASSING, { instructions: [], checks: [], journeys: [], paused: false })
  await begin($, seen)
  const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
  expect(composed.sections.map(s => s.id)).toEqual(['intro'])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'verify')).toBe('○ Verify no Playwright here')
  // No browser suite, so no observers to wait on.
  expect(await observers(ui)).toBe('')
  await ui.unmount()
})

test('an answer about the project with pieces missing costs a detail, not the pane', async ($, on) => {
  // The bug hstack's own checks caught: no `map` in the answer, and nothing drew.
  const seen = host(on, () => PASSING, { paused: false })
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  for (const id of ['context', 'checks', 'verify']) {
    expect((await row(ui, id)).length > 0).toBe(true)
    // And each can be put in the card with nothing known about it.
    await ui.press({ key: `stage-${id}` })
    expect(await carded(ui)).toBeDefined()
  }
  await ui.unmount()
})

test('there is nothing for the person to run: the pane has no run buttons', async ($, on) => {
  // Someone pressing "run journeys" out of nowhere has no task to verify.
  // Only the agent that just changed something knows what covers it.
  const seen = host(on, () => PASSING)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    for (const key of ['run', 'all', 'journeys', 'pause']) expect(await ui.find({ key })).toBeUndefined()
    // Pressing every stage starts nothing either.
    const before = seen.spawned.length
    for (const id of ['context', 'checks', 'verify']) await ui.press({ key: `stage-${id}` })
    await seen.settle()
    expect(seen.spawned.length).toBe(before)
    await ui.unmount()
  }
})

async function claudeChecks($: Engine, on: On, command: string) {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  // The command is started and held open, as a real one is while it runs.
  let finish = () => {}
  seen.hold.until = new Promise<void>(resolve => {
    finish = resolve
  })
  const running = $.tool.call({ tool: 'Bash', command })
  await seen.settle()
  expect(await row(ui, 'checks')).toBe('◐ Checks checking what this turn changed')
  expect(await texts(ui)).toContain('checking')
  expect(await carded(ui)).toBe(CHECKS)
  expect(seen.opened).toEqual(['hstack'])

  // It finishes; what it found is on the engine's record.
  seen.answers.project = JSON.stringify({ ...PROJECT, last: { ...RECORD, at: '2099-01-01T00:00:00.000Z', isCurrent: true } })
  finish()
  await running
  await seen.settle()
  expect(await row(ui, 'checks')).toBe('● Checks 2 checks passed')
  expect(await texts(ui)).toContain('✓ lint')
  // Nothing was started by the pane: the run was Claude's.
  expect(seen.spawned.length).toBe(0)
  await ui.unmount()
}

test('when Claude runs the checks itself, the stage shows them running and then what they found', async ($, on) => {
  await claudeChecks($, on, 'hstack check')
})

test('the command still answers to the name it had before the stage was called Checks', async ($, on) => {
  await claudeChecks($, on, 'hstack verify')
})

test('journeys that pass by catching a false claim are not drawn as failed', async ($, on) => {
  // hstack's own fixture tests: each makes a channel object on purpose and
  // passes because it did. Nine of those once read `api ✗ · data ✗`.
  const caught = {
    ...SAVED, id: 'c', title: 'the wire says 500: only the api channel objects',
    proof: {
      api: { calls: 2, serverErrors: 1, asserted: [{ method: 'POST', expected: 201, actual: 500, url: '/api/items?fail=1', ok: false }] },
      data: { reads: [{ method: 'GET', path: '/api/items/2', status: 404 }], stored: [{ path: '/api/items/2', status: 404, ok: false }] },
    },
  }
  const stream = ndjson(
    { ...PLAN, unavailable: [], notes: [], checks: [{ name: 'fixture', kind: 'e2e', command: 'playwright test' }] },
    { t: 'journey', name: 'fixture', total: 2, done: 1, test: SAVED },
    { t: 'journey', name: 'fixture', total: 2, done: 2, test: caught },
    { t: 'end', name: 'fixture', state: 'passed', ms: 900, tail: [], summary: '2 passed' },
    { t: 'done', action: 'pass', ok: true, failed: [], known: [], ms: 900, proof: { state: 'passed' } },
  )
  const seen = host(on, () => stream)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'verify')).toBe('● Verify 2 journeys passed')
  expect(await observers(ui)).toBe('ui ✓ api ✓ data ✓')
  expect(await texts(ui)).toContain('verified')
  // The card is on the newest journey: the one that caught its false claim.
  const lines = await texts(ui)
  expect(lines).toContain('1 false claim caught, as the test meant · 2 calls · 1 server error')
  expect(lines.some(l => l.startsWith('✗'))).toBe(false)
  await ui.unmount()
})

test('while paused, the end of a turn starts nothing', async ($, on) => {
  const seen = host(on, () => FAILING)
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: 'pause' })
  expect(seen.ran.at(-1)?.slice(2)).toEqual(['pause'])
  expect(seen.statuses.at(-1)).toBe('gate paused')
  await $.classic.Stop(STOP)
  await seen.settle()
  expect(seen.spawned.length).toBe(0)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'checks')).toBe('○ Checks gate paused')
  expect(await texts(ui)).toContain('gate paused')
  await ui.unmount()

  await $.command.run({ ...COMMAND, args: ' Resume ' })
  expect(seen.ran.at(-1)?.slice(2)).toEqual(['resume'])
})

test('/hstack opens the pane; it runs nothing', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  expect((await $.command.run({ ...COMMAND, args: '' })).text).toBe('Pane opened.')
  expect(seen.opened).toEqual(['hstack'])
  // The words that used to start a run now only open the pane.
  for (const word of ['run', 'all', 'journeys']) expect((await $.command.run({ ...COMMAND, args: word })).text).toBe('Pane opened.')
  await seen.settle()
  expect(seen.spawned.length).toBe(0)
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
  on('session.id', () => ({ value: 's1' }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...COMMAND, args: '' })
  await clock.settle()
  await $.classic.Stop(STOP)
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'checks')).toBe('● Checks the engine could not start')
  expect(await texts(ui)).toContain('failing')
  expect(await carded(ui)).toBe(CHECKS)
  expect(await texts(ui)).toContain('hstack could not start its engine. It needs Node 18 or newer on PATH.')
  await ui.unmount()
})

test('the screens are one press away: the journey opens in the browser, on the step that was pressed', async ($, on) => {
  const stream = ndjson(
    { ...PLAN, unavailable: [], notes: [], checks: [{ name: 'e2e:web', kind: 'e2e', command: 'playwright test' }] },
    { t: 'journey', name: 'e2e:web', total: 1, done: 1, test: SAVED },
    { t: 'end', name: 'e2e:web', state: 'passed', ms: 900, tail: [], summary: '1 passed' },
    { t: 'done', action: 'pass', ok: true, failed: [], known: [], ms: 900, proof: { state: 'passed' } },
  )
  const seen = host(on, () => stream)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  const viewed = () => seen.ran.filter(argv => argv.includes('view')).map(argv => argv.slice(2))

  for (const surface of SURFACES) {
    const before = viewed().length
    const ui = await $.ui.mount({ ...PANE, surface })
    await seen.settle()
    // Nothing is drawn of the page itself, and nothing is asked for until
    // the person asks: a terminal's characters are no place for a picture.
    expect(await ui.find({ key: 'screen' })).toBeUndefined()
    expect(viewed().length).toBe(before)

    // The whole journey, from the line that says a screen was recorded.
    expect((await ui.find({ key: 'screen-a' }))?.text).toBe('view the screens ↗')
    await ui.press({ key: 'screen-a' })
    expect(viewed().at(-1)).toEqual(['view', '--open', '--test', 'a'])

    // Or from a step: the page opens on the screen that step left.
    expect((await ui.find({ key: 'step-a-2' }))?.text.replace(/\s+/g, ' ').trim()).toBe('2 click "Save"')
    await ui.press({ key: 'step-a-2' })
    expect(viewed().at(-1)).toEqual(['view', '--open', '--test', 'a', '--step', '2'])
    await ui.unmount()
  }
})

test('the context window is a bar at the top of the pane, and follows the session', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  const bar = async (ui: Drawing) => {
    const all = await texts(ui)
    const at = all.indexOf('context ')
    return at < 0 ? undefined : { filled: all[at + 1]?.length ?? 0, empty: all[at + 2]?.length ?? 0, figures: all[at + 3] }
  }

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const drawn = await bar(ui)
    expect(drawn?.figures).toBe(' 34% · 68k of 200k')
    // A third of the way along, in whatever room the figures leave.
    expect(drawn !== undefined && Math.abs(drawn.filled / (drawn.filled + drawn.empty) - 0.34) < 0.03).toBe(true)
    expect(drawn !== undefined && 'context '.length + drawn.filled + drawn.empty + ' 34% · 68k of 200k'.length).toBe(60)
    await ui.unmount()
  }

  // The window fills as the turn goes; the bar is read again when it ends.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  Object.assign(seen.context, { tokens: 1_840_000, window: 2_000_000, percent: 92 })
  await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 1200, isAborted: false, reason: 'answer' })
  await seen.settle()
  expect((await bar(ui))?.figures).toBe(' 92% · 1.8M of 2M')
  await ui.unmount()

  // A pane too narrow for the figures keeps the bar and the percentage.
  const narrow = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 30 }, surface: 'terminal' })
  expect((await bar(narrow))?.figures).toBe(' 92%')
  await narrow.unmount()
})

test('no reading of the context window, no bar', async ($, on) => {
  const seen = host(on, () => PASSING)
  Object.assign(seen.context, { tokens: undefined, percent: undefined })
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await texts(ui)).not.toContain('context ')
  await ui.unmount()
})

test('the pane takes the whole window on a press', async ($, on) => {
  const stream = ndjson(
    { ...PLAN, unavailable: [], notes: [], checks: [{ name: 'e2e:web', kind: 'e2e', command: 'playwright test' }] },
    { t: 'journey', name: 'e2e:web', total: 1, done: 1, test: SAVED },
    { t: 'end', name: 'e2e:web', state: 'passed', ms: 900, tail: [], summary: '1 passed' },
    { t: 'done', action: 'pass', ok: true, failed: [], known: [], ms: 900, proof: { state: 'passed' } },
  )
  const seen = host(on, () => stream)
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: '' })
  await $.classic.Stop(STOP)
  await seen.settle()
  // Opened by a run or by /hstack, it takes the dock: its width there is the
  // person's to drag, and nothing is asked of it.
  expect(seen.opens.every(o => o.columns === undefined && o.placement === undefined)).toBe(true)

  const docked = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await docked.find({ key: 'full' }))?.text).toBe('full window')
  await docked.press({ key: 'full' })
  expect(seen.opens.at(-1)).toEqual({ placement: 'full' })
  await docked.unmount()

  // Seated so, the pane is laid out for the window: the stages in a rail,
  // the card filling the rest, with the journey in it.
  const whole = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'full', bodyColumns: 180, scroll: { offset: 0, bodyRows: 50 } }, surface: 'terminal' })
  expect(await carded(whole)).toBe(VERIFY)
  expect(await whole.find({ key: 'full' })).toBeUndefined()
  // The engine's own row names the pane there and says how to leave.
  expect(await texts(whole)).not.toContain('hstack')
  expect(await row(whole, 'verify')).toBe('● Verify 1 journey passed')
  expect((await whole.find({ key: 'screen-a' }))?.text).toBe('view the screens ↗')
  await whole.unmount()
})

test('with the whole window the card fills it, whatever has or has not happened', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  // Nothing has run: docked, there is no card. The first full-window layout
  // kept that — four rows in the corner of an empty screen.
  const whole = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'full', bodyColumns: 200, scroll: { offset: 0, bodyRows: 56 } }, surface: 'terminal' })
  expect(await carded(whole)).toBe(CONTEXT)
  expect(await fileRow(whole, 1)).toBe('repo CLAUDE.md')
  // The bar runs the width of the window, with the verdict's place at its end.
  const all = await texts(whole)
  const at = all.indexOf('context ')
  expect('context '.length + (all[at + 1]?.length ?? 0) + (all[at + 2]?.length ?? 0) + (all[at + 3]?.length ?? 0)).toBe(200)
  // Another stage takes the card, as docked; pressing the one shown falls
  // back to the context rather than to nothing.
  await whole.press({ key: 'stage-checks' })
  expect(await carded(whole)).toBe(CHECKS)
  await whole.press({ key: 'stage-checks' })
  expect(await carded(whole)).toBe(CONTEXT)
  await whole.unmount()

  // A window too narrow to divide is drawn as the dock is: one column.
  const slim = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'full', bodyColumns: 80, scroll: { offset: 0, bodyRows: 40 } }, surface: 'terminal' })
  expect(await row(slim, 'context')).toBe('● Context 2 CLAUDE.md layers')
  await slim.unmount()
})

/** The editor's field, whatever address it is under now: it is drawn anew after each Enter. */
const editor = async (ui: Drawing) => {
  for (let n = 0; n < 40; n += 1) if ((await ui.find({ key: `editor-${n}` })) !== undefined) return `editor-${n}`
  return undefined
}
type Typing = Drawing & { input: (target: { key: string; text: string; kind?: 'change' | 'submit' }) => Promise<unknown> }
/** Type into the editor and press Enter — or, with `change`, only type. */
const type = async (ui: Typing, text: string, kind?: 'change') => ui.input({ key: (await editor(ui)) ?? 'editor-0', text, ...(kind !== undefined ? { kind } : {}) })


test('the CLAUDE.md part lists the files that are loaded, a line each: where each comes from, what it costs, and which file', async ($, on) => {
  const seen = host(on, () => PASSING)
  seen.windowFiles.on = true
  await begin($, seen)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'stage-context' })
    await seen.settle()
    expect(await row(ui, 'context')).toBe('● Context 2 CLAUDE.md layers')
    // What Claude Code says it loads, under the name it gives where each
    // came from — the memory it keeps among them, which is no CLAUDE.md and
    // was not shown — and then the layer on disk it has not listed.
    expect(await fileRow(ui, 0)).toBe('Project 2k /repo/CLAUDE.md')
    expect(await fileRow(ui, 1)).toBe('AutoMem 500 ~/…/memory/MEMORY.md')
    expect(await fileRow(ui, 2)).toBe('global ~/.claude/CLAUDE.md')
    expect(await ui.find({ key: 'edit-3' })).toBeUndefined()
    // A line each: no file is drawn out in the card.
    expect(await ui.find({ key: 'contents-0' })).toBeUndefined()
    const lines = await texts(ui)
    expect(lines.some(t => t.includes('Lead with the answer.'))).toBe(false)
    // And the rest of what the agent is working from, as /context names it.
    expect(lines).toContain('in the window: messages 41k, system tools 18k, memory files 2k')
    await ui.press({ key: 'stage-context' })
    await ui.unmount()
  }
})

/** What hstack's own editor is showing: its rows of text, top to bottom. */
const shownIn = async (ui: Drawing) => (await (ui as Drawing & { findAll: (q: { type: 'Text'; in: string }) => Promise<{ text: string }[]> }).findAll({ type: 'Text', in: 'editor' })).map(t => t.text)
/** Type as a person does: a key for each character, Enter for each new line. */
const keys = async (ui: { key: (e: { key: string }) => Promise<void> }, text: string) => {
  for (const ch of text) await ui.key({ key: ch === '\n' ? 'return' : ch })
}

test('a layer is edited where it is read, in an editor of hstack\'s own: Enter is a new line, ctrl+s saves', async ($, on) => {
  const seen = host(on, () => PASSING)
  // A file with a line far wider than the card: the surface's own text field
  // collapsed on these to one truncated line over a blank box.
  const long = '- Lead with the answer. No preamble, no restating my question, no announcing what you are about to do, and no closing pep talk either.'
  seen.disk.set('/repo/CLAUDE.md', { text: `# Project\n\n${long}\n`, version: 7 })
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'stage-context' })
  await seen.settle()

  // Each layer has its own way in; the one in view also answers to `e`.
  expect(await fileRow(ui, 0)).toBe('global ~/.claude/CLAUDE.md')
  const opens = seen.opens.length
  await ui.press({ key: 'edit-1' })
  expect(await ui.find({ key: 'editor' })).toBeDefined()
  expect(await ui.find({ key: 'contents-1' })).toBeUndefined()
  // The pane takes the window and the keyboard as it opens the editor: a
  // docked pane cannot be given the keys for an editor of its own, and
  // without them a mouse press on "edit" left every letter typed going to
  // the prompt box — where Enter sent it to Claude.
  expect(seen.opens.slice(opens)).toEqual([{ placement: 'full', focus: true }])

  // The whole file is there, the long line wrapped onto rows, none cut off.
  const rows = await shownIn(ui)
  expect(rows[0]).toBe('# Project')
  expect(rows.filter(r => long.includes(r.trim()) && r.trim() !== '').map(r => r.trim()).join(' ')).toBe(long)
  expect(rows.some(r => r.includes('…'))).toBe(false)

  // Its keys are vi's: it opens in normal mode, where a letter is a command
  // and types nothing…
  await ui.key({ key: 'pagedown' })
  await keys(ui, 'hjjl')
  expect((await shownIn(ui)).some(r => r.includes('not saved'))).toBe(false)
  // …and `i` is where typing begins. It changes nothing on disk, and Enter
  // is a new line — not a save.
  await keys(ui, 'iNever use npm.\nUse pnpm.')
  expect(seen.written).toEqual([])
  expect((await shownIn(ui)).some(r => r.includes('-- INSERT --'))).toBe(true)
  expect((await shownIn(ui)).some(r => r.includes('5/5 · not saved'))).toBe(true)

  // ctrl+s saves what is in the editor, against the version that was read —
  // after a copy of the file as it stood has been kept.
  await ui.key({ key: 's', ctrl: true })
  expect(seen.ran.filter(argv => argv.includes('keep')).map(argv => argv.slice(2))).toEqual([['keep', '/repo/CLAUDE.md']])
  expect(seen.written).toEqual([{ path: '/repo/CLAUDE.md', text: `# Project\n\n${long}\nNever use npm.\nUse pnpm.\n`, ifVersion: 7 }])
  expect(await texts(ui)).toContain('saved · 6 lines · the version before is kept')
  // What is on screen is what is on disk, and the editor says so.
  expect((await shownIn(ui)).some(r => r.includes('not saved'))).toBe(false)

  // Saved again with nothing changed, nothing is written.
  await ui.key({ key: 's', ctrl: true })
  expect(seen.written.length).toBe(1)
  expect(await texts(ui)).toContain('no changes to save')

  // Backspace, the arrows and a click do what they do anywhere.
  await keys(ui, '!!')
  await ui.key({ key: 'backspace' })
  await ui.key({ key: 'left' })
  await ui.key({ key: 'right' })
  await ui.pointer({ type: 'down', x: 2, y: 0, button: 'left' })
  await keys(ui, 'X')
  expect((await shownIn(ui))[0]).toBe('# XProject')
  await ui.key({ key: 'backspace' })
  expect((await shownIn(ui))[0]).toBe('# Project')

  // Something else changes the file — Claude, or another editor. The next
  // save does not land on top of that change, and says why.
  seen.disk.set('/repo/CLAUDE.md', { text: 'changed by Claude\n', version: 12 })
  await ui.key({ key: 's', ctrl: true })
  expect(seen.disk.get('/repo/CLAUDE.md')?.text).toBe('changed by Claude\n')
  expect(await texts(ui)).toContain('not saved: the file changed on disk since it was opened. Save again to overwrite it.')
  // Saving again is the decision to overwrite; what was typed was never lost.
  await ui.key({ key: 's', ctrl: true })
  expect(seen.disk.get('/repo/CLAUDE.md')?.text).toBe(`# Project\n\n${long}\nNever use npm.\nUse pnpm.!\n`)

  // A turn starting, or a check failing, does not take the card from
  // someone who is typing in it.
  await $.turn.start({ text: 'next', turnId: 't9' })
  await seen.settle()
  expect(await ui.find({ key: 'editor' })).toBeDefined()

  // The person's own editor is one press away, and so is reading it again:
  // what was saved is what is shown.
  await ui.press({ key: 'open-file' })
  expect(seen.ran.at(-1)).toEqual(['open', '/repo/CLAUDE.md'])
  await ui.post({ kind: 'done', path: '/repo/CLAUDE.md', text: seen.disk.get('/repo/CLAUDE.md')?.text ?? '', isDirty: false })
  expect(await ui.find({ key: 'editor' })).toBeUndefined()
  // Done: the window is given back, to the seat the pane had.
  expect(seen.opens.at(-1)).toEqual({})
  // The card is the list of files again, a line each; what was saved is on disk.
  expect(await fileRow(ui, 1)).toBe('repo CLAUDE.md')
  expect(seen.disk.get('/repo/CLAUDE.md')?.text).toBe(`# Project\n\n${long}\nNever use npm.\nUse pnpm.!\n`)
  await ui.unmount()
})

test('a save that would empty a file, or cut most of it, is refused once; nothing is written without a copy; and a save can be undone', async ($, on) => {
  // A person's global CLAUDE.md was found empty after the first editor had
  // been used on it. These are the things that would have stopped that,
  // whatever editor asks for the save.
  const seen = host(on, () => PASSING)
  const long = Array.from({ length: 60 }, (_, i) => `- rule ${i + 1}: lead with the answer`).join('\n') + '\n'
  const path = '/Users/someone/.claude/CLAUDE.md'
  seen.disk.set(path, { text: long, version: 3 })
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'stage-context' })
  await seen.settle()
  await ui.press({ key: 'edit-0' })
  const save = (text: string) => ui.post({ kind: 'save', path, text })

  // An empty text: not saved, and said why.
  await save('')
  expect(seen.written).toEqual([])
  expect(seen.disk.get(path)?.text).toBe(long)
  expect(await texts(ui)).toContain('not saved: this would empty the file. Save again to really do that.')
  // Most of the file gone is asked about the same way.
  await save('- rule 1: lead with the answer')
  expect(seen.written).toEqual([])
  expect(await texts(ui)).toContain('not saved: this would cut the file from 61 lines to 2. Save again to really do that.')

  // No copy, no write.
  seen.keeping.fails = true
  await save(long.replace('rule 1:', 'rule one:'))
  expect(seen.written).toEqual([])
  expect(await texts(ui)).toContain('not saved: a copy of the file as it stands could not be kept first.')
  seen.keeping.fails = false

  // An ordinary change is saved, and one press puts the file back.
  await save(long.replace('rule 1:', 'rule one:'))
  expect(seen.disk.get(path)?.text).toBe(long.replace('rule 1:', 'rule one:'))
  expect((await ui.find({ key: 'undo' }))?.text).toBe('undo the save')
  await ui.press({ key: 'undo' })
  expect(seen.disk.get(path)?.text).toBe(long)
  expect(await texts(ui)).toContain('undone: the file is as it was before the save')
  // The editor takes the file as it now is, not what it held before.
  expect((await shownIn(ui))[0]).toBe('- rule 1: lead with the answer')

  // The same text saved twice is a decision: the file is emptied, with a
  // copy kept, and can still be put back.
  await save('')
  await save('')
  expect(seen.disk.get(path)?.text).toBe('')
  await ui.press({ key: 'undo' })
  expect(seen.disk.get(path)?.text).toBe(long)
  await ui.unmount()
})

test('what was typed and not saved is still there when the layer is edited again', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'stage-context' })
  await seen.settle()
  await ui.press({ key: 'edit-1' })
  // Leaving with something typed: nothing is written, and nothing is lost.
  await ui.post({ kind: 'done', path: '/repo/CLAUDE.md', text: 'half a thought', isDirty: true })
  expect(seen.written).toEqual([])
  expect(await ui.find({ key: 'editor' })).toBeUndefined()
  await ui.press({ key: 'edit-1' })
  expect(await texts(ui)).toContain('unsaved changes from before are still here')
  expect((await shownIn(ui))[0]).toBe('half a thought')
  await ui.post({ kind: 'done', path: '/repo/CLAUDE.md', text: 'half a thought', isDirty: true })
  await ui.unmount()

  // A layer that cannot be read says so, and offers no editor for it.
  seen.disk.delete('/Users/someone/.claude/CLAUDE.md')
  await $.tool.call({ tool: 'Write', file_path: '/Users/someone/.claude/CLAUDE.md', content: 'x' })
  await seen.settle()
  const after = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await seen.settle()
  expect(await texts(after)).toContain('~/.claude/CLAUDE.md: This file could not be read.')
  await after.unmount()
})

test('where a surface cannot run the editor, its own text field is used, and is a new field after every Enter', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  await ui.press({ key: 'stage-context' })
  await seen.settle()
  await ui.press({ key: 'edit-1' })
  expect(await editor(ui)).toBe('editor-0')
  await type(ui, '# Project\n\nUse pnpm.\nNever use npm.')
  expect(seen.written).toEqual([{ path: '/repo/CLAUDE.md', text: '# Project\n\nUse pnpm.\nNever use npm.\n', ifVersion: 7 }])
  // The surface empties a field that has been submitted, and gives it its
  // text again only as a new field. The first version left the emptied one
  // on screen over a file that was not empty, and the next Enter saved the
  // emptiness: that is how a global CLAUDE.md came to be zero bytes long.
  expect(await editor(ui)).toBe('editor-1')
  expect(((await ui.find({ key: 'editor-1' })) as { props?: { value?: string } } | undefined)?.props?.value).toBe('# Project\n\nUse pnpm.\nNever use npm.\n')
  // And an Enter on an emptied field is refused, not saved.
  await type(ui, '')
  expect(seen.written.length).toBe(1)
  await ui.press({ key: 'files' })
  expect(await editor(ui)).toBeUndefined()
  await ui.unmount()
})

test('a browser run that was the agent to skip is not drawn as one that was asked for', async ($, on) => {
  // The checks pass; the app changed and no journey ran; and here that is
  // Claude's call. The gate let the turn end, so nothing is owed.
  const skipped = ndjson(
    { ...PLAN, unavailable: [], notes: [], checks: PLAN.checks.slice(0, 1) },
    { t: 'end', name: 'lint', state: 'passed', ms: 900, tail: [] },
    { t: 'done', action: 'pass', ok: true, failed: [], known: [], ms: 900, proof: { state: 'none', where: 'apps/web' } },
  )
  const seen = host(on, () => skipped)
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'checks')).toBe('● Checks 1 check passed')
  expect(await row(ui, 'verify')).toBe('○ Verify not run · optional')
  expect(await texts(ui)).toContain('checked')
  expect(await texts(ui)).not.toContain('not verified yet')
  // The card is about what ran, not about what was skipped.
  expect(await carded(ui)).toBe(CHECKS)
  await ui.unmount()
})

test('where a browser run is required, a check that found none says it is owed', async ($, on) => {
  const owed = ndjson(
    { ...PLAN, unavailable: [], notes: [], checks: PLAN.checks.slice(0, 1) },
    { t: 'end', name: 'lint', state: 'passed', ms: 900, tail: [] },
    { t: 'done', action: 'pass', ok: true, failed: [], known: [], ms: 900, proof: { state: 'none', where: 'apps/web' } },
  )
  const seen = host(on, () => owed, { ...PROJECT, proof: 'required' })
  await begin($, seen)
  await $.classic.Stop(STOP)
  await seen.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await row(ui, 'verify')).toBe('● Verify asked for a browser run')
  expect(await texts(ui)).toContain('not verified yet')
  await ui.unmount()
})

test('a new session gets the command and nothing else, until /hstack is typed in it', async ($, on) => {
  const seen = host(on, () => FAILING)
  const compose = async () => (await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })).sections.map(s => s.id)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await seen.settle()
  // Nothing was run to look the project over, nothing opened, nothing said
  // to the person, and not a word added to what Claude is told.
  expect([seen.ran.length, seen.opened.length, seen.statuses.length]).toEqual([0, 0, 0])
  expect(await compose()).toEqual(['intro'])

  // A prompt, an edit, a check Claude happens to run, the end of the turn —
  // one that would be sent back if hstack were on. Nothing of hstack's moves.
  await $.turn.start({ text: 'do it', turnId: 't1' })
  await $.tool.call(EDIT)
  await $.tool.call({ tool: 'Bash', command: 'hstack check' })
  await $.classic.Stop(STOP)
  await seen.settle()
  expect([seen.spawned.length, seen.ran.length, seen.opened.length, seen.statuses.length]).toEqual([0, 0, 0, 0])

  // `/hstack`, typed here: on, for this session — and marked so on disk,
  // where the hooks Claude Code runs by itself look.
  expect((await $.command.run({ ...COMMAND, args: '' })).text).toBe('hstack is on in this session, from the next prompt. Pane opened.')
  await seen.settle()
  expect(seen.ran.some(argv => argv.slice(2).join(' ') === 'on --session s1')).toBe(true)
  expect(seen.opened).toEqual(['hstack'])
  expect(await compose()).toEqual(['intro', 'hstack:stages'])
  await $.classic.Stop(STOP)
  await seen.settle()
  expect(seen.spawned[0]?.argv.slice(2)).toEqual(['gate', '--prerun', '--session', 's1', '--ndjson'])

  // And `/hstack off`: as it was before.
  expect((await $.command.run({ ...COMMAND, args: 'off' })).text).toBe('hstack is off in this session. /hstack switches it back on.')
  expect(seen.ran.at(-1)?.slice(2)).toEqual(['off', '--session', 's1'])
  const spawned = seen.spawned.length
  await $.classic.Stop(STOP)
  await seen.settle()
  expect(seen.spawned.length).toBe(spawned)
  expect(await compose()).toEqual(['intro'])
})

const BAND = {
  plugin: 'hstack',
  component: 'AbovePrompt',
  requestId: 'band',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

test('one word above the prompt opens hstack at any moment: the pane at once, the rest when the turn in the way has ended — and the word is gone while the pane is on screen', async ($, on) => {
  const seen = host(on, () => FAILING)
  const isOnDisk = () => seen.ran.some(argv => argv.slice(2).join(' ') === 'on --session s1')
  const word = async (ui: Drawing) => (await ui.find({ key: 'summon' }))?.text
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await seen.settle()

  // Claude is answering: `/hstack` typed now would wait for the answer to end.
  await $.turn.start({ text: 'do it', turnId: 't1' })
  const busy = await $.ui.mount({ ...BAND, props: { ...BAND.props, isWorking: true }, surface: 'terminal' })
  expect(await word(busy)).toBe('hstack')
  await busy.press({ key: 'summon' })
  await seen.settle()
  // The pane is up, and the word with nothing left to ask for is gone.
  expect(seen.opened).toEqual(['hstack'])
  expect(await word(busy)).toBeUndefined()
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await texts(pane)).toContain('on when this turn ends')
  await pane.unmount()
  // The turn it never saw start is not its to judge: not on yet, no gate at its end.
  expect(isOnDisk()).toBe(false)
  await $.tool.call(EDIT)
  await $.classic.Stop(STOP)
  await seen.settle()
  expect(seen.spawned.length).toBe(0)
  // The turn ends: on, as `/hstack` typed here would have it.
  await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 1200, isAborted: false, reason: 'answer' })
  await seen.settle()
  expect(isOnDisk()).toBe(true)
  expect(seen.opened).toEqual(['hstack'])
  await $.classic.Stop(STOP)
  await seen.settle()
  expect(seen.spawned[0]?.argv.slice(2)).toEqual(['gate', '--prerun', '--session', 's1', '--ndjson'])
  await busy.unmount()

  // The pane out of sight — behind another, here: the word is back, and brings the pane back.
  seen.seat.stuck = true
  const idle = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await word(idle)).toBe('hstack')
  const before = seen.opened.length
  await idle.press({ key: 'summon' })
  await seen.settle()
  // Taken down and seated again, as `/hstack` does with a pane stuck out of sight.
  expect([seen.closed.length, seen.opened.length - before]).toEqual([1, 2])
  expect(await word(idle)).toBeUndefined()
  await idle.unmount()

  // Off, and nothing in the way: one press is the whole of `/hstack`.
  await $.command.run({ ...COMMAND, args: 'off' })
  seen.ran.length = 0
  const fresh = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await word(fresh)).toBe('hstack')
  await fresh.press({ key: 'summon' })
  await seen.settle()
  expect(isOnDisk()).toBe(true)
  expect(await word(fresh)).toBeUndefined()
  await fresh.unmount()
  // A survey has the band: hstack's word stays out of it.
  await $.command.run({ ...COMMAND, args: 'off' })
  const survey = await $.ui.mount({ ...BAND, props: { ...BAND.props, hasSurvey: true }, surface: 'terminal' })
  expect(await word(survey)).toBeUndefined()
  await survey.unmount()
})

test('/hstack says whether the pane is drawn: the engine\'s reason when it is not, and a pane stuck out of sight is taken down and seated again', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  // Drawn: said in two words, and nothing is taken down to say it.
  expect((await $.command.run({ ...COMMAND, args: '' })).text).toBe('Pane opened.')
  expect(seen.closed).toEqual([])

  // Open in the engine's record, shown nowhere — the pane a long session was
  // left with, to which "/hstack" answered "Pane opened." twice. It is taken
  // down and asked for again, and only then called opened.
  seen.seat.stuck = true
  const before = seen.opened.length
  expect((await $.command.run({ ...COMMAND, args: '' })).text).toBe('Pane opened.')
  expect(seen.closed.length).toBe(1)
  expect(seen.opened.length).toBe(before + 2)

  // Nothing here draws panes: the engine's own reason, not "opened".
  seen.seat.reason = 'no-surface: no page is attached to this session'
  expect((await $.command.run({ ...COMMAND, args: '' })).text).toBe('The pane is open, but nothing is drawing it here: no-surface: no page is attached to this session')
  // The same is said by the other forms of the command that open the pane.
  expect((await $.command.run({ ...COMMAND, args: 'context off' })).text).toBe("Live context is off: the conversation is the engine's alone again. The pane is open, but nothing is drawing it here: no-surface: no page is attached to this session")
})


// ── the voice and the sleep

/**
 * A text-to-speech server on 127.0.0.1:5151, as the person's own answers:
 * what it was asked, in order, and its status after each.
 */
function voiceServer(on: On, opts: { isUp?: boolean } = {}) {
  const asked: { path: string; query: Record<string, string>; body?: string }[] = []
  const now = { state: 'idle', para: 0, total: 0, rate: 1.25, preview: '', id: '' }
  on('http.fetch', (_, e) => {
    if (opts.isUp === false) throw new Error('connect ECONNREFUSED 127.0.0.1:5151')
    const url = new URL(e.url)
    const query: Record<string, string> = {}
    url.searchParams.forEach((value, key) => {
      query[key] = value
    })
    const body = typeof e.init?.body === 'string' ? e.init.body : undefined
    asked.push({ path: url.pathname, query, ...(body !== undefined && body !== '' ? { body } : {}) })
    if (url.pathname === '/speak') {
      const paras = (JSON.parse(body ?? '{}') as { paras: string[] }).paras
      const start = Number(query.start ?? 0)
      Object.assign(now, { state: 'speaking', para: start, total: paras.length, preview: (paras[start] ?? '').split(/\s+/).slice(0, 8).join(' '), id: query.id ?? '' })
    }
    if (url.pathname === '/stop') now.state = 'idle'
    if (url.pathname === '/rate') now.rate = Number(query.value)
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(now) } }
  })
  return { asked, now }
}

const REPLY = '## Done\n\nThe first paragraph says what changed.\n\n- one point\n- another point\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\nThe last paragraph.'

test('a reply is cut where a person would point: paragraphs, headings, each item of a list, a fenced block whole', () => {
  expect(units(REPLY).map(u => u.text)).toEqual(['## Done', 'The first paragraph says what changed.', '- one point', '- another point', '```ts\nconst a = 1\n\nconst b = 2\n```', 'The last paragraph.'])
  // A blank line before a piece is kept, so the reply is spaced as it was; a list's items stay together.
  expect(units(REPLY).map(u => u.gap)).toEqual([false, true, true, false, true, true])
  // A table is one piece; an item's own continuation stays with it.
  expect(units('| a | b |\n|---|---|\n| 1 | 2 |').length).toBe(1)
  expect(units('1. first\n   still first\n2. second').map(u => u.text)).toEqual(['1. first\n   still first', '2. second'])
})

test('with a voice server here, one player row: play reads the last reply, pause keeps the place, play carries on there — even after a newer reply', async ($, on) => {
  const seen = host(on, () => PASSING)
  const voice = voiceServer(on)
  const said = [{ role: 'user' as const, text: 'go', toolUses: [] }, { role: 'assistant' as const, text: REPLY, toolUses: [] }]
  on('session.messages', () => ({ value: [...said] }))
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const label = async (key: string) => ((await ui.find({ key }))?.text ?? '').trim()
  // Shapes, not words: back, play, on, the speed; no session id, no hotkey letters.
  expect([await label('voice-back'), await label('voice-play'), await label('voice-next'), await label('voice-rate')]).toEqual(['◁', '▶', '▷', '1.25×'])
  expect((await texts(ui)).some(t => /e39726ce|s1\b|Read|Stop|¶/.test(t))).toBe(false)

  await ui.press({ key: 'voice-play' })
  const spoke = voice.asked.find(a => a.path === '/speak')
  expect(spoke?.query).toEqual({ split: 'json', id: idOf('s1', REPLY), start: '0' })
  expect(JSON.parse(spoke?.body ?? '{}').paras).toEqual(units(REPLY).map(u => u.text))
  expect(await label('voice-play')).toBe('‖')
  await ui.press({ key: 'voice-next' })
  expect(voice.asked.filter(a => a.path === '/speak').at(-1)?.query.start).toBe('1')

  // Pause, then a newer reply arrives: play carries on with what was paused, where it was paused.
  await ui.press({ key: 'voice-play' })
  expect(voice.asked.at(-1)?.path).toBe('/stop')
  expect(await label('voice-play')).toBe('▶')
  said.push({ role: 'user' as const, text: 'more', toolUses: [] }, { role: 'assistant' as const, text: 'A newer reply.', toolUses: [] })
  await ui.press({ key: 'voice-play' })
  const resumed = voice.asked.filter(a => a.path === '/speak').at(-1)
  expect(resumed?.query).toEqual({ split: 'json', id: idOf('s1', REPLY), start: '1' })

  // The speed steps through its list, one press each.
  await ui.press({ key: 'voice-rate' })
  expect(voice.asked.filter(a => a.path === '/rate').at(-1)?.query.value).toBe('1.5')
  expect(await label('voice-rate')).toBe('1.5×')

  // With the whole window the rows stand in a rail: the player fits it, on one line.
  await ui.unmount()
  for (const bodyColumns of [120, 200]) {
    const whole = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, placement: 'full', bodyColumns } })
    const rail = Math.max(44, Math.min(60, Math.round(bodyColumns * 0.3)))
    const bar = ((await whole.find({ key: 'voice-bar' }))?.text ?? '').trim()
    expect(bar.length).toBeGreaterThan(5)
    expect(2 + 3 + 3 + 3 + '1.5×'.length + 5 + bar.length).toBeLessThanOrEqual(rail)
    await whole.unmount()
  }
})

test('a paragraph of a reply in the conversation, clicked, is read from there; with no voice server the conversation is drawn as ever', async ($, on) => {
  const seen = host(on, () => PASSING)
  const voice = voiceServer(on)
  await begin($, seen)
  const message = { plugin: 'hstack', component: 'AssistantMessage', props: { text: REPLY, isFirstOfReply: true }, surface: 'terminal' } as const
  const ui = await $.ui.mount(message)
  const id = idOf('s1', REPLY)
  // Each paragraph keeps its own drawing; its button floats over it.
  expect((await ui.find({ key: `read-${id}-1` }))?.text.trim()).toBe('▶')
  expect((await ui.findAll({ type: 'Markdown' } as never)).map((m: { props?: { text?: string } }) => m.props?.text)).toEqual(units(REPLY).map(u => u.text))
  await ui.press({ key: `read-${id}-4` })
  expect(voice.asked.at(-1)?.query).toEqual({ split: 'json', id, start: '4' })
  // The paragraph being read keeps its button showing, as a stop; the drawing is not refused for it.
  await ui.redraw()
  expect((await ui.find({ key: `read-${id}-4` }))?.text.trim()).toBe('‖')
  expect(await ui.keepsBeneath()).toBe(false)
  await ui.press({ key: `read-${id}-4` })
  expect(voice.asked.at(-1)?.path).toBe('/stop')
  await ui.unmount()

  // A summary of what the model wrote between tools is not a reply to read.
  const summary = await $.ui.mount({ ...message, props: { ...message.props, isSummary: true } })
  expect(await summary.keepsBeneath()).toBe(true)
  await summary.unmount()
})

test('with no voice server answering, there is no Read row and the conversation is the engine’s own', async ($, on) => {
  const seen = host(on, () => PASSING)
  voiceServer(on, { isUp: false })
  await begin($, seen)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ key: 'voice-play' })).toBeUndefined()
  const ui = await $.ui.mount({ plugin: 'hstack', component: 'AssistantMessage', props: { text: REPLY, isFirstOfReply: true }, surface: 'terminal' })
  expect(await ui.keepsBeneath()).toBe(true)
})

test('before /hstack, nothing of the voice: no row, no clickable paragraphs, no request to the server', async ($, on) => {
  host(on, () => PASSING)
  const voice = voiceServer(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'hstack', component: 'AssistantMessage', props: { text: REPLY, isFirstOfReply: true }, surface: 'terminal' })
  expect(await ui.keepsBeneath()).toBe(true)
  expect(voice.asked).toEqual([])
})

test('the moon runs cc-sleep for this session where it is installed, and is the only control where no voice answers', async ($, on) => {
  const seen = host(on, () => PASSING)
  voiceServer(on, { isUp: false })
  // Found on PATH, as the person's own is.
  seen.answers.sleep = '/Users/someone/.local/bin/cc-sleep\n'
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'sleep-arm' }))?.text.trim()).toBe('☾')
  expect(await ui.find({ key: 'voice-play' })).toBeUndefined()
  await ui.press({ key: 'sleep-arm' })
  expect(seen.spawned.at(-1)?.argv).toEqual(['/Users/someone/.local/bin/cc-sleep', 's1'])
})

test('with no cc-sleep on PATH there is no Sleep row', async ($, on) => {
  const seen = host(on, () => PASSING)
  voiceServer(on, { isUp: false })
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'sleep-arm' })).toBeUndefined()
})

// ── the team

/** A claude-relay hub, as its routes answer: what was asked of it, and who it says is in the room. */
function relayHub(on: On) {
  const asked: { path: string; method: string; auth?: string; body?: string }[] = []
  // Who the hub says is listening; a session that joins is added by the test that needs it.
  const peers = ['bob']
  // What the room already holds, as its history route answers.
  const history: object[] = [{ id: 5, room: 'main', from: 'bob', text: 'old', ts: 0 }]
  on('http.fetch', (_, e) => {
    const url = new URL(e.url)
    const headers = (e.init?.headers ?? {}) as Record<string, string>
    asked.push({ path: url.pathname + url.search, method: e.init?.method ?? 'GET', ...(headers.authorization ? { auth: headers.authorization } : {}), ...(typeof e.init?.body === 'string' ? { body: e.init.body } : {}) })
    const text = url.pathname.endsWith('/peers') ? JSON.stringify({ peers }) : url.pathname.endsWith('/messages') && e.init?.method === 'POST' ? JSON.stringify({ id: 8 }) : JSON.stringify(history)
    return { value: { status: 200, ok: true, headers: {}, text } }
  })
  return { asked, peers, history }
}

const sse = (...msgs: object[]) => ': connected\n\n' + msgs.map(m => `id: 1\ndata: ${JSON.stringify(m)}\n\n`).join('')

test('/hstack team join: saved owner-only, listened to with the secret kept off the command line; a teammate’s card is kept — never a turn — and this session publishes its own', async ($, on) => {
  const card = { goal: 'Add the reset endpoint', branch: 'reset-api', files: ['api/reset.ts'] }
  const seen = host(on, argv => (argv[0] === 'curl' ? sse({ id: 6, room: 'main', from: 'bob', text: `[brain] ${JSON.stringify(card)}`, ts: 1 }, { id: 7, room: 'main', from: 'tiger', text: 'my own echo', ts: 2 }) : PASSING))
  const hub = relayHub(on)
  const submitted: string[] = []
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  const registered: string[] = []
  on('tool.register', (_, e) => {
    registered.push(e.name)
    return { value: { tool: `mcp__hstack__${e.name}` } } as never
  })
  await begin($, seen)

  const answer = (await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790/ s3cret-Key main' })).text
  await seen.settle()
  expect(answer).toContain('Joined room main as tiger with bob.')
  // Saved where claude-relay keeps it, through a shell that writes owner-only.
  expect(seen.ran.find(a => a.join(' ').includes('umask 077'))).toBeDefined()
  expect(seen.stdins.some(t => t === 'RELAY_URL=http://10.0.0.2:8790\nRELAY_SECRET=s3cret-Key\nRELAY_NAME=tiger\nRELAY_ROOM=main\n')).toBe(true)
  // Listening: curl reads its header and URL from stdin, so the secret is in no argument list.
  expect(seen.spawned.find(s => s.argv[0] === 'curl')?.argv).toEqual(['curl', '-sN', '--fail', '--config', '-'])
  for (const argv of [...seen.ran, ...seen.spawned.map(s => s.argv)]) expect(argv.join(' ')).not.toContain('s3cret-Key')
  expect(hub.asked.filter(a => a.path.startsWith('/rooms')).every(a => a.auth === 'Bearer s3cret-Key')).toBe(true)
  // Nothing from the room starts a turn: a teammate is read, not heard.
  expect(submitted).toEqual([])
  expect(registered.sort()).toEqual(['brain_claim', 'brain_merge_check', 'brain_plan', 'brain_read', 'brain_release', 'brain_update'])

  // This session's card went to the room as it joined; Claude's words go on it with brain_update.
  const posts = () => hub.asked.filter(a => a.method === 'POST').map(a => JSON.parse(a.body ?? '{}') as { from: string; text: string })
  expect(posts().some(p => p.from === 'tiger' && p.text.startsWith('[brain] '))).toBe(true)
  const ran = await $.tool.call({ tool: 'mcp__hstack__brain_update', goal: 'Email for password reset', decisions: ['reset links expire in 30 minutes'] } as never)
  expect(JSON.stringify(ran)).toContain('Card updated: goal, decisions')
  const last = JSON.parse((posts().at(-1)?.text ?? '').slice('[brain] '.length)) as { goal: string; decisions: string[] }
  expect(last.goal).toBe('Email for password reset')
  expect(last.decisions).toEqual(['reset links expire in 30 minutes'])

  // The pane: this session's goal, and bob's card — where he works and what he is on.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const all = await texts(ui)
  expect(all.some(t => t === 'tiger')).toBe(true)
  expect(all.some(t => t === 'Email for password reset')).toBe(true)
  expect(all.some(t => t === 'bob')).toBe(true)
  expect(all.some(t => t.includes('reset-api · 1 file'))).toBe(true)
  expect(all.some(t => t === 'Add the reset endpoint')).toBe(true)
  expect(all.some(t => t.includes('my own echo'))).toBe(false)
  await ui.unmount()

  expect((await $.command.run({ ...COMMAND, args: 'team leave' })).text).toBe('Left the team room.')
  const after = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await texts(after)).some(t => t.includes('bob'))).toBe(false)
})

test('/hstack team host starts the hub on this Mac alone, or on Tailscale where it is up — never on every network', async ($, on) => {
  const seen = host(on, argv => (argv[0] === 'curl' ? sse() : PASSING))
  const hub = relayHub(on)
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  await begin($, seen)
  seen.disk.set('/Users/someone/.claude/channels/claude-relay/hub.env', { text: 'RELAY_SECRET=hub-Secret\n', version: 1 })

  // A hub already open to the whole network is refused, and nothing is joined.
  seen.answers.openHubs = '1\n'
  expect((await $.command.run({ ...COMMAND, args: 'team host' })).text).toContain('listens on every network')
  expect(hub.asked.filter(a => a.path === '/health' || a.path.startsWith('/rooms'))).toEqual([])

  // Running on Tailscale: the hub is reached, and the invite points, at that address only.
  seen.answers.openHubs = '0\n'
  seen.answers.tailscale = '100.64.1.2\n'
  const answer = (await $.command.run({ ...COMMAND, args: 'team host' })).text
  await seen.settle()
  expect(answer).toContain('your Tailscale devices can join')
  expect(hub.asked.some(a => a.path.startsWith('/rooms') && a.auth === 'Bearer hub-Secret')).toBe(true)
  expect(seen.stdins.some(t => t?.startsWith('RELAY_URL=http://100.64.1.2:8790\n'))).toBe(true)
  await $.command.run({ ...COMMAND, args: 'team leave' })

  // No Tailscale: this Mac alone.
  seen.answers.tailscale = ''
  expect((await $.command.run({ ...COMMAND, args: 'team host' })).text).toContain('only sessions on this Mac can join')
  await seen.settle()
  expect(seen.stdins.some(t => t?.startsWith('RELAY_URL=http://127.0.0.1:8790\n'))).toBe(true)
  await $.command.run({ ...COMMAND, args: 'team leave' })
})

test('the team row is clicked, not typed: host and join outside a room — join takes the invite on the clipboard — then invite and leave', async ($, on) => {
  const seen = host(on, argv => (argv[0] === 'curl' ? sse() : PASSING))
  const hub = relayHub(on)
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  const toasts: string[] = []
  const copied: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.copy', (_, e) => {
    copied.push(e.text)
    return { value: undefined as never }
  })
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const label = async (key: string) => ((await ui.find({ key }))?.text ?? '').trim()
  expect([await label('team-host'), await label('team-join')]).toEqual(['host', 'join'])

  // Nothing on the clipboard: it says how, and joins nothing.
  await ui.press({ key: 'team-join' })
  await seen.settle()
  expect(toasts.at(-1)).toContain('Copy the invite')
  expect(hub.asked.filter(a => a.path.startsWith('/rooms'))).toEqual([])

  // The invite a teammate sent, copied: one press joins, under this session's own name.
  seen.answers.clipboard = 'join me: /hstack team join http://100.64.1.2:8790 inv-Secret <their-name> main\n'
  await ui.press({ key: 'team-join' })
  await seen.settle()
  expect(toasts.at(-1)).toContain('Joined room main as tiger')
  expect(hub.asked.some(a => a.path.startsWith('/rooms') && a.auth === 'Bearer inv-Secret')).toBe(true)
  expect((await texts(ui)).some(t => t === 'tiger')).toBe(true)
  expect([await label('team-invite'), await label('team-leave')]).toEqual(['invite', 'leave'])

  // Invite: the same line, for the next teammate, on the clipboard.
  await ui.press({ key: 'team-invite' })
  await seen.settle()
  expect(copied.at(-1)).toBe('/hstack team join http://100.64.1.2:8790 inv-Secret main')

  await ui.press({ key: 'team-leave' })
  await seen.settle()
  expect(toasts.at(-1)).toBe('Left the team room.')
  expect(await label('team-host')).toBe('host')
  await ui.unmount()
})

test('every session is an animal — its own each time, the next free one where the room has it — and a name in an older invite is passed over', async ($, on) => {
  const seen = host(on, argv => (argv[0] === 'curl' ? sse() : PASSING))
  const hub = relayHub(on)
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  await begin($, seen)
  const invite = 'team join http://10.0.0.2:8790 s3cret-Key main'
  expect((await $.command.run({ ...COMMAND, args: invite })).text).toContain('as tiger')
  await $.command.run({ ...COMMAND, args: 'team leave' })
  // Another session is the tiger here: this one is the next animal.
  hub.peers.push('tiger')
  expect((await $.command.run({ ...COMMAND, args: invite })).text).toContain('as whale with bob, tiger')
  await $.command.run({ ...COMMAND, args: 'team leave' })
  // An older invite named its joiner before the room: the room is kept, the name is not.
  expect((await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790 s3cret-Key captain lab' })).text).toContain('Joined room lab as whale')
})

test('the shared brain: the rules and every card after the next prompt, once; a card that changed, again; and a warning where two sessions change the same files', async ($, on) => {
  const bob = (id: number, doing: string) => ({
    id,
    room: 'main',
    from: 'bob',
    ts: id,
    text: `[brain] ${JSON.stringify({ goal: 'Add the reset endpoint', doing, decisions: ['POST /reset returns { token }'], needs: ['@tiger leave api/routes.ts to me'], repo: 'github.com/acme/app', host: 'mac2', worktree: '/w/app-reset', branch: 'reset-api', base: 'main', ahead: 2, files: ['api/reset.ts', 'api/routes.ts'] })}`,
  })
  let streams = 0
  const seen = host(on, argv => (argv[0] === 'curl' ? (++streams === 1 ? sse(bob(6, 'writing the handler')) : sse(bob(9, 'writing the tests'))) : PASSING))
  const hub = relayHub(on)
  const submitted: { text: string; context: readonly string[] }[] = []
  on('prompt.submit', (_, e) => {
    submitted.push({ text: e.text, context: e.context ?? [] })
    return { text: e.text }
  })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  // This session: the same repository, its own worktree and branch, and one file bob has too.
  seen.answers.git = 'top=/w/app-email\nhost=mac1\nbranch=reset-email\nremote=git@github.com:acme/app.git\ncommon=/w/app/.git\nbase=origin/main\nahead=1\nfile=api/routes.ts\nfile=email/reset.ts\n'
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790 s3cret-Key main' })
  await seen.settle()

  await $.prompt.submit({ text: 'what should I do next?' } as never)
  const first = submitted[0]?.context.join('\n') ?? ''
  expect(first).toContain('Shared brain (hstack team, room main). You are tiger')
  expect(first).toContain('its own git worktree and branch before you edit')
  expect(first).toContain('## bob — github.com/acme/app (branch reset-api, worktree /w/app-reset, 2 commits ahead of main)')
  expect(first).toContain('goal: Add the reset endpoint')
  expect(first).toContain('decided: POST /reset returns { token }')
  expect(first).toContain('needs: @tiger leave api/routes.ts to me')
  expect(first).toContain('⚠ bob has changed the same files: api/routes.ts')
  // Nothing new: nothing handed.
  await $.prompt.submit({ text: 'and then?' } as never)
  expect(submitted[1]?.context).toEqual([])

  // bob's card changes (his stream ends and comes again): handed again, without the rules.
  await seen.advance(1500)
  await seen.settle()
  await $.prompt.submit({ text: 'anything new?' } as never)
  const third = submitted[2]?.context.join('\n') ?? ''
  expect(third).toContain('doing: writing the tests')
  expect(third).not.toContain('Shared brain (')

  // This session's own card carries its place in git, for the others.
  const own = hub.asked.filter(a => a.method === 'POST').map(a => JSON.parse(a.body ?? '{}') as { text: string }).at(-1)
  const card = JSON.parse((own?.text ?? '').slice('[brain] '.length)) as { repo: string; branch: string; files: string[]; asked: string }
  expect(card).toMatchObject({ repo: 'github.com/acme/app', branch: 'reset-email', files: ['api/routes.ts', 'email/reset.ts'], asked: 'anything new?' })

  // The pane is the brain itself: each card's fields under their labels, bob's overlap and need among them.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const all = await texts(ui)
  expect(all.some(t => t.startsWith('shared brain · main'))).toBe(true)
  for (const label of ['where', 'goal', 'doing', 'decided', 'needs', '⚠']) expect(all.includes(label)).toBe(true)
  expect(all.some(t => t === 'reset-api · app-reset · 2 files changed')).toBe(true)
  expect(all.some(t => t === 'POST /reset returns { token }')).toBe(true)
  expect(all.some(t => t === 'same files: api/routes.ts')).toBe(true)
  expect(all.some(t => t === '@tiger leave api/routes.ts to me')).toBe(true)
  // This session's own card is in it too.
  expect(all.some(t => t === '(you)')).toBe(true)
  expect(all.some(t => t === 'reset-email · app-email · 2 files changed')).toBe(true)
  await ui.unmount()
})

test('claims: a piece another session holds is refused, naming who and why; a free one is taken and published; released as done it goes on the card with its branch and commit, dropped it becomes a dead end', async ($, on) => {
  const now = Date.now()
  const bobCard = {
    goal: 'Password reset',
    repo: 'github.com/acme/app',
    branch: 'reset-api',
    base: 'main',
    ahead: 2,
    claims: [{ id: 'bob-1', what: 'the reset API endpoint', files: ['api/'], since: now - 5 * 60000, until: now + 25 * 60000 }],
    done: [{ what: 'the reset email template', branch: 'reset-api', head: 'abc123', at: now - 60000 }],
  }
  const seen = host(on, argv => (argv[0] === 'curl' ? sse({ id: 6, room: 'main', from: 'bob', text: `[brain] ${JSON.stringify(bobCard)}`, ts: 1 }) : PASSING))
  const hub = relayHub(on)
  const submitted: { context: readonly string[] }[] = []
  on('prompt.submit', (_, e) => {
    submitted.push({ context: e.context ?? [] })
    return { text: e.text }
  })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  seen.answers.git = 'top=/w/app-email\nhost=mac1\nbranch=reset-email\nhead=def456\nremote=https://github.com/acme/app.git\ncommon=/repo/.git\nbase=origin/main\nahead=1\nfile=email/send.ts\n'
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790 s3cret-Key main' })
  await seen.settle()
  const call = async (tool: string, args: object) => JSON.stringify(await $.tool.call({ tool: `mcp__hstack__${tool}`, ...args } as never))
  const card = () => JSON.parse((JSON.parse(hub.asked.filter(a => a.method === 'POST').at(-1)?.body ?? '{}') as { text: string }).text.slice('[brain] '.length)) as {
    claims: { what: string; files: string[]; until: number }[]
    done: { what: string; branch: string; head: string }[]
    deadEnds: string[]
  }

  // The work bob holds, in other words: refused, with who holds it.
  const taken = await call('brain_claim', { what: 'reset API endpoint', files: ['api/reset.ts'] })
  expect(taken).toContain('bob already holds \\"the reset API endpoint\\"')
  expect(taken).toContain('the same work')
  // Other work in files bob's claim covers: taken, with a heads-up — pieces of one plan often share a file.
  const sharing = await call('brain_claim', { what: 'rate limit the reset route', files: ['api/reset.ts'] })
  expect(sharing).toContain('Claimed')
  expect(sharing).toContain('Heads-up: bob is also in api/reset.ts')
  await call('brain_release', { what: 'rate limit the reset route', outcome: 'dropped' })
  // Work bob already finished: refused, pointing at where it is.
  expect(await call('brain_claim', { what: 'reset email template' })).toContain('bob already finished \\"the reset email template\\" on branch reset-api at abc123')
  // A free piece: taken, and on this session's card, held for a while.
  expect(await call('brain_claim', { what: 'the sender that mails reset links', files: ['email/send.ts'] })).toContain('Claimed \\"the sender that mails reset links\\"')
  const held = card().claims
  expect(held.map(c => c.what)).toEqual(['the sender that mails reset links'])
  expect(held[0]?.until).toBeGreaterThan(Date.now() + 20 * 60000)

  // The next prompt hands Claude bob's claim and finished work.
  await $.prompt.submit({ text: 'go on' } as never)
  const told = submitted.at(-1)?.context.join('\n') ?? ''
  expect(told).toContain('taking: the reset API endpoint (api/)')
  expect(told).toContain('finished: the reset email template (branch reset-api at abc123)')
  expect(told).toContain('brain_claim')

  // Released as done: off the claims, onto the finished list with branch and commit.
  expect(await call('brain_release', { what: 'the sender that mails reset links', outcome: 'done' })).toContain('as done')
  expect(card().claims).toEqual([])
  expect(card().done[0]).toMatchObject({ what: 'the sender that mails reset links', branch: 'reset-email', head: 'def456' })
  // Dropped with a why: a dead end for the team.
  await call('brain_claim', { what: 'retry queue for failed mails' })
  await call('brain_release', { what: 'retry queue for failed mails', outcome: 'dropped', note: 'the mailer already retries 3 times' })
  expect(card().deadEnds[0]).toBe('retry queue for failed mails: the mailer already retries 3 times')

  // The pane shows bob's claim and finished work under their labels.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const all = await texts(ui)
  for (const label of ['taking', 'finished']) expect(all.includes(label)).toBe(true)
  expect(all.some(t => t === 'the reset API endpoint · api/')).toBe(true)
  await ui.unmount()
})

test('a plan cuts work into pieces: the ones nobody holds are handed to every teammate, and handed again as they are taken', async ($, on) => {
  const now = Date.now()
  const plan = { goal: 'Password reset', pieces: [{ what: 'reset API endpoint', files: ['api/reset.ts'] }, { what: 'reset email template', files: ['email/reset.html'] }, { what: 'reset page UI', files: ['web/reset.tsx'] }] }
  const bobCard = { repo: 'github.com/acme/app', plan, claims: [{ id: 'bob-1', what: 'reset API endpoint', files: ['api/reset.ts'], since: now - 60000, until: now + 25 * 60000 }] }
  const seen = host(on, argv => (argv[0] === 'curl' ? sse({ id: 6, room: 'main', from: 'bob', text: `[brain] ${JSON.stringify(bobCard)}`, ts: 1 }) : PASSING))
  relayHub(on)
  const submitted: { context: readonly string[] }[] = []
  on('prompt.submit', (_, e) => {
    submitted.push({ context: e.context ?? [] })
    return { text: e.text }
  })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790 s3cret-Key main' })
  await seen.settle()
  await $.prompt.submit({ text: 'what can I take?' } as never)
  const first = submitted.at(-1)?.context.join('\n') ?? ''
  expect(first).toContain("Open pieces, claimed by nobody, ready to take (brain_claim):\n- reset email template (email/reset.html) — from bob's plan: Password reset\n- reset page UI (web/reset.tsx) — from bob's plan: Password reset")
  expect(first).not.toContain('- reset API endpoint')
  // Taking one: the next prompt hands the pieces still open, and only those.
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__hstack__brain_claim', what: 'reset email template', files: ['email/reset.html'] } as never))).toContain('Claimed')
  await $.prompt.submit({ text: 'ok' } as never)
  const second = submitted.at(-1)?.context.join('\n') ?? ''
  expect(second).toContain('- reset page UI (web/reset.tsx)')
  expect(second).not.toContain('- reset email template')
  // Nothing changed: not handed again.
  await $.prompt.submit({ text: 'and?' } as never)
  expect(submitted.at(-1)?.context ?? []).toEqual([])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await texts(ui)).filter(t => t.includes('open of'))).toEqual(['1 open of 3 · Password reset'])
  await ui.unmount()
  // This session's own plan, posted.
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__hstack__brain_plan', goal: 'Docs', pieces: [{ what: 'API docs' }, 'changelog'] } as never))).toContain('Plan posted: 2 pieces for \\"Docs\\"')
})

test('a plan piece that waits on another is handed as waiting, then as ready once the piece it needs is finished; claiming it early says what it waits on', async ($, on) => {
  const plan = { goal: 'Formatters', pieces: [{ what: 'splitWords helper', files: ['text.js'] }, { what: 'kebabCase formatter', files: ['text.js'], after: ['splitWords helper'] }] }
  const before = { repo: 'github.com/acme/app', plan }
  const after = { ...before, done: [{ what: 'splitWords helper', branch: 'splitwords', head: 'abc1234', at: 1 }] }
  let streams = 0
  const seen = host(on, argv => (argv[0] === 'curl' ? (++streams === 1 ? sse({ id: 6, room: 'main', from: 'bob', text: `[brain] ${JSON.stringify(before)}`, ts: 1 }) : sse({ id: 9, room: 'main', from: 'bob', text: `[brain] ${JSON.stringify(after)}`, ts: 2 })) : PASSING))
  relayHub(on)
  const submitted: { context: readonly string[] }[] = []
  on('prompt.submit', (_, e) => {
    submitted.push({ context: e.context ?? [] })
    return { text: e.text }
  })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790 s3cret-Key main' })
  await seen.settle()
  await $.prompt.submit({ text: 'what can I take?' } as never)
  const first = submitted.at(-1)?.context.join('\n') ?? ''
  expect(first).toContain('ready to take (brain_claim):\n- splitWords helper (text.js)')
  expect(first).toContain("still waiting on others to finish (take one only to build on their branch):\n- kebabCase formatter (text.js) — from bob's plan: Formatters — waits on: splitWords helper")
  // Claimed while it still waits: taken, with what it waits on said.
  const early = JSON.stringify(await $.tool.call({ tool: 'mcp__hstack__brain_claim', what: 'kebabCase formatter', files: ['text.js'] } as never))
  expect(early).toContain('it waits on splitWords helper, not finished yet')
  await $.tool.call({ tool: 'mcp__hstack__brain_release', what: 'kebabCase formatter', outcome: 'dropped' } as never)
  // bob finishes splitWords: the waiting piece is handed again, ready now.
  await seen.advance(1500)
  await seen.settle()
  await $.prompt.submit({ text: 'and now?' } as never)
  const second = submitted.at(-1)?.context.join('\n') ?? ''
  expect(second).toContain('ready to take (brain_claim):\n- kebabCase formatter (text.js)')
  expect(second).not.toContain('waits on: splitWords helper')
})

test('a claim that lapsed blocks nobody, and two claims on the same work: the earlier one stands and the later one is told to give way', async ($, on) => {
  const now = Date.now()
  const old = { repo: 'github.com/acme/app', claims: [{ id: 'bob-0', what: 'dark mode toggle', files: ['ui/theme.ts'], since: now - 90 * 60000, until: now - 60000 }] }
  const seen = host(on, argv => (argv[0] === 'curl' ? sse({ id: 6, room: 'main', from: 'bob', text: `[brain] ${JSON.stringify(old)}`, ts: 1 }) : PASSING))
  const hub = relayHub(on)
  const submitted: { context: readonly string[] }[] = []
  on('prompt.submit', (_, e) => {
    submitted.push({ context: e.context ?? [] })
    return { text: e.text }
  })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  seen.answers.git = 'top=/w/app\nhost=mac1\nbranch=dark\nremote=https://github.com/acme/app.git\ncommon=/w/app/.git\nbase=origin/main\nahead=0\n'
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790 s3cret-Key main' })
  await seen.settle()
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__hstack__brain_claim', what: 'the dark mode toggle', files: ['ui/theme.ts'] } as never))).toContain('Claimed')
  // bob claims it too, just after: his stream comes again with the later claim.
  hub.history.push({ id: 9, room: 'main', from: 'bob', ts: 2, text: `[brain] ${JSON.stringify({ repo: 'github.com/acme/app', claims: [{ id: 'bob-2', what: 'dark mode toggle', files: ['ui/theme.ts'], since: Date.now() + 1000, until: Date.now() + 30 * 60000 }] })}` })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await seen.settle()
  await $.prompt.submit({ text: 'status?' } as never)
  expect(submitted.at(-1)?.context.join('\n')).toContain('⚠ bob claimed "dark mode toggle" after you claimed "the dark mode toggle" — the same work: yours stands')
})

test('brain_merge_check merges this branch with the teammates\' branches that have work of their own, says what it found, and puts it on the card', async ($, on) => {
  const card = { repo: 'github.com/acme/app', branch: 'reset-api', base: 'main', ahead: 2 }
  const idle = { repo: 'github.com/acme/app', branch: 'main', base: 'main', ahead: 0 }
  const seen = host(on, argv => (argv[0] === 'curl' ? sse({ id: 6, room: 'main', from: 'bob', text: `[brain] ${JSON.stringify(card)}`, ts: 1 }, { id: 7, room: 'main', from: 'carol', text: `[brain] ${JSON.stringify(idle)}`, ts: 2 }) : PASSING))
  const hub = relayHub(on)
  hub.peers.push('carol')
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  seen.answers.git = 'top=/w/app-email\nhost=mac1\nbranch=reset-email\nremote=https://github.com/acme/app.git\ncommon=/repo/.git\nbase=origin/main\nahead=1\n'
  seen.answers.merge = JSON.stringify({ ok: false, base: 'main', branches: ['reset-email', 'reset-api'], merged: ['reset-email', 'reset-api'], head: 'f00d', checks: [{ name: 'test', state: 'failed' }], failed: ['test'], tails: { test: ['TypeError: token is undefined'] } })
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790 s3cret-Key main' })
  await seen.settle()
  const said = JSON.stringify(await $.tool.call({ tool: 'mcp__hstack__brain_merge_check' } as never))
  // Its own branch and bob's, not carol's, who has nothing of her own on main.
  expect(said).toContain('✗ reset-email + reset-api onto main (f00d): 1 check, failing: test')
  const ran = seen.ran.find(a => a.includes('merge-check'))
  expect(ran?.slice(-2)).toEqual(['reset-email', 'reset-api'])
  expect(said).toContain('TypeError: token is undefined')
  const posted = JSON.parse((JSON.parse(hub.asked.filter(a => a.method === 'POST').at(-1)?.body ?? '{}') as { text: string }).text.slice('[brain] '.length)) as { merged: { ok: boolean; failed: string[]; branches: string[] } }
  expect(posted.merged).toMatchObject({ ok: false, failed: ['test'], branches: ['reset-email', 'reset-api'] })
})

test('a teammate who has just joined, with nothing on its card, is shown and handed as such — not as an empty card', async ($, on) => {
  const seen = host(on, argv => (argv[0] === 'curl' ? sse({ id: 6, room: 'main', from: 'bob', text: `[brain] ${JSON.stringify({})}`, ts: 1 }) : PASSING))
  relayHub(on)
  const submitted: { context: readonly string[] }[] = []
  on('prompt.submit', (_, e) => {
    submitted.push({ context: e.context ?? [] })
    return { text: e.text }
  })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790 s3cret-Key main' })
  await seen.settle()
  await $.prompt.submit({ text: 'hi' } as never)
  expect(submitted[0]?.context.join('\n')).toContain('## bob\n(joined; nothing on its card yet)')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await texts(ui)).some(t => t === 'joined; nothing on its card yet')).toBe(true)
  await ui.unmount()
})

test('a teammate in the same worktree is warned of, and a long goal is wrapped to the pane, two lines at most', async ($, on) => {
  const long = 'Rework the whole billing module ' + 'carefully '.repeat(40) + 'END'
  const card = { goal: long, repo: 'github.com/acme/app', host: 'mac1', worktree: '/w/app', branch: 'main', files: [] }
  const seen = host(on, argv => (argv[0] === 'curl' ? sse({ id: 6, room: 'main', from: 'bob', text: `[brain] ${JSON.stringify(card)}`, ts: 1 }) : PASSING))
  relayHub(on)
  const submitted: { context: readonly string[] }[] = []
  on('prompt.submit', (_, e) => {
    submitted.push({ context: e.context ?? [] })
    return { text: e.text }
  })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  seen.answers.git = 'top=/w/app\nhost=mac1\nbranch=main\nremote=https://github.com/acme/app.git\ncommon=/w/app/.git\nbase=origin/main\nahead=0\n'
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790 s3cret-Key main' })
  await seen.settle()
  await $.prompt.submit({ text: 'go' } as never)
  expect(submitted[0]?.context.join('\n')).toContain('⚠ bob works in the same worktree as you (/w/app): make your own worktree before you edit')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const all = await texts(ui)
  const lines = all.filter(t => t.startsWith('Rework the whole') || /^carefully( carefully)*…?$/.test(t))
  expect(lines.length).toBe(2)
  expect(lines[1]?.endsWith('…')).toBe(true)
  expect(all.some(t => t.includes('END'))).toBe(false)
  await ui.unmount()
})

test('a worktree Claude names with brain_update is where its git is read from then on: its branch and files, not the folder the session started in', async ($, on) => {
  const seen = host(on, argv => (argv[0] === 'curl' ? sse() : PASSING))
  const hub = relayHub(on)
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  seen.answers.git = 'top=/repo\nhost=mac1\nbranch=main\nremote=https://github.com/acme/app.git\ncommon=/repo/.git\nbase=origin/main\nahead=0\n'
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790 s3cret-Key main' })
  await seen.settle()
  // Not a worktree: refused, and nothing moves.
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__hstack__brain_update', worktree: '../nowhere' } as never))).toContain('Not a git worktree')
  seen.answers.toplevel = '/w/app-email\n'
  seen.answers.git = 'top=/w/app-email\nhost=mac1\nbranch=reset-email\nremote=https://github.com/acme/app.git\ncommon=/repo/.git\nbase=origin/main\nahead=1\nfile=email/reset.ts\n'
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__hstack__brain_update', worktree: '../app-email', doing: 'the email template' } as never))).toContain('worktree (/w/app-email)')
  // Read there: the shell that reads git runs in the worktree, and the card says its branch and files.
  expect(seen.gitAt.at(-1)).toBe('/w/app-email')
  const card = JSON.parse((hub.asked.filter(a => a.method === 'POST').at(-1)?.body ? JSON.parse(hub.asked.filter(a => a.method === 'POST').at(-1)?.body ?? '{}').text : '').slice('[brain] '.length)) as { branch: string; files: string[]; doing: string }
  expect(card).toMatchObject({ branch: 'reset-email', files: ['email/reset.ts'], doing: 'the email template' })
})

test('after a reload the cards are read again, so the pane does not start empty, and the rules are not handed twice', async ($, on) => {
  const seen = host(on, argv => (argv[0] === 'curl' ? sse() : PASSING))
  const hub = relayHub(on)
  const submitted: { context: readonly string[] }[] = []
  on('prompt.submit', (_, e) => {
    submitted.push({ context: e.context ?? [] })
    return { text: e.text }
  })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__hstack__${e.name}` } }) as never)
  await begin($, seen)
  await $.command.run({ ...COMMAND, args: 'team join http://10.0.0.2:8790 s3cret-Key main' })
  await seen.settle()
  await $.prompt.submit({ text: 'hello' } as never)
  expect(submitted[0]?.context.join('\n')).toContain('Shared brain (')
  // Published while this session's module was being loaded again: it only comes back from the history.
  hub.history.push({ id: 60, room: 'main', from: 'bob', text: `[brain] ${JSON.stringify({ goal: 'Survey the 8 papers' })}`, ts: 1 })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await seen.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await texts(ui)).some(t => t === 'Survey the 8 papers')).toBe(true)
  await ui.unmount()
  await $.prompt.submit({ text: 'and now?' } as never)
  const next = submitted[1]?.context.join('\n') ?? ''
  expect(next).toContain('goal: Survey the 8 papers')
  expect(next).not.toContain('Shared brain (')
})

test('the pane shows the last seven days of the record in one line, and ↗ draws all of it in the browser', async ($, on) => {
  const seen = host(on, () => PASSING)
  seen.answers.stats = JSON.stringify({ tasks: 12, finished: 10, verified: 8, verifiedRate: 0.8, falseDone: 2, claims: 9, interventions: 0.4, tokens: 241000, sessions: 5 })
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  await begin($, seen)
  // Read again after each turn: the Stop hook has written it to the record by then.
  await $.turn.complete({ turnId: 't1', answer: 'Done.', durationMs: 900, isAborted: false, reason: 'completed' } as never)
  await seen.settle()
  const brief = seen.ran.find(a => a.includes('--brief')) ?? []
  expect(brief.slice(brief.indexOf('stats'))).toEqual(['stats', '--all', '--since', '7d', '--brief'])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'metrics' }))?.text ?? '').toContain('80% verified · 2/9 false done · 12 tasks · 241k tok')
  seen.answers.stats = '/home/.claude/hstack/stats.html\n'
  await ui.press({ key: 'metrics-view' })
  await seen.settle()
  const view = seen.ran.filter(a => a.includes('--view')).at(-1) ?? []
  expect(view.slice(view.indexOf('stats'))).toEqual(['stats', '--all', '--view'])
  expect(toasts.at(-1)).toBe('hstack metrics: /home/.claude/hstack/stats.html')
  await ui.unmount()
})

test('/hstack stats shows what the session record says, for this repository or all of them, over a window', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  seen.answers.stats = 'hstack stats · repo · 3 sessions · 12 prompts\n\nTasks          4   verified 3\n'
  expect((await $.command.run({ ...COMMAND, args: 'stats' })).text).toContain('Tasks          4   verified 3')
  await $.command.run({ ...COMMAND, args: 'stats all 7d tasks' })
  const ran = seen.ran.filter(a => a.includes('stats')).at(-1) ?? []
  expect(ran.slice(ran.indexOf('stats'))).toEqual(['stats', '--cwd', '/repo', '--all', '--tasks', '--since', '7d'])
})

test('a turn the person stopped mid-way is recorded as stepping in', async ($, on) => {
  const seen = host(on, () => PASSING)
  await begin($, seen)
  await $.turn.complete({ turnId: 't9', answer: '', durationMs: 900, isAborted: true, reason: 'aborted' })
  await seen.settle()
  const ran = seen.ran.filter(a => a.includes('interrupt')).at(-1) ?? []
  expect(ran.slice(ran.indexOf('interrupt'))).toEqual(['interrupt', '--session', 's1', '--cwd', '/repo'])
})

test('/hstack team join with nothing saved and nothing given says how, and touches nothing', async ($, on) => {
  const seen = host(on, () => PASSING)
  const hub = relayHub(on)
  await begin($, seen)
  expect((await $.command.run({ ...COMMAND, args: 'team join' })).text).toBe('Usage: /hstack team join <hub url> <secret> [room] — or /hstack team host to start a hub here.')
  expect((await $.command.run({ ...COMMAND, args: 'team' })).text).toBe('Not in a team room. /hstack team host starts a hub here; /hstack team join <url> <secret> joins one.')
  expect(hub.asked.filter(a => a.path.startsWith('/rooms'))).toEqual([])
})
