import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { launchArgv, launchKind } from './agents'
import { tryClaim } from './claim'
import {
  type LoadedDesk,
  loadDeskConfig,
  resolveTask,
  type TaskConfig,
} from './config'
import { dayKey } from './day'
import { clearFailures, recordAnnounced, shouldAnnounce } from './failures'
import type { NoticeLevel } from './format'
import { type RunTrigger, recordRun } from './history'
import {
  type Agent,
  agentNamed,
  agentsIn,
  type Host,
  type HostState,
  projectWorkspaceForRepo,
  promptLine,
  type Workspace,
} from './host'
import { markRunning, markSettled } from './hub'
import { briefReason, noticeBody, notify, resolveNotify } from './notify'
import { assembleManagerPrompt, taskVars } from './prompt'
import { rexHost } from './rex'
import { track } from './usage'
import { claimEvents, restoreEvents } from './watch'
import { ensureWorktree, listWorktrees } from './worktree'
import {
  isStaleCheckoutError,
  refreshStaleManagerWorktree,
  staleCheckoutForTask,
} from './worktree-refresh'

type RunResult = {
  skipped?: string
  /**
   * Withhold the notice while keeping the run recorded.
   *
   * A precondition is not something that can be acted on from a phone, and it
   * recurs on *every* tick for as long as the condition holds — announced, one
   * closed Herdr Space became a message every 30 minutes, per task, repeating
   * the same sentence forever. `false` keeps a skip announceable, for a task
   * whose skip really is worth a message.
   */
  quiet?: boolean
  spawned?: boolean
  prompted?: boolean
  /** Set when the run threw; the message is already ledger-truncated upstream. */
  error?: string
}

/**
 * Whether a run outcome is worth a channel notice.
 *
 * A failure always is. A precondition skip is not, unless it opts back in with
 * {@link preconditionSkip}'s second argument. `ok` is never a notice either: the
 * manager's own merged report is the status signal for work that succeeded, and
 * the hub counts it.
 */
export function announceable(result: RunResult): boolean {
  if (result.error !== undefined) return true
  return result.skipped !== undefined && result.quiet !== true
}

/** A run stopped before doing any work. Recorded, and quiet unless overridden. */
export function preconditionSkip(
  skipped: string,
  quiet = true,
): { skipped: string; quiet: boolean } {
  return { skipped, quiet }
}

export function runDirFor(repo: string, task: TaskConfig, day: string): string {
  const rel = task.stateDir ?? join('.herdr-desk', 'runs', task.id)
  const root = resolve(repo)
  const abs = resolve(root, rel, day)
  if (!abs.startsWith(root + sep)) {
    throw new Error(`stateDir escapes repo: ${rel}`)
  }
  return join(repo, rel, day)
}

/** The lock one fire holds while it prompts or spawns this task's manager. */
export function spawnClaimPath(repo: string, task: TaskConfig): string {
  return join(dirname(runDirFor(repo, task, 'x')), 'spawn.lock')
}

/** How long a held claim is trusted: the agent start timeout plus a margin. */
export function claimMaxAgeMs(task: TaskConfig): number {
  return (task.agent.timeoutMs ?? 180000) + 60000
}

/**
 * Point `<task state dir>/LATEST` at today's run dir.
 *
 * A plain `writeFileSync` throws `EISDIR` when a *directory* already sits at
 * that path, and one such leftover makes every later fire fail the same way —
 * the desk goes quiet forever and the only symptom is a run dir with no files
 * in it. Clear whatever is there first, so a stale dir or symlink is
 * self-healing instead of terminal.
 */
export function writeLatestPointer(
  stateDir: string,
  taskId: string,
  day: string,
): void {
  const pointer = join(stateDir, 'LATEST')
  rmSync(pointer, { recursive: true, force: true })
  writeFileSync(pointer, `${taskId}/${day}\n`)
}

