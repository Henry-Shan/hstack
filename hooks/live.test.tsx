import { expect, mock, test } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const MIRROR = '/home/someone/.claude/hstack/live/s1/LIVE_CTX_MAIN.txt'
const LINES = Array.from({ length: 200 }, (_, i) => `src/parser.py:${100 + i}: a line of grep output number ${i}`).join('\n')

const user = (text: string, handle: string): SessionMessage => ({ role: 'user', text, toolUses: [], handle })
const says = (text: string, handle: string): SessionMessage => ({ role: 'assistant', text, toolUses: [], handle })
const calls = (id: string, input: Record<string, unknown>, handle: string): SessionMessage => ({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Bash', input }], handle })
const result = (id: string, text: string, handle: string): SessionMessage => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text, isError: false }], handle })

/** A session's worth of host: a transcript, a disk, and a core that compacts by summarizing. */
function host(on: On, project: object = {}) {
  const transcript: SessionMessage[] = [
    user('Why does the importer drop rows?', 'h1'),
    calls('t1', { command: 'grep -rn quote src/' }, 'h2'),
    result('t1', LINES, 'h3'),
    says('parser.py:142 splits on commas inside quotes.', 'h4'),
    user('Fix it.', 'h5'),
  ]
  const disk = new Map<string, string>()
  const written: string[] = []
  const ran: (readonly string[])[] = []
  const compactions: { trigger: string; messages: number }[] = []
  // A fifth of a 200k window to begin with: under the first tier the original nudges at.
  const usage = { tokens: 40_000, window: 200_000 }
  // What a response reports of the prompt cache, where a test gives it one,
  // and what the engine counts for the conversation's messages.
  const reported: { usage: { cache_read_input_tokens: number; cache_creation_input_tokens: number; input_tokens: number; output_tokens: number; model: string } | null; messages?: number } = { usage: null }
  on('command.register', () => ({ value: { command: 'hstack' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  // What is said on screen as it happens.
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push((e as { text: string }).text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.id', () => ({ value: 's1' }))
  // Asked for its breakdown, the engine also says where it compacts by itself, when it does.
  const auto: { threshold?: number } = {}
  on('session.usage', (_, e) => ({
    value: { startedAt: 0, context: { ...usage, percent: Math.round((100 * usage.tokens) / usage.window), ...(e.breakdown !== undefined ? { breakdown: { categories: reported.messages !== undefined ? [{ name: 'Messages', tokens: reported.messages, kind: 'used' }] : [], memoryFiles: [], isAutoCompactEnabled: auto.threshold !== undefined, ...(auto.threshold !== undefined ? { autoCompactThreshold: auto.threshold } : {}) } } : {}) }, rateLimits: [] } as never,
  }))
  // Read by id, the transcript is what stands since the last compaction, each message with its handle.
  on('session.messages', () => ({ value: transcript.map(m => ({ ...m })) as never }))
  // Core's own compaction: a summary in everything's place. A test sees when that happened.
  on('session.compact', (_, e) => {
    compactions.push({ trigger: e.trigger, messages: e.messages.length })
    return { messages: [{ role: 'user' as const, text: 'Summary written by the engine.', toolUses: [] }] }
  })
  on('fs.read', (_, e) => {
    const text = disk.get(e.path)
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: text }
  })
  on('fs.stat', (_, e) => ({ value: { kind: 'file' as const, size: (disk.get(e.path) ?? '').length, mtimeMs: 0, isLink: false, version: 1 } }))
  on('fs.write', (_, e) => {
    disk.set(e.path, e.text)
    written.push(e.path)
    return { value: { isSet: true, version: 1 } }
  })
  on('process.run', (_, e) => {
    ran.push(e.argv)
    const stdout = e.argv.includes('project') ? JSON.stringify({ instructions: [], checks: ['lint'], journeys: [], context: project }) : e.argv.includes('live') && !e.argv.includes('--off') ? `${MIRROR}\n` : e.argv.includes('journeys') ? 'null' : e.argv.includes('keep') ? '/backups/copy' : ''
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.spawn', async function* () {
    yield { stream: 'stdout' as const, text: '' }
    return { value: { code: 0, signal: null } }
  })
  on('classic.Stop', () => ({}))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }] }))
  on('tool.call', () => ({ result: {}, text: 'ok' }))
  // A model request: core sends it, and here answers nothing.
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: reported.usage as never }
  })
  // Core's own word on a call, as a session in its default mode gives it: a
  // file outside the project is asked about, and so is a command that removes.
  on('tool.check', (_, e) => {
    const input = e.input as { file_path?: string; command?: string }
    const isOutside = typeof input.file_path === 'string' && !input.file_path.startsWith('/repo/')
    return isOutside || /\brm\b/.test(input.command ?? '') ? { decision: 'ask' as const, reason: 'outside the project' } : { decision: 'allow' as const }
  })
  const clock = mock.clock(on)
  return { transcript, disk, written, ran, compactions, usage, auto, toasts, reported, settle: () => clock.settle(), mirror: () => disk.get(MIRROR) ?? '', status: () => disk.get(MIRROR.replace('LIVE_CTX_MAIN.txt', 'STATUS.txt')) ?? '' }
}

const COMMAND = { command: 'hstack', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } } as const
const COMPOSE = { model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] } as never
const END = { turnId: 't1', answer: 'done', durationMs: 1200, isAborted: false, reason: 'answer' } as never

async function begin($: Engine, seen: ReturnType<typeof host>, withContext = true) {
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...COMMAND, args: '' })
  await seen.settle()
  if (withContext) await $.command.run({ ...COMMAND, args: 'context' })
  await seen.settle()
}

/** One model request, start to finish. */
async function step($: Engine) {
  const stream = $.turn.step({ turnId: 't1', index: 1, model: 'm', messageCount: 6 })
  if (Symbol.asyncIterator in (stream as object)) for await (const _ of stream as AsyncIterable<unknown>) void _
  else await stream
}

