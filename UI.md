# The hstack pane

What the terminal shows while Claude closes a task. Sources at the bottom;
where they are silent, that is marked, because those decisions are ours and
should be revisited rather than inherited.

## What the research settles

**A checklist, not progress bars.** Progress bars are for "several lengthy,
similar processes running in parallel" — and even then Evil Martians says
"Think twice", calling them possibly overkill in a CLI. Our stages are named,
heterogeneous and individually meaningful (`typecheck-web` failing means
something different from `ci-gate` failing), so each gets a row and a state.

**`X of Y`, because our work is countable.** The checks stage knows it has ten
jobs. Showing `7/10` lets a stall be read off the screen: static numbers signal
a hiccup, and the total allows an estimate. This is the article's default when
steps can be measured, and ours can.

**The spinner advances on completed work, never on a timer.** A timer-driven
spinner "won't alert the user if the app gets stuck" — it animates happily
through a hang, which is the one moment the display exists for. Ours ticks when
a job finishes.

**On failure, keep the log.** Hiding output behind a progress display is fine
while things pass; on error, print it, or debugging becomes "very hard". So a
passing check collapses to one line and a failing one expands to its error.

**The failure goes last.** "Put the most important information at the end of the
output" — the eye lands at the bottom of a terminal, so the verdict and the
error live there, not in a header.

**Colour sparingly, and never alone.** "If you make everything red, the color
means nothing." Every state therefore carries a symbol that works in monochrome:
`·` pending, `⠋` running, `✓` passed, `✗` failed, `–` skipped. Neither source
addresses colourblind readers — pairing symbol with colour is our inference, not
their guidance, and it is also what makes the plain-text fallback legible.

**Past tense when done.** "Don't skip updating your status messages from `ing`'s
to `ed`'s." `saving…` becomes `saved`. Cheap, and it is the difference between a
pane that looks live and one that looks stuck.

**No animation off a TTY.** This "stop[s] progress bars turning into Christmas
trees in CI log output". The pane only draws in an interactive terminal, but the
CLI fallback must honour it, along with `NO_COLOR`, `TERM=dumb` and `--no-color`,
checking stdout and stderr separately.

**Finished rows persist above the live region.** The worked example prints each
completed item through a bypass writer so it scrolls into history while the live
area keeps redrawing. Without that, a run's record is erased by its own
animation.

## The layout

Four rows that never move, and one card under them. From a live session at 180
columns, before any work:

```
hstack
─────────────────────────────────────────────────────────
1: ● Context 2 instruction files
2: ○ Map     not consulted · no graph yet
3: ○ Checks  not run yet · 1 check
4: ○ Verify  no browser run yet
             ui ·  api ·  data ·
```

After Claude edited the app, ran the checks, was told a browser run was owed,
ran the journey, and checked again:

```
hstack                                           verified
─────────────────────────────────────────────────────────
1: ● Context 2 instruction files
2: ○ Map     not consulted · no graph yet
3: ● Checks  1 check passed                          0.3s
4: ● Verify  1 journey passed                        0.2s
             ui ✓  api ✓  data ✓
╭───────────────────────────────────────────────────────╮
│ Verify  the change, driven in a real browser          │
│ a saved item reaches the screen, the API and the 0.2s │
│ store                                                 │
│                                                       │
│   1  go to /                                          │
│   2  fill "Name"                                      │
│   3  click "Save"                                     │
│   4  see name                                         │
│   5  POST /api/items → 201                            │
│   6  /api/items/1 is stored                           │
│   7  no call answered with a server error             │
│                                                       │
│ ui   v: view the screens ↗                            │
│ api  POST /api/items → 201 · 2 calls                  │
│ data /api/items/1 stored                              │
╰───────────────────────────────────────────────────────╯
```

- **Four stages, in words nobody has to ask about.** Context, Map, Checks,
  Verify. The first version had five under names of its own — briefing, map,
  pre-flight, clicker, proof — and the person it was built for asked what the
  last three meant. Checks and Verify are the two tiers of the pyramid the
  whole thing grew out of: cheap deterministic analysis, and running the thing.
  Clicker and proof were one act seen twice, the doing and the evidence, so
  they are one stage: the row says how the journeys went, the line under it
  what each observer saw.
- **The rows never move.** The first layout opened each stage in place. Three
  open at once were one long list with the rows scattered through it, and a
  row that had just been read was somewhere else after the next press. Now
  the rows are a fixed list and detail goes in one card beneath them.
- **One stage in the card at a time.** The card follows what is happening: a
  failure first, then whatever is running, then the last thing that ran.
  Before anything has happened there is no card, only four rows.
