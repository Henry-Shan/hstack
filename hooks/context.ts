/**
 * Live context, fitted to Claude Code.
 *
 * The method and its code are the research harness's: `./clm` is a port of
 * the context management of facebookresearch/context-language-models — the
 * context rendered as an editable string, an edited string read back into a
 * legal message list, the fit-or-shrink gate, the budget and its nudges. That
 * directory is under its own licence (CC BY-NC 4.0). This file is hstack's,
 * and is what a different host makes necessary:
 *
 *   - Claude Code's transcript is not a list of role-and-text messages. A
 *     message may carry tool calls, a tool's results, thinking. So the
 *     transcript is first put in the shape the original works on, and an
 *     edit is afterwards carried back.
 *   - The original rebuilds the whole history as plain text on any edit: "the
 *     price of editing the raw string however you like". Here a turn left
 *     exactly as it was rendered stays the engine's own message, whole — as
 *     pi-clm, the Pi port by the paper's group, does — and only what was
 *     touched is lowered to text. A tool call then survives only with its
 *     result, and a result only with its call.
 *   - A person is in this conversation. Text Claude writes into its context
 *     is marked as a note, so it is never taken for the person's words; the
 *     request being worked on cannot be dropped; and a header inside a
 *     tool's output is held back, so that a tool which prints the mirror
 *     cannot add turns to it.
 *
 * Nothing here touches the engine: text in, data out.
 */

import { parseSections, renderEditable, renderedText, strip } from './clm/context_string'
import type { Message } from './clm/context_string'

/** A message of the transcript, as much of it as the mirror shows. */
export type Row = {
  role: 'user' | 'assistant'
  text: string
  toolUses: readonly { tool_use_id: string; tool: string; input: unknown }[]
  toolResults?: readonly { tool_use_id: string; text: string; isError?: boolean }[]
}

/**
 * One thing in the context as it will next be read: a message the engine
 * holds, by its place in the transcript, or text written in a message's place.
 */
export type Item = { row: number } | { role: 'user' | 'assistant'; text: string }

/** The context in the original's shape, and where each message of it came from. */
export type Shown = {
  /** What is written to the mirror: the original's `render_editable`. */
  text: string
  /** The context as the original holds it: role and text, calls beside the text. */
  messages: Message[]
  /** How many leading messages are protected: the task, hidden from the mirror and never lost. */
  protect: number
  items: Item[]
  /** For each message, the item it shows… */
  of: number[]
  /** …and items with nothing to show that live or die with it: an assistant's thinking. */
  carried: number[][]
}

const NOTE = /^\[context note\]\n/
/** A line that would read as a header if it stood in a turn's text. */
const HEADERLIKE = /^(\\*)(\[\[CTX_TURN[ \]\s])/gm

/**
 * A turn's text with a header-like line in it — a tool that printed the
 * mirror — would add turns when the file is read back. Such a line is written
 * with a backslash before it, and read back without.
 */
export const escape = (body: string): string => body.replace(HEADERLIKE, (_, slashes: string, start: string) => `\\${slashes}${start}`)
export const unescape = (body: string): string => body.replace(HEADERLIKE, (_, slashes: string, start: string) => (slashes.length > 0 ? `${slashes.slice(1)}${start}` : start))

/** Does a message say nothing — thinking, mostly, which the transcript keeps as a message of its own? */
export const isEmpty = (row: Row): boolean => row.text.trim() === '' && row.toolUses.length === 0 && (row.toolResults?.length ?? 0) === 0

/** Is this message of the transcript a note — text written into the context by an edit, since made part of it? */
export const isNote = (row: Row): boolean => row.role === 'user' && (row.toolResults?.length ?? 0) === 0 && NOTE.test(row.text)

/** Text written in the context's place by an edit, marked so that it is not taken for the person's. */
export const note = (text: string): string => (NOTE.test(text) ? text : `[context note]\n${text}`)

/** A message of the transcript, in the shape the original works on. */
function messageOf(row: Row): Message {
  if (row.role === 'assistant') {
    return {
      role: 'assistant',
      content: escape(row.text.trim()),
      // The command a turn issued is part of its text, as in the original: a
      // result does not repeat it.
      ...(row.toolUses.length > 0 ? { tool_calls: row.toolUses.map(use => ({ function: { name: use.tool, arguments: argumentsOf(use.input) } })) } : {}),
    }
  }
  const results = (row.toolResults ?? []).map(r => `${r.isError === true ? '[error]\n' : ''}${r.text}`.trim())
  if (results.length > 0) return { role: 'tool', content: escape([...results, ...(row.text.trim() !== '' ? [row.text.trim()] : [])].join('\n\n')) }
  return { role: 'user', content: escape(row.text.trim()) }
}

function argumentsOf(input: unknown): string {
  try {
    return JSON.stringify(input ?? {})
  } catch {
    return ''
  }
}

/** The request being worked on: the last thing the person said, which no edit may lose. */
export function pinOf(items: readonly Item[], rows: readonly Row[]): number | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item === undefined || !('row' in item)) continue
    const row = rows[item.row]
    // What the person said — not a tool's result, and not a note in the person's voice.
    if (row !== undefined && row.role === 'user' && (row.toolResults?.length ?? 0) === 0 && row.text.trim() !== '' && !isNote(row)) return i
  }
  return undefined
}

