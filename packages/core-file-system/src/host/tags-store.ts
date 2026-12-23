import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { queryNativeOrFallback } from '@biu/host-storage/sql-portable'
import type { CollectionSchemaPack, PersonValue, SchemaFieldValue } from '@biu/type-file-system'
import type { BannerGalleryItem, PageBanner } from '../page-banner.ts'
import { RecordMetaStore, type RecordMetaSnapshot } from './record-meta-store.ts'
import * as tagAnalytics from './tags/analytics-and-groups.ts'
import * as tagCatalog from './tags/catalog.ts'
import * as tagDeleted from './tags/deleted-state.ts'
import * as tagRecords from './tags/record-values.ts'
import { ensureGroupIndexTablesAsync, indexRecordAsync } from './tags/schema-ensure.ts'
import { TagStoreRuntime } from './tags/state.ts'
import { slugTagId, type TagEntry, type TagStamp } from './tags/types.ts'

export { slugTagId }
export type { TagEntry, TagStamp }

/** 分面目录由 File System 管：目录 + 跨表倒排，查询不扫全表。 */
export class TagStore {
  readonly metaStore = new RecordMetaStore(() => this.ensureDriver())
  private readonly state = new TagStoreRuntime(this.metaStore)

  constructor(driver?: SqlDriverPort, opts?: { ownsDriver?: boolean }) {
    if (driver) this.setSqlDriver(driver, opts)
  }

  setSqlDriver(driver: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    this.state.setSqlDriver(driver, opts)
    return this
  }

  /** Register a hook notified whenever soft-delete/restore mutates `record_meta.deleted_at` (used for cross-pod cache invalidation). */
  setDeletedChangeHook(hook: ((event: { workspaceId: string; collection: string }) => void) | null) {
    this.state.onDeletedChange = hook
  }

  /** Invalidate cached deleted IDs (all workspaces, or a single workspace/collection scope). */
  invalidateDeletedCache(workspaceId?: string, collection?: string) {
    tagDeleted.invalidateDeletedCache(this.state, workspaceId, collection)
  }

  hasSqlDriver(): boolean {
    return this.state.hasSqlDriver()
  }

  driverFor(workspaceId?: string): SqlDriverPort | null {
    return this.state.driverFor(workspaceId)
  }

  /** Always returns the injected `SqlDriverPort` (scoped to the active request workspace). */
  ensureDriver(workspaceId?: string): SqlDriverPort {
    return this.state.ensureDriver(workspaceId)
  }

  getCacheStats() {
    return this.state.getCacheStats()
  }

  deletedRevision(): number {
    return this.state.deletedRev
  }

  close() {
    this.state.close()
  }

  dispose() {
    this.close()
  }

  closeWorkspace(workspaceId: string) {
    this.state.closeWorkspace(workspaceId)
  }

  // ---- Pure in-memory cache readers (populated by async prefetch / listAsync / deletedIdsAsync) ----

  list(query = ''): CollectionSchemaPack[] {
    return this.state.list(query)
  }

  get(idOrLabel: string): CollectionSchemaPack | null {
    return this.state.get(idOrLabel)
  }

  recordTag(collection: string, recordId: string): SchemaFieldValue | null {
    return this.state.recordTag(collection, recordId)
  }

  recordMeta(collection: string, recordId: string): RecordMetaSnapshot | null {
    return this.state.recordMeta(collection, recordId)
  }

  recordBanner(collection: string, recordId: string): PageBanner | null {
    return this.state.recordBanner(collection, recordId)
  }

  deletedIds(collection: string): Set<string> {
    return this.state.deletedIds(collection)
  }

  isDeleted(collection: string, recordId: string): boolean {
    return this.state.isDeleted(collection, recordId)
  }

  // ---- Native Async SqlDriverPort APIs (unified SQLite & PostgreSQL) ----

  ensureListCachedAsync(): Promise<CollectionSchemaPack[]> {
    return tagCatalog.ensureListCachedAsync(this.state)
  }

  listAsync(query = ''): Promise<CollectionSchemaPack[]> {
    return tagCatalog.listAsync(this.state, query)
  }

  getAsync(idOrLabel: string): Promise<CollectionSchemaPack | null> {
    return tagCatalog.getAsync(this.state, idOrLabel)
  }

  notesAsync(id: string): Promise<string> {
    return tagCatalog.notesAsync(this.state, id)
  }

  entryAsync(idOrLabel: string): Promise<TagEntry | null> {
    return tagCatalog.entryAsync(this.state, idOrLabel)
  }

