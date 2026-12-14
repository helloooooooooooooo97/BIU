#!/usr/bin/env node
/**
 * 按 profile 独立打包云端产物（cloud-api / cloud-worker），物理剔除桌面专属插件。
 * 用法：
 *   node scripts/cloud-pack.mjs --profile=cloud-api
 *   node scripts/cloud-pack.mjs --profile=cloud-worker
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const hostRuntimeManifest = join(root, 'electron', 'host-runtime', 'package.json')
const HOST_RUNTIME_PACKAGES = Object.keys(
  JSON.parse(readFileSync(hostRuntimeManifest, 'utf8')).dependencies ?? {},
)

const VALID_CLOUD_PROFILES = new Set(['cloud-api', 'cloud-worker'])

/**
 * Cloud infrastructure driver entrypoints dynamically swapped in by `host/boot-plugins.ts`
 * when `BIU_REDIS_URL` / `REDIS_URL` or `BIU_S3_BUCKET` is configured at runtime.
 * Must always be present in `packagedHostModules` for both `cloud-api` and `cloud-worker`.
 */
export const CLOUD_DYNAMIC_DRIVER_SPECIFIERS = [
  '@biu/host-drivers-cloud',
  '@biu/host-drivers-cloud/postgres',
  '@biu/host-drivers-cloud/redis',
  '@biu/host-drivers-cloud/agent-dispatch',
  '@biu/host-drivers-cloud/s3',
]

/**
 * ESM `createRequire` shim so CommonJS dependencies bundled into ESM (`pg`, `ioredis`,
 * `@aws-sdk/client-s3`, `piscina`, etc.) can `require()` Node built-ins without
 * throwing `Dynamic require of "..." is not supported`.
 */
export const ESM_CJS_REQUIRE_BANNER =
  "import { createRequire as __biuCreateRequire } from 'node:module'; const require = __biuCreateRequire(import.meta.url);"

const EXTERNAL_RUNTIME_PACKAGES = [
  ...HOST_RUNTIME_PACKAGES.flatMap((name) => [name, `${name}/*`]),
  'pg-native',
]

function parseProfile(argv = process.argv.slice(2)) {
  const flag = argv.find((arg) => arg.startsWith('--profile='))
  const value = flag ? flag.slice('--profile='.length).trim() : 'cloud-api'
  if (!VALID_CLOUD_PROFILES.has(value)) {
    throw new Error(`unsupported cloud profile: ${value} (expected cloud-api or cloud-worker)`)
  }
  return value
}

function matchesProfile(item, profile) {
  if (!Array.isArray(item?.profiles) || item.profiles.length === 0) return true
  return item.profiles.includes(profile)
}

export function readCloudManifest(profile) {
  const config = JSON.parse(readFileSync(join(root, 'cordis.plugins.json'), 'utf8'))
  const host = (config.host ?? [])
    .filter((item) => matchesProfile(item, profile))
    .map((item) =>
      item.id === 'driver-sql' ? { ...item, package: '@biu/host-drivers-cloud/postgres' } : { ...item },
    )
  return {
    host,
    web: profile === 'cloud-api' ? (config.web ?? []).filter((item) => matchesProfile(item, profile)) : [],
    plugins: (config.plugins ?? []).filter((item) => matchesProfile(item, profile)),
  }
}

function packageName(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]
}

function packageSubpath(specifier) {
  const name = packageName(specifier)
  return specifier === name ? '.' : `.${specifier.slice(name.length)}`
}

function exportTarget(value, fallback) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') return value.import || value.default || fallback
  return fallback
}

export function configuredEntries(manifest, repoRoot = root) {
  const refs = [
    ...[...(manifest.host ?? []), ...(manifest.plugins ?? [])].map((item) => item.package).filter(Boolean),
    ...CLOUD_DYNAMIC_DRIVER_SPECIFIERS,
  ]
  const packageDirs = new Map()
  for (const dir of readdirSync(join(repoRoot, 'packages'))) {
    const manifestPath = join(repoRoot, 'packages', dir, 'package.json')
    if (!existsSync(manifestPath)) continue
    const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (pkg.name) packageDirs.set(pkg.name, { dir: join(repoRoot, 'packages', dir), pkg })
  }
  return [...new Set(refs)].map((specifier) => {
    const found = packageDirs.get(packageName(specifier))
    if (!found) throw new Error(`configured cloud package not found: ${specifier}`)
    const subpath = packageSubpath(specifier)
    const fallback = found.pkg.main || 'src/index.ts'
    const target = exportTarget(found.pkg.exports?.[subpath], fallback)
    return { specifier, entry: join(found.dir, target) }
  })
}

