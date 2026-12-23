import { z } from 'zod'

export const BIU_ARCHIVE_FORMAT = 'biu-archive' as const
export const BIU_ARCHIVE_SCHEMA_VERSION = 1 as const
export const BIU_ARCHIVE_READER_VERSION = 1 as const
export const BIU_ARCHIVE_MIME = 'application/vnd.biu.archive+zip' as const

export const BIU_ARCHIVE_LIMITS = {
  maxArchiveBytes: 50 * 1024 * 1024,
  maxEntries: 512,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalUncompressedBytes: 128 * 1024 * 1024,
  bombMinEntryBytes: 1024 * 1024,
  maxCompressionRatio: 100,
  maxExportAssetsBytes: 100 * 1024 * 1024,
  maxJsonBase64AssetsBytes: 20 * 1024 * 1024,
  defaultToolOutputMaxChars: 2048,
  defaultToolOutputHeadChars: 1200,
  defaultToolOutputTailChars: 400,
} as const

export const biuAssetStorageKindSchema = z.enum(['cas-asset', 'doc-asset', 'artifact'])
export type BiuAssetStorageKind = z.infer<typeof biuAssetStorageKindSchema>

export const biuArchiveKindSchema = z.enum(['page', 'agent'])
export type BiuArchiveKind = z.infer<typeof biuArchiveKindSchema>

export const biuExportFormatSchema = z.enum(['biu', 'markdown', 'json'])
export type BiuExportFormat = z.infer<typeof biuExportFormatSchema>

export const biuExportCollectionSchema = z.enum(['/pages', '/agents'])
export type BiuExportCollection = z.infer<typeof biuExportCollectionSchema>

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i
const ARCHIVE_ASSET_PATH_RE = /^assets\/[\p{L}\p{N}._-]+$/u

export const biuManifestAssetSchema = z
  .object({
    archivePath: z.string().regex(ARCHIVE_ASSET_PATH_RE, 'invalid archive asset path'),
    originalName: z.string().min(1).max(255),
    originalUrl: z.string().min(1).max(2048),
    storageKind: biuAssetStorageKindSchema,
    mime: z.string().min(1).max(255),
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(SHA256_HEX_RE, 'invalid asset sha256'),
  })
  .passthrough()

export type BiuManifestAsset = z.infer<typeof biuManifestAssetSchema>

