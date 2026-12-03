// Ported from facebookresearch/context-language-models (revision ca905d7, 2026-12-02):
//   clm/clm_harness/clm_agent/prompts.yaml
// Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved.
// Licensed under CC BY-NC 4.0: see the LICENSE file in this directory. This
// file is NOT under the MIT licence that covers the rest of hstack.
//
// Changes from the original, by hstack: only the "## Managing your context"
// section of the system template is ported — the rest of that template is the
// research harness's own contract (a THOUGHT before every action, one bash
// command a turn, the submit command), which is not Claude Code's. The
// mirror's path is a parameter where the original writes
// `/tmp/.live_ctx/LIVE_CTX_MAIN.txt`. A host may replace three sentences that
// describe that harness and not the method — the goal line, when the mirror is
// refreshed, and what an editing turn costs — and may add a paragraph of its
// own; left alone, the text is the original's.

/** What of the section a host says differently, each replacing the original's words. */
export type HostWords = {
  /** In place of: "keep going until the task is done or you run out of budget (no penalty for extra turns)". */
  goal?: string
  /** In place of: "(refreshed before every command)". */
  refreshed?: string
  /**
   * In place of the sentence on what an editing turn costs: "An editing turn is
   * free only when its command applies a real edit and prints nothing — any
   * stdout/stderr, a non-zero exit, or an edit that matches nothing costs a
   * normal turn."
   */
  turnCost?: string
  /** A paragraph of the host's own, placed after the one on locating text with code. */
  also?: string
}

/**
 * The model's instructions for managing its own context: the mirror-file protocol.
 * `contextBudget` is how the budget is said (the original fills in a token count).
 */
export function managingContext(args: { contextBudget: string; ctxFile: string; host?: HostWords }): string {
  const { contextBudget, ctxFile, host = {} } = args
  const goal = host.goal ?? 'keep going until the task is done or you run out of\nbudget (no penalty for extra turns)'
  const refreshed = host.refreshed ?? '(refreshed before\nevery command)'
  const turnCost = host.turnCost ?? 'An editing\nturn is free only when its command applies a real edit and prints nothing — any\nstdout/stderr, a non-zero exit, or an edit that matches nothing costs a normal turn.'
  return [
    '## Managing your context',
    '',
    `**Goal: maximize task success** — ${goal}. Your context budget is ${contextBudget}; each`,
    'result shows your current size.',
    '',
    `Your conversation is mirrored to \`${ctxFile}\` ${refreshed}. **Free up context by editing that file** — replace stale regions (big`,
    'outputs, dead ends, superseded notes) with a concise, specific summary. A bloated',
    `transcript wastes budget and dulls your reasoning, so compact as it grows. ${turnCost}`,
    '',
    '**Locate text with code — never paste or retype it** (context is long: retyping wastes',
    'tokens and usually mis-matches). Turns are numbered `[[CTX_TURN 1 …]]`, `[[CTX_TURN 2 …]]`,',
    '… in order from the top of the editable region (the hidden system/task prefix is NOT',
    'counted, so the first turn you can edit is 1). Match a turn by its `[[CTX_TURN <i> role=…]]`',
    'header, a block by a short unique first/last line, or slice on the headers:',
    "    python3 - <<'PY'",
    `    import re; p="${ctxFile}"; s=open(p).read()`,
    '    # collapse turn 7 (its header -> the next header); its body is never retyped:',
    '    s=re.sub(r"(\\[\\[CTX_TURN 7 [^\\]]*\\]\\]).*?(?=\\n\\[\\[CTX_TURN|\\Z)",',
    '             r"\\1\\n[grep done: parser.py:142 drops quoted commas; fix=csv.reader]", s, flags=re.S)',
    '    open(p,"w").write(s)',
    '    PY',
    ...(host.also !== undefined ? ['', host.also] : []),
    '',
    "**Rules:** don't `cat` this file (its text is already in your context). Keep the",
    '`[[CTX_TURN …]]` header of any turn you keep — emptying its text drops that turn; the',
    'system/task prefix is protected for you. Each result says whether the file changed or',
    'matched nothing.',
    '',
    '**Compact cheaply** — an edit forces everything *after* it to be re-read, so cost grows',
    'with how much text FOLLOWS the edit:',
    '- **Batch**: one large compaction beats many small edits.',
    "- **Mind what's below your edit** — it all gets re-read, so don't compact a small early",
    '  region while a long, still-useful tail sits beneath it (that re-reads the whole tail',
    "  for little gain). Keep a useful tail; if it's much larger than what you'd compact,",
    '  wait and compact head + tail together — UNLESS you expect to hit the context limit',
    '  soon, then compact now.',
    '- **Be generous in the summary**: the tail is re-read regardless, so a detailed',
    '  replacement is essentially free.',
  ].join('\n')
}