/** What Claude's `hstack ctx collapse` does to the file: the turns named become one note. */
function collapse(text: string, from: number, to: number, note: string): string {
  const heads = [...text.matchAll(/^\[\[CTX_TURN (\d+) [^\]]*\]\]$/gm)]
  const first = heads.find(h => Number(h[1]) === from)
  const after = heads.find(h => Number(h[1]) === to + 1)
  if (first === undefined) throw new Error(`no turn ${from}`)
  return `${text.slice(0, first.index)}[[CTX_TURN ${from} role=note]]\n${note}${after !== undefined ? `\n\n${text.slice(after.index)}` : ''}`
}
const turns = (text: string) => [...text.matchAll(/^\[\[CTX_TURN (\d+) role=([\w-]+)/gm)].map(h => `${h[1]} ${h[2]}`)
const READOUT = /^\[context: ~\d+\/197952 tokens\]$/
const PANE = { plugin: 'hstack', component: 'Pane', requestId: 'hstack', props: { title: 'hstack', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} } } as const
/** What the Context card says, as lines of text. */
async function card($: Engine) {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  if ((await ui.findAll({ type: 'Text', text: 'live context' })).length === 0) await ui.press({ key: 'stage-context' })
  // The turns are rows to press; everything else is text.
  const all = [...(await ui.findAll({ type: 'Text' })).map(t => t.text), ...(await ui.findAll({ type: 'Button' })).filter(b => /^turn-/.test(b.key ?? '')).map(b => b.text)]
  await ui.unmount()
  return all
}

test('live context comes on with hstack, and not before: until /hstack nothing is mirrored and nothing about it is said', async ($, on) => {
  const seen = host(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.turn.complete(END)
  expect(seen.written).toEqual([])
  expect((await $.tool.check({ tool: 'Write', input: { file_path: MIRROR, content: 'x' } } as never)).decision).toBe('ask')

  // `/hstack`: hstack is on, and live context with it — it used to wait for
  // `/hstack context`. The mirror is made, private to the person, and written.
  const on_ = await $.command.run({ ...COMMAND, args: '' })
  expect(on_.text).toBe('hstack is on in this session, from the next prompt. Live context is on: Claude may edit the conversation it reads, and so may you, in the Context card (/hstack context off stops that). Pane opened.')
  await seen.settle()
  expect(seen.ran.some(argv => argv.slice(2).join(' ') === 'live --session s1')).toBe(true)
  // Asked for again, it is on already: nothing more is said of it.
  expect((await $.command.run({ ...COMMAND, args: '' })).text).toBe('Pane opened.')
  // It is the original's rendering: a header and a turn's text, nothing else —
  // and the task is not in it. That one is protected, and out of sight.
  expect(turns(seen.mirror())).toEqual(['1 assistant', '2 tool', '3 assistant', '4 user'])
  expect(seen.mirror().startsWith('[[CTX_TURN 1 role=assistant]]\nBash {"command":"grep -rn quote src/"}\n\n[[CTX_TURN 2 role=tool]]\nsrc/parser.py:100:')).toBe(true)
  expect(seen.mirror().includes('Why does the importer drop rows?')).toBe(false)
  // Beside it, the original's own status line, for `hstack ctx status`.
  expect(seen.status()).toBe('40000/197952 tokens = 20% of your context budget used; 157952 free, growing ~0 tokens/turn recently.\n')
  // Claude is told how the file works in the original's words, with this
  // host's where the original describes its own harness…
  const told = (await $.prompt.compose(COMPOSE)).sections.find(s => s.id === 'hstack:context')?.text ?? ''
  expect(told.startsWith('## Managing your context\n\n**Goal: maximize task success**')).toBe(true)
  // The budget is not said as a number where it is the engine's own: a number
  // that is learned after the first response changed this sentence, and so
  // the system prompt, and everything after it was read anew.
  expect(told).toContain('Your context budget is the size at which Claude Code would compact the conversation by itself; each\nresult shows your current size.')
  seen.usage.tokens = 90_000
  seen.auto.threshold = 150_000
  await $.turn.complete(END)
  await seen.settle()
  expect((await $.prompt.compose(COMPOSE)).sections.find(s => s.id === 'hstack:context')?.text).toBe(told)
  expect(told).toContain(`Your conversation is mirrored to \`${MIRROR}\` (refreshed before each\nof your requests). **Free up context by editing that file**`)
  expect(told).toContain('becomes your context when this turn ends')
  expect(told).toContain('`hstack ctx list` prints the turns')
  expect(told).toContain('**Compact cheaply** — an edit forces everything *after* it to be re-read')
  // …and its file tools need no asking there — and only there.
  expect((await $.tool.check({ tool: 'Write', input: { file_path: MIRROR, content: 'x' } } as never)).decision).toBe('allow')
  expect((await $.tool.check({ tool: 'Write', input: { file_path: '/home/someone/.ssh/config', content: 'x' } } as never)).decision).toBe('ask')
  expect((await $.tool.check({ tool: 'Bash', input: { command: `rm ${MIRROR}` } } as never)).decision).toBe('ask')

  // And off again: the mirror is removed, and the session is as it was.
  expect((await $.command.run({ ...COMMAND, args: 'context off' })).text).toBe("Live context is off: the conversation is the engine's alone again.")
  expect(seen.ran.at(-1)?.slice(2)).toEqual(['live', '--session', 's1', '--off'])
  expect((await $.prompt.compose(COMPOSE)).sections.map(s => s.id)).toEqual(['intro', 'hstack:stages'])
  expect((await $.tool.check({ tool: 'Write', input: { file_path: MIRROR, content: 'x' } } as never)).decision).toBe('ask')
  // Switched off by the person, it stays off: `/hstack` does not bring it back…
  expect((await $.command.run({ ...COMMAND, args: '' })).text).toBe('Pane opened.')
  expect((await $.prompt.compose(COMPOSE)).sections.map(s => s.id)).toEqual(['intro', 'hstack:stages'])
  // …and asking for it by name does.
  expect((await $.command.run({ ...COMMAND, args: 'context' })).text).toBe(`Live context is on, from the next prompt. Claude may edit ${MIRROR}; what it says becomes the conversation when a turn ends.`)
  expect((await $.prompt.compose(COMPOSE)).sections.map(s => s.id)).toContain('hstack:context')
})

test("Claude's edit is reconciled as its command returns, shown at once, and becomes the conversation when the turn ends", async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  const before = seen.mirror()

  // Every result shows the current size, as the original's do. A command
  // that has nothing to do with the mirror gets that and nothing more.
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toEqual(['[context: ~40000/197952 tokens]'])

  // Claude replaces the search and its output with a note — the file is
  // edited by the command, and read back when the command returns.
  seen.disk.set(MIRROR, collapse(before, 1, 2, 'grep done: parser.py:142 splits on commas inside quotes.'))
  const ran = await $.tool.call({ tool: 'Bash', command: "hstack ctx collapse 1-2 <<'NOTE'\ngrep done\nNOTE" })
  expect(ran.context?.length).toBe(2)
  // The size, less what the edit took out…
  expect(ran.context?.[0]).toMatch(READOUT)
  expect(Number(/~(\d+)\//.exec(ran.context?.[0] ?? '')?.[1])).toBeLessThan(38_000)
  // …and the original's own note on the edit, with one line of this host's on when it takes hold.
  expect(ran.context?.[1]).toMatch(/^\[LIVE_CTX_MAIN\.txt: edit applied — context ~\d+->\d+ tokens, 4 turns\]\n\[hstack: it becomes your context when this turn ends, or sooner if the window fills\.\]$/)
  // The file is the context as it will be.
  expect(turns(seen.mirror())).toEqual(['1 user', '2 assistant', '3 user'])
  expect(seen.mirror().startsWith('[[CTX_TURN 1 role=user]]\n[context note]\ngrep done: parser.py:142 splits on commas inside quotes.\n\n[[CTX_TURN 2 role=assistant]]')).toBe(true)
  // Nothing has been done to the conversation yet.
  expect(seen.compactions).toEqual([])

  // The turn goes on: before the next request the mirror is written again,
  // and what was said since the edit follows it there.
  seen.transcript.push(says('Fixed: csv.reader handles the quotes.', 'h6'))
  await step($)
  expect(turns(seen.mirror())).toEqual(['1 user', '2 assistant', '3 user', '4 assistant'])

  // Until the turn ends the card says the edit is waiting…
  const waiting = await card($)
  expect(waiting.some(t => /^Claude edited it at \d\d:\d\d: ~[\d.]+k → ~\d+ tokens \(1 rewritten, 1 removed\)\. It becomes the conversation when this turn ends\.$/.test(t))).toBe(true)
  // …and lists the context turn by turn: the task first, protected, and what
  // was written in a message's place marked as such.
  expect(waiting.filter(t => /^\s*(\d+ |task)/.test(t) && !t.includes('turns,')).map(t => t.replace(/\s+/g, ' ').trim().split(' ').slice(0, 3).join(' '))).toEqual(['task 8 Why', '4 assistant 9', '3 user 2', '2 assistant 11', '1 ✎ user'])
  expect(waiting.some(t => t.startsWith('4 turns, ~') && t.endsWith('1 edit · press a turn to edit'))).toBe(true)

  // The turn ends. The edit is handed to the engine as a compaction this
  // plugin answers itself: core's summarizer is never reached.
  await $.turn.complete(END)
  await seen.settle()
  expect(seen.compactions).toEqual([])
  const applied = await card($)
  expect(applied.some(t => t.endsWith('It is the conversation now.'))).toBe(true)
  expect(applied.some(t => t.includes('1 edit, 1 applied'))).toBe(true)
})

test('when the engine compacts by itself, an accepted edit stands in for its summary — where it makes room, and only then', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  // The engine raising its own compaction, over the transcript as it stands.
  const compact = async (how: object = {}) => {
    const done = await $.session.compact({ trigger: 'auto', messages: seen.transcript, ...how } as never)
    return (done.messages ?? []).map(m => m.handle ?? `${m.role}: ${m.text}`)
  }

  // Nothing of Claude's is waiting: the engine's own compaction goes ahead.
  expect(await compact()).toEqual(['user: Summary written by the engine.'])
  expect(seen.compactions).toEqual([{ trigger: 'auto', messages: 5 }])
  // (After any compaction of the engine's own, the mirror is written anew before the next request.)
  await step($)

  // Claude has replaced the search and its output with a note. The window
  // then fills mid-turn: the edit is the compaction. What is handed over is
  // the engine's own messages where a turn was left alone — by their
  // handles, tool calls and all — and the note elsewhere.
  seen.disk.set(MIRROR, collapse(seen.mirror(), 1, 2, 'grep done: parser.py:142 splits on commas inside quotes.'))
  await $.tool.call({ tool: 'Bash', command: "hstack ctx collapse 1-2 <<'NOTE'\ngrep done\nNOTE" })
  seen.compactions.length = 0
  expect(await compact()).toEqual(['h1', 'user: [context note]\ngrep done: parser.py:142 splits on commas inside quotes.', 'h4', 'h5'])
  expect(seen.compactions).toEqual([])
  // The card says how it came to be the conversation.
  expect((await card($)).some(t => t.endsWith('It is the conversation now: when the window filled mid-turn, it stood in for the summary the engine would have written.'))).toBe(true)
  // It is the transcript now, and is not handed over twice.
  expect(await compact()).toEqual(['user: Summary written by the engine.'])
  await step($)

  // An edit that makes no room — a note added, nothing removed — is no
  // answer to a full window: the engine summarizes, as it would have.
  seen.disk.set(MIRROR, `${seen.mirror()}\n\n[[CTX_TURN 9 role=plan]]\nnext: add a test`)
  expect((await $.tool.call({ tool: 'Write', file_path: MIRROR, content: '…' })).context?.[1]).toContain('edit applied but it GREW context')
  expect(await compact()).toEqual(['user: Summary written by the engine.'])
  await step($)

  // A `/compact` the person typed asks for the engine's summary, and gets it, whatever is waiting.
  seen.disk.set(MIRROR, collapse(seen.mirror(), 1, 2, 'short'))
  expect((await $.tool.call({ tool: 'Write', file_path: MIRROR, content: '…' })).context?.[1]).toContain('edit applied — context')
  expect(await compact({ trigger: 'manual' })).toEqual(['user: Summary written by the engine.'])
  // So does a compaction inside a subagent: its conversation is not this one.
  expect(await compact({ agentId: 'a1' })).toEqual(['user: Summary written by the engine.'])
})

test('an edit is void once the conversation under it has changed, and the card says so', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  seen.disk.set(MIRROR, collapse(seen.mirror(), 1, 2, 'grep done'))
  expect((await $.tool.call({ tool: 'Write', file_path: MIRROR, content: '…' })).context?.[1]).toContain('edit applied — context')
  // The person clears the conversation, or the engine summarizes it: the
  // messages the edit was made over are gone.
  seen.transcript.splice(0, seen.transcript.length, user('Summary written by the engine.', 'h9'), user('Carry on.', 'h10'))
  await step($)
  // The mirror is the conversation as it now is; nothing of the edit is laid over it.
  expect(seen.mirror()).toBe('[[CTX_TURN 1 role=user]]\nCarry on.')
  await $.turn.complete(END)
  expect(seen.compactions).toEqual([])
  expect((await card($)).some(t => /^Claude's edit at \d\d:\d\d was dropped: the conversation changed under it\.$/.test(t))).toBe(true)
})

test('an edit that breaks the gate is not applied, the file is put back, and the note is the original\'s', async ($, on) => {
  // A project that wants compaction to mean smaller.
  const seen = host(on, { gate: 'shrink' })
  await begin($, seen)
  const before = seen.mirror()
  // Claude appends a long scratchpad: the context would grow.
  seen.disk.set(MIRROR, `${before}\n\n[[CTX_TURN 6 role=plan]]\n${'step. '.repeat(400)}`)
  const grew = await $.tool.call({ tool: 'Write', file_path: MIRROR, content: '…' })
  expect(grew.context?.[1]).toMatch(/^\[LIVE_CTX_MAIN\.txt: edit REJECTED — it GREW context ~\d+->\d+ tokens, so it was NOT applied \(still ~\d+\)\. A compaction must SHRINK context: you likely duplicated\/appended content — replace stale text with a SHORTER summary instead\.\]$/)
  expect(seen.mirror()).toBe(before)
  expect((await card($)).some(t => /^Claude's edit at \d\d:\d\d was not accepted: A compaction must SHRINK context\.$/.test(t))).toBe(true)
  // An edit aimed at the file that changed nothing is worth a word too.
  const none = await $.tool.call({ tool: 'Bash', command: `sed -i '' 's/zzz/yyy/' ${MIRROR}` })
  expect(none.context?.[1]).toMatch(/^\[LIVE_CTX_MAIN\.txt: NO change — your edit matched nothing, so context is still ~\d+ tokens\. Match text you have already seen, or target the real turn headers, which look like `\[\[CTX_TURN 12 role=assistant\]\]` \(turn index first, then role\)\.\]$/)
  // Nothing waits for the end of the turn.
  await $.turn.complete(END)
  expect(seen.compactions).toEqual([])
  // Under the original's default, `fit`, the same scratchpad is kept — and said to have grown.
})

test('under the default gate a note may grow the context, so long as it fits', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  seen.disk.set(MIRROR, `${seen.mirror()}\n\n[[CTX_TURN 6 role=plan]]\n${'step. '.repeat(400)}`)
  const grew = await $.tool.call({ tool: 'Write', file_path: MIRROR, content: '…' })
  expect(grew.context?.[1]).toMatch(/^\[LIVE_CTX_MAIN\.txt: edit applied but it GREW context ~\d+->\d+ tokens \(it fits, so it was kept\)\. If you meant to condense, you likely duplicated content instead of replacing it\.\]\n\[hstack: /)
  expect(turns(seen.mirror())).toEqual(['1 assistant', '2 tool', '3 assistant', '4 user', '5 user'])
})

test('the task and the request in hand survive any edit', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  // The whole file replaced by one line.
  seen.disk.set(MIRROR, 'importer bug: quoted commas; fix with csv.reader')
  const ran = await $.tool.call({ tool: 'Write', file_path: MIRROR, content: '…' })
  expect(ran.context?.[1]).toMatch(/^\[LIVE_CTX_MAIN\.txt: edit applied — context ~\d+->\d+ tokens, 2 turns\]\n\[hstack: it becomes your context when this turn ends, or sooner if the window fills; the request in hand is pinned and was put back\.\]$/)
  // The line Claude wrote, as a note, and then the request it was working on.
  expect(seen.mirror()).toBe('[[CTX_TURN 1 role=user]]\n[context note]\nimporter bug: quoted commas; fix with csv.reader\n\n[[CTX_TURN 2 role=user]]\nFix it.')
  // The task is still the first thing in the context, though not in the file.
  expect((await card($)).some(t => /^\s*task\s+8\s+Why does the importer drop rows\?$/.test(t))).toBe(true)
})

test('nudges come as the window fills, in the original\'s tiers and words; near the limit, at every result', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  const at = async (tokens: number) => {
    seen.usage.tokens = tokens
    await $.turn.complete(END)
    await seen.settle()
    return (await $.tool.call({ tool: 'Bash', command: 'ls' })).context ?? []
  }
  // A fifth of the window: the size, and nothing else.
  expect(await at(40_000)).toEqual(['[context: ~40000/197952 tokens]'])
  // Past a quarter: informational, once.
  expect(await at(52_000)).toEqual(['[context: ~52000/197952 tokens]', 'CONTEXT BUDGET NUDGE: context is at ~25% of your 200000-token budget (52000 tokens). No action needed. Before your next few searches, make sure your notes record which queries and documents you already tried.'])
  expect(await at(53_000)).toEqual(['[context: ~53000/197952 tokens]'])
  // Past half: tidy once, with the original's contract for a note.
  const half = await at(104_000)
  expect(half[1]?.startsWith('CONTEXT BUDGET NUDGE: context is at ~50% of your 200000-token budget (104000 tokens). Finish the unit of work in flight, then tidy ONCE. When you write a replacement note, COPY facts forward')).toBe(true)
  expect(await at(110_000)).toEqual(['[context: ~110000/197952 tokens]'])
  // Past three quarters: compact settled spans — and what happens at the limit is said as it is here.
  const most = await at(151_000)
  expect(most[1]?.startsWith('CONTEXT BUDGET NUDGE: context is at ~75% of your 200000-token budget (151000 tokens) — close to the limit. Compact settled spans now — but do NOT wipe')).toBe(true)
  expect(most[1]?.endsWith('if you cross the limit Claude Code summarizes the whole conversation itself, and what you would have kept is its to choose.')).toBe(true)
  // Tidied back under half, then over it again: said again.
  expect(await at(60_000)).toEqual(['[context: ~60000/197952 tokens]'])
  expect((await at(104_000))[1]?.startsWith('CONTEXT BUDGET NUDGE: context is at ~50%')).toBe(true)
  // In the last tenth: urgent, at every result.
  const near = await at(190_000)
  expect(near).toEqual(['[context: ~190000/197952 tokens]', 'CONTEXT BUDGET NUDGE (URGENT): You are at 190000/197952 tokens — over 90% of your hard context limit and about to be cut off. Compact your context THIS TURN (do nothing else): remove stale regions now. If you cross the limit Claude Code summarizes the whole conversation itself, and what you would have kept is its to choose.'])
  expect((await at(191_000))[1]?.startsWith('CONTEXT BUDGET NUDGE (URGENT): You are at 191000/197952 tokens')).toBe(true)
  // Over it: the size line says so, and nothing ends — the model is urged, as it was just below.
  const over = await at(199_000)
  expect(over[0]).toBe(`[context: ~199000/197952 tokens — OVER; compact ${MIRROR} now]`)
  expect(over[1]?.startsWith('CONTEXT BUDGET NUDGE (URGENT): You are at 199000/197952 tokens — over 100% of your hard context limit')).toBe(true)
  expect((await card($)).some(t => /\d+ nudges · press a turn to edit$/.test(t))).toBe(true)
})

test('the person can edit the conversation too, in the pane: their edit is reconciled as Claude\'s are', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'stage-context' })
  await seen.settle()
  // The conversation is the first thing in the card, with a way in to edit it.
  await ui.press({ key: 'edit-live' })
  await seen.settle()
  expect(await ui.find({ key: 'editor' })).toBeDefined()
  // They add a line of their own for Claude to keep in mind, and save.
  const text = `${seen.mirror()}\n\n[[CTX_TURN 9 role=preference]]\nAnswer in French.\n`
  await ui.post({ kind: 'save', path: MIRROR, text })
  await seen.settle()
  expect(turns(seen.mirror())).toEqual(['1 assistant', '2 tool', '3 assistant', '4 user', '5 user'])
  expect(seen.mirror().endsWith('[[CTX_TURN 5 role=user]]\n[context note]\nAnswer in French.')).toBe(true)
  const said = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  expect(said.some(t => /^edit applied: ~[\d.]+k → ~[\d.]+k tokens\. It becomes the conversation when the next turn ends\.$/.test(t))).toBe(true)
  await ui.post({ kind: 'done', path: MIRROR, text: seen.mirror(), isDirty: false })
  await seen.settle()
  expect((await ui.findAll({ type: 'Text' })).some(t => /^You edited it at \d\d:\d\d: .* \(1 note\)\. It becomes the conversation when the next turn ends\.$/.test(t.text))).toBe(true)
  // The next turn ends: it is the conversation, with no summary written by anyone.
  await $.turn.complete(END)
  await seen.settle()
  expect(seen.compactions).toEqual([])
  expect((await ui.findAll({ type: 'Text' })).some(t => t.text.endsWith('It is the conversation now.'))).toBe(true)
  await ui.unmount()
})

