# hstack

A Claude Code plugin that makes Claude verify its own work — and shows you while it does.

Five stages sit in a pane beside the conversation. Each is grey until Claude actually does it in the current turn, then lights up with what it found:

```
● BRIEFING   CLAUDE.md, apps/web/CLAUDE.md
○ MAP        not consulted this turn · graph is 6 commits old
● PRE-FLIGHT 1 of 3 checks failed — sent back to be fixed (attempt 1 of 3)
  ✓ test:web  Tests 1324 passed (1324)                   9.1s
  ~ lint  already failing · ✖ 223 problems              11.2s
  ✗ typecheck  npm run typecheck                         3.4s
    lib/badge.tsx(14,3): error TS2322: Type 'string' is
    not assignable to type 'number'.
● CLICKER    1 journey passed
  ✓ a saved item reaches the screen, the API and the store
      ✓ page.getByLabel('Name').fill(name)
      ✓ page.getByRole('button', { name: 'Save' }).click()
      ✓ expect(page.getByText(name)).toBeVisible()
      ✓ api: POST /api/items → 201
      ✓ data: /api/items/1 is stored
● PROOF      ui ✓ · api ✓ · data ✓
  ui   final screen ↗
  api  ✓ POST /api/items → 201 · 2 calls
  data ✓ /api/items/1 stored
```

| Stage | Lights up when |
|---|---|
| **Briefing** | the project's instruction files are loaded |
| **Map** | Claude consults the code graph instead of reading forty files |
| **Pre-flight** | the project's own checks run on what the turn changed |
| **Clicker** | a browser drives the app through a Playwright journey |
| **Proof** | the screen, the wire and the store each say it worked |

You do not run any of them. Claude is told the stages exist, in terms of what the project actually has; pre-flight runs by itself when a turn leaves edits; and a turn that changed the app without showing it working in a browser is sent back once to do that. What a turn skipped stays grey, which is the point of drawing all five.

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

**Asks for proof, once.** Where a project has Playwright, a turn that changed the app and ran no journey is sent back to prove it: run the journey that covers the change, write one if none does, or say why none is needed. A journey that ran and failed is sent back with the failing step and its screenshot. Code edited after the journey ran makes the evidence stale, and it is asked for again. `"proof": false` switches this off.

**Shows Playwright runs step by step.** Each test becomes a journey in the pane: the test's own lines as steps, the one that failed with what was expected and what came back, and — with the fixture from the `prove` skill — what was seen on the screen, on the wire and in the store, plus a screenshot. This covers suites hstack runs and any `npx playwright test` Claude runs itself. Browser suites run when asked for (`/hstack journeys`), not at the end of every turn, unless you say otherwise in `.hstack.json`.

## Using it

| | |
|---|---|
| `/hstack` | open the pane |
| `/hstack run` · `/hstack all` | run the checks for this branch · every check |
| `/hstack journeys` | run the Playwright suites, drawn step by step |
| `/hstack pause` · `/hstack resume` | switch the end-of-turn gate off or on for this checkout |
| `hstack verify`, `hstack list`, `hstack status`, `hstack journeys` | the same engine as a command, for you or for Claude |

Three skills come with it: **verify** (run and read the checks), **map** (a code graph of the project, via [graphify](https://github.com/Graphify-Labs/graphify)) and **prove** (a Playwright fixture that asserts a feature reached the screen, the wire and the store).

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
  "proof": true,
  "gate": true
}
```

A check whose command runs Playwright is a journey: it runs at the end of a turn like any other configured check, and its steps are drawn. `runAtGate` does the same for a suite hstack found by itself.

## Limits

- It predicts CI; it does not emulate it. No containers, no secrets, no services. Checks that need those are named by `hstack list` as not mirrored.
- `build` is never derived: too slow for the end of every turn. Add it under `checks` if you want it.
- The pane needs a Claude Code recent enough to load mods. On an older one the gate still works; you just do not get the pane.
- Journey steps come from a reporter added to Playwright through its `PW_TEST_REPORTER` variable, tested with Playwright 1.63. Where that does not load, the suite still runs and still gives its verdict; it is just one line.
- The screenshot is drawn in the pane only by terminals with a graphics protocol (kitty, Ghostty, recent iTerm2). Elsewhere it is a link.
- Verified on macOS. Linux should behave the same; Windows is untested.

## Works well with

Not bundled — they are other people's, and installing them from source keeps them updated:

```
/plugin install superpowers@claude-plugins-official
/plugin install frontend-design@claude-plugins-official
```

- **impeccable** — `/plugin marketplace add pbakaus/impeccable`, then see its README
- **gstack** (`/browse`) — https://github.com/garrytan/gstack
