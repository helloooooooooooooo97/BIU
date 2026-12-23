import { spawn, type ChildProcess } from 'node:child_process'
import { Service, type Context } from 'cordis'
import { getExecEnvConfig } from '@biu/host-runtime'
import { currentTenantScope } from '@biu/host-runtime/data-paths'
import { bindObservability, getObservabilityPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
export { posixShellArgv, posixShellBin, hostShellKind, describeHostRuntime } from './posix-shell.ts'
export {
  isHeavyCommand,
  resolveChildConcurrencyWorkers,
  resolveHeavyCmdConcurrency,
  resolveHeavyCmdMaxQueue,
  resolveHeavyCmdQueueTimeoutMs,
  resolveLightCmdConcurrency,
  sanitizeChildProcessEnv,
  stripPreserveSymlinksFromNodeOptions,
  wrapArgvWithOsPriority,
  type OsPriorityTier,
  type SanitizeChildEnvOptions,
  type WrapOsPriorityOptions,
} from './priority.ts'
import {
  isHeavyCommand,
  resolveHeavyCmdConcurrency,
  resolveHeavyCmdMaxQueue,
  resolveHeavyCmdQueueTimeoutMs,
  resolveLightCmdConcurrency,
  sanitizeChildProcessEnv,
  wrapArgvWithOsPriority,
  type OsPriorityTier,
} from './priority.ts'

export interface SpawnProgress {
  stdout: string
  stderr: string
}

export interface SpawnRequest {
  argv: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  stdin?: string
  timeoutMs?: number
  onStdout?: (chunk: string, acc: SpawnProgress) => void
  onStderr?: (chunk: string, acc: SpawnProgress) => void
}

export interface SpawnResult {
  code: number | null
  stdout: string
  stderr: string
}

const KILL_GRACE_MS = 800
const DEFAULT_CLOUD_MAX_CONCURRENCY = 20
const DEFAULT_TENANT_MAX_CONCURRENCY = 6
export const DEFAULT_SANDBOX_MAX_QUEUE = 64
export const DEFAULT_SANDBOX_QUEUE_TIMEOUT_MS = 30_000
const MAX_TENANT_LIMITERS = 256
const MAX_OUTPUT_CHARS = 4 * 1024 * 1024

function sandboxMaxConcurrency(): number {
  const configured = getExecEnvConfig().sandboxMaxConcurrency
  if (configured !== null) return configured
  return getRuntimePolicy().enforceTenantQuotas ? DEFAULT_CLOUD_MAX_CONCURRENCY : 0
}

function tenantMaxConcurrency(): number {
  const configured = getExecEnvConfig().sandboxTenantConcurrency
  if (configured !== null) return configured
  return getRuntimePolicy().enforceTenantQuotas ? DEFAULT_TENANT_MAX_CONCURRENCY : 0
}

function sandboxMaxQueue(): number {
  return getExecEnvConfig().sandboxMaxQueue
}

function sandboxQueueTimeoutMs(): number {
  return getExecEnvConfig().sandboxQueueTimeoutMs
}

function appendCapped(current: string, chunk: string, truncated: { value: boolean }): string {
  if (truncated.value) return current
  if (current.length + chunk.length <= MAX_OUTPUT_CHARS) return current + chunk
  truncated.value = true
  const remaining = Math.max(0, MAX_OUTPUT_CHARS - current.length)
  return `${current}${chunk.slice(0, remaining)}\n...[output truncated at ${MAX_OUTPUT_CHARS} chars]`
}

export interface ConcurrencyAcquireOptions {
  maxQueue?: number
  queueTimeoutMs?: number
  onQueueWait?: (waitMs: number) => void
}

export class ConcurrencyLimiter {
  private active = 0
  private queue: Array<{
    resolve: (release: () => void) => void
    reject: (error: Error) => void
    signal?: AbortSignal
    onAbort?: () => void
    timer?: ReturnType<typeof setTimeout>
    enqueuedAt: number
    onQueueWait?: (waitMs: number) => void
  }> = []

  get activeCount(): number {
    return this.active
  }

  get pendingCount(): number {
    return this.queue.length
  }

  get isIdle(): boolean {
    return this.active === 0 && this.queue.length === 0
  }

  acquire(limit: number, signal?: AbortSignal, options?: ConcurrencyAcquireOptions): Promise<() => void> {
    if (limit <= 0) return Promise.resolve(() => {})
    if (signal?.aborted) return Promise.reject(new Error('aborted while waiting for sandbox slot'))
    if (this.active < limit) {
      this.active += 1
      return Promise.resolve(this.makeRelease(limit))
    }
    const maxQueue = options?.maxQueue ?? sandboxMaxQueue()
    if (maxQueue > 0 && this.queue.length >= maxQueue) {
      return Promise.reject(new Error(`sandbox queue full (max ${maxQueue})`))
    }
    const queueTimeoutMs = options?.queueTimeoutMs ?? sandboxQueueTimeoutMs()
    return new Promise((resolve, reject) => {
      const entry: (typeof this.queue)[number] = {
        resolve,
        reject,
        signal,
        enqueuedAt: performance.now(),
        onQueueWait: options?.onQueueWait,
      }
      const removeEntry = () => {
        const idx = this.queue.indexOf(entry)
        if (idx >= 0) this.queue.splice(idx, 1)
        if (entry.timer) clearTimeout(entry.timer)
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
      }
      if (signal) {
        entry.onAbort = () => {
          removeEntry()
          reject(new Error('aborted while waiting for sandbox slot'))
        }
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }
      if (queueTimeoutMs > 0) {
        entry.timer = setTimeout(() => {
          removeEntry()
          reject(new Error(`timed out waiting for sandbox slot (${queueTimeoutMs}ms)`))
        }, queueTimeoutMs)
        entry.timer.unref?.()
      }
      this.queue.push(entry)
    })
  }

  dispose(reason = 'subprocess service disposed') {
    const waiting = this.queue.splice(0, this.queue.length)
    for (const entry of waiting) {
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
      entry.reject(new Error(reason))
    }
  }

  private makeRelease(limit: number) {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      while (this.active < limit && this.queue.length > 0) {
        const next = this.queue.shift()!
        if (next.timer) clearTimeout(next.timer)
        if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort)
        if (next.signal?.aborted) continue
        this.active += 1
        next.onQueueWait?.(performance.now() - next.enqueuedAt)
        next.resolve(this.makeRelease(limit))
        break
      }
    }
  }
}

