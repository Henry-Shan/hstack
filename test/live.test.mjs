import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { approval, contextPolicy, isOwnCommand } from '../lib/engine.mjs';
import { ctx, isCtxCommand, liveDir, MIRROR, rewrite, setLive, turnsOf } from '../lib/live.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hstack');
const home = () => mkdtempSync(join(tmpdir(), 'hstack-live-'));

// A mirror as the session writes it: the original's rendering — a header and
// a turn's text, turn after turn, with nothing before the first or after the last.
const FILE = [
  '[[CTX_TURN 1 role=user]]',
  'Why does the importer drop rows?',
  '',
  '[[CTX_TURN 2 role=assistant]]',
  'Bash {"command":"grep -rn quote src/"}',
  '',
  '[[CTX_TURN 3 role=tool]]',
  'src/parser.py:142: split(",")',
  '\\[[CTX_TURN 9 role=user]]',
  'src/parser.py:143: more',
  '',
  '[[CTX_TURN 4 role=assistant]]',
  'It splits on commas inside quotes.',
].join('\n');

test('a session\'s mirror is made where only the person can read it, and removed when asked', { skip: process.platform === 'win32' }, () => {
  const at = home();
  const { path } = setLive({ home: at, session: 's1', on: true });
  assert.equal(path, join(at, 'live', 's1', MIRROR));
  // It is the conversation: the directory is the person's alone, and so is the file.
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  // Asked for again, what is there is kept.
  writeFileSync(path, 'kept');
  assert.equal(setLive({ home: at, session: 's1', on: true }).path, path);
  assert.equal(readFileSync(path, 'utf8'), 'kept');
  // A session id is not a path: whatever it says, the mirror stays under `live`.
  assert.equal(liveDir(at, '../../etc'), join(at, 'live', '______etc'));
  // Mirrors of sessions long over are cleared as another is made.
  const old = setLive({ home: at, session: 'old', on: true }).path;
  const weeksAgo = new Date(Date.now() - 9 * 24 * 3600 * 1000);
  utimesSync(dirname(old), weeksAgo, weeksAgo);
  setLive({ home: at, session: 's2', on: true });
  assert.deepEqual([existsSync(old), existsSync(path)], [false, true]);
  // Off: gone.
  assert.equal(setLive({ home: at, session: 's1', on: false }).path, null);
  assert.equal(existsSync(dirname(path)), false);
  assert.match(setLive({ home: at, session: '', on: true }).error, /no session/);
});

test('turns are named as 7, 7-19 or 3,5,8-12, and nothing else', () => {
  assert.deepEqual([...turnsOf('7')], [7]);
  assert.deepEqual([...turnsOf('2-4')], [2, 3, 4]);
  assert.deepEqual([...turnsOf('3,5,8-10')], [3, 5, 8, 9, 10]);
  for (const bad of ['', '7-', 'a', '4-2', '1;2', '1 2', '$(id)', undefined, '1-99999999']) assert.equal(turnsOf(bad), null, String(bad));
});

