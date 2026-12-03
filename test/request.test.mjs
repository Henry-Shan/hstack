import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { hashOf, listed, messageText, rebuild, writeOut } from '../lib/request.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hstack');
const dir = () => mkdtempSync(join(tmpdir(), 'hstack-request-'));

// A transcript as Claude Code writes one, cut to what says what was sent: a
// shape (the tools and the system prompt), a request naming its messages by
// hash, a blob for each message that is in no other row, and the
// conversation's own rows, which a request names by the same hash.
const reminder = { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nContents of /repo/CLAUDE.md: Use pnpm.\n</system-reminder>' }, { type: 'text', text: 'Why does the importer drop rows?' }] };
const started = { role: 'system', content: [{ type: 'text', text: 'SessionStart hook: ready.' }, { type: 'tool_addition', tool: { type: 'tool_definition', definition: { name: 'mcp__docs__read', description: 'Read a doc.', input_schema: { type: 'object' } } } }] };
const called = { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig'.repeat(40) }, { type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'grep -rn quote src/' }, caller: { type: 'direct' } }, { type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: '/repo/src/parser.py' }, caller: { type: 'direct' } }] };
const result1 = { type: 'tool_result', tool_use_id: 'toolu_1', content: 'src/parser.py:142: split(",")', is_error: false };
const result2 = { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: 'def parse(line):\n    return line.split(",")' }], is_error: false };
const results = { role: 'user', content: [result1, result2] };
const answered = { role: 'assistant', content: [{ type: 'text', text: 'It splits on commas inside quotes.' }] };
const next = { role: 'user', content: 'and how would you fix it?' };
const SHAPE = { system: [{ type: 'text', text: 'You are Claude Code.' }, { type: 'text', text: 'You are an agent working with the user.' }], tools: [{ name: 'Bash', description: 'Executes a bash command.', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }, { name: 'Read', description: 'Reads a file.', input_schema: { type: 'object' } }] };

const main = { querySource: 'repl_main_thread', shapeHash: 'shape-1', params: { model: 'claude-fable-5-2' }, version: '2.1.335' };
const ROWS = [
  { type: 'api-request-shape', shapeHash: 'shape-1', shape: SHAPE },
  { type: 'api-request-blob', hash: hashOf(reminder), message: reminder },
  { type: 'api-request-blob', hash: hashOf(started), message: started },
  { type: 'api-request', ...main, id: 'req-1', timestamp: '2026-12-03T12:00:00.000Z', keep: 0, tail: [hashOf(reminder), hashOf(started)], cacheControl: [{ path: ['system', 1], value: { type: 'ephemeral' } }, { path: ['messages', 1, 'content', 0], value: { type: 'ephemeral' } }] },
  // What the model said is written a block at a time, each row saying where its block goes.
  { type: 'assistant', requestRef: 'req-1', apiBlockIndex: 0, message: { id: 'msg_1', role: 'assistant', model: 'claude-fable-5-2', content: [called.content[0]], usage: { input_tokens: 3, cache_read_input_tokens: 24_000, cache_creation_input_tokens: 36_000 } } },
  { type: 'assistant', requestRef: 'req-1', apiBlockIndex: 1, message: { id: 'msg_1', role: 'assistant', content: [called.content[1]] } },
  { type: 'assistant', requestRef: 'req-1', apiBlockIndex: 2, message: { id: 'msg_1', role: 'assistant', content: [called.content[2]] } },
  { type: 'assistant', requestRef: 'req-1', apiBlockIndex: 3, message: { id: 'msg_1', role: 'assistant', content: [called.content[3]] } },
  // Two tools called at once answer in two rows here, and in one message there.
  { type: 'user', message: { role: 'user', content: [result1] } },
  { type: 'user', message: { role: 'user', content: [result2] } },
  // A subagent's rows are another conversation's.
  { type: 'user', isSidechain: true, message: { role: 'user', content: 'explore the repo' } },
  { type: 'api-request', querySource: 'agent', id: 'req-sub', keep: 0, tail: ['f'.repeat(64)], shapeHash: 'shape-1' },
  { type: 'api-request', ...main, id: 'req-2', timestamp: '2026-12-03T12:00:05.000Z', keep: 2, tail: [hashOf(called), hashOf(results)], cacheControl: [{ path: ['system', 1], value: { type: 'ephemeral' } }, { path: ['messages', 3, 'content', 1], value: { type: 'ephemeral' } }] },
  { type: 'assistant', requestRef: 'req-2', apiBlockIndex: 0, message: { id: 'msg_2', role: 'assistant', model: 'claude-fable-5-2', content: answered.content, usage: { input_tokens: 2, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 900 } } },
  { type: 'user', message: { role: 'user', content: 'and how would you fix it?' } },
  { type: 'api-request', ...main, id: 'req-3', timestamp: '2026-12-03T12:01:00.000Z', keep: 4, tail: [hashOf(answered), hashOf(next)], cacheControl: [{ path: ['system', 1], value: { type: 'ephemeral' } }, { path: ['messages', 5, 'content', 0], value: { type: 'ephemeral' } }] },
];
const transcript = (rows) => {
  const file = join(dir(), 'session.jsonl');
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
};

