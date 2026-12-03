// The hstack pane: four stages, always on screen, each lit only when Claude
// has actually done it.
//
//   Context   the project's instructions are loaded
//   Map       the code graph was consulted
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

import type { HstackCheck, HstackJourney, HstackLive, HstackProject, HstackRun, HstackStageName, HstackStages, HstackTest } from '../types'

const PANE = 'hstack'
const TITLE = 'hstack'

const IDLE: HstackRun = { phase: 'idle', trigger: 'gate', checks: [], journeys: [], unavailable: [], notes: [], changed: 0 }
const NO_STAGES: HstackStages = { rev: 0, turn: 0, instructions: [] }

// Change a tag when the value's fields change: what an earlier version stored
// outlives a reload, and the tag is what declines it.
const run = atom({ plugin: 'hstack', key: 'run' } as const, IDLE, { shape: 'run-4' })
const live = atom({ plugin: 'hstack', key: 'live' } as const, null, { shape: 'live-3' })
const project = atom({ plugin: 'hstack', key: 'project' } as const, null, { shape: 'project-1' })
const stages = atom({ plugin: 'hstack', key: 'stages' } as const, NO_STAGES, { shape: 'stages-3' })
const usage = atom({ plugin: 'hstack', key: 'usage' } as const, null, { shape: 'usage-1' })
const doc = atom({ plugin: 'hstack', key: 'doc' } as const, null, { shape: 'doc-1' })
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
    const facts = JSON.parse(stdout) as Partial<HstackProject> & { paused?: boolean } & Recorded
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
    const { file: _file, ...rest } = s
    return { ...rest, selected: isShown ? null : name }
  })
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

/**
 * Open an instruction file in the Context card, to be edited where it is listed.
 *
 * The files Claude works under are the ones a person most wants to correct
 * the moment they see what Claude did with them. Listing them and sending the
 * person to another program to change one was a list, not a tool.
 */
async function edit($: Engine, file: { label: string; path: string }): Promise<void> {
  try {
    const text = await $.fs.read(file.path)
    const { version } = await $.fs.stat(file.path)
    await update($, doc, () => ({
      path: file.path, label: file.label, text,
      ...(version !== undefined ? { version } : {}),
      ...(text.length > EDITABLE ? { isTooLong: true } : {}),
      ...(drafts.has(file.path) && drafts.get(file.path) !== text ? { note: 'unsaved changes from before are still here' } : {}),
    }))
    await update($, stages, s => ({ ...s, selected: 'context' as const, file: file.path }))
  } catch {
    $.ui.toast(`Could not read ${file.label}`)
    return
  }
  // The keys go to the field at once. Without this the focus stays where the
  // person left it — on the row they pressed, which is no longer there — and
  // the first letter typed goes to the prompt instead; in a live terminal it
  // also took the pane out of the whole window. A site that does not hold the
  // keys (a mouse press may not give them) refuses, and a click on the field
  // does the same job.
  try {
    await $.ui.focus({ requestId: PANE, key: 'editor' })
  } catch {
    /* refused: the field is still there to be clicked */
  }
}

/**
 * Write the editor's text to the file — only if the file is still the one
 * that was opened.
 *
 * Claude edits these files too, and so does the person's own editor. A save
 * that lands on a file changed since it was read would silently undo that
 * change, so the write is conditional on the version read. A miss says so and
 * takes the new version: saving again is then a decision to overwrite.
 */
async function save($: Engine, path: string, text: string): Promise<void> {
  const open = await read($, doc)
  if (open === null || open.path !== path) return
  try {
    if (open.version !== undefined) {
      const wrote = await $.fs.write(path, text, { ifVersion: open.version })
      if (!wrote.isSet) {
        drafts.set(path, text)
        await update($, doc, d => (d === null ? d : { ...d, version: wrote.version, note: 'not saved: the file changed on disk since it was opened. Save again to overwrite it.', isProblem: true }))
        return
      }
      drafts.delete(path)
      await update($, doc, d => (d === null ? d : { path: d.path, label: d.label, text, version: wrote.version, note: `saved · ${count(text.split('\n').length, 'line')}` }))
      return
    }
    await $.fs.write(path, text)
    drafts.delete(path)
    await update($, doc, d => (d === null ? d : { path: d.path, label: d.label, text, note: `saved · ${count(text.split('\n').length, 'line')}` }))
  } catch {
    drafts.set(path, text)
    await update($, doc, d => (d === null ? d : { ...d, note: 'not saved: the file could not be written', isProblem: true }))
  }
}

