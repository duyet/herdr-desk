import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isStaleClaim } from './claim'
import type { TaskConfig } from './config'
import { type Agent, agentsIn } from './host'
import { rexHost } from './rex'
import { claimMaxAgeMs, runDirFor, spawnClaimPath } from './run'
import { listWorktrees, type WorktreeEntry } from './worktree'

/** A finished run dir is kept this long before it is stale. */
export const RETAIN_DAYS = 14
const DAY_MS = 86_400_000
const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/

/**
 * Branch prefix of every worktree the desk creates: a manager's `desk/<job>`
 * and the children `herdr-desk child` opens as `desk/<job>--<item>`.
 */
const DESK_BRANCH = 'desk/'

export type CleanupItem =
  | {
      kind: 'worktree'
      repo: string
      path: string
      branch: string
      why: string
    }
  | {
      kind: 'branch'
      repo: string
      branch: string
      /** Tip at plan time; the delete is refused if the branch moved since. */
      oid: string
      why: string
    }
  | { kind: 'rundir'; path: string; why: string }
  | { kind: 'lock'; path: string; maxAgeMs: number; why: string }

type Kept = { what: string; why: string }

export type CleanupPlan = {
  items: CleanupItem[]
  /** Candidates that were looked at and kept, with the reason. */
  kept: Kept[]
  /** Sources that could not be read; their candidates are neither listed nor removed. */
  unavailable: string[]
}

export type PrInfo = { state: string; headOid?: string }

/** Everything cleanup learns from outside the process, so tests can fake it. */
export type Probe = {
  worktrees(repo: string): Promise<WorktreeEntry[]>
  /** `null` when the branch has no PR, or GitHub cannot be asked. */
  pr(repo: string, branch: string): Promise<PrInfo | null>
  isDirty(path: string): Promise<boolean>
  /** Local `desk/*` branches and their tips. */
  branches(repo: string): Promise<Array<{ name: string; oid: string }>>
  /** `rev` (HEAD by default) is reachable from some remote-tracking ref. */
  headOnRemote(path: string, rev?: string): Promise<boolean>
  /** `rev` (HEAD by default) is an ancestor of `oid`, the merged PR head. */
  headWithin(path: string, oid: string, rev?: string): Promise<boolean>
  /** Agents the desk started that are running; `null` when the host cannot be asked. */
  agents(): Promise<Agent[] | null>
}

async function run(
  cmd: string[],
  cwd: string,
): Promise<{ ok: boolean; out: string }> {
  try {
    const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
    const [out, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ])
    return { ok: code === 0, out: out.trim() }
  } catch {
    return { ok: false, out: '' }
  }
}

export const realProbe: Probe = {
  worktrees: listWorktrees,
  async pr(repo, branch) {
    const r = await run(
      ['gh', 'pr', 'view', branch, '--json', 'state,headRefOid'],
      repo,
    )
    if (!r.ok) return null
    try {
      const j = JSON.parse(r.out) as { state?: string; headRefOid?: string }
      return j.state ? { state: j.state, headOid: j.headRefOid } : null
    } catch {
      return null
    }
  },
  async branches(repo) {
    const r = await run(
      [
        'git',
        'for-each-ref',
        '--format=%(refname:short) %(objectname)',
        `refs/heads/${DESK_BRANCH}`,
      ],
      repo,
    )
    if (!r.ok || !r.out) return []
    return r.out.split('\n').map((line) => {
      const [name, oid] = line.split(' ')
      return { name, oid }
    })
  },
  async isDirty(path) {
    const r = await run(['git', 'status', '--porcelain'], path)
    // If git cannot answer, assume there is work in there.
    return !r.ok || r.out !== ''
  },
  async headOnRemote(path, rev = 'HEAD') {
    const r = await run(['git', 'branch', '-r', '--contains', rev], path)
    return r.ok && r.out !== ''
  },
  async headWithin(path, oid, rev = 'HEAD') {
    const r = await run(['git', 'merge-base', '--is-ancestor', rev, oid], path)
    return r.ok
  },
  async agents() {
    try {
      return (await rexHost().state()).agents
    } catch {
      return null
    }
  },
}

