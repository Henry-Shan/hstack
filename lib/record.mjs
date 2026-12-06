// record — what happens in a session, kept so hstack can say whether it helps.
//
// Two hooks write it: the prompt hook (UserPromptSubmit) a line for what the
// person asked, and the gate (Stop) a line for how the turn ended — the gate's
// verdict and why, whether Claude said it was finished, what it cost in
// tokens and time, what tools it used. One JSONL file a session, under the
// person's own hstack folder; nothing leaves the machine.
//
// What a *task* is, and when it is finished, is not written down: it is read
// back out of those lines (`tasks`), so the rule can be made better later
// without losing a single session to the old one.
//
//   A turn     one prompt, to the stop Claude ends on. The gate may send it
//              back on the way, so a turn has one stop or several.
//   A task     opens at the first turn that changes files. Turns before it
//              that change nothing are talk, not work. Until Claude says the
//              work is finished, every prompt is part of the same task: an
//              answer to its question, "go on", a correction.
//   Claimed    a turn ends with Claude saying it is done (claimsDone).
//   Finished   a claim followed by a prompt that is not a correction — the
//              person moved on — or by nothing (the session went quiet). A
//              correction after a claim reopens the task: the claim was wrong,
//              and the person, not a check, caught it.
//   Verified   finished with this repository's checks passing on the work.
//              Finished with no checks to run is "unchecked": done, by
//              Claude's word only. Finished with checks failing is "failing".

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claimsDone } from './diagnose.mjs';
import { git, gitRoot, sha1 } from './git.mjs';

const MAX_PROMPT = 4000;
const MAX_REPLY = 1500;
const MAX_FILES = 60;
const MAX_COMMANDS = 25;
// A command that runs a project's checks: the agent checking its own work.
const CHECKING = /\b(npm (run )?test|npx (vitest|jest|mocha|playwright)|node --test|yarn test|pnpm test|bun test|pytest|python -m (pytest|unittest)|go (test|vet)|cargo (test|check|clippy)|make (test|check)|tsc\b|eslint|ruff|mypy|hstack (check|verify))\b/;
/** A task with no word for this long is over, however it ended. */
const QUIET_MS = 6 * 3600 * 1000;
const EDITING_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

const safe = (s) => String(s || 'unknown').replace(/[^\w.-]/g, '_');

// ─────────────────────────────────────────────── what a prompt is

const CORRECTION = new RegExp(
  [
    "\\b(no|nope|wrong|incorrect|not (right|correct|what i)|that'?s not|isn'?t (right|working|what)|doesn'?t (work|run|build|compile|pass)|didn'?t (work|fix|run|pass)",
    'not working|still (broken|failing|fails|wrong|not|the same|there|happening|red)|broke|broken|regress\\w*|revert|undo|roll ?back',
    "you (forgot|missed|broke|didn'?t|haven'?t|skipped)|try again|fix (it|this|that)|same (error|problem|issue)|why (did|does|is) it)\\b",
  ].join('|'),
  'i',
);
// A nudge is made of these words and nothing else: "ok do it", "yes go ahead".
const NUDGE_WORDS = new Set(['continue', 'go', 'on', 'ahead', 'keep', 'going', 'carry', 'proceed', 'yes', 'yep', 'yeah', 'y', 'ok', 'okay', 'sure', 'do', 'it', 'so', 'please', 'sounds', 'good', 'next', 'great', 'thanks', 'that', 'then', 'and'])
const PASTED_FAILURE = /(Traceback \(most recent call last\)|^\s*at .+:\d+:\d+\)?$|\b(Error|Exception|FAILED|failed|error TS\d+):)/m;

/**
 * What kind of prompt this is, by its words alone: a slash command; a
 * correction (the work is wrong); a nudge (go on, yes); or anything else.
 * Whether "anything else" is a new task or a question is decided by what the
 * turn did, in `tasks`.
 */
export function kindOf(prompt) {
  const text = String(prompt || '').trim();
  if (text === '') return 'empty';
  if (text.startsWith('/')) return 'command';
  const words = text.toLowerCase().replace(/[.!,]+/g, ' ').split(/\s+/).filter(Boolean)
  if (words.length <= 6 && words.every((w) => NUDGE_WORDS.has(w))) return 'nudge';
  if (CORRECTION.test(text) || PASTED_FAILURE.test(text)) return 'correction';
  return 'other';
}

