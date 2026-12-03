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

import type { ClientModule } from 'claude-code'

export type EditorProps = {
  path: string
  /** The file as the hooks module last knew it. */
  text: string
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
}

type State = {
  path: string
  loaded: number
  saved: number
  lines: string[]
  /** The cursor: which line, and how many characters into it. */
  row: number
  col: number
  /** The first visual row on screen. */
  top: number
  /** The column the cursor wants when moving up and down through shorter rows. */
  want?: number
  isDirty: boolean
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

type Edit = Pick<State, 'lines' | 'row' | 'col'> & { want?: number }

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

const Editor: ClientModule<EditorProps, State> = (props, surface) => {
  const { Box, Text, Button } = surface.elements
  const held = surface.state
  // Taken afresh when the file is opened or re-read; otherwise what is being
  // typed is the text, whatever the hooks module redraws around it.
  const s: State =
    held !== undefined && held.path === props.path && held.loaded === props.loaded
      ? { ...held, saved: props.saved, isDirty: held.saved === props.saved ? held.isDirty : false }
      : (() => {
          const lines = (props.draft ?? props.text).split('\n')
          // Opened at a place — a turn pressed in the card: that line leads
          // the window. A `top` past the cursor is brought back to it below.
          const found = props.seek !== undefined && props.seek !== '' ? lines.findIndex(line => line.startsWith(props.seek ?? '')) : -1
          return { path: props.path, loaded: props.loaded, saved: props.saved, lines, row: Math.max(0, found), col: 0, top: found > 0 ? Number.MAX_SAFE_INTEGER : 0, isDirty: props.draft !== undefined && props.draft !== props.text }
        })()

  const width = Math.max(10, (surface.columns > 0 ? surface.columns : props.columns) - 1)
  // A row at the bottom is the editor's own: where one is, and how to leave.
  const tall = Math.max(3, (surface.rows > 0 ? surface.rows : props.rows) - 1)
  const rows = layout(s.lines, width)
  const at = rowOf(rows, s.row, s.col)
  const top = Math.max(0, Math.min(at < s.top ? at : at >= s.top + tall ? at - tall + 1 : s.top, Math.max(0, rows.length - 1)))

  const text = () => s.lines.join('\n')
  const set = (next: Edit, changed: boolean) => surface.setState({ ...s, top, ...next, want: next.want, isDirty: s.isDirty || changed })

  surface.onKey(e => {
    const k = e.key
    if (e.ctrl === true || e.meta === true) {
      if (k === 's') surface.post({ kind: 'save', path: s.path, text: text() })
      else if (k === 'a') set({ lines: s.lines, row: s.row, col: rows[at]?.start ?? 0 }, false)
      else if (k === 'e') set({ lines: s.lines, row: s.row, col: (rows[at]?.start ?? 0) + (rows[at]?.text.length ?? 0) }, false)
      return
    }
    if (k === 'return' || k === 'enter') return set(insert(s, '\n'), true)
    if (k === 'backspace') return set(backspace(s), true)
    if (k === 'delete') return set(remove(s), true)
    if (k === 'tab') return set(insert(s, '  '), true)
    if (k === 'space') return set(insert(s, ' '), true)
    if (k === 'left') {
      if (s.col > 0) return set({ lines: s.lines, row: s.row, col: s.col - 1 }, false)
      if (s.row > 0) return set({ lines: s.lines, row: s.row - 1, col: (s.lines[s.row - 1] ?? '').length }, false)
      return
    }
    if (k === 'right') {
      if (s.col < (s.lines[s.row] ?? '').length) return set({ lines: s.lines, row: s.row, col: s.col + 1 }, false)
      if (s.row < s.lines.length - 1) return set({ lines: s.lines, row: s.row + 1, col: 0 }, false)
      return
    }
    if (k === 'up') return set(vertical(s, -1, width), false)
    if (k === 'down') return set(vertical(s, 1, width), false)
    if (k === 'pageup') return set(vertical(s, -Math.max(1, tall - 1), width), false)
    if (k === 'pagedown') return set(vertical(s, Math.max(1, tall - 1), width), false)
    if (k === 'home') return set({ lines: s.lines, row: s.row, col: rows[at]?.start ?? 0 }, false)
    if (k === 'end') return set({ lines: s.lines, row: s.row, col: (rows[at]?.start ?? 0) + (rows[at]?.text.length ?? 0) }, false)
    if (NAMED.has(k)) return
    // A letter — or several at once, which is a paste.
    set(insert(s, k), true)
  })

  // A click puts the cursor where it lands.
  surface.onPointer(e => {
    if (e.type !== 'down') return
    const r = rows[Math.max(0, Math.min(rows.length - 1, top + Math.max(0, e.y)))]
    if (r === undefined || e.y >= tall) return
    set({ lines: s.lines, row: r.line, col: r.start + Math.max(0, Math.min(r.text.length, e.x)) }, false)
  })

  const shown = rows.slice(top, top + tall)
  const blanks = Math.max(0, tall - shown.length)
  return (
    <Box flexDirection="column">
      {shown.map((r, i) => {
        if (top + i !== at) return <Text wrap="truncate-end">{r.text === '' ? ' ' : r.text}</Text>
        const x = Math.max(0, Math.min(r.text.length, s.col - r.start))
        return (
          <Text wrap="truncate-end">
            {r.text.slice(0, x)}
            <Text inverse>{r.text.slice(x, x + 1) === '' ? ' ' : r.text.slice(x, x + 1)}</Text>
            {r.text.slice(x + 1)}
          </Text>
        )
      })}
      {Array.from({ length: blanks }, () => (
        <Text> </Text>
      ))}
      <Box flexDirection="row" gap={2}>
        <Text dimColor>{`line ${s.row + 1} of ${s.lines.length}${s.isDirty ? ' · not saved' : ''}`}</Text>
        <Button key="save" label="save (ctrl+s)" plain dimColor onPress={() => surface.post({ kind: 'save', path: s.path, text: text() })} />
        <Button key="done" label="done" plain dimColor onPress={() => surface.post({ kind: 'done', path: s.path, text: text(), isDirty: s.isDirty })} />
      </Box>
    </Box>
  )
}

export default Editor
