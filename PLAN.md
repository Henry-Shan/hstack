# hstack — where it stands

A Claude Code plugin that makes an agent verify its own work, so the human
answers "is this what I wanted" instead of "does it work". Modelled on Lauren
Tan's setup: nothing is trusted because prose says so.

It was worked out inside one real project first (eight pull requests, five
components) and then rebuilt here from scratch to work in any repository.

## What is built — v0.1.0

| Part | Where | What it is |
|---|---|---|
| Engine | `bin/hstack`, `lib/` | derives a repo's checks, runs them, decides whether a turn may end |
| Gate | `hooks/hooks.json` | two command hooks: note where the turn began, check where it ended |
| Pane | `hooks/register.tsx` | the run drawn live, with buttons and `/hstack` |
| Skills | `skills/` | `verify`, `map`, `prove` |
| Fixture | `templates/` | the three-channel Playwright fixture, and a self-test for it |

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

**One run, one authority.** The command hook decides, and works without the
pane. The pane starts the same engine first with `--prerun` so it can draw the
run; the engine's lock makes the command hook wait for that run and reuse it.

**Three skills, not nine.** The others considered — superpowers, impeccable,
frontend-design, gstack's browse, agent-reach, artifact-design — are other
people's and already install from their own sources. Vendoring them would
shadow the originals for anyone who has them and stop them updating. README
lists them instead.

## Verified, and how

- 89 engine tests (`node --test test/`), 7 pane tests on four surfaces
  (`claude plugin test .`), 8 fixture tests in a real browser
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

## Not verified

- Windows, and Linux beyond reasoning
- Node 18–24 (developed on 26; the code avoids newer APIs but was not run there)
- a Claude Code too old to load mods
- the pane staying closed after the person closes it — the test kit cannot
  raise a person's close
- the pane's hotkeys in a live terminal (the buttons are pressed in tests)

## Left to do

1. Commit and publish to `Henry-Shan/hstack`; then install from the marketplace
   on a clean machine, since everything so far loaded from this folder
2. An icon, which the plugin directory asks for
3. The project it started in still carries its own copies of the engine;
   moving it onto the plugin is optional and is the real test of decoupling
4. Run the gate on Node 18 and on Linux
