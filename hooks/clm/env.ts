// Ported from facebookresearch/context-language-models (revision ca905d7, 2026-12-02):
//   clm/clm_harness/context_env/env.py
// Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved.
// Licensed under CC BY-NC 4.0: see the LICENSE file in this directory. This
// file is NOT under the MIT licence that covers the rest of hstack.
//
// Changes from the original, by hstack: translated from Python to TypeScript;
// only what decides is ported — `step`'s reconciliation of an edited mirror,
// `_apply_edit`, the readout and `status_line`. What ran commands in a Harbor
// sandbox is not (`setup_dirs`, `wrap`, `execute`, the upload and download of
// the mirror, the head/tail cap on an observation, the submit warning): a
// plugin does not run Claude Code's tools. `reconcile` is `step` without its
// I/O, and returns the candidate where the original assigns it over
// `messages` in place; `overConsequence` is the end of the "STILL OVER" note,
// written inline in the original, for a host whose session does not end there.

import { BudgetController, pyRound } from './budget'
import { parseBack, strip } from './context_string'
import type { Message } from './context_string'
import * as editGate from './edit_gate'
import { countTokens } from './tokens'

/**
 * An applied edit that moves fewer tokens than this is mirror noise (a trailing newline,
 * a line rewritten identically), not context management; nCtxSyncsReal skips it.
 */
export const TRIVIAL_EDIT_TOKENS = 32
export const TRIVIAL_EDIT_FRACTION = 0.01

// A command that names the context directory only through one of these path parts is not
// an attempt to edit the mirror, so it gets no "your edit matched nothing" note.
const NOT_AN_EDIT = ['SUBCTX', 'finished_subagents', 'subagents']

export type EditRecord = { edit: string; before: number; after: number; prefix: number }

/** What one reconciliation came to: the note for the model, and the context if it changed. */
export type Reconciled = { note: string; ctxChanged: boolean; candidate: Message[] | null; touchedCtx: boolean; editRec: EditRecord }

/** The conversation environment's bookkeeping: what the original's `ContextEnv` decides. */
export class ContextEnv {
  budget: BudgetController
  protect: number
  allowEditGrowth: boolean
  contextBudgetTokens: number
  ctxDir: string
  ctxFile: string
  /** How the "STILL OVER" note ends. */
  overConsequence = "or you'll get one final turn and the session ends."
  // Growth since the last applied edit, for the context_status reply.
  tokensAtLastEdit = 0
  turnsSinceEdit = 0
  nCtxSyncs = 0
  // Syncs whose token delta clears the trivial-edit bar. Raw nCtxSyncs also
  // counts parseBack round-trips that move ZERO tokens, so edit counts
  // should use this counter, not the raw one.
  nCtxSyncsReal = 0
  nCtxGrew = 0
  nCtxRejected = 0

  constructor(s: { budget: BudgetController; ctxDir: string; ctxFile: string; protect?: number; allowEditGrowth?: boolean; contextBudgetTokens?: number }) {
    this.budget = s.budget
    this.ctxDir = s.ctxDir
    this.ctxFile = s.ctxFile
    this.protect = s.protect ?? 2
    this.allowEditGrowth = s.allowEditGrowth ?? true
    this.contextBudgetTokens = Math.trunc(s.contextBudgetTokens || 0)
  }

  /** The counters, to be carried across a reload. */
  state(): { tokensAtLastEdit: number; turnsSinceEdit: number; nCtxSyncs: number; nCtxSyncsReal: number; nCtxGrew: number; nCtxRejected: number } {
    return { tokensAtLastEdit: this.tokensAtLastEdit, turnsSinceEdit: this.turnsSinceEdit, nCtxSyncs: this.nCtxSyncs, nCtxSyncsReal: this.nCtxSyncsReal, nCtxGrew: this.nCtxGrew, nCtxRejected: this.nCtxRejected }
  }

  restore(kept: Partial<ReturnType<ContextEnv['state']>> | null | undefined): void {
    if (kept === null || kept === undefined) return
    this.tokensAtLastEdit = kept.tokensAtLastEdit ?? 0
    this.turnsSinceEdit = kept.turnsSinceEdit ?? 0
    this.nCtxSyncs = kept.nCtxSyncs ?? 0
    this.nCtxSyncsReal = kept.nCtxSyncsReal ?? 0
    this.nCtxGrew = kept.nCtxGrew ?? 0
    this.nCtxRejected = kept.nCtxRejected ?? 0
  }

  /**
   * Reply to a `context_status` call. The tool is not advertised, but a model that
   * calls it anyway gets this line rather than a rejection.
   */
  statusLine(messages: readonly Message[], tokens: number): string {
    const limit = this.budget.strictTarget || this.contextBudgetTokens || 0
    const used = tokens || countTokens(messages)[0]
    if (!limit) return `${used} tokens in context (no budget set).`
    const rate = this.turnsSinceEdit > 0 && used > this.tokensAtLastEdit ? (used - this.tokensAtLastEdit) / this.turnsSinceEdit : 0.0
    const free = Math.max(limit - used, 0)
    const turns = rate > 0 ? Math.trunc(free / rate) : null
    return (
      `${used}/${limit} tokens = ${pyRound((100 * used) / limit)}% of your context budget ` +
      `used; ${free} free, growing ~${pyRound(Math.round(rate * 10) / 10)} tokens/turn recently` +
      `${turns !== null ? `, about ${turns} turns of headroom left` : ''}.`
    )
  }

