import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDaemon } from './daemon'
import { validateDeskJson } from './schema'
import {
  applyUpdate,
  autoUpdateEnabled,
  changelogLines,
  checkDue,
  checkForUpdate,
  checkoutTag,
  compareVersions,
  type GitRun,
  installedVersion,
  loadCheckState,
  loadLastCheck,
  maybeAutoUpdate,
  parseRemote,
  releaseUpdateLock,
  type SelfSource,
  saveLastCheck,
  selfSource,
  takeUpdateLock,
  type UpdateCheck,
  updateLockHeld,
} from './update'

const prevState = process.env.HERDR_PLUGIN_STATE_DIR

beforeEach(() => {
  const dir = join(tmpdir(), `desk-update-${Date.now()}-${Math.random()}`)
  mkdirSync(dir, { recursive: true })
  process.env.HERDR_PLUGIN_STATE_DIR = dir
})

afterEach(() => {
  if (prevState === undefined) delete process.env.HERDR_PLUGIN_STATE_DIR
  else process.env.HERDR_PLUGIN_STATE_DIR = prevState
})

const github = { owner: 'duyet', repo: 'herdr-desk', root: '/p' }

function newer(over: Partial<UpdateCheck> = {}): UpdateCheck {
  return {
    installed: '0.1.6',
    latest: 'v0.1.7',
    newer: true,
    source: github,
    ...over,
  }
}

describe('compareVersions', () => {
  // String comparison would call 0.1.9 newer than 0.1.10 and never upgrade.
  test('compares numerically, not lexically', () => {
    expect(compareVersions('0.1.10', '0.1.9')).toBeGreaterThan(0)
    expect(compareVersions('0.2.0', '0.1.99')).toBeGreaterThan(0)
  })

  test('the v prefix of a release tag does not matter', () => {
    expect(compareVersions('v0.1.6', '0.1.6')).toBe(0)
    expect(compareVersions('v0.1.5', '0.1.6')).toBeLessThan(0)
  })

  // A bad tag must fail loud, not look "older" and silently skip.
  test('garbage throws', () => {
    expect(() => compareVersions('latest', '0.1.6')).toThrow()
  })

  test('the installed package has a parseable version', () => {
    expect(() => compareVersions(installedVersion(), '0.0.0')).not.toThrow()
  })

  test('reads the version release-please bumps in package.json', () => {
    const root = mkdtempSync(join(tmpdir(), 'desk-pkg-'))
    writeFileSync(join(root, 'package.json'), '{"version":"1.2.3"}')
    expect(installedVersion(root)).toBe('1.2.3')
    writeFileSync(join(root, 'package.json'), '{}')
    expect(() => installedVersion(root)).toThrow('no version')
  })
})

/** A fake git: each answer is keyed by the first args, anything else fails. */
function fakeGit(answers: Record<string, string | null>) {
  const calls: string[][] = []
  const run: GitRun = async (args) => {
    calls.push(args)
    const key = args[0] === 'remote' ? 'remote' : args.slice(0, 1).join(' ')
    const out = answers[key]
    return out === undefined || out === null
      ? { ok: false, out: 'fatal' }
      : { ok: true, out }
  }
  return { run, calls }
}

// A clean detached checkout of the real repo: the one state that may move.
const clean = {
  'rev-parse': '',
  remote: 'git@github.com:duyet/herdr-desk.git',
  'symbolic-ref': null,
  status: '',
}

describe('parseRemote', () => {
  test('reads owner and repo from https, ssh and scp urls', () => {
    const want = { owner: 'duyet', repo: 'herdr-desk' }
    expect(parseRemote('https://github.com/duyet/herdr-desk.git')).toEqual(want)
    expect(parseRemote('https://github.com/duyet/herdr-desk')).toEqual(want)
    expect(parseRemote('git@github.com:duyet/herdr-desk.git')).toEqual(want)
    expect(parseRemote('ssh://git@github.com/duyet/herdr-desk.git')).toEqual(
      want,
    )
  })

  test('a non-github remote has no owner', () => {
    expect(parseRemote('https://gitlab.com/duyet/herdr-desk.git')).toBeNull()
  })
})

