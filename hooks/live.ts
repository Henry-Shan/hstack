/**
 * Live context, the part that talks to the session: writing the mirror,
 * reading an edit back, and handing an accepted edit to the engine.
 *
 * The rules are in context.ts and are tested there. What is here is when
 * each runs, which Claude Code decides more than hstack does:
 *
 *   before a model request   the mirror is written from the transcript, with
 *                            any accepted edit laid over it
 *   after a tool call        the mirror is read; if it changed, the edit is
 *                            checked, and the tool's result says what came of it
 *   as a turn ends           an accepted edit becomes the transcript — the one
 *                            moment a plugin may replace it
 *   when the engine compacts if it does so first, mid-turn, the edit stands
 *                            in for the summary it would have written
 *
 * A plugin's own compaction is heard by its own hook only when started from
 * the end-of-turn hook. Started from a timer, the engine's summarizer runs
 * instead, over the whole conversation: found by trying it. So nothing here
 * compacts from anywhere else.
 */

import { atom, read, update } from 'claude-code'
import type { EngineInterface, SessionCompactInput, SessionCompactResult, SessionMessage } from 'claude-code'

import type { HstackContext } from '../types'

import { apply, crossed, DEFAULT_FRACTIONS, DEFAULT_RESERVE, digest, estimate, gate, pinOf, project, receipt, reminder, render, tiers, trailer } from './context'
import type { Doc, Gate, Item, Row } from './context'

type Engine = EngineInterface

const OFF: HstackContext = { isOn: false, applied: 0, fired: [] }

export const context = atom({ plugin: 'hstack', key: 'context' } as const, OFF, { shape: 'context-1' })

/** What a project may say about it, in `.hstack.json` under `context`. */
export type Policy = { budget?: number; reminders?: readonly number[]; gate?: Gate }
/** How full the window is, by the engine's own count. */
export type Size = { tokens?: number; window?: number }

// What the mirror was last written as, and the transcript it was written
// from. Not kept across a reload: the next request writes it again.
let shown: { doc: Doc; rows: Row[]; path: string } | undefined
// One reader of the file at a time: tool calls of one reply end together.
let queue: Promise<unknown> = Promise.resolve()
// True only while the end-of-turn hook is handing an edit over.
let isHandingOver = false

const toRow = (m: SessionMessage): Row => ({
  role: m.role,
  text: m.text,
  toolUses: m.toolUses.map(u => ({ tool_use_id: u.tool_use_id, tool: u.tool, input: u.input })),
  ...(m.toolResults !== undefined ? { toolResults: m.toolResults.map(r => ({ tool_use_id: r.tool_use_id, text: r.text, isError: r.isError })) } : {}),
})

/** The transcript as the model will next be sent it: what stands since the last compaction. */
async function rowsNow($: Engine): Promise<Row[] | null> {
  const got = await $.session.messages({ id: await $.session.id() })
  return Array.isArray(got) ? got.map(toRow) : null
}

const budgetOf = (policy: Policy, size: Size): number | undefined => policy.budget ?? size.window

/** A line for each block, for the card: which turn, whose, how big, how it begins. */
function listed(doc: Doc, rows: readonly Row[]): NonNullable<HstackContext['turns']> {
  return doc.blocks.map(b => {
    const item = doc.items[b.item]
    return {
      n: b.n,
      role: b.role,
      tokens: Math.ceil(b.body.length / 4),
      says: (b.body.split('\n').find(line => line.trim() !== '') ?? '').slice(0, 120),
      // Written in a message's place: by an edit still waiting, or one that is the transcript now.
      ...((item !== undefined && !('row' in item)) || !['user', 'assistant', 'tool'].includes(b.role) ? { isNote: true as const } : {}),
    }
  })
}

/** Write the mirror: the transcript, with any accepted edit laid over it. */
async function write($: Engine, policy: Policy, size: Size): Promise<void> {
  const rows = await rowsNow($)
  if (rows === null) return
  // Read after the transcript, not before: an edit handed over while the
  // transcript was being fetched is no longer waiting, and must not be
  // taken for one whose transcript changed under it.
  const state = await read($, context)
  if (!state.isOn || state.path === undefined) return
  let items = project(state.pending as { items: Item[]; count: number; digest: string } | undefined, rows)
  if (items === null) {
    // The transcript under the edit is no longer the one it was made over —
    // compacted, cleared, rewound. The edit is void, and said to be.
    items = project(undefined, rows) ?? []
    await update($, context, s => ({ ...s, pending: undefined, ...(s.last !== undefined && s.last.state === 'accepted' ? { last: { ...s.last, state: 'void' as const } } : {}) }))
  }
  const tokens = estimate(items, rows)
  const budget = budgetOf(policy, size)
  const doc = render(items, rows, { tokens: size.tokens ?? tokens, ...(budget !== undefined ? { budget } : {}) })
  if (shown === undefined || shown.path !== state.path || shown.doc.text !== doc.text) await $.fs.write(state.path, doc.text)
  shown = { doc, rows, path: state.path }
  // The card shows the newest turns; a long conversation is not drawn whole.
  const turns = listed(doc, rows)
  await update($, context, s => ({ ...s, tokens, turns: turns.slice(-60), count: turns.length }))
}

