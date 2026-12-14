import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compileMain } from './electron-launch.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const appDir = join(root, 'pack-app')
const hostDir = join(root, 'pack-host')
const hostRuntimeManifest = join(root, 'electron', 'host-runtime', 'package.json')

const HOST_RUNTIME_PACKAGES = Object.keys(
  JSON.parse(readFileSync(hostRuntimeManifest, 'utf8')).dependencies ?? {},
)

function run(command, args) {
  return new Promise((resolveDone, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: 'inherit',
      env: {
        ...process.env,
        CSC_IDENTITY_AUTO_DISCOVERY: process.env.CSC_IDENTITY_AUTO_DISCOVERY || 'false',
      },
      shell: process.platform === 'win32',
    })
    child.on('exit', (code) => {
      if (code === 0) resolveDone(undefined)
      else reject(new Error(`${command} ${args.join(' ')} exited ${code}`))
    })
  })
}

function copyDir(from, to, skip = new Set()) {
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) {
    if (skip.has(name)) continue
    cpSync(join(from, name), join(to, name), { recursive: true })
  }
}

function stageBuiltinPluginSources() {
  const source = join(root, '.plugin-dev')
  if (!existsSync(source)) return
  cpSync(source, join(hostDir, '.plugin-dev'), {
    recursive: true,
    filter: (path) => !relative(source, path).split(/[\\/]/).includes('node_modules'),
  })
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

function matchesProfile(item, profile) {
  if (!profile || profile === 'all') return true
  if (!Array.isArray(item?.profiles) || item.profiles.length === 0) return true
  return item.profiles.includes(profile)
}

function readFilteredManifest(profile = 'desktop') {
  const config = JSON.parse(readFileSync(join(root, 'cordis.plugins.json'), 'utf8'))
  return {
    host: (config.host ?? []).filter((item) => matchesProfile(item, profile)),
    web: (config.web ?? []).filter((item) => matchesProfile(item, profile)),
    plugins: (config.plugins ?? []).filter((item) => matchesProfile(item, profile)),
  }
}

export function configuredHostEntries(profile = 'desktop') {
  const config = readFilteredManifest(profile)
  const refs = [...(config.host ?? []), ...(config.plugins ?? [])]
    .map((item) => item.package)
    .filter(Boolean)
  for (const specifier of refs) {
    if (specifier === '@biu/host-drivers-cloud' || specifier.startsWith('@biu/host-drivers-cloud/')) {
      throw new Error(`desktop Electron build must not bundle cloud driver package: ${specifier}`)
    }
  }
  const packageDirs = new Map()
  for (const dir of readdirSync(join(root, 'packages'))) {
    const manifest = join(root, 'packages', dir, 'package.json')
    if (!existsSync(manifest)) continue
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    if (pkg.name) packageDirs.set(pkg.name, { dir: join(root, 'packages', dir), pkg })
  }
  return [...new Set(refs)].map((specifier) => {
    const found = packageDirs.get(packageName(specifier))
    if (!found) throw new Error(`configured host package not found: ${specifier}`)
    const subpath = packageSubpath(specifier)
    const fallback = found.pkg.main || 'src/index.ts'
    const target = exportTarget(found.pkg.exports?.[subpath], fallback)
    return { specifier, entry: join(found.dir, target) }
  })
}

const DESKTOP_FORBIDDEN_CLOUD_SRC_RE =
  /(?:^|\/)(?:packages|@biu)\/host-drivers-cloud(?:\/|$)/

const DESKTOP_FORBIDDEN_CLOUD_FILE_RE =
  /(?:^|\/)(?:pg-driver|pg-migrate|pg-schema|pg-sql-translate|s3-blob|redis-[^/]+)(?:\.(?:ts|mts|js|mjs|cjs))?$/

const DESKTOP_FORBIDDEN_NODE_MODULES_RE =
  /(?:^|\/)node_modules\/(?:pg|ioredis|@aws-sdk)(?:\/|$)/

function matchDesktopForbiddenImport(rawSpec, resolveDir = '') {
  const spec = String(rawSpec ?? '').replace(/\\/g, '/')
  if (!spec) return null

  if (spec === '@biu/host-drivers-cloud' || spec.startsWith('@biu/host-drivers-cloud/')) {
    return `${spec} is a cloud-only driver and forbidden in desktop Electron bundles`
  }
  if (spec === 'pg' || spec.startsWith('pg/')) {
    return `${spec} (PostgreSQL client) is cloud-only and forbidden in desktop Electron bundles`
  }
  if (spec === 'ioredis' || spec.startsWith('ioredis/')) {
    return `${spec} (Redis client) is cloud-only and forbidden in desktop Electron bundles`
  }
  if (spec === '@aws-sdk' || spec.startsWith('@aws-sdk/')) {
    return `${spec} (AWS S3 SDK) is cloud-only and forbidden in desktop Electron bundles`
  }

  const candidates = [spec]
  if ((spec.startsWith('.') || spec.startsWith('/')) && resolveDir) {
    candidates.push(resolve(resolveDir, spec).replace(/\\/g, '/'))
  }
  for (const candidate of candidates) {
    if (DESKTOP_FORBIDDEN_CLOUD_SRC_RE.test(candidate)) {
      return `packages/host-drivers-cloud is cloud-only and forbidden in desktop Electron bundles`
    }
    if (DESKTOP_FORBIDDEN_CLOUD_FILE_RE.test(candidate)) {
      return `cloud driver implementation module (${candidate}) is forbidden in desktop Electron bundles`
    }
    if (DESKTOP_FORBIDDEN_NODE_MODULES_RE.test(candidate)) {
      return `cloud infrastructure dependency (${candidate}) is forbidden in desktop Electron bundles`
    }
  }
  return null
}

/**
 * Hard-fail esbuild resolver plugin for the desktop Electron host bundle.
 * Fails the build immediately if ANY module resolves to `@biu/host-drivers-cloud*`,
 * `pg`, `ioredis`, `@aws-sdk/*`, or cloud driver source files (`pg-driver*`, `pg-migrate*`,
 * `pg-schema*`, `pg-sql-translate*`, `s3-blob*`, `redis-*`).
 */
export function createDesktopForbiddenImportPlugin(repoRoot = root) {
  return {
    name: 'biu-desktop-forbidden-import',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        const reason = matchDesktopForbiddenImport(args.path, args.resolveDir)
        if (!reason) return null
        const importer = args.importer
          ? relative(repoRoot, args.importer).replace(/\\/g, '/')
          : '<entry>'
        return {
          errors: [
            {
              text: `Desktop Electron build forbidden import "${args.path}" from "${importer}": ${reason}`,
            },
          ],
        }
      })
    },
  }
}