describe('selfSource', () => {
  test('a clean detached checkout is updatable and names its repo', async () => {
    const src = await selfSource('/p', fakeGit(clean).run)
    expect(src).toEqual({ owner: 'duyet', repo: 'herdr-desk', root: '/p' })
  })

  test('a fork checkout follows its own origin', async () => {
    const run = fakeGit({ ...clean, remote: 'https://github.com/me/desk.git' })
    expect(await selfSource('/p', run.run)).toMatchObject({
      owner: 'me',
      repo: 'desk',
    })
  })

  test('refuses a directory that is not a git checkout', async () => {
    const src = await selfSource('/p', fakeGit({}).run)
    expect(src.blocked).toContain('not a git checkout')
  })

  test('refuses a folder inside some other repo', async () => {
    const src = await selfSource(
      '/p',
      fakeGit({ ...clean, 'rev-parse': 'x/' }).run,
    )
    expect(src.blocked).toContain('not a git checkout')
  })

  test('refuses a checkout on a branch', async () => {
    const src = await selfSource(
      '/p',
      fakeGit({ ...clean, 'symbolic-ref': 'feat/x' }).run,
    )
    expect(src.blocked).toContain('feat/x')
  })

  test('refuses a dirty tree', async () => {
    const src = await selfSource(
      '/p',
      fakeGit({ ...clean, status: ' M src/cli.ts' }).run,
    )
    expect(src.blocked).toContain('local changes')
  })

  test('refuses an origin that is not on github', async () => {
    const src = await selfSource(
      '/p',
      fakeGit({ ...clean, remote: 'https://example.com/a/b.git' }).run,
    )
    expect(src.blocked).toContain('github')
  })

  test('a missing origin refuses instead of throwing', async () => {
    const src = await selfSource('/p', fakeGit({ ...clean, remote: null }).run)
    expect(src.blocked).toBeDefined()
  })
})

describe('checkForUpdate', () => {
  const deps = (source: SelfSource = github) => ({
    source: async () => source,
    latest: async () => 'v0.2.0',
    installed: () => '0.1.6',
    notes: async () => [{ tag: 'v0.2.0', body: '* **notify:** shorter texts' }],
  })

  test('a blocked checkout is reported, not applied', async () => {
    const r = await checkForUpdate(
      deps({ ...github, blocked: 'on branch feat/x' }),
    )
    expect(r.newer).toBe(true)
    expect(r.blocked).toContain('feat/x')
  })

  test('an updatable checkout has no block', async () => {
    expect((await checkForUpdate(deps())).blocked).toBeUndefined()
  })

  test('attaches a compact changelog when a release is newer', async () => {
    const r = await checkForUpdate(deps())
    expect(r.changes).toEqual(['0.2.0 notify: shorter texts'])
  })
})

describe('changelogLines', () => {
  const body = [
    '### Features',
    '',
    '* **notify:** write telegram notices like a short text ([20c6bff](https://github.com/duyet/herdr-desk/commit/20c6bff))',
    '* **cli:** add next, trigger, pause and resume ([#52](https://github.com/duyet/herdr-desk/issues/52)) ([750ccb7](https://github.com/duyet/herdr-desk/commit/750ccb7))',
    '',
    '### Bug Fixes',
    '',
    '* **daemon:** a signal-driven stop leaves a line ([#62](https://github.com/duyet/herdr-desk/issues/62)) ([d7a79af](https://github.com/duyet/herdr-desk/commit/d7a79af))',
  ].join('\n')

  test('keeps scope and subject, drops links, issues, and SHAs', () => {
    expect(changelogLines('0.1.6', [{ tag: 'v0.1.7', body }])).toEqual([
      '0.1.7 notify: write telegram notices like a short text',
      '0.1.7 cli: add next, trigger, pause and resume',
      '0.1.7 daemon: a signal-driven stop leaves a line',
    ])
  })

  test('skips the installed release and older ones', () => {
    expect(
      changelogLines('0.1.7', [
        { tag: 'v0.1.7', body },
        { tag: 'v0.1.6', body: '* **old:** stays out' },
      ]),
    ).toEqual([])
  })

  test('caps the list and counts the rest', () => {
    const many = Array.from({ length: 10 }, (_, i) => `* item ${i}`).join('\n')
    const lines = changelogLines('0.1.0', [{ tag: 'v0.1.1', body: many }], 3)
    expect(lines).toEqual([
      '0.1.1 item 0',
      '0.1.1 item 1',
      '0.1.1 item 2',
      '+7 more',
    ])
  })
})

