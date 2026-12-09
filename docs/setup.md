# Setup

Give a machine rex plus herdr-desk, and it keeps its own projects alive
while nobody is watching. [rex.md](rex.md) covers how herdr-desk runs under rex.

## 1. Prerequisites

- `rex`
- `bun`
- `git`
- `gh` (GitHub CLI), authenticated
- at least one coding agent on `PATH` — `claude`, `codex`, `grok`, `opencode`, …

## 2. Install

Install and cutover steps are in [rex.md](rex.md). In short:

```sh
git clone https://github.com/duyet/herdr-desk ~/.local/share/herdr-desk
cd ~/.local/share/herdr-desk
git checkout <latest vX.Y.Z tag>
bun install
bin/desk rex-install
rex config reload
```

Then run the rex action `desk_start` (or `bin/desk start`) and check with
`bin/desk status`.

## 3. Pick the agent, once per machine

The config directory is `~/.config/herdr/plugins/config/herdr-desk` (override
`HERDR_PLUGIN_CONFIG_DIR`). Create `config.json` there:

```json
{
  "agent": {
    "ladder": ["opencode2", "opencode", "claude", "codex"],
    "permission": "yolo"
  },
  "features": { "issues": false }
}
```

The ladder is tried **in order**. If the first rung cannot start — not logged
in, out of credit, rate limited — the desk moves to the next. A rung is either a
bare agent kind or a command, so a wrapper works too:

```json
{ "agent": { "ladder": ["anyr claude --yolo", "claude"] } }
```

`permission: yolo` is what lets a child run unattended. Leave it at the default
and a child that hits a permission prompt stops and waits for you.

`0600` that file. It is per-user, not in any repo, and it is where a
`${TELEGRAM_BOT_TOKEN}` style reference resolves from.

## 4. One config for a tree of projects

Put one file above your repos:

```sh
~/project/
  .herdr-desk.json      ← "group": true
  myrepo/
  otherrepo/
```

```json
{
  "name": "myrepos",
  "group": true,
  "repos": ["*/"],
  "schedule": "0 7 * * *",
  "agent": { "ladder": ["opencode2", "claude"], "permission": "yolo" },
  "maxChildren": 8,
  "tasks": [{ "id": "desk:github-issues", "playbook": "github-issues" }]
}
```

Every repo beneath it inherits that. A member needs no config at all, or one
line:

```json
{ "name": "myrepo", "schedule": "30 6 * * *" }
```

`"group": true` is required. Without it a config in a parent directory is
ignored, so a stray file cannot silently start steering your repos.

Member repos do not have to be open in rex — `repos: ["*/"]` finds them. Runs
still need a rex session with the repo open, because the manager runs as a rex
terminal.

## 5. Open the repos in rex

A repo's jobs run only while a rex session has that repo open.

```sh
rex new myrepo -c ~/project/myrepo
```

## 6. Confirm

```sh
bin/desk scan                                   # repos and jobs found
bun src/cli.ts here                             # this repo's desk card
bun src/cli.ts config explain --repo ~/project/myrepo   # what won, and why
bun src/cli.ts status                            # next and last fire per job
```

`config explain` is the one to read when something is not what you expected. It
prints every layer and which one supplied each value:

```
config for myrepo

  global  config.json
  group   ../../.herdr-desk.json
  repo    .herdr-desk.json

| FIELD       | VALUE                       | FROM  |
| ----------- | --------------------------- | ----- |
| name        | myrepo                      | repo  |
| schedule    | 30 6 * * *                  | repo  |
| agent       | {"permission":"yolo"}       | repo  |
| maxChildren | 8                           | group |
```

## 7. Run it now

Do not wait for 07:00 to find out it works:

```sh
bun src/cli.ts run desk:github-issues --repo ~/project/myrepo
```

Then read the run folder for what actually happened:

```sh
bun src/cli.ts last          # today's changes.md from every repo
```

## The desk card

