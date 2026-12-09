import { describe, expect, test } from 'bun:test'
import {
  agentNamed,
  agentsIn,
  projectWorkspaceForRepo,
  repoRootOf,
  type Workspace,
} from './host'

const ws = (id: string, label: string, roots: string[]): Workspace => ({
  id,
  label,
  roots,
})

describe('projectWorkspaceForRepo', () => {
  test("a session with a terminal in the repo is the repo's workspace", () => {
    const hit = projectWorkspaceForRepo(
      [ws('s0', 'parent', ['/p']), ws('s1', 'HQ', ['/p', '/p/app'])],
      { repo: '/p/app', name: 'app' },
    )
    expect(hit?.id).toBe('s1')
  })

  test('a terminal beats a label, and a label still opens the repo', () => {
    const list = [ws('s1', 'app', ['/home/u']), ws('s2', 'x', ['/p/app'])]
    expect(projectWorkspaceForRepo(list, { repo: '/p/app' })?.id).toBe('s2')
    expect(
      projectWorkspaceForRepo([ws('s1', 'app', ['/home/u'])], {
        repo: '/p/app',
      })?.id,
    ).toBe('s1')
  })

  test("the daemon's own session never opens a repo", () => {
    expect(
      projectWorkspaceForRepo([ws('s1', 'desk', ['/p/herdr-desk'])], {
        repo: '/p/herdr-desk',
        name: 'desk',
      }),
    ).toBeUndefined()
  })

  test('no matching session means the repo is not open', () => {
    expect(
      projectWorkspaceForRepo([ws('s1', 'other', ['/q'])], { repo: '/p/app' }),
    ).toBeUndefined()
  })
})

test('repoRootOf climbs to the nearest .git, or keeps a plain dir', () => {
  const gits = new Set(['/p/app/.git'])
  const exists = (p: unknown) => gits.has(String(p))
  expect(repoRootOf('/p/app/src/x', exists)).toBe('/p/app')
  expect(repoRootOf('/home/u', exists)).toBe('/home/u')
})

test('agents are found by name anywhere, and by cwd under a path', () => {
  const agents = [
    { name: 'mgr', id: 'b1', workspaceId: 's2', cwd: '/w/desk-x/sub' },
    { name: 'kid', id: 'b2', workspaceId: 's1', cwd: '/w/desk-xy' },
  ]
  expect(agentNamed(agents, 'mgr')?.workspaceId).toBe('s2')
  expect(agentsIn(agents, '/w/desk-x').map((a) => a.name)).toEqual(['mgr'])
})
