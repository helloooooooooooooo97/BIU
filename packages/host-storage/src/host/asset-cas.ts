import { createHash, randomBytes } from 'node:crypto'
import { type Dirent, existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

const HASH_RE = /^[a-f0-9]{64}(?:\.[a-z0-9]{1,12})?$/i
const HEX2_RE = /^[0-9a-f]{2}$/i
const ASSET_NAME_RE = /^[\p{L}\p{N}._-]+$/u
const ASYNC_STAT_CONCURRENCY = 16
let atomicTmpSeq = 0
const docWriteQueues = new Map<string, Promise<void>>()

export type CasListedAssetFile = {
  name: string
  path: string
  mtimeMs: number
  size: number
}

async function writeFileAtomic(dest: string, bytes: Buffer): Promise<void> {
  const dir = dirname(dest)
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, `.${basename(dest)}.biu-tmp-${process.pid}-${++atomicTmpSeq}-${randomBytes(4).toString('hex')}`)
  try {
    await writeFile(tmp, bytes)
    await rename(tmp, dest)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

async function serializeDocumentWrite<T>(dest: string, run: () => Promise<T>): Promise<T> {
  const key = resolve(dest)
  const prev = docWriteQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((res) => {
    release = res
  })
  const tail = prev.then(() => gate, () => gate)
  docWriteQueues.set(key, tail)
  await prev
  try {
    return await run()
  } finally {
    release()
    if (docWriteQueues.get(key) === tail) docWriteQueues.delete(key)
  }
}

export function contentAddressHash(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

function assetExtension(hint: string) {
  const file = basename(hint.replace(/\\/g, '/'))
  const dot = file.lastIndexOf('.')
  if (dot <= 0) return ''
  const ext = file.slice(dot).toLowerCase()
  if (!/^\.[a-z0-9]{1,12}$/.test(ext)) throw new Error('invalid asset')
  return ext
}

export function hashedAssetName(bytes: Buffer, hint: string) {
  return `${contentAddressHash(bytes)}${assetExtension(hint)}`
}

export function hashedAssetRel(name: string) {
  const file = basename(name.replace(/\\/g, '/'))
  const hash = file.includes('.') ? file.slice(0, file.indexOf('.')) : file
  if (hash.length < 4) throw new Error('invalid asset')
  return join(hash.slice(0, 2), hash.slice(2, 4), file)
}

export function isHashedAssetName(name: string) {
  const file = basename(name.replace(/\\/g, '/'))
  return HASH_RE.test(file)
}

export async function writeContentAddressed(root: string, hint: string, content: string | Buffer | Uint8Array) {
  const bytes = typeof content === 'string' ? Buffer.from(content) : Buffer.from(content)
  const name = hashedAssetName(bytes, hint)
  const rel = hashedAssetRel(name)
  const dest = join(root, rel)
  await mkdir(dirname(dest), { recursive: true })
  try {
    await stat(dest)
  } catch {
    await writeFileAtomic(dest, bytes)
  }
  return { name, etag: name, bytes, rel, path: dest }
}

export async function readContentAddressed(root: string, name: string) {
  const file = basename(name.replace(/\\/g, '/'))
  if (!file || file !== name.replace(/\\/g, '/') || !isHashedAssetName(file)) throw new Error('not found')
  const bytes = await readFile(join(root, hashedAssetRel(file)))
  return { bytes, path: join(root, hashedAssetRel(file)) }
}

export class AssetConflictError extends Error {
  readonly etag: string
  constructor(etag: string) {
    super('etag conflict')
    this.name = 'AssetConflictError'
    this.etag = etag
  }
}

export function parseIfMatch(raw: unknown) {
  const text = String(raw ?? '').trim().replace(/^W\//, '').replaceAll('"', '')
  return text && text !== '*' ? text : ''
}

export async function writeDocument(root: string, name: string, content: string | Buffer | Uint8Array, opts?: { etag?: string }) {
  const file = basename(name.replace(/\\/g, '/'))
  if (!file || file !== name.replace(/\\/g, '/')) throw new Error('invalid asset')
  const next = typeof content === 'string' ? Buffer.from(content) : Buffer.from(content)
  const etag = contentAddressHash(next)
  const dest = join(root, file)
  return serializeDocumentWrite(dest, async () => {
    await mkdir(root, { recursive: true })
    const expected = parseIfMatch(opts?.etag)
    let current = ''
    try {
      current = contentAddressHash(await readFile(dest))
    } catch {
      current = ''
    }
    if (current) {
      if (!expected) throw new AssetConflictError(current)
      if (expected !== current) throw new AssetConflictError(current)
    } else if (expected) {
      throw new AssetConflictError('')
    }
    await writeFileAtomic(dest, next)
    return { name: file, etag, bytes: next, path: dest }
  })
}

export async function readDocument(root: string, name: string) {
  const file = basename(name.replace(/\\/g, '/'))
  if (!file || file !== name.replace(/\\/g, '/')) throw new Error('invalid asset')
  const path = join(root, file)
  const bytes = await readFile(path)
  return { bytes, path, etag: contentAddressHash(bytes) }
}

async function readDirEntriesSafeAsync(dir: string): Promise<Dirent[] | null> {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

async function statAssetCandidatesAsync(
  candidates: ReadonlyArray<{ name: string; path: string }>,
  out: CasListedAssetFile[],
): Promise<void> {
  for (let i = 0; i < candidates.length; i += ASYNC_STAT_CONCURRENCY) {
    const chunk = candidates.slice(i, i + ASYNC_STAT_CONCURRENCY)
    const results = await Promise.all(
      chunk.map(async ({ name, path }) => {
        try {
          const fileStat = await stat(path)
          if (!fileStat.isFile()) return null
          return { name, path, mtimeMs: fileStat.mtimeMs, size: fileStat.size }
        } catch {
          /* removed concurrently */
          return null
        }
      }),
    )
    for (const item of results) {
      if (item) out.push(item)
    }
  }
}

export async function listCasAssetFilesAsync(root: string): Promise<CasListedAssetFile[]> {
  const out: CasListedAssetFile[] = []
  if (!root) return out
  const abEntries = await readDirEntriesSafeAsync(root)
  if (!abEntries) return out
  for (const abEntry of abEntries) {
    const ab = abEntry.name
    if (!HEX2_RE.test(ab)) continue
    const abDir = join(root, ab)
    if (!abEntry.isDirectory()) {
      if (!abEntry.isSymbolicLink()) continue
      try {
        if (!(await stat(abDir)).isDirectory()) continue
      } catch {
        continue
      }
    }
    const cdEntries = await readDirEntriesSafeAsync(abDir)
    if (!cdEntries) continue
    for (const cdEntry of cdEntries) {
      const cd = cdEntry.name
      if (!HEX2_RE.test(cd)) continue
      const cdDir = join(abDir, cd)
      if (!cdEntry.isDirectory()) {
        if (!cdEntry.isSymbolicLink()) continue
        try {
          if (!(await stat(cdDir)).isDirectory()) continue
        } catch {
          continue
        }
      }
      const fileEntries = await readDirEntriesSafeAsync(cdDir)
      if (!fileEntries) continue
      const candidates: Array<{ name: string; path: string }> = []
      for (const fileEntry of fileEntries) {
        const name = fileEntry.name
        if (!isHashedAssetName(name)) continue
        if (!fileEntry.isFile() && !fileEntry.isSymbolicLink()) continue
        candidates.push({ name, path: join(cdDir, name) })
      }
      if (candidates.length > 0) {
        await statAssetCandidatesAsync(candidates, out)
      }
    }
  }
  return out
}

export async function listDocAssetFilesAsync(root: string): Promise<CasListedAssetFile[]> {
  const out: CasListedAssetFile[] = []
  if (!root) return out
  const entries = await readDirEntriesSafeAsync(root)
  if (!entries) return out
  const candidates: Array<{ name: string; path: string }> = []
  for (const entry of entries) {
    const name = entry.name
    if (name === '.gitkeep') continue
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    candidates.push({ name, path: join(root, name) })
  }
  if (candidates.length > 0) {
    await statAssetCandidatesAsync(candidates, out)
  }
  return out
}

export function listCasAssetFiles(root: string): CasListedAssetFile[] {
  const out: Array<{ name: string; path: string; mtimeMs: number; size: number }> = []
  if (!existsSync(root)) return out
  for (const abEntry of readdirSync(root, { withFileTypes: true })) {
    const ab = abEntry.name
    if (!HEX2_RE.test(ab)) continue
    const abDir = join(root, ab)
    if (!abEntry.isDirectory()) {
      if (!abEntry.isSymbolicLink()) continue
      try {
        if (!statSync(abDir).isDirectory()) continue
      } catch {
        continue
      }
    }
    for (const cdEntry of readdirSync(abDir, { withFileTypes: true })) {
      const cd = cdEntry.name
      if (!HEX2_RE.test(cd)) continue
      const cdDir = join(abDir, cd)
      if (!cdEntry.isDirectory()) {
        if (!cdEntry.isSymbolicLink()) continue
        try {
          if (!statSync(cdDir).isDirectory()) continue
        } catch {
          continue
        }
      }
      for (const fileEntry of readdirSync(cdDir, { withFileTypes: true })) {
        const name = fileEntry.name
        if (!isHashedAssetName(name)) continue
        if (!fileEntry.isFile() && !fileEntry.isSymbolicLink()) continue
        const path = join(cdDir, name)
        try {
          const fileStat = statSync(path)
          if (!fileStat.isFile()) continue
          out.push({ name, path, mtimeMs: fileStat.mtimeMs, size: fileStat.size })
        } catch {
          /* removed concurrently */
        }
      }
    }
  }
  return out
}

export function listDocAssetFiles(root: string): CasListedAssetFile[] {
  const out: Array<{ name: string; path: string; mtimeMs: number; size: number }> = []
  if (!existsSync(root)) return out
  try {
    if (!statSync(root).isDirectory()) return out
  } catch {
    return out
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const name = entry.name
    if (name === '.gitkeep') continue
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    const path = join(root, name)
    try {
      const fileStat = statSync(path)
      if (!fileStat.isFile()) continue
      out.push({ name, path, mtimeMs: fileStat.mtimeMs, size: fileStat.size })
    } catch {
      /* removed concurrently */
    }
  }
  return out
}

export function rewriteAssetText(text: string, map: Map<string, string>) {
  let out = text
  const keys = [...map.keys()].sort((a, b) => b.length - a.length)
  for (const from of keys) {
    const to = map.get(from)
    if (!to || from === to) continue
    if (!ASSET_NAME_RE.test(from)) continue
    out = out.split(`/api/page/file/${from}`).join(`/api/db/file/${to}`)
    out = out.split(`/api/db/file/${from}`).join(`/api/db/file/${to}`)
    out = out.split(`.page/assets/${from}`).join(`/api/db/file/${to}`)
    out = out.split(`assets/${from}`).join(`/api/db/file/${to}`)
  }
  return out
}
