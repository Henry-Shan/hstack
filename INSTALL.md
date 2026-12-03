# Installing hstack

These steps are written for Claude to follow when someone says "install hstack". Run them in order and report what each printed.

## 1. Check what it needs

```bash
node --version    # 18 or newer
git --version
```

If Node is missing or older than 18, stop and say so. Do not install Node unasked.

## 2. Install the plugin

```bash
claude plugin install hstack --marketplace Henry-Shan/hstack
```

If it answers that the repository cannot be read, the repository is private and this machine has no git credential for it: say so and stop. Otherwise ask the person to run `/reload-plugins` in their session (or start a new one) — a running session does not pick up a new plugin by itself.

## 3. Keep it up to date (ask first)

Claude Code updates a plugin by itself only if its marketplace has auto-update on, and for a marketplace that is not Anthropic's own that is off until someone turns it on. Ask the person whether they want new versions of hstack installed automatically. If they do, add `"autoUpdate": true` to hstack's entry under `extraKnownMarketplaces` in `~/.claude/settings.json`, keeping everything else in the file as it is:

```json
"extraKnownMarketplaces": {
  "hstack": {
    "source": { "source": "github", "repo": "Henry-Shan/hstack" },
    "autoUpdate": true
  }
}
```

The same switch is in `/plugin` → Marketplaces → hstack. With it on, a session checks a few minutes after its first message and installs a newer version; it takes effect on the next start, or at once with `/reload-plugins`. Without it, `claude plugin update hstack@hstack` does the same by hand.

## 4. Confirm it works, in the project they care about

```bash
hstack list
```

This prints every check hstack derived for the repository and where each came from. Show it to the person.

- If it lists nothing but `syntax`, the project has no `lint`, `typecheck` or `test` it can find. Say so, and offer to add checks to `.hstack.json`.
- Lines starting `–` are checks that exist but cannot run here, with the reason (usually dependencies not installed).

## 5. Record what is already failing (recommended)

```bash
hstack check --all
```

This runs every check once. It may take a while and may report failures; that is the point. hstack remembers them, so the first turn is not held responsible for what was already red. Report the result; do not start fixing what it finds unless asked.

## 6. Tell them what happens now

Installed, hstack does nothing by itself. Typing `/hstack` in a session switches it on for that session and opens the pane: from then on, when Claude leaves edits behind, the checks for those files run by themselves and a new failure is sent back to be fixed. `/hstack off` switches it off again; `/hstack pause` switches only the gate off, for this checkout. Live context comes on with it — Claude may then edit the conversation it reads, and so may you, in the Context card; `/hstack context off` stops that for the session and `/hstack context` brings it back.

## Optional companions

Only if the person asks for them. Each is someone else's plugin and is installed from its own source:

```bash
claude plugin install superpowers@claude-plugins-official
claude plugin install frontend-design@claude-plugins-official
claude plugin marketplace add pbakaus/impeccable     # then follow its README
```

`gstack` (the `/browse` skill) installs by its own instructions at https://github.com/garrytan/gstack.

## Removing it

```bash
claude plugin uninstall hstack@hstack
```

State hstack kept lives inside each repository's `.git/hstack/` and, for what belongs to a session rather than a repository — which sessions it is on in, backups of files edited in the pane, a mirrored conversation — under `~/.claude/hstack/`. Both can be deleted.
