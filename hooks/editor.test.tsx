import { expect, test } from 'claude-code/testing'

import { pieces as theirs } from './context'
import { backspace, insert, layout, pieces, remove, rowOf, start, vertical, vim, wrap, type Ask, type Vim } from './editor'

test('a line wider than the room is broken at its spaces, and nothing of it is lost', () => {
  const line = '- Lead with the answer. No preamble, no restating my question.'
  const rows = wrap(line, 24)
  expect(rows.map(r => r.text)).toEqual(['- Lead with the answer. ', 'No preamble, no ', 'restating my question.'])
  // The rows put together are the line: an editor that wraps must not edit.
  expect(rows.map(r => r.text).join('')).toBe(line)
  expect(rows.map(r => r.start)).toEqual([0, 24, 40])
  // A word longer than the room is cut where the room ends.
  expect(wrap('https://example.com/a/very/long/path', 10).map(r => r.text)).toEqual(['https://ex', 'ample.com/', 'a/very/lon', 'g/path'])
  expect(wrap('', 10)).toEqual([{ start: 0, text: '' }])
})

test('typing, Enter, backspace and delete change the text the way they do anywhere', () => {
  const at = (lines: string[], row: number, col: number) => ({ lines, row, col })
  expect(insert(at(['ab'], 0, 1), 'X')).toEqual({ lines: ['aXb'], row: 0, col: 2 })
  // Enter splits the line; a paste with lines in it lands as lines.
  expect(insert(at(['ab'], 0, 1), '\n')).toEqual({ lines: ['a', 'b'], row: 1, col: 0 })
  expect(insert(at(['ab'], 0, 1), 'one\ntwo\nthree')).toEqual({ lines: ['aone', 'two', 'threeb'], row: 2, col: 5 })
  // Backspace at the start of a line joins it to the one above.
  expect(backspace(at(['ab', 'cd'], 1, 0))).toEqual({ lines: ['abcd'], row: 0, col: 2 })
  expect(backspace(at(['ab'], 0, 2))).toEqual({ lines: ['a'], row: 0, col: 1 })
  expect(backspace(at(['ab'], 0, 0))).toEqual({ lines: ['ab'], row: 0, col: 0 })
  // Delete at the end of a line joins the one below to it.
  expect(remove(at(['ab', 'cd'], 0, 2))).toEqual({ lines: ['abcd'], row: 0, col: 2 })
  expect(remove(at(['ab'], 0, 0))).toEqual({ lines: ['b'], row: 0, col: 0 })
  expect(remove(at(['ab'], 0, 2))).toEqual({ lines: ['ab'], row: 0, col: 2 })
})

test('up and down move by the rows on screen, through a wrapped line, keeping to their column', () => {
  const lines = ['short', 'a long line that wraps onto a second row here', 'end']
  const rows = layout(lines, 20)
  expect(rows.map(r => r.text)).toEqual(['short', 'a long line that ', 'wraps onto a second ', 'row here', 'end'])
  // From the first line down into the long one, then down within it.
  let s = vertical({ lines, row: 0, col: 3 }, 1, 20)
  expect([s.row, s.col]).toEqual([1, 3])
  s = vertical(s, 1, 20)
  expect([s.row, s.col]).toEqual([1, 20])
  // Through a row shorter than the column, and back out to it.
  s = vertical({ lines, row: 1, col: 30 }, 2, 20)
  expect([s.row, s.col]).toEqual([2, 3])
  s = vertical(s, -2, 20)
  expect([s.row, s.col]).toEqual([1, 30])
  // The cursor at a row's end is on the next row, except at the line's end.
  expect(rowOf(rows, 1, 17)).toBe(2)
  expect(rowOf(rows, 1, lines[1]?.length ?? 0)).toBe(3)
  expect(rowOf(rows, 2, 3)).toBe(4)
})

// ── vi

