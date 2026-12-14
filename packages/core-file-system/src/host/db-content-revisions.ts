import { currentAccountId } from '@biu/host-runtime/data-paths'
import {
  listEditorBlocks,
  listEditorBlocksAsync,
  mutateEditorBlock,
  mutateEditorBlockAsync,
  readEditorDocRecord,
  readEditorDocRecordAsync,
  writeEditorContent,
  writeEditorContentAsync,
  type EditorBlockMutation,
  type StructuredColumnsInput,
  type StructuredTableInput,
} from '@biu/host-storage/editor-content'
import {
  docToBlockRows,
  editorNodeBlockId,
  isEditorContentPayload,
  isEditorDoc,
  isEditorDocPatch,
  parseMarkdownBlocks,
  serializeDocFallbackMarkdown,
  type EditorBlockRow,
  type EditorDoc,
  type EditorNode,
} from '@biu/type-file-system/editor-doc'
import type { Action as PermissionAction } from '@biu/host-account/authorization'
import {
  normalizeSchemaValue,
  pruneSchemaValue,
  type CollectionSpec,
  type DbRecord,
} from '@biu/type-file-system'
import { stripMentionLabels } from '../mention-markup.ts'
import { PAGES_COLLECTION_PATH, normalizeCollectionPath } from '../paths.ts'
import { resolveCurrentPerson, type ActorOverlayHost } from './actor-overlay.ts'
import {
  PageRevisionStore,
  type PageRevisionActor,
  type PageRevisionFieldChange,
  type PageRevisionOp,
} from './page-revisions-store.ts'
import { pickWritablePatch } from './schema-coerce.ts'
import type { TagStore } from './tags-store.ts'
import { isEditorContentSpec, schemaFor, splitPath, withoutContent } from './db-query-helpers.ts'
import { isSqliteTxOwnedByCurrentContext, runInSqliteTx } from './sqlite-tx.ts'

export type MutateContentBlockInput = {
  op: 'replace_block' | 'insert_block' | 'delete_block' | 'move_block' | 'patch_block'
  blockId?: string
  parentId?: string
  targetParentId?: string
  afterBlockId?: string
  markdown?: string
  node?: EditorNode
  columns?: StructuredColumnsInput
  table?: StructuredTableInput
  attrs?: Record<string, unknown>
  plugin?: string
  data?: Record<string, unknown>
  replace?: boolean
}

const LEGACY_FLAT_CONTAINER_TYPES = new Set([
  'columns',
  'column',
  'table',
  'tableRow',
  'tableCell',
  'tableHeader',
  'slide',
  'blockquote',
  'bulletList',
  'orderedList',
  'taskList',
  'listItem',
  'taskItem',
])

export type DatabaseContentHost = {
  tags: TagStore
  revisions: PageRevisionStore
  collection: (pathOrId: string) => CollectionSpec | undefined
  rewriteOverviewRecordPath: (path: string) => string
  assertLiveRecord: (spec: CollectionSpec, id: string, action?: PermissionAction, record?: { id?: unknown }) => void
  assertLiveRecordAsync?: (spec: CollectionSpec, id: string, action?: PermissionAction, record?: { id?: unknown }) => Promise<void>
  collectionCanUpdate: (spec: CollectionSpec) => boolean
  decorateRecord: (spec: CollectionSpec, row: DbRecord) => DbRecord
  decorateRecordAsync?: (spec: CollectionSpec, row: DbRecord) => Promise<DbRecord>
  withBanner: (spec: CollectionSpec, row: DbRecord) => DbRecord
  stampActor: (collection: string, recordId: string) => Promise<void>
  persistRecordTag: (spec: CollectionSpec, recordId: string, tag: unknown, record: DbRecord) => unknown
  persistRecordTagAsync?: (spec: CollectionSpec, recordId: string, tag: unknown, record: DbRecord) => Promise<unknown>
  indexTagRecord: (spec: CollectionSpec, record: DbRecord) => void
  indexTagRecordAsync?: (spec: CollectionSpec, record: DbRecord) => Promise<void>
  refreshContentRefs: (spec: CollectionSpec, record: DbRecord, refreshBody?: boolean, knownBody?: string, decorated?: DbRecord) => void
  refreshContentRefsAsync?: (spec: CollectionSpec, record: DbRecord, refreshBody?: boolean, knownBody?: string, decorated?: DbRecord) => Promise<void>
  notifyContent: (path: string, version?: number) => void
  notifyContentAsync?: (path: string, version?: number) => Promise<void>
  bump: (path?: string) => void
  actorHost: () => ActorOverlayHost
  logMemberActivity: (input: {
    action: string
    collection: string
    recordId?: string
    recordTitle?: string
    detail?: string
  }) => void
}

