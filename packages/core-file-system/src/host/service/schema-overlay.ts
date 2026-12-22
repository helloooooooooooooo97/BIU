import {
  readEditorContentAsync,
  replaceContentRefsAsync as replaceContentRefsInDbAsync,
} from '@biu/host-storage/editor-content'
import type { AuthorizationPort } from '@biu/host-runtime/ports'
import {
  actionVisibleToUser,
  isEmptySchemaValue,
  normalizeSchemaValue,
  type CollectionAction,
  type CollectionActionInfo,
  type CollectionSchema,
  type CollectionSpec,
  type DbRecord,
} from '@biu/type-file-system'
import {
  DATA_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  isIndexCollection,
  isPersonalOnlyCollection,
  isSystemCollection,
} from '../../paths.ts'
import { retainArchivedSchemaValue } from '../../shared/tag-value-compat.ts'
import {
  isBuiltinReadOnlyRow,
  resolveScopeTarget,
  type DatabaseAccessPolicy,
} from '../access-policy.ts'
import {
  applyRecordPersonOverlay,
  createWarmedActorHostAsync,
  type ActorOverlayHost,
} from '../actor-overlay.ts'
import { assetNamesFromMarkdown, collectAssetNames } from '../assets-store.ts'
import { isDataOverviewSource } from '../data-collection.ts'
import { schemaFor, splitPath, type ListDecorateNeed } from '../db-query-helpers.ts'
import { parseStampRecordId } from '../tags-collection.ts'
import type { TagStore } from '../tags-store.ts'

export function withLocationShareScope(schema: CollectionSchema, isDevice: boolean): CollectionSchema {
  if (!schema.fields.shareScope || !isDevice) return schema
  return {
    ...schema,
    fields: {
      ...schema.fields,
      shareScope: {
        ...schema.fields.shareScope,
        enum: ['私人', '共享'],
        description: '计算属性。本机空间只有私人（仅自己）和共享（局域网链接）。数据都在这台设备上。',
      },
    },
  }
}

export function rewriteOverviewRecordPath(
  path: string,
  hasCollection: (collectionPath: string) => boolean,
): string {
  const parts = splitPath(path)
  if (parts.length !== 2 || parts[0] !== 'data') return ''
  const stamp = parseStampRecordId(parts[1]!)
  if (!stamp || stamp.collection === DATA_COLLECTION_PATH) return ''
  if (!hasCollection(stamp.collection)) return ''
  return `${stamp.collection}/${stamp.recordId}`
}

export function overviewRowActions(collections: readonly CollectionSpec[]): CollectionActionInfo[] {
  const out: CollectionActionInfo[] = []
  for (const source of collections) {
    if (!isDataOverviewSource(source.path)) continue
    const seen = new Set<string>()
    for (const action of schemaFor(source).actions ?? []) {
      const places = action.placement ?? ['row', 'detail']
      if (!places.includes('row') || !actionVisibleToUser(action)) continue
      if (seen.has(action.id)) continue
      seen.add(action.id)
      const { run: _run, ...info } = action as CollectionAction
      out.push({ ...info, collection: source.path })
    }
  }
  return out
}

export function overviewTableEnum(collections: readonly CollectionSpec[]): string[] {
  const listed: string[] = []
  for (const source of collections) {
    if (!isDataOverviewSource(source.path)) continue
    const title = String(source.view?.title ?? source.label ?? source.id).trim() || source.path
    if (!listed.includes(title)) listed.push(title)
  }
  return listed
}

export function withOverviewTableSelect(
  spec: CollectionSpec,
  schema: CollectionSchema,
  collections: readonly CollectionSpec[],
): CollectionSchema {
  if (spec.path !== DATA_COLLECTION_PATH || !schema.fields.table) return schema
  const listed = overviewTableEnum(collections)
  return {
    ...schema,
    fields: {
      ...schema.fields,
      table: {
        ...schema.fields.table,
        type: 'select' as const,
        enum: listed,
        enumLabels: Object.fromEntries(listed.map((title) => [title, title])),
      },
    },
  }
}

export function schemaForCurrent(
  spec: CollectionSpec,
  schema: CollectionSchema,
  collections: readonly CollectionSpec[],
  isDevice: boolean,
): CollectionSchema {
  let next = schema
  if (spec.path === DATA_COLLECTION_PATH) next = { ...next, actions: overviewRowActions(collections) }
  next = withOverviewTableSelect(spec, next, collections)
  next = withLocationShareScope(next, isDevice)
  return next
}

