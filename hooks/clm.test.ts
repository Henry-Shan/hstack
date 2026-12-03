// Tests of hooks/clm, the port of the research harness's context management.
// The first six are the original's own (clm/tests/test_context_string.py),
// translated; the rest hold the port to what the original Python answers for
// the same inputs. Like the code they test, they derive from
// facebookresearch/context-language-models and are under CC BY-NC 4.0: see
// hooks/clm/LICENSE.

import { expect, test } from 'claude-code/testing'

import { BudgetController } from './clm/budget'
import { contentText, jsonDumps, parseBack, renderEditable, renderedText } from './clm/context_string'
import type { Message } from './clm/context_string'
import { mayGrow, rejectedNote, rejectRule, resolveAllowEditGrowth } from './clm/edit_gate'
import { ContextEnv } from './clm/env'
import { PARITY_JSON } from './clm/parity.fixture'
import { managingContext } from './clm/prompts'
import { approxTokens, headTailTruncate } from './clm/tokens'

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

// ── the original's own tests ────────────────────────────────────────────────

const PROTECTED: Message[] = [
  { role: 'system', content: 'SYSTEM_SENTINEL' },
  { role: 'user', content: 'TASK_SENTINEL' },
]
const parsed = (edited: string, suffix: Message[]) => {
  const prefix = copy(PROTECTED)
  expect(parseBack(edited, prefix)).toEqual([...PROTECTED, ...suffix])
  // The protected prefix is never written to.
  expect(prefix).toEqual(PROTECTED)
}

test('render omits the protected prefix and numbers the editable turns', () => {
  const messages: Message[] = [...copy(PROTECTED), { role: 'assistant', content: 'A' }, { role: 'tool', content: 'T', tool_call_id: 'call_1' }]
  const original = copy(messages)
  expect(renderEditable(messages)).toBe('[[CTX_TURN 1 role=assistant]]\nA\n\n[[CTX_TURN 2 role=tool]]\nT')
  expect(renderEditable(PROTECTED)).toBe('')
  expect(messages).toEqual(original)
})

test('editable roles cannot replace or merge into the protected prefix', () => {
  for (const [role, expected] of [['system', 'user'], ['tool', 'user'], ['user', 'user'], ['notes', 'user'], ['assistant', 'assistant'], ['ASSISTANT', 'assistant']] as const) {
    parsed(`[[CTX_TURN 99 role=${role}]]\npayload`, [{ role: expected, content: 'payload' }])
  }
  // Turn numbers are display labels, not indices into the protected log.
  parsed('[[CTX_TURN 1 role=assistant]]\nA\n[[CTX_TURN 1 role=user]]\nB', [{ role: 'assistant', content: 'A' }, { role: 'user', content: 'B' }])
})

test('empty edits drop turns, and same-role suffixes merge', () => {
  for (const edited of ['', ' \n\t ', '[[CTX_TURN 1 role=assistant]]\n ']) parsed(edited, [])
  parsed('[[CTX_TURN 1 role=assistant]]\n A \n[[CTX_TURN 2 role=tool]]\n \n[[CTX_TURN 3 role=assistant]]\n B \n', [{ role: 'assistant', content: 'A\n\nB' }])
  parsed('[[CTX_TURN 1 role=user]]\nA\n[[CTX_TURN 2 role=tool]]\nB', [{ role: 'user', content: 'A\n\nB' }])
})

test('missing or damaged headers recover without losing text', () => {
  parsed('  loose note \n', [{ role: 'user', content: 'loose note' }])
  parsed('loose note\n[[CTX_TURN 7 role=assistant]]\nanswer', [{ role: 'user', content: 'loose note' }, { role: 'assistant', content: 'answer' }])
  const damaged = '[[CTX_TURN X role=user]]\nnaïve café'
  parsed(`${damaged}\n[[CTX_TURN 2 role=assistant]]\nanswer`, [{ role: 'user', content: damaged }, { role: 'assistant', content: 'answer' }])
})

test('content text accepts text parts but not partial multimodal text', () => {
  const parts = ['a', { type: 'text', text: 'b' }, { text: 'c' }]
  const original = copy(parts)
  expect(contentText('abc')).toBe('abc')
  expect(contentText(parts)).toBe('abc')
  expect(contentText([])).toBe('')
  expect(contentText({ text: 'abc' })).toBeNull()
  expect(contentText(['caption', { type: 'image_url', image_url: 'image' }])).toBeNull()
  expect(parts).toEqual(original)
})

