import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { Service, type Context } from 'cordis'
import type { SpawnRequest } from '../subprocess/index.ts'
import { dataHome } from '@biu/host-runtime/data-paths'
import { resolveExecutionRoot } from '@biu/host-runtime/cloud-folders'
import {
  assertSandboxDriverAllowed,
  getRuntimePolicy,
  isContainerSandboxEnabled,
  type SandboxDriverKind,
} from '@biu/host-runtime/runtime'

export type SandboxDriver = SandboxDriverKind

export interface WrappedSpawn extends SpawnRequest {
  argv: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  driver: SandboxDriver
}

export interface SandboxResourceLimits {
  enabled: boolean
  /** Max virtual/address-space memory in MiB (`RLIMIT_AS`). 0 disables this limit. */
  maxMemMb: number
  /** Max user processes (`RLIMIT_NPROC`). 0 disables this limit. */
  maxProcs: number
  /** Max open file descriptors (`RLIMIT_NOFILE`). 0 disables this limit. */
  maxNofile: number
  /** Max CPU time in seconds (`RLIMIT_CPU`). 0 disables this limit. */
  maxCpuSec: number
}

export const DEFAULT_SANDBOX_LIMITS: Readonly<SandboxResourceLimits> = {
  enabled: true,
  maxMemMb: 1024,
  maxProcs: 128,
  maxNofile: 256,
  maxCpuSec: 300,
}

export interface SandboxBuildOptions {
  root: string
  cwd: string
  argv: string[]
  env?: NodeJS.ProcessEnv
  allowNetwork?: boolean
  dataRoot?: string
  tmpfsSizeBytes?: number
  limits?: Partial<SandboxResourceLimits>
}

const VIRTUAL_WORKSPACE = '/workspace'
const DEFAULT_SAFE_PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
export const DEFAULT_BWRAP_TMPFS_SIZE_BYTES = 256 * 1024 * 1024
const MIN_BWRAP_TMPFS_SIZE_BYTES = 1024 * 1024
const REALPATH_CACHE_MAX = 512
const BWRAP_RO_BINDS = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/etc/alternatives',
  '/etc/ssl',
  '/etc/ca-certificates',
]
const BWRAP_NET_RO_BINDS = ['/etc/resolv.conf', '/etc/hosts']

let cachedBwrapBin: string | null | undefined
let cachedBwrapUsable: boolean | undefined
let cachedSeatbeltBin: string | null | undefined
let cachedPrlimitBin: string | null | undefined
const roBindExistsCache = new Map<string, boolean>()
const realpathCache = new Map<string, string | null>()

function parseNonNegativeInt(raw: string | number | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(num) || num < 0) return fallback
  return Math.floor(num)
}

export function resolveSandboxResourceLimits(
  env: NodeJS.ProcessEnv = process.env,
  override?: Partial<SandboxResourceLimits>,
): SandboxResourceLimits {
  const rawEnabled = String(env.BIU_SANDBOX_LIMITS ?? '').trim().toLowerCase()
  const envEnabled = !(rawEnabled === '0' || rawEnabled === 'false' || rawEnabled === 'off')
  return {
    enabled: override?.enabled ?? envEnabled,
    maxMemMb: parseNonNegativeInt(override?.maxMemMb ?? env.BIU_SANDBOX_MAX_MEM_MB, DEFAULT_SANDBOX_LIMITS.maxMemMb),
    maxProcs: parseNonNegativeInt(override?.maxProcs ?? env.BIU_SANDBOX_MAX_PROCS, DEFAULT_SANDBOX_LIMITS.maxProcs),
    maxNofile: parseNonNegativeInt(override?.maxNofile ?? env.BIU_SANDBOX_MAX_NOFILE, DEFAULT_SANDBOX_LIMITS.maxNofile),
    maxCpuSec: parseNonNegativeInt(override?.maxCpuSec ?? env.BIU_SANDBOX_MAX_CPU_SEC, DEFAULT_SANDBOX_LIMITS.maxCpuSec),
  }
}