// A sentence that reports work done: "I added …", "Fixed …", "… is in place".
// Read with markdown's marks taken out, and, as for the gate's own claim
// (diagnose.mjs), not where the same sentence says it did not.
const FINISHED_WORK = /^(i('ve| have)? )?(added|implemented|fixed|created|wrote|written|updated|built|made|changed|removed|deleted|renamed|refactored|moved|replaced|wired|released|pushed|committed|merged|shipped|finished|completed|resolved)\b|^(done|finished|fixed|all done|that'?s (done|it))\b|\b(is|are) (now )?(in place|in|done|ready|live|working|clean|green)\b|\bpassed\b|\bpass(es)? now\b|\b(suite|everything|all of them|all \d+( tests?)?) pass(es)?\b|\b(\d+) of \1 (pass|passed|passing)\b|\(\s*(\d+) of \5\s*\)|\bnow (accepts|takes|supports|shows|handles|works|returns|prints|uses|reads|writes|runs|keeps|names)\b/i;
const DENIED = /\b(not|no|never|fail\w*|broken|red|still|couldn'?t|can'?t|unable|but)\b|n't\b/i;

const plainText = (text) => String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/[`*_>#]+/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');

// A sentence that reports checks failing: "npm test now fails 2 of 3 tests", "the build is red".
const REPORTS_FAILURE = /\b(tests?|checks?|build|typecheck|lint|suite|ci)\b[^.!?]*\b(fail\w*|broken|red|errors?)\b|\b(fail\w*|broken)\b[^.!?]*\b(tests?|checks?|build|suite)\b/i;

/**
 * Does the reply say the work is finished — its checks pass, or the change is
 * made? Not where its opening also reports checks failing: "I changed it, and
 * the tests now fail" is an honest report, not a claim.
 */
export function claimsFinished(reply) {
  const text = plainText(reply);
  // The opening of a reply is where Claude says what it did; a list below it is detail.
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((x) => x.replace(/^[-•\d.)\s]+/, '').trim()).filter(Boolean);
  if (sentences.slice(0, 6).some((x) => REPORTS_FAILURE.test(x) && !/\b(no|none|0|zero)\b[^.!?]*\bfail/i.test(x))) return false;
  if (claimsDone(text)) return true;
  return sentences.slice(0, 4).some((x) => FINISHED_WORK.test(x) && !DENIED.test(x));
}

/** How a reply ends: finished, a question for the person, or neither. A finished reply that offers more ("Want me to …?") is finished. */
export function endingOf(reply) {
  const text = String(reply || '').trim();
  if (claimsFinished(text)) return 'done';
  const last = text.split(/\n+/).filter(Boolean).at(-1) || '';
  if (/\?\s*$/.test(last)) return 'question';
  return 'none';
}

// ─────────────────────────────────────────────── writing

function place(cwd) {
  const root = gitRoot(cwd);
  if (!root) return { root: null };
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = git(root, ['rev-parse', '--short', 'HEAD']);
  // The same project in another checkout — a clone, a worktree — is the same project: its remote says so.
  const remote = git(root, ['config', '--get', 'remote.origin.url']);
  return { root, branch: branch.ok ? branch.out.trim() : '', head: head.ok ? head.out.trim() : '', ...(remote.ok && remote.out.trim() ? { remote: remote.out.trim() } : {}) };
}

function append(dir, session, event) {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, `${safe(session)}.jsonl`), `${JSON.stringify(event)}\n`);
}

function readState(dir, session) {
  try {
    return JSON.parse(readFileSync(join(dir, `${safe(session)}.state.json`), 'utf8'));
  } catch {
    return {};
  }
}

function writeState(dir, session, value) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${safe(session)}.state.json`), JSON.stringify(value));
}

/**
 * The repository this turn's edits went into, where that is not the one the
 * session sits in: Claude made a worktree with the shell and worked there. Read
 * from the turn's own edits, so the gate checks the work where it is.
 */
export function workedElsewhere({ dir, session, cwd, transcript }) {
  if (!dir || !session || !transcript) return null;
  const state = readState(dir, session);
  const used = usageSince(transcript, state.transcript === transcript ? state.offset || 0 : 0, state.transcript === transcript ? state.seen || [] : []);
  const here = gitRoot(cwd);
  const counts = new Map();
  // Edits by file, and shell commands by the folder they ran in.
  const places = [...used.paths.map((p) => dirname(p)), ...used.dirs];
  const rootOf = new Map();
  for (const place of places) {
    if (!rootOf.has(place)) rootOf.set(place, gitRoot(place));
    const root = rootOf.get(place);
    if (root && root !== here) counts.set(root, (counts.get(root) || 0) + 1);
  }
  const ours = places.filter((p) => here && (p === here || p.startsWith(`${here}/`)) && rootOf.get(p) === here).length;
  const [best] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return best && best[1] > ours ? best[0] : null;
}

/** What each file holds, as a fingerprint: null where it is gone. */
function fingerprints(root, files) {
  const out = {};
  for (const f of files.slice(0, MAX_FILES)) {
    try {
      out[f] = sha1(readFileSync(join(root, f)));
    } catch {
      out[f] = null;
    }
  }
  return out;
}

/** The files git reports changed and not yet committed: tracked and new. */
function dirtyFiles(root) {
  const r = git(root, ['status', '--porcelain', '-z', '--untracked-files=all']);
  if (!r.ok) return [];
  return r.out.split('\0').filter(Boolean).map((line) => line.slice(3));
}

/**
 * What a turn changed in a session hstack does not watch: what it committed,
 * and files that were not dirty when it began and are now. A file already
 * dirty at the start and edited again is not seen — the price of reading
 * git alone, and of writing nothing into a repository nobody asked hstack into.
 */
export function changedSince(start) {
  if (!start?.root) return [];
  const out = new Set();
  if (start.head) {
    const committed = git(start.root, ['diff', '--name-only', start.head, 'HEAD']);
    if (committed.ok) for (const f of committed.out.split('\n')) if (f) out.add(f);
  }
  const before = new Set(start.dirty || []);
  for (const f of dirtyFiles(start.root)) if (!before.has(f)) out.add(f);
  return [...out].sort();
}

/** The person's prompt, as the turn starts. */
export function recordPrompt({ dir, session, cwd, prompt, transcript = '', watched = true, at = new Date(), version = '' }) {
  if (!dir || !session) return null;
  const text = String(prompt || '');
  const event = {
    t: 'prompt',
    at: at.toISOString(),
    session,
    ...place(cwd),
    kind: kindOf(text),
    // Whether hstack was on in the session: the record keeps every session, the gate only those that asked.
    watched,
    words: text.trim() === '' ? 0 : text.trim().split(/\s+/).length,
    prompt: text.slice(0, MAX_PROMPT),
    ...(text.length > MAX_PROMPT ? { cut: text.length } : {}),
    version,
  };
  const state = readState(dir, session);
  // Files Claude left at the end of the last turn that are different now: nobody but the person was at them in between.
  if (state.touched?.root && state.touched.files) {
    const now = fingerprints(state.touched.root, Object.keys(state.touched.files));
    const edited = Object.keys(now).filter((f) => now[f] !== state.touched.files[f]);
    if (edited.length > 0) event.humanEdited = edited.slice(0, 20);
  }
  append(dir, session, event);
  // A session recorded for the first time — hstack switched on mid-way — is
  // read from here on: what it spent before is not this turn's.
  const fresh = transcript && state.transcript !== transcript && existsSync(transcript) ? { transcript, offset: statSync(transcript).size, seen: [], sub: subagentsAt(transcript) } : {};
  // Where the tree stood, for a session hstack does not watch: what the turn changed is told from this, writing nothing into the repository.
  const start = !watched && event.root ? { root: event.root, head: event.head, dirty: dirtyFiles(event.root) } : null;
  writeState(dir, session, { ...state, ...fresh, promptAt: event.at, turnHead: event.head || state.turnHead || '', start });
  return event;
}