test('the budget is where the engine would compact by itself, unless the project names one', async ($, on) => {
  const seen = host(on)
  // A million-token window that the engine compacts at 97k: the limit that is real here.
  seen.usage.window = 1_000_000
  seen.auto.threshold = 97_000
  await begin($, seen)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await seen.settle()
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context?.[0]).toBe('[context: ~40000/94952 tokens]')
  expect((await $.prompt.compose(COMPOSE)).sections.find(s => s.id === 'hstack:context')?.text).toContain('Your context budget is the size at which Claude Code would compact the conversation by itself;')
})

test('a budget the project names is the budget', async ($, on) => {
  const seen = host(on, { budget: 60_000, reminders: [0.5] })
  seen.auto.threshold = 97_000
  await begin($, seen)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await seen.settle()
  const said = (await $.tool.call({ tool: 'Bash', command: 'ls' })).context ?? []
  expect(said[0]).toBe('[context: ~40000/57952 tokens]')
  expect(said[1]?.startsWith('CONTEXT BUDGET NUDGE: context is at ~50% of your 60000-token budget (40000 tokens).')).toBe(true)
})

test("at the limit with no edit waiting, a project that asks for it gets the original's roll-back: the newest turns gone, a ledger in their place", async ($, on) => {
  const seen = host(on, { retryOnLimit: 2 })
  // Three files read whole, forty thousand tokens each, and the window is full.
  const big = (name: string) => `${name}: ${'x'.repeat(160_000)}`
  seen.transcript.splice(0, seen.transcript.length,
    user('Read a.txt, b.txt and c.txt and tell me what they have in common.', 'h1'),
    calls('t1', { command: 'cat a.txt' }, 'h2'), result('t1', big('a'), 'h3'),
    calls('t2', { command: 'cat b.txt' }, 'h4'), result('t2', big('b'), 'h5'),
    calls('t3', { command: 'cat   c.txt' }, 'h6'), result('t3', big('c'), 'h7'),
  )
  seen.usage.tokens = 199_000
  await begin($, seen)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await seen.settle()
  const compact = async () => (await $.session.compact({ trigger: 'auto', messages: seen.transcript } as never)).messages ?? []

  // The engine reaches its threshold mid-turn. Nothing of Claude's is
  // waiting, so there is no edit to stand in — and the engine's summarizer
  // is not reached either: the newest turn is rolled back, the call with its
  // result, as far as leaves room to compact in.
  const first = await compact()
  expect(seen.compactions).toEqual([])
  expect(first.map(m => m.handle ?? 'written')).toEqual(['h1', 'written', 'h2', 'h3', 'h4', 'h5'])
  // What stands just after the task is the original's notice, in its words,
  // with the command whose output overflowed named so that it is not simply run again.
  const notice = first[1]?.text ?? ''
  expect(notice).toMatch(/^\[context note\]\n\[SYSTEM NOTICE — CONTEXT LIMIT HIT \(retry 1\/2\)\] Your context crossed the 200000-token limit, so your 2 most recent turn\(s\) were ROLLED BACK and are gone — that work is no longer in your context and cannot be recovered \(2 turn\(s\) lost so far\)\. You are now at ~\d+\/197952 tokens, which leaves room for exactly one thing: CONDENSE YOUR CONTEXT THIS TURN and do nothing else\. Replace stale regions with short summaries\.\n/)
  expect(notice.endsWith('if you need one, make it print far less (head/grep/count instead of dumping):\n  - cat c.txt')).toBe(true)
  expect((await card($)).some(t => /^At \d\d:\d\d the window filled with no edit of Claude's to make room: its 2 newest turns were rolled back \(retry 1 of 2\) and it was told to condense\.$/.test(t))).toBe(true)

  // Again, and the retries are counted and the turns lost added up…
  const second = await compact()
  expect(second[1]?.text).toContain('CONTEXT LIMIT HIT (retry 2/2)')
  expect(second[1]?.text).toContain('(4 turn(s) lost so far)')
  expect(seen.compactions).toEqual([])
  // …and with none left, the engine summarizes: this host's end of the line.
  expect((await compact()).map(m => m.text)).toEqual(['Summary written by the engine.'])
  expect(seen.compactions).toEqual([{ trigger: 'auto', messages: 7 }])
})

test('with retries to spend, an edit of Claude\'s that makes room is still what stands in', async ($, on) => {
  const seen = host(on, { retryOnLimit: 2 })
  await begin($, seen)
  seen.disk.set(MIRROR, collapse(seen.mirror(), 1, 2, 'grep done: parser.py:142 splits on commas inside quotes.'))
  await $.tool.call({ tool: 'Bash', command: "hstack ctx collapse 1-2 <<'NOTE'\ngrep done\nNOTE" })
  const done = await $.session.compact({ trigger: 'auto', messages: seen.transcript } as never)
  expect((done.messages ?? []).map(m => m.handle ?? `${m.role}: ${m.text}`)).toEqual(['h1', 'user: [context note]\ngrep done: parser.py:142 splits on commas inside quotes.', 'h4', 'h5'])
  expect(seen.compactions).toEqual([])
})

/** A conversation that has filled its window: three files read whole. */
function full(seen: ReturnType<typeof host>) {
  const big = (name: string) => `${name}: ${'x'.repeat(160_000)}`
  seen.transcript.splice(0, seen.transcript.length,
    user('Read a.txt, b.txt and c.txt and tell me what they have in common.', 'h1'),
    calls('t1', { command: 'cat a.txt' }, 'h2'), result('t1', big('a'), 'h3'),
    calls('t2', { command: 'cat b.txt' }, 'h4'), result('t2', big('b'), 'h5'),
    calls('t3', { command: 'cat c.txt' }, 'h6'), result('t3', big('c'), 'h7'),
  )
  seen.usage.tokens = 199_000
}

test("the original's final turn, where a project asks for it: one more request with a notice and nothing removed, and then the engine's summary", async ($, on) => {
  const seen = host(on, { finalTurn: true })
  full(seen)
  await begin($, seen)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await seen.settle()
  const compact = async () => (await $.session.compact({ trigger: 'auto', messages: seen.transcript } as never)).messages ?? []

  // The window fills with nothing of Claude's waiting and no retry to spend.
  // The engine's compaction is answered with every message kept and one
  // added: the notice. The engine then sends one more request — in which
  // Claude can still edit its context, as the original's model can still get
  // back under its budget.
  const granted = await compact()
  expect(seen.compactions).toEqual([])
  expect(granted.map(m => m.handle ?? 'written')).toEqual(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'written'])
  // The notice opens as the original's does, and then says what is true
  // here: nothing ends — the engine summarizes. And since one request is
  // all there is to act in, it carries the list of turns to name.
  expect(granted.at(-1)?.text).toBe(
    '[context note]\n[SYSTEM NOTICE] You have reached your context budget (199000/200000 tokens). This is your last request before Claude Code summarizes the whole conversation itself. ' +
      'If there is anything in it you would keep in your own words, edit your context now — replace what is stale with notes that keep what you need — because once it is summarized, what is kept is not yours to choose.' +
      ` (\`hstack ctx collapse <turns>\` with your note on stdin, for the turns you no longer need; or edit ${MIRROR}.)` +
      '\nYour turns now:\n' +
      ['1  assistant ~     7 tokens  Bash {"command":"cat a.txt"}', `2  tool      ~ 40001 tokens  a: ${'x'.repeat(76)}…`, '3  assistant ~     7 tokens  Bash {"command":"cat b.txt"}', `4  tool      ~ 40001 tokens  b: ${'x'.repeat(76)}…`, '5  assistant ~     7 tokens  Bash {"command":"cat c.txt"}', `6  tool      ~ 40001 tokens  c: ${'x'.repeat(76)}…`].join('\n'),
  )
  expect(seen.toasts.at(-1)).toBe('The window is full: Claude has one last request to put its context in order before the engine summarizes')
  expect((await card($)).some(t => /^At \d\d:\d\d the window filled with no edit of Claude's to make room: it was given one last request to put its context in order before the engine summarizes\.$/.test(t))).toBe(true)

  // Still full at the next request: the final turn has been taken. The
  // original stops there; here the engine summarizes.
  expect((await compact()).map(m => m.text)).toEqual(['Summary written by the engine.'])
  expect(seen.compactions).toEqual([{ trigger: 'auto', messages: 7 }])

  // A check after a tool call does not restore it: its reading of the window
  // is the last request's, and may well say there is room.
  seen.usage.tokens = 100_000
  await $.turn.complete(END)
  await seen.settle()
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  // The engine's summary did: the conversation it leaves is under the limit.
  // Full again, the final turn is granted again.
  seen.usage.tokens = 199_000
  seen.compactions.length = 0
  expect((await compact()).length).toBe(8)
  expect(seen.compactions).toEqual([])
})

test('a final turn in which Claude edits its context: at the next request its edit is what stands, and the final turn is there again', async ($, on) => {
  const seen = host(on, { finalTurn: true })
  full(seen)
  await begin($, seen)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await seen.settle()
  const compact = async () => (await $.session.compact({ trigger: 'auto', messages: seen.transcript } as never)).messages ?? []
  expect((await compact()).length).toBe(8)
  // (Before the request the engine then sends, the mirror is written anew.)
  await step($)
  // The one request: Claude collapses the three files it has read into a note.
  seen.disk.set(MIRROR, collapse(seen.mirror(), 1, 6, 'a.txt, b.txt and c.txt are each one long run of x; nothing else in them.'))
  const ran = await $.tool.call({ tool: 'Bash', command: "hstack ctx collapse 1-6 <<'NOTE'\nsummary\nNOTE" })
  expect(ran.context?.some(t => t.includes('edit applied — context'))).toBe(true)
  // The engine asks again, and what it gets is that edit — no summary of its own.
  expect((await compact()).map(m => m.handle ?? m.text)).toEqual(['h1', '[context note]\na.txt, b.txt and c.txt are each one long run of x; nothing else in them.'])
  expect(seen.compactions).toEqual([])
  expect(seen.toasts.at(-1)).toBe("The window is full: Claude's own edit of its context stands in for the engine's summary")
  // The next thing it runs is told the size the window now is — read afresh,
  // not the reading from before its edit took hold — and is not urged to
  // compact a context that is small.
  await step($)
  seen.usage.tokens = 60_000
  const next = await $.tool.call({ tool: 'Bash', command: 'wc -l a.txt' })
  expect(next.context?.[0]).toMatch(/^\[context: ~60000\/\d+ tokens\]$/)
  expect(next.context?.some(t => t.includes('NUDGE') || t.includes('OVER'))).toBe(false)
  // Under the limit again by its own doing, the final turn is its to have again.
  seen.usage.tokens = 199_000
  expect((await compact()).length).toBe(8)
})

test('retries first, then the final turn, then the summary: the original\'s order', async ($, on) => {
  const seen = host(on, { retryOnLimit: 1, finalTurn: true })
  full(seen)
  await begin($, seen)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await seen.settle()
  const compact = async () => (await $.session.compact({ trigger: 'auto', messages: seen.transcript } as never)).messages ?? []
  expect((await compact())[1]?.text).toContain('CONTEXT LIMIT HIT (retry 1/1)')
  expect((await compact()).at(-1)?.text).toContain('[SYSTEM NOTICE] You have reached your context budget')
  expect(seen.compactions).toEqual([])
  expect((await compact()).map(m => m.text)).toEqual(['Summary written by the engine.'])
})

test('a project that asks for neither gets the engine\'s summary at the limit, as before', async ($, on) => {
  const seen = host(on)
  full(seen)
  await begin($, seen)
  const done = await $.session.compact({ trigger: 'auto', messages: seen.transcript } as never)
  expect((done.messages ?? []).map(m => m.text)).toEqual(['Summary written by the engine.'])
})

test('a roll-back is measured against a window that is full, even when the last reading of it was taken before several tools answered at once', async ($, on) => {
  const seen = host(on, { retryOnLimit: 1 })
  full(seen)
  // A million-token window the engine compacts at 180k — and a reading from
  // before the last results came in, which says 130k.
  seen.usage.window = 1_000_000
  seen.auto.threshold = 180_000
  seen.usage.tokens = 130_000
  await begin($, seen)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await seen.settle()
  const done = (await $.session.compact({ trigger: 'auto', messages: seen.transcript } as never)).messages ?? []
  // By the stale reading there would be room and nothing to roll back; the
  // engine is compacting, so there is not, and the newest turn goes.
  expect(done.map(m => m.handle ?? 'written')).toEqual(['h1', 'written', 'h2', 'h3', 'h4', 'h5'])
  expect(done[1]?.text).toContain('Your context crossed the 180000-token limit, so your 2 most recent turn(s) were ROLLED BACK')
  expect(seen.compactions).toEqual([])
})

test('a roll-back never cuts through one message\'s several calls: if one result goes, the message and all its results go', async ($, on) => {
  const seen = host(on, { retryOnLimit: 1 })
  const big = (name: string) => `${name}: ${'x'.repeat(120_000)}`
  // One reply that ran three commands at once, each answered in a message of its own.
  seen.transcript.splice(0, seen.transcript.length,
    user('Read a.txt, then b.txt, c.txt and d.txt together.', 'h1'),
    calls('t1', { command: 'cat a.txt' }, 'h2'), result('t1', big('a'), 'h3'),
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 't2', tool: 'Bash', input: { command: 'cat b.txt' } }, { tool_use_id: 't3', tool: 'Bash', input: { command: 'cat c.txt' } }, { tool_use_id: 't4', tool: 'Bash', input: { command: 'cat d.txt' } }], handle: 'h4' },
    result('t2', big('b'), 'h5'), result('t3', big('c'), 'h6'), result('t4', big('d'), 'h7'),
  )
  seen.usage.tokens = 199_000
  await begin($, seen)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await seen.settle()
  const done = (await $.session.compact({ trigger: 'auto', messages: seen.transcript } as never)).messages ?? []
  // Room is made by dropping one result — and so the two beside it and the
  // message that asked for all three go as well. What is left is whole.
  expect(done.map(m => m.handle ?? 'written')).toEqual(['h1', 'written', 'h2', 'h3'])
  expect(done[1]?.text).toContain('so your 4 most recent turn(s) were ROLLED BACK')
  expect(done[1]?.text?.endsWith('  - cat b.txt\n  - cat c.txt\n  - cat d.txt')).toBe(true)
})

