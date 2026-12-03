// Ported from facebookresearch/context-language-models (revision ca905d7, 2026-12-02):
//   clm/clm_harness/utils/budget.py
// Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved.
// Licensed under CC BY-NC 4.0: see the LICENSE file in this directory. This
// file is NOT under the MIT licence that covers the rest of hstack.
//
// Changes from the original, by hstack: translated from Python to TypeScript;
// the constructor takes one object of named settings; `CLM_TOK_RATIO` is the
// `calibrate` setting, there being no environment to read; `evaluate` takes an
// optional count for a host that is told the real size of its prompt;
// `persistentConsequence` holds the last sentence of the urgent nudge and
// `finalWords` the body of the final-turn notice, both of which the original
// writes inline, so that a host whose session does not end at the limit can
// say what does happen; `state()` and `restore()` carry what the controller
// remembers across a reload of the module.

import { strip } from './context_string'
import type { Message } from './context_string'
import { countTokens, headTailTruncate } from './tokens'

/**
 * Shared context-budget mechanism.
 *
 * ONE place for the context-limit policy, so all harnesses behave identically:
 *
 *   * DETERMINISTIC gate — budget decisions use a local count, never a
 *     provider-calibrated estimate alone.
 *   * NO mechanical truncation — when the retained context crosses `budget - reserve`
 *     it is a context-limit EVENT: the model gets ONE final turn, then the run stops.
 *     The model can rescue itself by getting back under budget on that turn.
 *   * Optional ROLL BACK AND RETRY (`maxNumRetryOnLimit` > 0): on overflow, drop the
 *     newest turns until there is room to compact in, then demand a compaction.
 *   * Escalating proactive NUDGES at configurable budget fractions (each fires once,
 *     re-arms if the model compacts back below it).
 *   * Newest-output CAP so a single large tool observation cannot blow the budget.
 */

/** consecutive ignored rollbacks tolerated before the rollback starts digging deeper */
const ROLLBACK_ESCALATE_AFTER = 3

/** Python's `round`: to the nearest whole number, a tie going to the even one. */
export function pyRound(x: number): number {
  const floor = Math.floor(x)
  const diff = x - floor
  if (diff < 0.5) return floor
  if (diff > 0.5) return floor + 1
  return floor % 2 === 0 ? floor : floor + 1
}

/** Outcome of one pre-send budget check. */
export type BudgetDecision = {
  tokenCount: number
  /** "continue" | "final_turn" | "stop" | "rollback" */
  action: 'continue' | 'final_turn' | 'stop' | 'rollback'
  messages: Message[]
  log: Record<string, unknown> | null
}

export type BudgetSettings = {
  budgetTokens: number
  reserveTokens?: number
  nudgeRatios?: readonly number[] | null
  compactionHint?: string
  persistentNudgeRatio?: number | string | null
  persistentNudgeObsMult?: number
  maxNumRetryOnLimit?: number
  retryEditMarginTokens?: number
  protectPrefix?: number
  /** The original's CLM_TOK_RATIO: false pins the ratio at 1.0. */
  calibrate?: boolean
}

/** Deterministic, truncation-free context-budget state machine shared by harnesses. */
export class BudgetController {
  budget: number
  reserve: number
  // local count -> served-tokenizer ratio, learned from real responses.
  tokRatio = 1.0
  private calibrateEnabled: boolean
  strictTarget: number
  nudgeRatios: number[]
  maxNumRetryOnLimit: number
  retryEditMargin: number
  protectPrefix: number
  nRetryOnLimit = 0
  nTurnsRolledBack = 0
  private consecRollbacks = 0
  persistentNudgeAdaptive: boolean
  persistentNudgeObsMult: number
  persistentNudgeRatio: number | null
  compactionHint: string
  // What the high nudge says happens on overflow.
  overflowConsequence = 'if you cross the limit you get one final turn and then the session ends'
  // The last sentence of the urgent nudge.
  persistentConsequence = 'If you cross the limit you get exactly one final turn and then the session ends with your work graded as-is.'
  // What the final-turn notice says after naming the budget.
  finalWords =
    'This is your FINAL turn: make sure your solution is complete and in ' +
    'place — write any required output/answer to the location the task specifies (or ' +
    'run your submit command) — because after this turn the session ends and your ' +
    'work is evaluated as-is.'
  private nudged = new Set<number>() // tiers already fired (re-arm on compaction)
  private isFinalized = false // granted the one final turn on overflow
  nNudges = 0