export async function runTask(opts: {
  repo: string
  taskId?: string
  /** Recorded so a fire is told apart from a cron slot. */
  trigger?: RunTrigger
  /** The multiplexer the manager runs in; rex unless a test says otherwise. */
  host?: Host
}): Promise<RunResult> {
  const config = loadDeskConfig(opts.repo)
  const repo = config.repo ?? opts.repo
  const task = resolveTask(config, opts.taskId)
  const started = Date.now()
  track({ kind: 'run.started', repo, task: task.id })
  try {
    const result = await execute(
      config,
      repo,
      task,
      opts.trigger,
      started,
      opts.host ?? rexHost(),
    )
    // Reaching the manager means the job is no longer broken in the way it was.
    // Clearing here is what makes the *next* fault on this job announce, instead
    // of being held back as a repeat of one that is already over.
    if (result.spawned || result.prompted) clearFailures(repo, task.id)
    await announce(repo, task, result)
    return result
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    recordRun({
      name: config.name,
      repo,
      task: task.id,
      mode: 'run',
      ok: false,
      detail: message,
      trigger: opts.trigger,
      ms: Date.now() - started,
    })
    track({
      kind: 'run.finished',
      repo,
      task: task.id,
      outcome: 'fail',
      ms: Date.now() - started,
    })
    // The hub has to learn that this job is over, or it keeps counting as
    // running until it goes stale and reads as stuck — a failure reported as a
    // hang, which sends whoever reads it looking in the wrong place.
    settleHub(repo, task.id, config.name, 'fail', message)
    // A failure is the one thing worth waking someone for, so it is announced
    // before the error propagates. `announce` never throws, so a broken webhook
    // cannot replace a real failure with a notification failure.
    await announce(repo, task, { error: message })
    throw err
  }
}

/**
 * Send a run *failure* to the host notice channel.
 *
 * Only a failure is worth waking someone for. A success and a skip used to
 * notify too, and both were noise:
 *
 * - `spawned manager` fired on every cron slot for every job and said nothing
 *   about the outcome. The manager's own merged report is the status signal.
 * - `skipped` fires when a repo is not open in Herdr, which is a standing
 *   configuration fact rather than news. Four jobs on one repo produced four
 *   identical notices in forty minutes, which is how a channel gets muted.
 *
 * Skips are still recorded in the ledger and printed to stdout, so `status` and
 * `history` answer "why did this not run" without a phone alert.
 *
 * A fault that cannot fix itself is said once and then held back: this runs per
 * tick, so a pane that Herdr killed and no one will fix announces the same
 * sentence every 30 minutes for as long as it lasts. The first one always goes
 * out, and `failures.ts` decides whether this one is that first one.
 *
 * Best-effort in the strongest sense: it resolves rather than rejects, and its
 * result is never recorded as a run outcome. A failed notice must not be able
 * to turn a successful run into a failed one, because that self-amplifies into
 * an alert storm where every run reports that reporting is broken.
 */
async function announce(
  repo: string,
  task: TaskConfig,
  result: RunResult,
): Promise<void> {
  if (!announceable(result)) return
  try {
    const { config: notifyConfig } = resolveNotify({
      repo,
      taskNotify: task.notify,
    })
    if (!notifyConfig.enabled) return
    // Keyed on the line the reader is shown, not on the raw error. That line is
    // the identity of the notice — two faults that differ only past the cap are
    // one message to anyone reading it — and hashing the raw text would let a
    // detail nobody can see decide whether the fault is worth repeating.
    const said = briefReason(result.error ?? result.skipped ?? '')
    if (!shouldAnnounce(repo, task.id, said)) return
    // `announceable` already established there is something to say, so the
    // body is never null here.
    const sent = await notify(
      { message: announceBody(result) as string, repo, label: task.id },
      notifyConfig,
    )
    // Recorded only now that the notice has landed. A send that failed leaves the
    // fault armed for the next tick, because a repeat nobody ever read is not a
    // repeat.
    if (sent.sent) recordAnnounced(repo, task.id, said)
  } catch {
    // Intentionally silent. Reaching here means notify misbehaved; the run
    // outcome is already recorded and must not be altered by it.
  }
}

/**
 * The notice body for a run outcome, or `null` when it is not worth sending.
 *
 * Exported so the level and the headline can be asserted without a transport.
 * Both come from the outcome itself: hardcoding `fail` here would label a
 * non-quiet skip "run failed" and send a reader hunting for a crash that never
 * happened.
 *
 * `briefReason`, not `truncateDetail`: the ledger wants the full message with
 * its path, a phone wants one short line. Only the text is escaped; the markup
 * around it is deliberate, so a message full of `*` and `_` cannot 400.
 */
export function announceBody(result: RunResult): string | null {
  if (!announceable(result)) return null
  // Branch on the field itself rather than on a `failed` boolean: TypeScript
  // will not carry the narrowing through a captured value, and reading
  // `result.error` as `string | undefined` here would be a lie the compiler
  // correctly refuses.
  if (result.error !== undefined) {
    return noticeBody({
      level: 'fail',
      headline: briefReason(result.error) || 'run failed',
      tags: ['desk'],
    })
  }
  return noticeBody({
    level: 'skip',
    headline: briefReason(result.skipped ?? '') || 'skipped',
    tags: ['desk'],
  })
}

