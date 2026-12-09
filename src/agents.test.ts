import { describe, expect, test } from 'bun:test'
import { launchArgv, launchKind, transcriptReaders } from './agents'

describe('launchKind', () => {
  // anyrouter's `kind: "opencode2"` was once passed through verbatim, so
  // every spawn failed. The ladder must skip rungs the desk cannot start.
  test('skips rungs that are not agent kinds the desk can start', () => {
    expect(launchKind(['opencode2', 'anyr claude --yolo', 'claude'])).toBe(
      'claude',
    )
  })

  test('fails loud when no rung is a kind the desk can start', () => {
    expect(() => launchKind(['opencode2'])).toThrow(/opencode2/)
    expect(() => launchKind(['grok'])).toThrow(/claude, codex, opencode/)
  })
})

describe('transcriptReaders', () => {
  // Transcripts are indexed for every agent the machine runs, not only the
  // kinds the desk starts.
  test('cover every agent with a reader', () => {
    expect(transcriptReaders().map((r) => r.agent)).toEqual([
      'claude',
      'codex',
      'gemini',
      'grok',
    ])
  })
})

describe('launchArgv', () => {
  // The prompt rides on the launch, so nothing types into an agent UI that is
  // not ready yet. `yolo` is the only posture that skips approvals.
  test('every kind starts with its first prompt', () => {
    for (const kind of ['claude', 'codex', 'opencode'] as const) {
      expect(launchArgv(kind, 'Read /p and follow it.', 'default')).toContain(
        'Read /p and follow it.',
      )
    }
  })

  test('only yolo skips approvals', () => {
    expect(launchArgv('claude', 'p', 'yolo')).toContain(
      '--dangerously-skip-permissions',
    )
    expect(launchArgv('claude', 'p', 'default')).not.toContain(
      '--dangerously-skip-permissions',
    )
    expect(launchArgv('opencode', 'p', 'yolo')).toContain('--auto')
  })
})
