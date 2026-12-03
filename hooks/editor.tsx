// The editor in the Context card: a text field of hstack's own.
//
// The surface has a text field, and the card first used it. It was the wrong
// tool three times over. Enter submitted it, so a new line needed a chord; it
// was emptied on every submit, which is how a file came to be saved empty;
// and a file with long lines — every CLAUDE.md has them — collapsed in it to
// one truncated line over a blank box. None of that can be changed from a
// plugin. A drawing module can be: this one keeps the text, wraps it to the
// room it is given, and reads the keys itself. Enter is a new line. Ctrl+S
// saves. The text is never out of sight and never replaced behind one's back.
//
// It runs on the drawing thread and has no engine to call: saving, and
// keeping what was typed, are asked of the hooks module by `post`.
//
// Its keys are vi's, as the person it was built for asked: it opens in normal
// mode, and `vim` below is the whole of it, a function from a state and a key
// to a state. One thing is not vi's and cannot be: Escape never reaches a
// drawing module — the surface takes it, to give the keys back — so insert
// mode is left with `jk`, the mapping people give vi for the same reason.

import type { ClientModule } from 'claude-code'

export type EditorProps = {
  path: string
  /**
   * The file as the hooks module last knew it — where it can be handed over
   * whole. A drawing module is given a hundred thousand characters at most,
   * and a conversation's mirror runs to several times that: a longer text
   * comes in pieces instead (`total`, `part`), and goes back in pieces.
   */
  text?: string
  /** How many pieces a long text comes in. */
  total?: number
  /** The piece being handed over now; absent once they have all been taken. */
  part?: { index: number; text: string }
  /** How many pieces of a save the hooks module has taken so far; 0 with none under way. */
  got?: number
  /** Changes when the text here must be taken afresh: the file was opened, re-read, or a save undone. */
  loaded: number
  /** Changes when a save landed: what is on screen is what is on disk. */
  saved: number
  /** What was typed and not saved, from before: shown instead of `text` when opened. */
  draft?: string
  /** The room the hooks module is giving it, for the first drawing: the surface has not measured yet. */
  columns: number
  rows: number
  /** Where to open: the first line that begins with this is put at the top, with the cursor on it. */
  seek?: string
  /** How many times the surface has taken the keys from the editor (Escape): a change puts it in normal mode. */
  left?: number
  /** The rows the wheel has asked for, summed by the hooks module: the editor moves its window by what is new. */
  wheel?: number
  /** The text is a record, to be read: nothing typed changes it, so there is never anything unsaved to be stuck on. */
  isReadOnly?: true
}

/** Where the text was before a change: what `u` goes back to. */
type Snap = { lines: string[]; row: number; col: number }

/** The editor as vi keeps it: the text, the cursor, the mode, and what a command in progress has so far. */
export type Vim = {
  lines: string[]
  /** The cursor: which line, and how many characters into it. */
  row: number
  col: number
  /** The column the cursor wants when moving up and down through shorter rows. */
  want?: number
  mode: 'normal' | 'insert' | 'visual' | 'command' | 'search'
  /** The keys of a command not yet complete: a count, an operator, a `g`. */
  pending: string
  /** What has been typed after `:` or `/`. */
  cmd: string
  /** Visual mode's other end: the line it was started on. */
  anchor: number
  /** What was last deleted or yanked, and whether as whole lines. */
  reg: string[]
  isRegLines: boolean
  undo: Snap[]
  redo: Snap[]
  /** The last search. */
  find: string
  /** One line said back: a search that found nothing, a quit refused. */
  note: string
  /** When a `j` was typed in insert mode, for `jk`. */
  jAt: number
}

type State = Vim & {
  path: string
  loaded: number
  saved: number
  /** The first visual row on screen. */
  top: number
  isDirty: boolean
  /** How many times the surface took the keys away (Escape), as the hooks module counts them. */
  left: number
  /** The wheel's sum when it was last followed. */
  wheel: number
  /** A long text is still arriving: the pieces so far, and the place to come back to when it is one that was being read. */
  isReading?: boolean
  parts?: string[]
  back?: { row: number; col: number; top: number }
  /** A long text is on its way back to be saved: its pieces, and the next to send. */
  out?: { chunks: string[]; next: number }
}

/** What goes across in one piece, as it counts once written out: under the hundred thousand a drawing module may be handed or may post. */
const PIECE = 80_000

/** A text as the pieces it crosses in. Cut by what each comes to written out, since a quote or an escape code is more than one character there. */
export function pieces(text: string, most = PIECE): string[] {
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

type Row = { line: number; start: number; text: string }

/** One line as the rows it takes at a width: broken at spaces where it can be. */
export function wrap(line: string, width: number): { start: number; text: string }[] {
  const w = Math.max(4, width)
  const rows: { start: number; text: string }[] = []
  let start = 0
  while (line.length - start > w) {
    const space = line.lastIndexOf(' ', start + w - 1)
    // A word longer than the row is cut; otherwise the space ends the row.
    const cut = space > start ? space + 1 : start + w
    rows.push({ start, text: line.slice(start, cut) })
    start = cut
  }
  rows.push({ start, text: line.slice(start) })
  return rows
}

/** Every line's rows, in order. */
export function layout(lines: readonly string[], width: number): Row[] {
  const rows: Row[] = []
  lines.forEach((line, i) => {
    for (const r of wrap(line, width)) rows.push({ line: i, start: r.start, text: r.text })
  })
  return rows
}

/** Which visual row the cursor is on. */
export function rowOf(rows: readonly Row[], row: number, col: number): number {
  let found = 0
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (r === undefined || r.line !== row) continue
    found = i
    // The end of a row belongs to the next one, except at the line's end.
    const next = rows[i + 1]
    if (col < r.start + r.text.length || next === undefined || next.line !== row) break
  }
  return found
}

