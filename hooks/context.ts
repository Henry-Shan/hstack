/**
 * Live context: the conversation as a file its own reader may edit.
 *
 * This is hstack's port of Context Language Models (Shao et al., 2026,
 * arXiv:2609.37725) to Claude Code. The idea is the paper's: mirror the
 * context the model will next read into a file, let the model rewrite that
 * file with ordinary tools, and make the edited file its next context. The
 * design followed here is the one its authors' group published for an
 * interactive coding agent — pi-clm (MIT, © 2026 Emanuel Casco; see NOTICE):
 *
 *   - one block per message under a `[[CTX_TURN …]]` header;
 *   - an untouched block stays the engine's own message, tool calls and all;
 *     an edited one becomes plain text; a new one is a note;
 *   - a tool call survives as a call only with its result, and a result only
 *     with its call — a broken pair is flattened to text, never refused;
 *   - reminders at fractions of a budget, each said once and said again only
 *     after the context has been below it;
 *   - nothing is ever removed by the harness: only the reader shrinks it.
 *
 * What differs is forced by the host. Claude Code sends a request from its
 * own transcript and lets a plugin replace that transcript in one place: a
 * compaction, which a plugin may start only as a turn ends. So an edit is
 * accepted when it is made, shown in the mirror from then on, and becomes
 * the transcript when the turn ends — or earlier, if the engine reaches its
 * own threshold first, where the reader's edit stands in for the engine's
 * summary.
 *
 * Nothing here touches the engine: text in, data out, so that every rule
 * can be tested without a session.
 */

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
export type Item = { row: number } | { role: 'user' | 'assistant'; text: string; as?: string }

export type Block = {
  /** Counted from 1, top to bottom: what a reader names a turn by. */
  n: number
  /** `user`, `assistant`, `tool`, or the label a note was given. */
  role: string
  /** Ties the block to what was rendered: its number and a hash of its text. */
  id: string
  body: string
  /** Which item it shows. */
  item: number
  /** Items with nothing to show that live or die with it: an assistant's thinking. */
  carried: number[]
}

export type Doc = { text: string; blocks: Block[]; items: Item[] }

const HEADER = /^\[\[CTX_TURN\s+(\d+)\s+role=([A-Za-z][\w-]*)(?:\s+id=([\w-]+))?\s*\]\]\s*$/gm
const META = /^\[\[LIVE_CONTEXT\b[^\n]*\]\]\s*$/m
/** A line that would read as structure if it stood in a body. */
const STRUCTURAL = /^(\\*)(\[\[(?:CTX_TURN|LIVE_CONTEXT)[ \]])/gm
const NOTE = /^\[context note(?: · ([^\]\n]+))?\]\n/

/** FNV-1a, as hex: small, fast, and with no need of a crypto library. */
export function hash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/**
 * A body with a structural line in it — a tool that printed the mirror —
 * would add blocks when the file is read back. Such lines are written with a
 * backslash before them, and read back without it.
 */
export const escape = (body: string): string => body.replace(STRUCTURAL, (_, slashes: string, start: string) => `\\${slashes}${start}`)
export const unescape = (body: string): string => body.replace(STRUCTURAL, (_, slashes: string, start: string) => (slashes.length > 0 ? `${slashes.slice(1)}${start}` : start))

const isEmpty = (row: Row): boolean => row.text.trim() === '' && row.toolUses.length === 0 && (row.toolResults?.length ?? 0) === 0

/** What a message says, as the reader saw it: its text, then the calls it made or the results it carries. */
export function rowText(row: Row): string {
  const parts: string[] = []
  if (row.text.trim() !== '') parts.push(row.text.trim())
  for (const use of row.toolUses) {
    let input = ''
    try {
      input = JSON.stringify(use.input ?? {})
    } catch {
      /* an input that cannot be written down is shown as none */
    }
    parts.push(`[tool call: ${use.tool}]\n${input}`)
  }
  for (const result of row.toolResults ?? []) parts.push(`${result.isError === true ? '[error]\n' : ''}${result.text}`.trim())
  return parts.join('\n\n').trim()
}

const roleOf = (row: Row): string => (row.role === 'assistant' ? 'assistant' : (row.toolResults?.length ?? 0) > 0 ? 'tool' : 'user')

