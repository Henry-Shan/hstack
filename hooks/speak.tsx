// The voice, and the sleep: two rows under the stages.
//
// Read speaks Claude's last reply through a local text-to-speech server and
// says where it is; a paragraph of any reply in the conversation, clicked,
// is read from there; speed is one press away. The server is the person's own
// (127.0.0.1:5151, its status at /status); where none answers, the row is not
// drawn and the conversation is drawn as it always is.
//
// Sleep runs `cc-sleep <session>` where that command is on PATH: the machine
// stays awake, lid closed too, until this session's turn ends, then sleeps.
// Pressed again before then, it is called off.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { HstackSleep, HstackVoice } from '../types'

type Engine = EngineInterface

const VOICE = 'http://127.0.0.1:5151'
/** The speeds the speed button steps through, in order. */
const RATES = [1, 1.25, 1.5, 1.75, 2, 0.75]
const NO_VOICE: HstackVoice = {
  isUp: false,
  state: 'idle',
  para: 0,
  total: 0,
  rate: 1,
  preview: '',
  id: '',
}
const NO_SLEEP: HstackSleep = { isArmed: false }

const voice = atom({ plugin: 'hstack', key: 'voice' } as const, NO_VOICE, {
  shape: 'voice-1',
})
const isVoiceOn = atom({ plugin: 'hstack', key: 'isVoiceOn' } as const, false)
const isLight = atom({ plugin: 'hstack', key: 'isLight' } as const, false)
const sleep = atom({ plugin: 'hstack', key: 'sleep' } as const, NO_SLEEP, {
  shape: 'sleep-1',
})
// The session's id, kept when hstack is switched on: asking the engine for it
// while drawing is a write, and drawing may not write.
const sessionId = atom({ plugin: 'hstack', key: 'sessionId' } as const, '')

// The module's own: a running poll, and the child that holds the machine awake.
let polling = false
let sleeper: { return?: () => unknown } | undefined
// What was last handed to the server from here, for ‹ and ›.
let reading: { id: string; pieces: readonly string[] } | undefined

// ── paragraphs

/** One pressable piece of a reply, and whether a blank line stood before it. */
export type Unit = { text: string; gap: boolean }

/**
 * A reply's markdown in the pieces a person would point at: paragraphs,
 * headings, each item of a top-level list, and a fenced block whole. The
 * server is handed these same pieces, so the Nth clicked is the Nth read.
 */
export function units(md: string): Unit[] {
  const out: Unit[] = []
  let cur: string[] = []
  let gap = false
  let fence: string | null = null
  const flush = () => {
    if (cur.length > 0 && cur.some(l => l.trim() !== '')) out.push({ text: cur.join('\n'), gap: gap && out.length > 0 })
    if (cur.length > 0) gap = false
    cur = []
  }
  for (const line of md.split('\n')) {
    const opens = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence !== null) {
      cur.push(line)
      const mark = opens?.[1] ?? ''
      if (mark !== '' && mark.startsWith(fence.slice(0, 1)) && mark.length >= fence.length && line.trim() === mark) {
        flush()
        fence = null
      }
      continue
    }
    if (opens !== null) {
      flush()
      fence = opens[1] ?? '```'
      cur.push(line)
      continue
    }
    if (line.trim() === '') {
      flush()
      gap = true
      continue
    }
    const isHeading = /^\s{0,3}#{1,6}\s/.test(line)
    const isItem = /^\s{0,1}(?:[-*+]|\d+[.)])\s/.test(line)
    if (isHeading || (isItem && cur.length > 0 && !/^\s*\|/.test(cur[0] ?? ''))) flush()
    cur.push(line)
    if (isHeading) flush()
  }
  flush()
  return out
}

/** A block's id: the session's, and a hash of its text (FNV-1a). */
export function idOf(session: string, text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `${session.slice(0, 8)}:${h.toString(36)}`
}

// ── talking to the server

