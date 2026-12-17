import type { Context } from 'cordis'
import { isVitestRuntime } from '@biu/host-runtime/env'
import { currentAccountId } from '@biu/host-runtime/data-paths'
import {
  getAccountPort,
  getBlobPort,
  getObservabilityPort,
  getRealtimePort,
  getSqlDriverPort,
  type AuthorizationPort,
  type ObservabilityPort,
  type PermissionAction,
  type SqlDriverPort,
} from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { ASSET_GC_INTERVAL_MS } from '@biu/host-storage/gc'
import type { DatabaseAccessPolicy } from '../access-policy.ts'
import { runWorkspaceAssetGc } from '../asset-gc-run.ts'
import type { FileSystemAssets } from '../assets-store.ts'
import type { ContentTurnService } from '../content-turn-service.ts'
import type { DatabaseQueryEngine } from '../db-query-engine.ts'
import type { RecordViewsStore } from '../record-views.ts'
import type { SavedViewsStore, StoredView } from '../saved-views.ts'
import type { SharesStore } from '../shares-store.ts'
import type { TagStore } from '../tags-store.ts'

export interface RuntimePortBindingHost {
  readonly tags: TagStore
  readonly shares: SharesStore
  readonly recordViews: RecordViewsStore
  readonly access: DatabaseAccessPolicy
  readonly queryEngine: DatabaseQueryEngine
  getAssets(): FileSystemAssets
  getSavedViews(): SavedViewsStore | undefined
  subscribeAuthInvalidate(auth: AuthorizationPort): () => void
}

export interface BoundAuthorizationController {
  current(): AuthorizationPort | undefined
}

export function bindDatabaseRuntimePorts(
  ctx: Context,
  host: RuntimePortBindingHost,
): BoundAuthorizationController {
  const bindSqlDriver = (driver: SqlDriverPort | null) => {
    host.tags.setSqlDriver(driver)
    host.shares.setSqlDriver(driver)
    host.recordViews.setSqlDriver(driver)
    host.getSavedViews()?.setSqlDriver(driver)
  }
  const initialDriver = getSqlDriverPort(ctx)
  if (initialDriver) bindSqlDriver(initialDriver)
  ctx.inject(['sqlDriver'], (inner) => {
    const next = getSqlDriverPort(inner)
    if (!next) return
    bindSqlDriver(next)
    return () => {
      bindSqlDriver(null)
    }
  })

  const initialBlob = getBlobPort(ctx)
  if (initialBlob) host.getAssets().setBlobStore(initialBlob)
  ctx.inject(['blob'], (inner) => {
    const next = getBlobPort(inner)
    if (!next) return
    host.getAssets().setBlobStore(next)
    return () => {
      if (host.getAssets().blobStore() === next) host.getAssets().setBlobStore(undefined)
    }
  })

  let boundAuth: AuthorizationPort | undefined
  let unbindAuth: (() => void) | undefined

  const attachAuth = (auth: AuthorizationPort | undefined) => {
    if (!auth || auth === boundAuth) return
    unbindAuth?.()
    boundAuth = auth
    const off = host.subscribeAuthInvalidate(auth)
    unbindAuth = off
    return off
  }

  ctx.inject(['account'], (inner) => {
    const auth = getAccountPort(inner)?.authorization
    if (!auth) return
    const off = attachAuth(auth)
    return () => {
      off?.()
      if (unbindAuth === off) {
        unbindAuth = undefined
        boundAuth = undefined
      }
    }
  })
  ctx.effect(() => () => {
    unbindAuth?.()
    unbindAuth = undefined
    boundAuth = undefined
  }, 'database.auth-cleanup')

  let attachedObs: ObservabilityPort | undefined
  let detachObsList: Array<() => void> = []
  const detachAllObs = () => {
    for (const fn of detachObsList) {
      try {
        fn()
      } catch {
        /* ignore */
      }
    }
    detachObsList = []
  }
  const bindObs = (obs: ObservabilityPort | undefined) => {
    if (!obs || obs === attachedObs) return
    detachAllObs()
    attachedObs = obs
    detachObsList = [
      obs.registerCacheStat('fsdb.visibleCache', () => host.queryEngine.getVisibleCacheStats()),
      obs.registerCacheStat('fsdb.accessOwnership', () => host.access.getCacheStats().ownership),
      obs.registerCacheStat('fsdb.accessPushdownAuthz', () => host.access.getCacheStats().pushdownAuthz),
      obs.registerCacheStat('fsdb.tagFilledCounts', () => host.tags.getCacheStats().filledCounts),
      obs.registerCacheStat('fsdb.tagObservedOptions', () => host.tags.getCacheStats().observedOptions),
      obs.registerCacheStat('fsdb.sharesPassword', () => host.shares.getCacheStats()),
      obs.registerCacheStat('fsdb.savedViews', () => {
        const s = host.getSavedViews()?.getCacheStats()
        return { size: s?.size ?? 0, maxSize: s?.maxSize ?? 0 }
      }),
    ]
  }
  ctx.effect(() => {
    bindObs(getObservabilityPort(ctx))
    return () => {
      detachAllObs()
      attachedObs = undefined
    }
  }, 'fsdb.observability')
  ctx.inject(['observability'], (obsCtx) => {
    const obs = getObservabilityPort(obsCtx)
    bindObs(obs)
    return () => {
      if (attachedObs === obs) {
        detachAllObs()
        attachedObs = undefined
      }
    }
  })

  return {
    current: () => {
      const auth = getAccountPort(ctx)?.authorization
      if (auth && auth !== boundAuth) {
        attachAuth(auth)
      }
      return auth
    },
  }
}

