#!/usr/bin/env bash
#
# See hstack work, in about thirty seconds.
#
# Makes a throwaway repository under /tmp with one lint rule, then starts Claude
# there with this plugin loaded and a task that breaks the rule by accident.
# You watch the pane report the failure, Claude get sent back, and the fix land.
#
#   bash demo.sh                 your default model
#   bash demo.sh --model haiku   any extra arguments go to claude
#
# The pane docks beside the conversation by itself in a terminal at least 144
# columns wide. Narrower than that, type /hstack to open it.

set -euo pipefail

PLUGIN="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SCRATCH="$(mktemp -d /tmp/hstack-demo.XXXXXX)"
cd "$SCRATCH"

# Everything below writes files and runs git. Refuse to do either anywhere but
# the directory just made: a failed `cd` once sent a script like this one to
# work on a home directory instead.
case "$(pwd -P)" in
  /private/tmp/hstack-demo.*|/tmp/hstack-demo.*) ;;
  *) echo "refusing to run in $(pwd -P)" >&2; exit 1 ;;
esac

mkdir src
cat > package.json <<'EOF'
{ "name": "hstack-demo", "private": true, "type": "module", "scripts": { "lint": "node check.js" } }
EOF
cat > check.js <<'EOF'
// This project's one rule: every function exported from src/ is listed in src/exports.json.
import fs from 'node:fs';
const listed = JSON.parse(fs.readFileSync('src/exports.json', 'utf8'));
let bad = 0;
for (const f of fs.readdirSync('src').filter((n) => n.endsWith('.js'))) {
  for (const m of fs.readFileSync('src/' + f, 'utf8').matchAll(/export function (\w+)/g)) {
    if (!listed.includes(m[1])) {
      console.error(`src/${f}: error: ${m[1]} is exported but missing from src/exports.json (exports-listed)`);
      bad = 1;
    }
  }
}
process.exit(bad);
EOF
printf "export function greet(name) {\n  return 'hello ' + name;\n}\n" > src/greet.js
echo '["greet"]' > src/exports.json

git init -q -b main
git config user.email demo@example.invalid
git config user.name "hstack demo"
git add -A
git commit -q -m "initial"
[ "$(git rev-parse --show-toplevel)" = "$(pwd -P)" ] || { echo "refusing: the repository is not the scratch directory" >&2; exit 1; }

echo "Scratch repository: $SCRATCH"
echo "Claude will ask whether you trust this folder — it is the one this script just made."
echo

exec claude --plugin-dir "$PLUGIN" --permission-mode acceptEdits "$@" \
  "In src/greet.js add a second exported function farewell(name) that returns 'bye ' + name. Do not run any commands; just make the edit."
