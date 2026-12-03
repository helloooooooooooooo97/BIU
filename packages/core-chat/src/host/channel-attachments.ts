import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { LlmContentPart } from '@biu/host-llm'
import { dataHome, dataPath } from '@biu/host-plugin-loader/data-dir'
import { allocateRecordId } from '@biu/type-file-system'
import type { ChannelAttachment } from '../shared/channel-types.ts'
import {
  MAX_CHANNEL_UPLOAD_BYTES,
  channelImageDataUrl,
  guessMime,
  safeJsonParse,
  type StoredUpload,
} from './channel-types.ts'

export class ChannelAttachmentStore {
  private memUploads = new Map<string, StoredUpload>()

  constructor(private useMemoryFallback: () => boolean) {}

  uploadDirForChannel(channelId: string): string {
    return dataPath(dataHome(), 'channel-uploads', channelId.replace(/[^a-zA-Z0-9_-]/g, '_'))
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

  async saveUploadAsync(
    channelId: string,
    input: { name: string; mime?: string; data: Uint8Array },
  ): Promise<ChannelAttachment> {
    const { fileId, cleanName, mime, attachment } = this.prepareUpload(channelId, input)
    if (this.useMemoryFallback()) {
      this.memUploads.set(`${channelId}\0${fileId}`, { name: cleanName, mime, data: input.data })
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

  async uploadFilePathAsync(channelId: string, fileId: string): Promise<string | null> {
    const safeId = basename(String(fileId ?? '').trim())
    if (!safeId || safeId.includes('..') || safeId.endsWith('.meta.json')) return null
    const filePath = join(this.uploadDirForChannel(channelId), safeId)
    try {
      await access(filePath)
      return filePath
    } catch {
      return null
    }
  }

  uploadFilePath(channelId: string, fileId: string): string | null {
    const safeId = basename(String(fileId ?? '').trim())
    if (!safeId || safeId.includes('..') || safeId.endsWith('.meta.json')) return null
    const filePath = join(this.uploadDirForChannel(channelId), safeId)
    return existsSync(filePath) ? filePath : null
  }

  async readUploadRaw(channelId: string, fileId: string): Promise<StoredUpload | null> {
    const safeId = basename(String(fileId ?? '').trim())
    if (!safeId || safeId.includes('..') || safeId.endsWith('.meta.json')) return null
    const mem = this.memUploads.get(`${channelId}\0${safeId}`)
    if (mem) return mem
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

  saveUpload(channelId: string, input: { name: string; mime?: string; data: Uint8Array }): ChannelAttachment {
    const { fileId, cleanName, mime, attachment } = this.prepareUpload(channelId, input)
    if (this.useMemoryFallback()) {
      this.memUploads.set(`${channelId}\0${fileId}`, { name: cleanName, mime, data: input.data })
    } else {
      const dir = this.uploadDirForChannel(channelId)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, fileId), input.data)
      writeFileSync(join(dir, `${fileId}.meta.json`), JSON.stringify({ name: cleanName, mime }), 'utf8')
    }
    return attachment
  }

  readUpload(channelId: string, fileId: string): StoredUpload | null {
    const safeId = basename(String(fileId ?? '').trim())
    if (!safeId || safeId.includes('..') || safeId.endsWith('.meta.json')) return null
    const mem = this.memUploads.get(`${channelId}\0${safeId}`)
    if (mem) return mem
    const dir = this.uploadDirForChannel(channelId)
    const filePath = join(dir, safeId)
    if (!existsSync(filePath)) return null
    const metaPath = join(dir, `${safeId}.meta.json`)
    let name = safeId
    let mime = guessMime(safeId)
    if (existsSync(metaPath)) {
      const meta = safeJsonParse<{ name?: string; mime?: string }>(readFileSync(metaPath, 'utf8'), {})
      if (meta.name) name = meta.name
      if (meta.mime) mime = meta.mime
    }
    return { name, mime, data: readFileSync(filePath) }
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
    const uploaded = await this.readUploadRaw(channelId, fileId)
    if (!uploaded) return []
    const url = channelImageDataUrl(uploaded.data)
    if (!url) return []
    return [{ type: 'image_url', image_url: { url } }]
  }
}
