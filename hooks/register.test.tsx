import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'hstack',
  component: 'Pane',
  requestId: 'hstack',
  props: {
    title: 'hstack',
    isFocused: false,
    bodyColumns: 44,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 24 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const

const ndjson = (...events: object[]) => events.map(e => JSON.stringify(e)).join('\n') + '\n'

const PLAN = {
  t: 'plan', trigger: 'gate', changed: 1, cached: false, unavailable: [], notes: [],
  checks: [{ name: 'lint' }, { name: 'typecheck' }, { name: 'test:web' }],
}

const FAILING = ndjson(
  PLAN,
  { t: 'start', name: 'lint' },
  { t: 'end', name: 'lint', state: 'known', ms: 11200, tail: [], problems: [], old: 42 },
  { t: 'start', name: 'typecheck' },
  { t: 'end', name: 'typecheck', state: 'failed', ms: 6100, tail: ['noise'], problems: ['lib/badge.tsx(14,3): error TS2322: Type mismatch'] },
  { t: 'start', name: 'test:web' },
  { t: 'end', name: 'test:web', state: 'passed', ms: 23000, tail: [] },
  { t: 'done', action: 'block', ok: false, failed: ['typecheck'], known: ['lint'], attempt: 1, maxAttempts: 3, ms: 29700 },
)

const PASSING = ndjson(
  { ...PLAN, checks: [{ name: 'lint' }, { name: 'typecheck' }] },
  { t: 'end', name: 'lint', state: 'passed', ms: 900, tail: [] },
  { t: 'end', name: 'typecheck', state: 'passed', ms: 3100, tail: [] },
  { t: 'done', action: 'pass', ok: true, failed: [], known: [], ms: 4000 },
)

type Spawned = { argv: readonly string[]; cwd?: string }

/** Everything beneath the plugin: each hook here stands for the engine. */
function host(on: On, stream: () => string) {
  const spawned: Spawned[] = []
  const ran: (readonly string[])[] = []
  const statuses: (string | undefined)[] = []
  const opened: string[] = []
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
  on('process.run', (_, e) => {
    ran.push(e.argv)
    return { value: { exitCode: 0, stdout: '{"paused":false}', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.spawn', async function* (_, e) {
    spawned.push({ argv: e.argv, cwd: e.cwd })
    yield { stream: 'stdout' as const, text: stream() }
    return { value: { code: 0, signal: null } }
  })
  // The run is started unawaited, so that the end of a turn is not held up by
  // drawing. `settle` is the step between starting it and looking at it.
  const clock = mock.clock(on)
  return { spawned, ran, statuses, opened, settle: () => clock.settle() }
}

test('a failing run at the end of a turn is drawn, the verdict last, on every surface', async ($, on) => {
  const seen = host(on, () => FAILING)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await seen.settle()
  await $.classic.Stop({ session_id: 's1', cwd: '/repo', stop_hook_active: false })
  await seen.settle()

  expect(seen.spawned.length).toBe(1)
  expect(seen.spawned[0]?.argv.slice(2)).toEqual(['gate', '--prerun', '--session', 's1', '--ndjson'])
  expect(seen.spawned[0]?.cwd).toBe('/repo')
  expect(seen.opened).toEqual(['hstack'])
  expect(seen.statuses.at(-1)).toBe('✗ typecheck — fixing')

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /typecheck/ }))?.text).toBe('✗ typecheck')
    expect((await ui.find({ type: 'Text', text: /TS2322/ }))?.text).toBe('  lib/badge.tsx(14,3): error TS2322: Type mismatch')
    expect((await ui.find({ type: 'Text', text: /lint/ }))?.text).toBe('~ lint — already failing')
    expect((await ui.find({ type: 'Text', text: /test:web/ }))?.text).toBe('✓ test:web')
    expect((await ui.find({ type: 'Text', text: /sent back/ }))?.text).toBe('1 check failed — sent back to be fixed (attempt 1 of 3)')
    // The noise the engine also sent is not what the pane shows.
    expect(await ui.find({ type: 'Text', text: /noise/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('a passing run collapses to one line and clears the status', async ($, on) => {
  const seen = host(on, () => PASSING)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await seen.settle()
  await $.classic.Stop({ session_id: 's1', cwd: '/repo', stop_hook_active: false })
  await seen.settle()

  expect(seen.statuses.at(-1)).toBeUndefined()
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /passed/ }))?.text).toBe('✓ 2 checks passed')
    expect(await ui.find({ type: 'Text', text: /typecheck/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('a turn with no edits leaves the last result on screen', async ($, on) => {
  let stream = FAILING
  const seen = host(on, () => stream)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await seen.settle()
  await $.classic.Stop({ session_id: 's1', cwd: '/repo', stop_hook_active: false })
  await seen.settle()
  stream = ndjson({ t: 'done', action: 'idle', note: 'no edits this turn' })
  await $.classic.Stop({ session_id: 's1', cwd: '/repo', stop_hook_active: false })
  await seen.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /typecheck/ }))?.text).toBe('✗ typecheck')
  await ui.unmount()
})

test('the buttons run the checks and pause the gate', async ($, on) => {
  const seen = host(on, () => PASSING)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await seen.settle()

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
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await seen.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'pause' })
  await $.classic.Stop({ session_id: 's1', cwd: '/repo', stop_hook_active: false })
  await seen.settle()
  expect(seen.spawned.length).toBe(0)
  await ui.unmount()
})

const COMMAND = { command: 'hstack', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } } as const

test('/hstack opens the pane, runs the checks, and pauses the gate', async ($, on) => {
  const seen = host(on, () => PASSING)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await seen.settle()

  expect((await $.command.run({ ...COMMAND, args: '' })).text).toBe('Pane opened.')
  expect(seen.opened).toEqual(['hstack'])

  await $.command.run({ ...COMMAND, args: 'all' })
  await seen.settle()
  expect(seen.spawned.at(-1)?.argv.slice(2)).toEqual(['verify', '--all', '--ndjson'])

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
  await $.classic.Stop({ session_id: 's1', cwd: '/repo', stop_hook_active: false })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Node 18/ }))?.text).toBe('hstack could not start its engine. It needs Node 18 or newer on PATH.')
  await ui.unmount()
})
