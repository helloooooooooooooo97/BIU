import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context, Service } from 'cordis'
import type { BlobStorePort } from '@biu/host-plugin-loader/ports'
import { DatabaseService } from './index.ts'

class MockBlobDriver extends Service implements BlobStorePort {
  readonly driver = 'mock'
  constructor(ctx: Context) {
    super(ctx, 'blob')
  }
  async put() {
    return { key: 'k', size: 0 }
  }
  async get() {
    return null
  }
  async head() {
    return null
  }
  async delete() {
    return false
  }
  async list() {
    return []
  }
  async putCas() {
    return { hash: 'h', name: 'n', size: 0 }
  }
  async getCas() {
    return null
  }
  signAssetTicket() {
    return { uid: 'u', ws: 'w', exp: 0, sig: 's' }
  }
  verifyAssetTicket() {
    return null
  }
  resolveDownloadUrl(name: string) {
    return `/api/db/file/${name}`
  }
}

test('DatabaseService binds blob driver reactively regardless of plugin registration order', async () => {
  const ctx = new Context()
  const dbFiber = ctx.plugin((c) => {
    new DatabaseService(c)
  })
  await dbFiber
  const db = ctx.get('database') as DatabaseService
  assert.equal(db.assets.blobStore(), undefined)

  // blob 驱动后挂载时，通过 ctx.inject(['blob']) 自动绑定
  const blobFiber = ctx.plugin((c) => {
    new MockBlobDriver(c)
  })
  await blobFiber
  assert.equal(db.assets.blobStore()?.driver, 'mock')

  // blob 驱动卸载时自动解绑
  await blobFiber.dispose()
  assert.equal(db.assets.blobStore(), undefined)

  await dbFiber.dispose()
  await ctx.fiber.dispose()
})
