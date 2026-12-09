import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $ } from 'bun'
import type { TaskConfig } from './config'
import { recordAnnounced, shouldAnnounce } from './failures'
import type { Agent, Host, HostState, StartAgent } from './host'
import {
  announceable,
  announceBody,
  assertOwnWorktree,
  baseRefArgv,
  baseRefFrom,
  childBranch,
  deskWorktreeBranch,
  isManagerCheckout,
  managerToPrompt,
  preconditionSkip,
  runDirFor,
  runTask,
  startChildAgent,
  writeLatestPointer,
} from './run'

const base: TaskConfig = {
  id: 'desk:github-issues',
  playbook: 'github-issues',
  agentName: 'chm-desk',
  agent: { ladder: ['grok'], permission: 'default' },
  crons: ['0 7 * * *'],
}

describe('announceable', () => {
  test('a precondition skip is never announced', () => {
    // The exact shape that filled the channel: four anyrouter tasks reporting
    // "no open Herdr session" every 30 minutes, forever, because a condition
    // the operator reaches just by closing a Space was treated as news.
    expect(
      announceable(preconditionSkip('no open Herdr session for anyrouter')),
    ).toBe(false)
  })

  test('a failure is always announced', () => {
    expect(announceable({ error: 'boom' })).toBe(true)
  })

  test('a successful run is not announced', () => {
    // The manager's merged report says what happened; `spawned manager` said
    // only that something had.
    expect(announceable({ spawned: true })).toBe(false)
    expect(announceable({ prompted: true })).toBe(false)
  })

  test('a skip can opt back in when it is worth a message', () => {
    expect(announceable(preconditionSkip('manual lock held', false))).toBe(true)
    expect(announceable({ skipped: 'manual lock held' })).toBe(true)
  })

  test('a skip is reported as a skip, not as a failure', () => {
    // `announce` hardcoded level `fail` and the headline `run failed`, so a
    // non-quiet skip would have gone out reading "run failed" — sending a
    // reader hunting for a crash that never happened. The compiler caught the
    // `undefined`; this pins the verdict.
    expect(announceBody(preconditionSkip('manual lock held', false))).toBe(
      '⚪ *skip* manual lock held\n#skip #desk',
    )
    expect(announceBody({ error: 'boom' })).toContain('*fail*')
  })
})

describe('preconditionSkip', () => {
  test('keeps the reason so history stays diagnosable', () => {
    // The notice is withheld, not the record: `history` is the only way to tell
    // "the desk never ran" from "the desk ran and said nothing".
    expect(preconditionSkip('herdr is not running')).toEqual({
      skipped: 'herdr is not running',
      quiet: true,
    })
  })

  test('defaults to quiet but stays overridable', () => {
    expect(preconditionSkip('a').quiet).toBe(true)
    expect(preconditionSkip('a', false).quiet).toBe(false)
  })
})

describe('runDirFor', () => {
  test('joins a relative stateDir inside the repo', () => {
    const repo = '/tmp/herdr-desk-repo'
    expect(
      runDirFor(
        repo,
        { ...base, stateDir: '.herdr-desk/runs/ok' },
        '2026-08-24',
      ),
    ).toBe(join(repo, '.herdr-desk/runs/ok', '2026-08-24'))
  })

  test('throws when stateDir traverses out of the repo', () => {
    expect(() =>
      runDirFor(
        '/tmp/herdr-desk-repo',
        { ...base, stateDir: '../outside' },
        '2026-08-24',
      ),
    ).toThrow(/escapes repo/)
  })
})