export class DatabaseContentRevisions {
  private contentWrites = new Map<string, Promise<void>>()

  constructor(private readonly host: DatabaseContentHost) {}

  private async serializeContentWrite<T>(path: string, run: () => Promise<T>): Promise<T> {
    const previous = this.contentWrites.get(path) ?? Promise.resolve()
    let release = () => {}
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const queued = previous.then(() => current)
    this.contentWrites.set(path, queued)
    await previous
    try {
      return await run()
    } finally {
      release()
      if (this.contentWrites.get(path) === queued) this.contentWrites.delete(path)
    }
  }

  private async getRecordShallow(spec: CollectionSpec, id: string): Promise<DbRecord | null> {
    if (isEditorContentSpec(spec) && spec.path === PAGES_COLLECTION_PATH) {
      const rows = await spec.list({ ids: [id] })
      const hit = rows.find((row) => row.id === id)
      if (hit) return hit
    }
    return (await spec.get(id)) ?? null
  }

  async content(path: string): Promise<{
    kind: 'content'
    path: string
    field: string
    value: unknown
    version?: number
    doc?: EditorDoc | null
    format?: 'doc-v1' | 'markdown'
  }> {
    const rewritten = this.host.rewriteOverviewRecordPath(path)
    if (rewritten) return this.content(rewritten)
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error(`cannot content: ${normalizeCollectionPath(path)}`)
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const schema = schemaFor(spec)
    const field = schema.contentField ?? 'content'
    const record = await this.getRecordShallow(spec, parts[1]!)
    if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    const driver = this.host.tags.driverFor()
    if (driver) await this.host.tags.deletedIdsAsync(spec.path)
    if (this.host.assertLiveRecordAsync) {
      await this.host.assertLiveRecordAsync(spec, record.id, 'resource:read', record)
    } else {
      this.host.assertLiveRecord(spec, record.id, 'resource:read', record)
    }
    if (!schema.fields[field]) throw new Error(`no content field: ${field}`)
    const editorContent = isEditorContentSpec(spec)
      ? driver
        ? await readEditorDocRecordAsync(driver, spec.path, record.id)
        : readEditorDocRecord(this.host.tags.ensure(), spec.path, record.id)
      : null
    const value = editorContent ? editorContent.body : (record[field] ?? null)
    return {
      kind: 'content' as const,
      path: `${spec.path}/${record.id}`,
      field,
      value,
      ...(editorContent
        ? {
            version: editorContent.version,
            format: editorContent.format,
            ...(editorContent.doc ? { doc: editorContent.doc } : {}),
          }
        : {}),
    }
  }

  async writeContent(
    path: string,
    value: unknown,
    expectedVersion?: number,
    opts?: { skipRevision?: boolean; doc?: unknown; baseDoc?: unknown; patch?: unknown; force?: boolean; compact?: boolean },
  ) {
    const normalized = normalizeCollectionPath(path)
    // If the current AsyncLocalStorage context already owns the exclusive SQLite tx (e.g. create()),
    // run directly inside it to avoid AB-BA deadlock with serializeContentWrite.
    if (!this.host.tags.hasSqlDriver() && isSqliteTxOwnedByCurrentContext(this.host.tags.ensure())) {
      return this.writeContentNow(path, value, expectedVersion, opts)
    }
    return this.serializeContentWrite(normalized, () => this.writeContentNow(path, value, expectedVersion, opts))
  }