export async function schemaForCurrentAsync(
  spec: CollectionSpec,
  schema: CollectionSchema,
  collections: readonly CollectionSpec[],
  isDevice: boolean,
  authorization: AuthorizationPort | undefined,
): Promise<CollectionSchema> {
  const next = schemaForCurrent(spec, schema, collections, isDevice)
  const actor = authorization ? await authorization.currentActorAsync() : null
  if (!authorization || !actor) return next
  const resource = { type: 'collection' as const, workspaceId: actor.workspaceId, collection: spec.path }
  const [upd, crt, del] = await Promise.all([
    authorization.authorizeAsync(actor, 'resource:update', resource),
    authorization.authorizeAsync(actor, 'resource:create', resource),
    authorization.authorizeAsync(actor, 'resource:delete', resource),
  ])
  const canUpdate = upd.allowed
  const canCreate = crt.allowed
  const canDelete = del.allowed
  if (canUpdate && canCreate && canDelete) return next
  return {
    ...next,
    fields: canUpdate
      ? next.fields
      : (Object.fromEntries(
          Object.entries(next.fields).map(([key, field]) => [key, { ...field, writable: false }]),
        ) as CollectionSchema['fields']),
    records: {
      ...next.records,
      update: Boolean(next.records?.update && canUpdate),
      create: Boolean(next.records?.create && canCreate),
      delete: Boolean(next.records?.delete && canDelete),
    },
  }
}

export function withRecordBanner(tags: TagStore, spec: CollectionSpec, row: DbRecord): DbRecord {
  const banner = tags.recordBanner(spec.path, row.id)
  const next = { ...row }
  delete next.banner
  if (banner) next.banner = banner
  return next
}

export function applyRecordTagOverlay(
  tags: TagStore,
  spec: CollectionSpec,
  row: DbRecord,
  packs?: ReturnType<TagStore['list']>,
): DbRecord {
  if (!schemaFor(spec).fields.tag) return row
  // Collected rows are projections, not records owned by /tags. Never write
  // them back to /tags: that would collect the projection again on each read.
  const stamp = spec.path === TAGS_COLLECTION_PATH ? parseStampRecordId(row.id) : null
  let overlay = tags.recordTag(stamp?.collection ?? spec.path, stamp?.recordId ?? row.id)
  if (!overlay && row.tag != null) {
    const value = normalizeSchemaValue(row.tag)
    if (!isEmptySchemaValue(value)) overlay = value
  }
  if (!overlay) return row
  return { ...row, tag: retainArchivedSchemaValue(overlay, packs ?? tags.list()) }
}

export function applyRecordMetaOverlay(tags: TagStore, spec: CollectionSpec, row: DbRecord): DbRecord {
  const schema = schemaFor(spec)
  const wantEmoji = Boolean(schema.fields.emoji)
  const wantSortOrder = Boolean(schema.fields.sortOrder)
  if (!wantEmoji && !wantSortOrder) return row
  const stamp = spec.path === TAGS_COLLECTION_PATH ? parseStampRecordId(row.id) : null
  const meta = tags.recordMeta(stamp?.collection ?? spec.path, stamp?.recordId ?? row.id)
  if (!meta) return row
  return {
    ...row,
    ...(wantEmoji && meta.emoji !== null ? { emoji: meta.emoji } : {}),
    ...(wantSortOrder && meta.sortOrder !== null ? { sortOrder: meta.sortOrder } : {}),
  }
}

export async function persistRecordTagAsync(
  tags: TagStore,
  spec: CollectionSpec,
  recordId: string,
  tag: unknown,
  record: DbRecord,
) {
  const next = normalizeSchemaValue(tag)
  const labelKey = schemaFor(spec).labelField ?? 'title'
  await tags.writeRecordTagAsync(spec.path, recordId, next, String(record[labelKey] ?? record.id))
  return next
}

export async function indexTagRecordAsync(tags: TagStore, spec: CollectionSpec, record: DbRecord): Promise<void> {
  if (!schemaFor(spec).fields.tag) return
  const labelKey = schemaFor(spec).labelField ?? 'title'
  await tags.indexRecordAsync(
    spec.path,
    record.id,
    String(record[labelKey] ?? record.id),
    normalizeSchemaValue(record.tag).tags,
  )
}

export interface RecordOverlayHost {
  readonly tags: TagStore
  readonly access: DatabaseAccessPolicy
  actorHost(): ActorOverlayHost
}

