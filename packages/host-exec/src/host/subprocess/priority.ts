import { existsSync } from 'node:fs'
import { cpus } from 'node:os'

export type OsPriorityTier = 'acp' | 'heavy' | 'light'

const MAC_TASKPOLICY_BIN = '/usr/sbin/taskpolicy'
const USR_BIN_NICE = '/usr/bin/nice'
const BIN_NICE = '/bin/nice'

const HEAVY_COMMAND_RE =
  /\b(?:vitest|jest|mocha|pytest|playwright|tsc|tsgo|vite\s+build|webpack|rollup|esbuild|next\s+build|cargo\s+(?:build|test|check)|go\s+test|make|cmake|gradle|mvn|npm\s+(?:ci|install|test|run\s+(?:build|test|typecheck|lint)))\b/i

let cachedHasTaskpolicy: boolean | undefined
let cachedNiceBin: string | null | undefined

function hasTaskpolicyBinary(): boolean {
  if (cachedHasTaskpolicy === undefined) {
    cachedHasTaskpolicy = existsSync(MAC_TASKPOLICY_BIN)
  }
  return cachedHasTaskpolicy
}

function resolveNiceBinary(): string | null {
  if (cachedNiceBin === undefined) {
    if (existsSync(USR_BIN_NICE)) cachedNiceBin = USR_BIN_NICE
    else if (existsSync(BIN_NICE)) cachedNiceBin = BIN_NICE
    else cachedNiceBin = null
  }
  return cachedNiceBin
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

export function resolveChildConcurrencyWorkers(cpuCount: number = cpus().length): number {
  const safeCpus = Number.isFinite(cpuCount) && cpuCount > 0 ? Math.floor(cpuCount) : 1
  return clamp(Math.floor(safeCpus / 4), 1, 2)
}

export function stripPreserveSymlinksFromNodeOptions(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const cleaned = raw
    .replace(/(?:^|\s)--preserve-symlinks(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || undefined
}

export interface SanitizeChildEnvOptions {
  cpuCount?: number
  hostEnv?: NodeJS.ProcessEnv
}

/**
 * Clean host-private Node flags from child process env and inject bounded worker
 * defaults so concurrent builds/tests/ACP agents cannot starve the BIU control plane.
 */
export function sanitizeChildProcessEnv(
  env?: NodeJS.ProcessEnv,
  _tier: OsPriorityTier = 'light',
  options?: SanitizeChildEnvOptions,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...(env ?? process.env) }
  if (result.NODE_OPTIONS !== undefined) {
    const cleaned = stripPreserveSymlinksFromNodeOptions(result.NODE_OPTIONS)
    if (cleaned) result.NODE_OPTIONS = cleaned
    else delete result.NODE_OPTIONS
  }

  const controlEnv = options?.hostEnv ?? process.env
  if (controlEnv.BIU_CHILD_CONCURRENCY_ENV === '0') {
    return result
  }

  const workers = String(resolveChildConcurrencyWorkers(options?.cpuCount))
  // Always cap libuv threads in children so they don't inherit host's UV_THREADPOOL_SIZE=16.
  result.UV_THREADPOOL_SIZE = '4'

  const defaults: Record<string, string> = {
    VITEST_MAX_WORKERS: workers,
    VITEST_MIN_THREADS: '1',
    VITEST_MAX_THREADS: workers,
    JEST_MAX_WORKERS: workers,
    RAYON_NUM_THREADS: workers,
    CARGO_BUILD_JOBS: workers,
    GOMAXPROCS: workers,
    MAKEFLAGS: `-j${workers}`,
    ESBUILD_WORKER_THREADS: workers,
    TURBO_CONCURRENCY: workers,
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
  }

  for (const [key, value] of Object.entries(defaults)) {
    result[key] ??= value
  }

  return result
}

export interface WrapOsPriorityOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  hasTaskpolicy?: boolean
  hasNice?: boolean
}

/**
 * Wrap argv with OS scheduler priority demotion so child processes (and their
 * descendants) yield CPU to the BIU Host control plane and renderer.
 */
export function wrapArgvWithOsPriority(
  argv: readonly string[],
  tier: OsPriorityTier,
  options?: WrapOsPriorityOptions,
): string[] {
  if (!argv.length) return []
  const env = options?.env ?? process.env
  if (env.BIU_OS_PRIORITY_ISOLATION === '0') {
    return [...argv]
  }
  if (env.VITEST && env.BIU_OS_PRIORITY_ISOLATION !== '1') {
    return [...argv]
  }
  const head = argv[0] ?? ''
  if (head === MAC_TASKPOLICY_BIN || head === USR_BIN_NICE || head === BIN_NICE || head === 'nice') {
    return [...argv]
  }

  const platform = options?.platform ?? process.platform
  if (platform === 'darwin') {
    const hasTaskpolicy = options?.hasTaskpolicy ?? hasTaskpolicyBinary()
    const niceBin = options?.hasNice === undefined ? resolveNiceBinary() : options.hasNice ? USR_BIN_NICE : null

    if (tier === 'acp') {
      if (hasTaskpolicy && niceBin) {
        return [MAC_TASKPOLICY_BIN, '-c', 'utility', '--', niceBin, '-n', '8', '--', ...argv]
      }
      if (hasTaskpolicy) return [MAC_TASKPOLICY_BIN, '-c', 'utility', '--', ...argv]
      if (niceBin) return [niceBin, '-n', '8', '--', ...argv]
      return [...argv]
    }

    if (tier === 'heavy') {
      const qos = env.BIU_HEAVY_QOS?.trim().toLowerCase() === 'background' ? 'background' : 'utility'
      if (hasTaskpolicy && niceBin) {
        return [MAC_TASKPOLICY_BIN, '-c', qos, '--', niceBin, '-n', '15', '--', ...argv]
      }
      if (hasTaskpolicy) return [MAC_TASKPOLICY_BIN, '-c', qos, '--', ...argv]
      if (niceBin) return [niceBin, '-n', '15', '--', ...argv]
      return [...argv]
    }

    // tier === 'light'
    if (niceBin) return [niceBin, '-n', '5', '--', ...argv]
    return [...argv]
  }

  if (platform === 'linux') {
    const niceBin = options?.hasNice === undefined ? resolveNiceBinary() : options.hasNice ? USR_BIN_NICE : null
    if (!niceBin) return [...argv]
    const niceValue = tier === 'heavy' ? '15' : tier === 'acp' ? '10' : '5'
    return [niceBin, '-n', niceValue, '--', ...argv]
  }

  return [...argv]
}

/**
 * Classify CPU/IO-intensive build/test/install commands that belong in the heavy concurrency pool.
 */
export function isHeavyCommand(argv: readonly string[]): boolean {
  if (!argv.length) return false
  return HEAVY_COMMAND_RE.test(argv.join(' '))
}

/** Default heavy-command concurrency cap: clamp(floor(cpus/3), 2, 6). Env `BIU_HEAVY_CMD_CONCURRENCY=0` disables. */
export function resolveHeavyCmdConcurrency(
  env: NodeJS.ProcessEnv = process.env,
  cpuCount: number = cpus().length,
): number {
  const raw = env.BIU_HEAVY_CMD_CONCURRENCY?.trim()
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed >= 0) return parsed
  }
  const safeCpus = Number.isFinite(cpuCount) && cpuCount > 0 ? Math.floor(cpuCount) : 1
  return clamp(Math.floor(safeCpus / 3), 2, 6)
}

/** Default light-command concurrency cap: clamp(cpus*2, 8, 32). Env `BIU_LIGHT_CMD_CONCURRENCY=0` disables. */
export function resolveLightCmdConcurrency(
  env: NodeJS.ProcessEnv = process.env,
  cpuCount: number = cpus().length,
): number {
  const raw = env.BIU_LIGHT_CMD_CONCURRENCY?.trim()
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed >= 0) return parsed
  }
  const safeCpus = Number.isFinite(cpuCount) && cpuCount > 0 ? Math.floor(cpuCount) : 1
  return clamp(safeCpus * 2, 8, 32)
}

export function resolveHeavyCmdMaxQueue(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BIU_HEAVY_CMD_MAX_QUEUE?.trim()
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  return 64
}

export function resolveHeavyCmdQueueTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BIU_HEAVY_CMD_QUEUE_TIMEOUT_MS?.trim()
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed >= 0) return parsed
  }
  return 180_000
}