test('rendered text preserves reasoning, content and command order', () => {
  for (const [args, expected] of [['ARG', 'ARG'], [{ x: 1 }, '{"x": 1}']] as const) {
    const message: Message = { role: 'assistant', reasoning_content: 'R', content: [{ type: 'text', text: 'C' }], tool_calls: [{ function: { name: 'bash', arguments: args } }] }
    const original = copy(message)
    expect(renderedText(message)).toBe(`R\nC\nbash ${expected}`)
    expect(message).toEqual(original)
  }
})

// ── parity: the port against what the original Python answers ───────────────

type Rep = { $rep: [string, number] }
/** A long run written as `{ $rep: [unit, count] }` in the fixture, spelled out again. */
function unpack<T>(value: T): T {
  if (Array.isArray(value)) return value.map(unpack) as T
  if (value !== null && typeof value === 'object') {
    const rep = (value as Partial<Rep>).$rep
    if (Array.isArray(rep)) return rep[0].repeat(rep[1]) as T
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, unpack(v)])) as T
  }
  return value
}

type Decision = { token_count: number; action: string; messages: Message[]; log: Record<string, unknown> | null }
type BudgetOp =
  | { op: 'evaluate'; messages: Message[]; out: Decision; adaptive: [number, number, string] }
  | { op: 'note_compaction' }
  | { op: 'nudge_message'; frac: number; tokens: number; out: string }
  | { op: 'persistent'; tokens: number; ratio: number | null; out: string }
  | { op: 'final'; tokens: number; out: string }
  | { op: 'rollback_message'; n: number; tokens_after: number; tried: string[] | null; out: string }
  | { op: 'rollback'; messages: Message[]; margin: number | null; dropped: Message[]; kept: number; after: number; margin_used: number; rolled: number }
  | { op: 'cap'; messages: Message[]; content: string; out: string }
  | { op: 'calibrate'; prompt_tokens: unknown; sent: Message[]; ratio: number; count: number }
type Settings = { budget_tokens: number; reserve_tokens?: number; nudge_ratios?: number[]; compaction_hint?: string; persistent_nudge_ratio?: number | string | null; persistent_nudge_obs_mult?: number; max_num_retry_on_limit?: number; retry_edit_margin_tokens?: number }
type Parity = {
  revision: string
  render: { messages: Message[]; protect: number; rendered: string }[]
  parse: { edited: string; protected: Message[]; result: Message[] }[]
  rendered_text: { message: Message; text: string }[]
  content_text: { value: unknown; text: string | null }[]
  tokens: { messages: unknown[] | null; approx: number }[]
  truncate: { text: string; keep: number; budget: number; out: string }[]
  gate: {
    resolve: { passed: unknown; env: string; value?: boolean; error?: string }[]
    may_grow: { allow: boolean; limit: number; after: number; value: boolean }[]
    rule: { allow: boolean; limit: number; value: string }[]
    note: { baseline: number; after: number; before: number; rule: string; value: string }[]
  }
  budget: { settings: Settings; strict_target: number; nudge_ratios: number[]; adaptive: boolean; ratio: number | null; ops: BudgetOp[]; n_nudges: number }[]
  env: {
    settings: { budget_tokens: number; allow: boolean; protect: number }
    start: Message[]
    steps: {
      command: string; added: Message[]; edit: string | null; return_code: number
      note: string; ctx_changed: boolean; touched: boolean; after: { print: string; turns: number } | null
      readout: string; status_before: string
      counters: { syncs: number; real: number; grew: number; rejected: number; at_last: number; since: number }
    }[]
  }[]
}
const P = unpack(JSON.parse(PARITY_JSON) as Parity)

test('the context string is rendered, and an edited one read back, exactly as the original does', () => {
  expect(P.revision).toBe('ca905d7')
  expect(P.render.length).toBeGreaterThan(30)
  for (const c of P.render) expect(renderEditable(c.messages, c.protect)).toBe(c.rendered)
  // Edits a model might make and slips it might commit: dropped turns, damaged
  // and duplicated headers, new roles, stray text, CRLF, odd whitespace.
  expect(P.parse.length).toBeGreaterThan(140)
  for (const c of P.parse) expect({ edited: c.edited, result: parseBack(c.edited, c.protected) }).toEqual({ edited: c.edited, result: c.result })
  for (const c of P.rendered_text) expect(renderedText(c.message)).toBe(c.text)
  for (const c of P.content_text) expect(contentText(c.value)).toBe(c.text)
})