export function parseTmpfsSizeBytes(raw: string | number | undefined): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0
      ? Math.max(MIN_BWRAP_TMPFS_SIZE_BYTES, Math.floor(raw))
      : DEFAULT_BWRAP_TMPFS_SIZE_BYTES
  }
  const text = String(raw ?? '').trim().toLowerCase()
  if (!text) return DEFAULT_BWRAP_TMPFS_SIZE_BYTES
  const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib)?$/i.exec(text)
  if (!match) return DEFAULT_BWRAP_TMPFS_SIZE_BYTES
  const value = Number(match[1])
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_BWRAP_TMPFS_SIZE_BYTES
  const unit = match[2] ?? 'b'
  const mult =
    unit === 'g' || unit === 'gb' || unit === 'gib'
      ? 1024 * 1024 * 1024
      : unit === 'm' || unit === 'mb' || unit === 'mib'
        ? 1024 * 1024
        : unit === 'k' || unit === 'kb' || unit === 'kib'
          ? 1024
          : 1
  return Math.max(MIN_BWRAP_TMPFS_SIZE_BYTES, Math.floor(value * mult))
}

function resolveTmpfsSizeBytes(override?: number): number {
  if (override !== undefined) return parseTmpfsSizeBytes(override)
  return parseTmpfsSizeBytes(process.env.BIU_SANDBOX_TMPFS_SIZE)
}

export function clearSandboxProbeCache() {
  cachedBwrapBin = undefined
  cachedBwrapUsable = undefined
  cachedSeatbeltBin = undefined
  cachedPrlimitBin = undefined
  roBindExistsCache.clear()
  realpathCache.clear()
}

function cachedRoBindExists(p: string, probe: (path: string) => boolean = existsSync): boolean {
  const hit = roBindExistsCache.get(p)
  if (hit !== undefined) return hit
  const exists = probe(p)
  roBindExistsCache.set(p, exists)
  return exists
}

function cachedRealpath(
  abs: string,
  cacheMissing: boolean,
  probe: (path: string) => string = realpathSync,
): string | null {
  if (realpathCache.has(abs)) return realpathCache.get(abs) ?? null
  try {
    const resolved = probe(abs)
    if (realpathCache.size >= REALPATH_CACHE_MAX) {
      const oldest = realpathCache.keys().next().value
      if (oldest !== undefined) realpathCache.delete(oldest)
    }
    realpathCache.set(abs, resolved)
    return resolved
  } catch {
    if (cacheMissing) {
      if (realpathCache.size >= REALPATH_CACHE_MAX) {
        const oldest = realpathCache.keys().next().value
        if (oldest !== undefined) realpathCache.delete(oldest)
      }
      realpathCache.set(abs, null)
    }
    return null
  }
}

