import type { CollectionUpdateOptions } from '@biu/type-file-system'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, posix, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { biuSqlitePath, dataHome, dataPath, openAndMigrateBiu, readEditorContent, writeEditorContent } from '@biu/host-plugin-loader/data-dir'
import { getRuntimePolicy } from '@biu/host-plugin-loader/runtime'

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
  if (getRuntimePolicy().isolateWorkspaceDirs) {
    throw new Error('云端模式不允许通过宿主机路径导入技能文件，请直接传 content')
  }
  const wanted = String(raw ?? '').trim()
  if (!wanted) throw new Error('from path is empty')
  const file = isAbsolute(wanted) ? resolve(wanted) : resolve(cwd, wanted)
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`cannot read from: ${raw}`)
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

function walkFiles(dir: string, prefix = ''): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    if (SKIP_DIR.has(name) || name === LEGACY_MIGRATED) continue
    const full = join(dir, name)
    const rel = prefix ? posix.join(prefix, name) : name
    if (statSync(full).isDirectory()) {
      out.push(...walkFiles(full, rel))
      continue
    }
    out.push(rel)
  }
  return out.sort()
}

export function packSkillImport(files: SkillImportFile[]) {
  if (!Array.isArray(files) || !files.length) throw new Error('skill import requires files')
  if (files.length > MAX_FILES) throw new Error(`skill import has too many files (max ${MAX_FILES})`)
  let total = 0
  const raw = files.map((file) => {
    const from = String(file.from ?? '').trim()
    const content = file.content == null ? undefined : String(file.content)
    if (!from && content == null) throw new Error(`skill import file needs content or from: ${file.path}`)
    return { path: normalizeImportPath(file.path), content, from: from || undefined }
  })
  const stripped = stripSharedRoot(raw.map((file) => file.path))
  const normalized = raw.map((file, index) => {
    const path = assertSkillRelPath(stripped[index] || posix.basename(file.path))
    const from = file.from ? assertSkillSourcePath(file.from) : undefined
    const size = from ? statSync(from).size : String(file.content ?? '').length
    total += path.length + size
    const content = from && file.content == null ? readFileSync(from, 'utf8') : String(file.content ?? '')
    return { path, content, from }
  })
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

export type SkillsStoreOptions = {
  isIdTaken?: (id: string) => boolean
  canReuseDraft?: (id: string) => boolean
}

export class SkillsStore {
  private listed: SkillRecord[] | null = null

  constructor(
    private root = skillRoot(),
    private workspaceId?: string,
    private options?: SkillsStoreOptions,
  ) {}

  private isExternallyTaken(id: string): boolean {
    return Boolean(this.options?.isIdTaken?.(id))
  }

  private canReuseBlankDraft(id: string): boolean {
    if (this.isExternallyTaken(id)) return false
    if (this.options?.canReuseDraft) return this.options.canReuseDraft(id)
    return true
  }

  private editorCollectionPath() {
    return this.workspaceId ? `/skills/${this.workspaceId}` : '/skills'
  }

  private ensureRoot() {
    mkdirSync(this.root, { recursive: true })
    return this.root
  }

  filesDir(id: string) {
    return join(this.ensureRoot(), assertSkillId(id))
  }

  listFiles(id: string) {
    this.require(id)
    return walkFiles(this.filesDir(id))
  }

  readFile(id: string, rel: string) {
    this.require(id)
    const safe = assertSkillRelPath(rel)
    const full = join(this.filesDir(id), ...safe.split('/'))
    if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`unknown skill file: ${id}/${safe}`)
    return { path: safe, text: readFileSync(full, 'utf8') }
  }

  async readFileAsync(id: string, rel: string) {
    this.require(id)
    const safe = assertSkillRelPath(rel)
    const full = join(this.filesDir(id), ...safe.split('/'))
    try {
      const st = await stat(full)
      if (!st.isFile()) throw new Error(`unknown skill file: ${id}/${safe}`)
      return { path: safe, text: await readFile(full, 'utf8') }
    } catch {
      throw new Error(`unknown skill file: ${id}/${safe}`)
    }
  }

  async writeFileAsync(id: string, rel: string, input: string | { content?: string; from?: string }) {
    this.require(id)
    const safe = assertSkillRelPath(rel)
    const dest = join(this.filesDir(id), ...safe.split('/'))
    await mkdir(join(dest, '..'), { recursive: true })
    const from = typeof input === 'object' ? String(input.from ?? '').trim() : ''
    if (from) {
      await copyFile(assertSkillSourcePath(from), dest)
      return { path: safe, from }
    }
    const content = typeof input === 'string' ? input : String(input.content ?? '')
    await writeFile(dest, content)
    return { path: safe }
  }

  async replaceFilesAsync(id: string, files: SkillImportFile[]) {
    const dir = this.filesDir(id)
    await rm(dir, { recursive: true, force: true })
    for (const file of files) await this.writeFileAsync(id, file.path, file)
    return this.listFiles(id)
  }

  writeFile(id: string, rel: string, input: string | { content?: string; from?: string }) {
    this.require(id)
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

  replaceFiles(id: string, files: SkillImportFile[]) {
    const dir = this.filesDir(id)
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    for (const file of files) this.writeFile(id, file.path, file)
    return this.listFiles(id)
  }

  private require(id: string) {
    const file = skillFile(this.root, id)
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`unknown skill: ${id}`)
  }

  private invalidateList() {
    this.listed = null
  }

  private readFileRecord(id: string): SkillRecord | null {
    try {
      const file = skillFile(this.root, id)
      if (!existsSync(file) || !statSync(file).isFile()) return null
      return loadSkill(id, readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  }

  list(): SkillRecord[] {
    if (this.listed) return this.listed
    if (!existsSync(this.root) || !statSync(this.root).isDirectory()) {
      this.listed = []
      return this.listed
    }
    this.listed = readdirSync(this.root)
      .filter((name) => name.endsWith('.md'))
      .map((name) => this.readFileRecord(name.slice(0, -3)))
      .filter((item): item is SkillRecord => Boolean(item))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh') || a.id.localeCompare(b.id))
    return this.listed
  }

  get(id: string) {
    const loaded = this.readFileRecord(id)
    if (!loaded) return null
    try {
      const db = openAndMigrateBiu(biuSqlitePath())
      try {
        const body = readEditorContent(db, this.editorCollectionPath(), loaded.id)
        if (body) loaded.notes = body
      } finally {
        db.close()
      }
    } catch (error) {
      console.warn('[skills] failed to read editor content from sqlite', loaded.id, error)
    }
    return loaded
  }

  put(record: SkillRecord, options?: CollectionUpdateOptions) {
    this.invalidateList()
    const next = {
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
    writeFileSync(skillFile(this.ensureRoot(), next.id), dumpSkill(next))
    if (options?.persistContent !== false) {
      try {
        const db = openAndMigrateBiu(biuSqlitePath())
        try {
          writeEditorContent(db, this.editorCollectionPath(), next.id, next.notes)
        } finally {
          db.close()
        }
      } catch (error) {
        console.warn('[skills] failed to persist editor content to sqlite', next.id, error)
      }
    }
    return next
  }

  private allocateId(base: string) {
    const existingIds = new Set(this.list().map((item) => item.id))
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

  private blankDraft() {
    return this.list().find((item) => {
      if (item.name !== '新技能' || item.description.trim() || item.notes.trim()) return false
      if (!this.canReuseBlankDraft(item.id)) return false
      return this.listFiles(item.id).length === 0
    })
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
    const created = this.put({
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
    if (input.files?.length) this.replaceFiles(id, input.files)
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
    const packed = packSkillImport(input.files ?? [])
    const description = String(input.description || packed.parsed.meta.description || '').trim()
    const created = this.create({
      id: trySkillId(String(input.id ?? '')) || trySkillId(packed.parsed.meta.name || '') || undefined,
      name: input.name || packed.parsed.meta.name,
      description,
      source: input.source || packed.parsed.meta.source,
      tags: input.tags,
      emoji: input.emoji,
      enabled: input.enabled,
      notes: packed.notes,
      draft: input.draft ?? !description,
    })
    if (packed.files.length) await this.replaceFilesAsync(created.id, packed.files)
    return created
  }

  patch(id: string, patch: { name?: unknown; description?: unknown; source?: unknown; enabled?: unknown; notes?: unknown; tags?: unknown; emoji?: unknown }, options?: CollectionUpdateOptions) {
    const current = this.get(id)
    if (!current) throw new Error(`unknown skill: ${id}`)
    return this.put({
      ...current,
      ...(patch.name !== undefined ? { name: String(patch.name) } : {}),
      ...(patch.description !== undefined ? { description: String(patch.description) } : {}),
      ...(patch.source !== undefined ? { source: String(patch.source ?? '').trim() } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled !== false } : {}),
      ...(patch.notes !== undefined ? { notes: String(patch.notes ?? '') } : {}),
      ...(patch.tags !== undefined ? { tags: asStringList(patch.tags) } : {}),
      ...(patch.emoji !== undefined ? { emoji: String(patch.emoji ?? '').trim() } : {}),
    }, options)
  }

  remove(id: string) {
    this.invalidateList()
    const file = skillFile(this.root, id)
    const dir = join(this.root, assertSkillId(id))
    let removed = false
    if (existsSync(file)) {
      rmSync(file)
      removed = true
    }
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
      removed = true
    }
    return removed
  }
}

function walkImportFiles(dir: string, prefix = ''): SkillImportFile[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
  const out: SkillImportFile[] = []
  for (const name of readdirSync(dir)) {
    if (SKIP_DIR.has(name) || name === LEGACY_MIGRATED) continue
    const full = join(dir, name)
    const rel = posix.join(prefix, name)
    if (statSync(full).isDirectory()) {
      out.push(...walkImportFiles(full, rel))
      continue
    }
    out.push({ path: rel, content: readFileSync(full, 'utf8') })
  }
  return out
}

export type LegacySkillImport = {
  folder: string
  input: SkillImportInput | null
}

export function legacySkillImports(cwd = process.cwd()): LegacySkillImport[] {
  const root = skillsDir(cwd)
  if (!existsSync(root) || !statSync(root).isDirectory()) return []
  const out: LegacySkillImport[] = []
  for (const name of readdirSync(root)) {
    const folder = join(root, name)
    if (!statSync(folder).isDirectory()) continue
    if (existsSync(join(folder, LEGACY_MIGRATED))) continue
    const files = walkImportFiles(folder)
    if (!files.some((file) => /(^|\/)skill\.md$/i.test(file.path))) continue
    const packed = packSkillImport(files)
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
        id: trySkillId(name) || trySkillId(packed.parsed.meta.name || '') || undefined,
        files,
        draft: false,
      },
    })
  }
  return out
}