export async function decorateRecordAsync(
  host: RecordOverlayHost,
  spec: CollectionSpec,
  row: DbRecord,
  need: ListDecorateNeed | null = null,
  packs?: ReturnType<TagStore['list']>,
  actorHost?: ActorOverlayHost,
): Promise<DbRecord> {
  const resolvedPacks =
    packs ?? (!need || need.tag || need.shareScope ? await host.tags.listAsync() : undefined)
  const resolvedActorHost =
    actorHost ?? (!need || need.people ? await createWarmedActorHostAsync(host.actorHost(), spec, [row]) : undefined)
  let withTag = row
  if (!need || need.tag || need.shareScope) {
    if (schemaFor(spec).fields.tag) {
      const stamp = spec.path === TAGS_COLLECTION_PATH ? parseStampRecordId(row.id) : null
      const existingOverlay = host.tags.recordTag(stamp?.collection ?? spec.path, stamp?.recordId ?? row.id)
      if (!existingOverlay && !stamp && row.tag != null) {
        const value = normalizeSchemaValue(row.tag)
        if (!isEmptySchemaValue(value)) {
          await persistRecordTagAsync(host.tags, spec, row.id, value, row)
        }
      }
    }
    withTag = applyRecordTagOverlay(host.tags, spec, row, resolvedPacks)
  }
  const withPeople =
    !need || need.people ? applyRecordPersonOverlay(resolvedActorHost ?? host.actorHost(), spec, withTag) : withTag
  const withMeta = !need || need.meta ? applyRecordMetaOverlay(host.tags, spec, withPeople) : withPeople
  const maybeBanner = (target: DbRecord) => (need?.banner ? withRecordBanner(host.tags, spec, target) : target)
  if (isSystemCollection(spec.path) || isIndexCollection(spec.path) || isPersonalOnlyCollection(spec.path)) {
    return maybeBanner(withMeta)
  }
  if (isBuiltinReadOnlyRow(spec.path, row)) {
    return maybeBanner({
      ...withMeta,
      ...(!need || need.shareScope ? { shareScope: '共享' } : {}),
      ...(!need || need.shareRole ? { shareRole: '查看' } : {}),
    })
  }
  const wantScope = !need || need.shareScope
  const wantRole = !need || need.shareRole
  const recordId = String(row.id ?? '')
  const scopeTarget = wantScope ? resolveScopeTarget(spec.path, recordId, withMeta) : null
  const stored = scopeTarget ? await host.access.ownershipOfAsync(scopeTarget.collection, scopeTarget.id) : 'personal'
  const hasPublicShare = scopeTarget
    ? (await host.access.recordShareIdsAsync(scopeTarget.collection)).has(scopeTarget.id)
    : false
  const hasExternal = scopeTarget
    ? hasPublicShare || (await host.access.hasExternalCollaboratorAsync(scopeTarget.collection, scopeTarget.id))
    : false
  const shareRole = wantRole ? await host.access.shareRoleLabelAsync(spec, withMeta) : undefined
  return maybeBanner({
    ...withMeta,
    ...(scopeTarget
      ? {
          shareScope: host.access.shareScopeLabel(
            scopeTarget.collection,
            scopeTarget.id,
            withMeta,
            stored,
            hasPublicShare,
          ),
          ...(hasExternal ? { hasExternal: true } : {}),
        }
      : {}),
    ...(wantRole ? { shareRole } : {}),
  })
}

export async function refreshContentRefsAsync(
  host: RecordOverlayHost,
  spec: CollectionSpec,
  record: DbRecord,
  refreshBody = true,
  knownBody?: string,
  decorated?: DbRecord,
): Promise<void> {
  const driver = host.tags.ensureDriver()
  const banner = await host.tags.recordBannerAsync(spec.path, record.id)
  const properties =
    decorated ??
    (await host.tags.withPrefetchedOverlaysAsync(
      [{ collection: spec.path, recordId: record.id }],
      { tags: true, meta: true, banners: true, warmList: true },
      () => decorateRecordAsync(host, spec, record),
    ))
  const tag = (await host.tags.recordTagAsync(spec.path, record.id)) ?? properties.tag
  if (refreshBody) {
    const body = knownBody !== undefined ? knownBody : await readEditorContentAsync(driver, spec.path, record.id)
    const contentAssets = assetNamesFromMarkdown(body)
    const bannerAssets = collectAssetNames(banner)
    await replaceContentRefsInDbAsync(driver, spec.path, record.id, contentAssets, bannerAssets)
  }
  const assetNames = collectAssetNames(properties, tag)
  await host.tags.replaceAssetRefsAsync(spec.path, record.id, assetNames)
}