const CLOUD_SQLITE_STUB_NAMESPACE = 'biu-cloud-sqlite-stub'

const HOST_STORAGE_SQLITE_BARE_SPECIFIERS = new Set([
  '@biu/host-storage/sqlite-driver',
  '@biu/host-storage/sqlite',
  '@biu/host-storage/migrate',
  '@biu/host-storage/shards',
])

const HOST_STORAGE_SQLITE_RELATIVE_RE =
  /(?:^|\/)(?:packages\/host-storage|@biu\/host-storage)\/src\/host\/(?:sqlite-async-driver|sqlite-open|sqlite-pool|sqlite-read-pool|sqlite-two|sqlite|biu-migrate|biu-schema|events-migrate|migrate|workspace-shards|adopt-cas-assets)(?:\.(?:ts|mts|js|mjs))?$/

const CORE_FS_SQLITE_TX_RE =
  /(?:^|\/)(?:packages\/core-file-system|@biu\/core-file-system)\/src\/host\/sqlite-tx(?:\.(?:ts|mts|js|mjs))?$/

const LOCAL_SQLITE_PLUGIN_RE =
  /(?:^|\/)(?:packages\/host-drivers-local|@biu\/host-drivers-local)\/src\/host\/sqlite-driver-plugin(?:\.(?:ts|mts|js|mjs))?$/

const LOCAL_SQLITE_DRIVER_RE =
  /(?:^|\/)(?:packages\/host-drivers-local|@biu\/host-drivers-local)\/src\/host\/sqlite-async-driver(?:\.(?:ts|mts|js|mjs))?$/

const LOCAL_SQLITE_READ_POOL_RE =
  /(?:^|\/)(?:packages\/host-drivers-local|@biu\/host-drivers-local)\/src\/host\/(?:sqlite-read-pool|sqlite-read-worker)(?:\.(?:ts|mts|js|mjs))?$/

function fileExportsSymbol(filePath, symbolName) {
  if (!existsSync(filePath)) return false
  const text = readFileSync(filePath, 'utf8')
  return new RegExp(`\\bexport\\s+(?:async\\s+)?(?:const|let|var|function|class)\\s+${symbolName}\\b|\\bexport\\s*\\{[^}]*\\b${symbolName}\\b`).test(
    text,
  )
}

