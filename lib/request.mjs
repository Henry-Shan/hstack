// The request as it was sent: every tool, every part of the system prompt and
// every message, in the order the model was given them.
//
// The pane's mirror is the conversation, rendered for editing. It is not the
// request: the system prompt is not in it, nor the tools, nor the messages
// Claude Code adds itself — the instruction files, the skills' listing, what a
// hook said at the start. Asked "are you sure that's the thing being loaded
// into context?", the honest answer was no. This is.
//
// Claude Code writes what it sends to the session's own transcript, and that
// is what is read here: an `api-request` row for each request, naming its
// messages by hash — the ones kept from the request before (`keep`) and the
// new ones (`tail`); an `api-request-shape` row with the tools and the
// system prompt; and an `api-request-blob` row for each message that is in no
// other row. A message that is a row of the conversation — a prompt, a tool's
// result, what the model said — is named by the same hash and found by it:
// the hash is the SHA-256 of the message as JSON with its keys in order,
// which is checked, so that a message shown here is the message that went.
//
// None of that is a documented format. Where a transcript has no such rows,
// or names a message that cannot be found, it is said, and nothing is guessed.

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const ordered = (v) => (Array.isArray(v) ? v.map(ordered) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordered(v[k])])) : v);

/** A message's name in a request: the hash Claude Code gives it. */
export const hashOf = (message) => createHash('sha256').update(JSON.stringify(ordered(message))).digest('hex');

const isMain = (row) => row.querySource === 'repl_main_thread' || (row.querySource === undefined && row.thread?.type === 'main');

/**
 * Read a transcript and put the last request of the main conversation back
 * together.
 *
 * Resolves `{ error }` where there is none to read, else the request: when it
 * went, to which model, its tools, its system prompt's parts, its messages,
 * where its cache marks are, and what the response said it cost.
 */