/**
 * A write made outside a press — at switching on, from a poll, as a child
 * ends — can land while something is being drawn, and the engine refuses
 * writes then. Tried again shortly, a few times, so what is kept is never lost.
 */
async function settle($: Engine, write: () => Promise<unknown>, tries = 0): Promise<void> {
  try {
    await write()
  } catch {
    if (tries >= 20) return
    await new Promise<void>(done => $.clock.after(50, done))
    await settle($, write, tries + 1)
  }
}

/** Draw the conversation's rows again; where the engine will not now, the next change asks again. */
function redraw($: Engine): void {
  try {
    $.ui.invalidate('ui.render')
  } catch {
    // Not now: the next change asks again.
  }
}

/**
 * Keep what the server said. A poll may land while something is being drawn,
 * when the engine refuses writes; the next poll says it again, so a refusal
 * here costs a moment, not an error.
 */
async function keep($: Engine, seen: HstackVoice): Promise<void> {
  const prior = await read($, voice)
  await settle($, () => update($, voice, () => seen))
  // The conversation's rows are drawn once and kept: a pane is redrawn as
  // what it reads changes, they are not. Asked again where the paragraph
  // being read has moved, so the light moves with it.
  if (prior.para !== seen.para || prior.state !== seen.state || prior.id !== seen.id || prior.isUp !== seen.isUp) redraw($)
}

async function call($: Engine, path: string, body = ''): Promise<HstackVoice | null> {
  try {
    const res = await $.http.fetch(`${VOICE}${path}`, {
      method: body === '' && path === '/status' ? 'GET' : 'POST',
      body: path === '/status' ? undefined : body,
      timeoutMs: 3000,
    })
    const s = JSON.parse(res.text) as Partial<HstackVoice>
    const prior = await read($, voice)
    const seen: HstackVoice = {
      isUp: true,
      state: s.state === 'speaking' ? 'speaking' : 'idle',
      para: typeof s.para === 'number' ? s.para : 0,
      total: typeof s.total === 'number' ? s.total : 0,
      rate: typeof s.rate === 'number' ? s.rate : 1,
      preview: typeof s.preview === 'string' ? s.preview : '',
      id: typeof s.id === 'string' ? s.id : '',
      ...(prior.stoppedAt !== undefined ? { stoppedAt: prior.stoppedAt } : {}),
    }
    if (JSON.stringify(prior) !== JSON.stringify(seen)) await keep($, seen)
    return seen
  } catch {
    // Written only when it changes: a write that changes nothing still redraws.
    const prior = await read($, voice)
    if (prior.isUp || prior.state !== 'idle') await keep($, { ...prior, isUp: false, state: 'idle' })
    return null
  }
}

/** Ask the server how it is, now and while it speaks. */
export async function look($: Engine): Promise<void> {
  try {
    const s = await call($, '/status')
    if (s?.state === 'speaking') poll($)
  } catch {
    // The session is going: nothing to look at.
  }
}

function poll($: Engine): void {
  if (polling) return
  polling = true
  let misses = 0
  const tick = async () => {
    try {
      const s = await call($, '/status')
      misses = 0
      if (s?.state === 'speaking') {
        $.clock.after(400, () => void tick())
        return
      }
    } catch {
      // One that fails is tried again; several in a row, and the session or
      // its engine is going: stop asking.
      misses += 1
      if (misses < 5) {
        $.clock.after(400, () => void tick())
        return
      }
    }
    polling = false
  }
  $.clock.after(400, () => void tick())
}

async function speakFrom($: Engine, id: string, pieces: readonly string[], start: number): Promise<void> {
  reading = { id, pieces }
  await settle($, () => update($, voice, v => ({ ...v, stoppedAt: undefined })))
  await call($, `/speak?split=json&id=${encodeURIComponent(id)}&start=${start}`, JSON.stringify({ paras: pieces }))
  poll($)
}

