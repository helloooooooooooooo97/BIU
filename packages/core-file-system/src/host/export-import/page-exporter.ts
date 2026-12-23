import { createHash } from 'node:crypto'
import { buildZipArchiveAsync, type ZipEntry } from '@biu/host-storage/zip'
import { assetNamesFromBlock, collectAssetNames } from '@biu/type-file-system/asset-ref'
import { extractDocAssets, isEditorDoc, type EditorDoc, type EditorNode } from '@biu/type-file-system/editor-doc'
import {
  BIU_ARCHIVE_FORMAT,
  BIU_ARCHIVE_LIMITS,
  BIU_ARCHIVE_MIME,
  BIU_ARCHIVE_READER_VERSION,
  BIU_ARCHIVE_SCHEMA_VERSION,
  type BiuArchiveManifest,
  type BiuJsonExportAsset,
  type BiuJsonExportEnvelope,
  type BiuManifestAsset,
  type BiuPageArchiveRecord,
  type ExportMetaHeader,
  type ExportPrintPayload,
  type ExportRecordRequest,
} from '@biu/types/archive'
import type { DbRecord } from '@biu/type-file-system'
import {
  rewriteUrlsInText,
  rewriteUrlsInValue,
  safeArchiveAssetName,
  sanitizeDownloadStem,
} from '../../shared/export-sanitize.ts'
import type { DatabaseHttpRouteContext } from '../http-routes-shared.ts'
import { renderPageMarkdown } from './markdown-renderer.ts'

export interface ExportBinaryResult {
  buffer: Buffer
  contentType: string
  filename: string
  meta: ExportMetaHeader
}

export class ExportError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ExportError'
  }
}

interface CollectedPageAsset {
  originalName: string
  archiveName: string
  archivePath: string
  originalUrl: string
  storageKind: 'cas-asset' | 'doc-asset'
  mime: string
  bytes: Buffer
  sha256: string
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function walkEditorNodesForBlockAssets(node: EditorNode | null | undefined, out: Set<string>) {
  if (!node || typeof node !== 'object') return
  const attrs = node.attrs as Record<string, unknown> | undefined
  if (attrs) {
    const kind = typeof attrs.kind === 'string' ? attrs.kind : node.type
    const plugin = typeof attrs.plugin === 'string' ? attrs.plugin : ''
    const data = attrs.data
    if (kind && data !== undefined) {
      for (const name of assetNamesFromBlock(kind, plugin, data)) out.add(name)
    }
    for (const name of collectAssetNames(attrs)) out.add(name)
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content) walkEditorNodesForBlockAssets(child, out)
  }
}

function collectPageAssetNames(args: {
  body: string
  doc: EditorDoc | null
  banner: unknown
  views: unknown
  propViews: unknown
  layouts: unknown
}): string[] {
  const names = new Set<string>()
  for (const name of collectAssetNames(args.body, args.banner, args.views, args.propViews, args.layouts)) {
    names.add(name)
  }
  if (args.doc) {
    const extracted = extractDocAssets(args.doc)
    for (const name of extracted.contentAssets) names.add(name)
    for (const block of extracted.blockAssets) {
      for (const name of block.names) names.add(name)
    }
    for (const child of args.doc.content ?? []) walkEditorNodesForBlockAssets(child, names)
  }
  return [...names]
}

function buildAssetUrlVariants(name: string): string[] {
  const encoded = encodeURIComponent(name)
  const variants = new Set<string>([
    `/api/db/file/${name}`,
    `/api/db/file/${encoded}`,
    `/api/page/file/${name}`,
    `/api/page/file/${encoded}`,
    `/api/doc/file/${name}`,
    `/api/doc/file/${encoded}`,
    `assets/${name}`,
    `assets/${encoded}`,
    `.page/assets/${name}`,
    `.page/assets/${encoded}`,
  ])
  return [...variants]
}

function buildPageReplacementMap(
  collected: readonly CollectedPageAsset[],
  prefix: 'assets/' | './assets/',
): Map<string, string> {
  const map = new Map<string, string>()
  for (const asset of collected) {
    const target = `${prefix}${asset.archiveName}`
    for (const variant of buildAssetUrlVariants(asset.originalName)) {
      map.set(variant, target)
    }
  }
  return map
}