  constructor(s: BudgetSettings) {
    this.budget = Math.trunc(s.budgetTokens || 0)
    this.reserve = Math.trunc(s.reserveTokens ?? 2048)
    this.calibrateEnabled = s.calibrate !== false
    this.strictTarget = this.budget ? this.budget - this.reserve : 0
    this.nudgeRatios = [...(s.nudgeRatios ?? [])].filter(f => f > 0.0 && f < 1.0).sort((a, b) => a - b)
    // Retry-on-limit: instead of spending the one final turn and grading, roll the
    // newest turns back off the context until `retryEditMargin` tokens are free, then
    // demand a compaction. 0 == classic final-turn-then-grade.
    this.maxNumRetryOnLimit = Math.max(0, Math.trunc(s.maxNumRetryOnLimit ?? 0))
    this.retryEditMargin = Math.trunc(s.retryEditMarginTokens ?? 2048)
    this.protectPrefix = Math.trunc(s.protectPrefix ?? 2) // leading messages a rollback must keep
    // When set (fraction of strictTarget), fire an URGENT nudge EVERY turn while
    // the retained context sits in [ratio*strictTarget, strictTarget].
    // "adaptive": the urgent band is sized from the recent tool outputs instead of a
    // fixed fraction (see adaptivePersistentTrigger).
    const ratio = s.persistentNudgeRatio
    this.persistentNudgeAdaptive = typeof ratio === 'string' && strip(ratio).toLowerCase() === 'adaptive'
    this.persistentNudgeObsMult = Number(s.persistentNudgeObsMult ?? 2.0)
    this.persistentNudgeRatio = !this.persistentNudgeAdaptive && ratio && Number(ratio) > 0.0 && Number(ratio) < 1.0 ? Number(ratio) : null
    this.compactionHint = s.compactionHint ?? ''
  }

  get enabled(): boolean {
    return this.budget > 0
  }

  get finalized(): boolean {
    return this.isFinalized
  }

  /** What it remembers — the fired tiers, the retries spent — to be carried across a reload. */
  state(): { nudged: number[]; isFinalized: boolean; tokRatio: number; nNudges: number; nRetryOnLimit: number; nTurnsRolledBack: number; consecRollbacks: number } {
    return { nudged: [...this.nudged], isFinalized: this.isFinalized, tokRatio: this.tokRatio, nNudges: this.nNudges, nRetryOnLimit: this.nRetryOnLimit, nTurnsRolledBack: this.nTurnsRolledBack, consecRollbacks: this.consecRollbacks }
  }

  restore(kept: { nudged?: readonly number[]; isFinalized?: boolean; tokRatio?: number; nNudges?: number; nRetryOnLimit?: number; nTurnsRolledBack?: number; consecRollbacks?: number } | null | undefined): void {
    if (kept === null || kept === undefined) return
    this.nudged = new Set(kept.nudged ?? [])
    this.isFinalized = kept.isFinalized === true
    if (typeof kept.tokRatio === 'number' && kept.tokRatio >= 0.5 && kept.tokRatio <= 3.0) this.tokRatio = kept.tokRatio
    this.nNudges = kept.nNudges ?? 0
    this.nRetryOnLimit = kept.nRetryOnLimit ?? 0
    this.nTurnsRolledBack = kept.nTurnsRolledBack ?? 0
    this.consecRollbacks = kept.consecRollbacks ?? 0
  }

  /**
   * Retained-context token count, CALIBRATED to the served tokenizer.
   *
   * The raw count's error against the served model's tokenizer is multiplicative,
   * so a fixed reserve cannot absorb it. The count is therefore scaled by
   * `tokRatio`, learned from the server's reported prompt token counts.
   */
  count(messages: readonly Message[]): number {
    return Math.trunc(countTokens(messages)[0] * this.tokRatio)
  }

