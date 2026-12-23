import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import { readEditorDocRecordAsync } from '@biu/host-storage/editor-content'
import type { AuthorizationPort, SqlDriverPort } from '@biu/host-runtime/ports'
import {
  normalizeSchemaValue,
  sanitizeTagValuesPatch,
  type CollectionSchema,
  type CollectionSpec,
  type DbRecord,
} from '@biu/type-file-system'
import type { PageBanner } from '../../page-banner.ts'
import { PAGES_COLLECTION_PATH, TAGS_COLLECTION_PATH } from '../../paths.ts'
import { schemaFor, splitPath, withoutContent } from '../db-query-helpers.ts'
import { coerce, isPlainObject } from '../schema-coerce.ts'
import type { DatabaseMutationHost, UpdateRecordResult } from './types.ts'

export type BannerPatchState = {
  present: boolean
  value: PageBanner | null
}

export async function updateOverlayOnlyRecord(
  host: DatabaseMutationHost,
  spec: CollectionSpec,
  schema: CollectionSchema,
  current: DbRecord,
  raw: Record<string, unknown>,
  bannerPatch: BannerPatchState,
  getDecoratedCurrentAsync: () => Promise<DbRecord>,
): Promise<UpdateRecordResult> {
  const keys = Object.keys(raw)
  const overlayKeys = new Set(['tag', 'emoji', 'sortOrder'])
  if ((keys.length && keys.some((key) => !overlayKeys.has(key))) || (!keys.length && !bannerPatch.present)) {
    throw new Error(`collection cannot update: ${spec.path}`)
  }
  const beforeRow = await getDecoratedCurrentAsync()
  let next: DbRecord = { ...beforeRow }
  if ('tag' in raw) {
    if (!schema.fields.tag?.writable || schema.fields.tag.computed) {
      throw new Error(`field not writable: tag`)
    }
    const nextSchema = coerce(schema.fields.tag, raw.tag)
    const persisted = await host.persistRecordTagAsync(spec, current.id, nextSchema, next)
    next = { ...next, tag: persisted }
  }
  if ('emoji' in raw) {
    if (!schema.fields.emoji?.writable || schema.fields.emoji.computed) {
      throw new Error(`field not writable: emoji`)
    }
    const meta = await host.tags.writeRecordMetaAsync(spec.path, current.id, {
      emoji: String(coerce(schema.fields.emoji!, raw.emoji) ?? ''),
    })
    next = {
      ...next,
      ...(meta.emoji !== null ? { emoji: meta.emoji } : {}),
    }
  }
  if ('sortOrder' in raw) {
    if (!schema.fields.sortOrder?.writable || schema.fields.sortOrder.computed) {
      throw new Error(`field not writable: sortOrder`)
    }
    const meta = await host.tags.writeRecordMetaAsync(spec.path, current.id, {
      sortOrder: String(coerce(schema.fields.sortOrder!, raw.sortOrder) ?? ''),
    })
    next = {
      ...next,
      ...(meta.sortOrder !== null ? { sortOrder: meta.sortOrder } : {}),
    }
  }
  if (bannerPatch.present) {
    await host.tags.writeRecordBannerAsync(spec.path, current.id, bannerPatch.value)
    next = await host.tags.withPrefetchedOverlaysAsync(
      [{ collection: spec.path, recordId: current.id }],
      { banners: true },
      () => host.withBanner(spec, next),
    )
    await host.notifyContentAsync(`${spec.path}/${current.id}`)
  }
  await host.refreshContentRefsAsync(spec, next, bannerPatch.present, undefined, next)
  await host.stampActor(spec.path, current.id)
  const fastAfterPatch: Record<string, unknown> = {}
  for (const key of Object.keys(raw)) fastAfterPatch[key] = next[key] ?? null
  if (next.updatedAt !== undefined) fastAfterPatch.updatedAt = next.updatedAt
  const fastVis = await host.deltaBroadcastVisibilityAsync(spec.path, current.id, next)
  if (fastVis !== 'fallback') {
    host.bump(
      spec.path,
      { op: 'update', collection: spec.path, recordId: current.id, patch: fastAfterPatch, rev: Date.now() },
      { privateDelta: fastVis === 'private' },
    )
  } else {
    host.bump(spec.path)
  }
  const beforeSnap: Record<string, unknown> = {}
  const afterSnap: Record<string, unknown> = {}
  for (const key of Object.keys(raw)) {
    beforeSnap[key] = beforeRow[key] ?? null
    afterSnap[key] = next[key] ?? null
  }
  const title = String(next.title ?? next.name ?? current.id).trim() || current.id
  if (Object.keys(beforeSnap).length) {
    await host.ctx.get('contentTurns')?.recordUpdate(`${spec.path}/${current.id}`, title, beforeSnap, afterSnap)
  }
  const finalVal = bannerPatch.present
    ? next
    : await host.tags.withPrefetchedOverlaysAsync(
        [{ collection: spec.path, recordId: current.id }],
        { banners: true },
        () => host.withBanner(spec, next),
      )
  const changedFields = Object.keys(raw)
  if (bannerPatch.present) changedFields.push('banner')
  if (changedFields.length > 0) {
    host.emitMutation?.({
      op: 'update',
      collection: spec.path,
      recordId: current.id,
      workspaceId: resolveScopedWorkspaceId(host.ctx),
      before: withoutContent(spec, beforeRow),
      after: withoutContent(spec, finalVal),
      changedFields,
      patch: raw,
    })
  }
  return {
    kind: 'record' as const,
    path: `${spec.path}/${current.id}`,
    value: withoutContent(spec, finalVal),
  }
}

