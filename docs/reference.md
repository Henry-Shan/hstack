# hstack reference

Everything hstack does, in full. For the short version, see the [README](../README.md).

hstack is a Claude Code plugin that makes Claude verify its own work — and shows you while it does.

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

**The screens are one key away.** Press `v` in the Verify card, or press any step, and the journey opens in your browser: every step with the real screen it left, the failing step marked with its reason and the test's own line, what each observer saw, and a strip of every screen along the bottom. The arrow keys walk the steps; the round button plays them.

The page is live. Leave it open and it follows the work: when Claude runs the next journey its steps appear as they run, the page goes to whatever failed, and nothing needs reloading — unless you are reading a step, in which case it leaves you there until the next run. It is served by hstack to this machine only: on `127.0.0.1`, at an address with a random token in it, answering nothing but its own pages and the pictures of the journeys it lists. The server starts when the page is first asked for and stops by itself half an hour after the last page closes; the next one takes the same address, so a tab left open carries on.

The pictures are in a browser because a terminal is made of characters. hstack did try to draw the screenshot in the pane, from coloured block characters; it came out blurry, then, sharpened, scrambled — how those characters are drawn is each terminal's own affair, and most terminals cannot show an image at all. The per-step frames come from the three-channel fixture and need Chromium; without them every step shows the final screen.

**`f` gives the pane the whole window**, laid out for it: the context bar across the top, the stages in a rail on the left, and the card filling everything else. Escape gives the window back. The line between the conversation and a docked pane is Claude Code's, not hstack's: it drags between 24 columns and 45% of the window, and `f` is the way past that.

**The Context card shows what is plugged into the agent: every CLAUDE.md layer, in full.** Your own (`~/.claude/CLAUDE.md`), any above the repository, the repository's, and any in the folder being worked in — outermost first, each with what it costs in tokens where Claude Code says. Files written for other tools, such as `AGENTS.md`, are not shown. The pane scrolls as any pane does — the mouse wheel, Page Up and Page Down — and a note pinned to the top of its window says how far through you are: `52% viewed · 2k of 58k`, the layers' share of what is in the context window. Under the layers is what else fills the window: messages, tools, skills, the system prompt.

`edit` beside a layer opens it in an editor in the pane, which takes the whole window while you edit so that what you type goes to the file and not to the prompt box. Its keys are vi's. It opens in normal mode: `h j k l`, `w b e`, `0 ^ $`, `gg G`, the arrows and Page keys move; `i a I A o O` begin typing; `x dd dw D`, `cc cw C`, `yy p P`, `J`, `r`, each with a count, change the text; `V` picks whole lines for `d`, `c` or `y`; `u` and `ctrl+r` undo and redo; `/text`, `n`, `N` find; `:w` saves, `:q` leaves, `:wq` or `ZZ` does both, `:q!` leaves without saving. In the conversation's mirror `]]` and `[[` go from turn to turn, so `d]]` removes one. One thing is not vi's: Escape never reaches a pane — the terminal takes it, to give the keys back — so insert mode is left with `jk`. Long lines wrap, a click puts the cursor there, and `ctrl+s` saves from any mode. Saving is careful, because these are the files every session runs under:

- nothing is written if nothing changed;
- a text that would empty the file, or cut it by more than half, is refused once — saving the same text again is the decision to do it;
- a copy of the file as it stands is kept first, under `~/.claude/hstack/backups/`, and without the copy nothing is written;
- `undo the save` puts back what the file said;
- a save lands only if the file is still the one that was read: if Claude or another editor changed it meanwhile, the pane says so instead of writing over the change.

**Live context: Claude can edit the conversation it reads.** The layers above are what a session starts from; the last layer is the conversation itself, and `/hstack context` makes that one Claude's to edit. This is the method of [Context Language Models](https://arxiv.org/abs/2609.37725) (Shao et al., 2026), and it runs on that paper's own context-management code, ported: the conversation is mirrored to a file, one `[[CTX_TURN n role=…]]` block per message; Claude rewrites the file with its ordinary tools — replacing a search and its three thousand lines of output with the one line it learned from them — and what the file then says becomes the conversation.