function findBinary(name: string, candidates: string[]): string | null {
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  if (process.platform === 'win32') return null
  try {
    const out = execFileSync('which', [name], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim()
    return out || null
  } catch {
    return null
  }
}

function bwrapBinary(): string | null {
  if (cachedBwrapBin === undefined) {
    cachedBwrapBin = process.platform === 'linux' ? findBinary('bwrap', ['/usr/bin/bwrap', '/bin/bwrap']) : null
  }
  return cachedBwrapBin
}

/**
 * Probes whether `bwrap` can actually create isolated namespaces on the current Linux kernel/container.
 * Inside unprivileged Docker/OCI containers, default seccomp/AppArmor profiles often block `unshare`/`clone`
 * with `EPERM`, so probing once avoids failing every agent shell invocation at runtime.
 */
export function probeBwrapUsable(
  bin: string,
  execProbe: (binary: string, args: string[]) => void = (binary, args) => {
    execFileSync(binary, args, { stdio: 'ignore', timeout: 1_500 })
  },
): boolean {
  if (!bin) return false
  try {
    execProbe(bin, ['--unshare-pid', '--ro-bind', '/', '/', '--', '/bin/true'])
    return true
  } catch {
    return false
  }
}

function bwrapUsable(): boolean {
  const bin = bwrapBinary()
  if (!bin) return false
  if (cachedBwrapUsable === undefined) {
    cachedBwrapUsable = probeBwrapUsable(bin)
  }
  return cachedBwrapUsable
}

function seatbeltBinary(): string | null {
  if (cachedSeatbeltBin === undefined) {
    cachedSeatbeltBin = process.platform === 'darwin' ? findBinary('sandbox-exec', ['/usr/bin/sandbox-exec']) : null
  }
  return cachedSeatbeltBin
}

function prlimitBinary(): string | null {
  if (cachedPrlimitBin === undefined) {
    cachedPrlimitBin = process.platform === 'linux' ? findBinary('prlimit', ['/usr/bin/prlimit', '/bin/prlimit']) : null
  }
  return cachedPrlimitBin
}

/**
 * Wrap a sandboxed command with OS-level hard resource quotas (`RLIMIT_AS`, `RLIMIT_NPROC`,
 * `RLIMIT_NOFILE`, `RLIMIT_CPU`) so runaway memory allocations or fork bombs cannot starve the host.
 * Uses `prlimit` on Linux when available, falling back to POSIX `/bin/sh -c 'ulimit ...; exec "$@"'`.
 */
export function wrapArgvWithResourceLimits(
  argv: string[],
  opts: {
    platform: 'linux' | 'darwin'
    limits?: SandboxResourceLimits
    prlimitBin?: string | null
  },
): string[] {
  if (argv.length === 0) return argv
  const limits = opts.limits ?? resolveSandboxResourceLimits()
  if (!limits.enabled) return argv

  if (opts.platform === 'linux') {
    if (opts.prlimitBin) {
      const flags: string[] = []
      if (limits.maxMemMb > 0) flags.push(`--as=${limits.maxMemMb * 1024 * 1024}`)
      if (limits.maxProcs > 0) flags.push(`--nproc=${limits.maxProcs}`)
      if (limits.maxNofile > 0) flags.push(`--nofile=${limits.maxNofile}`)
      if (limits.maxCpuSec > 0) flags.push(`--cpu=${limits.maxCpuSec}`)
      if (flags.length === 0) return argv
      return [opts.prlimitBin, ...flags, '--', ...argv]
    }
    const clauses: string[] = []
    if (limits.maxMemMb > 0) clauses.push(`ulimit -v ${limits.maxMemMb * 1024} 2>/dev/null || true`)
    if (limits.maxProcs > 0) clauses.push(`ulimit -u ${limits.maxProcs} 2>/dev/null || true`)
    if (limits.maxNofile > 0) clauses.push(`ulimit -n ${limits.maxNofile} 2>/dev/null || true`)
    if (limits.maxCpuSec > 0) clauses.push(`ulimit -t ${limits.maxCpuSec} 2>/dev/null || true`)
    if (clauses.length === 0) return argv
    return ['/bin/sh', '-c', `${clauses.join('; ')}; exec "$@"`, '--', ...argv]
  }

  // macOS (`sandbox-exec`) lacks PID/user namespaces (so per-UID RLIMIT_NPROC counts all host desktop
  // processes) and XNU rejects RLIMIT_AS/RLIMIT_DATA with EINVAL. Enforce the macOS-safe hard quotas
  // (open files & CPU time) gracefully via POSIX ulimit.
  const clauses: string[] = []
  if (limits.maxNofile > 0) clauses.push(`ulimit -n ${limits.maxNofile} 2>/dev/null || true`)
  if (limits.maxCpuSec > 0) clauses.push(`ulimit -t ${limits.maxCpuSec} 2>/dev/null || true`)
  if (clauses.length === 0) return argv
  return ['/bin/sh', '-c', `${clauses.join('; ')}; exec "$@"`, '--', ...argv]
}

export interface SandboxPluginConfig {
  /** 显式指定沙箱驱动（优先于 `BIU_SANDBOX_DRIVER` 环境变量）。 */
  driver?: SandboxDriver
  /** 是否允许沙箱内访问网络（优先于 `BIU_SANDBOX_NET=1` 环境变量）。 */
  allowNetwork?: boolean
  /** 覆盖数据根目录（默认 `dataHome()`）。 */
  dataRoot?: string
}

function sandboxAllowNetwork(configured?: boolean): boolean {
  if (typeof configured === 'boolean') return configured
  return process.env.BIU_SANDBOX_NET === '1'
}

export function resolveSandboxDriver(
  sandboxRequired = getRuntimePolicy().sandboxPolicy === 'required',
  configuredOverride?: SandboxDriver,
  opts?: {
    platform?: NodeJS.Platform
    bwrapAvailable?: boolean
    seatbeltAvailable?: boolean
    containerSandbox?: boolean
  },
): SandboxDriver {
  const platform = opts?.platform ?? process.platform
  const hasBwrap = opts?.bwrapAvailable ?? (platform === 'linux' && bwrapUsable())
  const hasSeatbelt = opts?.seatbeltAvailable ?? (platform === 'darwin' && Boolean(seatbeltBinary()))
  const containerSandbox = opts?.containerSandbox ?? isContainerSandboxEnabled(process.env)
  const configured = (configuredOverride ?? process.env.BIU_SANDBOX_DRIVER ?? '').trim().toLowerCase()
  if (
    configured === 'none' ||
    configured === 'env-only' ||
    configured === 'container' ||
    configured === 'bwrap' ||
    configured === 'sandbox-exec'
  ) {
    if (configured === 'bwrap' && !hasBwrap) return containerSandbox ? 'container' : 'env-only'
    if (configured === 'sandbox-exec' && !hasSeatbelt) return containerSandbox ? 'container' : 'env-only'
    return configured
  }
  if (!sandboxRequired) return 'none'
  if (platform === 'linux' && hasBwrap) return 'bwrap'
  if (platform === 'darwin' && hasSeatbelt) return 'sandbox-exec'
  if (containerSandbox) return 'container'
  return 'env-only'
}

/** 清空宿主机敏感环境变量（如 API Keys / 超管密码），只保留运行命令所需最小集合。 */
export function sanitizeSandboxEnv(
  root: string,
  extraEnv?: NodeJS.ProcessEnv,
  opts?: { virtualWorkspace?: boolean; tmpDir?: string },
): NodeJS.ProcessEnv {
  const home = opts?.virtualWorkspace ? VIRTUAL_WORKSPACE : root
  const tmp = opts?.tmpDir ?? (opts?.virtualWorkspace ? '/tmp' : tmpdir())
  const base: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || DEFAULT_SAFE_PATH,
    HOME: home,
    TMPDIR: tmp,
    LANG: process.env.LANG || 'C.UTF-8',
    LC_ALL: process.env.LC_ALL || 'C.UTF-8',
    TERM: process.env.TERM || 'xterm-256color',
    CORDIS_SANDBOX: home,
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined) base[k] = v
    }
  }
  return base
}

