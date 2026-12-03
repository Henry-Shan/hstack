# hstack — where it stands

A Claude Code plugin that makes an agent verify its own work, so the human
answers "is this what I wanted" instead of "does it work". Modelled on Lauren
Tan's setup: nothing is trusted because prose says so.

It was worked out inside one real project first (eight pull requests, five
components) and then rebuilt here from scratch to work in any repository.

## What is built — v0.6.0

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
| Live context | `hooks/clm/` | the context management of the Context Language Models research code, ported to TypeScript — under that code's licence, CC BY-NC 4.0 |
| | `hooks/context.ts`, `hooks/live.ts`, `hooks/versions.ts`, `lib/live.mjs` | that code fitted to Claude Code: the transcript to its shape and back, when an edit can take hold, the mirror's home and Claude's commands for it |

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

0.6.0 put live context on the original's own code. 0.5.0 had implemented
the paper's method afresh, to keep the whole plugin MIT; what was asked for
was that the original code be followed. So its context management is now
ported, file for file, and held to the original's answers — and that
directory carries the original's licence.

## Decisions, and why

**Off until asked for.** hstack used to work on every session it was
installed in: its workflow in Claude's instructions, a snapshot at each
prompt, the gate at each stop. The person it was built for did not want a
tool working on a session they had not asked it into. So the mod registers
its command and nothing else, and the command hooks look for a mark that
only `/hstack` writes, by session.

**Live context is on with hstack.** It was a switch of its own, `/hstack
context`, on the reasoning that it changes what a session is and not only
what is checked at its end. The person it was built for said it should not
have to be asked for: `/hstack` now switches it on, `/hstack context off`
stops it for the session, and a session where it was stopped is left that
way until it is asked for by name.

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

**The original's code, ported, under its licence.** `hooks/clm/` is the
research harness's context management translated function for function:
the context as an editable string and back, the gate, the counting, the
budget and its nudges, the reconciliation of an edited mirror, the
instructions. Python's own `strip`, whitespace, `len`, `round`, `str` and
`json.dumps` are reproduced, because a port that reads a file almost as
the original does is a different protocol. It is checked two ways: the
original's own tests, translated, and some four hundred cases whose
answers were recorded by running the original Python — mutated mirrors,
budget scenarios turn by turn, and the original's real `step` in a
stand-in sandbox. The research code is CC BY-NC 4.0, so that directory is
too: hstack is MIT except for it, and `NOTICE` and the README say so
where nobody can miss it. Whoever needs the whole plugin to be MIT can
take 0.5.0's implementation, which shares no code with the original.

**What the host changes, and nothing else.** Claude Code is not the
harness the code was written for, in four ways, and `hooks/context.ts` is
only those four. Its transcript has structure — tool calls, results,
thinking — so it is put in the original's role-and-text shape first, and
an edit is carried back after. The original rebuilds the whole history as
plain text on any edit; here a turn left exactly as rendered stays the
engine's own message, as pi-clm does, and a tool call survives only with
its result. A person is in the conversation: text Claude writes in the
person's voice is marked a note, the request in hand cannot be dropped,
and a header inside a tool's output is held back with a backslash — the
original's parser, shown such output, reads a turn of the assistant's.
And the session does not end at the limit: the three sentences that say
it does are fields in the port, filled here with what is true — the
engine summarizes.