describe('checkDue', () => {
  const now = new Date('2026-09-30T12:00:00Z')
  test('never checked, or unreadable stamp, is due', () => {
    expect(checkDue(null, now)).toBe(true)
    expect(checkDue('nonsense', now)).toBe(true)
  })
  test('at most once a day', () => {
    expect(checkDue('2026-09-30T00:00:01Z', now)).toBe(false)
    expect(checkDue('2026-09-29T12:00:00Z', now)).toBe(true)
  })
})

describe('maybeAutoUpdate', () => {
  const now = new Date('2026-09-30T12:00:00Z')

  test('a second call the same day does not hit GitHub', async () => {
    let checks = 0
    const check = async () => {
      checks++
      return newer({ newer: false })
    }
    expect(await maybeAutoUpdate({ now, check })).toBe('current')
    const later = new Date(now.getTime() + 60 * 60 * 1000)
    expect(await maybeAutoUpdate({ now: later, check })).toBe('not-due')
    expect(checks).toBe(1)
  })

  test('autoUpdate off: reports, never applies', async () => {
    let applied = false
    const r = await maybeAutoUpdate({
      now,
      enabled: false,
      check: async () => newer(),
      apply: async () => {
        applied = true
        return { ok: true }
      },
    })
    expect(r).toBe('available')
    expect(applied).toBe(false)
  })

  test('blocked source is never applied even when enabled', async () => {
    let applied = false
    const r = await maybeAutoUpdate({
      now,
      enabled: true,
      check: async () => newer({ blocked: 'on branch main' }),
      apply: async () => {
        applied = true
        return { ok: true }
      },
    })
    expect(r).toBe('blocked')
    expect(applied).toBe(false)
  })

  test('applies and notifies on upgrade', async () => {
    const sent: string[] = []
    const r = await maybeAutoUpdate({
      now,
      enabled: true,
      check: async () => newer(),
      apply: async () => ({ ok: true }),
      notify: async (m) => {
        sent.push(m)
      },
    })
    expect(r).toBe('updated')
    expect(sent).toEqual(['herdr-desk updated 0.1.6 -> v0.1.7'])
  })

  // Without the stamp, a failing install would retry and notify every tick.
  test('a failed apply notifies once and still records the check', async () => {
    const sent: string[] = []
    const r = await maybeAutoUpdate({
      now,
      enabled: true,
      check: async () => newer(),
      apply: async () => ({ ok: false, error: 'boom', rolledBack: true }),
      notify: async (m) => {
        sent.push(m)
      },
    })
    expect(r).toBe('failed')
    expect(sent[0]).toContain('rolled back to 0.1.6: boom')
    expect(loadLastCheck()).toBe(now.toISOString())
    expect(await maybeAutoUpdate({ now, check: async () => newer() })).toBe(
      'not-due',
    )
  })

  test('a failed check is non-fatal and still gated', async () => {
    const r = await maybeAutoUpdate({
      now,
      check: async () => {
        throw new Error('offline')
      },
    })
    expect(r).toBe('failed')
    expect(loadLastCheck()).toBe(now.toISOString())
  })

  test('stamp round-trips', () => {
    saveLastCheck(now, 'x')
    expect(loadLastCheck()).toBe(now.toISOString())
  })
})