function buildHostStorageSqliteStubSource(repoRoot) {
  const hostEnvPath = join(repoRoot, 'packages', 'host-runtime', 'src', 'host', 'env.ts')
  const sqlObsPath = join(repoRoot, 'packages', 'host-storage', 'src', 'host', 'sql-observer.ts')
  const hasRuntimeSqliteGuard =
    fileExportsSymbol(hostEnvPath, 'SQLITE_DESKTOP_ONLY_ERROR') &&
    fileExportsSymbol(hostEnvPath, 'assertSqliteAllowed')
  const hasObserverPoolSnapshots =
    fileExportsSymbol(sqlObsPath, 'getSharedSqlitePoolStatsSnapshot') &&
    fileExportsSymbol(sqlObsPath, 'getSharedSqliteReadPoolStatsSnapshot')

  const runtimeGuardSection = hasRuntimeSqliteGuard
    ? `
import { SQLITE_DESKTOP_ONLY_ERROR, assertSqliteAllowed } from './packages/host-runtime/src/host/env.ts';
export { SQLITE_DESKTOP_ONLY_ERROR, assertSqliteAllowed };
`.trim()
    : `
export const SQLITE_DESKTOP_ONLY_ERROR =
  'SQLite is local desktop-only; cloud runtime must use SqlDriverPort (PostgreSQL)';
export function assertSqliteAllowed() {
  throw new Error(SQLITE_DESKTOP_ONLY_ERROR);
}
`.trim()

  const observerPoolSection = hasObserverPoolSnapshots
    ? `
export {
  getSqlObserver as getSqliteObserver,
  setSqlObserver as setSqliteObserver,
  getSharedSqlitePoolStatsSnapshot as sharedSqlitePoolStats,
  getSharedSqlitePoolStatsSnapshot as sharedBiuPoolStats,
  getSharedSqliteReadPoolStatsSnapshot as peekSharedSqliteReadPoolStats,
} from './packages/host-storage/src/host/sql-observer.ts';
`.trim()
    : `
export {
  getSqlObserver as getSqliteObserver,
  setSqlObserver as setSqliteObserver,
} from './packages/host-storage/src/host/sql-observer.ts';
export const sharedSqlitePoolStats = () => ({ connections: 0, totalRefs: 0 });
export const sharedBiuPoolStats = sharedSqlitePoolStats;
export const peekSharedSqliteReadPoolStats = () => null;
`.trim()

  return `
export { WORKSPACES_DIR_NAME, safeWorkspaceDirName } from './packages/host-storage/src/host/workspace-name.ts';
export { ensureRefTables, replacePageBlockRefs, upsertAttachmentRow } from './packages/host-storage/src/host/content-refs.ts';
${runtimeGuardSection}
${observerPoolSection}

const __sqliteForbidden = () => {
  throw new Error(SQLITE_DESKTOP_ONLY_ERROR);
};

// Safe inert metadata / guard / noop helpers for shared cloud+desktop modules
export const isPostgresHandle = () => true;
export const unwrapSqliteHandle = (db) => db;
export const isSqliteInTransaction = () => false;
export const isSqliteTxOwnedByCurrentContext = () => false;
export const isWorkspaceShardingEnabled = () => false;
export const maxOpenWorkspaceShards = () => 0;
export const workspaceShardExistsForBase = () => false;
export const deleteWorkspaceShardForBase = () => false;
export const closeAllSharedBiuConnections = () => {};
export const closeAllSharedSqliteConnections = () => {};
export const closeSharedSqliteConnectionsByPrefix = () => 0;
export const destroySharedSqliteReadPool = async () => {};
export const sharedWorkspaceShardCount = () => 0;
export const sharedSqliteStmtCacheStats = () => ({ size: 0, maxSize: 0, statements: 0 });
export const resetWorkspaceShardSeedCache = () => {};
export const invalidateChannelsSchemaCache = () => {};
export const markBiuAssetSchemaReady = () => {};
export const runWithSqliteTxContext = (_db, fn) => fn();
export const registerSqliteTxRollback = () => {};
export const scheduleAfterSqliteCommit = (fn) => fn();

export class WorkspaceShardLruCache {
  constructor(onEvict) {
    this.map = new Map();
    this.onEvict = onEvict;
  }
  get size() {
    return this.map.size;
  }
  get(key) {
    return this.map.get(key);
  }
  getOrCreate(key, factory) {
    if (this.map.has(key)) return this.map.get(key);
    const value = factory();
    this.map.set(key, value);
    return value;
  }
  delete(key) {
    const hit = this.map.get(key);
    if (hit === undefined) return false;
    this.map.delete(key);
    try {
      this.onEvict?.(hit, key);
    } catch {
      /* ignore */
    }
    return true;
  }
  clear() {
    for (const [key, value] of [...this.map.entries()]) {
      this.map.delete(key);
      try {
        this.onEvict?.(value, key);
      } catch {
        /* ignore */
      }
    }
  }
}

export const BIU_SQLITE = 'biu.sqlite';
export const EVENTS_SQLITE = 'events.sqlite';
export const LATEST_BIU_SCHEMA = '';
export const LATEST_EVENTS_SCHEMA = 0;
export const BIU_MIGRATIONS = [];
export const CREATE_CORE_SQL = '';
export const CREATE_CHANNELS_SQL = '';
export const CREATE_EDITOR_V2_SQL = '';
export const CREATE_EDITOR_YJS_SQL = '';
export const CREATE_ACCESS_REQUESTS_SQL = '';
export const CREATE_PAGE_REVISIONS_SQL = '';
export const CREATE_RESOURCE_ACTIVATIONS_SQL = '';
export const CREATE_PLUGIN_VERSION_STATE_SQL = '';
export const CREATE_PLUGIN_PUBLIC_SQL = '';
export const CREATE_NOTICES_AND_CONTENT_TURNS_SQL = '';
export const CREATE_CONTENT_MENTIONS_SQL = '';
export const CREATE_MCP_SERVERS_SQL = '';
export const SQLITE_BUSY_TIMEOUT_MS = 5000;
export const SQLITE_WAL_AUTOCHECKPOINT = 1000;
export const SQLITE_CACHE_SIZE_KB = 16384;
export const SQLITE_MMAP_SIZE_BYTES = 67108864;

// Fail-fast desktop-only SQLite openers, drivers & mutators
export class SqliteAsyncDriver {
  constructor() {
    throw new Error(SQLITE_DESKTOP_ONLY_ERROR);
  }
}
export class SqliteReadPool {
  constructor() {
    throw new Error(SQLITE_DESKTOP_ONLY_ERROR);
  }
}
export const openSqlite = __sqliteForbidden;
export const openAndMigrateBiu = __sqliteForbidden;
export const openAndMigrateEvents = __sqliteForbidden;
export const openPooledSqlite = __sqliteForbidden;
export const openWorkspaceBiuForBase = __sqliteForbidden;
export const openWorkspaceBiu = __sqliteForbidden;
export const getSharedSqliteReadPool = __sqliteForbidden;
export const adoptTwoSqlite = __sqliteForbidden;
export const adoptCasAssets = __sqliteForbidden;
export const runSqliteSyncTx = __sqliteForbidden;
export const ensureChannelsSchema = __sqliteForbidden;
export const ensureBiuAssetSchema = __sqliteForbidden;
export const ensureEditorBlockStorageSchema = __sqliteForbidden;
export const ensurePagesPerfIndexes = __sqliteForbidden;
export const ensureConcurrencyPerfIndexes = __sqliteForbidden;
export const createLatestSchema = __sqliteForbidden;
export const migrateBiu = __sqliteForbidden;
export const migrateEvents = __sqliteForbidden;
export const assertBiuMigrationLog = __sqliteForbidden;
export const renameSessionsTableToAgents = __sqliteForbidden;
export const tableNames = __sqliteForbidden;
export const tableColumnNames = __sqliteForbidden;
export const hasRequiredAssetTables = __sqliteForbidden;
export const rebuildPageBlockCollectionKeys = __sqliteForbidden;
export const dropLegacyEditorColumns = __sqliteForbidden;
export const wrapPreparedStmtCache = (db) => {
  if (db && db.isPostgres) return db;
  throw new Error(SQLITE_DESKTOP_ONLY_ERROR);
};
export const configureSqlite = __sqliteForbidden;
export const quoteSqlitePath = __sqliteForbidden;
export const getSchemaVersion = __sqliteForbidden;
export const setSchemaVersion = __sqliteForbidden;
export const assertSqliteVersion = __sqliteForbidden;
export const isEmptyDatabase = __sqliteForbidden;
export const listCasAssetFiles = __sqliteForbidden;
export const listDocAssetFiles = __sqliteForbidden;
export const rewriteAssetText = __sqliteForbidden;
export const workspaceDirForBase = __sqliteForbidden;
export const workspaceShardPathForBase = __sqliteForbidden;
export const workspaceBiuPathForBase = __sqliteForbidden;
export const workspaceEventsPathForBase = __sqliteForbidden;
export const ensureWorkspaceShardSeeded = __sqliteForbidden;
export const ensureWorkspaceEventsSeeded = __sqliteForbidden;
export const migrateWorkspaceBiuFromLegacy = __sqliteForbidden;
export const migrateWorkspaceEventsFromLegacy = __sqliteForbidden;
`.trimStart()
}

