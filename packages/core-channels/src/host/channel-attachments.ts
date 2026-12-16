import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { LlmContentPart } from '@biu/host-llm'
import { dataHome } from '@biu/host-runtime/data-paths'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { dataPath } from '@biu/host-storage/data-dir'
import { allocateRecordId } from '@biu/type-file-system'
import type { ChannelAttachment } from '../shared/channel-types.ts'
import {
  MAX_CHANNEL_UPLOAD_BYTES,
  channelImageDataUrl,
  guessMime,
  safeJsonParse,
  type StoredUpload,
} from './channel-types.ts'

const MAX_MEM_UPLOADS = 128
const MAX_MEM_UPLOAD_BYTES = 64 * 1024 * 1024

function sanitizeChannelId(channelId: string): string {
  return channelId.replace(/[^a-zA-Z0-9_-]/g, '_')
}

export class ChannelAttachmentStore {
  private memUploads = new Map<string, StoredUpload>()
  private memUploadBytes = 0

  constructor(
    private useMemoryFallback: () => boolean,
    private blob?: BlobStorePort | (() => BlobStorePort | undefined),
  ) {}

  private resolveBlob(): BlobStorePort | undefined {
    return typeof this.blob === 'function' ? this.blob() : this.blob
  }

  private blobScope(blob: BlobStorePort): { namespace: 'channel-uploads'; rootDir?: string } {
    return blob.isDistributed
      ? { namespace: 'channel-uploads' }
      : { namespace: 'channel-uploads', rootDir: dataPath(dataHome(), 'channel-uploads') }
  }

  clearMemoryUploads(): void {
    this.memUploads.clear()
    this.memUploadBytes = 0
  }

  getMemUploadCacheStats(): { size: number; maxSize: number; bytes: number; maxBytes: number } {
    return {
      size: this.memUploads.size,
      maxSize: MAX_MEM_UPLOADS,
      bytes: this.memUploadBytes,
      maxBytes: MAX_MEM_UPLOAD_BYTES,
    }
  }

  private setMemUpload(key: string, entry: StoredUpload): void {
    const prev = this.memUploads.get(key)
    if (prev) {
      this.memUploadBytes = Math.max(0, this.memUploadBytes - prev.data.byteLength)
      this.memUploads.delete(key)
    }
    const nextSize = entry.data.byteLength
    while (
      this.memUploads.size >= MAX_MEM_UPLOADS ||
      (this.memUploads.size > 0 && this.memUploadBytes + nextSize > MAX_MEM_UPLOAD_BYTES)
    ) {
      const first = this.memUploads.entries().next()
      if (first.done) break
      const [oldestKey, oldest] = first.value
      this.memUploadBytes = Math.max(0, this.memUploadBytes - oldest.data.byteLength)
      this.memUploads.delete(oldestKey)
    }
    this.memUploads.set(key, entry)
    this.memUploadBytes += nextSize
  }

  uploadDirForChannel(channelId: string): string {
    return dataPath(dataHome(), 'channel-uploads', sanitizeChannelId(channelId))
  }

  private prepareUpload(
    channelId: string,
    input: { name: string; mime?: string; data: Uint8Array },
  ): { fileId: string; cleanName: string; mime: string; attachment: ChannelAttachment } {
    if (!input.data || input.data.byteLength === 0) throw new Error('文件内容不能为空')
    if (input.data.byteLength > MAX_CHANNEL_UPLOAD_BYTES) throw new Error('file too large')
    const rawName = basename(String(input.name || 'attachment.bin')).replace(/[\r\n\0/\\]+/g, '_').trim() || 'attachment.bin'
    const cleanName = rawName.slice(0, 140)
    const mime = guessMime(cleanName, input.mime)
    const ext = extname(cleanName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12)
    const fileId = `${allocateRecordId()}${ext}`
    const kind: 'image' | 'file' = mime.startsWith('image/') ? 'image' : 'file'
    return {
      fileId,
      cleanName,
      mime,
      attachment: {
        id: fileId,
        name: cleanName,
        mime,
        size: input.data.byteLength,
        url: `/api/channels/${encodeURIComponent(channelId)}/uploads/${encodeURIComponent(fileId)}`,
        kind,
      },
    }
  }

