// Ported from facebookresearch/context-language-models (revision ca905d7, 2026-12-02):
//   clm/clm_harness/context_utils/context_string.py
// Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved.
// Licensed under CC BY-NC 4.0: see the LICENSE file in this directory. This
// file is NOT under the MIT licence that covers the rest of hstack.
//
// Changes from the original, by hstack: translated from Python to TypeScript;
// Python's `str.strip`, `re` whitespace and `json.dumps` are reproduced by the
// helpers at the top, so that the port reads a file exactly as the original
// does; `parseSections` is the first half of `parse_back`, split out and
// returning each header's number and written role as well, for a host that
// wants to know which rendered turn a section was.

/**
 * Context-as-a-string round-trip: render the message log to an editable string
 * and map an arbitrarily-edited string back to a legal chat-template message list.
 *
 * Used by a harness that lets the model rewrite its own context as free text by
 * editing a mirror file on disk. The editable region (turns after the protected
 * system+task prefix) is rendered with per-turn role headers so roles survive
 * arbitrary edits (turns numbered 1,2,3,... from the top of the editable region —
 * the hidden prefix is not counted):
 *
 *     [[CTX_TURN 1 role=assistant]]
 *     <the turn's text, exactly as the model saw it>
 *
 *     [[CTX_TURN 2 role=tool]]
 *     <observation ...>
 *
 * The model edits the turns' TEXT (content it has already seen); the headers ride
 * along untouched. `parseBack` is deliberately tolerant: it re-pins the protected
 * prefix from the originals (so the system/task contract can't be corrupted),
 * recovers turns from whatever headers remain (stray leading/inter-header text
 * becomes a user note), drops emptied turns, and merges consecutive same-role
 * turns so the result is faithful to chat-template rules. History is
 * reconstructed as plain role+text (tool-call structure is not preserved across
 * an edit) — the price of "edit the raw string however you like", and always legal.
 *
 * Dependency-free so it is unit-testable without the serving stack.
 */

/** A chat message in the shape the original harness holds it. */
export type Message = {
  role?: string
  content?: unknown
  reasoning_content?: unknown
  tool_calls?: readonly ({ function?: { name?: unknown; arguments?: unknown } | null } | null)[] | null
  [key: string]: unknown
}

// ── Python, reproduced ──────────────────────────────────────────────────────
// What `str.strip()` strips and `\s` matches for a Python `str`.
const WS = ' \\t\\n\\r\\x0b\\x0c\\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
const STRIP = new RegExp(`^[${WS}]+|[${WS}]+$`, 'g')

/** Python's `str.strip()`. */
export const strip = (text: string): string => text.replace(STRIP, '')

/** Python's `len(str)`: code points, not UTF-16 units. */
export function len(text: string): number {
  let n = text.length
  for (let i = 0; i < text.length - 1; i += 1) {
    const c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = text.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) {
        n -= 1
        i += 1
      }
    }
  }
  return n
}

/** Python's `json.dumps(value)` with its defaults: `, ` and `: ` between items, and ASCII only. */
export function jsonDumps(value: unknown): string {
  const text = (s: string) => JSON.stringify(s).replace(/[\u0080-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  const go = (v: unknown): string => {
    if (v === null || v === undefined) return 'null'
    if (typeof v === 'string') return text(v)
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : v !== v ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity'
    if (typeof v === 'boolean') return v ? 'true' : 'false'
    if (Array.isArray(v)) return `[${v.map(go).join(', ')}]`
    if (typeof v === 'object') return `{${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${text(k)}: ${go(x)}`).join(', ')}}`
    throw new TypeError('not JSON serializable')
  }
  return go(value)
}

const UNPRINTABLE = /[\p{C}\p{Z}]/u

/** Python's `repr` of a string: its quotes, and its escapes for what cannot be printed. */
function reprOf(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'"
  let out = quote
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (ch === '\\') out += '\\\\'
    else if (ch === quote) out += `\\${quote}`
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (ch !== ' ' && UNPRINTABLE.test(ch)) out += code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : code <= 0xffff ? `\\u${code.toString(16).padStart(4, '0')}` : `\\U${code.toString(16).padStart(8, '0')}`
    else out += ch
  }
  return out + quote
}

/** Python's `str(value)`, for what a message can hold: a string is itself, and inside a list or dict is its `repr`. */
export function str(value: unknown, isInside = false): string {
  if (typeof value === 'string') return isInside ? reprOf(value) : value
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return `[${value.map(v => str(v, true)).join(', ')}]`
  if (typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>).map(([k, v]) => `${reprOf(k)}: ${str(v, true)}`).join(', ')}}`
  return String(value)
}

// Distinctive, line-anchored turn header. Unlikely to collide with real content;
// if the model damages one, parseBack still recovers the rest best-effort.
// (Python: r"^\[\[CTX_TURN\s+(\d+)\s+role=([A-Za-z]+)\]\]\s*$" with re.M, where
// ^ and $ know of "\n" only.)
const HEADER_RE = new RegExp(`(?<![^\\n])\\[\\[CTX_TURN[${WS}]+(\\p{Nd}+)[${WS}]+role=([A-Za-z]+)\\]\\][${WS}]*(?![^\\n])`, 'gu')
const VALID_ROLES = new Set(['system', 'user', 'assistant', 'tool'])