const ROOM = { width: 60, tall: 10, now: 1_000 }
/** Type keys, one a character; names in angle brackets: <ret> <bs> <c-r> <c-d>. */
function type(s: Vim, keys: string, isDirty = false): { s: Vim; asks: Ask[] } {
  const asks: Ask[] = []
  let now = ROOM.now
  for (const k of keys.match(/<[^>]+>|[\s\S]/g) ?? []) {
    now += 50
    const key =
      k === '<ret>' ? { key: 'return' } : k === '<bs>' ? { key: 'backspace' } : k === '<down>' ? { key: 'down' } : k === ' ' ? { key: 'space' } : /^<c-(.)>$/.test(k) ? { key: k[3] ?? '', ctrl: true as const } : { key: k }
    const out = vim(s, key, { ...ROOM, now }, isDirty)
    s = out.s
    if (out.ask !== undefined) asks.push(out.ask)
  }
  return { s, asks }
}
const at = (s: Vim) => [s.row, s.col]
const TEXT = ['[[CTX_TURN 1 role=assistant]]', 'Bash {"command":"cat a.txt"}', '', '[[CTX_TURN 2 role=tool]]', 'alpha beta, gamma', 'second line', '', '[[CTX_TURN 3 role=assistant]]', 'done']

test('it opens in normal mode: letters move, and nothing is typed until asked', () => {
  let { s } = type(start([...TEXT]), 'jjl')
  expect(s.lines).toEqual(TEXT)
  expect(s.mode).toBe('normal')
  expect(at(s)).toEqual([2, 0])
  // Words, line ends, the file's ends, a line by number.
  s = type(start([...TEXT], 4), 'w').s
  expect(at(s)).toEqual([4, 6])
  s = type(s, 'w').s
  expect(at(s)).toEqual([4, 10])
  s = type(s, 'b').s
  expect(at(s)).toEqual([4, 6])
  s = type(s, 'e').s
  expect(at(s)).toEqual([4, 9])
  s = type(s, '$').s
  expect(at(s)).toEqual([4, 16])
  s = type(s, '0').s
  expect(at(s)).toEqual([4, 0])
  expect(at(type(s, 'G').s)).toEqual([8, 0])
  expect(at(type(s, 'gg').s)).toEqual([0, 0])
  expect(at(type(s, '6G').s)).toEqual([5, 0])
  expect(at(type(s, ':2<ret>').s)).toEqual([1, 0])
  // A screen at a time, by the keys a keyboard has for it and by vi's.
  const long = start(Array.from({ length: 40 }, (_, i) => `line ${i + 1}`))
  expect(vim(long, { key: 'pagedown' }, ROOM).s.row).toBe(9)
  expect(type(long, '<c-d>').s.row).toBe(5)
  expect(type(long, '<c-f><c-f><c-b>').s.row).toBe(9)
  // From turn to turn: what a mirror is made of.
  expect(at(type(start([...TEXT]), ']]').s)).toEqual([3, 0])
  expect(at(type(start([...TEXT]), '2]]').s)).toEqual([7, 0])
  expect(at(type(start([...TEXT], 8), '[[').s)).toEqual([7, 0])
  expect(at(type(start([...TEXT], 8), '[[[[').s)).toEqual([3, 0])
})

test('insert mode types; jk leaves it, since Escape never reaches a pane', () => {
  let { s } = type(start(['abc']), 'ix')
  expect(s.mode).toBe('insert')
  expect(s.lines).toEqual(['xabc'])
  s = type(s, 'jk').s
  expect(s.mode).toBe('normal')
  expect(s.lines).toEqual(['xabc'])
  expect(at(s)).toEqual([0, 0])
  // A j and a k that are text — typed apart — stay text.
  const slow = vim(vim(type(start(['']), 'i').s, { key: 'j' }, { ...ROOM, now: 1_000 }).s, { key: 'k' }, { ...ROOM, now: 5_000 }).s
  expect(slow.lines).toEqual(['jk'])
  expect(slow.mode).toBe('insert')
  // The ways in: after, at the ends, on a new line below and above.
  expect(type(start(['abc']), 'aXjk').s.lines).toEqual(['aXbc'])
  expect(type(start(['abc']), 'AXjk').s.lines).toEqual(['abcX'])
  expect(type(start(['  abc']), 'IXjk').s.lines).toEqual(['  Xabc'])
  expect(type(start(['abc']), 'oXjk').s.lines).toEqual(['abc', 'X'])
  expect(type(start(['abc']), 'OXjk').s.lines).toEqual(['X', 'abc'])
  expect(type(start(['abc']), 'ione<ret>two<bs>jk').s.lines).toEqual(['one', 'twabc'])
})

