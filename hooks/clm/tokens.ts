// Ported from facebookresearch/context-language-models (revision ca905d7, 2026-12-02):
//   clm/clm_harness/utils/tokens.py
// Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved.
// Licensed under CC BY-NC 4.0: see the LICENSE file in this directory. This
// file is NOT under the MIT licence that covers the rest of hstack.
//
// Changes from the original, by hstack: translated from Python to TypeScript;
// only the counting is ported — `count_tokens` on its offline path, the
// chars/4 estimate the original falls back to when tiktoken is unavailable,
// and that branch of `head_tail_truncate`. tiktoken itself, the per-turn
// snapshots (`record`, `annotate`) and the encoder cache are not: a plugin
// has no tokenizer to load and Claude Code keeps its own transcript.

import { len, str } from './context_string'
import type { Message } from './context_string'

/** Python's truth: nothing, zero, and anything empty are false. */
function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value as object).length > 0
  return true
}

/**
 * Yield every text piece that contributes to the prompt sent to the model.
 *
 * Crucially this includes `tool_calls[*].function.arguments` (where a bash
 * command lives): a bash-heavy agent stores most of its bytes there, so
 * counting only `content` would undercount the real prompt by ~2x.
 */
export function* iterText(messages: readonly unknown[] | null | undefined): Generator<string> {
  for (const msg of messages ?? []) {
    let content: unknown
    if (msg !== null && typeof msg === 'object' && !Array.isArray(msg)) {
      const m = msg as Message
      if (typeof m.reasoning_content === 'string') yield m.reasoning_content
      content = m.content
      for (const tc of m.tool_calls ?? []) {
        const fn = tc !== null && typeof tc === 'object' ? tc.function : null
        if (fn !== null && fn !== undefined && typeof fn === 'object') {
          if (truthy(fn.name)) yield str(fn.name)
          if (truthy(fn.arguments)) yield str(fn.arguments)
        }
      }
    } else content = msg
    if (typeof content === 'string') yield content
    else if (Array.isArray(content)) {
      for (const item of content) {
        if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
          const part = item as { text?: unknown; content?: unknown }
          yield str(truthy(part.text) ? part.text : truthy(part.content) ? part.content : '')
        } else yield str(item)
      }
    }
  }
}

/** ~4 chars/token estimate (fallback only, when tiktoken is unavailable). */
export function approxTokens(messages: readonly unknown[] | null | undefined): number {
  let chars = 0
  for (const text of iterText(messages)) chars += len(text)
  return Math.floor((chars + 1) / 4)
}

/** Token count over all message text. Returns `[tokens, method]`: here always the estimate. */
export function countTokens(messages: readonly unknown[] | null | undefined): [number, string] {
  return [approxTokens(messages), 'approx_chars4']
}

/**
 * Keep the head and tail of `text` totalling ~`keepTokens`, eliding the
 * middle with a marker. Cache-friendly: only ever applied to the NEWEST message
 * so earlier (cached) messages are never disturbed.
 */
export function headTailTruncate(text: string, keepTokens: number, budget: number): string {
  const approxChars = Math.max(keepTokens * 4, 256)
  const points = [...text]
  if (points.length <= approxChars) return text
  const half = Math.floor(approxChars / 2)
  const elided = points.length - 2 * half
  return `${points.slice(0, half).join('')}\n\n[... ~${elided} chars elided to respect the ${budget}-token context cap; narrow the command, or compact stale context with your context-editing tools ...]\n\n${points.slice(-half).join('')}`
}