type Edit = Pick<Vim, 'lines' | 'row' | 'col'> & { want?: number }

/** Put text in at the cursor: a letter, or a paste with lines in it. */
export function insert(s: Edit, text: string): Edit {
  const line = s.lines[s.row] ?? ''
  const parts = text.replace(/\r\n?/g, '\n').split('\n')
  const head = line.slice(0, s.col)
  const tail = line.slice(s.col)
  const first = parts[0] ?? ''
  if (parts.length === 1) return { lines: [...s.lines.slice(0, s.row), head + first + tail, ...s.lines.slice(s.row + 1)], row: s.row, col: s.col + first.length }
  const last = parts[parts.length - 1] ?? ''
  const middle = parts.slice(1, -1)
  return { lines: [...s.lines.slice(0, s.row), head + first, ...middle, last + tail, ...s.lines.slice(s.row + 1)], row: s.row + parts.length - 1, col: last.length }
}

/** Take out the character before the cursor, or join this line to the one above. */
export function backspace(s: Edit): Edit {
  const line = s.lines[s.row] ?? ''
  if (s.col > 0) return { lines: [...s.lines.slice(0, s.row), line.slice(0, s.col - 1) + line.slice(s.col), ...s.lines.slice(s.row + 1)], row: s.row, col: s.col - 1 }
  if (s.row === 0) return { lines: [...s.lines], row: 0, col: 0 }
  const above = s.lines[s.row - 1] ?? ''
  return { lines: [...s.lines.slice(0, s.row - 1), above + line, ...s.lines.slice(s.row + 1)], row: s.row - 1, col: above.length }
}

/** Take out the character under the cursor, or join the line below to this one. */
export function remove(s: Edit): Edit {
  const line = s.lines[s.row] ?? ''
  if (s.col < line.length) return { lines: [...s.lines.slice(0, s.row), line.slice(0, s.col) + line.slice(s.col + 1), ...s.lines.slice(s.row + 1)], row: s.row, col: s.col }
  if (s.row >= s.lines.length - 1) return { lines: [...s.lines], row: s.row, col: s.col }
  return { lines: [...s.lines.slice(0, s.row), line + (s.lines[s.row + 1] ?? ''), ...s.lines.slice(s.row + 2)], row: s.row, col: s.col }
}

/** Move the cursor by visual rows, keeping to the column it started in. */
export function vertical(s: Edit, by: number, width: number): Edit {
  const rows = layout(s.lines, width)
  const at = rowOf(rows, s.row, s.col)
  const here = rows[at]
  const x = s.want ?? (here === undefined ? 0 : s.col - here.start)
  const to = rows[Math.max(0, Math.min(rows.length - 1, at + by))]
  if (to === undefined) return s
  // Not past the row's last character, unless the row ends its line.
  const isLast = to.start + to.text.length >= (s.lines[to.line] ?? '').length
  const most = isLast ? to.text.length : Math.max(0, to.text.length - 1)
  return { lines: s.lines, row: to.line, col: to.start + Math.min(x, most), want: x }
}

const NAMED = new Set(['up', 'down', 'left', 'right', 'return', 'enter', 'tab', 'backspace', 'delete', 'pageup', 'pagedown', 'home', 'end', 'escape', 'space', 'insert'])

// ── vi

/** A fresh editor on a text, in normal mode. */
export function start(lines: string[], row = 0): Vim {
  return { lines, row, col: 0, mode: 'normal', pending: '', cmd: '', anchor: row, reg: [], isRegLines: false, undo: [], redo: [], find: '', note: '', jAt: 0 }
}

type Key = { key: string; ctrl?: true; shift?: true; meta?: true }
type Room = { width: number; tall: number; now: number }
/** What a key asks of the hooks module, when it asks anything: `:w`, `:q`, `:wq`, `:q!`. */
export type Ask = 'save' | 'quit' | 'savequit' | 'discard'
type Pos = { row: number; col: number }
/** Where a motion ends, and how an operator takes it: whole lines, or through the last character. */
type Target = Pos & { isLines?: boolean; isInclusive?: boolean; want?: number }

const HEADER = '[[CTX_TURN '
const kind = (ch: string | undefined): number => (ch === undefined || ch === '' ? -1 : /\s/.test(ch) ? 0 : /[A-Za-z0-9_]/.test(ch) ? 1 : 2)
const lineAt = (lines: readonly string[], row: number): string => lines[row] ?? ''
const indent = (line: string): number => Math.max(0, line.search(/\S/))
const clampRow = (lines: readonly string[], row: number): number => Math.max(0, Math.min(lines.length - 1, row))

function wordAfter(lines: readonly string[], at: Pos): Pos {
  let { row, col } = at
  let line = lineAt(lines, row)
  const k = kind(line[col])
  if (k > 0) while (col < line.length && kind(line[col]) === k) col += 1
  for (;;) {
    while (col < line.length && kind(line[col]) === 0) col += 1
    if (col < line.length) return { row, col }
    if (row >= lines.length - 1) return { row, col: line.length }
    row += 1
    line = lineAt(lines, row)
    col = 0
    if (line.length === 0) return { row, col: 0 }
  }
}

function wordBefore(lines: readonly string[], at: Pos): Pos {
  let { row, col } = at
  for (;;) {
    if (col === 0) {
      if (row === 0) return { row: 0, col: 0 }
      row -= 1
      col = lineAt(lines, row).length
      if (col === 0) return { row, col: 0 }
    }
    const line = lineAt(lines, row)
    col -= 1
    while (col > 0 && kind(line[col]) === 0) col -= 1
    if (kind(line[col]) === 0) {
      col = 0
      continue
    }
    const k = kind(line[col])
    while (col > 0 && kind(line[col - 1]) === k) col -= 1
    return { row, col }
  }
}

