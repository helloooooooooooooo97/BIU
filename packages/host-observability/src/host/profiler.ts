import { Session } from 'node:inspector/promises'
import v8 from 'node:v8'
import type { DiagnosticsSnapshot } from '@biu/host-runtime/ports'

const MIN_PROFILE_SEC = 3
const MAX_PROFILE_SEC = 30
const DEFAULT_PROFILE_SEC = 10

export class ProfilerBusyError extends Error {
  readonly status = 409
  constructor() {
    super('CPU profiler is already running')
    this.name = 'ProfilerBusyError'
  }
}

export function clampProfileDurationSec(raw?: number): number {
  if (raw === undefined || raw === null || !Number.isFinite(raw)) {
    return DEFAULT_PROFILE_SEC
  }
  return Math.min(MAX_PROFILE_SEC, Math.max(MIN_PROFILE_SEC, Math.round(raw)))
}

export class RuntimeProfiler {
  private profiling = false
  private disposed = false
  private pendingTimer: ReturnType<typeof setTimeout> | null = null
  private abortWait: (() => void) | null = null

  isCpuProfiling(): boolean {
    return this.profiling
  }

  getHeapSpaces(): DiagnosticsSnapshot['profiler']['heapSpaces'] {
    return v8.getHeapSpaceStatistics().map((s) => ({
      name: s.space_name,
      usedBytes: s.space_used_size,
      sizeBytes: s.space_size,
      availableBytes: s.space_available_size,
    }))
  }

  async captureCpuProfile(
    durationSec?: number,
    opts?: { durationMsOverride?: number },
  ): Promise<Record<string, unknown>> {
    if (this.profiling) {
      throw new ProfilerBusyError()
    }
    const durationMs =
      opts?.durationMsOverride !== undefined && Number.isFinite(opts.durationMsOverride) && opts.durationMsOverride > 0
        ? opts.durationMsOverride
        : clampProfileDurationSec(durationSec) * 1000

    this.disposed = false
    this.profiling = true
    const session = new Session()
    try {
      session.connect()
      await session.post('Profiler.enable')
      await session.post('Profiler.start')

      if (!this.disposed) {
        await new Promise<void>((resolve) => {
          const done = () => {
            this.pendingTimer = null
            this.abortWait = null
            resolve()
          }
          this.abortWait = () => {
            if (this.pendingTimer) clearTimeout(this.pendingTimer)
            done()
          }
          this.pendingTimer = setTimeout(done, durationMs)
          this.pendingTimer.unref?.()
        })
      }

      const result = (await session.post('Profiler.stop')) as unknown as { profile?: Record<string, unknown> }
      try {
        await session.post('Profiler.disable')
      } catch {
        /* ignore disable failure */
      }
      return result?.profile ?? {}
    } finally {
      if (this.pendingTimer) {
        clearTimeout(this.pendingTimer)
        this.pendingTimer = null
      }
      this.abortWait = null
      try {
        session.disconnect()
      } catch {
        /* ignore */
      }
      this.profiling = false
    }
  }

  dispose(): void {
    this.disposed = true
    this.abortWait?.()
  }
}