function buildCoreFsSqliteTxStubSource() {
  return `
const SQLITE_DESKTOP_ONLY_ERROR =
  'SQLite is local desktop-only; cloud runtime must use SqlDriverPort (PostgreSQL)';
let __spSeq = 0;
export function nextSqliteSavepointName(prefix = 'biu_sp') {
  __spSeq += 1;
  return \`\${prefix}_\${__spSeq}\`;
}
export function isSqliteTxOwnedByCurrentContext() {
  return false;
}
export function isSqliteTxActive() {
  return false;
}
export function runInSqliteSyncTx() {
  throw new Error(SQLITE_DESKTOP_ONLY_ERROR);
}
export async function runInSqliteTx(db, run) {
  if (!db) return run();
  throw new Error(SQLITE_DESKTOP_ONLY_ERROR);
}
`.trimStart()
}

function buildLocalSqliteDriverPluginStubSource() {
  return `
const SQLITE_DESKTOP_ONLY_ERROR =
  'SQLite is local desktop-only; cloud runtime must use SqlDriverPort (PostgreSQL)';
export const SQLITE_PLUGIN_CLOUD_FORBIDDEN_ERROR = SQLITE_DESKTOP_ONLY_ERROR;
export const name = 'driver-sql-sqlite';
export const inject = [];
export class SqliteDriverService {
  constructor() {
    throw new Error(SQLITE_DESKTOP_ONLY_ERROR);
  }
}
export function apply() {
  throw new Error(SQLITE_DESKTOP_ONLY_ERROR);
}
export default { name, inject, apply };
`.trimStart()
}