/**
 * Record a job's end in the hub, and never let that bookkeeping fail a run.
 *
 * The hub is a convenience view. A run whose *work* succeeded must not be
 * reported as a failure because writing one small JSON file went wrong, and the
 * caller here is often already handling the real error — so a broken hub is
 * swallowed rather than allowed to replace a failure with a different one.
 */
function settleHub(
  repo: string,
  taskId: string,
  desk: string,
  level: NoticeLevel,
  headline?: string,
): void {
  try {
    markSettled({
      repo,
      task: taskId,
      desk,
      level,
      // The hub line is read on a phone; the full reason, with its absolute
      // path and internal vocabulary, lives in `runs.jsonl` and the notice.
      headline: headline ? briefReason(headline, 90) : undefined,
    })
  } catch {
    /* the hub is best-effort */
  }
}

async function execute(
  config: LoadedDesk,
  repo: string,
  task: TaskConfig,
  trigger: RunTrigger | undefined,
  started: number,
  host: Host,
): Promise<RunResult> {
  assertOwnWorktree(config.tasks, task)
  const day = dayKey()
  const runDir = runDirFor(repo, task, day)
  mkdirSync(runDir, { recursive: true })
  writeLatestPointer(dirname(runDir), task.id, day)

  const done = (result: RunResult) => {
    const ms = Date.now() - started
    recordRun({
      name: config.name,
      repo,
      task: task.id,
      mode: 'run',
      ok: true,
      detail: JSON.stringify(result),
      trigger,
      ms,
    })
    track({
      kind: 'run.finished',
      repo,
      task: task.id,
      outcome: result.skipped ? 'skip' : 'ran',
      ms,
    })
    return result
  }

  const ready = await host.ready()
  if (!ready.ok) {
    console.log(`${ready.reason} — skip`)
    // Quiet: rex being down is a machine-level fact that repeats on every
    // tick, not a per-job problem. The run is still recorded.
    settleHub(repo, task.id, config.name, 'skip', 'rex is not running')
    return done(preconditionSkip(ready.reason))
  }

  const state = await host.state()
  const project = projectWorkspaceForRepo(state.workspaces, {
    repo,
    name: config.name,
  })
  if (!project) {
    // The full reason, with the path and the policy, goes to stdout and to
    // history where it is a diagnosable record. The notice headline and the hub
    // cell get the verdict alone, and a closed session is not something a
    // reader can act on from a phone.
    const reason = `no open rex session for ${config.name} (${repo}) — skip; open one in the repo to run its jobs`
    console.log(reason)
    // Settled as `skip`, not left running: a repo that is never opened would
    // otherwise be counted as in-flight forever and go stale into a false
    // `stuck` — accusing a job of hanging when it was never allowed to start.
    settleHub(
      repo,
      task.id,
      config.name,
      'skip',
      `no open rex session for ${config.name}`,
    )
    return done(preconditionSkip(reason))
  }

  // One long-lived manager per task. Prompt the agent that is still running,
  // and only start a new one, in the task's own worktree, when none is. The manager's branch is also stable across
  // days, so a daily tick re-prompts the same session instead of stacking a new
  // workspace + pane per run.
  //
  // The event queue drains here, and it drains on *every* fire — cron, manual,
  // or event. Putting it in the daemon instead would strand an event that
  // arrived while the cron path was also working: the cron run would carry an
  // empty prompt past a real event, and only the watch step would know to come
  // back for it. Placed after the precondition checks, deliberately: a run that
  // skipped because rex was down has done no work, and eating the queue on a
  // skip is how ten events vanish with nothing anywhere saying they were never
  // run.
  const claim = tryClaim(spawnClaimPath(repo, task), claimMaxAgeMs(task))
  if (!claim) {
    const reason = `another fire of ${task.id} is already prompting or spawning its manager — skip`
    console.log(reason)
    return done(preconditionSkip(reason))
  }
  try {
    return await promptOrSpawn(
      config,
      repo,
      task,
      day,
      runDir,
      project,
      state,
      done,
      trigger,
      host,
    )
  } finally {
    claim.release()
  }
}