  private async writeContentNow(
    path: string,
    value: unknown,
    expectedVersion?: number,
    opts?: { skipRevision?: boolean; doc?: unknown; baseDoc?: unknown; patch?: unknown; force?: boolean; compact?: boolean },
  ): Promise<{
    kind: 'content'
    path: string
    field: string
    value?: unknown
    updatedAt: number
    version?: number
    doc?: EditorDoc | null
    format?: 'doc-v1' | 'markdown'
    merged?: boolean
  }> {
    const rewritten = this.host.rewriteOverviewRecordPath(path)
    if (rewritten) return this.writeContentNow(rewritten, value, expectedVersion, opts)
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error(`cannot write content: ${normalizeCollectionPath(path)}`)
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    if (!spec.update) throw new Error(`collection cannot update: ${spec.path}`)
    const schema = schemaFor(spec)
    const field = schema.contentField ?? 'content'
    const existing = await this.getRecordShallow(spec, parts[1]!)
    if (!existing) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    const driver = this.host.tags.driverFor()
    if (driver) await this.host.tags.deletedIdsAsync(spec.path)
    if (this.host.assertLiveRecordAsync) {
      await this.host.assertLiveRecordAsync(spec, existing.id, 'resource:update', existing)
    } else {
      this.host.assertLiveRecord(spec, existing.id, 'resource:update', existing)
    }
    if (!schema.fields[field]) throw new Error(`no content field: ${field}`)
    const payload = isEditorContentPayload(value) ? value : null
    const rawValue = payload ? payload.body : value
    const rawDoc = payload ? payload.doc : opts?.doc
    const rawBaseDoc = payload ? payload.baseDoc : opts?.baseDoc
    const force = Boolean(payload?.force || opts?.force)
    const doc = isEditorDoc(rawDoc) ? rawDoc : null
    const baseDoc = isEditorDoc(rawBaseDoc) ? rawBaseDoc : null
    const docPatch = isEditorDocPatch(opts?.patch) ? opts.patch : null
    const persisted = typeof rawValue === 'string' ? stripMentionLabels(rawValue) : rawValue
    let merged = false
    let editorContent: { body: string; version: number; doc?: EditorDoc | null; format: 'doc-v1' | 'markdown' } | null = null
    const editorBacked = isEditorContentSpec(spec)
    if (editorBacked) {
      const written = driver
        ? await writeEditorContentAsync(driver, spec.path, parts[1]!, String(persisted ?? ''), {
            expectedVersion: force ? undefined : expectedVersion,
            doc,
            baseDoc,
            patch: docPatch,
            skipMerge: force,
          })
        : await (() => {
            const db = this.host.tags.ensure()
            return runInSqliteTx(db, () =>
              writeEditorContent(db, spec.path, parts[1]!, String(persisted ?? ''), {
                transaction: false,
                expectedVersion: force ? undefined : expectedVersion,
                doc,
                baseDoc,
                patch: docPatch,
                skipMerge: force,
              }),
            )
          })()
      merged = Boolean(written.merged)
      editorContent = {
        body: written.body,
        version: written.version,
        ...(written.doc ? { doc: written.doc } : {}),
        format: written.format ?? 'markdown',
      }
    }
    const patch = this.host.collectionCanUpdate(spec)
      ? pickWritablePatch(schema, { [field]: persisted })
      : { [field]: persisted }
    const record = await spec.update(parts[1]!, patch, editorBacked ? { persistContent: false } : undefined)
    await this.host.stampActor(spec.path, record.id)
    // writeEditorContent already synced content_refs (markdown + doc AST + banner) & block_refs transactionally,
    // and content-only writes do not alter record properties — avoid duplicate decorateRecord + replaceContentRefs.
    if (!editorBacked) {
      if (driver && this.host.refreshContentRefsAsync) {
        await this.host.tags.withPrefetchedOverlaysAsync(
          [{ collection: spec.path, recordId: record.id }],
          { tags: true, meta: true, banners: true, warmList: true },
          () => this.host.refreshContentRefsAsync!(spec, this.host.withBanner(spec, record), true),
        )
      } else {
        this.host.refreshContentRefs(spec, this.host.withBanner(spec, record), true)
      }
    }
    if (this.host.notifyContentAsync) {
      await this.host.notifyContentAsync(`${spec.path}/${record.id}`, editorContent?.version)
    } else {
      this.host.notifyContent(`${spec.path}/${record.id}`, editorContent?.version)
    }
    if (spec.path === PAGES_COLLECTION_PATH && !opts?.skipRevision) {
      const fields = driver
        ? await this.host.tags.withPrefetchedOverlaysAsync(
            [{ collection: spec.path, recordId: record.id }],
            { tags: true, meta: true, warmList: true },
            () => this.snapshotPageFieldsAsync(spec, record),
          )
        : await this.snapshotPageFieldsAsync(spec, record)
      const rawNextBody = editorContent ? editorContent.body : String(record[field] ?? '')
      const nextBody =
        !rawNextBody && editorContent?.doc && editorContent.doc.content.length > 0
          ? serializeDocFallbackMarkdown(editorContent.doc)
          : rawNextBody
      await this.recordPageRevisionSafe({
        recordId: record.id,
        op: 'content',
        title: String(fields.title ?? record.title ?? ''),
        body: nextBody,
        docJson: editorContent?.doc ? JSON.stringify(editorContent.doc) : '',
        fields,
      })
    }
    const compactEcho = opts?.compact === true && !merged && Boolean(editorContent)
    return {
      kind: 'content' as const,
      path: `${spec.path}/${record.id}`,
      field,
      ...(compactEcho ? {} : { value: editorContent ? editorContent.body : (record[field] ?? null) }),
      updatedAt: Math.max(Number(record.updatedAt) || 0, Date.now()),
      ...(editorContent
        ? {
            version: editorContent.version,
            format: editorContent.format,
            ...(!compactEcho && editorContent.doc ? { doc: editorContent.doc } : {}),
          }
        : {}),
      ...(merged ? { merged: true } : {}),
    }
  }

