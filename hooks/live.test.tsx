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
  const usage = { tokens: 60_000, window: 200_000 }
  on('command.register', () => ({ value: { command: 'hstack' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.id', () => ({ value: 's1' }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { ...usage, percent: Math.round((100 * usage.tokens) / usage.window) }, rateLimits: [] } as never }))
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
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  // Core's own word on a call, as a session in its default mode gives it: a
  // file outside the project is asked about, and so is a command that removes.
  on('tool.check', (_, e) => {
    const input = e.input as { file_path?: string; command?: string }
    const isOutside = typeof input.file_path === 'string' && !input.file_path.startsWith('/repo/')
    return isOutside || /\brm\b/.test(input.command ?? '') ? { decision: 'ask' as const, reason: 'outside the project' } : { decision: 'allow' as const }
  })
  const clock = mock.clock(on)
  return { transcript, disk, written, ran, compactions, usage, settle: () => clock.settle(), mirror: () => disk.get(MIRROR) ?? '' }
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
  return `${text.slice(0, first.index)}[[CTX_TURN ${from} role=note]]\n${note}\n\n${after !== undefined ? text.slice(after.index) : ''}`
}
const turns = (text: string) => [...text.matchAll(/^\[\[CTX_TURN (\d+) role=([\w-]+)/gm)].map(h => `${h[1]} ${h[2]}`)

test('live context is asked for by name: until then nothing is mirrored, and nothing about it is said', async ($, on) => {
  const seen = host(on)
  await begin($, seen, false)
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.turn.complete(END)
  expect(seen.written).toEqual([])
  expect((await $.prompt.compose(COMPOSE)).sections.map(s => s.id)).toEqual(['intro', 'hstack:stages'])
  expect((await $.tool.check({ tool: 'Write', input: { file_path: MIRROR, content: 'x' } } as never)).decision).toBe('ask')

  // `/hstack context`: the mirror is made, private to the person, and written.
  const on_ = await $.command.run({ ...COMMAND, args: 'context' })
  expect(on_.text).toBe(`Live context is on, from the next prompt. Claude may edit ${MIRROR}; what it says becomes the conversation when a turn ends.`)
  expect(seen.ran.some(argv => argv.slice(2).join(' ') === 'live --session s1')).toBe(true)
  expect(turns(seen.mirror())).toEqual(['1 user', '2 assistant', '3 tool', '4 assistant', '5 user'])
  expect(seen.mirror().split('\n')[0]).toBe('[[LIVE_CONTEXT turns=5 tokens=~60000 budget=200000]]')
  // Claude is told how the file works, once, and its file tools need no asking there — and only there.
  const told = (await $.prompt.compose(COMPOSE)).sections.find(s => s.id === 'hstack:context')?.text ?? ''
  expect(told).toContain(`mirrored at \`${MIRROR}\``)
  expect(told).toContain('Your budget is 200k tokens')
  expect((await $.tool.check({ tool: 'Write', input: { file_path: MIRROR, content: 'x' } } as never)).decision).toBe('allow')
  expect((await $.tool.check({ tool: 'Write', input: { file_path: '/home/someone/.ssh/config', content: 'x' } } as never)).decision).toBe('ask')
  expect((await $.tool.check({ tool: 'Bash', input: { command: `rm ${MIRROR}` } } as never)).decision).toBe('ask')

  // And off again: the mirror is removed, and the session is as it was.
  expect((await $.command.run({ ...COMMAND, args: 'context off' })).text).toBe("Live context is off: the conversation is the engine's alone again.")
  expect(seen.ran.at(-1)?.slice(2)).toEqual(['live', '--session', 's1', '--off'])
  expect((await $.prompt.compose(COMPOSE)).sections.map(s => s.id)).toEqual(['intro', 'hstack:stages'])
  expect((await $.tool.check({ tool: 'Write', input: { file_path: MIRROR, content: 'x' } } as never)).decision).toBe('ask')
})

test("Claude's edit is checked as its command returns, shown at once, and becomes the conversation when the turn ends", async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  const before = seen.mirror()

  // A command that has nothing to do with the mirror: nothing is said.
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeUndefined()

  // Claude replaces the search and its output with a note — the file is
  // edited by the command, and read back when the command returns.
  seen.disk.set(MIRROR, collapse(before, 2, 3, 'grep done: parser.py:142 splits on commas inside quotes.'))
  const ran = await $.tool.call({ tool: 'Bash', command: "hstack ctx collapse 2-3 <<'NOTE'\ngrep done\nNOTE" })
  expect(ran.context?.length).toBe(1)
  expect(ran.context?.[0]).toMatch(/^\[live context: edit accepted — ~[\d.]+k → ~\d+ tokens, 4 turns\. It is your context from the end of this turn, or sooner if the window fills\.\]$/)
  // The file is the context as it will be, in the form it is always written in.
  expect(turns(seen.mirror())).toEqual(['1 user', '2 note', '3 assistant', '4 user'])
  expect(seen.mirror()).toContain('[[CTX_TURN 2 role=note id=2-')
  // Nothing has been done to the conversation yet.
  expect(seen.compactions).toEqual([])

  // The turn goes on: before the next request the mirror is written again,
  // and what was said since the edit follows it there.
  seen.transcript.push(says('Fixed: csv.reader handles the quotes.', 'h6'))
  await step($)
  expect(turns(seen.mirror())).toEqual(['1 user', '2 note', '3 assistant', '4 user', '5 assistant'])

  // Until the turn ends the card says the edit is waiting…
  const PANE = { plugin: 'hstack', component: 'Pane', requestId: 'hstack', props: { title: 'hstack', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} } } as const
  const card = async () => {
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    if ((await ui.findAll({ type: 'Text', text: 'live context' })).length === 0) await ui.press({ key: 'stage-context' })
    const all = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    await ui.unmount()
    return all
  }
  const waiting = await card()
  expect(waiting.some(t => /^Claude edited it at \d\d:\d\d: ~[\d.]+k → ~\d+ tokens \(2 removed, 1 note\)\. It becomes the conversation when this turn ends\.$/.test(t))).toBe(true)
  // …and lists the context turn by turn, the note marked as one.
  expect(waiting.filter(t => /^\d /.test(t) && !t.includes('turns,')).map(t => t.replace(/\s+/g, ' ').split(' ').slice(0, 3).join(' '))).toEqual(['1 user 8', '2 ✎ note', '3 assistant 12', '4 user 2', '5 assistant 10'])

  // The turn ends. The edit is handed to the engine as a compaction this
  // plugin answers itself: core's summarizer is never reached.
  await $.turn.complete(END)
  await seen.settle()
  expect(seen.compactions).toEqual([])
  const applied = await card()
  expect(applied.some(t => t.endsWith('It is the conversation now.'))).toBe(true)
  expect(applied.some(t => t.includes('1 edit applied'))).toBe(true)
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
  // the engine's own messages where a block was left alone — by their
  // handles, tool calls and all — and the note elsewhere.
  seen.disk.set(MIRROR, collapse(seen.mirror(), 2, 3, 'grep done: parser.py:142 splits on commas inside quotes.'))
  await $.tool.call({ tool: 'Bash', command: "hstack ctx collapse 2-3 <<'NOTE'\ngrep done\nNOTE" })
  seen.compactions.length = 0
  expect(await compact()).toEqual(['h1', 'user: [context note]\ngrep done: parser.py:142 splits on commas inside quotes.', 'h4', 'h5'])
  expect(seen.compactions).toEqual([])
  // It is the transcript now, and is not handed over twice.
  expect(await compact()).toEqual(['user: Summary written by the engine.'])
  await step($)

  // An edit that makes no room — a note added, nothing removed — is no
  // answer to a full window: the engine summarizes, as it would have.
  seen.disk.set(MIRROR, `${seen.mirror()}\n[[CTX_TURN 9 role=plan]]\nnext: add a test\n`)
  expect((await $.tool.call({ tool: 'Write', file_path: MIRROR, content: '…' })).context?.[0]).toContain('edit accepted')
  expect(await compact()).toEqual(['user: Summary written by the engine.'])
  await step($)

  // A `/compact` the person typed asks for the engine's summary, and gets it, whatever is waiting.
  seen.disk.set(MIRROR, collapse(seen.mirror(), 2, 3, 'short'))
  await $.tool.call({ tool: 'Write', file_path: MIRROR, content: '…' })
  expect(await compact({ trigger: 'manual' })).toEqual(['user: Summary written by the engine.'])
  // So does a compaction inside a subagent: its conversation is not this one.
  expect(await compact({ agentId: 'a1' })).toEqual(['user: Summary written by the engine.'])
})

test('an edit is void once the conversation under it has changed, and the card says so', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  seen.disk.set(MIRROR, collapse(seen.mirror(), 2, 3, 'grep done'))
  expect((await $.tool.call({ tool: 'Write', file_path: MIRROR, content: '…' })).context?.[0]).toContain('edit accepted')
  // The person clears the conversation, or the engine summarizes it: the
  // messages the edit was made over are gone.
  seen.transcript.splice(0, seen.transcript.length, user('Summary written by the engine.', 'h9'), user('Carry on.', 'h10'))
  await step($)
  // The mirror is the conversation as it now is; nothing of the edit is laid over it.
  expect(turns(seen.mirror())).toEqual(['1 user', '2 user'])
  await $.turn.complete(END)
  expect(seen.compactions).toEqual([])
  const ui = await $.ui.mount({ plugin: 'hstack', component: 'Pane', requestId: 'hstack', props: { title: 'hstack', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} }, surface: 'terminal' } as never)
  if ((await ui.findAll({ type: 'Text', text: 'live context' })).length === 0) await ui.press({ key: 'stage-context' })
  expect((await ui.findAll({ type: 'Text' })).some(t => /^Claude's edit at \d\d:\d\d was dropped: the conversation changed under it\.$/.test(t.text))).toBe(true)
  await ui.unmount()
})

test('an edit that breaks a rule is not applied, the file is put back, and the result says why', async ($, on) => {
  // A project that wants compaction to mean smaller.
  const seen = host(on, { gate: 'shrink' })
  await begin($, seen)
  const before = seen.mirror()
  // Claude appends a long scratchpad: the context would grow.
  seen.disk.set(MIRROR, `${before}\n[[CTX_TURN 6 role=plan]]\n${'step. '.repeat(400)}\n`)
  const grew = await $.tool.call({ tool: 'Write', file_path: MIRROR, content: '…' })
  expect(grew.context?.[0]).toMatch(/^\[live context: edit not accepted — an edit must make the context smaller \(it would go ~[\d.]+k → ~[\d.]+k tokens\)\. The file was put back as it was\.\]$/)
  expect(seen.mirror()).toBe(before)
  // An edit aimed at the file that changed nothing is worth a word too.
  const none = await $.tool.call({ tool: 'Bash', command: `sed -i '' 's/zzz/yyy/' ${MIRROR}` })
  expect(none.context?.[0]).toContain('no change — your edit matched nothing')
  // Nothing waits for the end of the turn.
  await $.turn.complete(END)
  expect(seen.compactions).toEqual([])
})

test('the request in hand survives any edit, and a tool call survives only with its result', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  // The whole file replaced by one line.
  seen.disk.set(MIRROR, 'importer bug: quoted commas; fix with csv.reader')
  const ran = await $.tool.call({ tool: 'Write', file_path: MIRROR, content: '…' })
  expect(ran.context?.[0]).toContain('the request in hand is pinned and was put back')
  expect(turns(seen.mirror())).toEqual(['1 note', '2 user'])
  expect(seen.mirror()).toContain('Fix it.')
})

test('reminders come as the window fills: once a tier, with the size after each result from then on', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  // 30% of the window: nothing is said.
  await $.turn.start({ text: 'go', turnId: 't1' })
  await seen.settle()
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeUndefined()
  // Past half: said once…
  seen.usage.tokens = 104_000
  await $.turn.complete(END)
  await seen.settle()
  const first = (await $.tool.call({ tool: 'Bash', command: 'ls' })).context ?? []
  expect(first.length).toBe(1)
  expect(first[0]).toContain('[live context] Your context crossed 50% of its 200k-token budget (~104k used, ~96k left).')
  expect(first[0]).toContain(MIRROR)
  // …and after that, only how full it is.
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toEqual(['[context: ~104k of 200k tokens]'])
})

test('the person can edit the conversation too, in the pane: their edit is taken as Claude\'s are', async ($, on) => {
  const seen = host(on)
  await begin($, seen)
  const PANE = { plugin: 'hstack', component: 'Pane', requestId: 'hstack', props: { title: 'hstack', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} } } as const
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'stage-context' })
  await seen.settle()
  // The conversation is the first thing in the card, with a way in to edit it.
  await ui.press({ key: 'edit-live' })
  await seen.settle()
  expect(await ui.find({ key: 'editor' })).toBeDefined()
  // They add a line of their own for Claude to keep in mind, and save.
  const text = `${seen.mirror()}\n[[CTX_TURN 9 role=preference]]\nAnswer in French.\n`
  await ui.post({ kind: 'save', path: MIRROR, text })
  await seen.settle()
  expect(turns(seen.mirror())).toEqual(['1 user', '2 assistant', '3 tool', '4 assistant', '5 user', '6 preference'])
  const said = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  expect(said.some(t => /^edit accepted — ~[\d.]+k → ~[\d.]+k tokens, 6 turns\. It becomes the conversation when the next turn ends\.$/.test(t))).toBe(true)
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