export async function prepareParentMove(
  host: DatabaseMutationHost,
  spec: CollectionSpec,
  current: DbRecord,
  patch: Record<string, unknown>,
  authorization: AuthorizationPort | undefined,
  actor: Awaited<ReturnType<AuthorizationPort['currentActorAsync']>> | null,
) {
  const parentField = spec.schema.parentField
  const hasParentPatch = Boolean(parentField && parentField in patch)
  const nextParentId = hasParentPatch ? String(patch[parentField!] ?? '').trim() : ''
  const moving = Boolean(hasParentPatch && authorization && actor)
  const parentRecordId = moving ? nextParentId : ''
  const resource = actor
    ? { type: 'record' as const, workspaceId: actor.workspaceId, collection: spec.path, recordId: current.id }
    : null
  const parent = actor && parentRecordId
    ? { type: 'record' as const, workspaceId: actor.workspaceId, collection: spec.path, recordId: parentRecordId }
    : null
  if (moving && resource) {
    await authorization!.validateMoveAsync(actor!, resource, parent)
  }
  if (nextParentId) {
    await host.assertLiveRecordAsync(spec, nextParentId, 'resource:read')
    if (await host.access.isRecordTakenByOtherWorkspaceAsync(spec.path, nextParentId)) {
      throw new Error(`unknown record: ${spec.path}/${nextParentId}`)
    }
  }
  return { moving, resource, parent }
}

export async function recordPageFieldRevisionIfChanged(
  host: DatabaseMutationHost,
  driver: SqlDriverPort,
  spec: CollectionSpec,
  record: DbRecord,
  decoratedRecord: DbRecord,
  beforePageFields: Record<string, unknown>,
  knownBody: string | undefined,
): Promise<void> {
  const revTitle = String(record.title ?? record.name ?? record.id).trim() || record.id
  const afterPageFields = host.contentService.snapshotPageFields(spec, record, decoratedRecord)
  await host.tags.ensureListCachedAsync()
  const changes = host.contentService.diffPageFields(beforePageFields, afterPageFields)
  if (!changes.length) return
  const editorDocRecord = await readEditorDocRecordAsync(driver, PAGES_COLLECTION_PATH, record.id)
  const body = knownBody !== undefined ? knownBody : editorDocRecord.body
  const docJson = editorDocRecord.doc
    ? JSON.stringify(editorDocRecord.doc)
    : editorDocRecord.version > 0
      ? ''
      : undefined
  await host.contentService.recordPageRevisionSafe({
    recordId: record.id,
    op: 'fields',
    title: String(afterPageFields.title ?? revTitle),
    body,
    ...(docJson !== undefined ? { docJson } : {}),
    fields: afterPageFields,
    changes,
  })
}

