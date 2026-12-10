import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as fs from '../fs/index.ts'
import * as sandbox from '../sandbox/index.ts'
import * as subprocess from './index.ts'
import * as jobs from './jobs.ts'

const disposers: Array<() => Promise<unknown> | unknown> = []

afterEach(async () => {
  while (disposers.length) {
    const d = disposers.pop()!
    await Promise.resolve(d()).catch(() => undefined)
  }
})

async function setupExec() {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'biu-exec-stress-'))
  await ctx.plugin(tools)
  await ctx.plugin(fs, { root })
  await ctx.plugin(sandbox, { driver: 'none', dataRoot: root })
  const subFork = await ctx.plugin(subprocess)
  const jobsFork = await ctx.plugin(jobs)
  disposers.push(() => jobsFork.dispose(), () => subFork.dispose())
  return { ctx, root }
}

describe('host-exec subprocess & jobs stress', () => {
  test('large stdin to fast-exiting child does not crash process with unhandled EPIPE', async () => {
    const { ctx } = await setupExec()
    const bigStdin = 'X'.repeat(2 * 1024 * 1024)
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        ctx.subprocess.run({
          argv: [process.execPath, '-e', 'process.exit(0)'],
          stdin: bigStdin,
          timeoutMs: 5000,
        }),
      ),
    )
    for (const r of results) {
      expect(r.code).toBe(0)
    }
    expect(ctx.subprocess.getGaugeStats().active).toBe(0)
  })

  test('non-finite or >32-bit timeoutMs does not trigger immediate 1ms timer overflow kill', async () => {
    const { ctx } = await setupExec()
    const res = await ctx.subprocess.run({
      argv: [process.execPath, '-e', 'setTimeout(() => { process.stdout.write("ok"); }, 40)'],
      timeoutMs: Number.POSITIVE_INFINITY,
    })
    expect(res.code).toBe(0)
    expect(res.stdout).toBe('ok')
  })

  test('caps noisy 8MB stdout output without OOM and drains pipe cleanly', async () => {
    const { ctx } = await setupExec()
    const res = await ctx.subprocess.run({
      argv: [
        process.execPath,
        '-e',
        'const chunk = "A".repeat(65536); for (let i = 0; i < 128; i++) process.stdout.write(chunk);',
      ],
      timeoutMs: 10_000,
    })
    expect(res.code).toBe(0)
    expect(res.stdout).toContain('output truncated at')
    expect(res.stdout.length).toBeLessThanOrEqual(4 * 1024 * 1024 + 200)
  })

  test('concurrent queue burst with mid-queue aborts never deadlocks or leaks slots', async () => {
    const prevConc = process.env.BIU_SANDBOX_MAX_CONCURRENCY
    const prevQueue = process.env.BIU_SANDBOX_MAX_QUEUE
    process.env.BIU_SANDBOX_MAX_CONCURRENCY = '2'
    process.env.BIU_SANDBOX_MAX_QUEUE = '32'
    try {
      const { ctx } = await setupExec()
      const controllers = Array.from({ length: 12 }, () => new AbortController())
      const promises = controllers.map((ac, idx) =>
        ctx.subprocess
          .run(
            {
              argv: [process.execPath, '-e', 'setTimeout(() => process.stdout.write("done"), 40)'],
              timeoutMs: 5000,
            },
            ac.signal,
          )
          .then(
            (r) => ({ ok: true as const, r, idx }),
            (e) => ({ ok: false as const, e: String(e), idx }),
          ),
      )
      // Abort half of the queued requests immediately
      for (let i = 4; i < 10; i++) controllers[i]!.abort()
      const outcomes = await Promise.all(promises)
      expect(outcomes.filter((o) => o.ok).length).toBeGreaterThanOrEqual(4)
      expect(outcomes.filter((o) => !o.ok).length).toBeGreaterThanOrEqual(4)
      expect(ctx.subprocess.getGaugeStats().active).toBe(0)
      expect(ctx.subprocess.getGaugeStats().queued).toBe(0)
    } finally {
      if (prevConc === undefined) delete process.env.BIU_SANDBOX_MAX_CONCURRENCY
      else process.env.BIU_SANDBOX_MAX_CONCURRENCY = prevConc
      if (prevQueue === undefined) delete process.env.BIU_SANDBOX_MAX_QUEUE
      else process.env.BIU_SANDBOX_MAX_QUEUE = prevQueue
    }
  })

  test('jobs.start caps retained finished job output to prevent multi-GB heap retention', async () => {
    const { ctx } = await setupExec()
    const started = await ctx.jobs.start([
      process.execPath,
      '-e',
      'process.stdout.write("B".repeat(600000))',
    ])
    let collected = ctx.jobs.collect(started.id)
    for (let i = 0; i < 50 && collected.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 30))
      collected = ctx.jobs.collect(started.id)
    }
    expect(collected.status).toBe('done')
    expect(collected.result?.stdout).toContain('retained job output truncated')
    expect((collected.result?.stdout.length ?? 0)).toBeLessThanOrEqual(jobs.MAX_RETAINED_JOB_OUTPUT_CHARS + 200)
  })
})