test('the conversation changing is on screen as it changes: said when it happens, on the row that is always there, and in a card that stays open', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  const row = async () => {
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const text = ((await ui.find({ key: 'stage-context' }))?.text ?? '').replace(/\s+/g, ' ').trim()
    const isOpen = (await ui.findAll({ type: 'Text', text: 'the conversation, as Claude will next read it' })).length > 0
    await ui.unmount()
    return { text, isOpen }
  }
  // The row that is always on screen says the conversation is being watched, and how big it is.
  expect((await row()).text).toMatch(/Context 0 CLAUDE\.md layers?|Context no CLAUDE\.md here/)
  expect((await row()).text).toContain('· conversation ~')
  expect((await row()).text).not.toContain('✎')

  // The person opens the Context card to watch it.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'stage-context' })
  await ui.unmount()
  expect((await row()).isOpen).toBe(true)

  // A turn starts. The card used to close here; it stays, since the turn is
  // when the conversation changes.
  await $.turn.start({ text: 'go', turnId: 't1' })
  await seen.settle()
  expect((await row()).isOpen).toBe(true)

  // Claude edits its context: it is said at once, wherever the person is looking…
  seen.disk.set(MIRROR, collapse(seen.mirror(), 1, 2, 'grep done: parser.py:142 splits on commas inside quotes.'))
  await $.tool.call({ tool: 'Bash', command: "hstack ctx collapse 1-2 <<'NOTE'\ngrep done\nNOTE" })
  expect(seen.toasts.at(-1)).toMatch(/^Claude edited the context: ~[\d.]+k → ~\d+ tokens$/)
  // …the row carries the mark, the time and the sizes…
  expect((await row()).text).toMatch(/· conversation ~\d+ ✎ Claude \d\d:\d\d, ~[\d.]+k → ~\d+$/)
  // …and the open card has the note in its place, marked.
  expect((await card($)).some(t => /^1 ✎ user\s+\d+\s+grep done: parser\.py:142/.test(t))).toBe(true)

  // The turn ends and the edit is the conversation: the card says so, still open.
  await $.turn.complete(END)
  await seen.settle()
  expect((await row()).isOpen).toBe(true)
  expect((await card($)).some(t => t.endsWith('It is the conversation now.'))).toBe(true)

  // A second edit, the next turn: a note added. Said again, and the row moves on to it.
  await $.turn.start({ text: 'next', turnId: 't2' })
  await seen.settle()
  seen.disk.set(MIRROR, `${seen.mirror()}\n\n[[CTX_TURN 9 role=notes]]\nNEXT: add a test for quoted commas`)
  await $.tool.call({ tool: 'Bash', command: "hstack ctx note <<'NOTE'\nNEXT: add a test\nNOTE" })
  expect(seen.toasts.filter(t => t.startsWith('Claude edited the context')).length).toBe(2)
  expect((await card($)).some(t => /✎ user\s+\d+\s+NEXT: add a test for quoted commas/.test(t))).toBe(true)
  expect((await card($)).some(t => /^Claude edited it at \d\d:\d\d: ~\d+ → ~\d+ tokens \(1 note\)\. It becomes the conversation when this turn ends\.$/.test(t))).toBe(true)

  // With live context off, a new turn takes the card back, as it always did.
  await $.command.run({ ...COMMAND, args: 'context off' })
  const again = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await again.press({ key: 'stage-context' })
  await again.unmount()
  await $.turn.start({ text: 'later', turnId: 't3' })
  await seen.settle()
  const closed = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(((await closed.find({ key: 'stage-context' }))?.text ?? '').includes('conversation')).toBe(false)
  await closed.unmount()
})

