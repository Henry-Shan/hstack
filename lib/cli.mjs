// hstack <command>
//
//   check                         (run by Claude) check what this turn changed
//   check --branch  | --all | --only a,b   what the branch touches, or everything
//   check --kind e2e              run the Playwright suites, reporting each step
//   prove <file> [more]           (run by Claude) the journeys that cover its change
//   journeys                      the last Playwright run made outside this engine
//   view [--test id] [--step n] [--open]   the journeys as a live page of real screens; --stop ends its server
//   serve                         (for `view`) the page's server, in the foreground
//   keep <file>                   (for the pane's editor) a copy of a file before it is changed
//   on | off --session <id>       (for the pane) switch hstack on or off in one session
//   live --session <id> [--off]   (for the pane) make, or remove, the file a session's context is mirrored in
//   ctx list | collapse <turns> | drop <turns> | note | status   (run by Claude) edit its own mirrored context
//   ctx undo [n] | versions                                      (run by Claude) take its last edits back; list what can be
//   request --transcript <file> --session <id>   (for the pane) the last request as it was sent, item by item
//   allow                         (PreToolUse hook) approve hstack's own commands, only
//   list   [--all]                show every check and where it came from
//   status                        the last run, and whether the gate is paused
//   stats [--all] [--since 7d] [--tasks] [--json]   what the session record says (lib/record.mjs)
//   merge-check [--into base] [branch …]   merged together, do the checks still pass? (lib/merge.mjs)
//   ab "<task>" [--runs N] [--modes gate,shadow] [--model m] [--keep]   with and without the gate, measured (lib/ab.mjs)
//   mark done|wrong|drop|new [note]   the person's word on the task at hand (lib/record.mjs)
//   pause | resume                switch the end-of-turn gate off or on here
//   gate                          (Stop hook) decide whether the turn may end
//   snapshot                      (UserPromptSubmit hook) note where the turn began
//   session-start                 (SessionStart hook) have Playwright runs report here
//
// Output: add --json for one JSON document, --ndjson for an event per line.
// With either, nothing else is written to stdout — a consumer parses the whole
// stream, and one stray progress line makes it unparseable.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { writeStatsPage, branchChanges, interruptTurn, isRecordingOn, setRecording, turnWorkedIn, isSessionShadow, abTest, markTask, mergeAndCheck, recordTurnEnd, recordTurnStart, sessionStats, approval, editContext, sent, followJourneys, gate, isSessionOn, keep, live, liveJourney, plan, projectFacts, prove, sessionStart, setPaused, setSession, serveViewer, status, stopViewer, turnExists, turnStart, verify, VERSION, viewer } from './engine.mjs';
import { epilogue, journeyLines, listing, painter, row } from './render.mjs';
import { lastReply } from './diagnose.mjs';
import { renderStats } from './record.mjs';
import { renderMerge } from './merge.mjs';

function parse(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { rest.push(a); continue; }
    const [key, inline] = a.slice(2).split('=');
    if (['only', 'session', 'cwd', 'kind', 'test', 'step', 'port', 'idle', 'transcript', 'since', 'into', 'runs', 'modes', 'model', 'parallel'].includes(key)) flags[key] = inline ?? argv[(i += 1)];
    else flags[key] = true;
  }
  return { command: rest[0], args: rest.slice(1), flags };
}

