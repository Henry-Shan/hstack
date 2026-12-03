# hstack — where it stands

A Claude Code plugin that makes an agent verify its own work, so the human
answers "is this what I wanted" instead of "does it work". Modelled on Lauren
Tan's setup: nothing is trusted because prose says so.

It was worked out inside one real project first (eight pull requests, five
components) and then rebuilt here from scratch to work in any repository.

## What is built — v0.2.0

| Part | Where | What it is |
|---|---|---|
| Engine | `bin/hstack`, `lib/` | derives a repo's checks, runs them, decides whether a turn may end |
| Gate | `hooks/hooks.json` | two command hooks: note where the turn began, check where it ended |
| Pane | `hooks/register.tsx` | the run drawn live, with buttons and `/hstack` |
| Skills | `skills/` | `verify`, `map`, `prove` |
| Fixture | `templates/` | the three-channel Playwright fixture, and a self-test for it |
| Journeys | `lib/pw-reporter.cjs`, `lib/journey.mjs` | a Playwright run as tests and steps, for the pane |

0.2.0 added the last row and redrew the pane as the five stages the whole
thing started from — briefing, map, pre-flight, clicker, proof — always on
screen, each lit only when Claude does it. It also made the fourth and fifth
something the gate asks for rather than something a person starts.

## Decisions, and why

**Derive, don't configure.** Checks come from `package.json`, `go.mod`,
`Cargo.toml`, `pyproject.toml` and a Makefile. `.hstack.json` is for what cannot
be derived.

**Not from the CI workflow.** The earlier plan was to parse workflow YAML into
runnable jobs. It does not survive contact: a `run:` block is written for a
fresh runner with secrets and services, and that project's own list of twenty
jobs was curated by hand, not parsed. The workflow is read only to name what CI runs
that hstack does not.

**Block on what is new.** The first run on a real monorepo, with one deliberate
type error, reported three failures — two of them already broken on its main
development branch. So
the engine remembers what each check last reported, freezes that at the start
of a turn, and blocks only on problems that were not there. A failure is
surfaced once, in the turn that introduced it.

**Proof is asked for, once.** Running a whole browser suite at the end of
every turn is slow and blunt. Leaving it to the person to press a button is
the thing this plugin exists to end. So where a project has Playwright, a turn
that changed the app and ran no journey is sent back to choose and run the one
that covers its change — and if it stops again without one, it is let go and
the pane says so.

**hstack checks hstack.** The repository carries a manifest and an
`.hstack.json` for no other reason. The first time it ran on its own
half-finished pane it found a render that crashed on incomplete project facts,
which nobody running test commands by hand had noticed.

**One run, one authority.** The command hook decides, and works without the
pane. The pane starts the same engine first with `--prerun` so it can draw the
run; the engine's lock makes the command hook wait for that run and reuse it.

**Three skills, not nine.** The others considered — superpowers, impeccable,
frontend-design, gstack's browse, agent-reach, artifact-design — are other
people's and already install from their own sources. Vendoring them would
shadow the originals for anyone who has them and stop them updating. README
lists them instead.

## Verified, and how

- 120 engine tests, 15 pane tests on four surfaces and 9 fixture tests in a
  real browser — all five of hstack's own checks, run with `hstack verify --all`
- `claude plugin validate .` passes; the pane type-checks with `tsc -p .`
- a Turborepo monorepo with two Go modules: 14 checks derived with no
  configuration; a real type error blocks
  alone while 42 old lint errors and a timezone-dependent test are left as
  already failing
- a Go module beside a Python project, no Node: each scoped to its own files
- two real Claude sessions with the plugin loaded: one where Claude breaks a
  check by accident, is sent back, and fixes it; one where the instruction
  itself conflicts with the check, Claude says so, and the gate lets go
- the pane in a real terminal at 190 columns: failing, fixed, `/hstack all`,
  `/hstack pause`
- journeys in a real terminal at 200 columns, against a real Playwright suite:
  run from the pane, and run by Claude with plain `npx playwright test`
- the five stages in a real session: all grey but briefing before any work;
  Claude edited the app, ran the journey unprompted, and stopped, lighting
  clicker, proof and pre-flight in that order; a question with no edits turned
  them grey again
- a real project's credential-free Playwright tests through the reporter, after
  finding that `CI=1` made that project's suite refuse a running dev server

## Not verified

- Windows, and Linux beyond reasoning
- Node 18–24 (developed on 26; the code avoids newer APIs but was not run there)
- a Claude Code too old to load mods
- the pane staying closed after the person closes it — the test kit cannot
  raise a person's close
- the pane's hotkeys in a live terminal (the buttons are pressed in tests)
- the screenshot drawn as a picture: the test terminal has no graphics
  protocol, so only the link and the fallback text were seen
- journeys on a Playwright older than 1.63

## Left to do

1. Published at `Henry-Shan/hstack`; an install picks up a new version with
   `claude plugin update hstack@hstack` and a restart
2. An icon, which the plugin directory asks for
3. The project it started in still carries its own copies of the engine;
   moving it onto the plugin is optional and is the real test of decoupling
4. Run the gate on Node 18 and on Linux
