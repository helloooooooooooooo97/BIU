import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import { LRUCache } from 'lru-cache'
import { assetsRootPath, dataPath } from '@biu/host-storage/data-dir'
import { dataHome } from '@biu/host-runtime/data-paths'
import { hashedAssetRel, isHashedAssetName } from '@biu/host-storage/cas'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { messageEventSeqs, stampMessageSeqs, type LlmContentPart, type LlmMessage } from '@biu/host-llm'
import { artifactMime, isVisionImagePath, parseArtifactUrl, readArtifactFile, resolveArtifactFile } from './artifacts.ts'

/** 与用户贴图同一档：单次最多 6 张、单张 8MB。svg 视觉模型普遍不认。 */
export const MAX_TOOL_IMAGES = 6
const MAX_TOOL_IMAGE_BYTES = 8 * 1024 * 1024
const IMAGE_CACHE_MAX_ENTRIES = 64
const IMAGE_CACHE_MAX_BYTES = 32 * 1024 * 1024

interface CachedImageEntry {
  url: string
  size: number
  mtimeMs: number
  bytes: number
}

const imageDataUrlCache = new LRUCache<string, CachedImageEntry>({
  max: IMAGE_CACHE_MAX_ENTRIES,
  maxSize: IMAGE_CACHE_MAX_BYTES,
  sizeCalculation: (entry) => Math.max(1, entry.bytes),
})
const blobInstanceIds = new WeakMap<BlobStorePort, number>()
let nextBlobInstanceId = 1
let imageCacheHits = 0
let imageCacheMisses = 0

function getBlobInstanceId(blob: BlobStorePort): number {
  let id = blobInstanceIds.get(blob)
  if (id === undefined) {
    id = nextBlobInstanceId++
    blobInstanceIds.set(blob, id)
  }
  return id
}

function putCachedImage(key: string, entry: CachedImageEntry) {
  if (entry.bytes <= 0 || entry.bytes > IMAGE_CACHE_MAX_BYTES) return
  imageDataUrlCache.set(key, entry)
}

export function clearToolImageCache() {
  imageDataUrlCache.clear()
  imageCacheHits = 0
  imageCacheMisses = 0
}

export function toolImageCacheStats() {
  return {
    entries: imageDataUrlCache.size,
    bytes: imageDataUrlCache.calculatedSize,
    hits: imageCacheHits,
    misses: imageCacheMisses,
  }
}

async function readCachedBlobDataUrl(
  cacheKey: string,
  loader: () => Promise<Buffer | null>,
): Promise<string | null> {
  const hit = imageDataUrlCache.get(cacheKey)
  if (hit) {
    imageCacheHits += 1
    return hit.url
  }
  imageCacheMisses += 1
  const data = await loader()
  if (!data || data.length === 0 || data.length > MAX_TOOL_IMAGE_BYTES) return null
  const encoded = dataUrl('', data)
  if (!encoded) return null
  putCachedImage(cacheKey, {
    url: encoded,
    size: data.length,
    mtimeMs: -1,
    bytes: encoded.length,
  })
  return encoded
}

/** 按文件路径 + (mtimeMs, size) 缓存已 base64 编码的 data URL，避免多步 agent 循环每步重复读盘与编码。 */
async function readCachedFileDataUrl(fullPath: string): Promise<string | null> {
  let info
  try {
    info = await stat(fullPath)
  } catch {
    imageDataUrlCache.delete(fullPath)
    return null
  }
  if (!info.isFile() || info.size === 0 || info.size > MAX_TOOL_IMAGE_BYTES) {
    imageDataUrlCache.delete(fullPath)
    return null
  }
  const hit = imageDataUrlCache.get(fullPath)
  if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) {
    imageCacheHits += 1
    return hit.url
  }
  imageCacheMisses += 1
  let data: Buffer
  try {
    data = await readFile(fullPath)
  } catch {
    imageDataUrlCache.delete(fullPath)
    return null
  }
  const encoded = dataUrl('', data)
  if (!encoded) {
    imageDataUrlCache.delete(fullPath)
    return null
  }
  putCachedImage(fullPath, {
    url: encoded,
    size: info.size,
    mtimeMs: info.mtimeMs,
    bytes: encoded.length,
  })
  return encoded
}

