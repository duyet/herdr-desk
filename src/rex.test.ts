import { describe, expect, test } from 'bun:test'
import {
  closeArgv,
  daemonArgv,
  deskSessionId,
  enterArgv,
  lsArgv,
  parseRun,
  parseSnapshot,
  rexHost,
  runArgv,
  sendArgv,
  snapshotArgv,
  summarizeArgv,
} from './rex'

const agent = { name: 'mgr', id: 'block:b1', workspaceId: 'session:s1' }

describe('rex command contracts', () => {
  test('the daemon opens the desk session when there is none', () => {
    expect(daemonArgv('/opt/hd')).toEqual([
      '--autostart=false',
      'new',
      'desk',
      '--window',
      'daemon',
      '-c',
      '/opt/hd',
      '--',
      '/opt/hd/bin/desk',
      'daemon',
    ])
  })

  test('the daemon joins the desk session as an unfocused window when it exists', () => {
    expect(daemonArgv('/opt/hd', 'session:d')).toEqual([
      '--autostart=false',
      'window',
      'new',
      'daemon',
      '-s',
      'session:d',
      '-c',
      '/opt/hd',
      '--focus=false',
      '--',
      '/opt/hd/bin/desk',
      'daemon',
    ])
  })

  test('rex ls --json finds the desk session by its label', () => {
    expect(lsArgv()).toEqual(['--autostart=false', 'ls', '--json'])
    // The shape `rex ls --json` printed on 2026-12-09.
    const ls = {
      sessions: [
        { session_id: 'session:a', label: 'AnyRouterHQ' },
        { session_id: 'session:d', label: 'desk' },
      ],
    }
    expect(deskSessionId(ls)).toBe('session:d')
    expect(deskSessionId({ sessions: [ls.sessions[0]] })).toBeUndefined()
  })

  test('rex run starts the agent unfocused, labelled, in its cwd', () => {
    expect(
      runArgv({
        workspaceId: 'session:s1',
        name: 'mgr',
        cwd: '/w/desk-x',
        argv: ['claude', 'Read /r/prompt.md and follow it.'],
      }),
    ).toEqual([
      '--autostart=false',
      'run',
      '-s',
      'session:s1',
      '--label',
      'desk:mgr',
      '-c',
      '/w/desk-x',
      '--focus=false',
      '--json',
      '--',
      'claude',
      'Read /r/prompt.md and follow it.',
    ])
  })

  test('rex send types the line after --, then send-key presses enter', () => {
    expect(sendArgv(agent, '-x')).toEqual([
      '--autostart=false',
      'send',
      '-s',
      'session:s1',
      '-b',
      'block:b1',
      '--',
      '-x',
    ])
    expect(enterArgv(agent)).toEqual([
      '--autostart=false',
      'send-key',
      '-s',
      'session:s1',
      '-b',
      'block:b1',
      'enter',
    ])
  })

  test('rex block close names the session and the block', () => {
    expect(closeArgv(agent)).toEqual([
      '--autostart=false',
      'block',
      'close',
      '-s',
      'session:s1',
      'block:b1',
    ])
  })

  test('the snapshot is one rex do script that attaches before listing', () => {
    const argv = snapshotArgv()
    expect(argv.slice(0, 3)).toEqual(['--autostart=false', 'do', '-e'])
    expect(argv.at(-1)).toBe('--json')
    const lua = argv[3] ?? ''
    expect(lua.indexOf('session.attach')).toBeLessThan(
      lua.indexOf('session.list_blocks'),
    )
  })
})

describe('parseSnapshot', () => {
  const roots: Record<string, string> = {
    '/r/app/src': '/r/app',
    '/home/u': '/home/u',
    '/w/desk-x': '/w/desk-x',
  }
  const rootOf = (d: string) => roots[d] ?? d

  test('sessions become workspaces rooted at their terminals', () => {
    const state = parseSnapshot(
      {
        sessions: [
          {
            id: 'session:s1',
            label: 'app',
            blocks: [
              {
                id: 'block:a',
                label: 'shell',
                cwd: '/r/app/src',
                exited: false,
              },
              { id: 'block:b', label: 'shell', cwd: '/home/u', exited: false },
            ],
          },
          // Lua writes an empty list as an object.
          { id: 'session:s2', label: 'empty', blocks: {} },
        ],
      },
      rootOf,
    )
    expect(state.workspaces).toEqual([
      { id: 'session:s1', label: 'app', roots: ['/r/app', '/home/u'] },
      { id: 'session:s2', label: 'empty', roots: [] },
    ])
    expect(state.agents).toEqual([])
  })

  test('only desk-labelled terminals whose program still runs are agents', () => {
    const state = parseSnapshot(
      {
        sessions: [
          {
            id: 'session:s1',
            label: 'app',
            blocks: [
              {
                id: 'block:m',
                label: 'desk:mgr',
                cwd: '/w/desk-x',
                exited: false,
              },
              {
                id: 'block:d',
                label: 'desk:done',
                cwd: '/w/desk-y',
                exited: true,
              },
              {
                id: 'block:u',
                label: 'claude',
                cwd: '/r/app/src',
                exited: false,
              },
            ],
          },
        ],
      },
      rootOf,
    )
    expect(state.agents).toEqual([
      {
        name: 'mgr',
        id: 'block:m',
        workspaceId: 'session:s1',
        cwd: '/w/desk-x',
      },
    ])
  })
})

test('parseRun reads the created block, and fails loudly without one', () => {
  expect(parseRun({ window_id: 'window:w', block_ids: ['block:n'] })).toBe(
    'block:n',
  )
  expect(() => parseRun({ block_ids: [] })).toThrow(/no block id/)
})

test('a failed call names the argv without copying a long prompt', () => {
  expect(summarizeArgv(['send', '-b', 'x', 'p'.repeat(500)])).toBe(
    'send -b x <500 chars elided>',
  )
})

describe('rexHost', () => {
  test('a prompt is typed, then submitted', async () => {
    const calls: string[][] = []
    const host = rexHost(async (args) => {
      calls.push(args)
      return ''
    })
    await host.prompt(agent, 'Read /p and follow it.')
    expect(calls.map((c) => c[1])).toEqual(['send', 'send-key'])
  })

  test('a server that cannot be asked is not ready, with the reason', async () => {
    const host = rexHost(async () => {
      throw new Error('rex whoami failed (1): no server')
    })
    const ready = await host.ready()
    expect(ready.ok).toBe(false)
    if (!ready.ok) expect(ready.reason).toContain('no server')
  })

  test('startAgent returns the new block as a live agent', async () => {
    const host = rexHost(async () =>
      JSON.stringify({ window_id: 'window:w', block_ids: ['block:n'] }),
    )
    const started = await host.startAgent({
      workspaceId: 'session:s1',
      name: 'mgr',
      cwd: '/w/desk-x',
      argv: ['claude'],
    })
    expect(started).toEqual({
      name: 'mgr',
      id: 'block:n',
      workspaceId: 'session:s1',
      cwd: '/w/desk-x',
    })
  })
})
