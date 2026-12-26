import type { CollectionUpdateOptions } from '@biu/type-file-system'
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  deleteBlobFilesAsync,
  listSkillFilesAsync,
  stageFilesAsync,
} from './files-ops.ts'
import {
  packSkillImportAsync,
  writeFileAtomicAsync,
  writeFileAtomicSync,
} from './import-pack.ts'
import type { SkillStorageContext } from './storage-context.ts'
import {
  applySkillPatch,
  assertSkillId,
  asStringList,
  dumpSkill,
  ID_PATTERN,
  normalizePutRecord,
  skillFile,
  slugify,
  sortSkillRecords,
  trySkillId,
  type SkillCreateInput,
  type SkillImportInput,
  type SkillPatchInput,
  type SkillRecord,
} from './types-and-format.ts'

function parseSeededDefaults(rawText: string): Set<string> {
  try {
    const parsed = JSON.parse(rawText) as { seeded?: unknown }
    if (!Array.isArray(parsed?.seeded)) return new Set()
    return new Set(parsed.seeded.map((item) => String(item ?? '').trim()).filter(Boolean))
  } catch {
    return new Set()
  }
}

export function readSeededDefaultsSync(ctx: SkillStorageContext): Set<string> {
  if (ctx.isCloudOrDistributed()) return new Set()
  try {
    return parseSeededDefaults(readFileSync(ctx.seedMarkerFile(), 'utf8'))
  } catch {
    return new Set()
  }
}

export async function readSeededDefaultsAsync(ctx: SkillStorageContext): Promise<Set<string>> {
  const blob = ctx.resolveBlobStore()
  if (blob) {
    try {
      const raw = await blob.get(ctx.blobSeedMarkerKey())
      return raw ? parseSeededDefaults(raw.toString('utf8')) : new Set()
    } catch {
      return new Set()
    }
  }
  if (ctx.isCloudOrDistributed()) return new Set()
  try {
    return parseSeededDefaults(await readFile(ctx.seedMarkerFile(), 'utf8'))
  } catch {
    return new Set()
  }
}

export function writeSeededDefaultsSync(ctx: SkillStorageContext, seeded: Iterable<string>): void {
  ctx.assertLocalFsAllowed('writeSeededDefaultsSync')
  const payload = JSON.stringify({
    version: 1,
    seeded: [...new Set([...seeded].map((s) => String(s ?? '').trim()).filter(Boolean))].sort(),
    seededAt: Date.now(),
  })
  ctx.ensureRoot()
  writeFileAtomicSync(ctx.seedMarkerFile(), payload)
}

export async function writeSeededDefaultsAsync(ctx: SkillStorageContext, seeded: Iterable<string>): Promise<void> {
  const payload = JSON.stringify({
    version: 1,
    seeded: [...new Set([...seeded].map((s) => String(s ?? '').trim()).filter(Boolean))].sort(),
    seededAt: Date.now(),
  })
  const blob = ctx.resolveBlobStore()
  if (blob) {
    await blob.put(ctx.blobSeedMarkerKey(), payload, {
      contentType: 'application/json; charset=utf-8',
    })
    return
  }
  ctx.assertLocalFsAllowed('writeSeededDefaultsAsync')
  await ctx.ensureRootAsync()
  await writeFileAtomicAsync(ctx.seedMarkerFile(), payload)
}

export function listSkillsSync(
  ctx: SkillStorageContext,
  readRecord: (id: string) => SkillRecord | null = (id) => ctx.readFileRecord(id),
): SkillRecord[] {
  if (ctx.listed) return ctx.listed
  if (ctx.isCloudOrDistributed()) return []
  let names: string[]
  try {
    names = readdirSync(ctx.root)
  } catch {
    ctx.listed = []
    return ctx.listed
  }
  ctx.listed = sortSkillRecords(
    names
      .filter((name) => name.endsWith('.md'))
      .map((name) => readRecord(name.slice(0, -3)))
      .filter((item): item is SkillRecord => Boolean(item)),
  )
  return ctx.listed
}

export function getSkillSync(ctx: SkillStorageContext, id: string): SkillRecord | null {
  if (ctx.isCloudOrDistributed()) return null
  const loaded = ctx.readFileRecord(id)
  if (!loaded) return null
  return loaded
}