test('the card lists the whole conversation, newest first, and a turn pressed opens the editor on the mirror at that turn', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  // A long conversation: forty more exchanges than the card used to show.
  for (let i = 0; i < 20; i++) {
    seen.transcript.push({ handle: `x${i}a`, role: 'assistant', text: `step ${i}`, toolUses: [] } as never)
    seen.transcript.push({ handle: `x${i}u`, role: 'user', text: `and then ${i}`, toolUses: [] } as never)
  }
  // One of them is a tool's output as tools write it: colour codes, a bell,
  // a tab. A button's label may hold none of that, and one such line was
  // enough for the surface to refuse the whole pane.
  seen.transcript.push({ handle: 'esc-a', role: 'assistant', text: 'ran the linter', toolUses: [] } as never)
  seen.transcript.push({ handle: 'esc-u', role: 'user', text: '\u001b[31m✗\u001b[0m lint\tfailed\u0007 in 2 files', toolUses: [] } as never)
  await step($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  if ((await ui.findAll({ type: 'Text', text: 'live context' })).length === 0) await ui.press({ key: 'stage-context' })
  const rows = (await ui.findAll({ type: 'Button' })).filter(b => /^turn-\d+$/.test(b.key ?? ''))
  // Every turn is there — none behind "… earlier turns" — and the newest leads.
  expect(rows.length).toBe(46)
  expect(rows[0]?.text.replace(/\s+/g, ' ')).toContain('✗ lint failed in 2 files')
  // eslint-disable-next-line no-control-regex
  expect(rows.every(b => !/[\u0000-\u001f\u007f-\u009f]/.test(b.text))).toBe(true)
  rows.splice(0, 2)
  expect(rows.map(b => Number((b.key ?? '').slice(5))).slice(0, 3)).toEqual([44, 43, 42])
  expect(rows.at(-1)?.key).toBe('turn-1')
  expect((await ui.findAll({ type: 'Text' })).some(t => /earlier turn/.test(t.text))).toBe(false)
  expect((await ui.findAll({ type: 'Text' })).some(t => /^46 turns, .* · press a turn to edit$/.test(t.text))).toBe(true)

  // Pressed, a turn is the place the editor opens at: the mirror, with that
  // turn's header named for the editor to put at the top of its window.
  await ui.press({ key: 'turn-30' })
  await seen.settle()
  const editor = await ui.find({ key: 'editor' })
  expect(editor).toBeDefined()
  const props = (editor as { props?: { props?: { path?: string; seek?: string; text?: string } } }).props?.props
  expect(props?.path).toBe(MIRROR)
  expect(props?.seek).toBe('[[CTX_TURN 30 ')
  expect(props?.text?.includes('\n[[CTX_TURN 30 role=user]]\nand then 12')).toBe(true)
  await ui.unmount()
})

