import { createHash } from 'node:crypto'
import { getBlobPort } from '@biu/host-runtime/ports'
import { parseArtifactUrl, readArtifactFile } from '@biu/host-sessions/artifacts'
import { buildZipArchiveAsync, type ZipEntry } from '@biu/host-storage/zip'
import { assetNameFromUrl } from '@biu/type-file-system/asset-ref'
import {
  BIU_ARCHIVE_FORMAT,
  BIU_ARCHIVE_LIMITS,
  BIU_ARCHIVE_MIME,
  BIU_ARCHIVE_READER_VERSION,
  BIU_ARCHIVE_SCHEMA_VERSION,
  type BiuAgentArchiveRecord,
  type BiuArchiveManifest,
  type BiuJsonExportAsset,
  type BiuJsonExportEnvelope,
  type BiuManifestAsset,
  type ExportPrintPayload,
  type ExportRecordRequest,
} from '@biu/types/archive'
import type { SessionEvent, SessionRecord } from '@biu/types/session'
import {
  rewriteUrlsInValue,
  safeArchiveAssetName,
  sanitizeDownloadStem,
  sanitizeSessionConfig,
  sanitizeSessionEventsForExport,
  sanitizeSessionProjectHint,
} from '../../shared/export-sanitize.ts'
import type { DatabaseHttpRouteContext } from '../http-routes-shared.ts'
import { renderAgentMarkdown } from './markdown-renderer.ts'
import { ExportError, type ExportBinaryResult } from './page-exporter.ts'