function buildPiscinaStubSource() {
  return `
const SQLITE_DESKTOP_ONLY_ERROR =
  'SQLite is local desktop-only; cloud runtime must use SqlDriverPort (PostgreSQL)';
export class Piscina {
  constructor() {
    throw new Error(SQLITE_DESKTOP_ONLY_ERROR);
  }
}
export default Piscina;
`.trimStart()
}

/**
 * esbuild plugin that physically excludes desktop-only SQLite leaf modules and `piscina`
 * from cloud bundles (`cloud-api` / `cloud-worker`), replacing them with tiny fail-fast
 * virtual stubs while preserving all shared dialect-neutral / async-capable storage modules.
 */
export function createCloudSqliteExclusionPlugin(repoRoot = root) {
  return {
    name: 'biu-cloud-sqlite-exclusion',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace === CLOUD_SQLITE_STUB_NAMESPACE) return null
        const spec = args.path.replace(/\\/g, '/')

        if (HOST_STORAGE_SQLITE_BARE_SPECIFIERS.has(spec)) {
          return { path: 'host-storage-sqlite', namespace: CLOUD_SQLITE_STUB_NAMESPACE }
        }
        if (spec === '@biu/host-drivers-local/sqlite') {
          return { path: 'local-sqlite-driver-plugin', namespace: CLOUD_SQLITE_STUB_NAMESPACE }
        }
        if (spec === '@biu/host-drivers-local/sqlite-driver') {
          return { path: 'host-storage-sqlite', namespace: CLOUD_SQLITE_STUB_NAMESPACE }
        }
        if (spec === '@biu/host-drivers-local/sqlite-read-pool') {
          return { path: 'host-storage-sqlite', namespace: CLOUD_SQLITE_STUB_NAMESPACE }
        }
        if (spec === 'piscina' || spec.startsWith('piscina/')) {
          return { path: 'piscina-worker-pool', namespace: CLOUD_SQLITE_STUB_NAMESPACE }
        }

        if (spec.startsWith('.') || spec.startsWith('/')) {
          const resolved = resolve(args.resolveDir, args.path).replace(/\\/g, '/')
          if (HOST_STORAGE_SQLITE_RELATIVE_RE.test(resolved)) {
            return { path: 'host-storage-sqlite', namespace: CLOUD_SQLITE_STUB_NAMESPACE }
          }
          if (CORE_FS_SQLITE_TX_RE.test(resolved)) {
            return { path: 'core-fs-sqlite-tx', namespace: CLOUD_SQLITE_STUB_NAMESPACE }
          }
          if (LOCAL_SQLITE_PLUGIN_RE.test(resolved)) {
            return { path: 'local-sqlite-driver-plugin', namespace: CLOUD_SQLITE_STUB_NAMESPACE }
          }
          if (LOCAL_SQLITE_DRIVER_RE.test(resolved)) {
            return { path: 'host-storage-sqlite', namespace: CLOUD_SQLITE_STUB_NAMESPACE }
          }
          if (LOCAL_SQLITE_READ_POOL_RE.test(resolved)) {
            return { path: 'host-storage-sqlite', namespace: CLOUD_SQLITE_STUB_NAMESPACE }
          }
        }

        return null
      })

      build.onLoad({ filter: /.*/, namespace: CLOUD_SQLITE_STUB_NAMESPACE }, (args) => {
        switch (args.path) {
          case 'host-storage-sqlite':
            return { contents: buildHostStorageSqliteStubSource(repoRoot), loader: 'js', resolveDir: repoRoot }
          case 'core-fs-sqlite-tx':
            return { contents: buildCoreFsSqliteTxStubSource(), loader: 'js', resolveDir: repoRoot }
          case 'local-sqlite-driver-plugin':
            return { contents: buildLocalSqliteDriverPluginStubSource(), loader: 'js', resolveDir: repoRoot }
          case 'piscina-worker-pool':
            return { contents: buildPiscinaStubSource(), loader: 'js', resolveDir: repoRoot }
          default:
            return null
        }
      })
    },
  }
}