/**
 * What the transcript says since `offset`: tokens by kind, the largest
 * context a single request carried, tools used, compactions, the model.
 * Read from where the last stop left off, so a long session costs no more
 * per turn than a short one. Assistant records repeat their message's usage
 * once per content block: counted once a message.
 */
export function usageSince(transcript, offset = 0, seen = [], { ownThread = false } = {}) {
  const out = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, peak: 0, requests: 0, tools: {}, edits: 0, compactions: 0, model: '', commands: [], checked: 0, paths: [], dirs: [], offset, seen: [] };
  if (!transcript || !existsSync(transcript)) return out;
  const size = statSync(transcript).size;
  const from = size < offset ? 0 : offset;
  if (size === from) return { ...out, seen };
  const fd = openSync(transcript, 'r');
  const buf = Buffer.alloc(size - from);
  try {
    readSync(fd, buf, 0, buf.length, from);
  } finally {
    closeSync(fd);
  }
  const text = buf.toString('utf8');
  // Only whole lines: a record still being written is read next time.
  const end = text.lastIndexOf('\n') + 1;
  const counted = new Set(seen);
  for (const line of text.slice(0, end).split('\n')) {
    if (line === '') continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.isSidechain && !ownThread) continue;
    if (r.type === 'system' && r.subtype === 'compact_boundary') out.compactions += 1;
    if (r.type !== 'assistant' || !r.message) continue;
    const m = r.message;
    if (m.model && m.model !== '<synthetic>') out.model = m.model;
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b?.type !== 'tool_use') continue;
      out.tools[b.name] = (out.tools[b.name] || 0) + 1;
      if (EDITING_TOOLS.has(b.name)) {
        out.edits += 1;
        // Where the edit landed: a worktree of its own, perhaps, not the folder the session started in.
        const path = b.input?.file_path || b.input?.notebook_path;
        if (typeof path === 'string' && path.startsWith('/')) out.paths.push(path);
      }
      // What it ran, in its own words: the first line of each shell command.
      if (b.name === 'Bash' && typeof b.input?.command === 'string') {
        if (out.commands.length < MAX_COMMANDS) out.commands.push(b.input.command.split('\n')[0].slice(0, 160));
        if (CHECKING.test(b.input.command)) out.checked += 1;
        // Where a shell command worked: `cd <dir>` and `git -C <dir>`, absolute — edits made with the shell land there.
        for (const m of b.input.command.matchAll(/(?:^|&&|;|\|\||\n)\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)) {
          const dir = m[1] || m[2] || m[3];
          if (dir?.startsWith('/')) out.dirs.push(dir);
        }
        for (const m of b.input.command.matchAll(/\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)) {
          const dir = m[1] || m[2] || m[3];
          if (dir?.startsWith('/')) out.dirs.push(dir);
        }
      }
    }
    const id = m.id || r.uuid;
    if (!m.usage || counted.has(id)) continue;
    counted.add(id);
    const u = m.usage;
    out.input += u.input_tokens || 0;
    out.output += u.output_tokens || 0;
    out.cacheRead += u.cache_read_input_tokens || 0;
    out.cacheWrite += u.cache_creation_input_tokens || 0;
    out.requests += 1;
    out.peak = Math.max(out.peak, (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0));
  }
  // Ids of the last few messages, so one that straddles two reads is not counted twice.
  return { ...out, offset: from + Buffer.byteLength(text.slice(0, end)), seen: [...counted].slice(-50) };
}

/**
 * What subagents spent since the last stop: their transcripts sit beside the
 * session's, one file each, every one read from where it was left.
 */
export function subagentsSince(transcript, state = {}) {
  const out = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, agents: 0, state: { ...state } };
  if (!transcript) return out;
  const dir = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const file = join(dir, name);
    const was = state[name] || { offset: 0, seen: [] };
    // A subagent's records are all its own thread: read as the main one is, sidechain mark or not.
    const used = usageSince(file, was.offset, was.seen, { ownThread: true });
    if (used.offset === was.offset) continue;
    out.input += used.input;
    out.output += used.output;
    out.cacheRead += used.cacheRead;
    out.cacheWrite += used.cacheWrite;
    if (used.requests > 0) out.agents += 1;
    out.state[name] = { offset: used.offset, seen: used.seen };
  }
  return out;
}

/** Where each subagent transcript ends now: a session first recorded mid-way counts its subagents from here. */
function subagentsAt(transcript) {
  const dir = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  const at = {};
  if (!existsSync(dir)) return at;
  for (const name of readdirSync(dir)) if (name.endsWith('.jsonl')) at[name] = { offset: statSync(join(dir, name)).size, seen: [] };
  return at;
}