  /**
   * Fold the server's reported `prompt_tokens` into `tokRatio`.
   *
   * Clamped to [0.5, 3.0]: a wilder ratio means something else went wrong and
   * must not be allowed to corrupt the budget.
   */
  calibrate(response: { usage?: { prompt_tokens?: unknown } | null } | null | undefined, sent: readonly Message[]): void {
    const usage = response?.usage
    if (usage === null || usage === undefined) return
    const pt = Math.trunc(Number(usage.prompt_tokens || 0))
    if (!Number.isFinite(pt) || pt <= 0) return
    const raw = countTokens(sent)[0]
    if (raw <= 0) return
    const ratio = pt / raw
    if (ratio >= 0.5 && ratio <= 3.0 && this.calibrateEnabled) this.tokRatio = ratio
  }

  /**
   * Pre-send budget check. Mutates internal state (fired tiers, finalized flag).
   * Returns any messages to append + a log fragment + the action to take.
   * `counted`, where a host gives it, stands for `count(messages)`.
   */
  evaluate(messages: readonly Message[], counted?: number): BudgetDecision {
    if (!this.enabled) return { tokenCount: 0, action: 'continue', messages: [], log: null }
    const tc = counted ?? this.count(messages)
    // Re-arm any tier / the final-turn grant the model has compacted back below.
    this.nudged = new Set([...this.nudged].filter(f => tc >= Math.trunc(this.budget * f)))
    if (tc > this.strictTarget) {
      // Roll back + retry takes precedence over the final turn while retries remain
      // and the protected prefix still leaves room to compact in.
      if (this.nRetryOnLimit < this.maxNumRetryOnLimit && this.strictTarget > this.retryEditMargin && messages.length > this.protectPrefix) {
        this.nRetryOnLimit += 1
        this.consecRollbacks += 1
        return { tokenCount: tc, action: 'rollback', messages: [], log: { budget_rollback_retry: this.nRetryOnLimit, tokens: tc } }
      }
      if (this.isFinalized) return { tokenCount: tc, action: 'stop', messages: [], log: { budget_stop: true, tokens: tc } }
      this.isFinalized = true
      return { tokenCount: tc, action: 'final_turn', messages: [{ role: 'user', content: this.finalMessage(tc) }], log: { budget_final_turn: true, tokens: tc } }
    }
    this.isFinalized = false
    // Persistent high-water nudge: once within ratio*strictTarget of the wall, nag
    // EVERY turn (not one-shot) so the model can't ignore a single warning and drift
    // into the wall. Takes precedence over the tiered nudge in this danger zone.
    if (this.persistentNudgeRatio && tc >= Math.trunc(this.strictTarget * this.persistentNudgeRatio)) {
      this.nNudges += 1
      return { tokenCount: tc, action: 'continue', messages: [{ role: 'user', content: this.persistentNudgeMessage(tc) }], log: { context_budget_nudge: 'persistent', tokens: tc } }
    }
    if (this.persistentNudgeAdaptive) {
      const [need, obs, rule] = this.adaptivePersistentTrigger(messages)
      if (this.strictTarget - tc < need) {
        this.nNudges += 1
        const frac = (this.strictTarget - need) / this.strictTarget
        return {
          tokenCount: tc, action: 'continue',
          messages: [{ role: 'user', content: this.persistentNudgeMessage(tc, frac) }],
          log: { context_budget_nudge: 'persistent', tokens: tc, persistent_rule: rule, persistent_need: need, recent_obs: obs },
        }
      }
    }
    // Escalating nudge: fire the highest crossed tier not yet fired (mark all crossed
    // so we never de-escalate to a lower-urgency message on a later turn).
    const crossed = this.nudgeRatios.filter(f => tc >= Math.trunc(this.budget * f))
    const toFire = crossed.filter(f => !this.nudged.has(f))
    if (toFire.length > 0) {
      const tier = Math.max(...toFire)
      for (const f of crossed) this.nudged.add(f)
      this.nNudges += 1
      return { tokenCount: tc, action: 'continue', messages: [{ role: 'user', content: this.nudgeMessage(tier, tc) }], log: { context_budget_nudge: tier, tokens: tc } }
    }
    return { tokenCount: tc, action: 'continue', messages: [], log: null }
  }

