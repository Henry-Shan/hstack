import { expect, test } from 'claude-code/testing'

import { backspace, insert, layout, remove, rowOf, vertical, wrap } from './editor'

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
