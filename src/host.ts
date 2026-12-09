import { existsSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

/**
 * What the desk needs from the terminal multiplexer it runs agents in.
 *
 * A workspace is a session the owner has open; its roots are the git roots of
 * the terminals in it, which is how a repo is found to be open. An agent is a
 * terminal the desk started, identified by its `desk:<name>` label, and only
 * listed while its program still runs.
 */
export type Workspace = { id: string; label: string; roots: string[] }

export type Agent = {
  name: string
  id: string
  workspaceId: string
  cwd?: string
}

export type HostState = { workspaces: Workspace[]; agents: Agent[] }

export type StartAgent = {
  workspaceId: string
  name: string
  cwd: string
  argv: string[]
}

export type Ready = { ok: true } | { ok: false; reason: string }

export interface Host {
  /** Whether the multiplexer can be asked at all. */
  ready(): Promise<Ready>
  /** Every open session and every live desk agent, in one read. */
  state(): Promise<HostState>
  /** Start `argv` in `cwd` in a new window of the workspace, without focus. */
  startAgent(opts: StartAgent): Promise<Agent>
  /** Type one line into the agent and press enter. */
  prompt(agent: Agent, line: string): Promise<void>
  closeAgent(agent: Agent): Promise<void>
}

/** Block label prefix that marks a terminal as an agent the desk started. */
export const AGENT_LABEL_PREFIX = 'desk:'

/** The session the daemon runs in. Never a project workspace. */
export const DESK_SESSION = 'desk'

export function agentLabel(name: string): string {
  return `${AGENT_LABEL_PREFIX}${name}`
}

/** The agent name a block label carries, or `undefined` for any other block. */
export function agentNameOf(label: string | undefined): string | undefined {
  if (!label?.startsWith(AGENT_LABEL_PREFIX)) return undefined
  return label.slice(AGENT_LABEL_PREFIX.length) || undefined
}

/** The nearest directory at or above `dir` holding `.git`, else `dir`. */
export function repoRootOf(dir: string, exists = existsSync): string {
  const start = resolve(dir)
  for (let cur = start; ; cur = dirname(cur)) {
    if (exists(join(cur, '.git'))) return cur
    if (dirname(cur) === cur) return start
  }
}

function isWithin(path: string, dir: string): boolean {
  const p = resolve(path)
  const d = resolve(dir)
  return p === d || p.startsWith(d.endsWith(sep) ? d : d + sep)
}

function labelMatches(label: string, token: string): boolean {
  const a = label.trim().toLowerCase()
  const b = token.trim().toLowerCase()
  if (!a || !b) return false
  return a === b || a.startsWith(`${b} `) || a.endsWith(` ${b}`)
}

/**
 * The open session for this repo: one with a terminal in the repo beats one
 * whose label names the desk or the repo folder. The daemon's own session never
 * counts, and no match means the repo is not open.
 */
export function projectWorkspaceForRepo(
  workspaces: Workspace[],
  opts: { repo: string; name?: string },
): Workspace | undefined {
  const want = resolve(opts.repo)
  const folder = want.split(sep).pop() ?? ''
  let best: Workspace | undefined
  let bestScore = 0
  for (const w of workspaces) {
    if (w.label === DESK_SESSION) continue
    let score = 0
    if (w.roots.some((r) => resolve(r) === want)) score = 2
    else if (
      labelMatches(w.label, opts.name ?? '') ||
      labelMatches(w.label, folder)
    )
      score = 1
    if (score > bestScore) {
      best = w
      bestScore = score
    }
  }
  return best
}

/** The live agent holding `name`, wherever it runs. */
export function agentNamed(agents: Agent[], name: string): Agent | undefined {
  return agents.find((a) => a.name === name)
}

/** Live agents whose program runs at or below `path`. */
export function agentsIn(agents: Agent[], path: string): Agent[] {
  return agents.filter((a) => a.cwd !== undefined && isWithin(a.cwd, path))
}

/**
 * The one line typed into an agent. The prompt itself sits in a file: a
 * multi-kilobyte prompt typed into a TUI submits at its first newline.
 */
export function promptLine(path: string): string {
  return `Read ${path} and follow it.`
}
