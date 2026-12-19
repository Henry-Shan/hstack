#!/usr/bin/env bash
#
# Step 1 of the demo video: run the real hstack on a small project and keep
# what it says.
#
#   bash capture.sh <work dir>
#
# Builds the shop under <work dir>/shop as a git repository, then plays one
# task against it. The agent's part is scripted — its edits are the three
# folders under steps/, copied in — so that the video is the same every time.
# hstack's part is not: every file written to <work dir>/capture is the output
# of the real command, run on those edits.
#
# Nothing outside <work dir> is touched: HOME is a folder inside it, so the
# session this plays is not added to your own record.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PLUGIN="$(cd "$HERE/../.." && pwd -P)"
WORK="${1:?usage: capture.sh <work dir>}"
mkdir -p "$WORK"
WORK="$(cd "$WORK" && pwd -P)"
SHOP="$WORK/shop"
OUT="$WORK/capture"
SESSION=demo
# What the agent is made to say: turn.json, which the film reads too.
said() { node -e 'process.stdout.write(JSON.stringify(require(process.argv[1])[process.argv[2]]))' "$HERE/turn.json" "$1"; }

# The browsers Playwright downloaded live under the real home.
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
NPM_CACHE="$(npm config get cache)"

rm -rf "$SHOP" "$OUT" "$WORK/home"
mkdir -p "$OUT" "$WORK/home"
cp -R "$HERE/shop" "$SHOP"
cd "$SHOP"
[ "$(pwd -P)" = "$SHOP" ] || { echo "refusing to run in $(pwd -P)" >&2; exit 1; }

npm install --no-audit --no-fund --cache "$NPM_CACHE" >/dev/null
export HOME="$WORK/home"
git init -q -b main
git config user.email demo@example.invalid
git config user.name "hstack demo"
git add -A
git commit -q -m "the shop"

h() { node "$PLUGIN/bin/hstack" "$@"; }
hook() { printf '%s' "$1" | h "$2"; }
step() { cp -R "$HERE/steps/$1/." "$SHOP/"; }
# The three-channel fixture is the plugin's own template, copied in as the prove skill says to.
fixture() { mkdir -p "$SHOP/e2e" && cp "$PLUGIN/templates/prove.ts" "$SHOP/e2e/prove.ts"; }
say() { printf '· %s\n' "$1" >&2; }

# ── before anything: what hstack found in the project
h list --no-color > "$OUT/list.txt"
h project > "$OUT/project.0.json"
h stats --all --since 7d --brief > "$OUT/stats.0.txt" || true
h on --session "$SESSION"

# ── the turn begins; the agent makes its change and says it is done
say "the change"
hook "{\"session_id\":\"$SESSION\",\"cwd\":\"$SHOP\",\"prompt\":$(said prompt)}" snapshot
step 1-change
fixture
git status --short --untracked-files=all > "$OUT/change.1.txt"
git diff --no-color -U0 -- src/name.mjs > "$OUT/diff.1.txt"
# The pane's run, then the Stop hook's: the order they are made in a session.
h gate --prerun --session "$SESSION" --ndjson > "$OUT/gate.1.ndjson"
hook "{\"session_id\":\"$SESSION\",\"cwd\":\"$SHOP\",\"stop_hook_active\":false,\"last_assistant_message\":$(said done)}" gate > "$OUT/stop.1.json"
h project > "$OUT/project.1.json"

# ── sent back, the agent fixes the test it broke and checks for itself
say "the first fix"
step 2-fix-test
git diff --no-color -U0 -- src/name.mjs > "$OUT/diff.2.txt"
CLAUDE_CODE_SESSION_ID="$SESSION" h check --no-color > "$OUT/check.2.txt" || true
h gate --prerun --session "$SESSION" --ndjson > "$OUT/gate.2.ndjson"
h project > "$OUT/project.2.json"

# ── the checks pass; the agent drives the change in a browser
say "the journey"
prove() {
  h journeys --follow > "$OUT/follow.$1.ndjson" &
  local follower=$!
  sleep 1
  h prove e2e/save.spec.ts --no-color > "$OUT/prove.$1.txt" || true
  sleep 2
  kill "$follower" 2>/dev/null || true
  wait "$follower" 2>/dev/null || true
  h journeys --json > "$OUT/journeys.$1.json"
}
prove 3
rm -rf "$OUT/screens.3" && mkdir -p "$OUT/screens.3"
find test-results -name 'frame-*.jpg' -exec cp {} "$OUT/screens.3/" \; 2>/dev/null || true
find test-results -name 'hstack-screen*.png' -exec cp {} "$OUT/screens.3/final.png" \; 2>/dev/null || true

# ── the store is fixed; the journey and the checks are run again; the turn ends
say "the second fix"
step 3-fix-store
git diff --no-color -U0 -- src/server.mjs > "$OUT/diff.4.txt"
prove 4
rm -rf "$OUT/screens.4" && mkdir -p "$OUT/screens.4"
find test-results -name 'frame-*.jpg' -exec cp {} "$OUT/screens.4/" \; 2>/dev/null || true
find test-results -name 'hstack-screen*.png' -exec cp {} "$OUT/screens.4/final.png" \; 2>/dev/null || true
CLAUDE_CODE_SESSION_ID="$SESSION" h check --no-color > "$OUT/check.4.txt" || true
h gate --prerun --session "$SESSION" --ndjson > "$OUT/gate.4.ndjson"
hook "{\"session_id\":\"$SESSION\",\"cwd\":\"$SHOP\",\"stop_hook_active\":true,\"last_assistant_message\":$(said verified)}" gate > "$OUT/stop.4.json"
h project > "$OUT/project.4.json"
h stats --all --since 7d --brief > "$OUT/stats.4.txt" || true
h stats --no-color > "$OUT/stats.txt" || true

say "captured in $OUT"