export function wireRecordMetaDeletedBus(ctx: Context, tags: TagStore): void {
  const realtime = getRealtimePort(ctx)
  if (!realtime) return
  tags.setDeletedChangeHook(({ workspaceId, collection }) => {
    try {
      const pending = realtime.publish('biu:record-meta:deleted', {
        workspaceId,
        collection,
        ts: Date.now(),
      })
      if (pending && typeof (pending as Promise<void>).catch === 'function') {
        ;(pending as Promise<void>).catch(() => undefined)
      }
    } catch {
      /* best-effort cross-pod cache invalidation */
    }
  })
  ctx.effect(() => {
    if (typeof realtime.subscribe !== 'function') return () => {}
    const unsub = realtime.subscribe<{ workspaceId?: string; collection?: string }>(
      'biu:record-meta:deleted',
      (msg) => {
        if (msg.originNodeId && msg.originNodeId === realtime.nodeId) return
        tags.invalidateDeletedCache(msg.payload?.workspaceId, msg.payload?.collection)
      },
    )
    return () => {
      unsub()
      tags.setDeletedChangeHook(null)
    }
  }, 'core-file-system.record-meta-deleted-bus')
}

export function wireWorkspaceDeletedCleanup(
  ctx: Context,
  savedViews: SavedViewsStore,
  tags: TagStore,
  recordViews: RecordViewsStore,
  purgeWorkspaceCaches: () => void,
): void {
  ctx.on('workspace/deleted', ({ workspaceId }) => {
    if (workspaceId) {
      savedViews.clearWorkspace(workspaceId)
      tags.closeWorkspace(workspaceId)
      recordViews.closeWorkspace(workspaceId)
    }
    purgeWorkspaceCaches()
  })
}

export function setupAssetGc(ctx: Context, tags: TagStore, assets: FileSystemAssets) {
  const sqlitePath = biuSqlitePath()
  const gcHooks = () => ({
    sql: getSqlDriverPort(ctx) ?? tags.ensureDriver(),
    assetsDir: assets.root(),
    sqlitePath,
    blob: getBlobPort(ctx) ?? assets.blobStore(),
  })
  const runAssetGcSafely = () => {
    const obs = getObservabilityPort(ctx)
    const run = () => runWorkspaceAssetGc(gcHooks())
    const promise = obs?.runWithObsContext ? obs.runWithObsContext('asset-gc', run) : run()
    void promise.catch((err) => {
      ctx.logger?.('database')?.warn(`asset gc failed: ${String(err)}`)
    })
  }
  const recycleAssets = () => {
    if (isVitestRuntime()) return
    runAssetGcSafely()
  }
  ctx.effect(() => {
    if (!isVitestRuntime()) runAssetGcSafely()
    const tick = setInterval(() => {
      if (isVitestRuntime()) return
      runAssetGcSafely()
    }, ASSET_GC_INTERVAL_MS)
    tick.unref()
    return () => clearInterval(tick)
  }, 'core-file-system.asset-gc')
  return { gcHooks, recycleAssets }
}

export function registerContentTurnsHttpRoute(
  httpCtx: Context,
  contentTurns: ContentTurnService,
  requirePath: (path: string, action: PermissionAction) => Promise<void>,
): void {
  httpCtx.http.route('GET', '/api/content-turns/file', async (route) => {
    const agentId = String(
      route.query.get('agentId') ?? route.query.get('sessionId') ?? route.query.get('session') ?? '',
    ).trim()
    const turn = Number(route.query.get('turn'))
    const path = String(route.query.get('path') ?? '').trim()
    if (getRuntimePolicy().authzMode === 'rbac') {
      const accountId = currentAccountId().trim()
      const accStore = getAccountPort(httpCtx)?.store
      const canReadAgent = Boolean(
        accountId &&
          agentId &&
          (await accStore?.canReadRecordAsync?.('/agents', agentId)),
      )
      if (!canReadAgent) {
        route.send(403, { error: '无权访问该会话的内容变更快照' })
        return
      }
      if (path.startsWith('/')) {
        try {
          await requirePath(path, 'resource:read')
        } catch {
          route.send(403, { error: '无权访问目标文档的内容变更快照' })
          return
        }
      }
    }
    const file = await contentTurns.snapshotAsync(agentId, turn, path)
    if (!file) {
      route.send(404, { error: 'missing' })
      return
    }
    route.send(200, { before: file.before, after: file.after })
  })
}

export function exportSyncedViews(savedViews: SavedViewsStore | undefined): Record<string, StoredView[]> {
  if (!savedViews) return {}
  return savedViews.exportAll(currentAccountId())
}

export function applySyncedViewsData(
  savedViews: SavedViewsStore | undefined,
  viewsByPath: Record<string, StoredView[]>,
): boolean {
  if (!savedViews || !viewsByPath || typeof viewsByPath !== 'object') return false
  const accountId = currentAccountId()
  let changed = false
  for (const [path, incoming] of Object.entries(viewsByPath)) {
    if (!Array.isArray(incoming)) continue
    const prev = savedViews.viewsFor(path, accountId)
    if (JSON.stringify(prev) === JSON.stringify(incoming)) continue
    savedViews.replace(path, incoming, accountId)
    changed = true
  }
  return changed
}