- **A pick is kept.** Click a row, or press its number while the pane has the
  focus, and that stage has the card — through Claude's edits and through
  runs that pass. It is given up when a new piece of work starts, and when
  something fails: nobody should have to press a key to find out why a row is
  red. Pressing the stage already in the card closes the card.
- **Colour is for two things**: the dot that says a stage happened, and
  whatever failed. The first layout drew every lit row and every passing step
  in green; with three stages open the pane was a green wall, and green on
  everything says nothing. A pane where all is well is now the terminal's own
  text with a few green dots, and one red line is easy to find.
- **One word at the top right** for the whole thing: `checking`, `verifying`,
  `checked`, `verified`, `not verified yet`, `failing`, `edited since`,
  `gate paused` — or nothing, before anything has run.
- **A row is one line, always.** Its text is kept short and cut rather than
  wrapped, because a row that wraps pushes the ones under it down. What the
  gate did about a failure — `sent back to be fixed · attempt 1 of 3` — is a
  line in the card, not a clause on the row. Times sit at the right edge.
- **There is nothing to run.** The first versions had buttons — re-run, run
  all, journeys, pause. They were wrong in kind, not in placement: someone
  pressing "run the journeys" out of nowhere has no task to verify, and only
  the agent that just changed something knows which journey covers it. The
  stages are the agent's closing workflow; the pane is where it is watched.
  Nothing in the pane starts anything.
- **A hollow dot is a stage that is not true of the code as it stands.** `○`
  grey, `◐` running, `●` done, in the colour of how it went. A result goes
  grey when Claude edits a file, because that is when it stops being true.
  The first version greyed everything on any new prompt — a slash command
  included — so results were lit only while nobody was looking.
- **Grey is not blank**: `stale · 1 of 3 checks failed`, and the card for a
  stale stage says `from before the last edit`.
- **Context stays lit**: instructions are loaded for the session. **Map** is
  lit per turn: it is consulted for a piece of work, not for a state of the
  code.
- **A check is one line**: what it is, how it went in its own words —
  `Tests 1324 passed (1324)` — or the command where it has none, and how long
  it took. A tick alone does not say whether two tests ran or two thousand.
- **A step is said the way a person would say it.**
  `page.getByRole('button', { name: 'Save' }).click()` is `click "Save"`. A
  quoted word is text the test wrote out; a bare one is the name of a value it
  computed, because that is all the source line knows. A line that cannot be
  put into words for certain is shown as written — a wrong sentence is worse
  than a line of code. A step that failed shows the test's own line beneath
  the words: that is the line that has to be fixed. Claude, reading
  `hstack prove`'s output, is always given the lines as written.
- **Plumbing that passed is left out**: the screenshot being taken, cleanup,
  "a POST was sent" when the next line says what it answered. Plumbing that
  failed is a step like any other.
- **One journey's steps at a time.** A suite of forty passing tests is forty
  lines; forty lists of steps is nothing anyone reads. With several journeys
  the card lists them and shows the steps of one: the one that failed, else
  the newest, else the one pressed.
- **Three observers, not three more steps**, and a channel nobody asserted
  says so: `none asserted`, `nothing read back`.
- **Pictures are shown in a browser, not in the terminal.** The first version
  handed the screenshot to the terminal as an image, which only kitty, Ghostty
  and iTerm2 can show. The second drew it from coloured block characters, so
  that any terminal could; the person it was built for called that very
  blurry, and after the renderer was rewritten to keep ink and paper apart,
  scrambled. Both were fair: a cell is two colours and a 2×2 pattern, and how
  a block character is drawn — its width, its seams, whether the font has it
  — is each terminal's own affair. A browser shows pictures. So `v` in the
  Verify card, or a press on any step, writes the journey as one page and
  opens it: the real screen at each step, at its real size. The page is one
  self-contained file beside hstack's other state: it fetches nothing, and
  outlives the screenshots it was made from.
- **Each step has a frame.** The fixture asks the browser for a frame
  whenever the picture changes, at the page's own size; the engine gives each
  step the last frame before the next step began, because a click's result is
  often painted a moment after the click returns. Where there is no film —
  another browser, an older copy of the fixture — every step shows the final
  screen.
- **The page is the journey, and nothing else.** The screen is the largest
  thing on it and the only colourful one; the step being looked at is said in
  a sentence under it; the strip along the bottom is every step's screen, the
  current one ringed, a failed one marked. Steps are numbered because they
  are a sequence. Light, with ink on near-white, because that is what the
  person it is for asked of everything.
- **`f` is the whole window.** A docked pane is given at most 45% of the
  window by the engine: the line between conversation and pane stops there
  whoever drags it, and asking for a wider dock from the plugin changed
  nothing in a live terminal. So the pane has a second seat, the whole
  window. The engine seats a pane there only on the person's own press, names
  it and says how to leave, so the pane's own title is dropped there.
