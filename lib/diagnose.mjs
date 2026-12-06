// diagnose — why the agent stopped on a red check, in AgentDebug's words.
//
// A block already says *what* failed. Whether the agent claimed it was done,
// ran the check and misread it, or changed code that was not the cause is the
// part that decides what it should do next, and the gate can tell those apart
// from what it already holds: the agent's last reply, its own early
// `hstack check` run, and the error it was sent back with last time.
//
// The error types are three of the taxonomy in "Where LLM Agents Fail and How
// They Can Learn From Failures" (arXiv:2509.25370, 2025), from its
// code, ulab-uiuc/AgentDebug `detector/error_definitions.py` (MIT). Their
// definitions are quoted in DEFINITIONS; how each is detected here is
// hstack's: no model is asked, so the gate stays as fast and as repeatable as
// the checks it runs.

import { closeSync, openSync, readSync, statSync } from 'node:fs';

export const DEFINITIONS = {
  progress_misjudge: 'Agent incorrectly evaluates progress toward completing the overall task goal, being either overly optimistic or pessimistic',
  outcome_misinterpretation: 'Agent correctly executes an action but incorrectly interprets the direct result or environment feedback from that action',
  causal_misattribution: 'Agent correctly identifies a failure phenomenon but attributes it to the wrong cause',
};

// A sentence that says the work is finished or passing. Matched per sentence,
// and a sentence that also says not, no, fail or never is not a claim: "the
// typecheck does not pass" is the report the gate asks for, not a slip.
const CLAIM = /\b(all (the )?(checks|tests) (now )?(pass|passed|passing|are green|green)|(checks?|tests?|typecheck|lint|build) (now )?(pass|passes|passed|succeed(s|ed)?|(is|are) green)|(it'?s|is|are|everything('s| is)?) (now )?(done|complete|fixed|working|passing|green)|works now|now works|all set|ready to (ship|merge)|verified)\b/i;
const NEGATED = /\b(not|no|never|fail\w*|broken|red|still)\b|n't\b/i;

/** Does this reply say the work is done or passing? */
export function claimsDone(text) {
  if (!text) return false;
  return String(text)
    .split(/(?<=[.!?])\s+|\n+/)
    .some((s) => CLAIM.test(s) && !NEGATED.test(s));
}

/** The first line of a check's output that names an error, else its first line. */
export function errorLine(tail = []) {
  const lines = tail.map((l) => String(l).trim()).filter(Boolean);
  return (lines.find((l) => /\berror\b|\bfail(ed|ure)?\b|✗|✖|assert/i.test(l)) || lines[0] || '').slice(0, 200);
}

/**
 * The agent's final reply of the turn, from Claude Code's transcript: the text
 * after its last tool call. Earlier text in the turn ("step one done") is
 * progress narration, not the report, and is left out.
 */
export function lastReply(transcriptPath) {
  if (!transcriptPath) return '';
  let raw = '';
  try {
    const size = statSync(transcriptPath).size;
    const length = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(length);
    const fd = openSync(transcriptPath, 'r');
    try { readSync(fd, buf, 0, length, size - length); } finally { closeSync(fd); }
    raw = buf.toString('utf8');
  } catch { return ''; }
  const parts = [];
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    if (entry.isSidechain) continue;
    const content = entry.message?.content;
    // A tool's result or the person's prompt: either way, the reply began after it.
    if (entry.type === 'user') break;
    if (entry.type !== 'assistant' || !Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j -= 1) {
      if (content[j].type === 'tool_use') return parts.join('\n');
      if (content[j].type === 'text') parts.unshift(content[j].text);
    }
  }
  return parts.join('\n');
}

/**
 * Name the slip behind a failure block, or null when nothing says which.
 *
 *   failed      the checks that failed, each with its output `tail`
 *   reply       the agent's final reply this turn
 *   ranItself   the agent ran `hstack check` on this same tree and saw it fail
 *   previous    { check name: error line } from the last time it was sent back
 */
export function diagnose({ failed = [], reply = '', ranItself = false, previous = {} }) {
  const names = failed.map((c) => c.name).join(', ');
  const same = failed.filter((c) => previous[c.name] && previous[c.name] === errorLine(c.tail));
  if (same.length) {
    const c = same[0];
    return {
      type: 'causal_misattribution',
      line: `Your last change did not reach the cause: ${c.name} fails with the same error as when you were last sent back — \`${errorLine(c.tail)}\`. Read that error again and change what it names, not the code around it.`,
    };
  }
  if (!claimsDone(reply)) return null;
  if (ranItself) {
    return {
      type: 'outcome_misinterpretation',
      line: `You ran \`hstack check\` on this exact tree and it reported ${names} failing, yet your reply says the work is done or passing. Read the result again: a red check is not a pass.`,
    };
  }
  return {
    type: 'progress_misjudge',
    line: `Your reply says the work is done or passing, but ${names} failed and you had not run \`hstack check\` on this tree. Fix it, run \`hstack check\`, and report only what its result shows.`,
  };
}
