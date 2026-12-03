# hstack

A Claude Code plugin that makes Claude verify its own work — and shows you while it does.

When a turn leaves edits behind, hstack runs your repository's own checks on what changed. If something that was passing now fails, Claude is sent back with the error and fixes it before the turn ends. You watch it in a pane beside the conversation.

```
┌─ hstack ──────────────────────────────────┐
│ CHECKS                               12s  │
│ ✓ test:web                           9.1s │
│ ~ lint — already failing            11.2s │
│ ✗ typecheck                          3.4s │
│   lib/badge.tsx(14,3): error TS2322:      │
│   Type 'string' is not assignable to      │
│   type 'number'.                          │
│ 1 check failed — sent back to be fixed    │
│ (attempt 1 of 3)                          │
│ r: Re-run   a: Run all   p: Pause gate    │
└───────────────────────────────────────────┘
```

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

## Using it

| | |
|---|---|
| `/hstack` | open the pane |
| `/hstack run` · `/hstack all` | run the checks for this branch · every check |
| `/hstack pause` · `/hstack resume` | switch the end-of-turn gate off or on for this checkout |
| `hstack verify`, `hstack list`, `hstack status` | the same engine as a command, for you or for Claude |

Three skills come with it: **verify** (run and read the checks), **map** (a code graph of the project, via [graphify](https://github.com/Graphify-Labs/graphify)) and **prove** (a Playwright fixture that asserts a feature reached the screen, the wire and the store).

## Configuring it

Only for what cannot be derived. `.hstack.json` at the repository root:

```json
{
  "checks": [{ "name": "i18n", "run": "node scripts/check-i18n.mjs", "paths": ["locales"] }],
  "skip": ["test:mobile"],
  "maxAttempts": 3,
  "gate": true
}
```

## Limits

- It predicts CI; it does not emulate it. No containers, no secrets, no services. Checks that need those are named by `hstack list` as not mirrored.
- `build` is never derived: too slow for the end of every turn. Add it under `checks` if you want it.
- The pane needs a Claude Code recent enough to load mods. On an older one the gate still works; you just do not get the pane.
- Verified on macOS. Linux should behave the same; Windows is untested.

## Works well with

Not bundled — they are other people's, and installing them from source keeps them updated:

```
/plugin install superpowers@claude-plugins-official
/plugin install frontend-design@claude-plugins-official
```

- **impeccable** — `/plugin marketplace add pbakaus/impeccable`, then see its README
- **gstack** (`/browse`) — https://github.com/garrytan/gstack
