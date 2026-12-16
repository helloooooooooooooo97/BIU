import { AsyncLocalStorage } from 'node:async_hooks'
import { BoundedMap } from '@biu/web-client/cache'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import type { CollectionSchemaPack, SchemaFieldValue } from '@biu/type-file-system'
import type { PageBanner } from '../../page-banner.ts'
import type { RecordMetaSnapshot, RecordMetaStore } from '../record-meta-store.ts'
import type { OverlayPrefetchFrame, TagListCacheEntry, TagStoreState } from './types.ts'

export class TagStoreRuntime implements TagStoreState {
  private rootDriver: SqlDriverPort | null = null
  private ownsDriver = false
  readonly asyncPrefetchAls = new AsyncLocalStorage<OverlayPrefetchFrame>()
  readonly ensuredGroupDrivers = new WeakSet<SqlDriverPort>()
  readonly ensuringGroupDrivers = new WeakMap<SqlDriverPort, Promise<void>>()
  readonly filledCountsCache = new BoundedMap<string, { version: number; data: Record<string, Record<string, number>> }>(64)
  readonly observedOptionsCache = new BoundedMap<string, { version: number; data: Record<string, string[]> }>(256)
  readonly driverListCache = new BoundedMap<string, TagListCacheEntry>(64)
  readonly deletedIdsCache = new BoundedMap<string, { rev: number; ids: Set<string> }>(256)
  statsVersion = 0
  deletedRev = 0
  onDeletedChange: ((event: { workspaceId: string; collection: string }) => void) | null = null

  constructor(readonly metaStore: RecordMetaStore) {}

  setSqlDriver(driver: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    this.closeOwnedDriver(driver)
    this.rootDriver = driver
    this.ownsDriver = Boolean(driver && opts?.ownsDriver)
    this.driverListCache.clear()
    this.deletedIdsCache.clear()
    this.invalidateStatsCache()
  }

  private closeOwnedDriver(except?: SqlDriverPort | null) {
    if (!this.rootDriver || this.rootDriver === except) return
    const prev = this.rootDriver
    const owned = this.ownsDriver
    this.rootDriver = null
    this.ownsDriver = false
    if (owned) {
      void prev.close().catch(() => undefined)
    }
  }

  hasSqlDriver(): boolean {
    return Boolean(this.rootDriver)
  }

  driverFor(workspaceId?: string): SqlDriverPort | null {
    if (!this.rootDriver) return null
    const ws = String(workspaceId !== undefined ? workspaceId : currentRequestWorkspaceId()).trim()
    return typeof this.rootDriver.forWorkspace === 'function' ? this.rootDriver.forWorkspace(ws) : this.rootDriver
  }

  ensureDriver(workspaceId?: string): SqlDriverPort {
    const existing = this.driverFor(workspaceId)
    if (!existing) {
      throw new Error('TagStore requires an injected SqlDriverPort via constructor or setSqlDriver()')
    }
    return existing
  }

  getCacheStats() {
    return {
      filledCounts: { size: this.filledCountsCache.size, maxSize: this.filledCountsCache.maxSize },
      observedOptions: { size: this.observedOptionsCache.size, maxSize: this.observedOptionsCache.maxSize },
      shards: 0,
    }
  }

  invalidateStatsCache() {
    this.statsVersion += 1
    this.filledCountsCache.clear()
    this.observedOptionsCache.clear()
    this.driverListCache.clear()
  }

  invalidatePrefetchKey(collection: string, recordId: string, kind: 'tags' | 'meta' | 'banner' | 'both') {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame) {
      if (kind === 'tags' || kind === 'both') asyncFrame.tags?.delete(key)
      if (kind === 'meta' || kind === 'both') asyncFrame.meta?.delete(key)
      if (kind === 'banner' || kind === 'both') asyncFrame.banners?.delete(key)
    }
  }

  close() {
    this.closeOwnedDriver()
    this.driverListCache.clear()
    this.deletedIdsCache.clear()
    this.invalidateStatsCache()
  }

  closeWorkspace(workspaceId: string) {
    const ws = workspaceId.trim()
    if (ws) {
      this.driverListCache.delete(ws)
      this.deletedIdsCache.clear()
      this.deletedRev += 1
      this.invalidateStatsCache()
    }
  }

  // ---- Pure in-memory cache readers ----

  list(query = ''): CollectionSchemaPack[] {
    const q = query.trim().toLowerCase()
    const wsScope = currentRequestWorkspaceId().trim()
    const cached = this.driverListCache.get(wsScope)
    if (!cached || cached.version !== this.statsVersion) return []
    if (!q) return cached.packs.slice()
    return cached.packs.filter(
      (pack) => pack.id.toLowerCase().includes(q) || pack.label.toLowerCase().includes(q),
    )
  }

  get(idOrLabel: string): CollectionSchemaPack | null {
    const want = String(idOrLabel ?? '').trim()
    if (!want) return null
    const wsScope = currentRequestWorkspaceId().trim()
    const cached = this.driverListCache.get(wsScope)
    if (cached && cached.version === this.statsVersion) {
      return cached.byId.get(want) ?? cached.byLabel.get(want) ?? null
    }
    return null
  }

  recordTag(collection: string, recordId: string): SchemaFieldValue | null {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.tags && asyncFrame.tags.has(key)) return asyncFrame.tags.get(key) ?? null
    return null
  }

  recordMeta(collection: string, recordId: string): RecordMetaSnapshot | null {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.meta && asyncFrame.meta.has(key)) return asyncFrame.meta.get(key) ?? null
    return null
  }

  recordBanner(collection: string, recordId: string): PageBanner | null {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.banners && asyncFrame.banners.has(key)) return asyncFrame.banners.get(key) ?? null
    return null
  }

  deletedIds(collection: string): Set<string> {
    const cacheKey = `${currentRequestWorkspaceId().trim()}\0${collection}`
    const hit = this.deletedIdsCache.get(cacheKey)
    if (hit && hit.rev === this.deletedRev) return hit.ids
    return new Set()
  }

  isDeleted(collection: string, recordId: string): boolean {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.asyncPrefetchAls.getStore()
    if (asyncFrame?.meta && asyncFrame.meta.has(key)) {
      const meta = asyncFrame.meta.get(key)
      return Boolean(meta?.deletedAt && meta.deletedAt > 0)
    }
    const cacheKey = `${currentRequestWorkspaceId().trim()}\0${collection}`
    const hit = this.deletedIdsCache.get(cacheKey)
    if (hit && hit.rev === this.deletedRev) return hit.ids.has(recordId)
    return false
  }
}
