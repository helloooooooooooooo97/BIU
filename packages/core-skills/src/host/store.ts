import type { CollectionUpdateOptions } from '@biu/type-file-system'
import type { BlobStorePort, SqlDriverPort } from '@biu/host-runtime/ports'
import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { access, copyFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, posix, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { dataPath } from '@biu/host-storage/data-dir'
import { dataHome } from '@biu/host-runtime/data-paths'
import {
  deleteEditorContentAsync,
  readEditorDocRecordAsync,
  writeEditorContentAsync,
} from '@biu/host-storage/editor-content'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'

export type SkillRecord = {
  id: string
  name: string
  description: string
  enabled: boolean
  source: string
  notes: string
  tags: string[]
  emoji: string
  createdAt: number
  updatedAt: number
}

export type SkillImportFile = {
  path: string
  content?: string
  from?: string
}

export type SkillImportInput = {
  id?: string
  name?: string
  description?: string
  source?: string
  tags?: unknown
  emoji?: unknown
  enabled?: boolean
  draft?: boolean
  files: SkillImportFile[]
}

const ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/
const MAX_FILES = 500
const MAX_WALK_DEPTH = 16
const MAX_TOTAL_CHARS = 5_000_000
const SKIP_DIR = new Set(['node_modules', '.git', '__pycache__'])
export const LEGACY_MIGRATED = '.biu-migrated'

export function skillRoot(cwd = dataHome()) {
  return process.env.BIU_SKILL_ROOT || dataPath(cwd, 'skill')
}

export function sanitizeSkillWorkspaceId(id: string) {
  const safe = String(id ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '')
  if (!safe) throw new Error('云端模式缺少工作区上下文，拒绝访问技能仓库')
  return safe
}

export function workspaceSkillRoot(workspaceId: string, cwd = dataHome()) {
  return join(skillRoot(cwd), 'workspaces', sanitizeSkillWorkspaceId(workspaceId))
}

function skillsDir(cwd = dataHome()) {
  return process.env.BIU_SKILLS_DIR || dataPath(cwd, 'skills')
}

function slugify(value: string) {
  const slug = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug.replace(/^[^a-z]+/, '')
}

function trySkillId(raw: string) {
  const wanted = String(raw ?? '').trim()
  if (ID_PATTERN.test(wanted)) return wanted
  const slug = slugify(wanted)
  return ID_PATTERN.test(slug) ? slug : ''
}

function assertSkillId(id: string) {
  const wanted = trySkillId(id)
  if (!wanted) {
    throw new Error(`invalid skill id: ${id} (expected lowercase letters, digits and dashes, 2-64 chars)`)
  }
  return wanted
}

function assertSkillRelPath(path: string) {
  const rel = posix.normalize(String(path ?? '').replaceAll('\\', '/')).replace(/^\/+/, '')
  if (!rel || rel === '.' || rel.startsWith('../') || rel.includes('/../') || rel.endsWith('/..')) {
    throw new Error(`invalid skill file path: ${path}`)
  }
  return rel
}

function isInside(root: string, file: string) {
  const base = root.endsWith(sep) ? root : root + sep
  return file === root || file.startsWith(base)
}

/** 只许从工作区或 /tmp（含 os.tmpdir）拷文件，避免 agent 把任意系统文件读进技能目录。 */
export function assertSkillSourcePath(raw: string, cwd = process.cwd()) {
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    throw new Error('云端模式不允许通过宿主机路径导入技能文件，请直接传 content')
  }
  const wanted = String(raw ?? '').trim()
  if (!wanted) throw new Error('from path is empty')
  const file = isAbsolute(wanted) ? resolve(wanted) : resolve(cwd, wanted)
  let isFile = false
  try {
    isFile = statSync(file).isFile()
  } catch {
    isFile = false
  }
  if (!isFile) throw new Error(`cannot read from: ${raw}`)
  const real = realpathSync(file)
  const roots = [resolve(cwd), resolve('/tmp'), tmpdir()]
  const allowed = roots.flatMap((root) => {
    try {
      return [realpathSync(root)]
    } catch {
      return [resolve(root)]
    }
  })
  if (!allowed.some((root) => isInside(root, real))) {
    throw new Error('from path must be inside the workspace or /tmp')
  }
  return real
}

export async function assertSkillSourcePathAsync(raw: string, cwd = process.cwd()): Promise<string> {
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    throw new Error('云端模式不允许通过宿主机路径导入技能文件，请直接传 content')
  }
  const wanted = String(raw ?? '').trim()
  if (!wanted) throw new Error('from path is empty')
  const file = isAbsolute(wanted) ? resolve(wanted) : resolve(cwd, wanted)
  let isFile = false
  try {
    isFile = (await stat(file)).isFile()
  } catch {
    isFile = false
  }
  if (!isFile) throw new Error(`cannot read from: ${raw}`)
  const real = await realpath(file)
  const roots = [resolve(cwd), resolve('/tmp'), tmpdir()]
  const allowed = await Promise.all(
    roots.map(async (root) => {
      try {
        return await realpath(root)
      } catch {
        return resolve(root)
      }
    }),
  )
  if (!allowed.some((root) => isInside(root, real))) {
    throw new Error('from path must be inside the workspace or /tmp')
  }
  return real
}

