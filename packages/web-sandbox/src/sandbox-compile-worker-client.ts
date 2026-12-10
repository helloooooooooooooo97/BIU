import * as Comlink from 'comlink'
import { startTransition, useEffect, useState } from 'react'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'
import { reportClientError } from '@biu/web-client/event-log'
import type { HostSlot } from './sandbox-syntax.ts'
import type { SandboxCompileWorkerApi } from './sandbox-compile.worker.ts'
import {
  buildSandboxFactory,
  type HostCompileResult,
} from './sandbox-runtime.ts'

const MAX_COMPILE_CACHE = 64
const WORKER_COMPILE_TIMEOUT_MS = 8_000
const compileCache = new BoundedMap<string, HostCompileResult>(MAX_COMPILE_CACHE)
const inflightCompiles = new BoundedMap<string, Promise<HostCompileResult>>(MAX_COMPILE_CACHE)

registerWorkspaceCache('sandbox-compile-cache', () => {
  compileCache.clear()
  inflightCompiles.clear()
})

export type SandboxWorkerEndpoint = Comlink.Endpoint & {
  terminate?: () => void
}

type WorkerHandle = {
  endpoint: SandboxWorkerEndpoint
  api: Comlink.Remote<SandboxCompileWorkerApi>
  onError: () => void
  errorSignal: Promise<never>
  rejectError: (err: Error) => void
}

type MainThreadCompiler = (source: string, slot: HostSlot) => HostCompileResult

let workerHandle: WorkerHandle | null = null
let workerDisabled = false
let workerFactory: (() => SandboxWorkerEndpoint) | null = null
let mainThreadCompiler: MainThreadCompiler | null = null
let mainThreadCompilerPromise: Promise<MainThreadCompiler> | null = null

const SYNC_COMPILER_SYM = Symbol.for('biu.sandboxSyncHostCompiler')

function getSyncFallbackCompiler(): MainThreadCompiler | null {
  if (mainThreadCompiler) return mainThreadCompiler
  if ((globalThis as { process?: { env?: { VITEST?: string } } }).process?.env?.VITEST) {
    const registered = (globalThis as Record<symbol, unknown>)[SYNC_COMPILER_SYM]
    if (typeof registered === 'function') {
      mainThreadCompiler = registered as MainThreadCompiler
      return mainThreadCompiler
    }
  }
  return null
}

async function loadMainThreadCompiler(): Promise<MainThreadCompiler> {
  const existing = getSyncFallbackCompiler()
  if (existing) return existing
  if (!mainThreadCompilerPromise) {
    mainThreadCompilerPromise = import('./sandbox-compile.ts').then((mod) => {
      mainThreadCompiler = mod.compileHostSource
      return mod.compileHostSource
    })
  }
  return mainThreadCompilerPromise
}

function cacheKey(source: string, slot: HostSlot): string {
  return `${slot}\0${source}`
}

function releaseWorker(err?: Error) {
  const prev = workerHandle
  workerHandle = null
  if (!prev) return
  try {
    prev.endpoint.removeEventListener('error', prev.onError)
  } catch {
    /* ignore */
  }
  try {
    prev.api[Comlink.releaseProxy]()
  } catch {
    /* ignore */
  }
  try {
    prev.endpoint.terminate?.()
  } catch {
    /* ignore */
  }
  if (err) prev.rejectError(err)
}

/** 仅供测试注入 Mock Worker Endpoint 与重置 LRU 缓存。 */
export function setSandboxWorkerFactoryForTest(factory: (() => SandboxWorkerEndpoint) | null) {
  releaseWorker(new Error('worker reset'))
  compileCache.clear()
  inflightCompiles.clear()
  workerDisabled = false
  workerFactory = factory
}

function getWorker(): WorkerHandle | null {
  if (workerDisabled) return null
  if (workerHandle) return workerHandle
  if (!workerFactory && typeof Worker !== 'function') return null
  try {
    const endpoint: SandboxWorkerEndpoint = workerFactory
      ? workerFactory()
      : new Worker(new URL('./sandbox-compile.worker.ts', import.meta.url), { type: 'module' })
    let rejectError!: (err: Error) => void
    const errorSignal = new Promise<never>((_, reject) => {
      rejectError = reject
    })
    errorSignal.catch(() => {})
    const api = Comlink.wrap<SandboxCompileWorkerApi>(endpoint)
    const onError = () => {
      workerDisabled = true
      releaseWorker(new Error('sandbox compile worker failed'))
    }
    endpoint.addEventListener('error', onError)
    workerHandle = { endpoint, api, onError, errorSignal, rejectError }
    return workerHandle
  } catch {
    workerDisabled = true
    return null
  }
}