  /** Tool outputs considered by the adaptive urgent band. */
  static ADAPTIVE_OBS_WINDOW = 3
  /** The adaptive band never reaches below this fraction of the limit. */
  static ADAPTIVE_FLOOR = 0.5
  /** Width of the band when recent outputs are small (the classic 90% rule). */
  static ADAPTIVE_MIN_BAND = 0.1

  /**
   * Headroom below the limit inside which the adaptive urgent nudge fires.
   *
   * need = max(10% of the limit, c x the largest of the last 3 tool outputs), capped at
   * half the limit. A fixed band misses whenever one output is wider than the band (the
   * context jumps from below it straight past the limit); sizing it from the outputs
   * fires the nudge while there is still room for the next one. When outputs are small
   * this is exactly the 90% rule. Returns `[need, obs, rule]` where rule is "ratio"
   * (the 10% band), "obs" (output-sized) or "obs_capped" (hit the 50% floor).
   */
  adaptivePersistentTrigger(messages: readonly Message[]): [number, number, string] {
    const limit = this.strictTarget
    const tools = messages.slice(this.protectPrefix).filter(m => m.role === 'tool')
    let obs = 0
    for (const m of tools.slice(-BudgetController.ADAPTIVE_OBS_WINDOW)) obs = Math.max(obs, this.count([m]))
    const byRatio = Math.trunc(BudgetController.ADAPTIVE_MIN_BAND * limit)
    const byObs = Math.trunc(this.persistentNudgeObsMult * obs)
    const cap = Math.trunc((1.0 - BudgetController.ADAPTIVE_FLOOR) * limit)
    if (byObs <= byRatio) return [byRatio, obs, 'ratio']
    if (byObs > cap) return [cap, obs, 'obs_capped']
    return [byObs, obs, 'obs']
  }

  /**
   * The model actually condensed its context — stop digging deeper on the next
   * rollback. Dipping back under the limit is NOT enough: that happens every cycle of
   * a livelock, so only a real compaction resets the escalation.
   */
  noteCompaction(): void {
    this.consecRollbacks = 0
  }

  /**
   * Rollback depth for the current attempt.
   *
   * Normally exactly `retryEditMargin`: roll back the least that still leaves room
   * to compact in. Only once the model has ignored several rollbacks in a row does
   * the margin grow.
   */
  rollbackMargin(): number {
    const depth = Math.max(1, this.consecRollbacks - ROLLBACK_ESCALATE_AFTER)
    return Math.min(this.retryEditMargin * depth, Math.max(Math.floor((3 * this.strictTarget) / 4), this.retryEditMargin))
  }

  /**
   * Drop the NEWEST turns (in place) until the retained context leaves `margin`
   * free tokens under the strict target, so the model has room to issue a compaction
   * command instead of being stuck at the wall. Never touches the protected prefix and
   * never leaves an assistant `tool_calls` turn without its tool result.
   * Returns `[droppedMessages, tokensAfter]`.
   */
  rollbackToMargin(messages: Message[], protect?: number | null, margin?: number | null): [Message[], number] {
    const target = Math.max(this.strictTarget - (margin === null || margin === undefined ? this.rollbackMargin() : margin), 0)
    const keep = protect === null || protect === undefined ? this.protectPrefix : protect
    const dropped: Message[] = []
    while (messages.length > keep && this.count(messages) > target) {
      dropped.push(messages.pop() as Message)
      for (let last = messages.at(-1); messages.length > keep && last !== undefined && last.role === 'assistant' && last.tool_calls && last.tool_calls.length > 0; last = messages.at(-1)) dropped.push(messages.pop() as Message)
    }
    this.nTurnsRolledBack += dropped.length
    return [dropped.reverse(), this.count(messages)]
  }