```
│ live context  the conversation, as Claude will next read it      edit │
│ 30 turns, ~15k tokens, 6 edits, 5 applied, 8 nudges                   │
│ Claude edited it at 05:49: ~9.1k → ~1.9k tokens (1 rewritten, 1       │
│ removed). It is the conversation now: when the window filled          │
│ mid-turn, it stood in for the summary the engine would have written.  │
│      task          12  Why does the importer drop rows?               │
│ 19   tool            8  (Bash completed with no output)               │
│ 20 ✎ user           64  [ran cat data.txt; output removed. 300 lines… │
│ 21   assistant      26  Collapsing the data.txt output now. I'm keep… │
```

- **You can watch it change.** The Context row, which is always on screen, carries the conversation's size and the last edit — `Context 2 CLAUDE.md layers · conversation ~331 ✎ Claude 10:46, ~6.4k → ~192` — and each edit is announced as it happens. With live context on, an open Context card stays open through a turn, since the turn is when the conversation changes: the turn list and the `✎` marks update while Claude is still working.
- **What Claude is told and given.** The original's "Managing your context" instructions, with this host's words in the three places they describe the research harness. Every tool result ends with the size, `[context: ~60461/94952 tokens]`. Nudges come at 25%, 50% and 75% of the budget, once each and again after a tidy, and at every result in the last stretch before the limit. Four commands need no permission prompt: `hstack ctx list` (the turns: number, role, size, how each begins), `hstack ctx collapse 7-19` with a note on stdin, `hstack ctx drop 3,5`, and `hstack ctx note` to add a note of its own — several to a command, one per line. Claude may also edit the file with anything else, subject to your permission mode.
- **The budget is where the engine would compact by itself** — the limit that is real in Claude Code, as the end of the session is in the paper's harness — unless `.hstack.json` names one.
- **What happens to an edit.** It is read back when the command that made it returns and reconciled by the original's rules: applied, or refused by the gate (`fit`, the default: an edit may grow the context if it still fits; `shrink`: it must get smaller), or found to have changed nothing — and the tool's result carries the original's note saying which. Then it is carried back to Claude Code's transcript, which is where hstack differs from the original: a turn left exactly as it was stays the engine's own message, tool calls included, instead of the whole history becoming plain text; a tool call kept without its result, or a result without its call, is flattened to text; text Claude wrote in the person's voice is marked `[context note]` and shown with `✎`; the task — the first thing you said — is protected and out of the mirror, as the original protects its task, and the request being worked on cannot be dropped either.
- **When it takes hold.** In the paper's harness an edit is the context of the very next request. Claude Code lets a plugin replace the transcript in one place, a compaction, which a plugin may start only as a turn ends. So an applied edit shows in the mirror at once and becomes the transcript when the turn ends — or mid-turn, when the window fills: there it stands in for the summary the engine would have written, if it makes room. A `/compact` you type still gets the engine's summary.
- **At the limit.** When the window fills mid-turn with no edit of Claude's to make room, the engine summarizes, as it always has. A project can ask for the original's answers instead, in the original's order. `"retryOnLimit": 2` — the newest turns are rolled back off the context until there is room to compact in, a notice in the original's words is pinned after the task naming the commands whose output overflowed, and Claude is told to condense. `"finalTurn": true` — with no retry left, one more request goes out with nothing removed and a notice added, in which Claude can still put its context in order; the notice carries the list of turns, so that one request is enough to name them, and if Claude edits, that edit is what stands at the next request. After that the engine summarizes. That last step is where this differs: the original ends its session there, to be graded, and a Claude Code session does not end — so the notice says what is true, that the engine will summarize.
- **It is on with hstack.** `/hstack` switches live context on with everything else; `/hstack context off` stops it for the session, and `/hstack context` brings it back.
- **`request` is what was actually sent.** The mirror is the conversation, rendered for editing; it is not the request — the tools are not in it, nor the system prompt, nor the messages Claude Code adds itself (the instruction files, what a hook said at the start), nor the model's reasoning. `request` lists the last request item by item in the order it went: every tool definition, each part of the system prompt, every message, with its share of the tokens the response reported and a `◆` where a cache mark sits. Press one to read it as it was sent; `the next ›` goes on to the one after. It is read out of the session's own transcript, where Claude Code records each request, and every message is checked against the hash the request names it by — so what is shown is what went. That record is not a documented format: a Claude Code that does not write it gets a line saying so. It is a record, and read-only: a key that would change an item does nothing and says to edit the conversation or the CLAUDE.md files instead.
- **`CLAUDE.md` lists the files that are loaded,** a line each: where Claude Code says each comes from (User, Project, Local, AutoMem…), what it costs, and its path — the memory index and an AGENTS.md among them, since they are loaded too. Press one to read and edit it.
- **The card has four parts, and shows one:** `request`, `conversation`, `turns` and `CLAUDE.md`, a press apart. Each uses every row the pane has, docked or not: a list's own summary stands over it only while it is at its top, and the first notch of the wheel gives those rows to the list. `conversation` is the conversation's own text, all of it, in the editor — read it, scroll it with the wheel, click in it and edit it with vi's keys; it is read again as the conversation moves on, unless you have typed something in it. A pane's editor may be handed a hundred thousand characters at a time and a conversation runs to several times that, so the text goes to it in pieces and a save comes back in pieces: on a 458 KB conversation that took 0.7 s to open and 0.6 s to save, and a key 0.05 s.
- **You can read and edit it too.** `turns` lists every turn of the conversation, newest first, however long it is, and scrolls as the pane does; the three stages stay where they are while it scrolls. Sizes are the engine's own count of the conversation, shared out by each turn's share of the text. Press a turn and the editor opens on the mirror with that turn at the top of the window; `edit` opens it from the start.
- **What an edit costs is shown.** The card carries what the last response read from the prompt cache and what it read anew, and, for an edit that has become the conversation, what the request after it read from each. Saving an edit of your own says beforehand how much will be read again. What you save is reconciled as Claude's edits are, and is the conversation from the end of the next turn.
- **Every edit can be undone, several back.** When an edit becomes the conversation, the messages it took away are kept whole in a file beside the mirror — not in the context, so keeping them costs no tokens. `undo the last edit` in the card, `/hstack context undo` (or `undo 3`), or Claude's own `hstack ctx undo` hands them back to the engine as the turn ends: tool calls are tool calls again, in their places, and what was written in their place goes. The last 20 edits are kept; `hstack ctx versions` lists them. An edit still waiting is undone at once, by letting go of it. An undo is refused where what comes back would not fit the window, and the versions are gone once the engine summarizes or the conversation is cleared.
- **What an undo does to the prompt cache.** Messages an edit *keeps* are the engine's own, thinking included, and stay cached. Messages an undo *brings back* are read from the cache only as far as they match what was sent before: the engine drops their thinking blocks, and the size note hstack adds after each tool result is not a message a plugin can hand back. Measured in two live undos of the same session: 27k of 86k tokens read from the cache after the first, 87k of 93k after the second. The card says what each one cost.
- **What it is not.** Nothing is removed unless Claude or you remove it. The mirror is conversation data: it is kept under `~/.claude/hstack/live/`, readable only by you, and removed with `/hstack context off`. A model can drop something it should have kept, which is why the card shows every edit.
- **Its licence is not hstack's.** The ported code is in `hooks/clm/` and stays under the research code's licence, **CC BY-NC 4.0: no commercial use**. Everything else in hstack is MIT. See [Credits](#credits).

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

Tell Claude: **"install hstack from github.com/Henry-Shan/hstack"** — it follows [INSTALL.md](../INSTALL.md). Or by hand, at the prompt of a terminal session:

```
/plugin install hstack --marketplace Henry-Shan/hstack
```

or from a shell:

```
claude plugin install hstack --marketplace Henry-Shan/hstack
```

Needs Node 18 or newer on PATH, and git. Nothing to configure. **Installed, it does nothing until you type `/hstack` in a session**, or press the dim `hstack` above the prompt: no pane, no gate, not a word added to what Claude is told. That switches it on for that session only. The word above the prompt can be pressed while Claude is answering, when a typed command would wait: the pane opens at once, and hstack is on when that turn ends. It is gone while the pane is on screen. While the repository is private, installing needs read access to it and a git credential for github.com already on the machine.

To watch it work before installing anything, clone the repository and run `bash demo.sh`.

## What it does

**Derives your checks.** `lint`, `typecheck` and `test` scripts from `package.json` (npm, pnpm, yarn and bun workspaces included), `go vet` / `build` / `test` for each `go.mod`, `cargo check` / `test`, `ruff`, `mypy` and `pytest` where a Python project configures them, and `make` targets when a Makefile is the interface. `hstack list` shows every check and where it came from.

**Runs only what the change calls for.** A change to the Go service does not run the web suite; a README edit runs nothing. A workspace's checks also run when a workspace it depends on changes.

**Blocks on what is new.** hstack remembers what was already failing before a turn began. Forty old lint errors are shown as `~ already failing` and left alone; a forty-first is sent back. A failure is surfaced once, in the turn that introduced it.

**Says what went wrong, not only what failed.** A block names the slip behind it where the gate can tell, in the terms of AgentDebug's error taxonomy: Claude said the work was done or passing without having checked (`progress_misjudge`), ran `hstack check` on that very tree and misread the red result (`outcome_misinterpretation`), or changed code and got back the same error as before (`causal_misattribution`). No model is asked: it reads Claude's last reply and what the gate already holds. `"diagnose": false` turns it off.

**Knows when to stop.** If Claude is sent back and changes nothing, it is not sent back again. After three real attempts the failure is left on screen for you.

**Stays out of the way.** A turn that edited nothing costs about a tenth of a second. Nothing runs outside a git repository.

**A browser run is Claude's call, unless you say otherwise.** Where a project has Playwright, Claude runs the journey that covers its change when the task was big enough to be worth a browser, and its report says whether it did. A journey that ran and failed is always sent back, with the failing step. A journey Claude writes to verify a change is an ordinary Playwright test in your project: it stays, and runs with the rest of your end-to-end suite. `"proof": "required"` makes the gate insist — a turn that changed the app and ran no journey is sent back for one, once — and `"proof": false` leaves journeys out of it altogether.

**Shows Playwright runs step by step.** Each test becomes a journey in the pane: the test's own lines as steps, the one that failed with what was expected and what came back, and — with the fixture from the `prove` skill — what was seen on the screen, on the wire and in the store, plus a screenshot. This covers suites hstack runs and any `npx playwright test` Claude runs itself. A whole browser suite is not run at the end of every turn — the agent runs the journey that covers its change — unless you say otherwise in `.hstack.json`.

## Using it

| | |
|---|---|
| `/hstack` | switch hstack on in this session and open the pane |
| `hstack` above the prompt, pressed | the same, at any moment — while Claude is answering too |
| `/hstack off` | switch it off again: the session is as if hstack were not installed |
| `/hstack pause` · `/hstack resume` | switch the end-of-turn gate off or on for this checkout |
| `/hstack context off` · `/hstack context` | stop Claude editing the conversation it reads in this session, or let it again (it is on with `/hstack`) |
| `/hstack context undo` · `/hstack context undo 3` | take back the last edit of the conversation, or the last three, when the next turn ends |

That is all there is for you to do. `hstack` is also a command on the agent's PATH — `hstack check` and `hstack prove` are its closing steps — and you can use it to look: `hstack list` shows every check and where it came from, `hstack status` the last run, `hstack view --open` the journeys in your browser.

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
  "diagnose": true,
  "autoApprove": true,
  "gate": true,
  "context": { "budget": 120000, "reminders": [0.25, 0.5, 0.75], "gate": "fit", "retryOnLimit": 0, "finalTurn": false }
}
```

`context` is for live context, and every part of it is optional: `budget` is the size in tokens Claude is asked to keep its context under (by default, the point at which Claude Code would compact by itself), `reminders` the fractions of it at which Claude is nudged (by default the original's: 0.25, 0.5, 0.75), `gate` is `"fit"` (an edit may grow the context, so long as it still fits) or `"shrink"` (an edit must make it smaller), `retryOnLimit` is how many times, at the limit with no edit waiting, the newest turns are rolled back and a compaction demanded (0 by default), and `finalTurn` grants one more request with a notice once no retry is left (off by default). With neither, the engine summarizes at the limit.

`proof` is `"optional"` (the default: a browser run is the agent's call), `"required"` (the gate asks for one when the app changed) or `false`.

A check whose command runs Playwright is a journey: it runs at the end of a turn like any other configured check, and its steps are drawn. `runAtGate` does the same for a suite hstack found by itself.

## Limits

- It predicts CI; it does not emulate it. No containers, no secrets, no services. Checks that need those are named by `hstack list` as not mirrored.
- `build` is never derived: too slow for the end of every turn. Add it under `checks` if you want it.
- The pane needs a Claude Code recent enough to load mods. On an older one there is no pane and no `/hstack` to switch hstack on with; `hstack on --session <id>` from a shell switches the gate on for a session.
- Journey steps come from a reporter added to Playwright through its `PW_TEST_REPORTER` variable, tested with Playwright 1.63. Where that does not load, the suite still runs and still gives its verdict; it is just one line.
- Screenshots are shown in a browser, not in the pane. The frame for each step needs the fixture from the `prove` skill and Chromium; without them every step shows the final screen. While a journey runs the page shows its steps; its screens arrive when it ends.
- An edit to the conversation costs a re-read. Claude's prompt cache matches a prefix: what comes before the edit can be read from the cache, and everything after it is processed again. Measured in a live session: an edit two turns from the end left 72.7k tokens read from cache and 3.5k written; an edit at the first turn, thirty messages back, left only the tools and system prompt cached (28k) and the whole conversation (48k) written again — the cache is looked for at most twenty positions back from the end of a request, and where that mark sits is Claude Code's to decide, not a plugin's. The research code's answer to the part after an edit, Suffix Cache Reuse, changes the serving engine (SGLang, vLLM) and has no counterpart on a hosted model.
- Live context takes hold when a turn ends or the window fills, not at the next request: inside one long turn an edit is applied and shown but the engine still sends the old transcript until then. That is Claude Code's rule for when a plugin may replace a transcript, not a choice. An edit you make by hand between turns likewise takes hold at the end of the next turn. What the original does at the limit — roll back and retry, then one final turn — is here for a project that asks for it; where the original then ends its session, the engine summarizes.
- Live context's core is CC BY-NC 4.0, not MIT: it may not be used commercially.
- A docked pane cannot be given the keyboard for an editor of its own, so editing takes the whole window; after Escape the editor is still open in the docked pane, where a click in the text takes the keys.
- Verified on macOS. Linux should behave the same; Windows is untested.

## Credits

Live context is the method of *Context Language Models* (Rulin Shao, Shannon Zejiang Shen, Junjie Oscar Yin, Yuetai Li, Minheng Wang, Hamish Ivison, Radha Poovendran, Nathan Lambert, Teng Xiao, Mike Lewis, Wen-tau Yih, Luke Zettlemoyer, Pang Wei Koh, 2026, [arXiv:2609.37725](https://arxiv.org/abs/2609.37725)).

`hooks/clm/` is a port to TypeScript of the context management in its research code, [facebookresearch/context-language-models](https://github.com/facebookresearch/context-language-models) — the context as an editable string and back, the fit-or-shrink gate, token counting, the budget and its nudges, the reconciliation of an edited mirror, the instructions to the model. It is copyright Meta Platforms, Inc. and affiliates and licensed **CC BY-NC 4.0**, which does not permit commercial use; that directory, its tests (`hooks/clm.test.ts`) and the script that records the original's answers (`test/clm-parity-gen.py`) are under that licence and not under hstack's. Each ported file says what was changed. The port is held to the original: its own tests, translated, and its answers on some four hundred recorded cases.

How an edit is carried back to Claude Code's transcript — untouched turns kept whole, tool calls kept only in pairs — follows [pi-clm](https://github.com/lolipopshock/pi-clm), the Pi port by the paper's group (MIT).

Everything else is hstack's own and MIT-licensed. See [NOTICE](../NOTICE) and [LICENSE](../LICENSE).

## Works well with

Not bundled — they are other people's, and installing them from source keeps them updated:

```
/plugin install superpowers@claude-plugins-official
/plugin install frontend-design@claude-plugins-official
```

- **impeccable** — `/plugin marketplace add pbakaus/impeccable`, then see its README
- **gstack** (`/browse`) — https://github.com/garrytan/gstack
