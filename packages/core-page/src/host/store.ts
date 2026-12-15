import { mkdir, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type {
  CollectionGroupBucket,
  CollectionGroupQuery,
  CollectionListPageQuery,
  CollectionListPageResult,
  CollectionUpdateOptions,
  DbRecord,
  SchemaFieldValue,
} from '@biu/type-file-system'
import { allocateRecordId, emptySchemaValue, isAssetFileName, isAssignableRecordId, normalizeSchemaValue } from '@biu/type-file-system'
import {
  queryPagesGroupPageAsync,
  queryPagesListPageAsync,
  rowFromSql,
  type SqlPageRow,
} from './sql-query-async.ts'
import { DATA_DIR_NAME, currentRequestWorkspaceId, dataHome, PAGE_DB, PAGE_ROOT } from '@biu/host-runtime/data-paths'
import {
  contentAddressHash,
  parseIfMatch,
  readDocument,
  upsertAttachmentRowAsync,
  writeDocument,
  AssetConflictError,
} from '@biu/host-storage/cas'
import { assetsRootPath, migrateLegacyPageDir } from '@biu/host-storage/data-dir'
import {
  writeEditorContentAsync,
  readEditorContentAsync,
  deleteEditorContentAsync,
} from '@biu/host-storage/editor-content'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import {
  gcCasAssets,
  gcCasAssetsAsync,
  ASSET_GC_GRACE_MS as SHARED_ASSET_GC_GRACE_MS,
  workspaceFromSqlite,
} from '@biu/host-storage/gc'
import type { BlobStorePort, SqlDriverPort } from '@biu/host-runtime/ports'
import { requireLocalSqliteBridge } from '@biu/host-runtime/sqlite-bridge'
import { splitMarkdown } from './markdown.ts'

export { PAGE_ROOT, PAGE_DB, PAGE_ASSETS } from '@biu/host-runtime/data-paths'
export { AssetConflictError as PageAssetConflictError } from '@biu/host-storage/cas'
export const ASSET_GC_GRACE_MS = SHARED_ASSET_GC_GRACE_MS

const ID_RE = /^[A-Za-z0-9._-]+$/

export function isPageAssetFileName(name: string) {
  return isAssetFileName(name)
}

export type PageRow = DbRecord & {
  title: string
  tags: string[]
  notes: string
  parentId: string | null
  dependsOn: string[]
  tag: SchemaFieldValue
  emoji: string
  createdAt: number
  updatedAt: number
}

export type WorkspaceFs = {
  resolve: (rel: string) => string
  read: (rel: string) => Promise<string>
  write: (rel: string, content: string) => Promise<unknown>
  list: (rel?: string) => Promise<string[]>
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item)).filter(Boolean)
}