export function buildBwrapArgv(
  opts: SandboxBuildOptions,
  roBindExists: (p: string) => boolean = (p) => cachedRoBindExists(p),
  prlimitBin: string | null | undefined = prlimitBinary(),
): string[] {
  const root = resolve(opts.root)
  const cwd = resolve(opts.cwd)
  const rel = relative(root, cwd)
  const virtualCwd = rel && rel !== '.' ? `${VIRTUAL_WORKSPACE}/${rel.split('\\').join('/')}` : VIRTUAL_WORKSPACE
  const tmpfsSize = resolveTmpfsSizeBytes(opts.tmpfsSizeBytes)
  const args: string[] = [
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    '--new-session',
  ]
  if (!opts.allowNetwork) args.push('--unshare-net')
  args.push('--clearenv')
  for (const dir of BWRAP_RO_BINDS) {
    if (roBindExists(dir)) args.push('--ro-bind', dir, dir)
  }
  if (opts.allowNetwork) {
    for (const file of BWRAP_NET_RO_BINDS) {
      if (roBindExists(file)) args.push('--ro-bind', file, file)
    }
  }
  args.push('--proc', '/proc', '--dev', '/dev', '--size', String(tmpfsSize), '--tmpfs', '/tmp')
  args.push('--bind', root, VIRTUAL_WORKSPACE)
  args.push('--chdir', virtualCwd)
  const env = sanitizeSandboxEnv(root, opts.env, { virtualWorkspace: true })
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) args.push('--setenv', k, v)
  }
  const limits = resolveSandboxResourceLimits(process.env, opts.limits)
  const boundedArgv = wrapArgvWithResourceLimits(opts.argv, {
    platform: 'linux',
    limits,
    prlimitBin: prlimitBin ?? null,
  })
  args.push('--', ...boundedArgv)
  return args
}

