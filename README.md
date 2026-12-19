# hstack

**Claude says "done." hstack makes it prove it.**

A Claude Code plugin that runs your repo's own lint, types and tests at the end of every turn, sends failures back to Claude to fix, and shows the proof in a live pane beside the conversation.

```
hstack                                            failing
─────────────────────────────────────────────────────────
1: ● Context 2 instruction files
2: ● Checks  3 checks passed                          12s
3: ● Verify  1 of 1 journey failed                   0.2s
             ui ✓  api ✓  data ✗
╭───────────────────────────────────────────────────────╮
│   1  go to /                                          │
│   2  fill "Name"                                      │
│   3  click "Save"                                     │
│   4  see name                                         │
│   5  POST /api/items → 201                            │
│ ✗ 6  /api/items/1 is stored                           │
│      Expected: 200 · Received: 404                    │
╰───────────────────────────────────────────────────────╯
```

The screen showed the item. The API answered 201. Nothing was saved. hstack caught it, and Claude went back to fix it.

## Quick start

```
claude plugin install hstack --marketplace Henry-Shan/hstack
```

Then type `/hstack` in any Claude Code session. That's it — no config.

Or just tell Claude: *"install hstack from github.com/Henry-Shan/hstack"*.

Want to watch it first? This runs a 30-second demo in a throwaway repo:

```
git clone https://github.com/Henry-Shan/hstack && bash hstack/demo.sh
```

## What it does

- **Finds your checks by itself.** `lint`, `typecheck` and `test` from `package.json`, plus Go, Cargo, Python (`ruff`, `mypy`, `pytest`) and Makefiles.
- **Runs them when a turn ends.** Claude forgot to check? hstack checks anyway.
- **Sends failures back.** Claude fixes what it broke before you see "done". After three tries, it's handed to you.
- **Blames only what's new.** Forty old lint errors are left alone. The forty-first is sent back.
- **Runs only what the change touches.** A Go change skips the web suite. A README edit runs nothing.
- **Proves it in a real browser.** Claude drives a Playwright journey and checks three things: the screen, the API, and what was stored. Press `v` to see every step with its screenshot.
- **Shows what's in Claude's context.** Every `CLAUDE.md` layer and its token cost, editable in the pane.
- **Lets Claude tidy its own context.** It swaps 3,000 lines of tool output for the one line it learned. Every edit is shown and can be undone.
- **Keeps score.** `hstack stats` tells you how tasks ended and what they cost.

It does nothing until you type `/hstack`, and only in that session.

## Commands

| | |
|---|---|
| `/hstack` | turn it on and open the pane |
| `/hstack off` | turn it off |
| `/hstack pause` · `/hstack resume` | stop or restart the end-of-turn checks |
| `/hstack context off` | stop Claude editing its own context |
| `/hstack context undo` | take back the last context edit |
| `hstack list` | every check it found, and where from |
| `hstack stats` | how your tasks ended, and what they took |

## Configure (optional)

Add `.hstack.json` to your repo only for what hstack can't work out:

```json
{
  "checks": [{ "name": "i18n", "run": "node scripts/check-i18n.mjs", "paths": ["locales"] }],
  "skip": ["test:mobile"],
  "proof": "required"
}
```

`"proof": "required"` makes a browser run mandatory whenever the app changes. Every option is in the [reference](docs/reference.md#configuring-it).

## Requirements

- A recent Claude Code, Node 18+, and git
- Playwright in your project, for the browser step only
- Verified on macOS. Linux should behave the same. Windows is untested.

## Learn more

- [Reference](docs/reference.md) — every feature, in full
- [Limits](docs/reference.md#limits) — what it doesn't do
- [INSTALL.md](INSTALL.md) — the steps Claude follows to install it

## License

MIT, except `hooks/clm/`: a port of Meta's [Context Language Models](https://arxiv.org/abs/2609.37725) research code, under **CC BY-NC 4.0 (no commercial use)**. See [NOTICE](NOTICE) and [Credits](docs/reference.md#credits).