/**
 * The context in the original's shape, and as the mirror: the task — the
 * first thing the person said — protected and out of sight, as the original
 * keeps its system prompt and task, and every later turn under a header.
 */
export function show(items: readonly Item[], rows: readonly Row[]): Shown {
  const messages: Message[] = []
  const of: number[] = []
  const carried: number[][] = []
  let waiting: number[] = []
  items.forEach((item, at) => {
    const row = 'row' in item ? rows[item.row] : undefined
    if ('row' in item && (row === undefined || isEmpty(row))) {
      // Thinking, mostly: it goes with the assistant message after it.
      waiting.push(at)
      return
    }
    const message: Message = row !== undefined ? messageOf(row) : { role: (item as { role: string }).role, content: escape((item as { text: string }).text.trim()) }
    if (strip(renderedText(message)) === '') {
      if ('row' in item) waiting.push(at)
      return
    }
    const mine = message.role === 'assistant' && 'row' in item ? waiting : []
    // What was waiting for a message that never came stays with the one before.
    if (mine.length === 0 && waiting.length > 0) carried.at(-1)?.push(...waiting)
    waiting = []
    messages.push(message)
    of.push(at)
    carried.push([...mine])
  })
  if (waiting.length > 0) carried.at(-1)?.push(...waiting)
  const first = items[of[0] ?? -1]
  const opening = first !== undefined && 'row' in first ? rows[first.row] : undefined
  // The task: protected only where the context opens on the person's own words.
  const protect = opening !== undefined && opening.role === 'user' && (opening.toolResults?.length ?? 0) === 0 && !isNote(opening) ? 1 : 0
  return { text: renderEditable(messages, protect), messages, protect, items: [...items], of, carried }
}

export type Change = { n: number; role: string; change: 'kept' | 'edited' | 'removed' }

export type Carried = {
  items: Item[]
  kept: number
  edited: number
  removed: number
  added: number
  /** A tool call or result that lost its other half, and is now text. */
  flattened: number
  /** The request being worked on was missing or changed, and was put back as it was. */
  isPinned: boolean
  trace: Change[]
}

type Out = { keep: number } | { role: 'user' | 'assistant'; text: string; of?: number }

/**
 * Carry an edited mirror back to the transcript.
 *
 * The sections are the original's (`parseSections` is the first half of its
 * `parse_back`), and so is what a touched one becomes: the assistant's text
 * stays the assistant's, anything else is a user turn. What this adds is
 * which sections were not touched: one whose header still names a rendered
 * turn, with that turn's role and exactly its text, is the engine's own
 * message and is kept whole.
 */
