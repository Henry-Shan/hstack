# hstack

A Claude Code plugin that makes Claude verify its own work — and shows you while it does.

Three stages sit in a pane beside the conversation, one line each. A stage is grey until Claude actually does it, then lights up with what it found:

```
hstack                                           verified
context ━━━━━━━━━━──────────────────── 34% · 68k of 200k
─────────────────────────────────────────────────────────
1: ● Context 2 instruction files
2: ● Checks  3 checks passed                          12s
3: ● Verify  1 journey passed                        0.2s
             ui ✓  api ✓  data ✓
╭───────────────────────────────────────────────────────╮
│ Verify  the change, driven in a real browser          │
│ a saved item reaches the screen, the API and the      │
│ store                                            0.2s │
│                                                       │
│   1  go to /                                          │
│   2  fill "Name"                                      │
│   3  click "Save"                                     │
│   4  see name                                         │
│   5  POST /api/items → 201                            │
│   6  /api/items/1 is stored                           │
│                                                       │
│ ui   v: view the screens ↗                            │
│ api  POST /api/items → 201 · 2 calls                  │
│ data /api/items/1 stored                              │
╰───────────────────────────────────────────────────────╯
```

The rows never move. One stage at a time is shown in full in the card under them. The card follows what is happening; to read another stage, click its row or press its number while the pane has the focus (ctrl+x, tab). Pressing the same one again closes the card.

A journey's steps are in plain words: `page.getByRole('button', { name: 'Save' }).click()` reads `click "Save"`. A quoted word is text the test wrote out; a bare one, like `name` above, is a value it computed. A line hstack cannot put into words for certain is shown as written.

Colour is spent on two things only: the dot that says a stage happened, and whatever failed. A failure takes the card by itself, with the reason and the test's own line:

```
hstack                                            failing
─────────────────────────────────────────────────────────
1: ● Context 2 instruction files
2: ● Checks  3 checks passed                          12s
3: ● Verify  1 of 1 journey failed                   0.2s
             ui ✓  api ✓  data ✗
╭───────────────────────────────────────────────────────╮
│ Verify  the change, driven in a real browser          │
│ a saved item reaches the screen, the API and the      │
│ store                                            0.2s │
│                                                       │
│   1  go to /                                          │
│   2  fill "Name"                                      │
│   3  click "Save"                                     │
│   4  see name                                         │
│   5  POST /api/items → 201                            │
│ ✗ 6  /api/items/1 is stored                           │
│      Expected: 200 · Received: 404                    │
│      data: /api/items/1 is stored                     │
│                                                       │
│ ui   v: view the screens ↗                            │
│ api  POST /api/items → 201 · 2 calls                  │
│ data /api/items/1 not stored (404)                    │
╰───────────────────────────────────────────────────────╯
```

That one is the failure the three observers exist for: the screen showed the item and the API answered 201, and nothing was stored.

**The screens are one key away.** Press `v` in the Verify card, or press any step, and the journey opens in your browser: every step with the real screen it left, the failing step marked with its reason and the test's own line, what each observer saw, and a strip of every screen along the bottom. The arrow keys walk the steps. It is one self-contained file, written beside hstack's other state and not into your project: nothing is uploaded and nothing is fetched, and it still opens after the next test run has deleted the screenshots.

The pictures are in a browser because a terminal is made of characters. hstack did try to draw the screenshot in the pane, from coloured block characters; it came out blurry, then, sharpened, scrambled — how those characters are drawn is each terminal's own affair, and most terminals cannot show an image at all. The per-step frames come from the three-channel fixture and need Chromium; without them every step shows the final screen.

**`f` gives the pane the whole window**, laid out for it: the context bar across the top, the stages in a rail on the left, and the card filling everything else. Escape gives the window back. The line between the conversation and a docked pane is Claude Code's, not hstack's: it drags between 24 columns and 45% of the window, and `f` is the way past that.

**Instruction files are edited where they are listed.** Press a file in the Context card and it opens there in a text field — as tall as the card, so with the whole window it is most of the screen. Enter saves; a new line is typed as in the prompt box; Tab leaves the field. A save lands only if the file is still the one that was opened: if Claude or another editor changed it meanwhile, the pane says so instead of writing over the change, and saving again is the decision to overwrite. What was typed and not saved is kept if the card is taken elsewhere.

**The context window is the bar at the top**: how full it is, as the status line counts it, read again at every step of a turn. It turns amber at three quarters and red at nine tenths.

A result stays lit until Claude edits a file again — that is when it stops being true, not when you type the next thing. Grey then reads `stale · 3 checks passed`.

| Stage | Lights up when | In the terms of the verification pyramid |
|---|---|---|
| **Context** | the project's instruction files are loaded | the codebase as the agent's input |
| **Checks** | the project's own lint, type-check and tests run on what the turn changed | static analysis, and the tests that need no running app |
| **Verify** | a browser drives the app through a Playwright journey, and the screen, the wire and the store each say it worked | runtime verification |

**You do not run any of it, and the pane has nothing to run.** Someone pressing "run the journeys" out of nowhere has no task to verify; only the agent that just changed something knows which journey covers it. So verification is the agent's own closing workflow. Claude is told, in terms of what the project actually has:

1. **Checks** — `hstack check`: the project's checks on what this turn changed. Fix and repeat until it passes. Every time.
2. **Verify** — when the task was medium or hard and changed what a user can do or see: `hstack prove <journey file>`, the journey that covers the change, driven in a browser. Write one if none does. For a small change, skip it.
3. Report what each step showed, and say plainly whether a browser checked it.

