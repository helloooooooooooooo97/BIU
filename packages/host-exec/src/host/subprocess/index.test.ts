import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as fs from '@biu/host-exec/fs'
import * as sandbox from '@biu/host-exec/sandbox'
import * as subprocess from './index.ts'

async function runtime() {
  const ctx = new Context()
  await ctx.plugin(tools)
  const workspace = await mkdtemp(join(tmpdir(), 'cordis-sub-'))
  await ctx.plugin(fs, { root: workspace })
  await ctx.plugin(sandbox)
  await ctx.plugin(subprocess)
  return ctx
}

test.skipIf(process.platform === 'win32')('timeout kills pipeline so run does not hang on leftover stdout holders', async () => {
  const ctx = await runtime()
  const started = Date.now()
  const result = await ctx.subprocess.run({
    argv: subprocess.posixShellArgv('sleep 30 | cat'),
    timeoutMs: 400,
  })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 2500, `still hung after ${elapsed}ms`)
  assert.notEqual(result.code, 0)
})

test.skipIf(process.platform === 'win32')('onStdout sees incremental output', async () => {
  const ctx = await runtime()
  const seen: string[] = []
  const result = await ctx.subprocess.run({
    argv: subprocess.posixShellArgv('printf a; printf b'),
    onStdout: (_chunk, acc) => seen.push(acc.stdout),
  })
  assert.equal(result.stdout, 'ab')
  assert.ok(seen.length >= 1)
  assert.equal(seen.at(-1), 'ab')
})

test.skipIf(process.platform === 'win32')('abort kills pipeline children', async () => {
  const ctx = await runtime()
  const abort = new AbortController()
  const started = Date.now()
  const pending = ctx.subprocess.run({ argv: subprocess.posixShellArgv('sleep 30 | cat') }, abort.signal)
  setTimeout(() => abort.abort(), 200)
  await pending
  const elapsed = Date.now() - started
  assert.ok(elapsed < 2500, `abort still hung after ${elapsed}ms`)
})

test('ConcurrencyLimiter enforces maxQueue and queueTimeoutMs', async () => {
  const limiter = new subprocess.ConcurrencyLimiter()
  const hold = await limiter.acquire(1, undefined, { maxQueue: 1, queueTimeoutMs: 5000 })
  const waiter = limiter.acquire(1, undefined, { maxQueue: 1, queueTimeoutMs: 5000 })
  await assert.rejects(() => limiter.acquire(1, undefined, { maxQueue: 1, queueTimeoutMs: 5000 }), /queue full/)
  hold()
  const releaseWaiter = await waiter
  await assert.rejects(() => limiter.acquire(1, undefined, { maxQueue: 4, queueTimeoutMs: 30 }), /timed out/)
  releaseWaiter()
  assert.equal(limiter.isIdle, true)
})

test('SubprocessService.getTenantLimiter never evicts active tenant limiters', async () => {
  const ctx = await runtime()
  const activeLim = ctx.subprocess.getTenantLimiter('tenant-active', 2)
  const release = await activeLim.acquire(1)
  ctx.subprocess.getTenantLimiter('tenant-idle-1', 2)
  ctx.subprocess.getTenantLimiter('tenant-idle-2', 2)
  // tenant-active must still be the exact same limiter instance (not evicted!)
  const fetched = ctx.subprocess.getTenantLimiter('tenant-active', 2)
  assert.equal(fetched, activeLim)
  assert.equal(fetched.activeCount, 1)
  release()
})

test.skipIf(process.platform === 'win32')('disposing subprocess service terminates live children', async () => {
  const ctx = await runtime()
  const started = Date.now()
  const pending = ctx.subprocess.run({ argv: subprocess.posixShellArgv('sleep 30') })
  await new Promise((r) => setTimeout(r, 150))
  await ctx.fiber.dispose()
  const result = await pending
  const elapsed = Date.now() - started
  assert.ok(elapsed < 2500, `dispose did not terminate child promptly (${elapsed}ms)`)
  assert.notEqual(result.code, 0)
})

test('D8: SubprocessService.run rejects NUL-byte argv and releases concurrency slots on synchronous spawn throws', async () => {
  const { runWithAccount, runWithRequestWorkspace } = await import('@biu/host-runtime/data-paths')
  const prevMax = process.env.BIU_SANDBOX_MAX_CONCURRENCY
  const prevTenantMax = process.env.BIU_TENANT_SUBPROCESS_MAX_CONCURRENCY
  process.env.BIU_SANDBOX_MAX_CONCURRENCY = '2'
  process.env.BIU_TENANT_SUBPROCESS_MAX_CONCURRENCY = '2'
  try {
    const ctx = await runtime()

    await runWithRequestWorkspace('ws-d8', () =>
      runWithAccount('acc-d8', async () => {
        // Repeat more times than the concurrency cap (2) — must never leak slots
        for (let i = 0; i < 5; i += 1) {
          await assert.rejects(() => ctx.subprocess.run({ argv: ['echo\0hi'] }), /NUL/)
          await assert.rejects(() => ctx.subprocess.run({ argv: ['echo', 'a\0b'] }), /NUL/)
          await assert.rejects(() => ctx.subprocess.run({ argv: [] }), /non-empty/)
          // Trigger synchronous spawn throw AFTER passing argv validation (NUL byte in env value)
          await assert.rejects(
            () => ctx.subprocess.run({ argv: ['echo', 'ok'], env: { BAD_ENV: 'foo\0bar' } }),
            /ERR_INVALID_ARG_VALUE|null bytes|NUL/i,
          )
        }

        const stats = ctx.subprocess.getGaugeStats()
        assert.equal(stats.active, 0, 'global limiter must not leak slots after sync spawn throws')
        const tenantLim = ctx.subprocess.getTenantLimiter('ws-d8\0acc-d8')
        assert.equal(tenantLim.activeCount, 0, 'tenant limiter must not leak slots after sync spawn throws')

        // Subsequent valid command runs immediately without hitting queue/deadlock
        if (process.platform !== 'win32') {
          const ok = await ctx.subprocess.run({ argv: subprocess.posixShellArgv('printf alive') })
          assert.equal(ok.code, 0)
          assert.equal(ok.stdout, 'alive')
        }
      }),
    )
  } finally {
    if (prevMax === undefined) delete process.env.BIU_SANDBOX_MAX_CONCURRENCY
    else process.env.BIU_SANDBOX_MAX_CONCURRENCY = prevMax
    if (prevTenantMax === undefined) delete process.env.BIU_TENANT_SUBPROCESS_MAX_CONCURRENCY
    else process.env.BIU_TENANT_SUBPROCESS_MAX_CONCURRENCY = prevTenantMax
  }
})
