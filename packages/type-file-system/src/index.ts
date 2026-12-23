import type { Database } from './schema/collection.ts'

export {
  isAssetFileName,
  assetNameFromUrl,
  assetNamesFromMarkdown,
  assetNamesFromHtml,
  collectAssetNames,
  registerBlockAssets,
  assetNamesFromBlock,
} from './asset-ref.ts'
export type { BlockAssetsDecl } from './asset-ref.ts'
export {
  ALLOCATED_RECORD_ID_LENGTH,
  ALLOCATED_RECORD_ID_RE,
  allocateRecordId,
  isAllocatedRecordId,
  isAssignableRecordId,
} from './record-id.ts'
export {
  DATABASE_CHANNEL,
  FSDB_CHANGE_EVENT,
  BIU_ASSET_CHANGED_EVENT,
  compactRecordDelta,
  databaseChannelPayload,
  parseDatabaseChannel,
  fsdbChangeDetail,
  channelNeedsCollectionSync,
  emitFsdbChange,
  fsdbChangeHitsCollection,
  fsdbRecordChangeReloadsList,
  fsdbChangeHitsPane,
  parseFsdbChange,
  emitAssetChanged,
} from './database-channel.ts'
export type {
  DatabaseChannelScope,
  DatabaseChannelAsset,
  FsdbRecordDelta,
  DatabaseChannelPayload,
  ParsedDatabaseChannel,
  FsdbChangeDetail,
} from './database-channel.ts'
export {
  compareOrderKeys,
  generateOrderKeyBetween,
  generateOrderKeysBetween,
  normalizeOrderKey,
} from './fractional-order.ts'

export * from './schema/field-values.ts'
export * from './schema/builtins.ts'
export * from './schema/schema-pack.ts'
export * from './schema/collection.ts'
export * from './schema/content-jump.ts'
export * from './schema/record-patch.ts'
export * from './record-templates.ts'
export * from './automations.ts'
export * from './comment-anchor.ts'

declare module 'cordis' {
  interface Context {
    database: Database
  }
  interface Events {
    'database/change'(path?: string): void
  }
}
