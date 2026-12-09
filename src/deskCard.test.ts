import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  collectCard,
  DEFAULT_DASHBOARD_PORT,
  dashboardUrl,
  deskCard,
  renderCard,
} from './deskCard'

/** A throwaway repo dir, removed by the caller's after(). */
function repo(config?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'desk-card-'))
  dirs.push(dir)
  if (config !== undefined) {
    writeFileSync(join(dir, '.herdr-desk.json'), JSON.stringify(config))
  }
  return dir
}

const dirs: string[] = []

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

// Shaped against herdr-desk.schema.json: `schedule`, not `crons` — the task
// object is `additionalProperties: false`, so a plausible-looking wrong key is
// a hard validation failure and the card renders the config as unreadable.
const okConfig = {
  name: 'myrepo',
  tasks: [
    {
      id: 'desk:github-issues',
      agent: { ladder: ['claude'], permission: 'default' },
      schedule: ['0 7 * * *'],
      maxChildren: 3,
    },
  ],
}

describe('renderCard', () => {
  const now = new Date('2026-03-04T09:00:00Z')

  function card(over: Partial<Parameters<typeof collectCard>[0]> = {}) {
    const dir = repo(okConfig)
    return renderCard(
      collectCard({ repo: dir, probe: null, pid: 4242, now, ...over }),
    )
  }

  test('shows the config path and every job', () => {
    const dir = repo(okConfig)
    const text = card({ repo: dir })
    expect(text).toContain(join(dir, '.herdr-desk.json'))
    expect(text).toContain('desk:github-issues')
    expect(text).toContain('0 7 * * *')
    expect(text).toContain('claude')
  })

  test('shows the next fire and the daemon pid', () => {
    const text = card()
    expect(text).toContain('2026-03-05 07:00')
    expect(text).toContain('running (pid 4242)')
  })

  test('says stopped, not running, when there is no pid', () => {
    expect(card({ pid: null })).toContain('daemon     stopped')
  })

  test('reports a dashboard URL with no promise when nothing is listening', () => {
    const data = collectCard({ repo: repo(okConfig), pid: 1, now })
    const text = renderCard({ ...data, dashboardUp: false })
    expect(text).toContain(dashboardUrl())
    expect(text).toContain('nothing listening')
    expect(text).toContain('herdr-desk serve')
  })

  test('says listening when the probe succeeded', () => {
    const data = collectCard({ repo: repo(okConfig), pid: 1, now })
    expect(renderCard({ ...data, dashboardUp: true })).toContain('(listening)')
  })

  test('an unchecked dashboard is labelled unchecked, not dead', () => {
    const data = collectCard({ repo: repo(okConfig), pid: 1, now })
    expect(renderCard(data)).toContain('not checked')
  })

  test('an unconfigured repo says so and names the directory checked', () => {
    const bare = repo()
    const text = renderCard(collectCard({ repo: bare, pid: 1, now }))
    expect(text).toContain(`config  none in ${bare}`)
    expect(text).toContain('not scheduled')
    // No invented config path.
    expect(text).not.toContain('.herdr-desk.json —')
  })

  test('a malformed config is reported as unreadable, not as absent', () => {
    const dir = repo()
    writeFileSync(join(dir, '.herdr-desk.json'), '{ "name": 42 }')
    const text = renderCard(collectCard({ repo: dir, pid: 1, now }))
    expect(text).toContain('unreadable')
    // "none in <dir>" is the unscheduled case; saying it here would report a
    // broken repo as an unscheduled one, which is a different fix.
    expect(text).not.toContain('not scheduled')
  })

  test('prints no workspace or spawn id lines', () => {
    const text = card()
    expect(text).not.toContain('spawn ids')
    expect(text).not.toContain('workspace')
  })
})

describe('deskCard', () => {
  test('--repo wins over the current directory', async () => {
    const here = repo(okConfig)
    const elsewhere = repo(okConfig)
    const text = await deskCard({
      repo: elsewhere,
      cwd: here,
      probe: null,
      pid: 1,
    })
    expect(text).toContain(elsewhere)
    expect(text).not.toContain(here)
  })

  test('without --repo it reads the current directory', async () => {
    const here = repo(okConfig)
    const text = await deskCard({ cwd: here, probe: null, pid: 1 })
    expect(text).toContain(join(here, '.herdr-desk.json'))
  })

  test('prints commands, never runs them', async () => {
    const text = await deskCard({ repo: repo(okConfig), probe: null, pid: 1 })
    expect(text).toContain('herdr-desk status')
    expect(text).toContain('herdr-desk scan')
  })
})

describe('dashboardUrl', () => {
  test('defaults to the port serve binds', () => {
    expect(dashboardUrl()).toBe(`http://127.0.0.1:${DEFAULT_DASHBOARD_PORT}/`)
  })
})
