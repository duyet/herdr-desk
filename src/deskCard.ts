import { connect } from 'node:net'
import { basename, resolve } from 'node:path'
import { findConfigPath, type LoadedDesk, loadDeskConfig } from './config'
import { cronNext } from './cron'
import { daemonPid } from './daemon'
import { describeJob } from './describe'
import { resolveConfig } from './layers'
import { describePause, loadPaused, pausedNow } from './pause'
import { scheduleLabel } from './schedule'
import { textTable } from './table'

/**
 * The desk card: one repo's scheduled work, on one screen.
 *
 * It reads and prints what is true about the repo's desk and starts nothing, so
 * it is safe to run from a shell, a key binding or a script.
 */

/** Port `herdr-desk serve` binds. One definition; `cli.ts serve` imports it. */
export const DEFAULT_DASHBOARD_PORT = 8787

/** Canonical dashboard URL for a port. Not a promise that anything is there. */
export function dashboardUrl(port = DEFAULT_DASHBOARD_PORT): string {
  return `http://127.0.0.1:${port}/`
}

/** Whether a TCP connect to the dashboard port succeeds. */
export type PortProbe = (port: number) => Promise<boolean>

/**
 * Is anything listening on the dashboard port?
 *
 * TCP only, on purpose. A `GET /` would render the whole dashboard, which is
 * precisely the expensive work this card is asking about. The result is
 * reported as "listening", never as "the desk is up": a listener on that port is
 * all a connect proves, and nothing more is claimed about what it is.
 */