  async listContentBlocks(path: string): Promise<EditorBlockRow[]> {
    const rewritten = this.host.rewriteOverviewRecordPath(path)
    if (rewritten) return this.listContentBlocks(rewritten)
    const parts = splitPath(path)
    if (parts.length !== 2) throw new Error(`cannot list blocks: ${normalizeCollectionPath(path)}`)
    const spec = this.host.collection(`/${parts[0]}`)
    if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
    const record = await this.getRecordShallow(spec, parts[1]!)
    if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
    const driver = this.host.tags.driverFor()
    if (driver) await this.host.tags.deletedIdsAsync(spec.path)
    if (this.host.assertLiveRecordAsync) {
      await this.host.assertLiveRecordAsync(spec, record.id, 'resource:read', record)
    } else {
      this.host.assertLiveRecord(spec, record.id, 'resource:read', record)
    }
    if (driver) {
      const rows = await listEditorBlocksAsync(driver, spec.path, record.id)
      if (rows.length > 0) {
        const hasLegacyFlatContainer = rows.some(
          (row) => row.content.length > 0 && LEGACY_FLAT_CONTAINER_TYPES.has(row.type),
        )
        if (!hasLegacyFlatContainer) return rows
        const stored = await readEditorDocRecordAsync(driver, spec.path, record.id)
        if (stored.doc) return docToBlockRows(stored.doc)
        return rows
      }
      const stored = await readEditorDocRecordAsync(driver, spec.path, record.id)
      if (stored.doc && stored.doc.content.length > 0) {
        return docToBlockRows(stored.doc)
      }
      if (!stored.body) return []
      const parsed = parseMarkdownBlocks(stored.body)
      return docToBlockRows(parsed.doc, (node) => parsed.rawBlocks.get(editorNodeBlockId(node)) ?? '')
    }
    const db = this.host.tags.ensure()
    const rows = listEditorBlocks(db, spec.path, record.id)
    if (rows.length > 0) {
      const hasLegacyFlatContainer = rows.some(
        (row) => row.content.length > 0 && LEGACY_FLAT_CONTAINER_TYPES.has(row.type),
      )
      if (!hasLegacyFlatContainer) return rows
      const stored = readEditorDocRecord(db, spec.path, record.id)
      if (stored.doc) return docToBlockRows(stored.doc)
      return rows
    }
    const stored = readEditorDocRecord(db, spec.path, record.id)
    if (stored.doc && stored.doc.content.length > 0) {
      return docToBlockRows(stored.doc)
    }
    if (!stored.body) return []
    const parsed = parseMarkdownBlocks(stored.body)
    return docToBlockRows(parsed.doc, (node) => parsed.rawBlocks.get(editorNodeBlockId(node)) ?? '')
  }

