import { join } from 'node:path'
import type { Agent, Host, HostState, Ready, StartAgent } from './host'
import { agentLabel, agentNameOf, DESK_SESSION, repoRootOf } from './host'

/** The `rex` CLI. Every call refuses to start a server that is not running. */
export function rexBin(): string {
  return process.env.REX_BIN ?? 'rex'
}

const GLOBAL = ['--autostart=false']

/** Any argument longer than this is summarised instead of echoed. */
const MAX_ARG_ECHO = 120
/** Cap on captured child output kept in an error. */
const MAX_OUTPUT_ECHO = 400

/**
 * Render argv for an error message without inlining bulk text, so a failed
 * call never copies a prompt into the run ledger or a notice.
 */
export function summarizeArgv(args: string[]): string {
  return args
    .map((a) => (a.length > MAX_ARG_ECHO ? `<${a.length} chars elided>` : a))
    .join(' ')
}

function clip(text: string, max = MAX_OUTPUT_ECHO): string {
  const t = text.trim()
  return t.length > max ? `${t.slice(0, max)}… (${t.length} chars)` : t
}

/**
 * One read of the server: every session, its blocks, and what each terminal
 * runs where. A script needs `session.attach` before `list_blocks` answers for
 * any session but its own.
 */
export const SNAPSHOT_LUA = `
local function call(m, a) local r = rex.call(m, a) return r end
local out = {}
for _, s in ipairs((call("session.list") or {}).sessions or {}) do
  rex.call("session.attach", {session_id = s.session_id})
  local blocks = {}
  for _, b in ipairs((call("session.list_blocks", {session_id = s.session_id}) or {}).blocks or {}) do
    local e = {id = b.block_id, label = b.label}
    if b.creator_name == "com.superlogical.terminal" then
      local p = call("block.method", {session_id = s.session_id, block_id = b.block_id, method = "process"})
      if p then
        e.cwd = (p.foreground or {}).cwd or (p.child or {}).cwd
        e.exited = p.last_exit ~= nil
      end
    end
    table.insert(blocks, e)
  end
  table.insert(out, {id = s.session_id, label = s.label, blocks = blocks})
end
return {sessions = out}
`

export function snapshotArgv(): string[] {
  return [...GLOBAL, 'do', '-e', SNAPSHOT_LUA, '--json']
}

export function runArgv(opts: StartAgent): string[] {
  return [
    ...GLOBAL,
    'run',
    '-s',
    opts.workspaceId,
    '--label',
    agentLabel(opts.name),
    '-c',
    opts.cwd,
    '--focus=false',
    '--json',
    '--',
    ...opts.argv,
  ]
}

export function sendArgv(agent: Agent, line: string): string[] {
  return [
    ...GLOBAL,
    'send',
    '-s',
    agent.workspaceId,
    '-b',
    agent.id,
    '--',
    line,
  ]
}

export function enterArgv(agent: Agent): string[] {
  return [
    ...GLOBAL,
    'send-key',
    '-s',
    agent.workspaceId,
    '-b',
    agent.id,
    'enter',
  ]
}

export function closeArgv(agent: Agent): string[] {
  return [...GLOBAL, 'block', 'close', '-s', agent.workspaceId, agent.id]
}

export function whoamiArgv(): string[] {
  return [...GLOBAL, 'whoami', '--json']
}

function record(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}

/** Lua encodes an empty table as `{}`, so a list may arrive as an object. */
function list(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.map(record) : []
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined
}

/** The snapshot as workspaces and live desk agents. */
export function parseSnapshot(
  json: unknown,
  rootOf: (dir: string) => string = repoRootOf,
): HostState {
  const state: HostState = { workspaces: [], agents: [] }
  for (const s of list(record(json).sessions)) {
    const id = str(s.id)
    if (!id) continue
    const roots = new Set<string>()
    for (const b of list(s.blocks)) {
      const cwd = str(b.cwd)
      if (cwd) roots.add(rootOf(cwd))
      const name = agentNameOf(str(b.label))
      const blockId = str(b.id)
      if (name && blockId && b.exited !== true) {
        state.agents.push({ name, id: blockId, workspaceId: id, cwd })
      }
    }
    state.workspaces.push({ id, label: str(s.label) ?? '', roots: [...roots] })
  }
  return state
}

/** The block id `rex run --json` created. */
export function parseRun(json: unknown): string {
  const ids = record(json).block_ids
  const id = Array.isArray(ids) ? str(ids[0]) : undefined
  if (!id)
    throw new Error(`rex run: no block id in ${clip(JSON.stringify(json))}`)
  return id
}

export type RexRunner = (args: string[]) => Promise<string>

/** Run `rex`, returning stdout, or throw with the argv summarised. */
export function rexRunner(bin = rexBin()): RexRunner {
  return async (args) => {
    const proc = Bun.spawn([bin, ...args], { stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (exit !== 0) {
      throw new Error(
        `rex ${summarizeArgv(args)} failed (${exit}): ${clip(stderr || stdout)}`,
      )
    }
    return stdout
  }
}

function json(text: string, args: string[]): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`rex ${summarizeArgv(args)}: not JSON: ${clip(text)}`)
  }
}

export function rexHost(run: RexRunner = rexRunner()): Host {
  return {
    async ready(): Promise<Ready> {
      try {
        await run(whoamiArgv())
        return { ok: true }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { ok: false, reason: `rex is not running: ${msg}` }
      }
    },
    async state() {
      const args = snapshotArgv()
      return parseSnapshot(json(await run(args), args))
    },
    async startAgent(opts) {
      const args = runArgv(opts)
      const id = parseRun(json(await run(args), args))
      return {
        name: opts.name,
        id,
        workspaceId: opts.workspaceId,
        cwd: opts.cwd,
      }
    },
    async prompt(agent, line) {
      await run(sendArgv(agent, line))
      await run(enterArgv(agent))
    },
    async closeAgent(agent) {
      await run(closeArgv(agent))
    },
  }
}

export function lsArgv(): string[] {
  return [...GLOBAL, 'ls', '--json']
}

/** The id of the session the daemon runs in, from `rex ls --json`. */
export function deskSessionId(lsJson: unknown): string | undefined {
  const hit = list(record(lsJson).sessions).find(
    (s) => s.label === DESK_SESSION,
  )
  return hit ? str(hit.session_id) : undefined
}

/**
 * The daemon as one window of the `desk` session: a new window when the
 * session exists, otherwise the session itself.
 */
export function daemonArgv(root: string, sessionId?: string): string[] {
  const command = ['--', join(root, 'bin', 'desk'), 'daemon']
  return sessionId
    ? [
        ...GLOBAL,
        'window',
        'new',
        'daemon',
        '-s',
        sessionId,
        '-c',
        root,
        '--focus=false',
        ...command,
      ]
    : [
        ...GLOBAL,
        'new',
        DESK_SESSION,
        '--window',
        'daemon',
        '-c',
        root,
        ...command,
      ]
}

/** Open the daemon's window in rex. Throws with rex's own reason. */
export function startDaemonWindow(root: string, bin = rexBin()): void {
  const ls = Bun.spawnSync([bin, ...lsArgv()], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (ls.exitCode !== 0) {
    throw new Error(`rex ls failed: ${clip(ls.stderr.toString())}`)
  }
  const args = daemonArgv(
    root,
    deskSessionId(json(ls.stdout.toString(), lsArgv())),
  )
  const started = Bun.spawnSync([bin, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (started.exitCode !== 0) {
    throw new Error(
      `rex ${summarizeArgv(args)} failed: ${clip(started.stderr.toString())}`,
    )
  }
}