async function stop($: Engine): Promise<void> {
  const v = await read($, voice)
  await call($, '/stop')
  if (v.id !== '')
    await settle($, () =>
      update($, voice, now => ({
        ...now,
        stoppedAt: { id: v.id, para: v.para },
      })),
    )
}

/** Claude's last reply in this session: its text, or '' where there is none. */
async function lastReply($: Engine): Promise<string> {
  try {
    const got = await $.session.messages({ id: await $.session.id() })
    const messages = Array.isArray(got) ? got : []
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m === undefined) continue
      // The engine's own stand-ins are not a reply.
      if (m.role === 'assistant' && m.text.trim() !== '' && !/^(No response requested\.|You've hit your)/.test(m.text.trim())) return m.text
    }
  } catch {
    // No transcript to read: nothing to say.
  }
  return ''
}

/** Read: stop if it is reading here, carry on where it stopped, or start the last reply. */
async function toggle($: Engine): Promise<void> {
  const v = await read($, voice)
  const session = await $.session.id()
  if (v.state === 'speaking' && v.id.startsWith(session.slice(0, 8))) return stop($)
  const text = await lastReply($)
  if (text === '') {
    $.ui.toast('no reply to read yet')
    return
  }
  const id = idOf(session, text)
  const pieces = units(text).map(u => u.text)
  // Carry on at the paragraph it was stopped on, the last one too; a new reply starts at its top.
  const from = v.stoppedAt?.id === id ? Math.min(v.stoppedAt.para, pieces.length - 1) : 0
  await speakFrom($, id, pieces, from)
}

async function step($: Engine, by: number): Promise<void> {
  const v = await read($, voice)
  if (reading === undefined || reading.id !== v.id) return
  // Past what has nothing to say (a rule, a bare table edge), as the server would.
  let to = v.para + by
  while (to > 0 && to < reading.pieces.length - 1 && !/\w/.test(reading.pieces[to] ?? '')) to += by
  await speakFrom($, reading.id, reading.pieces, Math.min(Math.max(to, 0), reading.pieces.length - 1))
}

async function faster($: Engine): Promise<void> {
  const v = await read($, voice)
  const at = RATES.findIndex(r => Math.abs(r - v.rate) < 0.01)
  await call($, `/rate?value=${RATES[(at + 1) % RATES.length]}`)
  if ((await read($, voice)).state === 'speaking') poll($)
}

// ── sleep

async function arm($: Engine): Promise<void> {
  const s = await read($, sleep)
  if (s.command === undefined) return
  if (s.isArmed) {
    // Ending the loop ends the child; its trap turns sleep back on.
    sleeper?.return?.()
    sleeper = undefined
    await settle($, () => update($, sleep, now => ({ ...now, isArmed: false, at: undefined })))
    $.ui.toast('sleep called off')
    return
  }
  const session = await $.session.id()
  const child = $.process.spawn({ argv: [s.command, session] })
  sleeper = child as unknown as { return?: () => unknown }
  const at = Date.now()
  await settle($, () => update($, sleep, now => ({ ...now, isArmed: true, at })))
  $.ui.toast('the Mac stays awake until this turn ends, then sleeps')
  void (async () => {
    try {
      for await (const _ of child) {
        // Its lines are for a terminal; the row says what matters.
      }
    } catch {
      // Could not start, or was ended: either way it is not armed now.
    }
    sleeper = undefined
    disarm($)
  })()
}

/**
 * The child is gone: the row says so. Its end can come while something is
 * being drawn, when a write is refused; tried again until it lands, so the
 * row never says armed for a sleep that is not.
 */
function disarm($: Engine): void {
  void settle($, () => update($, sleep, now => ({ ...now, isArmed: false, at: undefined })))
}

/** Find the sleep command once; where it is not on PATH the row is not drawn. */
async function findSleep($: Engine): Promise<void> {
  try {
    const { exitCode, stdout } = await $.process.run(['/bin/sh', '-lc', 'command -v cc-sleep'], { timeoutMs: 5000 })
    const path = stdout.trim()
    if (exitCode === 0 && path.startsWith('/')) await settle($, () => update($, sleep, s => ({ ...s, command: path })))
  } catch {
    // No shell: no sleep row.
  }
}