describe('writeLatestPointer', () => {
  function stateDir(): string {
    return mkdtempSync(join(tmpdir(), 'herdr-desk-latest-'))
  }

  test('writes taskId/day for a clean state dir', () => {
    const dir = stateDir()
    writeLatestPointer(dir, 'desk:github-issues', '2026-09-27')
    expect(readFileSync(join(dir, 'LATEST'), 'utf8')).toBe(
      'desk:github-issues/2026-09-27\n',
    )
    rmSync(dir, { recursive: true, force: true })
  })

  test('replaces a stale LATEST directory instead of throwing EISDIR', () => {
    // The exact shape that silenced 24 daily fires on chmonitor: a directory
    // left at the pointer path made every later writeFileSync throw, so each
    // run died before the manager was ever prompted.
    const dir = stateDir()
    mkdirSync(join(dir, 'LATEST'), { recursive: true })
    writeLatestPointer(dir, 'desk:github-issues', '2026-09-28')
    expect(statSync(join(dir, 'LATEST')).isFile()).toBe(true)
    expect(readFileSync(join(dir, 'LATEST'), 'utf8')).toBe(
      'desk:github-issues/2026-09-28\n',
    )
    rmSync(dir, { recursive: true, force: true })
  })

  test('is idempotent across repeated fires on the same day', () => {
    const dir = stateDir()
    writeLatestPointer(dir, 'desk:github-issues', '2026-09-27')
    writeLatestPointer(dir, 'desk:github-issues', '2026-09-27')
    expect(readFileSync(join(dir, 'LATEST'), 'utf8')).toBe(
      'desk:github-issues/2026-09-27\n',
    )
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('baseRefFrom', () => {
  test('uses the repo default branch when it is not main', () => {
    // The shape that broke docker-images: every fire died on
    // `fatal: invalid reference: origin/main` because that repo is master.
    expect(baseRefFrom('origin/master\n')).toBe('origin/master')
  })

  test('accepts main and trims the trailing newline git adds', () => {
    expect(baseRefFrom('origin/main\n')).toBe('origin/main')
  })

  test('falls back when origin/HEAD is missing or unusable', () => {
    // A repo with no origin/HEAD (fresh clone, no remote default) must still
    // get a ref rather than an empty --base argument.
    expect(baseRefFrom(null)).toBe('origin/main')
    expect(baseRefFrom(undefined)).toBe('origin/main')
    expect(baseRefFrom('')).toBe('origin/main')
    expect(baseRefFrom('refs/remotes/origin/master')).toBe('origin/main')
    expect(baseRefFrom('HEAD')).toBe('origin/main')
    expect(baseRefFrom('origin/')).toBe('origin/main')
  })

  test('honors an explicit fallback', () => {
    expect(baseRefFrom(null, 'origin/master')).toBe('origin/master')
  })
})

describe('baseRefArgv', () => {
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(['git', ...args], { cwd, stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    return r.stdout.toString().trim()
  }

  /** A clone whose remote default is `master` — the repo shape #18 died on. */
  function masterRepo(): string {
    const root = mkdtempSync(join(tmpdir(), 'herdr-desk-baseref-'))
    const repo = join(root, 'repo')
    git(root, 'init', '--bare', '-b', 'master', join(root, 'origin.git'))
    git(root, 'clone', join(root, 'origin.git'), repo)
    git(repo, 'config', 'user.email', 't@t')
    git(repo, 'config', 'user.name', 't')
    writeFileSync(join(repo, 'a'), '1')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'init')
    git(repo, 'push', 'origin', 'master')
    git(repo, 'remote', 'set-head', 'origin', 'master')
    return root
  }

  test('a master repo comes back as origin/master, so --short never goes', () => {
    // Not the parser — the command that feeds it. The tests above pass whatever
    // git printed, so they stay green if `--short` is dropped from the spawn:
    // git would answer `refs/remotes/origin/master`, the same regex would
    // reject it, and a `master` repo would fall back to an origin/main it does
    // not have. `fatal: invalid reference` again, with nothing in the log.
    const root = masterRepo()
    const proc = Bun.spawnSync(baseRefArgv(join(root, 'repo')), {
      stderr: 'pipe',
    })
    const printed = proc.stdout.toString().trim()
    rmSync(root, { recursive: true, force: true })

    expect(proc.exitCode).toBe(0)
    expect(printed).not.toContain('refs/remotes/')
    expect(baseRefFrom(printed)).toBe('origin/master')
  })
})

describe('deskWorktreeBranch', () => {
  test('slugs the task id into a stable git branch under desk/', () => {
    expect(deskWorktreeBranch(base)).toBe('desk/desk-github-issues')
  })

  test('is the same branch every day, so the manager worktree is reused', () => {
    // A per-day branch (desk/<task>-<day>) forced a new worktree + session on
    // every tick. The manager is long-lived, so its branch must not move.
    expect(deskWorktreeBranch(base)).toBe(deskWorktreeBranch(base))
    expect(deskWorktreeBranch(base)).not.toContain('2026')
  })
})

describe('childBranch', () => {
  test('lives under desk/ beside the manager branch, never inside it', () => {
    expect(childBranch(base, 'Issue #42')).toBe(
      'desk/desk-github-issues--issue-42',
    )
  })

  test('git accepts a child ref while the manager ref exists', () => {
    // `desk/<task>/<item>` is refused once `desk/<task>` is a ref.
    const repo = mkdtempSync(join(tmpdir(), 'desk-child-'))
    try {
      const git = (...args: string[]) =>
        Bun.spawnSync(
          ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
          { cwd: repo },
        ).exitCode
      git('init', '-q')
      git('commit', '-q', '--allow-empty', '-m', 'root')
      expect(git('branch', deskWorktreeBranch(base))).toBe(0)
      expect(git('branch', childBranch(base, 'pr-17'))).toBe(0)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  test('the child checkout is never mistaken for the manager', () => {
    const dir = `/w/${childBranch(base, 'pr-17').replace('/', '-')}`
    expect(isManagerCheckout(dir, base)).toBe(false)
  })

  test('refuses an item with nothing to name a branch after', () => {
    expect(() => childBranch(base, '///')).toThrow()
  })
})

describe('isManagerCheckout', () => {
  const babysit: TaskConfig = { ...base, id: 'local:babysit' }

  test('matches the dashed directory the desk creates', () => {
    // The live shape: branch `desk/local-babysit`, directory
    // `desk-local-babysit`. The old check compared the branch against the path,
    // never matched, and every finished manager then hit `agent_name_taken` on
    // every fire.
    expect(
      isManagerCheckout(
        '/home/duyet/.herdr/worktrees/chmonitor/desk-local-babysit',
        babysit,
      ),
    ).toBe(true)
  })

  test('matches a checkout that keeps the branch spelling', () => {
    expect(
      isManagerCheckout(
        '/home/duyet/.herdr/worktrees/chmonitor/desk/local-babysit',
        babysit,
      ),
    ).toBe(true)
  })

  test('rejects another task’s worktree and an empty path', () => {
    expect(
      isManagerCheckout(
        '/home/duyet/.herdr/worktrees/chmonitor/desk-local-prod',
        babysit,
      ),
    ).toBe(false)
    expect(isManagerCheckout('', babysit)).toBe(false)
  })
})

describe('managerToPrompt', () => {
  const prod: TaskConfig = { ...base, id: 'local:prod', agentName: 'chm-prod' }
  const running: Agent = {
    name: 'chm-prod',
    id: 'block:m',
    workspaceId: 'session:other',
    cwd: '/w/chmonitor/desk-local-prod',
  }

  test('prompts the running manager wherever it runs, never starts a second', () => {
    expect(managerToPrompt([running], prod)).toBe(running)
  })

  test('starts one only when no agent holds the name', () => {
    expect(
      managerToPrompt([{ ...running, name: 'chm-babysit' }], prod),
    ).toBeUndefined()
  })
})

/** A rex that records what the desk asked of it. */
class FakeHost implements Host {
  started: StartAgent[] = []
  prompted: Array<{ agent: Agent; line: string }> = []
  constructor(
    public state0: HostState,
    public up = true,
  ) {}
  async ready() {
    return this.up
      ? ({ ok: true } as const)
      : ({ ok: false, reason: 'rex is not running: no server' } as const)
  }
  async state() {
    return this.state0
  }
  async startAgent(opts: StartAgent): Promise<Agent> {
    this.started.push(opts)
    return { name: opts.name, id: 'block:new', workspaceId: opts.workspaceId }
  }
  async prompt(agent: Agent, line: string) {
    this.prompted.push({ agent, line })
  }
  async closeAgent() {}
}

describe('runTask', () => {
  // Everything a run reads off the host, so a test tick cannot pick up the
  // developer's own desk configs or Telegram token.
  const HOST_ENV = [
    'HERDR_PLUGIN_STATE_DIR',
    'HERDR_PLUGIN_CONFIG_DIR',
    'HERDR_DESK_WORKTREE_ROOT',
    'HERDR_DESK_TELEGRAM_TOKEN',
    'HERDR_DESK_TELEGRAM_CHAT_ID',
  ] as const
  const prevEnv = HOST_ENV.map((k) => [k, process.env[k]] as const)
  const temps: string[] = []

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    temps.push(dir)
    return dir
  }

  const TASK_ID = 'local:babysit'
  const FAULT = 'agent_name_taken: agent name chm-babysit is already used'

  /**
   * A one-task desk on a temp git repo whose origin/HEAD is main, so a manager
   * worktree can really be opened. No Telegram token exists anywhere, so
   * `announce` gets as far as its decision and never reaches the network.
   */
  async function desk(): Promise<string> {
    const repo = tempDir('herdr-desk-repo-')
    process.env.HERDR_PLUGIN_STATE_DIR = tempDir('herdr-desk-run-')
    process.env.HERDR_PLUGIN_CONFIG_DIR = tempDir('herdr-desk-config-')
    process.env.HERDR_DESK_WORKTREE_ROOT = tempDir('herdr-desk-wt-')
    delete process.env.HERDR_DESK_TELEGRAM_TOKEN
    delete process.env.HERDR_DESK_TELEGRAM_CHAT_ID
    writeFileSync(
      join(repo, '.herdr-desk.json'),
      `${JSON.stringify({
        name: 'chmonitor',
        agent: { ladder: ['claude'], permission: 'yolo' },
        tasks: [
          { id: TASK_ID, schedule: '0 7 * * *', agentName: 'chm-babysit' },
        ],
      })}\n`,
    )
    await $`git init -q -b main && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init && git update-ref refs/remotes/origin/main HEAD && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main`
      .cwd(repo)
      .quiet()
    return repo
  }

  const open = (repo: string): HostState['workspaces'] => [
    { id: 'session:home', label: 'home', roots: ['/home/u'] },
    { id: 'session:proj', label: 'chmonitor-work', roots: [repo] },
  ]
  const manager: Agent = {
    name: 'chm-babysit',
    id: 'block:m',
    workspaceId: 'session:elsewhere',
  }

  afterEach(() => {
    for (const [k, v] of prevEnv) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    for (const dir of temps.splice(0))
      rmSync(dir, { recursive: true, force: true })
  })

  test('a running manager is prompted with a file to read, and nothing starts', async () => {
    const repo = await desk()
    const host = new FakeHost({ workspaces: open(repo), agents: [manager] })
    expect((await runTask({ repo, host })).prompted).toBe(true)
    expect(host.started).toEqual([])
    expect(host.prompted).toHaveLength(1)
    expect(host.prompted[0]?.agent).toBe(manager)
    // One line is typed; the prompt itself is in the run dir.
    const file = /^Read (\S+) and follow it\.$/.exec(
      host.prompted[0]?.line ?? '',
    )?.[1]
    expect(file).toContain(join(repo, '.herdr-desk', 'runs', 'local-babysit'))
    expect(readFileSync(file as string, 'utf8')).toContain('chm-babysit')
  })

  test('with no manager running, one starts in its own worktree in the repo session', async () => {
    const repo = await desk()
    const host = new FakeHost({ workspaces: open(repo), agents: [] })
    expect((await runTask({ repo, host })).spawned).toBe(true)
    expect(host.prompted).toEqual([])
    expect(host.started).toHaveLength(1)
    const start = host.started[0] as StartAgent
    expect(start.workspaceId).toBe('session:proj')
    expect(start.name).toBe('chm-babysit')
    expect(start.cwd).toBe(
      join(
        process.env.HERDR_DESK_WORKTREE_ROOT as string,
        repo.split('/').pop() as string,
        'desk-local-babysit',
      ),
    )
    // The checkout is real, on the manager's stable branch.
    const branch = await $`git branch --show-current`.cwd(start.cwd).text()
    expect(branch.trim()).toBe('desk/local-babysit')
    // The first prompt rides on the launch.
    expect(start.argv[0]).toBe('claude')
    expect(start.argv.at(-1)).toMatch(/^Read \S+ and follow it\.$/)
  })

  test('the next fire reuses that worktree instead of stacking another', async () => {
    const repo = await desk()
    const first = new FakeHost({ workspaces: open(repo), agents: [] })
    await runTask({ repo, host: first })
    const again = new FakeHost({ workspaces: open(repo), agents: [] })
    await runTask({ repo, host: again })
    expect(again.started[0]?.cwd).toBe(first.started[0]?.cwd)
  })

  test('a repo no rex session has open is skipped, and nothing starts', async () => {
    const repo = await desk()
    const host = new FakeHost({
      workspaces: [{ id: 'session:home', label: 'home', roots: ['/home/u'] }],
      agents: [],
    })
    const result = await runTask({ repo, host })
    expect(result.skipped).toContain('no open rex session')
    expect(host.started).toEqual([])
    expect(host.prompted).toEqual([])
  })

  test('a run that reached its manager forgets the faults it had', async () => {
    // The dedupe must not outlive the fault it was written for. Without this
    // clear, a job that failed, recovered, and failed again the same way is
    // treated as repeating a fault that is already fixed, and the second
    // outage is silent.
    const repo = await desk()
    recordAnnounced(repo, TASK_ID, FAULT)
    expect(shouldAnnounce(repo, TASK_ID, FAULT)).toBe(false)

    const host = new FakeHost({ workspaces: open(repo), agents: [manager] })
    expect((await runTask({ repo, host })).prompted).toBe(true)
    expect(shouldAnnounce(repo, TASK_ID, FAULT)).toBe(true)
  })

  test('a job that never started keeps its faults held back', async () => {
    // rex being down is not recovery. Clearing on anything short of reaching
    // the manager would hand every standing fault on the machine back its first
    // notice on every tick.
    const repo = await desk()
    recordAnnounced(repo, TASK_ID, FAULT)

    const host = new FakeHost({ workspaces: open(repo), agents: [] }, false)
    expect((await runTask({ repo, host })).skipped).toContain(
      'rex is not running',
    )
    expect(shouldAnnounce(repo, TASK_ID, FAULT)).toBe(false)
    expect(host.started).toEqual([])
  })

  const lockOf = (repo: string) =>
    join(repo, '.herdr-desk', 'runs', 'local-babysit', 'spawn.lock')

  test('a second fire while one holds the claim does not prompt again', async () => {
    const repo = await desk()
    mkdirSync(join(repo, '.herdr-desk', 'runs', 'local-babysit'), {
      recursive: true,
    })
    writeFileSync(
      lockOf(repo),
      JSON.stringify({ pid: process.pid, at: Date.now() }),
    )
    const host = new FakeHost({ workspaces: open(repo), agents: [manager] })
    const result = await runTask({ repo, host })
    expect(result.prompted).toBeUndefined()
    expect(result.skipped).toContain('already prompting or spawning')
    expect(host.prompted).toEqual([])
    // The holder's lock is not ours to remove.
    expect(readFileSync(lockOf(repo), 'utf8')).toContain(`${process.pid}`)
  })

  test('a finished fire releases its claim so the next one can run', async () => {
    const repo = await desk()
    const host = new FakeHost({ workspaces: open(repo), agents: [manager] })
    expect((await runTask({ repo, host })).prompted).toBe(true)
    expect(() => statSync(lockOf(repo))).toThrow()
    expect((await runTask({ repo, host })).prompted).toBe(true)
  })
})

describe('startChildAgent', () => {
  const temps: string[] = []
  afterEach(() => {
    for (const dir of temps.splice(0))
      rmSync(dir, { recursive: true, force: true })
  })
  function repoWithDesk(): string {
    const repo = mkdtempSync(join(tmpdir(), 'herdr-desk-child-'))
    temps.push(repo)
    writeFileSync(
      join(repo, '.herdr-desk.json'),
      JSON.stringify({ name: 'chmonitor', agent: { ladder: ['codex'] } }),
    )
    return repo
  }
  const task: TaskConfig = {
    ...base,
    agent: { ladder: ['codex'], permission: 'yolo' },
  }

  test('a child already on the item is re-prompted, not started twice', async () => {
    const repo = repoWithDesk()
    const child: Agent = { name: 'hd-pr-7', id: 'b1', workspaceId: 's' }
    const host = new FakeHost({ workspaces: [], agents: [child] })
    const how = await startChildAgent({
      repo,
      task,
      name: 'hd-pr-7',
      cwd: '/wt/pr-7',
      promptPath: '/runs/pr-7.md',
      host,
    })
    expect(how).toBe('prompted')
    expect(host.started).toEqual([])
    expect(host.prompted[0]?.line).toBe('Read /runs/pr-7.md and follow it.')
  })

  test("a new child starts with the job's agent, in the repo's session and its worktree", async () => {
    const repo = repoWithDesk()
    const host = new FakeHost({
      workspaces: [{ id: 'session:proj', label: 'x', roots: [repo] }],
      agents: [],
    })
    await startChildAgent({
      repo,
      task,
      name: 'hd-pr-7',
      cwd: '/wt/pr-7',
      promptPath: '/runs/pr-7.md',
      host,
    })
    const start = host.started[0] as StartAgent
    expect(start.workspaceId).toBe('session:proj')
    expect(start.cwd).toBe('/wt/pr-7')
    expect(start.argv[0]).toBe('codex')
    expect(start.argv.at(-1)).toBe('Read /runs/pr-7.md and follow it.')
  })
})

describe('assertOwnWorktree', () => {
  const t = (id: string) => ({ id }) as TaskConfig
  test('two tasks whose ids slug alike cannot share a manager checkout', () => {
    const a = t('local:babysit')
    expect(() => assertOwnWorktree([a, t('local-babysit')], a)).toThrow(
      /local-babysit/,
    )
  })
  test('distinct slugs pass', () => {
    const a = t('local:babysit')
    expect(() => assertOwnWorktree([a, t('local:prod')], a)).not.toThrow()
  })
})