describe('maybeAutoUpdate safety', () => {
  const now = new Date('2026-09-30T12:00:00Z')
  const nextDay = new Date(now.getTime() + 25 * 60 * 60 * 1000)

  // Ticks are 20s apart; a busy defer that hit GitHub would blow the
  // unauthenticated rate limit, and one that stamped would wait a day.
  test('waits for in-flight runs without checking or stamping', async () => {
    let checks = 0
    const r = await maybeAutoUpdate({
      now,
      enabled: true,
      busy: () => true,
      check: async () => {
        checks++
        return newer()
      },
    })
    expect(r).toBe('deferred')
    expect(checks).toBe(0)
    expect(loadLastCheck()).toBeNull()
    expect(
      await maybeAutoUpdate({
        now,
        enabled: true,
        busy: () => false,
        check: async () => newer(),
        apply: async () => ({ ok: true }),
      }),
    ).toBe('updated')
  })

  test('notify-only announces a version once, not every day', async () => {
    const sent: string[] = []
    const notify = async (m: string) => {
      sent.push(m)
    }
    const check = async () => newer()
    expect(await maybeAutoUpdate({ now, enabled: false, check, notify })).toBe(
      'available',
    )
    expect(
      await maybeAutoUpdate({ now: nextDay, enabled: false, check, notify }),
    ).toBe('available')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('desk update')
  })

  test('a failed version is skipped later; a newer one still applies', async () => {
    let applies = 0
    const apply = async () => {
      applies++
      return { ok: false as const, error: 'boom', rolledBack: true }
    }
    expect(
      await maybeAutoUpdate({
        now,
        enabled: true,
        check: async () => newer(),
        apply,
      }),
    ).toBe('failed')
    const later = new Date(nextDay.getTime() + 25 * 60 * 60 * 1000)
    expect(
      await maybeAutoUpdate({
        now: nextDay,
        enabled: true,
        check: async () => newer(),
        apply,
      }),
    ).toBe('skipped')
    expect(applies).toBe(1)
    expect(
      await maybeAutoUpdate({
        now: later,
        enabled: true,
        check: async () => newer({ latest: 'v0.1.8' }),
        apply: async () => ({ ok: true }),
      }),
    ).toBe('updated')
    expect(loadCheckState()?.failedVersion).toBeUndefined()
  })
})

describe('checkoutTag', () => {
  test('a forward move fetches tags, then detaches onto the tag', async () => {
    const g = fakeGit({ fetch: '', checkout: '' })
    await checkoutTag(github, 'v0.2.0', { fetch: true }, g.run)
    expect(g.calls.map((c) => c[0])).toEqual(['fetch', 'checkout'])
    expect(g.calls[1]).toContain('--detach')
    expect(g.calls[1]).toContain('v0.2.0')
  })

  test('a rollback does not need the network', async () => {
    const g = fakeGit({ checkout: '' })
    await checkoutTag(github, 'v0.1.6', { fetch: false }, g.run)
    expect(g.calls.map((c) => c[0])).toEqual(['checkout'])
  })

  test('a failed git step throws with its message and stops', async () => {
    const g = fakeGit({ checkout: '' })
    await expect(
      checkoutTag(github, 'v0.2.0', { fetch: true }, g.run),
    ).rejects.toThrow('fetch')
    expect(g.calls.map((c) => c[0])).toEqual(['fetch'])
  })
})

