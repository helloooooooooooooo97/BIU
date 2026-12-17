import { mkdir, readFile, writeFile, access, readdir, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, resolve, relative } from 'node:path'
import { constants, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DATA_DIR_NAME, LEGACY_DATA_DIR_NAME, dataHome } from '@biu/host-runtime/data-paths'
import { dataDir } from '@biu/host-storage/data-dir'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { BlobStorePort } from '@biu/host-runtime/ports'

/** 视觉模型可识别的光栅图片扩展名。 */
const VISION_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])

export type ArtifactMeta = {
  name: string
  mime: string
  url: string
  source?: string
}

export type PastedImage = {
  name: string
  mime: string
  url: string
  path?: string
}

const PATH_CANDIDATE =
  /(?:^|[\s"'=`(,\[{])((?:\/|\.\/|\.\.\/)?[^\s"'`)\]},;]+?\.(?:png|jpe?g|gif|webp))\b/gi

export function artifactsDir(sessionId: string, baseDir = dataHome()) {
  return join(dataDir(baseDir), 'artifacts', sessionId)
}

function artifactBlobScope(
  sessionId: string,
  baseDir: string,
  blob: BlobStorePort,
): { namespace: string; rootDir?: string } {
  const safeSession = String(sessionId ?? '').trim()
  if (!safeSession || safeSession.includes('/') || safeSession.includes('\\') || safeSession.includes('..')) {
    throw new Error(`invalid session id: ${sessionId}`)
  }
  const namespace = `artifacts/${safeSession}`
  return blob.isDistributed ? { namespace } : { namespace, rootDir: artifactsDir(safeSession, baseDir) }
}

export function artifactMime(name: string) {
  switch (extname(name).toLowerCase()) {
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.gif':
      return 'image/gif'
    case '.webp':
      return 'image/webp'
    case '.svg':
      return 'image/svg+xml'
    case '.txt':
    case '.log':
      return 'text/plain; charset=utf-8'
    case '.md':
    case '.markdown':
      return 'text/markdown; charset=utf-8'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.csv':
      return 'text/csv; charset=utf-8'
    case '.xml':
      return 'application/xml; charset=utf-8'
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8'
    case '.css':
      return 'text/css; charset=utf-8'
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8'
    case '.yaml':
    case '.yml':
      return 'text/yaml; charset=utf-8'
    case '.pdf':
      return 'application/pdf'
    case '.mp3':
      return 'audio/mpeg'
    case '.wav':
      return 'audio/wav'
    case '.ogg':
      return 'audio/ogg'
    case '.m4a':
      return 'audio/mp4'
    case '.mp4':
      return 'video/mp4'
    case '.webm':
      return 'video/webm'
    case '.mov':
      return 'video/quicktime'
    default:
      return 'application/octet-stream'
  }
}

export function isVisionImagePath(path: string) {
  return VISION_IMAGE_EXTENSIONS.has(extname(path).toLowerCase())
}

function sniffVisionBytes(data: Buffer) {
  if (data.length < 12) return false
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return true
  if (data[0] === 0xff && data[1] === 0xd8) return true
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return true
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return true
  return false
}

/** 从 bash stdout/stderr/命令行里抠出看起来像图片路径的片段。 */
export function extractImagePathCandidates(text: string): string[] {
  if (!text) return []
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(PATH_CANDIDATE)) {
    const raw = match[1]?.trim()
    if (!raw || seen.has(raw)) continue
    seen.add(raw)
    found.push(raw)
  }
  return found
}

function safeArtifactName(sourcePath: string, used: Set<string>, fallbackExt = '.png') {
  const base = basename(sourcePath).replace(/[^\w.\-]+/g, '_') || `file${fallbackExt}`
  const ext = extname(base) || fallbackExt
  const stem = basename(base, ext) || 'file'
  let name = `${stem}${ext}`
  let i = 1
  while (used.has(name)) {
    name = `${stem}-${i}${ext}`
    i += 1
  }
  used.add(name)
  return name
}

async function fileExists(path: string) {
  try {
    await access(path, constants.R_OK)
    return true
  } catch {
    return false
  }
}

/** 扫工作区浅层目录，找出命令执行期间新写入/改动的图片（截图常不打印路径）。 */
export async function findRecentImageFiles(root: string, sinceMs: number, maxDepth = 2): Promise<string[]> {
  const base = resolve(root)
  const out: string[] = []

  async function walk(dir: string, depth: number) {
    if (depth > maxDepth || out.length >= 24) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '.git' ||
        entry.name === '.local-data' ||
        entry.name === DATA_DIR_NAME ||
        entry.name === LEGACY_DATA_DIR_NAME
      ) {
        continue
      }
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile() || !isVisionImagePath(entry.name)) continue
      try {
        const info = await stat(full)
        if (info.mtimeMs >= sinceMs) out.push(full)
      } catch {
        /* ignore */
      }
    }
  }

  await walk(base, 0)
  return out
}