- **The whole window is laid out for the window.** Its first layout kept the
  docked column at its docked width and put the picture beside it; with no
  picture — a session with no browser suite — that was four rows in the
  corner of an empty screen, and the person said so. Now the bar runs across
  the top with the verdict at its end, the stages are a rail on the left, and
  the card fills the rest to the bottom edge, its contents sized to that
  room. There is always a stage in the card there: an empty window is not a
  state worth having. A window too narrow to divide is drawn as the dock is.
- **A file is edited where it is listed.** The Context card listed the
  instruction files and sent the person to another program to change one.
  Pressed, a file now opens in the card in a text field, and the keys go to
  it at once — the first live run showed why that has to be said: the focus
  stayed on a row that was no longer there, and the first letter typed went
  to the prompt and took the pane out of the whole window with it. Enter
  saves, as Enter does in a field, and the field says so itself. A save is
  conditional on the version that was read, so it cannot silently undo what
  Claude or another editor wrote meanwhile. Someone typing keeps the card:
  a new turn or a failing check lights the rows above and leaves the text
  alone. A letter typed in a field is typed, and Escape hands the keys back
  to the prompt, so Tab is the way from the field to the buttons under it.
- **The context window is a bar under the title.** A level, not a task
  heading for done, so it is drawn from line characters, heavy for used and
  light for free, with the percentage and the tokens where there is room.
  Amber from three quarters and red from nine tenths: the two points at which
  it is worth doing something about.

`~` is a state the research did not ask for and the first real run did: a
check that was already failing before the turn and is no worse.

## What the sources do not cover, decided here

- **Passes are not collapsed.** The research says a passing run should be
  small, and the first version drew it as one line. The person it was built
  for asked for the opposite — every check, always, with what it ran — and a
  line per check is still small.
- **The channels are evidence at the end of a journey, not a row per step.**
  A step is an action; a channel is what an observer saw of the whole journey.
- **Redraw on state change only, never on a clock.** No source gives a rate.
  Writes come from job completions — ten over three seconds, not sixty a second
  — so there is nothing to throttle and nothing to flicker.
- **Below 144 columns an unprompted pane does not seat** (110 per `$.ui.open`'s
  own doc). The status line carries the signal there: `$.ui.status('hstack 7/10
  · ci-gate')`. It is not a degraded mode, it is the common one on a laptop.

## Mechanics

The pane opens when a run with at least one check starts, drawn by a
`ui.render` hook matched on `{ component: 'Pane', requestId: 'hstack' }`. It is
opened unasked, so the engine seats it only where there is room for a sidebar;
`/hstack` opens it at any width. A pane the person closes is not reopened by
the next run. `atom`/`update`/`read` hold the run, so each check that finishes
redraws exactly the pane.

The rows come from the engine's own `--ndjson` stream — a `plan`, then a
`start` and an `end` per check, then `done` — read from a child process the
pane starts at the end of a turn, not inferred from watching tool calls. The
pane therefore shows the run that decides the turn, not a second one.

The stages are lit from what Claude does, not from what it is told to do: an
instruction file as Claude Code loads it, a `graphify` command or a read of the
graph's report, the engine's stream for the checks, the journal of a Playwright
run for verify. Each of Claude's edits advances a revision
counter; a run carries the revision it started at, and is lit while that is
still the current one.

Claude is given the workflow by one section added to its system prompt,
written from what the project has: checks (`hstack check`), then verify
(`hstack prove` on the journey that covers the change), then the report — with no map mentioned
where there is none, no browser where there is no Playwright, and nothing at
all where hstack has nothing to do. Run by Claude, `hstack check` is the
gate's own run made early: scoped to the turn, judged against what was already
failing, and found again by the gate when the turn ends instead of repeated.
The pane shows it running, then what it found.

Journeys come from a Playwright reporter (`lib/pw-reporter.cjs`) that writes a
journal as the suite runs. The engine follows that journal for suites it
starts and forwards each test as it moves. For a suite Claude starts itself,
a SessionStart hook has already put the reporter in the environment of every
command Claude runs; when such a command finishes, the pane asks the engine
whether there is a run newer than the one it is showing.

The status line never includes the word "hstack": the engine labels the line
with the plugin's name already, and the first live run read
`hstack: hstack ✗ lint`.

## Sources

- Evil Martians, *CLI UX best practices: 3 patterns for improving progress displays* — https://evilmartians.com/chronicles/cli-ux-best-practices-3-patterns-for-improving-progress-displays
- *Command Line Interface Guidelines* — https://clig.dev/
- `plugin-authoring/look.md`, `examples/pane.tsx` — the local API, which is the
  only authoritative source for `ui.render`; a web search for it returns nothing.