test('a conversation of any length is listed: drawn near what is on screen, with room kept for the rest, and the stages stay where they are as it scrolls', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  for (let i = 0; i < 300; i++) {
    seen.transcript.push({ handle: `y${i}a`, role: 'assistant', text: `step ${i}`, toolUses: [] } as never)
    seen.transcript.push({ handle: `y${i}u`, role: 'user', text: `and then ${i}`, toolUses: [] } as never)
  }
  await step($)
  const at = (offset: number) => ({ ...PANE, props: { ...PANE.props, scroll: { offset, bodyRows: 40 } }, surface: 'terminal' as const })
  const turnsIn = async (ui: { findAll: (q: { type: 'Button' }) => Promise<{ key?: string }[]> }) => (await ui.findAll({ type: 'Button' })).filter(b => /^turn-\d+$/.test(b.key ?? '')).map(b => Number((b.key ?? '').slice(5)))

  // At the top: the newest turns, and not all six hundred of them drawn.
  const top = await $.ui.mount(at(0))
  await top.press({ key: 'stage-context' })
  const first = await turnsIn(top)
  expect(first[0]).toBe(604)
  expect(first.length).toBeLessThan(200)
  // Nothing is cut off: no "… earlier turns", only what is yet to be scrolled to.
  expect((await top.findAll({ type: 'Text' })).some(t => /earlier turn/.test(t.text))).toBe(false)
  expect((await top.findAll({ type: 'Text' })).some(t => /^604 turns, /.test(t.text))).toBe(true)
  // Not scrolled, the stages are where they always are, drawn once.
  expect(await top.find({ key: 'pinned' })).toBeUndefined()
  await top.unmount()

  // Scrolled to the far end: the oldest turns are the ones drawn…
  const end = await $.ui.mount(at(590))
  const last = await turnsIn(end)
  expect(last.at(-1)).toBe(1)
  expect(last[0]).toBeLessThan(200)
  expect(last.length).toBeLessThan(200)
  // …and the stages are drawn where the window now starts, still to be pressed.
  const pinned = await end.find({ key: 'pinned' })
  expect(pinned).toBeDefined()
  expect((await end.findAll({ type: 'Button' })).filter(b => /^stage-/.test(b.key ?? '')).map(b => b.key)).toEqual(['stage-context', 'stage-checks', 'stage-verify'])
  await end.unmount()

  // Somewhere in the middle, the turns there.
  const mid = await $.ui.mount(at(300))
  const middle = await turnsIn(mid)
  expect(middle).toContain(310)
  expect(middle).not.toContain(604)
  expect(middle).not.toContain(1)
  await mid.unmount()
})