export class SubprocessService extends Service {
  private limiter = new ConcurrencyLimiter()
  private heavyLimiter = new ConcurrencyLimiter()
  private lightLimiter = new ConcurrencyLimiter()
  private tenantLimiters = new Map<string, ConcurrencyLimiter>()
  private activeStops = new Set<() => void>()
  private disposed = false

  constructor(ctx: Context) {
    super(ctx, 'subprocess')
    ctx.effect(() => () => {
      this.disposeAll()
    }, 'subprocess.dispose')

    bindObservability(ctx, 'subprocess.observability', (obs) =>
      obs.registerGauge('subprocess', () => this.getGaugeStats()),
    )
  }

  getGaugeStats(): {
    active: number
    limit: number
    queued: number
    heavyActive: number
    heavyLimit: number
    heavyQueued: number
    lightActive: number
    lightLimit: number
    lightQueued: number
  } {
    let queued = this.limiter.pendingCount + this.heavyLimiter.pendingCount + this.lightLimiter.pendingCount
    for (const limiter of this.tenantLimiters.values()) {
      queued += limiter.pendingCount
    }
    const globalLimit = sandboxMaxConcurrency()
    const heavyLimit = resolveHeavyCmdConcurrency()
    const lightLimit = resolveLightCmdConcurrency()
    return {
      active: Math.max(
        this.limiter.activeCount,
        this.heavyLimiter.activeCount + this.lightLimiter.activeCount,
        this.activeStops.size,
      ),
      limit: globalLimit > 0 ? globalLimit : heavyLimit + lightLimit,
      queued,
      heavyActive: this.heavyLimiter.activeCount,
      heavyLimit,
      heavyQueued: this.heavyLimiter.pendingCount,
      lightActive: this.lightLimiter.activeCount,
      lightLimit,
      lightQueued: this.lightLimiter.pendingCount,
    }
  }

  private disposeAll() {
    this.disposed = true
    this.limiter.dispose()
    this.heavyLimiter.dispose()
    this.lightLimiter.dispose()
    for (const limiter of this.tenantLimiters.values()) {
      limiter.dispose()
    }
    this.tenantLimiters.clear()
    for (const stop of [...this.activeStops]) {
      stop()
    }
    this.activeStops.clear()
  }