/**
 * Read the mirror; if it is not what was written, take the edit.
 *
 * Returns what to tell whoever made it, or null where there is nothing to
 * say. `touched`: the command just run was aimed at the file, so that an
 * edit which changed nothing is worth a word.
 */
async function taken($: Engine, by: 'claude' | 'you', touched: boolean, policy: Policy, size: Size): Promise<string | null> {
  const state = await read($, context)
  if (!state.isOn || state.path === undefined || shown === undefined || shown.path !== state.path) return null
  let text: string
  try {
    text = await $.fs.read(state.path)
  } catch {
    return null
  }
  const was = shown
  const before = estimate(was.doc.items, was.rows)
  if (text.trim() === was.doc.text.trim()) return touched ? receipt({ state: 'unchanged', tokens: size.tokens ?? before }) : null
  const made = apply(text, was.doc, was.rows, pinOf(was.doc.items, was.rows))
  if (JSON.stringify(made.items) === JSON.stringify(was.doc.items)) {
    // Spacing, or a header retyped: nothing of the context changed. The file
    // is put back in the form it is always written in.
    await $.fs.write(state.path, was.doc.text)
    return touched ? receipt({ state: 'unchanged', tokens: size.tokens ?? before }) : null
  }
  const after = estimate(made.items, was.rows)
  // The engine's own count of the whole window, moved by what the edit moves.
  const whole = size.tokens ?? before
  const budget = budgetOf(policy, size)
  const verdict = gate(policy.gate ?? 'fit', { before: whole, after: Math.max(0, whole - before + after), limit: budget !== undefined ? budget - DEFAULT_RESERVE : 0 })
  const counts = { kept: made.kept, edited: made.edited, removed: made.removed, added: made.added }
  const at = await $.clock.now()
  if (!verdict.isAllowed) {
    await $.fs.write(state.path, was.doc.text)
    await update($, context, s => ({ ...s, last: { at, by, state: 'rejected' as const, before, after, ...counts, why: verdict.why } }))
    return receipt({ state: 'rejected', before, after, why: verdict.why })
  }
  await update($, context, s => ({
    ...s,
    pending: { items: made.items, count: was.rows.length, digest: digest(was.rows, was.rows.length) },
    last: { at, by, state: 'accepted' as const, before, after, ...counts },
  }))
  // The file as it now stands, in the form it is always written in: ids and
  // numbers that match what the next edit will be made against.
  await write($, policy, { ...size, ...(size.tokens !== undefined ? { tokens: Math.max(0, whole - before + after) } : {}) })
  return receipt({ state: 'accepted', before, after, turns: shown.doc.blocks.length, isPinned: made.isPinned, flattened: made.flattened })
}

const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
  const next = queue.then(work, work)
  queue = next.catch(() => undefined)
  return next
}

/** Before a model request: take an edit made by hand since the last, then write the mirror. */
export async function mirror($: Engine, policy: Policy, size: Size): Promise<void> {
  await inTurn(async () => {
    await taken($, 'you', false, policy, size)
    await write($, policy, size)
  })
}

/**
 * After a tool call: what the model should read after its result — what
 * came of an edit, a reminder that a tier was crossed, how full the context
 * is. Empty when there is nothing to say.
 */
export async function after($: Engine, touched: boolean, policy: Policy, size: Size): Promise<string[]> {
  return inTurn(async () => {
    const state = await read($, context)
    if (!state.isOn || state.path === undefined) return []
    const said: string[] = []
    const came = await taken($, 'claude', touched, policy, size)
    if (came !== null) said.push(came)
    const budget = budgetOf(policy, size)
    if (budget !== undefined && size.tokens !== undefined) {
      const all = tiers(budget, policy.reminders ?? DEFAULT_FRACTIONS)
      const now = crossed(size.tokens, all, state.fired)
      if (now.fired.join() !== state.fired.join()) await update($, context, s => ({ ...s, fired: now.fired }))
      if (now.tier !== undefined) said.push(reminder(now.tier, { tokens: size.tokens, budget }, state.path))
      // The size after each result, once it is worth watching.
      else if (all[0] !== undefined && size.tokens >= all[0].tokens) said.push(trailer({ tokens: size.tokens, budget }))
    }
    return said
  })
}

/** The person saved the mirror in the pane's editor: their edit, taken like any other. */
export async function byHand($: Engine, policy: Policy, size: Size): Promise<string | null> {
  return inTurn(() => taken($, 'you', true, policy, size))
}

