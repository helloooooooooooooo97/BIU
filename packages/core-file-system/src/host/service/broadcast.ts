import type { Context } from 'cordis'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import { getHttpPort, getRealtimePort, type AuthorizationPort } from '@biu/host-runtime/ports'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import {
  DATABASE_CHANNEL,
  compactRecordDelta,
  databaseChannelPayload,
  type DbRecord,
  type FsdbRecordDelta,
} from '@biu/type-file-system'
import {
  NOTICES_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../../paths.ts'
import type { DatabaseAccessPolicy } from '../access-policy.ts'
import { splitPath } from '../db-query-helpers.ts'
import { currentOriginClientId } from '../http-routes-shared.ts'
import type { TagStore } from '../tags-store.ts'

export function broadcastDatabaseEvent(
  ctx: Context,
  type: string,
  payload: unknown,
  workspaceId?: string,
  accountId?: string,
): void {
  const http = getHttpPort(ctx)
  if (http?.broadcast) {
    http.broadcast(type, payload, workspaceId, accountId)
    return
  }
  const realtime = getRealtimePort(ctx)
  if (!realtime?.publish) return
  try {
    const pending = realtime.publish('biu:ws:broadcast', {
      type,
      payload,
      workspaceId: workspaceId ?? '',
      accountId: accountId ?? '',
      sessionId: '',
    })
    if (pending && typeof (pending as Promise<void>).catch === 'function') {
      ;(pending as Promise<void>).catch((err) => {
        ctx.logger?.('database')?.warn(`realtime publish failed (biu:ws:broadcast): ${String(err)}`)
      })
    }
  } catch (err) {
    ctx.logger?.('database')?.warn(`realtime publish failed (biu:ws:broadcast): ${String(err)}`)
  }
}

export function collapseBumpPaths(paths: Set<string>): string[] {
  if (paths.size <= 1) return [...paths]
  const byCollection = new Map<string, { hasCollection: boolean; records: string[] }>()
  for (const p of paths) {
    const col = normalizeCollectionPath(p)
    if (!col) continue
    let bucket = byCollection.get(col)
    if (!bucket) {
      bucket = { hasCollection: false, records: [] }
      byCollection.set(col, bucket)
    }
    if (p === col) bucket.hasCollection = true
    else bucket.records.push(p)
  }
  const out: string[] = []
  for (const [col, bucket] of byCollection) {
    if (bucket.hasCollection || bucket.records.length > 4) {
      out.push(col)
    } else {
      out.push(...bucket.records)
    }
  }
  return out
}

export interface BroadcastHubHost {
  readonly ctx: Context
  readonly tags: TagStore
  readonly access: DatabaseAccessPolicy
  authorization(): AuthorizationPort | undefined
  deviceWorkspace(): boolean
  clearVisibleCaches(path?: string, workspaceId?: string): void
  buildRecordsAllPayload?: () => Record<string, unknown>
  buildContentPayload?: (path: string, privateOnly: boolean) => Record<string, unknown>
  onCollapsedTagsTarget?: (
    targetPath: string,
    emit: (payload: Record<string, unknown>) => void,
  ) => boolean
}

type PendingBumpTenant = {
  workspaceId: string
  accountId: string
  originClientId: string
  paths: Set<string>
  all: boolean
  deltas: Map<string, Array<{ delta: FsdbRecordDelta; privateOnly: boolean }>>
  deltaOverflow: Set<string>
}

export class DatabaseBroadcastHub {
  private batchBumpDepth = 0
  private bumpQueued = false
  private pendingBumpTenants = new Map<string, PendingBumpTenant>()

  constructor(private readonly host: BroadcastHubHost) {}

  async withBatchBump<T>(run: () => Promise<T>): Promise<T> {
    this.batchBumpDepth += 1
    try {
      return await run()
    } finally {
      this.batchBumpDepth = Math.max(0, this.batchBumpDepth - 1)
    }
  }

  notifyShareChange(): void {
    const workspaceId = resolveScopedWorkspaceId(this.host.ctx)
    this.host.access.clearCaches(workspaceId || undefined)
    this.bump()
  }

  notifyTagCatalog(): void {
    const workspaceId = resolveScopedWorkspaceId(this.host.ctx)
    this.host.clearVisibleCaches(TAGS_COLLECTION_PATH, workspaceId || undefined)
    this.host.ctx.emit('database/change', TAGS_COLLECTION_PATH)
    const accountId = currentAccountId()
    const originClientId = currentOriginClientId()
    const base = databaseChannelPayload('tags')
    broadcastDatabaseEvent(
      this.host.ctx,
      DATABASE_CHANNEL,
      originClientId ? { ...base, originClientId } : base,
      workspaceId || undefined,
      accountId || undefined,
    )
  }

  notifyViewCatalog(path?: string): void {
    const workspaceId = resolveScopedWorkspaceId(this.host.ctx)
    this.host.clearVisibleCaches(VIEWS_COLLECTION_PATH, workspaceId || undefined)
    this.host.ctx.emit('database/change', VIEWS_COLLECTION_PATH)
    const recPath = String(path ?? '').trim()
    const accountId = currentAccountId()
    const originClientId = currentOriginClientId()
    const base = databaseChannelPayload('views', recPath ? { path: recPath } : {})
    broadcastDatabaseEvent(
      this.host.ctx,
      DATABASE_CHANNEL,
      originClientId ? { ...base, originClientId } : base,
      workspaceId || undefined,
      accountId || undefined,
    )
  }

  /**
   * 计算记录在 SSE 增量补丁中的广播权限边界：
   * - 'workspace'：单机工作区或空间可见记录，直接随空间广播携带 delta
   * - 'private'：仅本人可见的私人记录，仅携带 private:true 发往当前账号自己的终端
   * - 'fallback'：显式共享给特定协作者的记录，回退无字段的集合路径广播避免跨人泄漏
   */
  deltaBroadcastVisibility(
    collectionPath: string,
    recordId: string,
    row?: DbRecord,
  ): 'workspace' | 'private' | 'fallback' {
    if (this.host.deviceWorkspace() || !this.host.authorization()) return 'workspace'
    try {
      if (this.host.access.hasExternalAccess(collectionPath, recordId)) return 'fallback'
      const stored = this.host.access.ownershipOf(collectionPath, recordId)
      const label = this.host.access.shareScopeLabel(collectionPath, recordId, row ?? ({ id: recordId } as DbRecord), stored)
      if (label === '空间') return 'workspace'
      if (label === '私人') return 'private'
      return 'fallback'
    } catch {
      return 'fallback'
    }
  }

  async deltaBroadcastVisibilityAsync(
    collectionPath: string,
    recordId: string,
    row?: DbRecord,
  ): Promise<'workspace' | 'private' | 'fallback'> {
    if (this.host.deviceWorkspace() || !this.host.authorization()) return 'workspace'
    try {
      await this.host.access.warmCollectionOverlayAsync(collectionPath)
      if (await this.host.access.hasExternalAccessAsync(collectionPath, recordId)) return 'fallback'
      const stored = await this.host.access.ownershipOfAsync(collectionPath, recordId)
      const label = this.host.access.shareScopeLabel(collectionPath, recordId, row ?? ({ id: recordId } as DbRecord), stored)
      if (label === '空间') return 'workspace'
      if (label === '私人') return 'private'
      return 'fallback'
    } catch {
      return 'fallback'
    }
  }

  resolveBroadcastPrivacy(path?: string): { privateOnly: boolean; accountId: string } {
    const accountId = currentAccountId()
    if (this.host.deviceWorkspace() || !this.host.authorization()) {
      return { privateOnly: false, accountId }
    }
    const clean = String(path ?? '').trim()
    if (!clean) return { privateOnly: false, accountId }
    const parts = splitPath(clean)
    if (parts.length < 2) return { privateOnly: false, accountId }
    const collection = normalizeCollectionPath(`/${parts[0]}`)
    const recordId = parts.slice(1).join('/')
    const vis = this.deltaBroadcastVisibility(collection, recordId)
    if (vis === 'private' || (vis === 'fallback' && this.host.access.ownershipOf(collection, recordId) === 'personal')) {
      const ownerId = accountId || this.host.access.recordOwner(collection, recordId)
      return { privateOnly: true, accountId: ownerId }
    }
    return { privateOnly: false, accountId }
  }

  async resolveBroadcastPrivacyAsync(path?: string): Promise<{ privateOnly: boolean; accountId: string }> {
    const accountId = currentAccountId()
    if (this.host.deviceWorkspace() || !this.host.authorization()) {
      return { privateOnly: false, accountId }
    }
    const clean = String(path ?? '').trim()
    if (!clean) return { privateOnly: false, accountId }
    const parts = splitPath(clean)
    if (parts.length < 2) return { privateOnly: false, accountId }
    const collection = normalizeCollectionPath(`/${parts[0]}`)
    const recordId = parts.slice(1).join('/')
    const vis = await this.deltaBroadcastVisibilityAsync(collection, recordId)
    if (vis === 'private' || (vis === 'fallback' && (await this.host.access.ownershipOfAsync(collection, recordId)) === 'personal')) {
      const ownerId = accountId || (await this.host.access.recordOwnerAsync(collection, recordId))
      return { privateOnly: true, accountId: ownerId }
    }
    return { privateOnly: false, accountId }
  }

  async resolveAssetBroadcastPrivacyAsync(
    name: string,
    path?: string,
  ): Promise<{ privateOnly: boolean; accountId: string }> {
    if (path) return this.resolveBroadcastPrivacyAsync(path)
    const accountId = currentAccountId()
    if (this.host.deviceWorkspace() || !this.host.authorization()) {
      return { privateOnly: false, accountId }
    }
    const refs = await this.host.tags.recordsReferencingAssetAsync(name)
    if (refs.length === 0) {
      return { privateOnly: true, accountId }
    }
    const results = await Promise.all(
      refs.map((ref) => this.resolveBroadcastPrivacyAsync(`${ref.collection}/${ref.record_id}`)),
    )
    const allPrivate = results.every((r) => r.privateOnly)
    return { privateOnly: allPrivate, accountId }
  }

  private emitContentNotification(
    path: string,
    version: number | undefined,
    workspaceId: string,
    privateOnly: boolean,
    accountId: string,
    originClientId: string,
  ): void {
    const base =
      this.host.buildContentPayload?.(path, privateOnly) ??
      databaseChannelPayload('content', {
        path,
        ...(privateOnly ? { private: true } : {}),
      })
    const payload =
      originClientId || (typeof version === 'number' && Number.isInteger(version) && version > 0)
        ? {
            ...base,
            ...(originClientId ? { originClientId } : {}),
            ...(typeof version === 'number' && Number.isInteger(version) && version > 0 ? { version } : {}),
          }
        : base
    broadcastDatabaseEvent(this.host.ctx, DATABASE_CHANNEL, payload, workspaceId || undefined, accountId || undefined)
  }

  async notifyContentAsync(path: string, version?: number): Promise<void> {
    const workspaceId = resolveScopedWorkspaceId(this.host.ctx)
    const originClientId = currentOriginClientId()
    const { privateOnly, accountId } = await this.resolveBroadcastPrivacyAsync(path)
    this.emitContentNotification(path, version, workspaceId, privateOnly, accountId, originClientId)
  }

  notifyContent(path: string, version?: number): void {
    if (this.host.deviceWorkspace() || !this.host.authorization()) {
      this.emitContentNotification(
        path,
        version,
        resolveScopedWorkspaceId(this.host.ctx),
        false,
        currentAccountId(),
        currentOriginClientId(),
      )
      return
    }
    void this.notifyContentAsync(path, version).catch(() => undefined)
  }

  bump(path?: string, delta?: FsdbRecordDelta, opts?: { privateDelta?: boolean; workspaceId?: string }): void {
    if (this.batchBumpDepth > 0) return
    const workspaceId = String(opts?.workspaceId ?? '').trim() || resolveScopedWorkspaceId(this.host.ctx)
    this.host.clearVisibleCaches(path, workspaceId || undefined)
    this.host.ctx.emit('database/change', path)
    const accountId = currentAccountId()
    const originClientId = currentOriginClientId()
    const key = `${workspaceId}\0${accountId}\0${originClientId}`
    let entry = this.pendingBumpTenants.get(key)
    if (!entry) {
      entry = {
        workspaceId,
        accountId,
        originClientId,
        paths: new Set(),
        all: false,
        deltas: new Map(),
        deltaOverflow: new Set(),
      }
      this.pendingBumpTenants.set(key, entry)
    }
    const cleanPath = String(path ?? '').trim()
    if (cleanPath) {
      entry.paths.add(cleanPath)
      const col = normalizeCollectionPath(cleanPath) || cleanPath
      const safeDelta = delta ? compactRecordDelta(delta) : undefined
      if (safeDelta && !entry.deltaOverflow.has(col)) {
        let list = entry.deltas.get(col)
        if (!list) {
          list = []
          entry.deltas.set(col, list)
        }
        if (list.length >= 4) {
          entry.deltaOverflow.add(col)
          entry.deltas.delete(col)
        } else {
          list.push({ delta: safeDelta, privateOnly: Boolean(opts?.privateDelta) })
        }
      } else if (!safeDelta) {
        entry.deltaOverflow.add(col)
        entry.deltas.delete(col)
      }
    } else {
      entry.all = true
    }
    if (this.bumpQueued) return
    this.bumpQueued = true
    queueMicrotask(() => this.flushPendingBumps())
  }

  private flushPendingBumps(): void {
    this.bumpQueued = false
    const tenants = [...this.pendingBumpTenants.values()]
    this.pendingBumpTenants.clear()
    for (const tenant of tenants) {
      const withOrigin = <T extends Record<string, unknown>>(payload: T): T =>
        tenant.originClientId ? ({ ...payload, originClientId: tenant.originClientId } as T) : payload
      if (tenant.all || tenant.paths.size === 0) {
        broadcastDatabaseEvent(
          this.host.ctx,
          DATABASE_CHANNEL,
          withOrigin(this.host.buildRecordsAllPayload?.() ?? databaseChannelPayload('records')),
          tenant.workspaceId || undefined,
          tenant.accountId || undefined,
        )
        continue
      }
      const collapsed = collapseBumpPaths(tenant.paths)
      let sentTags = false
      let sentNotices = false
      for (const targetPath of collapsed) {
        const col = normalizeCollectionPath(targetPath) || targetPath
        const queuedDeltas = !tenant.deltaOverflow.has(col) ? tenant.deltas.get(col) : undefined
        if (queuedDeltas && queuedDeltas.length > 0 && targetPath === col) {
          for (const item of queuedDeltas) {
            broadcastDatabaseEvent(
              this.host.ctx,
              DATABASE_CHANNEL,
              withOrigin(
                databaseChannelPayload('records', {
                  path: targetPath,
                  delta: item.delta,
                  ...(item.privateOnly ? { private: true } : {}),
                }),
              ),
              tenant.workspaceId || undefined,
              tenant.accountId || undefined,
            )
          }
        } else if (targetPath !== col && this.host.tags.hasSqlDriver()) {
          void this.resolveBroadcastPrivacyAsync(targetPath)
            .then((targetPrivacy) => {
              broadcastDatabaseEvent(
                this.host.ctx,
                DATABASE_CHANNEL,
                withOrigin(
                  databaseChannelPayload('records', {
                    path: targetPath,
                    ...(targetPrivacy?.privateOnly ? { private: true } : {}),
                  }),
                ),
                tenant.workspaceId || undefined,
                (targetPrivacy?.privateOnly ? targetPrivacy.accountId || tenant.accountId : tenant.accountId) ||
                  undefined,
              )
            })
            .catch(() => undefined)
        } else {
          const targetPrivacy = targetPath !== col ? this.resolveBroadcastPrivacy(targetPath) : null
          broadcastDatabaseEvent(
            this.host.ctx,
            DATABASE_CHANNEL,
            withOrigin(
              databaseChannelPayload('records', {
                path: targetPath,
                ...(targetPrivacy?.privateOnly ? { private: true } : {}),
              }),
            ),
            tenant.workspaceId || undefined,
            (targetPrivacy?.privateOnly ? targetPrivacy.accountId || tenant.accountId : tenant.accountId) || undefined,
          )
        }
        if (!sentTags) {
          const emitTagsPayload = (payload: Record<string, unknown>) => {
            broadcastDatabaseEvent(
              this.host.ctx,
              DATABASE_CHANNEL,
              withOrigin(payload),
              tenant.workspaceId || undefined,
              tenant.accountId || undefined,
            )
          }
          if (this.host.onCollapsedTagsTarget) {
            if (this.host.onCollapsedTagsTarget(targetPath, emitTagsPayload)) sentTags = true
          } else if (targetPath === TAGS_COLLECTION_PATH || targetPath.startsWith(`${TAGS_COLLECTION_PATH}/`)) {
            sentTags = true
            emitTagsPayload(databaseChannelPayload('tags'))
          }
        }
        if (
          !sentNotices &&
          (targetPath === NOTICES_COLLECTION_PATH || targetPath.startsWith(`${NOTICES_COLLECTION_PATH}/`))
        ) {
          sentNotices = true
          broadcastDatabaseEvent(
            this.host.ctx,
            'notices/change',
            { ts: Date.now(), ...(tenant.workspaceId ? { workspaceId: tenant.workspaceId } : {}) },
            tenant.workspaceId || undefined,
            tenant.accountId || undefined,
          )
        }
      }
    }
  }
}
