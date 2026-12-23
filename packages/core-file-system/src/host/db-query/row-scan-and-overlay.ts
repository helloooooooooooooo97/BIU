import { currentAccountId } from '@biu/host-runtime/data-paths'
import type { AuthorizationPort } from '@biu/host-runtime/ports'
import {
  normalizeSchemaValue,
  type CollectionListQuery,
  type CollectionSchemaPack,
  type CollectionSpec,
  type DbRecord,
} from '@biu/type-file-system'
import {
  AGENTS_COLLECTION_PATH,
  CHANNELS_COLLECTION_PATH,
  COMMENTS_COLLECTION_PATH,
  EDITOR_BLOCKS_COLLECTION_PATH,
  MCP_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  SKILLS_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
} from '../../paths.ts'
import { parseTagFlatColumnKey } from '../../query-logic.ts'
import { strategyForField } from '../../shared/group-strategies.ts'
import { actorCacheKey, resolveScopeTarget } from '../access-policy.ts'
import { applyRecordPersonOverlay, createWarmedActorHostAsync } from '../actor-overlay.ts'
import {
  STAMP_FIELD_BLOCKLIST,
  listDecorateNeed,
  partitionCollectionRowsByTrashAsync,
  schemaFor,
  type VisibleSortedPack,
} from '../db-query-helpers.ts'
import { parseStampRecordId } from '../tags-collection.ts'
import type { DatabaseQueryHost } from './types.ts'

export function actorSuffixForCollection(
  specPath: string,
  actor: Parameters<typeof actorCacheKey>[0] | null,
): string {
  return specPath === SKILLS_COLLECTION_PATH ||
    specPath === MCP_COLLECTION_PATH ||
    specPath === WORKSPACE_MEMBERS_COLLECTION_PATH ||
    specPath === CHANNELS_COLLECTION_PATH ||
    specPath === PLUGINS_COLLECTION_PATH ||
    specPath === AGENTS_COLLECTION_PATH
    ? `\t${actor ? actorCacheKey(actor) : currentAccountId()}`
    : ''
}

export async function loadCollectionRows(
  host: DatabaseQueryHost,
  spec: CollectionSpec,
  query: CollectionListQuery,
): Promise<DbRecord[]> {
  const rows = await spec.list(query)
  const idSet = query.ids?.length ? new Set(query.ids) : null
  const listed = idSet ? rows.filter((row) => idSet.has(row.id)) : rows
  const deleted = await host.tags.deletedIdsAsync(spec.path)
  const { live, trash } = await partitionCollectionRowsByTrashAsync(
    spec.path,
    listed,
    deleted,
    host.collabStore(),
  )
  return query.trash ? trash : live
}

export function overlayPairsFor(
  spec: CollectionSpec,
  rows: DbRecord[],
): Array<{ collection: string; recordId: string }> {
  const pairs: Array<{ collection: string; recordId: string }> = []
  const isTags = spec.path === TAGS_COLLECTION_PATH
  for (const row of rows) {
    const id = String(row.id ?? '')
    if (!id) continue
    const stamp = isTags ? parseStampRecordId(id) : null
    if (stamp) {
      pairs.push({ collection: stamp.collection, recordId: stamp.recordId })
    }
    pairs.push({ collection: spec.path, recordId: id })
  }
  return pairs
}

