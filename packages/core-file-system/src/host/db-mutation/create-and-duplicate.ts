import { getRuntimeCapabilities, resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import {
  emptySchemaValue,
  extractUiAnchorAssetNames,
  getRecordWarnings,
  isUiElementCommentAnchor,
  type DbRecord,
} from '@biu/type-file-system'
import type { PageBanner } from '../../page-banner.ts'
import {
  COMMENTS_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  WORKSPACE_MEMBERS_COLLECTION_PATH,
  isPersonalOnlyCollection,
  normalizeCollectionPath,
  splitResourcePath,
} from '../../paths.ts'
import {
  isEditorContentSpec,
  schemaFor,
  splitPath,
  withoutContent,
} from '../db-query-helpers.ts'
import {
  assertSameTableLinks,
  coerceTagPatch,
  parseRecords,
  pickWritablePatch,
  takeBannerPatch,
  takeRequestedRecordId,
} from '../schema-coerce.ts'
import { runInLocalWriteTx, withCreateRecordId } from './helpers.ts'
import type { CreateRecordResult, DatabaseMutationHost } from './types.ts'

export async function createRecordsNow(
  host: DatabaseMutationHost,
  path: string,
  content?: unknown,
  options: { scope?: 'personal' | 'workspace' | 'shared' | 'local' } = {},
): Promise<CreateRecordResult> {
  const parts = splitPath(path)
  if (parts.length !== 1) throw new Error(`cannot create: ${normalizeCollectionPath(path)}`)
  const spec = host.collection(`/${parts[0]}`)
  if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
  if (!spec.records?.create || !spec.create) throw new Error(`collection cannot create: ${spec.path}`)
  const authorization = host.authorization()
  const actor = authorization ? await authorization.currentActorAsync() : null
  if (spec.path === COMMENTS_COLLECTION_PATH) {
    if (authorization && !actor && getRuntimeCapabilities().isMultiTenant) {
      throw new Error('permission denied: UNAUTHENTICATED')
    }
  } else if (authorization && actor) {
    await authorization.requireCurrentAsync('resource:create', {
      type: 'collection',
      workspaceId: actor.workspaceId,
      collection: spec.path,
    })
  }
  const schema = schemaFor(spec)
  const bodyKey = spec.schema.contentField
  const rows = parseRecords(content)
  if (rows.length > 500) {
    throw new Error(`cannot create more than 500 records in one request (got ${rows.length})`)
  }
  const parentField = spec.schema.parentField || (schema.fields.parentId ? 'parentId' : '')
  const records: Record<string, unknown>[] = []
  const banners: Array<PageBanner | null | undefined> = []
  const requestedIds: string[] = []
  const initialBodies: Array<string | undefined> = []
  for (const row of rows) {
    const bannerPatch = takeBannerPatch(row)
    banners.push(bannerPatch.present ? bannerPatch.value : undefined)
    const requestedId = takeRequestedRecordId(row)
    requestedIds.push(requestedId)
    const rawBody =
      bodyKey && spec.path !== TAGS_COLLECTION_PATH
        ? typeof row[bodyKey] === 'string'
          ? (row[bodyKey] as string)
          : bodyKey !== 'content' && typeof row.content === 'string'
            ? (row.content as string)
            : undefined
        : undefined
    initialBodies.push(rawBody)
    if (rawBody !== undefined) {
      if (bodyKey && bodyKey in row && schema.fields[bodyKey]?.type === 'file') delete row[bodyKey]
      if (bodyKey !== 'content' && 'content' in row && !schema.fields.content) delete row.content
    }
    if ('tag' in row && schema.fields.tag) {
      if (host.tags.hasSqlDriver()) await host.tags.ensureListCachedAsync()
      row.tag = coerceTagPatch(row.tag, emptySchemaValue(), (id) => host.tags.get(id))
    }
    const patch = pickWritablePatch(schema, row)
    if (parentField && parentField in patch) {
      const parentRecordId = String(patch[parentField] ?? '').trim()
      if (parentRecordId) {
        if (requestedId && parentRecordId === requestedId) {
          throw new Error('cannot link a record to itself')
        }
        if (authorization && actor) {
          const target = await authorization.authorizeAsync(actor, 'resource:create-child', {
            type: 'record',
            workspaceId: actor.workspaceId,
            collection: spec.path,
            recordId: parentRecordId,
          })
          if (!target.allowed) throw new Error(`permission denied: ${target.reason}`)
        }
        await host.tags.deletedIdsAsync(spec.path)
        await host.assertLiveRecordAsync(spec, parentRecordId, 'resource:read')
        if (await host.access.isRecordTakenByOtherWorkspaceAsync(spec.path, parentRecordId)) {
          throw new Error(`unknown record: ${spec.path}/${parentRecordId}`)
        }
      }
    }
    await assertSameTableLinks(spec, patch, requestedId || undefined)
    records.push(patch)
  }
  const meaningful = records
    .map((record, index) => ({ record, index }))
    .filter((item) => Object.keys(item.record).length > 0 || initialBodies[item.index] !== undefined)
  const selected = meaningful.length ? meaningful : records.slice(0, 1).map((record, index) => ({ record, index }))
  const payloads: Record<string, unknown>[] = []
  for (const item of selected) {
    const requested = requestedIds[item.index] ?? ''
    const payload = await withCreateRecordId(spec, item.record, requested)
    const allocatedId = String(payload.id ?? '').trim()
    if (parentField && allocatedId && String(payload[parentField] ?? '').trim() === allocatedId) {
      throw new Error('cannot link a record to itself')
    }
    payloads.push(payload)
  }
  if (spec.path === COMMENTS_COLLECTION_PATH && authorization && actor) {
    for (const payload of payloads) {
      const targetPath = String(payload.targetPath ?? '').trim()
      if (isUiElementCommentAnchor(payload.anchor)) {
        if (!targetPath || !targetPath.startsWith('/')) {
          throw new Error('permission denied: INVALID_COMMENT_TARGET')
        }
        continue
      }
      const parsed = targetPath ? splitResourcePath(targetPath) : null
      if (!parsed?.collection || !parsed.recordId || parsed.collection === COMMENTS_COLLECTION_PATH) {
        throw new Error('permission denied: INVALID_COMMENT_TARGET')
      }
      await host.requirePath(`${parsed.collection}/${parsed.recordId}`, 'resource:comment')
    }
  }
  host.tags.ensureDriver()
  await host.tags.ensureListCachedAsync()
  if (host.shares.hasSqlDriver()) await host.shares.listRecordsAsync(spec.path)
  const needsAccountAttach =
    spec.path !== WORKSPACE_MEMBERS_COLLECTION_PATH &&
    spec.path !== COMMENTS_COLLECTION_PATH &&
    Boolean(host.collabStore())
  const device = host.deviceWorkspace()
  const personalOnly = isPersonalOnlyCollection(spec.path)
  const editorBacked = isEditorContentSpec(spec)
  const items: Array<{ kind: 'record'; path: string; value: DbRecord }> = []
  const warnings: string[] = []

  const runPostCreate = async (created: DbRecord[]) => {
    for (const rec of created) {
      warnings.push(...getRecordWarnings(rec))
    }
    for (const [index, record] of created.entries()) {
      const parentRecordId = parentField ? String(record[parentField] ?? '').trim() : ''
      if (spec.path !== WORKSPACE_MEMBERS_COLLECTION_PATH && spec.path !== COMMENTS_COLLECTION_PATH) {
        const shared = !personalOnly && options.scope === 'shared' && !parentRecordId
        if (shared) {
          await host.markPublicViewAsync(spec.path, record.id)
        }
      }
      await host.stampActor(spec.path, record.id)
      if (spec.path === COMMENTS_COLLECTION_PATH) {
        const uiAssets = extractUiAnchorAssetNames(record.anchor)
        for (const assetName of uiAssets) {
          await host.tags.linkContentRefAsync(COMMENTS_COLLECTION_PATH, record.id, assetName, 'asset')
        }
      }
      const sourceIndex = selected[index]?.index ?? index
      const banner = banners[sourceIndex]
      if (banner !== undefined) await host.tags.writeRecordBannerAsync(spec.path, record.id, banner)
      const input = payloads[index] ?? records[sourceIndex] ?? record
      const writeEmoji = Boolean(schema.fields.emoji && 'emoji' in input)
      const writeSortOrder = Boolean(schema.fields.sortOrder && 'sortOrder' in input)
      if (writeEmoji || writeSortOrder) {
        await host.tags.writeRecordMetaAsync(spec.path, record.id, {
          ...(writeEmoji ? { emoji: String(input.emoji ?? '') } : {}),
          ...(writeSortOrder ? { sortOrder: String(input.sortOrder ?? '') } : {}),
        })
      }
      if (schema.fields.tag) {
        await host.persistRecordTagAsync!(spec, record.id, input.tag ?? record.tag, record)
      }
      const initialBody = initialBodies[sourceIndex]
      let persistedBody = ''
      if (initialBody !== undefined && bodyKey) {
        const written = await host.contentService.writeContent(
          `${spec.path}/${record.id}`,
          initialBody,
          undefined,
          { skipRevision: true },
        )
        persistedBody = typeof written.value === 'string' ? written.value : initialBody
      }
      const { decoratedRecord, withBannerRecord } = await host.tags.withPrefetchedOverlaysAsync(
        [{ collection: spec.path, recordId: record.id }],
        { tags: true, meta: true, banners: true, warmList: true },
        async () => {
          const dec = await host.decorateRecordAsync!(spec, record)
          return { decoratedRecord: dec, withBannerRecord: host.withBanner(spec, dec) }
        },
      )
      // persistRecordTagAsync already invoked tags.indexRecordAsync; only index if tag field wasn't persisted above
      if (!schema.fields.tag) {
        await host.indexTagRecordAsync!(spec, decoratedRecord)
      }
      // If writeContent just ran on an editorContent spec, writeEditorContentAsync already synced content_refs.
      const refreshBody = !(initialBody !== undefined && editorBacked)
      await host.refreshContentRefsAsync!(spec, withBannerRecord, refreshBody, persistedBody, decoratedRecord)
      if (spec.path === PAGES_COLLECTION_PATH) {
        const fields = host.contentService.snapshotPageFields(spec, record, decoratedRecord)
        await host.contentService.recordPageRevisionSafe({
          recordId: record.id,
          op: 'create',
          title: String(fields.title ?? record.title ?? ''),
          body: persistedBody,
          fields,
        })
      }
      items.push({
        kind: 'record' as const,
        path: `${spec.path}/${record.id}`,
        value: withoutContent(spec, withBannerRecord),
      })
    }
  }

  await host.withBatchBump(async () => {
    if (!needsAccountAttach) {
      await runInLocalWriteTx(host, async () => {
        const created = await spec.create!(payloads)
        await runPostCreate(created)
      })
    } else {
      const created = await runInLocalWriteTx(host, async () => spec.create!(payloads))
      const attachAllAsync = async () => {
        for (const record of created) {
          const parentRecordId = parentField ? String(record[parentField] ?? '').trim() : ''
          const workspaceOwned = !personalOnly && options.scope === 'workspace' && !device
          const local = options.scope === 'local' && !parentRecordId
          const policy = {
            accessMode: personalOnly ? ('private' as const) : parentRecordId ? ('inherit' as const) : workspaceOwned ? ('members' as const) : ('private' as const),
            ...(workspaceOwned ? { memberDefaultRole: 'editor' as const } : {}),
            ...(!personalOnly && parentRecordId ? { parentCollection: spec.path, parentRecordId } : {}),
          }
          if (host.attachWorkspaceRecordAsync) {
            await host.attachWorkspaceRecordAsync(spec.path, record.id, policy)
          } else {
            host.attachWorkspaceRecord(spec.path, record.id, policy)
          }
          if (local || device) host.markDeviceRecord(spec.path, record.id)
        }
      }
      if (authorization && typeof authorization.runBatchAsync === 'function') {
        await authorization.runBatchAsync(attachAllAsync)
      } else {
        await attachAllAsync()
      }
      await runInLocalWriteTx(host, () => runPostCreate(created))
    }
  })
  host.bump(spec.path)
  const workspaceId = resolveScopedWorkspaceId(host.ctx)
  for (const item of items) {
    const title = String(item.value.title ?? item.value.name ?? '').trim() || item.path
    await host.ctx.get('contentTurns')?.recordCreate(item.path, title, item.value)
    host.logMemberActivity({
      action: 'record.create',
      collection: spec.path,
      recordId: String(item.value.id ?? ''),
      recordTitle: title,
    })
    host.emitMutation?.({
      op: 'create',
      collection: spec.path,
      recordId: String(item.value.id ?? ''),
      workspaceId,
      after: item.value,
    })
  }
  const uniqueWarnings = [...new Set(warnings)]
  return {
    kind: 'created' as const,
    path: spec.path,
    items,
    ...(uniqueWarnings.length ? { warnings: uniqueWarnings } : {}),
  }
}

/**
 * 复制单条记录到指定归属域（默认复制到当前用户的个人表 'personal'，也可复制到 'workspace'）。
 * 严格遵循源记录的行级与列级可读权限，绝不泄露当前用户无权查看的字段或正文；
 * 源记录、协作者、链接与评论完全不受影响。
 */
export async function duplicateRecord(
  host: DatabaseMutationHost,
  path: string,
  options: { scope?: 'personal' | 'workspace' | 'local'; title?: string },
  createRecords: (
    path: string,
    content?: unknown,
    options?: { scope?: 'personal' | 'workspace' | 'shared' | 'local' },
  ) => Promise<CreateRecordResult>,
): Promise<{
  kind: 'duplicated'
  sourcePath: string
  path: string
  scope: 'personal' | 'workspace' | 'local'
  value: DbRecord
}> {
  const rewritten = host.rewriteOverviewRecordPath(path)
  if (rewritten) return duplicateRecord(host, rewritten, options, createRecords)
  const parts = splitPath(path)
  if (parts.length !== 2) throw new Error(`cannot duplicate: ${normalizeCollectionPath(path)}`)
  const spec = host.collection(`/${parts[0]}`)
  if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
  if (!spec.records?.create || !spec.create) throw new Error(`collection cannot create: ${spec.path}`)
  const raw = await spec.get(parts[1]!)
  if (!raw) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
  await host.tags.deletedIdsAsync(spec.path)
  if (host.shares.hasSqlDriver()) await host.shares.listRecordsAsync(spec.path)
  await host.assertLiveRecordAsync(spec, raw.id, 'resource:read', raw)

  const schema = schemaFor(spec)
  const visible = (await host.tags.withPrefetchedOverlaysAsync(
    [{ collection: spec.path, recordId: raw.id }],
    { tags: true, meta: true, banners: true, warmList: true },
    async () => {
      const dec = await host.decorateRecordAsync(spec, raw)
      return withoutContent(spec, host.withBanner(spec, dec))
    },
  )) as Record<string, unknown>
  const payload: Record<string, unknown> = {}
  const parentField = spec.schema.parentField
  for (const [key, value] of Object.entries(visible)) {
    if (key === 'id' || key === parentField) continue
    if (key === 'shareScope' || key === 'shareRole' || key === 'hasExternal' || key === 'createdBy' || key === 'updatedBy') {
      continue
    }
    if (value === undefined) continue
    if (key === 'banner' || key === 'emoji' || (schema.fields[key]?.writable && !schema.fields[key]?.computed)) {
      payload[key] = value
    }
  }

  const titleField = schema.fields.title ? 'title' : schema.fields.name ? 'name' : ''
  if (titleField) {
    const explicitTitle = typeof options.title === 'string' ? options.title.trim() : ''
    const baseTitle = typeof payload[titleField] === 'string' ? (payload[titleField] as string).trim() : ''
    payload[titleField] = explicitTitle || (baseTitle ? `${baseTitle}（副本）` : '未命名副本')
  }

  const bodyKey = spec.schema.contentField
  if (bodyKey && spec.path !== TAGS_COLLECTION_PATH && schema.fields[bodyKey]) {
    try {
      const bodyRes = await host.contentService.content(`${spec.path}/${raw.id}`)
      if (typeof bodyRes.value === 'string') {
        payload[bodyKey] = bodyRes.value
      }
    } catch {
      // 若当前用户对正文列无读取权或无正文内容，跳过正文复制，绝不越权拷贝
    }
  }

  const targetScope = options.scope === 'workspace' ? 'workspace' : options.scope === 'local' ? 'local' : 'personal'
  const created = await createRecords(spec.path, [payload], { scope: targetScope })
  const first = created.items[0]
  if (!first) throw new Error('duplicate failed: no record created')
  return {
    kind: 'duplicated' as const,
    sourcePath: `${spec.path}/${raw.id}`,
    path: first.path,
    scope: targetScope,
    value: first.value,
  }
}
