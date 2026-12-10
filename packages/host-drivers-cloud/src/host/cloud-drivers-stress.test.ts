import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { Context } from 'cordis'
import type { Redis, RedisOptions } from 'ioredis'
import { RedisAgentDispatchDriver } from './redis-agent-dispatch.ts'
import { S3BlobDriver } from './s3-blob.ts'
import type { S3Client } from '@aws-sdk/client-s3'

class MockRedisClient extends EventEmitter {
  status = 'ready'
  subscribeFn: (ch: string) => Promise<number> = async () => 1
  lpushFn: (k: string, v: string) => Promise<number> = async () => 1
  unsubscribe = async () => 0
  publish = async () => 1
  disconnect = () => {
    this.status = 'end'
  }
  subscribe(ch: string) {
    return this.subscribeFn(ch)
  }
  lpush(k: string, v: string) {
    return this.lpushFn(k, v)
  }
}

describe('host-drivers-cloud stress & chaos regressions', () => {
  it('1. RedisAgentDispatchDriver does not emit UnhandledPromiseRejection when disposed during sub.subscribe', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)

    const ctx = new Context()
    const clients: MockRedisClient[] = []
    let releaseSub!: () => void
    const driver = new RedisAgentDispatchDriver(ctx, {
      url: 'redis://127.0.0.1:6379',
      workerEnabled: false,
      createClient: (_url: string, _opts: RedisOptions) => {
        const c = new MockRedisClient()
        clients.push(c)
        return c as unknown as Redis
      },
    })

    try {
      const subClient = clients[1]!
      subClient.subscribeFn = () =>
        new Promise<number>((_resolve, reject) => {
          releaseSub = () => reject(new Error('sub-disconnected'))
        })

      const p = driver.dispatchSessionTurn({ sessionId: 'sess-1', prompt: 'hi' })
      // Wait a tick so dispatchSessionTurn is suspended on await this.sub.subscribe(replyCh)
      await new Promise((r) => setTimeout(r, 10))
      // Dispose the context -> disposeDriver() rejects resultPromise BEFORE await resultPromise is reached!
      await ctx.fiber.dispose()
      releaseSub()

      await expect(p).rejects.toThrow()
      await new Promise((r) => setTimeout(r, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('2. S3BlobDriver.get enforces requestTimeoutMs even if response Body stream hangs', async () => {
    const ctx = new Context()
    const fakeS3 = {
      send: async () => ({
        Body: {
          transformToByteArray: () => new Promise<Uint8Array>(() => {}), // hangs forever
        },
      }),
      destroy: () => {},
    } as unknown as S3Client

    const driver = new S3BlobDriver(ctx, {
      bucket: 'test-bucket',
      requestTimeoutMs: 500,
      client: fakeS3,
    })
    try {
      await expect(driver.get('test.txt')).rejects.toThrow(/timeout|abort/i)
      expect(driver.getGaugeStats().errors).toBe(1)
    } finally {
      await ctx.fiber.dispose()
    }
  }, 3000)
})
