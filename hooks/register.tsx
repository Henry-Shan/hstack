// The hstack pane: the checks, drawn as they run.
//
// This module draws and triggers; it decides nothing. The verdict on whether a
// turn may end belongs to the command hook beside it in hooks.json, which runs
// the same engine and works on a Claude Code that has never heard of a mod.
// What this adds is that you can watch.
//
// How the two share one run: at the end of a turn this hook starts the engine
// with --prerun, which runs the checks and records the result without taking a
// decision, and streams each check here as it finishes. The command hook then
// finds that result and decides from it. The engine holds a lock while it
// runs, so the command hook waits for the run this pane is showing rather than
// starting a second one beside it.
//
// Design rules are in UI.md: a row per named check, a symbol with every colour,
// redraw when something changes and never on a clock, the failure and the
// verdict last.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { HstackCheck, HstackRun } from '../types'

const PANE = 'hstack'
const TITLE = 'hstack'

const IDLE: HstackRun = { phase: 'idle', trigger: 'gate', checks: [], unavailable: [], changed: 0 }

// Change the tag when a run's fields change: a value stored by an earlier
// version outlives a reload, and the tag is what declines it.
const run = atom({ plugin: 'hstack', key: 'run' } as const, IDLE, { shape: 'run-1' })
const isPaused = atom({ plugin: 'hstack', key: 'isPaused' } as const, false)
const isDismissed = atom({ plugin: 'hstack', key: 'isDismissed' } as const, false)

type Engine = EngineInterface

/** One line of the engine's --ndjson stream. */
type EngineEvent =
  | { t: 'plan'; trigger: HstackRun['trigger']; changed: number; checks: { name: string }[]; unavailable: { name: string; why: string }[] }
  | { t: 'start'; name: string }
  | { t: 'end'; name: string; state: HstackCheck['state']; ms: number; problems?: string[]; tail?: string[]; old?: number }
  | { t: 'done'; action: 'pass' | 'block' | 'release' | 'fail' | 'idle'; ok?: boolean; attempt?: number; maxAttempts?: number; note?: string; reason?: string | null; ms?: number }

const SYMBOL: Record<HstackCheck['state'], string> = { pending: '·', running: '›', passed: '✓', failed: '✗', known: '~' }