test('what an edit costs is said: before it takes hold, how much will be read again; after, what the next response read from the cache and what anew', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  for (let i = 0; i < 20; i++) {
    seen.transcript.push({ handle: `z${i}a`, role: 'assistant', text: `step ${i}`, toolUses: [] } as never)
    seen.transcript.push({ handle: `z${i}u`, role: 'user', text: `and then ${i} ${'x'.repeat(400)}`, toolUses: [] } as never)
  }
  // The engine's own count of the conversation: about three times the
  // estimate made from its text, as it was in the session this was built in.
  seen.reported.messages = 30_000
  seen.reported.usage = { cache_read_input_tokens: 61_000, cache_creation_input_tokens: 900, input_tokens: 2, output_tokens: 10, model: 'm' }
  await $.turn.start({ text: 'go', turnId: 't1' })
  await seen.settle()
  await step($)
  // Every request's cache figures are on the card, and the sizes are the engine's.
  let lines = await card($)
  expect(lines).toContain('cache: 61k read, 902 read anew at the last request')
  expect(lines.some(t => /^44 turns, 30k tokens/.test(t))).toBe(true)

  // The person rewrites an early turn, in the pane's editor.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  if ((await ui.findAll({ type: 'Text', text: 'live context' })).length === 0) await ui.press({ key: 'stage-context' })
  await ui.press({ key: 'turn-4' })
  await seen.settle()
  const text = seen.mirror().replace(/(\[\[CTX_TURN 4 role=[^\]]+\]\]\n)[^\n]*/, '$1[rewritten by hand]')
  expect(text).not.toBe(seen.mirror())
  await ui.post({ kind: 'save', path: MIRROR, text })
  await seen.settle()
  // Said before it takes hold: from that turn on is read again, and — this
  // many turns back — so is what comes before it.
  const said = (await ui.findAll({ type: 'Text' })).map(t => t.text).find(t => t.startsWith('edit applied')) ?? ''
  expect(said).toMatch(/^edit applied: ~[\d.]+k → ~[\d.]+k tokens\. It becomes the conversation when the next turn ends\. From turn 4 on — about [\d.]+k tokens — is then read again, not from the cache; and this many turns back, so is what comes before it \(30k in all\)\.$/)
  // `:q` — the editor is left, and the card is the conversation again.
  await ui.post({ kind: 'done', path: MIRROR, text, isDirty: false })
  await seen.settle()
  await ui.unmount()

  // The turn ends, the edit is the conversation, and the next response says what it cost.
  await $.turn.complete(END)
  await seen.settle()
  seen.reported.usage = { cache_read_input_tokens: 28_000, cache_creation_input_tokens: 33_500, input_tokens: 2, output_tokens: 10, model: 'm' }
  await $.turn.start({ text: 'next', turnId: 't2' })
  await seen.settle()
  await step($)
  lines = await card($)
  expect(lines.some(t => /^You edited it at \d\d:\d\d: .* It is the conversation now\. The request after it read 28k from the cache and 34k anew\.$/.test(t))).toBe(true)
  // A later request's figures are its own, and the edit keeps the ones it cost.
  seen.reported.usage = { cache_read_input_tokens: 61_400, cache_creation_input_tokens: 300, input_tokens: 2, output_tokens: 10, model: 'm' }
  await step($)
  lines = await card($)
  expect(lines).toContain('cache: 61k read, 302 read anew at the last request')
  expect(lines.some(t => t.endsWith('The request after it read 28k from the cache and 34k anew.'))).toBe(true)
})

