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
 * `@aws-sdk/client-s3`, etc.) can `require()` Node built-ins without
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

const CLOUD_FORBIDDEN_LOCAL_SQLITE_SPECIFIERS = new Set([
  '@biu/host-drivers-local/sqlite',
  '@biu/host-drivers-local/sqlite-driver',
  '@biu/host-drivers-local/sqlite-read-pool',
  '@biu/host-drivers-local/sqlite-raw',
  '@biu/host-drivers-local/sqlite-migrate',
  '@biu/host-drivers-local/sqlite-shards',
  '@biu/host-drivers-local/sqlite-bridge',
  '@biu/host-runtime/sqlite-bridge',
])

const CLOUD_FORBIDDEN_HOST_STORAGE_SPECIFIERS = new Set([
  '@biu/host-storage/sqlite',
  '@biu/host-storage/sqlite-driver',
  '@biu/host-storage/migrate',
  '@biu/host-storage/shards',
])

const CLOUD_FORBIDDEN_LOCAL_SQLITE_SRC_RE =
  /(?:^|\/)(?:packages|@biu)\/host-drivers-local\/src\/host\/sqlite(?:\/|$|[-.])/

const CLOUD_FORBIDDEN_HOST_STORAGE_SQLITE_SRC_RE =
  /(?:^|\/)(?:packages|@biu)\/host-storage\/src\/host\/sqlite(?:\.(?:ts|mts|js|mjs))?$/

const CLOUD_FORBIDDEN_SQLITE_FILE_RE =
  /(?:^|\/)(?:sqlite-bridge|sqlite-async-driver|sqlite-driver-plugin|sqlite-open|sqlite-pool|sqlite-read-pool|sqlite-read-worker|sqlite-two|biu-migrate|biu-schema|events-migrate|workspace-shards|adopt-cas-assets|pg-sync-worker)(?:\.(?:ts|mts|js|mjs))?$/

const CLOUD_FORBIDDEN_PISCINA_PATH_RE = /(?:^|\/)node_modules\/piscina(?:\/|$)/

function matchCloudForbiddenImport(rawSpec, resolveDir = '') {
  const spec = String(rawSpec ?? '').replace(/\\/g, '/')
  if (!spec) return null

  if (spec === 'node:sqlite') {
    return 'node:sqlite is desktop-only and forbidden in cloud bundles'
  }
  if (spec === 'piscina' || spec.startsWith('piscina/')) {
    return 'piscina is desktop-only and forbidden in cloud bundles'
  }
  if (CLOUD_FORBIDDEN_LOCAL_SQLITE_SPECIFIERS.has(spec) || spec.startsWith('@biu/host-drivers-local/sqlite')) {
    return `${spec} is desktop-only SQLite driver code and forbidden in cloud bundles`
  }
  if (CLOUD_FORBIDDEN_HOST_STORAGE_SPECIFIERS.has(spec) || spec.startsWith('@biu/host-storage/sqlite')) {
    return `${spec} is a removed desktop-only SQLite storage entrypoint and forbidden in cloud bundles`
  }

  const candidates = [spec]
  if ((spec.startsWith('.') || spec.startsWith('/')) && resolveDir) {
    candidates.push(resolve(resolveDir, spec).replace(/\\/g, '/'))
  }
  for (const candidate of candidates) {
    if (CLOUD_FORBIDDEN_LOCAL_SQLITE_SRC_RE.test(candidate)) {
      return `packages/host-drivers-local/src/host/sqlite* is desktop-only and forbidden in cloud bundles`
    }
    if (CLOUD_FORBIDDEN_HOST_STORAGE_SQLITE_SRC_RE.test(candidate)) {
      return `packages/host-storage/src/host/sqlite* is desktop-only and forbidden in cloud bundles`
    }
    if (CLOUD_FORBIDDEN_SQLITE_FILE_RE.test(candidate)) {
      return `desktop SQLite/worker implementation module (${candidate}) is forbidden in cloud bundles`
    }
    if (CLOUD_FORBIDDEN_PISCINA_PATH_RE.test(candidate)) {
      return `node_modules/piscina is desktop-only and forbidden in cloud bundles`
    }
  }
  return null
}

/**
 * Hard-fail esbuild resolver plugin for cloud builds (`cloud-api` / `cloud-worker`).
 * Fails the build immediately if ANY module in the cloud dependency graph attempts to
 * import `node:sqlite`, `piscina`, desktop SQLite drivers (`@biu/host-drivers-local/sqlite*`),
 * removed `@biu/host-storage/(sqlite*|migrate|shards)` paths, or desktop SQLite/worker files.
 *
 * Note: `@biu/host-drivers-local/realtime`, `/blob`, and `/agent-dispatch` remain valid
 * monolith fallbacks for `cloud-monolith` mode and are NOT blocked.
 */