/** Back from the editor to the list of files. What was typed and not saved is kept. */
async function shut($: Engine): Promise<void> {
  await update($, stages, s => {
    const { file: _file, ...rest } = s
    return rest
  })
  await update($, doc, () => null)
}

/** Read how full the context window is, for the bar at the top of the pane. */
async function meter($: Engine): Promise<void> {
  try {
    const { context } = await $.session.usage()
    if (typeof context.window !== 'number' || context.window <= 0) return
    const percent = context.percent ?? (context.tokens !== undefined ? Math.round((context.tokens / context.window) * 100) : undefined)
    if (percent === undefined) return
    await update($, usage, was =>
      was !== null && was.percent === percent && was.tokens === context.tokens && was.window === context.window
        ? was
        : { percent, window: context.window, ...(context.tokens !== undefined ? { tokens: context.tokens } : {}) },
    )
  } catch {
    // No reading yet, or the session is ending: the bar is simply not drawn.
  }
}

/** Show one journey's steps in the Verify card. */
async function pickTest($: Engine, id: string): Promise<void> {
  await update($, stages, s => ({ ...s, test: id }))
}

/**
 * Show the journey's real screens, in the person's browser.
 *
 * A terminal is characters. The pane first drew the screenshot there anyway,
 * as coloured blocks; the person it was built for called that blurry, and
 * after it was sharpened, scrambled — how block characters are drawn is each
 * terminal's own affair, and most terminals cannot show an image at all. So
 * the pictures are shown where pictures can be: the engine writes the journey
 * as one page, every step with its screen, and opens it. With a step given,
 * the page opens on that step.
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
  await update($, stages, s => {
    if (s.selected === undefined && s.test === undefined) return s
    // Someone typing in the editor keeps the card, whatever else happens: the
    // rows above still turn red, and their text is not taken from under them.
    if (s.file !== undefined) return s
    const { selected: _selected, test: _test, ...rest } = s
    return rest
  })
}

/** Note that the code map was consulted this turn, and what was asked of it. */
async function usedMap($: Engine, what: string): Promise<void> {
  await update($, stages, s => ({ ...s, map: { what: what.slice(0, 80), turn: s.turn } }))
  await show($)
}

/**
 * What Claude is told: the workflow that closes a task, written from what this
 * project has.
 *
 * Verification is the agent's job, done as the last part of the task — not a
 * button the person presses afterwards, and not a surprise at the end of the
 * turn. So it is given as steps, in order, with the commands. Only what is
 * true here is said: no map where there is no graph, no browser where there
 * is no Playwright. Null when hstack has nothing to do in this project.
 */
