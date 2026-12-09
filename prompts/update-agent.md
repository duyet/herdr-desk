# Paste to a coding agent: update herdr-desk

Bring an installed herdr-desk up to date, and check whether it still matches
its config.

herdr-desk is a git clone on a release tag, usually in
`~/.local/share/herdr-desk`. Updating means checking out a newer tag. Use the
desk's own commands, which do the steps below for you:
`bin/desk update --check` (read-only), then `bin/desk update`. The daemon also does
this once a day unless the machine `config.json` sets `"autoUpdate": false`.

## 1. Establish what is installed

```sh
cd <desk checkout>
git status --short
git describe --tags --exact-match
git remote get-url origin
bin/desk version
```

`bin/desk update` refuses unless the checkout is a clean, detached tag checkout
and `origin` is on GitHub. If it is anything else, stop. A branch checkout or a
dirty tree is the user's own work. It is not ours to rewrite. Say so and ask.

## 2. Check for a newer version

```sh
bin/desk update --check
```

- Nothing newer → already current. Report the version and stop.
- Newer → show what changed before doing anything.
- If the user pinned a tag on purpose, **do not move them off it silently.**
  Report that a newer version exists and let them decide.

## 3. Upgrade

```sh
bin/desk update
```

This runs `git fetch --tags origin`, then `git checkout --detach <tag>`. If that
fails it rolls back to the previous tag. Then it restarts the daemon. Check:

```sh
bin/desk status
```

Do not run `git pull` or `git checkout` by hand unless `bin/desk update` is
broken. If you must, stop the daemon first (`bin/desk stop`), check out the
tag, run `bun install`, then `bin/desk start`.

## 4. Config and state survive

Say this explicitly, because it is the usual worry:

- config lives in `~/.config/herdr/plugins/config/herdr-desk` (or `$HERDR_PLUGIN_CONFIG_DIR`)
- state lives in `~/.local/state/herdr/plugins/herdr-desk/`
  (or `$HERDR_PLUGIN_STATE_DIR`)

Neither is inside the checkout, so an update replaces the checkout and nothing
else. `runs.jsonl`, `fires.json`, `known-repos.json` and `config.json` are
untouched.

## 5. Migrate the config, if the release needs it

The only rename so far is `kind` → `agent`, and it is backward compatible:
`kind` is still read. So a 0.1.x config needs no change.

To move it forward deliberately:

```sh
bun src/cli.ts config explain --repo <repo>    # what resolves today
```

Then, only if the user wants it, rewrite `kind` as `agent` in their config.
`desk migrate` is not implemented yet — do not invent the command. Edit the
file directly, and keep the change to that one field.

Rules for touching their config:

- One field at a time, then re-run `config explain` to confirm.
- Never put a secret in a repo config. `notify` targets reference credentials as
  `${VAR}`; the real value belongs in the machine config, `0600`.
- If `config explain` shows a value coming from an unexpected layer, report it.
  Do not paper over a layering bug by pinning the field locally.

## 6. Check the machine still works

```sh
bin/desk validate
bin/desk status
bun src/cli.ts config explain --repo <repo> --tasks
```

- `validate` must report 0 errors.
- `status` must show a `next` fire for every job. A `-` means the cron can never
  match, which is a config bug worth fixing now.
- If an agent rung is not installed, the desk skips it and escalates. Check
  that the agent command is on `PATH` and offer to install what they actually use.

## 7. Report

- Old version → new version, or "already current"
- Whether the upgrade replaced a managed checkout
- Any config field you changed, one line each
- Anything that validated but looks wrong

Do not add features while upgrading. If you notice something unrelated that
needs fixing, say so and let the user decide.