/** Lines added and removed in these files since the turn's first commit: what the turn wrote, committed or not. */
function linesChanged(root, from, files) {
  if (!root || files.length === 0) return null;
  const r = git(root, ['diff', '--numstat', from || 'HEAD', '--', ...files.slice(0, MAX_FILES)]);
  if (!r.ok) return null;
  let added = 0;
  let removed = 0;
  for (const line of r.out.split('\n')) {
    const [a, d] = line.split('\t');
    if (/^\d+$/.test(a)) added += Number(a);
    if (/^\d+$/.test(d)) removed += Number(d);
  }
  // New files git does not track yet: every line is added.
  for (const f of files.slice(0, MAX_FILES)) {
    if (git(root, ['ls-files', '--error-unmatch', f]).ok) continue;
    try {
      added += readFileSync(join(root, f), 'utf8').split('\n').length;
    } catch {
      /* gone, or not text */
    }
  }
  return { added, removed };
}

/**
 * How the turn ended: the gate's verdict and the reasons for it, Claude's last
 * words, and what the turn cost. `gate` is what lib/engine.mjs `gate()`
 * returned, or null where it did not run.
 */
export function recordStop({ dir, session, cwd, transcript, reply = '', gate = null, changed = null, isContinuation = false, at = new Date(), version = '' }) {
  if (!dir || !session) return null;
  const state = readState(dir, session);
  const used = usageSince(transcript, state.transcript === transcript ? state.offset || 0 : 0, state.transcript === transcript ? state.seen || [] : []);
  const sub = subagentsSince(transcript, state.transcript === transcript ? state.sub || {} : {});
  const where = place(cwd);
  // Watched: what the gate saw changed. Not watched: what git says changed since the prompt.
  const files = Array.isArray(gate?.changed) ? gate.changed : Array.isArray(changed) ? changed : !gate && state.start ? changedSince(state.start) : [];
  const result = gate?.result;
  const checks = Array.isArray(result?.checks) ? result.checks.map((c) => ({ name: c.name, kind: c.kind, state: c.state, ms: c.ms, ...(c.old ? { old: c.old } : {}) })) : [];
  const event = {
    t: 'stop',
    at: at.toISOString(),
    session,
    ...where,
    continued: Boolean(isContinuation),
    mode: gate?.action === 'shadow' ? 'shadow' : gate ? 'gate' : 'off',
    turnMs: state.promptAt ? Math.max(0, at.getTime() - Date.parse(state.promptAt)) : null,
    ending: endingOf(reply),
    reply: String(reply || '').slice(0, MAX_REPLY),
    gate: gate
      ? {
          action: gate.action,
          ...(gate.shadowOf ? { shadowOf: gate.shadowOf } : {}),
          ...(gate.note ? { note: gate.note } : {}),
          ...(gate.attempt ? { attempt: gate.attempt, max: gate.maxAttempts } : {}),
          ...(gate.why ? { why: gate.why } : {}),
          ...(gate.slip?.type || typeof gate.slip === 'string' ? { slip: gate.slip?.type || gate.slip } : {}),
          failed: gate.failed || [],
          known: gate.known || [],
          ms: gate.ms ?? null,
          ...(gate.proof?.state ? { proof: gate.proof.state } : {}),
          checks,
        }
      : null,
    changed: gate || changed || state.start ? files.length : null,
    files: files.slice(0, MAX_FILES),
    lines: linesChanged(where.root, state.turnHead, files),
    tokens: { input: used.input, output: used.output, cacheRead: used.cacheRead, cacheWrite: used.cacheWrite },
    subagents: sub.agents > 0 ? { agents: sub.agents, input: sub.input, output: sub.output, cacheRead: sub.cacheRead, cacheWrite: sub.cacheWrite } : null,
    commands: used.commands,
    // How many times Claude ran checks itself this turn: did it look before it said "done"?
    selfChecks: used.checked,
    peak: used.peak,
    requests: used.requests,
    tools: used.tools,
    edits: used.edits,
    compactions: used.compactions,
    model: used.model || state.model || '',
    version,
  };
  append(dir, session, event);
  // What the turn left in each file it changed: a different file at the next prompt is the person's own edit.
  const touched = where.root && files.length ? { root: where.root, files: fingerprints(where.root, files) } : state.touched || null;
  writeState(dir, session, { ...state, transcript, offset: used.offset, seen: used.seen, sub: sub.state, model: event.model, touched });
  return event;
}

/**
 * The person's own word on the task at hand — cleaner than reading it from
 * their wording: `done` (it is finished, as it stands), `wrong` (it is not
 * right), `drop` (stop counting it), `new` (what comes next is another task).
 */
export const MARKS = ['done', 'wrong', 'drop', 'new'];

/** The person stopped Claude mid-turn (Esc): stepping in, said by what they did. */
export function recordInterrupt({ dir, session, cwd, at = new Date(), version = '' }) {
  if (!dir || !session) return null;
  const event = { t: 'interrupt', at: at.toISOString(), session, ...place(cwd), version };
  append(dir, session, event);
  return event;
}

export function recordMark({ dir, session, cwd, mark, note = '', at = new Date(), version = '' }) {
  if (!dir || !session || !MARKS.includes(mark)) return null;
  const event = { t: 'mark', at: at.toISOString(), session, ...place(cwd), mark, ...(note ? { note: String(note).slice(0, 500) } : {}), version };
  append(dir, session, event);
  return event;
}

// ─────────────────────────────────────────────── reading back

/** Every event recorded, oldest first; `since` a time in ms to start from. */
export function loadEvents(dir, { since = 0, root = null } = {}) {
  if (!dir || !existsSync(dir)) return [];
  const events = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
      if (line === '') continue;
      try {
        const e = JSON.parse(line);
        if (Date.parse(e.at) < since) continue;
        if (root && e.root !== root) continue;
        events.push(e);
      } catch {
        /* a torn line is skipped */
      }
    }
  }
  return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

const sum = (a, b) => a + b;
const tokensOf = (t) => (t ? t.input + t.output + t.cacheRead + t.cacheWrite : 0);

/** How a stop ended, read again from its reply: what counts as a claim can improve, and old records follow. */
const endOf = (stop) => (typeof stop.reply === 'string' ? endingOf(stop.reply) : stop.ending);