test('operators take a motion, a count, or the line: d, c and y, with p to put back', () => {
  // A line, three lines, and back again.
  let s = type(start([...TEXT], 4), 'dd').s
  expect(s.lines[4]).toBe('second line')
  expect(s.reg).toEqual(['alpha beta, gamma'])
  s = type(s, 'p').s
  expect(s.lines.slice(4, 6)).toEqual(['second line', 'alpha beta, gamma'])
  expect(type(start([...TEXT]), '3dd').s.lines).toEqual(TEXT.slice(3))
  expect(type(start([...TEXT], 3), 'yyP').s.lines.slice(3, 5)).toEqual(['[[CTX_TURN 2 role=tool]]', '[[CTX_TURN 2 role=tool]]'])
  // Words and line ends.
  expect(type(start(['alpha beta, gamma']), 'dw').s.lines).toEqual(['beta, gamma'])
  expect(type(start(['alpha beta, gamma']), '2dw').s.lines).toEqual([', gamma'])
  expect(type(start(['alpha beta, gamma']), 'wD').s.lines).toEqual(['alpha '])
  expect(type(start(['alpha beta, gamma']), 'cwonejk').s.lines).toEqual(['one beta, gamma'])
  expect(type(start(['alpha beta, gamma']), 'wCtwojk').s.lines).toEqual(['alpha two'])
  expect(type(start(['alpha beta']), 'xxp').s.lines).toEqual(['plha beta'])
  expect(type(start(['alpha', 'beta']), 'dwx').s.lines).toEqual(['', 'beta'])
  expect(type(start(['abc']), 'lrX').s.lines).toEqual(['aXc'])
  expect(type(start(['one', '  two', 'three']), 'J').s.lines).toEqual(['one two', 'three'])
  // A whole turn, which is the edit a conversation is given most: from its
  // header to the line before the next one. And to the end of the file.
  expect(type(start([...TEXT], 3), 'd]]').s.lines).toEqual([...TEXT.slice(0, 3), ...TEXT.slice(7)])
  expect(type(start([...TEXT], 3), 'dG').s.lines).toEqual(TEXT.slice(0, 3))
  expect(type(start([...TEXT], 3), 'dj').s.lines).toEqual([...TEXT.slice(0, 3), ...TEXT.slice(5)])
  // The same by sight: V, down to where it should end, and d — or c, to write a note in its place.
  const picked = type(start([...TEXT], 3), 'Vjj')
  expect(picked.s.mode).toBe('visual')
  expect(type(picked.s, 'd').s.lines).toEqual([...TEXT.slice(0, 3), ...TEXT.slice(6)])
  expect(type(start([...TEXT], 4), 'Vjc[output removed]jk').s.lines).toEqual([...TEXT.slice(0, 4), '[output removed]', ...TEXT.slice(6)])
})