  async mutateContentBlock(
    path: string,
    input: MutateContentBlockInput,
    expectedVersion?: number,
  ) {
    const normalized = normalizeCollectionPath(path)
    return this.serializeContentWrite(normalized, async () => {
      const rewritten = this.host.rewriteOverviewRecordPath(path)
      const target = rewritten || path
      const parts = splitPath(target)
      if (parts.length !== 2) throw new Error(`cannot mutate block: ${normalizeCollectionPath(target)}`)
      const spec = this.host.collection(`/${parts[0]}`)
      if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
      if (!spec.update) throw new Error(`collection cannot update: ${spec.path}`)
      const existing = await this.getRecordShallow(spec, parts[1]!)
      if (!existing) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
      const driver = this.host.tags.driverFor()
      if (driver) await this.host.tags.deletedIdsAsync(spec.path)
      if (this.host.assertLiveRecordAsync) {
        await this.host.assertLiveRecordAsync(spec, existing.id, 'resource:update', existing)
      } else {
        this.host.assertLiveRecord(spec, existing.id, 'resource:update', existing)
      }
      let blockId = input.blockId ?? ''
      let parentId = ''
      let rank: number | undefined
      let version: number | undefined
      const buildMutation = (): EditorBlockMutation => {
        if (input.op === 'delete_block') {
          return { op: 'delete_block', blockId: String(input.blockId ?? '') }
        } else if (input.op === 'replace_block') {
          return {
            op: 'replace_block',
            blockId: String(input.blockId ?? ''),
            markdown: input.markdown,
            node: input.node,
            columns: input.columns,
            table: input.table,
          }
        } else if (input.op === 'move_block') {
          return {
            op: 'move_block',
            blockId: String(input.blockId ?? ''),
            targetParentId: input.targetParentId ?? input.parentId,
            afterBlockId: input.afterBlockId,
          }
        } else if (input.op === 'patch_block') {
          if (!input.blockId) throw new Error('block_id is required for patch_block')
          return {
            op: 'patch_block',
            blockId: input.blockId,
            attrs: input.attrs,
            data: input.data,
            plugin: input.plugin,
            replace: input.replace,
          }
        }
        return {
          op: 'insert_block',
          parentId: input.parentId,
          afterBlockId: input.afterBlockId,
          markdown: input.markdown,
          node: input.node,
          columns: input.columns,
          table: input.table,
        }
      }
      const latest = driver
        ? await (async () => {
            const res = await mutateEditorBlockAsync(driver, spec.path, existing.id, buildMutation(), {
              expectedVersion,
            })
            blockId = res.blockId
            parentId = res.parentId
            rank = res.rank
            version = res.version
            return readEditorDocRecordAsync(driver, spec.path, existing.id)
          })()
        : await (() => {
            const db = this.host.tags.ensure()
            return runInSqliteTx(db, () => {
              const res = mutateEditorBlock(db, spec.path, existing.id, buildMutation(), {
                expectedVersion,
                transaction: false,
              })
              blockId = res.blockId
              parentId = res.parentId
              rank = res.rank
              version = res.version
              return readEditorDocRecord(db, spec.path, existing.id)
            })
          })()
      const schema = schemaFor(spec)
      const field = schema.contentField ?? 'content'
      const record = await spec.update(existing.id, { [field]: latest.body }, { persistContent: false })
      await this.host.stampActor(spec.path, record.id)
      // mutateEditorBlock invokes writeEditorContent which already updated content_refs & block_refs.
      if (!isEditorContentSpec(spec)) {
        if (driver && this.host.refreshContentRefsAsync) {
          await this.host.tags.withPrefetchedOverlaysAsync(
            [{ collection: spec.path, recordId: record.id }],
            { tags: true, meta: true, banners: true, warmList: true },
            () => this.host.refreshContentRefsAsync!(spec, this.host.withBanner(spec, record), true, latest.body),
          )
        } else {
          this.host.refreshContentRefs(spec, this.host.withBanner(spec, record), true, latest.body)
        }
      }
      if (this.host.notifyContentAsync) {
        await this.host.notifyContentAsync(`${spec.path}/${record.id}`, version ?? latest.version)
      } else {
        this.host.notifyContent(`${spec.path}/${record.id}`, version ?? latest.version)
      }
      if (spec.path === PAGES_COLLECTION_PATH) {
        const fields = driver
          ? await this.host.tags.withPrefetchedOverlaysAsync(
              [{ collection: spec.path, recordId: record.id }],
              { tags: true, meta: true, warmList: true },
              () => this.snapshotPageFieldsAsync(spec, record),
            )
          : await this.snapshotPageFieldsAsync(spec, record)
        await this.recordPageRevisionSafe({
          recordId: record.id,
          op: 'content',
          title: String(fields.title ?? record.title ?? ''),
          body: latest.body,
          docJson: latest.doc ? JSON.stringify(latest.doc) : '',
          fields,
        })
      }
      return { blockId, parentId, rank, version, value: latest.body, ...(latest.doc ? { doc: latest.doc } : {}) }
    })
  }

