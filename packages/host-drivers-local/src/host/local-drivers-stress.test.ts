import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Context } from 'cordis'
import { LocalFsBlobDriver } from './blob-fs.ts'
import { MemoryRealtimeDriver } from './realtime-memory.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('host-drivers-local stress & chaos regressions', () => {
  it('1. LocalFsBlobDriver rejects null-byte and traversal keys cleanly', async () => {
    const dir = makeTempDir('biu-blobfs-chaos-')
    const ctx = new Context()
    const blob = new LocalFsBlobDriver(ctx, { rootDir: dir })
    try {
      await expect(blob.put('foo\0bar.txt', 'x')).rejects.toThrow(/invalid blob key/i)
      await expect(blob.put('../escape.txt', 'x')).rejects.toThrow(/invalid blob key/i)
      await expect(blob.get('a/b\0c')).rejects.toThrow(/invalid blob key/i)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('2. MemoryRealtimeDriver.issueWsTicket burst (4000 tickets) stays fast without O(N^2) full-map prune per call', async () => {
    const ctx = new Context()
    const rt = new MemoryRealtimeDriver(ctx)
    try {
      const now = Date.now()
      const t0 = performance.now()
      for (let i = 0; i < 4000; i += 1) {
        rt.issueWsTicket({
          accountId: `u_${i}`,
          workspaceId: 'ws_1',
          sessionToken: 'tok',
          now,
        })
      }
      const elapsedMs = performance.now() - t0
      console.log('[METRIC MemoryRealtimeDriver.issueWsTicket x4000]', {
        elapsedMs: Math.round(elapsedMs * 100) / 100,
      })
      // Before fix: O(N^2) = 8,000,000 map iterations -> >150ms+
      expect(elapsedMs).toBeLessThan(80)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
