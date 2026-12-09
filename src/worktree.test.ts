import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $ } from 'bun'
import { ensureWorktree, listWorktrees, worktreePath } from './worktree'

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true })
})
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

async function repo(): Promise<string> {
  const dir = temp('herdr-desk-wt-repo-')
  await $`git init -q -b main && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`
    .cwd(dir)
    .quiet()
  return dir
}

test('a new branch gets a checkout under the root, named like the branch', async () => {
  const r = await repo()
  const root = temp('herdr-desk-wt-root-')
  const path = await ensureWorktree(r, 'desk/local-babysit', 'main', root)
  expect(path).toBe(worktreePath(r, 'desk/local-babysit', root))
  const branch = await $`git branch --show-current`.cwd(path).text()
  expect(branch.trim()).toBe('desk/local-babysit')
})

test('asking again reuses the checkout instead of failing or stacking one', async () => {
  const r = await repo()
  const root = temp('herdr-desk-wt-root-')
  const first = await ensureWorktree(r, 'desk/a', 'main', root)
  const again = await ensureWorktree(r, 'desk/a', 'main', root)
  expect(again).toBe(first)
  expect((await listWorktrees(r)).filter((w) => !w.main)).toHaveLength(1)
})

test('an existing branch is checked out as it is, not reset to the base', async () => {
  const r = await repo()
  const root = temp('herdr-desk-wt-root-')
  await $`git branch desk/kept && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m later`
    .cwd(r)
    .quiet()
  const path = await ensureWorktree(r, 'desk/kept', 'main', root)
  const [head, main] = await Promise.all([
    $`git rev-parse HEAD`.cwd(path).text(),
    $`git rev-parse main`.cwd(r).text(),
  ])
  expect(head).not.toBe(main)
})
