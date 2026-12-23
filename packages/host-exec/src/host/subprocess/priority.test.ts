import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as fs from '@biu/host-exec/fs'
import * as sandbox from '@biu/host-exec/sandbox'
import * as subprocess from './index.ts'
import {
  isHeavyCommand,
  resolveChildConcurrencyWorkers,
  resolveHeavyCmdConcurrency,
  resolveLightCmdConcurrency,
  sanitizeChildProcessEnv,
  stripPreserveSymlinksFromNodeOptions,
  wrapArgvWithOsPriority,
} from './priority.ts'

async function runtime() {
  const ctx = new Context()
  await ctx.plugin(tools)
  const workspace = await mkdtemp(join(tmpdir(), 'biu-priority-sub-'))
  await ctx.plugin(fs, { root: workspace })
  await ctx.plugin(sandbox)
  await ctx.plugin(subprocess)
  return ctx
}

describe('subprocess priority, env hygiene, and heavy-command classification', () => {
  test('stripPreserveSymlinksFromNodeOptions strips --preserve-symlinks while keeping other flags', () => {
    assert.equal(stripPreserveSymlinksFromNodeOptions('--preserve-symlinks'), undefined)
    assert.equal(stripPreserveSymlinksFromNodeOptions('  --preserve-symlinks  '), undefined)
    assert.equal(
      stripPreserveSymlinksFromNodeOptions('--max-old-space-size=4096 --preserve-symlinks --enable-source-maps'),
      '--max-old-space-size=4096 --enable-source-maps',
    )
    assert.equal(stripPreserveSymlinksFromNodeOptions('--preserve-symlinks-main'), '--preserve-symlinks-main')
  })

  test('sanitizeChildProcessEnv forces UV_THREADPOOL_SIZE=4, strips --preserve-symlinks, and injects bounded ??= worker defaults', () => {
    const sanitized = sanitizeChildProcessEnv(
      {
        PATH: '/usr/bin',
        UV_THREADPOOL_SIZE: '16',
        NODE_OPTIONS: '--preserve-symlinks --trace-warnings',
        VITEST_MAX_WORKERS: '5',
      },
      'heavy',
      { cpuCount: 10, hostEnv: {} },
    )

    assert.equal(sanitized.NODE_OPTIONS, '--trace-warnings')
    assert.equal(sanitized.UV_THREADPOOL_SIZE, '4')
    // Preserves caller-specified value (??=)
    assert.equal(sanitized.VITEST_MAX_WORKERS, '5')
    // Injects defaults scaled to clamp(floor(10/4), 1, 2) = 2
    assert.equal(sanitized.VITEST_MIN_THREADS, '1')
    assert.equal(sanitized.VITEST_MAX_THREADS, '2')
    assert.equal(sanitized.JEST_MAX_WORKERS, '2')
    assert.equal(sanitized.RAYON_NUM_THREADS, '2')
    assert.equal(sanitized.CARGO_BUILD_JOBS, '2')
    assert.equal(sanitized.GOMAXPROCS, '2')
    assert.equal(sanitized.MAKEFLAGS, '-j2')
    assert.equal(sanitized.ESBUILD_WORKER_THREADS, '2')
    assert.equal(sanitized.TURBO_CONCURRENCY, '2')
    assert.equal(sanitized.npm_config_update_notifier, 'false')
    assert.equal(sanitized.npm_config_audit, 'false')
    assert.equal(sanitized.npm_config_fund, 'false')

    // Small CPU counts clamp worker defaults to 1
    assert.equal(resolveChildConcurrencyWorkers(2), 1)
    assert.equal(resolveChildConcurrencyWorkers(4), 1)
    assert.equal(resolveChildConcurrencyWorkers(8), 2)
    assert.equal(resolveChildConcurrencyWorkers(64), 2)

    // Deletes NODE_OPTIONS completely when only --preserve-symlinks was present
    const strippedOnly = sanitizeChildProcessEnv(
      { NODE_OPTIONS: '--preserve-symlinks' },
      'light',
      { cpuCount: 4, hostEnv: {} },
    )
    assert.equal('NODE_OPTIONS' in strippedOnly, false)
    assert.equal(strippedOnly.VITEST_MAX_WORKERS, '1')
    assert.equal(strippedOnly.MAKEFLAGS, '-j1')

    // BIU_CHILD_CONCURRENCY_ENV=0 disables concurrency defaults & UV_THREADPOOL_SIZE forcing
    const disabled = sanitizeChildProcessEnv(
      { UV_THREADPOOL_SIZE: '16', NODE_OPTIONS: '--preserve-symlinks' },
      'heavy',
      { cpuCount: 10, hostEnv: { BIU_CHILD_CONCURRENCY_ENV: '0' } },
    )
    assert.equal(disabled.UV_THREADPOOL_SIZE, '16')
    assert.equal(disabled.VITEST_MAX_WORKERS, undefined)
    assert.equal('NODE_OPTIONS' in disabled, false)
  })

  test('wrapArgvWithOsPriority wraps macOS, Linux, and respects BIU_OS_PRIORITY_ISOLATION=0 & BIU_HEAVY_QOS', () => {
    const cmd = ['node', '-v']

    // macOS
    assert.deepEqual(
      wrapArgvWithOsPriority(cmd, 'acp', { platform: 'darwin', env: {}, hasTaskpolicy: true, hasNice: true }),
      ['/usr/sbin/taskpolicy', '-c', 'utility', '--', '/usr/bin/nice', '-n', '8', '--', 'node', '-v'],
    )
    assert.deepEqual(
      wrapArgvWithOsPriority(cmd, 'heavy', { platform: 'darwin', env: {}, hasTaskpolicy: true, hasNice: true }),
      ['/usr/sbin/taskpolicy', '-c', 'utility', '--', '/usr/bin/nice', '-n', '15', '--', 'node', '-v'],
    )
    assert.deepEqual(
      wrapArgvWithOsPriority(cmd, 'heavy', {
        platform: 'darwin',
        env: { BIU_HEAVY_QOS: 'background' },
        hasTaskpolicy: true,
        hasNice: true,
      }),
      ['/usr/sbin/taskpolicy', '-c', 'background', '--', '/usr/bin/nice', '-n', '15', '--', 'node', '-v'],
    )
    assert.deepEqual(
      wrapArgvWithOsPriority(cmd, 'light', { platform: 'darwin', env: {}, hasTaskpolicy: true, hasNice: true }),
      ['/usr/bin/nice', '-n', '5', '--', 'node', '-v'],
    )

    // Linux
    assert.deepEqual(
      wrapArgvWithOsPriority(cmd, 'acp', { platform: 'linux', env: {}, hasNice: true }),
      ['/usr/bin/nice', '-n', '10', '--', 'node', '-v'],
    )
    assert.deepEqual(
      wrapArgvWithOsPriority(cmd, 'heavy', { platform: 'linux', env: {}, hasNice: true }),
      ['/usr/bin/nice', '-n', '15', '--', 'node', '-v'],
    )
    assert.deepEqual(
      wrapArgvWithOsPriority(cmd, 'light', { platform: 'linux', env: {}, hasNice: true }),
      ['/usr/bin/nice', '-n', '5', '--', 'node', '-v'],
    )

    // Windows & disabled env & already-wrapped guard
    assert.deepEqual(wrapArgvWithOsPriority(cmd, 'heavy', { platform: 'win32', env: {} }), cmd)
    assert.deepEqual(
      wrapArgvWithOsPriority(cmd, 'heavy', {
        platform: 'darwin',
        env: { BIU_OS_PRIORITY_ISOLATION: '0' },
        hasTaskpolicy: true,
        hasNice: true,
      }),
      cmd,
    )
    const alreadyWrapped = ['/usr/bin/nice', '-n', '5', '--', 'node', '-v']
    assert.deepEqual(
      wrapArgvWithOsPriority(alreadyWrapped, 'light', { platform: 'darwin', env: {}, hasNice: true }),
      alreadyWrapped,
    )
  })

  test('isHeavyCommand classifies build/test/install commands accurately', () => {
    const heavyCases = [
      ['npx', 'vitest', 'run'],
      ['jest', '--runInBand'],
      ['mocha', 'test/'],
      ['pytest', '-q'],
      ['playwright', 'test'],
      ['/usr/local/bin/tsc', '--noEmit'],
      ['tsgo', '--noEmit'],
      ['/bin/sh', '-c', 'vite build && echo done'],
      ['webpack', '--mode', 'production'],
      ['rollup', '-c'],
      ['esbuild', 'index.ts'],
      ['next', 'build'],
      ['cargo', 'build', '--release'],
      ['cargo', 'test'],
      ['cargo', 'check'],
      ['go', 'test', './...'],
      ['make', '-j4'],
      ['cmake', '--build', 'build'],
      ['gradle', 'assemble'],
      ['mvn', 'test'],
      ['npm', 'ci'],
      ['npm', 'install'],
      ['npm', 'test'],
      ['npm', 'run', 'build'],
      ['npm', 'run', 'test'],
      ['npm', 'run', 'typecheck'],
      ['npm', 'run', 'lint'],
    ]
    for (const argv of heavyCases) {
      assert.equal(isHeavyCommand(argv), true, `expected heavy: ${argv.join(' ')}`)
    }

    const lightCases = [
      ['git', 'status'],
      ['ls', '-la'],
      ['node', '-e', 'console.log(1)'],
      ['rg', 'SubprocessService', 'packages/'],
      ['cat', 'makefile'],
      ['/bin/sh', '-c', 'echo hello'],
    ]
    for (const argv of lightCases) {
      assert.equal(isHeavyCommand(argv), false, `expected light: ${argv.join(' ')}`)
    }
  })

  test('resolveHeavyCmdConcurrency and resolveLightCmdConcurrency compute defaults and honor env overrides', () => {
    assert.equal(resolveHeavyCmdConcurrency({}, 2), 2)
    assert.equal(resolveHeavyCmdConcurrency({}, 10), 3)
    assert.equal(resolveHeavyCmdConcurrency({}, 32), 6)
    assert.equal(resolveHeavyCmdConcurrency({ BIU_HEAVY_CMD_CONCURRENCY: '0' }, 10), 0)
    assert.equal(resolveHeavyCmdConcurrency({ BIU_HEAVY_CMD_CONCURRENCY: '5' }, 10), 5)

    assert.equal(resolveLightCmdConcurrency({}, 2), 8)
    assert.equal(resolveLightCmdConcurrency({}, 10), 20)
    assert.equal(resolveLightCmdConcurrency({}, 32), 32)
    assert.equal(resolveLightCmdConcurrency({ BIU_LIGHT_CMD_CONCURRENCY: '0' }, 10), 0)
    assert.equal(resolveLightCmdConcurrency({ BIU_LIGHT_CMD_CONCURRENCY: '12' }, 10), 12)
  })

  test.skipIf(process.platform === 'win32')(
    'SubprocessService isolates heavy vs light pools on desktop and sanitizes child env',
    async () => {
      const prevHeavy = process.env.BIU_HEAVY_CMD_CONCURRENCY
      const prevLight = process.env.BIU_LIGHT_CMD_CONCURRENCY
      const prevUv = process.env.UV_THREADPOOL_SIZE
      const prevNodeOpts = process.env.NODE_OPTIONS
      const prevOsPrio = process.env.BIU_OS_PRIORITY_ISOLATION
      process.env.BIU_HEAVY_CMD_CONCURRENCY = '1'
      process.env.BIU_LIGHT_CMD_CONCURRENCY = '8'
      process.env.UV_THREADPOOL_SIZE = '16'
      process.env.NODE_OPTIONS = '--preserve-symlinks'
      // Explicitly exercise live OS priority wrapper (taskpolicy + nice on macOS / nice on Linux)
      process.env.BIU_OS_PRIORITY_ISOLATION = '1'

      try {
        const ctx = await runtime()

        // 1. Verify child receives sanitized env (UV_THREADPOOL_SIZE=4, --preserve-symlinks stripped)
        const envCheck = await ctx.subprocess.run({
          argv: [
            process.execPath,
            '-e',
            'process.stdout.write(JSON.stringify({ uv: process.env.UV_THREADPOOL_SIZE, opts: process.env.NODE_OPTIONS ?? null, vitest: process.env.VITEST_MAX_WORKERS }))',
          ],
        })
        assert.equal(envCheck.code, 0)
        const parsed = JSON.parse(envCheck.stdout) as { uv: string; opts: string | null; vitest: string }
        assert.equal(parsed.uv, '4')
        assert.equal(parsed.opts, null)
        assert.ok(parsed.vitest === '1' || parsed.vitest === '2')

        // 2. Two heavy commands queue with heavyLimit=1, while a light command bypasses heavy queue immediately
        const heavyStart = Date.now()
        let h1Done = false
        let h1DoneAt = 0
        const h1 = ctx.subprocess
          .run({
            argv: subprocess.posixShellArgv('sleep 0.8 # vitest'),
          })
          .then((res) => {
            h1Done = true
            h1DoneAt = Date.now()
            return res
          })
        const h2 = ctx.subprocess.run({
          argv: subprocess.posixShellArgv('sleep 0.4 # tsc'),
        })

        // Give h1/h2 a brief moment to enter the heavy limiter
        await new Promise((r) => setTimeout(r, 80))
        const midStats = ctx.subprocess.getGaugeStats()
        assert.equal(midStats.heavyActive, 1)
        assert.equal(midStats.heavyQueued, 1)
        assert.equal(midStats.heavyLimit, 1)

        // Light command runs immediately without waiting for heavy pool (completes while h1 is still running)
        const lightRes = await ctx.subprocess.run({
          argv: subprocess.posixShellArgv('printf fast'),
        })
        const lightFinishedBeforeH1 = !h1Done
        assert.equal(lightRes.code, 0)
        assert.equal(lightRes.stdout, 'fast')
        assert.equal(lightFinishedBeforeH1, true, 'light command should finish while heavy command h1 is still running')

        const [r1, r2] = await Promise.all([h1, h2])
        const heavyElapsed = Date.now() - heavyStart
        assert.equal(r1.code, 0)
        assert.equal(r2.code, 0)
        assert.ok(h1DoneAt > 0 && heavyElapsed >= 1000, `heavy commands should serialize under limit=1 (${heavyElapsed}ms)`)
        assert.equal(ctx.subprocess.getGaugeStats().active, 0)
        assert.equal(ctx.subprocess.getGaugeStats().queued, 0)
      } finally {
        if (prevHeavy === undefined) delete process.env.BIU_HEAVY_CMD_CONCURRENCY
        else process.env.BIU_HEAVY_CMD_CONCURRENCY = prevHeavy
        if (prevLight === undefined) delete process.env.BIU_LIGHT_CMD_CONCURRENCY
        else process.env.BIU_LIGHT_CMD_CONCURRENCY = prevLight
        if (prevUv === undefined) delete process.env.UV_THREADPOOL_SIZE
        else process.env.UV_THREADPOOL_SIZE = prevUv
        if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS
        else process.env.NODE_OPTIONS = prevNodeOpts
        if (prevOsPrio === undefined) delete process.env.BIU_OS_PRIORITY_ISOLATION
        else process.env.BIU_OS_PRIORITY_ISOLATION = prevOsPrio
      }
    },
  )
})
