import type { CollectionUpdateOptions } from '@biu/type-file-system'
import type { BlobStorePort, SqlDriverPort } from '@biu/host-runtime/ports'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  deleteEditorContentAsync,
  readEditorDocRecordAsync,
  writeEditorContentAsync,
} from '@biu/host-storage/editor-content'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import {
  assertSkillId,
  assertSkillRelPath,
  loadSkill,
  sanitizeSkillWorkspaceId,
  skillFile,
  sortSkillRecords,
  type SkillRecord,
  type SkillsStoreOptions,
} from './types-and-format.ts'

/** Shared runtime storage state, cloud fail-closed guards, blob/SQL adapters, and record cache. */
export class SkillStorageContext {
  listed: SkillRecord[] | null = null
  listPending: Promise<SkillRecord[]> | null = null
  mutationSeq = 0
  private rootEnsured = false

  constructor(
    readonly root: string,
    readonly workspaceId?: string,
    readonly options?: SkillsStoreOptions,
  ) {}

  resolveSqlDriver(): SqlDriverPort | null {
    const raw = typeof this.options?.sql === 'function' ? this.options.sql() : this.options?.sql
    if (!raw) return null
    return this.workspaceId ? raw.forWorkspace(this.workspaceId) : raw
  }

  resolveBlobStore(): BlobStorePort | null {
    const raw = typeof this.options?.blob === 'function' ? this.options.blob() : this.options?.blob
    if (!raw) return null
    if (this.options?.useBlob !== undefined) return this.options.useBlob ? raw : null
    if (getRuntimeCapabilities().isCloudMode || raw.isDistributed === true) return raw
    return null
  }

  isCloudOrDistributed(): boolean {
    if (this.options?.useBlob === false) return false
    if (getRuntimeCapabilities().isCloudMode) return true
    const raw = typeof this.options?.blob === 'function' ? this.options.blob() : this.options?.blob
    return raw?.isDistributed === true
  }

  assertLocalFsAllowed(op: string): void {
    if (this.isCloudOrDistributed()) {
      throw new Error(
        `Local filesystem skill storage is forbidden in cloud/distributed mode (${op}); use async methods with BlobStorePort`,
      )
    }
  }

  isBlobBacked(): boolean {
    return this.resolveBlobStore() !== null
  }

  blobWorkspacePrefix(): string {
    const ws = this.workspaceId ? sanitizeSkillWorkspaceId(this.workspaceId) : 'default'
    return `skills/${ws}/`
  }

  blobSkillKey(id: string): string {
    return `${this.blobWorkspacePrefix()}${assertSkillId(id)}.md`
  }

  blobSkillFilesPrefix(id: string): string {
    return `${this.blobWorkspacePrefix()}${assertSkillId(id)}/`
  }

  blobSkillFileKey(id: string, rel: string): string {
    return `${this.blobSkillFilesPrefix(id)}${assertSkillRelPath(rel)}`
  }

  isExternallyTaken(id: string): boolean {
    const res = this.options?.isIdTaken?.(id)
    return typeof res === 'boolean' ? res : false
  }

  async isExternallyTakenAsync(id: string): Promise<boolean> {
    if (this.options?.isIdTakenAsync) return Boolean(await this.options.isIdTakenAsync(id))
    if (this.options?.isIdTaken) return Boolean(await this.options.isIdTaken(id))
    return false
  }

  canReuseBlankDraft(id: string): boolean {
    if (this.isExternallyTaken(id)) return false
    if (this.options?.canReuseDraft) {
      const res = this.options.canReuseDraft(id)
      return typeof res === 'boolean' ? res : false
    }
    return true
  }

  async canReuseBlankDraftAsync(id: string): Promise<boolean> {
    if (await this.isExternallyTakenAsync(id)) return false
    if (this.options?.canReuseDraftAsync) return Boolean(await this.options.canReuseDraftAsync(id))
    if (this.options?.canReuseDraft) return Boolean(await this.options.canReuseDraft(id))
    return true
  }

  editorCollectionPath() {
    return '/skills'
  }

  legacyWorkspaceEditorCollectionPath() {
    return this.workspaceId ? `/skills/${this.workspaceId}` : null
  }

  ensureRoot() {
    this.assertLocalFsAllowed('ensureRoot')
    if (!this.rootEnsured) {
      mkdirSync(this.root, { recursive: true })
      this.rootEnsured = true
    }
    return this.root
  }

