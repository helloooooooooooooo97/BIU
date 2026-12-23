import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import {
  getRecordWarnings,
  normalizeSchemaValue,
  type CollectionListQuery,
  type DbRecord,
} from '@biu/type-file-system'
import {
  DATA_COLLECTION_PATH,
  MCP_COLLECTION_PATH,
  PAGES_COLLECTION_PATH,
  SKILLS_COLLECTION_PATH,
  normalizeCollectionPath,
} from '../paths.ts'
import { isBuiltinSkillOrTemplateRow } from './access-policy.ts'
import { overviewRecord } from './data-collection.ts'
import {
  isEditorContentSpec,
  schemaFor,
  splitPath,
  withoutContent,
} from './db-query-helpers.ts'
import {
  assertSameTableLinks,
  coerceTagPatch,
  parseContent,
  pickWritablePatch,
  takeBannerPatch,
} from './schema-coerce.ts'
import { parseStampRecordId } from './tags-collection.ts'
import { createRecordsNow, duplicateRecord } from './db-mutation/create-and-duplicate.ts'
import {
  getRecordShallow,
  mutationCollection,
  runInLocalWriteTx,
  withCollectionPreload,
} from './db-mutation/helpers.ts'
import { executeRecordAction } from './db-mutation/record-action.ts'
import { removeRecords } from './db-mutation/remove-record.ts'
import { applySynced, batchUpdateRecords, syncedRecords } from './db-mutation/sync-and-batch.ts'
import { listTrashRecords, restoreRecords } from './db-mutation/trash-and-restore.ts'
import type { BatchUpdateOptions, DatabaseMutationHost, UpdateRecordResult } from './db-mutation/types.ts'
import {
  broadcastStandardUpdateDelta,
  patchTagSandboxRecord,
  prepareParentMove,
  recordPageFieldRevisionIfChanged,
  recordStandardUpdateAudit,
  updateOverlayOnlyRecord,
} from './db-mutation/update-ops.ts'

export type { DatabaseMutationHost } from './db-mutation/types.ts'

export class DatabaseMutationEngine {
  constructor(private readonly host: DatabaseMutationHost) {}

  private notifyViewCatalog(path?: string) {
    this.host.notifyViewCatalog(path)
  }

  /** 当前账号能读到的记录，带上正文与创建人/编辑人/分享范围等元数据，给本机和集中部署对拷。 */
  syncedRecords() {
    return syncedRecords(this.host)
  }

  /** 按 id 写入。cache/云端权威拉取传 force=true，同步正文、创建人/编辑人/标签/分享范围。 */
  applySynced(path: string, records: DbRecord[], options?: { force?: boolean }): Promise<boolean> {
    return applySynced(this.host, path, records, options)
  }

  batchUpdate(collectionPath: string, options: BatchUpdateOptions) {
    return batchUpdateRecords(this.host, collectionPath, options, (path, content) => this.update(path, content))
  }

  async update(path: string, content: unknown): Promise<UpdateRecordResult> {
    const spec = splitPath(path).length === 2 ? mutationCollection(this.host, path) : undefined
    if (!spec) return this.updateNow(path, content)
    return withCollectionPreload(this.host, spec.path, () => this.updateNow(path, content))
  }