/**
 * Decide whether one desk worktree may be removed, or say why not.
 *
 * Every rule here is a way of losing work, so each is a separate early exit and
 * anything unknown keeps the worktree: no PR, an open PR, a dirty tree, a HEAD
 * that exists nowhere else. Removal is only offered for a PR that is finished
 * (merged or closed) *and* whose commits are safe elsewhere.
 */
async function judgeWorktree(
  repo: string,
  wt: WorktreeEntry,
  probe: Probe,
  agents: Agent[],
): Promise<{ remove: boolean; why: string }> {
  if (wt.main) return { remove: false, why: 'main checkout' }
  if (wt.locked) return { remove: false, why: 'locked' }
  // Under rex a listed agent is a running one: its terminal closes when it exits.
  if (agentsIn(agents, wt.path).length > 0)
    return { remove: false, why: 'agent still running' }

  const pr = await probe.pr(repo, wt.branch ?? '')
  if (!pr) return { remove: false, why: 'no PR, or PR state unknown' }
  const state = pr.state.toUpperCase()
  if (state !== 'MERGED' && state !== 'CLOSED')
    return { remove: false, why: `PR ${state.toLowerCase()}` }

  if (await probe.isDirty(wt.path))
    return { remove: false, why: 'uncommitted changes' }

  // A squash merge leaves the local commits on no remote branch, so a merged
  // PR is also safe when HEAD is inside the head the PR was merged with.
  const safe =
    (await probe.headOnRemote(wt.path)) ||
    (state === 'MERGED' &&
      pr.headOid !== undefined &&
      (await probe.headWithin(wt.path, pr.headOid)))
  if (!safe) return { remove: false, why: 'commits not pushed or merged' }

  return { remove: true, why: `PR ${state.toLowerCase()}` }
}

/**
 * May a `desk/*` branch with no worktree be deleted? Only when its PR merged and
 * its tip is safe elsewhere. A closed-unmerged PR keeps its branch: that work
 * never landed, and a local branch is the cheapest place to find it again.
 */
async function judgeBranch(
  repo: string,
  name: string,
  oid: string,
  probe: Probe,
): Promise<{ remove: boolean; why: string }> {
  const pr = await probe.pr(repo, name)
  if (!pr) return { remove: false, why: 'no PR, or PR state unknown' }
  const state = pr.state.toUpperCase()
  if (state !== 'MERGED')
    return { remove: false, why: `PR ${state.toLowerCase()}` }
  const safe =
    (await probe.headOnRemote(repo, oid)) ||
    (pr.headOid !== undefined &&
      (await probe.headWithin(repo, pr.headOid, oid)))
  if (!safe) return { remove: false, why: 'commits not pushed or merged' }
  return { remove: true, why: 'PR merged' }
}

function latestDay(stateDir: string, taskId: string): string | undefined {
  try {
    const raw = readFileSync(join(stateDir, 'LATEST'), 'utf8').trim()
    return raw.startsWith(`${taskId}/`) ? raw.slice(taskId.length + 1) : raw
  } catch {
    return undefined
  }
}

/** Day dirs of one task older than `RETAIN_DAYS`, except the one LATEST names. */
export function staleRunDirs(
  repo: string,
  task: TaskConfig,
  now: Date,
): { stale: string[]; kept: Kept[] } {
  const stale: string[] = []
  const kept: Kept[] = []
  let root: string
  try {
    root = dirname(runDirFor(repo, task, 'x'))
  } catch {
    return { stale, kept }
  }
  if (!existsSync(root)) return { stale, kept }

  const latest = latestDay(root, task.id)
  const cutoff = now.getTime() - RETAIN_DAYS * DAY_MS
  for (const name of readdirSync(root).sort()) {
    if (!DAY_DIR.test(name)) continue
    // Local midnight, matching `dayKey`.
    const at = new Date(`${name}T00:00:00`).getTime()
    if (Number.isNaN(at) || at >= cutoff) continue
    const path = join(root, name)
    if (name === latest) kept.push({ what: path, why: 'LATEST points here' })
    else stale.push(path)
  }
  return { stale, kept }
}

