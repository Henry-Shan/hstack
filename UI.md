# The hstack pane

What the terminal shows while the five components run. Sources at the bottom;
where they are silent, that is marked, because those decisions are ours and
should be revisited rather than inherited.

## What the research settles

**A checklist, not progress bars.** Progress bars are for "several lengthy,
similar processes running in parallel" — and even then Evil Martians says
"Think twice", calling them possibly overkill in a CLI. Our stages are named,
heterogeneous and individually meaningful (`typecheck-web` failing means
something different from `ci-gate` failing), so each gets a row and a state.

**`X of Y`, because our work is countable.** The pre-flight knows it has ten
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

Five stages, always on screen, from a live session at 200 columns. Before
any work:

```
● BRIEFING CLAUDE.md, ~/.claude/CLAUDE.md
○ MAP no graph yet
○ PRE-FLIGHT runs when a turn leaves edits · lint
○ CLICKER no browser run this turn
○ PROOF nothing proved this turn
```

After Claude edited the app, ran the journey itself, and stopped:

```
● BRIEFING CLAUDE.md, ~/.claude/CLAUDE.md
○ MAP no graph yet
● PRE-FLIGHT 1 check passed · 0.3s
  ✓ lint npm run lint                                0.2s
● CLICKER 1 journey passed
  ✓ a saved item reaches the screen, the API and th… 0.2s
      ✓ page.goto('/')
      ✓ page.getByLabel('Name').fill(name)
      ✓ page.getByRole('button', { name: 'Save' }).click()
      ✓ expect(page.getByText(name)).toBeVisible()
      ✓ api: POST /api/items → 201
      ✓ data: /api/items/1 is stored
      ✓ cleanup: remove what this journey created
● PROOF ui ✓ · api ✓ · data ✓
  ui   final screen ↗
  api  ✓ POST /api/items → 201 · 2 calls
  data ✓ /api/items/1 stored
```

- **A hollow dot is a stage that has not happened this turn.** `○` grey, `◐`
  running, `●` done, in the colour of how it went. A new prompt turns the
  lights off again. The reason to draw all five all the time is that what a
  turn skipped is then as visible as what it did.
- **Grey is not blank.** A stage that did not run this turn says what it found
  the last time it did — `last: 1 of 3 checks failed — left for you` — so a
  failure does not vanish because the person typed something else.
- **Briefing does not go grey between turns.** Instructions are loaded for the
  session, not done per turn.
- **A check is one line**: what it is, how it went in its own words —
  `Tests 1324 passed (1324)` — or the command where it has none, and how long
  it took. A failure opens underneath. A tick alone does not say whether two
  tests ran or two thousand.
- **A step is the test's own line.** Playwright names an action "Click"; the
  line that made it says what was clicked. The fixture names its own
  assertions so they read true when they pass: `api: POST /api/items → 201`.
- **Steps are drawn for the tests worth reading** — any that failed or is
  still running, and the newest. Forty passing tests are forty lines.
- **Proof is three observers, not three more steps**: what the screen showed
  (a link to the screenshot, and the picture where the terminal can draw one),
  what was asserted about the wire, what was read back from the store. A
  channel nobody asserted says so: `none asserted`, `nothing read back`.
- **Proof also says when it was asked for and has not happened**: `the app
  changed and no journey has run — asked to prove it`.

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
graph's report, the engine's stream for pre-flight, the journal of a Playwright
run for clicker and proof. A new prompt advances a turn counter, and a stage is
lit when what it shows carries the current turn's number.

Claude is told the stages exist by one section added to its system prompt,
written from what the project has: no map is mentioned where there is none, no
browser where there is no Playwright, and nothing at all where hstack has
nothing to do.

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
