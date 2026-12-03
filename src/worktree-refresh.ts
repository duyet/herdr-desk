import { existsSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { herdrCall, isAgentLive, type ListedAgent } from './herdr'

/**
 * A manager worktree is stable per task, so a crashed run that leaves the
 * checkout behind blocks every later tick: `worktree open` cannot attach and
 * `worktree create` fails with "already exists". Recognise that exact failure
 * instead of retrying forever.
 */
export function isStaleCheckoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /already exists|worktree_create_failed|linked_worktree_source|agent_name_taken/i.test(
    msg,
  )
}

/** Filesystem-safe form of a task id, matching `deskWorktreeBranch`. */
export function taskSlug(taskId: string): string {
  return taskId.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-|-$/g, '')
}

export type StaleCheckout = {
  path: string
  branch: string
  workspaceId?: string
}

/**
 * Find the stale checkout for a task in `herdr worktree list --cwd <repo>`.
 * Matches the stable branch (`desk/local-foo`) or the checkout directory name
 * (`desk-local-foo`, what Herdr uses when the branch is detached). When git no
 * longer lists it but the directory is still on disk, fall back to Herdr's
 * default worktree root so a leftover dir can be cleared too.
 */
export function staleCheckoutForTask(
  listJson: unknown,
  taskId: string,
  worktreeRoot = join(homedir(), '.herdr', 'worktrees'),
): StaleCheckout | undefined {
  const slug = taskSlug(taskId)
  const branch = `desk/${slug}`
  const dir = `desk-${slug}`
  const root = listJson as {
    result?: {
      worktrees?: Array<{
        branch?: string
        path?: string
        open_workspace_id?: string | null
      }>
      source?: { repo_name?: string }
    }
  }
  const rows = root.result?.worktrees ?? []
  for (const w of rows) {
    if (!w.path) continue
    if (w.branch !== branch && basename(resolve(w.path)) !== dir) continue
    return {
      path: resolve(w.path),
      branch,
      workspaceId: w.open_workspace_id ?? undefined,
    }
  }
  const repoName = root.result?.source?.repo_name
  if (!repoName) return undefined
  const fallback = join(worktreeRoot, repoName, dir)
  return existsSync(fallback) ? { path: fallback, branch } : undefined
}

/** A live agent inside the stale checkout means it is not stale: leave it alone. */
export function hasLiveAgentIn(agents: ListedAgent[], path: string): boolean {
  const target = resolve(path)
  return agents.some((a) => {
    if (!a.cwd) return false
    const cwd = resolve(a.cwd)
    const inside = cwd === target || cwd.startsWith(`${target}/`)
    return inside && isAgentLive(a, () => true)
  })
}

async function run(
  cmd: string,
  args: string[],
  cwd?: string,
): Promise<{ ok: boolean; out: string }> {
  const proc = Bun.spawn([cmd, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { ok: code === 0, out: (stdout || stderr).trim() }
}

function dateStamp(): string {
  return new Date().toISOString().slice(0, 10)
}

/**
 * Back up unmerged commits, close the workspace/pane, remove the checkout and
 * its branch, then let the caller retry `worktree create`. Nothing is removed
 * until the backup push succeeds; a dirty tree is stashed into the shared repo
 * so the work is still reachable. Best-effort cleanup steps are allowed to fail
 * without blocking the retry — the next tick can try again.
 */
export async function refreshStaleManagerWorktree(
  repo: string,
  hit: StaleCheckout,
  baseRef: string,
  herdr: (args: string[]) => Promise<unknown> = herdrCall,
): Promise<string[]> {
  const notes: string[] = []
  if (!existsSync(hit.path)) return notes

  const ahead = await run(
    'git',
    ['rev-list', '--count', `${baseRef}..HEAD`],
    hit.path,
  )
  // A count that cannot be read is not zero: removing the checkout now could
  // drop commits nobody pushed, so refuse and let the fire fail loudly.
  if (!ahead.ok) {
    throw new Error(
      `cannot tell whether ${hit.branch} has unpushed commits: ${ahead.out}`,
    )
  }
  if (/^[1-9]\d*$/.test(ahead.out)) {
    const backup = `backup/${taskSlug(hit.branch)}-${dateStamp()}`
    const push = await run(
      'git',
      ['push', '--no-verify', 'origin', `HEAD:refs/heads/${backup}`],
      hit.path,
    )
    if (!push.ok) {
      throw new Error(
        `could not back up ${hit.branch} to ${backup}: ${push.out}`,
      )
    }
    notes.push(`backed up ${backup}`)
  }

  const dirty = await run('git', ['status', '--porcelain'], hit.path)
  if (dirty.ok && dirty.out) {
    const stash = await run(
      'git',
      [
        'stash',
        'push',
        '-u',
        '-m',
        `herdr-desk refresh ${hit.branch} ${dateStamp()}`,
      ],
      hit.path,
    )
    notes.push(stash.ok ? 'stashed uncommitted work' : 'stash failed')
  }

  if (hit.workspaceId) {
    try {
      await herdr(['workspace', 'close', hit.workspaceId])
      notes.push(`closed workspace ${hit.workspaceId}`)
    } catch {
      notes.push(`workspace ${hit.workspaceId} close failed`)
    }
  }
  await run('git', ['worktree', 'unlock', hit.path], repo)
  const removed = await run(
    'git',
    ['worktree', 'remove', '-f', '-f', hit.path],
    repo,
  )
  if (removed.ok) notes.push('removed worktree')
  await run('git', ['worktree', 'prune'], repo)
  if (existsSync(join(hit.path, '.git')) === false && existsSync(hit.path)) {
    rmSync(hit.path, { recursive: true, force: true })
    notes.push('removed leftover dir')
  }
  await run('git', ['branch', '-D', hit.branch], repo)
  return notes
}