const CLOUD_FORBIDDEN_INPUT_RULES = [
  {
    label: '@biu/host-drivers-local/sqlite',
    test: (p) => /(?:^|\/)@biu\/host-drivers-local\/sqlite(?:\/|$)/.test(p),
  },
  {
    label: '@biu/host-drivers-local/sqlite-driver',
    test: (p) => /(?:^|\/)@biu\/host-drivers-local\/sqlite-driver(?:\/|$)/.test(p),
  },
  {
    label: '@biu/host-drivers-local/sqlite-read-pool',
    test: (p) => /(?:^|\/)@biu\/host-drivers-local\/sqlite-read-pool(?:\/|$)/.test(p),
  },
  {
    label: 'packages/host-drivers-local/src/host/sqlite*',
    test: (p) => /(?:^|\/)(?:packages|@biu)\/host-drivers-local\/src\/host\/sqlite/.test(p),
  },
  {
    label: 'sqlite-driver-plugin.ts',
    test: (p) => /(?:^|\/)sqlite-driver-plugin\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'sqlite-async-driver.ts',
    test: (p) => /(?:^|\/)sqlite-async-driver\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'sqlite-open.ts',
    test: (p) => /(?:^|\/)sqlite-open\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'sqlite-pool.ts',
    test: (p) => /(?:^|\/)sqlite-pool\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'sqlite-read-pool.ts',
    test: (p) => /(?:^|\/)sqlite-read-pool\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'sqlite-read-worker.mjs',
    test: (p) => /(?:^|\/)sqlite-read-worker\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'sqlite-two.ts',
    test: (p) => /(?:^|\/)sqlite-two\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'packages/host-storage/src/host/sqlite.ts',
    test: (p) => /(?:^|\/)(?:packages|@biu)\/host-storage\/src\/host\/sqlite\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'biu-migrate.ts',
    test: (p) => /(?:^|\/)biu-migrate\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'biu-schema.ts',
    test: (p) => /(?:^|\/)biu-schema\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'events-migrate.ts',
    test: (p) => /(?:^|\/)events-migrate\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'workspace-shards.ts',
    test: (p) => /(?:^|\/)workspace-shards\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'adopt-cas-assets.ts',
    test: (p) => /(?:^|\/)adopt-cas-assets\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'packages/core-file-system/src/host/sqlite-tx.ts',
    test: (p) => /(?:^|\/)(?:packages|@biu)\/core-file-system\/src\/host\/sqlite-tx\.(?:ts|mts|js|mjs)$/.test(p),
  },
  {
    label: 'node_modules/piscina/',
    test: (p) => /(?:^|\/)node_modules\/piscina\//.test(p),
  },
  {
    label: 'pg-sync-worker.mjs',
    test: (p) => /(?:^|\/)pg-sync-worker\.(?:ts|mts|js|mjs)$/.test(p),
  },
]

const CLOUD_FORBIDDEN_EXTERNAL_SPECIFIERS = new Set([
  'piscina',
  '@biu/host-drivers-local/sqlite',
  '@biu/host-drivers-local/sqlite-driver',
  '@biu/host-drivers-local/sqlite-read-pool',
  '@biu/host-storage/sqlite',
  '@biu/host-storage/sqlite-driver',
  '@biu/host-storage/migrate',
  '@biu/host-storage/shards',
])

