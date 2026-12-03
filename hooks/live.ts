/**
 * Live context, the part that talks to the session: writing the mirror,
 * reading an edit back, and handing an accepted edit to the engine.
 *
 * What decides is the research harness's own code, ported in `./clm`: its
 * `ContextEnv` reconciles an edited mirror — apply, reject, or no change, and
 * the note the model reads — and its `BudgetController` says when to nudge.
 * `./context.ts` fits Claude Code's transcript to that code's shape and back.
 * What is here is when each runs, which Claude Code decides more than hstack:
 *
 *   before a model request   the mirror is written from the transcript, with
 *                            any accepted edit laid over it (the original
 *                            writes it before every command)
 *   after a tool call        the mirror is read back and reconciled; the
 *                            tool's result carries the size readout, the
 *                            note, and a nudge when one is due (the
 *                            original's `step`, then its budget check)
 *   as a turn ends           an accepted edit becomes the transcript — the one
 *                            moment a plugin may replace it
 *   when the engine compacts if it does so first, mid-turn, the edit stands
 *                            in for the summary it would have written
 *
 * In the original an applied edit is the context of the very next request.
 * Here it cannot be: Claude Code sends each request from its own transcript,
 * and a plugin's compaction is heard by its own hook only when started from
 * the end-of-turn hook. Started from a command it is refused; started from a
 * timer the engine's summarizer runs instead, over the whole conversation.
 * Found by trying. So nothing here compacts from anywhere else.
 */

import { atom, read, update } from 'claude-code'
import type { EngineInterface, SessionCompactInput, SessionCompactResult, SessionMessage } from 'claude-code'

import type { HstackContext } from '../types'

import { BudgetController } from './clm/budget'
import { renderedText, strip } from './clm/context_string'
import { resolveAllowEditGrowth } from './clm/edit_gate'
import { ContextEnv } from './clm/env'
import { approxTokens, countTokens } from './clm/tokens'
import { carry, digest, isNote, pinOf, project, short, show, unescape } from './context'
import type { Item, Pending, Row, Shown } from './context'

type Engine = EngineInterface

const OFF: HstackContext = { isOn: false, applied: 0 }

export const context = atom({ plugin: 'hstack', key: 'context' } as const, OFF, { shape: 'context-2' })

/** What a project may say about it, in `.hstack.json` under `context`. */
export type Policy = { budget?: number; reminders?: readonly number[]; gate?: 'fit' | 'shrink'; retryOnLimit?: number; finalTurn?: boolean }
/** How full the window is, by the engine's own count. */
export type Size = {
  tokens?: number
  /** What the budget defaults to: where the engine compacts by itself, or the whole window where it never does. */
  window?: number
  /** Where the engine compacts by itself, when it has said. */
  threshold?: number
}

/** The original's defaults: nudges at a quarter, a half and three quarters of the budget. */
export const NUDGE_RATIOS = [0.25, 0.5, 0.75] as const

// What the mirror was last written as, and the transcript it was written
// from. Not kept across a reload: the next request writes it again.
let shown: { doc: Shown; rows: Row[]; path: string } | undefined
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

const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')))

/**
 * The original's budget controller and context environment, set for this
 * session and with the counts they have kept so far. Made anew each time:
 * what they remember lives in the session's state, which outlasts a reload.
 */