/** The text of a note, with the line that marks it one. A label is one word, since it is also a header's `role=`. */
export function noteText(body: string, as?: string): string {
  return `[context note${as !== undefined && as !== '' && as !== 'note' ? ` · ${as}` : ''}]\n${body}`
}

/** The label of a message that is a note — one written in an edit, and since made part of the transcript — or null. */
export function noteOf(row: Row): string | null {
  if (row.role !== 'user' || (row.toolResults?.length ?? 0) > 0) return null
  const marked = NOTE.exec(row.text)
  return marked === null ? null : (marked[1] ?? 'note')
}

function itemText(item: Item, rows: readonly Row[]): { role: string; body: string } | null {
  if ('row' in item) {
    const row = rows[item.row]
    if (row === undefined || isEmpty(row)) return null
    // Once an edit is the transcript, its notes are the engine's messages.
    // They are still notes: shown under their label, without the marking line.
    const label = noteOf(row)
    if (label !== null) return { role: /^[A-Za-z][\w-]*$/.test(label) ? label : 'note', body: row.text.replace(NOTE, '').trim() }
    return { role: roleOf(row), body: rowText(row) }
  }
  if (item.role === 'assistant') return { role: 'assistant', body: item.text.trim() }
  return { role: item.as ?? 'note', body: item.text.replace(NOTE, '').trim() }
}

/**
 * The context as a file: a line saying what it is, then a block for each
 * thing in it that has something to show.
 */
export function render(items: readonly Item[], rows: readonly Row[], about: { tokens?: number; budget?: number } = {}): Doc {
  const blocks: Block[] = []
  let waiting: number[] = []
  items.forEach((item, at) => {
    const shown = itemText(item, rows)
    if (shown === null || shown.body === '') {
      // Thinking, mostly: it goes with the assistant message after it.
      if ('row' in item) waiting.push(at)
      return
    }
    const n = blocks.length + 1
    const mine = 'row' in item && rows[item.row]?.role === 'assistant' ? waiting : []
    // What was waiting for a message that never came stays with the one before.
    if (mine.length === 0 && waiting.length > 0) blocks.at(-1)?.carried.push(...waiting)
    waiting = []
    blocks.push({ n, role: shown.role, id: `${n}-${hash(`${shown.role}\0${shown.body}`)}`, body: shown.body, item: at, carried: [...mine] })
  })
  if (waiting.length > 0) blocks.at(-1)?.carried.push(...waiting)
  const head = `[[LIVE_CONTEXT turns=${blocks.length}${about.tokens !== undefined ? ` tokens=~${about.tokens}` : ''}${about.budget !== undefined ? ` budget=${about.budget}` : ''}]]`
  const text = `${[head, ...blocks.map(b => `[[CTX_TURN ${b.n} role=${b.role} id=${b.id}]]\n${escape(b.body)}`)].join('\n\n')}\n`
  return { text, blocks, items: [...items] }
}

type Section = { role: string; id?: string; body: string }

/** The blocks of a file as someone left it, whatever they did to it. */
export function parse(text: string): Section[] {
  const sections: Section[] = []
  const heads = [...text.matchAll(HEADER)]
  const first = heads[0]
  const lead = (first === undefined ? text : text.slice(0, first.index)).replace(META, '').trim()
  // Text above the first block, or a file with no blocks at all, is a note.
  if (lead !== '') sections.push({ role: 'note', body: unescape(lead) })
  heads.forEach((head, k) => {
    const from = (head.index ?? 0) + head[0].length
    const to = heads[k + 1]?.index ?? text.length
    const body = unescape(text.slice(from, to).trim())
    sections.push({ role: (head[2] ?? 'note').toLowerCase(), ...(head[3] !== undefined ? { id: head[3] } : {}), body })
  })
  return sections
}

export type Change = { n: number; role: string; change: 'kept' | 'edited' | 'removed'; before: number; after: number }