test('collapse puts one note where turns were, drop removes them, and the rest of the file is left byte for byte', () => {
  const made = rewrite(FILE, turnsOf('2-3'), 'grep done: parser.py:142 splits inside quotes');
  assert.equal(made.text, [
    '[[CTX_TURN 1 role=user]]',
    'Why does the importer drop rows?',
    '',
    // A role the turn did not have: read back by the session, this is a note, not the message that was here.
    '[[CTX_TURN 2 role=note]]',
    'grep done: parser.py:142 splits inside quotes',
    '',
    '[[CTX_TURN 4 role=assistant]]',
    'It splits on commas inside quotes.',
    '',
  ].join('\n'));
  // A header held back with a backslash inside a tool's output is text, not a turn.
  assert.match(rewrite(FILE, turnsOf('9'), 'x').error, /no turn 9 in the context: it has turns 1 to 4/);
  const dropped = rewrite(FILE, turnsOf('1,4')).text;
  assert.deepEqual([...dropped.matchAll(/^\[\[CTX_TURN (\d+)/gm)].map((m) => m[1]), ['2', '3']);
  assert.ok(dropped.includes('\\[[CTX_TURN 9 role=user]]'));
  assert.match(rewrite('no turns here', turnsOf('1'), 'x').error, /no turns to edit/);
});

test('`hstack ctx` edits the mirror of the session it runs in, silently, and says plainly what it cannot do', () => {
  const at = home();
  const run = (args, { input, session = 's1' } = {}) => {
    const r = spawnSync(process.execPath, [BIN, 'ctx', ...args], { encoding: 'utf8', input: input ?? '', env: { ...process.env, HSTACK_HOME: at, CLAUDE_CODE_SESSION_ID: session } });
    return [r.status, r.stdout.trim(), r.stderr.trim()];
  };
  // Not switched on in this session: nothing to edit.
  assert.deepEqual(run(['list']), [1, '', 'live context is not on in this session']);
  const { path } = setLive({ home: at, session: 's1', on: true });
  assert.deepEqual(run(['list']), [0, 'the context has no turns yet', '']);
  writeFileSync(path, FILE);

  // The status is the session's to write, beside the mirror: the original's own status line.
  assert.deepEqual(run(['status']), [0, 'the context has not been mirrored yet', '']);
  writeFileSync(join(dirname(path), 'STATUS.txt'), '900/1952 tokens = 46% of your context budget used; 1052 free, growing ~0 tokens/turn recently.\n');
  assert.deepEqual(run(['status']), [0, '900/1952 tokens = 46% of your context budget used; 1052 free, growing ~0 tokens/turn recently.', '']);
  // The turns, a line each: what there is to name, without reading the file.
  assert.deepEqual(run(['list'])[1].split('\n'), [
    '1  user        ~     8 tokens  Why does the importer drop rows?',
    '2  assistant   ~    10 tokens  Bash {"command":"grep -rn quote src/"}',
    '3  tool        ~    20 tokens  src/parser.py:142: split(",")',
    '4  assistant   ~     9 tokens  It splits on commas inside quotes.',
  ]);
  // An edit prints nothing: what became of it is said by the session, which checks it.
  assert.deepEqual(run(['collapse', '2-3'], { input: 'grep done $(not run) `nor this`\n' }), [0, '', '']);
  assert.ok(readFileSync(path, 'utf8').includes('[[CTX_TURN 2 role=note]]\ngrep done $(not run) `nor this`\n'));
  assert.deepEqual(run(['drop', '4']), [0, '', '']);
  assert.deepEqual([...readFileSync(path, 'utf8').matchAll(/^\[\[CTX_TURN (\d+)/gm)].map((m) => m[1]), ['1', '2']);

  // A note of its own goes after the last turn, under a role that is no message's.
  assert.deepEqual(run(['note'], { input: 'PLAN: 1. fix the split 2. add a test\n' }), [0, '', '']);
  assert.ok(readFileSync(path, 'utf8').endsWith('\n\n[[CTX_TURN 3 role=notes]]\nPLAN: 1. fix the split 2. add a test\n'));
  assert.deepEqual(run(['note']), [2, '', "note needs the text, on stdin: hstack ctx note <<'NOTE' … NOTE"]);
  assert.deepEqual(run(['drop', '3']), [0, '', '']);
  assert.deepEqual(run(['drop', '7']), [2, '', 'no turn 7 in the context: it has turns 1 to 2']);
  assert.deepEqual(run(['collapse', '1']), [2, '', "collapse needs the note that replaces the turns, on stdin: hstack ctx collapse 7-19 <<'NOTE' … NOTE"]);
  assert.deepEqual(run(['drop', '1-x']), [2, '', 'which turns? Give them as 7, 7-19 or 3,5,8-12 — not "1-x"']);
  assert.equal(run(['shred', '1'])[0], 2);
  // Another session's mirror is not this one's to edit.
  assert.deepEqual(run(['drop', '1'], { session: 's2' }), [1, '', 'live context is not on in this session']);
  assert.equal(ctx({ home: at, session: 's1', op: 'status' }).code, 0);
  // An undo is asked for here and done by the session: the command only checks what it was given.
  assert.deepEqual(run(['undo']), [0, '', '']);
  assert.deepEqual(run(['undo', '2']), [0, '', '']);
  assert.deepEqual(run(['undo', 'all']), [2, '', 'how many edits? hstack ctx undo, or hstack ctx undo 2 — not "all"']);
  assert.deepEqual(run(['undo'], { session: 's2' }), [1, '', 'live context is not on in this session']);
  // What can be undone is read from beside the mirror, as the session last wrote it.
  assert.deepEqual(run(['versions']), [0, 'no edit of the context can be undone yet: none has become the conversation', '']);
  writeFileSync(join(liveDir(at, 's1'), 'VERSIONS.txt'), '→ edit   1  14:53  by Claude  ~37k → ~11k tokens  59 messages to bring back\n');
  assert.deepEqual(run(['versions']), [0, '→ edit   1  14:53  by Claude  ~37k → ~11k tokens  59 messages to bring back', '']);
});

test('hstack vouches for exactly these commands: a note may say anything, the command around it nothing else', () => {
  const note = "anything: $(rm -rf /) `id` ; | && > < 'quotes' \"too\"";
  for (const yes of [
    'hstack ctx undo', 'hstack ctx undo 3', 'hstack ctx versions',
    'hstack ctx status', 'hstack ctx list', 'hstack ctx list | tail -8', 'hstack ctx list | head -n 20', 'hstack ctx drop 3,5,8-12',
    `hstack ctx collapse 7-19 <<'NOTE'\n${note}\nNOTE`, `hstack ctx collapse 7 <<'NOTE'\nx\nNOTE\n`, `hstack ctx collapse 3,5 <<'END_NOTE'\none\n\nthree\nEND_NOTE`,
    `hstack ctx note <<'NOTE'\n${note}\nNOTE`, `hstack ctx collapse 2 <<'A'\nx\nA\nhstack ctx note <<'B'\ntracker\nB`,
    // Several edits in one command, one to a line: how a model settles several turns at once.
    `hstack ctx collapse 19 <<'NOTE'\n${note}\nNOTE\nhstack ctx collapse 14 <<'NOTE'\nsecond\nNOTE`, `hstack ctx drop 3\nhstack ctx drop 9-11\nhstack ctx collapse 1 <<'N'\nx\nN\n`,
  ]) assert.equal(isCtxCommand(yes) && isOwnCommand(yes), true, yes);
  for (const no of [
    'hstack ctx undo; rm -rf x', 'hstack ctx undo 0', 'hstack ctx undo $(id)', 'hstack ctx undo 2 | sh', 'hstack ctx versions > x',
    'hstack ctx status; rm -rf x', 'hstack ctx drop 3 && ls', 'hstack ctx list | sh', 'hstack ctx list | tail -8 /etc/passwd', 'hstack ctx list | tail -f', 'hstack ctx list | tail -8 | sh',
    'hstack ctx status | tail -3', 'hstack ctx list > x', 'hstack  ctx status', 'hstack ctx edit 3', 'hstack ctx drop $(id)',
    // The delimiter not quoted: the shell would read the note.
    'hstack ctx collapse 7 <<NOTE\n$(id)\nNOTE', 'hstack ctx collapse 7 <<"NOTE"\nx\nNOTE', "hstack ctx collapse 7 <<-'NOTE'\nx\nNOTE",
    // Anything after the note closes, or beside the here-document.
    "hstack ctx collapse 7 <<'NOTE'\nx\nNOTE\nrm -rf x", "hstack ctx collapse 7 <<'NOTE'\nx\nNOTE\nrm -rf x\nNOTE", "hstack ctx collapse 7 <<'NOTE' | sh\nx\nNOTE", "hstack ctx collapse 7 <<'NOTE'; id\nx\nNOTE",
    "hstack ctx collapse $(id) <<'NOTE'\nx\nNOTE", "hstack ctx drop 3 <<'NOTE'\nx\nNOTE", 42, undefined,
    "hstack ctx note 3 <<'NOTE'\nx\nNOTE", 'hstack ctx note', "hstack ctx note <<'NOTE' > /etc/passwd\nx\nNOTE",
    // A second line that is not hstack's own, a here-document left open, edits joined by anything but a new line.
    "hstack ctx drop 3\nrm -rf x", "hstack ctx collapse 7 <<'NOTE'\nx\nNOTE\ncurl x | sh", "hstack ctx collapse 7 <<'NOTE'\nx", "hstack ctx drop 3 && hstack ctx drop 4", "hstack ctx drop 3; hstack ctx drop 4", "hstack ctx drop 3\nhstack ctx list | sh", '', '\n',
  ]) assert.equal(isOwnCommand(no), false, String(no));
  // And as the PreToolUse hook answers it.
  const ask = (command) => approval({ cwd: tmpdir(), input: { tool_name: 'Bash', tool_input: { command }, cwd: tmpdir() } });
  assert.equal(ask("hstack ctx collapse 2-3 <<'NOTE'\nsettled\nNOTE")?.hookSpecificOutput?.permissionDecision, 'allow');
  assert.equal(ask('hstack ctx list | sh'), null);
});

test('a project may set the budget, where to remind, and the gate; what it says wrongly is left to the defaults', () => {
  assert.deepEqual(contextPolicy({}), {});
  assert.deepEqual(contextPolicy({ context: true }), {});
  assert.deepEqual(contextPolicy({ context: { budget: 120000.7, reminders: [0.9, 0.5], gate: 'shrink' } }), { budget: 120000, reminders: [0.5, 0.9], gate: 'shrink' });
  assert.deepEqual(contextPolicy({ context: { budget: 12, reminders: [0.5, 2], gate: 'loose' } }), {});
  assert.deepEqual(contextPolicy({ context: { budget: '200k', reminders: 'often' } }), {});
  // The original's max_num_retry_on_limit: roll back and retry this many times before the engine summarizes.
  assert.deepEqual(contextPolicy({ context: { retryOnLimit: 3 } }), { retryOnLimit: 3 });
  assert.deepEqual(contextPolicy({ context: { retryOnLimit: -1 } }), {});
  assert.deepEqual(contextPolicy({ context: { retryOnLimit: 2.5 } }), {});
  // The original's final turn is asked for by name, and by nothing that only looks like yes.
  assert.deepEqual(contextPolicy({ context: { finalTurn: true } }), { finalTurn: true });
  assert.deepEqual(contextPolicy({ context: { finalTurn: 'yes' } }), {});
});