  entriesAsync(query = '', opts?: { ids?: readonly string[]; includeNotes?: boolean }): Promise<TagEntry[]> {
    return tagCatalog.entriesAsync(this.state, query, opts)
  }

  upsertAsync(raw: unknown, notes?: string): Promise<CollectionSchemaPack> {
    return tagCatalog.upsertAsync(this.state, raw, notes)
  }

  replaceAsync(tags: unknown[]): Promise<CollectionSchemaPack[]> {
    return tagCatalog.replaceAsync(this.state, tags)
  }

  removeTagAsync(id: string): Promise<boolean> {
    return tagCatalog.removeTagAsync(this.state, id)
  }

  async stampCountsAsync(): Promise<Record<string, number>> {
    const driver = this.ensureDriver()
    await ensureGroupIndexTablesAsync(this.state, driver)
    const rows = await queryNativeOrFallback<{ tag_id: string; n: number | bigint }>(
      driver,
      `SELECT s.tag_id, COUNT(*) AS n
       FROM tag_stamps s
       WHERE NOT EXISTS (
         SELECT 1 FROM record_meta m
         WHERE m.collection = s.collection AND m.record_id = s.record_id AND m.deleted_at > 0
       )
       GROUP BY s.tag_id`,
    )
    const out: Record<string, number> = {}
    for (const row of rows) out[row.tag_id] = Number(row.n)
    return out
  }

  observedFieldOptionsAsync(tagId: string, limit = 20): Promise<Record<string, string[]>> {
    return tagAnalytics.observedFieldOptionsAsync(this.state, tagId, limit)
  }

  filledFieldCountsAsync(): Promise<Record<string, Record<string, number>>> {
    return tagAnalytics.filledFieldCountsAsync(this.state)
  }

  indexRecordAsync(collection: string, recordId: string, title: string, tagIds: string[]): Promise<void> {
    return indexRecordAsync(this.state, collection, recordId, title, tagIds)
  }

  recordTagsBatchAsync(collection: string, recordIds: readonly string[]): Promise<Map<string, SchemaFieldValue | null>> {
    return tagRecords.recordTagsBatchAsync(this.state, collection, recordIds)
  }

  recordMetasBatchAsync(collection: string, recordIds: readonly string[]): Promise<Map<string, RecordMetaSnapshot | null>> {
    return tagRecords.recordMetasBatchAsync(this.state, collection, recordIds)
  }

  recordBannersBatchAsync(collection: string, recordIds: readonly string[]): Promise<Map<string, PageBanner | null>> {
    return tagRecords.recordBannersBatchAsync(this.state, collection, recordIds)
  }

  withPrefetchedOverlaysAsync<T>(
    pairs: ReadonlyArray<{ collection: string; recordId: string }>,
    opts: {
      tags?: boolean
      meta?: boolean
      banners?: boolean
      warmList?: boolean
      warmDeletedCollections?: readonly string[]
      sharedScope?: boolean
    },
    fn: () => T | Promise<T>,
  ): Promise<T> {
    return tagRecords.withPrefetchedOverlaysAsync(this.state, () => this.ensureListCachedAsync(), pairs, opts, fn)
  }

  recordTagAsync(collection: string, recordId: string): Promise<SchemaFieldValue | null> {
    return tagRecords.recordTagAsync(this.state, collection, recordId)
  }

  async writeRecordTagAsync(
    collection: string,
    recordId: string,
    tag: unknown,
    title: string,
  ): Promise<SchemaFieldValue> {
    const driver = this.ensureDriver()
    const packs = await this.listAsync()
    return tagRecords.writeRecordTagInternalAsync(this.state, driver, collection, recordId, tag, title, packs, false)
  }

  ensureGroupIndexAsync(collection: string, field: string): Promise<boolean> {
    return tagAnalytics.ensureGroupIndexAsync(this.state, collection, field)
  }

  attributeGroupsAsync(collection: string, field: string, visibleIds: string[]) {
    return tagAnalytics.attributeGroupsAsync(this.state, collection, field, visibleIds)
  }

  removeRecordAsync(collection: string, recordId: string): Promise<void> {
    return tagRecords.removeRecordAsync(this.state, collection, recordId)
  }

  stampedIdsAsync(collection: string, tagIdOrLabel: string): Promise<Set<string>> {
    return tagAnalytics.stampedIdsAsync(this.state, collection, tagIdOrLabel)
  }

  stampedCollectionsAsync(): Promise<string[]> {
    return tagAnalytics.stampedCollectionsAsync(this.state)
  }