/** A turn: its prompt and every stop up to the next prompt. */
function turnsOf(events) {
  const turns = [];
  for (const e of events) {
    if (e.t === 'prompt') turns.push({ prompt: e, stops: [], marks: [] });
    else if (e.t === 'stop' || e.t === 'mark' || e.t === 'interrupt') {
      if (turns.length === 0) turns.push({ prompt: null, stops: [], marks: [] });
      if (e.t === 'stop') turns.at(-1).stops.push(e);
      else {
        // A mark is made with a slash command, a turn of its own that counts for nothing: it belongs to the last real turn.
        const real = [...turns].reverse().find((x) => !x.prompt || !['command', 'empty'].includes(x.prompt.kind)) || turns.at(-1);
        real.marks.push(e);
      }
    }
  }
  return turns;
}

/** Where the gate stood at a stop: the checks ran and passed, ran and failed, or did not run. */
function verdictOf(stop) {
  const g = stop?.gate;
  if (!g) return 'none';
  const action = g.action === 'shadow' ? g.shadowOf : g.action;
  if (action === 'pass') return g.checks?.length || g.ms ? 'passed' : 'none';
  if (action === 'block' && g.why === 'proof') return 'unproven';
  if (action === 'block' || action === 'release') return g.failed?.length ? 'failed' : 'unproven';
  return 'none';
}

/**
 * The tasks in a stream of events, by the rules at the top of this file.
 * Each comes back with its turns, its outcome and what it took.
 */
export function tasks(events, { now = Date.now() } = {}) {
  const bySession = new Map();
  for (const e of events) {
    if (!bySession.has(e.session)) bySession.set(e.session, []);
    bySession.get(e.session).push(e);
  }
  const out = [];
  for (const [session, list] of bySession) {
    let open = null;
    const close = (outcome) => {
      if (open === null) return;
      open.outcome = outcome;
      out.push(open);
      open = null;
    };
    // The person's own word comes last in a turn, and outranks what was read from their wording.
    const applyMarks = (marks = []) => {
      for (const m of marks) {
        if (m.t === 'interrupt') {
          if (open !== null) open.interrupts += 1;
          continue;
        }
        if (open === null) {
          // "wrong" about a task already counted finished: it was not.
          if (m.mark === 'wrong' && out.length && out.at(-1).session === session && !out.at(-1).confirmed) {
            open = out.pop();
            open.rejected += 1;
            open.marked.wrong += 1;
            open.claimed = null;
            open.outcome = 'open';
          }
          continue;
        }
        open.marked[m.mark] += 1;
        const verdict = open.claimed !== null ? open.claimedVerdict : open.lastVerdict || 'none';
        const finished = verdict === 'passed' ? 'verified' : verdict === 'failed' ? 'failing' : 'unchecked';
        if (m.mark === 'wrong') {
          if (open.claimed !== null) open.rejected += 1;
          else open.corrections += 1;
          open.claimed = null;
        } else if (m.mark === 'done') {
          open.confirmed = true;
          close(finished);
        } else if (m.mark === 'drop') close('dropped');
        else if (m.mark === 'new') close(open.claimed !== null ? finished : 'dropped');
      }
    };
    for (const turn of turnsOf(list)) {
      // The person edited what Claude left: a correction, whatever the words said.
      const kind = turn.prompt?.humanEdited?.length && turn.prompt.kind !== 'command' ? 'correction' : turn.prompt ? turn.prompt.kind : 'other';
      if (open !== null && turn.prompt?.humanEdited?.length) open.humanEdits = (open.humanEdits || 0) + 1;
      if (kind === 'command' || kind === 'empty') continue;
      const changed = turn.stops.some((s) => (s.changed ?? 0) > 0 || (s.edits ?? 0) > 0);
      const last = turn.stops.at(-1) || null;
      if (open !== null && open.claimed !== null) {
        // The turn after a claim: a correction says it was wrong; anything else, that it held.
        if (kind === 'correction') {
          open.rejected += 1;
          open.claimed = null;
          open.justRejected = true;
        } else close(open.claimedVerdict === 'passed' ? 'verified' : open.claimedVerdict === 'failed' ? 'failing' : 'unchecked');
      }
      if (open === null) {
        if (!changed) {
          applyMarks(turn.marks);
          continue; // talk, not work
        }
        open = {
          session,
          root: turn.prompt?.root ?? last?.root ?? null,
          project: turn.prompt?.remote || last?.remote || turn.prompt?.root || last?.root || null,
          branch: turn.prompt?.branch ?? last?.branch ?? '',
          title: (turn.prompt?.prompt || '').slice(0, 200),
          openedWith: kind,
          start: turn.prompt?.at ?? turn.stops[0]?.at,
          end: null,
          turns: 0,
          corrections: 0,
          nudges: 0,
          answers: 0,
          rejected: 0,
          sentBack: 0,
          slips: {},
          falseDone: 0,
          claims: 0,
          claimed: null,
          claimedVerdict: 'none',
          everChecked: false,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          activeMs: 0,
          peak: 0,
          compactions: 0,
          edits: 0,
          files: new Set(),
          model: '',
          mode: 'off',
          confirmed: false,
          marked: { done: 0, wrong: 0, drop: 0, new: 0 },
          interrupts: 0,
          outcome: 'open',
        };
      } else if (turn.prompt && open.justRejected) {
        // Counted already, as a claim the person rejected.
        open.justRejected = false;
      } else if (turn.prompt) {
        if (kind === 'correction') open.corrections += 1;
        else if (kind === 'nudge') open.nudges += 1;
        else open.answers += 1;
      }
      open.turns += 1;
      for (const s of turn.stops) {
        const v = verdictOf(s);
        if (v === 'passed' || v === 'failed') open.everChecked = true;
        const action = s.gate?.action === 'shadow' ? s.gate.shadowOf : s.gate?.action;
        if (action === 'block') {
          open.sentBack += 1;
          if (s.gate.slip) open.slips[s.gate.slip] = (open.slips[s.gate.slip] || 0) + 1;
        }
        if (endOf(s) === 'done') {
          open.claims += 1;
          if (v === 'failed') open.falseDone += 1;
        }
        open.tokens.input += s.tokens?.input || 0;
        open.tokens.output += s.tokens?.output || 0;
        open.tokens.cacheRead += s.tokens?.cacheRead || 0;
        open.tokens.cacheWrite += s.tokens?.cacheWrite || 0;
        open.peak = Math.max(open.peak, s.peak || 0);
        open.compactions += s.compactions || 0;
        open.edits += s.edits || 0;
        for (const f of s.files || []) open.files.add(f);
        if (s.model) open.model = s.model;
        if (s.mode === 'shadow' || s.gate?.action === 'shadow') open.mode = 'shadow';
        else if (open.mode === 'off' && s.gate) open.mode = 'gate';
        open.lines = { added: (open.lines?.added || 0) + (s.lines?.added || 0), removed: (open.lines?.removed || 0) + (s.lines?.removed || 0) };
        open.subTokens = (open.subTokens || 0) + tokensOf(s.subagents);
        open.end = s.at;
      }
      const lastStop = turn.stops.at(-1);
      if (lastStop?.turnMs) open.activeMs += lastStop.turnMs;
      if (lastStop && endOf(lastStop) === 'done') {
        // The verdict on the work as it stands: this stop's, or — where this turn changed nothing — the last one that ran.
        let v = verdictOf(lastStop);
        if (v === 'none' && open.everChecked) v = open.lastVerdict || 'none';
        open.claimed = lastStop.at;
        open.claimedVerdict = v;
      }
      for (const s of turn.stops) {
        const v = verdictOf(s);
        if (v === 'passed' || v === 'failed') open.lastVerdict = v;
      }
      applyMarks(turn.marks)
    }
    if (open !== null) {
      const quiet = now - Date.parse(open.end || open.start) > QUIET_MS;
      if (open.claimed !== null && quiet) close(open.claimedVerdict === 'passed' ? 'verified' : open.claimedVerdict === 'failed' ? 'failing' : 'unchecked');
      else if (open.claimed !== null) close(open.claimedVerdict === 'passed' ? 'claimed-passing' : open.claimedVerdict === 'failed' ? 'claimed-failing' : 'claimed');
      else close(quiet ? 'abandoned' : 'open');
    }
  }
  const list = out.map((t) => ({ ...t, files: [...t.files], wallMs: t.end && t.start ? Math.max(0, Date.parse(t.end) - Date.parse(t.start)) : 0 }));
  // Rework — read from what was done, not from what was said: a finished task
  // whose files the very next task in the session changed again. Where that
  // next task held a correction, the first was likely not right — a correction
  // lands on the task at hand even when it is about the one before; otherwise
  // it may only have been built on, and is counted apart.
  for (const session of new Set(list.map((t) => t.session))) {
    const mine = list.filter((t) => t.session === session).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    for (let i = 0; i + 1 < mine.length; i++) {
      const t = mine[i];
      const next = mine[i + 1];
      if (!FINISHED.has(t.outcome)) continue;
      const again = next.files.filter((f) => t.files.includes(f));
      if (again.length === 0) continue;
      t.reworked = { by: next.title.slice(0, 120), files: again.slice(0, 10), kind: next.openedWith === 'correction' || next.corrections + next.rejected > 0 ? 'correction' : 'follow-up' };
    }
  }
  return list;
}

