// Live context, the part that touches the disk: where a session's mirror is
// kept, and the small commands the model edits it with.
//
// The mirror is the conversation, so it is kept as private as the transcript
// it mirrors: under the person's own Claude folder, in a directory only they
// can enter. What turns an edited mirror back into a context is not here —
// that is hooks/context.ts, which runs inside the session; this file only
// rewrites text, and needs no session to be tested.

import { existsSync, mkdirSync, chmodSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MIRROR = 'LIVE_CTX_MAIN.txt';

const safe = (id) => String(id || 'none').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);

/** Where a session's mirror lives, under hstack's own folder. */
export const liveDir = (home, session) => join(home, 'live', safe(session));

/**
 * Make a session's mirror, private to the person, and say where it is; or,
 * with `on: false`, remove it. Mirrors of sessions long over are cleared here:
 * a session ends and nothing says so.
 */
export function setLive({ home, session, on, at = new Date() }) {
  if (!session) return { error: 'no session to keep a context for' };
  const dir = liveDir(home, session);
  if (!on) { rmSync(dir, { recursive: true, force: true }); return { path: null }; }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, MIRROR);
  if (!existsSync(path)) writeFileSync(path, '', { mode: 0o600 });
  chmodSync(path, 0o600);
  const all = join(home, 'live');
  for (const name of readdirSync(all)) {
    if (name === safe(session)) continue;
    try { if (at.getTime() - statSync(join(all, name)).mtimeMs > 7 * 24 * 3600 * 1000) rmSync(join(all, name), { recursive: true, force: true }); } catch { /* gone already */ }
  }
  return { path };
}

const HEADER = /^\[\[CTX_TURN\s+(\d+)\s+role=[A-Za-z][\w-]*(?:\s+id=[\w-]+)?\s*\]\]\s*$/gm;

/** `7`, `7-19`, `3,5,8-12`: the turns meant, or null where it is not a list of turns. */
export function turnsOf(spec) {
  if (typeof spec !== 'string' || !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(spec)) return null;
  const turns = new Set();
  for (const part of spec.split(',')) {
    const [from, to = from] = part.split('-').map(Number);
    if (to < from || to - from > 100_000) return null;
    for (let n = from; n <= to; n += 1) turns.add(n);
  }
  return turns;
}

/**
 * Rewrite a mirror's text: the turns named are removed, and — with a note —
 * the first of them is replaced by it. The rest of the file is left byte for
 * byte, so that what the session reads back as unchanged is unchanged.
 */
export function rewrite(text, turns, note) {
  const heads = [...text.matchAll(HEADER)].map((m) => ({ n: Number(m[1]), at: m.index }));
  const have = new Set(heads.map((h) => h.n));
  const missing = [...turns].filter((n) => !have.has(n));
  if (!heads.length) return { error: 'the context has no turns to edit' };
  if (missing.length) return { error: `no turn ${missing.slice(0, 5).join(', ')} in the context: it has turns ${heads[0].n} to ${heads.at(-1).n}` };
  let out = text.slice(0, heads[0].at);
  let isPlaced = false;
  heads.forEach((head, i) => {
    const block = text.slice(head.at, heads[i + 1]?.at ?? text.length);
    if (!turns.has(head.n)) { out += block; return; }
    if (note !== undefined && !isPlaced) {
      // A header with no id: read back, that is a note, not the message it replaced.
      out += `[[CTX_TURN ${head.n} role=note]]\n${note.trim()}\n\n`;
      isPlaced = true;
    }
  });
  return { text: `${out.trimEnd()}\n`, removed: turns.size };
}

