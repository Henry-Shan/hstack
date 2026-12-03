# hstack — where it stands

A Claude Code plugin that makes an agent verify its own work, so the human
answers "is this what I wanted" instead of "does it work". Modelled on Lauren
Tan's setup: nothing is trusted because prose says so.

It was worked out inside one real project first (eight pull requests, five
components) and then rebuilt here from scratch to work in any repository.

## What is built — v0.5.0

| Part | Where | What it is |
|---|---|---|
| Engine | `bin/hstack`, `lib/` | derives a repo's checks, runs them, decides whether a turn may end |
| Gate | `hooks/hooks.json` | two command hooks: note where the turn began, check where it ended |
| Pane | `hooks/register.tsx` | the run drawn live, with buttons and `/hstack` |
| Skills | `skills/` | `check`, `prove` |
| Fixture | `templates/` | the three-channel Playwright fixture, and a self-test for it |
| Journeys | `lib/pw-reporter.cjs`, `lib/journey.mjs` | a Playwright run as tests and steps, for the pane |
| Words | `lib/words.mjs` | a line of a test as a person would say it |
| Viewer | `lib/view.mjs`, `lib/serve.mjs` | the journeys as a live page, served to this machine only: every step with its real screen |
| Editor | `hooks/editor.tsx` | an editor of hstack's own, drawn in the pane, for the files Claude works under |
| Live context | `hooks/context.ts`, `hooks/live.ts`, `lib/live.mjs` | the conversation as a file Claude may edit, after Context Language Models |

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

0.5.0 is what came of using it for a day. It is off until asked for:
installed, it no longer starts with every session, only where `/hstack` is
typed. The editor became one of hstack's own, because the surface's text
field collapsed on long lines and saved on Enter — which is how a person's
global CLAUDE.md was emptied. The viewer stopped being a file written when
asked for and became a page that is served and follows the journeys as they
run. And the Context stage gained its last layer, the conversation itself,
as a file Claude may edit: live context.

## Decisions, and why

**Off until asked for.** hstack used to work on every session it was
installed in: its workflow in Claude's instructions, a snapshot at each
prompt, the gate at each stop. The person it was built for did not want a
tool working on a session they had not asked it into. So the mod registers
its command and nothing else, and the command hooks look for a mark that
only `/hstack` writes, by session.

**An editor of its own, with the window.** The surface's text field is a
prompt box: Enter submits, a submitted field is emptied, a long line
collapses the rest. The editor is a drawing module instead — wrapped lines,
a cursor, `ctrl+s`. A docked pane cannot be given the keys for such a
module: the surface hands them over on a click in it and on nothing else,
and what is typed before that click goes to the prompt box, where Enter
sends it to Claude. So editing takes the whole window, where the keys can
be asked for, and gives it back when done.

**The page is served, not written.** A file opened from disk was out of date
as soon as the next journey ran. A server can say when there is something
new. It is as small as that allows: `127.0.0.1` only, a random token in every
address, the `Host` header checked, pictures served by a name the server
made up and never by a path, nothing written but `stop`, gone half an hour
after the last page closes — and back at the same address, so that a tab
left open carries on.

**Live context takes hold where the engine allows.** In the paper's harness
an edit to the mirror is the context of the very next request. Claude Code
sends each request from its own transcript, and a plugin may replace that
transcript in one place: a compaction, which it may start only as a turn
ends. Tried, to be sure: started from a command it is refused; started from
a timer it runs, but the plugin's own hook is not asked and the engine's
summarizer rewrites the whole conversation. So an edit is accepted when it
is made, shown in the mirror from then on, and handed over as the turn
ends — or, if the engine reaches its own threshold first, stands in for the
summary it would have written.

**Validity is hstack's; strategy is Claude's.** After pi-clm: an edit is
never refused for what it keeps or drops, only made legal — tool calls kept
in whole pairs, the request in hand pinned, a context that would open on the
assistant given a line before it — and held to a size gate. What to keep is
the model's call, and every edit is on screen.