function escapeSeatbeltPath(p: string) {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function uniqueRealPaths(
  paths: string[],
  opts?: { cacheMissing?: boolean; realpathFn?: (p: string) => string },
): string[] {
  const set = new Set<string>()
  const cacheMissing = opts?.cacheMissing ?? false
  const probe = opts?.realpathFn
  for (const p of paths) {
    if (!p) continue
    const abs = resolve(p)
    set.add(abs)
    const real = cachedRealpath(abs, cacheMissing, probe)
    if (real) set.add(real)
  }
  return [...set]
}

/** macOS Seatbelt 轻量化沙箱：仅允许写入当前工作区与临时目录，禁止读取宿主机敏感数据与其他空间。 */
export function buildSeatbeltProfile(
  opts: SandboxBuildOptions,
  realpathFn?: (p: string) => string,
): string {
  const rootPaths = uniqueRealPaths([opts.root], { cacheMissing: false, realpathFn })
  const dataRootPaths = uniqueRealPaths(opts.dataRoot ? [opts.dataRoot] : [dataHome()], {
    cacheMissing: true,
    realpathFn,
  })
  const cwdRepoPaths = uniqueRealPaths([process.cwd()], { cacheMissing: true, realpathFn })
  const home = homedir()
  const sensitiveHomeDirs = uniqueRealPaths(
    [join(home, '.ssh'), join(home, '.aws'), join(home, '.gnupg'), join(home, '.kube')],
    { cacheMissing: true, realpathFn },
  )

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    // 禁止写入工作区与临时目录之外的任何位置
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (subpath "/dev/fd"))',
    '(allow file-write* (subpath "/tmp") (subpath "/private/tmp") (subpath "/var/folders") (subpath "/private/var/folders"))',
  ]
  for (const rp of rootPaths) {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltPath(rp)}"))`)
  }

  // 禁止读取宿主机 .env、.biu 数据库/密钥目录、其他云端空间与个人凭证目录
  for (const dr of dataRootPaths) {
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltPath(join(dr, '.biu'))}"))`)
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltPath(join(dr, 'workspaces'))}"))`)
    lines.push(`(deny file-read* (literal "${escapeSeatbeltPath(join(dr, '.env'))}"))`)
  }
  for (const repo of cwdRepoPaths) {
    lines.push(`(deny file-read* (literal "${escapeSeatbeltPath(join(repo, '.env'))}"))`)
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltPath(join(repo, '.cloud-data'))}"))`)
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltPath(join(repo, '.local-data'))}"))`)
  }
  for (const sh of sensitiveHomeDirs) {
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltPath(sh)}"))`)
  }
  // 重新放行当前工作区自身读取（Seatbelt 同级规则后写优先）
  for (const rp of rootPaths) {
    lines.push(`(allow file-read* (subpath "${escapeSeatbeltPath(rp)}"))`)
  }

  if (!opts.allowNetwork) {
    lines.push('(deny network*)')
  }
  return lines.join('\n')
}

export function buildSeatbeltArgv(
  opts: SandboxBuildOptions,
  realpathFn?: (p: string) => string,
): string[] {
  const profile = buildSeatbeltProfile(opts, realpathFn)
  const limits = resolveSandboxResourceLimits(process.env, opts.limits)
  const boundedArgv = wrapArgvWithResourceLimits(opts.argv, {
    platform: 'darwin',
    limits,
  })
  return ['-p', profile, '--', ...boundedArgv]
}

export class SandboxService extends Service {
  readonly config: SandboxPluginConfig

  constructor(ctx: Context, config: SandboxPluginConfig = {}) {
    super(ctx, 'sandbox')
    this.config = config
  }

  private root() {
    return resolveExecutionRoot(this.ctx)
  }

  private resolveCwd(root: string, requested?: string) {
    if (!requested) return root
    const mapped =
      requested === VIRTUAL_WORKSPACE
        ? root
        : requested.startsWith(`${VIRTUAL_WORKSPACE}/`)
          ? resolve(root, requested.slice(VIRTUAL_WORKSPACE.length + 1))
          : resolve(root, requested)
    const rel = relative(root, mapped)
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('cwd outside sandbox')
    if (getRuntimePolicy().isolateWorkspaceDirs) {
      assertCwdInsideRoot(root, mapped)
    }
    return mapped
  }

