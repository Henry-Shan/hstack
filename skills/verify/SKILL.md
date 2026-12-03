---
name: verify
description: Run this repository's own checks — lint, typecheck, tests — for what the current branch touches, and read what failed. Use before saying work is done, when asked to "verify", "run the checks" or "is this green", and after hstack sends a turn back with failures.
---

# verify

`hstack` runs the checks the project already defines. Nothing is configured: it reads `package.json` scripts, `go.mod`, `Cargo.toml`, `pyproject.toml` and a `Makefile`, and runs what they say.

```bash
hstack verify            # checks for the files this branch has changed
hstack verify --all      # every check
hstack verify --only typecheck,lint
hstack verify --kind e2e # the Playwright suites, each test with its steps
hstack list              # every check, the command behind it, where it came from
hstack status            # the last run
hstack journeys          # the last Playwright run made here outside hstack
```

`hstack` is on PATH while the plugin is enabled. If it is not found, run `node "${CLAUDE_PLUGIN_ROOT}/bin/hstack"` with the same arguments.

## Reading the result

Output is a row per check, then each failure's output, then the verdict on the last line. Exit code is 0 only when nothing failed.

- `✓` passed, `✗` failed, `–` could not run here, with the reason (a toolchain or dependencies not installed).
- Fix what a failure's output points at, then run `hstack verify` again. Do not report work as done while it is red.
- `note:` lines name checks CI runs that hstack does not mirror. They are information, not failures.
- A Playwright suite (`e2e`) is found but not run by a plain `verify` or by the gate: it is slow and usually needs a running app. Ask for it with `--kind e2e` or `--all`. Its failures list the failing test's steps, the failing step's expected and received, and the path of a screenshot — read the screenshot when the cause is not obvious from the step.

## The gate at the end of a turn

When a turn leaves edits behind, hstack runs the checks for those files by itself and sends the turn back if something fails. You do not need to run `verify` to satisfy it; it runs the same engine.

- Its message lists only failures that are new since the turn began. `~ already failing` means the check was red before this turn and is no worse: not yours to fix, and not a reason to stop.
- If a failure it sends you was there before your change, say so plainly and stop. Do not work around it, and do not edit it away.
- Never pause the gate, add a check to `skip`, or loosen a check's command to get past a failure unless the user asks for exactly that.
- Where the project has Playwright and the turn changed app code, the gate also asks for proof in a browser, once: "the checks pass, but … nothing has shown it working". Answer it by running the journey that covers the change (see the prove skill). If the change really needs none — a comment, a type, a config value nothing renders — say so and stop; you are not asked again. Never set `"proof": false` to get past it.

## Adding or changing checks

Only for what cannot be derived. `.hstack.json` at the repository root:

```json
{
  "checks": [
    { "name": "i18n", "run": "node scripts/check-i18n.mjs", "paths": ["locales"] },
    { "name": "e2e", "run": ["npx", "playwright", "test"], "cwd": "apps/web", "timeoutSeconds": 900 }
  ],
  "runAtGate": ["e2e"],
  "skip": ["test:mobile"],
  "maxAttempts": 3,
  "gate": true
}
```

`runAtGate` makes a suite that normally waits to be asked for run at the end of a turn too. `run` is split into arguments and run without a shell; pipes and `&&` need `"shell": true`. `paths` limits a check to changes under those directories. A check named like a derived one replaces it. `"replace": true` drops everything derived.

Running `hstack verify --all` once in a new checkout also records what is already failing, so the gate does not hold the first turn responsible for it.