const DESKTOP_FORBIDDEN_INPUT_RULES = [
  {
    label: 'packages/host-drivers-cloud/',
    test: (p) => DESKTOP_FORBIDDEN_CLOUD_SRC_RE.test(p),
  },
  {
    label: 'node_modules/pg/',
    test: (p) => /(?:^|\/)node_modules\/pg\//.test(p),
  },
  {
    label: 'node_modules/ioredis/',
    test: (p) => /(?:^|\/)node_modules\/ioredis\//.test(p),
  },
  {
    label: 'node_modules/@aws-sdk/',
    test: (p) => /(?:^|\/)node_modules\/@aws-sdk\//.test(p),
  },
  {
    label: 'pg-driver',
    test: (p) => /(?:^|\/)pg-driver\.(?:ts|mts|js|mjs|cjs)$/.test(p),
  },
  {
    label: 'pg-schema',
    test: (p) => /(?:^|\/)pg-schema\.(?:ts|mts|js|mjs|cjs)$/.test(p),
  },
  {
    label: 'pg-migrate',
    test: (p) => /(?:^|\/)pg-migrate\.(?:ts|mts|js|mjs|cjs)$/.test(p),
  },
  {
    label: 'pg-sql-translate',
    test: (p) => /(?:^|\/)pg-sql-translate\.(?:ts|mts|js|mjs|cjs)$/.test(p),
  },
  {
    label: 's3-blob',
    test: (p) => /(?:^|\/)s3-blob\.(?:ts|mts|js|mjs|cjs)$/.test(p),
  },
  {
    label: 'redis-*',
    test: (p) => /(?:^|\/)redis-[^/]+\.(?:ts|mts|js|mjs|cjs)$/.test(p),
  },
]

export function assertDesktopBundleHasNoCloudOrPg(metafile) {
  if (!metafile || typeof metafile !== 'object' || !metafile.inputs || typeof metafile.inputs !== 'object') {
    throw new Error('desktop Electron build metafile is missing inputs')
  }
  const inputPaths = Object.keys(metafile.inputs).map((p) => p.replace(/\\/g, '/'))
  const violations = []
  for (const inputPath of inputPaths) {
    for (const rule of DESKTOP_FORBIDDEN_INPUT_RULES) {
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
          spec === 'pg' ||
          spec.startsWith('pg/') ||
          spec === 'ioredis' ||
          spec.startsWith('ioredis/') ||
          spec === '@aws-sdk' ||
          spec.startsWith('@aws-sdk/') ||
          spec === '@biu/host-drivers-cloud' ||
          spec.startsWith('@biu/host-drivers-cloud/') ||
          spec === '@biu/host-storage/pg-driver' ||
          spec === '@biu/host-storage/pg-schema' ||
          spec === '@biu/host-storage/pg-migrate' ||
          DESKTOP_FORBIDDEN_CLOUD_FILE_RE.test(spec)
        ) {
          violations.push(`external:${spec}`)
        }
      }
    }
  }
  if (violations.length > 0) {
    violations.sort()
    throw new Error(
      `desktop Electron host bundle must not include cloud drivers or PostgreSQL modules (${violations.length} forbidden inputs):\n${violations.join('\n')}`,
    )
  }
  return { checkedInputs: inputPaths.length }
}

