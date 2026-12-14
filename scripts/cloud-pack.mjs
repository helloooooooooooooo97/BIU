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

const CLOUD_FORBIDDEN_INPUT_RULES = [
  {
    label: '@biu/host-drivers-local/sqlite',
    test: (p) => /(?:^|\/)@biu\/host-drivers-local\/sqlite(?:\/|$)/.test(p),
  },
  {
    label: 'sqlite-driver-plugin.ts',
    test: (p) => /(?:^|\/)sqlite-driver-plugin\.ts$/.test(p),
  },
  {
    label: 'sqlite-read-worker.mjs',
    test: (p) => /(?:^|\/)sqlite-read-worker\.mjs$/.test(p),
  },
  {
    label: 'pg-sync-worker.mjs',
    test: (p) => /(?:^|\/)pg-sync-worker\.mjs$/.test(p),
  },
]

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
          spec === '@biu/host-drivers-local/sqlite' ||
          spec.endsWith('/sqlite-driver-plugin.ts') ||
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
      `cloud host bundle must not include local SQLite driver or worker modules (${violations.length} forbidden inputs):\n${violations.join('\n')}`,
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
  const manifest = readCloudManifest(profile)
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(join(outDir, 'host'), { recursive: true })
  cpSync(hostRuntimeManifest, join(outDir, 'package.json'))
  writeFileSync(join(outDir, 'cordis.plugins.json'), JSON.stringify(manifest, null, 2) + '\n')
  if (profile === 'cloud-api' && existsSync(join(repoRoot, 'dist', 'index.html'))) {
    cpSync(join(repoRoot, 'dist'), join(outDir, 'dist'), { recursive: true })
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
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    banner: { js: ESM_CJS_REQUIRE_BANNER },
    sourcemap: false,
    legalComments: 'none',
    external: EXTERNAL_RUNTIME_PACKAGES,
    logLevel: 'info',
  })
  assertCloudBundleIsolation(result.metafile)
  const workerFiles = await bundleStorageWorkerFiles()
  console.log(
    `[cloud-pack] built ${profile} -> ${outDir} (${entries.length} packages, ${workerFiles.length} storage workers)`,
  )
  return { outDir, manifest, entries, workerFiles, metafile: result.metafile }
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) {
  await packCloud()
}
