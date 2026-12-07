import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { extname, join } from 'node:path'

export const REACT_COMPILER_CACHE_SCHEMA = 'react-compiler-v1'
const CACHE_ENTRY_VERSION = 1
const DEFAULT_INCLUDE_RE = /\.[tj]sx?$/
const DEFAULT_EXCLUDE_RE = /\/node_modules\//
const TS_RE = /\.tsx?$/
const DEFAULT_MAX_ENTRIES = 4000

function matchRule(filePath, rule) {
  if (!rule) return false
  if (Array.isArray(rule)) return rule.some((item) => matchRule(filePath, item))
  if (rule instanceof RegExp) return rule.test(filePath)
  if (typeof rule === 'string') return filePath.includes(rule)
  if (typeof rule === 'function') return Boolean(rule(filePath))
  return false
}

function createPathFilter(include = DEFAULT_INCLUDE_RE, exclude = DEFAULT_EXCLUDE_RE) {
  return (filePath) => {
    const normalized = filePath.replace(/\\/g, '/')
    if (exclude && matchRule(normalized, exclude)) return false
    if (!include) return true
    return matchRule(normalized, include)
  }
}

const require = createRequire(import.meta.url)

let cachedCompilerVersion = null
let compilerDepsPromise = null
let tmpCounter = 0

/**
 * Resolve Vitest React Compiler mode from BIU_VITEST_REACT_COMPILER.
 * - unset / '' / '0' / 'false' => 'off' (fast native esbuild JSX transform)
 * - 'all' => 'all' (enable React Compiler on /\.[jt]sx?$/)
 * - '1' / 'tsx' / any other truthy value => 'tsx' (enable React Compiler on /\.[jt]sx$/)
 */
export function resolveVitestReactCompilerMode(raw = process.env.BIU_VITEST_REACT_COMPILER) {
  if (raw == null) return 'off'
  const normalized = String(raw).trim().toLowerCase()
  if (!normalized || normalized === '0' || normalized === 'false') return 'off'
  if (normalized === 'all') return 'all'
  return 'tsx'
}

export function getReactCompilerVersion() {
  if (cachedCompilerVersion !== null) return cachedCompilerVersion
  try {
    const pkg = require('babel-plugin-react-compiler/package.json')
    cachedCompilerVersion = typeof pkg?.version === 'string' ? pkg.version : 'unknown'
  } catch {
    cachedCompilerVersion = 'unknown'
  }
  return cachedCompilerVersion
}

async function loadCompilerDeps() {
  if (!compilerDepsPromise) {
    compilerDepsPromise = Promise.all([
      import('@babel/core'),
      import('babel-plugin-react-compiler'),
    ]).then(([babelMod, compilerMod]) => ({
      babel: babelMod.default || babelMod,
      reactCompiler: compilerMod.default || compilerMod,
    }))
  }
  return compilerDepsPromise
}

/**
 * Deterministic SHA-256 cache key hashing:
 * schema version + filePath + ext + sourceCode + compilerVersion + target + isProd + sourceMaps.
 */
export function computeReactCompilerCacheKey({
  filePath,
  ext = undefined,
  sourceCode,
  compilerVersion = getReactCompilerVersion(),
  target = '19',
  isProd = true,
  sourceMaps = true,
}) {
  const normalizedExt = ext ?? extname(filePath)
  const hash = createHash('sha256')
  hash.update(REACT_COMPILER_CACHE_SCHEMA)
  hash.update('\0')
  hash.update(String(filePath))
  hash.update('\0')
  hash.update(String(normalizedExt))
  hash.update('\0')
  hash.update(String(compilerVersion))
  hash.update('\0')
  hash.update(String(target))
  hash.update('\0')
  hash.update(isProd ? 'prod' : 'dev')
  hash.update('\0')
  hash.update(sourceMaps ? 'map' : 'nomap')
  hash.update('\0')
  hash.update(sourceCode)
  return hash.digest('hex')
}

function normalizeSourceMap(map) {
  if (!map || typeof map !== 'object') return null
  const out = {}
  for (const [k, v] of Object.entries(map)) {
    if (v !== undefined) out[k] = v
  }
  return out
}