  rollbackMessage(nDropped: number, tokensAfter: number, tried?: readonly string[] | null): string {
    let body =
      `[SYSTEM NOTICE — CONTEXT LIMIT HIT (retry ${this.nRetryOnLimit}/${this.maxNumRetryOnLimit})] Your context crossed the ${this.budget}-token limit, ` +
      `so your ${nDropped} most recent turn(s) were ROLLED BACK and are gone — that work is ` +
      `no longer in your context and cannot be recovered (${this.nTurnsRolledBack} turn(s) ` +
      `lost so far). You are now at ~${tokensAfter}/${this.strictTarget} tokens, which leaves ` +
      'room for exactly one thing: CONDENSE YOUR CONTEXT THIS TURN and do nothing else. ' +
      'Replace stale regions with short summaries.'
    if (this.compactionHint) body += ` ${this.compactionHint}`
    if (tried && tried.length > 0) {
      body +=
        '\nThese commands already ran and their output is what blew your budget, so their ' +
        'turns were discarded. Re-running them will just lose the context again — if you ' +
        'need one, make it print far less (head/grep/count instead of dumping):\n' +
        tried.map(c => `  - ${c}`).join('\n')
    }
    return body
  }

  finalMessage(tokens: number): string {
    return `[SYSTEM NOTICE] You have reached your context budget (${tokens}/${this.budget} tokens). ${this.finalWords}`
  }

  persistentNudgeMessage(tokens: number, ratio?: number | null): string {
    const at = ratio === null || ratio === undefined ? (this.persistentNudgeRatio ?? 0) : ratio
    let body =
      `You are at ${tokens}/${this.strictTarget} tokens — over ` +
      `${pyRound(at * 100)}% of your hard context limit and about ` +
      'to be cut off. Compact your context THIS TURN (do nothing else): remove stale regions ' +
      `now. ${this.persistentConsequence}`
    if (this.compactionHint) body += ` ${this.compactionHint}`
    return `CONTEXT BUDGET NUDGE (URGENT): ${body}`
  }

  /** Note contract appended to the 50% and 75% nudge tiers. */
  static NOTE_CONTRACT =
    'When you write a replacement note, COPY facts forward from the text you are ' +
    'replacing (quote them): every RULED OUT candidate with its reason and the words ' +
    "'do not retry'; the exact queries/commands already tried; exact values marked " +
    'VERIFIED or UNVERIFIED; and a NEXT line.'

  /**
   * Nudge text for the tier `frac`.
   *
   * <=25%: informational only; the compaction hint is NOT appended, since a how-to
   *   at this tier tends to trigger premature wholesale deletion.
   * <=50%: finish the current unit of work, then tidy once, following the note contract.
   * higher: compact settled spans without wiping (edits that keep very little of
   *   a region are usually followed by re-doing the deleted work), plus the note
   *   contract and the overflow consequence.
   */
  nudgeMessage(frac: number, tokens: number): string {
    const pct = pyRound(frac * 100)
    if (frac <= 0.25) {
      return (
        'CONTEXT BUDGET NUDGE: ' +
        `context is at ~${pct}% of your ${this.budget}-token budget (${tokens} tokens). ` +
        'No action needed. Before your next few searches, make sure your notes ' +
        'record which queries and documents you already tried.'
      )
    }
    let body: string
    if (frac <= 0.5) {
      body = `context is at ~${pct}% of your ${this.budget}-token budget (${tokens} tokens). Finish the unit of work in flight, then tidy ONCE. ${BudgetController.NOTE_CONTRACT}`
    } else {
      body =
        `context is at ~${pct}% of your ${this.budget}-token budget (${tokens} tokens) — ` +
        'close to the limit. Compact settled spans now — but do NOT wipe: edits ' +
        'keeping under 25% of the region they touch are usually followed by ' +
        're-doing the deleted work. ' +
        BudgetController.NOTE_CONTRACT +
        (this.overflowConsequence ? ` ${this.overflowConsequence}.` : '')
    }
    if (this.compactionHint) body += ` ${this.compactionHint}`
    return `CONTEXT BUDGET NUDGE: ${body}`
  }

  /**
   * Head/tail-truncate the NEWEST tool output so it leaves room under the budget
   * (only ever the newest message; cache-friendly).
   */
  capNewestOutput(messages: readonly Message[], toolContent: string, floor = 128): string {
    if (!this.enabled) return toolContent
    const base = countTokens(messages)[0]
    const room = this.strictTarget - base
    const body = countTokens([{ role: 'tool', content: toolContent }])[0]
    if (body <= room) return toolContent
    return headTailTruncate(toolContent, Math.max(room, floor), this.budget)
  }
}