function harness(state: HstackContext, policy: Policy, size: Size, protect: number, retries = 0): { budget: BudgetController; env: ContextEnv } {
  const budgetTokens = policy.budget ?? size.window ?? 0
  // `retries` is the original's max_num_retry_on_limit. It is given only where
  // a roll-back can really be carried out — at the engine's own compaction —
  // and is nought everywhere else, so that a check made after a tool call
  // never spends a retry it cannot act on.
  const budget = new BudgetController({ budgetTokens, nudgeRatios: policy.reminders ?? NUDGE_RATIOS, persistentNudgeRatio: 'adaptive', protectPrefix: protect, maxNumRetryOnLimit: retries })
  // The original's session ends at the limit. This one does not: the engine
  // summarizes. The two sentences that say what happens are this host's.
  budget.overflowConsequence = 'if you cross the limit Claude Code summarizes the whole conversation itself, and what you would have kept is its to choose'
  budget.persistentConsequence = 'If you cross the limit Claude Code summarizes the whole conversation itself, and what you would have kept is its to choose.'
  // The original's final turn is the last before its session ends. Here it
  // is the last before the engine summarizes — and what it is for is the
  // same: one request in which the model can still put things in order.
  budget.finalWords =
    'This is your last request before Claude Code summarizes the whole conversation itself. If there is anything in it you would keep in your own words, ' +
    'edit your context now — replace what is stale with notes that keep what you need — because once it is summarized, what is kept is not yours to choose.'
  budget.restore(state.budget)
  const path = state.path ?? ''
  // How, for a model that has one request to do it in.
  if (path !== '') budget.finalWords += ` (\`hstack ctx collapse <turns>\` with your note on stdin, for the turns you no longer need; or edit ${path}.)`
  const env = new ContextEnv({ budget, ctxDir: dirOf(path), ctxFile: path, protect, allowEditGrowth: resolveAllowEditGrowth(policy.gate ?? null, null), contextBudgetTokens: budgetTokens })
  env.overConsequence = 'or Claude Code will summarize the whole conversation itself.]'.slice(0, -1)
  env.restore(state.env)
  return { budget, env }
}