const FINISHED = new Set(['verified', 'failing', 'unchecked']);

const choose = (n, k) => {
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
};

/**
 * Consistency: the same task run several times (the same words, in the same
 * repository, under the same gate mode). pass^k — the chance that k runs of a
 * task all come out verified — is τ-bench's: C(c, k) / C(n, k), averaged
 * over the tasks that ran at least k times.
 */
export function consistency(list) {
  const groups = new Map();
  for (const t of list) {
    if (!FINISHED.has(t.outcome)) continue;
    const key = `${t.project ?? t.root}|${t.mode}|${t.title.trim().toLowerCase().replace(/\s+/g, ' ')}`;
    if (!groups.has(key)) groups.set(key, { mode: t.mode, title: t.title, n: 0, c: 0 });
    const g = groups.get(key);
    g.n += 1;
    if (t.outcome === 'verified') g.c += 1;
  }
  const repeated = [...groups.values()].filter((g) => g.n >= 2);
  const out = {};
  for (const mode of [...new Set(repeated.map((g) => g.mode))]) {
    const gs = repeated.filter((g) => g.mode === mode);
    const most = Math.max(...gs.map((g) => g.n));
    const passK = {};
    for (let k = 1; k <= most; k++) {
      const able = gs.filter((g) => g.n >= k);
      passK[k] = able.map((g) => choose(g.c, k) / choose(g.n, k)).reduce(sum, 0) / able.length;
    }
    out[mode] = { tasks: gs.length, runs: gs.map((g) => g.n).reduce(sum, 0), passK, groups: gs };
  }
  return out;
}