test('keys that arrive together are the keys they are: dd in one event deletes a line, jk leaves insert mode, and a paste is still text', () => {
  const one = (s: Vim, key: string) => vim(s, { key }, ROOM).s
  expect(one(start([...TEXT], 4), 'dd').lines[4]).toBe('second line')
  expect(one(start([...TEXT], 4), '2dd').lines.length).toBe(TEXT.length - 2)
  expect(one(start([...TEXT]), ']]').row).toBe(3)
  expect(vim(start([...TEXT]), { key: ':wq\n' }, ROOM).ask).toBe('savequit')
  const typing = one(start(['abc']), 'i')
  expect(one(typing, 'jk').mode).toBe('normal')
  expect(one(typing, 'jk').lines).toEqual(['abc'])
  // A paste into insert mode goes in whole, lines and all — even one with a j and a k in it.
  expect(one(typing, 'jack\nand jill').lines).toEqual(['jack', 'and jillabc'])
  expect(one(typing, 'jack\nand jill').mode).toBe('insert')
})

test('u takes a change back and ctrl+r gives it again; an insert is one change', () => {
  let s = type(start([...TEXT], 4), 'ddix yjkdd').s
  expect(s.lines.length).toBe(TEXT.length - 2)
  s = type(s, 'u').s
  expect(s.lines[4]).toBe('x ysecond line')
  s = type(s, 'u').s
  expect(s.lines[4]).toBe('second line')
  s = type(s, 'u').s
  expect(s.lines).toEqual(TEXT)
  expect(type(s, 'u').s.note).toBe('already at the oldest change')
  s = type(s, '<c-r>').s
  expect(s.lines[4]).toBe('second line')
})

test('/ finds, n and N go on and back; : saves and leaves, and :q minds what is not saved', () => {
  let s = type(start([...TEXT]), '/role=<ret>').s
  expect(at(s)).toEqual([0, 13])
  s = type(s, 'n').s
  expect(at(s)).toEqual([3, 13])
  s = type(s, 'n').s
  expect(at(s)).toEqual([7, 13])
  // Round the end of the file, and back the other way.
  s = type(s, 'n').s
  expect(at(s)).toEqual([0, 13])
  expect(at(type(s, 'N').s)).toEqual([7, 13])
  expect(type(s, '/nowhere<ret>').s.note).toBe('not found: nowhere')
  // What is asked of the hooks module, which is who can save and close.
  expect(type(s, ':w<ret>').asks).toEqual(['save'])
  expect(type(s, ':wq<ret>').asks).toEqual(['savequit'])
  expect(type(s, 'ZZ').asks).toEqual(['savequit'])
  expect(type(s, ':q<ret>').asks).toEqual(['quit'])
  expect(type(s, ':q!<ret>').asks).toEqual(['discard'])
  expect(type(s, '<c-s>').asks).toEqual(['save'])
  const unsaved = type(s, ':q<ret>', true)
  expect(unsaved.asks).toEqual([])
  expect(unsaved.s.note).toBe('not saved — :wq saves and leaves, :q! leaves it unsaved')
  // Backspace on an empty line leaves the command line, since Escape cannot.
  expect(type(s, ':<bs>').s.mode).toBe('normal')
})

test('a long text crosses in pieces: each under what a drawing module may be handed, none of the text lost, and cut the same way on both sides', () => {
  const plain = 'a line of a conversation\n'.repeat(20_000)
  const cut = pieces(plain)
  expect(cut.length).toBeGreaterThan(5)
  expect(cut.join('')).toBe(plain)
  expect(cut.every(piece => JSON.stringify(piece).length <= 80_000)).toBe(true)
  // Quotes and escape codes are more than a character each once written out: the pieces are cut by that.
  const escaped = '\u001b[31m"quoted"\u001b[0m\\path\n'.repeat(8_000)
  const tight = pieces(escaped)
  expect(tight.join('')).toBe(escaped)
  expect(tight.every(piece => JSON.stringify(piece).length <= 80_000)).toBe(true)
  // A character of two halves is not cut in two.
  const wide = '😀'.repeat(50_000)
  expect(pieces(wide).every(piece => !/[\ud800-\udbff]$/.test(piece))).toBe(true)
  expect(pieces(wide).join('')).toBe(wide)
  expect(pieces('')).toEqual([''])
  // The hooks module cuts as the editor does.
  expect(theirs(plain)).toEqual(cut)
  expect(theirs(escaped)).toEqual(tight)
})
