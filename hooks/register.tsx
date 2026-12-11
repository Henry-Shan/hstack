// The hstack pane: three stages, always on screen, each lit only when Claude
// has actually done it.
//
//   Context   the project's instructions are loaded
//   Checks    the project's own checks ran on what changed: static analysis,
//             and the tests that run without the app
//   Verify    the change was driven in a real browser, and the screen, the
//             wire and the store each said it worked
//
// Checks and Verify are the two tiers of the pyramid this grew out of: cheap,
// deterministic analysis underneath, running the thing above it. They were
// first drawn as three stages under names of hstack's own — pre-flight,
// clicker, proof — which the person it was built for had to ask the meaning
// of. A stage name nobody has to ask about is worth more than a clever one.
// There was a fourth stage, Map, lit when Claude consulted a code graph; it
// was nothing hstack could hold anyone to, and it was removed.
//
// Grey means it has not happened for the code as it stands. A check or a
// journey stays lit until Claude edits a file again, because that is the
// moment it stops being true — not when the next prompt arrives. The first
// version greyed everything on any new prompt, a slash command included, so
// the results were lit only while nobody was looking.
//
// The four rows never move. One stage at a time is shown in full, in a card
// beneath them: the checks behind Checks, a journey's steps and its evidence
// behind Verify. The card follows what is happening — a failure first — until
// the person picks a stage, with a click or its number key. The first layout
// opened each stage in place, and three open at once were one long green list
// with the rows scattered through it.
//
// Nothing here is for the person to run. There are no "run" buttons: someone
// pressing one out of nowhere has no task to verify, and only the agent that
// just changed something knows which journey covers it. The stages are the
// agent's own closing workflow, and this pane is where the person watches it.
//
// This module draws, and tells Claude the workflow. It decides nothing.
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

import type { HstackCheck, HstackContext, HstackDoc, HstackJourney, HstackLive, HstackMetrics, HstackProject, HstackRun, HstackStageName, HstackStages, HstackTest } from '../types'

import { managingContext } from './clm/prompts'
import { HOST_WORDS, pieces, short } from './context'
import { after, answer, askUndo, byHand, dropUndo, handOver, metered, mirror, switchLive } from './live'
import type { Asked, Policy, Size } from './live'
import { look, registerVoice, switchVoice, voiceRows } from './speak'
import { endTeam, postStatus, registerTeam, resumeTeam, teamCommand, teamRow } from './team'

const PANE = 'hstack'
const TITLE = 'hstack'

const IDLE: HstackRun = { phase: 'idle', trigger: 'gate', checks: [], journeys: [], unavailable: [], notes: [], changed: 0 }
const NO_STAGES: HstackStages = { rev: 0, instructions: [] }

// Change a tag when the value's fields change: what an earlier version stored
// outlives a reload, and the tag is what declines it.
const run = atom({ plugin: 'hstack', key: 'run' } as const, IDLE, { shape: 'run-4' })
const live = atom({ plugin: 'hstack', key: 'live' } as const, null, { shape: 'live-3' })
const project = atom({ plugin: 'hstack', key: 'project' } as const, null, { shape: 'project-2' })
const stages = atom({ plugin: 'hstack', key: 'stages' } as const, NO_STAGES, { shape: 'stages-4' })
const usage = atom({ plugin: 'hstack', key: 'usage' } as const, null, { shape: 'usage-1' })
/** The last seven days of the session record, a line's worth: `hstack stats --brief`. */
const metrics = atom({ plugin: 'hstack', key: 'metrics' } as const, null, { shape: 'metrics-1' })
const docs = atom({ plugin: 'hstack', key: 'docs' } as const, {}, { shape: 'docs-1' })
const isPaused = atom({ plugin: 'hstack', key: 'isPaused' } as const, false)
const isDismissed = atom({ plugin: 'hstack', key: 'isDismissed' } as const, false)
// Off until the person asks for it in this session: see `/hstack` below.
const isOn = atom({ plugin: 'hstack', key: 'isOn' } as const, false)
// Asked for while a turn ran, by the word above the prompt: on when that turn ends.
const isWaiting = atom({ plugin: 'hstack', key: 'isWaiting' } as const, false)
// Live context comes on with hstack. Not in a session where the person
// switched it off: there it stays off until they ask for it by name.
const isContextOff = atom({ plugin: 'hstack', key: 'isContextOff' } as const, false)
// Live context: the same value live.ts keeps. Named here as well because a
// module's reads are checked against the atoms written in its own file.
const NO_CONTEXT: HstackContext = { isOn: false, applied: 0 }
const context = atom({ plugin: 'hstack', key: 'context' } as const, NO_CONTEXT, { shape: 'context-2' })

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
  // Short enough for a row in a narrow pane: a row that wraps pushes the ones
  // under it down. What the gate did about it is a line in the card.
  return `${failed.length} of ${count(r.checks.length, 'check')} failed`
}

/** What the gate did about a failure, for the card. */
function gateNote(r: HstackRun): string | undefined {
  if (!r.checks.some(c => c.state === 'failed')) return undefined
  if (r.action === 'block') return `sent back to be fixed · attempt ${r.attempt ?? 1} of ${r.maxAttempts ?? 3}`
  if (r.action === 'release') return r.note ?? 'left for you'
  return undefined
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
        ...(r.rev !== undefined ? { rev: r.rev } : {}),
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

/** The record's last seven days, read again: after a turn, and as hstack comes on. */
async function refreshMetrics($: Engine): Promise<void> {
  try {
    const { stdout } = await $.process.run(['node', engine($), 'stats', '--all', '--since', '7d', '--brief'], { timeoutMs: 30_000 })
    const read7 = JSON.parse(stdout.trim()) as HstackMetrics
    await update($, metrics, () => read7)
  } catch {
    /* the row keeps what it had */
  }
}

/** The metrics page, in the browser: drawn from the record, a file on this machine. */
async function openMetrics($: Engine): Promise<string> {
  try {
    const { stdout } = await $.process.run(['node', engine($), 'stats', '--all', '--view'], { timeoutMs: 30_000 })
    return `hstack metrics: ${stdout.trim()}`
  } catch (err) {
    return `hstack: the metrics page could not be made: ${err instanceof Error ? err.message : String(err)}`
  }
}

/** The row's words: what matters first, so a narrow pane cuts the least of it. */
function metricsLine(m: HstackMetrics | null): string {
  if (m === null) return 'reading the record…'
  if (m.tasks === 0) return 'no tasks yet'
  const k = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)))
  const verified = m.verifiedRate === null ? '— verified' : `${Math.round(m.verifiedRate * 100)}% verified`
  return `${verified} · ${m.falseDone}/${m.claims} false done · ${m.tasks} task${m.tasks === 1 ? '' : 's'} · ${k(m.tokens)} tok`
}

/** Put the pane on screen, unless the person closed it. */
async function show($: Engine): Promise<void> {
  // Unasked, so the engine seats it only where there is room for a sidebar; on
  // a narrow terminal the status line carries it instead.
  if ((await read($, isOn)) && !(await read($, isDismissed))) void $.ui.open({ id: PANE, title: TITLE })
}

/**
 * Switch hstack on or off for this session, here and for the hooks Claude
 * Code runs by itself — the snapshot at each prompt, the gate at each stop —
 * which look for the session's mark on disk.
 */
