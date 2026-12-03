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

As drawn, from a live session at 190 columns. Running:

```
CHECKS 1/3
✓ lint                                 1.2s
› typecheck
· test:web
r: Re-run  a: Run all  p: Pause gate
```

Failed — passes and known failures first, the failure and the verdict last:

```
CHECKS                                  12s
✓ test:web                             9.1s
~ lint — already failing              11.2s
✗ typecheck                            3.4s
  lib/badge.tsx(14,3): error TS2322: Type
  'string' is not assignable to type 'number'.
1 check failed — sent back to be fixed (attempt 1 of 3)
r: Re-run  a: Run all  p: Pause gate
```

Passed, which is most runs and so must be small:

```
CHECKS                                 0.2s
✓ 1 check passed
r: Re-run  a: Run all  p: Pause gate
```

`~` is a state the research did not ask for and the first real run did: a
check that was already failing before the turn and is no worse. It is shown,
in its own colour and symbol, and it is not the turn's to answer for.

## What the sources do not cover, decided here

- **A journey's three channels are not drawn yet.** The pane shows checks;
  journeys run as a check like any other once a project adds them. Nesting the
  channels under each journey step is the natural next thing to draw.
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

The status line never includes the word "hstack": the engine labels the line
with the plugin's name already, and the first live run read
`hstack: hstack ✗ lint`.

## Sources

- Evil Martians, *CLI UX best practices: 3 patterns for improving progress displays* — https://evilmartians.com/chronicles/cli-ux-best-practices-3-patterns-for-improving-progress-displays
- *Command Line Interface Guidelines* — https://clig.dev/
- `plugin-authoring/look.md`, `examples/pane.tsx` — the local API, which is the
  only authoritative source for `ui.render`; a web search for it returns nothing.