function guidance(p: HstackProject | null): string | null {
  if (p === null) return null
  if (p.checks.length === 0 && p.journeys.length === 0 && !p.map.exists) return null
  const steps: string[] = []
  if (p.checks.length > 0 || p.journeys.length > 0) {
    const names = p.checks.length > 0 ? ` (${p.checks.slice(0, 6).join(', ')})` : ''
    steps.push(`Checks — run \`hstack check\`. It runs this project's checks${names} on what you changed this turn. Fix what it reports and run it again until it passes. A check marked "already failing" was red before you started and is not yours to fix.`)
  }
  if (p.journeys.length > 0) {
    const where = p.journeys[0]?.cwd !== undefined && p.journeys[0].cwd !== '.' ? ` (the journeys live under ${p.journeys[0].cwd})` : ''
    steps.push(`Verify — if you changed app code, drive it in a browser: run the journey that covers the change with \`hstack prove <journey file>\`${where}. If none covers it, write one with the prove skill. Fix and run again until it passes, then run \`hstack check\` once more. It tells you when this step is owed.`)
  }
  const lines = ['hstack is installed. A pane shows the person four stages — context, map, checks, verify — and each lights up only when you actually do it.']
  if (steps.length > 0) {
    lines.push('Finish every task that changes code with this workflow, in order, before you report the task done. Do it without being asked; the person should never have to run any of it. Run each command exactly as written and alone: nothing before it, nothing appended, no `&&`, pipe or redirect. Its last line is the verdict, and only written that way does it run without stopping to ask the person for permission. Find a journey file with your file tools first, not inside the same command.')
    steps.push('Report what you changed and what each step showed.')
    steps.forEach((step, i) => lines.push(`${i + 1}. ${step}`))
    lines.push('When you stop, a gate re-checks and sends you back for whatever was skipped.')
  }
  if (p.map.exists) {
    const age = p.map.commitsSince ? ` It is ${count(p.map.commitsSince, 'commit')} old; \`hstack map build\` refreshes it in under a minute.` : ''
    lines.push(`Before a change that crosses modules, ask the code graph instead of reading many files: \`graphify explain "<symbol>"\`, \`graphify path "<a>" "<b>"\`.${age}`)
  }
  return lines.join('\n')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'hstack',
      description: "Show hstack's four stages in a pane; pause or resume its end-of-turn gate",
      argumentHint: '[pause|resume]',
    })
    const started = await next(e)
    void sync($)
    void meter($)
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
    return { text: 'Pane opened.' }
  })

  // A turn of Claude's own — not a slash command, which starts none. The map is
  // a thing consulted per piece of work, so it is lit per turn. The facts are
  // read again too: the session may have moved to another project, and grey
  // lines describing the last one would be wrong about this one.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await update($, stages, s => ({ ...s, turn: s.turn + 1 }))
      await follows($)
      void sync($)
      void meter($)
    }
    return next(e)
  })

  // The context window fills as a turn goes: read it at each step and at the
  // end. The plain reading is the status line's own figure and costs nothing.
  // A step is a stream — the model's answer as it arrives — so the hook is a
  // generator that passes every piece on and reads the meter once it is over.
  on('turn.step', async function* ($, e, next) {
    const stepped = yield* next(e)
    void meter($)
    return stepped
  })

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    void meter($)
    return completed
  })

  // An edit is what makes a result old. One registration per tool, written
  // out: a loop over the three names made the matcher a union, and the type
  // checker ran out of stack working out what `e` was.
  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError !== true) void edited($)
    return ran
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError !== true) void edited($)
    return ran
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'NotebookEdit' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError !== true) void edited($)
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
    const text = guidance(await read($, project))
    if (text === null) return composed
    return { sections: [...composed.sections, { id: 'hstack:stages', text, scope: 'session' as const }] }
  })

  // MAP, CHECKS and VERIFY, from the commands Claude runs.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const asked = /(?:^|[\s;&|(])(graphify\s+(?:explain|path|query)\b[^|;&\n]*|hstack\s+map(?:\s+build)?)/.exec(e.command)
    if (asked?.[1] !== undefined) void usedMap($, asked[1].trim())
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
    const { Box, Button, Input, Text } = table
    // The terminal is the one surface whose rows are cells — told apart here
    // by an element only its table has — and the widths below are counted
    // for it.
    const isTerminal = 'Raster' in table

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
    const files = [...onDisk, ...st.instructions.filter(b => !onDisk.some(i => i.path === b.path))]
    const mapNow = st.map !== undefined && st.map.turn === st.turn ? st.map : undefined
    const proofVerdict = runIsCurrent ? r.proof : undefined

    type Tone = 'off' | 'on' | 'busy' | 'good' | 'bad' | 'warn'
    // Colour is spent on two things only: the dot that says a stage happened,
    // and whatever failed. Everything else is the terminal's own text, so a
    // pane where all is well is quiet, and one red line is easy to find.
    const dotOf = (tone: Tone) => (tone === 'off' ? '○' : tone === 'busy' ? '◐' : '●')
    const colorOf = (tone: Tone) => (tone === 'off' ? undefined : tone === 'bad' ? 'error' : tone === 'warn' || tone === 'busy' ? 'warning' : 'success')

    // ── context
    const contextTone: Tone = files.length > 0 ? 'on' : 'off'
    const contextLine = files.length > 0 ? count(files.length, 'instruction file') : 'no CLAUDE.md or AGENTS.md here'

    // ── map
    const mapStatus =
      facts === null
        ? ''
        : !facts.map.installed
          ? 'graphify is not installed'
          : !facts.map.exists
            ? 'no graph yet'
            : facts.map.commitsSince
              ? `graph is ${count(facts.map.commitsSince, 'commit')} old`
              : 'graph is up to date'
    const mapTone: Tone = mapNow !== undefined ? 'on' : 'off'
    const mapLine = mapNow !== undefined ? `asked: ${mapNow.what}` : mapStatus === '' ? 'not consulted' : `not consulted · ${mapStatus}`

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
    const asked = proofVerdict !== undefined && (proofVerdict.state === 'none' || proofVerdict.state === 'stale')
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
    const overall = paused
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
    const NAMES: Record<HstackStageName, string> = { context: 'Context', map: 'Map', checks: 'Checks', verify: 'Verify' }
    const KEYS: Record<HstackStageName, string> = { context: '1', map: '2', checks: '3', verify: '4' }
    const ABOUT: Record<HstackStageName, string> = {
      context: 'the instructions Claude is working under',
      map: 'the code graph, when Claude consults it',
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

    // A file pressed opens here, in a text field as tall as the card allows.
    // Enter saves, because that is what Enter does in a field; a new line is
    // typed as it is in the prompt box. The field draws both hints itself
    // while it has the keys.
    const opened = await read($, doc)
    const editing = opened !== null && st.file === opened.path ? opened : null
    const editorRows = isWide ? Math.max(8, cardRows - 8) : 14
    const contextBody = () =>
      editing !== null ? (
        <Box flexDirection="column">
          <Text bold wrap="truncate-end">
            {editing.label}
          </Text>
          {editing.isTooLong === true ? (
            quiet(`${count(editing.text.split('\n').length, 'line')}: too long to edit in a field here`)
          ) : (
            <Input
              key="editor"
              rows={editorRows}
              value={drafts.get(editing.path) ?? editing.text}
              submitLabel="save"
              autoFocus
              onInput={value => {
                drafts.set(editing.path, value)
              }}
              onSubmit={value => save($, editing.path, value)}
            />
          )}
          {editing.note !== undefined && (
            <Text color={editing.isProblem === true ? 'error' : undefined} dimColor={editing.isProblem !== true}>
              {editing.note}
            </Text>
          )}
          {/* The field says for itself what Enter and a new line are. What it
              cannot say is how to leave it: a letter typed here is typed, and
              Escape gives the keys back to the prompt, so Tab is the way out. */}
          {editing.isTooLong !== true && quiet('tab leaves the field, for the two below')}
          <Box flexDirection="row" gap={2}>
            <Button key="files" hotkey="b" label="files" plain dimColor onPress={() => shut($)} />
            <Button key="open-file" label="open in your own editor ↗" plain dimColor onPress={() => openFile($, editing.path)} />
          </Box>
        </Box>
      ) : (
        <Box flexDirection="column">
          {files.length === 0 && quiet('no CLAUDE.md or AGENTS.md here')}
          {files.map((f, i) => (
            <Button key={`file-${i}`} label={f.label} plain onPress={() => edit($, f)} />
          ))}
          {files.length > 0 && quiet('press one to edit it here')}
        </Box>
      )

    const mapBody = () => (
      <Box flexDirection="column">
        {mapNow !== undefined && <Text wrap="truncate-end">asked: {mapNow.what}</Text>}
        {mapNow === undefined && quiet('not consulted this turn')}
        {mapStatus !== '' && quiet(mapStatus)}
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
    const used = await read($, usage)
    const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))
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

    const rows = (
      <Box flexDirection="column">
        {stageRow('context', contextTone, contextLine, '')}
        {stageRow('map', mapTone, mapLine, '')}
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
      </Box>
    )

    const cardOf = (stage: HstackStageName) => (
      <Box
        key="card"
        flexDirection="column"
        borderStyle="round"
        borderDimColor
        paddingX={1}
        {...(isWide ? { flexGrow: 1, height: cardRows } : { marginTop: 1 })}
      >
        <Box flexDirection="row" gap={2}>
          <Box flexShrink={0}>
            <Text bold>{NAMES[stage]}</Text>
          </Box>
          <Box flexGrow={1}>{quiet(ABOUT[stage])}</Box>
        </Box>
        {stage === 'context' && contextBody()}
        {stage === 'map' && mapBody()}
        {stage === 'checks' && checksBody()}
        {stage === 'verify' && verifyBody()}
      </Box>
    )

    // ── the whole window: laid out for the window
    if (isWide) {
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" gap={3}>
            <Box flexGrow={1}>{contextBar}</Box>
            {overall !== '' && <Box flexShrink={0}>{verdictText}</Box>}
          </Box>
          {quiet('─'.repeat(Math.max(8, Math.min(across, 400))))}
          <Box flexDirection="row" gap={3}>
            <Box flexDirection="column" width={RAIL} flexShrink={0}>
              {rows}
            </Box>
            {shown !== null && cardOf(shown)}
          </Box>
        </Box>
      )
    }

    // ── docked, or the window too narrow to divide: one column
    return (
      <Box flexDirection="column">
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
        {shown !== null && cardOf(shown)}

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