export function contentText(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (typeof part === 'string') parts.push(part)
      else if (part !== null && typeof part === 'object' && !Array.isArray(part) && ((part as { type?: unknown }).type === undefined || (part as { type?: unknown }).type === null || (part as { type?: unknown }).type === 'text') && typeof (part as { text?: unknown }).text === 'string') {
        parts.push((part as { text: string }).text)
      } else return null
    }
    return parts.join('')
  }
  return null
}

/**
 * The text the model saw for a turn: reasoning, then content, then the issued
 * command (tool_calls name + args). Bash observations don't echo the command, so
 * this makes a turn's command part of its editable text.
 */
export function renderedText(msg: Message): string {
  const parts: string[] = []
  const rc = msg.reasoning_content
  if (typeof rc === 'string' && rc) parts.push(rc)
  const ct = contentText(msg.content)
  if (ct) parts.push(ct)
  for (const tc of msg.tool_calls ?? []) {
    const fn = tc?.function ?? {}
    let args = fn.arguments
    if (typeof args !== 'string') {
      try {
        args = jsonDumps(args || {})
      } catch {
        args = ''
      }
    }
    const piece = strip(`${fn.name === undefined ? '' : str(fn.name)} ${args as string}`)
    if (piece) parts.push(piece)
  }
  return parts.filter(p => p).join('\n')
}

/**
 * Render the editable region (turns >= `protect`) as a headered string that
 * the model may transform freely.
 */
export function renderEditable(messages: readonly Message[], protect = 2): string {
  const blocks: string[] = []
  // Number editable turns 1,2,3,... from the top of the editable region (NOT the raw
  // message index): the protected system+task prefix is hidden, so a 1-based count is
  // what the model naturally references. (parseBack ignores the number, so this is
  // display-only.)
  let n = 0
  for (let i = protect; i < messages.length; i += 1) {
    const m = messages[i] as Message
    n += 1
    blocks.push(`[[CTX_TURN ${n} role=${m.role ?? 'user'}]]\n${renderedText(m)}`)
  }
  return blocks.join('\n\n')
}

/**
 * One section of an edited string: the role its header resolves to and its
 * text, as `parse_back` works them out. `n` and `written` are what the header
 * itself said — its number and its role as written — and are absent for text
 * that stood under no header.
 */
export type Section = { role: string; body: string; n?: number; written?: string }

/** The first half of the original's `parse_back`: the sections an edited string holds. */
export function parseSections(edited: unknown): Section[] {
  const text = typeof edited === 'string' ? edited : String(edited)
  const matches = [...text.matchAll(HEADER_RE)]

  const sections: Section[] = []
  const first = matches[0]
  if (first === undefined) {
    const body = strip(text)
    if (body) sections.push({ role: 'user', body })
  } else {
    const lead = strip(text.slice(0, first.index))
    if (lead) sections.push({ role: 'user', body: lead })
    matches.forEach((mt, k) => {
      const written = mt[2] ?? ''
      let role = written.toLowerCase()
      if (!VALID_ROLES.has(role)) role = 'user'
      const start = (mt.index ?? 0) + mt[0].length
      const next = matches[k + 1]
      const end = next !== undefined ? (next.index ?? text.length) : text.length
      const body = strip(text.slice(start, end))
      if (body) sections.push({ role, body, n: Number(mt[1]), written })
    })
  }
  return sections
}

/**
 * Map an arbitrarily-edited context string back to a legal message list.
 *
 * `protected_` is the untouchable prefix (system + initial task) re-pinned from
 * the originals. Whatever role headers survive define the remaining turns; stray
 * text before/between headers becomes a user note; `assistant` stays assistant
 * and every other role folds to `user` (tool structure is not reconstructed).
 * The result is normalised (drop empty, merge consecutive same-role).
 */
export function parseBack(edited: unknown, protected_: readonly Message[]): Message[] {
  const msgs: Message[] = protected_.map(m => ({ ...m }))
  for (const { role, body } of parseSections(edited)) {
    // No tool-call structure is reconstructed: assistant stays assistant,
    // everything else (user/tool/system-in-body) becomes a plain user turn.
    msgs.push({ role: role === 'assistant' ? 'assistant' : 'user', content: body })
  }
  return normalize(msgs, protected_.length)
}

/**
 * Legal, template-faithful message list: drop emptied turns and merge
 * consecutive same-role turns. The protected prefix is preserved verbatim.
 */
export function normalize(messages: readonly Message[], protect: number): Message[] {
  const kept: Message[] = []
  messages.forEach((m, i) => {
    if (i < protect) {
      kept.push(m)
      return
    }
    const c = contentText(m.content)
    if (c && strip(c)) kept.push(m)
  })

  const merged: Message[] = []
  kept.forEach((m, i) => {
    const last = merged.at(-1)
    if (last !== undefined && i >= protect && merged.length > protect && (m.role === 'user' || m.role === 'assistant') && last.role === m.role) {
      const prev = contentText(last.content) || ''
      const cur = contentText(m.content) || ''
      merged[merged.length - 1] = { role: m.role, content: strip(`${prev}\n\n${cur}`) }
    } else merged.push(m)
  })
  return merged
}
