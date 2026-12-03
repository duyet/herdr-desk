import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ListedAgent } from './herdr'
import {
  hasLiveAgentIn,
  isStaleCheckoutError,
  refreshStaleManagerWorktree,
  staleCheckoutForTask,
  taskSlug,
} from './worktree-refresh'

const taskId = 'local:model-hunt'
const branch = 'desk/local-model-hunt'
const dir = 'desk-local-model-hunt'

function list(worktrees: unknown[], repoName = 'anyrouter') {
  return { result: { source: { repo_name: repoName }, worktrees } }
}

describe('isStaleCheckoutError', () => {
  test('recognises the spawn failures a stale checkout causes', () => {
    expect(
      isStaleCheckoutError(
        new Error(`worktree create failed: '${dir}' already exists`),
      ),
    ).toBe(true)
    expect(isStaleCheckoutError(new Error('code worktree_create_failed'))).toBe(
      true,
    )
    expect(isStaleCheckoutError(new Error('code linked_worktree_source'))).toBe(
      true,
    )
    expect(isStaleCheckoutError(new Error('agent_name_taken'))).toBe(true)
  })

  test('leaves unrelated failures alone so they still surface', () => {
    expect(isStaleCheckoutError(new Error('herdr socket missing'))).toBe(false)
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
  test('finds the branch even when the checkout is detached', () => {
    const found = staleCheckoutForTask(
      list([
        { branch: 'main', path: '/repo' },
        { branch, path: `/wt/anyrouter/${dir}`, open_workspace_id: 'w42' },
      ]),
      taskId,
    )
    expect(found).toEqual({
      path: `/wt/anyrouter/${dir}`,
      branch,
      workspaceId: 'w42',
    })
  })

  test('finds a detached checkout by directory name', () => {
    const found = staleCheckoutForTask(
      list([{ branch: 'HEAD', path: `/wt/anyrouter/${dir}` }]),
      taskId,
    )
    expect(found?.path).toBe(`/wt/anyrouter/${dir}`)
    expect(found?.workspaceId).toBeUndefined()
  })

  test('ignores another task’s checkout', () => {
    expect(
      staleCheckoutForTask(
        list([
          {
            branch: 'desk/local-self-heal',
            path: '/wt/anyrouter/desk-local-self-heal',
          },
        ]),
        taskId,
      ),
    ).toBeUndefined()
  })

  test('finds a leftover directory git no longer lists', () => {
    const root = mkdtempSync(join(tmpdir(), 'herdr-refresh-'))
    try {
      const leftover = join(root, 'anyrouter', dir)
      mkdirSync(leftover, { recursive: true })
      const found = staleCheckoutForTask(list([]), taskId, root)
      expect(found).toEqual({ path: leftover, branch })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('hasLiveAgentIn', () => {
  const path = '/wt/anyrouter/desk-local-model-hunt'
  const agent = (cwd: string, status: string): ListedAgent => ({
    name: 'anyrouter-models',
    cwd,
    status,
  })

  test('a working or idle agent inside the checkout blocks a refresh', () => {
    expect(hasLiveAgentIn([agent(path, 'working')], path)).toBe(true)
    expect(hasLiveAgentIn([agent(`${path}/sub`, 'idle')], path)).toBe(true)
  })

  test('a finished agent or one outside the checkout does not', () => {
    expect(hasLiveAgentIn([agent(path, 'done')], path)).toBe(false)
    expect(hasLiveAgentIn([agent('/repo', 'working')], path)).toBe(false)
    expect(hasLiveAgentIn([{ name: 'x' }], path)).toBe(false)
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

  const noHerdr = async () => null

  test('backs up unpushed work against the repo base ref before removing it', async () => {
    const { root, origin, repo, hit } = masterRepo()
    try {
      const notes = await refreshStaleManagerWorktree(
        repo,
        hit,
        'origin/master',
        noHerdr,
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
        refreshStaleManagerWorktree(repo, hit, 'origin/main', noHerdr),
      ).rejects.toThrow(/unpushed commits/)
      expect(git(repo, 'branch', '--list', branch)).toContain(branch)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