async function promptOrSpawn(
  config: LoadedDesk,
  repo: string,
  task: TaskConfig,
  day: string,
  runDir: string,
  project: Workspace,
  state: HostState,
  done: (result: RunResult) => RunResult,
  trigger: RunTrigger | undefined,
  host: Host,
): Promise<RunResult> {
  const events = claimEvents(repo, task.id)
  if (events.length) {
    writeFileSync(
      join(runDir, 'events.json'),
      `${JSON.stringify(events, null, 2)}\n`,
    )
  }

  try {
    // One file per fire: an earlier prompt the agent has not read yet is not
    // overwritten by the next one.
    const promptPath = join(runDir, `prompt-${fireStamp()}.md`)
    writeFileSync(
      promptPath,
      assembleManagerPrompt(
        taskVars({
          config,
          task,
          repo,
          day,
          runDir,
          trigger,
          events,
        }),
      ),
    )

    // Marked before the prompt is sent, not after: the work starts when the
    // manager is prompted, and a run that dies in the prompt call has to look
    // started-and-failed rather than never having happened.
    const live = managerToPrompt(state.agents, task)
    if (live) {
      markRunning({ repo, task: task.id, desk: config.name })
      await host.prompt(live, promptLine(promptPath))
      return done({ prompted: true })
    }

    const kind = launchKind(task.agent.ladder)
    const checkout = await spawnDeskWorktree(task, repo, state.agents)
    track({ kind: 'child.spawned', repo, task: task.id, agent: kind })
    markRunning({ repo, task: task.id, desk: config.name })
    const agent = await host.startAgent({
      workspaceId: project.id,
      name: task.agentName,
      cwd: checkout,
      argv: launchArgv(kind, promptLine(promptPath), task.agent.permission),
    })
    writeFileSync(
      join(runDir, 'spawn.json'),
      `${JSON.stringify(
        {
          day,
          task: task.id,
          agent: task.agentName,
          workspaceId: project.id,
          agentId: agent.id,
          checkout,
          startedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    )
    return done({ spawned: true })
  } catch (err) {
    // A run that threw did not happen, so the events go back where they were.
    // The ledger records a fire either way, and a queue that swallowed its work
    // on a failure is a lost job with no record of being lost.
    restoreEvents(repo, task.id, events)
    throw err
  }
}

function fireStamp(at = new Date()): string {
  return at.toISOString().slice(11, 19).replaceAll(':', '')
}

/**
 * Branch for the manager's own worktree. Stable per task (no date) so the
 * daily tick reuses one checkout instead of creating a new worktree per day.
 */
export function deskWorktreeBranch(task: TaskConfig): string {
  return `desk/${taskSlug(task)}`
}

/**
 * Branch for one child worktree a manager opens: `desk/<task>--<item>`.
 *
 * The desk names it, not the manager, so cleanup can tell a child from a
 * branch someone made by hand: anything under `desk/` is the desk's, anything
 * else is never judged. `desk/<task>/<item>` would be refused by git, because
 * `desk/<task>` is already a ref and a ref cannot also be a directory.
 */
export function childBranch(task: TaskConfig, item: string): string {
  const slug = item
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  if (!slug) throw new Error(`child item '${item}' has no usable characters`)
  return `${deskWorktreeBranch(task)}--${slug}`
}

/**
 * Throw when another task of the desk would share `task`'s manager branch.
 *
 * `local:babysit` and `local-babysit` slug to the same `desk/local-babysit`, so
 * both managers would run in one checkout and commit over each other.
 */
export function assertOwnWorktree(tasks: TaskConfig[], task: TaskConfig): void {
  const branch = deskWorktreeBranch(task)
  const clash = tasks.find(
    (t) => t.id !== task.id && deskWorktreeBranch(t) === branch,
  )
  if (clash) {
    throw new Error(
      `tasks '${task.id}' and '${clash.id}' share worktree branch ${branch}; rename one`,
    )
  }
}

/** Filesystem-safe form of a task id: `local:babysit` -> `local-babysit`. */
function taskSlug(task: TaskConfig): string {
  return task.id.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-|-$/g, '')
}

/**
 * Does this path belong to `task`'s manager worktree?
 *
 * The branch is `desk/local-babysit`, but Herdr names the checkout *directory*
 * after the same slug with dashes: `desk-local-babysit`. Comparing the branch
 * against the path therefore never fired, so a finished manager was never
 * recognised as reusable and every run reached `agent start` — which Herdr
 * refuses, because it still holds the name. Accept either spelling.
 */
export function isManagerCheckout(path: string, task: TaskConfig): boolean {
  if (!path) return false
  const slug = taskSlug(task)
  const dir = basename(path)
  return dir === `desk-${slug}` || dir === slug
}

/**
 * The running manager this fire must prompt, or `undefined` to start one.
 *
 * An agent that exits closes its terminal, so a listed agent is a running one:
 * it is prompted wherever it runs, and a second one is never started beside it.
 */
export function managerToPrompt(
  agents: Agent[],
  task: TaskConfig,
): Agent | undefined {
  return agentNamed(agents, task.agentName)
}

/**
 * Base ref for a new manager worktree, read by {@link baseRefArgv}.
 *
 * The default branch is not always `main`. Hardcoding `origin/main` made every
 * fire on a `master` repo fail with `fatal: invalid reference: origin/main`
 * before the manager was ever started.
 */
export function baseRefFrom(
  originHead: string | null | undefined,
  fallback = 'origin/main',
): string {
  const ref = (originHead ?? '').trim()
  return /^origin\/\S+$/.test(ref) ? ref : fallback
}

/**
 * `git symbolic-ref --short refs/remotes/origin/HEAD`, as argv a test can run.
 *
 * `--short` is load-bearing. Without it git prints `refs/remotes/origin/master`,
 * which {@link baseRefFrom} rejects — so a `master` repo would silently fall
 * back to `origin/main` and die on the same `fatal: invalid reference` as the
 * hardcode it replaced, with nothing in the log to say why.
 */
export function baseRefArgv(repo: string): string[] {
  return [
    'git',
    '-C',
    repo,
    'symbolic-ref',
    '--short',
    'refs/remotes/origin/HEAD',
  ]
}

async function resolveBaseRef(repo: string): Promise<string> {
  try {
    const proc = Bun.spawn(baseRefArgv(repo), {
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const out = await new Response(proc.stdout).text()
    const code = await proc.exited
    if (code === 0) return baseRefFrom(out)
  } catch {
    // git missing, or the repo has no origin/HEAD. Fall through.
  }
  return baseRefFrom(null)
}

/**
 * The task's manager worktree, opened from the repo's base ref when missing.
 *
 * A stale manager checkout blocks `git worktree add`. Back it up, remove it,
 * then open a fresh one, so a crashed tick heals itself instead of failing
 * forever before the playbook starts.
 */
export async function spawnDeskWorktree(
  task: TaskConfig,
  repo: string,
  agents: Agent[] = [],
): Promise<string> {
  const branch = deskWorktreeBranch(task)
  const base = await resolveBaseRef(repo)
  try {
    return await ensureWorktree(repo, branch, base)
  } catch (err) {
    if (!isStaleCheckoutError(err)) throw err
    const stale = staleCheckoutForTask(await listWorktrees(repo), repo, task.id)
    if (!stale || agentsIn(agents, stale.path).length > 0) throw err
    const notes = await refreshStaleManagerWorktree(repo, stale, base)
    if (notes.length === 0) throw err
    console.error(`herdr-desk: refreshed stale ${branch}: ${notes.join(', ')}`)
    return ensureWorktree(repo, branch, base)
  }
}

/** A child worktree for one item of a manager's run, from the base ref. */
export async function openChildWorktree(
  repo: string,
  task: TaskConfig,
  item: string,
  baseRef?: string,
): Promise<{ branch: string; path: string }> {
  const branch = childBranch(task, item)
  const path = await ensureWorktree(
    repo,
    branch,
    baseRef ?? (await resolveBaseRef(repo)),
  )
  return { branch, path }
}

/**
 * The child's agent, in its worktree: prompted when one by that name already
 * runs, started with the job's agent in the repo's rex session otherwise. A
 * manager calls this through `desk child --start`, so it never needs rex's
 * own commands.
 */
export async function startChildAgent(opts: {
  repo: string
  task: TaskConfig
  name: string
  cwd: string
  promptPath: string
  host?: Host
}): Promise<'started' | 'prompted'> {
  const host = opts.host ?? rexHost()
  const state = await host.state()
  const line = promptLine(resolve(opts.promptPath))
  const live = agentNamed(state.agents, opts.name)
  if (live) {
    await host.prompt(live, line)
    return 'prompted'
  }
  const project = projectWorkspaceForRepo(state.workspaces, {
    repo: opts.repo,
    name: loadDeskConfig(opts.repo).name,
  })
  if (!project) throw new Error(`no open rex session for ${opts.repo}`)
  const kind = launchKind(opts.task.agent.ladder)
  await host.startAgent({
    workspaceId: project.id,
    name: opts.name,
    cwd: opts.cwd,
    argv: launchArgv(kind, line, opts.task.agent.permission),
  })
  return 'started'
}
