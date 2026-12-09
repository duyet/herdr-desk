# Running herdr-desk under rex

herdr-desk used to be a herdr plugin. It now runs as a rex plugin. The jobs,
`.herdr-desk.json`, the schedules, the state and the managers all stay the
same. Only the host changes: rex sessions hold the repos, and every manager is
a rex terminal labelled `desk:<agent name>`.

What carries over unchanged:

- **State** stays in `~/.local/state/herdr/plugins/herdr-desk`: the fire
  ledger, run history, watch state and known repos. Today's slots already
  fired under herdr do not fire again.
- **Config** stays in `~/.config/herdr/plugins/config/herdr-desk`
  (`config.json`, `notify.json`). Set `HERDR_PLUGIN_STATE_DIR` or
  `HERDR_PLUGIN_CONFIG_DIR` to move either one.
- **Manager worktrees** stay in `~/.herdr/worktrees/<repo>/desk-<job>` on
  branch `desk/<job>`. The desk now opens them with `git worktree` itself and
  reuses the ones that exist. Set `HERDR_DESK_WORKTREE_ROOT` to move them.

What changed:

- A repo's jobs run only while some rex session has the repo open. A session
  counts when one of its terminals has a working directory inside the repo.
  `rex new <name> -c <repo>` opens one.
- Agents the desk starts: `claude`, `codex` and `opencode`. A ladder with
  no such rung fails `validate`, and the built-in default is now `claude`
  (it was grok).
- Self-update is a git checkout of the newest release tag, then a restart. It
  needs a clean checkout on a tag with a GitHub `origin`.
- The herdr-only parts are gone: the workspace badge, orphan workspace
  reclaim and the `workspace.focused` hook.

## Install

Use the first release tag that contains the rex build. Older tags are herdr
plugins and have no `rex-install`. Self-update keeps the checkout on the
newest tag from then on.

```sh
git clone https://github.com/duyet/herdr-desk ~/.local/share/herdr-desk
cd ~/.local/share/herdr-desk
git checkout "$(git describe --tags --abbrev=0 origin/main)"   # vX.Y.Z
bun install
bin/desk rex-install      # adds a marked block to init.lua, then rex config check
rex config reload
```

`rex-install` writes to `$REX_CONFIG`, or else `~/.config/rex/init.lua`
(`$XDG_CONFIG_HOME/rex/init.lua` when that is set). It only touches the lines
between `-- BEGIN herdr-desk` and `-- END herdr-desk`, so running it again
changes nothing. It loads `rex/desk.lua`, which adds five actions:

| Action        | Does                                                        |
| ------------- | ----------------------------------------------------------- |
| `desk_start`  | Starts the daemon in a rex session `desk`, unless one runs |
| `desk_stop`   | Stops the daemon                                            |
| `desk_status` | Opens a window with `bin/desk status`                       |
| `desk_hub`    | Opens a window with `bin/desk hub`                          |
| `desk_agenda` | Opens a window with `bin/desk agenda`                       |

Every action runs `bin/desk`, so `bin/desk start` from a shell is the same
as `desk_start`. A second start is a no-op: the daemon's pid file guards it.

## Cutover runbook

Do these in order. The herdr build and the rex build share the same state
directory and pid file, so only one of them may run at a time.

1. **Fix repo configs that name herdr commands.** Managers follow the
   `extra` text in each `.herdr-desk.json`. Find the ones that still say
   `herdr ...`:

   ```sh
   rg -n 'herdr (pane|agent|worktree|workspace)' ~/project/*/.herdr-desk.json \
     ~/project/*/*/.herdr-desk.json
   ```

   The anyrouter desk tells managers to use `herdr pane run`. Change those
   lines to plain shell commands or `bin/desk` commands (`child`, `tell`,
   `agents`, `close`) before the first rex fire.

2. **Stop the herdr copy and keep it stopped.** Stopping alone is not enough:
   herdr starts the desk again on startup and on `workspace.focused`.

   ```sh
   herdr plugin action invoke herdr-desk.stop
   herdr plugin disable herdr-desk
   cat ~/.local/state/herdr/plugins/herdr-desk/daemon.pid 2>/dev/null \
     && ps -p "$(cat ~/.local/state/herdr/plugins/herdr-desk/daemon.pid)"
   ```

   The last line should print no process. Close any manager that still runs
   in a herdr pane. The rex build cannot see herdr agents, so it would start a
   second manager in the same worktree.

3. **Choose which repos run.** List the sessions and the repos they open:

   ```sh
   bin/desk scan
   ```

   Every repo with a `.herdr-desk.json` that a rex session opens will fire.
   That can be more than under herdr. On 2026-12-09 rex had Shott, chmonitor
   and monorepo open, which herdr did not. Pause what should stay quiet
   (`bin/desk pause --all --repo <dir>`), or close that session.

4. **Install and start under rex.** Follow [Install](#install), then run the
   `desk_start` action (or `bin/desk start`). `rex ls` now lists a `desk`
   session whose one window runs `bin/desk daemon`.

5. **Verify a tick.**

   ```sh
   bin/desk check        # rex: server running, daemon: running
   tail -n 20 ~/.local/state/herdr/plugins/herdr-desk/daemon.log
   bin/desk agenda       # the next slot
   ```

   After the next slot fires, `bin/desk agents` lists its manager, and
   `daemon.log` shows the run. The run dir under `<repo>/.herdr-desk/runs`
   gets a `prompt-HHMMSS.md` and a `spawn.json`.

## Rollback

```sh
bin/desk stop                       # or the desk_stop action
rex kill desk                       # if the desk session is still open
herdr plugin enable herdr-desk
herdr plugin action invoke herdr-desk.start
```

State and config are shared, so nothing has to be copied back. Delete the
`-- BEGIN herdr-desk` ... `-- END herdr-desk` block from init.lua and run
`rex config reload` to remove the actions. Managers started under rex keep
running in their rex terminals until you close them (`bin/desk close
<name>`); herdr cannot see them, so close them before herdr's next fire.