test('a message is named by the hash of itself with its keys in order, whatever order they were written in', () => {
  assert.equal(hashOf({ role: 'user', content: [{ type: 'text', text: 'hi' }] }), hashOf({ content: [{ text: 'hi', type: 'text' }], role: 'user' }));
  assert.notEqual(hashOf({ role: 'user', content: 'hi' }), hashOf({ role: 'user', content: 'hi ' }));
});

test('the last request is put back together: its tools, its system prompt, and every message, each found by the name the request gave it', async () => {
  const request = await rebuild(transcript(ROWS));
  assert.equal(request.error, undefined);
  assert.equal(request.id, 'req-3');
  assert.equal(request.model, 'claude-fable-5-2');
  assert.deepEqual(request.tools.map((t) => t.name), ['Bash', 'Read']);
  assert.equal(request.system.length, 2);
  // Kept from the request before, then what was new: six messages, none missing.
  assert.equal(request.unresolved, 0);
  assert.deepEqual(request.messages, [reminder, started, called, results, answered, { role: 'user', content: 'and how would you fix it?' }]);
  // Not answered yet: the response is what says what a request cost.
  assert.equal(request.usage, null);
  // The request before it was, and says so.
  const before = await rebuild(transcript(ROWS.slice(0, -2)));
  assert.equal(before.id, 'req-2');
  assert.deepEqual(before.usage, { fresh: 2, cacheRead: 60_000, cacheWrite: 900 });
  assert.equal(before.messages.length, 4);
});

test('listed in the order it was sent: tools, the system prompt, messages — with what each is, how it begins, and where the cache marks are', async () => {
  const items = listed(await rebuild(transcript(ROWS)));
  assert.deepEqual(items.map((i) => `${i.n} ${i.kind} ${i.label}${i.isMark ? ' ◆' : ''}`), [
    '1 tool Bash', '2 tool Read', '3 system system 1', '4 system system 2 ◆',
    '5 message user', '6 message system', '7 message assistant', '8 message user', '9 message assistant', '10 message user ◆',
  ]);
  assert.equal(items[4].says, '<system-reminder>');
  assert.equal(items[6].says, 'Looking.');
  assert.equal(items[6].holds, 'thinking, tool_use');
  assert.equal(items[7].says, 'src/parser.py:142: split(",")');
  assert.equal(items[7].holds, 'tool_result');
  assert.equal(items[9].says, 'and how would you fix it?');
  // A tool, as text: its name, what it says it does, what it takes.
  assert.ok(items[0].text.startsWith('Bash\n\nExecutes a bash command.\n\n{'));
  // A message of several blocks, each under a line saying which it is.
  assert.equal(messageText(called), [
    '[[block 1 of 4]]\nthinking\n(not readable here: the model\'s reasoning goes back as 120 characters of signature)',
    '[[block 2 of 4]]\nLooking.',
    '[[block 3 of 4]]\ntool_use Bash toolu_1\n{\n  "command": "grep -rn quote src/"\n}',
    '[[block 4 of 4]]\ntool_use Read toolu_2\n{\n  "file_path": "/repo/src/parser.py"\n}',
  ].join('\n\n'));
  assert.ok(messageText(results).includes('tool_result toolu_2\ndef parse(line):'));
  assert.ok(messageText(started).includes('tool_addition mcp__docs__read\nRead a doc.'));
  // One plain block is its text and nothing else.
  assert.equal(messageText({ role: 'user', content: 'and now?' }), 'and now?');
});