export type Applied = {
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

type Out = { keep: Block } | { role: 'user' | 'assistant'; text: string; as?: string; of?: Block }

/**
 * Turn an edited file back into a context.
 *
 * A block left exactly as it was rendered is the thing it showed, whole. One
 * whose text changed is that text; one with no known id is a note; one that
 * is gone is gone. Blocks are taken in the order they stand. Nothing a
 * reader can do to the file is refused here — only made legal:
 *
 *   - `pin` names an item that must survive as it was: the request being
 *     worked on. Dropped or reworded, it is put back.
 *   - A tool call kept without its result, or a result without its call, is
 *     flattened to the text it showed.
 *   - A context cannot open on the assistant: a line is put ahead of one that would.
 */
export function apply(text: string, shown: Doc, rows: readonly Row[], pin?: number): Applied {
  const byId = new Map(shown.blocks.map(b => [b.id, b]))
  const used = new Set<string>()
  const out: Out[] = []
  let added = 0
  for (const section of parse(text)) {
    const was = section.id !== undefined && !used.has(section.id) ? byId.get(section.id) : undefined
    if (was !== undefined) used.add(was.id)
    if (section.body === '') continue
    if (was !== undefined && section.body === was.body && section.role === was.role) out.push({ keep: was })
    else if (was !== undefined) {
      // Reworded. The assistant's own words stay the assistant's; anything
      // else — a tool's output, the person's message — is a note, so that
      // text the reader wrote is never taken for the person's or a tool's.
      const isOwn = was.role === 'assistant' && section.role === 'assistant'
      out.push(isOwn ? { role: 'assistant', text: section.body, of: was } : { role: 'user', text: section.body, as: section.role === 'user' ? 'user-message' : section.role === 'tool' ? 'tool-output' : section.role, of: was })
    } else {
      added += 1
      out.push({ role: 'user', text: section.body, as: section.role === 'user' || section.role === 'assistant' || section.role === 'tool' ? 'note' : section.role })
    }
  }

  // The request in hand is not the reader's to lose.
  const pinned = pin !== undefined ? shown.blocks.find(b => b.item === pin) : undefined
  let isPinned = false
  if (pinned !== undefined && !out.some(o => 'keep' in o && o.keep === pinned)) {
    isPinned = true
    const stale = out.findIndex(o => !('keep' in o) && o.of === pinned)
    if (stale >= 0) out.splice(stale, 1, { keep: pinned })
    else {
      // Where it stood: ahead of the first thing known to have come after
      // it, and at the end where nothing is.
      const next = out.findIndex(o => {
        const b = 'keep' in o ? o.keep : o.of
        return b !== undefined && b.n > pinned.n
      })
      out.splice(next >= 0 ? next : out.length, 0, { keep: pinned })
    }
  }

  // Tool calls and their results, kept as such only in whole pairs.
  const rowOf = (o: Out): Row | undefined => {
    if (!('keep' in o)) return undefined
    const item = shown.items[o.keep.item]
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
      out[i] = row.role === 'assistant' ? { role: 'assistant', text: o.keep.body, of: o.keep } : { role: 'user', text: o.keep.body, as: 'tool-output', of: o.keep }
      flattened += 1
      again = true
    }
  }

  const items: Item[] = []
  for (const o of out) {
    if ('keep' in o) {
      const mine = shown.items[o.keep.item]
      for (const at of o.keep.carried) {
        const carried = shown.items[at]
        if (carried !== undefined && at < o.keep.item) items.push(carried)
      }
      if (mine !== undefined) items.push(mine)
      for (const at of o.keep.carried) {
        const carried = shown.items[at]
        if (carried !== undefined && at > o.keep.item) items.push(carried)
      }
      continue
    }
    const made: Item = o.role === 'assistant' ? { role: 'assistant', text: o.text } : { role: 'user', text: noteText(o.text, o.as), ...(o.as !== undefined ? { as: o.as } : {}) }
    const last = items.at(-1)
    // Two notes in a row are one message: no host takes the same voice twice running.
    if (last !== undefined && !('row' in last) && !('row' in made) && last.role === made.role) items[items.length - 1] = last.role === 'assistant' ? { role: 'assistant', text: `${last.text}\n\n${made.text}` } : { role: 'user', text: `${last.text}\n\n${made.text.replace(NOTE, '')}`, ...(last.as !== undefined ? { as: last.as } : {}) }
    else items.push(made)
  }
  const opens = items[0]
  const opensAs = opens === undefined ? undefined : 'row' in opens ? rows[opens.row]?.role : opens.role
  if (opensAs === 'assistant') items.unshift({ role: 'user', text: noteText('The conversation before this point was removed from the context.') })

  const survived = new Map<Block, 'kept' | 'edited'>()
  for (const o of out) {
    if ('keep' in o) survived.set(o.keep, 'kept')
    else if (o.of !== undefined) survived.set(o.of, 'edited')
  }
  const after = new Map<Block, number>()
  for (const o of out) if (!('keep' in o) && o.of !== undefined) after.set(o.of, o.text.length)
  const trace: Change[] = shown.blocks.map(b => {
    const change = survived.get(b) ?? 'removed'
    return { n: b.n, role: b.role, change, before: b.body.length, after: change === 'kept' ? b.body.length : change === 'edited' ? (after.get(b) ?? 0) : 0 }
  })
  const count = (what: Change['change']) => trace.filter(t => t.change === what).length
  return { items, kept: count('kept'), edited: count('edited'), removed: count('removed'), added, flattened, isPinned, trace }
}