const VISION_MIME = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp'])

type ImageRef =
  | { key: string; kind: 'artifact'; name: string }
  | { key: string; kind: 'path'; path: string }
  | { key: string; kind: 'db'; name: string }
  | { key: string; kind: 'channel'; channelId: string; fileId: string }

function isVisionMime(mime: string) {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (base === 'image/jpg') return true
  return VISION_MIME.has(base)
}

/** 以魔数为准。扩展名/Content-Type 把 SVG 标成 png/jpeg 时，按声明 mime 编码会把不支持的图送进视觉模型。 */
function sniffVisionMime(data: Buffer): string | null {
  if (data.length < 12) return null
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg'
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return 'image/gif'
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

function dataUrl(_mime: string, data: Buffer) {
  const base = sniffVisionMime(data)
  if (!base || data.length === 0 || data.length > MAX_TOOL_IMAGE_BYTES) return null
  return `data:${base};base64,${data.toString('base64')}`
}

function addRef(out: ImageRef[], seen: Set<string>, ref: ImageRef) {
  if (seen.has(ref.key)) return
  seen.add(ref.key)
  out.push(ref)
}

function isImagePayload(mime: string, nameOrPath: string) {
  if (mime.startsWith('image/') && isVisionMime(mime)) return isVisionImagePath(nameOrPath) || Boolean(nameOrPath)
  return !mime && isVisionImagePath(nameOrPath)
}

function collectRefsFromObject(rec: Record<string, unknown>, out: ImageRef[], seen: Set<string>) {
  if (Array.isArray(rec.artifacts)) {
    for (const item of rec.artifacts) {
      if (!item || typeof item !== 'object') continue
      const art = item as Record<string, unknown>
      const name = typeof art.name === 'string' ? art.name : ''
      const mime = String(art.mime ?? art.type ?? '')
      if (name && isImagePayload(mime, name)) {
        addRef(out, seen, { key: `art:${name}`, kind: 'artifact', name })
      }
    }
  }

  let addedChannelAttachment = false
  if (rec.channelAttachment && typeof rec.channelAttachment === 'object' && !Array.isArray(rec.channelAttachment)) {
    const att = rec.channelAttachment as Record<string, unknown>
    const channelId = typeof att.channelId === 'string' ? att.channelId.trim() : ''
    const fileId = typeof att.fileId === 'string' ? att.fileId.trim() : ''
    const mime = String(att.mime ?? '')
    if (channelId && fileId && isImagePayload(mime, fileId)) {
      addRef(out, seen, { key: `ch:${channelId}:${fileId}`, kind: 'channel', channelId, fileId })
      addedChannelAttachment = true
    }
  }

  if (!addedChannelAttachment && rec.file && typeof rec.file === 'object') {
    const file = rec.file as Record<string, unknown>
    const path = typeof file.path === 'string' ? file.path : ''
    const mime = String(file.mime ?? file.type ?? '')
    if (path && isImagePayload(mime, path)) {
      addRef(out, seen, { key: `path:${path}`, kind: 'path', path })
    }
  }

  const mime = String(rec.mime ?? rec.type ?? '')
  if (!rec.artifacts && !rec.file && !rec.channelAttachment && mime.startsWith('image/') && isVisionMime(mime)) {
    if (typeof rec.name === 'string' && rec.name) {
      addRef(out, seen, { key: `db:${basename(rec.name)}`, kind: 'db', name: basename(rec.name) })
    } else if (typeof rec.path === 'string' && rec.path) {
      addRef(out, seen, { key: `path:${rec.path}`, kind: 'path', path: rec.path })
    }
  }
}

/**
 * Codex / Pi：只提升工具**声明**的图像产出，不扫 stdout / HTML 里出现的所有路径。
 * - bash `artifacts[]`（本步收录的截图）
 * - web_fetch `file`（本次下载的图像正文）
 * - db_action `/channels/<id> action=attachment` 返回的 `result.channelAttachment` / `result.file`
 * - 顶层 `{ name|path, mime|type: image/* }`（读图工具）
 */
function collectImageRefs(detail: string): ImageRef[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(detail)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const rec = parsed as Record<string, unknown>
  const out: ImageRef[] = []
  const seen = new Set<string>()
  collectRefsFromObject(rec, out, seen)
  if (rec.result && typeof rec.result === 'object' && !Array.isArray(rec.result)) {
    collectRefsFromObject(rec.result as Record<string, unknown>, out, seen)
  }
  return out
}

async function readChannelUploadDataUrl(
  channelId: string,
  fileId: string,
  baseDir?: string,
  blob?: BlobStorePort,
): Promise<string | null> {
  const safeChannel = channelId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const safeFile = basename(fileId)
  if (!safeChannel || !safeFile || safeFile.includes('..') || safeFile.endsWith('.meta.json')) return null
  if (blob) {
    const scope = blob.isDistributed
      ? { namespace: 'channel-uploads' }
      : { namespace: 'channel-uploads', rootDir: dataPath(baseDir ?? dataHome(), 'channel-uploads') }
    const cacheKey = `blob:${getBlobInstanceId(blob)}:ch:${blob.isDistributed ? '' : (baseDir ?? '')}:${safeChannel}/${safeFile}`
    return readCachedBlobDataUrl(cacheKey, async () => {
      try {
        return await blob.get(`${safeChannel}/${safeFile}`, scope)
      } catch {
        return null
      }
    })
  }
  const full = dataPath(baseDir ?? dataHome(), 'channel-uploads', safeChannel, safeFile)
  return readCachedFileDataUrl(full)
}

async function readDbAssetDataUrl(name: string, baseDir?: string, blob?: BlobStorePort): Promise<string | null> {
  const file = basename(name)
  if (!file || file.includes('..')) return null
  const root = assetsRootPath(baseDir)
  if (blob) {
    const bid = getBlobInstanceId(blob)
    const scope = blob.isDistributed ? { namespace: 'assets' } : { namespace: 'assets', rootDir: root }
    if (isHashedAssetName(file)) {
      const casKey = `blob:${bid}:cas:${blob.isDistributed ? '' : root}:${file}`
      const hashed = await readCachedBlobDataUrl(casKey, async () => {
        try {
          return await blob.getCas(file, scope)
        } catch {
          return null
        }
      })
      if (hashed) return hashed
    }
    const namedKey = `blob:${bid}:db:${blob.isDistributed ? '' : root}:${file}`
    return readCachedBlobDataUrl(namedKey, async () => {
      try {
        return await blob.get(`name/${file}`, scope)
      } catch {
        return null
      }
    })
  }
  const candidates = [resolve(root, 'name', file)]
  if (isHashedAssetName(file)) {
    try {
      candidates.unshift(resolve(root, 'hash', hashedAssetRel(file)))
    } catch {
      /* invalid hash name */
    }
  }
  for (const path of candidates) {
    const encoded = await readCachedFileDataUrl(path)
    if (encoded) return encoded
  }
  return null
}

async function readPathImageDataUrl(path: string): Promise<string | null> {
  if (!isVisionImagePath(path) || path.includes('\0')) return null
  const full = isAbsolute(path) ? resolve(path) : resolve(process.cwd(), path)
  return readCachedFileDataUrl(full)
}

async function readArtifactDataUrl(
  sessionId: string,
  name: string,
  baseDir?: string,
  blob?: BlobStorePort,
): Promise<string | null> {
  if (blob) {
    const cacheKey = `blob:${getBlobInstanceId(blob)}:art:${blob.isDistributed ? '' : (baseDir ?? '')}:${sessionId}:${name}`
    return readCachedBlobDataUrl(cacheKey, async () => {
      const file = await readArtifactFile(sessionId, name, baseDir, blob)
      return file ? file.data : null
    })
  }
  const full = resolveArtifactFile(sessionId, name, baseDir)
  if (!full) return null
  return readCachedFileDataUrl(full)
}

async function resolveRef(
  ref: ImageRef,
  sessionId: string,
  baseDir?: string,
  blob?: BlobStorePort,
): Promise<string | null> {
  if (ref.kind === 'artifact') {
    return readArtifactDataUrl(sessionId, ref.name, baseDir, blob)
  }
  if (ref.kind === 'db') {
    return readDbAssetDataUrl(ref.name, baseDir, blob)
  }
  if (ref.kind === 'channel') {
    return readChannelUploadDataUrl(ref.channelId, ref.fileId, baseDir, blob)
  }
  return readPathImageDataUrl(ref.path)
}

function canonicalRefKey(ref: ImageRef, sessionId: string): string {
  if (ref.kind === 'artifact') return `art:${sessionId}:${ref.name}`
  if (ref.kind === 'db') return `db:${ref.name}`
  if (ref.kind === 'channel') return `ch:${ref.channelId}:${ref.fileId}`
  const resolved = isAbsolute(ref.path) ? resolve(ref.path) : resolve(process.cwd(), ref.path)
  return `path:${resolved}`
}

/**
 * 发给模型前：把该条工具结果里声明的图提升成 image_url。事件日志不改。
 * 对齐 Codex（只转发工具返回的 ImageContent）和 Pi（read 到图像才附图，bash 不扫盘）。
 * 跨消息去重：同一张图（按规范化引用键或 data URL）仅保留首次出现的位置以维持 KV-cache 前缀稳定。
 */
export async function liftToolImages(
  messages: LlmMessage[],
  sessionId: string,
  options?: { baseDir?: string; skip?: boolean; skipSeqs?: Iterable<number>; blob?: BlobStorePort },
): Promise<LlmMessage[]> {
  if (!sessionId || options?.skip) return messages
  const skipSeqs = new Set(options?.skipSeqs)
  const baseDir = options?.baseDir ?? dataHome()
  const blob = options?.blob
  const seenImages = new Set<string>()
  const out: LlmMessage[] = []
  for (const message of messages) {
    const isSkipped = skipSeqs.size > 0 && messageEventSeqs(message).some((seq) => skipSeqs.has(seq))
    if (message.role === 'user' && Array.isArray(message.content)) {
      let changed = false
      const nextParts: LlmContentPart[] = []
      for (const part of message.content) {
        if (part.type !== 'image_url') {
          nextParts.push(part)
          continue
        }
        const parsed = parseArtifactUrl(part.image_url.url)
        if (!parsed) {
          if (seenImages.has(part.image_url.url)) {
            changed = true
            continue
          }
          seenImages.add(part.image_url.url)
          nextParts.push(part)
          continue
        }
        changed = true
        if (isSkipped) continue
        const artKey = `art:${parsed.sessionId}:${parsed.name}`
        if (seenImages.has(artKey)) continue
        const hydrated = await readArtifactDataUrl(parsed.sessionId, parsed.name, baseDir, blob)
        if (hydrated) {
          if (seenImages.has(hydrated)) {
            seenImages.add(artKey)
            continue
          }
          seenImages.add(artKey)
          seenImages.add(hydrated)
          nextParts.push({ type: 'image_url', image_url: { url: hydrated } })
        }
      }
      if (!changed) {
        out.push(message)
        continue
      }
      const hasAnyImage = nextParts.some((part) => part.type === 'image_url')
      const nextContent: LlmMessage['content'] = hasAnyImage
        ? nextParts
        : nextParts
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
      out.push(stampMessageSeqs({ ...message, content: nextContent }, messageEventSeqs(message)))
      continue
    }
    if (isSkipped) {
      out.push(message)
      continue
    }
    if (message.role !== 'tool' || typeof message.content !== 'string' || !message.content) {
      out.push(message)
      continue
    }
    const refs = collectImageRefs(message.content)
    if (!refs.length) {
      out.push(message)
      continue
    }
    const images: LlmContentPart[] = []
    for (const ref of refs) {
      if (images.length >= MAX_TOOL_IMAGES) break
      const refKey = canonicalRefKey(ref, sessionId)
      if (seenImages.has(refKey)) continue
      const url = await resolveRef(ref, sessionId, baseDir, blob)
      if (!url) continue
      if (seenImages.has(url)) {
        seenImages.add(refKey)
        continue
      }
      seenImages.add(refKey)
      seenImages.add(url)
      images.push({ type: 'image_url', image_url: { url } })
    }
    if (!images.length) {
      out.push(message)
      continue
    }
    out.push(
      stampMessageSeqs(
        {
          ...message,
          content: [{ type: 'text', text: message.content }, ...images],
        },
        messageEventSeqs(message),
      ),
    )
  }
  return out
}