/** A line for each turn, for the card: which, whose, how big, how it begins. */
function listed(doc: Shown, rows: readonly Row[]): NonNullable<HstackContext['turns']> {
  return doc.messages.map((m, at) => {
    const item = doc.items[doc.of[at] ?? -1]
    const row = item !== undefined && 'row' in item ? rows[item.row] : undefined
    const text = unescape(strip(renderedText(m)))
    return {
      // The task is out of the mirror and has no number there.
      n: at < doc.protect ? 0 : at - doc.protect + 1,
      role: at < doc.protect ? 'task' : (m.role ?? 'user'),
      tokens: approxTokens([m]),
      says: (text.split('\n').find(line => line.trim() !== '' && line.trim() !== '[context note]') ?? '').slice(0, 96),
      // Written in a message's place: by an edit still waiting, or one that is the transcript now.
      ...((item !== undefined && !('row' in item)) || (row !== undefined && isNote(row)) ? { isNote: true as const } : {}),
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
  let items = project(state.pending as Pending | undefined, rows)
  if (items === null) {
    // The transcript under the edit is no longer the one it was made over —
    // compacted, cleared, rewound. The edit is void, and said to be.
    items = project(undefined, rows) ?? []
    await update($, context, s => ({ ...s, pending: undefined, ...(s.last !== undefined && s.last.state === 'accepted' ? { last: { ...s.last, state: 'void' as const } } : {}) }))
  }
  const doc = show(items, rows)
  const isNew = shown === undefined || shown.path !== state.path || shown.doc.text !== doc.text
  if (isNew) await $.fs.write(state.path, doc.text)
  shown = { doc, rows, path: state.path }
  const tokens = countTokens(doc.messages)[0]
  // What `hstack ctx status` prints: the original's reply to `context_status`.
  const { env } = harness(state, policy, size, doc.protect)
  const status = env.statusLine(doc.messages, size.tokens ?? 0)
  if (status !== state.status) {
    try {
      await $.fs.write(`${dirOf(state.path)}/STATUS.txt`, `${status}\n`)
    } catch {
      /* the mirror is what matters */
    }
  }
  // The card lists the conversation to be scrolled through: the task, and
  // the newest turns up to what one drawing can hold.
  const turns = listed(doc, rows)
  await update($, context, s => ({ ...s, tokens, status, turns: [...turns.filter(t => t.n === 0), ...turns.filter(t => t.n !== 0).slice(-LISTED)], count: turns.length - doc.protect, ...(isNew ? { rev: (s.rev ?? 0) + 1 } : {}) }))
}

/** What came of reading the mirror back: nothing, or the original's note and where the edit stands. */
type Taken = { note: string; state: 'accepted' | 'rejected' | 'unchanged'; before: number; after: number; also: string[] }

/**
 * Read the mirror back and reconcile it, as the original's `step` does once
 * its command has run. `command` is what ran — the original looks in it for
 * the mirror's name, to tell an edit that changed nothing from no edit at all.
 */
async function taken($: Engine, by: 'claude' | 'you', command: string, returnCode: number, policy: Policy, size: Size): Promise<Taken | null> {
  const state = await read($, context)
  if (!state.isOn || state.path === undefined || shown === undefined || shown.path !== state.path) return null
  let readBack: string | null
  try {
    readBack = await $.fs.read(state.path)
  } catch {
    readBack = null
  }
  const was = shown
  const { budget, env } = harness(state, policy, size, was.doc.protect)
  // What an edit must fit: the limit, less what is in the window that is not
  // the conversation — the system prompt, the tools — which the original's
  // count holds and this one cannot see.
  const outside = size.tokens !== undefined ? Math.max(0, size.tokens - countTokens(was.doc.messages)[0]) : 0
  const limit = budget.strictTarget ? Math.max(0, budget.strictTarget - outside) : 0
  const r = env.reconcile({ command, messages: was.doc.messages, rendered: was.doc.text, readBack, returnCode, limit })
  // An applied edit is noted by the budget too: a compaction that really happened.
  await update($, context, s => ({ ...s, env: env.state(), budget: budget.state() }))
  if (r.note === '') return null
  const note = r.note.replace(/^\n/, '')
  const at = await $.clock.now()
  const { before, after } = r.editRec
  if (!r.ctxChanged || readBack === null) {
    const isRefused = note.includes('edit REJECTED')
    if (isRefused) {
      // Not applied: the file is put back as it was (the original writes it anew before its next command).
      await $.fs.write(state.path, was.doc.text)
      await update($, context, s => ({ ...s, last: { at, by, state: 'rejected' as const, before, after, kept: 0, edited: 0, removed: 0, added: 0, why: /\. (A compaction must SHRINK context|An edit must FIT the \d+-token limit):/.exec(note)?.[1] ?? 'it grew the context' } }))
    }
    return { note, state: isRefused ? 'rejected' : 'unchanged', before, after, also: [] }
  }
  // Applied, by the original's rules. Carried back to this transcript: what
  // was left alone stays the engine's own message, the rest is text.
  const made = carry(readBack, was.doc, was.rows, pinOf(was.doc.items, was.rows))
  const also = [
    'it becomes your context when this turn ends, or sooner if the window fills',
    ...(made.isPinned ? ['the request in hand is pinned and was put back'] : []),
    ...(made.flattened > 0 ? [`${made.flattened} tool ${made.flattened === 1 ? 'message lost its other half and is' : 'messages lost their other halves and are'} now text`] : []),
  ]
  if (JSON.stringify(made.items) !== JSON.stringify(was.doc.items)) {
    await update($, context, s => ({
      ...s,
      pending: { items: made.items, count: was.rows.length, digest: digest(was.rows, was.rows.length) },
      last: { at, by, state: 'accepted' as const, before, after, kept: made.kept, edited: made.edited, removed: made.removed, added: made.added },
    }))
  }
  // The file as it now stands, in the form it is always written in.
  await write($, policy, size.tokens !== undefined ? { ...size, tokens: Math.max(0, size.tokens - before + after) } : size)
  // Said on screen as it happens, whatever the pane is showing: the context
  // changing is the thing to see.
  tell($, `${by === 'you' ? 'You' : 'Claude'} edited the context: ~${short(before)} → ~${short(after)} tokens`)
  return { note, state: 'accepted', before, after, also }
}

/** A line on screen for the person, where the surface has somewhere to put one. */
function tell($: Engine, text: string): void {
  try {
    $.ui.toast(text)
  } catch {
    /* nowhere to say it: the card still does */
  }
}

const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
  const next = queue.then(work, work)
  queue = next.catch(() => undefined)
  return next
}

/** Before a model request: take an edit made by hand since the last, then write the mirror. */
export async function mirror($: Engine, policy: Policy, size: Size): Promise<void> {
  await inTurn(async () => {
    await taken($, 'you', 'ls', 0, policy, size)
    await write($, policy, size)
  })
}

/**
 * After a tool call: what the model reads after its result. In the
 * original's order — the size readout, then the note on an edit — and after
 * them the nudge its budget check would have added before the next request.
 */
export async function after($: Engine, call: { command: string; returnCode: number }, policy: Policy, size: Size): Promise<string[]> {
  return inTurn(async () => {
    const state = await read($, context)
    if (!state.isOn || state.path === undefined || shown === undefined) return []
    const said: string[] = []
    const came = await taken($, 'claude', call.command, call.returnCode, policy, size)
    const now = await read($, context)
    const { budget, env } = harness(now, policy, size, shown.doc.protect)
    if (budget.enabled) {
      // The size is the engine's own count of the window, where it gives one.
      const whole = size.tokens !== undefined ? Math.max(0, size.tokens - (came?.state === 'accepted' ? came.before - came.after : 0)) : budget.count(shown.doc.messages)
      said.push(env.readout(whole).replace(/^\n/, ''))
      if (came !== null) said.push(came.also.length > 0 ? `${came.note}\n[hstack: ${came.also.join('; ')}.]` : came.note)
      const decision = budget.evaluate(shown.doc.messages, whole)
      // Over the limit the original grants one final turn and ends the
      // session. Nothing ends here: the model is urged, as it is just below.
      const nudge = decision.action === 'final_turn' || decision.action === 'stop' ? budget.persistentNudgeMessage(whole, 1) : typeof decision.messages[0]?.content === 'string' ? (decision.messages[0].content as string) : null
      if (nudge !== null) said.push(nudge)
      // The final turn and the retries are the limit's to spend and to
      // restore, not this check's: what it leaves behind is the tiers it has
      // spoken of. Its reading of the window is the last request's — too low
      // by whatever the tools have just answered — and a live run in which it
      // was allowed to restore the final turn granted two of them.
      const kept = budget.state()
      await update($, context, s => ({
        ...s,
        budget: { ...kept, isFinalized: s.budget?.isFinalized === true, nRetryOnLimit: s.budget?.nRetryOnLimit ?? 0, nTurnsRolledBack: s.budget?.nTurnsRolledBack ?? 0, consecRollbacks: kept.consecRollbacks },
      }))
    } else if (came !== null) said.push(came.also.length > 0 ? `${came.note}\n[hstack: ${came.also.join('; ')}.]` : came.note)
    return said
  })
}

/** The person saved the mirror in the pane's editor: their edit, reconciled as Claude's are. */
export async function byHand($: Engine, policy: Policy, size: Size): Promise<{ state: 'accepted' | 'rejected' | 'unchanged'; before: number; after: number; why?: string } | null> {
  return inTurn(async () => {
    const came = await taken($, 'you', 'edited LIVE_CTX_MAIN.txt by hand', 0, policy, size)
    if (came === null) return null
    const why = (await read($, context)).last?.why
    return { state: came.state, before: came.before, after: came.after, ...(came.state === 'rejected' && why !== undefined ? { why } : {}) }
  })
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
    await taken($, 'you', 'ls', 0, policy, size)
    await write($, policy, size)
  })
}

