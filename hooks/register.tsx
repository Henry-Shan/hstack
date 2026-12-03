// The hstack pane: five stages, always on screen, each lit only when Claude
// has actually done it.
//
//   BRIEFING    the project's instructions are loaded
//   MAP         the code graph was consulted
//   PRE-FLIGHT  the project's own checks ran on what changed
//   CLICKER     a browser drove the app
//   PROOF       the screen, the wire and the store each said it worked
//
// Grey means it has not happened this turn. That is the point of drawing all
// five: what a turn skipped is as visible as what it did.
//
// This module draws, and tells Claude the stages exist. It decides nothing.
// Whether a turn may end belongs to the command hooks beside it in hooks.json,
// which run the same engine and work on a Claude Code that has never heard of
// a mod.
//
// How pane and gate share one run: at the end of a turn this hook starts the
// engine with --prerun, which runs the checks and records the result without
// deciding, streaming each check here as it finishes. The command hook then
// finds that result and decides from it; the engine's lock makes it wait for
// the run this pane is showing instead of starting a second.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { HstackCheck, HstackJourney, HstackLive, HstackProject, HstackRun, HstackStages, HstackStep, HstackTest } from '../types'

const PANE = 'hstack'
const TITLE = 'hstack'

const IDLE: HstackRun = { phase: 'idle', trigger: 'gate', checks: [], journeys: [], unavailable: [], notes: [], changed: 0 }
const NO_STAGES: HstackStages = { turn: 0, briefing: [] }

// Change a tag when the value's fields change: what an earlier version stored
// outlives a reload, and the tag is what declines it.
const run = atom({ plugin: 'hstack', key: 'run' } as const, IDLE, { shape: 'run-3' })
const live = atom({ plugin: 'hstack', key: 'live' } as const, null, { shape: 'live-2' })
const project = atom({ plugin: 'hstack', key: 'project' } as const, null, { shape: 'project-1' })
const stages = atom({ plugin: 'hstack', key: 'stages' } as const, NO_STAGES, { shape: 'stages-1' })
const isPaused = atom({ plugin: 'hstack', key: 'isPaused' } as const, false)
const isDismissed = atom({ plugin: 'hstack', key: 'isDismissed' } as const, false)

type Engine = EngineInterface

/** One line of the engine's --ndjson stream. */
type EngineEvent =
  | {
      t: 'plan'; trigger: HstackRun['trigger']; changed: number; at?: string
      checks: { name: string; kind?: string; command?: string; cwd?: string }[]
      unavailable: { name: string; why: string }[]; notes?: string[]
    }
  | { t: 'start'; name: string }
  | { t: 'journey'; name: string; total: number; done: number; at?: string; test: HstackTest }
  | { t: 'journeyEnd'; status: string; at?: string }
  | { t: 'tick' }
  | { t: 'end'; name: string; state: HstackCheck['state']; ms: number; summary?: string; problems?: string[]; tail?: string[]; old?: number }
  | {
      t: 'done'; action: 'pass' | 'block' | 'release' | 'fail' | 'idle'; ok?: boolean; attempt?: number; maxAttempts?: number
      note?: string; reason?: string | null; ms?: number; why?: string; proof?: HstackRun['proof']
    }

const SYMBOL: Record<HstackCheck['state'], string> = { pending: '·', running: '›', passed: '✓', failed: '✗', known: '~' }