function wordEnd(lines: readonly string[], at: Pos): Pos {
  let { row, col } = at
  let line = lineAt(lines, row)
  col += 1
  for (;;) {
    while (col < line.length && kind(line[col]) === 0) col += 1
    if (col < line.length) break
    if (row >= lines.length - 1) return { row, col: Math.max(0, line.length - 1) }
    row += 1
    line = lineAt(lines, row)
    col = 0
  }
  const k = kind(line[col])
  while (col + 1 < line.length && kind(line[col + 1]) === k) col += 1
  return { row, col }
}

/** Where a motion takes the cursor from where it is; undefined for a key that is no motion. */
export function motion(s: Vim, m: string, n: number | undefined, room: Room): Target | undefined {
  const times = Math.max(1, n ?? 1)
  const { lines } = s
  const here = lineAt(lines, s.row)
  let at: Pos = { row: s.row, col: s.col }
  switch (m) {
    case 'h':
      return { row: s.row, col: Math.max(0, s.col - times) }
    case 'l':
      return { row: s.row, col: Math.min(here.length, s.col + times) }
    case 'j':
    case 'k': {
      // By the rows on screen, as the arrows go: a tool's output is one long
      // line more often than not. An operator takes whole lines either way.
      let e: Edit = { lines, row: s.row, col: s.col, ...(s.want !== undefined ? { want: s.want } : {}) }
      for (let i = 0; i < times; i += 1) e = vertical(e, m === 'j' ? 1 : -1, room.width)
      return { row: e.row, col: e.col, isLines: true, ...(e.want !== undefined ? { want: e.want } : {}) }
    }
    case '0':
      return { row: s.row, col: 0 }
    case '^':
      return { row: s.row, col: indent(here) }
    case '$':
      return { row: clampRow(lines, s.row + times - 1), col: Math.max(0, lineAt(lines, clampRow(lines, s.row + times - 1)).length - 1), isInclusive: true }
    case 'w':
      for (let i = 0; i < times; i += 1) at = wordAfter(lines, at)
      return at
    case 'b':
      for (let i = 0; i < times; i += 1) at = wordBefore(lines, at)
      return at
    case 'e':
      for (let i = 0; i < times; i += 1) at = wordEnd(lines, at)
      return { ...at, isInclusive: true }
    case 'G': {
      const row = clampRow(lines, n === undefined ? lines.length - 1 : n - 1)
      return { row, col: indent(lineAt(lines, row)), isLines: true }
    }
    case 'gg': {
      const row = clampRow(lines, n === undefined ? 0 : n - 1)
      return { row, col: indent(lineAt(lines, row)), isLines: true }
    }
    case '}':
    case '{': {
      let row = s.row
      for (let i = 0; i < times; i += 1) {
        const step = m === '}' ? 1 : -1
        row += step
        while (row > 0 && row < lines.length - 1 && lineAt(lines, row) !== '') row += step
        row = clampRow(lines, row)
      }
      return { row, col: 0, isLines: true }
    }
    case ']]':
    case '[[': {
      // From turn to turn: the lines a mirror's turns begin with.
      let row = s.row
      for (let i = 0; i < times; i += 1) {
        const step = m === ']]' ? 1 : -1
        let to = row + step
        while (to >= 0 && to < lines.length && !lineAt(lines, to).startsWith(HEADER)) to += step
        if (to < 0 || to >= lines.length) {
          row = m === ']]' ? lines.length - 1 : 0
          break
        }
        row = to
      }
      return { row, col: 0, isLines: true }
    }
    case 'ctrl+d':
    case 'ctrl+u':
    case 'ctrl+f':
    case 'ctrl+b': {
      const by = Math.max(1, m === 'ctrl+d' || m === 'ctrl+u' ? Math.floor(room.tall / 2) : room.tall - 1) * (m === 'ctrl+d' || m === 'ctrl+f' ? 1 : -1)
      const e = vertical({ lines, row: s.row, col: s.col }, by * times, room.width)
      return { row: e.row, col: e.col, isLines: true }
    }
    default:
      return undefined
  }
}

const snap = (s: Vim): Snap => ({ lines: s.lines, row: s.row, col: s.col })
/**
 * Before a change: what there was, kept for `u`.
 *
 * As many steps back as a text of this size can afford: a conversation's
 * mirror runs to hundreds of thousands of characters, and each step back is
 * the text as it stood.
 */
const kept = (s: Vim): Pick<Vim, 'undo' | 'redo'> => {
  const size = s.lines.reduce((n, line) => n + line.length + 1, 0)
  const depth = Math.max(8, Math.min(200, Math.floor(16_000_000 / Math.max(1, size))))
  return { undo: [...s.undo.slice(-(depth - 1)), snap(s)], redo: [] }
}
const normal = (s: Vim): Vim => {
  const most = Math.max(0, lineAt(s.lines, s.row).length - 1)
  const { want: _want, ...rest } = s
  return { ...rest, mode: 'normal', pending: '', cmd: '', col: Math.min(s.col, most) }
}