/** One of the model's edits to its own context: `collapse`, `drop`, or `status`. */
export function ctx({ home, session, op, spec, note }) {
  const path = join(liveDir(home, session), MIRROR);
  if (!session || !existsSync(path)) return { code: 1, err: 'live context is not on in this session' };
  const text = readFileSync(path, 'utf8');
  if (op === 'status') {
    // The original's reply to `context_status`, as the session last wrote it beside the mirror.
    const status = join(liveDir(home, session), 'STATUS.txt');
    return { code: 0, out: existsSync(status) ? readFileSync(status, 'utf8').trim() : 'the context has not been mirrored yet' };
  }
  if (op === 'versions') {
    // The edits that can be undone, as the session last wrote them beside the mirror.
    const versions = join(liveDir(home, session), 'VERSIONS.txt');
    return { code: 0, out: existsSync(versions) ? readFileSync(versions, 'utf8').trim() : 'no edit of the context can be undone yet: none has become the conversation' };
  }
  if (op === 'undo') {
    // Asked for here, done by the session as the turn ends: only the engine
    // can be handed the messages back. What came of the asking is said by
    // the session, under this command's result.
    if (spec !== undefined && !/^[1-9]\d?$/.test(String(spec))) return { code: 2, err: `how many edits? hstack ctx undo, or hstack ctx undo 2 — not ${JSON.stringify(spec)}` };
    return { code: 0, out: '' };
  }
  if (op === 'list') {
    // The turns, a line each: what there is to name, without reading the file.
    const heads = [...text.matchAll(/^\[\[CTX_TURN\s+(\d+)\s+role=([A-Za-z][\w-]*)(?:\s+id=[\w-]+)?\s*\]\]\s*$/gm)];
    if (!heads.length) return { code: 0, out: 'the context has no turns yet' };
    const wide = String(heads.at(-1)[1]).length;
    const lines = heads.map((head, i) => {
      const body = text.slice(head.index + head[0].length, heads[i + 1]?.index ?? text.length).trim();
      const first = (body.split('\n').find((line) => line.trim()) || '').trim();
      return `${head[1].padStart(wide)}  ${head[2].padEnd(11)} ~${String(Math.ceil(body.length / 4)).padStart(6)} tokens  ${first.length > 90 ? `${first.slice(0, 89)}…` : first}`;
    });
    return { code: 0, out: lines.join('\n') };
  }
  if (op === 'note') {
    // A note of the model's own, added after the last turn: a tracker, a plan.
    // The header is the original's; a role that is no message's reads back as a note.
    if (!(note || '').trim()) return { code: 2, err: "note needs the text, on stdin: hstack ctx note <<'NOTE' … NOTE" };
    const numbers = [...text.matchAll(/^\[\[CTX_TURN\s+(\d+)\s+role=[A-Za-z][\w-]*(?:\s+id=[\w-]+)?\s*\]\]\s*$/gm)].map((m) => Number(m[1]));
    const n = numbers.length ? Math.max(...numbers) + 1 : 1;
    writeFileSync(path, `${text.trimEnd()}${text.trim() ? '\n\n' : ''}[[CTX_TURN ${n} role=notes]]\n${note.trim()}\n`, { mode: 0o600 });
    return { code: 0, out: '' };
  }
  if (op !== 'collapse' && op !== 'drop') return { code: 2, err: 'hstack ctx list | collapse <turns> (the note on stdin) | drop <turns> | note (the text on stdin) | undo [how many] | versions | status' };
  const turns = turnsOf(spec);
  if (!turns) return { code: 2, err: `which turns? Give them as 7, 7-19 or 3,5,8-12 — not ${JSON.stringify(spec ?? '')}` };
  if (op === 'collapse' && !(note || '').trim()) return { code: 2, err: "collapse needs the note that replaces the turns, on stdin: hstack ctx collapse 7-19 <<'NOTE' … NOTE" };
  const made = rewrite(text, turns, op === 'collapse' ? note : undefined);
  if (made.error) return { code: 2, err: made.error };
  writeFileSync(path, made.text, { mode: 0o600 });
  // Nothing is printed: what became of the edit is said by the session, which checks it.
  return { code: 0, out: '' };
}

/**
 * Is this hstack's own `hstack ctx`, and nothing else? The note of a
 * `collapse` comes in a here-document whose delimiter is quoted, which the
 * shell copies without reading: no expansion, no substitution. So a note may
 * say anything; it is the commands around the notes that must be these and
 * only these.
 */
export function isCtxCommand(command) {
  if (typeof command !== 'string') return false;
  const text = command.replace(/\n+$/, '');
  // The list, whole or cut to its ends: `head` and `tail` given only a count
  // read what is piped to them and nothing else.
  if (/^hstack ctx (status|versions|undo( [1-9]\d?)?|list( \| (head|tail) -(n )?\d{1,4})?)$/.test(text)) return true;
  // Edits, one to a line and any number of them: a model that has several
  // turns to settle settles them in one command. Each line is read as the
  // shell reads it — a command, or the opening of a here-document whose body
  // runs to the first line that is its delimiter alone — and each must be one
  // of hstack's own, whole. Lines one after another are commands one after
  // another: nothing is joined, piped or substituted between them.
  const lines = text.split('\n');
  let edits = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^hstack ctx drop \d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(lines[i])) { edits += 1; continue; }
    const here = /^hstack ctx (?:collapse \d+(?:-\d+)?(?:,\d+(?:-\d+)?)*|note) <<'([A-Z][A-Z_]*)'$/.exec(lines[i]);
    if (!here) return false;
    const close = lines.indexOf(here[1], i + 1);
    if (close < 0) return false;
    edits += 1;
    i = close;
  }
  return edits > 0;
}