`desk here` prints one repo's scheduled work on a single screen: which
`.herdr-desk.json` it resolved, every job with its agent, cron and next fire,
whether the daemon is up, and the dashboard URL.

```sh
bun src/cli.ts here                    # the current directory
bun src/cli.ts here --repo ~/work/x    # any directory
```

The card reads the repo from `--repo`, or the current directory.

Managers start as rex terminals labelled `desk:<agentName>`, in their own
worktree under `~/.herdr/worktrees/<repo>/desk-<task-slug>`.

### What the dashboard line does and does not claim

There is no per-repo dashboard route. `src/http.ts` serves `/`,
`/api/dashboard` and `/api/analytics`, and nothing else — a link with the repo
name in it would be a 404.

The card prints the canonical URL and probes the port with a TCP connect. It
says `listening` when something accepted a connection, `nothing listening` plus
the command to start it when nothing did, and `not checked` when the probe was
skipped. A TCP connect proves a listener and nothing more, so the card never
claims more than that.

### Reading it safely

The card only reads. It starts nothing, fires no job, and writes no state, so it
is safe to bind to a key.

## What the defaults are

| Field | Default |
|---|---|
| playbook | `github-issues` |
| job id | `desk:github-issues` |
| schedule | `0 7 * * *` |
| agent | `grok` (see the note below) |
| permission | `default` |
| max children | 5 |
| agent name | `<name>-desk` |
| state | `.herdr-desk/runs/github-issues/<date>/` |

**The default agent is `grok` because that is what 0.1.x used.** It is not a
recommendation — it is what every repo that never set `kind` was already
running, and changing it would switch agents on upgrade without telling anyone.
Set `agent` in your machine config and the question is moot.

## Repo addendum

Per-repo special rules, inline or as a path:

```json
{
  "name": "myrepo",
  "extra": "Children never deploy. Manager deploys from main."
}
```

## Keeping it healthy

```sh
bun src/cli.ts validate      # every discovered config against the schema
bun src/cli.ts history 40    # recent runs
bun src/cli.ts config explain --repo DIR --tasks
```

Schema for editors and agents:
`https://raw.githubusercontent.com/duyet/herdr-desk/main/herdr-desk.schema.json`

Point `$schema` at it in each config file.

## Upgrading

herdr-desk is a git clone on a release tag. `bin/desk update` fetches tags,
checks out the newer tag, rolls back to the previous tag if that fails, and
restarts the daemon:

```sh
bin/desk update --check   # read-only
bin/desk update
```

It refuses unless the checkout is a clean detached tag checkout whose origin is
GitHub.

While `desk update` runs it holds an `updating` lock in the state dir;
`desk start` skips starting the daemon while
that lock is under 10 minutes old.

Config and state live outside the checkout, so an update never loses
`config.json`, `runs.jsonl`, or `fires.json`.

The daemon checks the latest GitHub release at most once a day (the stamp is
`update-check.json` in the state dir) and applies it unless `autoUpdate` in the
machine `config.json` is `false`. It is on by default; when off, the daemon
notifies once per new version and `bin/desk update` applies it. When on, the daemon
waits until no desk run is in flight, verifies the new tree boots and reports
the new version, and rolls back to the old tag if it does not; a failed version is
not retried automatically. It notifies on upgrade and on failure, and `status`
prints the last check. A checkout that is not a clean detached tag checkout is never updated. `docs/design.md` has the details.

## Troubleshooting

**Nothing fires.** `status` shows the next and last fire. If next is `-`, the
cron never matches. If last is `never`, the daemon is not running — check
`bin/desk status`.

**"no open rex session".** No rex session has the repo open. Open one with
`rex new <name> -c <repo>`. The desk deliberately does not open one for you.

**Wrong agent.** `bun src/cli.ts config explain --repo DIR --tasks` prints the
resolved ladder and permission per job.

**A run was skipped.** `bun src/cli.ts history` shows the reason in `detail`.
