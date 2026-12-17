/** @vitest-environment node */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { PluginStoreService } from './store.ts'
import { readStateAsync, readStateSync, writeStateAsync } from './plugin-manifest-io.ts'

function createDistributedBlobStub(): BlobStorePort {
  return {
    driver: 's3',
    isDistributed: true,
    async put(key, data) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
      return { key, size: buf.length, updatedAt: Date.now() }
    },
    async get() {
      return null
    },
    async head() {
      return null
    },
    async delete() {
      return false
    },
    async list() {
      return []
    },
    async putCas() {
      throw new Error('not implemented in stub')
    },
    async getCas() {
      return null
    },
    signAssetTicket() {
      return { uid: '', ws: '', exp: 0, sig: '' }
    },
    verifyAssetTicket() {
      return null
    },
    resolveDownloadUrl(name) {
      return `/api/db/file/${name}`
    },
  }
}

describe('core-plugin-system cloud/distributed zero-local-disk isolation', () => {
  const tempDirs: string[] = []
  const origOnline = process.env.BIU_ONLINE
  const origProfile = process.env.BIU_PROFILE

  afterEach(() => {
    if (origOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = origOnline
    if (origProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = origProfile
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  test('cloud mode (BIU_PROFILE=cloud-api / BIU_ONLINE=1): open() and state updates create ZERO files or directories on local disk', async () => {
    const root = mkdtempSync(join(tmpdir(), 'biu-plugin-cloud-zero-disk-'))
    tempDirs.push(root)
    process.env.BIU_PROFILE = 'cloud-api'
    process.env.BIU_ONLINE = '1'

    const pluginDir = join(root, 'nested', '.plugin')
    const statePath = join(pluginDir, 'store.json')
    const sandboxDir = join(root, 'nested', '.plugin-dev')
    const versionsDir = join(root, 'nested', '.plugin-versions')

    const ctx = new Context()
    const store = new PluginStoreService(ctx, pluginDir, statePath, sandboxDir, versionsDir).open()
    try {
      assert.deepEqual(readdirSync(root), [], 'open() in cloud mode must not create stateDir or sandboxDir')

      const priv = store as unknown as {
        sandboxWatch: unknown
        state: { enabled: string[]; lastRunAt: Record<string, number>; pinnedVersions: Record<string, string> }
        setEnabled: (id: string, enabled: boolean) => Promise<void>
        setLocalPinnedVersion: (id: string, hash: string | null) => Promise<void>
        touchLastRun: (id: string) => Promise<void>
      }
      assert.equal(priv.sandboxWatch, null, 'open() in cloud mode must not attach fs.watch to sandboxDir')

      await priv.setEnabled('demo-plugin', true)
      await priv.setLocalPinnedVersion('demo-plugin', 'abcdef123456')
      await priv.touchLastRun('demo-plugin')
      await writeStateAsync(statePath, priv.state)

      assert.deepEqual(readdirSync(root), [], 'state mutations in cloud mode must create ZERO files or directories')
      assert.equal(existsSync(statePath), false)
      assert.equal(existsSync(sandboxDir), false)
      assert.deepEqual(readStateSync(statePath), { enabled: [], lastRunAt: {}, pinnedVersions: {} })
      assert.deepEqual(await readStateAsync(statePath), { enabled: [], lastRunAt: {}, pinnedVersions: {} })

      const ctxAsync = new Context()
      const storeAsync = await new PluginStoreService(ctxAsync, pluginDir, statePath, sandboxDir, versionsDir).openAsync()
      try {
        assert.deepEqual(readdirSync(root), [], 'openAsync() in cloud mode must not create stateDir or sandboxDir')
        assert.equal((storeAsync as unknown as { sandboxWatch: unknown }).sandboxWatch, null)
      } finally {
        await ctxAsync.fiber.dispose()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('distributed BlobStorePort (isDistributed=true): open() and state updates create ZERO files or directories even outside BIU_ONLINE', async () => {
    const root = mkdtempSync(join(tmpdir(), 'biu-plugin-dist-blob-zero-disk-'))
    tempDirs.push(root)
    delete process.env.BIU_PROFILE
    delete process.env.BIU_ONLINE

    const pluginDir = join(root, '.plugin')
    const statePath = join(pluginDir, 'store.json')
    const sandboxDir = join(root, '.plugin-dev')
    const versionsDir = join(root, '.plugin-versions')

    const ctx = new Context()
    ctx.provide('blob' as never)
    ctx.set('blob' as never, createDistributedBlobStub() as never)
    const store = new PluginStoreService(ctx, pluginDir, statePath, sandboxDir, versionsDir).open()
    try {
      assert.deepEqual(readdirSync(root), [], 'open() with distributed BlobStorePort must create ZERO local directories')

      const priv = store as unknown as {
        sandboxWatch: unknown
        setEnabled: (id: string, enabled: boolean) => Promise<void>
        setLocalPinnedVersion: (id: string, hash: string | null) => Promise<void>
        touchLastRun: (id: string) => Promise<void>
      }
      assert.equal(priv.sandboxWatch, null)

      await priv.setEnabled('demo-plugin', true)
      await priv.setLocalPinnedVersion('demo-plugin', 'abcdef123456')
      await priv.touchLastRun('demo-plugin')

      assert.deepEqual(readdirSync(root), [], 'state mutations with distributed BlobStorePort must create ZERO local files')
      assert.equal(existsSync(statePath), false)
      assert.equal(existsSync(sandboxDir), false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('desktop mode continues to persist store.json locally', async () => {
    const root = mkdtempSync(join(tmpdir(), 'biu-plugin-desktop-disk-'))
    tempDirs.push(root)
    delete process.env.BIU_PROFILE
    delete process.env.BIU_ONLINE

    const pluginDir = join(root, '.plugin')
    const statePath = join(pluginDir, 'store.json')
    const sandboxDir = join(root, '.plugin-dev')
    const versionsDir = join(root, '.plugin-versions')

    const ctx = new Context()
    const store = new PluginStoreService(ctx, pluginDir, statePath, sandboxDir, versionsDir).open()
    try {
      const priv = store as unknown as {
        setEnabled: (id: string, enabled: boolean) => Promise<void>
      }
      await priv.setEnabled('demo-plugin', true)
      assert.equal(existsSync(statePath), true)
      const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as { enabled: string[] }
      assert.deepEqual(persisted.enabled, ['demo-plugin'])
      const ctx2 = new Context()
      const store2 = await new PluginStoreService(ctx2, pluginDir, statePath, sandboxDir, versionsDir).openAsync()
      try {
        const priv2 = store2 as unknown as { state: { enabled: string[] } }
        assert.deepEqual(priv2.state.enabled, ['demo-plugin'])
      } finally {
        await ctx2.fiber.dispose()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