describe('applyUpdate', () => {
  function fake(smoke: () => Promise<string>) {
    const moves: { tag: string; fetch: boolean }[] = []
    return {
      moves,
      deps: {
        checkout: async (
          _s: unknown,
          tag: string,
          opts: { fetch: boolean },
        ) => {
          moves.push({ tag, fetch: opts.fetch })
        },
        smoke,
      },
    }
  }

  test('keeps the new version when it boots and reports it', async () => {
    const f = fake(async () => '0.1.7')
    expect(await applyUpdate(github, '0.1.6', 'v0.1.7', f.deps)).toEqual({
      ok: true,
    })
    expect(f.moves).toEqual([{ tag: 'v0.1.7', fetch: true }])
  })

  // A tag whose package version lags (or a tree that will not load) must not
  // become the code the daemon restarts onto.
  test('goes back to the old tag when the new tree reports the wrong version', async () => {
    const f = fake(async () => '0.1.6')
    const r = await applyUpdate(github, '0.1.6', 'v0.1.7', f.deps)
    expect(r).toMatchObject({ ok: false, rolledBack: true })
    expect(f.moves.at(-1)).toEqual({ tag: 'v0.1.6', fetch: false })
  })

  test('goes back to the old tag when the new tree does not boot', async () => {
    const f = fake(async () => {
      throw new Error('SyntaxError')
    })
    const r = await applyUpdate(github, '0.1.6', 'v0.1.7', f.deps)
    expect(r).toMatchObject({ ok: false, rolledBack: true })
    expect(!r.ok && r.error).toContain('SyntaxError')
    expect(f.moves.at(-1)?.tag).toBe('v0.1.6')
  })

  test('a failed fetch rolls back and reports the git error', async () => {
    const moves: string[] = []
    const r = await applyUpdate(github, '0.1.6', 'v0.1.7', {
      checkout: async (_s, tag, opts) => {
        moves.push(tag)
        if (opts.fetch) throw new Error('git fetch failed: offline')
      },
      smoke: async () => '0.1.6',
    })
    expect(r).toMatchObject({ ok: false, rolledBack: true })
    expect(!r.ok && r.error).toContain('offline')
    expect(moves).toEqual(['v0.1.7', 'v0.1.6'])
  })

  test('says so when the rollback fails too', async () => {
    const r = await applyUpdate(github, '0.1.6', 'v0.1.7', {
      checkout: async () => {
        throw new Error('git broke')
      },
    })
    expect(r).toMatchObject({ ok: false, rolledBack: false })
    expect(!r.ok && r.error).toContain('rollback failed')
  })
})

describe('autoUpdate config', () => {
  // Upgrades are safe (between runs, verified, rolled back), so on by default.
  test('defaults to on, off only when explicitly false', () => {
    expect(autoUpdateEnabled({})).toBe(true)
    expect(autoUpdateEnabled({ autoUpdate: true })).toBe(true)
    expect(autoUpdateEnabled({ autoUpdate: false })).toBe(false)
  })

  test('schema accepts a boolean and rejects anything else', () => {
    expect(validateDeskJson({ name: 'd', autoUpdate: false })).toEqual([])
    expect(validateDeskJson({ name: 'd', autoUpdate: 'no' })).toHaveLength(1)
  })
})

describe('update lock', () => {
  const now = new Date('2026-09-30T12:00:00Z')

  // A desk_start mid-install must not start the old daemon.
  test('startDaemon refuses while an update holds the lock', () => {
    const opened: string[] = []
    takeUpdateLock(new Date())
    expect(startDaemon((root) => opened.push(root))).toEqual({
      updating: true,
    })
    expect(opened).toEqual([])
    releaseUpdateLock()
    expect(updateLockHeld()).toBe(false)
  })

  test('with no daemon and no update, startDaemon opens one rex window', () => {
    const opened: string[] = []
    expect(startDaemon((root) => opened.push(root))).toEqual({})
    expect(opened).toHaveLength(1)
  })

  test('a lock older than 10 minutes is stale and no longer blocks', () => {
    takeUpdateLock(now)
    expect(updateLockHeld(new Date(now.getTime() + 9 * 60_000))).toBe(true)
    expect(updateLockHeld(new Date(now.getTime() + 10 * 60_000))).toBe(false)
  })
})
