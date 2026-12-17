import type { BlobStorePort } from '@biu/host-runtime/ports'
import { copyFile, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  assertSkillSourcePathAsync,
  walkFilesAsync,
} from './import-pack.ts'
import type { SkillStorageContext } from './storage-context.ts'
import {
  assertSkillRelPath,
  isInside,
  LEGACY_MIGRATED,
  MAX_FILES,
  SKIP_DIR,
  type SkillImportFile,
} from './types-and-format.ts'

export async function listSkillFilesAsync(ctx: SkillStorageContext, id: string): Promise<string[]> {
  await ctx.requireAsync(id)
  const blob = ctx.resolveBlobStore()
  if (blob) {
    const prefix = ctx.blobSkillFilesPrefix(id)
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
  if (ctx.isCloudOrDistributed()) return []
  return walkFilesAsync(await ctx.filesDirAsync(id))
}

export async function readSkillFileBytesAsync(
  ctx: SkillStorageContext,
  id: string,
  rel: string,
): Promise<{ path: string; bytes: Buffer }> {
  await ctx.requireAsync(id)
  const safe = assertSkillRelPath(rel)
  const blob = ctx.resolveBlobStore()
  if (blob) {
    const bytes = await blob.get(ctx.blobSkillFileKey(id, safe))
    if (!bytes) throw new Error(`unknown skill file: ${id}/${safe}`)
    return { path: safe, bytes }
  }
  if (ctx.isCloudOrDistributed()) {
    throw new Error(`unknown skill file: ${id}/${safe}`)
  }
  const dir = await ctx.filesDirAsync(id)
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

export async function readSkillFileAsync(ctx: SkillStorageContext, id: string, rel: string) {
  const { path, bytes } = await readSkillFileBytesAsync(ctx, id, rel)
  return { path, text: bytes.toString('utf8') }
}

async function writeSkillFileUnlockedAsync(
  ctx: SkillStorageContext,
  id: string,
  rel: string,
  input: string | { content?: string; from?: string },
) {
  const safe = assertSkillRelPath(rel)
  const from = typeof input === 'object' ? String(input.from ?? '').trim() : ''
  const blob = ctx.resolveBlobStore()
  if (blob) {
    if (from) {
      const sourcePath = await assertSkillSourcePathAsync(from)
      const data = await readFile(sourcePath)
      await blob.put(ctx.blobSkillFileKey(id, safe), data)
      return { path: safe, from }
    }
    const content = typeof input === 'string' ? input : String(input.content ?? '')
    await blob.put(ctx.blobSkillFileKey(id, safe), Buffer.from(content, 'utf8'))
    return { path: safe }
  }
  const dest = join(await ctx.filesDirAsync(id), ...safe.split('/'))
  await mkdir(join(dest, '..'), { recursive: true })
  if (from) {
    await copyFile(await assertSkillSourcePathAsync(from), dest)
    return { path: safe, from }
  }
  const content = typeof input === 'string' ? input : String(input.content ?? '')
  await writeFile(dest, content)
  return { path: safe }
}

export async function writeSkillFileAsync(
  ctx: SkillStorageContext,
  id: string,
  rel: string,
  input: string | { content?: string; from?: string },
) {
  await ctx.requireAsync(id)
  return writeSkillFileUnlockedAsync(ctx, id, rel, input)
}

export async function deleteBlobFilesAsync(
  ctx: SkillStorageContext,
  blob: BlobStorePort,
  id: string,
): Promise<number> {
  const prefix = ctx.blobSkillFilesPrefix(id)
  const keys = await blob.list(prefix)
  let deleted = 0
  for (const key of keys) {
    if (await blob.delete(key)) deleted += 1
  }
  return deleted
}

export async function stageFilesAsync(ctx: SkillStorageContext, id: string, files: SkillImportFile[]) {
  const blob = ctx.resolveBlobStore()
  if (blob) {
    await deleteBlobFilesAsync(ctx, blob, id)
    try {
      for (const file of files) await writeSkillFileUnlockedAsync(ctx, id, file.path, file)
    } catch (error) {
      await deleteBlobFilesAsync(ctx, blob, id).catch(() => undefined)
      throw error
    }
    return
  }
  const dir = await ctx.filesDirAsync(id)
  await rm(dir, { recursive: true, force: true })
  try {
    for (const file of files) await writeSkillFileUnlockedAsync(ctx, id, file.path, file)
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

export async function replaceSkillFilesAsync(ctx: SkillStorageContext, id: string, files: SkillImportFile[]) {
  await ctx.requireAsync(id)
  const blob = ctx.resolveBlobStore()
  if (blob) {
    await deleteBlobFilesAsync(ctx, blob, id)
    for (const file of files) await writeSkillFileUnlockedAsync(ctx, id, file.path, file)
    return listSkillFilesAsync(ctx, id)
  }
  const dir = await ctx.filesDirAsync(id)
  await rm(dir, { recursive: true, force: true })
  for (const file of files) await writeSkillFileUnlockedAsync(ctx, id, file.path, file)
  return listSkillFilesAsync(ctx, id)
}