const sizeOf = (items: readonly Item[], rows: readonly Row[]): number => countTokens(show(items, rows).messages)[0]

/**
 * The engine is about to compact. Where an accepted edit is waiting, the
 * edit is the compaction: the messages it kept, as the engine holds them,
 * and the text written in place of the rest.
 *
 * It stands in only where that is what was meant: this plugin's own
 * hand-over, or the engine's threshold reached mid-turn with an edit that
 * makes room. A `/compact` the person typed asks for the engine's summary and
 * gets it; so does anything in a subagent.
 */
export async function answer($: Engine, e: SessionCompactInput, next: (e: SessionCompactInput) => Promise<SessionCompactResult>, policy: Policy = {}, size: Size = {}): Promise<SessionCompactResult> {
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
  const items = project(state.pending as Pending | undefined, rows)
  const before = sizeOf(project(undefined, rows) ?? [], rows)
  const isRoom = items !== null && state.pending !== undefined && sizeOf(items, rows) <= 0.8 * before
  if (items === null || state.pending === undefined || (!mine && !isRoom)) {
    // Nothing of the reader's to put in the summary's place. Its own
    // hand-over is called off…
    if (mine) return { skip: 'the conversation changed since the edit was made' }
    // …and at the engine's threshold, where the project asks for it, the
    // original's answer to a full context: roll the newest turns back and
    // demand a compaction, while retries remain.
    if ((policy.retryOnLimit ?? 0) > 0 || policy.finalTurn === true) {
      const answered = await atLimit($, state, held, rows, items ?? project(undefined, rows) ?? [], policy, size)
      if (answered !== null) return answered
    }
    // Otherwise the engine's compaction goes ahead as it would — and the
    // conversation it leaves is under the limit, where the final turn is
    // there to be granted again.
    const done = await next(e)
    shown = undefined
    if (done.messages !== undefined) await update($, context, s => (s.budget !== undefined && s.budget.isFinalized ? { ...s, budget: { ...s.budget, isFinalized: false } } : s))
    return done
  }
  const tokens = sizeOf(items, rows)
  const messages = items.map(item => {
    const own = 'row' in item ? held[item.row] : undefined
    return own ?? { role: 'row' in item ? ('user' as const) : item.role, text: 'row' in item ? '' : item.text, toolUses: [] }
  })
  shown = undefined
  await update($, context, s => ({
    ...s,
    pending: undefined,
    applied: s.applied + 1,
    ...(s.last !== undefined ? { last: { ...s.last, state: 'applied' as const, via: mine ? ('turn' as const) : ('window' as const), isCostDue: true as const } } : {}),
    // Back under the limit by its own edit: the final turn is there to be granted again.
    ...(s.budget !== undefined ? { budget: { ...s.budget, isFinalized: false } } : {}),
  }))
  if (!mine) tell($, "The window is full: Claude's own edit of its context stands in for the engine's summary")
  return { messages, tokensBefore: before, tokensAfter: tokens }
}

