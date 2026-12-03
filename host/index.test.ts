import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { loadAndRegisterHostPlugins } from './boot-plugins.ts'
import { shouldAdoptPackedUserData } from './index.ts'

test('production boot prints a BIU mark and clickable Local URL', () => {
  const src = readFileSync(resolve(import.meta.dirname, './index.ts'), 'utf8')
  assert.match(src, /printReadyBanner/)
  assert.match(src, /SHARE_PROXY_UI/)
})

test('shouldAdoptPackedUserData enables migration only for desktop or offline all profiles', () => {
  const prevOnline = process.env.BIU_ONLINE
  try {
    process.env.BIU_ONLINE = '1'
    assert.equal(shouldAdoptPackedUserData('desktop'), true)
    assert.equal(shouldAdoptPackedUserData('cloud-api'), false)
    assert.equal(shouldAdoptPackedUserData('cloud-worker'), false)
    assert.equal(shouldAdoptPackedUserData('all'), false)

    process.env.BIU_ONLINE = '0'
    assert.equal(shouldAdoptPackedUserData('desktop'), true)
    assert.equal(shouldAdoptPackedUserData('cloud-api'), false)
    assert.equal(shouldAdoptPackedUserData('cloud-worker'), false)
    assert.equal(shouldAdoptPackedUserData('all'), true)
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('loadAndRegisterHostPlugins imports enabled packages concurrently and registers in manifest order', async () => {
  const ctx = new Context()
  const started: string[] = []
  const registered: Array<{ id: string; config: unknown }> = []
  const resolvers = new Map<string, () => void>()

  const importer = async (_rootDir: string, pkg: string) => {
    started.push(pkg)
    await new Promise<void>((resolveImport) => {
      resolvers.set(pkg, resolveImport)
    })
    return {
      name: pkg,
      apply(_c: Context, cfg?: unknown) {
        registered.push({ id: pkg, config: cfg })
      },
    }
  }

  const pending = loadAndRegisterHostPlugins(
    ctx,
    '/fake-root',
    [
      { id: 'first', package: '@biu/first', config: { n: 1 } },
      { id: 'disabled', package: '@biu/disabled', enabled: false },
      { id: 'second', package: '@biu/second', config: { n: 2 } },
      { id: 'third', package: '@biu/third' },
    ],
    importer,
  )

  // All enabled imports must have started concurrently before any single one resolves
  assert.deepEqual(started, ['@biu/first', '@biu/second', '@biu/third'])

  // Resolve out of order: third -> second -> first
  resolvers.get('@biu/third')!()
  resolvers.get('@biu/second')!()
  resolvers.get('@biu/first')!()

  const loadedIds = await pending
  assert.deepEqual(loadedIds, ['first', 'second', 'third'])
  // Registration onto Cordis Context preserves deterministic manifest order
  assert.deepEqual(registered, [
    { id: '@biu/first', config: { n: 1 } },
    { id: '@biu/second', config: { n: 2 } },
    { id: '@biu/third', config: undefined },
  ])
})

test('loadAndRegisterHostPlugins wraps import failures with plugin id and package name', async () => {
  const ctx = new Context()
  await assert.rejects(
    () =>
      loadAndRegisterHostPlugins(
        ctx,
        '/fake-root',
        [{ id: 'broken-mod', package: '@biu/broken-mod' }],
        async () => {
          throw new Error('module not found')
        },
      ),
    /failed to import host plugin "broken-mod" \(@biu\/broken-mod\): module not found/,
  )
})