export async function decorateSliceAsync(
  host: DatabaseQueryHost,
  spec: CollectionSpec,
  rows: DbRecord[],
  wanted?: string[] | null,
): Promise<DbRecord[]> {
  if (!rows.length) return []
  const need = listDecorateNeed(wanted)
  const schema = schemaFor(spec)
  const wantTag = Boolean(schema.fields.tag) && (!need || need.tag || need.shareScope)
  const wantMeta = !need || need.meta || need.people
  // decorateRecord only reads record_banners when the caller explicitly asked for the `banner` column;
  // in that case batch-prefetch the whole slice in one IN query instead of one point query per row.
  const wantBanner = Boolean(need?.banner)
  const packs = !need || need.tag || need.shareScope ? await host.tags.listAsync() : undefined
  if (!need || need.shareScope || need.shareRole) {
    await host.access.warmCollectionOverlayAsync(spec.path)
    // Always pre-warm recordShareIdsAsync even when workspaceId is empty (device mode),
    // preventing N parallel `SELECT ... FROM shares` queries inside Promise.all(rows.map(...)).
    if (!need || need.shareScope) {
      await host.access.recordShareIdsAsync(spec.path)
    }
  }
  const auth = !need || need.shareRole ? host.authorization() : undefined
  const actor = auth ? await auth.currentActorAsync() : null
  if (auth && actor) {
    await auth.preloadCollectionAsync(actor.workspaceId, spec.path, actor.accountId)
  }
  try {
    const runMapAsync = async () => {
      // Warm actor host INSIDE the prefetched overlay frame so `recordMetasBatchAsync`
      // reuses the prefetched `record_meta` map with zero duplicate SQL queries.
      const cachedActorHost = !need || need.people ? await createWarmedActorHostAsync(host.actorHost(), spec, rows) : undefined
      return Promise.all(rows.map((row) => host.decorateRecordAsync(spec, row, need, packs, cachedActorHost)))
    }
    if (wantTag || wantMeta || wantBanner) {
      const pairs = overlayPairsFor(spec, rows)
      if (!wantBanner) {
        return await host.tags.withPrefetchedOverlaysAsync(pairs, { tags: wantTag, meta: wantMeta }, runMapAsync)
      }
      // Banners are always keyed by (spec.path, row.id) — see withBanner — so prefetch only those pairs.
      const bannerPairs = rows
        .map((row) => ({ collection: spec.path, recordId: String(row.id ?? '') }))
        .filter((pair) => pair.recordId)
      return await host.tags.withPrefetchedOverlaysAsync(bannerPairs, { banners: true }, () =>
        wantTag || wantMeta
          ? host.tags.withPrefetchedOverlaysAsync(pairs, { tags: wantTag, meta: wantMeta }, runMapAsync)
          : runMapAsync(),
      )
    }
    return await runMapAsync()
  } finally {
    if (auth && actor) {
      auth.releaseCollection(actor.workspaceId, spec.path, actor.accountId)
    }
  }
}

export function listRemapsRecords(path: string): boolean {
  return (
    path === TRASH_COLLECTION_PATH ||
    path === TAGS_COLLECTION_PATH ||
    path === EDITOR_BLOCKS_COLLECTION_PATH ||
    path === COMMENTS_COLLECTION_PATH
  )
}

export async function preloadRelatedCollectionsAsync(
  host: DatabaseQueryHost,
  specPath: string,
  rows: DbRecord[],
  auth: AuthorizationPort,
  actor: { workspaceId?: string; accountId?: string },
): Promise<string[]> {
  const extraScans: string[] = []
  const workspaceId = String(actor.workspaceId ?? '')
  const accountId = String(actor.accountId ?? '')
  if (!workspaceId || !listRemapsRecords(specPath)) return extraScans
  const seen = new Set([specPath])
  let hasTagDefinitions = false
  for (const row of rows) {
    const rawId = String(row.id ?? '')
    const target = resolveScopeTarget(specPath, rawId, row)
    if (specPath === TAGS_COLLECTION_PATH && target.collection === TAGS_COLLECTION_PATH) {
      hasTagDefinitions = true
      continue
    }
    if (!target.collection || seen.has(target.collection)) continue
    seen.add(target.collection)
    extraScans.push(target.collection)
    await auth.preloadCollectionAsync(workspaceId, target.collection, accountId)
  }
  if (hasTagDefinitions && typeof host.tags.stampedCollectionsAsync === 'function') {
    for (const col of await host.tags.stampedCollectionsAsync()) {
      if (!col || seen.has(col)) continue
      seen.add(col)
      extraScans.push(col)
      await auth.preloadCollectionAsync(workspaceId, col, accountId)
    }
  }
  return extraScans
}

export async function partitionVisibleRowsAsync(
  host: DatabaseQueryHost,
  collection: string,
  rows: DbRecord[],
): Promise<VisibleSortedPack> {
  const authorization = host.authorization()
  const actor = authorization ? await authorization.currentActorAsync() : null
  if (!authorization || !actor) {
    return { rows, personal: rows, workspace: rows, shared: rows }
  }
  await host.access.warmCollectionOverlayAsync(collection, actor.workspaceId)
  if (listRemapsRecords(collection)) {
    const extraCols = new Set<string>()
    for (const row of rows) {
      const target = resolveScopeTarget(collection, String(row.id ?? ''), row)
      if (target.collection && target.collection !== collection) extraCols.add(target.collection)
    }
    if (extraCols.size > 0) {
      await Promise.all(
        [...extraCols].map((col) => host.access.warmCollectionOverlayAsync(col, actor.workspaceId)),
      )
    }
  }
  const isExternal = await host.access.isCurrentActorExternalAsync()
  return host.access.withReadScope(() => {
    const personal: DbRecord[] = []
    const workspace: DbRecord[] = []
    const shared: DbRecord[] = []
    for (const row of rows) {
      const bucket = host.access.scopeBucketFor(collection, row, isExternal, actor)
      if (bucket.workspace) workspace.push(row)
      if (bucket.personal) personal.push(row)
      if (bucket.shared) shared.push(row)
    }
    return { rows, personal, workspace, shared }
  })
}

