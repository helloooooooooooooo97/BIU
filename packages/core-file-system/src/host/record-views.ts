import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { requireLocalSqliteBridge } from '@biu/host-runtime/sqlite-bridge'
import { resolveBuiltinFieldKeys, type CollectionSpec, type DbRecord } from '@biu/type-file-system'
import { listedRecordLayouts, normalizeStoredRecordLayouts, parseRecordSandboxes } from '@biu/type-file-system/record-views'
import { normalizeCollectionPath } from '../paths.ts'

export type RecordViewCatalog = {
  views: unknown[]
  propViews: unknown[]
  layouts: unknown[]
}

const CATALOG_KEYS = ['views', 'propViews', 'layouts'] as const

export class RecordViewsStore {
  private rootDriver: SqlDriverPort | null = null
  private ownsDriver = false

  setSqlDriver(driver: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    this.closeOwnedDriver(driver)
    this.rootDriver = driver
    this.ownsDriver = Boolean(driver && opts?.ownsDriver)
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

  private ensureRootDriver(): SqlDriverPort {
    if (!this.rootDriver) {
      this.rootDriver = requireLocalSqliteBridge('core-file-system:record-views').createDriver({ path: ':memory:' })
      this.ownsDriver = true
    }
    return this.rootDriver
  }

  private driverFor(workspaceId?: string): SqlDriverPort {
    const root = this.ensureRootDriver()
    const ws = String(workspaceId !== undefined ? workspaceId : currentRequestWorkspaceId()).trim()
    return ws && typeof root.forWorkspace === 'function' ? root.forWorkspace(ws) : root
  }

  open(path = ':memory:') {
    this.setSqlDriver(
      requireLocalSqliteBridge('core-file-system:record-views').createDriver({ path }),
      { ownsDriver: true },
    )
    return this
  }

  closeWorkspace(_workspaceId: string) {
    // Workspace shards are managed by SqlDriverPort (SqliteAsyncDriver / PostgresSqlDriver).
  }

  dispose() {
    this.closeOwnedDriver()
  }

  async readAsync(collectionPath: string, recordId: string): Promise<RecordViewCatalog> {
    const driver = this.driverFor()
    const collection = normalizeCollectionPath(collectionPath)
    const id = String(recordId ?? '').trim()
    if (!collection || !id) return { views: [], propViews: [], layouts: [] }
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<{
      views_json: string
      prop_views_json: string
      layouts_json: string
    }>(
      driver,
      `SELECT views_json, prop_views_json, layouts_json FROM record_views
       WHERE collection = ${p.add(collection)} AND record_id = ${p.add(id)}`,
      p.params,
    )
    if (!row) return { views: [], propViews: [], layouts: [] }
    return {
      views: parseRecordSandboxes(row.views_json),
      propViews: parseRecordSandboxes(row.prop_views_json),
      layouts: normalizeStoredRecordLayouts(row.layouts_json),
    }
  }

  async readAllForCollectionAsync(collectionPath: string): Promise<Map<string, RecordViewCatalog>> {
    const driver = this.driverFor()
    const collection = normalizeCollectionPath(collectionPath)
    const out = new Map<string, RecordViewCatalog>()
    if (!collection) return out
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{
      record_id: string
      views_json: string
      prop_views_json: string
      layouts_json: string
    }>(
      driver,
      `SELECT record_id, views_json, prop_views_json, layouts_json FROM record_views
       WHERE collection = ${p.add(collection)}`,
      p.params,
    )
    for (const row of rows) {
      out.set(row.record_id, {
        views: parseRecordSandboxes(row.views_json),
        propViews: parseRecordSandboxes(row.prop_views_json),
        layouts: normalizeStoredRecordLayouts(row.layouts_json),
      })
    }
    return out
  }

  async writeAsync(collectionPath: string, recordId: string, patch: Partial<RecordViewCatalog>): Promise<RecordViewCatalog> {
    const driver = this.driverFor()
    const collection = normalizeCollectionPath(collectionPath)
    const id = String(recordId ?? '').trim()
    if (!collection || !id) return { views: [], propViews: [], layouts: [] }
    return driver.transaction(async (tx) => {
      const pRead = createSqlParams(tx.dialect)
      const row = await queryOneNativeOrFallback<{
        views_json: string
        prop_views_json: string
        layouts_json: string
      }>(
        tx,
        `SELECT views_json, prop_views_json, layouts_json FROM record_views
         WHERE collection = ${pRead.add(collection)} AND record_id = ${pRead.add(id)}`,
        pRead.params,
      )
      const current: RecordViewCatalog = row
        ? {
            views: parseRecordSandboxes(row.views_json),
            propViews: parseRecordSandboxes(row.prop_views_json),
            layouts: normalizeStoredRecordLayouts(row.layouts_json),
          }
        : { views: [], propViews: [], layouts: [] }
      const next: RecordViewCatalog = {
        views: patch.views !== undefined ? parseRecordSandboxes(patch.views) : current.views,
        propViews: patch.propViews !== undefined ? parseRecordSandboxes(patch.propViews) : current.propViews,
        layouts: patch.layouts !== undefined ? normalizeStoredRecordLayouts(patch.layouts) : current.layouts,
      }
      const pUp = createSqlParams(tx.dialect)
      await executeNativeOrFallback(
        tx,
        `INSERT INTO record_views (collection, record_id, views_json, prop_views_json, layouts_json)
         VALUES (${pUp.add(collection)}, ${pUp.add(id)}, ${pUp.add(JSON.stringify(next.views))}, ${pUp.add(JSON.stringify(next.propViews))}, ${pUp.add(JSON.stringify(next.layouts))})
         ON CONFLICT(collection, record_id) DO UPDATE SET
           views_json = EXCLUDED.views_json,
           prop_views_json = EXCLUDED.prop_views_json,
           layouts_json = EXCLUDED.layouts_json`,
        pUp.params,
      )
      return next
    })
  }
}

function withoutCatalog(patch: Record<string, unknown>) {
  const next = { ...patch }
  for (const key of CATALOG_KEYS) delete next[key]
  return next
}

function catalogPatch(raw: Record<string, unknown>): Partial<RecordViewCatalog> | null {
  const patch: Partial<RecordViewCatalog> = {}
  let hit = false
  for (const key of CATALOG_KEYS) {
    if (key in raw) {
      patch[key] = raw[key] as unknown[]
      hit = true
    }
  }
  return hit ? patch : null
}

type EnabledCatalogKeys = {
  views: boolean
  propViews: boolean
  layouts: boolean
}

function enabledCatalogKeysFor(spec: CollectionSpec): EnabledCatalogKeys {
  const enabled = resolveBuiltinFieldKeys(spec.schema?.builtins, spec.schema?.fields)
  return {
    views: enabled.has('views'),
    propViews: enabled.has('propViews'),
    layouts: enabled.has('layouts'),
  }
}

async function attachRecordViewsAsync(
  store: RecordViewsStore,
  collectionPath: string,
  row: DbRecord | null | undefined,
  keys: EnabledCatalogKeys = { views: true, propViews: true, layouts: true },
) {
  if (!row) return row
  if (!keys.views && !keys.propViews && !keys.layouts) return row
  const extra = await store.readAsync(collectionPath, row.id)
  return {
    ...row,
    ...(keys.views ? { views: extra.views } : {}),
    ...(keys.propViews ? { propViews: extra.propViews } : {}),
    ...(keys.layouts ? { layouts: listedRecordLayouts(extra.layouts) } : {}),
  }
}

export function wrapCollectionRecordViews(spec: CollectionSpec, store: RecordViewsStore): CollectionSpec {
  const keys = enabledCatalogKeysFor(spec)
  if (!keys.views && !keys.propViews && !keys.layouts) return spec
  const path = spec.path
  const get = spec.get.bind(spec)
  const list = spec.list.bind(spec)
  const update = spec.update?.bind(spec)
  const create = spec.create?.bind(spec)
  return {
    ...spec,
    get: async (id) => attachRecordViewsAsync(store, path, await get(id), keys),
    list: async (query) => {
      const rows = await list(query)
      if (!rows.length) return rows
      const byId = await store.readAllForCollectionAsync(path)
      return rows.map((row) => {
        const extra = byId.get(row.id)
        return {
          ...row,
          ...(keys.views ? { views: extra?.views ?? [] } : {}),
          ...(keys.propViews ? { propViews: extra?.propViews ?? [] } : {}),
          ...(keys.layouts ? { layouts: listedRecordLayouts(extra?.layouts ?? []) } : {}),
        } as DbRecord
      })
    },
    update: update
      ? async (id, patch, options) => {
          const catalog = catalogPatch(patch)
          if (catalog) await store.writeAsync(path, id, catalog)
          const rest = withoutCatalog(patch)
          const row = Object.keys(rest).length ? await update(id, rest, options) : await get(id)
          return (await attachRecordViewsAsync(store, path, row, keys)) as DbRecord
        }
      : spec.update,
    create: create
      ? async (rows) => {
          const created = await create(rows.map((row) => withoutCatalog(row)))
          for (let index = 0; index < created.length; index += 1) {
            const row = created[index]!
            const catalog = catalogPatch(rows[index] ?? {})
            if (catalog) await store.writeAsync(path, row.id, catalog)
          }
          const out: DbRecord[] = []
          for (const row of created) {
            out.push((await attachRecordViewsAsync(store, path, row, keys)) as DbRecord)
          }
          return out
        }
      : spec.create,
  }
}