export async function compileWithReactCompiler({
  code,
  id,
  filePath,
  projectRoot = process.cwd(),
  target = '19',
  sourceMaps = true,
}) {
  const { babel, reactCompiler } = await loadCompilerDeps()
  const parserPlugins = []
  if (!filePath.endsWith('.ts')) parserPlugins.push('jsx')
  if (TS_RE.test(filePath)) parserPlugins.push('typescript')

  const result = await babel.transformAsync(code, {
    babelrc: false,
    configFile: false,
    root: projectRoot,
    filename: id ?? filePath,
    sourceFileName: filePath,
    retainLines: false,
    parserOpts: {
      sourceType: 'module',
      allowAwaitOutsideFunction: true,
      plugins: parserPlugins,
    },
    generatorOpts: {
      importAttributesKeyword: 'with',
      decoratorsBeforeExport: true,
    },
    plugins: [[reactCompiler, { target }]],
    sourceMaps,
  })

  if (!result || typeof result.code !== 'string') return null
  return {
    code: result.code,
    map: normalizeSourceMap(result.map),
  }
}

function isValidCacheEntry(parsed, expectedKey) {
  if (!parsed || typeof parsed !== 'object') return false
  if (parsed.version !== CACHE_ENTRY_VERSION) return false
  if (parsed.key !== expectedKey) return false
  if (typeof parsed.code !== 'string') return false
  if (parsed.map !== null && (typeof parsed.map !== 'object' || Array.isArray(parsed.map))) return false
  return true
}

export function createReactCompilerCache({
  cacheDir,
  compilerVersion = getReactCompilerVersion(),
  target = '19',
  isProd = true,
  maxEntries = DEFAULT_MAX_ENTRIES,
  projectRoot = process.cwd(),
  compile = compileWithReactCompiler,
  disabled = false,
}) {
  let dirReadyPromise = null
  const stats = {
    hits: 0,
    misses: 0,
    corruptions: 0,
    writes: 0,
  }

  function ensureCacheDir() {
    if (!dirReadyPromise) {
      dirReadyPromise = mkdir(cacheDir, { recursive: true }).catch((err) => {
        dirReadyPromise = null
        throw err
      })
    }
    return dirReadyPromise
  }

  function entryPath(key) {
    return join(cacheDir, `${key}.json`)
  }

  function getKey({ filePath, ext = undefined, sourceCode, sourceMaps = true }) {
    return computeReactCompilerCacheKey({
      filePath,
      ext,
      sourceCode,
      compilerVersion,
      target,
      isProd,
      sourceMaps,
    })
  }

  async function readEntry(key) {
    const file = entryPath(key)
    let raw
    try {
      raw = await readFile(file, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') return null
      stats.corruptions += 1
      return null
    }
    try {
      const parsed = JSON.parse(raw)
      if (!isValidCacheEntry(parsed, key)) {
        stats.corruptions += 1
        await unlink(file).catch(() => {})
        return null
      }
      return {
        code: parsed.code,
        map: parsed.map,
      }
    } catch {
      stats.corruptions += 1
      await unlink(file).catch(() => {})
      return null
    }
  }

  async function writeEntry(key, value) {
    const targetFile = entryPath(key)
    const tmpFile = join(cacheDir, `.${key}.${process.pid}.${tmpCounter++}.tmp`)
    try {
      await ensureCacheDir()
      const payload = JSON.stringify({
        version: CACHE_ENTRY_VERSION,
        key,
        code: value.code,
        map: value.map ?? null,
      })
      await writeFile(tmpFile, payload, 'utf8')
      await rename(tmpFile, targetFile)
      stats.writes += 1
    } catch {
      await unlink(tmpFile).catch(() => {})
    }
  }

  async function transform({ id, filePath, code, sourceMaps = true }) {
    const resolvedFilePath = filePath ?? (id ? id.split('?')[0] : '')
    const resolvedId = id ?? resolvedFilePath

    if (disabled) {
      stats.misses += 1
      return compile({
        code,
        id: resolvedId,
        filePath: resolvedFilePath,
        projectRoot,
        target,
        sourceMaps,
      })
    }

    const key = getKey({
      filePath: resolvedFilePath,
      sourceCode: code,
      sourceMaps,
    })

    const cached = await readEntry(key)
    if (cached) {
      stats.hits += 1
      return cached
    }

    stats.misses += 1
    const compiled = await compile({
      code,
      id: resolvedId,
      filePath: resolvedFilePath,
      projectRoot,
      target,
      sourceMaps,
    })

    if (compiled && typeof compiled.code === 'string') {
      const normalized = {
        code: compiled.code,
        map: compiled.map ?? null,
      }
      await writeEntry(key, normalized)
      return normalized
    }

    return compiled
  }

  async function prune() {
    if (disabled || !maxEntries || maxEntries <= 0) return 0
    let files
    try {
      files = await readdir(cacheDir)
    } catch {
      return 0
    }
    const jsonFiles = files.filter((f) => f.endsWith('.json'))
    if (jsonFiles.length <= maxEntries) return 0

    const targetKeep = Math.max(1, Math.floor(maxEntries * 0.8))
    const entries = await Promise.all(
      jsonFiles.map(async (name) => {
        const full = join(cacheDir, name)
        try {
          const st = await stat(full)
          return { full, mtimeMs: st.mtimeMs }
        } catch {
          return null
        }
      }),
    )
    const valid = entries.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs)
    const removeCount = Math.max(0, valid.length - targetKeep)
    let removed = 0
    for (let i = 0; i < removeCount; i++) {
      try {
        await unlink(valid[i].full)
        removed += 1
      } catch {
        // ignore races
      }
    }
    return removed
  }

  return {
    cacheDir,
    stats,
    getKey,
    entryPath,
    readEntry,
    writeEntry,
    transform,
    prune,
  }
}

