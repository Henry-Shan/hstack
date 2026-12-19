#!/usr/bin/env bash
#
# Step 2 of the demo video: play the captured turn to hstack's pane and keep
# what it drew.   bash build-pane.sh <work dir>   (after capture.sh)
#
# Writes <work dir>/frames.tsv: a label and the pane's element tree per line.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PLUGIN="$(cd "$HERE/../.." && pwd -P)"
WORK="$(cd "${1:?usage: build-pane.sh <work dir>}" && pwd -P)"
PANE="$WORK/pane"
COLUMNS_OF_PANE="${COLUMNS_OF_PANE:-60}"

rm -rf "$PANE"
mkdir -p "$PANE"
cp -R "$PLUGIN/hooks" "$PLUGIN/types" "$PLUGIN/.claude-plugin" "$PLUGIN/lib" "$PLUGIN/bin" "$PLUGIN/tsconfig.json" "$PANE/"
HOST_FROM="$PANE/hooks/register.test.tsx" DRIVER="$HERE/pane.driver.tsx.in" CAPTURED="$WORK/capture" SHOP="$WORK/shop" \
OUT="$PANE/hooks" COLUMNS_OF_PANE="$COLUMNS_OF_PANE" node "$HERE/build-pane.mjs"
find "$PANE/hooks" \( -name '*.test.ts' -o -name '*.test.tsx' \) ! -name 'demo.test.tsx' -delete

cd "$PANE"
rm -f "$WORK/frames.tsv"
claude plugin test . > "$WORK/pane.log" 2>&1 || { grep -av "^FRAME" "$WORK/pane.log" | tail -20 >&2; exit 1; }
grep -a '^FRAME' "$WORK/pane.log" | cut -f2- > "$WORK/frames.tsv"
echo "· $(wc -l < "$WORK/frames.tsv" | tr -d ' ') pane frames in $WORK/frames.tsv" >&2