export async function rebuild(path) {
  if (typeof path !== 'string' || path === '' || !existsSync(path)) return { error: 'this session has no transcript to read' };
  const blobs = new Map();
  const shapes = new Map();
  const users = [];
  const said = new Map();
  const usage = new Map();
  let current = [];
  let last = null;
  const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.length < 2) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    switch (row.type) {
      case 'api-request-blob':
        if (typeof row.hash === 'string' && row.message) blobs.set(row.hash, row.message);
        break;
      case 'api-request-shape':
        if (typeof row.shapeHash === 'string' && row.shape) shapes.set(row.shapeHash, row.shape);
        break;
      case 'api-request': {
        if (!isMain(row) || !Array.isArray(row.tail)) break;
        const tail = row.tail.map((t) => (typeof t === 'string' ? t : t?.hash)).filter((h) => typeof h === 'string');
        current = current.slice(0, row.keep || 0).concat(tail);
        last = row;
        break;
      }
      case 'user':
        if (row.isSidechain !== true && row.message) users.push(row.message);
        break;
      case 'assistant': {
        if (row.isSidechain === true || !row.message || !Array.isArray(row.message.content)) break;
        const id = row.message.id;
        if (!said.has(id)) said.set(id, new Map());
        // A message is written a block at a time, each row saying where its block goes.
        row.message.content.forEach((block, k) => said.get(id).set((row.apiBlockIndex ?? 0) + k, { block, wire: row.wireToolInputs }));
        if (typeof row.requestRef === 'string' && row.message.usage) usage.set(row.requestRef, { ...row.message.usage, model: row.message.model });
        break;
      }
      default:
    }
  }
  if (last === null) return { error: 'this transcript does not record its requests: nothing here says what was sent (a Claude Code that does not write them, or a session with no request yet)' };

  // The conversation's own rows, by the name a request would give them.
  const rows = new Map();
  const add = (message) => { const h = hashOf(message); if (!rows.has(h)) rows.set(h, message); };
  for (const message of users) {
    add({ role: 'user', content: message.content });
    if (typeof message.content === 'string') add({ role: 'user', content: [{ type: 'text', text: message.content }] });
  }
  // Several tools called at once answer in one message: their results are
  // rows of their own here, and one message there.
  for (let i = 0; i < users.length; i += 1) {
    let merged = Array.isArray(users[i].content) ? [...users[i].content] : null;
    for (let j = i + 1; merged !== null && j < users.length && j < i + 12 && Array.isArray(users[j].content); j += 1) {
      merged = merged.concat(users[j].content);
      add({ role: 'user', content: merged });
    }
  }
  for (const blocks of said.values()) {
    const inOrder = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
    const bare = ({ caller: _caller, ...rest }) => rest;
    const wired = (b) => (b.block.type === 'tool_use' && b.wire && b.wire[b.block.id] !== undefined ? { ...b.block, input: b.wire[b.block.id] } : b.block);
    add({ role: 'assistant', content: inOrder.map((b) => b.block) });
    add({ role: 'assistant', content: inOrder.map(wired) });
    add({ role: 'assistant', content: inOrder.map((b) => bare(b.block)) });
    add({ role: 'assistant', content: inOrder.map((b) => bare(wired(b))) });
  }

  let unresolved = 0;
  const messages = current.map((hash) => {
    const message = blobs.get(hash) ?? rows.get(hash);
    if (message === undefined) unresolved += 1;
    return message ?? { role: 'unknown', content: [{ type: 'text', text: `(a message this transcript names but does not hold: ${hash.slice(0, 12)}…)` }] };
  });
  const shape = shapes.get(last.shapeHash) ?? { system: [], tools: [] };
  const cost = usage.get(last.id) ?? null;
  return {
    at: last.timestamp ?? null,
    id: last.id ?? null,
    model: last.params?.model ?? cost?.model ?? null,
    version: last.version ?? null,
    tools: Array.isArray(shape.tools) ? shape.tools : [],
    system: Array.isArray(shape.system) ? shape.system : [],
    messages,
    marks: Array.isArray(last.cacheControl) ? last.cacheControl.map((m) => m.path).filter(Array.isArray) : [],
    usage: cost === null ? null : { fresh: cost.input_tokens ?? 0, cacheRead: cost.cache_read_input_tokens ?? 0, cacheWrite: cost.cache_creation_input_tokens ?? 0 },
    unresolved,
  };
}

const first = (text) => (String(text).split('\n').find((line) => line.trim() !== '') ?? '').trim().slice(0, 96);

/** One block of a message, as a person reads it: what it is on a line, then what it holds. */
function blockText(block) {
  if (block === null || typeof block !== 'object') return String(block);
  switch (block.type) {
    case 'text':
      return String(block.text ?? '');
    case 'tool_use':
      return `tool_use ${block.name ?? ''} ${block.id ?? ''}\n${JSON.stringify(block.input ?? {}, null, 2)}`;
    case 'tool_result': {
      const held = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map(blockText).join('\n') : JSON.stringify(block.content ?? '');
      return `tool_result ${block.tool_use_id ?? ''}${block.is_error === true ? ' (error)' : ''}\n${held}`;
    }
    case 'thinking':
      return `thinking\n${block.thinking && block.thinking !== '' ? block.thinking : `(not readable here: the model's reasoning goes back as ${String(block.signature ?? '').length} characters of signature)`}`;
    case 'redacted_thinking':
      return `redacted_thinking\n(${String(block.data ?? '').length} characters, not readable)`;
    case 'tool_addition': {
      const def = block.tool?.definition ?? block.tool ?? {};
      return `tool_addition ${def.name ?? ''}\n${def.description ?? ''}\n${JSON.stringify(def.input_schema ?? def.parameters ?? {}, null, 2)}`;
    }
    case 'image':
    case 'document':
      return `${block.type}\n(${JSON.stringify(block.source ?? {}).length} characters of ${block.source?.media_type ?? 'data'})`;
    default: {
      const { type, ...rest } = block;
      return `${type ?? 'block'}\n${JSON.stringify(rest, null, 2)}`;
    }
  }
}

const blocksOf = (message) => (typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message.content) ? message.content : []);

