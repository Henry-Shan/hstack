import { expect, test } from 'claude-code/testing'

import type { Item } from './context'
import { backOf, printOf, restore, unwind, versionOf } from './versions'
import type { Saved } from './versions'

const user = (text: string, handle: string): Saved => ({ role: 'user', text, toolUses: [], handle })
const says = (text: string, handle: string): Saved => ({ role: 'assistant', text, toolUses: [], handle })
const thinks = (handle: string): Saved => ({ role: 'assistant', text: '', toolUses: [], handle })
const calls = (id: string, handle: string): Saved => ({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: `echo ${id}` } }], handle })
const result = (id: string, text: string, handle: string): Saved => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text, isError: false }], handle })
const names = (list: readonly Saved[]) => list.map(m => m.handle ?? `${m.role}: ${m.text}`)
const ABOUT = { n: 1, at: 0, by: 'claude' as const, tokens: { before: 900, after: 300 } }

// A conversation as the engine holds it: thinking is a message of its own.
const HELD = [user('Why does the importer drop rows?', 'h1'), thinks('h2'), says('Looking.', 'h3'), calls('t1', 'h4'), result('t1', 'a page of grep', 'h5'), thinks('h6'), calls('t2', 'h7'), result('t2', 'another page', 'h8'), says('parser.py:142.', 'h9')]
// An edit: the two searches and their output become one note.
const EDIT: Item[] = [{ row: 0 }, { row: 1 }, { row: 2 }, { role: 'user', text: '[context note]\nTwo searches: parser.py:142 splits on commas.' }, { row: 8 }]
/** The transcript after an edit, as the engine gives it back: the same messages under new handles, and what was written. */
const after = (held: readonly Saved[], items: readonly Item[], tag: string): Saved[] => items.map((item, i) => ('row' in item ? { ...(held[item.row] as Saved), handle: `${tag}${i + 1}` } : { role: item.role, text: item.text, toolUses: [], handle: `${tag}${i + 1}` }))

test('a version holds what the edit took away, whole, and nothing it kept', () => {
  const version = versionOf(ABOUT, HELD, EDIT)
  // A place for each message; the ones kept, and thinking, are not copied.
  expect(version.before.map(m => (m === null ? null : m.handle))).toEqual([null, null, null, 'h4', 'h5', null, 'h7', 'h8', null])
  expect(backOf(version)).toBe(4)
  // Each with the engine's name for it and enough to build it again: its tool call is a tool call.
  expect(version.before[3]).toEqual({ handle: 'h4', role: 'assistant', text: '', toolUses: [{ tool_use_id: 't1', tool: 'Bash', input: { command: 'echo t1' } }] })
  expect(version.before[4]?.toolResults).toEqual([{ tool_use_id: 't1', text: 'a page of grep' }])
  // What it became, by the messages that say something: the task, a reply, the note, a reply.
  expect(version.after).toEqual([0, 2, -1, 8])
})

test('an undo puts the messages back in their places, with what was said since after them', () => {
  const version = versionOf(ABOUT, HELD, EDIT)
  // The turn ended; the engine holds the edit under new handles, and two more messages came.
  const now = [...after(HELD, EDIT, 'n'), user('Fix it.', 'n6'), says('Fixed.', 'n7')]
  const back = restore(version, now)
  // Kept messages are the engine's own, as it holds them now — the thinking
  // before a reply with it; the four that were taken away under their old
  // handles; the note gone; the thinking that stood before a removed call is
  // not brought back, since the engine would return it empty.
  expect(names(back ?? [])).toEqual(['n1', 'n2', 'n3', 'h4', 'h5', 'h7', 'h8', 'n5', 'n6', 'n7'])
  // The tool calls are whole again.
  expect(back?.[3]?.toolUses[0]?.tool_use_id).toBe('t1')
  expect(back?.[4]?.toolResults?.[0]?.text).toBe('a page of grep')
})

test('an undo is refused over a conversation that is not the one the edit made', () => {
  const version = versionOf(ABOUT, HELD, EDIT)
  // Summarized since: nothing to put the messages back into.
  expect(restore(version, [user('Summary written by the engine.', 's1')])).toBeNull()
  // The note reworded since, by another edit that was not undone first.
  const reworded = after(HELD, EDIT, 'n').map(m => (m.text.startsWith('[context note]') ? { ...m, text: '[context note]\nSomething else.' } : m))
  expect(restore(version, reworded)).toBeNull()
  // A space the engine trimmed is not a different conversation.
  const trimmed = after(HELD, EDIT, 'n').map(m => ({ ...m, text: `${m.text}\n` }))
  expect(restore(version, trimmed)).not.toBeNull()
})

test('several versions back: each edit undone over what the one after it left', () => {
  const first = versionOf(ABOUT, HELD, EDIT)
  const one = [...after(HELD, EDIT, 'a'), user('Fix it.', 'a6'), calls('t3', 'a7'), result('t3', 'the patch', 'a8'), says('Fixed.', 'a9')]
  // A second edit: the note, the reply after it, and the patch all become one line.
  const second: Item[] = [{ row: 0 }, { row: 1 }, { row: 2 }, { role: 'user', text: '[context note]\nFound at parser.py:142 and fixed.' }, { row: 5 }, { row: 8 }]
  const v2 = versionOf({ ...ABOUT, n: 2 }, one, second)
  expect(v2.before.map(m => (m === null ? null : m.handle))).toEqual([null, null, null, 'a4', 'a5', null, 'a7', 'a8', null])
  const two = [...after(one, second, 'b'), user('Thanks.', 'b7')]

  // One back: the conversation as the first edit left it, and what came after.
  const once = unwind([v2], two)
  expect(once.done).toBe(1)
  expect(names(once.list)).toEqual(['b1', 'b2', 'b3', 'a4', 'a5', 'b5', 'a7', 'a8', 'b6', 'b7'])
  // Two back, in one go: the first edit is undone over that, and its four messages return too.
  const twice = unwind([v2, first], two)
  expect(twice).toMatchObject({ done: 2, back: 8, isGone: false })
  expect(names(twice.list)).toEqual(['b1', 'b2', 'b3', 'h4', 'h5', 'h7', 'h8', 'a5', 'b5', 'a7', 'a8', 'b6', 'b7'])
  // In the wrong order nothing fits, and nothing is done.
  expect(unwind([first, v2], two)).toMatchObject({ done: 0, isGone: true })
  // The older one alone does not fit either: the newer edit rewrote what it made.
  expect(unwind([first], two).done).toBe(0)
})

test('the print is of messages that say something: thinking coming or going does not change it', () => {
  expect(printOf([HELD[0] as Saved, HELD[2] as Saved])).toBe(printOf([HELD[0] as Saved, thinks('x'), HELD[2] as Saved]))
  expect(printOf([HELD[0] as Saved, HELD[2] as Saved])).not.toBe(printOf([HELD[2] as Saved, HELD[0] as Saved]))
})
