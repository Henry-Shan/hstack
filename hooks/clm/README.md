# hooks/clm — the research harness's context management, ported

Everything in this directory is a port of code from
[facebookresearch/context-language-models](https://github.com/facebookresearch/context-language-models)
(revision `ca905d7`, 2026-12-02), the code released with *Context Language
Models* (Shao et al., 2026, arXiv:2609.37725).

**It is licensed CC BY-NC 4.0** — see [LICENSE](LICENSE) — and not under the
MIT licence that covers the rest of hstack. CC BY-NC does not permit commercial
use. Copyright (c) Meta Platforms, Inc. and affiliates.

| here | ported from | what it is |
|---|---|---|
| `context_string.ts` | `clm/clm_harness/context_utils/context_string.py` | the context as an editable string, and an edited string back to a legal message list |
| `edit_gate.ts` | `clm/clm_harness/context_env/edit_gate.py` | fit or shrink: whether an edit may stand, and the note when it may not |
| `tokens.ts` | `clm/clm_harness/utils/tokens.py` | counting, on the original's offline path |
| `budget.ts` | `clm/clm_harness/utils/budget.py` | the budget: nudges at tiers, the urgent band, what the model is told |
| `env.ts` | `clm/clm_harness/context_env/env.py` | reconciling an edited mirror: apply or reject, the notes, the size readout |
| `prompts.ts` | `clm/clm_harness/clm_agent/prompts.yaml` | the "Managing your context" instructions |

Each file's header lists what was changed. In short: Python became
TypeScript, with Python's own `strip`, whitespace, `len`, `round` and
`json.dumps` reproduced so that a file is read exactly as the original reads
it; what talked to a Harbor sandbox was left behind; and a few sentences the
original writes inline are fields, so that a host whose session does not end
at the context limit can say what happens instead.

`hooks/clm.test.ts` holds the original's own tests, translated, and checks the
port against outputs produced by running the original Python on the same
inputs (`hooks/clm/parity.fixture.ts`, made by `test/clm-parity-gen.py`).

Of the budget controller, hstack uses the nudges always, and the roll-back
and the final turn where a project sets `retryOnLimit` or `finalTurn`. Where
the original then ends its session, to be graded, Claude Code's engine
summarizes: a session does not end at the limit, and the final notice says
so.

What is hstack's and not the paper's is outside this directory: `../context.ts`
and `../live.ts` fit this to Claude Code — which messages stay the engine's
own, when an edit can take hold, what the pane shows.