function unquote(value: string) {
  const text = value.trim()
  if (text.length > 1 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1)
  }
  return text
}

export function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { meta: {}, body: normalized.trim() }
  const end = normalized.indexOf('\n---', 3)
  if (end < 0) return { meta: {}, body: normalized.trim() }
  const meta: Record<string, string> = {}
  for (const line of normalized.slice(4, end).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const cut = trimmed.indexOf(':')
    if (cut < 0) continue
    meta[trimmed.slice(0, cut).trim().toLowerCase()] = unquote(trimmed.slice(cut + 1))
  }
  return { meta, body: normalized.slice(end + 4).replace(/^[^\n]*\n?/, '').trim() }
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))]
  }
  const text = String(value ?? '').trim()
  if (!text) return []
  if (text.startsWith('[')) {
    try {
      return asStringList(JSON.parse(text) as unknown)
    } catch {
      /* fall through */
    }
  }
  return [...new Set(text.split(',').map((item) => item.trim()).filter(Boolean))]
}

function skillFile(root: string, id: string) {
  return join(root, `${assertSkillId(id)}.md`)
}

function dumpSkill(record: SkillRecord) {
  const enabled = record.enabled ? 'true' : 'false'
  return [
    '---',
    `name: ${JSON.stringify(record.name)}`,
    `description: ${JSON.stringify(record.description)}`,
    `source: ${JSON.stringify(record.source)}`,
    `tags: ${JSON.stringify(record.tags)}`,
    `emoji: ${JSON.stringify(record.emoji)}`,
    `enabled: ${enabled}`,
    `createdAt: ${record.createdAt}`,
    `updatedAt: ${record.updatedAt}`,
    '---',
    '',
    record.notes.trim(),
    '',
  ].join('\n')
}

function loadSkill(id: string, text: string): SkillRecord {
  const parsed = parseFrontmatter(text)
  const createdAt = Number(parsed.meta.createdat) || Date.now()
  const enabledRaw = parsed.meta.enabled
  return {
    id,
    name: parsed.meta.name?.trim() || id,
    description: parsed.meta.description?.trim() || '',
    source: parsed.meta.source?.trim() || '',
    tags: asStringList(parsed.meta.tags),
    emoji: parsed.meta.emoji?.trim() || '',
    enabled: enabledRaw ? enabledRaw !== 'false' : Boolean(parsed.meta.description?.trim()),
    notes: parsed.body,
    createdAt,
    updatedAt: Number(parsed.meta.updatedat) || createdAt,
  }
}

function normalizeImportPath(path: string) {
  return posix.normalize(String(path ?? '').replaceAll('\\', '/')).replace(/^\.\/+/, '')
}

function stripSharedRoot(paths: string[]) {
  const firsts = new Set(paths.map((path) => path.split('/').filter(Boolean)[0] ?? ''))
  firsts.delete('')
  if (firsts.size !== 1) return paths
  const wrapped = paths.some((path) => /^[^/]+\/skill\.md$/i.test(path))
  if (!wrapped) return paths
  return paths.map((path) => path.split('/').slice(1).join('/') || path)
}

function walkFiles(dir: string, prefix = '', depth = 0, out: string[] = []): string[] {
  if (depth > MAX_WALK_DEPTH || out.length >= MAX_FILES) return out
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) break
    if (SKIP_DIR.has(entry.name) || entry.name === LEGACY_MIGRATED) continue
    const rel = prefix ? posix.join(prefix, entry.name) : entry.name
    if (entry.isDirectory()) {
      walkFiles(join(dir, entry.name), rel, depth + 1, out)
      continue
    }
    out.push(rel)
  }
  return depth === 0 ? out.sort() : out
}

async function walkFilesAsync(dir: string, prefix = '', depth = 0, out: string[] = []): Promise<string[]> {
  if (depth > MAX_WALK_DEPTH || out.length >= MAX_FILES) return out
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) break
    if (SKIP_DIR.has(entry.name) || entry.name === LEGACY_MIGRATED) continue
    const rel = prefix ? posix.join(prefix, entry.name) : entry.name
    if (entry.isDirectory()) {
      await walkFilesAsync(join(dir, entry.name), rel, depth + 1, out)
      continue
    }
    out.push(rel)
  }
  return depth === 0 ? out.sort() : out
}

function finalizeSkillImport(normalized: Array<{ path: string; content: string; from?: string }>, total: number) {
  if (total > MAX_TOTAL_CHARS) throw new Error('skill import is too large')
  const entry =
    normalized.find((file) => /(^|\/)skill\.md$/i.test(file.path)) ??
    normalized.find((file) => file.path.toLowerCase().endsWith('.md')) ??
    normalized[0]!
  const parsed = parseFrontmatter(entry.content)
  return {
    parsed,
    notes: parsed.body,
    files: normalized.filter((file) => file.path !== entry.path),
  }
}

function prepareSkillImportFiles(files: SkillImportFile[]) {
  if (!Array.isArray(files) || !files.length) throw new Error('skill import requires files')
  if (files.length > MAX_FILES) throw new Error(`skill import has too many files (max ${MAX_FILES})`)
  const raw = files.map((file) => {
    const from = String(file.from ?? '').trim()
    const content = file.content == null ? undefined : String(file.content)
    if (!from && content == null) throw new Error(`skill import file needs content or from: ${file.path}`)
    return { path: normalizeImportPath(file.path), content, from: from || undefined }
  })
  const stripped = stripSharedRoot(raw.map((file) => file.path))
  return { raw, stripped }
}