export async function scanCollectionRowsNow(
  host: DatabaseQueryHost,
  spec: CollectionSpec,
  query: CollectionListQuery,
  overlay: boolean,
): Promise<DbRecord[]> {
  const rows = await loadCollectionRows(host, spec, query)
  if (!overlay || !rows.length) return rows
  const schema = schemaFor(spec)
  const wantTag = Boolean(schema.fields.tag)
  const packs = wantTag ? await host.tags.listAsync() : undefined
  return host.tags.withPrefetchedOverlaysAsync(
    overlayPairsFor(spec, rows),
    { tags: wantTag, meta: true },
    async () => {
      // Warm actor host INSIDE the prefetched overlay frame so `record_meta` is queried only once.
      const cachedActorHost = await createWarmedActorHostAsync(host.actorHost(), spec, rows)
      return rows.map((row) =>
        host.applyMetaOverlay(
          spec,
          applyRecordPersonOverlay(cachedActorHost, spec, host.applyTagOverlay(spec, row, packs)),
        ),
      )
    },
  )
}

export async function hydrateTagStamps(rows: DbRecord[], pack: CollectionSchemaPack | null): Promise<void> {
  if (!pack?.fields.length) return
  const wanted = pack.fields.filter((field) => !field.deleted && !STAMP_FIELD_BLOCKLIST.has(field.key))
  if (!wanted.length) return
  for (const row of rows) {
    // stampRows already reads canonical tag values from the source index.
    // Re-reading every source record here turns each detail refresh into N reads.
    const bag = normalizeSchemaValue(row.tag).values[pack.id] ?? {}
    for (const field of wanted) {
      if (bag[field.key] !== undefined) row[field.key] = bag[field.key]
    }
  }
}

export function effectiveScopeFilter(
  host: DatabaseQueryHost,
  filter?: Record<string, unknown>,
): 'personal' | 'workspace' | 'shared' | '' {
  const raw =
    filter?.$scope === 'workspace' || filter?.$scope === 'personal' || filter?.$scope === 'shared'
      ? filter.$scope
      : ''
  if (raw === 'workspace' && host.deviceWorkspace()) return ''
  return raw
}

/** 为筛选条件中涉及的多值/人员标签属性按需预热持久化倒排表 `tag_group_values`，支撑全 SQL 下推过滤。 */
export async function ensureFilterGroupIndexesAsync(
  host: DatabaseQueryHost,
  collectionPath: string,
  filter?: Record<string, unknown>,
): Promise<void> {
  if (!filter) return
  const rawTagFields = new Set<string>()
  const walkRawTree = (node: unknown) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return
    const rec = node as { field?: unknown; children?: unknown }
    if (typeof rec.field === 'string' && parseTagFlatColumnKey(rec.field)) rawTagFields.add(rec.field)
    if (Array.isArray(rec.children)) {
      for (const child of rec.children) walkRawTree(child)
    }
  }
  for (const key of Object.keys(filter)) {
    if (key === '$tree') walkRawTree(filter.$tree)
    else if (!key.startsWith('$') && parseTagFlatColumnKey(key)) rawTagFields.add(key)
  }
  if (!rawTagFields.size) return
  await host.tags.ensureListCachedAsync()
  const candidates = new Set<string>()
  for (const field of rawTagFields) {
    const parsed = parseTagFlatColumnKey(field)
    if (!parsed) continue
    const spec = host.tags
      .get(parsed.packId)
      ?.fields.find((item) => item.key === parsed.fieldKey && !item.deleted)
    const strategy = spec ? strategyForField(spec) : null
    if (
      strategy &&
      ['multi-select', 'multi-ref', 'person', 'tag'].includes(strategy.kind)
    ) {
      candidates.add(field)
    }
  }
  for (const field of candidates) {
    await host.tags.ensureGroupIndexAsync(collectionPath, field)
  }
}