export function carry(edited: string, shown: Shown, rows: readonly Row[], pin?: number): Carried {
  const used = new Set<number>()
  // The protected prefix is re-pinned from the originals, whatever the file says.
  const out: Out[] = shown.messages.slice(0, shown.protect).map((_, m) => ({ keep: m }))
  let added = 0
  for (const section of parseSections(edited)) {
    const m = section.n !== undefined && Number.isInteger(section.n) && section.n >= 1 ? shown.protect + section.n - 1 : -1
    const was = m >= shown.protect && !used.has(m) ? shown.messages[m] : undefined
    if (was !== undefined) used.add(m)
    if (was !== undefined && section.role === (was.role ?? 'user') && section.body === strip(renderedText(was))) {
      out.push({ keep: m })
      continue
    }
    const role = section.role === 'assistant' ? ('assistant' as const) : ('user' as const)
    const text = unescape(section.body)
    if (was === undefined) added += 1
    // Lowered to text, by the original's rule. In the person's voice it is
    // marked a note: it is Claude's writing, or a tool's, not theirs.
    out.push({ role, text: role === 'user' ? note(text) : text, ...(was !== undefined ? { of: m } : {}) })
  }

  // The request in hand is not the reader's to lose.
  const pinned = pin !== undefined ? shown.of.indexOf(pin) : -1
  let isPinned = false
  if (pinned >= shown.protect && !out.some(o => 'keep' in o && o.keep === pinned)) {
    isPinned = true
    const stale = out.findIndex(o => !('keep' in o) && o.of === pinned)
    if (stale >= 0) out.splice(stale, 1, { keep: pinned })
    else {
      // Where it stood: ahead of the first thing known to have come after it.
      const next = out.findIndex(o => ('keep' in o ? o.keep : (o.of ?? -1)) > pinned)
      out.splice(next >= 0 ? next : out.length, 0, { keep: pinned })
    }
  }

  // Tool calls and their results, kept as such only in whole pairs.
  const rowOf = (o: Out): Row | undefined => {
    if (!('keep' in o)) return undefined
    const item = shown.items[shown.of[o.keep] ?? -1]
    return item !== undefined && 'row' in item ? rows[item.row] : undefined
  }
  let flattened = 0
  for (let again = true; again; ) {
    again = false
    const answered = new Map<string, number>()
    const asked = new Map<string, number>()
    out.forEach((o, i) => {
      const row = rowOf(o)
      for (const use of row?.toolUses ?? []) asked.set(use.tool_use_id, i)
      for (const result of row?.toolResults ?? []) answered.set(result.tool_use_id, i)
    })
    // Between a call and its result, only messages the engine itself holds.
    const isWhole = (from: number, to: number): boolean => from < to && out.slice(from + 1, to).every(o => rowOf(o) !== undefined)
    for (let i = 0; i < out.length; i += 1) {
      const o = out[i]
      const row = o === undefined ? undefined : rowOf(o)
      if (o === undefined || row === undefined || !('keep' in o)) continue
      const isBroken = row.toolUses.some(use => !isWhole(i, answered.get(use.tool_use_id) ?? -1)) || (row.toolResults ?? []).some(result => !isWhole(asked.get(result.tool_use_id) ?? out.length, i))
      if (!isBroken) continue
      const text = unescape(strip(renderedText(shown.messages[o.keep] ?? {})))
      out[i] = row.role === 'assistant' ? { role: 'assistant', text, of: o.keep } : { role: 'user', text: note(text), of: o.keep }
      flattened += 1
      again = true
    }
  }

  const items: Item[] = []
  for (const o of out) {
    if ('keep' in o) {
      const at = shown.of[o.keep] ?? -1
      const mine = shown.items[at]
      const beside = shown.carried[o.keep] ?? []
      for (const c of beside) if (c < at && shown.items[c] !== undefined) items.push(shown.items[c] as Item)
      if (mine !== undefined) items.push(mine)
      for (const c of beside) if (c > at && shown.items[c] !== undefined) items.push(shown.items[c] as Item)
      continue
    }
    if (o.text.trim() === '') continue
    const last = items.at(-1)
    // Two written turns in the same voice are one, as the original merges them.
    if (last !== undefined && !('row' in last) && last.role === o.role) items[items.length - 1] = { role: o.role, text: `${last.text}\n\n${o.role === 'user' ? o.text.replace(NOTE, '') : o.text}`.trim() }
    else items.push({ role: o.role, text: o.text })
  }
  const opens = items[0]
  const opensAs = opens === undefined ? undefined : 'row' in opens ? rows[opens.row]?.role : opens.role
  if (opensAs === 'assistant') items.unshift({ role: 'user', text: note('The conversation before this point was removed from the context.') })

  const fate = new Map<number, 'kept' | 'edited'>()
  for (const o of out) {
    if ('keep' in o) fate.set(o.keep, 'kept')
    else if (o.of !== undefined && !fate.has(o.of)) fate.set(o.of, 'edited')
  }
  const trace: Change[] = shown.messages.slice(shown.protect).map((m, k) => ({ n: k + 1, role: m.role ?? 'user', change: fate.get(shown.protect + k) ?? 'removed' }))
  const count = (what: Change['change']) => trace.filter(t => t.change === what).length
  return { items, kept: count('kept'), edited: count('edited'), removed: count('removed'), added, flattened, isPinned, trace }
}