export function packSkillImport(files: SkillImportFile[]) {
  const { raw, stripped } = prepareSkillImportFiles(files)
  let total = 0
  const normalized = raw.map((file, index) => {
    const path = assertSkillRelPath(stripped[index] || posix.basename(file.path))
    const from = file.from ? assertSkillSourcePath(file.from) : undefined
    const size = from ? statSync(from).size : String(file.content ?? '').length
    total += path.length + size
    const content = from && file.content == null ? readFileSync(from, 'utf8') : String(file.content ?? '')
    return { path, content, from }
  })
  return finalizeSkillImport(normalized, total)
}

export async function packSkillImportAsync(files: SkillImportFile[]) {
  const { raw, stripped } = prepareSkillImportFiles(files)
  let total = 0
  const normalized: Array<{ path: string; content: string; from?: string }> = []
  for (let index = 0; index < raw.length; index++) {
    const file = raw[index]!
    const path = assertSkillRelPath(stripped[index] || posix.basename(file.path))
    const from = file.from ? await assertSkillSourcePathAsync(file.from) : undefined
    const size = from ? (await stat(from)).size : String(file.content ?? '').length
    total += path.length + size
    const content = from && file.content == null ? await readFile(from, 'utf8') : String(file.content ?? '')
    normalized.push({ path, content, from })
  }
  return finalizeSkillImport(normalized, total)
}

export type SkillsStoreOptions = {
  isIdTaken?: (id: string) => boolean | Promise<boolean>
  isIdTakenAsync?: (id: string) => Promise<boolean>
  canReuseDraft?: (id: string) => boolean | Promise<boolean>
  canReuseDraftAsync?: (id: string) => Promise<boolean>
  /** Async SQL driver for editor_content persistence (zero sync SQLite handle calls). */
  sql?: SqlDriverPort | (() => SqlDriverPort | undefined)
  /** Distributed/object BlobStorePort used in cloud mode (zero local disk writes). */
  blob?: BlobStorePort | (() => BlobStorePort | undefined)
  /** Explicit override to force or disable blob-backed storage. */
  useBlob?: boolean
}

export function writeFileAtomicSync(path: string, content: string) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, path)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw error
  }
}

export async function writeFileAtomicAsync(path: string, content: string) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, content, 'utf8')
    await rename(tmp, path)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

function sortSkillRecords(records: SkillRecord[]): SkillRecord[] {
  return records.sort((a, b) => a.name.localeCompare(b.name, 'zh') || a.id.localeCompare(b.id))
}

export class SkillsStore {
  private listed: SkillRecord[] | null = null
  private listPending: Promise<SkillRecord[]> | null = null
  private mutationSeq = 0
  private rootEnsured = false

  constructor(
    private root = skillRoot(),
    private workspaceId?: string,
    private options?: SkillsStoreOptions,
  ) {}

  private resolveSqlDriver(): SqlDriverPort | null {
    const raw = typeof this.options?.sql === 'function' ? this.options.sql() : this.options?.sql
    if (!raw) return null
    return this.workspaceId ? raw.forWorkspace(this.workspaceId) : raw
  }

  private resolveBlobStore(): BlobStorePort | null {
    const raw = typeof this.options?.blob === 'function' ? this.options.blob() : this.options?.blob
    if (!raw) return null
    if (this.options?.useBlob !== undefined) return this.options.useBlob ? raw : null
    if (getRuntimeCapabilities().isCloudMode || raw.isDistributed === true) return raw
    return null
  }

  private isCloudOrDistributed(): boolean {
    if (this.options?.useBlob === false) return false
    if (getRuntimeCapabilities().isCloudMode) return true
    const raw = typeof this.options?.blob === 'function' ? this.options.blob() : this.options?.blob
    return raw?.isDistributed === true
  }

  private assertLocalFsAllowed(op: string): void {
    if (this.isCloudOrDistributed()) {
      throw new Error(
        `Local filesystem skill storage is forbidden in cloud/distributed mode (${op}); use async methods with BlobStorePort`,
      )
    }
  }

  isBlobBacked(): boolean {
    return this.resolveBlobStore() !== null
  }

  private blobWorkspacePrefix(): string {
    const ws = this.workspaceId ? sanitizeSkillWorkspaceId(this.workspaceId) : 'default'
    return `skills/${ws}/`
  }

  private blobSkillKey(id: string): string {
    return `${this.blobWorkspacePrefix()}${assertSkillId(id)}.md`
  }

  private blobSkillFilesPrefix(id: string): string {
    return `${this.blobWorkspacePrefix()}${assertSkillId(id)}/`
  }

  private blobSkillFileKey(id: string, rel: string): string {
    return `${this.blobSkillFilesPrefix(id)}${assertSkillRelPath(rel)}`
  }

  private isExternallyTaken(id: string): boolean {
    const res = this.options?.isIdTaken?.(id)
    return typeof res === 'boolean' ? res : false
  }