**At the limit: the original's roll-back and its final turn, where asked
for.** The original's harness has an order of answers to a full context.
With retries to spend it rolls the newest turns back until there is room to
compact in, pins a ledger of the commands whose output overflowed, and
demands a compaction. With none left it grants one final turn — a notice,
and one more request over the budget, in which the model can still get back
under — and then ends the session, to be graded. The first two can be
done truthfully here, at the one place a transcript can be replaced
mid-turn: as the answer to the engine's own compaction. A roll-back is
that compaction answered with the newest turns gone and the notice
pinned; a final turn is it answered with nothing removed and the notice
added, which was tried first, to be sure the engine then sends a request
and does not simply ask again. The third cannot: nothing ends here and
nothing is graded. So where the original stops, the engine summarizes,
and the final notice — whose opening is the original's — goes on to say
that, not that a session is ending. Both are off unless a project sets
`retryOnLimit` or `finalTurn`: a roll-back throws away work the model has
just done, where a summary keeps a trace of it. Two things the live runs
changed. A roll-back is measured against a window known to be full, not
against the last reading of it, which is too low when several tools have
just answered at once. And it never cuts through one message's several
calls: the original's model makes one call a turn, Claude makes several,
and a run that kept three results of four had the engine make up the
fourth as a tool error. Three more came from running the final turn until
a model used it. Given only the notice, Claude spent its one request asking
for the list of turns, so the notice now carries that list. A check made
after a tool call was restoring the final turn on a reading of the window
taken before the tools answered, and two were granted; now only what is
known to bring the context back under restores it — an edit standing in,
or the engine's summary. And that same check, a moment after Claude's edit
had replaced the transcript, told it that it was at 130k of 95k and must
compact at once, on the reading from before; the window is now read afresh
after every tool call.

**The budget is where the engine would compact by itself.** The original
counts down to the point its session ends. The point that is real in
Claude Code is the engine's own compaction threshold, which it reports;
a first live run counted down to the model's million-token window instead
while the engine compacted at a hundred thousand, and the readout said
6% all the way to the wall. A project can still name a budget.

## Verified, and how