export type CleanupDesk = { repo: string; tasks: TaskConfig[] }

/**
 * What a cleanup would remove. Pure read: this is what `--dry-run` prints and
 * exactly what `cleanup` executes, so the two cannot disagree.
 */
export async function planCleanup(
  desks: CleanupDesk[],
  probe: Probe = realProbe,
  now = new Date(),
): Promise<CleanupPlan> {
  const plan: CleanupPlan = { items: [], kept: [], unavailable: [] }
  const agents = await probe.agents()
  if (!agents) plan.unavailable.push('rex agents (worktrees not checked)')

  for (const desk of desks) {
    const listed = await probe.worktrees(desk.repo)
    // A prunable entry's directory is already gone; apply prunes it first.
    const worktrees = listed.filter((w) => !w.prunable)
    const checkedOut = new Set(worktrees.map((w) => w.branch))
    const removable = new Set<string>()
    for (const wt of worktrees) {
      // Only worktrees the desk made; anything else is not ours to judge.
      const branch = wt.branch
      if (!branch?.startsWith(DESK_BRANCH)) continue
      // Without the agent list a live one cannot be ruled out, so keep it.
      const verdict = agents
        ? await judgeWorktree(desk.repo, wt, probe, agents)
        : { remove: false, why: 'agents unavailable' }
      if (verdict.remove) {
        plan.items.push({
          kind: 'worktree',
          repo: desk.repo,
          path: wt.path,
          branch,
          why: verdict.why,
        })
        removable.add(branch)
      } else {
        plan.kept.push({ what: wt.path, why: verdict.why })
      }
    }
    for (const { name, oid } of await probe.branches(desk.repo)) {
      // A branch whose worktree is kept stays with it.
      if (checkedOut.has(name) && !removable.has(name)) continue
      const verdict = await judgeBranch(desk.repo, name, oid, probe)
      if (verdict.remove) {
        plan.items.push({
          kind: 'branch',
          repo: desk.repo,
          branch: name,
          oid,
          why: verdict.why,
        })
      } else if (!checkedOut.has(name)) {
        plan.kept.push({ what: `branch ${name}`, why: verdict.why })
      }
    }
    const locks = new Set<string>()
    for (const task of desk.tasks) {
      let path: string
      try {
        path = spawnClaimPath(desk.repo, task)
      } catch {
        continue
      }
      const maxAgeMs = claimMaxAgeMs(task)
      if (locks.has(path) || !isStaleClaim(path, maxAgeMs, now.getTime()))
        continue
      locks.add(path)
      plan.items.push({
        kind: 'lock',
        path,
        maxAgeMs,
        why: 'holder gone or past its timeout',
      })
    }
    const dirs = new Set<string>()
    for (const task of desk.tasks) {
      const { stale, kept } = staleRunDirs(desk.repo, task, now)
      plan.kept.push(...kept)
      for (const path of stale) dirs.add(path)
    }
    for (const path of [...dirs].sort()) {
      plan.items.push({
        kind: 'rundir',
        path,
        why: `older than ${RETAIN_DAYS} days`,
      })
    }
  }
  return plan
}

export type CleanupResult = {
  removed: CleanupItem[]
  failed: Array<{ item: CleanupItem; error: string }>
}

/** A branch is deleted only once its worktree is gone. */
const APPLY_ORDER: Record<CleanupItem['kind'], number> = {
  worktree: 0,
  branch: 1,
  lock: 2,
  rundir: 3,
}