/** A message as text: each block under a line saying which it is, where there is more than one or it is not plain text. */
export function messageText(message) {
  const blocks = blocksOf(message);
  if (blocks.length === 1 && blocks[0]?.type === 'text') return blockText(blocks[0]);
  return blocks.map((block, i) => `[[block ${i + 1} of ${blocks.length}]]\n${blockText(block)}`).join('\n\n');
}

/**
 * The request as a list, in the order it was sent — the tools, the system
 * prompt's parts, the messages — each with its text, its size as it went, and
 * whether a cache mark sits on it.
 */
export function listed(request) {
  const items = [];
  const marked = (where, i) => request.marks.some((path) => path[0] === where && path[1] === i);
  request.tools.forEach((tool) => {
    const text = `${tool.name ?? ''}\n\n${tool.description ?? ''}\n\n${JSON.stringify(tool.input_schema ?? tool.parameters ?? {}, null, 2)}`;
    items.push({ kind: 'tool', label: String(tool.name ?? 'tool'), chars: JSON.stringify(tool).length, says: first(tool.description ?? ''), text });
  });
  request.system.forEach((part, i) => {
    const text = typeof part === 'string' ? part : String(part?.text ?? JSON.stringify(part));
    items.push({ kind: 'system', label: `system ${i + 1}`, chars: JSON.stringify(part).length, says: first(text), text, ...(marked('system', i) ? { isMark: true } : {}) });
  });
  request.messages.forEach((message, i) => {
    const text = messageText(message);
    const blocks = blocksOf(message);
    const kinds = [...new Set(blocks.map((b) => b?.type).filter((t) => t !== 'text'))];
    const lead = blocks.find((b) => b?.type === 'text' && String(b.text ?? '').trim() !== '');
    const says = lead !== undefined ? first(lead.text) : first(blocks[0]?.type === 'tool_use' ? `${blocks[0].name} ${JSON.stringify(blocks[0].input ?? {})}` : blocks[0]?.type === 'tool_result' ? blockText(blocks[0]).split('\n').slice(1).join('\n') : text);
    items.push({ kind: 'message', label: String(message.role ?? 'message'), chars: JSON.stringify(message).length, says, text, ...(kinds.length > 0 ? { holds: kinds.join(', ') } : {}), ...(marked('messages', i) ? { isMark: true } : {}) });
  });
  return items.map((item, i) => ({ n: i + 1, ...item }));
}

/**
 * Write the request out for the pane: a file for each item, to be opened and
 * read, and the list of them — without their text — to draw.
 */
export function writeOut(dir, request) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) if (/^\d{4}-(tool|system|message)\.txt$/.test(name)) rmSync(join(dir, name), { force: true });
  const items = listed(request);
  const chars = items.reduce((n, item) => n + item.chars, 0);
  const tokens = request.usage === null ? null : request.usage.fresh + request.usage.cacheRead + request.usage.cacheWrite;
  const out = items.map(({ text, ...item }) => {
    const file = join(dir, `${String(item.n).padStart(4, '0')}-${item.kind}.txt`);
    writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`, { mode: 0o600 });
    // Its share of what the request came to, where the response has said: the model's own count, shared out by size.
    return { ...item, file, ...(tokens !== null && chars > 0 ? { tokens: Math.round((item.chars / chars) * tokens) } : {}) };
  });
  const manifest = {
    at: request.at, model: request.model, version: request.version, usage: request.usage, unresolved: request.unresolved,
    count: { tools: request.tools.length, system: request.system.length, messages: request.messages.length },
    items: out,
  };
  // For the pane, which reads a file more surely than a long line of output.
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
  return manifest;
}