  collectAsync(idOrLabel: string): Promise<{ tag: CollectionSchemaPack | null; items: TagStamp[] }> {
    return tagAnalytics.collectAsync(this.state, idOrLabel)
  }

  // ---- Async MetaStore Delegates ----

  async recordMetaAsync(collection: string, recordId: string): Promise<RecordMetaSnapshot | null> {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.state.asyncPrefetchAls.getStore()
    if (asyncFrame?.meta && asyncFrame.meta.has(key)) return asyncFrame.meta.get(key) ?? null
    return this.metaStore.recordMetaAsync(collection, recordId)
  }

  async writeRecordMetaAsync(
    collection: string,
    recordId: string,
    patch: {
      emoji?: string
      sortOrder?: string
      tags?: string[]
      createdBy?: PersonValue | null
      updatedBy?: PersonValue[] | PersonValue | null
    },
  ) {
    const res = await this.metaStore.writeRecordMetaAsync(collection, recordId, patch)
    this.state.invalidatePrefetchKey(collection, recordId, 'meta')
    return res
  }

  async recordBannerAsync(collection: string, recordId: string): Promise<PageBanner | null> {
    const key = `${collection}\0${recordId}`
    const asyncFrame = this.state.asyncPrefetchAls.getStore()
    if (asyncFrame?.banners && asyncFrame.banners.has(key)) return asyncFrame.banners.get(key) ?? null
    return this.metaStore.recordBannerAsync(collection, recordId)
  }

  async writeRecordBannerAsync(collection: string, recordId: string, banner: PageBanner | null): Promise<PageBanner | null> {
    const res = await this.metaStore.writeRecordBannerAsync(collection, recordId, banner)
    this.state.invalidatePrefetchKey(collection, recordId, 'banner')
    return res
  }

  async rememberBannerGalleryAsync(banner: PageBanner, title = '自定义'): Promise<void> {
    await this.metaStore.rememberBannerGalleryAsync(banner, title)
  }

  async listBannerGalleryAsync(): Promise<BannerGalleryItem[]> {
    return this.metaStore.listBannerGalleryAsync()
  }

  async forgetBannerGalleryAsync(id: string): Promise<boolean> {
    return this.metaStore.forgetBannerGalleryAsync(id)
  }

  deletedIdsAsync(collection: string): Promise<Set<string>> {
    return tagDeleted.deletedIdsAsync(this.state, collection)
  }

  isDeletedAsync(collection: string, recordId: string): Promise<boolean> {
    return tagDeleted.isDeletedAsync(this.state, collection, recordId)
  }

  markDeletedAsync(collection: string, recordId: string, at = Date.now()): Promise<void> {
    return tagDeleted.markDeletedAsync(this.state, collection, recordId, at)
  }

  restoreDeletedAsync(collection: string, recordId: string): Promise<void> {
    return tagDeleted.restoreDeletedAsync(this.state, collection, recordId)
  }

  listDeletedAsync() {
    return this.metaStore.listDeletedAsync()
  }

  async putAttachmentAsync(row: { name: string; etag: string; mime: string; bytes: number; kind?: string; storage?: string }) {
    await this.metaStore.putAttachmentAsync(row)
  }

  async linkContentRefAsync(collection: string, recordId: string, name: string, source = 'content') {
    await this.metaStore.linkContentRefAsync(collection, recordId, name, source)
  }

  async replaceContentRefsAsync(collection: string, recordId: string, content: Iterable<string>, banner: Iterable<string> = []) {
    await this.metaStore.replaceContentRefsAsync(collection, recordId, content, banner)
  }

  async replaceAssetRefsAsync(collection: string, recordId: string, names: Iterable<string>) {
    await this.metaStore.replaceAssetRefsAsync(collection, recordId, names)
  }

  async upsertBlockRefAsync(collection: string, recordId: string, blockId: string, name: string, source: string) {
    await this.metaStore.upsertBlockRefAsync(collection, recordId, blockId, name, source)
  }

  async replaceBlockRefsAsync(collection: string, recordId: string, blockId: string, refs: Array<{ name: string; source: string }>) {
    await this.metaStore.replaceBlockRefsAsync(collection, recordId, blockId, refs)
  }

  async dropBlockRefsAsync(collection: string, recordId: string, blockId?: string) {
    await this.metaStore.dropBlockRefsAsync(collection, recordId, blockId)
  }

  listedAttachmentNamesAsync(collection: string, recordId: string): Promise<string[]> {
    return this.metaStore.listedAttachmentNamesAsync(collection, recordId)
  }

  recordsReferencingAssetAsync(name: string) {
    return this.metaStore.recordsReferencingAssetAsync(name)
  }
}