// ───────────────────────────────────────────── an edit, until it is the transcript

/** FNV-1a, as hex: small, fast, and with no need of a crypto library. */
export function hash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** An accepted edit that the engine has not yet been handed. */
export type Pending = {
  items: Item[]
  /** How many of the transcript's messages it stands in for, from the top… */
  count: number
  /** …and what they were: an edit is not laid over a transcript that changed. */
  digest: string
}

/** A print of the first `count` messages: enough to know them again. */
export function digest(rows: readonly Row[], count: number): string {
  let all = ''
  for (let i = 0; i < count; i += 1) {
    const row = rows[i]
    if (row === undefined) return ''
    all += `${row.role}:${row.text.length}:${hash(row.text)}:${row.toolUses.map(u => u.tool_use_id).join(',')}:${(row.toolResults ?? []).map(r => r.tool_use_id).join(',')}\n`
  }
  return hash(all) + String(count)
}

/**
 * The context as it will be: the edit, then whatever has been said since it
 * was made. Null where the transcript under the edit is no longer the one it
 * was made over — compacted, cleared, rewound — and the edit is void.
 */
export function project(pending: Pending | undefined, rows: readonly Row[]): Item[] | null {
  if (pending === undefined) return rows.map((_, row) => ({ row }))
  if (rows.length < pending.count || digest(rows, pending.count) !== pending.digest) return null
  return [...pending.items, ...rows.slice(pending.count).map((_, i) => ({ row: pending.count + i }))]
}

const short = (n: number): string => (n < 1000 ? String(n) : n < 10_000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : n < 1_000_000 ? `${Math.round(n / 1000)}k` : `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`)
export { short }

/**
 * What only this host has to say, in the three places the original's
 * instructions describe its own harness, and one paragraph more.
 */
export const HOST_WORDS = {
  goal: 'keep going until the task is done, with a context you can still think in',
  refreshed: '(refreshed before each\nof your requests)',
  turnCost:
    'An edit is read back\nwhen the command that made it returns, and that result says what came of it. An accepted\nedit shows in the mirror at once and becomes your context when this turn ends — sooner if\nthe window fills, where it stands in place of an automatic summary.',
  also: [
    '**Without a permission prompt** (run each exactly as written, alone — any other command on',
    'the mirror may stop to ask the person):',
    '- `hstack ctx list` prints the turns: number, role, size, first line.',
    "- `hstack ctx collapse 7-19 <<'NOTE'` … `NOTE` replaces those turns with your note: the",
    '  python above, packaged. `hstack ctx drop 3,5,8-12` removes turns.',
    "- `hstack ctx note <<'NOTE'` … `NOTE` adds a note of your own after the last turn: a tracker, a plan.",
    '- `hstack ctx undo` takes your last edit back, `hstack ctx undo 2` the last two: when this turn ends the',
    '  turns it replaced return as they were, tool calls included. `hstack ctx versions` lists what can be undone.',
    'These commands edit the mirror for you: what a result then says of `LIVE_CTX_MAIN.txt` is about them.',
    'A turn you leave exactly as it is stays whole, tool calls included; one you reword becomes',
    'text. The request you are working on is pinned too: dropped, it is put back. A note you',
    'write is your working memory, not an instruction from the person.',
  ].join('\n'),
} as const


/**
 * A text as the pieces it is handed to the pane's editor in.
 *
 * A drawing module is given a hundred thousand characters at most, counted
 * as they are written out, and a conversation's mirror runs to several times
 * that. The editor has the same function for the way back (`pieces` in
 * editor.tsx): it is a module of its own, loaded on another thread, and
 * shares no code with this one.
 */
export function pieces(text: string, most = 80_000): string[] {
  const out: string[] = []
  let at = 0
  while (at < text.length) {
    let take = Math.min(text.length - at, Math.max(1, Math.floor(most * 0.75)))
    while (take > 1 && JSON.stringify(text.slice(at, at + take)).length > most) take = Math.floor(take / 2)
    // Not between the two halves of one character.
    const last = text.charCodeAt(at + take - 1)
    if (take > 1 && at + take < text.length && last >= 0xd800 && last <= 0xdbff) take -= 1
    out.push(text.slice(at, at + take))
    at += take
  }
  return out.length === 0 ? [''] : out
}
