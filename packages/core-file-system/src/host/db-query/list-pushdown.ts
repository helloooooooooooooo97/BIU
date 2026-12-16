import type { AuthorizationPort } from '@biu/host-runtime/ports'
import type { CollectionListQuery, CollectionSchema, CollectionSpec, DbRecord, ListPage } from '@biu/type-file-system'
import {
  COMMENTS_COLLECTION_PATH,
  EDITOR_BLOCKS_COLLECTION_PATH,
  NOTICES_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
} from '../../paths.ts'
import { resolveScopeTarget } from '../access-policy.ts'
import { clampPage, listedColumnKeys, pickListedFields, schemaFor, withoutContent } from '../db-query-helpers.ts'
import { asIds } from '../schema-coerce.ts'
import { decorateSliceAsync, effectiveScopeFilter, ensureFilterGroupIndexesAsync } from './row-scan-and-overlay.ts'
import type { DatabaseQueryHost } from './types.ts'

export function parseCollectionListArgs(
  host: DatabaseQueryHost,
  spec: CollectionSpec,
  filter?: Record<string, unknown>,
  page?: ListPage,
) {
  const schema = schemaFor(spec)
  const { limit, offset } = clampPage(page?.limit, page?.offset)
  const q = page?.q ?? ''
  const sortField = page?.sortField?.trim() || 'title'
  const sortDir: 'asc' | 'desc' = page?.sortDir === 'desc' ? 'desc' : 'asc'
  const schemaFilter = typeof filter?.tag === 'string' && filter.tag !== '' ? filter.tag : ''
  const scopeFilter = effectiveScopeFilter(host, filter)
  const columnKeys = listedColumnKeys(page?.columns, schema.labelField ?? 'title', schema)
  const trash = filter?.deleted === true || filter?.trash === true
  const liveFilter = filter ? { ...filter } : undefined
  const treeRootField = typeof liveFilter?.$treeRoot === 'string' ? liveFilter.$treeRoot.trim() : ''
  const idFilter = asIds(liveFilter?.$ids)
  if (liveFilter) {
    delete liveFilter.deleted
    delete liveFilter.trash
    delete liveFilter.$scope
    delete liveFilter.$ids
    delete liveFilter.$treeRoot
  }
  const query: CollectionListQuery = { q, filter: liveFilter, trash }
  if (idFilter?.length) query.ids = idFilter
  return {
    schema,
    limit,
    offset,
    q,
    sortField,
    sortDir,
    schemaFilter,
    scopeFilter,
    columnKeys,
    trash,
    liveFilter,
    treeRootField,
    idFilter,
    query,
  }
}

export function buildEmptyCollectionPage(
  spec: CollectionSpec,
  schema: CollectionSchema,
  offset: number,
  limit: number,
) {
  return {
    kind: 'collection' as const,
    path: spec.path,
    id: spec.id,
    label: spec.label ?? spec.id,
    view: spec.view ?? null,
    schema,
    total: 0,
    offset,
    limit,
    items: [] as Array<DbRecord & { path: string; kind: unknown }>,
  }
}

export function formatCollectionListPage(
  spec: CollectionSpec,
  schema: CollectionSchema,
  total: number,
  offset: number,
  limit: number,
  slice: DbRecord[],
  columnKeys: string[] | null,
) {
  return {
    kind: 'collection' as const,
    path: spec.path,
    id: spec.id,
    label: spec.label ?? spec.id,
    view: spec.view ?? null,
    schema,
    total,
    offset,
    limit,
    items: slice.map((row): DbRecord & { path: string; kind: unknown } => {
      const value = withoutContent(spec, row)
      const picked = columnKeys ? pickListedFields(value, columnKeys, schema) : value
      return {
        kind: 'record',
        ...picked,
        path: `${spec.path}/${row.id}`,
      }
    }),
  }
}

