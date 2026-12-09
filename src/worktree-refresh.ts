import { existsSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { type WorktreeEntry, worktreePath } from './worktree'

/**
 * A manager worktree is stable per task, so a crashed run that leaves the
 * checkout behind blocks every later tick: `git worktree add` fails because
 * the directory or the branch is already taken. Recognise that exact failure
 * instead of retrying forever.
 */
export function isStaleCheckoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /already exists|already checked out|already used by worktree/i.test(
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
}

/**
 * Find the stale checkout for a task in `git worktree list`: the stable branch
 * (`desk/local-foo`) or the checkout directory (`desk-local-foo`, when the
 * branch is detached). When git no longer lists it but the directory is still
 * on disk, return that directory so a leftover can be cleared too.
 */
export function staleCheckoutForTask(
  worktrees: WorktreeEntry[],
  repo: string,
  taskId: string,
  root?: string,
): StaleCheckout | undefined {
  const branch = `desk/${taskSlug(taskId)}`
  const dir = `desk-${taskSlug(taskId)}`
  for (const w of worktrees) {
    if (w.main) continue
    if (w.branch !== branch && basename(resolve(w.path)) !== dir) continue
    return { path: resolve(w.path), branch }
  }
  const fallback = worktreePath(repo, branch, root)
  return existsSync(fallback) ? { path: fallback, branch } : undefined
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
 * Back up unmerged commits, remove the checkout and
 * its branch, then let the caller retry `worktree create`. Nothing is removed
 * until the backup push succeeds; a dirty tree is stashed into the shared repo
 * so the work is still reachable. Best-effort cleanup steps are allowed to fail
 * without blocking the retry — the next tick can try again.
 */
export async function refreshStaleManagerWorktree(
  repo: string,
  hit: StaleCheckout,
  baseRef: string,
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
