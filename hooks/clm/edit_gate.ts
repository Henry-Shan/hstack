// Ported from facebookresearch/context-language-models (revision ca905d7, 2026-12-02):
//   clm/clm_harness/context_env/edit_gate.py
// Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved.
// Licensed under CC BY-NC 4.0: see the LICENSE file in this directory. This
// file is NOT under the MIT licence that covers the rest of hstack.
//
// Changes from the original, by hstack: translated from Python to TypeScript;
// the `CLM_EDIT_GATE` environment variable is passed in rather than read, since
// a plugin's module has no environment of its own.

/**
 * Fit vs shrink: which rule is in force, and the frozen rejection wording.
 *
 * The rejection note is prompt text shown to the model; its wording must not
 * change.
 *
 * Precedence: explicit setting over the environment's over default (fit).
 */

export const SHRINK_RULE = 'A compaction must SHRINK context'

const GATES: Record<string, boolean> = { fit: true, shrink: false, '1': true, true: true, yes: true, on: true, '0': false, false: false, no: false, off: false }

/** `fit` / `shrink` (or a boolean: true = fit, false = shrink) -> allow growth. */
function parseGate(value: unknown, source: string): boolean {
  if (typeof value === 'boolean') return value
  const key = String(value).trim().toLowerCase()
  if (!(key in GATES)) throw new Error(`${source} must be fit or shrink (or a boolean), got ${JSON.stringify(value)}`)
  return GATES[key] as boolean
}

/**
 * `passed` is the setting (null/undefined = unset). `env` is the value of
 * CLM_EDIT_GATE, where there is one.
 *
 * Both accept `fit` or `shrink`; the setting also accepts a boolean
 * (true = fit, false = shrink).
 */
export function resolveAllowEditGrowth(passed: unknown, env?: string | null): boolean {
  if (passed !== null && passed !== undefined) return parseGate(passed, 'allow_edit_growth')
  return parseGate(env || 'fit', 'CLM_EDIT_GATE')
}

export function fitRule(limit: number): string {
  return `An edit must FIT the ${limit}-token limit`
}

/**
 * Growth is allowed under the fit gate when the result still fits.
 *
 * With no budget there is no 'fits' to test, so growth stays refused.
 */
export function mayGrow(args: { allowGrowth: boolean; limit: number; after: number }): boolean {
  return Boolean(args.allowGrowth && args.limit && args.after <= args.limit)
}

export function rejectRule(args: { allowGrowth: boolean; limit: number }): string {
  if (args.allowGrowth && args.limit) return fitRule(args.limit)
  return SHRINK_RULE
}

export function rejectedNote(args: { baseline: number; after: number; before: number; rule: string }): string {
  return `\n[LIVE_CTX_MAIN.txt: edit REJECTED — it GREW context ~${args.baseline}->${args.after} tokens, so it was NOT applied (still ~${args.before}). ${args.rule}: you likely duplicated/appended content — replace stale text with a SHORTER summary instead.]`
}
