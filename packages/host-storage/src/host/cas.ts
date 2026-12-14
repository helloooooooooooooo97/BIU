import { requireLocalSqliteBridge } from '@biu/host-runtime/sqlite-bridge'

export {
  contentAddressHash,
  hashedAssetName,
  hashedAssetRel,
  isHashedAssetName,
  writeContentAddressed,
  readContentAddressed,
  writeDocument,
  readDocument,
  AssetConflictError,
  parseIfMatch,
  listCasAssetFiles,
  listDocAssetFiles,
  rewriteAssetText,
} from './asset-cas.ts'
export {
  ASSET_NAME_RE,
  UPSERT_ATTACHMENT_SQL,
  ensureRefTables,
  parseFrontmatterBody,
  upsertAttachmentRow,
  upsertAttachmentRowAsync,
  replacePageBlockRefs,
  replacePageBlockRefsAsync,
} from './content-refs.ts'

/**
 * Fold legacy desktop asset trees into `.biu/assets/hash` and `.biu/assets/name`
 * and reconcile local SQLite references via the registered local SQLite bridge.
 */
export function adoptCasAssets(biuDir: string) {
  return requireLocalSqliteBridge('adoptCasAssets').adoptCasAssets(biuDir)
}