function isInsideRealDir(targetReal: string, baseReal: string): boolean {
  const rel = relative(baseReal, targetReal)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 将图片复制到 `.biu/artifacts/<sessionId>/`（提供 blob 时走 BlobStorePort）。
 * 强制校验 realpath 落在 workspaceRoot 内（阻止相对/绝对软链越界读取）；
 * 仅在非隔离桌面模式下额外放行位于 os.tmpdir() 内的绝对路径截图。
 */
export async function ingestSessionImages(options: {
  sessionId: string
  candidates: string[]
  workspaceRoot: string
  baseDir?: string
  blob?: BlobStorePort
}): Promise<ArtifactMeta[]> {
  const { sessionId, candidates, workspaceRoot, blob } = options
  const baseDir = options.baseDir ?? dataHome()
  if (!sessionId || candidates.length === 0) return []

  const root = resolve(workspaceRoot)
  let rootReal = root
  try {
    rootReal = realpathSync(root)
  } catch {
    rootReal = root
  }

  const isolateWorkspaceDirs = getRuntimePolicy().isolateWorkspaceDirs
  let allowedDesktopTmpReal: string | null = null
  if (!isolateWorkspaceDirs) {
    try {
      allowedDesktopTmpReal = realpathSync(tmpdir())
    } catch {
      allowedDesktopTmpReal = resolve(tmpdir())
    }
  }

  const dir = artifactsDir(sessionId, baseDir)
  if (!blob) await mkdir(dir, { recursive: true })
  let artifactsDirReal = resolve(dir)
  try {
    artifactsDirReal = realpathSync(dir)
  } catch {
    artifactsDirReal = resolve(dir)
  }

  const used = new Set<string>()
  const seenSource = new Set<string>()
  const out: ArtifactMeta[] = []

  for (const candidate of candidates) {
    const full = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate)
    if (!isVisionImagePath(full)) continue
    const lexicalRel = relative(root, full)
    const lexicalInsideWorkspace = !lexicalRel.startsWith('..') && !isAbsolute(lexicalRel)
    if (!isAbsolute(candidate) && !lexicalInsideWorkspace) continue

    let realFull: string
    try {
      realFull = realpathSync(full)
    } catch {
      continue
    }
    if (seenSource.has(realFull)) continue
    if (isInsideRealDir(realFull, artifactsDirReal)) continue

    const realRel = relative(rootReal, realFull)
    const insideWorkspace = !realRel.startsWith('..') && !isAbsolute(realRel)
    const insideAllowedTmp = Boolean(
      !isolateWorkspaceDirs &&
        isAbsolute(candidate) &&
        allowedDesktopTmpReal &&
        isInsideRealDir(realFull, allowedDesktopTmpReal),
    )
    if (!insideWorkspace && !insideAllowedTmp) continue
    if (!(await fileExists(realFull))) continue
    let head: Buffer
    try {
      head = await readFile(realFull)
      if (!sniffVisionBytes(head)) continue
    } catch {
      continue
    }
    seenSource.add(realFull)

    const name = safeArtifactName(realFull, used)
    const mime = artifactMime(name)
    if (blob) {
      await blob.put(name, head, { contentType: mime, ...artifactBlobScope(sessionId, baseDir, blob) })
    } else {
      const dest = join(dir, name)
      await writeFile(dest, head)
    }
    out.push({
      name,
      mime,
      url: `/api/agents/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(name)}`,
      source: insideWorkspace ? realRel || basename(realFull) : realFull,
    })
  }

  return out
}