export function assertCloudBundleIsolation(metafile) {
  if (!metafile || typeof metafile !== 'object' || !metafile.inputs || typeof metafile.inputs !== 'object') {
    throw new Error('cloud build metafile is missing inputs')
  }
  const inputPaths = Object.keys(metafile.inputs).map((p) => p.replace(/\\/g, '/'))
  const violations = []
  for (const inputPath of inputPaths) {
    if (inputPath.startsWith(`${CLOUD_SQLITE_STUB_NAMESPACE}:`)) continue
    for (const rule of CLOUD_FORBIDDEN_INPUT_RULES) {
      if (rule.test(inputPath)) {
        violations.push(`${inputPath} (${rule.label})`)
        break
      }
    }
  }
  if (metafile.outputs && typeof metafile.outputs === 'object') {
    for (const output of Object.values(metafile.outputs)) {
      if (!output || !Array.isArray(output.imports)) continue
      for (const imp of output.imports) {
        const spec = String(imp?.path ?? '').replace(/\\/g, '/')
        if (!spec) continue
        if (
          CLOUD_FORBIDDEN_EXTERNAL_SPECIFIERS.has(spec) ||
          spec.startsWith('piscina/') ||
          spec.endsWith('/sqlite-driver-plugin.ts') ||
          spec.endsWith('/sqlite-async-driver.ts') ||
          spec.endsWith('/sqlite-read-pool.ts') ||
          spec.endsWith('/sqlite-read-worker.mjs') ||
          spec.endsWith('/pg-sync-worker.mjs')
        ) {
          violations.push(`external:${spec}`)
        }
      }
    }
  }
  if (violations.length > 0) {
    violations.sort()
    throw new Error(
      `cloud host bundle must not include local SQLite driver, SQLite storage, piscina, or worker modules (${violations.length} forbidden inputs):\n${violations.join('\n')}`,
    )
  }
  const hasPgDriver = inputPaths.some((p) => /(?:^|\/)pg-driver\.(?:ts|mjs|js)$/.test(p))
  if (!hasPgDriver) {
    throw new Error('cloud host bundle must include PostgreSQL driver (pg-driver.ts)')
  }
  return { checkedInputs: inputPaths.length, hasPgDriver }
}

/**
 * Cloud builds run exclusively on PostgreSQL 16 (`PostgresSqlDriver`).
 * SQLite read workers (`sqlite-read-worker.mjs`) are desktop-only and must never be
 * bundled into `pack-cloud-api` or `pack-cloud-worker`. `pg-sql-translate.mjs` is
 * statically imported by `pg-driver.ts` and bundled inline into `host/index.mjs`.
 */
async function bundleStorageWorkerFiles() {
  return []
}

export async function packCloud(profile = parseProfile(), options = {}) {
  if (!VALID_CLOUD_PROFILES.has(profile)) {
    throw new Error(`unsupported cloud profile: ${profile} (expected cloud-api or cloud-worker)`)
  }
  const repoRoot = options.rootDir || root
  const outDir = options.outDir || join(repoRoot, `pack-${profile}`)
  const write = options.write !== false
  const manifest = readCloudManifest(profile)
  if (write) {
    rmSync(outDir, { recursive: true, force: true })
    mkdirSync(join(outDir, 'host'), { recursive: true })
    cpSync(hostRuntimeManifest, join(outDir, 'package.json'))
    writeFileSync(join(outDir, 'cordis.plugins.json'), JSON.stringify(manifest, null, 2) + '\n')
    if (profile === 'cloud-api' && existsSync(join(repoRoot, 'dist', 'index.html'))) {
      cpSync(join(repoRoot, 'dist'), join(outDir, 'dist'), { recursive: true })
    }
  }
  const { build } = await import('esbuild')
  const entries = configuredEntries(manifest, repoRoot)
  const modules = entries.map(
    ({ specifier, entry }) =>
      `${JSON.stringify(specifier)}: () => import(${JSON.stringify(`./${relative(repoRoot, entry).replace(/\\/g, '/')}`)})`,
  )
  const source = [
    `process.env.BIU_ONLINE = '1'`,
    `process.env.BIU_PROFILE = ${JSON.stringify(profile)}`,
    `globalThis[Symbol.for('biu.packagedHostModules')] = { ${modules.join(', ')} }`,
    `await import('./host/index.ts')`,
  ].join('\n')
  const result = await build({
    stdin: {
      contents: source,
      resolveDir: repoRoot,
      sourcefile: `${profile}-entry.ts`,
      loader: 'ts',
    },
    outfile: join(outDir, 'host', 'index.mjs'),
    write,
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    banner: { js: ESM_CJS_REQUIRE_BANNER },
    sourcemap: false,
    legalComments: 'none',
    external: EXTERNAL_RUNTIME_PACKAGES,
    plugins: [createCloudSqliteExclusionPlugin(repoRoot)],
    logLevel: options.logLevel ?? 'info',
  })
  assertCloudBundleIsolation(result.metafile)
  const workerFiles = await bundleStorageWorkerFiles()
  if (options.logLevel !== 'silent') {
    console.log(
      `[cloud-pack] built ${profile} -> ${outDir} (${entries.length} packages, ${workerFiles.length} storage workers)`,
    )
  }
  return { outDir, manifest, entries, workerFiles, metafile: result.metafile }
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) {
  await packCloud()
}
