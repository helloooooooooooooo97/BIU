// @vitest-environment node
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import {
  computeReactCompilerCacheKey,
  createReactCompilerCache,
  getReactCompilerVersion,
  resolveVitestReactCompilerMode,
} from './react-compiler-cache.mjs'

const tempDirs: string[] = []

function makeTempCacheDir() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-react-compiler-cache-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('resolveVitestReactCompilerMode', () => {
  test('defaults to off for unset, empty, 0, and false values', () => {
    assert.equal(resolveVitestReactCompilerMode(undefined), 'off')
    assert.equal(resolveVitestReactCompilerMode(''), 'off')
    assert.equal(resolveVitestReactCompilerMode('   '), 'off')
    assert.equal(resolveVitestReactCompilerMode('0'), 'off')
    assert.equal(resolveVitestReactCompilerMode('false'), 'off')
    assert.equal(resolveVitestReactCompilerMode('FALSE'), 'off')
  })

  test('enables tsx mode for 1 and tsx, and all mode for all', () => {
    assert.equal(resolveVitestReactCompilerMode('1'), 'tsx')
    assert.equal(resolveVitestReactCompilerMode('tsx'), 'tsx')
    assert.equal(resolveVitestReactCompilerMode('TSX'), 'tsx')
    assert.equal(resolveVitestReactCompilerMode('true'), 'tsx')
    assert.equal(resolveVitestReactCompilerMode('all'), 'all')
    assert.equal(resolveVitestReactCompilerMode('  ALL  '), 'all')
  })
})

describe('computeReactCompilerCacheKey', () => {
  test('hashes filePath, ext, sourceCode, compilerVersion, target, and isProd deterministically', () => {
    const base = {
      filePath: '/repo/src/App.tsx',
      sourceCode: 'export function App() { return <div /> }',
      compilerVersion: '1.0.0',
      target: '19',
      isProd: true,
    }
    const key1 = computeReactCompilerCacheKey(base)
    const key2 = computeReactCompilerCacheKey({ ...base })
    assert.equal(key1, key2)
    assert.match(key1, /^[0-9a-f]{64}$/)

    assert.notEqual(key1, computeReactCompilerCacheKey({ ...base, sourceCode: `${base.sourceCode}\n` }))
    assert.notEqual(key1, computeReactCompilerCacheKey({ ...base, filePath: '/repo/src/Other.tsx' }))
    assert.notEqual(key1, computeReactCompilerCacheKey({ ...base, ext: '.jsx' }))
    assert.notEqual(key1, computeReactCompilerCacheKey({ ...base, compilerVersion: '1.0.1' }))
    assert.notEqual(key1, computeReactCompilerCacheKey({ ...base, target: '18' }))
    assert.notEqual(key1, computeReactCompilerCacheKey({ ...base, isProd: false }))
  })
})