- 167 engine tests (one of them the viewer's page in a real browser), 104
  pane tests — 12 of them the port against the original — and 9 fixture
  tests in a real browser: all of hstack's own checks, run with
  `hstack check --all`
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
- the port against the original: `test/clm-parity-gen.py` runs the research
  code's own modules (revision ca905d7) on 40 conversations, 148 edited
  mirrors, 60 messages, 45 token counts, six budget controllers through
  some forty operations each, and 64 turns of its real `step`, and records
  the answers; the TypeScript port gives the same ones, to the character
- live context on the ported code, in live sessions with the permission
  mode at its default and the engine's compaction window set to 130k: every
  tool result ending `[context: ~60461/94952 tokens]`, the budget being the
  engine's own threshold; the original's nudges arriving and Claude acting
  on them unasked ("Context is near budget, so I'm collapsing…"); four edits
  in one turn through `hstack ctx list | tail -N` and `hstack ctx collapse`
  with no permission prompt; and the window filling mid-turn three times —
  at 97k the context dropped to 76k while the turn was still running, with
  no summary written by the engine, the notes Claude had written appearing
  in the transcript thirty-one, seventeen and four seconds before the turn's
  last reply, and the card reading "when the window filled mid-turn, it
  stood in for the summary the engine would have written". With nothing of
  Claude's waiting, the same threshold got the engine's own sixteen-second
  summary, as it should
- the gate, live, in three more sessions with default permissions. A
  project set to `shrink`: Claude added a note with `hstack ctx note` and
  its result read, in the original's words, `edit REJECTED — it GREW context
  ~6313->6325 tokens, so it was NOT applied (still ~6313). A compaction must
  SHRINK context`; the mirror was as before, and Claude said what would get
  a note in — collapsing something larger in the same edit. Under the
  default `fit` with a 70k budget: `An edit must FIT the 2619-token limit`,
  the size line reading `~71661/67952 tokens — OVER; compact … now`, the
  urgent nudge after it, and the card: `1 refused … was not accepted: An
  edit must FIT the 2619-token limit.` With a 66k budget and no room at
  all, the refusal fell back to the shrink rule, as the original's does
- an edit the gate lets grow the context, live, under the default `fit`
  with room to spare: `hstack ctx note` with a one-line plan read `edit
  applied but it GREW context ~78->89 tokens (it fits, so it was kept)`,
  the size line `[context: ~60631/964952 tokens]` — the budget being the
  engine's threshold on a million-token window — and the note was a turn of
  the mirror, and of the conversation when the turn ended
- the roll-back, live, in a project with `"retryOnLimit": 2` and a 130k
  compaction window, Claude having been told to ignore the nudges: at the
  fourth 6k-token output the engine reached its threshold mid-turn with no
  edit waiting, and in place of its summary the transcript came back with
  the newest call and its result gone and, after the task, `[SYSTEM NOTICE
  — CONTEXT LIMIT HIT (retry 1/2)] Your context crossed the 97000-token
  limit, so your 2 most recent turn(s) were ROLLED BACK and are gone … You
  are now at ~88098/94952 tokens`; Claude ran the command again and got
  `(retry 2/2) … (4 turn(s) lost so far)`; ran it a third time, and with no
  retry left the engine wrote its own summary, twenty seconds of it. The
  ledger named the command, `cat part2.txt`, and Claude quoted the notice
  back when asked what it had been told
- a roll-back with Claude left to follow the notice, live, with early
  nudges turned off so that the limit was reached with no edit waiting:
  four commands run at once filled the window; the transcript came back
  with all of them gone — `your 8 most recent turn(s) were ROLLED BACK …
  You are now at ~71983/94952 tokens`, the ledger naming the three
  commands — and Claude's next two commands were `hstack ctx list` and
  `hstack ctx collapse 2-6` with a note keeping what the earlier outputs
  had said and that `part4.txt` was "not yet read successfully (its output
  blew context earlier)". It then ran the four again, the window filled
  again, and this time its own edit stood in and it answered
- the final turn, live, in a project with `"finalTurn": true` and no
  retries: the same four commands filled the window; the transcript came
  back with nothing removed and `[SYSTEM NOTICE] You have reached your
  context budget (97000/97000 tokens). This is your last request before
  Claude Code summarizes the whole conversation itself …` at its end;
  Claude used that request to answer the question, without editing its
  context. At the next prompt, still over, the engine wrote its own
  summary — fifteen seconds, 126k to 58k — and the card read "it was given
  one last request to put its context in order before the engine
  summarizes"
- a final turn that Claude used, live, with work still to do after it: the
  four commands filled the window, the notice came with its fourteen turns
  listed, and Claude's one request was `hstack ctx collapse 1-14` with a
  note of what each file had said. The engine asked to compact again and
  was given that edit — 130k to 65k, no summary written — and Claude went
  on to run the three remaining commands and answer. What it was told
  after each was `[context: ~65251/94952 tokens]`, with no nudge
- what the engine does with messages handed back, found with a throwaway
  plugin in five live sessions: a message dropped by a compaction is still
  known by its old handle and comes back whole; a handle the engine has
  never seen is no error, the message is built from the role, text and tool
  blocks sent with it; thinking comes back as an empty "(no content)"
  message; the first message handed back by an old handle loses the
  reminders the engine attaches to it. Cache after the restore: 84.6k of 98k
  read where nothing had thinking, 69.7k of 98k where the second step began
  with a thinking block
- undo, live, default permission mode, no prompts: Claude collapsed three
  9 KB outputs (`edit 1 … ~9.6k → ~459 tokens  6 messages to bring back`,
  a 38 KB version file beside the mirror); told to take it back it ran
  `hstack ctx undo`; the turn ended with "Conversation compacted", the
  mirror again had `role=tool` turns at 2, 4 and 6, and asked for the second
  command's last line without running anything it answered
  `second-ends-HERON`. The card: "Claude undid the last edit at 15:16: 6
  messages came back as they were … read 27k from the cache and 59k anew"
- two versions back, live: two more collapses, then `/hstack context undo
  2` typed by the person ("The last 2 edits will be undone when the next
  turn ends: 4 messages (~6k tokens) come back"); after the next turn Claude
  gave both `first-ends-KESTREL` and `second-ends-HERON`, and the request
  after the undo read 87k from the cache and 6.2k anew
- the card's buttons, live, by mouse: `undo the last edit` turned the row
  into "undo of the last edit waits for the turn to end · keep the edit",
  `keep the edit` turned it back, and a second press undid it at the turn's
  end
- a docked pane in a 32-row terminal, live: the turn list showed 9 turns
  under its summary and 13 after one notch of the wheel, the card's border
  on the row after; the CLAUDE.md part read `User 495 ~/.claude/CLAUDE.md`
  and `Project 16 …/CLAUDE.md`, a line each
- a list scrolled by the card, live, in a 66-turn conversation: docked, 15
  notches took the list to "16–26 of 66" with the pane's title, bar and
  stages where they were; in the whole window, 12 more notches over the
  right side moved the list and left the three stages on the left on the
  rows they were on; a turn pressed showed `‹ back` over its text, and
  that brought the list back
- the request as it was sent, read back out of Claude Code's own
  transcript: on two scratch sessions and on a day-old session of 688
  messages, every message the last request names was found by its hash —
  the SHA-256 of the message as JSON with its keys in order — with none
  missing, in under a second for a 50 MB transcript. Live, the card's
  `request` part listed 22 tools, 3 parts of system prompt and 11 messages
  with cache marks on two of the system parts, and item 26, pressed, was
  the first message as it went: `<system-reminder> Codebase and user
  instructions are shown below…`
- a conversation of 458 KB and 5,711 lines in the card's editor, live: the
  text was on screen 0.7 s after `conversation` was pressed, in eight
  pieces; the wheel moved it in the docked pane; a click gave it the keys;
  `G`, `gg`, `/g17 line 5:`, `dd`, `u`, `dd` each showed in 0.05 s; `:w`
  answered in 0.6 s with "edit applied … From turn 36 on — about 43k tokens
  — is then read again", and the line was gone from the file
- a conversation of 131 turns, live: all of it listed; the wheel took the
  list from turn 131 down past turn 68 with the three stages still at the
  top of the pane and nothing showing through them; a stage pressed from
  there showed its card from the top
- the editor's vi keys, live: `jj` moved and typed nothing; `dd` took a
  line and `u` gave it back; `cc`, a note, `jk`; `/step-50` found it; `V j`
  picked two lines; `:wq` saved and left, and the card read "You edited it
  at 12:23 … It becomes the conversation when the next turn ends". The
  first run dropped every command of more than one letter, because keys
  typed together arrive as one event; they are now taken one at a time
- an edit's cost as the card shows it, live: after that edit, some forty
  turns back, "The request after it read 28k from the cache and 40k anew"
- the prompt cache across an edit, measured from the usage each response
  reports, with the system prompt held still: an edit two turns from the
  end, 72,690 tokens read from cache and 3,498 written at the next
  request; an edit at the first turn of a conversation thirty messages
  long, 27,957 read (tools and system prompt) and 48,319 written — the
  whole conversation, including what came before the edit, because the
  cache is looked for at most twenty positions back from the request's
  last block. The request after that read 74,770 again
- a sentence of hstack's own that broke the cache once a session, found
  by the same measurement: "Your context budget is the model's context
  window" became "… is 967000 tokens" when the engine's compaction point
  was learned after the first response, and every token after it — 36k of
  prompt, and the conversation — was written to the cache again. It is now
  said in words that do not change
- `/hstack` alone in a fresh session, live: "Live context is on: Claude may
  edit the conversation it reads, and so may you"; after a turn of nine
  commands the card listed all twenty turns, newest first; the wheel over
  the docked pane scrolled through them; turn 6, pressed, opened the editor
  with `[[CTX_TURN 6 role=tool]]` on its first row; " (read by hand)" typed
  there and saved was applied when the next turn ended, and asked what the
  file had said Claude answered `file 3 says: token-3 (read by hand)`
- `/hstack` in a session where the pane was drawn nowhere, live: it had
  answered "Pane opened." twice to a person looking at no pane; with the
  engine's record of the pane read, and a stuck pane taken down and asked
  for again, the next `/hstack` drew it
- the conversation changing on screen, live: the card opened by one click
  and not touched again. Mid-turn, while Claude's next command was still
  running, the row read `conversation ~331 ✎ Claude 10:46, ~6.4k → ~192`,
  the card "Claude edited it at 10:46 … It becomes the conversation when
  this turn ends" with turns 1 and 2 marked `✎`, and the edit had been
  announced; after the turn, "It is the conversation now"; after a second
  edit a turn later, `✎ Claude 10:47, ~495 → ~502` and "(1 note)"
- two collapses in one command, live: `hstack ctx collapse 9-10 <<'NOTE' …
  NOTE` and `hstack ctx collapse 1-2 <<'NOTE' … NOTE` on consecutive lines of
  one Bash call ran with no permission prompt — none was raised in any of
  those three sessions — and the result read `edit applied — context
  ~13098->605 tokens, 10 turns`
- the three things live context rests on, each tried in a throwaway mod
  before anything was built on it: a plugin's compaction answered by its own
  hook, with messages kept by handle and messages written new, replaces what
  the model sees; a tool result can carry a line the model reads; a write to
  one named file can be approved without a prompt

## Not verified

- an undo after Claude Code was restarted: the old handles are then
  unknown and the messages are built from what the version holds, which the
  experiment showed works within one run, not across a restart
- an undo of an edit that took away a picture in a tool result: by its old
  handle it should return whole, built from the version it returns as text
- Windows, and Linux beyond reasoning
- Node 18–24 (developed on 26; the code avoids newer APIs but was not run there)
- a Claude Code too old to load mods
- the pane staying closed after the person closes it — the test kit cannot
  raise a person's close
- live context over a long session: how well a model chooses what to keep
  was not measured, only that what it chooses is what it then reads
- a session's first turn: until the engine has reported where it compacts,
  the budget is the model's whole window, and the first status line says so
- the original's `stop` as the original means it — the session ended and
  the work graded. It has no counterpart here; what happens in its place,
  the engine's summary, is what was run
- how often a model uses a final turn or a roll-back to condense: each was
  seen to, in one or two runs with one model; when the question could be
  answered from what was already read, it answered instead
- the announcement of an edit on surfaces other than the terminal
- the request's record in a transcript is Claude Code's own and written
  down nowhere: it was read as versions 2.1.334 and 2.1.335 write it. A
  message the request names and no row holds is shown as missing and
  counted, never guessed
- editing from the request: an item is read there, and edited in the
  conversation or the CLAUDE.md files; which turn of the mirror a message
  of the request is, is not worked out
- vi's Escape: it never reaches a pane's editor. `jk` stands in; where the
  surface takes the window on Escape the editor is meant to be in normal
  mode when the keys come back, and that was neither tested nor tried live
- the whole-window layout's rail staying put while the card scrolls: tested,
  not tried live (the docked layout was)
- what becomes of the model's thinking blocks that follow an edit: the API
  ties them to the conversation they were written in, and an edited
  history can make later ones unreadable. No request failed after any
  replacement in these runs; whether blocks were dropped was not looked at
- the research code's Suffix Cache Reuse: it is a change to the serving
  engine, for models one hosts, and none of it is here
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
7. Live context applies at a turn's end or when the window fills. If Claude
   Code comes to let a plugin rewrite the messages of the next request, an
   edit can take hold at once, as in the paper
8. A person's edit to the conversation between turns takes hold at the end
   of the next turn, for the same reason
9. `hstack prove` could say when a project's Playwright config starts no
   server, and an install could compare the derived checks with what CI runs