hstack approves those two commands itself, so the workflow does not stop to ask you to click "allow". It approves exactly them — `hstack check; anything-else` is not `hstack check` — and they do nothing the end-of-turn gate does not already do unasked: run this project's own checks and journeys. `"autoApprove": false` in `.hstack.json` turns that off.

A gate runs when the turn ends. If Claude left edits and did not run the checks, the gate runs them, and it sends Claude back for a check that fails or a journey that ran and failed — so the checks do not depend on Claude remembering them. Whether to open a browser is Claude's judgement, because only the agent that made a change knows what size it was; what a turn skipped stays grey, which is the point of drawing every stage.

## Install

Tell Claude: **"install hstack from github.com/Henry-Shan/hstack"** — it follows [INSTALL.md](INSTALL.md). Or by hand, at the prompt of a terminal session:

```
/plugin install hstack --marketplace Henry-Shan/hstack
```

or from a shell:

```
claude plugin install hstack --marketplace Henry-Shan/hstack
```

Needs Node 18 or newer on PATH, and git. Nothing to configure. While the repository is private, installing needs read access to it and a git credential for github.com already on the machine.

To watch it work before installing anything, clone the repository and run `bash demo.sh`.

## What it does

**Derives your checks.** `lint`, `typecheck` and `test` scripts from `package.json` (npm, pnpm, yarn and bun workspaces included), `go vet` / `build` / `test` for each `go.mod`, `cargo check` / `test`, `ruff`, `mypy` and `pytest` where a Python project configures them, and `make` targets when a Makefile is the interface. `hstack list` shows every check and where it came from.

**Runs only what the change calls for.** A change to the Go service does not run the web suite; a README edit runs nothing. A workspace's checks also run when a workspace it depends on changes.

**Blocks on what is new.** hstack remembers what was already failing before a turn began. Forty old lint errors are shown as `~ already failing` and left alone; a forty-first is sent back. A failure is surfaced once, in the turn that introduced it.

**Knows when to stop.** If Claude is sent back and changes nothing, it is not sent back again. After three real attempts the failure is left on screen for you.

**Stays out of the way.** A turn that edited nothing costs about a tenth of a second. Nothing runs outside a git repository.

**A browser run is Claude's call, unless you say otherwise.** Where a project has Playwright, Claude runs the journey that covers its change when the task was big enough to be worth a browser, and its report says whether it did. A journey that ran and failed is always sent back, with the failing step. A journey Claude writes to verify a change is an ordinary Playwright test in your project: it stays, and runs with the rest of your end-to-end suite. `"proof": "required"` makes the gate insist — a turn that changed the app and ran no journey is sent back for one, once — and `"proof": false` leaves journeys out of it altogether.

**Shows Playwright runs step by step.** Each test becomes a journey in the pane: the test's own lines as steps, the one that failed with what was expected and what came back, and — with the fixture from the `prove` skill — what was seen on the screen, on the wire and in the store, plus a screenshot. This covers suites hstack runs and any `npx playwright test` Claude runs itself. A whole browser suite is not run at the end of every turn — the agent runs the journey that covers its change — unless you say otherwise in `.hstack.json`.

## Using it

| | |
|---|---|
| `/hstack` | open the pane |
| `/hstack pause` · `/hstack resume` | switch the end-of-turn gate off or on for this checkout |

That is all there is for you to do. `hstack` is also a command on the agent's PATH — `hstack check` and `hstack prove` are its closing steps — and you can use it to look: `hstack list` shows every check and where it came from, `hstack status` the last run.

Two skills come with it: **check** (run and read the checks) and **prove** (a Playwright fixture that asserts a feature reached the screen, the wire and the store).

## Configuring it

Only for what cannot be derived. `.hstack.json` at the repository root:

```json
{
  "checks": [
    { "name": "i18n", "run": "node scripts/check-i18n.mjs", "paths": ["locales"] },
    { "name": "journeys", "run": "npx playwright test features/ --workers=1", "cwd": "apps/web", "timeoutSeconds": 600 }
  ],
  "runAtGate": ["e2e"],
  "skip": ["test:mobile"],
  "maxAttempts": 3,
  "proof": "optional",
  "autoApprove": true,
  "gate": true
}
```

`proof` is `"optional"` (the default: a browser run is the agent's call), `"required"` (the gate asks for one when the app changed) or `false`.

A check whose command runs Playwright is a journey: it runs at the end of a turn like any other configured check, and its steps are drawn. `runAtGate` does the same for a suite hstack found by itself.

## Limits

- It predicts CI; it does not emulate it. No containers, no secrets, no services. Checks that need those are named by `hstack list` as not mirrored.
- `build` is never derived: too slow for the end of every turn. Add it under `checks` if you want it.
- The pane needs a Claude Code recent enough to load mods. On an older one the gate still works; you just do not get the pane.
- Journey steps come from a reporter added to Playwright through its `PW_TEST_REPORTER` variable, tested with Playwright 1.63. Where that does not load, the suite still runs and still gives its verdict; it is just one line.
- Screenshots are shown in a browser, not in the pane. The frame for each step needs the fixture from the `prove` skill and Chromium; without them every step shows the final screen.
- Verified on macOS. Linux should behave the same; Windows is untested.

## Works well with

Not bundled — they are other people's, and installing them from source keeps them updated:

```
/plugin install superpowers@claude-plugins-official
/plugin install frontend-design@claude-plugins-official
```

- **impeccable** — `/plugin marketplace add pbakaus/impeccable`, then see its README
- **gstack** (`/browse`) — https://github.com/garrytan/gstack
