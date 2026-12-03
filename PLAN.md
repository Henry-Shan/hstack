# hstack — where it stands

A Claude Code plugin that makes an agent verify its own work, so the human
answers "is this what I wanted" instead of "does it work". Modelled on Lauren
Tan's setup: nothing is trusted because prose says so.

It was worked out inside one real project first (eight pull requests, five
components) and then rebuilt here from scratch to work in any repository.

## What is built — v0.4.0

| Part | Where | What it is |
|---|---|---|
| Engine | `bin/hstack`, `lib/` | derives a repo's checks, runs them, decides whether a turn may end |
| Gate | `hooks/hooks.json` | two command hooks: note where the turn began, check where it ended |
| Pane | `hooks/register.tsx` | the run drawn live, with buttons and `/hstack` |
| Skills | `skills/` | `check`, `prove` |
| Fixture | `templates/` | the three-channel Playwright fixture, and a self-test for it |
| Journeys | `lib/pw-reporter.cjs`, `lib/journey.mjs` | a Playwright run as tests and steps, for the pane |
| Words | `lib/words.mjs` | a line of a test as a person would say it |
| Viewer | `lib/view.mjs` | a journey as one self-contained page: every step with its real screen |

0.2.0 added the last row and redrew the pane as the five stages the whole
thing started from — briefing, map, pre-flight, clicker, proof — always on
screen, each lit only when Claude does it. It also made the fourth and fifth
something the gate asks for rather than something a person starts.

The pane was then redrawn again, after it was used: four stages in plain
words — context, map, checks, verify — as a fixed list with one detail card,
journey steps in plain words, and colour only on the dots and on failures.
The command behind the checks became `hstack check`, to match its stage;
`hstack verify` still answers. `UI.md` has the reasons.

Then the journey was given its screens. The fixture films it, a frame
whenever the page changes. The pane first drew those frames in character
cells, which came out blurry and then scrambled in the terminal that
mattered; they are now shown in a browser, on a page `hstack view` writes.
The pane also gained a full-window layout, an editor for the instruction
files, and the context window as a bar.

0.4.0 removed the map — a stage for consulting a code graph, which
nothing enforced and which was not wanted — leaving three stages. And a
browser run became the agent's call by default: the gate still sends back a
journey that ran and failed, but asks for one only where a project sets
`"proof": "required"`. The person's reasoning: a journey is worth running
after a medium or hard task, not after every edit.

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

**Nothing for the person to run.** No buttons, no "run" commands. Verification
is the agent's closing workflow — `hstack check`, then `hstack prove` on the
journey that covers the change, then the report — because the agent is the only one who knows what
was just changed. The gate is the backstop for when it forgets.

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

- 149 engine tests, 33 pane tests on four surfaces and 9 fixture tests in a
  real browser — all five of hstack's own checks, run with `hstack check --all`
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
- the stages in a real session, under their first names (briefing, map,
  pre-flight, clicker, proof): all grey but briefing before any work;
  Claude edited the app, ran the journey unprompted, and stopped, lighting
  clicker, proof and pre-flight in that order; they stayed lit through a slash
  command and a question that changed nothing; a stage opened from the
  keyboard showed its steps, and proof its evidence
- the closing workflow in a real session with nothing pre-approved: Claude
  edited, ran the checks, was told a browser run was owed, ran `hstack prove`
  on the covering journey, checked again and reported each step — with no
  permission prompt and no input after the task itself; run again after the
  rename, with `hstack check`
- the four-stage pane in a real terminal at 180 columns, captured with its
  colours: all grey before work; green dots and the Verify card with numbered
  plain-word steps after a task; the number keys 1 to 4 moving the card and
  closing it; a pane opened in a new session restoring the last results as
  stale; and a real failure — an app made to answer 201 and store nothing —
  drawn with red on the failing step, the data observer and nothing else
- the context bar reading `6% · 63k of 1M` in a live session; `f` seating
  the pane across a 200-column window and Escape returning it to the dock;
  and a request for a wider dock (80, 90, 120 columns) leaving it at 67 each
  time, which is why there is none
- the whole window at 200 by 56, after it was said to be crumpled in a
  corner: the card filling the window to its bottom edge, with the context
  files before anything had run and with the steps and observers
  after a task; and the editor on a scratch project's `CLAUDE.md` — opened
  from the list, typed into, saved with Enter and read back from disk, left
  with Tab — with the person's own instruction file checked unchanged after
- the viewer: the page built from a real run and looked at in a headless
  browser — the changed heading legible, the step pressed in the pane the one
  it opened on; a failing journey over a real application's screenshot, the
  failed step and the observer that caught it in red; `v` and a step pressed
  in a live pane, with a stand-in for the system's opener so that no window
  was opened by a test
- the browser as the agent's call, in two live turns with nothing pre-approved:
  a one-line comment — Claude ran the checks, skipped the browser, said in
  its report that no browser had looked, and the gate let the turn end; then a
  new button with a new endpoint — Claude ran the checks, wrote a journey for
  it in the project's own test directory, ran it and the existing one, checked
  again and reported, with no permission prompt in either
- a real project's credential-free Playwright tests through the reporter, after
  finding that `CI=1` made that project's suite refuse a running dev server

## Not verified

- Windows, and Linux beyond reasoning
- Node 18–24 (developed on 26; the code avoids newer APIs but was not run there)
- a Claude Code too old to load mods
- the pane staying closed after the person closes it — the test kit cannot
  raise a person's close
- a mouse click on a stage, a step or a file (pressed from the keyboard in a
  live terminal, and in tests): whether a click hands the pane the keys, so
  that a file clicked open can be typed into at once, is not known
- a save refused because the file changed underneath, outside tests
- the viewer opened by the real `open` into a real browser from the pane (the
  page was loaded in a headless one), and on Linux and Windows at all
- the film in a browser other than Chromium (there is none there, by design:
  the final screen is shown) and on a journey long enough to thin its frames
- journeys on a Playwright older than 1.63

## Left to do

1. Published at `Henry-Shan/hstack`; an install picks up a new version with
   `claude plugin update hstack@hstack` and a restart
2. An icon, which the plugin directory asks for
3. The project it started in still carries its own copies of the engine;
   moving it onto the plugin is optional and is the real test of decoupling
4. Run the gate on Node 18 and on Linux
5. What the pane still does not use, in the order it would change how it
   feels: a drawing module of its own (`Client`) for motion — a running stage
   that visibly runs, a stage that lights rather than appears lit — and for
   the pointer and arrow keys; `Svg` on the desktop app
6. The film needs the fixture's `Film`: a project that copied the fixture
   before it had one shows the final screen only until it copies that part
