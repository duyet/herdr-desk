import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorktreeEntry } from './worktree'
import {
  isStaleCheckoutError,
  refreshStaleManagerWorktree,
  staleCheckoutForTask,
  taskSlug,
} from './worktree-refresh'

const taskId = 'local:model-hunt'
const branch = 'desk/local-model-hunt'
const dir = 'desk-local-model-hunt'

const repo = '/repo/anyrouter'
const entry = (path: string, branch?: string): WorktreeEntry => ({
  path,
  branch,
  locked: false,
  main: false,
})
const main = { ...entry(repo, 'main'), main: true }

describe('isStaleCheckoutError', () => {
  test('recognises the git failures a stale checkout causes', () => {
    expect(
      isStaleCheckoutError(
        new Error(
          `git worktree add failed: fatal: '/wt/${dir}' already exists`,
        ),
      ),
    ).toBe(true)
    expect(
      isStaleCheckoutError(
        new Error(`fatal: '${branch}' is already checked out at '/old'`),
      ),
    ).toBe(true)
    expect(
      isStaleCheckoutError(
        new Error(`fatal: '${branch}' is already used by worktree at '/old'`),
      ),
    ).toBe(true)
  })

  test('leaves unrelated failures alone so they still surface', () => {
    expect(isStaleCheckoutError(new Error('rex is not running'))).toBe(false)
    expect(
      isStaleCheckoutError(new Error('invalid reference: origin/main')),
    ).toBe(false)
  })
})

describe('taskSlug', () => {
  test('matches the stable desk branch and checkout directory', () => {
    expect(taskSlug(taskId)).toBe('local-model-hunt')
    expect(taskSlug('desk:github-issues')).toBe('desk-github-issues')
  })
})

describe('staleCheckoutForTask', () => {
  test('finds the checkout on the task branch', () => {
    const found = staleCheckoutForTask(
      [main, entry(`/wt/anyrouter/${dir}`, branch)],
      repo,
      taskId,
    )
    expect(found).toEqual({ path: `/wt/anyrouter/${dir}`, branch })
  })

  test('finds a detached checkout by directory name', () => {
    const found = staleCheckoutForTask(
      [main, entry(`/wt/anyrouter/${dir}`)],
      repo,
      taskId,
    )
    expect(found?.path).toBe(`/wt/anyrouter/${dir}`)
  })

  test('ignores another task’s checkout and the repo itself', () => {
    expect(
      staleCheckoutForTask(
        [
          main,
          entry('/wt/anyrouter/desk-local-self-heal', 'desk/local-self-heal'),
        ],
        repo,
        taskId,
        '/nonexistent-root',
      ),
    ).toBeUndefined()
  })

  test('finds a leftover directory git no longer lists', () => {
    const root = mkdtempSync(join(tmpdir(), 'herdr-refresh-'))
    try {
      const leftover = join(root, 'anyrouter', dir)
      mkdirSync(leftover, { recursive: true })
      const found = staleCheckoutForTask([main], repo, taskId, root)
      expect(found).toEqual({ path: leftover, branch })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('refreshStaleManagerWorktree', () => {
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(['git', ...args], { cwd, stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.toString().trim()
  }

  /** A master-only repo, and a stale manager checkout with one unpushed commit. */
  function masterRepo() {
    const root = mkdtempSync(join(tmpdir(), 'herdr-refresh-git-'))
    const origin = join(root, 'origin.git')
    const repo = join(root, 'repo')
    const wt = join(root, 'wt')
    git(root, 'init', '-q', '--bare', '-b', 'master', origin)
    git(root, 'clone', '-q', origin, repo)
    for (const [k, v] of [
      ['user.email', 'desk@test'],
      ['user.name', 'desk'],
    ]) {
      git(repo, 'config', k, v)
    }
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'base')
    git(repo, 'push', '-q', 'origin', 'master')
    git(repo, 'worktree', 'add', '-q', '-b', branch, wt)
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'unpushed manager work')
    return { root, origin, repo, hit: { path: wt, branch } }
  }

  test('backs up unpushed work against the repo base ref before removing it', async () => {
    const { root, origin, repo, hit } = masterRepo()
    try {
      const notes = await refreshStaleManagerWorktree(
        repo,
        hit,
        'origin/master',
      )
      expect(notes.some((n) => n.startsWith('backed up backup/'))).toBe(true)
      expect(git(origin, 'branch', '--list', 'backup/*')).toContain('backup/')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('refuses, and keeps the branch, when the base ref does not exist', async () => {
    const { root, repo, hit } = masterRepo()
    try {
      await expect(
        refreshStaleManagerWorktree(repo, hit, 'origin/main'),
      ).rejects.toThrow(/unpushed commits/)
      expect(git(repo, 'branch', '--list', branch)).toContain(branch)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
