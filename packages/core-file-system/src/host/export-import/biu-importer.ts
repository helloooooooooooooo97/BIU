import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { getAccountPort, getBlobPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { artifactsDir, persistDroppedFile } from '@biu/host-sessions/artifacts'
import { parseZipArchiveAsync, type ZipParseOptions } from '@biu/host-storage/zip'
import { allocateRecordId, emptySchemaValue, isAssetFileName, type DbRecord } from '@biu/type-file-system'
import { isEditorDoc } from '@biu/type-file-system/editor-doc'
import {
  BIU_ARCHIVE_LIMITS,
  BIU_ARCHIVE_READER_VERSION,
  biuArchiveManifestSchema,
  biuArchiveRecordSchema,
  checkBiuManifestCompatibility,
  type BiuAgentArchiveRecord,
  type BiuArchiveManifest,
  type BiuImportResponse,
  type BiuPageArchiveRecord,
} from '@biu/types/archive'
import {
  SESSION_FORMAT_VERSION,
  normalizeSessionConfig,
  type SessionConfig,
  type SessionEvent,
  type SessionRecord,
} from '@biu/types/session'
import {
  rewriteUrlsInText,
  rewriteUrlsInValue,
  safeArchiveAssetName,
  sanitizePickTags,
  sanitizeSecretText,
  sanitizeSessionConfig,
} from '../../shared/export-sanitize.ts'
import type { DatabaseHttpRouteContext } from '../http-routes-shared.ts'
import { ExportError } from './page-exporter.ts'

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

export function isAllowedBiuArchivePath(normalizedPath: string): boolean {
  if (normalizedPath === 'manifest.json' || normalizedPath === 'record.json') return true
  if (!normalizedPath.startsWith('assets/')) return false
  const rest = normalizedPath.slice('assets/'.length)
  if (!rest || rest.includes('/')) return false
  return isAssetFileName(rest)
}

export const BIU_ZIP_PARSE_OPTIONS: ZipParseOptions = {
  maxArchiveBytes: BIU_ARCHIVE_LIMITS.maxArchiveBytes,
  maxEntries: BIU_ARCHIVE_LIMITS.maxEntries,
  maxEntryBytes: BIU_ARCHIVE_LIMITS.maxEntryBytes,
  maxTotalBytes: BIU_ARCHIVE_LIMITS.maxTotalUncompressedBytes,
  bombMinEntryBytes: BIU_ARCHIVE_LIMITS.bombMinEntryBytes,
  maxCompressionRatio: BIU_ARCHIVE_LIMITS.maxCompressionRatio,
  rejectSymlinks: true,
  allowPath: isAllowedBiuArchivePath,
}

function parseJsonStrict(buf: Buffer, label: string): unknown {
  try {
    return JSON.parse(buf.toString('utf8')) as unknown
  } catch {
    throw new ExportError(400, 'INVALID_ARCHIVE_JSON', `${label} 不是合法的 JSON`)
  }
}

async function cleanupImportedArtifacts(
  agentId: string,
  writtenNames: readonly string[],
  blob: ReturnType<typeof getBlobPort>,
): Promise<void> {
  if (blob) {
    const scope = blob.isDistributed
      ? { namespace: `artifacts/${agentId}` }
      : { namespace: `artifacts/${agentId}`, rootDir: artifactsDir(agentId) }
    for (const name of writtenNames) {
      await blob.delete?.(name, scope).catch(() => undefined)
    }
    return
  }
  await rm(artifactsDir(agentId), { recursive: true, force: true }).catch(() => undefined)
}

async function importPageArchive(
  routeCtx: DatabaseHttpRouteContext,
  manifest: BiuArchiveManifest,
  record: BiuPageArchiveRecord,
  entryMap: Map<string, Buffer>,
): Promise<BiuImportResponse> {
  const { db, assets, tags } = routeCtx
  const warnings: string[] = []

  // Enforce create permission BEFORE writing any assets
  await db.requirePath('/pages', 'resource:create')

  // Filter tags against currently existing workspace tag definitions
  if (tags.hasSqlDriver()) await tags.ensureListCachedAsync()
  let filteredTag = emptySchemaValue()
  if (record.meta.tag && Array.isArray(record.meta.tag.tags) && record.meta.tag.tags.length > 0) {
    const keptTags: string[] = []
    const keptValues: Record<string, Record<string, unknown>> = {}
    for (const tagId of record.meta.tag.tags) {
      const def = tags.get(tagId)
      if (!def) {
        warnings.push(`跳过当前空间不存在的标签：${tagId}`)
        continue
      }
      keptTags.push(tagId)
      if (record.meta.tag.values?.[tagId]) {
        keptValues[tagId] = { ...record.meta.tag.values[tagId] }
      }
    }
    if (keptTags.length > 0) {
      filteredTag = { tags: keptTags, values: keptValues }
    }
  }

  const title = String(record.meta.title ?? '').trim() || 'Untitled'
  // Always allocate a brand-new ID (never pass old recordId, never set parentId/dependsOn)
  const createPayload: Record<string, unknown> = {
    title,
    ...(record.meta.emoji ? { emoji: record.meta.emoji } : {}),
    ...(filteredTag.tags.length ? { tag: filteredTag } : {}),
    parentId: null,
    dependsOn: [],
  }
  const createdRes = (await db.create('/pages', createPayload)) as {
    items?: Array<{ value?: DbRecord }>
  }
  const created = createdRes?.items?.[0]?.value
  if (!created?.id) {
    throw new ExportError(500, 'IMPORT_CREATE_FAILED', '创建导入页面失败')
  }
  const newPageId = String(created.id)

  // Persist assets and build rewrite replacement map
  const replacements = new Map<string, string>()
  const docNameReplacements = new Map<string, string>()
  const usedDocNames = new Set<string>()
  let importedAssets = 0

  for (const assetMeta of manifest.assets) {
    const bytes = entryMap.get(assetMeta.archivePath)
    if (!bytes) continue
    if (assetMeta.storageKind === 'doc-asset') {
      const safeOrig = safeArchiveAssetName(assetMeta.originalName, usedDocNames, '.json')
      const uniqueName = `${newPageId}-${safeOrig}`
      const stored = await assets.writeDoc(uniqueName, bytes)
      await tags.putAttachmentAsync({
        name: stored.name,
        etag: stored.etag,
        mime: assetMeta.mime,
        bytes: stored.bytes,
        kind: 'doc',
        storage: 'name',
      })
      db.rememberAssetUploader(stored.name)
      replacements.set(assetMeta.archivePath, stored.href)
      replacements.set(`./${assetMeta.archivePath}`, stored.href)
      replacements.set(assetMeta.originalUrl, stored.href)
      docNameReplacements.set(assetMeta.archivePath, stored.name)
      docNameReplacements.set(`./${assetMeta.archivePath}`, stored.name)
      docNameReplacements.set(assetMeta.originalUrl, stored.name)
      docNameReplacements.set(assetMeta.originalName, stored.name)
      importedAssets += 1
    } else {
      const safeOrig = safeArchiveAssetName(assetMeta.originalName, new Set(), '.bin')
      const stored = await assets.write(safeOrig, bytes)
      await tags.putAttachmentAsync({
        name: stored.name,
        etag: stored.etag,
        mime: assetMeta.mime,
        bytes: stored.bytes,
        kind: 'asset',
        storage: 'hash',
      })
      db.rememberAssetUploader(stored.name)
      replacements.set(assetMeta.archivePath, stored.href)
      replacements.set(`./${assetMeta.archivePath}`, stored.href)
      replacements.set(assetMeta.originalUrl, stored.href)
      importedAssets += 1
    }
  }

  // Rewrite body, doc, banner, views, propViews, layouts
  const rewrittenBody = rewriteUrlsInText(record.content.body ?? '', replacements)
  const rawRewrittenDoc = record.content.doc ? rewriteUrlsInValue(record.content.doc, replacements) : null
  const rewrittenDoc = isEditorDoc(rawRewrittenDoc) ? rawRewrittenDoc : null

  const metaPatch: Record<string, unknown> = {}
  if (record.meta.banner != null) {
    metaPatch.banner = rewriteUrlsInValue(record.meta.banner, replacements)
  }
  if (record.meta.views != null) {
    metaPatch.views = rewriteUrlsInValue(
      record.meta.views,
      docNameReplacements.size ? docNameReplacements : replacements,
    )
  }
  if (record.meta.propViews != null) {
    metaPatch.propViews = rewriteUrlsInValue(
      record.meta.propViews,
      docNameReplacements.size ? docNameReplacements : replacements,
    )
  }
  if (record.meta.layouts != null) {
    metaPatch.layouts = rewriteUrlsInValue(
      record.meta.layouts,
      docNameReplacements.size ? docNameReplacements : replacements,
    )
  }
  if (Object.keys(metaPatch).length > 0) {
    await db.update(`/pages/${newPageId}`, metaPatch)
  }

  await db.writeContent(
    `/pages/${newPageId}`,
    rewrittenBody,
    undefined,
    rewrittenDoc ? { doc: rewrittenDoc, force: true, skipRevision: true } : { force: true, skipRevision: true },
  )

  return {
    ok: true,
    kind: 'page',
    collection: '/pages',
    recordId: newPageId,
    title,
    importedAssets,
    warnings,
  }
}

type SessionsImportLike = {
  get: (id: string) => Promise<SessionRecord | undefined>
  replace: (record: SessionRecord) => Promise<SessionRecord>
}

async function assertCanCreateAgent(routeCtx: DatabaseHttpRouteContext): Promise<void> {
  const { ctx, db } = routeCtx
  if (db.collection('/agents')) {
    await db.requirePath('/agents', 'resource:create')
    return
  }
  const account = getAccountPort(ctx) as
    | (ReturnType<typeof getAccountPort> & {
        authorization?: {
          currentActorAsync?: () => Promise<{ accountId: string; workspaceId: string } | null>
          requireCurrentAsync?: (
            action: string,
            resource: { type: 'collection'; workspaceId: string; collection: string },
          ) => Promise<void>
        }
      })
    | undefined
  const auth = account?.authorization
  if (auth?.currentActorAsync && auth?.requireCurrentAsync) {
    const actor = await auth.currentActorAsync()
    if (!actor) {
      if (getRuntimeCapabilities().isMultiTenant) {
        throw new ExportError(403, 'FORBIDDEN', 'permission denied: UNAUTHENTICATED')
      }
      return
    }
    await auth.requireCurrentAsync('resource:create', {
      type: 'collection',
      workspaceId: actor.workspaceId,
      collection: '/agents',
    })
  }
}

function normalizeImportedEvents(
  rawEvents: readonly Record<string, unknown>[],
  replacements: ReadonlyMap<string, string>,
  now: number,
): SessionEvent[] {
  const out: SessionEvent[] = []
  let hasOpen = false

  for (const item of rawEvents) {
    if (!item || typeof item !== 'object') continue
    const type = typeof item.type === 'string' ? item.type : ''
    if (!type) continue
    const ts = typeof item.ts === 'number' && Number.isFinite(item.ts) && item.ts > 0 ? item.ts : now

    if (type === 'session/open') {
      if (hasOpen) continue
      hasOpen = true
      out.push({ type: 'session/open', version: SESSION_FORMAT_VERSION, seq: 0, ts })
      continue
    }

    if (type === 'user/message') {
      const rawText = typeof item.text === 'string' ? item.text : ''
      const rewrittenText = rewriteUrlsInText(sanitizeSecretText(sanitizePickTags(rawText)), replacements)
      const kind = item.kind === 'inject' || item.kind === 'steer' ? item.kind : 'wake'
      const rawImages = Array.isArray(item.images) ? (item.images as Array<Record<string, unknown>>) : []
      const images = rawImages
        .filter((img) => img && typeof img.url === 'string')
        .map((img) => ({
          name: String(img.name ?? 'image'),
          mime: String(img.mime ?? 'image/png'),
          url: rewriteUrlsInText(String(img.url), replacements),
          // Explicitly drop `path` so imported sessions never point to exporter's local filesystem
        }))
      out.push({
        type: 'user/message',
        seq: out.length,
        ts,
        kind,
        text: rewrittenText,
        ...(images.length ? { images } : {}),
      })
      continue
    }

    if (type === 'assistant/message') {
      const rewrittenText = rewriteUrlsInText(
        sanitizeSecretText(typeof item.text === 'string' ? item.text : ''),
        replacements,
      )
      const toolCalls = Array.isArray(item.tool_calls)
        ? (item.tool_calls as Array<Record<string, unknown>>)
            .filter((tc) => tc && typeof tc.id === 'string' && typeof tc.name === 'string')
            .map((tc) => ({
              id: String(tc.id),
              name: String(tc.name),
              arguments: rewriteUrlsInText(sanitizeSecretText(String(tc.arguments ?? '')), replacements),
            }))
        : undefined
      out.push({
        type: 'assistant/message',
        seq: out.length,
        ts,
        text: rewrittenText,
        ...(toolCalls?.length ? { tool_calls: toolCalls } : {}),
      })
      continue
    }

    if (type === 'tool/call') {
      out.push({
        type: 'tool/call',
        seq: out.length,
        ts,
        id: String(item.id ?? `tc_${out.length}`),
        name: String(item.name ?? 'tool'),
        arguments: rewriteUrlsInText(sanitizeSecretText(String(item.arguments ?? '')), replacements),
      })
      continue
    }

    if (type === 'tool/result') {
      out.push({
        type: 'tool/result',
        seq: out.length,
        ts,
        id: String(item.id ?? `tc_${out.length}`),
        name: String(item.name ?? 'tool'),
        ok: item.ok !== false,
        detail: rewriteUrlsInText(sanitizeSecretText(String(item.detail ?? '')), replacements),
      })
      continue
    }

    if (type === 'system/prompt' || type === 'system/compact') {
      out.push({
        type,
        seq: out.length,
        ts,
        text: rewriteUrlsInText(sanitizeSecretText(String(item.text ?? '')), replacements),
      })
      continue
    }

    if (type === 'turn/start') {
      out.push({
        type: 'turn/start',
        seq: out.length,
        ts,
        turn: typeof item.turn === 'number' && Number.isFinite(item.turn) ? Math.max(1, Math.floor(item.turn)) : 1,
      })
      continue
    }

    if (type === 'turn/end') {
      out.push({
        type: 'turn/end',
        seq: out.length,
        ts,
        turn: typeof item.turn === 'number' && Number.isFinite(item.turn) ? Math.max(1, Math.floor(item.turn)) : 1,
        reason: typeof item.reason === 'string' && item.reason ? item.reason : 'complete',
      })
      continue
    }

    if (type === 'step/start' || type === 'step/end') {
      out.push({
        type,
        seq: out.length,
        ts,
        turn: typeof item.turn === 'number' && Number.isFinite(item.turn) ? Math.max(1, Math.floor(item.turn)) : 1,
        step: typeof item.step === 'number' && Number.isFinite(item.step) ? Math.max(1, Math.floor(item.step)) : 1,
      })
      continue
    }
  }

  if (!hasOpen) {
    out.unshift({ type: 'session/open', version: SESSION_FORMAT_VERSION, seq: 0, ts: now })
  }

  return out.map((ev, idx) => ({ ...ev, seq: idx }))
}

async function importAgentArchive(
  routeCtx: DatabaseHttpRouteContext,
  manifest: BiuArchiveManifest,
  record: BiuAgentArchiveRecord,
  entryMap: Map<string, Buffer>,
): Promise<BiuImportResponse> {
  const { ctx, db, assets, tags } = routeCtx
  const warnings: string[] = []

  // Enforce create permission BEFORE writing any artifacts/assets
  await assertCanCreateAgent(routeCtx)

  const sessions = ctx.get('sessions') as SessionsImportLike | undefined
  if (!sessions) {
    throw new ExportError(503, 'SESSIONS_UNAVAILABLE', 'Agent 会话服务不可用')
  }

  // Always allocate a fresh unique agent ID
  let newAgentId = allocateRecordId()
  for (let i = 0; i < 8; i += 1) {
    const collision = await sessions.get(newAgentId)
    if (!collision) break
    newAgentId = allocateRecordId()
  }

  const blob = getBlobPort(ctx)
  const replacements = new Map<string, string>()
  const writtenArtifacts: string[] = []
  let importedAssets = 0

  try {
    for (const assetMeta of manifest.assets) {
      const bytes = entryMap.get(assetMeta.archivePath)
      if (!bytes) continue
      if (assetMeta.storageKind === 'artifact') {
        const stored = await persistDroppedFile(
          newAgentId,
          { name: assetMeta.originalName, mime: assetMeta.mime, data: bytes },
          undefined,
          blob,
        )
        writtenArtifacts.push(stored.name)
        replacements.set(assetMeta.archivePath, stored.url)
        replacements.set(`./${assetMeta.archivePath}`, stored.url)
        replacements.set(assetMeta.originalUrl, stored.url)
        importedAssets += 1
      } else {
        const safeOrig = safeArchiveAssetName(assetMeta.originalName, new Set(), '.bin')
        const stored = await assets.write(safeOrig, bytes)
        await tags.putAttachmentAsync({
          name: stored.name,
          etag: stored.etag,
          mime: assetMeta.mime,
          bytes: stored.bytes,
          kind: 'asset',
          storage: 'hash',
        })
        db.rememberAssetUploader(stored.name)
        replacements.set(assetMeta.archivePath, stored.href)
        replacements.set(`./${assetMeta.archivePath}`, stored.href)
        replacements.set(assetMeta.originalUrl, stored.href)
        importedAssets += 1
      }
    }

    const now = Date.now()
    const title = String(record.meta.title ?? '').trim() || 'Imported Agent'

    // Defense-in-depth (S7): re-sanitize imported config through allowlist, never trusting archive config fields
    const sanitizedCfg = sanitizeSessionConfig({
      ...(record.meta.config ?? {}),
      title,
    })
    const normalizedConfig = normalizeSessionConfig({
      ...sanitizedCfg,
      title,
      createdAt: typeof sanitizedCfg.createdAt === 'number' ? sanitizedCfg.createdAt : now,
    }) as SessionConfig | undefined

    const events = normalizeImportedEvents(record.events ?? [], replacements, now)

    const sessionRecord: SessionRecord = {
      id: newAgentId,
      version: SESSION_FORMAT_VERSION,
      events,
      ...(record.meta.mascot ? { mascot: record.meta.mascot } : {}),
      // Explicitly omit `project` so forged host `project.path` is NEVER persisted on import
      ...(normalizedConfig ? { config: normalizedConfig } : {}),
    }

    await sessions.replace(sessionRecord)
    db.bump('/agents')

    return {
      ok: true,
      kind: 'agent',
      collection: '/agents',
      recordId: newAgentId,
      title,
      importedAssets,
      warnings,
    }
  } catch (err) {
    await cleanupImportedArtifacts(newAgentId, writtenArtifacts, blob)
    throw err
  }
}

export async function importBiuArchive(
  routeCtx: DatabaseHttpRouteContext,
  rawBuffer: Buffer,
): Promise<BiuImportResponse> {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.byteLength === 0) {
    throw new ExportError(400, 'EMPTY_ARCHIVE', '导入文件为空')
  }
  if (rawBuffer.byteLength > BIU_ARCHIVE_LIMITS.maxArchiveBytes) {
    throw new ExportError(
      413,
      'ARCHIVE_TOO_LARGE',
      `归档文件超过上限（${BIU_ARCHIVE_LIMITS.maxArchiveBytes / (1024 * 1024)} MB）`,
    )
  }

  let entries
  try {
    entries = await parseZipArchiveAsync(rawBuffer, BIU_ZIP_PARSE_OPTIONS)
  } catch (err) {
    throw new ExportError(400, 'INVALID_ZIP', err instanceof Error ? err.message : String(err))
  }

  const entryMap = new Map<string, Buffer>()
  for (const entry of entries) {
    entryMap.set(entry.path, entry.data)
  }

  const manifestBuf = entryMap.get('manifest.json')
  if (!manifestBuf) {
    throw new ExportError(400, 'MISSING_MANIFEST', '归档缺少 manifest.json')
  }
  const recordBuf = entryMap.get('record.json')
  if (!recordBuf) {
    throw new ExportError(400, 'MISSING_RECORD', '归档缺少 record.json')
  }

  const manifestParsed = biuArchiveManifestSchema.safeParse(parseJsonStrict(manifestBuf, 'manifest.json'))
  if (!manifestParsed.success) {
    throw new ExportError(
      400,
      'INVALID_MANIFEST',
      `manifest.json 校验失败：${manifestParsed.error.issues[0]?.message ?? '格式错误'}`,
    )
  }
  const manifest = manifestParsed.data

  const compat = checkBiuManifestCompatibility(manifest, BIU_ARCHIVE_READER_VERSION)
  if (!compat.ok) {
    throw new ExportError(compat.status, compat.code, compat.error)
  }

  // Verify record.json SHA-256 integrity
  const actualRecordSha = sha256Hex(recordBuf)
  if (actualRecordSha !== manifest.checksums.recordSha256.toLowerCase()) {
    throw new ExportError(400, 'CHECKSUM_MISMATCH', 'record.json 校验和不匹配，归档可能已损坏或被篡改')
  }

  const recordParsed = biuArchiveRecordSchema.safeParse(parseJsonStrict(recordBuf, 'record.json'))
  if (!recordParsed.success) {
    throw new ExportError(
      400,
      'INVALID_RECORD',
      `record.json 校验失败：${recordParsed.error.issues[0]?.message ?? '格式错误'}`,
    )
  }
  const record = recordParsed.data

  if (record.kind !== compat.kind) {
    throw new ExportError(400, 'KIND_MISMATCH', `manifest.kind (${compat.kind}) 与 record.kind (${record.kind}) 不一致`)
  }

  // Verify every declared asset exists and matches byte length + SHA-256, and reject undeclared extra files
  const declaredAssetPaths = new Set<string>()
  for (const assetMeta of manifest.assets) {
    if (declaredAssetPaths.has(assetMeta.archivePath)) {
      throw new ExportError(400, 'DUPLICATE_ASSET', `manifest 中包含重复附件路径：${assetMeta.archivePath}`)
    }
    declaredAssetPaths.add(assetMeta.archivePath)
    const assetBuf = entryMap.get(assetMeta.archivePath)
    if (!assetBuf) {
      throw new ExportError(400, 'MISSING_ASSET', `归档缺少声明的附件：${assetMeta.archivePath}`)
    }
    if (assetBuf.byteLength !== assetMeta.bytes) {
      throw new ExportError(400, 'ASSET_SIZE_MISMATCH', `附件字节数不匹配：${assetMeta.archivePath}`)
    }
    if (sha256Hex(assetBuf) !== assetMeta.sha256.toLowerCase()) {
      throw new ExportError(400, 'ASSET_CHECKSUM_MISMATCH', `附件 SHA-256 校验失败：${assetMeta.archivePath}`)
    }
  }

  for (const path of entryMap.keys()) {
    if (path === 'manifest.json' || path === 'record.json') continue
    if (!declaredAssetPaths.has(path)) {
      throw new ExportError(400, 'UNDECLARED_ASSET', `归档包含未在 manifest 中声明的文件：${path}`)
    }
  }

  if (record.kind === 'page') {
    return importPageArchive(routeCtx, manifest, record, entryMap)
  }
  return importAgentArchive(routeCtx, manifest, record, entryMap)
}
