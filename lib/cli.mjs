// hstack <command>
//
//   verify [--all] [--only a,b]   run the checks for what this branch touches
//   verify --kind e2e             run the Playwright suites, reporting each step
//   journeys                      the last Playwright run made outside this engine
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

import { readFileSync } from 'node:fs';

import { followJourneys, gate, liveJourney, plan, projectFacts, sessionStart, setPaused, status, turnStart, verify, VERSION } from './engine.mjs';
import { mapBuild, mapStatus } from './map.mjs';
import { epilogue, journeyLines, listing, painter, row } from './render.mjs';

function parse(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { rest.push(a); continue; }
    const [key, inline] = a.slice(2).split('=');
    if (['only', 'session', 'cwd', 'kind'].includes(key)) flags[key] = inline ?? argv[(i += 1)];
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
    case 'verify': {
      const only = flags.only ? String(flags.only).split(',').filter(Boolean) : [];
      const live = !flags.json && !flags.ndjson;
      let width = 0;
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
      if (!s.isRepository) { out(paint.dim('Not a git repository: the gate does nothing here. `hstack verify` still works.')); return 0; }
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

    case 'project': {
      out(JSON.stringify({ ...projectFacts({ cwd }), map: mapStatus(cwd) }));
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
        '  hstack verify [--all] [--only a,b] [--json]   run the checks for what this branch touches',
        '  hstack verify --kind e2e                      run the Playwright suites, step by step',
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