  private async isExternallyTakenAsync(id: string): Promise<boolean> {
    if (this.options?.isIdTakenAsync) return Boolean(await this.options.isIdTakenAsync(id))
    if (this.options?.isIdTaken) return Boolean(await this.options.isIdTaken(id))
    return false
  }

  private canReuseBlankDraft(id: string): boolean {
    if (this.isExternallyTaken(id)) return false
    if (this.options?.canReuseDraft) {
      const res = this.options.canReuseDraft(id)
      return typeof res === 'boolean' ? res : false
    }
    return true
  }

  private async canReuseBlankDraftAsync(id: string): Promise<boolean> {
    if (await this.isExternallyTakenAsync(id)) return false
    if (this.options?.canReuseDraftAsync) return Boolean(await this.options.canReuseDraftAsync(id))
    if (this.options?.canReuseDraft) return Boolean(await this.options.canReuseDraft(id))
    return true
  }

  private editorCollectionPath() {
    return '/skills'
  }

  private legacyWorkspaceEditorCollectionPath() {
    return this.workspaceId ? `/skills/${this.workspaceId}` : null
  }

  private ensureRoot() {
    this.assertLocalFsAllowed('ensureRoot')
    if (!this.rootEnsured) {
      mkdirSync(this.root, { recursive: true })
      this.rootEnsured = true
    }
    return this.root
  }

