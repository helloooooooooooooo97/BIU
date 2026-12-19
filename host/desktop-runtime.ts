import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from 'cordis'
import { isOnlineRuntime } from '@biu/host-runtime/data-paths'
import type { HostProfile } from '@biu/host-runtime/runtime'

/**
 * Local desktop host discovery for the `biu` CLI (`~/.biu/desktop-runtime.json`).
 *
 * The record only says *where* the running desktop host listens. It deliberately holds no session
 * token: desktop auth is per-account (`biu login` / browser session), and the built-in terminal
 * receives the requester's token through its PTY env instead.
 */
export interface DesktopRuntimeRecord {
  pid: number
  host: string
  port: number
  updatedAt: number
}

/** Only offline desktop hosts publish discovery; cloud profiles (`cloud-api`, `cloud-worker`, `BIU_ONLINE=1`) never do. */
export function shouldPublishDesktopRuntime(profile: HostProfile, online: boolean = isOnlineRuntime()): boolean {
  if (online) return false
  return profile === 'desktop' || profile === 'all'
}

export function desktopRuntimeFilePath(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = homedir(),
): string {
  const explicit = env.BIU_CLI_RUNTIME_FILE?.trim()
  if (explicit) return explicit
  return join(homeDir, '.biu', 'desktop-runtime.json')
}

/** Atomically write the discovery record with owner-only permissions (dir 0700, file 0600). */
export function writeDesktopRuntimeFile(path: string, record: DesktopRuntimeRecord): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
    chmodSync(path, 0o600)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

export function readDesktopRuntimeFile(path: string): DesktopRuntimeRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DesktopRuntimeRecord> | null
    if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed.pid) || typeof parsed.host !== 'string') return null
    return parsed as DesktopRuntimeRecord
  } catch {
    return null
  }
}

/** Remove the discovery record only when it still belongs to `pid` (never clobber another live host's file). */
export function removeDesktopRuntimeFile(path: string, pid: number = process.pid): boolean {
  const current = readDesktopRuntimeFile(path)
  if (!current || current.pid !== pid) return false
  try {
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}

export interface DesktopRuntimeDiscoveryOptions {
  profile: HostProfile
  online?: boolean
  env?: Record<string, string | undefined>
  homeDir?: string
  pid?: number
  now?: () => number
  proc?: Pick<NodeJS.Process, 'once' | 'off'>
}

/**
 * Publish `~/.biu/desktop-runtime.json` on `http/ready` and remove it on `ctx.fiber.dispose()` /
 * process exit. Returns a disposer; a no-op for cloud profiles.
 */
export function installDesktopRuntimeDiscovery(ctx: Context, opts: DesktopRuntimeDiscoveryOptions): () => void {
  if (!shouldPublishDesktopRuntime(opts.profile, opts.online ?? isOnlineRuntime())) return () => {}
  const path = desktopRuntimeFilePath(opts.env ?? process.env, opts.homeDir ?? homedir())
  const pid = opts.pid ?? process.pid
  const now = opts.now ?? Date.now
  const proc = opts.proc ?? process
  let published = false

  const cleanup = () => {
    if (!published) return
    published = false
    removeDesktopRuntimeFile(path, pid)
  }

  const offReady = ctx.on('http/ready', ({ port }) => {
    if (!Number.isInteger(port) || port <= 0) return
    try {
      writeDesktopRuntimeFile(path, { pid, host: `http://127.0.0.1:${port}`, port, updatedAt: now() })
      published = true
    } catch (error) {
      ctx.logger('boot').warn(`could not write desktop runtime discovery file: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  const onExit = () => cleanup()
  proc.once('exit', onExit)
  const offEffect = ctx.effect(() => () => {
    cleanup()
  }, 'desktop-runtime-discovery')

  return () => {
    offReady()
    proc.off('exit', onExit)
    offEffect()
    cleanup()
  }
}
