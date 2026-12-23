import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cpus } from 'node:os'

export type AcpOsPriorityTier = 'acp' | 'heavy' | 'light'

const MAC_TASKPOLICY_BIN = '/usr/sbin/taskpolicy'
const USR_BIN_NICE = '/usr/bin/nice'
const BIN_NICE = '/bin/nice'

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

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function stripPreserveSymlinks(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const cleaned = raw
    .replace(/(?:^|\s)--preserve-symlinks(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || undefined
}

/**
 * Clean host-private Node flags from child process env and inject bounded worker
 * defaults so ACP subprocesses and any commands they spawn cannot starve BIU Host.
 */
export function sanitizeAcpChildEnv(
  env?: NodeJS.ProcessEnv,
  _tier: AcpOsPriorityTier = 'acp',
  options?: { cpuCount?: number; hostEnv?: NodeJS.ProcessEnv },
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...(env ?? process.env) }
  if (result.NODE_OPTIONS !== undefined) {
    const cleaned = stripPreserveSymlinks(result.NODE_OPTIONS)
    if (cleaned) result.NODE_OPTIONS = cleaned
    else delete result.NODE_OPTIONS
  }

  const controlEnv = options?.hostEnv ?? process.env
  if (controlEnv.BIU_CHILD_CONCURRENCY_ENV === '0') {
    return result
  }

  const safeCpus =
    typeof options?.cpuCount === 'number' && Number.isFinite(options.cpuCount) && options.cpuCount > 0
      ? Math.floor(options.cpuCount)
      : Math.max(1, cpus().length)
  const workers = String(clamp(Math.floor(safeCpus / 4), 1, 2))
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

/**
 * Wrap ACP argv with OS scheduler priority demotion so the ACP CLI process and its
 * entire descendant process tree yield CPU to the BIU Host control plane.
 */
export function wrapAcpArgvWithOsPriority(
  argv: readonly string[],
  tier: AcpOsPriorityTier = 'acp',
  options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; hasTaskpolicy?: boolean; hasNice?: boolean },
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
 * Signal the entire detached process group (`-pid`) on Unix so grandchild test/build
 * workers spawned inside an ACP session cannot survive as orphans.
 */
export function killProcessGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  const pid = child.pid
  if (pid == null) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {
      try {
        child.kill()
      } catch {
        /* already dead */
      }
    })
    return
  }
  try {
    process.kill(-pid, sig)
  } catch {
    try {
      child.kill(sig)
    } catch {
      /* already dead */
    }
  }
}