export function peekCompiledHostSource(source: string, slot: HostSlot = 'Block'): HostCompileResult | undefined {
  return compileCache.get(cacheKey(source, slot))
}

/**
 * 异步编译沙箱 JSX/TSX：
 * - 命中 LRU 缓存时 0ms 直接返回
 * - 浏览器支持 Web Worker 时在独立线程运行 Sucrase 转译，避免阻塞主线程输入与动画
 * - Worker 不可用（jsdom/SSR/CSP 限制）或异常时按需动态加载主线程编译器降级编译
 */
export async function compileHostSourceAsync(
  source: string,
  slot: HostSlot = 'Block',
): Promise<HostCompileResult> {
  const key = cacheKey(source, slot)
  const hit = compileCache.get(key)
  if (hit) return hit

  const existing = inflightCompiles.get(key)
  if (existing) return existing

  const task = (async (): Promise<HostCompileResult> => {
    const fallback = async (): Promise<HostCompileResult> => {
      const compile = await loadMainThreadCompiler()
      const res = compile(source, slot)
      compileCache.set(key, res)
      return res
    }

    const handle = getWorker()
    if (!handle) return fallback()

    let timeoutId: ReturnType<typeof setTimeout> | null = null
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('sandbox compile worker timed out')), WORKER_COMPILE_TIMEOUT_MS)
      })
      const msg = await Promise.race([handle.api.compile(source, slot), handle.errorSignal, timeoutPromise])
      let res: HostCompileResult
      if (!msg.ok) {
        res = { ok: false, error: msg.error }
      } else {
        try {
          const factory = buildSandboxFactory(msg.code)
          res = { ok: true, code: msg.code, factory }
        } catch (error) {
          res = { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      }
      compileCache.set(key, res)
      return res
    } catch (error) {
      reportClientError({
        level: 'warn',
        source: 'sandbox-worker',
        message: `Sandbox compile worker fallback: ${error instanceof Error ? error.message : String(error)}`,
      })
      workerDisabled = true
      releaseWorker()
      return fallback()
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId)
    }
  })()

  inflightCompiles.set(key, task)
  try {
    return await task
  } finally {
    if (inflightCompiles.get(key) === task) inflightCompiles.delete(key)
  }
}

/**
 * React Hook：优先返回 LRU 缓存结果，后台通过 Web Worker 转译新源码并用 startTransition 平滑提交。
 * 在无 Worker 环境（Vitest / SSR）下若已就绪则同步返回，否则异步按需加载主线程编译器。
 */
export function useCompiledHostSource(source: string, slot: HostSlot = 'Block'): HostCompileResult {
  const [state, setState] = useState<{ key: string; result: HostCompileResult }>(() => {
    const key = cacheKey(source, slot)
    const cached = compileCache.get(key)
    if (cached) return { key, result: cached }
    if (!workerFactory && typeof Worker !== 'function') {
      const syncCompile = getSyncFallbackCompiler()
      if (syncCompile) {
        const sync = syncCompile(source, slot)
        compileCache.set(key, sync)
        return { key, result: sync }
      }
    }
    return { key: '', result: { ok: false, error: '' } }
  })

  const currentKey = cacheKey(source, slot)
  const cachedNow = compileCache.get(currentKey)

  useEffect(() => {
    if (cachedNow) {
      if (state.key !== currentKey) {
        setState({ key: currentKey, result: cachedNow })
      }
      return
    }
    let cancelled = false
    void compileHostSourceAsync(source, slot)
      .then((res) => {
        if (cancelled) return
        startTransition(() => {
          setState({ key: currentKey, result: res })
        })
      })
      .catch((error) => {
        if (cancelled) return
        startTransition(() => {
          setState({
            key: currentKey,
            result: { ok: false, error: error instanceof Error ? error.message : String(error) },
          })
        })
      })
    return () => {
      cancelled = true
    }
  }, [cachedNow, currentKey, slot, source, state.key])

  if (cachedNow) return cachedNow
  if (state.key === currentKey) return state.result
  // 无 Worker 且主线程编译器已注册时首帧同步算出，不闪烁
  if (!workerFactory && typeof Worker !== 'function') {
    const syncCompile = getSyncFallbackCompiler()
    if (syncCompile) {
      const sync = syncCompile(source, slot)
      compileCache.set(currentKey, sync)
      return sync
    }
  }
  // 源码变更编译中：继续展示上一份已编译预览避免闪烁
  return state.result
}