  private evictIdleTenantLimiters(maxSize = MAX_TENANT_LIMITERS) {
    if (this.tenantLimiters.size < maxSize) return
    for (const [key, limiter] of this.tenantLimiters) {
      if (this.tenantLimiters.size < maxSize) break
      if (limiter.isIdle) this.tenantLimiters.delete(key)
    }
  }

  getTenantLimiter(tenantKey: string, maxLimiters = MAX_TENANT_LIMITERS): ConcurrencyLimiter {
    let limiter = this.tenantLimiters.get(tenantKey)
    if (limiter) {
      // Refresh LRU position without recreating or evicting active limiters.
      this.tenantLimiters.delete(tenantKey)
      this.tenantLimiters.set(tenantKey, limiter)
      return limiter
    }
    this.evictIdleTenantLimiters(maxLimiters)
    limiter = new ConcurrencyLimiter()
    this.tenantLimiters.set(tenantKey, limiter)
    return limiter
  }

  tenantLimiterCount(): number {
    return this.tenantLimiters.size
  }

  async run(req: SpawnRequest, signal?: AbortSignal): Promise<SpawnResult> {
    if (this.disposed) throw new Error('subprocess service disposed')
    validateSpawnArgv(req.argv)
    const wrapped = this.ctx.sandbox.wrap(req)
    validateSpawnArgv(wrapped.argv)
    const heavy = isHeavyCommand(wrapped.argv)
    const tier: OsPriorityTier = heavy ? 'heavy' : 'light'
    const tenantLimit = tenantMaxConcurrency()
    const tenantKey = currentTenantScope().key
    const tenantLimiter = tenantLimit > 0 && tenantKey !== '\0' ? this.getTenantLimiter(tenantKey) : null
    const runStarted = performance.now()
    let totalQueueWaitMs = 0
    const onQueueWait = (waitMs: number) => {
      totalQueueWaitMs += waitMs
      getObservabilityPort(this.ctx)?.recordSubprocessQueueWait?.(waitMs)
    }
    const recordSubprocessSpan = (code: number | null, isError: boolean) => {
      const obs = getObservabilityPort(this.ctx)
      const trace = obs?.currentTrace?.()
      if (!obs?.recordSpan || !trace) return
      const durationMs = Math.max(0, performance.now() - runStarted)
      const startOffsetMs = Math.max(0, Date.now() - durationMs - trace.startedAt)
      const cmdName = String(wrapped.argv[0] ?? 'subprocess').slice(0, 80)
      const meta: Record<string, string | number | boolean> = { tier }
      if (code !== null) meta.exitCode = code
      if (totalQueueWaitMs > 0) meta.queueWaitMs = Math.round(totalQueueWaitMs * 100) / 100
      obs.recordSpan({
        kind: 'subprocess',
        name: cmdName,
        startOffsetMs,
        durationMs,
        status: isError || (code !== null && code !== 0) ? 'error' : 'ok',
        ...(Object.keys(meta).length > 0 ? { meta } : {}),
      })
    }
    const cleanupIdleTenant = () => {
      if (tenantLimiter && this.tenantLimiters.size > MAX_TENANT_LIMITERS && tenantLimiter.isIdle) {
        this.tenantLimiters.delete(tenantKey)
      }
    }
    const releaseTenant = tenantLimiter ? await tenantLimiter.acquire(tenantLimit, signal, { onQueueWait }) : () => {}
    let releaseGlobal: () => void
    try {
      releaseGlobal = await this.limiter.acquire(sandboxMaxConcurrency(), signal, { onQueueWait })
    } catch (error) {
      releaseTenant()
      cleanupIdleTenant()
      throw error
    }
    let releaseTier: () => void
    try {
      const tierLimiter = heavy ? this.heavyLimiter : this.lightLimiter
      const tierLimit = heavy ? resolveHeavyCmdConcurrency() : resolveLightCmdConcurrency()
      const tierOptions: ConcurrencyAcquireOptions = heavy
        ? {
            maxQueue: resolveHeavyCmdMaxQueue(),
            queueTimeoutMs: resolveHeavyCmdQueueTimeoutMs(),
            onQueueWait,
          }
        : { onQueueWait }
      releaseTier = await tierLimiter.acquire(tierLimit, signal, tierOptions)
    } catch (error) {
      releaseGlobal()
      releaseTenant()
      cleanupIdleTenant()
      throw error
    }
    let released = false
    const release = () => {
      if (released) return
      released = true
      releaseTier()
      releaseGlobal()
      releaseTenant()
      cleanupIdleTenant()
    }
    if (this.disposed) {
      release()
      throw new Error('subprocess service disposed')
    }
    const spawnEnv = sanitizeChildProcessEnv(wrapped.env, tier)
    const spawnArgv = wrapArgvWithOsPriority(wrapped.argv, tier)
    return new Promise((resolve, reject) => {
      let child: ChildProcess
      try {
        // Unix：独立进程组，超时才能杀管道子进程。否则只 SIGTERM shell，
        // grep|cat 仍占着 stdout，child.close 永远不来，agent 整回合卡死。
        child = spawn(spawnArgv[0]!, spawnArgv.slice(1), {
          cwd: wrapped.cwd,
          env: spawnEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        })
      } catch (error) {
        release()
        recordSubprocessSpan(null, true)
        reject(error)
        return
      }
      let stdout = ''
      let stderr = ''
      const stdoutTrunc = { value: false }
      const stderrTrunc = { value: false }
      let settled = false
      let stopping = false
      let killTimer: ReturnType<typeof setTimeout> | undefined
      let forceTimer: ReturnType<typeof setTimeout> | undefined
      child.stdout?.on('data', (chunk) => {
        const text = String(chunk)
        const wasTrunc = stdoutTrunc.value
        stdout = appendCapped(stdout, text, stdoutTrunc)
        if (!wasTrunc) wrapped.onStdout?.(text, { stdout, stderr })
      })
      child.stderr?.on('data', (chunk) => {
        const text = String(chunk)
        const wasTrunc = stderrTrunc.value
        stderr = appendCapped(stderr, text, stderrTrunc)
        if (!wasTrunc) wrapped.onStderr?.(text, { stdout, stderr })
      })

      const cleanup = () => {
        this.activeStops.delete(stop)
        if (timer) clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
        if (forceTimer) clearTimeout(forceTimer)
        signal?.removeEventListener('abort', onAbort)
        release()
      }
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        cleanup()
        fn()
      }
      const stop = () => {
        if (stopping || settled) return
        stopping = true
        killTree(child, 'SIGTERM')
        killTimer = setTimeout(() => {
          killTree(child, 'SIGKILL')
          child.stdout?.destroy()
          child.stderr?.destroy()
        }, KILL_GRACE_MS)
        killTimer.unref?.()
        forceTimer = setTimeout(() => {
          settle(() => {
            recordSubprocessSpan(null, true)
            resolve({ code: null, stdout, stderr })
          })
        }, KILL_GRACE_MS + 500)
        forceTimer.unref?.()
      }

      this.activeStops.add(stop)
      const safeTimeoutMs =
        typeof wrapped.timeoutMs === 'number' && Number.isFinite(wrapped.timeoutMs) && wrapped.timeoutMs > 0
          ? Math.min(Math.floor(wrapped.timeoutMs), 2_147_483_647)
          : 0
      const timer = safeTimeoutMs > 0 ? setTimeout(stop, safeTimeoutMs) : undefined
      timer?.unref?.()
      const onAbort = () => stop()
      if (signal?.aborted) stop()
      else signal?.addEventListener('abort', onAbort)
      child.stdin?.on('error', () => {
        // Ignore EPIPE / broken pipe when child exits before consuming stdin.
      })
      if (wrapped.stdin) child.stdin?.end(wrapped.stdin)
      else child.stdin?.end()
      child.on('error', (error) => {
        settle(() => {
          recordSubprocessSpan(null, true)
          reject(error)
        })
      })
      child.on('close', (code) => {
        settle(() => {
          recordSubprocessSpan(code, false)
          resolve({ code, stdout, stderr })
        })
      })
    })
  }
}

function validateSpawnArgv(argv: readonly string[]) {
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== 'string' || argv[0].length === 0) {
    throw new TypeError('invalid subprocess argv: expected non-empty command array')
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new TypeError(`invalid subprocess argv[${i}]: arguments must not contain NUL bytes`)
    }
  }
}

function killTree(child: ChildProcess, sig: NodeJS.Signals) {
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

export const name = 'subprocess'
export const inject = ['sandbox']

export function apply(ctx: Context) {
  new SubprocessService(ctx)
}