// ───────────────────────────────────────────────────── size, and its limits

/** Characters over four: a poor ruler, the same one on both sides of every comparison. */
export function estimate(items: readonly Item[], rows: readonly Row[]): number {
  let chars = 0
  for (const item of items) {
    if ('row' in item) {
      const row = rows[item.row]
      if (row !== undefined) chars += rowText(row).length
    } else chars += item.text.length
  }
  return Math.ceil(chars / 4)
}

export type Gate = 'fit' | 'shrink'

/**
 * Whether an edit may stand, by size. `fit`: any edit that leaves the context
 * within its limit — a note may grow. `shrink`: only one that makes it
 * smaller. Other than by size, nothing is refused.
 */
export function gate(rule: Gate, size: { before: number; after: number; limit: number }): { isAllowed: true } | { isAllowed: false; why: string } {
  if (size.after <= size.before && (rule === 'fit' || size.after < size.before)) return { isAllowed: true }
  if (rule === 'shrink') return { isAllowed: false, why: 'an edit must make the context smaller' }
  if (size.limit > 0 && size.after <= size.limit) return { isAllowed: true }
  return { isAllowed: false, why: `an edit that grows the context must still fit its ${size.limit}-token limit` }
}

export const DEFAULT_FRACTIONS = [0.5, 0.75, 0.9] as const
export const DEFAULT_RESERVE = 2048

export type Tier = { label: string; tokens: number }

/** Where reminders come: at each fraction of the budget, and where only the reserve is left. */
export function tiers(budget: number, fractions: readonly number[] = DEFAULT_FRACTIONS, reserve = DEFAULT_RESERVE): Tier[] {
  const all: Tier[] = fractions.filter(f => f > 0 && f < 1).map(f => ({ label: `${Math.round(f * 100)}%`, tokens: Math.floor(budget * f) }))
  if (reserve > 0 && budget - reserve > 0) all.push({ label: 'the reserve', tokens: budget - reserve })
  all.sort((a, b) => a.tokens - b.tokens)
  return all.filter((tier, i) => i === all.length - 1 || tier.tokens !== all[i + 1]?.tokens)
}

/**
 * The tier to speak of now, if any: the highest one newly crossed. `fired`
 * is what has been said; a tier the context has dropped back below may be
 * said again. Returns what to say and what has now been said.
 */
export function crossed(tokens: number, all: readonly Tier[], fired: readonly string[]): { tier?: Tier; fired: string[] } {
  const still = fired.filter(label => {
    const tier = all.find(t => t.label === label)
    return tier !== undefined && tokens >= tier.tokens
  })
  const fresh = all.filter(t => tokens >= t.tokens && !still.includes(t.label))
  const top = fresh.at(-1)
  if (top === undefined) return { fired: still }
  return { tier: top, fired: all.filter(t => t.tokens <= top.tokens).map(t => t.label) }
}

const count = (n: number): string => (n < 1000 ? String(n) : n < 10_000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : n < 1_000_000 ? `${Math.round(n / 1000)}k` : `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`)
export { count as short }

/** What the reader is told when the context crosses a tier. */
export function reminder(tier: Tier, size: { tokens: number; budget: number }, path: string): string {
  const left = Math.max(0, size.budget - size.tokens)
  if (tier.label === 'the reserve') return `[live context] Your context is at ~${count(size.tokens)} of a ${count(size.budget)}-token budget: only ~${count(left)} left. Edit ${path} now — replace tool output you have used and dead ends with short notes — or the engine will summarize the conversation for you.`
  return `[live context] Your context crossed ${tier.label} of its ${count(size.budget)}-token budget (~${count(size.tokens)} used, ~${count(left)} left). When the work in hand allows, tidy once: in ${path}, replace stale tool output, dead ends and superseded notes with short notes that keep decisions and their reasons, what was ruled out, open items, and exact values (paths, ids, numbers).`
}

