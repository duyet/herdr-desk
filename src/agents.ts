import { claudeReader } from './sessions/claude'
import { codexReader } from './sessions/codex'
import { geminiReader } from './sessions/gemini'
import { grokReader } from './sessions/grok'
import type { SessionReader } from './sessions/types'

/**
 * What the desk needs to know about one coding-agent kind it can start.
 *
 * `launch` is the argv that starts the agent in a terminal with its first
 * prompt already given, so nothing has to wait for the agent's UI to be ready
 * before typing into it. `yolo` is the config's `permission: "yolo"`.
 */
type AgentKindSpec = {
  launch: (prompt: string, yolo: boolean) => string[]
  /** Reads this agent's own transcripts into the session index. */
  transcripts?: SessionReader
}

/** Kinds the desk can start, each checked against the agent's own `--help`. */
export const AGENT_KINDS = {
  claude: {
    launch: (prompt, yolo) => [
      'claude',
      ...(yolo ? ['--dangerously-skip-permissions'] : []),
      prompt,
    ],
    transcripts: claudeReader,
  },
  codex: {
    launch: (prompt, yolo) => [
      'codex',
      ...(yolo ? ['--dangerously-bypass-approvals-and-sandbox'] : []),
      prompt,
    ],
    transcripts: codexReader,
  },
  opencode: {
    launch: (prompt, yolo) => [
      'opencode',
      ...(yolo ? ['--auto'] : []),
      '--prompt',
      prompt,
    ],
  },
} satisfies Record<string, AgentKindSpec>

export type AgentKind = keyof typeof AGENT_KINDS

export function isAgentKind(name: string): name is AgentKind {
  return Object.hasOwn(AGENT_KINDS, name)
}

export function agentKindNames(): AgentKind[] {
  return Object.keys(AGENT_KINDS) as AgentKind[]
}

/** Session readers for every agent whose transcripts the desk can index. */
export function transcriptReaders(): SessionReader[] {
  return [claudeReader, codexReader, geminiReader, grokReader]
}

/**
 * First ladder rung the desk can start. Command rungs and unknown names are
 * skipped; a ladder with none throws before any worktree is opened, naming the
 * rungs, instead of failing inside the terminal.
 */
export function launchKind(ladder: string[]): AgentKind {
  for (const rung of ladder) {
    const name = rung.trim()
    if (isAgentKind(name)) return name
  }
  throw new Error(
    `agent ladder [${ladder.join(', ')}] has no agent kind the desk can start; use one of: ${agentKindNames().join(', ')}`,
  )
}

/** The argv that starts `kind` with `prompt` under the config's permission. */
export function launchArgv(
  kind: AgentKind,
  prompt: string,
  permission: string,
): string[] {
  const spec: AgentKindSpec = AGENT_KINDS[kind]
  return spec.launch(prompt, permission === 'yolo')
}