export async function listSkillsAsync(ctx: SkillStorageContext): Promise<SkillRecord[]> {
  const blob = ctx.resolveBlobStore()
  if (blob) {
    const prefix = ctx.blobWorkspacePrefix()
    const keys = await blob.list(prefix)
    const ids: string[] = []
    for (const rawKey of keys) {
      const key = String(rawKey ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
      if (!key.startsWith(prefix)) continue
      const rel = key.slice(prefix.length)
      if (!rel || rel.includes('/') || !rel.endsWith('.md')) continue
      ids.push(rel.slice(0, -3))
    }
    const records = await Promise.all(ids.map((id) => ctx.readFileRecordAsync(id)))
    const sorted = sortSkillRecords(records.filter((item): item is SkillRecord => Boolean(item)))
    ctx.listed = sorted
    return sorted
  }
  if (ctx.isCloudOrDistributed()) return []
  if (ctx.listed) return ctx.listed
  if (ctx.listPending) return ctx.listPending
  const startSeq = ctx.mutationSeq
  const task = (async () => {
    let names: string[]
    try {
      names = await readdir(ctx.root)
    } catch {
      if (ctx.mutationSeq === startSeq) ctx.listed = []
      return []
    }
    const records = await Promise.all(
      names.filter((name) => name.endsWith('.md')).map((name) => ctx.readFileRecordAsync(name.slice(0, -3))),
    )
    const sorted = sortSkillRecords(records.filter((item): item is SkillRecord => Boolean(item)))
    if (ctx.mutationSeq === startSeq) ctx.listed = sorted
    return sorted
  })().finally(() => {
    if (ctx.listPending === task) ctx.listPending = null
  })
  ctx.listPending = task
  return task
}

export async function getSkillAsync(ctx: SkillStorageContext, id: string): Promise<SkillRecord | null> {
  const loaded = await ctx.readFileRecordAsync(id)
  if (!loaded) return null
  return ctx.hydrateEditorContentAsync(loaded)
}

export function putSkillSync(
  ctx: SkillStorageContext,
  record: SkillRecord,
  options?: CollectionUpdateOptions,
): SkillRecord {
  ctx.assertLocalFsAllowed('put')
  const next = normalizePutRecord(record)
  writeFileAtomicSync(skillFile(ctx.ensureRoot(), next.id), dumpSkill(next))
  void ctx.persistEditorContentAsync(next, options).catch(() => undefined)
  ctx.upsertListedCache(next)
  return next
}

export async function putSkillAsync(
  ctx: SkillStorageContext,
  record: SkillRecord,
  options?: CollectionUpdateOptions,
): Promise<SkillRecord> {
  const next = normalizePutRecord(record)
  const blob = ctx.resolveBlobStore()
  if (blob) {
    await blob.put(ctx.blobSkillKey(next.id), dumpSkill(next), {
      contentType: 'text/markdown; charset=utf-8',
    })
  } else {
    ctx.assertLocalFsAllowed('putAsync')
    await writeFileAtomicAsync(skillFile(await ctx.ensureRootAsync(), next.id), dumpSkill(next))
  }
  await ctx.persistEditorContentAsync(next, options)
  ctx.upsertListedCache(next)
  return next
}

function allocateIdFromListSync(ctx: SkillStorageContext, base: string, items: SkillRecord[]): string {
  const existingIds = new Set(items.map((item) => item.id))
  const taken = (id: string) => existingIds.has(id) || ctx.isExternallyTaken(id)
  const root = trySkillId(base) || 'new-skill'
  if (ctx.workspaceId) {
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

async function allocateIdFromListAsync(ctx: SkillStorageContext, base: string, items: SkillRecord[]): Promise<string> {
  const existingIds = new Set(items.map((item) => item.id))
  const taken = async (id: string) => existingIds.has(id) || (await ctx.isExternallyTakenAsync(id))
  const root = trySkillId(base) || 'new-skill'
  if (ctx.workspaceId) {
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

function blankDraftSync(ctx: SkillStorageContext): SkillRecord | undefined {
  return listSkillsSync(ctx).find((item) => {
    if (item.name !== '新技能' || item.description.trim() || item.notes.trim()) return false
    return ctx.canReuseBlankDraft(item.id)
  })
}

async function blankDraftAsync(ctx: SkillStorageContext): Promise<SkillRecord | undefined> {
  for (const item of await listSkillsAsync(ctx)) {
    if (item.name !== '新技能' || item.description.trim() || item.notes.trim()) continue
    if (!(await ctx.canReuseBlankDraftAsync(item.id))) continue
    if ((await listSkillFilesAsync(ctx, item.id)).length === 0) return item
  }
  return undefined
}

export function createSkillSync(ctx: SkillStorageContext, input: SkillCreateInput): SkillRecord {
  ctx.assertLocalFsAllowed('create')
  if (input.files?.length) {
    throw new Error('Sync skill creation with files[] is unsupported; use createAsync or importAsync')
  }
  const name = String(input.name ?? '').trim() || '新技能'
  const description = String(input.description ?? '').trim()
  const notes = String(input.notes ?? '')
  const requested = trySkillId(String(input.id ?? '').trim())
  const blank = !description && !notes.trim() && name === '新技能'
  if (!requested && blank) {
    const existing = blankDraftSync(ctx)
    if (existing) return existing
  }
  const id = requested
    ? ctx.isExternallyTaken(requested) && !getSkillSync(ctx, requested)
      ? allocateIdFromListSync(ctx, requested, listSkillsSync(ctx))
      : requested
    : allocateIdFromListSync(ctx, slugify(name) || 'new-skill', listSkillsSync(ctx))
  if (getSkillSync(ctx, id)) throw new Error(`skill already exists: ${id}`)
  const now = Date.now()
  return putSkillSync(ctx, {
    id,
    name,
    description,
    source: String(input.source ?? '').trim(),
    tags: asStringList(input.tags),
    emoji: String(input.emoji ?? '').trim(),
    enabled: input.draft || !description ? false : input.enabled !== false,
    notes,
    createdAt: now,
    updatedAt: now,
  })
}

export async function createSkillAsync(ctx: SkillStorageContext, input: SkillCreateInput): Promise<SkillRecord> {
  const name = String(input.name ?? '').trim() || '新技能'
  const description = String(input.description ?? '').trim()
  const notes = String(input.notes ?? '')
  const requested = trySkillId(String(input.id ?? '').trim())
  const blank = !description && !notes.trim() && !input.files?.length && name === '新技能'
  if (!requested && blank) {
    const existing = await blankDraftAsync(ctx)
    if (existing) return existing
  }
  const id = requested
    ? (await ctx.isExternallyTakenAsync(requested)) && !(await getSkillAsync(ctx, requested))
      ? await allocateIdFromListAsync(ctx, requested, await listSkillsAsync(ctx))
      : requested
    : await allocateIdFromListAsync(ctx, slugify(name) || 'new-skill', await listSkillsAsync(ctx))
  if (await getSkillAsync(ctx, id)) throw new Error(`skill already exists: ${id}`)
  const now = Date.now()
  // Stage accompanying skill files BEFORE atomically publishing `<id>.md` so concurrent readers
  // never observe a newly created skill with an incomplete file tree.
  if (input.files?.length) await stageFilesAsync(ctx, id, input.files)
  try {
    return await putSkillAsync(ctx, {
      id,
      name,
      description,
      source: String(input.source ?? '').trim(),
      tags: asStringList(input.tags),
      emoji: String(input.emoji ?? '').trim(),
      enabled: input.draft || !description ? false : input.enabled !== false,
      notes,
      createdAt: now,
      updatedAt: now,
    })
  } catch (error) {
    if (input.files?.length) {
      const blob = ctx.resolveBlobStore()
      if (blob) {
        await deleteBlobFilesAsync(ctx, blob, id).catch(() => undefined)
      } else if (!ctx.isCloudOrDistributed()) {
        await rm(await ctx.filesDirAsync(id), { recursive: true, force: true }).catch(() => undefined)
      }
    }
    throw error
  }
}

export async function importSkillAsync(ctx: SkillStorageContext, input: SkillImportInput): Promise<SkillRecord> {
  const packed = await packSkillImportAsync(input.files ?? [])
  const description = String(input.description || packed.parsed.meta.description || '').trim()
  return createSkillAsync(ctx, {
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

export function patchSkillSync(
  ctx: SkillStorageContext,
  id: string,
  patch: SkillPatchInput,
  options?: CollectionUpdateOptions,
): SkillRecord {
  const current = getSkillSync(ctx, id)
  if (!current) throw new Error(`unknown skill: ${id}`)
  return putSkillSync(ctx, applySkillPatch(current, patch), options)
}

export async function patchSkillAsync(
  ctx: SkillStorageContext,
  id: string,
  patch: SkillPatchInput,
  options?: CollectionUpdateOptions,
): Promise<SkillRecord> {
  const current = await getSkillAsync(ctx, id)
  if (!current) throw new Error(`unknown skill: ${id}`)
  return putSkillAsync(ctx, applySkillPatch(current, patch), options)
}

export async function removeSkillAsync(ctx: SkillStorageContext, id: string): Promise<boolean> {
  const safeId = assertSkillId(id)
  const blob = ctx.resolveBlobStore()
  let removed = false
  if (blob) {
    if (await blob.delete(ctx.blobSkillKey(safeId))) removed = true
    if ((await deleteBlobFilesAsync(ctx, blob, safeId)) > 0) removed = true
  } else {
    ctx.assertLocalFsAllowed('removeAsync')
    const file = skillFile(ctx.root, safeId)
    const dir = join(ctx.root, safeId)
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
  await ctx.deleteEditorContentRowAsync(safeId)
  ctx.removeFromListedCache(safeId)
  return removed
}