  snapshotPageFields(spec: CollectionSpec, row: DbRecord, decorated?: DbRecord): Record<string, unknown> {
    const resolved = decorated ?? this.host.decorateRecord(spec, row)
    const tag = normalizeSchemaValue(resolved.tag)
    return {
      title: String(resolved.title ?? ''),
      emoji: String(resolved.emoji ?? ''),
      parentId: String(resolved.parentId ?? ''),
      dependsOn: Array.isArray(resolved.dependsOn) ? resolved.dependsOn.map(String) : [],
      tag,
    }
  }

  async snapshotPageFieldsAsync(spec: CollectionSpec, row: DbRecord, decorated?: DbRecord): Promise<Record<string, unknown>> {
    const resolved =
      decorated ??
      (this.host.decorateRecordAsync
        ? await this.host.decorateRecordAsync(spec, row)
        : this.host.decorateRecord(spec, row))
    return this.snapshotPageFields(spec, row, resolved)
  }

  diffPageFields(before: Record<string, unknown>, after: Record<string, unknown>): PageRevisionFieldChange[] {
    const out: PageRevisionFieldChange[] = []
    const basic: Array<[string, string]> = [
      ['title', '标题'],
      ['emoji', '图标'],
      ['parentId', '父级'],
      ['dependsOn', '依赖'],
    ]
    for (const [key, label] of basic) {
      if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) {
        out.push({ field: key, label, before: before[key] ?? null, after: after[key] ?? null })
      }
    }
    const beforeTag = normalizeSchemaValue(before.tag)
    const afterTag = normalizeSchemaValue(after.tag)
    const tagLabelOf = (tagId: string) => this.host.tags.get(tagId)?.label?.trim() || tagId
    if (JSON.stringify(beforeTag.tags) !== JSON.stringify(afterTag.tags)) {
      out.push({
        field: 'tag',
        label: '标签',
        before: beforeTag.tags.map(tagLabelOf),
        after: afterTag.tags.map(tagLabelOf),
      })
    }
    const allTagIds = new Set([...Object.keys(beforeTag.values), ...Object.keys(afterTag.values)])
    for (const tagId of allTagIds) {
      const pack = this.host.tags.get(tagId)
      const prevVals = (beforeTag.values[tagId] ?? {}) as Record<string, unknown>
      const nextVals = (afterTag.values[tagId] ?? {}) as Record<string, unknown>
      const propKeys = new Set([...Object.keys(prevVals), ...Object.keys(nextVals)])
      for (const propKey of propKeys) {
        const bv = prevVals[propKey] ?? null
        const av = nextVals[propKey] ?? null
        if (JSON.stringify(bv) === JSON.stringify(av)) continue
        const propSpec = pack?.fields.find((item) => item.key === propKey)
        out.push({
          field: `tag::${tagId}::${propKey}`,
          label: propSpec?.label?.trim() || propKey,
          before: bv,
          after: av,
        })
      }
    }
    return out
  }

  private async currentRevisionActor(): Promise<PageRevisionActor> {
    try {
      const person = await resolveCurrentPerson(this.host.actorHost())
      if (person.kind === 'agent') {
        return {
          kind: 'agent',
          id: person.sessionId ?? '',
          name: person.name || 'Agent',
          sessionId: person.sessionId ?? '',
        }
      }
      return {
        kind: 'user',
        id: person.accountId ?? '',
        name: person.name || '用户',
      }
    } catch {
      return { kind: 'user', id: currentAccountId(), name: '用户' }
    }
  }

  async recordPageRevisionSafe(input: {
    recordId: string
    op: PageRevisionOp
    title: string
    body: string
    docJson?: string
    fields: Record<string, unknown>
    changes?: PageRevisionFieldChange[]
    restoreFromVersion?: number
  }) {
    try {
      const actor = await this.currentRevisionActor()
      const useOuterTx = !this.host.tags.hasSqlDriver() && isSqliteTxOwnedByCurrentContext(this.host.tags.ensure())
      return await this.host.revisions.recordAsync(this.host.tags.ensureDriver(), { ...input, actor }, { useOuterTx })
    } catch {
      /* 历史记录失败不影响主写入流程 */
      return null
    }
  }

  async listPageRevisions(recordId: string, opts?: { limit?: number; offset?: number }) {
    const spec = this.host.collection(PAGES_COLLECTION_PATH)
    if (!spec) throw new Error(`unknown collection: ${PAGES_COLLECTION_PATH}`)
    const current = await this.getRecordShallow(spec, recordId)
    if (!current) throw new Error(`unknown record: ${PAGES_COLLECTION_PATH}/${recordId}`)
    const driver = this.host.tags.driverFor()
    if (driver) await this.host.tags.deletedIdsAsync(spec.path)
    if (this.host.assertLiveRecordAsync) {
      await this.host.assertLiveRecordAsync(spec, current.id, 'resource:read', current)
    } else {
      this.host.assertLiveRecord(spec, current.id, 'resource:read', current)
    }
    return this.host.revisions.listAsync(this.host.tags.ensureDriver(), current.id, opts)
  }

  async getPageRevision(recordId: string, revisionId: number) {
    const spec = this.host.collection(PAGES_COLLECTION_PATH)
    if (!spec) throw new Error(`unknown collection: ${PAGES_COLLECTION_PATH}`)
    const current = await this.getRecordShallow(spec, recordId)
    if (!current) throw new Error(`unknown record: ${PAGES_COLLECTION_PATH}/${recordId}`)
    const driver = this.host.tags.driverFor()
    if (driver) await this.host.tags.deletedIdsAsync(spec.path)
    if (this.host.assertLiveRecordAsync) {
      await this.host.assertLiveRecordAsync(spec, current.id, 'resource:read', current)
    } else {
      this.host.assertLiveRecord(spec, current.id, 'resource:read', current)
    }
    const rev = await this.host.revisions.getAsync(this.host.tags.ensureDriver(), current.id, revisionId)
    if (!rev) throw new Error(`unknown record: revision/${revisionId}`)
    return rev
  }

  async restorePageRevision(recordId: string, revisionId: number) {
    const spec = this.host.collection(PAGES_COLLECTION_PATH)
    if (!spec || !spec.update) throw new Error(`unknown collection: ${PAGES_COLLECTION_PATH}`)
    const current = await this.getRecordShallow(spec, recordId)
    if (!current) throw new Error(`unknown record: ${PAGES_COLLECTION_PATH}/${recordId}`)
    const driver = this.host.tags.driverFor()
    if (driver) await this.host.tags.deletedIdsAsync(spec.path)
    if (this.host.assertLiveRecordAsync) {
      await this.host.assertLiveRecordAsync(spec, current.id, 'resource:update', current)
    } else {
      this.host.assertLiveRecord(spec, current.id, 'resource:update', current)
    }
    const rev = await this.host.revisions.getAsync(this.host.tags.ensureDriver(), current.id, revisionId)
    if (!rev) throw new Error(`unknown record: revision/${revisionId}`)

    const beforeFields = driver
      ? await this.host.tags.withPrefetchedOverlaysAsync(
          [{ collection: spec.path, recordId: current.id }],
          { tags: true, meta: true, warmList: true },
          async () => {
            const dec = this.host.decorateRecordAsync
              ? await this.host.decorateRecordAsync(spec, current)
              : this.host.decorateRecord(spec, current)
            return this.snapshotPageFields(spec, current, dec)
          },
        )
      : this.snapshotPageFields(spec, current)
    const restoredFields = rev.fields ?? {}
    const updatePatch: Record<string, unknown> = {}
    if (typeof restoredFields.title === 'string' && restoredFields.title.trim()) {
      updatePatch.title = restoredFields.title
    } else if (rev.title) {
      updatePatch.title = rev.title
    }
    if (typeof restoredFields.parentId === 'string') {
      const nextParent = restoredFields.parentId.trim()
      if (!nextParent || (nextParent !== current.id && (await this.getRecordShallow(spec, nextParent)))) {
        updatePatch.parentId = nextParent
      }
    }
    if (Array.isArray(restoredFields.dependsOn)) {
      const validDeps: string[] = []
      for (const dep of restoredFields.dependsOn.map(String)) {
        if (dep && dep !== current.id && (await this.getRecordShallow(spec, dep))) validDeps.push(dep)
      }
      updatePatch.dependsOn = validDeps
    }

    let record = Object.keys(updatePatch).length ? await spec.update(current.id, updatePatch) : current
    if (typeof restoredFields.emoji === 'string') {
      const meta = driver
        ? await this.host.tags.writeRecordMetaAsync(spec.path, record.id, { emoji: restoredFields.emoji })
        : this.host.tags.writeRecordMeta(spec.path, record.id, { emoji: restoredFields.emoji })
      record = { ...record, ...(meta.emoji !== null ? { emoji: meta.emoji } : {}) }
    }
    if (restoredFields.tag !== undefined) {
      const packs = driver ? await this.host.tags.listAsync() : this.host.tags.list()
      const pruned = pruneSchemaValue(normalizeSchemaValue(restoredFields.tag), packs)
      const persistedTag =
        driver && this.host.persistRecordTagAsync
          ? await this.host.persistRecordTagAsync(spec, record.id, pruned, record)
          : this.host.persistRecordTag(spec, record.id, pruned, record)
      record = { ...record, tag: persistedTag }
    }

    let restoredDoc: EditorDoc | null = null
    if (rev.docJson) {
      try {
        const parsed = JSON.parse(rev.docJson) as unknown
        if (isEditorDoc(parsed)) restoredDoc = parsed
      } catch {
        /* ignore */
      }
    }
    const effectiveRevBody =
      rev.body || (restoredDoc && restoredDoc.content.length > 0 ? serializeDocFallbackMarkdown(restoredDoc) : '')
    const writtenContent = await this.writeContent(`${PAGES_COLLECTION_PATH}/${current.id}`, effectiveRevBody, undefined, {
      skipRevision: true,
      doc: restoredDoc,
      force: true,
    })
    await this.host.stampActor(spec.path, record.id)
    const decoratedRecord = driver
      ? await this.host.tags.withPrefetchedOverlaysAsync(
          [{ collection: spec.path, recordId: record.id }],
          { tags: true, meta: true, banners: true, warmList: true },
          () =>
            this.host.decorateRecordAsync
              ? this.host.decorateRecordAsync(spec, record)
              : this.host.decorateRecord(spec, record),
        )
      : this.host.decorateRecordAsync
        ? await this.host.decorateRecordAsync(spec, record)
        : this.host.decorateRecord(spec, record)
    const withBannerRecord = driver
      ? await this.host.tags.withPrefetchedOverlaysAsync(
          [{ collection: spec.path, recordId: record.id }],
          { banners: true },
          () => this.host.withBanner(spec, decoratedRecord),
        )
      : this.host.withBanner(spec, decoratedRecord)
    if (restoredFields.tag === undefined) {
      if (driver && this.host.indexTagRecordAsync) {
        await this.host.indexTagRecordAsync(spec, decoratedRecord)
      } else {
        this.host.indexTagRecord(spec, decoratedRecord)
      }
    }
    if (driver && this.host.refreshContentRefsAsync) {
      await this.host.refreshContentRefsAsync(spec, withBannerRecord, !isEditorContentSpec(spec), effectiveRevBody, decoratedRecord)
    } else {
      this.host.refreshContentRefs(spec, withBannerRecord, !isEditorContentSpec(spec), effectiveRevBody, decoratedRecord)
    }
    this.host.bump(spec.path)

    const afterFields = this.snapshotPageFields(spec, record, decoratedRecord)
    const changes = this.diffPageFields(beforeFields, afterFields)
    const restoredDocJson = writtenContent.doc
      ? JSON.stringify(writtenContent.doc)
      : restoredDoc
        ? JSON.stringify(restoredDoc)
        : (rev.docJson ?? '')
    const createdRev = await this.recordPageRevisionSafe({
      recordId: record.id,
      op: 'restore',
      title: String(afterFields.title ?? record.title ?? ''),
      body: effectiveRevBody,
      docJson: restoredDocJson,
      fields: afterFields,
      changes,
      restoreFromVersion: rev.version,
    })
    this.host.logMemberActivity({
      action: 'record.update',
      collection: spec.path,
      recordId: record.id,
      recordTitle: String(afterFields.title ?? record.title ?? record.id),
      detail: `恢复到版本 #${rev.version}`,
    })
    return {
      ok: true,
      revision: createdRev,
      value: withoutContent(spec, withBannerRecord),
      body: effectiveRevBody,
    }
  }

  async contentTitle(path: string) {
    const parts = splitPath(path)
    if (parts.length !== 2) return path
    const spec = this.host.collection(`/${parts[0]}`)
    const record = spec ? await this.getRecordShallow(spec, parts[1]!) : null
    const title = String(record?.title ?? record?.name ?? '').trim()
    return title || parts[1] || path
  }
}