  /** Was the command an attempt to edit the mirror? */
  touched(command: string): boolean {
    return command.includes('LIVE_CTX_MAIN') || (command.includes(this.ctxDir) && !NOT_AN_EDIT.some(s => command.includes(s)))
  }

  /**
   * The env-side turn, after the command has run: reconcile the edit. `rendered`
   * is the mirror as it was written before the command, `readBack` as it is now
   * (null if it could not be read). `limit` is what an edit must fit.
   */
  reconcile(args: { command: string; messages: readonly Message[]; rendered: string; readBack: string | null; returnCode: number; limit?: number }): Reconciled {
    const { command, messages, rendered, readBack, returnCode } = args
    this.turnsSinceEdit += 1
    const touchedCtx = this.touched(command)
    const before = countTokens(messages)[0]
    const limit = args.limit ?? (this.budget.strictTarget || this.contextBudgetTokens || 0)
    const editRec: EditRecord = { edit: 'none', before, after: before, prefix: countTokens(messages.slice(0, this.protect))[0] }
    let ctxNote = ''
    let ctxChanged = false
    let candidate: Message[] | null = null

    if (readBack !== null && strip(readBack) !== strip(rendered)) {
      ;[ctxNote, ctxChanged, candidate] = this.applyEdit(messages, rendered, readBack, before, limit, editRec)
    } else if (touchedCtx) {
      if (returnCode !== 0) {
        ctxNote = `\n[LIVE_CTX_MAIN.txt: NO change — your command exited ${returnCode} (see error above), so nothing was compacted (still ~${before} tokens).]`
      } else {
        ctxNote =
          '\n[LIVE_CTX_MAIN.txt: NO change — your edit matched nothing, so ' +
          `context is still ~${before} tokens. Match text you have already ` +
          'seen, or target the real turn headers, which look like ' +
          '`[[CTX_TURN 12 role=assistant]]` (turn index first, then role).]'
      }
    }
    return { note: ctxNote, ctxChanged, candidate, touchedCtx, editRec }
  }

  /**
   * The size line appended to an observation. Reports the SAME number the gate
   * enforces — the calibrated count against the strict target — so the OVER hint
   * can fire before enforcement.
   */
  readout(tokensNow: number): string {
    const shownBudget = this.budget.strictTarget || this.contextBudgetTokens || 0
    const over = tokensNow <= (this.budget.strictTarget || 0) ? '' : ` — OVER; compact ${this.ctxFile} now`
    return `\n[context: ~${tokensNow}/${shownBudget} tokens${over}]`
  }

  applyEdit(messages: readonly Message[], rendered: string, readBack: string, before: number, limit: number, editRec: EditRecord): [string, boolean, Message[] | null] {
    const prefix = messages.slice(0, this.protect)
    const candidate = parseBack(readBack, prefix)
    const after = countTokens(candidate)[0]
    const baseline = countTokens(parseBack(rendered, prefix))[0]
    editRec.before = baseline
    editRec.after = after
    if (after > baseline && !editGate.mayGrow({ allowGrowth: this.allowEditGrowth, limit, after })) {
      this.nCtxRejected += 1
      const rule = editGate.rejectRule({ allowGrowth: this.allowEditGrowth, limit })
      return [editGate.rejectedNote({ baseline, after, before, rule }), false, null]
    }

    this.nCtxSyncs += 1
    // Delta measured baseline-vs-after, both round-tripped through render/parse, so
    // the comparison uses one ruler.
    const editable = Math.max(baseline - editRec.prefix, 1)
    if (Math.abs(baseline - after) >= Math.max(TRIVIAL_EDIT_TOKENS, Math.trunc(TRIVIAL_EDIT_FRACTION * editable))) this.nCtxSyncsReal += 1
    const grew = after > baseline
    if (grew) this.nCtxGrew += 1
    this.budget.noteCompaction()
    this.tokensAtLastEdit = after
    this.turnsSinceEdit = 0
    let note: string
    if (grew) {
      note =
        '\n[LIVE_CTX_MAIN.txt: edit applied but it GREW context ' +
        `~${baseline}->${after} tokens (it fits, so it was kept). If you ` +
        'meant to condense, you likely duplicated content instead of ' +
        'replacing it.]'
    } else if (limit && after > limit) {
      note =
        `\n[LIVE_CTX_MAIN.txt: edit applied — context ~${before}->${after} ` +
        `tokens, but STILL OVER the ~${limit}-token limit. Compact more ` +
        `NOW (delete stale turns/outputs) ${this.overConsequence}]`
    } else {
      note = `\n[LIVE_CTX_MAIN.txt: edit applied — context ~${before}->${after} tokens, ${candidate.length} turns]`
    }
    return [note, true, candidate]
  }
}