test('written out for the pane: a private file an item, and the list of them with each one\'s share of what the request came to', async () => {
  const out = join(dir(), 'request');
  const manifest = writeOut(out, await rebuild(transcript(ROWS.slice(0, -2))));
  assert.deepEqual(manifest.count, { tools: 2, system: 2, messages: 4 });
  assert.equal(manifest.items.length, 8);
  assert.equal(readdirSync(out).filter((f) => f.endsWith('.txt')).length, 8);
  assert.equal(statSync(manifest.items[4].file).mode & 0o777, 0o600);
  assert.ok(readFileSync(manifest.items[4].file, 'utf8').includes('Contents of /repo/CLAUDE.md: Use pnpm.'));
  // The model's own count of the request, shared out by size: the shares add up to it.
  const total = manifest.items.reduce((n, i) => n + i.tokens, 0);
  assert.ok(Math.abs(total - 60_902) <= manifest.items.length);
  assert.ok(manifest.items.every((i) => !('text' in i)));
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).count, manifest.count);
  // Written again for a later request, nothing of the earlier one is left.
  const again = writeOut(out, await rebuild(transcript(ROWS.slice(0, 4))));
  assert.equal(again.items.length, 6);
  assert.equal(readdirSync(out).filter((f) => f.endsWith('.txt')).length, 6);
});

test('what cannot be read is said, and nothing is guessed', async () => {
  assert.match((await rebuild(join(dir(), 'none.jsonl'))).error, /no transcript/);
  assert.match((await rebuild(undefined)).error, /no transcript/);
  // A transcript with a conversation and no record of its requests.
  assert.match((await rebuild(transcript(ROWS.filter((r) => !r.type.startsWith('api-'))))).error, /does not record its requests/);
  // A message the request names and no row holds: shown as missing, and counted.
  const holed = await rebuild(transcript(ROWS.filter((r) => !(r.type === 'user' && Array.isArray(r.message.content)))));
  assert.equal(holed.unresolved, 1);
  assert.equal(holed.messages[3].role, 'unknown');
  assert.match(messageText(holed.messages[3]), /names but does not hold/);
});

test('hstack request: the list on stdout, the files beside the session\'s mirror', () => {
  const home = dir();
  const ran = spawnSync('node', [BIN, 'request', '--transcript', transcript(ROWS), '--session', 's1'], { encoding: 'utf8', env: { ...process.env, HSTACK_HOME: home } });
  assert.equal(ran.status, 0);
  const manifest = JSON.parse(ran.stdout);
  assert.equal(manifest.items.length, 10);
  assert.ok(manifest.items[0].file.startsWith(join(home, 'live', 's1', 'request')));
  const none = spawnSync('node', [BIN, 'request', '--transcript', join(home, 'nope.jsonl'), '--session', 's1'], { encoding: 'utf8', env: { ...process.env, HSTACK_HOME: home } });
  assert.equal(none.status, 1);
  assert.match(JSON.parse(none.stdout).error, /no transcript/);
});