/** Take whole lines out, or copy them. */
function overLines(s: Vim, op: string, from: number, to: number): Vim {
  const a = Math.min(from, to)
  const b = Math.max(from, to)
  const taken = s.lines.slice(a, b + 1)
  if (op === 'y') return normal({ ...s, reg: taken, isRegLines: true, row: a, col: Math.min(s.col, Math.max(0, lineAt(s.lines, a).length - 1)) })
  if (op === 'c') {
    const lines = [...s.lines.slice(0, a), '', ...s.lines.slice(b + 1)]
    return { ...s, ...kept(s), lines, reg: taken, isRegLines: true, row: a, col: 0, mode: 'insert', pending: '' }
  }
  const left = [...s.lines.slice(0, a), ...s.lines.slice(b + 1)]
  const lines = left.length === 0 ? [''] : left
  const row = clampRow(lines, a)
  return normal({ ...s, ...kept(s), lines, reg: taken, isRegLines: true, row, col: indent(lineAt(lines, row)) })
}

/** Take a run of characters out, or copy it: from one place up to another, which may be lines apart. */
function overChars(s: Vim, op: string, from: Pos, to: Pos, isInclusive: boolean): Vim {
  let [a, b] = from.row < to.row || (from.row === to.row && from.col <= to.col) ? [from, to] : [to, from]
  if (isInclusive) b = { row: b.row, col: b.col + 1 }
  const first = lineAt(s.lines, a.row)
  const last = lineAt(s.lines, b.row)
  const taken = a.row === b.row ? [first.slice(a.col, b.col)] : [first.slice(a.col), ...s.lines.slice(a.row + 1, b.row), last.slice(0, b.col)]
  if (op === 'y') return normal({ ...s, reg: taken, isRegLines: false, row: a.row, col: a.col })
  const lines = [...s.lines.slice(0, a.row), first.slice(0, a.col) + last.slice(b.col), ...s.lines.slice(b.row + 1)]
  const next = { ...s, ...kept(s), lines, reg: taken, isRegLines: false, row: a.row, col: a.col }
  return op === 'c' ? { ...next, mode: 'insert', pending: '' } : normal(next)
}

/** Put the register back: lines under or over this one, characters after or at the cursor. */
function put(s: Vim, isBefore: boolean, times: number): Vim {
  if (s.reg.length === 0) return normal(s)
  if (s.isRegLines) {
    const at = isBefore ? s.row : s.row + 1
    const added = Array.from({ length: times }, () => s.reg).flat()
    const lines = [...s.lines.slice(0, at), ...added, ...s.lines.slice(at)]
    return normal({ ...s, ...kept(s), lines, row: at, col: indent(lineAt(lines, at)) })
  }
  const line = lineAt(s.lines, s.row)
  const col = isBefore || line.length === 0 ? s.col : s.col + 1
  const e = insert({ lines: s.lines, row: s.row, col }, Array.from({ length: times }, () => s.reg.join('\n')).join(''))
  return normal({ ...s, ...kept(s), lines: e.lines, row: e.row, col: Math.max(0, e.col - 1) })
}

/** The next place a text is found, from the cursor on and round again. */
function search(s: Vim, isBack: boolean): Vim {
  if (s.find === '') return normal(s)
  const needle = s.find.toLowerCase()
  const n = s.lines.length
  for (let i = 0; i <= n; i += 1) {
    const row = (((s.row + (isBack ? -i : i)) % n) + n) % n
    const line = lineAt(s.lines, row).toLowerCase()
    const col = isBack ? line.lastIndexOf(needle, i === 0 ? s.col - 1 : line.length) : line.indexOf(needle, i === 0 ? s.col + 1 : 0)
    if (i === 0 && isBack && s.col === 0) continue
    if (col >= 0) return normal({ ...s, row, col, note: '' })
  }
  return normal({ ...s, note: `not found: ${s.find}` })
}

const MOTIONS = new Set(['h', 'l', 'j', 'k', '0', '^', '$', 'w', 'b', 'e', 'G', 'gg', '}', '{', ']]', '[['])
const PREFIXES = new Set(['g', ']', '[', 'Z', 'r'])
const ARROWS: Record<string, string> = { left: 'h', right: 'l', up: 'k', down: 'j', backspace: 'h', home: '0', end: '$', pageup: 'ctrl+b', pagedown: 'ctrl+f', space: 'l' }

