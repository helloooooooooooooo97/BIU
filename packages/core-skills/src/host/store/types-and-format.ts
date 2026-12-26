import type { BlobStorePort, SqlDriverPort } from '@biu/host-runtime/ports'
import { getSkillsEnvConfig } from '@biu/host-runtime'
import { join, posix, sep } from 'node:path'
import { dataPath } from '@biu/host-storage/data-dir'
import { dataHome } from '@biu/host-runtime/data-paths'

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

export type SkillCreateInput = {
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
}

export type SkillPatchInput = {
  name?: unknown
  description?: unknown
  source?: unknown
  enabled?: unknown
  notes?: unknown
  tags?: unknown
  emoji?: unknown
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

export type LegacySkillImport = {
  folder: string
  input: SkillImportInput | null
}

export const ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/
export const MAX_FILES = 500
export const MAX_WALK_DEPTH = 16
export const MAX_TOTAL_CHARS = 5_000_000
export const SKIP_DIR = new Set(['node_modules', '.git', '__pycache__'])
export const LEGACY_MIGRATED = '.biu-migrated'
export const SEEDED_DEFAULTS_MARKER = '.biu-seeded-defaults.json'

export function skillRoot(cwd = dataHome()) {
  return getSkillsEnvConfig().skillRoot || dataPath(cwd, 'skill')
}

export function sanitizeSkillWorkspaceId(id: string) {
  const safe = String(id ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '')
  if (!safe) throw new Error('云端模式缺少工作区上下文，拒绝访问技能仓库')
  return safe
}

export function workspaceSkillRoot(workspaceId: string, cwd = dataHome()) {
  return join(skillRoot(cwd), 'workspaces', sanitizeSkillWorkspaceId(workspaceId))
}

export function skillsDir(cwd = dataHome()) {
  return getSkillsEnvConfig().skillsDir || dataPath(cwd, 'skills')
}

export function slugify(value: string) {
  const slug = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug.replace(/^[^a-z]+/, '')
}

export function trySkillId(raw: string) {
  const wanted = String(raw ?? '').trim()
  if (ID_PATTERN.test(wanted)) return wanted
  const slug = slugify(wanted)
  return ID_PATTERN.test(slug) ? slug : ''
}

export function assertSkillId(id: string) {
  const wanted = trySkillId(id)
  if (!wanted) {
    throw new Error(`invalid skill id: ${id} (expected lowercase letters, digits and dashes, 2-64 chars)`)
  }
  return wanted
}

export function assertSkillRelPath(path: string) {
  const rel = posix.normalize(String(path ?? '').replaceAll('\\', '/')).replace(/^\/+/, '')
  if (!rel || rel === '.' || rel.startsWith('../') || rel.includes('/../') || rel.endsWith('/..')) {
    throw new Error(`invalid skill file path: ${path}`)
  }
  return rel
}

export function isInside(root: string, file: string) {
  const base = root.endsWith(sep) ? root : root + sep
  return file === root || file.startsWith(base)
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

export function asStringList(value: unknown): string[] {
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

export function skillFile(root: string, id: string) {
  return join(root, `${assertSkillId(id)}.md`)
}

export function dumpSkill(record: SkillRecord) {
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

export function loadSkill(id: string, text: string): SkillRecord {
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

export function sortSkillRecords(records: SkillRecord[]): SkillRecord[] {
  return records.sort((a, b) => a.name.localeCompare(b.name, 'zh') || a.id.localeCompare(b.id))
}

export function normalizePutRecord(record: SkillRecord): SkillRecord {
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

export function applySkillPatch(current: SkillRecord, patch: SkillPatchInput): SkillRecord {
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