  private async updateNow(path: string, content: unknown): Promise<UpdateRecordResult> {
    const parts = splitPath(path)
    if (parts.length === 2 && parts[0] === 'data') {
      const stamp = parseStampRecordId(parts[1]!)
      if (stamp && stamp.collection !== DATA_COLLECTION_PATH) {
        const written = await this.update(`${stamp.collection}/${stamp.recordId}`, content)
        if (written.kind !== 'record') return written
        const source = this.host.collection(stamp.collection)
        return {
          ...written,
          path: `${DATA_COLLECTION_PATH}/${parts[1]}`,
          value: source
            ? overviewRecord(source, written.value as DbRecord)
            : { ...(written.value as DbRecord), id: parts[1]! },
        }
      }
    }
    if (parts.length !== 2) throw new Error(`cannot update: ${normalizeCollectionPath(path)}`)
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const schema = schemaFor(spec)
    const raw = parseContent(content)
    const bodyKey = spec.schema.contentField
    const touchesBodyInRaw = Boolean(bodyKey && bodyKey in raw)
    const current = touchesBodyInRaw ? await spec.get(parts[1]!) : await getRecordShallow(spec, parts[1]!)
    if (!current) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    const rawKeys = Object.keys(raw)
    const personalEnableOnly =
      (spec.path === SKILLS_COLLECTION_PATH || spec.path === MCP_COLLECTION_PATH) &&
      !isBuiltinSkillOrTemplateRow(spec.path, current) &&
      rawKeys.length > 0 &&
      rawKeys.every((key) => key === 'enabled')
    this.host.tags.ensureDriver()
    await this.host.tags.deletedIdsAsync(spec.path)
    await this.host.tags.ensureListCachedAsync()
    if (this.host.shares.hasSqlDriver()) await this.host.shares.listRecordsAsync(spec.path)
    await this.host.assertLiveRecordAsync(spec, current.id, personalEnableOnly ? 'resource:read' : 'resource:update', current)
    const bannerPatch = takeBannerPatch(raw)
    let decoratedCurrentCache: DbRecord | null = null
    const getDecoratedCurrentAsync = async () => {
      if (decoratedCurrentCache) return decoratedCurrentCache
      decoratedCurrentCache = await this.host.tags.withPrefetchedOverlaysAsync(
        [{ collection: spec.path, recordId: current.id }],
        { tags: true, meta: true, banners: true, warmList: true },
        () => this.host.decorateRecordAsync(spec, current),
      )
      return decoratedCurrentCache
    }
    if ('tag' in raw && schema.fields.tag) {
      if (!schema.fields.tag.writable || schema.fields.tag.computed) throw new Error(`field not writable: tag`)
      const existingTag = await this.host.tags.recordTagAsync(spec.path, current.id)
      const fallbackTag = existingTag ?? (await getDecoratedCurrentAsync()).tag
      raw.tag = coerceTagPatch(
        raw.tag,
        normalizeSchemaValue(fallbackTag),
        (tagId) => this.host.tags.get(tagId),
      )
    }
    if (!this.host.collectionCanUpdate(spec)) {
      return updateOverlayOnlyRecord(this.host, spec, schema, current, raw, bannerPatch, getDecoratedCurrentAsync)
    }
    const patch = pickWritablePatch(schema, raw)
    await assertSameTableLinks(spec, patch, parts[1])
    const authorization = this.host.authorization()
    const actor = authorization ? await authorization.currentActorAsync() : null
    const { moving, resource, parent } = await prepareParentMove(this.host, spec, current, patch, authorization, actor)
    const beforePageFields =
      spec.path === PAGES_COLLECTION_PATH
        ? this.host.contentService.snapshotPageFields(spec, current, await getDecoratedCurrentAsync())
        : null
    const workspaceId = resolveScopedWorkspaceId(this.host.ctx)
    const beforeForAutomation =
      this.host.hasMutationListeners?.(workspaceId, spec.path) ? await getDecoratedCurrentAsync() : undefined
    const touchesBodyInPatch = Boolean(bodyKey && bodyKey in patch)
    const editorBacked = isEditorContentSpec(spec)
    const viewOnly =
      !bannerPatch.present &&
      Object.keys(patch).length > 0 &&
      Object.keys(patch).every((key) => ['views', 'propViews', 'layouts'].includes(key))
    const skipSharedMeta = viewOnly || personalEnableOnly
    const persistedTag = Boolean(schema.fields.tag && 'tag' in patch)
    const driver = this.host.tags.ensureDriver()
    const persist = async () => {
      let record =
        Object.keys(patch).length && spec.update
          ? await spec.update(
              parts[1]!,
              patch,
              editorBacked && !touchesBodyInPatch ? { persistContent: false } : undefined,
            )
          : current
      const warnings = getRecordWarnings(record)
      if (moving && resource) {
        await authorization!.moveAsync(actor!, resource, parent)
      }
      if (!skipSharedMeta) await this.host.stampActor(spec.path, record.id)
      if ('emoji' in patch) {
        const meta = await this.host.tags.writeRecordMetaAsync(spec.path, record.id, {
          emoji: String(patch.emoji ?? ''),
        })
        record = { ...record, ...(meta.emoji !== null ? { emoji: meta.emoji } : {}) }
      }
      if ('sortOrder' in patch) {
        const meta = await this.host.tags.writeRecordMetaAsync(spec.path, record.id, {
          sortOrder: String(patch.sortOrder ?? ''),
        })
        record = { ...record, ...(meta.sortOrder !== null ? { sortOrder: meta.sortOrder } : {}) }
      }
      if (persistedTag) {
        const persisted = await this.host.persistRecordTagAsync!(spec, record.id, patch.tag, record)
        record = { ...record, tag: persisted }
      }
      if (bannerPatch.present) {
        await this.host.tags.writeRecordBannerAsync(spec.path, record.id, bannerPatch.value)
        await this.host.notifyContentAsync!(`${spec.path}/${record.id}`)
      }
      const { decoratedRecord, withBannerRecord } = await this.host.tags.withPrefetchedOverlaysAsync(
        [{ collection: spec.path, recordId: record.id }],
        { tags: true, meta: true, banners: true, warmList: true },
        async () => {
          const dec = await this.host.decorateRecordAsync!(spec, record)
          return { decoratedRecord: dec, withBannerRecord: this.host.withBanner(spec, dec) }
        },
      )
      // persistRecordTagAsync already invoked tags.indexRecordAsync; only re-index when tag wasn't just written (e.g. title changed).
      if (!skipSharedMeta && !persistedTag) {
        await this.host.indexTagRecordAsync!(spec, decoratedRecord)
      }
      const refreshBody = !skipSharedMeta && (bannerPatch.present || touchesBodyInPatch)
      const knownBody =
        touchesBodyInPatch && bodyKey && typeof record[bodyKey] === 'string'
          ? (record[bodyKey] as string)
          : undefined
      await this.host.refreshContentRefsAsync!(spec, withBannerRecord, refreshBody, knownBody, decoratedRecord)
      if (!skipSharedMeta && Object.keys(patch).length && spec.path === PAGES_COLLECTION_PATH && beforePageFields) {
        await recordPageFieldRevisionIfChanged(this.host, driver, spec, record, decoratedRecord, beforePageFields, knownBody)
      }
      return { record, decoratedRecord, withBannerRecord, knownBody, warnings }
    }
    const persisted = moving ? await persist() : await runInLocalWriteTx(this.host, persist)
    const { record, withBannerRecord, warnings } = persisted
    if (viewOnly) this.notifyViewCatalog(`${spec.path}/${record.id}`)
    else await broadcastStandardUpdateDelta(this.host, spec, record, patch, moving, personalEnableOnly)
    await recordStandardUpdateAudit(this.host, spec, current, record, patch, skipSharedMeta)
    if (!skipSharedMeta && this.host.emitMutation) {
      const changedFields = Object.keys(patch).filter((k) => k !== 'updatedAt')
      if (bannerPatch.present) changedFields.push('banner')
      if (changedFields.length > 0) {
        this.host.emitMutation({
          op: 'update',
          collection: spec.path,
          recordId: record.id,
          workspaceId,
          before: beforeForAutomation ? withoutContent(spec, beforeForAutomation) : withoutContent(spec, current),
          after: withoutContent(spec, withBannerRecord),
          changedFields,
          patch,
        })
      }
    }
    return {
      kind: 'record' as const,
      path: `${spec.path}/${record.id}`,
      value: withoutContent(spec, withBannerRecord),
      ...(warnings.length ? { warnings } : {}),
    }
  }