  wrap(req: SpawnRequest): WrappedSpawn {
    const root = this.root()
    const cwd = this.resolveCwd(root, req.cwd)
    const driver = resolveSandboxDriver(undefined, this.config.driver)
    assertSandboxDriverAllowed(driver)
    const allowNetwork = sandboxAllowNetwork(this.config.allowNetwork)

    if (driver === 'bwrap') {
      const bin = bwrapBinary()!
      const bwrapArgv = buildBwrapArgv({
        root,
        cwd,
        argv: req.argv,
        env: req.env,
        allowNetwork,
      })
      const hostEnv = sanitizeSandboxEnv(root, req.env, { virtualWorkspace: true })
      this.ctx.emit('sandbox/wrap', { argv: req.argv, cwd })
      return { ...req, argv: [bin, ...bwrapArgv], cwd, env: hostEnv, driver }
    }

    if (driver === 'sandbox-exec') {
      const bin = seatbeltBinary()!
      const seatbeltArgv = buildSeatbeltArgv({
        root,
        cwd,
        argv: req.argv,
        env: req.env,
        allowNetwork,
        dataRoot: this.config.dataRoot ?? dataHome(),
      })
      const env = sanitizeSandboxEnv(root, req.env)
      this.ctx.emit('sandbox/wrap', { argv: req.argv, cwd })
      return { ...req, argv: [bin, ...seatbeltArgv], cwd, env, driver }
    }

    if (driver === 'container') {
      const env = sanitizeSandboxEnv(root, req.env)
      const boundedArgv = wrapArgvWithResourceLimits(req.argv, {
        platform: process.platform === 'darwin' ? 'darwin' : 'linux',
        prlimitBin: prlimitBinary(),
      })
      this.ctx.emit('sandbox/wrap', { argv: req.argv, cwd })
      return { ...req, argv: boundedArgv, cwd, env, driver }
    }

    if (driver === 'env-only') {
      const env = sanitizeSandboxEnv(root, req.env)
      this.ctx.emit('sandbox/wrap', { argv: req.argv, cwd })
      return { ...req, argv: req.argv, cwd, env, driver }
    }

    const env = { ...process.env, ...req.env, CORDIS_SANDBOX: root }
    this.ctx.emit('sandbox/wrap', { argv: req.argv, cwd })
    return { ...req, argv: req.argv, cwd, env, driver }
  }
}

export const name = 'sandbox'
export const inject = [] as const

const MAX_CWD_SYMLINK_DEPTH = 40

function isInsideSandboxRoot(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function resolveCwdWithExistingAncestor(targetPath: string): string {
  const abs = resolve(targetPath)
  const tail: string[] = []
  let cursor = abs
  while (true) {
    try {
      const real = realpathSync(cursor)
      return tail.length ? resolve(real, ...tail.reverse()) : real
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) return abs
      tail.push(basename(cursor))
      cursor = parent
    }
  }
}

function assertCwdPrefixInsideRoot(rootReal: string, targetPath: string, depth: number): void {
  if (depth > MAX_CWD_SYMLINK_DEPTH) throw new Error('cwd outside sandbox')
  const normalizedTarget = resolveCwdWithExistingAncestor(targetPath)
  if (!isInsideSandboxRoot(rootReal, normalizedTarget)) {
    throw new Error('cwd outside sandbox')
  }
  const rel = relative(rootReal, normalizedTarget)
  if (!rel) return
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  let current = rootReal
  for (let i = 0; i < segments.length; i += 1) {
    const candidate = join(current, segments[i]!)
    let st
    try {
      st = lstatSync(candidate)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') return
      throw new Error('cwd outside sandbox')
    }
    if (st.isSymbolicLink()) {
      let linkTarget: string
      try {
        linkTarget = readlinkSync(candidate)
      } catch {
        throw new Error('cwd outside sandbox')
      }
      const resolvedLink = isAbsolute(linkTarget)
        ? resolve(linkTarget)
        : resolve(dirname(candidate), linkTarget)
      const rest = segments.slice(i + 1)
      const nextPath = rest.length ? resolve(resolvedLink, ...rest) : resolvedLink
      assertCwdPrefixInsideRoot(rootReal, nextPath, depth + 1)
      return
    }
    current = candidate
  }
}

function assertCwdInsideRoot(root: string, mapped: string): void {
  if (!existsSync(root)) return
  const rootReal = realpathSync(root)
  const rel = relative(root, mapped)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('cwd outside sandbox')
  }
  const targetUnderRealRoot = rel ? resolve(rootReal, rel) : rootReal
  assertCwdPrefixInsideRoot(rootReal, targetUnderRealRoot, 0)
  if (existsSync(mapped)) {
    const mappedReal = realpathSync(mapped)
    if (!isInsideSandboxRoot(rootReal, mappedReal)) {
      throw new Error('cwd outside sandbox')
    }
  }
}

export function apply(ctx: Context, config: SandboxPluginConfig = {}) {
  new SandboxService(ctx, config)
}