async function removeItem(item: CleanupItem): Promise<void> {
  switch (item.kind) {
    case 'rundir':
      rmSync(item.path, { recursive: true })
      return
    case 'lock':
      // A fire may have taken the lock since the plan; only a still-stale one goes.
      if (isStaleClaim(item.path, item.maxAgeMs))
        rmSync(item.path, { force: true })
      return
    case 'worktree': {
      // No --force: git itself refuses a dirty or locked worktree, a last
      // line of defence behind the plan's own checks.
      const r = await run(['git', 'worktree', 'remove', item.path], item.repo)
      if (!r.ok) throw new Error('git worktree remove refused')
      return
    }
    case 'branch': {
      // `update-ref` does not know about worktrees, so check none has it out.
      const held = (await realProbe.worktrees(item.repo)).some(
        (w) => w.branch === item.branch,
      )
      if (held) throw new Error('branch is still checked out')
      // The old-value argument makes this a compare-and-delete: a commit that
      // landed after the plan was made keeps the branch.
      const r = await run(
        ['git', 'update-ref', '-d', `refs/heads/${item.branch}`, item.oid],
        item.repo,
      )
      if (!r.ok) throw new Error('branch moved since the plan; kept')
      return
    }
    default: {
      const never: never = item
      throw new Error(`unknown item ${JSON.stringify(never)}`)
    }
  }
}

/**
 * Remove exactly the items in `plan`, nothing it did not list.
 *
 * Each of `repos` gets `git worktree prune` first. It only drops git's record
 * of a worktree whose directory is already gone, so it is safe to repeat, and
 * a stale record would otherwise hold its branch "checked out" forever.
 */
export async function applyCleanup(
  plan: CleanupPlan,
  repos: string[] = [],
): Promise<CleanupResult> {
  for (const repo of new Set(repos))
    await run(['git', 'worktree', 'prune'], repo)
  const result: CleanupResult = { removed: [], failed: [] }
  const ordered = [...plan.items].sort(
    (a, b) => APPLY_ORDER[a.kind] - APPLY_ORDER[b.kind],
  )
  for (const item of ordered) {
    try {
      await removeItem(item)
      result.removed.push(item)
    } catch (err) {
      result.failed.push({
        item,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return result
}

function describeItem(item: CleanupItem): string {
  switch (item.kind) {
    case 'worktree':
      return `worktree  ${item.path}  (${item.branch}, ${item.why})`
    case 'branch':
      return `branch    ${item.branch}  (${item.oid.slice(0, 8)}, ${item.why})`
    case 'rundir':
      return `run dir   ${item.path}  (${item.why})`
    case 'lock':
      return `lock      ${item.path}  (${item.why})`
    default: {
      const never: never = item
      return String(never)
    }
  }
}

export function formatCleanup(plan: CleanupPlan, dryRun: boolean): string {
  const lines: string[] = []
  if (plan.items.length === 0) lines.push('nothing to clean up')
  else {
    lines.push(
      `${dryRun ? 'would remove' : 'removing'} ${plan.items.length}:`,
      ...plan.items.map((i) => `  ${describeItem(i)}`),
    )
  }
  if (plan.kept.length > 0) {
    lines.push('', `kept ${plan.kept.length}:`)
    lines.push(...plan.kept.map((k) => `  ${k.what}  — ${k.why}`))
  }
  for (const u of plan.unavailable) lines.push('', `unavailable: ${u}`)
  if (dryRun && plan.items.length > 0)
    lines.push('', 'dry run: `herdr-desk cleanup` removes exactly this')
  return lines.join('\n')
}

export function formatResult(result: CleanupResult): string {
  const lines = [`removed ${result.removed.length}`]
  for (const f of result.failed)
    lines.push(`  failed: ${describeItem(f.item)}  — ${f.error}`)
  return lines.join('\n')
}
