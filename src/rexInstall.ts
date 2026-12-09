import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { rexBin } from './rex'

const BEGIN = '-- BEGIN herdr-desk (managed by: bin/desk rex-install)'
const END = '-- END herdr-desk'

/** The init.lua rex reads: `REX_CONFIG`, else the XDG config dir. */
export function rexConfigPath(env = process.env): string {
  if (env.REX_CONFIG) return env.REX_CONFIG
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(base, 'rex', 'init.lua')
}

function luaString(s: string): string {
  return JSON.stringify(s)
}

/** The marked block that loads this checkout's actions. */
export function initBlock(root: string): string {
  return [
    BEGIN,
    `dofile(${luaString(join(root, 'rex', 'desk.lua'))}).setup({ root = ${luaString(root)} })`,
    END,
  ].join('\n')
}

/**
 * `text` with the desk block in it: replaced in place when present, appended
 * when not. Running it twice changes nothing the second time.
 */
export function patchInit(text: string, block: string): string {
  const start = text.indexOf(BEGIN)
  const end = start === -1 ? -1 : text.indexOf(END, start)
  if (start !== -1 && end !== -1) {
    return text.slice(0, start) + block + text.slice(end + END.length)
  }
  if (!text) return `${block}\n`
  return `${text}${text.endsWith('\n') ? '' : '\n'}\n${block}\n`
}

export type InstallResult = {
  path: string
  changed: boolean
  /** `rex config check` output, and whether it passed. */
  check: { ok: boolean; output: string }
}

export function rexInstall(
  root: string,
  path = rexConfigPath(),
): InstallResult {
  const before = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const after = patchInit(before, initBlock(root))
  const changed = after !== before
  if (changed) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, after)
  }
  const r = Bun.spawnSync([rexBin(), 'config', 'check', path], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    path,
    changed,
    check: {
      ok: r.exitCode === 0,
      output: `${r.stdout.toString()}${r.stderr.toString()}`.trim(),
    },
  }
}