const THIRD_PARTY_UNDICI_IMPORTER_RE = /(?:^|\/)node_modules\/undici\//
const UNDICI_NO_SQLITE_NAMESPACE = 'biu-undici-no-sqlite'

export function createCloudForbiddenImportPlugin(repoRoot = root) {
  return {
    name: 'biu-cloud-forbidden-import',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        const importerNorm = String(args.importer ?? '').replace(/\\/g, '/')
        // Third-party `undici` probes `require('node:sqlite')` lazily for its optional SqliteCacheStore
        // (catching `ERR_UNKNOWN_BUILTIN_MODULE`). Disable that optional probe cleanly without
        // emitting `node:sqlite` into the cloud bundle, while still hard-failing EVERY first-party
        // or other third-party import of `node:sqlite`.
        if (args.path === 'node:sqlite' && THIRD_PARTY_UNDICI_IMPORTER_RE.test(importerNorm)) {
          return { path: 'undici-no-sqlite', namespace: UNDICI_NO_SQLITE_NAMESPACE }
        }
        const reason = matchCloudForbiddenImport(args.path, args.resolveDir)
        if (!reason) return null
        const importer = args.importer
          ? relative(repoRoot, args.importer).replace(/\\/g, '/')
          : '<entry>'
        return {
          errors: [
            {
              text: `Cloud build forbidden import "${args.path}" from "${importer}": ${reason}`,
            },
          ],
        }
      })
      build.onLoad({ filter: /.*/, namespace: UNDICI_NO_SQLITE_NAMESPACE }, () => ({
        contents:
          "const err = new Error('No such built-in module: node:sqlite'); err.code = 'ERR_UNKNOWN_BUILTIN_MODULE'; throw err;",
        loader: 'js',
      }))
    },
  }
}

const CLOUD_FORBIDDEN_INPUT_RULES = [
  {
    label: 'biu-cloud-sqlite-stub virtual module',
    test: (p) => p.includes('biu-cloud-sqlite-stub'),
  },
  {
    label: 'node:sqlite',
    test: (p) => p === 'node:sqlite' || /(?:^|\/)node:sqlite(?:$|\/)/.test(p),
  },
  {
    label: '@biu/host-drivers-local/sqlite*',
    test: (p) => /(?:^|\/)@biu\/host-drivers-local\/sqlite(?:[/-]|$)/.test(p),
  },
  {
    label: '@biu/host-runtime/sqlite-bridge',
    test: (p) => /(?:^|\/)(?:@biu\/host-runtime\/sqlite-bridge|sqlite-bridge(?:\.(?:ts|mts|js|mjs))?)$/.test(p),
  },
  {
    label: '@biu/host-storage/(sqlite*|migrate|shards)',
    test: (p) => /(?:^|\/)@biu\/host-storage\/(?:sqlite(?:[/-]|$)|migrate(?:\/|$)|shards(?:\/|$))/.test(p),
  },
  {
    label: 'packages/host-drivers-local/src/host/sqlite*',
    test: (p) => CLOUD_FORBIDDEN_LOCAL_SQLITE_SRC_RE.test(p),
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
    label: 'node_modules/piscina/',
    test: (p) => /(?:^|\/)node_modules\/piscina\//.test(p),
  },
  {
    label: 'pg-sync-worker.mjs',
    test: (p) => /(?:^|\/)pg-sync-worker\.(?:ts|mts|js|mjs)$/.test(p),
  },
]

const CLOUD_FORBIDDEN_EXTERNAL_SPECIFIERS = new Set([
  'node:sqlite',
  'piscina',
  ...CLOUD_FORBIDDEN_LOCAL_SQLITE_SPECIFIERS,
  ...CLOUD_FORBIDDEN_HOST_STORAGE_SPECIFIERS,
])

export function assertCloudBundleIsolation(metafile) {
  if (!metafile || typeof metafile !== 'object' || !metafile.inputs || typeof metafile.inputs !== 'object') {
    throw new Error('cloud build metafile is missing inputs')
  }
  const inputPaths = Object.keys(metafile.inputs).map((p) => p.replace(/\\/g, '/'))
  const violations = []
  for (const inputPath of inputPaths) {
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
          spec.startsWith('@biu/host-drivers-local/sqlite') ||
          spec.startsWith('@biu/host-storage/sqlite') ||
          CLOUD_FORBIDDEN_SQLITE_FILE_RE.test(spec)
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
    plugins: [createCloudForbiddenImportPlugin(repoRoot)],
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