function asTime(value: unknown, fallback: number): number {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const asNum = Number(value)
    if (Number.isFinite(asNum) && /^\d+(\.\d+)?$/.test(value.trim())) return asNum
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function asNotes(value: unknown): string | undefined {
  if (value == null) return undefined
  if (typeof value === 'string') return value
  if (typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>
    if (typeof rec.body === 'string') return rec.body
    if (typeof rec.body === 'object') return JSON.stringify(rec.body, null, 2)
  }
  return String(value)
}

export function fileUrl(name: string) {
  return `/api/db/file/${encodeURIComponent(name)}`
}

function pageRel(id: string) {
  if (!ID_RE.test(id)) throw new Error(`invalid page id: ${id}`)
  return `${PAGE_ROOT}/${id}.md`
}

function rowFromFile(id: string, raw: string): PageRow {
  const { matter, body } = splitMarkdown(raw)
  const now = Date.now()
  const createdAt = asTime(matter.createdAt, now)
  const updatedAt = asTime(matter.updatedAt, createdAt)
  return {
    id,
    title: String(matter.title ?? id),
    tags: asStringList(matter.tags),
    notes: body,
    parentId: matter.parentId == null || matter.parentId === '' ? null : String(matter.parentId),
    dependsOn: asStringList(matter.dependsOn),
    tag: normalizeSchemaValue(matter.tag),
    emoji: String(matter.emoji ?? ''),
    createdAt,
    updatedAt,
  }
}

function emptyRow(id: string, ts: number): PageRow {
  return {
    id,
    title: '未命名页面',
    tags: [],
    notes: '',
    parentId: null,
    dependsOn: [],
    tag: emptySchemaValue(),
    emoji: '',
    createdAt: ts,
    updatedAt: ts,
  }
}

function applyPatch(current: PageRow, patch: Record<string, unknown>): PageRow {
  const notes = asNotes(patch.notes)
  return {
    ...current,
    id: current.id,
    title: 'title' in patch ? String(patch.title ?? '').trim() : current.title,
    notes: 'notes' in patch ? (notes ?? '') : current.notes,
    tags: current.tags,
    parentId: 'parentId' in patch
      ? patch.parentId == null || patch.parentId === '' ? null : String(patch.parentId)
      : current.parentId,
    dependsOn: 'dependsOn' in patch ? asStringList(patch.dependsOn) : current.dependsOn,
    tag: current.tag,
    emoji: 'emoji' in patch ? String(patch.emoji ?? '') : current.emoji,
    createdAt: current.createdAt,
    updatedAt: typeof patch.updatedAt === 'number' && patch.updatedAt > 0 ? patch.updatedAt : Date.now(),
  }
}

export class PagesStore {
  constructor(
    private fs: WorkspaceFs,
    private assetsDir = assetsRootPath(dataHome()),
    private blob?: BlobStorePort,
    private sqlDriver?: SqlDriverPort,
  ) {}

  setBlobStore(blob?: BlobStorePort) {
    this.blob = blob
  }

  blobStore(): BlobStorePort | undefined {
    return this.blob
  }

  private ownedDriver: SqlDriverPort | null = null
  private initPromise: Promise<SqlDriverPort> | null = null
  private baseDirsReady = false

  setSqlDriver(driver?: SqlDriverPort) {
    this.sqlDriver = driver
  }

  sqlDriverPort(): SqlDriverPort | undefined {
    return this.sqlDriver ?? this.ownedDriver ?? undefined
  }

  sqlDriverForWorkspace(workspaceId?: string): SqlDriverPort | null {
    const base = this.sqlDriver ?? this.ownedDriver
    if (!base) return null
    const wsId = String(workspaceId ?? currentRequestWorkspaceId() ?? '').trim()
    if (wsId && typeof base.forWorkspace === 'function') {
      return base.forWorkspace(wsId)
    }
    return base
  }

  private async ensureDirs() {
    if (this.baseDirsReady) return
    migrateLegacyPageDir(this.fs.resolve('.'))
    await mkdir(this.assetsDir, { recursive: true })
    this.baseDirsReady = true
  }

  async ensureDriverForWorkspace(workspaceId?: string): Promise<SqlDriverPort> {
    const existing = this.sqlDriverForWorkspace(workspaceId)
    if (existing) return existing
    if (this.initPromise) {
      await this.initPromise
      return this.sqlDriverForWorkspace(workspaceId)!
    }
    const pending = (async (): Promise<SqlDriverPort> => {
      await this.ensureDirs()
      const bridge = requireLocalSqliteBridge('core-page')
      const driver = bridge.createDriver({ path: this.fs.resolve(PAGE_DB) })
      try {
        await this.migrateMarkdownAsync(driver)
        bridge.adoptCasAssets(this.fs.resolve(DATA_DIR_NAME))
      } catch (error) {
        await driver.close().catch(() => undefined)
        throw error
      }
      this.ownedDriver = driver
      return driver
    })()
    this.initPromise = pending
    try {
      await pending
      return this.sqlDriverForWorkspace(workspaceId)!
    } finally {
      if (this.initPromise === pending) this.initPromise = null
    }
  }

  closeWorkspace(_workspaceId: string) {
    // Workspace shards are managed by SqlDriverPort's internal LRU pool.
  }

  dispose() {
    const handle = this.ownedDriver
    this.ownedDriver = null
    if (handle) {
      void handle.close().catch(() => undefined)
    }
  }

  private async migrateMarkdownAsync(driver: SqlDriverPort) {
    let names: string[] = []
    try {
      names = await this.fs.list(PAGE_ROOT)
    } catch {
      names = []
    }
    for (const name of names) {
      if (!name.endsWith('.md')) continue
      const id = name.slice(0, -3)
      if (!ID_RE.test(id)) continue
      try {
        const row = rowFromFile(id, await this.fs.read(pageRel(id)))
        const p = createSqlParams(driver.dialect)
        const hit = await queryOneNativeOrFallback<{ id?: string }>(
          driver,
          `SELECT id FROM pages WHERE id = ${p.add(id)}`,
          p.params,
        )
        if (!hit) await this.upsertAsync(driver, row, true)
        else if (!(await readEditorContentAsync(driver, '/pages', id)).trim() && row.notes) {
          await this.upsertAsync(driver, row, true)
        }
        await unlink(this.fs.resolve(pageRel(id)))
      } catch {
        /* skip unreadable */
      }
    }
  }

  private async upsertAsync(driver: SqlDriverPort, row: PageRow, writeNotes = true) {
    const p = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO pages (
        id, title, parent_id,
        depends_on_json, emoji, created_at, updated_at
      ) VALUES (${p.add(row.id)}, ${p.add(row.title)}, ${p.add(row.parentId)}, ${p.add(JSON.stringify(row.dependsOn))}, ${p.add(row.emoji)}, ${p.add(row.createdAt)}, ${p.add(row.updatedAt)})
      ON CONFLICT(id) DO UPDATE SET
        title=EXCLUDED.title,
        parent_id=EXCLUDED.parent_id, depends_on_json=EXCLUDED.depends_on_json, emoji=EXCLUDED.emoji,
        updated_at=EXCLUDED.updated_at`,
      p.params,
    )
    if (writeNotes) {
      await writeEditorContentAsync(driver, '/pages', row.id, row.notes)
    }
  }

  private async getMetaAsync(driver: SqlDriverPort, id: string): Promise<PageRow | null> {
    if (!ID_RE.test(id)) return null
    const p = createSqlParams(driver.dialect)
    const hit = await queryOneNativeOrFallback<SqlPageRow>(
      driver,
      `SELECT id, title, parent_id,
        depends_on_json, emoji, created_at, updated_at
      FROM pages WHERE id = ${p.add(id)}`,
      p.params,
    )
    return hit ? rowFromSql(hit) : null
  }

  async list(ids?: string[]): Promise<PageRow[]> {
    const driver = await this.ensureDriverForWorkspace()
    if (ids) {
      const validIds = ids.filter((id) => ID_RE.test(id))
      if (!validIds.length) return []
      const uniqueIds = [...new Set(validIds)]
      const byId = new Map<string, PageRow>()
      const CHUNK = driver.dialect === 'postgres' ? 5000 : 400
      for (let i = 0; i < uniqueIds.length; i += CHUNK) {
        const slice = uniqueIds.slice(i, i + CHUNK)
        const p = createSqlParams(driver.dialect)
        const fetched = await queryNativeOrFallback<SqlPageRow>(
          driver,
          `SELECT id, title, parent_id,
            depends_on_json, emoji, created_at, updated_at
          FROM pages WHERE id ${p.inList(slice, 'text')}`,
          p.params,
        )
        for (const row of fetched) byId.set(row.id, rowFromSql(row))
      }
      const rows: PageRow[] = []
      for (const id of validIds) {
        const hit = byId.get(id)
        if (hit) rows.push(hit)
      }
      return rows
    }
    const listed = await queryNativeOrFallback<SqlPageRow>(
      driver,
      `SELECT id, title, parent_id,
        depends_on_json, emoji, created_at, updated_at
      FROM pages ORDER BY id`,
    )
    return listed.map(rowFromSql)
  }

  async listPage(query: CollectionListPageQuery): Promise<CollectionListPageResult | null> {
    const driver = await this.ensureDriverForWorkspace()
    return queryPagesListPageAsync(driver, query)
  }

  async groupPage(query: CollectionGroupQuery): Promise<CollectionGroupBucket[] | null> {
    const driver = await this.ensureDriverForWorkspace()
    return queryPagesGroupPageAsync(driver, query)
  }

  async has(id: string): Promise<boolean> {
    if (!ID_RE.test(id)) return false
    const driver = await this.ensureDriverForWorkspace()
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<{ ok?: number }>(
      driver,
      `SELECT 1 AS ok FROM pages WHERE id = ${p.add(id)}`,
      p.params,
    )
    return Boolean(row)
  }

  async get(id: string): Promise<PageRow | null> {
    if (!ID_RE.test(id)) return null
    const driver = await this.ensureDriverForWorkspace()
    const row = await this.getMetaAsync(driver, id)
    if (!row) return null
    row.notes = await readEditorContentAsync(driver, '/pages', id)
    return row
  }

  async update(id: string, patch: Record<string, unknown>, options?: CollectionUpdateOptions): Promise<PageRow> {
    const driver = await this.ensureDriverForWorkspace()
    const current = await this.getMetaAsync(driver, id)
    if (!current) throw new Error(`unknown page: ${id}`)
    const hasNotes = 'notes' in patch
    const writeNotes = hasNotes && options?.persistContent !== false
    const next = applyPatch(current, patch)
    await this.upsertAsync(driver, next, writeNotes)
    if (options?.persistContent === false || hasNotes) {
      return next
    }
    next.notes = await readEditorContentAsync(driver, '/pages', id)
    return next
  }

  async create(fields: Record<string, unknown> = {}): Promise<PageRow> {
    const driver = await this.ensureDriverForWorkspace()
    const idExists = async (candidate: string) => {
      const p = createSqlParams(driver.dialect)
      const hit = await queryOneNativeOrFallback<{ ok?: number }>(
        driver,
        `SELECT 1 AS ok FROM pages WHERE id = ${p.add(candidate)} LIMIT 1`,
        p.params,
      )
      return Boolean(hit)
    }
    const requested = typeof fields.id === 'string' ? fields.id.trim() : ''
    let id =
      requested && isAssignableRecordId(requested) && ID_RE.test(requested) && !(await idExists(requested))
        ? requested
        : allocateRecordId()
    while (!ID_RE.test(id) || (await idExists(id))) id = allocateRecordId()
    const ts = Date.now()
    const row = applyPatch(emptyRow(id, ts), { ...fields })
    row.id = id
    row.createdAt = typeof fields.createdAt === 'number' && fields.createdAt > 0 ? fields.createdAt : ts
    row.updatedAt = typeof fields.updatedAt === 'number' && fields.updatedAt > 0 ? fields.updatedAt : ts
    if (typeof fields.title === 'string') row.title = fields.title.trim()
    await this.upsertAsync(driver, row, true)
    return row
  }

  async remove(id: string) {
    if (!ID_RE.test(id)) throw new Error(`unknown page: ${id}`)
    const driver = await this.ensureDriverForWorkspace()
    const p = createSqlParams(driver.dialect)
    const info = await executeNativeOrFallback(driver, `DELETE FROM pages WHERE id = ${p.add(id)}`, p.params)
    if (!info.changes) throw new Error(`unknown page: ${id}`)
    await deleteEditorContentAsync(driver, '/pages', id)
    try {
      await unlink(this.fs.resolve(pageRel(id)))
    } catch {
      /* leftover markdown */
    }
  }

  private assetBlobScope(): { namespace: 'assets'; rootDir?: string } {
    return this.blob?.isDistributed ? { namespace: 'assets' } : { namespace: 'assets', rootDir: this.assetsDir }
  }

  async writeAsset(name: string, content: string | Buffer | Uint8Array, opts?: { etag?: string }) {
    const file = basename(name)
    if (!file || file !== name.replace(/\\/g, '/') || !isPageAssetFileName(file)) throw new Error('invalid asset')
    const mime = mimeOf(file)
    let writtenName: string
    let writtenEtag: string
    let writtenBytes: number
    if (this.blob) {
      const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
      const expected = parseIfMatch(opts?.etag)
      const scope = this.assetBlobScope()
      const existing = await this.blob.get(`name/${file}`, scope)
      const current = existing ? contentAddressHash(existing) : ''
      if (current) {
        if (!expected || expected !== current) {
          throw new AssetConflictError(current)
        }
      } else if (expected) {
        throw new AssetConflictError('')
      }
      const meta = await this.blob.put(`name/${file}`, buf, { contentType: mime, ...scope })
      writtenName = file
      writtenEtag = meta.etag ?? contentAddressHash(buf)
      writtenBytes = meta.size
    } else {
      const written = await writeDocument(join(this.assetsDir, 'name'), file, content, opts)
      writtenName = written.name
      writtenEtag = written.etag
      writtenBytes = written.bytes.length
    }
    const driver = await this.ensureDriverForWorkspace()
    await upsertAttachmentRowAsync(driver, {
      name: writtenName,
      etag: writtenEtag,
      mime,
      bytes: writtenBytes,
      kind: 'asset',
      storage: 'name',
    })
    return { name: writtenName, href: fileUrl(writtenName), etag: writtenEtag }
  }

  async readAsset(name: string): Promise<{ bytes: Buffer; type: string; etag: string }> {
    const file = basename(name)
    if (!file || file !== name.replace(/\\/g, '/')) throw new Error('invalid asset')
    if (this.blob) {
      const bytes = await this.blob.get(`name/${file}`, this.assetBlobScope())
      if (!bytes) throw new Error('not found')
      return { bytes, type: mimeOf(file), etag: contentAddressHash(bytes) }
    }
    try {
      const { bytes, etag } = await readDocument(join(this.assetsDir, 'name'), file)
      return { bytes, type: mimeOf(file), etag }
    } catch {
      throw new Error('not found')
    }
  }

  async gcAssets(opts?: { graceMs?: number; now?: number; candidateMs?: number }) {
    const driver = await this.ensureDriverForWorkspace()
    if (driver.dialect === 'postgres') {
      return gcCasAssetsAsync({
        sql: driver,
        assetsDir: this.assetsDir,
        blob: this.blob,
        graceMs: opts?.graceMs,
        now: opts?.now,
        candidateMs: opts?.candidateMs,
      })
    }
    const bridge = requireLocalSqliteBridge('core-page')
    bridge.adoptCasAssets(this.fs.resolve(DATA_DIR_NAME))
    const sqlitePath = this.fs.resolve(PAGE_DB)
    const db = bridge.openAndMigrateBiu(sqlitePath, { foreignKeys: false })
    try {
      return await gcCasAssets({
        db,
        assetsDir: this.assetsDir,
        blob: this.blob,
        ...workspaceFromSqlite(sqlitePath),
        graceMs: opts?.graceMs,
        now: opts?.now,
        candidateMs: opts?.candidateMs,
      })
    } finally {
      db.close()
    }
  }
}

function mimeOf(name: string) {
  const ext = name.toLowerCase().slice(name.lastIndexOf('.'))
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.svg') return 'image/svg+xml'
  if (ext === '.avif') return 'image/avif'
  if (ext === '.bmp') return 'image/bmp'
  if (ext === '.json' || ext === '.excalidraw') return 'application/json; charset=utf-8'
  if (ext === '.js' || ext === '.jsx' || ext === '.ts' || ext === '.tsx') return 'text/javascript; charset=utf-8'
  if (ext === '.zip') return 'application/zip'
  if (ext === '.pdf') return 'application/pdf'
  return 'application/octet-stream'
}