/**
 * As a turn ends: hand an accepted edit to the engine, as a compaction this
 * plugin starts and then answers itself (see `answer`).
 */
export async function handOver($: Engine, policy: Policy, size: Size): Promise<void> {
  // In line with every other reader and writer of the mirror: a request the
  // engine makes for itself as a turn ends — a suggestion for the next
  // prompt — would otherwise write the mirror while the transcript is being
  // replaced, and take the edit for one whose transcript changed under it.
  await inTurn(async () => {
    const state = await read($, context)
    if (!state.isOn) return
    if (state.pending !== undefined) {
      isHandingOver = true
      try {
        await $.session.compact()
      } catch {
        // Refused — a turn still running, a host that will not: the edit waits.
      } finally {
        isHandingOver = false
      }
    }
    // Written again whether or not anything was handed over: the turn's last
    // reply is in the transcript now, and the card should show it.
    await taken($, 'you', false, policy, size)
    await write($, policy, size)
  })
}

/**
 * The engine is about to compact. Where an accepted edit is waiting, the
 * edit is the compaction: the messages it kept, as the engine holds them,
 * and the notes written in place of the rest.
 *
 * It stands in only where that is what was meant: this plugin's own
 * hand-over, or the engine's threshold reached mid-turn with an edit that
 * makes room. A `/compact` the person typed asks for the engine's summary and
 * gets it; so does anything in a subagent.
 */
export async function answer($: Engine, e: SessionCompactInput, next: (e: SessionCompactInput) => Promise<SessionCompactResult>): Promise<SessionCompactResult> {
  const state = await read($, context)
  // This plugin's own hand-over: the engine names the trigger `plugin`; a
  // host that names none is still answering the call made a moment ago.
  const mine = isHandingOver && (e.trigger === 'plugin' || e.trigger === undefined)
  if (e.agentId !== undefined || !state.isOn || (!mine && e.trigger !== 'auto')) {
    const done = await next(e)
    // Whatever the engine made of it, the mirror is written anew from that.
    if (e.agentId === undefined && e.trigger !== 'precompute') shown = undefined
    return done
  }
  // The transcript being compacted is the engine's to give; where a host
  // gives none, it is read — the same messages, with the same handles.
  let held: readonly SessionMessage[] = Array.isArray(e.messages) ? e.messages : []
  if (!Array.isArray(e.messages)) {
    const got = await $.session.messages({ id: await $.session.id() })
    held = Array.isArray(got) ? got : []
  }
  const rows = held.map(toRow)
  const items = project(state.pending as { items: Item[]; count: number; digest: string } | undefined, rows)
  const isRoom = items !== null && state.pending !== undefined && estimate(items, rows) <= 0.8 * estimate(project(undefined, rows) ?? [], rows)
  if (items === null || state.pending === undefined || (!mine && !isRoom)) {
    // Nothing of the reader's to put in the summary's place. Its own
    // hand-over is called off; the engine's compaction goes ahead as it would.
    if (mine) return { skip: 'the conversation changed since the edit was made' }
    const done = await next(e)
    shown = undefined
    return done
  }
  const before = estimate(project(undefined, rows) ?? [], rows)
  const tokens = estimate(items, rows)
  const messages = items.map(item => {
    const own = 'row' in item ? held[item.row] : undefined
    return own ?? { role: 'row' in item ? ('user' as const) : item.role, text: 'row' in item ? '' : item.text, toolUses: [] }
  })
  shown = undefined
  await update($, context, s => ({ ...s, pending: undefined, applied: s.applied + 1, ...(s.last !== undefined ? { last: { ...s.last, state: 'applied' as const } } : {}) }))
  return { messages, tokensBefore: before, tokensAfter: tokens }
}

/**
 * Switch it on: make the mirror, private to the person, and write it. Or
 * off: remove it, and let go of an edit that was waiting.
 */
export async function switchLive($: Engine, on: boolean, engine: string, policy: Policy, size: Size): Promise<string | null> {
  const session = await $.session.id()
  shown = undefined
  if (!on) {
    await update($, context, () => OFF)
    try {
      await $.process.run(['node', engine, 'live', '--session', session, '--off'], { timeoutMs: 15_000 })
    } catch {
      /* nothing to remove */
    }
    return null
  }
  let path = ''
  try {
    const made = await $.process.run(['node', engine, 'live', '--session', session], { timeoutMs: 15_000 })
    if (made.exitCode === 0) path = made.stdout.trim().split('\n').at(-1) ?? ''
  } catch {
    /* no Node, no mirror */
  }
  if (path === '') return null
  await update($, context, () => ({ isOn: true, path, applied: 0, fired: [] }))
  await mirror($, policy, size)
  return path
}