  async ensureRootAsync() {
    this.assertLocalFsAllowed('ensureRootAsync')
    if (!this.rootEnsured) {
      await mkdir(this.root, { recursive: true })
      this.rootEnsured = true
    }
    return this.root
  }

  filesDir(id: string) {
    return join(this.ensureRoot(), assertSkillId(id))
  }

  async filesDirAsync(id: string) {
    return join(await this.ensureRootAsync(), assertSkillId(id))
  }

  require(id: string) {
    this.assertLocalFsAllowed('require')
    const safeId = assertSkillId(id)
    if (this.listed?.some((item) => item.id === safeId)) return
    const file = skillFile(this.root, safeId)
    let isFile = false
    try {
      isFile = statSync(file).isFile()
    } catch {
      isFile = false
    }
    if (!isFile) throw new Error(`unknown skill: ${id}`)
  }

  async requireAsync(id: string) {
    const safeId = assertSkillId(id)
    const blob = this.resolveBlobStore()
    if (blob) {
      const exists = (await blob.head(this.blobSkillKey(safeId))) ?? (await blob.get(this.blobSkillKey(safeId)))
      if (!exists) throw new Error(`unknown skill: ${id}`)
      return
    }
    if (this.isCloudOrDistributed()) {
      throw new Error(`unknown skill: ${id}`)
    }
    if (this.listed?.some((item) => item.id === safeId)) return
    const file = skillFile(this.root, safeId)
    let isFile = false
    try {
      isFile = (await stat(file)).isFile()
    } catch {
      isFile = false
    }
    if (!isFile) throw new Error(`unknown skill: ${id}`)
  }

  upsertListedCache(record: SkillRecord) {
    this.mutationSeq += 1
    if (!this.listed) return
    const next = this.listed.filter((item) => item.id !== record.id)
    next.push(record)
    this.listed = sortSkillRecords(next)
  }

  removeFromListedCache(id: string) {
    this.mutationSeq += 1
    if (!this.listed) return
    const safeId = assertSkillId(id)
    this.listed = this.listed.filter((item) => item.id !== safeId)
  }

  readFileRecord(id: string): SkillRecord | null {
    if (this.isCloudOrDistributed()) return null
    try {
      return loadSkill(id, readFileSync(skillFile(this.root, id), 'utf8'))
    } catch {
      return null
    }
  }

  async readFileRecordAsync(id: string): Promise<SkillRecord | null> {
    const blob = this.resolveBlobStore()
    if (blob) {
      try {
        const buf = await blob.get(this.blobSkillKey(id))
        if (!buf) return null
        return loadSkill(assertSkillId(id), buf.toString('utf8'))
      } catch {
        return null
      }
    }
    if (this.isCloudOrDistributed()) return null
    try {
      return loadSkill(id, await readFile(skillFile(this.root, id), 'utf8'))
    } catch {
      return null
    }
  }

  async hydrateEditorContentAsync(loaded: SkillRecord): Promise<SkillRecord> {
    const sql = this.resolveSqlDriver()
    if (!sql) return loaded
    try {
      const rec = await readEditorDocRecordAsync(sql, this.editorCollectionPath(), loaded.id)
      if (rec.version > 0 || rec.body) {
        loaded.notes = rec.body
      } else {
        const legacyPath = this.legacyWorkspaceEditorCollectionPath()
        if (legacyPath) {
          const legacy = await readEditorDocRecordAsync(sql, legacyPath, loaded.id)
          if (legacy.version > 0 || legacy.body) loaded.notes = legacy.body
        }
      }
    } catch (error) {
      console.warn('[skills] failed to read editor content from sqlDriver', loaded.id, error)
    }
    return loaded
  }

  async persistEditorContentAsync(next: SkillRecord, options?: CollectionUpdateOptions): Promise<void> {
    if (options?.persistContent === false) return
    const sql = this.resolveSqlDriver()
    if (!sql) return
    try {
      await writeEditorContentAsync(sql, this.editorCollectionPath(), next.id, next.notes)
    } catch (error) {
      console.warn('[skills] failed to persist editor content to sqlDriver', next.id, error)
    }
  }

  async deleteEditorContentRowAsync(safeId: string): Promise<void> {
    const sql = this.resolveSqlDriver()
    if (!sql) return
    try {
      await deleteEditorContentAsync(sql, this.editorCollectionPath(), safeId)
      const legacyPath = this.legacyWorkspaceEditorCollectionPath()
      if (legacyPath) await deleteEditorContentAsync(sql, legacyPath, safeId)
    } catch (error) {
      console.warn('[skills] failed to delete editor content from sqlDriver', safeId, error)
    }
  }
}