function seconds(ms: number | undefined): string {
  if (ms === undefined) return ''
  if (ms < 9950) return `${(ms / 1000).toFixed(1)}s`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  return `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/** The one sentence that says where a finished run left things. */
function verdict(r: HstackRun): string {
  if (r.error !== undefined) return r.error
  const failed = r.checks.filter(c => c.state === 'failed')
  if (r.checks.length === 0) return r.reason !== undefined ? `Nothing to check: ${r.reason}.` : 'Nothing to check.'
  if (failed.length === 0) return `${count(r.checks.filter(c => c.state === 'passed').length, 'check')} passed`
  const what = `${count(failed.length, 'check')} failed`
  if (r.action === 'block') return `${what} — sent back to be fixed (attempt ${r.attempt ?? 1} of ${r.maxAttempts ?? 3})`
  if (r.action === 'release') return `${what} — ${r.note ?? 'left for you'}`
  return what
}

/**
 * What the status line under the prompt says; undefined clears it.
 *
 * No "hstack" in the text: the engine already labels the line with the
 * plugin's name, and the first live run read "hstack: hstack ✗ lint".
 */
function statusOf(r: HstackRun, paused: boolean): string | undefined {
  if (r.phase === 'running') {
    const done = r.checks.filter(c => c.state !== 'pending' && c.state !== 'running').length
    const active = r.checks.find(c => c.state === 'running')
    return `${done}/${r.checks.length}${active ? ` · ${active.name}` : ''}`
  }
  const failed = r.checks.filter(c => c.state === 'failed').map(c => c.name)
  // A pass says nothing: the absence of a line is the signal, and a status
  // that is always there stops being read.
  if (r.phase === 'done' && failed.length > 0) return `✗ ${failed.join(', ')}${r.action === 'block' ? ' — fixing' : ''}`
  if (r.phase === 'done' && r.error !== undefined) return 'could not run its engine'
  return paused ? 'gate paused' : undefined
}

function applyEvent(r: HstackRun, e: EngineEvent): HstackRun {
  switch (e.t) {
    case 'plan':
      return {
        phase: 'running', trigger: e.trigger, changed: e.changed, unavailable: e.unavailable,
        checks: e.checks.map(c => ({ name: c.name, state: 'pending' as const })),
      }
    case 'start':
      return { ...r, checks: r.checks.map(c => (c.name === e.name ? { ...c, state: 'running' as const } : c)) }
    case 'end': {
      const problems = e.problems !== undefined && e.problems.length > 0 ? e.problems : (e.tail ?? []).slice(-6)
      return {
        ...r,
        checks: r.checks.map(c =>
          c.name === e.name ? { name: c.name, state: e.state, ms: e.ms, ...(e.state === 'failed' ? { problems } : {}), ...(e.old !== undefined ? { old: e.old } : {}) } : c,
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
      }
    }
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
        const before = await read($, run)
        const after = await update($, run, r => applyEvent(r, event))
        hear()
        if (event.t === 'plan' && event.checks.length > 0 && !(await read($, isDismissed))) {
          // Unasked, so the engine seats it only where there is room for a
          // sidebar; on a narrow terminal the status line carries it instead.
          void $.ui.open({ id: PANE, title: TITLE })
        }
        if (after !== before) $.ui.status(statusOf(after, await read($, isPaused)))
      }
    }
  } catch {
    // The session may be ending under this loop, in which case saying so
    // fails too. Nothing is left to tell.
    try {
      await update($, run, r => ({
        ...r,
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

/** Read what the engine has on record: whether the gate is paused here. */
async function sync($: Engine): Promise<void> {
  try {
    const { exitCode, stdout } = await $.process.run(['node', engine($), 'status', '--json'], { timeoutMs: 15_000 })
    if (exitCode !== 0) return
    const status = JSON.parse(stdout) as { paused?: boolean }
    await update($, isPaused, () => status.paused === true)
    if (status.paused === true) $.ui.status('gate paused')
  } catch {
    // No Node, or not a repository: there is nothing to show yet, and the
    // first run will say why if it cannot start either.
  }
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

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'hstack',
      description: "Show this repo's checks in a pane; run, all, pause or resume",
      argumentHint: '[run|all|pause|resume]',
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
    return { text: 'Pane opened.' }
  })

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
    const { Box, Button, Text } = $.ui.resolve(e)
    const r = await read($, run)
    const paused = await read($, isPaused)

    const failed = r.checks.filter(c => c.state === 'failed')
    const known = r.checks.filter(c => c.state === 'known')
    const passed = r.checks.filter(c => c.state === 'passed')
    const finished = r.checks.length - r.checks.filter(c => c.state === 'pending' || c.state === 'running').length
    const isRunning = r.phase === 'running'
    // A finished run that passed is one line. Most runs pass, so most of the
    // time this pane should be nearly empty.
    const isCollapsed = r.phase === 'done' && failed.length === 0

    // Room for the failures' own lines once the fixed rows are counted, shared
    // between however many checks failed.
    const room = Math.max(8, e.props.scroll.bodyRows)
    const fixedRows = 4 + (isCollapsed ? 0 : r.checks.length) + known.length + r.unavailable.length
    const perFailure = failed.length > 0 ? Math.max(2, Math.floor((room - fixedRows) / failed.length)) : 0

    const row = (c: HstackCheck) => (
      <Box flexDirection="row" justifyContent="space-between">
        <Text
          color={c.state === 'passed' ? 'success' : c.state === 'failed' ? 'error' : c.state === 'known' ? 'warning' : undefined}
          dimColor={c.state === 'pending'}
          bold={c.state === 'running' || c.state === 'failed'}
          wrap="truncate-end"
        >
          {SYMBOL[c.state]} {c.name}
          {c.state === 'known' ? ' — already failing' : ''}
        </Text>
        <Text dimColor>{seconds(c.ms)}</Text>
      </Box>
    )

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>
            {isRunning ? `CHECKS ${finished}/${r.checks.length}` : r.trigger === 'manual' ? 'CHECKS · run by hand' : 'CHECKS'}
          </Text>
          <Text dimColor>{paused ? 'gate paused' : r.phase === 'done' ? seconds(r.ms) : ''}</Text>
        </Box>

        {r.phase === 'idle' && <Text dimColor>No run yet. Checks run when a turn leaves edits.</Text>}

        {isCollapsed && r.checks.length > 0 && (
          <Text color="success">✓ {verdict(r)}</Text>
        )}
        {isCollapsed && known.map(row)}
        {isCollapsed && r.checks.length === 0 && <Text dimColor>{verdict(r)}</Text>}

        {!isCollapsed && r.checks.filter(c => c.state !== 'failed').map(row)}

        {r.unavailable.map(u => (
          <Text dimColor wrap="truncate-end">
            – {u.name}: {u.why}
          </Text>
        ))}

        {failed.map(c => (
          <Box flexDirection="column">
            {row(c)}
            {(c.problems ?? []).slice(-perFailure).map(line => (
              <Text maxLines={3}>  {line}</Text>
            ))}
            {c.old !== undefined && c.old > 0 && <Text dimColor>  {count(c.old, 'older problem')} not shown</Text>}
          </Box>
        ))}

        {r.phase === 'done' && failed.length > 0 && (
          <Text color="error" bold>
            {verdict(r)}
          </Text>
        )}
        {r.phase === 'done' && r.error !== undefined && <Text color="error">{r.error}</Text>}
        {isRunning && passed.length + known.length + failed.length === 0 && <Text dimColor> </Text>}

        <Box flexDirection="row" gap={2}>
          <Button key="run" label="Re-run" hotkey="r" plain onPress={() => start($, ['verify'])} />
          <Button key="all" label="Run all" hotkey="a" plain onPress={() => start($, ['verify', '--all'])} />
          <Button
            key="pause"
            label={paused ? 'Resume gate' : 'Pause gate'}
            hotkey="p"
            plain
            onPress={() => setPaused($, !paused)}
          />
        </Box>
      </Box>
    )
  })
}