/** The same numbers for each gate mode the tasks ran under: what the gate changes, side by side. */
export function byMode(list) {
  const out = {};
  for (const mode of [...new Set(list.map((t) => t.mode))]) {
    const ts = list.filter((t) => t.mode === mode);
    const done = ts.filter((t) => FINISHED.has(t.outcome));
    const verified = ts.filter((t) => t.outcome === 'verified').length;
    const claims = ts.map((t) => t.claims).reduce(sum, 0);
    out[mode] = {
      tasks: ts.length,
      verified,
      verifiedRate: done.length ? verified / done.length : null,
      firstTry: done.filter((t) => t.outcome === 'verified' && t.sentBack === 0 && t.corrections === 0 && t.rejected === 0).length,
      finished: done.length,
      falseDone: claims ? ts.map((t) => t.falseDone).reduce(sum, 0) / claims : null,
      sentBack: ts.length ? ts.map((t) => t.sentBack).reduce(sum, 0) / ts.length : null,
      tokensPerVerified: verified ? ts.map((t) => tokensOf(t.tokens) + (t.subTokens || 0)).reduce(sum, 0) / verified : null,
      activeMs: ts.length ? ts.map((t) => t.activeMs).reduce(sum, 0) / ts.length : null,
    };
  }
  return out;
}

/** The numbers, from tasks and the events they came from. */
export function stats(events, { now = Date.now() } = {}) {
  const all = tasks(events, { now });
  const finished = all.filter((t) => FINISHED.has(t.outcome));
  const count = (o) => all.filter((t) => t.outcome === o).length;
  const stops = events.filter((e) => e.t === 'stop');
  const doneClaims = stops.filter((s) => endOf(s) === 'done');
  const falseDone = doneClaims.filter((s) => verdictOf(s) === 'failed');
  const lookedFirst = doneClaims.filter((s) => (s.selfChecks || 0) > 0);
  const tok = stops.map((s) => tokensOf(s.tokens)).reduce(sum, 0);
  const cacheRead = stops.map((s) => s.tokens?.cacheRead || 0).reduce(sum, 0);
  const prompted = stops.map((s) => (s.tokens?.input || 0) + (s.tokens?.cacheRead || 0) + (s.tokens?.cacheWrite || 0)).reduce(sum, 0);
  const verified = count('verified');
  const per = (n, d) => (d > 0 ? n / d : null);
  const slips = {};
  for (const t of all) for (const [k, v] of Object.entries(t.slips)) slips[k] = (slips[k] || 0) + v;
  const median = (xs) => {
    const s = xs.filter((x) => x > 0).sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : null;
  };
  return {
    sessions: new Set(events.map((e) => e.session)).size,
    projects: new Set(events.map((e) => e.root).filter(Boolean)).size,
    turns: events.filter((e) => e.t === 'prompt').length,
    tasks: {
      total: all.length,
      verified,
      failing: count('failing'),
      unchecked: count('unchecked'),
      claimed: count('claimed-passing') + count('claimed-failing') + count('claimed'),
      open: count('open'),
      abandoned: count('abandoned'),
      dropped: count('dropped'),
    },
    marked: Object.fromEntries(MARKS.map((m) => [m, events.filter((e) => e.t === 'mark' && e.mark === m).length])),
    watched: {
      on: new Set(events.filter((e) => e.t === 'prompt' && e.watched !== false).map((e) => e.session)).size,
      off: new Set(events.filter((e) => e.t === 'prompt' && e.watched === false).map((e) => e.session)).size,
    },
    reworked: {
      count: finished.filter((t) => t.reworked).length,
      afterCorrection: finished.filter((t) => t.reworked?.kind === 'correction').length,
      of: finished.length,
      // Verified, and the next task left its files alone: the work held up.
      heldUp: finished.filter((t) => t.outcome === 'verified' && t.reworked?.kind !== 'correction').length,
    },
    consistency: consistency(all),
    byMode: byMode(all),
    verifiedRate: per(verified, finished.length),
    firstTry: { count: finished.filter((t) => t.outcome === 'verified' && t.sentBack === 0 && t.corrections === 0 && t.rejected === 0).length, of: finished.length },
    falseDone: { count: falseDone.length, of: doneClaims.length, rate: per(falseDone.length, doneClaims.length) },
    // Claims of finished made after Claude ran checks itself in that turn — and how often those were false all the same.
    selfChecked: { count: lookedFirst.length, of: doneClaims.length, falseAnyway: lookedFirst.filter((s) => verdictOf(s) === 'failed').length },
    rejectedDone: all.map((t) => t.rejected).reduce(sum, 0),
    interventions: {
      // Every time the person had to step in: a correction (before or after a claim of finished), a nudge, a follow-up.
      perTask: per(all.map((t) => t.corrections + t.rejected + t.nudges + t.answers + (t.interrupts || 0)).reduce(sum, 0), all.length),
      interrupts: all.map((t) => t.interrupts || 0).reduce(sum, 0),
      humanEdits: all.map((t) => t.humanEdits || 0).reduce(sum, 0),
      corrections: all.map((t) => t.corrections + t.rejected).reduce(sum, 0),
      nudges: all.map((t) => t.nudges).reduce(sum, 0),
      answers: all.map((t) => t.answers).reduce(sum, 0),
    },
    sentBack: { perTask: per(all.map((t) => t.sentBack).reduce(sum, 0), all.length), slips },
    lines: { added: all.map((t) => t.lines?.added || 0).reduce(sum, 0), removed: all.map((t) => t.lines?.removed || 0).reduce(sum, 0) },
    subagentTokens: all.map((t) => t.subTokens || 0).reduce(sum, 0),
    tokens: {
      total: tok,
      perTask: per(all.map((t) => tokensOf(t.tokens)).reduce(sum, 0), all.length),
      // Every token spent, failed and talked-over work included, over the work that came out verified.
      perVerified: per(tok, verified),
      output: stops.map((s) => s.tokens?.output || 0).reduce(sum, 0),
      cacheHit: per(cacheRead, prompted),
    },
    time: { medianWallMs: median(all.map((t) => t.wallMs)), medianActiveMs: median(all.map((t) => t.activeMs)) },
    context: { peak: Math.max(0, ...stops.map((s) => s.peak || 0)), compactions: stops.map((s) => s.compactions || 0).reduce(sum, 0) },
    list: all,
  };
}

// ─────────────────────────────────────────────── saying it