**Written for this host, from the MIT port.** The paper's research code is
CC BY-NC, which a plugin people use at work cannot carry. The method is
the paper's; the design followed is pi-clm's, which is MIT; the code is
hstack's own. `NOTICE` says so.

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

- 161 engine tests (one of them the viewer's page in a real browser), 60
  pane tests and 9 fixture tests in a real browser — all of hstack's own
  checks, run with `hstack check --all`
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
- the Context card with the mouse, in a live session on a scratch project:
  the layers listed and an AGENTS.md beside them left out; the wheel and Page
  Down scrolling the pane with the note reading 52% and then 100% viewed; a
  layer's name bringing it to the top; `edit` clicked and a line typed
  landing in the field; Enter on an unchanged field saving nothing and
  leaving the file's text in it; a typed line saved, the copy kept being the
  file as it was, and undo restoring it byte for byte
- a real project's credential-free Playwright tests through the reporter, after
  finding that `CI=1` made that project's suite refuse a running dev server
- off until asked for, in a live session: no pane and no session mark before
  `/hstack`, both after
- the editor in a live terminal, on a copy of a file whose long lines had
  collapsed the old field: the whole file shown wrapped; `edit` pressed with
  the mouse taking the window, and keys typed at once — with no click in
  the text — moving the cursor and landing in the file's text, where before
  they went to the prompt box and were sent to Claude; Enter a new line,
  `ctrl+s` saving, the copy kept, undo restoring the file byte for byte,
  `done` returning the pane to its dock
- the live viewer against a real run: every address refused but its own
  (wrong token, no token, another host name, a path where a picture's name
  goes, a write); a page left open in a headless browser going from a passed
  journey to a running one — its steps appearing as they ran — to the
  failed one at its failing step, with nothing pressed; the server stopped
  and started again at the same address, the open page saying `Not
  connected` and then `Live` without being reloaded; `v` and a step pressed
  in a live pane handing the live address to a stand-in opener
- live context in live sessions, permission mode default: a 29 KB tool
  result in the context; asked to compact, Claude listed the turns and
  replaced the call and its output with one line through `hstack ctx
  collapse`, with no prompt for it; the result read `edit accepted — ~7.4k →
  ~225 tokens`; when the turn ended the transcript on screen was the edited
  one, the mirror went from 29 KB to 1.7 KB, and asked what line 217 had
  said Claude answered `not in my context`; a note added by hand in the
  pane's editor was accepted, applied at the end of the next turn, and
  followed in the turn after
- the three things live context rests on, each tried in a throwaway mod
  before anything was built on it: a plugin's compaction answered by its own
  hook, with messages kept by handle and messages written new, replaces what
  the model sees; a tool result can carry a line the model reads; a write to
  one named file can be approved without a prompt

## Not verified

- Windows, and Linux beyond reasoning
- Node 18–24 (developed on 26; the code avoids newer APIs but was not run there)
- a Claude Code too old to load mods
- the pane staying closed after the person closes it — the test kit cannot
  raise a person's close
- live context where the engine compacts by itself mid-turn: the hook's
  answer there is tested, the engine reaching its threshold in a real session
  was not waited for
- live context over a long session: how well a model chooses what to keep
  was not measured, only that what it chooses is what it then reads
- the reminders at 50%, 75% and 90% in a live session (tested; no session
  was run that far)
- the viewer's screens while a journey is still running: they arrive when it
  ends, since the film is handed over as an attachment
- a save refused because the file changed underneath, or because it would
  empty the file, outside tests
- the layers in the whole-window layout, outside tests
- the viewer opened by the real `open` into a real browser from the pane (the
  page was loaded in a headless one, and the opener stood in for), and on
  Linux and Windows at all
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
7. Live context applies between turns. If Claude Code comes to let a plugin
   rewrite the messages of the next request, an edit can take hold at once,
   as in the paper; until then a long turn waits for its end or the window
8. A person's edit to the conversation between turns takes hold at the end
   of the next turn, for the same reason
9. `hstack prove` could say when a project's Playwright config starts no
   server, and an install could compare the derived checks with what CI runs
