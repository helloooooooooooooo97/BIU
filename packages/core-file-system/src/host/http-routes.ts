import type { Context } from 'cordis'
import { INSPECTOR_CATALOG_COLLECTION_PATH } from '../catalog-views.ts'
import {
  DATA_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
  VIEWS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../paths.ts'
import type { FileSystemAssets } from './assets-store.ts'
import type { DatabaseService } from './index.ts'
import type { SavedViewsStore } from './saved-views.ts'
import type { SharesStore } from './shares-store.ts'
import type { TagStore } from './tags-store.ts'
import { registerDatabaseRecordRoutes } from './http-routes-records.ts'
import { registerDatabaseShareAndAssetRoutes } from './http-routes-shares-assets.ts'
import { databaseHttpFailure, type DatabaseHttpRouteContext } from './http-routes-shared.ts'
import { registerDatabaseViewAndAccessRoutes } from './http-routes-views-access.ts'
import { registerDatabaseExportImportRoutes } from './export-import/http-routes-export-import.ts'
import { registerDatabaseAutomationRoutes } from './automations/http-routes.ts'
import { registerYjsWsGateway, revokeDocAccess } from './yjs-ws-gateway.ts'

export { databaseHttpFailure, registerYjsWsGateway, revokeDocAccess }

export function registerDatabaseHttpRoutes(
  ctx: Context,
  db: DatabaseService,
  deps: {
    savedViews: SavedViewsStore
    shares: SharesStore
    tags: TagStore
    assets: FileSystemAssets
    activeDataLocation: () => 'device' | 'cloud'
  },
) {
  const { savedViews, shares, tags, assets, activeDataLocation } = deps

  const ensureSeedsForPath = (rawPath: string) => {
    const normalized = normalizeCollectionPath(rawPath)
    if (!normalized || normalized === '/' || normalized === VIEWS_COLLECTION_PATH) return
    const spec = db.collection(normalized)
    savedViews.ensureSeedViews(
      normalized,
      spec
        ? { path: normalized, label: spec.label, view: spec.view }
        : { path: normalized, label: normalized.replace(/^\//, '') },
    )
  }

  const requireSavedViewsPath = async (normalized: string) => {
    if (normalized === INSPECTOR_CATALOG_COLLECTION_PATH) {
      const probe =
        db.collection(DATA_COLLECTION_PATH)?.path ??
        db.collection(PAGES_COLLECTION_PATH)?.path ??
        db.collectionsList()[0]?.path
      if (probe) await db.requirePath(probe, 'resource:read')
      return
    }
    await db.requirePath(normalized, 'resource:read')
  }

  const routeCtx: DatabaseHttpRouteContext = {
    ctx,
    db,
    savedViews,
    shares,
    tags,
    assets,
    activeDataLocation,
    ensureSeedsForPath,
    requireSavedViewsPath,
  }

  registerDatabaseRecordRoutes(routeCtx)
  registerDatabaseViewAndAccessRoutes(routeCtx)
  registerDatabaseShareAndAssetRoutes(routeCtx)
  registerDatabaseExportImportRoutes(routeCtx)
  registerDatabaseAutomationRoutes(routeCtx, db.automations, db.automationEngine)
  if (typeof (ctx.http as { ws?: unknown } | undefined)?.ws === 'function') {
    registerYjsWsGateway(routeCtx)
  }
}