// ── switched with hstack

/** hstack on or off in this session: the voice's rows and clickable paragraphs follow. */
export async function switchVoice($: Engine, on: boolean): Promise<void> {
  if (on) {
    const id = await $.session.id()
    await settle($, () => update($, sessionId, () => id))
  }
  await settle($, () => update($, isVoiceOn, () => on))
  redraw($)
  if (!on) return
  try {
    const settings = (await $.settings.read()) as { theme?: unknown }
    const light = typeof settings.theme === 'string' && settings.theme.includes('light')
    await settle($, () => update($, isLight, () => light))
  } catch {
    // Dark is the default.
  }
  await Promise.all([look($), (await read($, sleep)).command === undefined ? findSleep($) : Promise.resolve()])
}

// ── drawing

type Table = ReturnType<Engine['ui']['resolve']>

/**
 * The two rows under the stages, in the stages' own form: a mark, a word that
 * is a button, what it is doing, and its controls at the right. Null where
 * neither has anything to offer here.
 */
export async function voiceRows($: Engine, table: Table, isTerminal: boolean): Promise<{ rows: RenderChildren; count: number } | null> {
  // One wait for all four: drawing that waits longer is drawing that other
  // writes run into.
  const [isShown, v, s, session] = await Promise.all([read($, isVoiceOn), read($, voice), read($, sleep), read($, sessionId)])
  if (!isShown) return null
  const { Box, Button, Text } = table
  const isHere = v.state === 'speaking' && v.id.startsWith(session.slice(0, 8))
  const rows: RenderChildren[] = []

  if (v.isUp) {
    const detail = isHere
      ? `¶ ${v.para + 1}/${v.total}  ${v.preview}`
      : v.state === 'speaking'
        ? 'reading in another session'
        : v.stoppedAt !== undefined
          ? `stopped at ¶ ${v.stoppedAt.para + 1} · press to carry on`
          : 'the last reply · or click a paragraph'
    rows.push(
      <Box key="voice" flexDirection="row" gap={1}>
        <Box flexGrow={1}>
          <Button key="voice-read" hotkey="r" plain onPress={() => toggle($)}>
            <Text color={isHere ? 'success' : undefined}>{isHere ? '■' : '▶'}</Text>
            <Text bold={isHere}>{` ${(isHere ? 'Stop' : 'Read').padEnd(8)}`}</Text>
            <Text dimColor={!isHere} wrap="truncate-end">
              {detail}
            </Text>
          </Button>
        </Box>
        {isHere && (
          <Box flexShrink={0} flexDirection="row" gap={1}>
            <Button key="voice-back" plain dimColor onPress={() => step($, -1)}>
              ‹
            </Button>
            <Button key="voice-next" plain dimColor onPress={() => step($, 1)}>
              ›
            </Button>
          </Box>
        )}
        <Box flexShrink={0}>
          <Button key="voice-rate" hotkey="s" plain dimColor={Math.abs(v.rate - 1) < 0.01} onPress={() => faster($)}>
            {`${v.rate}×`}
          </Button>
        </Box>
      </Box>,
    )
  }

  if (s.command !== undefined) {
    const since = s.at !== undefined ? new Date(s.at).toTimeString().slice(0, 5) : ''
    rows.push(
      <Box key="sleep" flexDirection="row" gap={1} paddingLeft={isTerminal ? 3 : 0}>
        <Box flexShrink={0}>
          <Button key="sleep-arm" plain onPress={() => arm($)}>
            <Text color={s.isArmed ? 'warning' : undefined} dimColor={!s.isArmed}>
              ☾
            </Text>
            <Text bold={s.isArmed} dimColor={!s.isArmed}>{` ${'Sleep'.padEnd(8)}`}</Text>
          </Button>
        </Box>
        <Box flexGrow={1}>
          {s.isArmed ? (
            <Text color="warning" wrap="truncate-end">
              {`armed ${since} · sleeps when this turn ends · press to call off`}
            </Text>
          ) : (
            <Button key="sleep-id" plain dimColor onPress={press => copyId($, session, press.surface)}>
              <Text dimColor wrap="truncate-end">
                {session}
              </Text>
            </Button>
          )}
        </Box>
      </Box>,
    )
  }

  if (rows.length === 0) return null
  return {
    rows: (
      <Box flexDirection="column" marginTop={isTerminal ? 1 : 0}>
        {rows}
      </Box>
    ),
    count: rows.length + (isTerminal ? 1 : 0),
  }
}

