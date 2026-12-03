---
name: map
description: Answer questions about how this codebase fits together from a code graph instead of grepping — what connects to a symbol, how two things reach each other, where a feature lives. Use for architecture questions, before a change that crosses modules, or when asked to "map" the project.
---

# map

A code knowledge graph of the project, built by [graphify](https://github.com/Graphify-Labs/graphify) from the syntax tree: offline, deterministic, no API key and no tokens.

```bash
hstack map           # is there a map, and how many commits old is it
hstack map build     # build or refresh it into graphify-out/
```

What gets mapped is derived: the files git tracks, plus new ones it has not been told to ignore. There are no source roots to list.

## Before answering from it

Run `hstack map` first. If it reports commits since the build, rebuild before trusting an answer — a stale map answers confidently about code that has moved. If graphify is not installed, say so and fall back to reading the code; do not install it unasked.

## Asking it

```bash
graphify explain "ApiClient"            # one symbol and what it connects to
graphify path "AuthGate" "ApiClient"    # how two symbols reach each other
graphify query "how does auth work"     # a wider traversal
```

`graphify-out/GRAPH_REPORT.md` lists the most connected symbols and the communities the code falls into. Read it before a change that crosses modules.

The graph says what is connected, not why. Open the files it points at before changing them.

## Housekeeping

`graphify-out/` regenerates in under a minute and should not be committed. If `git status` shows it, add `graphify-out/` to `.gitignore`.
