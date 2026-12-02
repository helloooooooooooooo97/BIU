import { startTransition, useEffect, useState } from 'react'
import type { HostSlot } from './sandbox-syntax.ts'
import type { SandboxWorkerRequest, SandboxWorkerResponse } from './sandbox-compile.worker.ts'
import {
  buildSandboxFactory,
  compileHostSource,
  type HostCompileResult,
} from './sandbox-compile.ts'

const MAX_COMPILE_CACHE = 64
const compileCache = new Map<string, HostCompileResult>()

type WorkerLike = {
  postMessage: (msg: unknown) => void
  terminate: () => void
  onmessage: ((event: MessageEvent<SandboxWorkerResponse>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
}

type PendingCompile = {
  resolve: (res: HostCompileResult) => void
  fallback: () => HostCompileResult
}

let workerInstance: WorkerLike | null = null
let workerDisabled = false
let workerFactory: (() => WorkerLike) | null = null
let nextReqId = 1
const pending = new Map<number, PendingCompile>()

function cacheKey(source: string, slot: HostSlot): string {
  return `${slot}\0${source}`
}

function cacheGet(key: string): HostCompileResult | undefined {
  const hit = compileCache.get(key)
  if (!hit) return undefined
  // Refresh LRU order
  compileCache.delete(key)
  compileCache.set(key, hit)
  return hit
}

function cacheSet(key: string, result: HostCompileResult) {
  if (compileCache.has(key)) compileCache.delete(key)
  compileCache.set(key, result)
  if (compileCache.size > MAX_COMPILE_CACHE) {
    const oldest = compileCache.keys().next().value
    if (oldest !== undefined) compileCache.delete(oldest)
  }
}

/** 仅供测试注入 Mock Worker 与重置 LRU 缓存。 */
export function setSandboxWorkerFactoryForTest(factory: (() => WorkerLike) | null) {
  if (workerInstance) {
    try {
      workerInstance.terminate()
    } catch {
      /* ignore */
    }
    workerInstance = null
  }
  for (const entry of pending.values()) entry.resolve(entry.fallback())
  pending.clear()
  compileCache.clear()
  workerDisabled = false
  workerFactory = factory
}

function getWorker(): WorkerLike | null {
  if (workerDisabled) return null
  if (workerInstance) return workerInstance
  if (!workerFactory && typeof Worker !== 'function') return null
  try {
    const w: WorkerLike = workerFactory
      ? workerFactory()
      : new Worker(new URL('./sandbox-compile.worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (event: MessageEvent<SandboxWorkerResponse>) => {
      const msg = event.data
      const entry = pending.get(msg.id)
      if (!entry) return
      pending.delete(msg.id)
      if (!msg.ok) {
        entry.resolve({ ok: false, error: msg.error })
        return
      }
      try {
        const factory = buildSandboxFactory(msg.code)
        entry.resolve({ ok: true, code: msg.code, factory })
      } catch (error) {
        entry.resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    }
    w.onerror = () => {
      workerDisabled = true
      workerInstance = null
      for (const [id, entry] of pending) {
        pending.delete(id)
        entry.resolve(entry.fallback())
      }
    }
    workerInstance = w
    return w
  } catch {
    workerDisabled = true
    return null
  }
}

export function peekCompiledHostSource(source: string, slot: HostSlot = 'Block'): HostCompileResult | undefined {
  return cacheGet(cacheKey(source, slot))
}

/**
 * 异步编译沙箱 JSX/TSX：
 * - 命中 LRU 缓存时 0ms 直接返回
 * - 浏览器支持 Web Worker 时在独立线程运行 Sucrase 转译，避免阻塞主线程输入与动画
 * - Worker 不可用（jsdom/SSR/CSP 限制）或异常时无缝降级为主线程同步编译
 */
export function compileHostSourceAsync(
  source: string,
  slot: HostSlot = 'Block',
): Promise<HostCompileResult> {
  const key = cacheKey(source, slot)
  const hit = cacheGet(key)
  if (hit) return Promise.resolve(hit)

  const fallback = (): HostCompileResult => {
    const res = compileHostSource(source, slot)
    cacheSet(key, res)
    return res
  }

  const worker = getWorker()
  if (!worker) return Promise.resolve(fallback())

  const id = nextReqId++
  return new Promise<HostCompileResult>((resolve) => {
    pending.set(id, {
      resolve: (res) => {
        cacheSet(key, res)
        resolve(res)
      },
      fallback,
    })
    try {
      const req: SandboxWorkerRequest = { id, source, slot }
      worker.postMessage(req)
    } catch {
      pending.delete(id)
      workerDisabled = true
      resolve(fallback())
    }
  })
}

/**
 * React Hook：优先返回 LRU 缓存结果，后台通过 Web Worker 转译新源码并用 startTransition 平滑提交。
 * 在无 Worker 环境（Vitest / SSR）下同步返回，保持 100% 确定性。
 */
export function useCompiledHostSource(source: string, slot: HostSlot = 'Block'): HostCompileResult {
  const [state, setState] = useState<{ key: string; result: HostCompileResult }>(() => {
    const key = cacheKey(source, slot)
    const cached = cacheGet(key)
    if (cached) return { key, result: cached }
    if (!workerFactory && typeof Worker !== 'function') {
      const sync = compileHostSource(source, slot)
      cacheSet(key, sync)
      return { key, result: sync }
    }
    return { key: '', result: { ok: false, error: '' } }
  })

  const currentKey = cacheKey(source, slot)
  const cachedNow = cacheGet(currentKey)

  useEffect(() => {
    if (cachedNow) {
      if (state.key !== currentKey) {
        setState({ key: currentKey, result: cachedNow })
      }
      return
    }
    let cancelled = false
    void compileHostSourceAsync(source, slot).then((res) => {
      if (cancelled) return
      startTransition(() => {
        setState({ key: currentKey, result: res })
      })
    })
    return () => {
      cancelled = true
    }
  }, [cachedNow, currentKey, slot, source, state.key])

  if (cachedNow) return cachedNow
  if (state.key === currentKey) return state.result
  // 无 Worker 时在首帧同步算出，不闪烁
  if (!workerFactory && typeof Worker !== 'function') {
    const sync = compileHostSource(source, slot)
    cacheSet(currentKey, sync)
    return sync
  }
  // 源码变更编译中：继续展示上一份已编译预览避免闪烁
  return state.result
}