async function copyId($: Engine, session: string, surface: Parameters<Engine['ui']['copy']>[0]['surface']): Promise<void> {
  await $.ui.copy({ text: session, surface })
  $.ui.toast('session id copied')
}

// ── the conversation: each paragraph of a reply, pressable

export const registerVoice = (on: Parameters<Register>[0]): void => {
  // Loaded again (a reload, a new session in the same process): nothing of the last one carries over.
  polling = false
  sleeper = undefined
  reading = undefined
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    // Only where hstack is on, a server answers, and the text is the reply's own.
    if (e.surface !== 'terminal' || e.props.isSummary === true) return next(e)
    const [isVoiced, v, session, light] = await Promise.all([read($, isVoiceOn), read($, voice), read($, sessionId), read($, isLight)])
    if (!isVoiced || !v.isUp) return next(e)
    const pieces = units(e.props.text)
    if (pieces.length === 0) return next(e)
    const { Box, Button, Markdown, Text } = $.ui.resolve(e)
    const id = idOf(session, e.props.text)
    const litAt = v.state === 'speaking' && v.id === id ? v.para : -1
    // Quiet enough to read through, on either theme: a tint under the
    // pointer, a little more on the paragraph being read.
    // Pure greys: a 256-colour terminal (Terminal.app) rounds a tinted grey
    // to a far brighter one, and a grey to its own ramp, exactly.
    const hover = light ? '#eeeeee' : '#262626'
    const lit = light ? '#dadada' : '#3a3a3a'
    const texts = pieces.map(p => p.text)
    // A Button holds text, not markdown, so the paragraph keeps its own
    // drawing and the button floats at its top right, on the blank line above it
    // where there is one, so it covers none of the text: hidden until the
    // pointer is on the paragraph (one hover group each), always there on the
    // one being read. Nothing moves when it shows.
    // The engine's own frame, kept: a blank line above the block, the bullet
    // that opens a reply, and the two columns every line of it is indented by.
    return (
      <Box flexDirection="row" marginTop={1}>
        <Box width={2} flexShrink={0}>
          {e.props.isFirstOfReply && <Text>⏺</Text>}
        </Box>
        <Box flexDirection="column" flexGrow={1}>
          {pieces.map((p, i) => {
            const scope = `read-${id}-${i}`.slice(0, 64)
            const isLit = i === litAt
            return (
              <Box marginTop={p.gap ? 1 : 0} backgroundColor={isLit ? lit : undefined} hover={{ scope, backgroundColor: isLit ? lit : hover }}>
                <Box flexGrow={1}>
                  <Markdown text={p.text} />
                </Box>
                <Box position="absolute" top={i === 0 || p.gap ? -1 : 0} right={0} {...(isLit ? {} : { display: 'none' as const, hover: { scope, display: 'flex' as const } })}>
                  <Button key={`read-${id}-${i}`} plain onPress={() => (isLit ? stop($) : speakFrom($, id, texts, i))}>
                    <Text color="claude">{isLit ? ' ■ stop ' : ' ▶ read from here '}</Text>
                  </Button>
                </Box>
              </Box>
            )
          })}
        </Box>
      </Box>
    )
  })
}