export async function compilePackagedHost(options = {}) {
  const { build } = await import('esbuild')
  const repoRoot = options.rootDir || root
  const targetHostDir = options.outDir || hostDir
  const write = options.write !== false
  const entries = configuredHostEntries()
  const modules = entries.map(
    ({ specifier, entry }) =>
      `${JSON.stringify(specifier)}: () => import(${JSON.stringify(`./${relative(repoRoot, entry).replace(/\\/g, '/')}`)})`,
  )
  const source = [
    `globalThis[Symbol.for('biu.packagedHostModules')] = { ${modules.join(', ')} }`,
    `await import('./host/index.ts')`,
  ].join('\n')
  const outfile = join(targetHostDir, 'host', 'index.mjs')
  if (write) {
    mkdirSync(join(targetHostDir, 'host'), { recursive: true })
  }
  const result = await build({
    stdin: {
      contents: source,
      resolveDir: repoRoot,
      sourcefile: 'desktop-host-entry.ts',
      loader: 'ts',
    },
    outfile,
    write,
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: false,
    legalComments: 'none',
    external: HOST_RUNTIME_PACKAGES.flatMap((name) => [name, `${name}/*`]),
    plugins: [createDesktopForbiddenImportPlugin(repoRoot)],
    logLevel: options.logLevel ?? 'info',
  })
  assertDesktopBundleHasNoCloudOrPg(result.metafile)
  return { outfile, entries, metafile: result.metafile }
}

export function npmQueryInvocation(
  selector,
  platform = process.platform,
  env = process.env,
  node = process.execPath,
) {
  const args = ['query', selector, '--json']
  if (env.npm_execpath) {
    return { command: node, args: [env.npm_execpath, ...args], shell: false }
  }
  // Windows 不能由 execFileSync 直接执行 npm.cmd（EINVAL）；fallback 必须走 shell。
  return { command: 'npm', args, shell: platform === 'win32' }
}

function stageHostNodeModules() {
  const ids = HOST_RUNTIME_PACKAGES.map((name) => `#${name}`).join(',')
  const selector = `:is(${ids}), :is(${ids}) *`
  const invocation = npmQueryInvocation(selector)
  const nodes = JSON.parse(
    execFileSync(invocation.command, invocation.args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      shell: invocation.shell,
    }),
  )
  const locations = [...new Set(nodes.map((node) => node.location))]
    .filter((location) => location === 'node_modules' || location.startsWith('node_modules/'))
    .sort((a, b) => a.length - b.length)
  const copied = []
  for (const location of locations) {
    if (copied.some((parent) => location.startsWith(`${parent}/`))) continue
    cpSync(join(root, location), join(hostDir, location), { recursive: true })
    copied.push(location)
  }
}

/** asar/app 只装壳。host 单独放 pack-host，避免 extraResources 的 package.json 把壳里的同名文件排除掉。 */
export function stagePackApp() {
  rmSync(appDir, { recursive: true, force: true })
  mkdirSync(join(appDir, 'electron', 'out'), { recursive: true })
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  writeFileSync(
    join(appDir, 'package.json'),
    JSON.stringify(
      {
        name: pkg.name,
        version: pkg.version,
        description: pkg.description,
        main: 'electron/out/main.js',
        author: pkg.author,
        license: pkg.license,
      },
      null,
      2,
    ) + '\n',
  )
  cpSync(join(root, 'electron', 'out'), join(appDir, 'electron', 'out'), { recursive: true })
  cpSync(join(root, 'electron', 'preload.cjs'), join(appDir, 'electron', 'preload.cjs'))
}

export async function stagePackHost() {
  rmSync(hostDir, { recursive: true, force: true })
  mkdirSync(hostDir, { recursive: true })
  cpSync(hostRuntimeManifest, join(hostDir, 'package.json'))
  writeFileSync(
    join(hostDir, 'cordis.plugins.json'),
    JSON.stringify(readFilteredManifest('desktop'), null, 2) + '\n',
  )
  if (!existsSync(join(root, 'dist', 'index.html'))) {
    throw new Error('desktop web build missing: dist/index.html')
  }
  cpSync(join(root, 'dist'), join(hostDir, 'dist'), { recursive: true })
  stageBuiltinPluginSources()
  await compilePackagedHost()
  stageHostNodeModules()
}

export async function packDesktop(builderArgs = process.argv.slice(2)) {
  await compileMain()
  stagePackApp()
  await stagePackHost()
  const bin = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder')
  await run(bin, builderArgs.length ? builderArgs : ['--publish', 'never'])
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) {
  await packDesktop()
}