describe('createReactCompilerCache', () => {
  test('misses on cold compile, writes to disk, and serves identical code+map on warm hit without recompiling', async () => {
    const cacheDir = makeTempCacheDir()
    let compileCalls = 0
    const mockCompile = async ({ code, filePath }: { code: string; filePath: string }) => {
      compileCalls += 1
      return {
        code: `/* compiled:${compileCalls} */\n${code}`,
        map: { version: 3, sources: [filePath], names: [], mappings: 'AAAA' },
      }
    }

    const cache1 = createReactCompilerCache({
      cacheDir,
      compilerVersion: '1.0.0',
      target: '19',
      isProd: true,
      compile: mockCompile,
    })

    const input = {
      id: '/repo/src/Button.tsx',
      filePath: '/repo/src/Button.tsx',
      code: 'export function Button({ label }: { label: string }) { return <button>{label}</button> }',
    }

    const first = await cache1.transform(input)
    assert.equal(compileCalls, 1)
    assert.equal(cache1.stats.misses, 1)
    assert.equal(cache1.stats.hits, 0)
    assert.equal(cache1.stats.writes, 1)
    assert.equal(first?.code, `/* compiled:1 */\n${input.code}`)
    assert.deepEqual(first?.map, { version: 3, sources: [input.filePath], names: [], mappings: 'AAAA' })

    // Second transform via a brand-new cache instance must hit disk without invoking compiler
    const cache2 = createReactCompilerCache({
      cacheDir,
      compilerVersion: '1.0.0',
      target: '19',
      isProd: true,
      compile: async () => {
        throw new Error('compiler should not be called on cache hit')
      },
    })

    const second = await cache2.transform(input)
    assert.equal(compileCalls, 1)
    assert.equal(cache2.stats.hits, 1)
    assert.equal(cache2.stats.misses, 0)
    assert.deepEqual(second, first)
  })

  test('invalidates cache on source edit and compiler version bump', async () => {
    const cacheDir = makeTempCacheDir()
    let compileCalls = 0
    const mockCompile = async ({ code }: { code: string }) => {
      compileCalls += 1
      return { code: `/* v${compileCalls} */ ${code}`, map: null }
    }

    const cacheV1 = createReactCompilerCache({
      cacheDir,
      compilerVersion: '1.0.0',
      compile: mockCompile,
    })

    const filePath = '/repo/src/Counter.tsx'
    const res1 = await cacheV1.transform({ id: filePath, filePath, code: 'export const n = 1' })
    assert.equal(compileCalls, 1)
    assert.equal(res1?.code, '/* v1 */ export const n = 1')

    // Editing source code invalidates cache
    const res2 = await cacheV1.transform({ id: filePath, filePath, code: 'export const n = 2' })
    assert.equal(compileCalls, 2)
    assert.equal(res2?.code, '/* v2 */ export const n = 2')

    // Bumping compiler version invalidates cache for original source code
    const cacheV2 = createReactCompilerCache({
      cacheDir,
      compilerVersion: '1.1.0',
      compile: mockCompile,
    })
    const res3 = await cacheV2.transform({ id: filePath, filePath, code: 'export const n = 1' })
    assert.equal(compileCalls, 3)
    assert.equal(res3?.code, '/* v3 */ export const n = 1')
  })

  test('recovers cleanly from corrupted JSON or invalid cache schema', async () => {
    const cacheDir = makeTempCacheDir()
    let compileCalls = 0
    const cache = createReactCompilerCache({
      cacheDir,
      compilerVersion: '1.0.0',
      compile: async ({ code }: { code: string }) => {
        compileCalls += 1
        return { code: `/* fresh:${compileCalls} */ ${code}`, map: null }
      },
    })

    const input = {
      id: '/repo/src/Card.tsx',
      filePath: '/repo/src/Card.tsx',
      code: 'export function Card() { return <section /> }',
    }
    const key = cache.getKey({ filePath: input.filePath, sourceCode: input.code })
    const file = cache.entryPath(key)

    // Case 1: truncated/malformed JSON
    writeFileSync(file, '{"version":1,"code":', 'utf8')
    const recovered1 = await cache.transform(input)
    assert.equal(compileCalls, 1)
    assert.equal(cache.stats.corruptions, 1)
    assert.equal(recovered1?.code, `/* fresh:1 */ ${input.code}`)

    // Subsequent call hits the freshly healed entry
    const hitAfterHeal = await cache.transform(input)
    assert.equal(compileCalls, 1)
    assert.equal(cache.stats.hits, 1)
    assert.deepEqual(hitAfterHeal, recovered1)

    // Case 2: syntactically valid JSON with mismatched key / invalid payload
    writeFileSync(file, JSON.stringify({ version: 1, key: 'wrong-key', code: 'stale', map: null }), 'utf8')
    const recovered2 = await cache.transform(input)
    assert.equal(compileCalls, 2)
    assert.equal(cache.stats.corruptions, 2)
    assert.equal(recovered2?.code, `/* fresh:2 */ ${input.code}`)
  })

  test('prunes oldest entries when cache exceeds maxEntries', async () => {
    const cacheDir = makeTempCacheDir()
    const cache = createReactCompilerCache({
      cacheDir,
      compilerVersion: '1.0.0',
      maxEntries: 5,
      compile: async ({ code }: { code: string }) => ({ code, map: null }),
    })

    const baseTimeSec = Math.floor(Date.now() / 1000) - 100
    for (let i = 0; i < 8; i++) {
      const code = `export const item = ${i}`
      const filePath = `/repo/src/item-${i}.tsx`
      await cache.transform({ id: filePath, filePath, code })
      const key = cache.getKey({ filePath, sourceCode: code })
      const ts = baseTimeSec + i * 10
      utimesSync(cache.entryPath(key), ts, ts)
    }

    const removed = await cache.prune()
    assert.equal(removed, 4) // 8 -> floor(5 * 0.8) = 4 kept
    const remaining = readdirSync(cacheDir).filter((f) => f.endsWith('.json'))
    assert.equal(remaining.length, 4)

    // Newest entry (item 7) must still be a cache hit
    const newestKey = cache.getKey({ filePath: '/repo/src/item-7.tsx', sourceCode: 'export const item = 7' })
    assert.notEqual(await cache.readEntry(newestKey), null)
    // Oldest entry (item 0) must have been evicted
    const oldestKey = cache.getKey({ filePath: '/repo/src/item-0.tsx', sourceCode: 'export const item = 0' })
    assert.equal(await cache.readEntry(oldestKey), null)
  })

  test('end-to-end compiles a React component with babel-plugin-react-compiler and caches JS + sourcemap', async () => {
    const cacheDir = makeTempCacheDir()
    const version = getReactCompilerVersion()
    assert.notEqual(version, 'unknown')

    const source = `
import { useState } from 'react'
export function Greeting({ name }: { name: string }) {
  const [count, setCount] = useState(0)
  return <button onClick={() => setCount((c) => c + 1)}>{name}: {count}</button>
}
`
    const filePath = '/repo/src/Greeting.tsx'

    const coldCache = createReactCompilerCache({ cacheDir, isProd: true, target: '19' })
    const cold = await coldCache.transform({ id: filePath, filePath, code: source })
    assert.ok(cold && typeof cold.code === 'string')
    assert.match(cold.code, /react\/compiler-runtime/)
    assert.ok(cold.map && typeof cold.map === 'object')
    assert.equal(coldCache.stats.misses, 1)

    const warmCache = createReactCompilerCache({
      cacheDir,
      isProd: true,
      target: '19',
      compile: async () => {
        throw new Error('warm cache must not invoke Babel')
      },
    })
    const warm = await warmCache.transform({ id: filePath, filePath, code: source })
    assert.equal(warmCache.stats.hits, 1)
    assert.deepEqual(warm, cold)
  })
})