  async saveUpload(
    channelId: string,
    input: { name: string; mime?: string; data: Uint8Array },
  ): Promise<ChannelAttachment> {
    const { fileId, cleanName, mime, attachment } = this.prepareUpload(channelId, input)
    const blob = this.resolveBlob()
    if (blob) {
      const safeChannel = sanitizeChannelId(channelId)
      const scope = this.blobScope(blob)
      await Promise.all([
        blob.put(`${safeChannel}/${fileId}`, input.data, { contentType: mime, ...scope }),
        blob.put(`${safeChannel}/${fileId}.meta.json`, JSON.stringify({ name: cleanName, mime }), {
          contentType: 'application/json',
          ...scope,
        }),
      ])
    } else if (this.useMemoryFallback()) {
      this.setMemUpload(`${channelId}\0${fileId}`, { name: cleanName, mime, data: input.data })
    } else if (getRuntimeCapabilities().isCloudMode) {
      throw new Error('BlobStorePort is required for channel uploads in cloud mode')
    } else {
      const dir = this.uploadDirForChannel(channelId)
      await mkdir(dir, { recursive: true })
      await Promise.all([
        writeFile(join(dir, fileId), input.data),
        writeFile(join(dir, `${fileId}.meta.json`), JSON.stringify({ name: cleanName, mime }), 'utf8'),
      ])
    }
    return attachment
  }

  async uploadFilePath(channelId: string, fileId: string): Promise<string | null> {
    const safeId = basename(String(fileId ?? '').trim())
    if (!safeId || safeId.includes('..') || safeId.endsWith('.meta.json')) return null
    const blob = this.resolveBlob()
    if (!getRuntimeCapabilities().allowLocalDiskState || blob?.isDistributed) return null
    const filePath = join(this.uploadDirForChannel(channelId), safeId)
    try {
      await access(filePath)
      return filePath
    } catch {
      return null
    }
  }

  async readUpload(channelId: string, fileId: string): Promise<StoredUpload | null> {
    const safeId = basename(String(fileId ?? '').trim())
    if (!safeId || safeId.includes('..') || safeId.endsWith('.meta.json')) return null
    const mem = this.memUploads.get(`${channelId}\0${safeId}`)
    if (mem) return mem
    const blob = this.resolveBlob()
    if (blob) {
      const safeChannel = sanitizeChannelId(channelId)
      const scope = this.blobScope(blob)
      const data = await blob.get(`${safeChannel}/${safeId}`, scope)
      if (!data) return null
      let name = safeId
      let mime = guessMime(safeId)
      try {
        const rawMeta = await blob.get(`${safeChannel}/${safeId}.meta.json`, scope)
        if (rawMeta) {
          const meta = safeJsonParse<{ name?: string; mime?: string }>(rawMeta.toString('utf8'), {})
          if (meta.name) name = meta.name
          if (meta.mime) mime = meta.mime
        }
      } catch {
        /* optional metadata sidecar */
      }
      return { name, mime, data }
    }
    if (!getRuntimeCapabilities().allowLocalDiskState) return null
    const dir = this.uploadDirForChannel(channelId)
    const filePath = join(dir, safeId)
    let data: Uint8Array
    try {
      data = await readFile(filePath)
    } catch {
      return null
    }
    const metaPath = join(dir, `${safeId}.meta.json`)
    let name = safeId
    let mime = guessMime(safeId)
    try {
      const rawMeta = await readFile(metaPath, 'utf8')
      const meta = safeJsonParse<{ name?: string; mime?: string }>(rawMeta, {})
      if (meta.name) name = meta.name
      if (meta.mime) mime = meta.mime
    } catch {
      /* optional metadata sidecar */
    }
    return { name, mime, data }
  }

  async extractToolChannelImageParts(toolOutput: unknown): Promise<LlmContentPart[]> {
    if (!toolOutput || typeof toolOutput !== 'object' || Array.isArray(toolOutput)) return []
    const outer = toolOutput as Record<string, unknown>
    const inner =
      outer.result && typeof outer.result === 'object' && !Array.isArray(outer.result)
        ? (outer.result as Record<string, unknown>)
        : outer
    const att = inner.channelAttachment
    if (!att || typeof att !== 'object' || Array.isArray(att)) return []
    const rec = att as { channelId?: unknown; fileId?: unknown }
    const channelId = String(rec.channelId ?? '').trim()
    const fileId = String(rec.fileId ?? '').trim()
    if (!channelId || !fileId) return []
    const uploaded = await this.readUpload(channelId, fileId)
    if (!uploaded) return []
    const url = channelImageDataUrl(uploaded.data)
    if (!url) return []
    return [{ type: 'image_url', image_url: { url } }]
  }
}