test('the card has parts — the conversation\'s own text, its turns, the CLAUDE.md files — and shows one; the text is edited freely, however long', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  // A tool's output longer than the old limit on what could be edited here.
  seen.transcript.push({ handle: 'big-a', role: 'assistant', text: 'reading the log', toolUses: [] } as never)
  seen.transcript.push({ handle: 'big-u', role: 'user', text: Array.from({ length: 4000 }, (_, i) => `log line ${i}: nothing happened here`).join('\n'), toolUses: [] } as never)
  await step($)
  expect(seen.mirror().length).toBeGreaterThan(100_000)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  if ((await ui.findAll({ type: 'Text', text: 'live context' })).length === 0) await ui.press({ key: 'stage-context' })
  const keysOf = async () => (await ui.findAll({ type: 'Button' })).map(b => b.key ?? '')
  const has = async (text: string) => (await ui.findAll({ type: 'Text' })).some(t => t.text.includes(text))

  // The turns are what it opens on, with the ways to the other parts over them.
  expect((await keysOf()).filter(k => k.startsWith('part-'))).toEqual(['part-conversation', 'part-turns', 'part-layers'])
  expect((await keysOf()).some(k => k.startsWith('turn-'))).toBe(true)
  expect(await ui.find({ key: 'editor' })).toBeUndefined()

  // The CLAUDE.md files: those, and not the turns under them.
  await ui.press({ key: 'part-layers' })
  await seen.settle()
  expect((await keysOf()).some(k => k.startsWith('turn-'))).toBe(false)
  expect((await has('no CLAUDE.md here')) || (await ui.find({ key: 'edit-0' })) !== undefined).toBe(true)

  // The conversation: its text, all of it, in the editor — no "too long".
  // A drawing module is handed a hundred thousand characters at most, so a
  // text this long goes to it in pieces, the next when it says it has the
  // last; the editor here is the real one, taking them.
  await ui.press({ key: 'part-conversation' })
  type Handed = { path?: string; text?: string; loaded?: number; wheel?: number; total?: number; part?: { index: number; text: string }; got?: number }
  const handed = async () => ((await ui.find({ key: 'editor' })) as { props?: { props?: Handed } } | undefined)?.props?.props
  const rows = async () => (await (ui as unknown as { findAll: (q: { type: 'Text'; in: string }) => Promise<{ text: string }[]> }).findAll({ type: 'Text', in: 'editor' })).map(t => t.text)
  /** Let the pieces cross: each is a post, a redraw and a frame. */
  const cross = async () => {
    for (let i = 0; i < 12; i++) {
      await seen.settle()
      await ui.redraw()
    }
  }
  const type_ = async (text: string) => {
    for (const ch of text) await ui.key({ key: ch === '\n' ? 'return' : ch })
  }
  await cross()
  expect((await handed())?.path).toBe(MIRROR)
  // Never the whole text at once, which would be refused: its pieces, and then none.
  expect((await handed())?.text).toBeUndefined()
  expect((await handed())?.total).toBeGreaterThan(1)
  expect((await handed())?.part).toBeUndefined()
  expect(JSON.stringify(await handed()).length).toBeLessThan(100_000)
  expect(await has('too long')).toBe(false)
  expect((await rows())[0]).toBe('[[CTX_TURN 1 role=assistant]]')
  // All of it is there: the last line of four thousand, at the end.
  await type_('G')
  expect((await rows()).some(r => r === 'log line 3999: nothing happened here')).toBe(true)
  expect((await keysOf()).filter(k => k.startsWith('part-'))).toEqual(['part-conversation', 'part-turns', 'part-layers'])

  // The wheel over it is the editor's: its window moves, not the pane's.
  const wheel = { component: 'Pane', requestId: 'hstack', offset: -30, by: -30, bodyRows: 60, contentRows: 60, origin: { kind: 'person' } } as never
  expect(await $.ui.scroll(wheel)).toEqual({})
  await cross()
  expect((await handed())?.wheel).toBe(-30)
  expect((await rows()).some(r => r === 'log line 3999: nothing happened here')).toBe(false)
  expect((await rows()).some(r => /^log line 39[0-6]\d: /.test(r))).toBe(true)

  // The mirror is rewritten as the conversation goes on: what is being read
  // is read again, in pieces again, and the place in it is kept.
  seen.transcript.push({ handle: 'more-a', role: 'assistant', text: 'and one thing more', toolUses: [] } as never)
  await step($)
  await cross()
  expect((await rows()).some(r => /^log line 39[0-6]\d: /.test(r))).toBe(true)
  await type_('G')
  expect((await rows()).some(r => r === 'and one thing more')).toBe(true)

  // An edit, in vi's keys: a line of the log taken out. The text is still far
  // too long to post in one, so the save goes back a piece at a time — and is
  // the conversation's edit when the last is in.
  await type_('/log line 17:\ndd')
  expect((await rows()).some(r => r.includes('not saved'))).toBe(true)
  await type_(':w\n')
  await cross()
  expect(seen.mirror().includes('log line 16: nothing happened here\nlog line 18: nothing happened here')).toBe(true)
  expect((await handed())?.got).toBe(0)
  expect(await has('edit applied')).toBe(true)
  expect((await rows()).some(r => r.includes('not saved'))).toBe(false)

  // Something typed and not saved: the text is not taken from under it — not
  // by the conversation moving on, and not by going to another part.
  await type_('dd')
  await cross()
  const before = (await handed())?.loaded
  seen.transcript.push({ handle: 'more-u', role: 'user', text: 'a later turn', toolUses: [] } as never)
  await step($)
  await cross()
  expect((await handed())?.loaded).toBe(before)
  await ui.press({ key: 'part-turns' })
  await cross()
  expect(await ui.find({ key: 'editor' })).toBeDefined()
  expect(await has('not saved — :w saves it, :q! drops what you typed')).toBe(true)

  // `:q!` drops it, and the turns are a press away again.
  await type_(':q!\n')
  await cross()
  expect(await ui.find({ key: 'editor' })).toBeUndefined()
  await ui.press({ key: 'part-turns' })
  await cross()
  expect((await keysOf()).some(k => k.startsWith('turn-'))).toBe(true)
  await ui.unmount()
})