/** How many turns the card is given. All of them, short of a conversation no one scrolls: the card draws only the ones near what is on screen. */
export const LISTED = 5000

/**
 * A response came back: what it read from the prompt cache and what it had
 * to read anew. Kept for the card — and, where it is the first response
 * since an edit became the conversation, kept with that edit as its cost.
 */
export async function metered($: Engine, usage: { cache_read_input_tokens?: number; cache_creation_input_tokens?: number; input_tokens?: number } | null): Promise<void> {
  if (usage === null) return
  const read_ = usage.cache_read_input_tokens ?? 0
  const written = (usage.cache_creation_input_tokens ?? 0) + (usage.input_tokens ?? 0)
  if (read_ === 0 && written === 0) return
  const at = await $.clock.now()
  await update($, context, s => {
    if (!s.isOn) return s
    const due = s.last !== undefined && s.last.isCostDue === true
    const { isCostDue: _isCostDue, ...last } = s.last ?? ({} as NonNullable<HstackContext['last']>)
    return { ...s, cache: { read: read_, written, at }, ...(s.last !== undefined ? { last: due ? { ...last, cost: { read: read_, written } } : s.last } : {}) }
  })
}

const LEDGER = /^\[context note\]\n\[SYSTEM NOTICE — CONTEXT LIMIT HIT/

/**
 * The window is full mid-turn and no edit of the reader's makes room. The
 * original's controller decides what then, as it does in its own harness:
 *
 *   rollback    while retries remain — the newest turns are rolled back off
 *               the context until there is room to compact in, and a
 *               compaction is demanded, with a ledger of the commands whose
 *               output overflowed so that they are not simply run again;
 *   final_turn  with none left — one more request, with a notice;
 *   stop        after that — the original ends its session there. This host
 *               has no such end: the engine summarizes, which is null here.
 *
 * Each is carried out where this host allows it, as the answer to the
 * engine's own compaction, and only where the project has asked for it.
 */
async function atLimit($: Engine, state: HstackContext, held: readonly SessionMessage[], rows: Row[], items: Item[], policy: Policy, size: Size): Promise<SessionCompactResult | null> {
  const doc = show(items, rows)
  const { budget } = harness(state, policy, size, doc.protect, policy.retryOnLimit ?? 0)
  if (!budget.enabled) return null
  const local = countTokens(doc.messages)[0]
  // At its own threshold the engine is at least that full, whatever was last
  // read: a reading taken before several tools answered at once is too low,
  // and a roll-back measured by it would find room that is not there.
  const whole = Math.max(size.tokens ?? 0, size.threshold ?? 0, budget.strictTarget + 1)
  // What fills the window besides the conversation: the system prompt, the tools.
  const outside = Math.max(0, whole - local)
  const decision = budget.evaluate(doc.messages, whole)
  if (decision.action === 'final_turn' && policy.finalTurn === true) {
    // No retry left, and the final turn not yet taken. The original appends
    // its notice and lets the model act once more, over its budget; it can
    // rescue itself by getting back under on that turn. Here that is the
    // engine's compaction answered with nothing removed and the notice
    // added: the engine sends one more request, and at the next it is asked
    // again — where an edit made in between stands in, and otherwise it
    // summarizes. Tried, to be sure the engine does not simply ask again at once.
    const said = typeof decision.messages[0]?.content === 'string' ? (decision.messages[0].content as string) : budget.finalMessage(whole)
    // One request is all there is to act in, and naming turns takes knowing
    // their numbers: the notice carries the list that `hstack ctx list`
    // would print. Found live — given only the notice, Claude spent the
    // request asking for the list.
    const editable = doc.messages.slice(doc.protect)
    const wide = String(editable.length).length
    const lines = editable.map((m, k) => {
      const first = (unescape(strip(renderedText(m))).split('\n').find(line => line.trim() !== '') ?? '').trim()
      return `${String(k + 1).padStart(wide)}  ${(m.role ?? 'user').padEnd(9)} ~${String(approxTokens([m])).padStart(6)} tokens  ${first.length > 80 ? `${first.slice(0, 79)}…` : first}`
    })
    const SHOWN = 40
    const notice = `${said}\nYour turns now${lines.length > SHOWN ? ` (the last ${SHOWN} of ${lines.length})` : ''}:\n${lines.slice(-SHOWN).join('\n')}`
    shown = undefined
    const at = await $.clock.now()
    await update($, context, s => ({ ...s, budget: budget.state(), limit: { at, dropped: 0, retry: budget.nRetryOnLimit, of: policy.retryOnLimit ?? 0, isFinal: true as const } }))
    tell($, 'The window is full: Claude has one last request to put its context in order before the engine summarizes')
    return { messages: [...held, { role: 'user' as const, text: `[context note]\n${notice}`, toolUses: [] }], tokensBefore: local, tokensAfter: local }
  }
  if (decision.action !== 'rollback') return null
  const kept = [...doc.messages]
  const [dropped] = budget.rollbackToMargin(kept, doc.protect, budget.rollbackMargin() + outside)
  // The original's model makes one call a turn, so a result and its call
  // are one pair and go together. Claude makes several calls in one message:
  // if any of their results has gone, the message and all its results go —
  // found live, where three of four results were kept and the engine made up
  // the fourth as a tool error.
  const rowAt = (m: number): Row | undefined => {
    const item = doc.items[doc.of[m] ?? -1]
    return item !== undefined && 'row' in item ? rows[item.row] : undefined
  }
  for (let a = kept.length - 1; a >= doc.protect; a -= 1) {
    const calls = rowAt(a)?.toolUses ?? []
    if (calls.length === 0) continue
    const answered = new Set<string>()
    for (let m = a + 1; m < kept.length; m += 1) for (const r of rowAt(m)?.toolResults ?? []) answered.add(r.tool_use_id)
    if (!calls.every(use => answered.has(use.tool_use_id))) {
      while (kept.length > a) {
        const gone = kept.pop()
        if (gone !== undefined) dropped.unshift(gone)
        budget.nTurnsRolledBack += 1
      }
    }
    // Only the newest exchange can have been cut through.
    break
  }
  // A transcript the engine is to carry on from must end on something to
  // answer: an assistant's closing words with nothing after them go too.
  for (let last = kept.at(-1); kept.length > doc.protect && last !== undefined && last.role === 'assistant'; last = kept.at(-1)) {
    dropped.unshift(kept.pop() ?? last)
    budget.nTurnsRolledBack += 1
  }
  if (dropped.length === 0) return null
  // The ledger: the commands whose turns were discarded, the last five of them.
  const commands = [...(state.rolledBack ?? [])]
  for (const m of dropped) {
    for (const tc of m.tool_calls ?? []) {
      let command = ''
      try {
        command = String((JSON.parse(String(tc?.function?.arguments)) as { command?: unknown }).command ?? '')
      } catch {
        /* arguments that do not parse are not worth failing on */
      }
      command = command.split(/\s+/).filter(Boolean).join(' ').slice(0, 70)
      if (command !== '' && !commands.includes(command)) commands.push(command)
    }
  }
  commands.splice(0, Math.max(0, commands.length - 5))
  const notice = budget.rollbackMessage(dropped.length, budget.count(kept) + outside, commands)
  // What stays: the items the kept messages showed, and what lives beside them.
  const staying = new Set<number>()
  kept.forEach((_, m) => {
    staying.add(doc.of[m] ?? -1)
    for (const c of doc.carried[m] ?? []) staying.add(c)
  })
  const lastProtected = Math.max(-1, ...doc.of.slice(0, doc.protect), ...doc.carried.slice(0, doc.protect).flat())
  const messages: SessionMessage[] = []
  let isPlaced = false
  // The notice is pinned just after the task, as the original pins it after its
  // protected prefix; an earlier one is replaced, not kept beside it.
  const place = () => {
    if (!isPlaced) messages.push({ role: 'user', text: `[context note]\n${notice}`, toolUses: [] })
    isPlaced = true
  }
  doc.items.forEach((item, at) => {
    if (at > lastProtected) place()
    if (!staying.has(at)) return
    const own = 'row' in item ? held[item.row] : undefined
    const text = own !== undefined ? own.text : 'row' in item ? '' : item.text
    if (LEDGER.test(text)) return
    messages.push(own ?? { role: 'row' in item ? ('user' as const) : item.role, text, toolUses: [] })
  })
  place()
  shown = undefined
  const at = await $.clock.now()
  const hadEdit = state.pending !== undefined
  await update($, context, s => ({
    ...s,
    budget: budget.state(),
    rolledBack: commands,
    limit: { at, dropped: dropped.length, retry: budget.nRetryOnLimit, of: policy.retryOnLimit ?? 0 },
    // An edit that was waiting, too small to make room by itself, went in with it.
    pending: undefined,
    ...(hadEdit ? { applied: s.applied + 1, ...(s.last !== undefined ? { last: { ...s.last, state: 'applied' as const, via: 'window' as const } } : {}) } : {}),
  }))
  tell($, `The window filled with no edit of Claude's to make room: its ${dropped.length} newest ${dropped.length === 1 ? 'turn was' : 'turns were'} rolled back`)
  return { messages, tokensBefore: local, tokensAfter: countTokens(kept)[0] }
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
  await update($, context, () => ({ isOn: true, path, applied: 0 }))
  await mirror($, policy, size)
  return path
}