export async function tryListPagePushdownAsync(
  host: DatabaseQueryHost,
  params: {
    spec: CollectionSpec
    schema: CollectionSchema
    currentSchemaAsync: () => Promise<CollectionSchema>
    auth: AuthorizationPort | undefined
    actor: Awaited<ReturnType<AuthorizationPort['currentActorAsync']>> | null
    idFilter: string[] | undefined
    scopeFilter: 'personal' | 'workspace' | 'shared' | ''
    trash: boolean
    liveFilter: Record<string, unknown> | undefined
    treeRootField: string
    schemaFilter: string
    q: string
    sortField: string
    sortDir: 'asc' | 'desc'
    sorts: ListPage['sorts']
    limit: number
    offset: number
    columnKeys: string[] | null
  },
) {
  const {
    spec,
    schema,
    currentSchemaAsync,
    auth,
    actor,
    idFilter,
    scopeFilter,
    trash,
    liveFilter,
    treeRootField,
    schemaFilter,
    q,
    sortField,
    sortDir,
    sorts,
    limit,
    offset,
    columnKeys,
  } = params
  if (!spec.listPage) return { handled: false as const }

  let pushdownIds: string[] | undefined = idFilter?.length ? idFilter : undefined
  let canPushdown = !auth || !actor
  if (!canPushdown && auth && actor) {
    if (spec.path === NOTICES_COLLECTION_PATH && !scopeFilter) {
      const dec = await auth.authorizeAsync(actor, 'resource:read', {
        type: 'collection',
        workspaceId: actor.workspaceId,
        collection: NOTICES_COLLECTION_PATH,
      })
      if (!dec.allowed) {
        return {
          handled: true as const,
          result: buildEmptyCollectionPage(spec, await currentSchemaAsync(), offset, limit),
        }
      }
      canPushdown = true
    } else if (
      spec.path === COMMENTS_COLLECTION_PATH &&
      !scopeFilter &&
      typeof liveFilter?.targetPath === 'string' &&
      liveFilter.targetPath.trim()
    ) {
      const target = resolveScopeTarget(COMMENTS_COLLECTION_PATH, '', { targetPath: liveFilter.targetPath })
      if (target.collection !== COMMENTS_COLLECTION_PATH && target.id) {
        const dec = await auth.authorizeAsync(actor, 'resource:read', {
          type: 'record',
          workspaceId: actor.workspaceId,
          collection: target.collection,
          recordId: target.id,
        })
        if (!dec.allowed) {
          return {
            handled: true as const,
            result: buildEmptyCollectionPage(spec, await currentSchemaAsync(), offset, limit),
          }
        }
        canPushdown = true
      }
    } else if (
      spec.path === EDITOR_BLOCKS_COLLECTION_PATH &&
      !scopeFilter &&
      typeof liveFilter?.pageId === 'string' &&
      liveFilter.pageId.trim()
    ) {
      const parentCol =
        typeof liveFilter.collection === 'string' && liveFilter.collection.trim()
          ? liveFilter.collection.trim()
          : PAGES_COLLECTION_PATH
      const dec = await auth.authorizeAsync(actor, 'resource:read', {
        type: 'record',
        workspaceId: actor.workspaceId,
        collection: parentCol,
        recordId: liveFilter.pageId.trim(),
      })
      if (!dec.allowed) {
        return {
          handled: true as const,
          result: buildEmptyCollectionPage(spec, await currentSchemaAsync(), offset, limit),
        }
      }
      canPushdown = true
    } else {
      if (host.shares?.hasSqlDriver()) await host.shares.listRecordsAsync(spec.path)
      const rbacIds = await host.access.resolvePushdownAllowedIdsAsync(spec.path, scopeFilter, trash)
      if (rbacIds !== null) {
        canPushdown = true
        if (pushdownIds) {
          const allowSet = new Set(rbacIds)
          pushdownIds = pushdownIds.filter((id) => allowSet.has(id))
        } else {
          pushdownIds = rbacIds
        }
        if (pushdownIds.length === 0) {
          return {
            handled: true as const,
            result: buildEmptyCollectionPage(spec, await currentSchemaAsync(), offset, limit),
          }
        }
      }
    }
  }
  if (!canPushdown) return { handled: false as const }

  const pageFilter = treeRootField
    ? { ...(liveFilter ?? {}), $treeRoot: treeRootField }
    : liveFilter
  await ensureFilterGroupIndexesAsync(host, spec.path, pageFilter)
  const pushed = await spec.listPage({
    ids: pushdownIds,
    q,
    filter: pageFilter,
    trash,
    tagId: schemaFilter || undefined,
    sortField,
    sortDir,
    sorts,
    limit,
    offset,
  })
  if (!pushed) return { handled: false as const }

  const slice = await decorateSliceAsync(host, spec, pushed.rows, columnKeys)
  return {
    handled: true as const,
    result: formatCollectionListPage(spec, await currentSchemaAsync(), pushed.total, offset, limit, slice, columnKeys),
  }
}