export const tcpProbe: PortProbe = (port) =>
  new Promise<boolean>((done) => {
    const socket = connect({ host: '127.0.0.1', port })
    const finish = (ok: boolean) => {
      socket.destroy()
      done(ok)
    }
    socket.setTimeout(1000, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })

/** Everything the card prints. Nothing here is a promise about anything. */
export type DeskCardData = {
  /** The directory the desk config is looked for in. */
  repo: string
  /** `null` when this repo has no desk config at all. */
  desk: LoadedDesk | null
  /** The file the config was read from, or `null` when there is none. */
  configPath: string | null
  /** Why the config could not be loaded, when there is one and it is broken. */
  configError?: string
  /** Origin path of every layer that contributed, in precedence order. */
  layers: string[]
  daemonPid: number | null
  /** Next fire for one of this repo's jobs. */
  nextFire: (task: string) => Date | null
  /** Set when this repo's job is paused right now, else `undefined`. */
  paused: (task: string) => string | undefined
  port: number
  /** `null` until a probe runs, or when the probe was skipped. */
  dashboardUp: boolean | null
}

export type CardOptions = {
  /** `--repo`. Wins over `cwd`. */
  repo?: string
  cwd?: string
  /** Omit to skip the probe entirely; the card then says "not checked". */
  probe?: PortProbe | null
  port?: number
  now?: Date
  /** Test seam for the daemon pid. */
  pid?: number | null
}

/**
 * Assemble everything the card prints.
 *
 * A config that exists but does not load is reported as an error, not as an
 * absent config. Those are different problems — broken versus unscheduled — and
 * a card that said "no config" about a repo holding a malformed
 * `.herdr-desk.json` would be lying about the reason.
 */
export function collectCard(opts: CardOptions = {}): DeskCardData {
  const repo = resolve(opts.repo ?? opts.cwd ?? process.cwd())
  const now = opts.now ?? new Date()

  let desk: LoadedDesk | null = null
  let configError: string | undefined
  const configPath = findConfigPath(repo)
  if (configPath) {
    try {
      desk = loadDeskConfig(repo)
    } catch (err) {
      configError = err instanceof Error ? err.message : String(err)
    }
  }

  // `resolveConfig` rather than the desk: it reports each layer's origin even
  // when the repo's own file is the one that failed to parse, which is exactly
  // the case where "where did this come from" is the question being asked.
  const layers = resolveConfig(repo).sources.map((s) => s.origin)
  const paused = loadPaused()

  return {
    repo,
    desk,
    configPath,
    configError,
    layers,
    daemonPid: opts.pid === undefined ? daemonPid() : opts.pid,
    nextFire: (task) => {
      const t = desk?.tasks.find((x) => x.id === task)
      if (!t) return null
      return (
        t.crons
          .map((expr) => cronNext(expr, now))
          .filter((d): d is Date => d !== null)
          .sort((a, b) => a.getTime() - b.getTime())[0] ?? null
      )
    },
    paused: (task) => {
      if (!desk?.tasks.some((x) => x.id === task)) return undefined
      const hold = pausedNow(paused, repo, task, now)
      // `describePause` is the same wording `status` prints, so a job reads as
      // paused in the card and on the dashboard with one phrase.
      return hold ? describePause(hold) : undefined
    },
    port: opts.port ?? DEFAULT_DASHBOARD_PORT,
    dashboardUp: null,
  }
}

/** Run the probe, keeping a probe failure from taking the card down with it. */
export async function withProbe(
  data: DeskCardData,
  probe: PortProbe,
): Promise<DeskCardData> {
  try {
    return { ...data, dashboardUp: await probe(data.port) }
  } catch {
    return { ...data, dashboardUp: null }
  }
}

function tildify(path: string): string {
  const home = process.env.HOME
  return home && path.startsWith(`${home}/`)
    ? `~${path.slice(home.length)}`
    : path
}

function jobRows(data: DeskCardData): string[][] {
  if (!data.desk) return []
  return data.desk.tasks.map((t) => {
    const hold = data.paused(t.id)
    const next = data.nextFire(t.id)
    return [
      t.id,
      t.agent.ladder.join(' > '),
      t.agent.permission,
      scheduleLabel(t.crons),
      hold
        ? `paused: ${hold}`
        : next
          ? next.toISOString().slice(0, 16).replace('T', ' ')
          : 'no cron',
      String(t.maxChildren ?? 5),
    ]
  })
}

/**
 * Render the card.
 *
 * Rules the text is built around:
 *
 * - **Nothing is claimed that was not observed.** The dashboard line prints the
 *   canonical URL either way and states plainly whether anything is listening
 *   plus the command that starts it, instead of handing over a link that
 *   answers 404.
 * - **An unconfigured repo says so, naming the directory that was checked.**
 *   Silence, or a guessed path, is the #97 shape: a repo that looks absent for
 *   a reason that is not the real one.
 * - **Commands are printed, not run.** The card reads. It starts nothing and
 *   fires no job.
 */
export function renderCard(data: DeskCardData): string {
  const { repo } = data
  const lines: string[] = []

  const name = data.desk?.name ?? basename(repo)
  lines.push(`desk  ${name}  ${tildify(repo)}`)

  lines.push('')
  if (data.configError) {
    lines.push(`config  ${data.configPath} — unreadable`)
    for (const l of data.configError.split('\n')) lines.push(`  ${l}`)
  } else if (data.desk && data.configPath) {
    lines.push(`config  ${data.configPath}`)
    lines.push(
      textTable(['JOB', 'AGENT', 'PERM', 'CRON', 'NEXT', 'MAX'], jobRows(data)),
    )
    // Below the table, not in it: these sentences are long, and a padded table
    // column would wrap them into something unreadable in an 80-column terminal.
    for (const t of data.desk.tasks) {
      lines.push(`  ${t.id}  ${describeJob(repo, t)}`)
    }
    if (data.layers.length > 1) {
      lines.push('layers')
      for (const origin of data.layers) lines.push(`  ${origin}`)
    }
  } else {
    lines.push(`config  none in ${repo}`)
    lines.push('  this repo is not scheduled; add a .herdr-desk.json, then run')
    lines.push(
      '  `herdr-desk config explain --repo <dir>` to see what it picked up',
    )
  }

  lines.push('')
  const url = dashboardUrl(data.port)
  if (data.dashboardUp === true) {
    lines.push(`dashboard  ${url}  (listening)`)
  } else if (data.dashboardUp === false) {
    lines.push(
      `dashboard  ${url}  (nothing listening — start it: herdr-desk serve)`,
    )
  } else {
    lines.push(`dashboard  ${url}  (not checked)`)
  }
  lines.push(
    `daemon     ${data.daemonPid ? `running (pid ${data.daemonPid})` : 'stopped'}`,
  )

  lines.push('')
  lines.push('next')
  lines.push(`  herdr-desk config explain --repo ${repo}`)
  lines.push('  herdr-desk status')
  lines.push('  herdr-desk scan')

  return lines.join('\n')
}

/**
 * The card for one repo: `--repo`, else the current directory.
 *
 * Probes the dashboard port unless `probe` is `null`.
 */
export async function deskCard(opts: CardOptions = {}): Promise<string> {
  const data = collectCard(opts)
  if (opts.probe === null) return renderCard(data)
  return renderCard(await withProbe(data, opts.probe ?? tcpProbe))
}
