# The demo video

`docs/demo.mp4` (and `demo.gif`, `demo.png`) are built by the scripts in this folder:

```
bash demo/video/build.sh
```

It shows one task from start to finish: Claude says it is done, hstack's checks catch a broken test and send it back, then a browser journey catches a save that reached the screen and the API but was never stored.

## What is scripted and what is real

**Scripted: the agent.** No model runs. The prompt and Claude's replies are in `turn.json`, and its edits are the three folders under `steps/`, copied into the project in order. That is what makes the film the same every time.

**Real: everything hstack says and draws.**

- `capture.sh` runs the real `hstack` commands on those edits (the end-of-turn gate, `hstack check`, `hstack prove` in a real Chromium) and saves their output.
- `build-pane.sh` plays the captured events to hstack's own pane code, under `claude plugin test`, and saves the element tree the pane draws.
- `film.mjs` cuts every line of hstack's shown in the session from that captured output, and stops the build if a line is missing. Nothing is retyped.

**Presentation only.**

- The pane is laid out as text by Ink, not by Claude Code's own renderer, so spacing can differ slightly from a live terminal.
- Everything is slowed down to be read. The journey's steps appear one at a time; the real run takes about a third of a second.
- The context bar's figures (24k, 44k of 200k) are scripted, since there is no real conversation to measure.
- Durations such as `1.5s` are from the real run, so they can differ by a tenth of a second between builds.

## The files

| | |
|---|---|
| `shop/` | the small project the task is done in |
| `steps/` | the agent's three edits: the change (two mistakes in it), then each fix. The journey's fixture is the plugin's own `templates/prove.ts` |
| `turn.json` | what the agent is made to say |
| `capture.sh` | step 1: run hstack, keep its output |
| `build-pane.sh`, `build-pane.mjs`, `pane.driver.tsx.in` | step 2: the pane, drawn by hstack's own code |
| `render-pane.mjs` | step 3: the pane as text |
| `film.html`, `film.mjs` | step 4: the storyboard, and the camera |

To change the wording or the pacing, edit the `timeline` function in `film.html`. `node film.mjs <work dir> <out dir> --at 12,30` writes single frames at those seconds, without rendering the whole film.