/** 解析并校验 artifact 文件路径；非法或穿越返回 null。 */
export function resolveArtifactFile(sessionId: string, name: string, baseDir = dataHome()) {
  if (!sessionId || !name) return null
  if (sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..')) return null
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return null
  if (!/^[\w.\-]+$/.test(name)) return null
  const dir = artifactsDir(sessionId, baseDir)
  const full = join(dir, name)
  if (relative(dir, full).startsWith('..')) return null
  return full
}

const ARTIFACT_URL_RE = /^\/api\/agents\/([^/?#]+)\/artifacts\/([^/?#]+)(?:[?#].*)?$/

/** 从 `/api/agents/:id/artifacts/:name` URL 解析 `{ sessionId, name }`，非法或穿越返回 null。 */
export function parseArtifactUrl(url: string): { sessionId: string; name: string } | null {
  const match = ARTIFACT_URL_RE.exec(String(url ?? '').trim())
  if (!match) return null
  try {
    const sessionId = decodeURIComponent(match[1]!)
    const name = decodeURIComponent(match[2]!)
    if (!sessionId || !name) return null
    if (sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..')) return null
    if (name.includes('/') || name.includes('\\') || name.includes('..') || !/^[\w.\-]+$/.test(name)) return null
    return { sessionId, name }
  } catch {
    return null
  }
}

export function isVisionArtifactUrl(url: string): boolean {
  const parsed = parseArtifactUrl(url)
  return Boolean(parsed && isVisionImagePath(parsed.name))
}

const PASTE_DATA_URL = /^data:(image\/(?:png|jpe?g|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i

function extForMime(mime: string) {
  const kind = mime.toLowerCase()
  if (kind === 'image/jpeg' || kind === 'image/jpg') return '.jpg'
  if (kind === 'image/gif') return '.gif'
  if (kind === 'image/webp') return '.webp'
  return '.png'
}

function decodePastedDataUrl(url: string): { mime: string; data: Buffer } | null {
  const match = PASTE_DATA_URL.exec(String(url ?? '').trim())
  if (!match) return null
  try {
    const mime = match[1]!.toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1]!.toLowerCase()
    const data = Buffer.from(match[2]!, 'base64')
    if (!data.length) return null
    return { mime, data }
  } catch {
    return null
  }
}

/** 把对话里粘贴的 data URL 写到 `.biu/artifacts/<sessionId>/`（提供 blob 时走 BlobStorePort），返回带 artifact URL 与本机 path 的条目。 */
export async function persistPastedImages(
  sessionId: string,
  images: Array<{ name?: string; mime?: string; url?: string }>,
  baseDir = dataHome(),
  blob?: BlobStorePort,
): Promise<PastedImage[]> {
  if (!sessionId || !images.length) return []
  const dir = artifactsDir(sessionId, baseDir)
  const blobScope = blob ? artifactBlobScope(sessionId, baseDir, blob) : undefined
  const used = new Set<string>()
  if (blob && blobScope) {
    try {
      for (const entry of await blob.list('', blobScope)) used.add(basename(entry))
    } catch {
      /* empty prefix */
    }
  } else {
    await mkdir(dir, { recursive: true })
    try {
      for (const entry of await readdir(dir)) used.add(entry)
    } catch {
      /* empty dir */
    }
  }
  const out: PastedImage[] = []
  for (const item of images.slice(0, 6)) {
    const decoded = decodePastedDataUrl(String(item.url ?? ''))
    if (!decoded) throw new Error('pasted image is not a data URL')
    const hint = String(item.name ?? '').trim() || `paste${extForMime(decoded.mime)}`
    const name = safeArtifactName(hint.endsWith(extForMime(decoded.mime)) ? hint : `${hint}${extForMime(decoded.mime)}`, used)
    const dest = join(dir, name)
    if (blob && blobScope) {
      await blob.put(name, decoded.data, { contentType: decoded.mime, ...blobScope })
    } else {
      await writeFile(dest, decoded.data)
    }
    out.push({
      name,
      mime: decoded.mime,
      url: `/api/agents/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(name)}`,
      path: dest,
    })
  }
  return out
}

/** 拖入输入框、没有 File.path 时落盘上限 32MB。 */
export const MAX_DROPPED_FILE_BYTES = 32 * 1024 * 1024

export type DroppedFileMeta = {
  name: string
  mime: string
  path: string
  url: string
}

/** 把输入框拖入、浏览器拿不到 File.path 的文件写到 `.biu/artifacts/<sessionId>/`（提供 blob 时走 BlobStorePort）。 */
export async function persistDroppedFile(
  sessionId: string,
  file: { name?: string; mime?: string; data: Buffer | Uint8Array },
  baseDir = dataHome(),
  blob?: BlobStorePort,
): Promise<DroppedFileMeta> {
  if (!sessionId) throw new Error('session required')
  if (file.data.byteLength > MAX_DROPPED_FILE_BYTES) throw new Error('file too large')
  const data = Buffer.from(file.data)
  const dir = artifactsDir(sessionId, baseDir)
  const blobScope = blob ? artifactBlobScope(sessionId, baseDir, blob) : undefined
  const used = new Set<string>()
  if (blob && blobScope) {
    try {
      for (const entry of await blob.list('', blobScope)) used.add(basename(entry))
    } catch {
      /* empty prefix */
    }
  } else {
    await mkdir(dir, { recursive: true })
    try {
      for (const entry of await readdir(dir)) used.add(entry)
    } catch {
      /* empty dir */
    }
  }
  const hint = String(file.name ?? '').trim() || 'file.bin'
  const name = safeArtifactName(hint, used, '.bin')
  const dest = join(dir, name)
  const mime = String(file.mime ?? '').trim() || artifactMime(name)
  if (blob && blobScope) {
    await blob.put(name, data, { contentType: mime, ...blobScope })
  } else {
    await writeFile(dest, data)
  }
  return {
    name,
    mime,
    path: dest,
    url: `/api/agents/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(name)}`,
  }
}

export function pastedImagePickText(images: Array<{ name: string; path?: string }>) {
  return images
    .filter((item) => item.path)
    .map((item) => {
      const payload = {
        kind: 'file',
        id: `file:paste:${item.name}`,
        label: item.name,
        title: item.name,
        path: item.path,
      }
      return `<pick>${JSON.stringify(payload).replace(/</g, '\\u003c')}</pick>`
    })
    .join('\n')
}

export function withPastedImagePicks(text: string, images: Array<{ name: string; path?: string }>) {
  const picks = pastedImagePickText(images)
  if (!picks) return text
  const body = String(text ?? '').trim()
  return body ? `${body}\n${picks}` : picks
}

export async function readArtifactFile(sessionId: string, name: string, baseDir = dataHome(), blob?: BlobStorePort) {
  const full = resolveArtifactFile(sessionId, name, baseDir)
  if (!full) return null
  if (blob) {
    try {
      const data = await blob.get(name, artifactBlobScope(sessionId, baseDir, blob))
      if (!data) return null
      return { path: full, data, mime: artifactMime(name) }
    } catch {
      return null
    }
  }
  try {
    const data = await readFile(full)
    return { path: full, data, mime: artifactMime(name) }
  } catch {
    return null
  }
}
