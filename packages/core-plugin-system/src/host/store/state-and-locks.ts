import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from 'cordis'
import { BoundedMap } from '@biu/web-client/cache'
import { isVitestRuntime } from '@biu/host-runtime/env'
import { getBlobPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { emptyState, readStateAsync, readStateSync, writeStateAsync } from '../plugin-manifest-io.ts'
import type { StoreState } from '../plugin-store-types.ts'

export const BUILTIN_CACHE_TTL_MS = 30_000
export const MAX_BUILTIN_CACHE_ENTRIES = 2048

export type BuiltinCacheEntry = {
  value: boolean
  checkedAt: number
  sandboxMtimeMs: number
  pluginMtimeMs: number
}

function statMtimeMsSync(file: string): number {
  try {
    return statSync(file).mtimeMs
  } catch {
    return -1
  }
}

async function statMtimeMsAsync(file: string): Promise<number> {
  try {
    return (await stat(file)).mtimeMs
  } catch {
    return -1
  }
}

/** Re-entrant per-plugin async operation lock keyed by plugin ID. */
export class PluginOpLockRegistry {
  private readonly locks = new Map<string, Promise<void>>()
  private readonly held = new AsyncLocalStorage<Set<string>>()

  run<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const held = this.held.getStore()
    if (held?.has(id)) {
      return fn()
    }
    const runWithHeld = () => {
      const nextHeld = new Set(held)
      nextHeld.add(id)
      return this.held.run(nextHeld, fn)
    }
    const prev = this.locks.get(id) ?? Promise.resolve()
    const next = prev.then(runWithHeld, runWithHeld)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.locks.set(id, tail)
    void tail
      .finally(() => {
        if (this.locks.get(id) === tail) this.locks.delete(id)
      })
      .catch(() => undefined)
    return next
  }
}

/** Caches whether a plugin ID is a repository-shipped builtin manifest. */
export class BuiltinPluginCache {
  readonly entries = new BoundedMap<string, BuiltinCacheEntry>(MAX_BUILTIN_CACHE_ENTRIES)

  constructor(
    private readonly sandboxPath: (id: string) => string,
    private readonly pluginPath: (id: string) => string,
  ) {}

  clear(): void {
    this.entries.clear()
  }

  /** 随仓库发布的 .plugin-dev 插件。用户后来开的沙箱没有这个标记。异步非阻塞版本供 HTTP/runtime 路径调用。 */
  async isBuiltinAsync(id: string): Promise<boolean> {
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) return false
    const now = Date.now()
    const cached = this.entries.get(id)
    const isVitest = isVitestRuntime()
    if (cached && !isVitest && now - cached.checkedAt < BUILTIN_CACHE_TTL_MS) {
      return cached.value
    }
    const sandboxFile = join(this.sandboxPath(id), 'manifest.json')
    const pluginFile = join(this.pluginPath(id), 'manifest.json')
    const [sandboxMtimeMs, pluginMtimeMs] = await Promise.all([
      statMtimeMsAsync(sandboxFile),
      statMtimeMsAsync(pluginFile),
    ])
    if (cached && cached.sandboxMtimeMs === sandboxMtimeMs && cached.pluginMtimeMs === pluginMtimeMs) {
      cached.checkedAt = now
      return cached.value
    }
    let result = false
    for (const [file, mtime] of [
      [sandboxFile, sandboxMtimeMs],
      [pluginFile, pluginMtimeMs],
    ] as const) {
      if (mtime < 0) continue
      try {
        const raw = JSON.parse(await readFile(file, 'utf8')) as { id?: unknown; builtin?: unknown }
        if (raw.builtin === true && String(raw.id ?? '') === id) {
          result = true
          break
        }
      } catch {
        /* 坏清单不当内置 */
      }
    }
    this.entries.set(id, { value: result, checkedAt: now, sandboxMtimeMs, pluginMtimeMs })
    return result
  }

  /** 同步版本仅保留给外部同步端口（registerBuiltinPluginLookup / PluginStorePort.isBuiltin）与同步测试断言。 */
  isBuiltin(id: string): boolean {
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) return false
    const now = Date.now()
    const cached = this.entries.get(id)
    const isVitest = isVitestRuntime()
    if (cached && !isVitest && now - cached.checkedAt < BUILTIN_CACHE_TTL_MS) {
      return cached.value
    }
    const sandboxFile = join(this.sandboxPath(id), 'manifest.json')
    const pluginFile = join(this.pluginPath(id), 'manifest.json')
    const sandboxMtimeMs = statMtimeMsSync(sandboxFile)
    const pluginMtimeMs = statMtimeMsSync(pluginFile)
    if (cached && cached.sandboxMtimeMs === sandboxMtimeMs && cached.pluginMtimeMs === pluginMtimeMs) {
      cached.checkedAt = now
      return cached.value
    }
    let result = false
    for (const [file, mtime] of [
      [sandboxFile, sandboxMtimeMs],
      [pluginFile, pluginMtimeMs],
    ] as const) {
      if (mtime < 0) continue
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown; builtin?: unknown }
        if (raw.builtin === true && String(raw.id ?? '') === id) {
          result = true
          break
        }
      } catch {
        /* 坏清单不当内置 */
      }
    }
    this.entries.set(id, { value: result, checkedAt: now, sandboxMtimeMs, pluginMtimeMs })
    return result
  }
}