  /** Sandbox may write only this record's values for one tag, through the normal update channel. */
  patchTagSandbox(path: string, tagId: string, values: unknown) {
    return patchTagSandboxRecord(this.host, path, tagId, values, (targetPath, content) => this.update(targetPath, content))
  }

  async create(
    path: string,
    content?: unknown,
    options: { scope?: 'personal' | 'workspace' | 'shared' | 'local' } = {},
  ) {
    const spec = splitPath(path).length === 1 ? mutationCollection(this.host, path) : undefined
    if (!spec) return createRecordsNow(this.host, path, content, options)
    return withCollectionPreload(this.host, spec.path, () => createRecordsNow(this.host, path, content, options))
  }

  /**
   * 复制单条记录到指定归属域（默认复制到当前用户的个人表 'personal'，也可复制到 'workspace'）。
   * 严格遵循源记录的行级与列级可读权限，绝不泄露当前用户无权查看的字段或正文；
   * 源记录、协作者、链接与评论完全不受影响。
   */
  duplicate(
    path: string,
    options: { scope?: 'personal' | 'workspace' | 'local'; title?: string } = {},
  ) {
    return duplicateRecord(this.host, path, options, (targetPath, content, opts) => this.create(targetPath, content, opts))
  }

  remove(path: string, query: CollectionListQuery = {}) {
    return removeRecords(this.host, path, query)
  }

  restore(path: string, query: CollectionListQuery = {}) {
    return restoreRecords(this.host, path, query)
  }

  listTrash() {
    return listTrashRecords(this.host)
  }

  action(
    path: string,
    actionId: string,
    args?: Record<string, unknown>,
  ) {
    return executeRecordAction(this.host, path, actionId, args, (targetPath, query) => this.remove(targetPath, query))
  }
}
