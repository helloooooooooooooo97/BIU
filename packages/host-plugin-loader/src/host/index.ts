export {
  type HostProfile,
  type ConcreteHostProfile,
  type CordisPluginEntry,
  type CordisConfig,
  resolveHostProfile,
  entryMatchesProfile,
  filterCordisConfigByProfile,
  pluginWebSpecifier,
  findRepoRoot,
  splitPackageRef,
  readCordisConfig,
  readCordisPlugins,
  allConfiguredEntries,
  findWorkspacePackageDir,
  packageEntryFile,
  importConfiguredPackage,
  isPathOwnedByRoot,
  linkConfiguredPackages,
  resolveWorkspacePackageSpecifier,
  cordisPluginsVite,
} from './plugin-loader.ts'

export {
  DATA_DIR_NAME,
  LEGACY_DATA_DIR_NAME,
  adoptPackedUserData,
  dataDir,
  dataHome,
  dataPath,
  assetsRootPath,
  migrateDataDir,
  migrateLegacyPageDir,
  LEGACY_PAGE_ROOT,
  PAGE_ROOT,
  PAGE_DB,
  PAGE_ASSETS,
  ASSETS_ROOT,
} from './data-dir.ts'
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
} from './asset-cas.ts'
export { adoptCasAssets, listCasAssetFiles, listDocAssetFiles } from './adopt-cas-assets.ts'
export {
  openSqlite,
  configureSqlite,
  quoteSqlitePath,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_WAL_AUTOCHECKPOINT,
  SQLITE_CACHE_SIZE_KB,
  SQLITE_MMAP_SIZE_BYTES,
} from './sqlite-open.ts'
export { ensureBiuAssetSchema, LATEST_BIU_SCHEMA, createLatestSchema } from './biu-schema.ts'
export { migrateBiu, openAndMigrateBiu, sharedBiuPoolStats, closeAllSharedBiuConnections } from './biu-migrate.ts'
export { closeSharedSqliteConnectionsByPrefix, sharedWorkspaceShardCount } from './sqlite-pool.ts'
export {
  WORKSPACES_DIR_NAME,
  isWorkspaceShardingEnabled,
  maxOpenWorkspaceShards,
  safeWorkspaceDirName,
  workspaceDirForBase,
  workspaceShardPathForBase,
  workspaceEventsPathForBase,
  workspaceShardExistsForBase,
  WorkspaceShardLruCache,
  ensureWorkspaceShardSeeded,
  ensureWorkspaceEventsSeeded,
  openWorkspaceBiuForBase,
  deleteWorkspaceShardForBase,
  resetWorkspaceShardSeedCache,
} from './workspace-shards.ts'
export { migrateEvents, openAndMigrateEvents, LATEST_EVENTS_SCHEMA } from './events-migrate.ts'
export {
  type SqlDialect,
  type SqlRow,
  type SqlRunResult,
  type SqlHealthResult,
  type SqlTx,
  type SqlDriverPort,
  getSqlDriverPort,
} from './ports.ts'
export {
  createConfiguredSqlDriver,
  isPostgresDatabaseUrl,
  SqliteAsyncDriver,
  PostgresSqlDriver,
  translateSqlForPostgres,
  upsertSql,
  currentTimestampSql,
  ensurePostgresSchema,
  PG_SCHEMA_DDL,
  type CreateSqlDriverOptions,
} from './sql-driver.ts'
export {
  gcCasAssets,
  gcCasAssetsAsync,
  previewGcCasAssets,
  previewGcCasAssetsAsync,
  type GcAssetsOptions,
} from './gc-assets.ts'