/** Manages local store.json state persistence while remaining fail-closed in cloud/distributed mode. */
export class PluginStateController {
  private state: StoreState = emptyState()
  private stateWriteQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly ctx: Context,
    private readonly statePath: string,
    private readonly onInvalidate: () => void,
  ) {}

  getState(): StoreState {
    return this.state
  }

  isCloudOrDistributed(): boolean {
    return getRuntimeCapabilities().isCloudMode || getBlobPort(this.ctx)?.isDistributed === true
  }

  openLocalState(): boolean {
    if (this.isCloudOrDistributed()) {
      this.state = emptyState()
      return false
    }
    this.state = readStateSync(this.statePath)
    return true
  }

  async openLocalStateAsync(): Promise<boolean> {
    if (this.isCloudOrDistributed()) {
      this.state = emptyState()
      return false
    }
    await mkdir(dirname(this.statePath), { recursive: true })
    this.state = await readStateAsync(this.statePath)
    return true
  }

  writeState(): Promise<void> {
    this.onInvalidate()
    if (this.isCloudOrDistributed()) {
      return Promise.resolve()
    }
    const snapshot = this.state
    const run = this.stateWriteQueue.then(
      () => writeStateAsync(this.statePath, snapshot),
      () => writeStateAsync(this.statePath, snapshot),
    )
    this.stateWriteQueue = run.catch(() => undefined)
    return run
  }

  updateState(updater: (prev: StoreState) => StoreState): Promise<void> {
    this.state = updater(this.state)
    return this.writeState()
  }

  isEnabled(id: string): boolean {
    return this.state.enabled.includes(id)
  }

  setEnabled(id: string, enabled: boolean): Promise<void> {
    const next = new Set(this.state.enabled)
    if (enabled) next.add(id)
    else next.delete(id)
    this.state = {
      enabled: [...next].sort(),
      lastRunAt: this.state.lastRunAt,
      pinnedVersions: this.state.pinnedVersions,
    }
    return this.writeState()
  }

  setLocalPinnedVersion(id: string, codeHash: string | null): Promise<void> {
    const next = { ...this.state.pinnedVersions }
    if (codeHash) next[id] = codeHash
    else delete next[id]
    this.state = { ...this.state, pinnedVersions: next }
    return this.writeState()
  }

  touchLastRun(id: string): Promise<void> {
    this.state = { ...this.state, lastRunAt: { ...this.state.lastRunAt, [id]: Date.now() } }
    return this.writeState()
  }
}
