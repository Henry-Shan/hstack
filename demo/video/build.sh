#!/usr/bin/env bash
#
# The demo video, made from scratch:   bash demo/video/build.sh [work dir]
#
#   1. capture.sh      runs the real hstack on a small project, and keeps what it says
#   2. build-pane.sh   plays that to hstack's own pane code, and keeps what it draws
#   3. render-pane.mjs lays the pane out as text
#   4. film.mjs        films the storyboard (film.html) frame by frame
#
# Writes docs/demo.mp4, docs/demo.gif and docs/demo.png. See README.md here for
# what is scripted and what is real.
#
# Needs: node 18+, git, the claude CLI (for `claude plugin test`), ffmpeg, the
# DejaVu Sans Mono font, and Playwright's Chromium (`npx playwright install
# chromium`). The work dir defaults to a new temporary folder.

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
WORK="${1:-$(mktemp -d "${TMPDIR:-/tmp}/hstack-video.XXXXXX")}"
mkdir -p "$WORK"

for tool in node git claude ffmpeg; do
  command -v "$tool" >/dev/null 2>&1 || { echo "build.sh needs $tool on PATH" >&2; exit 1; }
done
[ -d "$HERE/node_modules" ] || (cd "$HERE" && npm install --no-audit --no-fund >/dev/null)

bash "$HERE/capture.sh" "$WORK"
bash "$HERE/build-pane.sh" "$WORK"
node "$HERE/render-pane.mjs" "$WORK"
node "$HERE/film.mjs" "$WORK" "$HERE/../../docs"
