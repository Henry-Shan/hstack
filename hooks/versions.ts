/**
 * The conversation as it was before an edit, kept so the edit can be undone.
 *
 * An edit that becomes the transcript replaces messages with a note, and the
 * engine no longer holds them. Asked to "revert back", there was nothing to
 * revert to: the turns were typed back in from the session's log as text,
 * with their tool calls lost. So each edit that is handed to the engine now
 * leaves a version behind — the messages it took away, whole — and an undo
 * hands them back.
 *
 * What was found by trying, and what this is built on:
 *   - a message the engine was once given by handle is still known to it by
 *     that handle after a compaction that dropped it, and comes back whole;
 *   - a handle it does not know is no error: the message is built from the
 *     `role`, `text` and tool blocks sent with it, and its tool calls are
 *     tool calls again. So a version holds both, and survives a restart;
 *   - thinking does not come back: by an old handle it returns as an empty
 *     "(no content)" message. It is left out;
 *   - the prompt cache is read up to the first message that differs. What an
 *     edit keeps, it keeps by the engine's own handle, thinking and all, and
 *     the cache before the edit is still good after an undo; what an undo
 *     brings back reads from the cache as far as its first message that had
 *     thinking before it, and anew from there.
 *
 * Nothing here is in the context: versions are files beside the mirror, and
 * cost no tokens.
 */

import { hash, isEmpty } from './context'
import type { Item, Row } from './context'

/** A message as it was: the engine's name for it, and enough to build it again. */
export type Saved = Row & { handle?: string }

export type Version = {
  /** Which edit of the session this was, from 1. */
  n: number
  at: number
  by: 'claude' | 'you'
  /** The conversation's size before the edit and after, estimated. */
  tokens: { before: number; after: number }
  /**
   * The conversation as it was, a place for each message: the message, where
   * the edit took it away; null where the edit kept it — it is in the
   * transcript still — or where it said nothing.
   */
  before: (Saved | null)[]
  /** What the conversation became, message by message that says something: the place in `before` of one kept, -1 for one the edit wrote. */
  after: number[]
  /** A print of those messages: an edit is undone only over the conversation it made. */
  print: string
}

/** What the card and `hstack ctx versions` say of a version: not its messages. */
export type VersionLine = { n: number; at: number; by: 'claude' | 'you'; before: number; after: number; back: number }

/** How many versions are kept: the oldest goes when there are more. */
export const KEPT = 20

const sayOf = (row: Row): string => `${row.role}:${hash(row.text.trim())}:${row.toolUses.map(u => u.tool_use_id).join(',')}:${(row.toolResults ?? []).map(r => r.tool_use_id).join(',')}`

/** A print of messages that say something, in order. */
export function printOf(rows: readonly Row[]): string {
  return hash(rows.filter(row => !isEmpty(row)).map(sayOf).join('\n')) + String(rows.filter(row => !isEmpty(row)).length)
}

/**
 * The version an edit leaves behind: `held` is the transcript it was made
 * over, `items` what it becomes.
 */
export function versionOf(about: { n: number; at: number; by: 'claude' | 'you'; tokens: { before: number; after: number } }, held: readonly Saved[], items: readonly Item[]): Version {
  const kept = new Set<number>()
  const after: number[] = []
  const became: Row[] = []
  for (const item of items) {
    if ('row' in item) {
      const row = held[item.row]
      if (row === undefined) continue
      kept.add(item.row)
      if (isEmpty(row)) continue
      after.push(item.row)
      became.push(row)
    } else if (item.text.trim() !== '') {
      after.push(-1)
      became.push({ role: item.role, text: item.text, toolUses: [] })
    }
  }
  const before = held.map((row, i) =>
    kept.has(i) || isEmpty(row)
      ? null
      : {
          ...(row.handle !== undefined ? { handle: row.handle } : {}),
          role: row.role,
          text: row.text,
          toolUses: row.toolUses.map(u => ({ tool_use_id: u.tool_use_id, tool: u.tool, input: u.input })),
          ...(row.toolResults !== undefined ? { toolResults: row.toolResults.map(r => ({ tool_use_id: r.tool_use_id, text: r.text, ...(r.isError === true ? { isError: true } : {}) })) } : {}),
        },
  )
  return { ...about, before, after, print: printOf(became) }
}

/** What a version would bring back: how many messages. */
export const backOf = (version: Version): number => version.before.filter(m => m !== null).length

/**
 * The conversation with one edit undone: the messages it took away in their
 * places again, the ones it wrote gone, and everything said since after them.
 *
 * `current` is the transcript now, or what an undo before this one made of
 * it. Null where it does not open with what the edit made: summarized,
 * cleared or rewound since, there is nothing to put the old messages back
 * into.
 */
export function restore<T extends Row>(version: Version, current: readonly (T | Saved)[]): (T | Saved)[] | null {
  const said: number[] = []
  current.forEach((row, i) => {
    if (!isEmpty(row)) said.push(i)
  })
  const count = version.after.length
  if (said.length < count) return null
  if (printOf(said.slice(0, count).map(i => current[i] as Row)) !== version.print) return null
  // Where each message the edit kept is now — with the thinking that stands
  // before it, which is a message of its own and goes where it goes.
  const now = new Map<number, (T | Saved)[]>()
  let from = 0
  let lastKept: number | undefined
  version.after.forEach((place, k) => {
    const at = said[k] as number
    const group = current.slice(from, at + 1)
    from = at + 1
    if (place >= 0) {
      now.set(place, group)
      lastKept = place
    } else if (lastKept !== undefined) now.get(lastKept)?.push(...group.slice(0, -1))
  })
  const out: (T | Saved)[] = []
  version.before.forEach((saved, place) => {
    const group = now.get(place)
    if (group !== undefined) out.push(...group)
    else if (saved !== null) out.push(saved)
  })
  out.push(...current.slice(from))
  return out
}

/**
 * Several edits undone, the newest first, each over what the one before it
 * left. It stops at the first that no longer fits: `done` says how far it got.
 */
export function unwind<T extends Row>(newestFirst: readonly Version[], current: readonly (T | Saved)[]): { list: (T | Saved)[]; done: number; back: number; isGone: boolean } {
  let list: (T | Saved)[] = [...current]
  let done = 0
  let back = 0
  for (const version of newestFirst) {
    const made = restore(version, list)
    if (made === null) return { list, done, back, isGone: true }
    list = made
    back += backOf(version)
    done += 1
  }
  return { list, done, back, isGone: false }
}