async function loadPageSource(routeCtx: DatabaseHttpRouteContext, recordId: string) {
  const { db, assets } = routeCtx
  const path = `/pages/${recordId}`
  await db.requirePath(path, 'resource:read')
  const readRes = (await db.read(path)) as { value?: DbRecord }
  const row = readRes?.value
  if (!row) throw new ExportError(404, 'NOT_FOUND', `unknown record: ${path}`)

  const contentRes = await db.content(path)
  const body = typeof contentRes.value === 'string' ? contentRes.value : String(row.notes ?? '')
  const doc = isEditorDoc(contentRes.doc) ? contentRes.doc : null
  const format: 'doc-v1' | 'markdown' = doc ? 'doc-v1' : contentRes.format === 'doc-v1' ? 'doc-v1' : 'markdown'

  const rawTag =
    row.tag && typeof row.tag === 'object' && !Array.isArray(row.tag)
      ? (row.tag as { tags?: unknown; values?: unknown })
      : null
  const tag =
    rawTag && Array.isArray(rawTag.tags)
      ? {
          tags: rawTag.tags.map((item) => String(item)),
          values:
            rawTag.values && typeof rawTag.values === 'object' && !Array.isArray(rawTag.values)
              ? (rawTag.values as Record<string, Record<string, unknown>>)
              : {},
        }
      : null

  const meta: BiuPageArchiveRecord['meta'] = {
    title: String(row.title ?? '').trim() || 'Untitled',
    ...(typeof row.emoji === 'string' && row.emoji ? { emoji: row.emoji } : {}),
    ...(Array.isArray(row.tags) && row.tags.length ? { tags: row.tags.map((t) => String(t)) } : {}),
    ...(tag ? { tag } : {}),
    ...(row.banner !== undefined ? { banner: row.banner } : {}),
    ...(row.views !== undefined ? { views: row.views } : {}),
    ...(row.propViews !== undefined ? { propViews: row.propViews } : {}),
    ...(row.layouts !== undefined ? { layouts: row.layouts } : {}),
    ...(typeof row.createdAt === 'number' ? { createdAt: row.createdAt } : {}),
    ...(typeof row.updatedAt === 'number' ? { updatedAt: row.updatedAt } : {}),
  }

  const assetNames = collectPageAssetNames({
    body,
    doc,
    banner: meta.banner,
    views: meta.views,
    propViews: meta.propViews,
    layouts: meta.layouts,
  })

  const usedNames = new Set<string>()
  const collected: CollectedPageAsset[] = []
  const missingAssets: string[] = []
  let totalAssetBytes = 0

  for (const name of assetNames) {
    try {
      const loaded = await assets.readAny(name)
      totalAssetBytes += loaded.bytes.byteLength
      if (totalAssetBytes > BIU_ARCHIVE_LIMITS.maxExportAssetsBytes) {
        throw new ExportError(
          413,
          'EXPORT_ASSETS_TOO_LARGE',
          `导出附件总大小超过上限（${BIU_ARCHIVE_LIMITS.maxExportAssetsBytes / (1024 * 1024)} MB）`,
        )
      }
      const archiveName = safeArchiveAssetName(name, usedNames)
      collected.push({
        originalName: name,
        archiveName,
        archivePath: `assets/${archiveName}`,
        originalUrl: `/api/db/file/${encodeURIComponent(name)}`,
        storageKind: loaded.storage === 'hash' ? 'cas-asset' : 'doc-asset',
        mime: loaded.type,
        bytes: loaded.bytes,
        sha256: sha256Hex(loaded.bytes),
      })
    } catch (err) {
      if (err instanceof ExportError) throw err
      missingAssets.push(name)
    }
  }

  return {
    recordId,
    meta,
    body,
    doc,
    format,
    collected,
    missingAssets,
    totalAssetBytes,
  }
}