export async function broadcastStandardUpdateDelta(
  host: DatabaseMutationHost,
  spec: CollectionSpec,
  record: DbRecord,
  patch: Record<string, unknown>,
  moving: boolean,
  personalEnableOnly: boolean,
): Promise<void> {
  const deltaPatch: Record<string, unknown> = {}
  for (const key of Object.keys(patch)) deltaPatch[key] = record[key] ?? null
  if (record.updatedAt !== undefined) deltaPatch.updatedAt = record.updatedAt
  const vis =
    !moving && !personalEnableOnly
      ? await host.deltaBroadcastVisibilityAsync(spec.path, record.id, record)
      : 'fallback'
  if (vis !== 'fallback' && Object.keys(deltaPatch).length > 0) {
    host.bump(
      spec.path,
      { op: 'update', collection: spec.path, recordId: record.id, patch: deltaPatch, rev: Date.now() },
      { privateDelta: vis === 'private' },
    )
  } else {
    host.bump(spec.path)
  }
}

export async function recordStandardUpdateAudit(
  host: DatabaseMutationHost,
  spec: CollectionSpec,
  current: DbRecord,
  record: DbRecord,
  patch: Record<string, unknown>,
  skipSharedMeta: boolean,
): Promise<void> {
  if (skipSharedMeta || !Object.keys(patch).length) return
  const beforeSnap: Record<string, unknown> = {}
  const afterSnap: Record<string, unknown> = {}
  for (const key of Object.keys(patch)) {
    beforeSnap[key] = current[key] ?? null
    afterSnap[key] = record[key] ?? null
  }
  const title = String(record.title ?? record.name ?? record.id).trim() || record.id
  await host.ctx.get('contentTurns')?.recordUpdate(`${spec.path}/${record.id}`, title, beforeSnap, afterSnap)
  host.logMemberActivity({
    action: 'record.update',
    collection: spec.path,
    recordId: record.id,
    recordTitle: title,
  })
}

/** Sandbox may write only this record's values for one tag, through the normal update channel. */
export async function patchTagSandboxRecord(
  host: DatabaseMutationHost,
  path: string,
  tagId: string,
  values: unknown,
  updateRecord: (path: string, content: unknown) => Promise<UpdateRecordResult>,
): Promise<UpdateRecordResult> {
  if (!isPlainObject(values)) throw new Error('patch values must be an object')
  const parts = splitPath(path)
  if (parts.length !== 2) throw new Error('sandbox can only patch the current record')
  const spec = host.collection(`/${parts[0]}`)
  if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
  await host.requirePath(`${spec.path}/${parts[1]}`, 'resource:update')
  if (spec.path === TAGS_COLLECTION_PATH) throw new Error('tag catalog has no instance property values')
  const schema = schemaFor(spec)
  if (!schema.fields.tag) throw new Error('record has no tag field')
  const current = await spec.get(parts[1]!)
  if (!current) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
  await host.tags.deletedIdsAsync(spec.path)
  await host.assertLiveRecordAsync(spec, current.id, 'resource:update', current)
  const overlay = await host.tags.withPrefetchedOverlaysAsync(
    [{ collection: spec.path, recordId: current.id }],
    { tags: true, meta: true, warmList: true },
    async () => normalizeSchemaValue((await host.decorateRecordAsync(spec, current)).tag),
  )
  let id = String(tagId ?? '').trim()
  if (!id) {
    if (overlay.tags.length !== 1) throw new Error('sandbox patch needs a tag id')
    id = overlay.tags[0]!
  }
  const pack = await host.tags.getAsync(id)
  if (!pack) throw new Error(`unknown tag: ${id}`)
  const nextValues = sanitizeTagValuesPatch(pack, values)
  const tags = overlay.tags.includes(id) ? overlay.tags : [...overlay.tags, id]
  return updateRecord(`${spec.path}/${current.id}`, {
    tag: { tags, values: { [id]: nextValues } },
  })
}