async function switchOn($: Engine, on: boolean): Promise<void> {
  await update($, isOn, () => on)
  if (on) void refreshMetrics($)
  // In the background: the voice's server and the sleep command are looked for
  // without holding up the switch, whose own writes come next.
  void switchVoice($, on)
  if (!on) await endTeam($)
  try {
    await $.process.run(['node', engine($), on ? 'on' : 'off', '--session', await $.session.id()], { timeoutMs: 15_000 })
  } catch {
    // No Node: the pane still works for looking, and says so when a run is tried.
  }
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
        const rev = (await read($, stages)).rev
        const before = await read($, run)
        const after = await update($, run, r => {
          const next = applyEvent(r, event)
          // A run is about the code as it stood when it started: that is what
          // keeps it lit, until the code is edited again.
          return event.t === 'plan' ? { ...next, rev } : next
        })
        hear()
        if (event.t === 'plan') {
          if (event.checks.length > 0) await show($)
        }
        // A failure is what the card is for: it takes it back from whatever
        // stage the person had picked.
        if (event.t === 'done' && after.checks.some(c => c.state === 'failed')) await follows($)
        if (after !== before) $.ui.status(statusOf(after, await read($, isPaused)))
      }
    }
  } catch {
    // The session may be ending under this loop, in which case saying so
    // fails too. Nothing is left to tell.
    try {
      // Stamped like any other run, so that it is drawn: "the engine would
      // not start" is a result too.
      const rev = (await read($, stages)).rev
      await update($, run, r => ({
        ...r,
        rev,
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
async function sync($: Engine, isFresh = false): Promise<void> {
  try {
    const { exitCode, stdout } = await $.process.run(['node', engine($), 'project'], { timeoutMs: 20_000 })
    if (exitCode !== 0) return
    const facts = JSON.parse(stdout) as Partial<Omit<HstackProject, 'verify'>> & { paused?: boolean; proof?: unknown } & Recorded
    // Every field defaulted: the pane draws from this on every render, and a
    // missing one must cost a detail, not the whole drawing. hstack's own
    // checks caught exactly that — a field read off an answer that did not
    // carry it took the pane down to nothing.
    await update($, project, () => ({
      instructions: facts.instructions ?? [],
      checks: facts.checks ?? [],
      journeys: facts.journeys ?? [],
      verify: facts.proof === 'required' ? ('required' as const) : facts.proof === 'off' || facts.proof === false ? ('off' as const) : ('optional' as const),
      ...(facts.context !== undefined && facts.context !== null && typeof facts.context === 'object' ? { context: facts.context } : {}),
    }))
    await update($, isPaused, () => facts.paused === true)
    if (facts.paused === true) $.ui.status('gate paused')
    await restore($, facts, isFresh)
  } catch {
    // No Node, or not a repository: there is nothing to show yet, and the
    // first run will say why if it cannot start either.
  }
}

/** What `hstack project` says about the last run on record. */
type Recorded = {
  last?: {
    trigger?: HstackRun['trigger']; at?: string; ms?: number; ok?: boolean; changed?: number; reason?: string | null; isCurrent?: boolean
    checks?: (HstackCheck & { tail?: string[]; journey?: { total: number; done: number; tests: HstackTest[] } })[]
    unavailable?: HstackRun['unavailable']; notes?: string[]; proof?: HstackRun['proof']
    gate?: { action?: HstackRun['action']; attempt?: number; maxAttempts?: number; note?: string; why?: string }
  } | null
  journey?: { total: number; done: number; tests: HstackTest[]; at: string; isCurrent?: boolean } | null
}

/**
 * Show the last run on record, where the pane has nothing newer of its own.
 *
 * A pane is opened in sessions that began before it, reloaded while it is
 * being worked on, and started fresh every morning. Without this each of
 * those begins blank, and "did the checks pass?" is answered by five grey
 * dots when the answer is on disk. Whether the result is drawn lit is the
 * engine's call: it is lit only if the tree has not changed since.
 */
async function restore($: Engine, facts: Recorded, isFresh = false): Promise<void> {
  const rev = (await read($, stages)).rev
  const last = facts.last
  if (last !== undefined && last !== null && last.at !== undefined) {
    const at = last.at
    await update($, run, r => {
      // Never over something happening now, or something newer — unless the
      // record is known to be the newest thing there is: Claude has just run
      // its own pre-flight, and this is its result.
      if (!isFresh && (r.phase === 'running' || (r.at !== undefined && r.at >= at))) return r
      const checks = last.checks ?? []
      return {
        phase: 'done' as const, trigger: last.trigger ?? 'gate', changed: last.changed ?? 0, at,
        // -1 is no revision the pane will ever be at: recorded, but not current.
        rev: last.isCurrent === true ? rev : -1,
        unavailable: last.unavailable ?? [], notes: last.notes ?? [],
        checks: checks.map(c => ({
          name: c.name, state: c.state,
          ...(c.kind !== undefined ? { kind: c.kind } : {}),
          ...(c.command !== undefined ? { command: c.command } : {}),
          ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
          ...(c.ms !== undefined ? { ms: c.ms } : {}),
          ...(c.summary !== undefined ? { summary: c.summary } : {}),
          ...(c.state === 'failed' ? { problems: c.problems !== undefined && c.problems.length > 0 ? c.problems : (c.tail ?? []).slice(-6) } : {}),
          ...(c.old !== undefined ? { old: c.old } : {}),
        })),
        journeys: checks.filter(c => c.journey !== undefined).map(c => ({ name: c.name, total: c.journey?.total ?? 0, done: c.journey?.done ?? 0, tests: c.journey?.tests ?? [] })),
        ...(last.ms !== undefined ? { ms: last.ms } : {}),
        ...(last.ok !== undefined ? { ok: last.ok } : {}),
        ...(typeof last.reason === 'string' ? { reason: last.reason } : {}),
        ...(last.proof !== undefined ? { proof: last.proof } : {}),
        ...(last.gate?.action !== undefined ? { action: last.gate.action } : {}),
        ...(last.gate?.attempt !== undefined ? { attempt: last.gate.attempt } : {}),
        ...(last.gate?.maxAttempts !== undefined ? { maxAttempts: last.gate.maxAttempts } : {}),
        ...(last.gate?.note !== undefined ? { note: last.gate.note } : {}),
        ...(last.gate?.why !== undefined ? { why: last.gate.why } : {}),
      }
    })
  }
  if (isFresh && last?.checks?.some(c => c.state === 'failed') === true) await follows($)
  const journey = facts.journey
  if (journey !== undefined && journey !== null) {
    await update($, live, was => {
      if (was !== null && (was.isRunning === true || was.at >= journey.at)) return was
      return { name: 'claude', total: journey.total, done: journey.done, tests: journey.tests, at: journey.at, rev: journey.isCurrent === true ? rev : -1 }
    })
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
    const rev = (await read($, stages)).rev
    await update($, live, () => ({ name: 'claude', total: found.total, done: found.done, tests: found.tests, at: found.at, rev }))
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
    const rev = (await read($, stages)).rev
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
              name: 'claude', total: event.total, done: event.done, at, rev, isRunning: true,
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
  if ((await read($, live))?.tests.some(isBad) === true) await follows($)
}

async function setPaused($: Engine, paused: boolean): Promise<void> {
  await $.process.run(['node', engine($), paused ? 'pause' : 'resume'], { timeoutMs: 15_000 })
  await update($, isPaused, () => paused)
  $.ui.status(statusOf(await read($, run), paused))
}

/**
 * Claude changed a file: whatever was verified was verified about something
 * else now. The checks and the journeys go grey until they run again.
 */
async function edited($: Engine): Promise<void> {
  // The stage the person picked stays in the card: they may be reading it.
  await update($, stages, s => ({ ...s, rev: s.rev + 1 }))
}

/**
 * Show a screenshot in the system's own viewer.
 *
 * A link would do where the terminal makes links clickable and knows what to
 * do with a file. A press works everywhere the pane does. `open` is macOS,
 * `xdg-open` most of Linux; whichever starts first wins.
 */
async function openFile($: Engine, path: string): Promise<void> {
  for (const opener of ['open', 'xdg-open']) {
    try {
      const { exitCode } = await $.process.run([opener, path], { timeoutMs: 10_000 })
      if (exitCode === 0) return
    } catch {
      /* not on this system: try the next */
    }
  }
  $.ui.toast(`Could not open ${path}`)
}

/** Put a stage in the card. Pressing the one already there closes the card. */
async function select($: Engine, name: HstackStageName, isShown: boolean): Promise<void> {
  await update($, stages, s => {
    const { isEditing: _isEditing, ...rest } = s
    return { ...rest, selected: isShown ? null : name }
  })
  // Another card is another drawing: it is read from its top. Pressed from
  // far down a long conversation, the stages being always in reach now, a
  // short card was otherwise drawn off the top of a window still scrolled
  // to where the long one had been.
  await toTop($)
}

/**
 * A file's text as the editor is handed it: whole where it may be, and
 * otherwise the piece the editor is waiting for, with how many there are.
 */
function handed(doc: HstackDoc): { text: string; draft?: string } | { total: number; part?: { index: number; text: string }; got: number } {
  if (doc.text.length <= EDITABLE) {
    const draft = drafts.get(doc.path)
    return { text: doc.text, ...(draft !== undefined && draft !== doc.text ? { draft } : {}) }
  }
  let feed = feeds.get(doc.path)
  if (feed === undefined || feed.loaded !== (doc.loaded ?? 0)) {
    feed = { loaded: doc.loaded ?? 0, index: 0, parts: pieces(doc.text) }
    feeds.set(doc.path, feed)
  }
  const piece = feed.parts[feed.index]
  return { total: feed.parts.length, ...(piece !== undefined ? { part: { index: feed.index, text: piece } } : {}), got: taking.get(doc.path)?.parts.length ?? 0 }
}

/** The editor asked for a save, or a save and to leave: done, and what came of it kept for the card. */
async function asked_($: Engine, kind: string, path: string, text: string): Promise<void> {
  await saved($, path, text)
  const now = (await read($, docs))[path]
  const isSaved = now === undefined || (now.isProblem !== true && !(now.note ?? '').startsWith('edit not applied'))
  if (now === undefined || now.isProblem !== true) dirty.delete(path)
  // `:wq`. Left only if the save was one: a save refused — it would empty
  // the file, the edit does not fit — keeps the editor and says why.
  if (kind === 'savequit' && isSaved) {
    dirty.delete(path)
    await shut($)
  }
}

/**
 * Show the conversation itself in the card: its mirror, whole, in the editor.
 *
 * The card listed the conversation's turns, a line each, and kept its text
 * behind a button and a limit — "5891 lines: too long to edit in a field
 * here". The person it was built for wanted the text itself there, to be
 * read and edited freely, and to go between it and the CLAUDE.md files
 * instead of having everything in one column. The window is not taken for
 * it, as it is for an edit asked for by name: docked, a click in the text
 * gives it the keys, and the wheel scrolls it.
 */
async function converse($: Engine, seek?: string): Promise<void> {
  const held = await read($, context)
  if (!held.isOn || held.path === undefined) return
  const file = { label: 'conversation', path: held.path }
  if (!dirty.has(file.path)) await load($, file)
  await update($, stages, s => {
    const { seek: _seek, ...rest } = s
    return { ...rest, selected: 'context' as const, file: file.path, isEditing: true, ...(seek !== undefined ? { seek } : {}) }
  })
  await toTop($)
}

/**
 * Read the last request as it was sent.
 *
 * The conversation's mirror is a rendering of the conversation. It is not
 * what the model is sent: the tools are not in it, nor the system prompt, nor
 * the messages Claude Code puts in itself. Asked "are you sure that's the
 * thing being loaded into context?", the answer was no. Claude Code records
 * each request in the session's transcript, and the engine reads the last
 * one back out of it, every message checked against the name the request
 * gave it.
 */
async function readSent($: Engine): Promise<void> {
  if (isReadingSent) return
  isReadingSent = true
  try {
    const { transcriptPath } = await $.session.info()
    const session = await $.session.id()
    const ran = await $.process.run(['node', engine($), 'request', '--transcript', transcriptPath, '--session', session], { timeoutMs: 60_000 })
    const said = ran.stdout.trim()
    let found: Sent | { error: string } | undefined
    try {
      // Where it is long, the line of output is not all of it: the file is.
      const first = JSON.parse(said) as Sent | { error: string }
      if ('error' in first) found = first
      else if (first.items[0] !== undefined) found = JSON.parse(await $.fs.read(first.items[0].file.replace(/[^/]+$/, 'manifest.json'))) as Sent
    } catch {
      const at = /"file":"([^"]+\/)\d{4}-[a-z]+\.txt"/.exec(said)?.[1]
      if (at !== undefined) found = JSON.parse(await $.fs.read(`${at}manifest.json`)) as Sent
    }
    sentNow = found ?? { error: ran.exitCode === 0 ? 'the request could not be read' : said.slice(0, 300) || 'the request could not be read' }
  } catch (err) {
    sentNow = { error: `the request could not be read: ${err instanceof Error ? err.message : String(err)}` }
  } finally {
    isReadingSent = false
  }
  await edited($)
}

/** Open one item of the request, to be read: its text as it was sent. */
async function seeSent($: Engine, item: SentItem): Promise<void> {
  const file = { label: `sent ${item.n} · ${item.kind === 'message' ? item.label : item.kind === 'tool' ? `tool ${item.label}` : item.label}`, path: item.file }
  await load($, file)
  await update($, docs, all => {
    const now = all[file.path]
    return now !== undefined ? { ...all, [file.path]: { ...now, isRecord: true as const } } : all
  })
  await update($, stages, s => {
    const { seek: _seek, ...rest } = s
    return { ...rest, selected: 'context' as const, file: file.path, isEditing: true }
  })
  await toTop($)
}

/** The item of the request before or after the one being read. */
async function stepSent($: Engine, path: string, by: number): Promise<void> {
  if (sentNow === undefined || 'error' in sentNow) return
  const at = sentNow.items.findIndex(item => item.file === path)
  const to = sentNow.items[at + by]
  if (at >= 0 && to !== undefined) await seeSent($, to)
}

/** Leave the conversation's text for another part of the card — unless something typed in it is not saved. */
async function part($: Engine, view: 'turns' | 'layers' | 'sent'): Promise<void> {
  const st = await read($, stages)
  if (st.isEditing === true && st.file !== undefined && dirty.has(st.file)) {
    const path = st.file
    await update($, docs, all => (all[path] !== undefined ? { ...all, [path]: { ...all[path], note: 'not saved — :w saves it, :q! drops what you typed', isProblem: true } } : all))
    return
  }
  if (st.isEditing === true) await shut($)
  await update($, stages, s => {
    const { at: _at, ...rest } = s
    return { ...rest, view }
  })
  await toTop($)
  if (view === 'sent') void readSent($)
}

/** Put the pane's window back at the start of what is drawn in it. */
async function toTop($: Engine): Promise<void> {
  try {
    await $.ui.scroll({ in: PANE, to: 'start' })
  } catch {
    /* nothing to scroll */
  }
}

/**
 * Give the pane the whole window.
 *
 * The line between the conversation and a docked pane is the engine's and the
 * person's: it can be dragged between 24 columns and 45% of the window, and a
 * plugin cannot move those stops. Asking for a wider dock when opening was
 * tried — `columns` on `$.ui.open` — and changed nothing in a live terminal,
 * where a width already kept for the person wins. Past the dock there is one
 * more seat, the whole window, and it is the person's to take: the engine
 * seats a pane there only on their own press. Escape gives the window back.
 */
async function full($: Engine): Promise<void> {
  await $.ui.open({ id: PANE, title: TITLE, placement: 'full' })
}

// What the person has typed into the editor and not yet saved, by path. Held
// here and not in the session's state: every keystroke would otherwise be a
// redraw, and a redraw for any other reason — the context bar moves at each
// step of a turn — must hand the field what was typed, not what was read.
const drafts = new Map<string, string>()

// A text field is a fine editor for an instruction file and a poor one for a
// book. Past this, the file is opened in the person's own editor instead.
const EDITABLE = 60_000

// Files being read for the card, by path: asked for once however many times
// the pane redraws meanwhile.
const loading = new Set<string>()

// Where the pane was last drawn — docked, or with the whole window — for the
// one helper that has to ask for the keyboard without changing that.
let seat: string = 'dock'
// Where the pane sat when an editor was opened, so that it can go back there.
let editFrom: string | undefined
// How many times the surface took the window, and the keys, from an editor
// that had them: Escape, which never reaches the editor. The editor is told
// the count, and takes a change in it as vi's Escape — normal mode.
let escapes = 0
// Files open in the editor with something typed and not saved, as the editor
// says: the text under them is not replaced, and they are not closed unasked.
const dirty = new Set<string>()
// The mirror's text as the card last asked for it, by the count of its rewrites.
let mirrorShown = -1
// The last request as it was sent, item by item, as the engine read it out of
// Claude Code's own transcript: see lib/request.mjs. Not kept in the
// session's state — it is a reading, taken again when asked for.
type SentItem = { n: number; kind: 'tool' | 'system' | 'message'; label: string; chars: number; says: string; file: string; tokens?: number; isMark?: true; holds?: string }
type Sent = { at: string | null; model: string | null; usage: { fresh: number; cacheRead: number; cacheWrite: number } | null; unresolved: number; count: { tools: number; system: number; messages: number }; items: SentItem[] }
// The list the card is showing — the turns, or the request's items — as it
// was last drawn: how many rows it has and how many fit. The wheel is held to
// that.
let listMost = 0
let sentNow: Sent | { error: string } | undefined
let isReadingSent = false
// A text too long to hand the editor whole — a drawing module is given a
// hundred thousand characters at most — goes to it in pieces, the next when
// the editor says it has the last; and a save of one comes back the same way.
const feeds = new Map<string, { loaded: number; index: number; parts: string[] }>()
const taking = new Map<string, { total: number; parts: string[]; then: string }>()

/**
 * Is this one of Claude's own instruction files?
 *
 * Only these are shown. An AGENTS.md is written for other tools, and a memory
 * index is not something a person edits; the person this was built for asked
 * for the CLAUDE.md layers and nothing else.
 */
const isClaudeFile = (path: string) => /(^|\/)CLAUDE(\.local)?\.md$/.test(path)

/**
 * Read one CLAUDE.md layer for the Context card.
 *
 * The card shows what the files say, not only that they exist: "2 instruction
 * files" answers nothing a person opening the card wants to know. Started by
 * the drawing that needs the text and not awaited by it; the pane draws
 * without, and again when it arrives.
 */
async function load($: Engine, file: { label: string; path: string }): Promise<void> {
  if (loading.has(file.path)) return
  loading.add(file.path)
  try {
    const text = await $.fs.read(file.path)
    const { version } = await $.fs.stat(file.path)
    await update($, docs, all => {
      const was = all[file.path]
      return {
        ...all,
        [file.path]: {
          path: file.path, label: file.label, text,
          ...(version !== undefined ? { version } : {}),
          ...(text.length > EDITABLE ? { isTooLong: true } : {}),
          // What happened to a save is kept while the text is still that text.
          ...(was !== undefined && was.note !== undefined && was.text === text ? { note: was.note, ...(was.isProblem === true ? { isProblem: true } : {}) } : {}),
          ...(was !== undefined && was.before !== undefined && was.text === text ? { before: was.before } : {}),
          ...(was?.gen !== undefined ? { gen: was.gen } : {}),
          ...(was?.saved !== undefined ? { saved: was.saved } : {}),
          loaded: (was?.loaded ?? 0) + (was !== undefined && was.text !== text ? 1 : 0),
        },
      }
    })
  } catch {
    await update($, docs, all => ({ ...all, [file.path]: { path: file.path, label: file.label, text: '', note: 'This file could not be read.', isProblem: true } }))
  } finally {
    loading.delete(file.path)
  }
}

/**
 * Open a layer in the editor, to be changed where it is read.
 *
 * The files Claude works under are the ones a person most wants to correct
 * the moment they see what Claude did with them.
 */
async function edit($: Engine, file: { label: string; path: string }, seek?: string): Promise<void> {
  await load($, file)
  const now = (await read($, docs))[file.path]
  if (now === undefined || (now.isProblem === true && now.text === '')) return
  if (drafts.has(file.path) && drafts.get(file.path) !== now.text) {
    await update($, docs, all => ({ ...all, [file.path]: { ...now, note: 'unsaved changes from before are still here' } }))
  }
  await update($, stages, s => {
    const { seek: _seek, ...rest } = s
    return { ...rest, selected: 'context' as const, file: file.path, isEditing: true, ...(seek !== undefined ? { seek } : {}) }
  })
  // The editor is the whole card, and scrolls itself.
  await toTop($)
  // The keys have to reach the editor, and by themselves they do not. Pressed
  // with the keyboard, the focus stays on a button that is no longer there;
  // pressed with the mouse — which is how the person this was built for
  // presses things — the pane never had the keys at all, and every letter
  // typed after clicking "edit" went to the prompt box. That is what "I cannot
  // edit the files easily" was — and, typed into the prompt box and followed
  // by Enter, it was a prompt sent to Claude.
  //
  // A docked pane cannot be given the keys for an editor of its own: there,
  // the surface hands them over on a click in it and on nothing else. A pane
  // with the whole window can. So editing takes the window — which an editor
  // is better for anyway — and gives it back when the editing is done. Escape
  // leaves it sooner, with the editor still open in the docked pane, where a
  // click in the text takes the keys.
  if (editFrom === undefined) editFrom = seat
  try {
    await $.ui.open({ id: PANE, title: TITLE, focus: true, placement: 'full' })
  } catch {
    /* no surface to focus: the editor can still be clicked */
  }
  try {
    await $.ui.focus({ requestId: PANE, key: 'editor' })
  } catch {
    /* refused: the field is still there to be clicked */
  }
}

/**
 * Save, and — where the file is the mirror of this conversation — take what
 * the person wrote as an edit to the context, as Claude's own edits are taken.
 */
/**
 * What an edit costs to take up, said before it does: the model's prompt
 * cache holds a prefix, so everything from the first changed turn on is read
 * again — and an edit far enough back loses the part before it too, since the
 * cache is looked for only twenty positions back from a request's end. Both
 * were measured; neither is a plugin's to change.
 */
async function reread_($: Engine, before: string, after: string, turns: NonNullable<HstackContext['turns']>, estimate: number): Promise<string> {
  const first = firstTouched(before, after)
  if (first === 0) return ''
  const real = (await read($, usage))?.parts?.find(part => /^messages$/i.test(part.name))?.tokens
  const scale = real !== undefined && estimate > 0 ? Math.max(1, Math.min(8, real / estimate)) : 1
  const from = turns.filter(t => t.n >= first)
  const tokens = Math.round(from.reduce((n, t) => n + t.tokens, 0) * scale)
  const isFar = from.length > 20
  return ` From turn ${first} on — about ${short(tokens)} tokens — is then read again, not from the cache${isFar ? `; and this many turns back, so is what comes before it${real !== undefined ? ` (${short(real)} in all)` : ''}` : ''}.`
}

/** The first turn of a mirror that an edit touches, by its number: the turn the first changed line is in. 0 where nothing changed. */
export function firstTouched(before: string, after: string): number {
  const a = before.replace(/\n+$/, '').split('\n')
  const b = after.replace(/\n+$/, '').split('\n')
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1
  // Nothing changed — or something was only added at the end, which touches
  // no turn that has been read.
  if (i >= a.length) return 0
  for (let k = Math.min(i, a.length - 1); k >= 0; k -= 1) {
    const header = /^\[\[CTX_TURN (\d+) /.exec(a[k] ?? '')
    if (header !== null) return Number(header[1])
  }
  return 1
}

async function saved($: Engine, path: string, typed: string): Promise<void> {
  const was = (await read($, docs))[path]?.text ?? ''
  const listed = (await read($, context)).turns ?? []
  const estimate = (await read($, context)).tokens ?? 0
  await save($, path, typed)
  const held = await read($, context)
  if (!held.isOn || held.path !== path) return
  const { policy, size } = await sizing($)
  const came = await byHand($, policy, size)
  // What became of it, where a save's own note stands; the file is read
  // again, since an applied edit is rewritten in the mirror's own form —
  // under the editor too, which keeps its place in the new text.
  const open = (await read($, docs))[path]
  if (open !== undefined && open.isProblem !== true) {
    await load($, { label: open.label, path })
    mirrorShown = (await read($, context)).rev ?? 0
  }
  // Said to the person, not to Claude: the same facts, and when it takes hold for them.
  const said =
    came === null
      ? null
      : came.state === 'accepted'
        ? `edit applied: ~${short(came.before)} → ~${short(came.after)} tokens. It becomes the conversation when the next turn ends.${await reread_($, was, typed, listed, estimate)}`
        : came.state === 'rejected'
          ? `edit not applied: it would grow the conversation ~${short(came.before)} → ~${short(came.after)} tokens${came.why !== undefined ? ` (${came.why})` : ''}. The file was put back as it was.`
          : 'saved; nothing of the conversation changed'
  if (said !== null) await update($, docs, all => (all[path] !== undefined ? { ...all, [path]: { ...all[path], note: said } } : all))
}

/** What asking for an undo came to, in the person's words: for them it happens when the next turn ends. */
function undoSaid(asked: Asked): string {
  const parts: string[] = []
  if (asked.dropped) parts.push('The edit that was waiting is dropped: it had not become the conversation, which stays as it is.')
  if (asked.queued > 0) parts.push(`${asked.queued === 1 ? 'The last edit' : `The last ${asked.queued} edits`} will be undone when the next turn ends: ${count(asked.back, 'message')} (~${short(asked.grow)} tokens) come back as they were.`)
  if (asked.why !== undefined) parts.push(asked.queued > 0 || asked.dropped ? `${asked.why[0]?.toUpperCase() ?? ''}${asked.why.slice(1)}.` : `Nothing to undo: ${asked.why}.`)
  return parts.join(' ')
}

/** The person asks, in the card or by command, for the last edits of the conversation to be undone. */
async function undoEdit($: Engine, howMany: number): Promise<string> {
  const { policy, size } = await sizing($)
  const said = undoSaid(await askUndo($, howMany, 'you', policy, size))
  try {
    $.ui.toast(said)
  } catch {
    /* the card says it too */
  }
  return said
}

async function keepEdit($: Engine): Promise<void> {
  await dropUndo($)
}

// A save that would empty a file, or take most of it away, is asked for
// twice: the text it was first refused for, by path.
const doubted = new Map<string, string>()

/**
 * Write the editor's text to the file — carefully.
 *
 * These are the files a person's every session is run under, Enter saves, and
 * there is no "are you sure". A person's global CLAUDE.md was found empty
 * after this editor had been used on it. So a save now does four things the
 * first one did not:
 *
 *   - nothing, if nothing changed;
 *   - refuses, once, a text that would empty the file or remove more than
 *     half of it — the same text saved again is a decision, not a slip;
 *   - keeps a copy of the file as it stands before writing, and does not
 *     write if the copy cannot be made;
 *   - remembers what the file said, so that one press puts it back.
 *
 * And as before, it writes only if the file is still the one that was read:
 * Claude edits these files too, and a save must not silently undo that.
 */
async function save($: Engine, path: string, typed: string): Promise<void> {
  const open = (await read($, docs))[path]
  if (open === undefined) return
  // A record of what was sent is read, not rewritten: changing the file would change nothing that is sent.
  if (open.isRecord === true) {
    await update($, docs, all => ({ ...all, [path]: { ...open, note: 'this is a record of what was sent, and saving it would change nothing: edit the conversation or the CLAUDE.md files, and the next request is different', isProblem: true } }))
    return
  }
  // Every Enter draws the field anew, whatever comes of it. A text field is
  // emptied by the surface when it is submitted, as a prompt box is, and is
  // given its `value` again only if the value has changed — which, after a
  // save of what the file already said, it has not. The first version left
  // that emptied field on screen over a file that was not empty; the next
  // Enter saved the emptiness. That is how a person's global CLAUDE.md came
  // to be zero bytes long.
  const gen = (open.gen ?? 0) + 1
  const put = (next: Partial<HstackDoc>) => update($, docs, all => ({ ...all, [path]: { ...open, ...next, gen } }))
  // hstack's own editor keeps its address and its keys; the surface's field,
  // where that is what is drawn, has a new address after each Enter.
  const refocus = async () => {
    for (const key of ['editor', `editor-${gen}`]) {
      try {
        const moved = await $.ui.focus({ requestId: PANE, key })
        if (moved.deny === undefined) return
      } catch {
        /* not drawn under that address: try the other */
      }
    }
  }
  // A text field has no last newline to give back; a file that ended in one
  // still does.
  const text = open.text.endsWith('\n') && typed !== '' && !typed.endsWith('\n') ? `${typed}\n` : typed
  if (text === open.text) {
    drafts.delete(path)
    doubted.delete(path)
    const { isProblem: _isProblem, ...rest } = open
    await update($, docs, all => ({ ...all, [path]: { ...rest, note: 'no changes to save', gen, saved: (open.saved ?? 0) + 1 } }))
    await refocus()
    return
  }
  const had = open.text.split('\n').length
  const has = text.split('\n').length
  const isEmptying = text.trim() === '' && open.text.trim() !== ''
  const isGutting = !isEmptying && open.text.length > 200 && text.length < open.text.length / 2
  if ((isEmptying || isGutting) && doubted.get(path) !== text) {
    doubted.set(path, text)
    drafts.set(path, text)
    await put({
      note: isEmptying ? 'not saved: this would empty the file. Save again to really do that.' : `not saved: this would cut the file from ${count(had, 'line')} to ${has}. Save again to really do that.`,
      isProblem: true,
    })
    await refocus()
    return
  }
  doubted.delete(path)
  try {
    // The copy first. Without it, nothing is written.
    const kept = await $.process.run(['node', engine($), 'keep', path], { timeoutMs: 15_000 })
    if (kept.exitCode !== 0) {
      drafts.set(path, text)
      await put({ note: 'not saved: a copy of the file as it stands could not be kept first.', isProblem: true })
      await refocus()
      return
    }
    const saved = `saved · ${count(has, 'line')} · the version before is kept`
    if (open.version !== undefined) {
      const wrote = await $.fs.write(path, text, { ifVersion: open.version })
      if (!wrote.isSet) {
        drafts.set(path, text)
        await put({ version: wrote.version, note: 'not saved: the file changed on disk since it was opened. Save again to overwrite it.', isProblem: true })
        await refocus()
        return
      }
      drafts.delete(path)
      await update($, docs, all => ({ ...all, [path]: { path, label: open.label, text, version: wrote.version, note: saved, before: open.text, gen, loaded: open.loaded ?? 0, saved: (open.saved ?? 0) + 1 } }))
      await refocus()
      return
    }
    await $.fs.write(path, text)
    drafts.delete(path)
    await update($, docs, all => ({ ...all, [path]: { path, label: open.label, text, note: saved, before: open.text, gen, loaded: open.loaded ?? 0, saved: (open.saved ?? 0) + 1 } }))
  } catch {
    drafts.set(path, text)
    await put({ note: 'not saved: the file could not be written', isProblem: true })
  }
  await refocus()
}

/** Put back what the file said before the last save from the pane. */
async function undo($: Engine, path: string): Promise<void> {
  const open = (await read($, docs))[path]
  if (open === undefined || open.before === undefined) return
  const before = open.before
  try {
    const kept = await $.process.run(['node', engine($), 'keep', path], { timeoutMs: 15_000 })
    if (kept.exitCode !== 0) return
    const wrote = open.version !== undefined ? await $.fs.write(path, before, { ifVersion: open.version }) : (await $.fs.write(path, before), undefined)
    if (wrote !== undefined && !wrote.isSet) {
      await update($, docs, all => ({ ...all, [path]: { ...open, version: wrote.version, note: 'not undone: the file changed on disk since it was saved.', isProblem: true } }))
      return
    }
    drafts.delete(path)
    await update($, docs, all => ({
      ...all,
      [path]: { path, label: open.label, text: before, ...(wrote !== undefined ? { version: wrote.version } : {}), note: 'undone: the file is as it was before the save', before: open.text, gen: (open.gen ?? 0) + 1, loaded: (open.loaded ?? 0) + 1, saved: open.saved ?? 0 },
    }))
  } catch {
    await update($, docs, all => ({ ...all, [path]: { ...open, note: 'not undone: the file could not be written', isProblem: true } }))
  }
}

/** Back from the editor to reading the layers. What was typed and not saved is kept. */
async function shut($: Engine): Promise<void> {
  await update($, stages, s => {
    const { isEditing: _isEditing, file: _file, seek: _seek, ...rest } = s
    return rest
  })
  feeds.clear()
  taking.clear()
  // The window was taken for the editing: it is given back with it.
  const from = editFrom
  editFrom = undefined
  if (from !== undefined && from !== 'full') {
    try {
      await $.ui.open({ id: PANE, title: TITLE })
    } catch {
      /* nowhere to seat it: nothing to give back */
    }
  }
}

/** A file was written — by Claude, or by a tool: what the card shows of it is out of date. */
async function reread($: Engine, path: string): Promise<void> {
  const held = (await read($, docs))[path]
  if (held === undefined) return
  // Not under someone's typing: their text is theirs until they save, and
  // the save itself will say if the file moved underneath them.
  const st = await read($, stages)
  if (st.isEditing === true && st.file === path) return
  await load($, { label: held.label, path })
}

/** Bring one layer to the top of the pane's window. */
async function jump($: Engine, key: string): Promise<void> {
  try {
    // To the middle of the window, not its top: the top is where the stages now stay.
    await $.ui.scroll({ in: PANE, to: { key }, block: 'center' })
  } catch {
    /* nothing to scroll: it is on screen already */
  }
}

/** Read how full the context window is, for the bar at the top of the pane. */
async function meter($: Engine, withParts = false): Promise<void> {
  try {
    // The parts are /context's own breakdown, estimated on this machine: no
    // request is sent for them. Asked for at the ends of a turn, not at every
    // step of one — and never at the cost of the bar: a breakdown that cannot
    // be had, or comes back without a field, leaves the plain reading.
    let context = (await $.session.usage()).context
    let breakdown: typeof context.breakdown
    if (withParts) {
      try {
        const detailed = (await $.session.usage({ breakdown: 'summary' })).context
        breakdown = detailed.breakdown
        if (typeof detailed.window === 'number' && detailed.window > 0) context = detailed
      } catch {
        /* no breakdown here: the bar alone */
      }
    }
    if (typeof context.window !== 'number' || context.window <= 0) return
    const percent = context.percent ?? (context.tokens !== undefined ? Math.round((context.tokens / context.window) * 100) : undefined)
    if (percent === undefined) return
    const parts = (breakdown?.categories ?? [])
      .filter(c => c.kind === 'used' && c.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 6)
      .map(c => ({ name: c.name, tokens: c.tokens }))
    // The files Claude Code itself says are in the window — its own account
    // of what was plugged in, which is better than any guess from the disk.
    const inWindow = (breakdown?.memoryFiles ?? []).filter(m => typeof m.path === 'string' && m.path !== '').map(m => ({ path: m.path, tokens: m.tokens, ...(typeof m.type === 'string' && m.type !== '' ? { type: m.type } : {}) }))
    await update($, usage, was => ({
      percent, window: context.window,
      ...(context.tokens !== undefined ? { tokens: context.tokens } : {}),
      // A reading without parts keeps the last parts: they move slowly.
      ...(parts.length > 0 ? { parts } : was?.parts !== undefined ? { parts: was.parts } : {}),
      ...(inWindow.length > 0 ? { files: inWindow } : was?.files !== undefined ? { files: was.files } : {}),
      // Where the engine summarizes by itself: what live context counts down to.
      ...(typeof breakdown?.autoCompactThreshold === 'number' && breakdown.autoCompactThreshold > 0 ? { threshold: breakdown.autoCompactThreshold } : was?.threshold !== undefined && breakdown === undefined ? { threshold: was.threshold } : {}),
    }))
  } catch {
    // No reading yet, or the session is ending: the bar is simply not drawn.
  }
}

/** Show one journey's steps in the Verify card. */
async function pickTest($: Engine, id: string): Promise<void> {
  await update($, stages, s => ({ ...s, test: id }))
}

/** What the project says about live context, and how full the window is: what every call into live.ts is given. */
async function sizing($: Engine): Promise<{ policy: Policy; size: Size }> {
  const facts = await read($, project)
  const used = await read($, usage)
  // The budget, where the project names none, is the point at which the
  // engine would compact by itself — the limit that is real in this host, as
  // the end of the session is in the original's — and the whole window only
  // where the engine never does.
  const limit = used?.threshold ?? used?.window
  return { policy: facts?.context ?? {}, size: { ...(used?.tokens !== undefined ? { tokens: used.tokens } : {}), ...(limit !== undefined ? { window: limit } : {}), ...(used?.threshold !== undefined ? { threshold: used.threshold } : {}) } }
}

/** A sentence as the rows it takes at a width, broken at its spaces: each is then a row of a list, and can be scrolled as one. */
function fold(text: string, width: number): string[] {
  const w = Math.max(12, width)
  const rows: string[] = []
  let row = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (row !== '' && row.length + 1 + word.length > w) {
      rows.push(row)
      row = word
    } else row = row === '' ? word : `${row} ${word}`
  }
  if (row !== '') rows.push(row)
  return rows
}

/** A line of someone's text as a label can hold it: escape sequences gone, every other control character a space. */
function plain(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
}

/**
 * Open the pane because the person asked for it, and say what came of that.
 *
 * `/hstack` used to answer "Pane opened." whatever the engine said, and in a
 * session nobody had open in a terminal it said so twice to a person looking
 * at no pane. The engine knows whether anything draws it, and why not.
 */
async function openPane($: Engine): Promise<{ isDrawn: boolean; text: string }> {
  try {
    let opened = await $.ui.open({ id: PANE, title: TITLE })
    let mine = await ownPane($)
    // Open in the engine's record and drawn nowhere, or behind something
    // else: taken down and asked for again, once. Opening an id that is
    // already open only retitles it, which leaves a pane that is stuck where
    // it was — seen in a session a day old whose module had been reloaded
    // many times.
    if (!opened.isPlaced || (mine !== undefined && (!mine.isPlaced || !mine.isShown))) {
      try {
        await $.ui.close({ id: PANE })
      } catch {
        /* it was not open */
      }
      opened = await $.ui.open({ id: PANE, title: TITLE })
      mine = await ownPane($)
    }
    if (!opened.isPlaced) return { isDrawn: false, text: `The pane is open, but nothing is drawing it here: ${opened.reason}` }
    if (mine !== undefined && !mine.isPlaced) return { isDrawn: false, text: 'The pane is open, but the engine says it is not drawn on any surface.' }
    if (mine !== undefined && !mine.isShown) return { isDrawn: false, text: 'The pane is open, but behind another pane: it is a tab there.' }
    return { isDrawn: true, text: 'Pane opened.' }
  } catch (err) {
    return { isDrawn: false, text: `The pane could not be opened: ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** The engine's own record of this plugin's pane, where it keeps one. */
async function ownPane($: Engine): Promise<{ isPlaced: boolean; isShown: boolean } | undefined> {
  try {
    return (await $.ui.panes()).find(pane => pane.id === PANE)
  } catch {
    return undefined
  }
}

/**
 * Live context comes with hstack: it used to wait for `/hstack context`, and
 * the person it was built for said it should not have to be asked for.
 * Switched off in this session, it waits to be asked back. Answers the
 * sentence that says so, or nothing where it was on already.
 */
async function withLive($: Engine): Promise<string> {
  if ((await read($, context)).isOn || (await read($, isContextOff))) return ''
  // The window is read first: just switched on, hstack has no reading
  // yet, and the mirror's first status would say there is no budget.
  await meter($, true)
  const { policy, size } = await sizing($)
  if ((await switchLive($, true, engine($), policy, size)) === null) return ''
  return ' Live context is on: Claude may edit the conversation it reads, and so may you, in the Context card (/hstack context off stops that).'
}

/**
 * The word above the prompt, pressed: what `/hstack` typed would do, at a
 * moment when nothing typed is read — a command typed while Claude answers
 * waits for the answer to end.
 *
 * The pane comes at once. Switching on does not, with a turn in the way: the
 * gate would judge a turn whose start it never saw, and the conversation
 * would change hands under a request. It is on when the turn ends, which is
 * what `/hstack` has always meant by "from the next prompt".
 */
async function pressed($: Engine, isWorking: boolean): Promise<void> {
  const wasOn = await read($, isOn)
  await update($, isDismissed, () => false)
  if (!wasOn && isWorking) {
    await update($, isWaiting, () => true)
    void sync($)
  } else if (!wasOn) {
    await switchOn($, true)
    await withLive($)
  }
  const pane = await openPane($)
  if (!wasOn && !isWorking) {
    void sync($)
    void meter($, true)
  }
  // The word goes once the pane is drawn, and the pane was not when the values above changed.
  $.ui.invalidate('ui.render')
  if (!pane.isDrawn) $.ui.toast(pane.text)
}

/** Is live context on, in a session hstack is on in? */
async function isLive($: Engine): Promise<boolean> {
  return (await read($, isOn)) && (await read($, context)).isOn
}

/**
 * Show the journey's real screens, in the person's browser.
 *
 * A terminal is characters. The pane first drew the screenshot there anyway,
 * as coloured blocks; the person it was built for called that blurry, and
 * after it was sharpened, scrambled — how block characters are drawn is each
 * terminal's own affair, and most terminals cannot show an image at all. So
 * the pictures are shown where pictures can be: the engine serves the journeys
 * as a page, to this machine only, and opens it — every step with its screen.
 * With a step given, the page opens on that step. The page is live: left
 * open, it shows the next run as it happens, so this is pressed once.
 */
async function watch($: Engine, test: string, step?: number): Promise<void> {
  try {
    const { exitCode, stdout } = await $.process.run(['node', engine($), 'view', '--open', '--test', test, ...(step !== undefined ? ['--step', String(step)] : [])], { timeoutMs: 30_000 })
    if (exitCode !== 0) $.ui.toast(stdout.trim() || 'Could not show the screens')
  } catch {
    $.ui.toast('Could not show the screens')
  }
}

/**
 * Let the card follow what is happening again, whatever the person had picked.
 *
 * Their pick holds while they read — through edits, through runs that pass.
 * It is given up when a new piece of work starts, and when something fails:
 * nobody should have to press a key to find out why a row is red.
 */
async function follows($: Engine): Promise<void> {
  const isWatched = (await read($, context)).isOn
  await update($, stages, s => {
    if (s.selected === undefined && s.test === undefined) return s
    // Someone typing in the editor keeps the card, whatever else happens: the
    // rows above still turn red, and their text is not taken from under them.
    if (s.isEditing === true) return s
    // And someone watching the conversation, with live context on, keeps it
    // through the start of a turn: the turn is when it changes. The card
    // used to close at every prompt, so that the one thing it was opened to
    // watch happened with it shut.
    if (isWatched && s.selected === 'context') return s
    const { selected: _selected, test: _test, ...rest } = s
    return rest
  })
}

/**
 * What Claude is told: the workflow that closes a task, written from what this
 * project has.
 *
 * Verification is the agent's job, done as the last part of the task — not a
 * button the person presses afterwards, and not a surprise at the end of the
 * turn. So it is given as steps, in order, with the commands. Only what is
 * true here is said: no browser where there is no Playwright. Null when
 * hstack has nothing to do in this project.
 *
 * The checks are for every change. The browser is not: a journey takes its
 * minutes and is worth them on a change of some size, and whether this was
 * one is a judgement only the agent that made it can make. So by default the
 * second step is offered, with the rule of thumb the person gave — a medium
 * or hard task — and the one thing asked in return is that the report says
 * whether a browser looked. A project that wants it every time says so
 * (`"proof": "required"`), and is then told so here.
 */
function guidance(p: HstackProject | null): string | null {
  if (p === null) return null
  if (p.checks.length === 0 && p.journeys.length === 0) return null
  const hasBrowser = p.journeys.length > 0 && p.verify !== 'off'
  const steps: string[] = []
  const names = p.checks.length > 0 ? ` (${p.checks.slice(0, 6).join(', ')})` : ''
  steps.push(`Checks — run \`hstack check\`. It runs this project's checks${names} on what you changed this turn. Fix what it reports and run it again until it passes. A check marked "already failing" was red before you started and is not yours to fix.`)
  if (hasBrowser) {
    const where = p.journeys[0]?.cwd !== undefined && p.journeys[0].cwd !== '.' ? ` (the journeys live under ${p.journeys[0].cwd})` : ''
    const how = `run the journey that covers the change with \`hstack prove <journey file>\`${where}. If none covers it, write one with the prove skill; it stays in the project as an end-to-end test. A journey that fails is yours to fix: fix and run it again until it passes, then run \`hstack check\` once more.`
    steps.push(
      p.verify === 'required'
        ? `Verify — if you changed app code, drive it in a browser: ${how} \`hstack check\` tells you when this step is owed.`
        : `Verify, when the task was medium or hard — if it changed what a user of the app can do or see, drive it in a browser: ${how} For a small change, skip this step.`,
    )
  }
  steps.push(hasBrowser && p.verify !== 'required' ? 'Report what you changed and what each step showed, and say plainly whether a browser checked it or not.' : 'Report what you changed and what each step showed.')
  const lines = [
    `hstack is installed. A pane shows the person ${hasBrowser ? 'three stages — context, checks, verify' : 'its stages — context, checks'} — and each lights up only when you actually do it.`,
    'Finish every task that changes code with this workflow, in order, before you report the task done. Do it without being asked; the person should never have to run any of it. Run each command exactly as written and alone: nothing before it, nothing appended, no `&&`, pipe or redirect. Its last line is the verdict, and only written that way does it run without stopping to ask the person for permission. Find a journey file with your file tools first, not inside the same command.',
  ]
  steps.forEach((step, i) => lines.push(`${i + 1}. ${step}`))
  lines.push(
    hasBrowser && p.verify !== 'required'
      ? 'When you stop, a gate runs the checks if you did not, and sends you back for a check that fails or a journey that ran and failed.'
      : 'When you stop, a gate re-checks and sends you back for whatever was skipped.',
  )
  return lines.join('\n')
}

export const register: Register = on => {
  // The voice and the sleep: their own module, drawn as two rows under the stages.
  registerVoice(on)
  // The team: sessions on other machines, through a claude-relay hub.
  registerTeam(on)

  // A new session gets the command and nothing else. hstack used to start
  // with every session it was installed in: its workflow in Claude's
  // instructions, a snapshot at each prompt, the gate at each stop. The
  // person it was built for did not want a tool working on a session they
  // had not asked it into, so it is off until `/hstack` is typed there.
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'hstack',
      description: 'Switch hstack on in this session and show its pane; `off` switches it off, `pause` and `resume` its end-of-turn gate, `context` lets Claude edit its own context',
      argumentHint: '[off|pause|resume|stats|stats all|stats view|mark done|mark wrong|context|context off|context undo|team host|team join <url> <secret>|team leave]',
    })
    const started = await next(e)
    // A session being resumed, or the plugin reloaded, was already asked in.
    if (await read($, isOn)) {
      void sync($)
      void meter($, true)
      void resumeTeam($)
      void refreshMetrics($)
    }
    return started
  })

  on('command.run', { command: 'hstack' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off') {
      if ((await read($, context)).isOn) await switchLive($, false, engine($), {}, {})
      await update($, isWaiting, () => false)
      await switchOn($, false)
      $.ui.status(undefined)
      try {
        await $.ui.close({ id: PANE })
      } catch {
        /* it was not open */
      }
      return { text: 'hstack is off in this session. /hstack switches it back on.' }
    }
    const wasOn = await read($, isOn)
    if (!wasOn) await switchOn($, true)
    await update($, isWaiting, () => false)
    // `/hstack team …`: the room shared with sessions on other machines.
    // `/hstack stats`: what the session record says — tasks, how they ended, what they took.
    const asked = e.args.trim().split(/\s+/)
    if (asked[0]?.toLowerCase() === 'stats') {
      const wide = asked.slice(1).map(w => w.toLowerCase())
      // `/hstack stats view`: the same record, drawn, in the browser.
      if (wide.includes('view')) return { text: await openMetrics($) }
      const flags = [...(wide.includes('all') ? ['--all'] : []), ...(wide.includes('tasks') ? ['--tasks'] : []), ...wide.filter(w => /^\d+[hdw]$/.test(w)).flatMap(w => ['--since', w])]
      try {
        const { stdout, stderr } = await $.process.run(['node', engine($), 'stats', '--cwd', await $.session.cwd(), ...flags], { timeoutMs: 30_000 })
        return { text: (stdout || stderr).trim() || 'hstack: no record yet.' }
      } catch (err) {
        return { text: `hstack: the record could not be read: ${err instanceof Error ? err.message : String(err)}` }
      }
    }
    // `/hstack mark done|wrong|drop|new`: the person's own word on the task at hand, for the record.
    if (asked[0]?.toLowerCase() === 'mark') {
      try {
        const { stdout } = await $.process.run(['node', engine($), 'mark', ...asked.slice(1), '--session', await $.session.id(), '--cwd', await $.session.cwd()], { timeoutMs: 10_000 })
        return { text: stdout.trim() }
      } catch (err) {
        return { text: `hstack: not marked: ${err instanceof Error ? err.message : String(err)}` }
      }
    }
    const teamed = await teamCommand($, e.args)
    if (teamed !== null) {
      // The room's row is in the pane: shown, as any /hstack shows it.
      await update($, isDismissed, () => false)
      void openPane($)
      return { text: teamed }
    }
    // `/hstack context`: let Claude edit the conversation it reads. Its own
    // switch, off until asked for: it changes what a session is, not only
    // what is checked at its end.
    // `/hstack context undo`, or `undo 3`: the last edits of the conversation, taken back.
    const undoing = /^context undo(?: ([1-9]\d?))?$/.exec(arg)
    if (undoing !== null) return { text: (await isLive($)) ? await undoEdit($, Number(undoing[1] ?? 1)) : 'Live context is not on in this session: there is no edit of the conversation to undo.' }
    if (arg === 'context' || arg === 'context on' || arg === 'context off') {
      await update($, isContextOff, () => arg === 'context off')
      const { policy, size } = await sizing($)
      const path = await switchLive($, arg !== 'context off', engine($), policy, size)
      await update($, isDismissed, () => false)
      const pane = await openPane($)
      const unseen = pane.isDrawn ? '' : ` ${pane.text}`
      if (arg === 'context off') return { text: `Live context is off: the conversation is the engine's alone again.${unseen}` }
      if (path !== null && !pane.isDrawn) return { text: `Live context is on, from the next prompt. Claude may edit ${path}; what it says becomes the conversation when a turn ends.${unseen}` }
      return { text: path === null ? 'Live context could not be switched on: the mirror could not be made.' : `Live context is on, from the next prompt. Claude may edit ${path}; what it says becomes the conversation when a turn ends.` }
    }
    // Asking for it by name is the person saying they want the pane back.
    await update($, isDismissed, () => false)
    const live = await withLive($)
    const pane = await openPane($)
    $.ui.invalidate('ui.render')
    if (!wasOn) {
      void sync($)
      void meter($, true)
    }
    if (arg === 'pause' || arg === 'resume') {
      await setPaused($, arg === 'pause')
      return { text: arg === 'pause' ? 'The gate is paused for this checkout.' : 'The gate is back on.' }
    }
    return { text: wasOn ? `${pane.text}${live}` : `hstack is on in this session, from the next prompt.${live} ${pane.text}` }
  })

  // A turn of Claude's own — not a slash command, which starts none. The facts
  // are read again: the session may have moved to another project, and grey
  // lines describing the last one would be wrong about this one.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && (await read($, isOn))) {
      await follows($)
      void sync($)
      // With live context on, the window's figures are wanted before the
      // turn's first request, not some time after it: the budget is where
      // the engine compacts by itself, and that is one of them.
      if ((await read($, context)).isOn) await meter($, true)
      else void meter($, true)
    }
    return next(e)
  })

  // The context window fills as a turn goes: read it at each step and at the
  // end. The plain reading is the status line's own figure and costs nothing.
  // A step is a stream — the model's answer as it arrives — so the hook is a
  // generator that passes every piece on and reads the meter once it is over.
  on('turn.step', async function* ($, e, next) {
    // LIVE CONTEXT. The mirror is written before the request it mirrors, so
    // that it is what Claude is reading when Claude decides to edit it. A
    // mirror that cannot be written costs the mirror, never the request.
    if (e.agentId === undefined && (await isLive($))) {
      try {
        const { policy, size } = await sizing($)
        await mirror($, policy, size)
      } catch {
        /* the request goes ahead without it */
      }
    }
    const stepped = yield* next(e)
    if (await read($, isOn)) void meter($)
    // What the response read from the prompt cache and what it read anew:
    // the cost of an edit is a fact the API reports, and the card shows it.
    if (e.agentId === undefined && (await isLive($))) {
      try {
        await metered($, stepped.usage)
      } catch {
        /* a figure for the card, never the request's business */
      }
    }
    return stepped
  })

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    // The turn is in the record by now (the Stop hook wrote it): the pane's metrics read it again.
    if (e.agentId === undefined && (await read($, isOn))) void refreshMetrics($)
    // Stopped mid-turn by the person: a stepping-in the record counts, hstack on here or not.
    if (e.agentId === undefined && e.isAborted) {
      void (async () => {
        try {
          await $.process.run(['node', engine($), 'interrupt', '--session', await $.session.id(), '--cwd', await $.session.cwd()], { timeoutMs: 10_000 })
        } catch {
          /* a record not kept is a turn not slowed */
        }
      })()
    }
    // A new reply to read, and the voice's server may have come or gone.
    if (e.agentId === undefined && (await read($, isOn))) void look($)
    // The room hears what this session was asked and what it said.
    if (e.agentId === undefined && !e.isAborted && (await read($, isOn))) void postStatus($, e.answer)
    // The request that was just answered is the one to show, where the card is showing requests.
    if (e.agentId === undefined && (await read($, isOn)) && (await read($, stages)).view === 'sent') void readSent($)
    // An edit Claude made to its context this turn becomes the transcript
    // here: the one moment a plugin may replace it.
    if (e.agentId === undefined && (await isLive($))) {
      try {
        // The window's figures first: what the mirror's status says, and what
        // an edit made by hand is held to, should be this turn's, not the last's.
        await meter($, true)
        const { policy, size } = await sizing($)
        await handOver($, policy, size)
      } catch {
        /* the edit waits for the next turn's end */
      }
    } else if (await read($, isOn)) void meter($, true)
    // Asked for while this turn ran, by the word above the prompt: on now
    // that it is over, as `/hstack` typed here would have it. The pane is
    // the person's — up since the press, or closed by them since.
    if (e.agentId === undefined && (await read($, isWaiting))) {
      await update($, isWaiting, () => false)
      if (!(await read($, isOn))) {
        await switchOn($, true)
        await withLive($)
        void sync($)
        void meter($, true)
      }
    }
    return completed
  })

  // The engine compacts — at this plugin's asking as a turn ends, or by
  // itself when the window fills. Where Claude has edited its context, that
  // edit is the compaction.
  // If hstack's part in it fails, the engine's own compaction goes ahead.
  on('session.compact', async ($, e, next) => {
    const { policy, size } = await sizing($)
    return answer($, e, next, policy, size)
  }).catch(($, e, next) => next(e))

  // After any tool call of Claude's own: was the mirror edited, and is the
  // context near a tier? What there is to say rides behind the tool's result.
  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId !== undefined || ran.deny !== undefined || !(await isLive($))) return ran
    try {
      const path = (await read($, context)).path ?? ''
      const call = e as { command?: unknown; file_path?: unknown }
      // What ran, as the original's environment is told it: it looks there
      // for the mirror's name, to know an edit that changed nothing from no
      // edit at all. `hstack ctx` edits the mirror without naming it; a file
      // tool names it in a field of its own.
      const command =
        typeof call.command === 'string'
          ? /(?:^|[\s;&|(])hstack\s+ctx\s+(?:collapse|drop|note)\b/.test(call.command) ? `${call.command} # ${path}` : call.command
          : typeof call.file_path === 'string' ? `${e.tool} ${call.file_path}` : e.tool
      // The window is read afresh: a tool call means a response has come
      // back since the last reading, and when the transcript was replaced in
      // between — an edit standing in, a roll-back, a summary — the last
      // reading is of a conversation that is gone. A live run told Claude it
      // was at 130k of 95k, and to compact at once, a moment after its own
      // edit had taken it to 65k.
      // (With its parts, until the engine has said where it compacts by
      // itself: before a session's first response it does not, and the
      // budget would be the whole window for all of the first turn.)
      await meter($, (await read($, usage))?.threshold === undefined)
      const { policy, size } = await sizing($)
      const said = await after($, { command, returnCode: ran.isError === true ? 1 : 0 }, policy, size)
      if (said.length === 0 || ran.isError === true) return ran
      return { ...ran, context: [...(ran.context ?? []), ...said] }
    } catch {
      return ran
    }
  }).catch(($, e, next) => next(e))

  // The mirror is Claude's to edit: its file tools need no asking there, and
  // there only. (Its `hstack ctx` commands are approved with hstack's others.)
  on('tool.check', async ($, e, next) => {
    if (e.tool !== 'Edit' && e.tool !== 'Write' && e.tool !== 'Read') return next(e)
    const path = (await read($, context)).path
    const asked = (e.input as { file_path?: unknown } | undefined)?.file_path
    if (path === undefined || asked !== path || !(await isLive($))) return next(e)
    return { decision: 'allow' as const, reason: "hstack's mirror of this conversation, which Claude may edit" }
  }).catch(($, e, next) => next(e))

  // An edit is what makes a result old. One registration per tool, written
  // out: a loop over the three names made the matcher a union, and the type
  // checker ran out of stack working out what `e` was.
  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError !== true && (await read($, isOn))) {
      void edited($)
      void reread($, e.file_path)
    }
    return ran
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError !== true && (await read($, isOn))) {
      void edited($)
      void reread($, e.file_path)
    }
    return ran
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'NotebookEdit' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError !== true && (await read($, isOn))) void edited($)
    return ran
  }).catch(($, e, next) => next(e))

  // CONTEXT. Each instruction file as Claude Code loads it — the nested ones
  // too, which arrive only when work reaches their directory.
  on('classic.InstructionsLoaded', async ($, e, next) => {
    // Inside the project: its path there. The person's own file, loaded for
    // every project, is shown as theirs rather than as if it lived in this one.
    const tail = e.file_path.split('/').slice(-2).join('/')
    const label = e.file_path.startsWith(`${e.cwd}/`) ? e.file_path.slice(e.cwd.length + 1) : e.memory_type === 'User' ? `~/${tail}` : tail
    await update($, stages, s => (s.instructions.some(b => b.path === e.file_path) ? s : { ...s, instructions: [...s.instructions, { label, path: e.file_path }] }))
    return next(e)
  })

  // Tell Claude the stages exist, in terms of what this project actually has.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    // Not a word to Claude in a session that has not asked for hstack.
    if (!(await read($, isOn))) return composed
    const text = guidance(await read($, project))
    const sections = text === null ? [...composed.sections] : [...composed.sections, { id: 'hstack:stages', text, scope: 'session' as const }]
    // LIVE CONTEXT, where it is on: how the file works, said once.
    const held = await read($, context)
    if (held.isOn && held.path !== undefined) {
      const { policy } = await sizing($)
      // The original's own instructions, with this host's words where they
      // describe the research harness and not the method.
      //
      // The budget is said as a number only where the project names one.
      // Where it is the engine's own compaction point it was a number too,
      // and that number is not known until a session's first response: the
      // sentence changed after the first turn, and with it the system prompt,
      // so that every token after it — the rest of the prompt and the whole
      // conversation — was read anew, once a session. Measured: 36k tokens
      // written to the cache again. These words do not change, and each
      // result carries the number.
      sections.push({ id: 'hstack:context', text: managingContext({ contextBudget: policy.budget !== undefined ? `${policy.budget} tokens` : 'the size at which Claude Code would compact the conversation by itself', ctxFile: held.path, host: HOST_WORDS }), scope: 'session' as const })
    }
    return sections.length === composed.sections.length ? composed : { sections }
  })

  // CHECKS and VERIFY, from the commands Claude runs.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (!(await read($, isOn))) return next(e)
    // CHECKS, when Claude runs them as the closing step of its own task: lit
    // as running while the command is, and then with what it found. `verify`
    // is the command's older name.
    if (/(?:^|[\s;&|(/])hstack\s+(?:check|verify)\b/.test(e.command)) {
      await update($, stages, s => ({ ...s, isChecking: true }))
      await show($)
      const ran = await next(e)
      await update($, stages, s => ({ ...s, isChecking: false }))
      void sync($, true)
      return ran
    }
    // Claude runs journeys with plain `npx playwright test`, not through the
    // engine. Those runs journal themselves (see the SessionStart hook), so
    // follow the journal while the command runs.
    const isBrowser = /playwright/i.test(e.command) || /(?:^|[\s;&|(/])hstack\s+prove\b/.test(e.command)
    const stop = { now: false }
    if (isBrowser) void follow($, stop)
    const ran = await next(e)
    stop.now = true
    // An npm script can be a browser run without saying so: ask afterwards.
    if (!isBrowser && /\be2e\b|\btest\b/i.test(e.command)) void refreshLive($)
    return ran
  }).catch(($, e, next) => next(e))

  // The editor has no engine to call: it posts what it wants done.
  on('ui.message', async ($, e, next) => {
    const asked = e.data as { kind?: string; path?: string; text?: string; isDirty?: boolean; isDiscarded?: boolean; loaded?: number; index?: number; total?: number; then?: string } | null
    if (e.requestId !== PANE || asked === null || typeof asked !== 'object' || typeof asked.path !== 'string' || typeof asked.text !== 'string') return next(e)
    if (asked.kind === 'dirty') {
      dirty.add(asked.path)
      return next(e)
    }
    // A long text, on its way to the editor: it has a piece, and is handed the next.
    if (asked.kind === 'got' || asked.kind === 'need') {
      const feed = feeds.get(asked.path)
      if (feed !== undefined) {
        if (asked.kind === 'need') feed.index = 0
        else if (asked.loaded === feed.loaded && typeof asked.index === 'number' && asked.index >= feed.index) feed.index = asked.index + 1
        await edited($)
      }
      return next(e)
    }
    // A long text, on its way back: a piece of a save, kept until they are all here.
    if (asked.kind === 'part') {
      const index = typeof asked.index === 'number' ? asked.index : -1
      let held = taking.get(asked.path)
      if (index === 0) held = { total: Math.max(1, asked.total ?? 1), parts: [], then: asked.then === 'savequit' ? 'savequit' : 'save' }
      if (held === undefined || index !== held.parts.length) return next(e)
      held.parts.push(asked.text)
      if (held.parts.length < held.total) taking.set(asked.path, held)
      else {
        taking.delete(asked.path)
        await asked_($, held.then, asked.path, held.parts.join(''))
      }
      await edited($)
      return next(e)
    }
    if (asked.kind === 'save' || asked.kind === 'savequit') await asked_($, asked.kind, asked.path, asked.text)
    else if (asked.kind === 'done') {
      dirty.delete(asked.path)
      // What was typed and not saved is kept for the next time it is opened —
      // unless it was thrown away by name, with `:q!`.
      if (asked.isDiscarded === true) drafts.delete(asked.path)
      else if (asked.isDirty === true) drafts.set(asked.path, asked.text)
      await shut($)
    }
    return next(e)
  })

  // The wheel, over a card that is an editor: the editor has its own window
  // on a text far longer than the card, and moves it itself. The pane's own
  // window has nowhere to go there.
  on('ui.scroll', { requestId: PANE }, async ($, e, next) => {
    if (e.origin.kind !== 'person') return next(e)
    const st = await read($, stages)
    if (st.selected !== 'context') return next(e)
    if (st.isEditing === true) {
      await update($, stages, s => ({ ...s, wheel: (s.wheel ?? 0) + e.by }))
      return {}
    }
    // A list — the turns, the request's items — is scrolled by the card, a
    // row for a row, and the pane's own window stays where it is. Scrolled by
    // the pane, the stages went with it and were drawn again where its window
    // had got to: "as I scroll on the right, the left side flickers and jumps".
    const view = st.view === 'sent' ? 'sent' : (await read($, context)).isOn ? (st.view ?? 'turns') : 'layers'
    if (view === 'layers') return next(e)
    await update($, stages, s => ({ ...s, at: Math.max(0, Math.min(listMost, (s.at ?? 0) + e.by)) }))
    return {}
  }).catch(($, e, next) => next(e))

  // The person closed the pane: do not put it back on the next run. /hstack does.
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') await update($, isDismissed, () => true)
    return next(e)
  })

  // A place to press. `/hstack` is typed, and what is typed while Claude
  // answers waits for the answer to end; a word above the prompt is there at
  // any moment. One dim word, and none at all while the pane is on screen.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const isAsked = ((await read($, isOn)) || (await read($, isWaiting))) && !(await read($, isDismissed))
    if (isAsked) {
      const mine = await ownPane($)
      if (mine !== undefined && mine.isPlaced && mine.isShown) return next(e)
    }
    const { Box, Button } = $.ui.resolve(e)
    const isWorking = e.props.isWorking
    return (
      <Box>
        <Button key="summon" label="hstack" plain dimColor onPress={() => pressed($, isWorking)} />
      </Box>
    )
  }).catch(($, e, next) => next(e))

  on('classic.Stop', async ($, e, next) => {
    if ((await read($, isOn)) && !(await read($, isPaused))) {
      await new Promise<void>(resolve => {
        void drive($, ['gate', '--prerun', '--session', e.session_id], e.cwd, resolve)
      })
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const table = $.ui.resolve(e)
    const { Box, Button, Input, Text } = table
    // The terminal is the one surface whose rows are cells, and the widths
    // below are counted for it. Asked of the event, not of the table: a table
    // answers to every element's name, drawing nothing for one its surface
    // lacks, so "is it in the table" is true everywhere — which is how an
    // editor the surface could not run was once drawn as nothing at all.
    const isTerminal = e.surface === 'terminal'
    // hstack's own editor is a drawing module, and two surfaces run those.
    const hasEditor = e.surface === 'terminal' || e.surface === 'desktop'

    // ── the seat, and the room it gives
    // Docked, the pane is a column: rows, then a card as tall as its content.
    // With the whole window it is laid out for the window: the bar across the
    // top, the stages in a rail on the left, and the card filling everything
    // else, to the bottom edge — with the editor and the lists inside it sized
    // to that room. The first full-window layout kept the
    // docked column at its docked width and left the rest of the window
    // empty, which read as a small pane lost in the corner of a large screen.
    const isFull = e.props.placement === 'full'
    const across = e.props.bodyColumns
    const isWide = isFull && across >= 100
    const RAIL = isWide ? Math.max(44, Math.min(60, Math.round(across * 0.3))) : across
    const cardRows = isWide ? Math.max(12, e.props.scroll.bodyRows - 3) : 0

    // Started now and waited for later, so the voice's rows add no wait of their own to the drawing.
    // Sized to the column the rows stand in: the rail, with the whole window.
    const voicing = voiceRows($, table, isTerminal, RAIL)
    const teaming = teamRow($, table, isTerminal, RAIL)
    const metering = read($, metrics)
    const r = await read($, run)
    const paused = await read($, isPaused)
    const claudes = await read($, live)
    const facts = await read($, project)
    const st = await read($, stages)

    const failed = r.checks.filter(c => c.state === 'failed')
    const isRunning = r.phase === 'running'
    const finished = r.checks.filter(c => c.state !== 'pending' && c.state !== 'running').length

    // ── what is lit: still true of the code as it stands
    const runIsCurrent = r.phase !== 'idle' && r.rev === st.rev
    const claudesIsCurrent = claudes !== null && claudes.rev === st.rev
    const journeysNow: HstackJourney[] = [...(claudesIsCurrent && claudes !== null ? [claudes] : []), ...(runIsCurrent ? r.journeys : [])]
    const tests = journeysNow.flatMap(j => j.tests)
    const browserRunning = (claudesIsCurrent && claudes?.isRunning === true) || (isRunning && r.checks.some(c => c.kind === 'e2e' && c.state === 'running'))
    const onDisk = facts?.instructions ?? []
    // What is on disk for this directory, then anything heard loading that is
    // not already among it — a nested file, reached only as work got there.
    if (st.isEditing === true && seat === 'full' && e.props.placement !== 'full') escapes += 1
    seat = e.props.placement
    // The layers: what is on disk for this directory, outermost first, then
    // any CLAUDE.md heard loading or reported in the window that is not among
    // them — a nested one, reached only as work got there.
    type Layer = { label: string; path: string; layer?: string }
    const sized = (await read($, usage))?.files ?? []
    const nameOf = (path: string) => {
      const home = /^(\/Users\/[^/]+|\/home\/[^/]+)\/(.+)$/.exec(path)
      const tail = (home?.[2] ?? path).split('/')
      return `${home !== null ? '~/' : ''}${tail.length > 3 ? `…/${tail.slice(-2).join('/')}` : tail.join('/')}`
    }
    const files: Layer[] = [...onDisk]
    for (const heard of st.instructions) if (isClaudeFile(heard.path) && !files.some(f => f.path === heard.path)) files.push(heard)
    for (const m of sized) if (isClaudeFile(m.path) && !files.some(f => f.path === m.path)) files.push({ label: nameOf(m.path), path: m.path })
    const sizeOf = (path: string) => sized.find(m => m.path === path)?.tokens
    // What Claude Code says it loads, each with the name it gives where it
    // came from (User, Project, Local, AutoMem…); then any CLAUDE.md found on
    // disk for this directory that it has not listed, under its level's name.
    const LEVEL: Record<string, string> = { global: 'global', above: 'above', repo: 'repo', folder: 'folder' }
    const loadedFiles: { label: string; path: string; kind: string }[] = [
      ...sized.map(m => ({ label: nameOf(m.path), path: m.path, kind: m.type ?? 'loaded' })),
      ...files.filter(f => !sized.some(m => m.path === f.path)).map(f => ({ label: f.label, path: f.path, kind: LEVEL[f.layer ?? (f.path.includes('/.claude/') ? 'global' : 'folder')] ?? 'folder' })),
    ]
    const proofVerdict = runIsCurrent ? r.proof : undefined

    type Tone = 'off' | 'on' | 'busy' | 'good' | 'bad' | 'warn'
    // Colour is spent on two things only: the dot that says a stage happened,
    // and whatever failed. Everything else is the terminal's own text, so a
    // pane where all is well is quiet, and one red line is easy to find.
    const dotOf = (tone: Tone) => (tone === 'off' ? '○' : tone === 'busy' ? '◐' : '●')
    const colorOf = (tone: Tone) => (tone === 'off' ? undefined : tone === 'bad' ? 'error' : tone === 'warn' || tone === 'busy' ? 'warning' : 'success')

    // ── context
    const contextTone: Tone = files.length > 0 ? 'on' : 'off'
    // With live context on, the row that is always on screen says so, and
    // says when the conversation was last edited and by whom: the context is
    // something that changes while one watches, and that should not need a
    // card to be open to be seen.
    const watched = await read($, context)
    const stamp = watched.last !== undefined && (watched.last.state === 'accepted' || watched.last.state === 'applied') ? ` ✎ ${watched.last.by === 'you' ? 'you' : 'Claude'} ${new Date(watched.last.at).toTimeString().slice(0, 5)}, ~${short(watched.last.before)} → ~${short(watched.last.after)}` : ''
    // The conversation's size is the engine's own count of its messages,
    // where it has given one. The mirror's is an estimate from the text — the
    // research code's — and reads low: "~113k" stood beside a window of 398k.
    const counted_ = (await read($, usage))?.parts?.find(part => /^messages$/i.test(part.name))?.tokens
    const contextLine = `${files.length > 0 ? count(files.length, 'CLAUDE.md layer') : 'no CLAUDE.md here'}${watched.isOn ? ` · conversation ${counted_ !== undefined ? short(counted_) : `~${short(watched.tokens ?? 0)}`}${stamp}` : ''}`

    // ── checks
    // Grey, but not blank: a stage that is no longer about the code as it
    // stands still says what it found. A failure left for the person must not
    // disappear because something else happened.
    const isChecking = st.isChecking === true && !isRunning
    const checksTone: Tone = isChecking ? 'busy' : !runIsCurrent ? 'off' : isRunning ? 'busy' : r.error !== undefined || failed.length > 0 ? 'bad' : 'good'
    const lastChecks = r.error !== undefined ? 'the engine could not start' : verdict(r)
    const checksLine = isChecking
      ? 'checking what this turn changed'
      : !runIsCurrent
        ? paused
          ? 'gate paused'
          : r.phase === 'done'
            ? `stale · ${lastChecks}`
            : facts !== null && facts.checks.length > 0
              ? `not run yet · ${count(facts.checks.length, 'check')}`
              : 'not run yet'
        : isRunning
          ? `${finished}/${r.checks.length}${r.checks.find(c => c.state === 'running') ? ` · ${r.checks.find(c => c.state === 'running')?.name ?? ''}` : ''}`
          : lastChecks
    const checksTime = runIsCurrent && !isRunning && !isChecking ? seconds(r.ms) : ''

    // ── verify: the journeys that ran, and what the three observers saw
    const earlier = [...(claudes !== null && !claudesIsCurrent ? claudes.tests : []), ...(runIsCurrent ? [] : r.journeys.flatMap(j => j.tests))]
    const earlierBad = earlier.filter(isBad).length
    const badTests = tests.filter(isBad).length
    const done = tests.filter(t => t.status !== 'running')
    // Only a journey that failed can turn a channel red. Inside one that
    // passed, a claim that did not hold was made to fail on purpose and caught
    // — hstack's own fixture tests do exactly that to prove each channel
    // objects, and the first version drew nine passing journeys as
    // `api ✗ · data ✗`.
    const mark = (bad: boolean, good: boolean) => (done.length === 0 ? '·' : bad ? '✗' : good ? '✓' : '–')
    const channels = [
      { name: 'ui', mark: mark(false, done.every(t => t.screen !== undefined)) },
      {
        name: 'api',
        mark: mark(
          done.some(t => isBad(t) && (t.proof?.api?.asserted.some(a => !a.ok) === true || (t.proof?.api?.serverErrors ?? 0) > 0)),
          done.some(t => t.proof?.api?.asserted.some(a => a.ok) === true),
        ),
      },
      { name: 'data', mark: mark(done.some(t => isBad(t) && t.proof?.data?.stored.some(d => !d.ok) === true), done.some(t => t.proof?.data?.stored.some(d => d.ok) === true)) },
    ]
    // "Asked" is the gate having asked: where a browser run is required, or
    // where the turn was sent back for one. Where it is the agent's call, a
    // turn that ran none was asked for nothing — the first live run after the
    // change drew a skipped, optional step in amber as "asked for a browser
    // run", which was the old rule showing through.
    const asked =
      (facts?.verify === 'required' || r.why === 'proof') && proofVerdict !== undefined && (proofVerdict.state === 'none' || proofVerdict.state === 'stale')
    const verifyTone: Tone = browserRunning ? 'busy' : tests.length === 0 ? (asked ? 'warn' : 'off') : badTests > 0 || channels.some(c => c.mark === '✗') ? 'bad' : 'good'
    const verifyLine = browserRunning
      ? `${done.length} done · ${tests.find(t => t.status === 'running')?.title ?? 'starting'}`
      : tests.length === 0
        ? asked
          ? proofVerdict?.state === 'stale'
            ? 'stale — asked to run it again'
            : 'asked for a browser run'
          : earlier.length > 0
            ? `stale · ${earlierBad > 0 ? `${earlierBad} of ${count(earlier.length, 'journey')} failed` : `${count(earlier.length, 'journey')} passed`}`
            : facts !== null && facts.journeys.length === 0
              ? 'no Playwright here'
              : facts !== null && facts.verify === 'optional'
                ? 'not run · optional'
                : 'no browser run yet'
        : badTests > 0
          ? `${badTests} of ${count(tests.length, 'journey')} failed`
          : `${count(tests.length, 'journey')} passed`
    const verifyTime = tests.length > 0 && !browserRunning ? seconds(tests.reduce((sum, t) => sum + (t.ms ?? 0), 0)) : ''
    const hasBrowser = done.length > 0 || facts === null || facts.journeys.length > 0

    // ── which stage the card is about
    // Whatever most needs reading, unless the person picked one: a failure
    // first, then what is happening now, then the last thing that happened.
    // A browser suite that failed with journeys to show is a failure to read
    // under Verify, where its steps are, not in the list of checks.
    const failedOutright = failed.filter(c => !r.journeys.some(j => j.name === c.name && j.tests.length > 0))
    const auto: HstackStageName | null =
      r.error !== undefined || (runIsCurrent && failedOutright.length > 0)
        ? 'checks'
        : badTests > 0 || browserRunning
          ? 'verify'
          : isChecking || isRunning
            ? 'checks'
            : tests.length > 0 || asked
              ? 'verify'
              : runIsCurrent && (r.checks.length > 0 || r.unavailable.length > 0)
                ? 'checks'
                : null
    const selected = st.selected === undefined ? auto : st.selected
    // With the whole window there is always a stage in the card: an empty
    // window is not a state worth having.
    const shown: HstackStageName | null = selected ?? (isWide ? 'context' : null)

    // ── the one-word answer, top right
    const isFailing = r.error !== undefined || (runIsCurrent && failed.length > 0) || badTests > 0
    const overall = (await read($, isWaiting)) && !(await read($, isOn))
      ? 'on when this turn ends'
      : paused
      ? 'gate paused'
      : isFailing
        ? 'failing'
        : browserRunning
          ? 'verifying'
          : isChecking || isRunning
            ? 'checking'
            : asked && tests.length === 0
              ? 'not verified yet'
              : runIsCurrent && tests.length > 0
                ? 'verified'
                : runIsCurrent && r.checks.length > 0
                  ? 'checked'
                  : r.phase === 'done' || earlier.length > 0
                    ? 'edited since'
                    : ''

    // ── the rows: four, in the same place whatever happens
    // A row is a button and a number key. Pressing it puts that stage in the
    // card below; nothing above the card ever moves.
    const NAMES: Record<HstackStageName, string> = { context: 'Context', checks: 'Checks', verify: 'Verify' }
    const KEYS: Record<HstackStageName, string> = { context: '1', checks: '2', verify: '3' }
    const ABOUT: Record<HstackStageName, string> = {
      context: 'the instructions Claude is working under',
      checks: 'lint, types and tests on what this turn changed',
      verify: 'the change, driven in a real browser',
    }
    const stageRow = (id: HstackStageName, tone: Tone, line: string, time: string) => (
      <Box flexDirection="row" gap={1}>
        <Box flexGrow={1}>
          <Button key={`stage-${id}`} hotkey={KEYS[id]} plain onPress={() => select($, id, shown === id)}>
            <Text color={colorOf(tone)} dimColor={tone === 'off'}>
              {dotOf(tone)}
            </Text>
            <Text bold={shown === id} dimColor={tone === 'off'}>{` ${NAMES[id].padEnd(8)}`}</Text>
            <Text color={tone === 'bad' ? 'error' : undefined} dimColor={tone === 'off'} wrap="truncate-end">
              {line}
            </Text>
          </Button>
        </Box>
        {time !== '' && (
          <Box flexShrink={0}>
            <Text dimColor>{time}</Text>
          </Box>
        )}
      </Box>
    )

    const quiet = (text: string) => (
      <Text dimColor wrap="truncate-end">
        {text}
      </Text>
    )

    // ── inside the card
    // One line per check: what it is, how it went in its own words — "1324
    // passed (1327)" — or the command where it has none, and how long it took.
    const checkRow = (c: HstackCheck) => {
      const detail = c.state === 'known' ? `already failing${c.summary !== undefined ? ` · ${c.summary}` : ''}` : (c.summary ?? c.command ?? '')
      const hasJourney = r.journeys.some(j => j.name === c.name && j.tests.length > 0)
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" gap={1}>
            <Box flexShrink={0}>
              <Text color={c.state === 'failed' ? 'error' : undefined} dimColor={c.state === 'pending'} bold={c.state === 'failed'}>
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
          {c.state === 'failed' && !hasJourney && (c.problems ?? []).slice(isWide ? -Math.max(8, cardRows - 12) : -8).map(line => <Text maxLines={3}>  {line}</Text>)}
          {c.state === 'failed' && c.old !== undefined && c.old > 0 && <Text dimColor>  {count(c.old, 'older problem')} not shown</Text>}
        </Box>
      )
    }

    // A journey's steps, numbered, in the words a person would use. Plumbing
    // that passed is left out; a step that failed is never left out, and shows
    // the test's own line beneath it, since that is what has to be fixed.
    // Each is a button: pressing one opens the viewer on the screen that step
    // left.
    const stepsOf = (t: HstackTest, visible: readonly HstackTest['steps'][number][]) => {
      const shownSteps = visible.slice(-16)
      const skipped = visible.length - shownSteps.length
      return (
        <Box flexDirection="column" marginTop={1}>
          {skipped > 0 && quiet(`    … ${count(skipped, 'earlier step')}`)}
          {shownSteps.map((s, i) => (
            <Box flexDirection="column">
              <Button key={`step-${t.id}-${s.n}`} plain onPress={() => watch($, t.id, s.n)}>
                <Text color={s.status === 'failed' ? 'error' : undefined} dimColor={s.status !== 'failed'}>
                  {s.status === 'failed' ? '✗' : s.status === 'running' ? '›' : ' '}
                  {String(skipped + i + 1).padStart(2)}
                  {'  '}
                </Text>
                <Text color={s.status === 'failed' ? 'error' : undefined} wrap="truncate-end">
                  {s.words ?? s.title}
                </Text>
              </Button>
              {s.status === 'failed' && s.error !== undefined && (
                <Box paddingLeft={5}>
                  <Text color="error" maxLines={3}>
                    {s.error}
                  </Text>
                </Box>
              )}
              {s.status === 'failed' && s.words !== undefined && <Box paddingLeft={5}>{quiet(s.title)}</Box>}
            </Box>
          ))}
        </Box>
      )
    }

    // What each observer saw of one journey. "none asserted" is said out loud:
    // a journey that never checked the wire has not proved the wire.
    const evidence = (t: HstackTest) => {
      const api = t.proof?.api
      const data = t.proof?.data
      // In a journey that passed, what did not hold was caught on purpose:
      // show what held, and say how many were caught.
      const held = api?.asserted.filter(a => a.ok) ?? []
      const caught = (api?.asserted.length ?? 0) - held.length
      const badCall = isBad(t) ? api?.asserted.find(a => !a.ok) : undefined
      const stored = data?.stored.filter(d => d.ok) ?? []
      const badStore = isBad(t) ? data?.stored.find(d => !d.ok) : undefined
      const apiIsBad = badCall !== undefined || (isBad(t) && (api?.serverErrors ?? 0) > 0)
      return (
        <Box flexDirection="column" marginTop={1}>
          <Box flexDirection="row" gap={1}>
            <Text dimColor>ui  </Text>
            {t.screen !== undefined || t.steps.some(s => s.frame !== undefined) ? (
              <Button key={`screen-${t.id}`} hotkey="v" label="view the screens ↗" plain onPress={() => watch($, t.id)} />
            ) : (
              <Text dimColor>no screenshot</Text>
            )}
          </Box>
          <Box flexDirection="row" gap={1}>
            <Text dimColor>api </Text>
            <Text color={apiIsBad ? 'error' : undefined} dimColor={api === undefined || (held.length === 0 && !apiIsBad)} wrap="truncate-end">
              {api === undefined
                ? 'not recorded'
                : badCall !== undefined
                  ? `${badCall.method} ${badCall.url ?? badCall.pattern ?? ''} expected ${badCall.expected}, got ${badCall.actual ?? 'no such call'}`
                  : held.length > 0
                    ? held.map(a => `${a.method} ${a.url ?? ''} → ${a.expected}`).join(', ')
                    : caught > 0
                      ? `${count(caught, 'false claim')} caught, as the test meant`
                      : 'none asserted'}
              {api !== undefined ? ` · ${count(api.calls, 'call')}` : ''}
              {api !== undefined && api.serverErrors > 0 ? ` · ${count(api.serverErrors, 'server error')}` : ''}
            </Text>
          </Box>
          <Box flexDirection="row" gap={1}>
            <Text dimColor>data</Text>
            <Text color={badStore !== undefined ? 'error' : undefined} dimColor={data === undefined || (stored.length === 0 && badStore === undefined)} wrap="truncate-end">
              {data === undefined
                ? 'not recorded'
                : badStore !== undefined
                  ? `${badStore.path} not stored (${badStore.status})`
                  : stored.length > 0
                    ? `${stored.map(d => d.path).join(', ')} stored`
                    : data.reads.length > 0
                      ? `${count(data.reads.length, 'read')}, none asserted`
                      : 'nothing read back'}
            </Text>
          </Box>
        </Box>
      )
    }

    // ── the context card: every CLAUDE.md layer, in full, and what fills the window
    // The card first listed the files' names; asked what Claude was working
    // under, it answered "two files". Then it showed one file, cut off after
    // eighteen lines, which could be neither read to the end nor scrolled.
    // Now every layer is drawn whole, outermost first, and the pane scrolls as
    // any pane does — the wheel, Page Up and Page Down — with a note pinned to
    // the top of the window saying how far through one is.
    const all = await read($, docs)
    if (shown === 'context') for (const f of files) if (all[f.path] === undefined) void load($, f)
    const editing = st.isEditing === true && st.file !== undefined ? all[st.file] : undefined
    const used = await read($, usage)
    const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))

    // LIVE CONTEXT: the last layer of what Claude reads, and the one Claude
    // may rewrite — the conversation itself. Shown as its turns, newest
    // last, with what was written in a message's place marked: that mark is
    // where the context is no longer what was said but what was kept of it.
    const held = await read($, context)
    const liveBody = () => {
      const last = held.last
      const who = last?.by === 'you' ? 'You' : 'Claude'
      const when = last !== undefined ? new Date(last.at).toTimeString().slice(0, 5) : ''
      const did = last === undefined ? '' : [last.edited > 0 ? `${last.edited} rewritten` : '', last.removed > 0 ? `${last.removed} removed` : '', last.added > 0 ? count(last.added, 'note') : ''].filter(Boolean).join(', ')
      const sizes = last === undefined ? '' : `~${short(last.before)} → ~${short(last.after)} tokens${did !== '' ? ` (${did})` : ''}`
      const came =
        last === undefined
          ? undefined
          : last.state === 'rejected'
            ? `${who === 'You' ? 'Your' : "Claude's"} edit at ${when} was not accepted: ${last.why ?? 'it did not fit'}.`
            : last.state === 'void'
              ? last.why !== undefined && last.why.startsWith('nothing was undone')
                ? `At ${when} ${last.why}.`
                : `${who === 'You' ? 'Your' : "Claude's"} edit at ${when} was dropped: the conversation changed under it.`
              : last.state === 'undone'
                ? last.undid !== undefined
                  ? `${who} undid ${last.undid === 1 ? 'the last edit' : `the last ${last.undid} edits`} at ${when}: ${count(last.added, 'message')} came back as ${last.added === 1 ? 'it was' : 'they were'}, ~${short(last.before)} → ~${short(last.after)} tokens.`
                  : `The edit of ${when} was taken back before it became the conversation.`
              : `${who} edited it at ${when}: ${sizes}. ${last.state === 'applied' ? (last.via === 'window' ? 'It is the conversation now: when the window filled mid-turn, it stood in for the summary the engine would have written.' : 'It is the conversation now.') : who === 'You' ? 'It becomes the conversation when the next turn ends.' : 'It becomes the conversation when this turn ends.'}`
      // The task is protected and out of the mirror: it leads the list, unnumbered.
      const task = (held.turns ?? []).find(t => t.n === 0)
      // Every turn the card was given, newest first: what is moving is at
      // the top, and scrolling goes back through the conversation. It was
      // the last twelve, under "… 138 earlier turns", which could be neither
      // scrolled to nor pressed.
      const turns = (held.turns ?? []).filter(t => t.n !== 0)
      const tail = [...turns].reverse()
      const earlier = (held.count ?? turns.length) - tail.length
      const wide = String(tail[0]?.n ?? 1).length
      const room = Math.max(20, (isWide ? across - RAIL - 3 : across) - 6)
      // A turn's size is its share of what the engine counts for the
      // conversation, where the engine has said: the estimate alone made a
      // list that added up to a third of the window it was a list of.
      const real = used?.parts?.find(part => /^messages$/i.test(part.name))?.tokens
      const scale = real !== undefined && (held.tokens ?? 0) > 0 ? Math.max(1, Math.min(8, real / (held.tokens ?? 1))) : 1
      const sized = (n: number) => short(Math.round(n * scale))
      // Only the turns near what is on screen are drawn, with room kept for
      // the rest: a conversation of thousands of turns is then no more to
      // draw than one of fifty, and none of it is cut off — "… 73 earlier
      // turns: in the editor" was the cap this replaces.
      // What the last response read from the cache, and what it read anew.
      const cached = held.cache !== undefined ? `cache: ${short(held.cache.read)} read, ${short(held.cache.written)} read anew at the last request` : undefined
      const cost = last?.cost !== undefined ? ` The request after it read ${short(last.cost.read)} from the cache and ${short(last.cost.written)} anew.` : ''
      // What the original's environment has counted: edits applied (the ones
      // that moved more than a line's worth), ones that grew the context, ones
      // refused, and the nudges given.
      const env = held.env
      const counted = [
        env !== undefined && env.nCtxSyncs > 0 ? `${count(env.nCtxSyncs, 'edit')}${env.nCtxSyncsReal !== env.nCtxSyncs ? ` (${env.nCtxSyncsReal} real)` : ''}${held.applied > 0 ? `, ${held.applied} applied` : ''}` : '',
        env !== undefined && env.nCtxRejected > 0 ? `${env.nCtxRejected} refused` : '',
        (held.budget?.nNudges ?? 0) > 0 ? count(held.budget?.nNudges ?? 0, 'nudge') : '',
      ].filter(Boolean).join(', ')
      const heading = (
        <Box flexDirection="row" gap={1}>
          <Box flexGrow={1} flexShrink={1}>
            <Text wrap="truncate-end">
              <Text bold>live context</Text>
              <Text dimColor>{'  the conversation, as Claude will next read it'}</Text>
            </Text>
          </Box>
          {held.isOn && held.path !== undefined && (
            <Box flexShrink={0}>
              <Button key="edit-live" label="edit" plain dimColor onPress={() => edit($, { label: 'live context', path: held.path ?? '' })} />
            </Box>
          )}
        </Box>
      )
      if (!held.isOn) {
        return (
          <Box flexDirection="column" marginTop={1}>
            {heading}
            {quiet('Off. /hstack context switches it back on: Claude may then edit the conversation it reads, and so may you.')}
          </Box>
        )
      }
      // What is said of the conversation stands over its list only while the
      // list is at its top: docked, a pane has few rows, and five of them
      // standing still over a list of four was the list. The first notch of
      // the wheel gives those rows to the list; each one after is a turn.
      const limit =
        held.limit === undefined
          ? undefined
          : held.limit.isFinal === true
            ? `At ${new Date(held.limit.at).toTimeString().slice(0, 5)} the window filled with no edit of Claude's to make room: it was given one last request to put its context in order before the engine summarizes.`
            : `At ${new Date(held.limit.at).toTimeString().slice(0, 5)} the window filled with no edit of Claude's to make room: its ${count(held.limit.dropped, 'newest turn')} ${held.limit.dropped === 1 ? 'was' : 'were'} rolled back (retry ${held.limit.retry} of ${held.limit.of}) and it was told to condense.`
      const said = came !== undefined ? `${came}${cost}` : undefined
      // What can be taken back: an edit still waiting, and the edits that
      // became the conversation, whose messages are kept beside the mirror.
      const kept = held.versions?.length ?? 0
      const isWaiting = held.pending !== undefined
      const undoRow = held.undo !== undefined || kept > 0 || isWaiting
      const over = 2 + (undoRow ? 1 : 0) + (cached !== undefined ? 1 : 0) + (said !== undefined ? fold(said, room + 2).length : 0) + (limit !== undefined ? fold(limit, room + 2).length : 0) + (task !== undefined ? 1 : 0)
      const fits = Math.max(4, inner - 2)
      // As far as the wheel goes: nowhere, where the turns all show under
      // what is said of them; else a notch for those rows, and one a turn.
      listMost = tail.length <= Math.max(3, fits - over) ? 0 : Math.max(1, tail.length + 1 - fits)
      const at = Math.max(0, Math.min(listMost, st.at ?? 0))
      const isTop = at === 0
      const rowsNow = isTop ? Math.max(3, fits - over) : fits
      const from = Math.max(0, at - 1)
      const upTo = Math.min(tail.length, from + rowsNow)
      return (
        <Box flexDirection="column">
          {isTop && heading}
          {isTop && quiet(`${count(held.count ?? turns.length, 'turn')}, ${real !== undefined ? short(real) : `~${short(held.tokens ?? 0)}`} tokens${counted !== '' ? `, ${counted}` : ''}${tail.length > 0 ? ' · press a turn to edit' : ''}`)}
          {isTop && cached !== undefined && quiet(cached)}
          {isTop && said !== undefined && (
            <Text color={last?.state === 'rejected' || last?.state === 'void' ? 'warning' : undefined} wrap="wrap">
              {said}
            </Text>
          )}
          {isTop && undoRow && (
            <Box flexDirection="row" gap={2}>
              <Box flexShrink={1}>
                <Text dimColor wrap="truncate-end">
                  {held.undo !== undefined
                    ? `undo of ${held.undo.count === 1 ? 'the last edit' : `the last ${held.undo.count} edits`} waits for the turn to end`
                    : `${isWaiting ? 'an edit is waiting' : ''}${isWaiting && kept > 0 ? ' · ' : ''}${kept > 0 ? `${count(kept, 'edit')} can be undone` : ''}`}
                </Text>
              </Box>
              <Box flexShrink={0}>
                {held.undo !== undefined ? <Button key="undo-keep" label="keep the edit" plain dimColor onPress={() => keepEdit($)} /> : <Button key="undo-edit" label="undo the last edit" plain dimColor onPress={() => undoEdit($, 1)} />}
              </Box>
            </Box>
          )}
          {isTop && limit !== undefined && (
            <Text color="warning" wrap="wrap">
              {limit}
            </Text>
          )}
          {isTop && task !== undefined && quiet(`${' '.repeat(wide)}   ${'task'.padEnd(11)} ${sized(task.tokens).padStart(5)}  ${plain(task.says)}`)}
          {tail.slice(from, upTo).map(t => (
            // A turn is a way in: pressed, the editor opens on the mirror
            // with that turn at the top of the window.
            <Button key={`turn-${t.n}`} plain dimColor={t.isNote !== true} onPress={() => edit($, { label: 'live context', path: held.path ?? '' }, `[[CTX_TURN ${t.n} `)}>
              {/* A button's label may hold no control character, and a
                  tool's output is full of them — an escape code at the
                  start of a line was enough for the surface to refuse the
                  whole pane. */}
              {`${String(t.n).padStart(wide)} ${t.isNote === true ? '✎' : ' '} ${t.role.slice(0, 11).padEnd(11)} ${sized(t.tokens).padStart(5)}  ${plain(t.says)}`.slice(0, room)}
            </Button>
          ))}
          {tail.length > upTo - from && quiet(`${from + 1}–${upTo} of ${tail.length} · the wheel scrolls`)}
          {earlier > 0 && quiet(`… ${count(earlier, 'earlier turn')}: in the editor`)}
        </Box>
      )
    }
    const LAYER: Record<string, string> = { global: 'global', above: 'above the repo', repo: 'repo', folder: 'folder' }
    const layerOf = (f: Layer) => LAYER[f.layer ?? (f.path.includes('/.claude/') ? 'global' : 'folder')] ?? 'folder'
    // One drawing may hold a hundred thousand characters; a layer is shown up
    // to a third of that, and says when there is more.
    const SHOWN = 30_000
    const textOf = (f: Layer) => (all[f.path]?.text ?? '').replace(/\s+$/, '')

    // How far through the layers the window is. The pane reports where its
    // window starts and how tall it is, not how tall the drawing is, so the
    // drawing's height is counted here: a row for each line, more where a
    // line is wider than the card. It is close, not exact — markdown has its
    // own ideas about blank lines — and is shown as a whole percentage.
    const cardCols = Math.max(20, (isWide ? across - RAIL - 3 : across) - 4)
    const rowsOf = (text: string) => text.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / cardCols)), 0)
    const above = isWide ? 4 : (isTerminal ? 2 : 1) + (used !== null ? 1 : 0) + 3 + (hasBrowser ? 1 : 0) + 4
    // The rows a card has for what it shows, under its own title: the pane's
    // rows less everything that is always there. Counted exactly, since a
    // docked pane has few and each one left unused was a turn not shown.
    const inner = Math.max(6, isWide ? e.props.scroll.bodyRows - 5 : e.props.scroll.bodyRows - above - (isTerminal && !isFull ? 1 : -1))
    const starts: number[] = []
    // The conversation is drawn above the layers, a row a turn: without it
    // the note said "100% viewed" a screen before the first layer.
    const shownPart = st.view === 'sent' ? 'sent' : held.isOn ? (st.view ?? 'turns') : 'layers'
    const turnRows = held.isOn && shownPart === 'turns' ? 5 + (held.turns ?? []).length + (held.last !== undefined ? 2 : 0) + (held.limit !== undefined ? 2 : 0) : held.isOn ? 1 : 0
    let drawn = above + turnRows
    for (const f of shownPart === 'layers' ? files : []) {
      starts.push(drawn)
      drawn += 2 + rowsOf(textOf(f).slice(0, SHOWN)) + (all[f.path]?.note !== undefined ? 1 : 0)
    }
    const tall = drawn + 4 + (isWide ? 0 : 2)
    const offset = e.props.scroll.offset
    const viewed = tall <= e.props.scroll.bodyRows ? 100 : Math.max(1, Math.min(100, Math.round(((offset + e.props.scroll.bodyRows) / tall) * 100)))
    const fileTokens = files.reduce((n, f) => n + (sizeOf(f.path) ?? 0), 0)
    const progress = `${viewed}% viewed${fileTokens > 0 && used?.tokens !== undefined ? ` · ${tokens(fileTokens)} of ${tokens(used.tokens)}` : ''}`
    // The layer the window is on: the one `e` edits.
    const inView = Math.max(0, starts.reduce((last, row, i) => (row <= offset + 2 ? i : last), files.length > 0 && offset === 0 ? files.length - 1 : 0))

    // ── the card's parts: the conversation, its turns, the CLAUDE.md files
    // Everything was in one column: the turns, then every layer. With a
    // conversation of hundreds of turns the layers were a long way down, and
    // the conversation's own text was nowhere. Now each is a part, and the
    // card shows one.
    const isMirror = editing !== undefined && held.isOn && editing.path === held.path
    // The editor has what the card has, less the rows around it: the parts
    // (over the conversation and over a record), the way back, a line of
    // keys, the buttons, and what a save said.
    const editorRows = Math.max(6, inner - (isMirror || editing?.isRecord === true ? 4 : 3) - (editing?.note !== undefined ? 2 : 0))
    const view: 'conversation' | 'turns' | 'layers' | 'sent' = isMirror ? 'conversation' : st.view === 'sent' ? 'sent' : !held.isOn ? 'layers' : (st.view ?? 'turns')
    const partButton = (key: string, name: string, isNow: boolean, onPress: () => void) => (
      <Button key={key} plain dimColor={!isNow} onPress={onPress}>
        {isNow ? <Text bold>{name}</Text> : name}
      </Button>
    )
    const parts = (now: 'conversation' | 'turns' | 'layers' | 'sent') => (
      <Box key="parts" flexDirection="row" columnGap={3}>
        {partButton('part-sent', 'request', now === 'sent', () => part($, 'sent'))}
        {held.isOn && partButton('part-conversation', 'conversation', now === 'conversation', () => converse($))}
        {held.isOn && partButton('part-turns', 'turns', now === 'turns', () => part($, 'turns'))}
        {partButton('part-layers', 'CLAUDE.md', now === 'layers', () => part($, 'layers'))}
      </Box>
    )
    // ── the request, as it was sent: every tool, every part of the system
    // prompt, every message, in the order the model was given them.
    const sentBody = () => {
      const sent = sentNow
      if (sent === undefined) return <Box flexDirection="column">{quiet('reading the last request…')}</Box>
      if ('error' in sent) {
        return (
          <Box flexDirection="column">
            <Text color="warning" wrap="wrap">
              {sent.error}
            </Text>
            <Button key="sent-again" label="read again" plain dimColor onPress={() => readSent($)} />
          </Box>
        )
      }
      const total = sent.usage === null ? undefined : sent.usage.fresh + sent.usage.cacheRead + sent.usage.cacheWrite
      const when = sent.at !== null ? new Date(sent.at).toTimeString().slice(0, 8) : ''
      const wide = String(sent.items.length).length
      const room = Math.max(20, (isWide ? across - RAIL - 3 : across) - 6)
      const missing = sent.unresolved > 0 ? `${count(sent.unresolved, 'message')} the request names could not be found in the transcript, and ${sent.unresolved === 1 ? 'is' : 'are'} shown as missing.` : undefined
      const over = 4 + (missing !== undefined ? fold(missing, room + 2).length : 0)
      const fits = Math.max(4, inner - 2)
      listMost = sent.items.length <= Math.max(3, fits - over) ? 0 : Math.max(1, sent.items.length + 1 - fits)
      const at = Math.max(0, Math.min(listMost, st.at ?? 0))
      const isTop = at === 0
      const rowsNow = isTop ? Math.max(3, fits - over) : fits
      const from = Math.max(0, at - 1)
      const upTo = Math.min(sent.items.length, from + rowsNow)
      return (
        <Box flexDirection="column">
          {isTop && (
            <Box flexDirection="row" gap={1}>
              <Box flexGrow={1} flexShrink={1}>
                <Text wrap="truncate-end">
                  <Text bold>request</Text>
                  <Text dimColor>{`  as sent${when !== '' ? ` at ${when}` : ''}${sent.model !== null ? ` to ${sent.model}` : ''}`}</Text>
                </Text>
              </Box>
              <Box flexShrink={0}>
                <Button key="sent-again" label="read again" plain dimColor onPress={() => readSent($)} />
              </Box>
            </Box>
          )}
          {isTop && quiet(`${count(sent.count.tools, 'tool')}, ${count(sent.count.system, 'part')} of system prompt, ${count(sent.count.messages, 'message')}, in the order sent`)}
          {isTop && quiet(total !== undefined && sent.usage !== null ? `${short(total)} tokens: ${short(sent.usage.cacheRead)} from the cache, ${short(sent.usage.cacheWrite + sent.usage.fresh)} read anew` : 'not answered yet: its size is not known')}
          {isTop && quiet('◆ a cache mark · press an item to read it')}
          {isTop && missing !== undefined && (
            <Text color="warning" wrap="wrap">
              {missing}
            </Text>
          )}
          {sent.items.slice(from, upTo).map(item => (
            <Button key={`sent-${item.n}`} plain dimColor={item.kind !== 'message'} onPress={() => seeSent($, item)}>
              {`${String(item.n).padStart(wide)} ${item.isMark === true ? '◆' : ' '} ${(item.kind === 'message' ? item.label : item.kind).slice(0, 9).padEnd(9)} ${(item.tokens !== undefined ? short(item.tokens) : `${short(Math.round(item.chars / 4))}?`).padStart(5)}  ${plain(item.kind === 'tool' ? `${item.label}  ${item.says}` : item.holds !== undefined && item.says === '' ? item.holds : item.says)}`.slice(0, room)}
            </Button>
          ))}
          {sent.items.length > upTo - from && quiet(`${from + 1}–${upTo} of ${sent.items.length} · the wheel scrolls`)}
        </Box>
      )
    }
    // The mirror is written anew before each request: a text being read, with
    // nothing typed in it, is read again when it has moved on.
    if (isMirror && editing !== undefined && !dirty.has(editing.path) && (held.rev ?? 0) !== mirrorShown) {
      mirrorShown = held.rev ?? 0
      void load($, { label: 'conversation', path: editing.path })
    }

    const contextBody = () =>
      editing !== undefined ? (
        <Box flexDirection="column">
          {/* The conversation's text is a part of the card, with the ways to
              the others over it; a layer being edited is under its name. */}
          {/* The way back, first and always: opened from a list, a text
              had no way out of it but a vi command — "I cannot exit out to
              see the request/conversation view". */}
          {(isMirror || editing.isRecord === true) && parts(isMirror ? 'conversation' : 'sent')}
          <Box flexDirection="row" gap={2}>
            <Box flexShrink={0}>
              <Button key="back" label="‹ back" plain onPress={() => part($, editing.isRecord === true ? 'sent' : isMirror ? (st.view === 'sent' || st.view === 'layers' ? st.view : 'turns') : 'layers')} />
            </Box>
            {!isMirror && (
              <Box flexGrow={1} flexShrink={1}>
                <Text bold wrap="truncate-end">
                  {editing.label}
                </Text>
              </Box>
            )}
          </Box>
          {editing.isTooLong === true && !hasEditor ? (
            quiet(`${count(editing.text.split('\n').length, 'line')}: too long to edit in a field here`)
          ) : (
            hasEditor && 'Client' in table ? (
              // hstack's own editor: see editor.tsx for why the surface's
              // text field is not used where this can be.
              <table.Client
                key="editor"
                module="./editor.tsx"
                height={editorRows}
                autoFocus
                props={{
                  path: editing.path,
                  loaded: editing.loaded ?? 0,
                  saved: editing.saved ?? 0,
                  columns: cardCols,
                  rows: editorRows,
                  ...(st.seek !== undefined ? { seek: st.seek } : {}),
                  left: escapes,
                  wheel: st.wheel ?? 0,
                  ...(editing.isRecord === true ? { isReadOnly: true as const } : {}),
                  ...handed(editing),
                }}
              />
            ) : (
              <Input
                key={`editor-${editing.gen ?? 0}`}
                rows={editorRows}
                value={drafts.get(editing.path) ?? editing.text}
                submitLabel="save"
                autoFocus
                onInput={value => {
                  drafts.set(editing.path, value)
                }}
                onSubmit={value => saved($, editing.path, value)}
              />
            )
          )}
          {editing.note !== undefined && (
            <Text color={editing.isProblem === true ? 'error' : undefined} dimColor={editing.isProblem !== true}>
              {editing.note}
            </Text>
          )}
          {/* The field says for itself what Enter and a new line are. What it
              cannot say is how to leave it: a letter typed here is typed, and
              Escape gives the keys back to the prompt, so Tab is the way out. */}
          {!hasEditor && editing.isTooLong !== true && quiet('tab leaves the field, for the buttons below')}
          {/* Docked, the surface gives an editor the keys on a click and on nothing else. */}
          {hasEditor &&
            quiet(
              editing.isRecord === true
                ? `${isWide ? '' : 'click in the text for the keys · '}to read: j k, ]] [[, gg G, /find · :q`
                : `${isWide ? '' : 'click in the text for the keys · '}vi: i a o, jk back · dd yy p u · V · ]] [[ · /find · :w :q`,
            )}
          {/* No letter keys here: with the editor open, a letter is a letter. */}
          <Box flexDirection="row" gap={2}>
            {!hasEditor && <Button key="files" label="done" plain dimColor onPress={() => shut($)} />}
            {editing.isRecord === true && <Button key="sent-prev" label="‹ the one before" plain dimColor onPress={() => stepSent($, editing.path, -1)} />}
            {editing.isRecord === true && <Button key="sent-next" label="the next ›" plain dimColor onPress={() => stepSent($, editing.path, 1)} />}
            {editing.before !== undefined && <Button key="undo" label="undo the save" plain dimColor onPress={() => undo($, editing.path)} />}
            <Button key="open-file" label="open in your own editor ↗" plain dimColor onPress={() => openFile($, editing.path)} />
          </Box>
        </Box>
      ) : (
        <Box flexDirection="column">
          {parts(view)}
          {view === 'sent' && sentBody()}
          {/* The conversation, turn by turn: of all that Claude reads it is
              the part that moves while one watches. */}
          {held.isOn && view === 'turns' && liveBody()}
          {/* The files Claude Code loads into every request, as it says
              itself — an instruction file at each level, the memory it keeps,
              an AGENTS.md — a line each, with where it comes from and what it
              costs. Pressed, one is opened to be read and edited. They were
              drawn whole, one under another, which is a long way to scroll
              to see which files there are; and only the CLAUDE.md ones. */}
          {view === 'layers' && (
            <Box flexDirection="row" gap={1}>
              <Text wrap="truncate-end">
                <Text bold>CLAUDE.md</Text>
                <Text dimColor>{'  the files loaded into every request · press one to read or edit it'}</Text>
              </Text>
            </Box>
          )}
          {view === 'layers' && loadedFiles.length === 0 && quiet('no CLAUDE.md here')}
          {view === 'layers' &&
            loadedFiles.map((f, i) => {
              const size = sizeOf(f.path)
              return (
                <Button key={`edit-${i}`} plain onPress={() => edit($, f)}>
                  {plain(`${f.kind.slice(0, 8).padEnd(8)} ${(size !== undefined ? tokens(size) : '').padStart(5)}  ${f.label}`).slice(0, Math.max(20, (isWide ? across - RAIL - 3 : across) - 6))}
                </Button>
              )
            })}
          {view === 'layers' &&
            loadedFiles.map(f => {
              const doc = all[f.path]
              return doc?.note !== undefined && doc.isRecord !== true ? (
                <Box flexDirection="row" gap={2}>
                  <Text color={doc.isProblem === true ? 'error' : undefined} dimColor={doc.isProblem !== true} wrap="truncate-end">{`${f.label}: ${doc.note}`}</Text>
                  {doc.before !== undefined && <Button key={`undo-${loadedFiles.indexOf(f)}`} label="undo the save" plain dimColor onPress={() => undo($, f.path)} />}
                </Box>
              ) : null
            })}
          {/* What else is in Claude's context besides these files: the parts
              of the window, as /context names them. */}
          {view === 'layers' && used !== null && used.parts !== undefined && used.parts.length > 0 && (
            <Box marginTop={1}>
              <Text dimColor wrap="wrap">
                in the window: {used.parts.map(part => `${part.name.toLowerCase()} ${tokens(part.tokens)}`).join(', ')}
              </Text>
            </Box>
          )}
          {/* Off, it is one quiet line at the end: how to ask for it. */}
          {!held.isOn && liveBody()}
        </Box>
      )

    const ciOnly = r.notes.map(n => /^CI runs `([^`]+)`/.exec(n)?.[1]).filter((x): x is string => x !== undefined)
    const otherNotes = r.notes.filter(n => !/^CI runs `/.test(n))
    const checksBody = () => (
      <Box flexDirection="column">
        {r.error !== undefined && (
          <Text color="error" maxLines={4}>
            {r.error}
          </Text>
        )}
        {isChecking && quiet('checking what this turn changed')}
        {!isChecking && r.phase === 'idle' && quiet(facts !== null && facts.checks.length > 0 ? `not run yet: ${facts.checks.join(', ')}` : 'not run yet')}
        {!isChecking && r.phase !== 'idle' && !runIsCurrent && quiet('from before the last edit')}
        {!isChecking && gateNote(r) !== undefined && <Text wrap="truncate-end">{gateNote(r)}</Text>}
        {!isChecking && r.phase === 'done' && r.checks.length === 0 && r.error === undefined && quiet(verdict(r))}
        {!isChecking && r.checks.filter(c => c.state !== 'failed').map(checkRow)}
        {!isChecking && r.unavailable.map(u => quiet(`– ${u.name}  ${u.why}`))}
        {!isChecking && failed.map(checkRow)}
        {!isChecking && r.phase === 'done' && ciOnly.length > 0 && quiet(`CI also runs ${ciOnly.join(', ')} — not mirrored here`)}
        {!isChecking && r.phase === 'done' && otherNotes.slice(0, 2).map(quiet)}
      </Box>
    )

    // The journeys the card can show: the current ones, or, when none is
    // current, the last ones — marked as from before the last edit.
    const shownJourneys: HstackJourney[] = journeysNow.length > 0 ? journeysNow : [...(claudes !== null ? [claudes] : []), ...r.journeys]
    const allTests = shownJourneys.flatMap(j => j.tests)
    // One journey's steps at a time. A suite of forty passing tests is forty
    // lines; forty lists of steps is nothing anyone reads.
    const picked = allTests.find(t => t.id === st.test) ?? allTests.find(isBad) ?? allTests.find(t => t.status === 'running') ?? allTests[allTests.length - 1]
    const listed = allTests.length <= 12 ? allTests : [...new Set([...allTests.filter(isBad), ...(picked !== undefined ? [picked] : []), ...allTests])].slice(0, 12)
    const glyph = (t: HstackTest) => (t.status === 'passed' ? '✓' : t.status === 'running' ? '›' : t.status === 'skipped' ? '–' : '✗')

    const visibleSteps = picked !== undefined ? picked.steps.filter(s => s.quiet !== true || s.status === 'failed') : []
    const verifyBody = () => (
      <Box flexDirection="column">
        {allTests.length === 0 &&
          quiet(
            asked
              ? proofVerdict?.state === 'stale'
                ? 'The code was edited after the journey ran. Claude was asked to run it again.'
                : 'The app changed and no journey has run since. Claude was asked for one.'
              : facts !== null && facts.journeys.length === 0
                ? 'No Playwright suite here.'
                : facts !== null && facts.verify === 'optional'
                  ? 'Optional: Claude runs the journey that covers a change when the task was big enough to be worth a browser, and says in its report whether it did.'
                  : 'Claude runs the journey that covers a change once the checks pass.',
          )}
        {allTests.length > 0 && journeysNow.length === 0 && quiet('from before the last edit')}
        {allTests.length > 1 &&
          listed.map(t => (
            <Box flexDirection="row" gap={1}>
              <Box flexGrow={1}>
                <Button key={`test-${t.id}`} plain onPress={() => pickTest($, t.id)}>
                  <Text color={isBad(t) ? 'error' : undefined} bold={t === picked} dimColor={t !== picked && !isBad(t)}>
                    {glyph(t)} {t.title}
                  </Text>
                </Button>
              </Box>
              <Box flexShrink={0}>
                <Text dimColor>{seconds(t.ms)}</Text>
              </Box>
            </Box>
          ))}
        {allTests.length > listed.length && quiet(`… ${allTests.length - listed.length} more passed`)}
        {allTests.length === 1 && picked !== undefined && (
          <Box flexDirection="row" gap={1}>
            <Box flexGrow={1}>
              <Text color={isBad(picked) ? 'error' : undefined}>{picked.title}</Text>
            </Box>
            <Box flexShrink={0}>
              <Text dimColor>{seconds(picked.ms)}</Text>
            </Box>
          </Box>
        )}
        {/* The steps, then what the observers saw — one above the other in
            the dock, side by side with the whole window. */}
        <Box flexDirection={isWide ? 'row' : 'column'} gap={isWide ? 6 : 0}>
          <Box flexDirection="column" flexShrink={0}>
            {picked !== undefined && visibleSteps.length > 0 && stepsOf(picked, visibleSteps)}
          </Box>
          <Box flexDirection="column" flexGrow={1}>
            {picked !== undefined && isBad(picked) && picked.error !== undefined && !picked.steps.some(s => s.status === 'failed') && (
              <Box marginTop={1}>
                <Text color="error" maxLines={4}>
                  {picked.error}
                </Text>
              </Box>
            )}
            {picked !== undefined && picked.status !== 'running' && (picked.proof !== undefined || picked.screen !== undefined) && evidence(picked)}
          </Box>
        </Box>
      </Box>
    )

    // ── the context window, as a bar
    // A level, not a task heading for done, so it is drawn from characters
    // rather than as a progress element. It takes colour only when it is
    // worth acting on: amber from three quarters, red from nine tenths.
    const figures = used === null ? '' : ` ${used.percent}%${used.tokens !== undefined && e.props.bodyColumns >= 44 ? ` · ${tokens(used.tokens)} of ${tokens(used.window)}` : ''}`
    // With the whole window the verdict shares the bar's row, at its right.
    const verdictRoom = isWide && overall !== '' ? overall.length + 3 : 0
    const barWidth = Math.max(6, Math.min(across, 400) - verdictRoom - 'context '.length - figures.length)
    const filled = used === null ? 0 : Math.max(used.percent > 0 ? 1 : 0, Math.min(barWidth, Math.round((used.percent / 100) * barWidth)))
    const level = used === null ? undefined : used.percent >= 90 ? 'error' : used.percent >= 75 ? 'warning' : undefined
    const contextBar = used !== null && (
      <Box key="context" flexDirection="row">
        <Text dimColor>context </Text>
        <Text color={level}>{'━'.repeat(filled)}</Text>
        <Text dimColor>{'─'.repeat(barWidth - filled)}</Text>
        <Text color={level} dimColor={level === undefined}>
          {figures}
        </Text>
      </Box>
    )

    const verdictText = (
      <Text color={isFailing ? 'error' : undefined} dimColor={!isFailing}>
        {overall}
      </Text>
    )

    const voiced = await voicing
    const teamed = await teaming
    const last7 = await metering
    const rows = (
      <Box flexDirection="column">
        {stageRow('context', contextTone, contextLine, '')}
        {stageRow('checks', checksTone, checksLine, checksTime)}
        {stageRow('verify', verifyTone, verifyLine, verifyTime)}
        {hasBrowser && (
          <Box flexDirection="row" paddingLeft={isTerminal ? 13 : 2}>
            {channels.map(c => (
              <Text color={c.mark === '✗' ? 'error' : undefined} dimColor={c.mark !== '✓' && c.mark !== '✗'}>
                {c.name} {c.mark}
                {'  '}
              </Text>
            ))}
            {done.length > 0 && channels.every(c => c.mark === '–') && <Text dimColor>no three-channel fixture</Text>}
          </Box>
        )}
        {voiced?.rows}
        {/* The record's last seven days in a line; ↗ draws all of it in the browser. */}
        <Box key="record" flexDirection="column" marginTop={1} paddingLeft={isTerminal ? 3 : 0}>
          <Box key="metrics" flexDirection="row">
            <Box width={11} flexShrink={0}>
              <Text dimColor>past week</Text>
            </Box>
            <Box flexGrow={1} flexShrink={1}>
              <Text wrap="truncate-end">{metricsLine(last7)}</Text>
            </Box>
            <Button
              key="metrics-view"
              plain
              onPress={() =>
                void (async () => {
                  $.ui.toast(await openMetrics($))
                })()
              }
            >
              <Text dimColor>{' ↗ '}</Text>
            </Button>
          </Box>
        </Box>
        {teamed?.rows}
      </Box>
    )

    const cardOf = (stage: HstackStageName) => (
      <Box
        key="card"
        flexDirection="column"
        borderStyle="round"
        borderDimColor
        paddingX={1}
        {...(isWide ? { flexGrow: 1, minHeight: cardRows } : { marginTop: 1 })}
      >
        <Box flexDirection="row" gap={2}>
          <Box flexShrink={0}>
            <Text bold>{NAMES[stage]}</Text>
          </Box>
          <Box flexGrow={1}>{quiet(ABOUT[stage])}</Box>
          {false && (
            <Box flexShrink={0}>
              <Text dimColor>{progress}</Text>
            </Box>
          )}
        </Box>
        {stage === 'context' && contextBody()}
        {stage === 'checks' && checksBody()}
        {stage === 'verify' && verifyBody()}
      </Box>
    )

    // ── what stays put while the card scrolls
    // The pane scrolls as one thing, so the stages went out of sight with the
    // first screen of a long card — and with them the way to another card.
    // The person it was built for wanted the card alone to move. Once the
    // pane is scrolled, the stages are drawn again where the window now
    // starts, over a blank ground, and their place in the flow is kept empty.
    const isPinned = offset > 0 && shown !== null && editing === undefined
    const note = false

    // ── the whole window: laid out for the window
    if (isWide) {
      const isRailPinned = isPinned && offset > 2
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" gap={3}>
            <Box flexGrow={1}>{contextBar}</Box>
            {overall !== '' && <Box flexShrink={0}>{verdictText}</Box>}
          </Box>
          {quiet('─'.repeat(Math.max(8, Math.min(across, 400))))}
          <Box flexDirection="row" gap={3}>
            <Box flexDirection="column" width={RAIL} flexShrink={0}>
              {!isRailPinned && rows}
            </Box>
            {shown !== null && cardOf(shown)}
          </Box>
          {/* The rail, where the window now starts: the left stays as the right scrolls. */}
          {isRailPinned && (
            <Box key="pinned" position="absolute" top={offset} left={0} width={RAIL} flexDirection="column">
              {rows}
            </Box>
          )}
          {/* Last, so that it is over whatever row it lies on. */}
          {note && (
            <Box position="absolute" top={offset} right={0}>
              <Text inverse>{` ${progress} `}</Text>
            </Box>
          )}
        </Box>
      )
    }

    // ── docked, or the window too narrow to divide: one column
    const head = (
      <Box flexDirection="column" width={across}>
        {/* A docked terminal pane has no title bar of its own to say this in;
            the whole window does, and says how to leave it too. */}
        {isTerminal && (
          <Box flexDirection="row" justifyContent="space-between">
            <Text bold>{isFull ? '' : 'hstack'}</Text>
            {verdictText}
          </Box>
        )}
        {!isTerminal && overall !== '' && verdictText}
        {contextBar}
        {isTerminal && quiet('─'.repeat(Math.max(8, Math.min(across, 240))))}
        {rows}
        {/* The card scrolls under the head: a hairline where it goes under, not a border cut off mid-way. */}
        {isPinned && quiet('─'.repeat(Math.max(8, Math.min(across, 240))))}
      </Box>
    )
    const headRows = (isTerminal ? 2 : overall !== '' ? 1 : 0) + (used !== null ? 1 : 0) + 3 + (hasBrowser ? 1 : 0) + (voiced?.count ?? 0) + 2 + (teamed?.count ?? 0) + (isPinned ? 1 : 0)
    return (
      <Box flexDirection="column">
        {isPinned ? <Box height={headRows} /> : head}
        {shown !== null && cardOf(shown)}
        {isPinned && (
          <Box key="pinned" position="absolute" top={offset} left={0} width={across} flexDirection="column">
            {/* A ground of blanks first: what the card has scrolled under
                the stages is not to show through between their words. */}
            <Box position="absolute" top={0} left={0} flexDirection="column">
              {Array.from({ length: headRows }, () => (
                <Text>{' '.repeat(Math.max(1, across))}</Text>
              ))}
            </Box>
            {head}
          </Box>
        )}
        {/* Last, so that it is over whatever row it lies on. */}
        {note && (
          <Box position="absolute" top={offset + (isPinned ? headRows : 0)} right={0}>
            <Text inverse>{` ${progress} `}</Text>
          </Box>
        )}

        {/* The whole window, for when the dock's width is not enough: the
            engine stops the line between conversation and pane at 45%. */}
        {isTerminal && !isFull && (
          <Box marginTop={1}>
            <Button key="full" hotkey="f" label="full window" plain dimColor onPress={() => full($)} />
          </Box>
        )}
      </Box>
    )
  })
}