/** One key in normal or visual mode. */
function command(s: Vim, k: Key, room: Room): { s: Vim; ask?: Ask } {
  if (k.ctrl === true) {
    if (k.key === 'r') {
      const next = s.redo[s.redo.length - 1]
      return { s: next === undefined ? normal(s) : normal({ ...s, ...next, undo: [...s.undo, snap(s)], redo: s.redo.slice(0, -1) }) }
    }
    const paged = motion(s, `ctrl+${k.key}`, undefined, room)
    return { s: paged === undefined ? s : { ...s, row: paged.row, col: paged.col, pending: '' } }
  }
  const named = ARROWS[k.key]
  if (k.key === 'return' || k.key === 'enter') {
    const row = clampRow(s.lines, s.row + 1)
    return { s: { ...s, row, col: indent(lineAt(s.lines, row)), pending: '' } }
  }
  if (named === undefined && (NAMED.has(k.key) || k.key.length !== 1)) return { s: { ...s, pending: '' } }
  // Page Up and Page Down are whole commands, not letters to be read as one.
  if (named !== undefined && named.startsWith('ctrl+')) {
    const paged = motion(s, named, undefined, room)
    return { s: paged === undefined ? s : { ...s, row: paged.row, col: paged.col, pending: '' } }
  }
  // In visual mode d, c and y are whole commands: what they are over is picked already.
  if (s.mode === 'visual' && named === undefined && 'dxyc'.includes(k.key)) return { s: { ...overLines(s, k.key === 'x' ? 'd' : k.key, s.anchor, s.row), pending: '' } }
  const seq = s.pending + (named ?? k.key)
  const parts = /^([1-9]\d*)?(?:([dcy])([1-9]\d*)?)?(.*)$/.exec(seq) ?? []
  const n = parts[1] === undefined && parts[3] === undefined ? undefined : Number(parts[1] ?? 1) * Number(parts[3] ?? 1)
  const op = parts[2]
  const rest = parts[4] ?? ''
  const times = Math.max(1, n ?? 1)
  if (rest === '' || PREFIXES.has(rest)) return { s: { ...s, pending: seq, note: '' } }
  const done = (next: Vim, ask?: Ask) => ({ s: { ...next, pending: '' }, ...(ask !== undefined ? { ask } : {}) })

  // ── visual: the lines from where it began to here
  if (s.mode === 'visual') {
    if (rest === 'V' || rest === 'v') return done(normal(s))
    const to = motion(s, rest, n, room)
    return done(to === undefined ? s : { ...s, row: to.row, col: to.col, ...(to.want !== undefined ? { want: to.want } : {}) })
  }

  // ── an operator and what it is over
  if (op !== undefined) {
    if (rest === op) return done(overLines(s, op, s.row, s.row + times - 1 >= s.lines.length ? s.lines.length - 1 : s.row + times - 1))
    // `cw` changes to the end of the word, as it does in vi, not into the next one.
    const m = op === 'c' && rest === 'w' && kind(lineAt(s.lines, s.row)[s.col]) > 0 ? 'e' : rest
    let to = motion(s, m, n, room)
    if (to === undefined) return done(s)
    if (to.isLines === true) {
      // Up to a turn, or a blank line, is up to the line before it.
      const isUpTo = (m === ']]' || m === '}') && to.row > s.row && (lineAt(s.lines, to.row).startsWith(HEADER) || lineAt(s.lines, to.row) === '')
      const row = m === 'j' ? clampRow(s.lines, s.row + times) : m === 'k' ? clampRow(s.lines, s.row - times) : isUpTo ? to.row - 1 : to.row
      return done(overLines(s, op, s.row, row))
    }
    // `dw` at a line's last word stops at the line's end.
    if (m === 'w' && to.row > s.row) to = { row: s.row, col: lineAt(s.lines, s.row).length }
    return done(overChars(s, op, { row: s.row, col: s.col }, to, to.isInclusive === true))
  }

  // ── a motion
  if (MOTIONS.has(rest)) {
    const to = motion(s, rest, n, room)
    if (to === undefined) return done(s)
    const { want: _want, ...kept_ } = s
    const most = Math.max(0, lineAt(s.lines, to.row).length - 1)
    return done({ ...kept_, row: to.row, col: Math.min(to.col, most), ...(to.want !== undefined ? { want: to.want } : {}), note: '' })
  }

  const line = lineAt(s.lines, s.row)
  const into = (col: number, lines: string[] = s.lines, row: number = s.row): Vim => ({ ...s, ...kept(s), lines, row, col, mode: 'insert', pending: '', note: '' })
  switch (rest[0] === 'r' && rest.length === 2 ? 'r' : rest) {
    case 'i':
      return done(into(s.col))
    case 'a':
      return done(into(Math.min(line.length, s.col + 1)))
    case 'I':
      return done(into(indent(line)))
    case 'A':
      return done(into(line.length))
    case 'o':
      return done(into(0, [...s.lines.slice(0, s.row + 1), '', ...s.lines.slice(s.row + 1)], s.row + 1))
    case 'O':
      return done(into(0, [...s.lines.slice(0, s.row), '', ...s.lines.slice(s.row)], s.row))
    case 'x':
      return done(line.length === 0 ? s : overChars(s, 'd', { row: s.row, col: s.col }, { row: s.row, col: Math.min(line.length, s.col + times) }, false))
    case 'X':
      return done(s.col === 0 ? s : overChars(s, 'd', { row: s.row, col: Math.max(0, s.col - times) }, { row: s.row, col: s.col }, false))
    case 's':
      return done(overChars(s, 'c', { row: s.row, col: s.col }, { row: s.row, col: Math.min(line.length, s.col + times) }, false))
    case 'D':
      return done(overChars(s, 'd', { row: s.row, col: s.col }, { row: s.row, col: line.length }, false))
    case 'C':
      return done(overChars(s, 'c', { row: s.row, col: s.col }, { row: s.row, col: line.length }, false))
    case 'S':
      return done(overLines(s, 'c', s.row, s.row))
    case 'Y':
      return done(overLines(s, 'y', s.row, clampRow(s.lines, s.row + times - 1)))
    case 'p':
      return done(put(s, false, times))
    case 'P':
      return done(put(s, true, times))
    case 'J': {
      if (s.row >= s.lines.length - 1) return done(s)
      const below = lineAt(s.lines, s.row + 1).replace(/^\s+/, '')
      const joined = line.replace(/\s+$/, '') + (below === '' || line === '' ? '' : ' ') + below
      return done(normal({ ...s, ...kept(s), lines: [...s.lines.slice(0, s.row), joined, ...s.lines.slice(s.row + 2)], col: Math.max(0, line.replace(/\s+$/, '').length) }))
    }
    case 'r':
      return done(line.length === 0 ? s : normal({ ...s, ...kept(s), lines: [...s.lines.slice(0, s.row), line.slice(0, s.col) + (rest[1] ?? '') + line.slice(s.col + 1), ...s.lines.slice(s.row + 1)] }))
    case 'u': {
      const was = s.undo[s.undo.length - 1]
      return done(was === undefined ? { ...s, note: 'already at the oldest change' } : normal({ ...s, ...was, undo: s.undo.slice(0, -1), redo: [...s.redo, snap(s)] }))
    }
    case 'V':
      return done({ ...s, mode: 'visual', anchor: s.row, note: '' })
    case ':':
      return done({ ...s, mode: 'command', cmd: '', note: '' })
    case '/':
      return done({ ...s, mode: 'search', cmd: '', note: '' })
    case 'n':
      return done(search(s, false))
    case 'N':
      return done(search(s, true))
    case 'ZZ':
      return done(s, 'savequit')
    case 'ZQ':
      return done(s, 'discard')
    default:
      return done(s)
  }
}