export const biuArchiveManifestSchema = z
  .object({
    format: z.string(),
    schemaVersion: z.number().int().positive(),
    minReaderVersion: z.number().int().positive(),
    kind: z.string(),
    exportedAt: z.string().min(1),
    appVersion: z.string().min(1).optional(),
    source: z
      .object({
        collection: z.string().min(1),
        recordId: z.string().min(1),
        title: z.string(),
        workspaceMode: z.enum(['device', 'cloud']).optional(),
      })
      .passthrough(),
    options: z
      .object({
        redacted: z.boolean().optional(),
        includeRawToolOutput: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
    checksums: z
      .object({
        recordSha256: z.string().regex(SHA256_HEX_RE, 'invalid record sha256'),
      })
      .passthrough(),
    assets: z.array(biuManifestAssetSchema).default([]),
  })
  .passthrough()

export type BiuArchiveManifest = z.infer<typeof biuArchiveManifestSchema>

export const biuPageArchiveRecordSchema = z
  .object({
    kind: z.literal('page'),
    meta: z
      .object({
        title: z.string(),
        emoji: z.string().optional(),
        tags: z.array(z.string()).optional(),
        tag: z
          .object({
            tags: z.array(z.string()),
            values: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
          })
          .passthrough()
          .nullable()
          .optional(),
        banner: z.unknown().nullable().optional(),
        views: z.unknown().nullable().optional(),
        propViews: z.unknown().nullable().optional(),
        layouts: z.unknown().nullable().optional(),
        createdAt: z.number().optional(),
        updatedAt: z.number().optional(),
      })
      .passthrough(),
    content: z
      .object({
        format: z.enum(['doc-v1', 'markdown']).default('markdown'),
        body: z.string().default(''),
        doc: z.record(z.string(), z.unknown()).nullable().optional(),
      })
      .passthrough(),
  })
  .passthrough()

export type BiuPageArchiveRecord = z.infer<typeof biuPageArchiveRecordSchema>

export const biuAgentArchiveRecordSchema = z
  .object({
    kind: z.literal('agent'),
    version: z.number().int().positive().default(1),
    meta: z
      .object({
        title: z.string(),
        mascot: z
          .object({
            shape: z.string(),
            color: z.string(),
            eye: z.number().optional(),
          })
          .passthrough()
          .nullable()
          .optional(),
        projectHint: z
          .object({
            name: z.string(),
            branch: z.string().optional(),
          })
          .passthrough()
          .nullable()
          .optional(),
        config: z.record(z.string(), z.unknown()).default({}),
      })
      .passthrough(),
    events: z.array(z.record(z.string(), z.unknown())).default([]),
  })
  .passthrough()

export type BiuAgentArchiveRecord = z.infer<typeof biuAgentArchiveRecordSchema>

export const biuArchiveRecordSchema = z.discriminatedUnion('kind', [
  biuPageArchiveRecordSchema,
  biuAgentArchiveRecordSchema,
])

export type BiuArchiveRecord = z.infer<typeof biuArchiveRecordSchema>

export const exportRecordRequestSchema = z.object({
  collection: biuExportCollectionSchema,
  recordId: z.string().trim().min(1).max(256),
  format: biuExportFormatSchema,
  options: z
    .object({
      textOnly: z.boolean().optional(),
      embedAssetsBase64: z.boolean().optional(),
      includeRawToolOutput: z.boolean().optional(),
    })
    .optional(),
})

export type ExportRecordRequest = z.infer<typeof exportRecordRequestSchema>

export const exportPrintDataRequestSchema = z.object({
  collection: biuExportCollectionSchema,
  recordId: z.string().trim().min(1).max(256),
  includeRawToolOutput: z.boolean().optional(),
})

export type ExportPrintDataRequest = z.infer<typeof exportPrintDataRequestSchema>

export interface ExportMetaHeader {
  format: BiuExportFormat
  filename: string
  assetCount: number
  missingAssets: string[]
  redacted: boolean
  truncatedTools: number
}

export interface BiuJsonExportAsset {
  name: string
  originalUrl: string
  storageKind: BiuAssetStorageKind
  mime: string
  bytes: number
  sha256: string
  dataBase64?: string
}

export interface BiuJsonExportEnvelope {
  format: typeof BIU_ARCHIVE_FORMAT
  schemaVersion: typeof BIU_ARCHIVE_SCHEMA_VERSION
  exportedAt: string
  kind: BiuArchiveKind
  redacted: boolean
  includeRawToolOutput?: boolean
  record: BiuArchiveRecord
  assets: BiuJsonExportAsset[]
  missingAssets: string[]
}

export interface ExportPrintPayload {
  kind: BiuArchiveKind
  exportedAt: string
  title: string
  record: BiuArchiveRecord
  redacted: boolean
  includeRawToolOutput?: boolean
  truncatedTools: number
}

export interface BiuImportResponse {
  ok: true
  kind: BiuArchiveKind
  collection: BiuExportCollection
  recordId: string
  title: string
  importedAssets: number
  warnings: string[]
}

export type ManifestCompatibilityResult =
  | { ok: true; kind: BiuArchiveKind }
  | { ok: false; status: 400 | 422; code: 'INVALID_ARCHIVE_FORMAT' | 'UNSUPPORTED_SCHEMA_VERSION' | 'UNSUPPORTED_ARCHIVE_KIND'; error: string }

export function checkBiuManifestCompatibility(
  manifest: Pick<BiuArchiveManifest, 'format' | 'minReaderVersion' | 'kind'>,
  currentReaderVersion: number = BIU_ARCHIVE_READER_VERSION,
): ManifestCompatibilityResult {
  if (manifest.format !== BIU_ARCHIVE_FORMAT) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ARCHIVE_FORMAT',
      error: `不支持的归档格式：${manifest.format}`,
    }
  }
  if (manifest.minReaderVersion > currentReaderVersion) {
    return {
      ok: false,
      status: 422,
      code: 'UNSUPPORTED_SCHEMA_VERSION',
      error: `当前 BIU 版本过旧，无法读取 schemaVersion >= ${manifest.minReaderVersion} 的归档，请升级后再导入`,
    }
  }
  if (manifest.kind !== 'page' && manifest.kind !== 'agent') {
    return {
      ok: false,
      status: 422,
      code: 'UNSUPPORTED_ARCHIVE_KIND',
      error: `当前版本暂不支持导入类型为 "${manifest.kind}" 的归档`,
    }
  }
  return { ok: true, kind: manifest.kind }
}