/** The hook's JSON on stdin, or {} when there is none to read. */
function hookInput() {
  if (process.stdin.isTTY) return {};
  try { return JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { return {}; }
}

const out = (text) => process.stdout.write(text + '\n');
const emit = (event) => out(JSON.stringify(event));

/** Strip what only the engine needs before handing a result to a reader. */
const lean = ({ fingerprints, selected, ...result }) => result;

export async function main(argv) {
  const parsed = parse(argv);
  const { args, flags } = parsed;
  // `hstack --version` parses as a flag with no command, and printed the help.
  const command = parsed.command ?? (flags.version ? 'version' : undefined);
  const cwd = flags.cwd || process.cwd();
  const paint = painter(process.stdout, flags['no-color'] ? { color: false } : {});

  switch (command) {
    // `check` is the name; `verify` is what it was called before the stage
    // it lights was named Checks, and still answers.
    case 'check':
    case 'verify': {
      const only = flags.only ? String(flags.only).split(',').filter(Boolean) : [];
      const live = !flags.json && !flags.ndjson;
      let width = 0;

      // Run by Claude at the end of a task — which is who is meant to run it —
      // this is the gate's own run, made early: the files this turn changed,
      // judged against what was already failing when the turn began. The gate
      // then finds this result when the turn ends and does not run it again.
      const session = flags.session || process.env.CLAUDE_CODE_SESSION_ID;
      if (!flags.all && !only.length && !flags.kind && !flags.branch && turnExists({ cwd, session })) {
        const r = await gate({
          cwd, session, prerun: true, force: true,
          onEvent: ({ result, ...e }) => {
            if (flags.ndjson) return emit(e);
            if (!live) return;
            if (e.t === 'plan') width = Math.max(0, ...e.checks.map((c) => c.name.length));
            if (e.t === 'end') out(row(e, paint, width));
          },
        });
        if (flags.json) out(JSON.stringify({ action: r.action, note: r.note, proof: r.proof, ...(r.result ? lean(r.result) : {}) }, null, 2));
        else if (live) {
          if (r.action === 'idle') out(paint.dim(`– nothing to check: ${r.note}`));
          else out(epilogue(r.result, paint));
          // What is still owed before the task is done, in the same words the
          // gate would use — so the next step is read here, not discovered by
          // being sent back.
          const under = r.proof?.where && r.proof.where !== '.' ? ` (the journeys are under ${r.proof.where})` : '';
          if (r.why === 'proof' && r.reason) out('\n' + r.reason.replace(/^hstack: /, ''));
          else if (r.proof?.state === 'passed') out(paint.dim('proof: a journey ran after the last edit, and passed'));
          // Not owed, and said anyway: the agent decides whether this change
          // is worth a browser, and should decide knowing none has looked.
          else if (r.proof?.state === 'none') out(paint.dim(`browser: not run this turn. That is yours to judge: for a medium or hard change, run the journey that covers it — \`hstack prove <journey file>\`${under}; for a small one, say in your report that it was not checked in a browser.`));
          else if (r.proof?.state === 'stale') out(paint.dim(`browser: the journey ran before your last edit. If that edit could change what it saw, run it again — \`hstack prove <journey file>\`${under}.`));
        }
        return r.action === 'pass' || r.action === 'idle' ? 0 : 1;
      }

      const result = await verify({
        cwd, all: Boolean(flags.all), only, kind: flags.kind || null,
        onEvent: (e) => {
          if (flags.ndjson) return emit(e);
          if (!live) return;
          if (e.t === 'plan') width = Math.max(0, ...e.checks.map((c) => c.name.length));
          // A row once it is finished, never a spinner: this output may be read
          // by a person, a log file or a model, and only one of those enjoys
          // animation.
          if (e.t === 'end') out(row(e, paint, width));
        },
      });
      if (flags.json) out(JSON.stringify(lean(result), null, 2));
      else if (live) out(epilogue(result, paint));
      return result.ok ? 0 : 1;
    }

    case 'list': {
      const p = plan({ cwd, all: Boolean(flags.all) });
      out(flags.json ? JSON.stringify(p, null, 2) : listing(p, paint));
      return 0;
    }

    case 'status': {
      const s = status({ cwd });
      if (flags.json) { out(JSON.stringify({ ...s, last: s.last && lean(s.last) }, null, 2)); return 0; }
      if (!s.isRepository) { out(paint.dim('Not a git repository: the gate does nothing here. `hstack check` still works.')); return 0; }
      if (s.paused) out('The gate is paused here. `hstack resume` turns it back on.');
      if (!s.last) out(paint.dim('No run recorded yet.'));
      else {
        out(paint.dim(`Last run ${s.last.at} (${s.last.trigger}):`));
        out(epilogue(s.last, paint));
        if (s.last.gate?.note) out(paint.dim(`  ${s.last.gate.note}`));
      }
      return 0;
    }

    case 'pause':
    case 'resume': {
      const set = setPaused({ cwd, paused: command === 'pause' });
      if (set === null) { out('Not a git repository: there is no gate here to pause.'); return 1; }
      out(set ? 'Gate paused for this checkout. Turns will end without being checked until `hstack resume`.' : 'Gate resumed.');
      return 0;
    }

    case 'prove': {
      if (!args.length) { out('hstack prove <journey file> [more files] — the journeys that cover what was just changed'); return 2; }
      const r = await prove({ cwd, files: args });
      if (r.error) { out(r.error); return 2; }
      if (flags.json) { out(JSON.stringify(r)); return r.ok ? 0 : 1; }
      if (r.journey) out(journeyLines(r.journey, paint).join('\n'));
      // No journal: the reporter did not load. Playwright's own words then.
      else for (const l of r.tail) out(`    ${l}`);
      const tests = r.journey?.tests ?? [];
      const bad = tests.filter((t) => !['passed', 'skipped'].includes(t.status)).length;
      out(r.ok
        ? `${paint.green('✓')} ${tests.length} journey${tests.length === 1 ? '' : 's'} passed`
        : `${paint.red('✗')} ${bad || 'the'} ${tests.length ? `of ${tests.length} ` : ''}journey${bad === 1 ? '' : 's'} failed`);
      return r.ok ? 0 : 1;
    }

    case 'on':
    case 'off': {
      // For the pane: `/hstack` switches hstack on in the session it is typed
      // in, and nothing does so before that.
      const session = flags.session || process.env.CLAUDE_CODE_SESSION_ID;
      if (!session) { out('hstack on|off --session <id>'); return 2; }
      setSession({ session, on: command === 'on', shadow: Boolean(flags.shadow) });
      return 0;
    }

    case 'allow': {
      // PreToolUse: answer only for a command that is wholly hstack's own.
      // Anything else gets no answer at all, and is asked about as usual.
      const input = hookInput();
      if (!isSessionOn(input.session_id)) return 0;
      const answer = approval({ cwd, input });
      if (answer) out(JSON.stringify(answer));
      return 0;
    }

    case 'project': {
      out(JSON.stringify(projectFacts({ cwd })));
      return 0;
    }

    case 'keep': {
      // For the pane's editor: a copy of the file as it stands, made before
      // anything is written to it. Prints where the copy is.
      const kept = keep({ file: args[0] });
      if (kept.error) { out(kept.error); return 1; }
      out(kept.path);
      return 0;
    }

    case 'live': {
      // The file a session's context is mirrored in: made private, and its
      // path printed for the pane, which writes and reads it from then on.
      const made = live({ session: flags.session, on: !flags.off });
      if (made.error) { out(made.error); return 1; }
      if (made.path) out(made.path);
      return 0;
    }

    case 'request': {
      // The last request as Claude Code's own transcript records it: written
      // out a file an item, and listed for the pane.
      const found = await sent({ transcript: flags.transcript, session: flags.session });
      out(JSON.stringify(found));
      return found.error ? 1 : 0;
    }

    case 'ctx': {
      // Claude's own edits to its mirrored context. The session is the one
      // the command runs in; a note comes on stdin.
      const session = typeof flags.session === 'string' ? flags.session : process.env.CLAUDE_CODE_SESSION_ID;
      const op = args[0];
      let note;
      if ((op === 'collapse' || op === 'note') && !process.stdin.isTTY) { try { note = readFileSync(0, 'utf8'); } catch { note = ''; } }
      const did = editContext({ session, op, spec: args[1], note });
      if (did.out) out(did.out);
      if (did.err) process.stderr.write(`${did.err}\n`);
      return did.code;
    }

    case 'view': {
      // The journeys as a page of real screens, in the person's browser: a
      // terminal cannot show a picture, a browser can. The page is served,
      // not written: left open, it shows the next run as it happens.
      if (flags.stop) { out((await stopViewer({ cwd })) ? 'the viewer is stopped' : 'no viewer was running here'); return 0; }
      const up = await viewer({ cwd });
      if (up.error) { out(up.error); return 1; }
      const at = typeof flags.test === 'string' ? `#${encodeURIComponent(flags.test)}${flags.step !== undefined ? `/${Number(flags.step)}` : ''}` : '';
      const url = up.url + at;
      out(flags.json ? JSON.stringify({ url, port: up.port, pid: up.pid, started: up.started }) : url);
      if (flags.open) {
        const opener = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url];
        try {
          spawn(opener[0], opener.slice(1), { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
        } catch { /* no opener here: the address was printed */ }
      }
      return 0;
    }

    case 'serve': {
      // The page's server. `view` starts this aside and leaves it running;
      // it ends by itself when nobody has looked for a while.
      const serving = await serveViewer({ cwd, ...(flags.port !== undefined ? { port: Number(flags.port) } : {}), ...(flags.idle !== undefined ? { idleMs: Number(flags.idle) } : {}) });
      if (serving.error) { out(serving.error); return 1; }
      out(serving.url);
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => serving.close());
      await serving.closed;
      return 0;
    }

    case 'journeys': {
      if (flags.follow) {
        await followJourneys({ cwd, onEvent: emit });
        return 0;
      }
      // The last Playwright run made here outside this engine — by Claude, or
      // by hand in a session with hstack loaded.
      const live = liveJourney({ cwd });
      if (flags.json) { out(JSON.stringify(live)); return 0; }
      if (!live) { out(paint.dim('No Playwright run recorded here yet.')); return 0; }
      out(paint.dim(`Playwright run finished ${live.at}: ${live.summary}`));
      out(journeyLines(live, paint).join('\n'));
      return live.status === 'passed' ? 0 : 1;
    }

    case 'session-start': {
      // SessionStart adds a hook's stdout to what Claude reads: print nothing.
      // A session that has not asked for hstack is left exactly as it was;
      // one that asked before — it is being resumed — is set up again.
      if (!isSessionOn(hookInput().session_id)) return 0;
      sessionStart();
      return 0;
    }

    case 'snapshot': {
      // UserPromptSubmit adds a hook's stdout to what Claude reads, so this
      // prints nothing, ever.
      const input = hookInput();
      const session = flags.session || input.session_id;
      if (!isSessionOn(session)) {
        // Not switched on here: no snapshot, no gate — only the record, unless the person turned it off.
        try {
          if (session && isRecordingOn()) recordTurnStart({ session, cwd: input.cwd || cwd, prompt: input.prompt, transcript: input.transcript_path, watched: false });
        } catch { /* a record not kept is a turn not slowed */ }
        return 0;
      }
      turnStart({ cwd: input.cwd || cwd, session });
      // The record of the session (lib/record.mjs): never at the turn's expense.
      try {
        recordTurnStart({ session, cwd: input.cwd || cwd, prompt: input.prompt, transcript: input.transcript_path });
      } catch { /* a record not kept is a turn not slowed */ }
      return 0;
    }

    case 'gate': {
      const input = flags.session ? {} : hookInput();
      // Run by Claude Code at the end of a turn, it does nothing in a session
      // where hstack was never asked for. With --session it is the pane
      // asking, and the pane asks only where it is on.
      if (!flags.session && !isSessionOn(input.session_id)) {
        // Not switched on here: no checks, nothing sent back — the turn recorded as it ended, unless recording is off.
        try {
          if (input.session_id && isRecordingOn()) {
            const there = turnWorkedIn({ session: input.session_id, cwd: input.cwd || cwd, transcript: input.transcript_path });
            recordTurnEnd({
              session: input.session_id,
              cwd: there || input.cwd || cwd,
              transcript: input.transcript_path,
              reply: input.last_assistant_message || lastReply(input.transcript_path),
              gate: null,
              changed: there ? branchChanges(there) : null,
              isContinuation: Boolean(input.stop_hook_active),
            });
          }
        } catch { /* a record not kept is a turn not slowed */ }
        return 0;
      }
      const reply = input.last_assistant_message || lastReply(input.transcript_path);
      // Where the turn's edits went: a worktree Claude made with the shell is checked where the work is.
      let elsewhere = null;
      try {
        elsewhere = flags.session ? null : turnWorkedIn({ session: input.session_id, cwd: input.cwd || cwd, transcript: input.transcript_path });
      } catch { /* the session's own folder, then */ }
      const r = await gate({
        cwd: elsewhere || input.cwd || cwd,
        elsewhere: Boolean(elsewhere),
        session: flags.session || input.session_id,
        prerun: Boolean(flags.prerun),
        // The agent's final reply, for the block to say whether it claimed a
        // pass the checks do not show (lib/diagnose.mjs).
        reply,
        shadowed: isSessionShadow(input.session_id),
        // `result` is the whole record and is already on disk; the stream
        // carries what a pane needs to draw.
        onEvent: flags.ndjson ? ({ result, ...e }) => emit(e) : () => {},
      });
      if (flags.prerun || flags.ndjson) return 0;
      // The turn's end, recorded with the verdict that ends it (lib/record.mjs).
      try {
        recordTurnEnd({ session: input.session_id, cwd: elsewhere || input.cwd || cwd, transcript: input.transcript_path, reply, gate: r, isContinuation: Boolean(input.stop_hook_active) });
      } catch { /* a record not kept is a turn not slowed */ }
      // The Stop contract: a block is `decision: "block"` on stdout with exit
      // 0. Exit 2 is reserved for a hook whose script is missing, so using it
      // here would read as a broken hook rather than a failing check.
      if (r.action === 'block') out(JSON.stringify({ decision: 'block', reason: r.reason }));
      else if (r.action === 'release') out(JSON.stringify({ systemMessage: r.failed.length ? `hstack: ${r.failed.join(', ')} still failing — ${r.note}.` : `hstack: ${r.note}.` }));
      return 0;
    }

    case 'stats': {
      // What the record says: tasks, how they ended, what they took. `--all`
      // for every repository, `--since 7d` for a window, `--tasks` to list them.
      const m = /^(\d+)\s*([hdw])$/.exec(String(flags.since || ''));
      const sinceMs = m ? Date.now() - Number(m[1]) * { h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[m[2]] : 0;
      const where = flags.all ? 'every repository' : null;
      if (flags.view) {
        // The record as a page in the browser: a file on this machine, nothing sent anywhere.
        const root = flags.all ? null : sessionStats({ cwd, all: false, sinceMs }).root;
        const title = `${where || (root ? root.split('/').pop() : 'not a git repository')}${m ? ` · last ${m[1]}${m[2]}` : ''}`;
        const { file } = writeStatsPage({ cwd, all: Boolean(flags.all), sinceMs, title });
        out(file);
        if (flags.open !== false && !flags['no-open']) {
          const opener = process.platform === 'darwin' ? ['open', file] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', file] : ['xdg-open', file];
          try {
            spawn(opener[0], opener.slice(1), { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
          } catch { /* the path was printed */ }
        }
        return 0;
      }
      const s = sessionStats({ cwd, all: Boolean(flags.all), sinceMs });
      if (flags.brief) {
        // A line's worth, for the pane.
        const finished = s.tasks.verified + s.tasks.failing + s.tasks.unchecked;
        out(JSON.stringify({ tasks: s.tasks.total, finished, verified: s.tasks.verified, verifiedRate: s.verifiedRate, falseDone: s.falseDone.count, claims: s.falseDone.of, interventions: s.interventions.perTask, tokens: s.tokens.perVerified || s.tokens.perTask || 0, sessions: s.sessions }));
        return 0;
      }
      if (flags.json) {
        out(JSON.stringify({ ...s, list: s.list.map(({ files, ...t }) => ({ ...t, files: files.length })) }, null, 2));
        return 0;
      }
      const place = where || (s.root ? s.root.split('/').pop() : 'not a git repository');
      out(renderStats(s, { title: `${place}${m ? ` · last ${m[1]}${m[2]}` : ''}`, listTasks: Boolean(flags.tasks) }));
      return 0;
    }

    case 'ab': {
      // The same task, several runs, gate on and in shadow: what the gate changes, measured.
      const task = args.join(' ');
      const runs = Math.max(1, Math.min(10, Number(flags.runs) || 3));
      const modes = String(flags.modes || 'gate,shadow').split(',').filter((m) => m === 'gate' || m === 'shadow');
      out(`hstack ab: ${runs} run${runs === 1 ? '' : 's'} each with the gate ${modes.map((m) => (m === 'shadow' ? 'in shadow' : 'on')).join(' and ')}, headless, each in its own throwaway clone (Claude runs there without permission prompts).`);
      const r = await abTest({
        cwd, task, runs, modes, model: flags.model || '', parallel: Number(flags.parallel) || 3, keep: Boolean(flags.keep),
        onRun: (x, n, total) => out(`  ${n}/${total} ${x.mode.padEnd(6)} ${x.error ? `✗ ${x.error}` : `done (exit ${x.code})`}`),
      });
      if (r.error) { out(`hstack ab: ${r.error}`); return 2; }
      const s = sessionStats({ cwd, sessions: r.results.map((x) => x.session).filter(Boolean) });
      out(`\n${renderStats(s, { title: `ab · ${task.slice(0, 60)}${task.length > 60 ? '…' : ''}`, listTasks: true })}`);
      return 0;
    }

    case 'record': {
      // Every session is recorded — prompts, how turns ended, what they cost — until this says off.
      if (args[0] === 'on' || args[0] === 'off') setRecording({ on: args[0] === 'on' });
      out(isRecordingOn() ? 'Recording every session (hstack record off to stop; nothing leaves this machine).' : 'Recording only sessions hstack is switched on in (hstack record on for every session).');
      return 0;
    }

    case 'interrupt': {
      // The person stopped Claude mid-turn: a stepping-in, for the record.
      const session = flags.session || process.env.CLAUDE_CODE_SESSION_ID;
      if (session && isRecordingOn()) interruptTurn({ session, cwd });
      return 0;
    }

    case 'mark': {
      // The person's word on the task at hand: done, wrong, drop or new (lib/record.mjs).
      const session = flags.session || process.env.CLAUDE_CODE_SESSION_ID;
      const [mark, ...note] = args;
      if (!session) { out('hstack mark: which session? Run it from the session (/hstack mark …), or pass --session.'); return 2; }
      const e = markTask({ session, cwd, mark, note: note.join(' ') });
      if (!e) { out('hstack mark done | wrong | drop | new [note]'); return 2; }
      out({ done: 'Marked done: the task is finished as it stands.', wrong: 'Marked wrong: the task is reopened, and counted as a correction.', drop: 'Marked dropped: the task is no longer counted.', new: 'Marked new: what comes next is another task.' }[mark]);
      return 0;
    }

    case 'merge-check': {
      // The branches put together in a scratch worktree, every check run there.
      const r = await mergeAndCheck({ cwd, branches: args, into: flags.into });
      out(flags.json ? JSON.stringify(r) : renderMerge(r));
      return r.ok ? 0 : 1;
    }

    case 'version':
    case '--version':
      out(VERSION);
      return 0;

    default:
      out([
        `hstack ${VERSION} — run this repository's own checks, and hold a turn until they pass.`,
        '',
        '  hstack check                                  check what was just changed (this turn, or the branch)',
        '  hstack check --all | --only a,b | --branch    every check, some, or what the branch touches',
        '  hstack prove <file>                           run the journey that covers a change, step by step',
        '  hstack view --open                            the journeys in a browser, live: every step, with its screen',
        '  hstack check --kind e2e                       run every Playwright suite',
        '  hstack journeys                               the last Playwright run made here outside hstack',
        '  hstack list [--all]                           every check, and where it came from',
        '  hstack status                                 the last run',
        '  hstack pause | resume                         switch the end-of-turn gate off or on here',
        '  hstack stats [--all] [--since 7d] [--tasks]  tasks, how they ended, what they took (from the session record)',
        '  hstack mark done|wrong|drop|new [note]        your word on the task at hand, outranking what is read from your wording',
        '  hstack record on|off                          record every session, or only those hstack is on in',
        '  hstack ab "<task>" [--runs 3] [--modes gate,shadow]   the task run several times, gate on and in shadow, compared',
        '  hstack merge-check [branch …]                 merge branches in a scratch worktree and run every check there',
        '',
        'Checks are derived from package.json, go.mod, Cargo.toml, pyproject.toml and a Makefile.',
        'Add or override them in .hstack.json.',
      ].join('\n'));
      return command && command !== 'help' && command !== '--help' ? 2 : 0;
  }
}