export async function exportPageRecord(
  routeCtx: DatabaseHttpRouteContext,
  req: ExportRecordRequest,
): Promise<ExportBinaryResult> {
  const source = await loadPageSource(routeCtx, req.recordId)
  const exportedAt = new Date().toISOString()
  const stem = sanitizeDownloadStem(source.meta.title, source.recordId)

  if (req.format === 'biu') {
    const replacements = buildPageReplacementMap(source.collected, 'assets/')
    const rewrittenBody = rewriteUrlsInText(source.body, replacements)
    const rewrittenDoc = source.doc ? rewriteUrlsInValue(source.doc, replacements) : null
    const rewrittenMeta: BiuPageArchiveRecord['meta'] = {
      ...source.meta,
      ...(source.meta.banner !== undefined ? { banner: rewriteUrlsInValue(source.meta.banner, replacements) } : {}),
      ...(source.meta.views !== undefined ? { views: rewriteUrlsInValue(source.meta.views, replacements) } : {}),
      ...(source.meta.propViews !== undefined
        ? { propViews: rewriteUrlsInValue(source.meta.propViews, replacements) }
        : {}),
      ...(source.meta.layouts !== undefined ? { layouts: rewriteUrlsInValue(source.meta.layouts, replacements) } : {}),
    }

    const record: BiuPageArchiveRecord = {
      kind: 'page',
      meta: rewrittenMeta,
      content: {
        format: source.format,
        body: rewrittenBody,
        ...(rewrittenDoc ? { doc: rewrittenDoc } : {}),
      },
    }

    const recordBuf = Buffer.from(JSON.stringify(record, null, 2), 'utf8')
    const manifestAssets: BiuManifestAsset[] = source.collected.map((a) => ({
      archivePath: a.archivePath,
      originalName: a.originalName,
      originalUrl: a.originalUrl,
      storageKind: a.storageKind,
      mime: a.mime,
      bytes: a.bytes.byteLength,
      sha256: a.sha256,
    }))

    const manifest: BiuArchiveManifest = {
      format: BIU_ARCHIVE_FORMAT,
      schemaVersion: BIU_ARCHIVE_SCHEMA_VERSION,
      minReaderVersion: BIU_ARCHIVE_READER_VERSION,
      kind: 'page',
      exportedAt,
      appVersion: '0.1.6',
      source: {
        collection: '/pages',
        recordId: source.recordId,
        title: source.meta.title,
        workspaceMode: routeCtx.activeDataLocation(),
      },
      options: {
        redacted: false,
      },
      checksums: {
        recordSha256: sha256Hex(recordBuf),
      },
      assets: manifestAssets,
    }

    const entries: ZipEntry[] = [
      { path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
      { path: 'record.json', data: recordBuf },
      ...source.collected.map((a) => ({ path: a.archivePath, data: a.bytes })),
    ]

    const buffer = await buildZipArchiveAsync(entries)
    const filename = `${stem}.biu`
    return {
      buffer,
      contentType: BIU_ARCHIVE_MIME,
      filename,
      meta: {
        format: 'biu',
        filename,
        assetCount: source.collected.length,
        missingAssets: source.missingAssets,
        redacted: false,
        truncatedTools: 0,
      },
    }
  }

  if (req.format === 'markdown') {
    const textOnly = req.options?.textOnly === true
    if (textOnly || source.collected.length === 0) {
      const record: BiuPageArchiveRecord = {
        kind: 'page',
        meta: source.meta,
        content: {
          format: source.format,
          body: source.body,
        },
      }
      const md = renderPageMarkdown(record, exportedAt)
      const filename = `${stem}.md`
      return {
        buffer: Buffer.from(md, 'utf8'),
        contentType: 'text/markdown; charset=utf-8',
        filename,
        meta: {
          format: 'markdown',
          filename,
          assetCount: 0,
          missingAssets: textOnly ? [] : source.missingAssets,
          redacted: false,
          truncatedTools: 0,
        },
      }
    }

    const replacements = buildPageReplacementMap(source.collected, './assets/')
    const rewrittenBody = rewriteUrlsInText(source.body, replacements)
    const record: BiuPageArchiveRecord = {
      kind: 'page',
      meta: source.meta,
      content: {
        format: source.format,
        body: rewrittenBody,
      },
    }
    const md = renderPageMarkdown(record, exportedAt)
    const entries: ZipEntry[] = [
      { path: 'index.md', data: Buffer.from(md, 'utf8') },
      ...source.collected.map((a) => ({ path: a.archivePath, data: a.bytes })),
    ]
    const buffer = await buildZipArchiveAsync(entries)
    const filename = `${stem}.zip`
    return {
      buffer,
      contentType: 'application/zip',
      filename,
      meta: {
        format: 'markdown',
        filename,
        assetCount: source.collected.length,
        missingAssets: source.missingAssets,
        redacted: false,
        truncatedTools: 0,
      },
    }
  }

  // format === 'json'
  const embedBase64 = req.options?.embedAssetsBase64 === true
  if (embedBase64 && source.totalAssetBytes > BIU_ARCHIVE_LIMITS.maxJsonBase64AssetsBytes) {
    throw new ExportError(
      413,
      'JSON_BASE64_TOO_LARGE',
      `附件总大小超过 JSON Base64 内嵌上限（${BIU_ARCHIVE_LIMITS.maxJsonBase64AssetsBytes / (1024 * 1024)} MB），请取消内嵌或改用 .biu 格式导出`,
    )
  }

  const jsonAssets: BiuJsonExportAsset[] = source.collected.map((a) => ({
    name: a.originalName,
    originalUrl: a.originalUrl,
    storageKind: a.storageKind,
    mime: a.mime,
    bytes: a.bytes.byteLength,
    sha256: a.sha256,
    ...(embedBase64 ? { dataBase64: a.bytes.toString('base64') } : {}),
  }))

  const envelope: BiuJsonExportEnvelope = {
    format: BIU_ARCHIVE_FORMAT,
    schemaVersion: BIU_ARCHIVE_SCHEMA_VERSION,
    exportedAt,
    kind: 'page',
    redacted: false,
    record: {
      kind: 'page',
      meta: source.meta,
      content: {
        format: source.format,
        body: source.body,
        ...(source.doc ? { doc: source.doc } : {}),
      },
    },
    assets: jsonAssets,
    missingAssets: source.missingAssets,
  }

  const filename = `${stem}.json`
  return {
    buffer: Buffer.from(JSON.stringify(envelope, null, 2), 'utf8'),
    contentType: 'application/json; charset=utf-8',
    filename,
    meta: {
      format: 'json',
      filename,
      assetCount: source.collected.length,
      missingAssets: source.missingAssets,
      redacted: false,
      truncatedTools: 0,
    },
  }
}

export async function buildPagePrintData(
  routeCtx: DatabaseHttpRouteContext,
  recordId: string,
): Promise<ExportPrintPayload> {
  const source = await loadPageSource(routeCtx, recordId)
  return {
    kind: 'page',
    exportedAt: new Date().toISOString(),
    title: source.meta.title,
    redacted: false,
    truncatedTools: 0,
    record: {
      kind: 'page',
      meta: source.meta,
      content: {
        format: source.format,
        body: source.body,
        ...(source.doc ? { doc: source.doc } : {}),
      },
    },
  }
}