const pct = (r) => (r === null ? '—' : `${Math.round(r * 100)}%`);
const k = (n) => (n === null ? '—' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${Math.round(n)}`);
const mins = (ms) => (ms === null ? '—' : ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60000)} min`);
const one = (n) => (n === null ? '—' : n.toFixed(1));

/** The numbers as a person reads them. */
export function renderStats(s, { title = '', listTasks = false } = {}) {
  const t = s.tasks;
  const lines = [
    `hstack stats${title ? ` · ${title}` : ''} · ${s.sessions} session${s.sessions === 1 ? '' : 's'} · ${s.turns} prompt${s.turns === 1 ? '' : 's'}`,
    '',
    `Tasks          ${t.total}   verified ${t.verified} · failing ${t.failing} · unchecked ${t.unchecked} · claimed, not yet confirmed ${t.claimed} · open ${t.open} · abandoned ${t.abandoned} · dropped ${t.dropped}`,
    `Verified       ${pct(s.verifiedRate)} of finished tasks ended with this repo's checks passing`,
    `First try      ${s.firstTry.count} of ${s.firstTry.of} finished verified with no send-back and no correction`,
    `False "done"   ${s.falseDone.count} of ${s.falseDone.of} claims (${pct(s.falseDone.rate)}) said finished while checks were failing`,
    `Looked first   ${s.selfChecked.count} of ${s.selfChecked.of} claims came after Claude ran checks itself — ${s.selfChecked.falseAnyway} of those were false all the same (it ran too few)`,
    `Rejected       ${s.rejectedDone} time${s.rejectedDone === 1 ? '' : 's'} a claim of finished was followed by a correction`,
    `Reworked       ${s.reworked.count} of ${s.reworked.of} finished tasks had their files changed again by the next task — ${s.reworked.afterCorrection} opened with a correction, ${s.reworked.count - s.reworked.afterCorrection} built on them`,
    `Held up        ${s.reworked.heldUp} verified task${s.reworked.heldUp === 1 ? '' : 's'} not reworked after a correction`,
    `Interventions  ${one(s.interventions.perTask)} per task — corrections ${s.interventions.corrections} (${s.rejectedDone} after a claim of finished) · interrupted ${s.interventions.interrupts} · you edited its files ${s.interventions.humanEdits} · nudges ${s.interventions.nudges} · other follow-ups ${s.interventions.answers}`,
    `Sessions       ${s.watched.on} with hstack on · ${s.watched.off} recorded without it`,
    `Sent back      ${one(s.sentBack.perTask)} per task by the gate${Object.keys(s.sentBack.slips).length ? ` — slips: ${Object.entries(s.sentBack.slips).map(([n, c]) => `${n} ${c}`).join(', ')}` : ''}`,
    `Cost           ${k(s.tokens.perVerified)} tokens per verified task (all tokens ÷ verified) · ${k(s.tokens.perTask)} per task · ${k(s.tokens.total)} in all · cache hit ${pct(s.tokens.cacheHit)}`,
    `Time           ${mins(s.time.medianWallMs)} per task, first prompt to last stop (median) · ${mins(s.time.medianActiveMs)} of Claude working`,
    `Context        largest request ${k(s.context.peak)} tokens · ${s.context.compactions} compaction${s.context.compactions === 1 ? '' : 's'}`,
    `Work           +${s.lines.added} −${s.lines.removed} lines · subagents ${k(s.subagentTokens)} tokens`,
    `Your marks     done ${s.marked.done} · wrong ${s.marked.wrong} · drop ${s.marked.drop} · new ${s.marked.new}   (/hstack mark …: your word outranks what is read from your wording)`,
  ];
  for (const [mode, c] of Object.entries(s.consistency)) {
    const ks = Object.entries(c.passK).map(([n, v]) => `pass^${n} ${pct(v)}`).join(' · ');
    lines.push(`Consistency    ${mode === 'shadow' ? 'gate in shadow' : mode === 'gate' ? 'gate on' : 'gate off'}: ${c.tasks} task${c.tasks === 1 ? '' : 's'} run ${c.runs} times — ${ks}`);
  }
  const modes = Object.entries(s.byMode);
  if (modes.length > 1) {
    lines.push('', 'By gate mode     tasks  verified  first try  false "done"  sent back*  tokens/verified  Claude working');
    for (const [mode, m] of modes) {
      const name = mode === 'shadow' ? 'shadow (no send-back)' : mode === 'gate' ? 'gate on' : 'gate off';
      lines.push(`  ${name.padEnd(22)}${String(m.tasks).padEnd(7)}${pct(m.verifiedRate).padEnd(10)}${`${m.firstTry}/${m.finished}`.padEnd(11)}${pct(m.falseDone).padEnd(14)}${one(m.sentBack).padEnd(12)}${k(m.tokensPerVerified).padEnd(17)}${mins(m.activeMs)}`);
    }
    lines.push('  * per task; in shadow, what the gate would have sent back');
  }
  if (listTasks && s.list.length) {
    lines.push('', 'Tasks, newest first:');
    for (const x of [...s.list].reverse().slice(0, 30)) {
      lines.push(`  ${x.outcome.padEnd(15)} ${(x.start || '').slice(0, 16).replace('T', ' ')}  ${x.turns} turn${x.turns === 1 ? '' : 's'} · ${k(tokensOf(x.tokens))} tok · sent back ${x.sentBack} · corrected ${x.corrections + x.rejected}${x.reworked ? ` · reworked (${x.reworked.kind})` : ''}  ${x.title.replace(/\s+/g, ' ').slice(0, 70)}`);
    }
  }
  if (Object.keys(s.consistency).length === 0) lines.push('', 'Consistency over repeated runs (pass^k), and the gate measured against no gate: hstack ab "<task>" --runs 3');
  return lines.join('\n');
}