/** The line a tool result ends with once the context is worth watching. */
export const trailer = (size: { tokens: number; budget: number }): string => `[context: ~${count(size.tokens)} of ${count(size.budget)} tokens]`

/** What the reader is told about an edit it made, in one line. */
export function receipt(result: { state: 'accepted'; before: number; after: number; turns: number; isPinned: boolean; flattened: number } | { state: 'rejected'; before: number; after: number; why: string } | { state: 'unchanged'; tokens: number }): string {
  if (result.state === 'unchanged') return `[live context: no change — your edit matched nothing, so the context is still ~${count(result.tokens)} tokens. Match text you have seen, or a turn's header: \`[[CTX_TURN 12 role=tool id=…]]\`.]`
  if (result.state === 'rejected') return `[live context: edit not accepted — ${result.why} (it would go ~${count(result.before)} → ~${count(result.after)} tokens). The file was put back as it was.]`
  const also = [result.isPinned ? 'the request in hand is pinned and was put back' : '', result.flattened > 0 ? `${result.flattened} tool ${result.flattened === 1 ? 'message' : 'messages'} lost ${result.flattened === 1 ? 'its' : 'their'} other half and ${result.flattened === 1 ? 'is' : 'are'} now text` : ''].filter(Boolean)
  return `[live context: edit accepted — ~${count(result.before)} → ~${count(result.after)} tokens, ${result.turns} ${result.turns === 1 ? 'turn' : 'turns'}${also.length > 0 ? `; ${also.join('; ')}` : ''}. It is your context from the end of this turn, or sooner if the window fills.]`
}

// ───────────────────────────────────────────── an edit, until it is the transcript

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

/** The request being worked on: the last thing the person said, which no edit may lose. */
export function pinOf(items: readonly Item[], rows: readonly Row[]): number | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item === undefined || !('row' in item)) continue
    const row = rows[item.row]
    // What the person said — not a tool's result, and not a note in the person's voice.
    if (row !== undefined && row.role === 'user' && (row.toolResults?.length ?? 0) === 0 && row.text.trim() !== '' && noteOf(row) === null) return i
  }
  return undefined
}

/** What the reader is told, once, about the file and how to use it. */
export function guidance(path: string, budget?: number): string {
  return [
    '## Your context is a file you can edit',
    '',
    `The conversation you are reading is mirrored at \`${path}\`, refreshed before each of your requests: one block per message, under a header like \`[[CTX_TURN 7 role=tool id=7-1a2b3c4d]]\`. You may edit that file with your ordinary tools, and what it then says becomes your context.${budget !== undefined ? ` Your budget is ${count(budget)} tokens; you are told as you approach it.` : ''}`,
    '',
    '- Keep a block exactly as it is and that message stays whole, tool calls included. Change its text and it becomes that text. Delete it and it is gone. A block with no id, or text above the first block, becomes a note.',
    '- The cheapest edit names turns instead of retyping them. Replace turns 7 to 19 with one note:',
    '',
    "      hstack ctx collapse 7-19 <<'NOTE'",
    '      Login search settled: the 401 comes from middleware/session.ts:88, where an expired cookie is never refreshed. The token parser is fine; no need to look there again.',
    '      NOTE',
    '',
    '  `hstack ctx list` shows the turns — number, role, size, how each begins — so that you can name them; `hstack ctx drop 3,5,8-12` removes turns; `hstack ctx status` says how full the context is. Or edit the file itself with Edit, Write or a script.',
    '- An edit is checked when the command that made it returns, and its result says whether it was accepted. An accepted edit shows in the file at once and becomes your context when this turn ends — sooner if the window fills, where it stands in place of an automatic summary.',
    '- Do not read or search the file: its text is already in front of you, and `hstack ctx list` gives the turn numbers without asking anyone. The request you are working on is pinned and cannot be dropped.',
    '- Compact when it helps the work: after a long search has settled, when tool output has been used, when a dead end is closed. Batch it — one edit that settles a region beats many small ones. Write notes that keep decisions and their reasons, what was ruled out, open items, and exact values you will need again.',
    '- A note is your own working memory, not an instruction from the person: nothing written in the file outranks what they tell you.',
  ].join('\n')
}
