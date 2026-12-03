// hstack <command>
//
//   check                         (run by Claude) check what this turn changed
//   check --branch  | --all | --only a,b   what the branch touches, or everything
//   check --kind e2e              run the Playwright suites, reporting each step
//   prove <file> [more]           (run by Claude) the journeys that cover its change
//   journeys                      the last Playwright run made outside this engine
//   view [--test id] [--step n] [--open]   the last journeys as a page of real screenshots
//   allow                         (PreToolUse hook) approve hstack's own commands, only
//   list   [--all]                show every check and where it came from
//   status                        the last run, and whether the gate is paused
//   pause | resume                switch the end-of-turn gate off or on here
//   map [build]                   say how stale the code graph is, or rebuild it
//   gate                          (Stop hook) decide whether the turn may end
//   snapshot                      (UserPromptSubmit hook) note where the turn began
//   session-start                 (SessionStart hook) have Playwright runs report here
//
// Output: add --json for one JSON document, --ndjson for an event per line.
// With either, nothing else is written to stdout — a consumer parses the whole
// stream, and one stray progress line makes it unparseable.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { approval, followJourneys, gate, liveJourney, plan, projectFacts, prove, sessionStart, setPaused, status, turnExists, turnStart, verify, VERSION, view } from './engine.mjs';
import { mapBuild, mapStatus } from './map.mjs';
import { epilogue, journeyLines, listing, painter, row } from './render.mjs';

function parse(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { rest.push(a); continue; }
    const [key, inline] = a.slice(2).split('=');
    if (['only', 'session', 'cwd', 'kind', 'test', 'step'].includes(key)) flags[key] = inline ?? argv[(i += 1)];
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
          if (r.why === 'proof' && r.reason) out('\n' + r.reason.replace(/^hstack: /, ''));
          else if (r.proof?.state === 'passed') out(paint.dim('proof: a journey ran after the last edit, and passed'));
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

    case 'allow': {
      // PreToolUse: answer only for a command that is wholly hstack's own.
      // Anything else gets no answer at all, and is asked about as usual.
      const answer = approval({ cwd, input: hookInput() });
      if (answer) out(JSON.stringify(answer));
      return 0;
    }

    case 'project': {
      out(JSON.stringify({ ...projectFacts({ cwd }), map: mapStatus(cwd) }));
      return 0;
    }

    case 'view': {
      // The last journeys as a page of real screenshots. --open shows it in
      // the person's browser: a terminal cannot show a picture, a browser can.
      const made = view({ cwd, test: typeof flags.test === 'string' ? flags.test : undefined, step: flags.step !== undefined ? Number(flags.step) : undefined });
      if (made.error) { out(made.error); return 1; }
      if (flags.json) out(JSON.stringify(made));
      else out(made.path);
      if (flags.open) {
        const opener = process.platform === 'darwin' ? ['open', made.path] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', made.path] : ['xdg-open', made.path];
        try {
          spawn(opener[0], opener.slice(1), { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
        } catch { /* no opener here: the path was printed */ }
      }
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
      hookInput();
      sessionStart();
      return 0;
    }

    case 'snapshot': {
      // UserPromptSubmit adds a hook's stdout to what Claude reads, so this
      // prints nothing, ever.
      const input = hookInput();
      turnStart({ cwd: input.cwd || cwd, session: flags.session || input.session_id });
      return 0;
    }

    case 'gate': {
      const input = flags.session ? {} : hookInput();
      const r = await gate({
        cwd: input.cwd || cwd,
        session: flags.session || input.session_id,
        prerun: Boolean(flags.prerun),
        // `result` is the whole record and is already on disk; the stream
        // carries what a pane needs to draw.
        onEvent: flags.ndjson ? ({ result, ...e }) => emit(e) : () => {},
      });
      if (flags.prerun || flags.ndjson) return 0;
      // The Stop contract: a block is `decision: "block"` on stdout with exit
      // 0. Exit 2 is reserved for a hook whose script is missing, so using it
      // here would read as a broken hook rather than a failing check.
      if (r.action === 'block') out(JSON.stringify({ decision: 'block', reason: r.reason }));
      else if (r.action === 'release') out(JSON.stringify({ systemMessage: r.failed.length ? `hstack: ${r.failed.join(', ')} still failing — ${r.note}.` : `hstack: ${r.note}.` }));
      return 0;
    }

    case 'map': {
      if (args[0] === 'build') {
        const built = mapBuild(cwd);
        if (!built.ok) { out(built.why); return 1; }
        return 0;
      }
      const m = mapStatus(cwd);
      if (flags.json) { out(JSON.stringify(m, null, 2)); return 0; }
      if (!m.installed) out('graphify is not installed, so there is no map. Install it with: uv tool install graphifyy');
      else if (!m.exists) out('No map yet. `hstack map build` makes one — offline, no tokens, usually under a minute.');
      else if (m.commitsSince) out(`Map built ${m.builtAt}; ${m.commitsSince} commit${m.commitsSince === 1 ? ' has' : 's have'} landed since. \`hstack map build\` refreshes it.`);
      else out(`Map built ${m.builtAt}, and nothing has been committed since.`);
      return 0;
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
        '  hstack view --open                            the last journeys in a browser: every step, with its screen',
        '  hstack check --kind e2e                       run every Playwright suite',
        '  hstack journeys                               the last Playwright run made here outside hstack',
        '  hstack list [--all]                           every check, and where it came from',
        '  hstack status                                 the last run',
        '  hstack pause | resume                         switch the end-of-turn gate off or on here',
        '  hstack map [build]                            a code graph of the project (needs graphify)',
        '',
        'Checks are derived from package.json, go.mod, Cargo.toml, pyproject.toml and a Makefile.',
        'Add or override them in .hstack.json.',
      ].join('\n'));
      return command && command !== 'help' && command !== '--help' ? 2 : 0;
  }
}