/**
 * One key, in whatever mode: the state it leaves, and what it asks of the
 * hooks module when it asks anything.
 *
 * `isDirty` is the caller's to say — the text is not as it was last saved —
 * since `:q` minds it and only the caller knows.
 */
export function vim(s: Vim, k: Key, room: Room, isDirty = false): { s: Vim; ask?: Ask } {
  // Saving is the same key everywhere.
  if ((k.ctrl === true || k.meta === true) && k.key === 's') return { s, ask: 'save' }
  // Keys typed fast arrive together, as a paste does: `dd` as one event, not
  // two. Where a key is a command they are taken one at a time — the first
  // live run of this editor dropped every command of more than one letter.
  // In insert mode what arrives together is text, but for `jk` itself.
  if (k.key.length > 1 && !NAMED.has(k.key) && k.ctrl !== true && k.meta !== true && (s.mode !== 'insert' || k.key === 'jk')) {
    let out: { s: Vim; ask?: Ask } = { s }
    let now = room.now
    for (const ch of k.key) {
      now += 1
      const next = vim(out.s, { key: ch === '\n' || ch === '\r' ? 'return' : ch }, { ...room, now }, isDirty || out.s.lines !== s.lines)
      out = { s: next.s, ...(next.ask !== undefined ? { ask: next.ask } : out.ask !== undefined ? { ask: out.ask } : {}) }
    }
    return out
  }

  if (s.mode === 'insert') {
    if (k.ctrl === true || k.meta === true) return { s }
    const typed = (e: Edit, more: Partial<Vim> = {}): { s: Vim } => {
      const { want: _want, ...rest } = s
      return { s: { ...rest, ...e, jAt: 0, ...more } }
    }
    if (k.key === 'return' || k.key === 'enter') return typed(insert(s, '\n'))
    if (k.key === 'backspace') return typed(backspace(s))
    if (k.key === 'delete') return typed(remove(s))
    if (k.key === 'tab') return typed(insert(s, '  '))
    if (k.key === 'space') return typed(insert(s, ' '))
    if (k.key === 'left') return typed({ lines: s.lines, row: s.row, col: Math.max(0, s.col - 1) })
    if (k.key === 'right') return typed({ lines: s.lines, row: s.row, col: Math.min(lineAt(s.lines, s.row).length, s.col + 1) })
    if (k.key === 'up' || k.key === 'down') return { s: { ...s, ...vertical(s, k.key === 'up' ? -1 : 1, room.width), jAt: 0 } }
    if (k.key === 'home') return typed({ lines: s.lines, row: s.row, col: 0 })
    if (k.key === 'end') return typed({ lines: s.lines, row: s.row, col: lineAt(s.lines, s.row).length })
    if (NAMED.has(k.key)) return { s }
    // `jk`, typed as one: out of insert mode, and the j is not text.
    if (k.key === 'k' && s.jAt > 0 && room.now - s.jAt < 600 && lineAt(s.lines, s.row)[s.col - 1] === 'j') {
      const e = backspace(s)
      return { s: normal({ ...s, ...e, col: Math.max(0, e.col - 1), jAt: 0 }) }
    }
    // A letter — or several at once, which is a paste.
    return typed(insert(s, k.key), { jAt: k.key === 'j' ? room.now : 0 })
  }

  if (s.mode === 'command' || s.mode === 'search') {
    if (k.ctrl === true || k.meta === true) return { s }
    if (k.key === 'backspace') return { s: s.cmd === '' ? normal(s) : { ...s, cmd: s.cmd.slice(0, -1) } }
    if (k.key === 'space') return { s: { ...s, cmd: `${s.cmd} ` } }
    if (k.key !== 'return' && k.key !== 'enter') return { s: NAMED.has(k.key) ? s : { ...s, cmd: s.cmd + k.key } }
    if (s.mode === 'search') return { s: search({ ...s, find: s.cmd === '' ? s.find : s.cmd }, false) }
    const cmd = s.cmd.trim()
    const back = normal(s)
    if (cmd === 'w') return { s: back, ask: 'save' }
    if (cmd === 'wq' || cmd === 'x' || cmd === 'wq!') return { s: back, ask: 'savequit' }
    if (cmd === 'q!') return { s: back, ask: 'discard' }
    if (cmd === 'q') return isDirty ? { s: { ...back, note: 'not saved — :wq saves and leaves, :q! leaves it unsaved' } } : { s: back, ask: 'quit' }
    if (cmd === '$') return { s: { ...back, row: s.lines.length - 1, col: 0 } }
    if (/^\d+$/.test(cmd)) return { s: { ...back, row: clampRow(s.lines, Number(cmd) - 1), col: 0 } }
    return { s: cmd === '' ? back : { ...back, note: `not a command here: ${cmd}` } }
  }

  return command(s, k, room)
}