test('tokens are counted, and an output cut to its ends, as the original does without a tokenizer', () => {
  for (const c of P.tokens) expect(approxTokens(c.messages)).toBe(c.approx)
  for (const c of P.truncate) expect(headTailTruncate(c.text, c.keep, c.budget)).toBe(c.out)
})

test('the gate allows and refuses what the original allows and refuses, in its words', () => {
  for (const c of P.gate.resolve) {
    if (c.error !== undefined) expect(() => resolveAllowEditGrowth(c.passed, c.env)).toThrow()
    else expect(resolveAllowEditGrowth(c.passed, c.env)).toBe(c.value as boolean)
  }
  for (const c of P.gate.may_grow) expect(mayGrow({ allowGrowth: c.allow, limit: c.limit, after: c.after })).toBe(c.value)
  for (const c of P.gate.rule) expect(rejectRule({ allowGrowth: c.allow, limit: c.limit })).toBe(c.value)
  for (const c of P.gate.note) expect(rejectedNote(c)).toBe(c.value)
})

test('the budget nudges, urges, rolls back and stops where the original does, saying what it says', () => {
  for (const scenario of P.budget) {
    const s = scenario.settings
    const bc = new BudgetController({
      budgetTokens: s.budget_tokens,
      ...(s.reserve_tokens !== undefined ? { reserveTokens: s.reserve_tokens } : {}),
      ...(s.nudge_ratios !== undefined ? { nudgeRatios: s.nudge_ratios } : {}),
      ...(s.compaction_hint !== undefined ? { compactionHint: s.compaction_hint } : {}),
      ...(s.persistent_nudge_ratio !== undefined ? { persistentNudgeRatio: s.persistent_nudge_ratio } : {}),
      ...(s.persistent_nudge_obs_mult !== undefined ? { persistentNudgeObsMult: s.persistent_nudge_obs_mult } : {}),
      ...(s.max_num_retry_on_limit !== undefined ? { maxNumRetryOnLimit: s.max_num_retry_on_limit } : {}),
      ...(s.retry_edit_margin_tokens !== undefined ? { retryEditMarginTokens: s.retry_edit_margin_tokens } : {}),
    })
    expect([bc.strictTarget, bc.nudgeRatios, bc.persistentNudgeAdaptive, bc.persistentNudgeRatio]).toEqual([scenario.strict_target, scenario.nudge_ratios, scenario.adaptive, scenario.ratio])
    scenario.ops.forEach((op, at) => {
      const where = `${JSON.stringify(s)} op ${at} (${op.op})`
      if (op.op === 'evaluate') {
        const d = bc.evaluate(op.messages)
        expect({ where, token_count: d.tokenCount, action: d.action, messages: d.messages, log: d.log }).toEqual({ where, ...op.out })
        expect(bc.adaptivePersistentTrigger(op.messages)).toEqual(op.adaptive)
      } else if (op.op === 'note_compaction') bc.noteCompaction()
      else if (op.op === 'nudge_message') expect(bc.nudgeMessage(op.frac, op.tokens)).toBe(op.out)
      else if (op.op === 'persistent') expect(bc.persistentNudgeMessage(op.tokens, op.ratio)).toBe(op.out)
      else if (op.op === 'final') expect(bc.finalMessage(op.tokens)).toBe(op.out)
      else if (op.op === 'rollback_message') expect(bc.rollbackMessage(op.n, op.tokens_after, op.tried)).toBe(op.out)
      else if (op.op === 'rollback') {
        const messages = copy(op.messages)
        const [dropped, after] = bc.rollbackToMargin(messages, null, op.margin)
        expect({ where, dropped, kept: messages.length, after, margin: bc.rollbackMargin(), rolled: bc.nTurnsRolledBack }).toEqual({ where, dropped: op.dropped, kept: op.kept, after: op.after, margin: op.margin_used, rolled: op.rolled })
      } else if (op.op === 'cap') expect(bc.capNewestOutput(op.messages, op.content)).toBe(op.out)
      else {
        bc.calibrate({ usage: { prompt_tokens: op.prompt_tokens } }, op.sent)
        expect({ where, ratio: bc.tokRatio, count: bc.count(op.sent) }).toEqual({ where, ratio: op.ratio, count: op.count })
      }
    })
    expect(bc.nNudges).toBe(scenario.n_nudges)
  }
})