/**
 * Vite build-only plugin that runs React 19 Compiler with a persistent
 * content-hash disk cache under `<viteCacheDir>/react-compiler-v1`.
 *
 * @param {object} [options]
 * @param {string} [options.cacheDir]
 * @param {string} [options.target]
 * @param {RegExp | RegExp[] | string | ((filePath: string) => boolean)} [options.include]
 * @param {RegExp | RegExp[] | string | ((filePath: string) => boolean)} [options.exclude]
 * @param {number} [options.maxEntries]
 * @param {boolean} [options.disabled]
 * @returns {import('vite').Plugin}
 */
export function cachedReactCompilerPlugin(options = {}) {
  const include = options.include ?? DEFAULT_INCLUDE_RE
  const exclude = options.exclude ?? DEFAULT_EXCLUDE_RE
  const target = options.target ?? '19'
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  const disabled = options.disabled ?? process.env.BIU_REACT_COMPILER_CACHE === '0'
  const filter = createPathFilter(include, exclude)

  let cache = null

  return {
    name: 'biu:cached-react-compiler',
    apply: 'build',
    enforce: 'pre',
    configResolved(config) {
      const resolvedCacheDir = options.cacheDir ?? join(config.cacheDir, REACT_COMPILER_CACHE_SCHEMA)
      cache = createReactCompilerCache({
        cacheDir: resolvedCacheDir,
        target,
        isProd: config.isProduction,
        maxEntries,
        projectRoot: config.root,
        disabled,
      })
    },
    async transform(code, id, transformOptions) {
      if (!cache) return null
      if (id.startsWith('\0')) return null
      if (transformOptions?.ssr === true) return null
      const [filePath] = id.split('?')
      if (!filter(filePath)) return null
      return cache.transform({
        id,
        filePath,
        code,
        sourceMaps: true,
      })
    },
    async buildEnd() {
      if (!cache) return
      await cache.prune()
      if (process.env.BIU_REACT_COMPILER_CACHE_DEBUG === '1') {
        const { hits, misses, corruptions, writes } = cache.stats
        console.log(
          `[react-compiler-cache] hits=${hits} misses=${misses} writes=${writes} corruptions=${corruptions} dir=${cache.cacheDir}`,
        )
      }
    },
  }
}