function seconds(ms: number | undefined): string {
  if (ms === undefined) return ''
  if (ms < 9950) return `${(ms / 1000).toFixed(1)}s`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  return `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

const isBad = (t: HstackTest) => t.status !== 'passed' && t.status !== 'skipped' && t.status !== 'running'

/** Where a finished run of the checks left things, in one line. */
function verdict(r: HstackRun): string {
  if (r.error !== undefined) return r.error
  const failed = r.checks.filter(c => c.state === 'failed')
  if (r.checks.length === 0) return r.reason !== undefined ? `nothing to check: ${r.reason}` : 'nothing to check'
  if (failed.length === 0) {
    const passed = r.checks.filter(c => c.state === 'passed').length
    const known = r.checks.filter(c => c.state === 'known').length
    return `${count(passed, 'check')} passed${known > 0 ? `, ${known} already failing` : ''}`
  }
  const what = `${failed.length} of ${count(r.checks.length, 'check')} failed`
  if (r.action === 'block') return `${what} — sent back to be fixed (attempt ${r.attempt ?? 1} of ${r.maxAttempts ?? 3})`
  if (r.action === 'release') return `${what} — ${r.note ?? 'left for you'}`
  return what
}

/** What the status line under the prompt says; undefined clears it. */
function statusOf(r: HstackRun, paused: boolean): string | undefined {
  // No "hstack" in the text: the engine already labels the line with the
  // plugin's name, and the first live run read "hstack: hstack ✗ lint".
  if (r.phase === 'running') {
    const done = r.checks.filter(c => c.state !== 'pending' && c.state !== 'running').length
    const active = r.checks.find(c => c.state === 'running')
    return `${done}/${r.checks.length}${active ? ` · ${active.name}` : ''}`
  }
  const failed = r.checks.filter(c => c.state === 'failed').map(c => c.name)
  // A pass says nothing: the absence of a line is the signal, and a status
  // that is always there stops being read.
  if (r.phase === 'done' && failed.length > 0) return `✗ ${failed.join(', ')}${r.action === 'block' ? ' — fixing' : ''}`
  if (r.phase === 'done' && r.action === 'block' && r.why === 'proof') return 'asked to prove it in a browser'
  if (r.phase === 'done' && r.error !== undefined) return 'could not run its engine'
  return paused ? 'gate paused' : undefined
}

function applyEvent(r: HstackRun, e: EngineEvent): HstackRun {
  switch (e.t) {
    case 'plan':
      return {
        phase: 'running', trigger: e.trigger, changed: e.changed, unavailable: e.unavailable,
        notes: e.notes ?? [], journeys: [],
        ...(e.at !== undefined ? { at: e.at } : {}),
        ...(r.turn !== undefined ? { turn: r.turn } : {}),
        checks: e.checks.map(c => ({
          name: c.name, state: 'pending' as const,
          ...(c.kind !== undefined ? { kind: c.kind } : {}),
          ...(c.command !== undefined ? { command: c.command } : {}),
          ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
        })),
      }
    case 'start':
      return { ...r, checks: r.checks.map(c => (c.name === e.name ? { ...c, state: 'running' as const } : c)) }
    case 'journey': {
      // One test of one suite moved: put it where it was, or at the end.
      const before = r.journeys.find(j => j.name === e.name)
      const tests = before === undefined ? [] : before.tests
      const next: HstackJourney = {
        name: e.name, total: e.total, done: e.done,
        tests: tests.some(t => t.id === e.test.id) ? tests.map(t => (t.id === e.test.id ? e.test : t)) : [...tests, e.test],
      }
      return { ...r, journeys: before === undefined ? [...r.journeys, next] : r.journeys.map(j => (j.name === e.name ? next : j)) }
    }
    case 'end': {
      const problems = e.problems !== undefined && e.problems.length > 0 ? e.problems : (e.tail ?? []).slice(-6)
      return {
        ...r,
        checks: r.checks.map(c =>
          c.name === e.name
            ? {
                ...c, state: e.state, ms: e.ms,
                ...(e.summary !== undefined ? { summary: e.summary } : {}),
                ...(e.state === 'failed' ? { problems } : {}),
                ...(e.old !== undefined ? { old: e.old } : {}),
              }
            : c,
        ),
      }
    }
    case 'done': {
      // Idle means the gate had nothing to do — no edits this turn. Whatever
      // the last real run showed stays on screen, a failure especially.
      if (e.action === 'idle') return r.phase === 'running' ? { ...r, phase: 'done' } : r
      return {
        ...r, phase: 'done', action: e.action,
        ...(e.ok !== undefined ? { ok: e.ok } : {}),
        ...(e.attempt !== undefined ? { attempt: e.attempt } : {}),
        ...(e.maxAttempts !== undefined ? { maxAttempts: e.maxAttempts } : {}),
        ...(e.note !== undefined ? { note: e.note } : {}),
        ...(typeof e.reason === 'string' ? { reason: e.reason } : {}),
        ...(e.ms !== undefined ? { ms: e.ms } : {}),
        ...(e.why !== undefined ? { why: e.why } : {}),
        ...(e.proof !== undefined ? { proof: e.proof } : {}),
      }
    }
    default:
      return r
  }
}

function parse(line: string): EngineEvent | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === 'object' && value !== null && 't' in value ? (value as EngineEvent) : undefined
  } catch {
    return undefined
  }
}

const engine = ($: Engine) => `${$.plugin.root}/bin/hstack`

/** Put the pane on screen, unless the person closed it. */
async function show($: Engine): Promise<void> {
  // Unasked, so the engine seats it only where there is room for a sidebar; on
  // a narrow terminal the status line carries it instead.
  if (!(await read($, isDismissed))) void $.ui.open({ id: PANE, title: TITLE })
}

/**
 * Run the engine and draw what it reports, line by line.
 *
 * Resolves `first` as soon as the engine has said anything at all. By then it
 * holds the run's lock, which is the moment it is safe to let the command hook
 * start: it will wait for this run instead of racing it.
 *
 * These helpers are declared up here, not inside `register`, because the
 * engine follows `$` only into functions it can see at the top of the file.
 */
async function drive($: Engine, args: readonly string[], cwd: string, first?: () => void): Promise<void> {
  let buffer = ''
  let heard = false
  const hear = () => {
    if (!heard) {
      heard = true
      first?.()
    }
  }
  try {
    const child = $.process.spawn({ argv: ['node', engine($), ...args, '--ndjson'], cwd })
    for await (const piece of child) {
      if (piece.stream !== 'stdout') continue
      buffer += piece.text
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const event = parse(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (event === undefined) continue
        const turn = (await read($, stages)).turn
        const before = await read($, run)
        const after = await update($, run, r => {
          const next = applyEvent(r, event)
          // A run belongs to the turn it started in: that is what lights it.
          return event.t === 'plan' ? { ...next, turn } : next
        })
        hear()
        if (event.t === 'plan' && event.checks.length > 0) await show($)
        if (after !== before) $.ui.status(statusOf(after, await read($, isPaused)))
      }
    }
  } catch {
    // The session may be ending under this loop, in which case saying so
    // fails too. Nothing is left to tell.
    try {
      // Stamped with the turn like any other run: a stage is drawn from what
      // happened this turn, and "the engine would not start" happened.
      const turn = (await read($, stages)).turn
      await update($, run, r => ({
        ...r,
        turn,
        phase: 'done' as const,
        error: 'hstack could not start its engine. It needs Node 18 or newer on PATH.',
      }))
      $.ui.status('could not run its engine')
    } catch {
      /* unloading */
    }
  }
  hear()
}

/** Read what the engine knows about this project, and whether the gate is paused. */
async function sync($: Engine): Promise<void> {
  try {
    const { exitCode, stdout } = await $.process.run(['node', engine($), 'project'], { timeoutMs: 20_000 })
    if (exitCode !== 0) return
    const facts = JSON.parse(stdout) as Partial<HstackProject> & { paused?: boolean }
    // Every field defaulted: the pane draws from this on every render, and a
    // missing one must cost a detail, not the whole drawing. hstack's own
    // checks caught exactly that — `facts.map.installed` on an answer with no
    // map took the pane down to nothing.
    await update($, project, () => ({
      instructions: facts.instructions ?? [],
      checks: facts.checks ?? [],
      journeys: facts.journeys ?? [],
      map: { installed: facts.map?.installed === true, exists: facts.map?.exists === true, commitsSince: facts.map?.commitsSince ?? null },
    }))
    await update($, isPaused, () => facts.paused === true)
    if (facts.paused === true) $.ui.status('gate paused')
  } catch {
    // No Node, or not a repository: there is nothing to show yet, and the
    // first run will say why if it cannot start either.
  }
}

/** Pick up the last Playwright run made outside the engine, if it is new. */
async function refreshLive($: Engine): Promise<void> {
  try {
    const { exitCode, stdout } = await $.process.run(['node', engine($), 'journeys', '--json'], { timeoutMs: 15_000 })
    if (exitCode !== 0) return
    const found = JSON.parse(stdout) as (Omit<HstackLive, 'name'> & { name?: string }) | null
    if (found === null) return
    const shown = await read($, live)
    if (shown !== null && shown.at === found.at && shown.isRunning !== true) return
    const turn = (await read($, stages)).turn
    await update($, live, () => ({ name: 'claude', total: found.total, done: found.done, tests: found.tests, at: found.at, turn }))
    await show($)
  } catch {
    // No journal, no Node, or the session is ending: nothing to draw.
  }
}

/**
 * Follow a Playwright run Claude has just started, test by test.
 *
 * `stop.now` is set when the command that started it has returned. The
 * follower sends a beat every few hundred milliseconds so this loop wakes up
 * to notice — and leaving the loop is what ends the follower.
 */
async function follow($: Engine, stop: { now: boolean }): Promise<void> {
  let buffer = ''
  let isRunning = false
  try {
    const turn = (await read($, stages)).turn
    const cwd = await $.session.cwd()
    const child = $.process.spawn({ argv: ['node', engine($), 'journeys', '--follow'], cwd })
    for await (const piece of child) {
      if (piece.stream !== 'stdout') continue
      buffer += piece.text
      let newline = buffer.indexOf('\n')
      let isOver = false
      while (newline >= 0) {
        const event = parse(buffer.slice(0, newline))
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (event === undefined) continue
        if (event.t === 'journey') {
          const first = !isRunning
          isRunning = true
          const at = event.at ?? ''
          await update($, live, was => {
            const tests = was !== null && was.at === at ? was.tests : []
            return {
              name: 'claude', total: event.total, done: event.done, at, turn, isRunning: true,
              tests: tests.some(t => t.id === event.test.id) ? tests.map(t => (t.id === event.test.id ? event.test : t)) : [...tests, event.test],
            }
          })
          if (first) await show($)
        }
        if (event.t === 'journeyEnd') isOver = true
      }
      // The command returned and no run is in flight: it was not a test run
      // after all, or it has finished.
      if (isOver || (stop.now && !isRunning)) break
    }
  } catch {
    /* the session is ending, or there is no Node: nothing to follow */
  }
  await update($, live, was => (was === null ? was : { ...was, isRunning: false })).catch(() => undefined)
  await refreshLive($)
}

async function setPaused($: Engine, paused: boolean): Promise<void> {
  await $.process.run(['node', engine($), paused ? 'pause' : 'resume'], { timeoutMs: 15_000 })
  await update($, isPaused, () => paused)
  $.ui.status(statusOf(await read($, run), paused))
}

async function start($: Engine, args: readonly string[]): Promise<void> {
  const cwd = await $.session.cwd()
  // Not awaited: a run can take a minute, and the press or command that
  // started it should return at once. The loop inside carries on drawing.
  void drive($, args, cwd)
}

/** Note that the code map was consulted this turn, and what was asked of it. */
async function usedMap($: Engine, what: string): Promise<void> {
  await update($, stages, s => ({ ...s, map: { what: what.slice(0, 80), turn: s.turn } }))
  await show($)
}

/**
 * What Claude is told about the stages, written from what this project has.
 *
 * Without this the stages are five rows nobody uses. It says only what is
 * true here: no map is mentioned where there is none, no browser where there
 * is no Playwright. Null when hstack has nothing to do in this project.
 */
function guidance(p: HstackProject | null): string | null {
  if (p === null) return null
  const lines: string[] = []
  if (p.checks.length > 0) {
    lines.push(`- Pre-flight: when you stop after editing, this project's checks (${p.checks.slice(0, 6).join(', ')}) run by themselves on what changed, and a new failure is sent back to you. You do not need to run them by hand first.`)
  }
  if (p.map.exists) {
    const age = p.map.commitsSince ? ` It is ${count(p.map.commitsSince, 'commit')} old; \`hstack map build\` refreshes it in under a minute.` : ''
    lines.push(`- Map: this project has a code graph. Before a change that crosses modules, ask it — \`graphify explain "<symbol>"\`, \`graphify path "<a>" "<b>"\` — instead of reading many files.${age}`)
  }
  if (p.journeys.length > 0) {
    const where = p.journeys[0]?.cwd !== undefined && p.journeys[0].cwd !== '.' ? ` from ${p.journeys[0].cwd}` : ''
    lines.push(`- Clicker and proof: this project has Playwright. After changing app code, run the journey that covers what you changed${where} — \`npx playwright test <file> --workers=1\` — before you stop; if none covers it, write one with the prove skill. If you skip this you are asked for it once.`)
  }
  if (lines.length === 0) return null
  return ['hstack is installed. A pane shows five stages — briefing, map, pre-flight, clicker, proof — and each lights up only when you actually do it.', ...lines].join('\n')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'hstack',
      description: "Show hstack's five stages in a pane; run, all, journeys, pause or resume",
      argumentHint: '[run|all|journeys|pause|resume]',
    })
    const started = await next(e)
    void sync($)
    return started
  })

  on('command.run', { command: 'hstack' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    // Asking for it by name is the person saying they want the pane back.
    await update($, isDismissed, () => false)
    await $.ui.open({ id: PANE, title: TITLE })
    if (arg === 'pause' || arg === 'resume') {
      await setPaused($, arg === 'pause')
      return { text: arg === 'pause' ? 'The gate is paused for this checkout.' : 'The gate is back on.' }
    }
    if (arg === 'run' || arg === 'all') {
      await start($, arg === 'all' ? ['verify', '--all'] : ['verify'])
      return { text: arg === 'all' ? 'Running every check.' : 'Running the checks for what this branch touches.' }
    }
    if (arg === 'journeys') {
      await start($, ['verify', '--kind', 'e2e'])
      return { text: 'Running the Playwright journeys.' }
    }
    return { text: 'Pane opened.' }
  })

  // A new prompt is a new turn: everything lit goes grey until it is done again.
  // The facts are read again too: the session may have moved to another
  // project since they were last read, and grey lines describing the last one
  // would be wrong about this one.
  on('prompt.submit', async ($, e, next) => {
    await update($, stages, s => ({ ...s, turn: s.turn + 1 }))
    void sync($)
    return next(e)
  })

  // BRIEFING. Each instruction file as Claude Code loads it — the nested ones
  // too, which arrive only when work reaches their directory.
  on('classic.InstructionsLoaded', async ($, e, next) => {
    // Inside the project: its path there. The person's own file, loaded for
    // every project, is shown as theirs rather than as if it lived in this one.
    const tail = e.file_path.split('/').slice(-2).join('/')
    const label = e.file_path.startsWith(`${e.cwd}/`) ? e.file_path.slice(e.cwd.length + 1) : e.memory_type === 'User' ? `~/${tail}` : tail
    await update($, stages, s => (s.briefing.some(b => b.path === e.file_path) ? s : { ...s, briefing: [...s.briefing, { label, path: e.file_path }] }))
    return next(e)
  })

  // Tell Claude the stages exist, in terms of what this project actually has.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const text = guidance(await read($, project))
    if (text === null) return composed
    return { sections: [...composed.sections, { id: 'hstack:stages', text, scope: 'session' as const }] }
  })

  // MAP and CLICKER, from the commands Claude runs.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const asked = /(?:^|[\s;&|(])(graphify\s+(?:explain|path|query)\b[^|;&\n]*|hstack\s+map(?:\s+build)?)/.exec(e.command)
    if (asked?.[1] !== undefined) void usedMap($, asked[1].trim())
    // Claude runs journeys with plain `npx playwright test`, not through the
    // engine. Those runs journal themselves (see the SessionStart hook), so
    // follow the journal while the command runs.
    const isBrowser = /playwright/i.test(e.command)
    const stop = { now: false }
    if (isBrowser) void follow($, stop)
    const ran = await next(e)
    stop.now = true
    // An npm script can be a browser run without saying so: ask afterwards.
    if (!isBrowser && /\be2e\b|\btest\b/i.test(e.command)) void refreshLive($)
    return ran
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    if (e.file_path.includes('graphify-out/')) void usedMap($, `read ${e.file_path.split('/').pop() ?? 'the graph'}`)
    return next(e)
  }).catch(($, e, next) => next(e))

  // The graph's own tools, where a project serves them over MCP.
  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    if (tool.startsWith('mcp__') && tool.toLowerCase().includes('graphify')) void usedMap($, tool.split('__').pop() ?? tool)
    return next(e)
  }).catch(($, e, next) => next(e))

  // The person closed the pane: do not put it back on the next run. /hstack does.
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') await update($, isDismissed, () => true)
    return next(e)
  })

  on('classic.Stop', async ($, e, next) => {
    if (!(await read($, isPaused))) {
      await new Promise<void>(resolve => {
        void drive($, ['gate', '--prerun', '--session', e.session_id], e.cwd, resolve)
      })
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const table = $.ui.resolve(e)
    const { Box, Button, Link, Text } = table
    const r = await read($, run)
    const paused = await read($, isPaused)
    const claudes = await read($, live)
    const facts = await read($, project)
    const st = await read($, stages)

    const failed = r.checks.filter(c => c.state === 'failed')
    const isRunning = r.phase === 'running'
    const finished = r.checks.filter(c => c.state !== 'pending' && c.state !== 'running').length

    // ── what is lit: used in the turn that is on screen
    const ranThisTurn = r.phase !== 'idle' && r.turn === st.turn
    const claudesThisTurn = claudes !== null && claudes.turn === st.turn
    const journeysNow: HstackJourney[] = [...(claudesThisTurn && claudes !== null ? [claudes] : []), ...(ranThisTurn ? r.journeys : [])]
    const tests = journeysNow.flatMap(j => j.tests)
    const browserRunning = (claudesThisTurn && claudes?.isRunning === true) || (isRunning && r.checks.some(c => c.kind === 'e2e' && c.state === 'running'))
    // What is on disk for this directory, then anything heard loading that is
    // not already among it — a nested file, reached only as work got there.
    const onDisk = facts?.instructions ?? []
    const briefed = [...onDisk.map(i => i.label), ...st.briefing.filter(b => !onDisk.some(i => i.path === b.path)).map(b => b.label)]
    const mapNow = st.map !== undefined && st.map.turn === st.turn ? st.map : undefined
    const proofVerdict = ranThisTurn ? r.proof : undefined

    type Tone = 'off' | 'on' | 'busy' | 'good' | 'bad' | 'warn'
    const colorOf = (tone: Tone) => (tone === 'good' ? 'success' : tone === 'bad' ? 'error' : tone === 'warn' ? 'warning' : tone === 'busy' ? 'suggestion' : undefined)

    // One stage: a dot that is hollow until it happens, its name, and a line
    // of what it found. Everything about a stage that has not happened this
    // turn is dim, so the five read as a row of lights.
    const stage = (name: string, tone: Tone, line: string) => (
      <Box flexDirection="row" gap={1}>
        <Box flexShrink={0}>
          <Text color={colorOf(tone)} dimColor={tone === 'off'} bold={tone !== 'off'}>
            {tone === 'off' ? '○' : tone === 'busy' ? '◐' : '●'} {name}
          </Text>
        </Box>
        <Box flexGrow={1}>
          <Text dimColor={tone === 'off'} color={tone === 'bad' || tone === 'warn' ? colorOf(tone) : undefined} wrap="truncate-end">
            {line}
          </Text>
        </Box>
      </Box>
    )

    const tint = (state: string) =>
      state === 'passed' ? 'success' : state === 'failed' || state === 'timedOut' || state === 'interrupted' ? 'error' : state === 'known' ? 'warning' : undefined

    // One line per check: what it is, how it went in its own words — "1324
    // passed (1327)" — or the command where it has none, and how long it took.
    const checkRow = (c: HstackCheck) => {
      const detail = c.state === 'known' ? `already failing${c.summary !== undefined ? ` · ${c.summary}` : ''}` : (c.summary ?? c.command ?? '')
      const hasJourney = r.journeys.some(j => j.name === c.name && j.tests.length > 0)
      return (
        <Box flexDirection="column" paddingLeft={2}>
          <Box flexDirection="row" gap={1}>
            <Box flexShrink={0}>
              <Text color={tint(c.state)} dimColor={c.state === 'pending'} bold={c.state === 'running' || c.state === 'failed'}>
                {SYMBOL[c.state]} {c.name}
              </Text>
            </Box>
            <Box flexGrow={1}>
              <Text dimColor wrap="truncate-end">
                {detail}
                {c.cwd !== undefined && c.summary === undefined && c.state !== 'known' ? `  in ${c.cwd}` : ''}
              </Text>
            </Box>
            <Box flexShrink={0}>
              <Text dimColor>{seconds(c.ms)}</Text>
            </Box>
          </Box>
          {/* A browser suite that died before its first test has no journey to
              show, and then its own output is all there is to go on. */}
          {c.state === 'failed' && !hasJourney && (c.problems ?? []).slice(-8).map(line => <Text maxLines={3}>  {line}</Text>)}
          {c.state === 'failed' && c.old !== undefined && c.old > 0 && <Text dimColor>  {count(c.old, 'older problem')} not shown</Text>}
        </Box>
      )
    }

    const stepRow = (s: HstackStep) => (
      <Box flexDirection="column" paddingLeft={4 + s.depth * 2}>
        <Text color={s.status === 'failed' ? 'error' : undefined} dimColor={s.status === 'passed'} wrap="truncate-end">
          {s.status === 'passed' ? '✓' : s.status === 'failed' ? '✗' : '›'} {s.title}
        </Text>
        {s.error !== undefined && (
          <Text color="error" maxLines={3}>
            {'  '}
            {s.error}
          </Text>
        )}
      </Box>
    )

    // Steps for the tests worth reading: any that failed or is running, and
    // the newest. A suite of forty passing tests is forty lines.
    const isOpen = (t: HstackTest, all: readonly HstackTest[]) => all.length <= 3 || t === all[all.length - 1] || isBad(t) || t.status === 'running'

    const testRow = (t: HstackTest, all: readonly HstackTest[]) => {
      const shown = t.steps.slice(-14)
      return (
        <Box flexDirection="column" paddingLeft={2}>
          <Box flexDirection="row" gap={1}>
            <Box flexGrow={1}>
              <Text color={tint(t.status)} bold={t.status !== 'passed' && t.status !== 'skipped'} wrap="truncate-end">
                {t.status === 'passed' ? '✓' : t.status === 'running' ? '›' : t.status === 'skipped' ? '–' : '✗'} {t.title}
              </Text>
            </Box>
            <Box flexShrink={0}>
              <Text dimColor>{seconds(t.ms)}</Text>
            </Box>
          </Box>
          {isOpen(t, all) && t.steps.length > shown.length && <Text dimColor>    … {count(t.steps.length - shown.length, 'earlier step')}</Text>}
          {isOpen(t, all) && shown.map(stepRow)}
        </Box>
      )
    }

    // What each observer saw of one journey. "none asserted" is said out loud:
    // a journey that never checked the wire has not proved the wire.
    const evidence = (t: HstackTest, withTitle: boolean) => {
      const api = t.proof?.api
      const data = t.proof?.data
      const badCall = api?.asserted.find(a => !a.ok)
      const badStore = data?.stored.find(d => !d.ok)
      return (
        <Box flexDirection="column" paddingLeft={2}>
          {withTitle && (
            <Text dimColor wrap="truncate-end">
              {t.title}
            </Text>
          )}
          <Box flexDirection="row" gap={1}>
            <Text dimColor>ui  </Text>
            {t.screen !== undefined ? <Link href={`file://${t.screen}`} label="final screen ↗" /> : <Text dimColor>no screenshot</Text>}
          </Box>
          <Box flexDirection="row" gap={1}>
            <Text dimColor>api </Text>
            <Text
              color={badCall !== undefined || (api?.serverErrors ?? 0) > 0 ? 'error' : api !== undefined && api.asserted.length > 0 ? 'success' : undefined}
              dimColor={api === undefined || api.asserted.length === 0}
              wrap="truncate-end"
            >
              {api === undefined
                ? 'not recorded'
                : badCall !== undefined
                  ? `✗ ${badCall.method} ${badCall.url ?? badCall.pattern ?? ''} expected ${badCall.expected}, got ${badCall.actual ?? 'no such call'}`
                  : api.asserted.length > 0
                    ? `✓ ${api.asserted.map(a => `${a.method} ${a.url ?? ''} → ${a.expected}`).join(', ')}`
                    : 'none asserted'}
              {api !== undefined ? ` · ${count(api.calls, 'call')}` : ''}
              {api !== undefined && api.serverErrors > 0 ? ` · ${count(api.serverErrors, 'server error')}` : ''}
            </Text>
          </Box>
          <Box flexDirection="row" gap={1}>
            <Text dimColor>data</Text>
            <Text color={badStore !== undefined ? 'error' : data !== undefined && data.stored.length > 0 ? 'success' : undefined} dimColor={data === undefined || data.stored.length === 0} wrap="truncate-end">
              {data === undefined
                ? 'not recorded'
                : badStore !== undefined
                  ? `✗ ${badStore.path} not stored (${badStore.status})`
                  : data.stored.length > 0
                    ? `✓ ${data.stored.map(d => d.path).join(', ')} stored`
                    : data.reads.length > 0
                      ? `${count(data.reads.length, 'read')}, none asserted`
                      : 'nothing read back'}
            </Text>
          </Box>
        </Box>
      )
    }

    // ── the five lines
    const briefingLine = briefed.length > 0 ? briefed.join(', ') : 'no CLAUDE.md or AGENTS.md here'

    const mapLine =
      mapNow !== undefined
        ? mapNow.what
        : facts === null
          ? ''
          : !facts.map.installed
            ? 'graphify is not installed'
            : !facts.map.exists
              ? 'no graph yet'
              : facts.map.commitsSince
                ? `not consulted this turn · graph is ${count(facts.map.commitsSince, 'commit')} old`
                : 'not consulted this turn'

    const preflightTone: Tone = !ranThisTurn ? 'off' : isRunning ? 'busy' : r.error !== undefined || failed.length > 0 ? 'bad' : 'good'
    // Grey, but not blank: a stage that did not run this turn still says what
    // it found the last time it did. A failure left for the person must not
    // disappear because they typed something else.
    const preflightLine = !ranThisTurn
      ? paused
        ? 'gate paused'
        : r.phase === 'done'
          ? `last: ${verdict(r)}`
          : facts !== null && facts.checks.length > 0
          ? `runs when a turn leaves edits · ${facts.checks.slice(0, 4).join(', ')}${facts.checks.length > 4 ? ` +${facts.checks.length - 4}` : ''}`
          : 'runs when a turn leaves edits'
      : isRunning
        ? `${finished}/${r.checks.length}${r.checks.find(c => c.state === 'running') ? ` · ${r.checks.find(c => c.state === 'running')?.name ?? ''}` : ''}`
        : `${verdict(r)}${r.ms !== undefined ? ` · ${seconds(r.ms)}` : ''}`

    const badTests = tests.filter(isBad).length
    const clickerTone: Tone = tests.length === 0 && !browserRunning ? 'off' : browserRunning ? 'busy' : badTests > 0 ? 'bad' : 'good'
    const earlier = [...(claudes !== null && !claudesThisTurn ? claudes.tests : []), ...(ranThisTurn ? [] : r.journeys.flatMap(j => j.tests))]
    const earlierBad = earlier.filter(isBad).length
    const clickerLine =
      tests.length === 0 && !browserRunning
        ? earlier.length > 0
          ? `last: ${earlierBad > 0 ? `${earlierBad} of ${count(earlier.length, 'journey')} failed` : `${count(earlier.length, 'journey')} passed`}`
          : facts !== null && facts.journeys.length === 0
            ? 'no Playwright here'
            : 'no browser run this turn'
        : browserRunning
          ? `${tests.filter(t => t.status !== 'running').length} done · ${tests.find(t => t.status === 'running')?.title ?? 'starting'}`
          : badTests > 0
            ? `${badTests} of ${count(tests.length, 'journey')} failed`
            : `${count(tests.length, 'journey')} passed`

    // The three observers, across every journey of the turn.
    const done = tests.filter(t => t.status !== 'running')
    const mark = (bad: boolean, good: boolean) => (bad ? '✗' : good ? '✓' : '–')
    const ui = mark(false, done.length > 0 && done.every(t => t.screen !== undefined))
    const api = mark(done.some(t => t.proof?.api?.asserted.some(a => !a.ok) === true || (t.proof?.api?.serverErrors ?? 0) > 0), done.some(t => (t.proof?.api?.asserted.length ?? 0) > 0))
    const data = mark(done.some(t => t.proof?.data?.stored.some(d => !d.ok) === true), done.some(t => (t.proof?.data?.stored.length ?? 0) > 0))
    const asked = proofVerdict !== undefined && (proofVerdict.state === 'none' || proofVerdict.state === 'stale')
    const proofTone: Tone = done.length === 0 ? (asked ? 'warn' : 'off') : api === '✗' || data === '✗' || badTests > 0 ? 'bad' : api === '✓' || data === '✓' ? 'good' : 'warn'
    const proofLine =
      done.length === 0
        ? asked
          ? proofVerdict?.state === 'stale'
            ? 'the code changed after the journey ran — asked to run it again'
            : 'the app changed and no journey has run — asked to prove it'
          : 'nothing proved this turn'
        : `ui ${ui} · api ${api} · data ${data}${ui === '–' && api === '–' && data === '–' ? ' — journeys ran without the three-channel fixture' : ''}`

    const evidenceFor = done.filter(t => isOpen(t, done) && (t.proof !== undefined || t.screen !== undefined))
    const pictured = [...done].reverse().find(t => t.screen !== undefined && (isBad(t) || t === done[done.length - 1]))
    const ciOnly = r.notes.map(n => /^CI runs `([^`]+)`/.exec(n)?.[1]).filter((x): x is string => x !== undefined)
    const otherNotes = r.notes.filter(n => !/^CI runs `/.test(n))

    return (
      <Box flexDirection="column">
        {stage('BRIEFING', briefed.length > 0 ? 'on' : 'off', briefingLine)}

        {stage('MAP', mapNow !== undefined ? 'on' : 'off', mapLine)}

        {stage('PRE-FLIGHT', preflightTone, preflightLine)}
        {ranThisTurn && r.checks.filter(c => c.state !== 'failed').map(checkRow)}
        {ranThisTurn && r.unavailable.map(u => (
          <Box paddingLeft={2}>
            <Text dimColor wrap="truncate-end">
              – {u.name}  {u.why}
            </Text>
          </Box>
        ))}
        {ranThisTurn && failed.map(checkRow)}
        {ranThisTurn && r.phase === 'done' && ciOnly.length > 0 && (
          <Box paddingLeft={2}>
            <Text dimColor wrap="truncate-end">
              CI also runs {ciOnly.join(', ')} — not mirrored here
            </Text>
          </Box>
        )}
        {ranThisTurn && r.phase === 'done' && otherNotes.slice(0, 2).map(n => (
          <Box paddingLeft={2}>
            <Text dimColor maxLines={2}>
              {n}
            </Text>
          </Box>
        ))}

        {stage('CLICKER', clickerTone, clickerLine)}
        {journeysNow.map(j => (
          <Box flexDirection="column">
            {journeysNow.length > 1 && (
              <Box paddingLeft={2}>
                <Text dimColor>{j.name === 'claude' ? 'run by Claude' : j.name}</Text>
              </Box>
            )}
            {j.tests.map(t => testRow(t, j.tests))}
          </Box>
        ))}

        {stage('PROOF', proofTone, proofLine)}
        {evidenceFor.map(t => evidence(t, evidenceFor.length > 1))}
        {'Image' in table && pictured !== undefined && pictured.screen !== undefined && (
          <Box paddingLeft={2}>
            <table.Image
              key="screen"
              source={{ file: pictured.screen, format: 'png' }}
              columns={Math.max(20, Math.min(e.props.bodyColumns - 2, 72))}
              rows={14}
              alt="(this terminal cannot draw the screenshot: open it with the link above)"
            />
          </Box>
        )}

        <Box flexDirection="row" gap={2} marginTop={1}>
          <Button key="run" label="Re-run" hotkey="r" plain onPress={() => start($, ['verify'])} />
          <Button key="all" label="Run all" hotkey="a" plain onPress={() => start($, ['verify', '--all'])} />
          <Button key="journeys" label="Journeys" hotkey="j" plain onPress={() => start($, ['verify', '--kind', 'e2e'])} />
          <Button key="pause" label={paused ? 'Resume gate' : 'Pause gate'} hotkey="p" plain onPress={() => setPaused($, !paused)} />
        </Box>
      </Box>
    )
  })
}