/** The print the fixture took of a message list: FNV-1a over Python's own `json.dumps` of it. */
function printOf(value: unknown): string {
  let h = 0x811c9dc5
  for (const ch of jsonDumps(value)) {
    h ^= ch.charCodeAt(0)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

test('an edited mirror is applied, refused or found unchanged as the original\'s own step does, turn after turn', () => {
  let applied = 0
  let refused = 0
  for (const scenario of P.env) {
    const s = scenario.settings
    const env = new ContextEnv({
      budget: new BudgetController({ budgetTokens: s.budget_tokens, nudgeRatios: [0.25, 0.5, 0.75] }),
      ctxDir: '/tmp/.live_ctx', ctxFile: '/tmp/.live_ctx/LIVE_CTX_MAIN.txt', protect: s.protect, allowEditGrowth: s.allow, contextBudgetTokens: s.budget_tokens,
    })
    // The same history the original was walked through: what one step leaves
    // is what the next begins from.
    let messages = copy(scenario.start)
    scenario.steps.forEach((step, at) => {
      const where = `${JSON.stringify(s)} step ${at}`
      messages.push(...copy(step.added))
      expect({ where, status: env.statusLine(messages, 0) }).toEqual({ where, status: step.status_before })
      const rendered = renderEditable(messages, s.protect)
      const r = env.reconcile({ command: step.command, messages, rendered, readBack: step.edit ?? rendered, returnCode: step.return_code })
      expect({ where, note: r.note, ctx_changed: r.ctxChanged, touched: r.touchedCtx }).toEqual({ where, note: step.note, ctx_changed: step.ctx_changed, touched: step.touched })
      if (r.ctxChanged && r.candidate !== null) {
        messages = r.candidate
        applied += 1
        expect({ where, print: printOf(messages), turns: messages.length }).toEqual({ where, ...(step.after ?? { print: '', turns: -1 }) })
      } else if (step.note.includes('REJECTED')) refused += 1
      expect({ where, syncs: env.nCtxSyncs, real: env.nCtxSyncsReal, grew: env.nCtxGrew, rejected: env.nCtxRejected, at_last: env.tokensAtLastEdit, since: env.turnsSinceEdit }).toEqual({ where, ...step.counters })
      // The size line, for the size the original counted.
      const now = /~(\d+)\//.exec(step.readout)
      if (now !== null) expect(env.readout(Number(now[1]))).toBe(step.readout)
      else expect(step.readout).toBe('')
    })
  }
  expect(applied).toBeGreaterThan(15)
  expect(refused).toBeGreaterThan(5)
})

test("the instructions are the original's, word for word, until a host says otherwise", () => {
  const told = managingContext({ contextBudget: '32000 tokens', ctxFile: '/tmp/.live_ctx/LIVE_CTX_MAIN.txt' })
  expect(told.startsWith('## Managing your context\n\n**Goal: maximize task success** — keep going until the task is done or you run out of\nbudget (no penalty for extra turns). Your context budget is 32000 tokens; each\nresult shows your current size.')).toBe(true)
  expect(told).toContain('Your conversation is mirrored to `/tmp/.live_ctx/LIVE_CTX_MAIN.txt` (refreshed before\nevery command). **Free up context by editing that file**')
  expect(told).toContain('             r"\\1\\n[grep done: parser.py:142 drops quoted commas; fix=csv.reader]", s, flags=re.S)')
  expect(told.endsWith('- **Be generous in the summary**: the tail is re-read regardless, so a detailed\n  replacement is essentially free.')).toBe(true)
  // A host's own words stand in for three sentences about the harness, and nothing else moves.
  const hosted = managingContext({ contextBudget: '200k tokens', ctxFile: '/m/LIVE_CTX_MAIN.txt', host: { goal: 'G', refreshed: 'R', turnCost: 'T', also: 'ALSO' } })
  expect(hosted).toContain('**Goal: maximize task success** — G. Your context budget is 200k tokens;')
  expect(hosted).toContain('mirrored to `/m/LIVE_CTX_MAIN.txt` R. **Free up')
  expect(hosted).toContain('so compact as it grows. T\n')
  expect(hosted).toContain('    PY\n\nALSO\n\n**Rules:**')
})