  private async ensureRootAsync() {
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

  listFiles(id: string) {
    this.assertLocalFsAllowed('listFiles')
    this.require(id)
    return walkFiles(this.filesDir(id))
  }

  async listFilesAsync(id: string) {
    await this.requireAsync(id)
    const blob = this.resolveBlobStore()
    if (blob) {
      const prefix = this.blobSkillFilesPrefix(id)
      const keys = await blob.list(prefix)
      const out: string[] = []
      for (const rawKey of keys) {
        const key = String(rawKey ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
        if (!key.startsWith(prefix)) continue
        const rel = key.slice(prefix.length)
        if (!rel || rel.endsWith('/') || rel === LEGACY_MIGRATED) continue
        if (rel.split('/').some((seg) => SKIP_DIR.has(seg))) continue
        out.push(rel)
        if (out.length >= MAX_FILES) break
      }
      return out.sort()
    }
    if (this.isCloudOrDistributed()) return []
    return walkFilesAsync(await this.filesDirAsync(id))
  }

  readFile(id: string, rel: string) {
    this.assertLocalFsAllowed('readFile')
    this.require(id)
    const safe = assertSkillRelPath(rel)
    const dir = this.filesDir(id)
    const full = join(dir, ...safe.split('/'))
    try {
      const realRoot = realpathSync(dir)
      const realFull = realpathSync(full)
      if (!isInside(realRoot, realFull)) throw new Error('outside skill directory')
      if (!statSync(realFull).isFile()) throw new Error('not a file')
      return { path: safe, text: readFileSync(realFull, 'utf8') }
    } catch {
      throw new Error(`unknown skill file: ${id}/${safe}`)
    }
  }

  async readFileBytesAsync(id: string, rel: string): Promise<{ path: string; bytes: Buffer }> {
    await this.requireAsync(id)
    const safe = assertSkillRelPath(rel)
    const blob = this.resolveBlobStore()
    if (blob) {
      const bytes = await blob.get(this.blobSkillFileKey(id, safe))
      if (!bytes) throw new Error(`unknown skill file: ${id}/${safe}`)
      return { path: safe, bytes }
    }
    if (this.isCloudOrDistributed()) {
      throw new Error(`unknown skill file: ${id}/${safe}`)
    }
    const dir = await this.filesDirAsync(id)
    const full = join(dir, ...safe.split('/'))
    try {
      const [realRoot, realFull] = await Promise.all([realpath(dir), realpath(full)])
      if (!isInside(realRoot, realFull)) throw new Error(`unknown skill file: ${id}/${safe}`)
      const st = await stat(realFull)
      if (!st.isFile()) throw new Error(`unknown skill file: ${id}/${safe}`)
      return { path: safe, bytes: await readFile(realFull) }
    } catch {
      throw new Error(`unknown skill file: ${id}/${safe}`)
    }
  }

  async readFileAsync(id: string, rel: string) {
    const { path, bytes } = await this.readFileBytesAsync(id, rel)
    return { path, text: bytes.toString('utf8') }
  }

  private async writeFileUnlockedAsync(id: string, rel: string, input: string | { content?: string; from?: string }) {
    const safe = assertSkillRelPath(rel)
    const from = typeof input === 'object' ? String(input.from ?? '').trim() : ''
    const blob = this.resolveBlobStore()
    if (blob) {
      if (from) {
        const sourcePath = await assertSkillSourcePathAsync(from)
        const data = await readFile(sourcePath)
        await blob.put(this.blobSkillFileKey(id, safe), data)
        return { path: safe, from }
      }
      const content = typeof input === 'string' ? input : String(input.content ?? '')
      await blob.put(this.blobSkillFileKey(id, safe), Buffer.from(content, 'utf8'))
      return { path: safe }
    }
    const dest = join(await this.filesDirAsync(id), ...safe.split('/'))
    await mkdir(join(dest, '..'), { recursive: true })
    if (from) {
      await copyFile(await assertSkillSourcePathAsync(from), dest)
      return { path: safe, from }
    }
    const content = typeof input === 'string' ? input : String(input.content ?? '')
    await writeFile(dest, content)
    return { path: safe }
  }

  async writeFileAsync(id: string, rel: string, input: string | { content?: string; from?: string }) {
    await this.requireAsync(id)
    return this.writeFileUnlockedAsync(id, rel, input)
  }

  private async deleteBlobFilesAsync(blob: BlobStorePort, id: string): Promise<number> {
    const prefix = this.blobSkillFilesPrefix(id)
    const keys = await blob.list(prefix)
    let deleted = 0
    for (const key of keys) {
      if (await blob.delete(key)) deleted += 1
    }
    return deleted
  }

  private async stageFilesAsync(id: string, files: SkillImportFile[]) {
    const blob = this.resolveBlobStore()
    if (blob) {
      await this.deleteBlobFilesAsync(blob, id)
      try {
        for (const file of files) await this.writeFileUnlockedAsync(id, file.path, file)
      } catch (error) {
        await this.deleteBlobFilesAsync(blob, id).catch(() => undefined)
        throw error
      }
      return
    }
    const dir = await this.filesDirAsync(id)
    await rm(dir, { recursive: true, force: true })
    try {
      for (const file of files) await this.writeFileUnlockedAsync(id, file.path, file)
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  async replaceFilesAsync(id: string, files: SkillImportFile[]) {
    const blob = this.resolveBlobStore()
    if (blob) {
      await this.requireAsync(id)
      await this.deleteBlobFilesAsync(blob, id)
      for (const file of files) await this.writeFileUnlockedAsync(id, file.path, file)
      return this.listFilesAsync(id)
    }
    const dir = await this.filesDirAsync(id)
    await rm(dir, { recursive: true, force: true })
    for (const file of files) await this.writeFileAsync(id, file.path, file)
    return this.listFilesAsync(id)
  }

  private writeFileUnlockedSync(id: string, rel: string, input: string | { content?: string; from?: string }) {
    this.assertLocalFsAllowed('writeFile')
    const safe = assertSkillRelPath(rel)
    const dest = join(this.filesDir(id), ...safe.split('/'))
    mkdirSync(join(dest, '..'), { recursive: true })
    const from = typeof input === 'object' ? String(input.from ?? '').trim() : ''
    if (from) {
      copyFileSync(assertSkillSourcePath(from), dest)
      return { path: safe, from }
    }
    const content = typeof input === 'string' ? input : String(input.content ?? '')
    writeFileSync(dest, content)
    return { path: safe }
  }

  private stageFilesSync(id: string, files: SkillImportFile[]) {
    this.assertLocalFsAllowed('stageFiles')
    const dir = this.filesDir(id)
    rmSync(dir, { recursive: true, force: true })
    try {
      for (const file of files) this.writeFileUnlockedSync(id, file.path, file)
    } catch (error) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
      throw error
    }
  }

  writeFile(id: string, rel: string, input: string | { content?: string; from?: string }) {
    this.assertLocalFsAllowed('writeFile')
    this.require(id)
    return this.writeFileUnlockedSync(id, rel, input)
  }

  replaceFiles(id: string, files: SkillImportFile[]) {
    this.assertLocalFsAllowed('replaceFiles')
    const dir = this.filesDir(id)
    rmSync(dir, { recursive: true, force: true })
    for (const file of files) this.writeFile(id, file.path, file)
    return this.listFiles(id)
  }

  private require(id: string) {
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

  private async requireAsync(id: string) {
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

  private upsertListedCache(record: SkillRecord) {
    this.mutationSeq += 1
    if (!this.listed) return
    const next = this.listed.filter((item) => item.id !== record.id)
    next.push(record)
    this.listed = sortSkillRecords(next)
  }

  private removeFromListedCache(id: string) {
    this.mutationSeq += 1
    if (!this.listed) return
    const safeId = assertSkillId(id)
    this.listed = this.listed.filter((item) => item.id !== safeId)
  }

  private readFileRecord(id: string): SkillRecord | null {
    if (this.isCloudOrDistributed()) return null
    try {
      return loadSkill(id, readFileSync(skillFile(this.root, id), 'utf8'))
    } catch {
      return null
    }
  }

  private async readFileRecordAsync(id: string): Promise<SkillRecord | null> {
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

  private async hydrateEditorContentAsync(loaded: SkillRecord): Promise<SkillRecord> {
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

  private normalizePutRecord(record: SkillRecord): SkillRecord {
    return {
      ...record,
      id: assertSkillId(record.id),
      name: record.name.trim() || record.id,
      description: record.description.trim(),
      source: String(record.source ?? '').trim(),
      tags: asStringList(record.tags),
      emoji: String(record.emoji ?? '').trim(),
      notes: String(record.notes ?? ''),
      updatedAt: Date.now(),
      createdAt: record.createdAt || Date.now(),
    }
  }

  private async persistEditorContentAsync(next: SkillRecord, options?: CollectionUpdateOptions): Promise<void> {
    if (options?.persistContent === false) return
    const sql = this.resolveSqlDriver()
    if (!sql) return
    try {
      await writeEditorContentAsync(sql, this.editorCollectionPath(), next.id, next.notes)
    } catch (error) {
      console.warn('[skills] failed to persist editor content to sqlDriver', next.id, error)
    }
  }

  list(): SkillRecord[] {
    if (this.listed) return this.listed
    if (this.isCloudOrDistributed()) return []
    let names: string[]
    try {
      names = readdirSync(this.root)
    } catch {
      this.listed = []
      return this.listed
    }
    this.listed = sortSkillRecords(
      names
        .filter((name) => name.endsWith('.md'))
        .map((name) => this.readFileRecord(name.slice(0, -3)))
        .filter((item): item is SkillRecord => Boolean(item)),
    )
    return this.listed
  }

  get(id: string) {
    if (this.isCloudOrDistributed()) return null
    const loaded = this.readFileRecord(id)
    if (!loaded) return null
    return loaded
  }

  async listAsync(): Promise<SkillRecord[]> {
    const blob = this.resolveBlobStore()
    if (blob) {
      const prefix = this.blobWorkspacePrefix()
      const keys = await blob.list(prefix)
      const ids: string[] = []
      for (const rawKey of keys) {
        const key = String(rawKey ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
        if (!key.startsWith(prefix)) continue
        const rel = key.slice(prefix.length)
        if (!rel || rel.includes('/') || !rel.endsWith('.md')) continue
        ids.push(rel.slice(0, -3))
      }
      const records = await Promise.all(ids.map((id) => this.readFileRecordAsync(id)))
      const sorted = sortSkillRecords(records.filter((item): item is SkillRecord => Boolean(item)))
      this.listed = sorted
      return sorted
    }
    if (this.isCloudOrDistributed()) return []
    if (this.listed) return this.listed
    if (this.listPending) return this.listPending
    const startSeq = this.mutationSeq
    const task = (async () => {
      let names: string[]
      try {
        names = await readdir(this.root)
      } catch {
        if (this.mutationSeq === startSeq) this.listed = []
        return []
      }
      const records = await Promise.all(
        names.filter((name) => name.endsWith('.md')).map((name) => this.readFileRecordAsync(name.slice(0, -3))),
      )
      const sorted = sortSkillRecords(records.filter((item): item is SkillRecord => Boolean(item)))
      if (this.mutationSeq === startSeq) this.listed = sorted
      return sorted
    })().finally(() => {
      if (this.listPending === task) this.listPending = null
    })
    this.listPending = task
    return task
  }

  async getAsync(id: string): Promise<SkillRecord | null> {
    const loaded = await this.readFileRecordAsync(id)
    if (!loaded) return null
    return this.hydrateEditorContentAsync(loaded)
  }

  put(record: SkillRecord, options?: CollectionUpdateOptions) {
    this.assertLocalFsAllowed('put')
    const next = this.normalizePutRecord(record)
    writeFileAtomicSync(skillFile(this.ensureRoot(), next.id), dumpSkill(next))
    void this.persistEditorContentAsync(next, options).catch(() => undefined)
    this.upsertListedCache(next)
    return next
  }

  async putAsync(record: SkillRecord, options?: CollectionUpdateOptions) {
    const next = this.normalizePutRecord(record)
    const blob = this.resolveBlobStore()
    if (blob) {
      await blob.put(this.blobSkillKey(next.id), dumpSkill(next), {
        contentType: 'text/markdown; charset=utf-8',
      })
    } else {
      this.assertLocalFsAllowed('putAsync')
      await writeFileAtomicAsync(skillFile(await this.ensureRootAsync(), next.id), dumpSkill(next))
    }
    await this.persistEditorContentAsync(next, options)
    this.upsertListedCache(next)
    return next
  }

  private allocateIdFromList(base: string, items: SkillRecord[]) {
    const existingIds = new Set(items.map((item) => item.id))
    const taken = (id: string) => existingIds.has(id) || this.isExternallyTaken(id)
    const root = trySkillId(base) || 'new-skill'
    if (this.workspaceId) {
      // 云端多工作区下，resource_policies / record_meta 以 (collection, record_id) 唯一定位；
      // 默认草稿（new-skill）或已被其他空间占用的 slug 必须带随机后缀，避免跨空间撞 ID 报 409。
      if (root !== 'new-skill' && !taken(root)) return root
      const prefix = root.slice(0, 55).replace(/-+$/g, '') || 'skill'
      for (let attempt = 0; attempt < 64; attempt++) {
        const id = `${prefix}-${randomBytes(4).toString('hex')}`
        if (ID_PATTERN.test(id) && !taken(id)) return id
      }
      throw new Error('could not allocate skill id')
    }
    if (!taken(root)) return root
    for (let n = 2; n < 1000; n++) {
      const id = `${root}-${n}`.slice(0, 64)
      if (ID_PATTERN.test(id) && !taken(id)) return id
    }
    throw new Error('could not allocate skill id')
  }

  private async allocateIdFromListAsync(base: string, items: SkillRecord[]): Promise<string> {
    const existingIds = new Set(items.map((item) => item.id))
    const taken = async (id: string) => existingIds.has(id) || (await this.isExternallyTakenAsync(id))
    const root = trySkillId(base) || 'new-skill'
    if (this.workspaceId) {
      if (root !== 'new-skill' && !(await taken(root))) return root
      const prefix = root.slice(0, 55).replace(/-+$/g, '') || 'skill'
      for (let attempt = 0; attempt < 64; attempt++) {
        const id = `${prefix}-${randomBytes(4).toString('hex')}`
        if (ID_PATTERN.test(id) && !(await taken(id))) return id
      }
      throw new Error('could not allocate skill id')
    }
    if (!(await taken(root))) return root
    for (let n = 2; n < 1000; n++) {
      const id = `${root}-${n}`.slice(0, 64)
      if (ID_PATTERN.test(id) && !(await taken(id))) return id
    }
    throw new Error('could not allocate skill id')
  }

  private allocateId(base: string) {
    return this.allocateIdFromList(base, this.list())
  }

  private async allocateIdAsync(base: string) {
    return this.allocateIdFromListAsync(base, await this.listAsync())
  }

  private blankDraft() {
    return this.list().find((item) => {
      if (item.name !== '新技能' || item.description.trim() || item.notes.trim()) return false
      if (!this.canReuseBlankDraft(item.id)) return false
      return this.listFiles(item.id).length === 0
    })
  }

  private async blankDraftAsync() {
    for (const item of await this.listAsync()) {
      if (item.name !== '新技能' || item.description.trim() || item.notes.trim()) continue
      if (!(await this.canReuseBlankDraftAsync(item.id))) continue
      if ((await this.listFilesAsync(item.id)).length === 0) return item
    }
    return undefined
  }

  create(input: {
    id?: string
    name?: string
    description?: string
    source?: string
    enabled?: boolean
    notes?: string
    tags?: unknown
    emoji?: unknown
    draft?: boolean
    files?: SkillImportFile[]
  }) {
    const name = String(input.name ?? '').trim() || '新技能'
    const description = String(input.description ?? '').trim()
    const notes = String(input.notes ?? '')
    const requested = trySkillId(String(input.id ?? '').trim())
    const blank = !description && !notes.trim() && !input.files?.length && name === '新技能'
    if (!requested && blank) {
      const existing = this.blankDraft()
      if (existing) return existing
    }
    const id = requested
      ? this.isExternallyTaken(requested) && !this.get(requested)
        ? this.allocateId(requested)
        : requested
      : this.allocateId(slugify(name) || 'new-skill')
    if (this.get(id)) throw new Error(`skill already exists: ${id}`)
    const now = Date.now()
    // Stage accompanying skill files BEFORE atomically publishing `<id>.md` so concurrent readers
    // never observe a newly created skill with an incomplete file tree.
    if (input.files?.length) this.stageFilesSync(id, input.files)
    try {
      return this.put({
        id,
        name,
        description,
        source: String(input.source ?? '').trim(),
        tags: asStringList(input.tags),
        emoji: String(input.emoji ?? '').trim(),
        enabled: input.draft || !description ? false : input.enabled !== false,
        notes: notes,
        createdAt: now,
        updatedAt: now,
      })
    } catch (error) {
      if (input.files?.length) {
        try {
          rmSync(this.filesDir(id), { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
      throw error
    }
  }

  async createAsync(input: {
    id?: string
    name?: string
    description?: string
    source?: string
    enabled?: boolean
    notes?: string
    tags?: unknown
    emoji?: unknown
    draft?: boolean
    files?: SkillImportFile[]
  }) {
    const name = String(input.name ?? '').trim() || '新技能'
    const description = String(input.description ?? '').trim()
    const notes = String(input.notes ?? '')
    const requested = trySkillId(String(input.id ?? '').trim())
    const blank = !description && !notes.trim() && !input.files?.length && name === '新技能'
    if (!requested && blank) {
      const existing = await this.blankDraftAsync()
      if (existing) return existing
    }
    const id = requested
      ? (await this.isExternallyTakenAsync(requested)) && !(await this.getAsync(requested))
        ? await this.allocateIdAsync(requested)
        : requested
      : await this.allocateIdAsync(slugify(name) || 'new-skill')
    if (await this.getAsync(id)) throw new Error(`skill already exists: ${id}`)
    const now = Date.now()
    // Stage accompanying skill files BEFORE atomically publishing `<id>.md` so concurrent readers
    // never observe a newly created skill with an incomplete file tree.
    if (input.files?.length) await this.stageFilesAsync(id, input.files)
    const created = await this.putAsync({
      id,
      name,
      description,
      source: String(input.source ?? '').trim(),
      tags: asStringList(input.tags),
      emoji: String(input.emoji ?? '').trim(),
      enabled: input.draft || !description ? false : input.enabled !== false,
      notes: notes,
      createdAt: now,
      updatedAt: now,
    })
    return created
  }

  import(input: SkillImportInput) {
    const packed = packSkillImport(input.files ?? [])
    const description = String(input.description || packed.parsed.meta.description || '').trim()
    return this.create({
      id: trySkillId(String(input.id ?? '')) || trySkillId(packed.parsed.meta.name || '') || undefined,
      name: input.name || packed.parsed.meta.name,
      description,
      source: input.source || packed.parsed.meta.source,
      tags: input.tags,
      emoji: input.emoji,
      enabled: input.enabled,
      notes: packed.notes,
      files: packed.files,
      // frontmatter 里带了 description 就不算草稿，即使调用方没在记录字段里给。
      draft: input.draft ?? !description,
    })
  }

  async importAsync(input: SkillImportInput) {
    const packed = await packSkillImportAsync(input.files ?? [])
    const description = String(input.description || packed.parsed.meta.description || '').trim()
    return this.createAsync({
      id: trySkillId(String(input.id ?? '')) || trySkillId(packed.parsed.meta.name || '') || undefined,
      name: input.name || packed.parsed.meta.name,
      description,
      source: input.source || packed.parsed.meta.source,
      tags: input.tags,
      emoji: input.emoji,
      enabled: input.enabled,
      notes: packed.notes,
      files: packed.files,
      draft: input.draft ?? !description,
    })
  }

  private applyPatch(
    current: SkillRecord,
    patch: { name?: unknown; description?: unknown; source?: unknown; enabled?: unknown; notes?: unknown; tags?: unknown; emoji?: unknown },
  ): SkillRecord {
    return {
      ...current,
      ...(patch.name !== undefined ? { name: String(patch.name) } : {}),
      ...(patch.description !== undefined ? { description: String(patch.description) } : {}),
      ...(patch.source !== undefined ? { source: String(patch.source ?? '').trim() } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled !== false } : {}),
      ...(patch.notes !== undefined ? { notes: String(patch.notes ?? '') } : {}),
      ...(patch.tags !== undefined ? { tags: asStringList(patch.tags) } : {}),
      ...(patch.emoji !== undefined ? { emoji: String(patch.emoji ?? '').trim() } : {}),
    }
  }

  patch(id: string, patch: { name?: unknown; description?: unknown; source?: unknown; enabled?: unknown; notes?: unknown; tags?: unknown; emoji?: unknown }, options?: CollectionUpdateOptions) {
    const current = this.get(id)
    if (!current) throw new Error(`unknown skill: ${id}`)
    return this.put(this.applyPatch(current, patch), options)
  }

  async patchAsync(id: string, patch: { name?: unknown; description?: unknown; source?: unknown; enabled?: unknown; notes?: unknown; tags?: unknown; emoji?: unknown }, options?: CollectionUpdateOptions) {
    const current = await this.getAsync(id)
    if (!current) throw new Error(`unknown skill: ${id}`)
    return this.putAsync(this.applyPatch(current, patch), options)
  }

  private async deleteEditorContentRowAsync(safeId: string): Promise<void> {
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

  remove(id: string) {
    this.assertLocalFsAllowed('remove')
    const safeId = assertSkillId(id)
    const file = skillFile(this.root, safeId)
    const dir = join(this.root, safeId)
    let removed = false
    try {
      rmSync(file)
      removed = true
    } catch {
      /* absent */
    }
    try {
      rmSync(dir, { recursive: true })
      removed = true
    } catch {
      /* absent */
    }
    void this.deleteEditorContentRowAsync(safeId).catch(() => undefined)
    this.removeFromListedCache(safeId)
    return removed
  }

  async removeAsync(id: string) {
    const safeId = assertSkillId(id)
    const blob = this.resolveBlobStore()
    let removed = false
    if (blob) {
      if (await blob.delete(this.blobSkillKey(safeId))) removed = true
      if ((await this.deleteBlobFilesAsync(blob, safeId)) > 0) removed = true
    } else {
      this.assertLocalFsAllowed('removeAsync')
      const file = skillFile(this.root, safeId)
      const dir = join(this.root, safeId)
      try {
        await rm(file)
        removed = true
      } catch {
        /* absent */
      }
      try {
        await rm(dir, { recursive: true })
        removed = true
      } catch {
        /* absent */
      }
    }
    await this.deleteEditorContentRowAsync(safeId)
    this.removeFromListedCache(safeId)
    return removed
  }
}

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function walkImportFilesAsync(dir: string, prefix = ''): Promise<SkillImportFile[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: SkillImportFile[] = []
  for (const entry of entries) {
    if (SKIP_DIR.has(entry.name) || entry.name === LEGACY_MIGRATED) continue
    const full = join(dir, entry.name)
    const rel = posix.join(prefix, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await walkImportFilesAsync(full, rel)))
      continue
    }
    out.push({ path: rel, content: await readFile(full, 'utf8') })
  }
  return out
}

export type LegacySkillImport = {
  folder: string
  input: SkillImportInput | null
}

export async function legacySkillImportsAsync(cwd = process.cwd()): Promise<LegacySkillImport[]> {
  const root = skillsDir(cwd)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const out: LegacySkillImport[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const folder = join(root, entry.name)
    if (await pathExistsAsync(join(folder, LEGACY_MIGRATED))) continue
    const files = await walkImportFilesAsync(folder)
    if (!files.some((file) => /(^|\/)skill\.md$/i.test(file.path))) continue
    const packed = await packSkillImportAsync(files)
    const description = String(packed.parsed.meta.description || '').trim()
    const notes = packed.notes.trim()
    // 空占位（只有空白 SKILL.md）不要在每次启动时再灌进技能表。
    if (!description && !notes && packed.files.length === 0) {
      out.push({ folder, input: null })
      continue
    }
    out.push({
      folder,
      input: {
        id: trySkillId(entry.name) || trySkillId(packed.parsed.meta.name || '') || undefined,
        files,
        draft: false,
      },
    })
  }
  return out
}
