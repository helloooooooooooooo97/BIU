import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { access, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, posix, resolve } from 'node:path'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import {
  assertSkillRelPath,
  isInside,
  LEGACY_MIGRATED,
  MAX_FILES,
  MAX_TOTAL_CHARS,
  MAX_WALK_DEPTH,
  parseFrontmatter,
  SKIP_DIR,
  skillsDir,
  trySkillId,
  type LegacySkillImport,
  type SkillImportFile,
} from './types-and-format.ts'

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

export function walkFiles(dir: string, prefix = '', depth = 0, out: string[] = []): string[] {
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

export async function walkFilesAsync(dir: string, prefix = '', depth = 0, out: string[] = []): Promise<string[]> {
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