interface CollectedAgentAsset {
  originalName: string
  archiveName: string
  archivePath: string
  originalUrl: string
  urlAliases: string[]
  storageKind: 'artifact' | 'cas-asset' | 'doc-asset'
  mime: string
  bytes: Buffer
  sha256: string
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

const ARTIFACT_URL_SCAN_RE = /\/api\/agents\/[^/?#\s"')<>]+\/artifacts\/[^/?#\s"')<>]+/g
const DB_FILE_URL_SCAN_RE = /\/api\/(?:db|page|doc)\/file\/[^/?#\s"')<>]+/g

function scanAgentEventUrls(events: readonly SessionEvent[]): {
  artifactUrls: Set<string>
  dbFileUrls: Set<string>
} {
  const artifactUrls = new Set<string>()
  const dbFileUrls = new Set<string>()

  const scanText = (text: unknown) => {
    if (typeof text !== 'string' || !text) return
    for (const match of text.matchAll(ARTIFACT_URL_SCAN_RE)) {
      if (match[0]) artifactUrls.add(match[0])
    }
    for (const match of text.matchAll(DB_FILE_URL_SCAN_RE)) {
      if (match[0]) dbFileUrls.add(match[0])
    }
  }

  for (const ev of events) {
    if (ev.type === 'user/message') {
      scanText(ev.text)
      for (const img of ev.images ?? []) {
        scanText(img.url)
      }
    } else if (ev.type === 'assistant/message') {
      scanText(ev.text)
      for (const tc of ev.tool_calls ?? []) scanText(tc.arguments)
    } else if (ev.type === 'assistant/chunk') {
      scanText(ev.text)
    } else if (ev.type === 'tool/call') {
      scanText(ev.arguments)
    } else if (ev.type === 'tool/result') {
      scanText(ev.detail)
    } else if (ev.type === 'system/prompt' || ev.type === 'system/compact') {
      scanText(ev.text)
    }
  }

  return { artifactUrls, dbFileUrls }
}

type SessionsLike = {
  get: (id: string) => Promise<SessionRecord | undefined>
  inWorkspace?: (id: string) => boolean
  inWorkspaceAsync?: (id: string) => Promise<boolean>
}

async function resolveVisibleSession(routeCtx: DatabaseHttpRouteContext, recordId: string): Promise<SessionRecord> {
  const { ctx, db } = routeCtx
  if (db.collection('/agents')) {
    await db.requirePath(`/agents/${recordId}`, 'resource:read')
  }
  const sessions = ctx.get('sessions') as SessionsLike | undefined
  if (!sessions) {
    throw new ExportError(503, 'SESSIONS_UNAVAILABLE', 'Agent 会话服务不可用')
  }
  const record = await sessions.get(recordId)
  if (!record) {
    throw new ExportError(404, 'NOT_FOUND', `unknown record: /agents/${recordId}`)
  }
  const inWorkspace =
    typeof sessions.inWorkspaceAsync === 'function'
      ? await sessions.inWorkspaceAsync(recordId)
      : typeof sessions.inWorkspace === 'function'
        ? sessions.inWorkspace(recordId)
        : true
  if (!inWorkspace) {
    throw new ExportError(404, 'NOT_FOUND', `unknown record: /agents/${recordId}`)
  }
  return record
}

function buildAgentReplacementMap(
  collected: readonly CollectedAgentAsset[],
  prefix: 'assets/' | './assets/',
): Map<string, string> {
  const map = new Map<string, string>()
  for (const asset of collected) {
    const target = `${prefix}${asset.archiveName}`
    map.set(asset.originalUrl, target)
    for (const alias of asset.urlAliases) {
      map.set(alias, target)
    }
  }
  return map
}

async function loadAgentSource(
  routeCtx: DatabaseHttpRouteContext,
  recordId: string,
  opts: { includeRawToolOutput?: boolean } = {},
) {
  const { ctx, db, assets } = routeCtx
  const includeRawToolOutput = opts.includeRawToolOutput === true
  const session = await resolveVisibleSession(routeCtx, recordId)
  const sanitizedConfig = sanitizeSessionConfig(session.config)
  const projectHint = sanitizeSessionProjectHint(session.project)
  const { events: sanitizedEvents, truncatedTools } = sanitizeSessionEventsForExport(session.events ?? [], {
    includeRawToolOutput,
  })

  const title =
    (typeof sanitizedConfig.title === 'string' && sanitizedConfig.title.trim()) ||
    session.config?.title?.trim() ||
    session.id

  const { artifactUrls, dbFileUrls } = scanAgentEventUrls(sanitizedEvents)
  const blob = getBlobPort(ctx)
  const usedNames = new Set<string>()
  const collected: CollectedAgentAsset[] = []
  const missingAssets: string[] = []
  const seenArtifactKeys = new Map<string, CollectedAgentAsset>()
  const seenDbAssetNames = new Map<string, CollectedAgentAsset>()
  let totalAssetBytes = 0

  for (const rawUrl of artifactUrls) {
    const parsed = parseArtifactUrl(rawUrl)
    if (!parsed) continue
    // Only allow artifacts belonging to this agent (or readable in workspace)
    if (parsed.agentId !== recordId) {
      try {
        await resolveVisibleSession(routeCtx, parsed.agentId)
      } catch {
        missingAssets.push(rawUrl)
        continue
      }
    }
    const key = `${parsed.agentId}/${parsed.name}`
    const existing = seenArtifactKeys.get(key)
    if (existing) {
      if (!existing.urlAliases.includes(rawUrl)) existing.urlAliases.push(rawUrl)
      continue
    }
    const loaded = await readArtifactFile(parsed.agentId, parsed.name, undefined, blob)
    if (!loaded) {
      missingAssets.push(rawUrl)
      continue
    }
    totalAssetBytes += loaded.data.byteLength
    if (totalAssetBytes > BIU_ARCHIVE_LIMITS.maxExportAssetsBytes) {
      throw new ExportError(
        413,
        'EXPORT_ASSETS_TOO_LARGE',
        `导出附件总大小超过上限（${BIU_ARCHIVE_LIMITS.maxExportAssetsBytes / (1024 * 1024)} MB）`,
      )
    }
    const archiveName = safeArchiveAssetName(parsed.name, usedNames)
    const canonicalUrl = `/api/agents/${encodeURIComponent(parsed.agentId)}/artifacts/${encodeURIComponent(parsed.name)}`
    const aliases = [...new Set([rawUrl, canonicalUrl, `/api/agents/${parsed.agentId}/artifacts/${parsed.name}`])]
    const item: CollectedAgentAsset = {
      originalName: parsed.name,
      archiveName,
      archivePath: `assets/${archiveName}`,
      originalUrl: canonicalUrl,
      urlAliases: aliases,
      storageKind: 'artifact',
      mime: loaded.mime,
      bytes: loaded.data,
      sha256: sha256Hex(loaded.data),
    }
    seenArtifactKeys.set(key, item)
    collected.push(item)
  }

  for (const rawUrl of dbFileUrls) {
    const assetName = assetNameFromUrl(rawUrl)
    if (!assetName) continue
    const existing = seenDbAssetNames.get(assetName)
    if (existing) {
      if (!existing.urlAliases.includes(rawUrl)) existing.urlAliases.push(rawUrl)
      continue
    }
    // Security check (S8): verify caller actually has resource:read on cross-referenced /api/db/file/* assets
    try {
      await db.requireAssetAsync(assetName, 'resource:read')
    } catch {
      missingAssets.push(rawUrl)
      continue
    }
    try {
      const loaded = await assets.readAny(assetName)
      totalAssetBytes += loaded.bytes.byteLength
      if (totalAssetBytes > BIU_ARCHIVE_LIMITS.maxExportAssetsBytes) {
        throw new ExportError(
          413,
          'EXPORT_ASSETS_TOO_LARGE',
          `导出附件总大小超过上限（${BIU_ARCHIVE_LIMITS.maxExportAssetsBytes / (1024 * 1024)} MB）`,
        )
      }
      const archiveName = safeArchiveAssetName(assetName, usedNames)
      const encoded = encodeURIComponent(assetName)
      const canonicalUrl = `/api/db/file/${encoded}`
      const aliases = [
        ...new Set([
          rawUrl,
          canonicalUrl,
          `/api/db/file/${assetName}`,
          `/api/page/file/${assetName}`,
          `/api/page/file/${encoded}`,
          `/api/doc/file/${assetName}`,
          `/api/doc/file/${encoded}`,
        ]),
      ]
      const item: CollectedAgentAsset = {
        originalName: assetName,
        archiveName,
        archivePath: `assets/${archiveName}`,
        originalUrl: canonicalUrl,
        urlAliases: aliases,
        storageKind: loaded.storage === 'hash' ? 'cas-asset' : 'doc-asset',
        mime: loaded.type,
        bytes: loaded.bytes,
        sha256: sha256Hex(loaded.bytes),
      }
      seenDbAssetNames.set(assetName, item)
      collected.push(item)
    } catch (err) {
      if (err instanceof ExportError) throw err
      missingAssets.push(rawUrl)
    }
  }

  const baseRecord: BiuAgentArchiveRecord = {
    kind: 'agent',
    version: session.version || 1,
    meta: {
      title,
      ...(session.mascot ? { mascot: { ...session.mascot } } : {}),
      ...(projectHint ? { projectHint } : {}),
      config: sanitizedConfig,
    },
    events: sanitizedEvents as unknown as Array<Record<string, unknown>>,
  }

  return {
    recordId,
    title,
    baseRecord,
    collected,
    missingAssets,
    totalAssetBytes,
    truncatedTools,
    includeRawToolOutput,
  }
}

export async function exportAgentRecord(
  routeCtx: DatabaseHttpRouteContext,
  req: ExportRecordRequest,
): Promise<ExportBinaryResult> {
  const source = await loadAgentSource(routeCtx, req.recordId, {
    includeRawToolOutput: req.options?.includeRawToolOutput === true,
  })
  const exportedAt = new Date().toISOString()
  const stem = sanitizeDownloadStem(source.title, source.recordId)

  if (req.format === 'biu') {
    const replacements = buildAgentReplacementMap(source.collected, 'assets/')
    const rewrittenEvents = rewriteUrlsInValue(source.baseRecord.events, replacements)
    const record: BiuAgentArchiveRecord = {
      ...source.baseRecord,
      events: rewrittenEvents,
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
      kind: 'agent',
      exportedAt,
      appVersion: '0.1.6',
      source: {
        collection: '/agents',
        recordId: source.recordId,
        title: source.title,
        workspaceMode: routeCtx.activeDataLocation(),
      },
      options: {
        redacted: true,
        includeRawToolOutput: source.includeRawToolOutput,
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
        redacted: true,
        truncatedTools: source.truncatedTools,
      },
    }
  }

  if (req.format === 'markdown') {
    const textOnly = req.options?.textOnly === true
    if (textOnly || source.collected.length === 0) {
      const md = renderAgentMarkdown(source.baseRecord, {
        exportedAt,
        redacted: true,
        includeRawToolOutput: source.includeRawToolOutput,
      })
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
          redacted: true,
          truncatedTools: source.truncatedTools,
        },
      }
    }

    const replacements = buildAgentReplacementMap(source.collected, './assets/')
    const rewrittenRecord: BiuAgentArchiveRecord = {
      ...source.baseRecord,
      events: rewriteUrlsInValue(source.baseRecord.events, replacements),
    }
    const md = renderAgentMarkdown(rewrittenRecord, {
      exportedAt,
      redacted: true,
      includeRawToolOutput: source.includeRawToolOutput,
    })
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
        redacted: true,
        truncatedTools: source.truncatedTools,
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
    kind: 'agent',
    redacted: true,
    includeRawToolOutput: source.includeRawToolOutput,
    record: source.baseRecord,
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
      redacted: true,
      truncatedTools: source.truncatedTools,
    },
  }
}

export async function buildAgentPrintData(
  routeCtx: DatabaseHttpRouteContext,
  recordId: string,
  includeRawToolOutput = false,
): Promise<ExportPrintPayload> {
  const source = await loadAgentSource(routeCtx, recordId, { includeRawToolOutput })
  return {
    kind: 'agent',
    exportedAt: new Date().toISOString(),
    title: source.title,
    redacted: true,
    includeRawToolOutput: source.includeRawToolOutput,
    truncatedTools: source.truncatedTools,
    record: source.baseRecord,
  }
}