const Editor: ClientModule<EditorProps, State> = (props, surface) => {
  const { Box, Text, Button } = surface.elements
  const held = surface.state
  // Taken afresh when the file is opened or re-read; otherwise what is being
  // typed is the text, whatever the hooks module redraws around it.
  const base = { path: props.path, loaded: props.loaded, saved: props.saved, left: props.left ?? 0, wheel: props.wheel ?? 0 }
  /** The text, just opened: at the place asked for, where one was. */
  const opened = (text: string, draft?: string): State => {
    const lines = (draft ?? text).split('\n')
    // Opened at a place — a turn pressed in the card: that line leads
    // the window. A `top` past the cursor is brought back to it below.
    const found = props.seek !== undefined && props.seek !== '' ? lines.findIndex(line => line.startsWith(props.seek ?? '')) : -1
    return { ...start(lines, Math.max(0, found)), ...base, top: found > 0 ? Number.MAX_SAFE_INTEGER : 0, isDirty: draft !== undefined && draft !== text }
  }
  /** The text, read again under a reader: the new text, and the place in it kept. */
  const reopened = (text: string, back: { row: number; col: number; top: number }): State => {
    const lines = text.split('\n')
    const row = Math.max(0, Math.min(lines.length - 1, back.row))
    return { ...start(lines, row), ...base, col: Math.min(back.col, (lines[row] ?? '').length), top: back.top, isDirty: false }
  }
  /** A long text, not here yet. */
  const awaited = (back?: { row: number; col: number; top: number }): State => ({ ...start(['']), ...base, top: 0, isDirty: false, isReading: true, parts: [], ...(back !== undefined ? { back } : {}) })

  const isWhole = props.text !== undefined
  // Taken afresh when the file is opened; otherwise what is being typed is
  // the text, whatever the hooks module redraws around it.
  let s: State =
    held === undefined || held.path !== props.path
      ? isWhole ? opened(props.text ?? '', props.draft) : awaited()
      : held.loaded === props.loaded
        ? {
            ...held,
            saved: props.saved,
            isDirty: held.saved === props.saved ? held.isDirty : false,
            // Escape is the surface's: it takes the keys away. It is still the
            // key a hand reaches for to leave insert mode, so when the keys
            // come back the editor is in normal mode, as if it had heard it.
            ...(held.left !== (props.left ?? 0) ? { left: props.left ?? 0, mode: 'normal' as const, pending: '', cmd: '' } : {}),
          }
        : // The file was read again under a reader — a conversation's mirror is
          // rewritten at every request. The text is the new one; the place in
          // it is kept, where it was the top of the window that was being read.
          (() => {
            const back = held.isReading === true ? held.back : { row: held.row, col: held.col, top: held.top }
            return isWhole ? reopened(props.text ?? '', back ?? { row: 0, col: 0, top: 0 }) : awaited(back)
          })()

  // ── a long text, arriving
  if (s.isReading === true) {
    const have = s.parts ?? []
    const piece = props.part
    const total = Math.max(1, props.total ?? 1)
    if (piece !== undefined && piece.index === have.length) {
      const next = [...have, piece.text]
      surface.post({ kind: 'got', path: s.path, text: '', loaded: props.loaded, index: piece.index })
      s = next.length >= total ? (s.back !== undefined ? reopened(next.join(''), s.back) : opened(next.join(''))) : { ...s, parts: next }
      surface.setState(s)
    } else if (piece === undefined || piece.index > have.length || held === undefined) {
      // Nothing is coming, or not the piece that is next: asked for from the start.
      surface.post({ kind: 'need', path: s.path, text: '' })
      s = { ...s, parts: [] }
      surface.setState(s)
    }
    if (s.isReading === true) {
      return (
        <Box flexDirection="column">
          <Text dimColor>{`reading the text… ${(s.parts ?? []).length} of ${total} parts`}</Text>
        </Box>
      )
    }
  }

  // ── a long text, on its way back to be saved
  if (s.out !== undefined) {
    const got = props.got ?? 0
    if (s.out.next < s.out.chunks.length && got === s.out.next) {
      surface.post({ kind: 'part', path: s.path, text: s.out.chunks[s.out.next] ?? '', index: s.out.next, total: s.out.chunks.length })
      s = { ...s, out: { chunks: s.out.chunks, next: s.out.next + 1 } }
      surface.setState(s)
    } else if (s.out.next >= s.out.chunks.length && got === 0) {
      const { out: _out, ...rest } = s
      s = rest as State
      surface.setState(s)
    }
  }

  const width = Math.max(10, (surface.columns > 0 ? surface.columns : props.columns) - 1)
  // A row at the bottom is the editor's own: the mode, where one is, and how to leave.
  const tall = Math.max(3, (surface.rows > 0 ? surface.rows : props.rows) - 1)
  const rows = layout(s.lines, width)
  let at = rowOf(rows, s.row, s.col)
  let top = Math.max(0, Math.min(at < s.top ? at : at >= s.top + tall ? at - tall + 1 : s.top, Math.max(0, rows.length - 1)))
  // The wheel: the window moves by what the hooks module has heard since,
  // and the cursor comes with it where it would be left behind, as vi's does.
  const turned = (props.wheel ?? 0) - s.wheel
  if (turned !== 0) {
    top = Math.max(0, Math.min(Math.max(0, rows.length - tall), top + turned))
    const edge = at < top ? rows[top] : at >= top + tall ? rows[top + tall - 1] : undefined
    const { want: _want, ...rest } = s
    s = { ...rest, top, wheel: props.wheel ?? 0, ...(edge !== undefined ? { row: edge.line, col: edge.start } : {}) } as State
    at = rowOf(rows, s.row, s.col)
  }

  const text = (of: Vim = s) => of.lines.join('\n')
  /**
   * What a key asked of the hooks module, sent — and, for a save too long to
   * post in one, the pieces it will go in: the first now, the rest as each is
   * taken (`got`).
   */
  const asks = (ask: Ask | undefined, of: Vim, isDirty: boolean): State['out'] => {
    if (ask === undefined) return undefined
    if (ask === 'discard') return void surface.post({ kind: 'done', path: s.path, text: '', isDirty: false, isDiscarded: true })
    const whole = text(of)
    const isShort = whole.length < PIECE / 6 || JSON.stringify(whole).length <= PIECE
    if (ask === 'quit') return void surface.post({ kind: 'done', path: s.path, text: isShort ? whole : '', isDirty: isShort && isDirty })
    if (isShort) return void surface.post({ kind: ask, path: s.path, text: whole })
    const chunks = pieces(whole)
    surface.post({ kind: 'part', path: s.path, text: chunks[0] ?? '', index: 0, total: chunks.length, then: ask })
    return { chunks, next: 1 }
  }

  surface.onKey(e => {
    // A save on its way is not typed under.
    if (s.out !== undefined) return
    let out = vim(s, e, { width, tall, now: Date.now() }, s.isDirty)
    // A record is read, not written: a key that would change it, or begin
    // typing, does neither and says why; `:w` has nothing to save, and `:wq`
    // is `:q`. It was editable, and left a person with "not saved" on a text
    // that could not be saved.
    if (props.isReadOnly === true) {
      const isChange = out.s.lines !== s.lines || out.s.mode === 'insert'
      const ask = out.ask === 'save' ? undefined : out.ask === 'savequit' || out.ask === 'discard' ? ('quit' as const) : out.ask
      out = {
        s: isChange || out.ask === 'save' ? { ...out.s, lines: s.lines, row: s.row, col: s.col, mode: 'normal', pending: '', cmd: '', undo: s.undo, redo: s.redo, reg: s.reg, note: 'a record of what was sent: it is read here, and edited in conversation, turns or CLAUDE.md' } : out.s,
        ...(ask !== undefined ? { ask } : {}),
      }
    }
    const isDirty = s.isDirty || out.s.lines !== s.lines
    // Said once, when it becomes so: the hooks module does not take a text
    // with something unsaved in it out from under the person.
    if (isDirty && !s.isDirty && out.ask === undefined) surface.post({ kind: 'dirty', path: s.path, text: '' })
    const sending = asks(out.ask, out.s, isDirty)
    surface.setState({ ...s, ...out.s, top, isDirty, ...(out.s.want === undefined ? { want: undefined } : {}), ...(sending !== undefined ? { out: sending } : {}) } as State)
  })

  // A click puts the cursor where it lands.
  surface.onPointer(e => {
    if (e.type !== 'down') return
    const r = rows[Math.max(0, Math.min(rows.length - 1, top + Math.max(0, e.y)))]
    if (r === undefined || e.y >= tall) return
    const { want: _want, ...rest } = s
    surface.setState({ ...rest, top, row: r.line, col: r.start + Math.max(0, Math.min(r.text.length, e.x)), pending: '' } as State)
  })

  const shown = rows.slice(top, top + tall)
  const blanks = Math.max(0, tall - shown.length)
  const [from, to] = s.mode === 'visual' ? [Math.min(s.anchor, s.row), Math.max(s.anchor, s.row)] : [-1, -1]
  const said =
    s.out !== undefined ? `saving… ${Math.min(s.out.next, s.out.chunks.length)} of ${s.out.chunks.length} parts` :
    s.mode === 'command' ? `:${s.cmd}` : s.mode === 'search' ? `/${s.cmd}` : s.mode === 'insert' ? '-- INSERT --  jk leaves' : s.mode === 'visual' ? `-- VISUAL LINE --  ${to - from + 1} lines` : s.note !== '' ? s.note : s.pending
  return (
    <Box flexDirection="column">
      {shown.map((r, i) => {
        const isPicked = r.line >= from && r.line <= to
        if (top + i !== at || s.mode === 'command' || s.mode === 'search')
          return (
            <Text wrap="truncate-end" inverse={isPicked}>
              {r.text === '' ? ' ' : r.text}
            </Text>
          )
        const x = Math.max(0, Math.min(r.text.length, s.col - r.start))
        return (
          <Text wrap="truncate-end" inverse={isPicked}>
            {r.text.slice(0, x)}
            {/* A block in normal mode, a bar's worth — the same cell, underlined — where text goes in. */}
            <Text inverse={!isPicked} underline={s.mode === 'insert'}>
              {r.text.slice(x, x + 1) === '' ? ' ' : r.text.slice(x, x + 1)}
            </Text>
            {r.text.slice(x + 1)}
          </Text>
        )
      })}
      {Array.from({ length: blanks }, () => (
        <Text> </Text>
      ))}
      <Box flexDirection="row" gap={2}>
        <Box flexGrow={1} flexShrink={1}>
          <Text wrap="truncate-end" bold={s.mode !== 'normal'}>
            {said === '' ? ' ' : said}
          </Text>
        </Box>
        <Text dimColor>{`${s.row + 1}/${s.lines.length}${s.isDirty ? ' · not saved' : ''}`}</Text>
        {props.isReadOnly !== true && <Button
          key="save"
          label=":w save"
          plain
          dimColor
          onPress={() => {
            const sending = s.out === undefined ? asks('save', s, s.isDirty) : undefined
            if (sending !== undefined) surface.setState({ ...s, top, out: sending })
          }}
        />}
        <Button
          key="done"
          label=":q done"
          plain
          dimColor
          onPress={() => {
            // A long text with something unsaved in it is not left by a press: there is nowhere to keep what was typed.
            if (s.isDirty && !isWhole) return surface.setState({ ...s, top, note: 'not saved — :wq saves and leaves, :q! leaves it unsaved' })
            void asks('quit', s, s.isDirty)
          }}
        />
      </Box>
    </Box>
  )
}

export default Editor
