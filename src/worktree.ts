import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

/**
 * Where the desk keeps manager and child checkouts:
 * `<root>/<repo folder>/<branch with / as ->`. The default is where earlier
 * desks put them, so a manager worktree already on disk is reused.
 */
export function worktreeRoot(): string {
  return (
    process.env.HERDR_DESK_WORKTREE_ROOT ??
    join(homedir(), '.herdr', 'worktrees')
  )
}

export function worktreePath(
  repo: string,
  branch: string,
  root = worktreeRoot(),
): string {
  return join(root, basename(resolve(repo)), branch.replace(/\//g, '-'))
}

export type WorktreeEntry = {
  path: string
  branch?: string
  /** Checked-out commit, from the porcelain `HEAD` line. */
  head?: string
  locked: boolean
  /** Git reports the directory gone; `git worktree prune` drops the entry. */
  prunable?: boolean
  /** The repo's own checkout, always the first `git worktree list` entry. */
  main: boolean
}

export function parseWorktrees(porcelain: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = []
  for (const block of porcelain.split(/\n\s*\n/)) {
    let path = ''
    let branch: string | undefined
    let head: string | undefined
    let locked = false
    let prunable = false
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice(9)
      else if (line.startsWith('HEAD ')) head = line.slice(5)
      else if (line.startsWith('branch refs/heads/'))
        branch = line.slice('branch refs/heads/'.length)
      else if (line === 'locked' || line.startsWith('locked ')) locked = true
      else if (line === 'prunable' || line.startsWith('prunable '))
        prunable = true
    }
    if (path)
      out.push({ path, branch, head, locked, prunable, main: out.length === 0 })
  }
  return out
}

export async function git(
  args: string[],
  cwd: string,
): Promise<{ ok: boolean; out: string }> {
  try {
    const proc = Bun.spawn(['git', ...args], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return {
      ok: code === 0,
      out: (code === 0 ? stdout : stderr || stdout).trim(),
    }
  } catch (err) {
    return { ok: false, out: err instanceof Error ? err.message : String(err) }
  }
}

export async function listWorktrees(repo: string): Promise<WorktreeEntry[]> {
  const r = await git(['worktree', 'list', '--porcelain'], repo)
  return r.ok ? parseWorktrees(r.out) : []
}

/**
 * The checkout for `branch`, opened from `base` when it does not exist yet.
 *
 * A checkout already on disk for the branch, or at the branch's path, is
 * reused as it is, so a daily tick never stacks a second worktree.
 */
export async function ensureWorktree(
  repo: string,
  branch: string,
  base: string,
  root = worktreeRoot(),
): Promise<string> {
  const path = worktreePath(repo, branch, root)
  const hit = (await listWorktrees(repo)).find(
    (w) =>
      !w.prunable && (w.branch === branch || resolve(w.path) === resolve(path)),
  )
  if (hit && existsSync(hit.path)) return hit.path
  await git(['worktree', 'prune'], repo)
  const exists = await git(
    ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
    repo,
  )
  const args = exists.ok
    ? ['worktree', 'add', path, branch]
    : ['worktree', 'add', '-b', branch, path, base]
  const r = await git(args, repo)
  if (!r.ok) throw new Error(`git ${args.join(' ')} failed: ${r.out}`)
  return path
}
