import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { loadAndRegisterHostPlugins } from './boot-plugins.ts'
import {
  attachHostLoggerExporter,
  desktopRuntimeFilePath,
  formatHostDeploymentSummary,
  installDesktopRuntimeDiscovery,
  removeDesktopRuntimeFile,
  shouldPublishDesktopRuntime,
  writeDesktopRuntimeFile,
  formatHostLogLine,
  installUncaughtExceptionMonitor,
  installUnhandledRejectionGuard,
  resolveDrainDelayMs,
  resolveHostLogLevel,
  shouldAdoptPackedUserData,
  shouldCloseSharedSqliteOnShutdown,
  summarizeHostDeployment,
} from './index.ts'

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

test('formatHostLogLine formats text and JSON lines with and without active trace context', () => {
  const prevFormat = process.env.BIU_LOG_FORMAT
  const ts = Date.parse('2026-04-01T12:34:56.789Z')
  try {
    delete process.env.BIU_LOG_FORMAT

    // Default text format without trace
    const plainText = formatHostLogLine({
      ts,
      type: 'info',
      name: 'boot',
      args: ['ready', { port: 3000 }],
    })
    assert.equal(plainText, '12:34:56.789 info  boot ready {"port":3000}')

    // Default text format with traceId only
    const tracedOnly = formatHostLogLine(
      { ts, type: 'warn', name: 'http', args: ['slow route'] },
      { trace: { traceId: 'tr_abc123', workspaceId: '' } },
    )
    assert.equal(tracedOnly, '12:34:56.789 warn  http slow route [trace=tr_abc123]')

    // Default text format with traceId and workspaceId
    const tracedWithWs = formatHostLogLine(
      { ts, type: 'error', name: 'account', args: ['denied'] },
      { trace: { traceId: 'tr_abc123', workspaceId: 'ws_99' } },
    )
    assert.equal(tracedWithWs, '12:34:56.789 error account denied [trace=tr_abc123] ws=ws_99')

    // JSON format via BIU_LOG_FORMAT=json without trace
    process.env.BIU_LOG_FORMAT = 'json'
    const jsonNoTrace = JSON.parse(
      formatHostLogLine({ ts, type: 'info', name: 'boot', args: ['started'] }),
    ) as Record<string, unknown>
    assert.deepEqual(jsonNoTrace, {
      ts: '2026-04-01T12:34:56.789Z',
      level: 'info',
      name: 'boot',
      message: 'started',
    })

    // JSON format with traceId and workspaceId
    const jsonTraced = JSON.parse(
      formatHostLogLine(
        { ts, type: 'info', name: 'http', args: ['GET /api/me', 200] },
        { trace: { traceId: 'tr_xyz789', workspaceId: 'ws_42' } },
      ),
    ) as Record<string, unknown>
    assert.deepEqual(jsonTraced, {
      ts: '2026-04-01T12:34:56.789Z',
      level: 'info',
      name: 'http',
      traceId: 'tr_xyz789',
      workspaceId: 'ws_42',
      message: 'GET /api/me 200',
    })
  } finally {
    if (prevFormat === undefined) delete process.env.BIU_LOG_FORMAT
    else process.env.BIU_LOG_FORMAT = prevFormat
  }
})

test('attachHostLoggerExporter pulls currentTrace from mounted ObservabilityPort automatically', () => {
  const prevFormat = process.env.BIU_LOG_FORMAT
  process.env.BIU_LOG_FORMAT = 'json'
  const ctx = new Context()
  const lines: string[] = []
  let activeTrace: { traceId: string; workspaceId: string } | undefined

  ctx.provide('observability' as never, {
    currentTrace: () => activeTrace,
  } as never)

  const dispose = attachHostLoggerExporter(ctx, (line) => lines.push(line))
  try {
    ctx.logger('boot').info('cold start')
    activeTrace = { traceId: 'tr_live_1', workspaceId: 'ws_live' }
    ctx.logger('http').warn('rate limited')
    activeTrace = undefined

    assert.equal(lines.length, 2)
    const first = JSON.parse(lines[0]!) as Record<string, unknown>
    assert.equal(first.name, 'boot')
    assert.equal(first.message, 'cold start')
    assert.equal(first.traceId, undefined)

    const second = JSON.parse(lines[1]!) as Record<string, unknown>
    assert.equal(second.name, 'http')
    assert.equal(second.level, 'warn')
    assert.equal(second.traceId, 'tr_live_1')
    assert.equal(second.workspaceId, 'ws_live')
    assert.equal(second.message, 'rate limited')
  } finally {
    dispose()
    if (prevFormat === undefined) delete process.env.BIU_LOG_FORMAT
    else process.env.BIU_LOG_FORMAT = prevFormat
  }
})

test('resolveDrainDelayMs defaults to 0 and parses positive integer BIU_DRAIN_DELAY_MS', () => {
  assert.equal(resolveDrainDelayMs(undefined), 0)
  assert.equal(resolveDrainDelayMs(''), 0)
  assert.equal(resolveDrainDelayMs('0'), 0)
  assert.equal(resolveDrainDelayMs('-100'), 0)
  assert.equal(resolveDrainDelayMs('abc'), 0)
  assert.equal(resolveDrainDelayMs('2500'), 2500)
})

test('installUnhandledRejectionGuard logs unhandled rejections and cleans up on dispose', () => {
  const ctx = new Context()
  const lines: string[] = []
  const disposeLog = attachHostLoggerExporter(ctx, (line) => lines.push(line))
  const listeners = new Set<(...args: unknown[]) => void>()
  const fakeProc = {
    on(event: string, fn: (...args: unknown[]) => void) {
      if (event === 'unhandledRejection') listeners.add(fn)
      return fakeProc as unknown as NodeJS.Process
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      if (event === 'unhandledRejection') listeners.delete(fn)
      return fakeProc as unknown as NodeJS.Process
    },
  }
  const disposeGuard = installUnhandledRejectionGuard(ctx, fakeProc)
  try {
    assert.equal(listeners.size, 1)
    for (const fn of listeners) fn(new Error('malformed host crash'))
    assert.equal(lines.length, 1)
    assert.match(lines[0]!, /unhandled promise rejection/)
    assert.match(lines[0]!, /malformed host crash/)
  } finally {
    disposeGuard()
    assert.equal(listeners.size, 0)
    disposeLog()
  }
})

test('attachHostLoggerExporter respects BIU_LOG_LEVEL and forwards warn/error logs to ObservabilityPort', () => {
  const prevLevel = process.env.BIU_LOG_LEVEL
  const prevFormat = process.env.BIU_LOG_FORMAT
  const ctx = new Context()
  const lines: string[] = []
  const recorded: Array<{ ts?: number; level: string; scope: string; message: string; traceId?: string; workspaceId?: string }> = []
  let activeTrace: { traceId: string; workspaceId: string } | undefined

  ctx.provide('observability' as never, {
    currentTrace: () => activeTrace,
    recordLogEvent: (entry: { ts?: number; level: string; scope: string; message: string; traceId?: string; workspaceId?: string }) => {
      recorded.push(entry)
    },
  } as never)

  const dispose = attachHostLoggerExporter(ctx, (line) => lines.push(line))
  try {
    process.env.BIU_LOG_FORMAT = 'text'
    delete process.env.BIU_LOG_LEVEL
    assert.equal(resolveHostLogLevel(), 'info')

    ctx.logger('boot').debug('hidden debug')
    ctx.logger('boot').info('visible info')
    activeTrace = { traceId: 'tr_42', workspaceId: 'ws_7' }
    ctx.logger('http').warn('slow query')
    ctx.logger('db').error('write failed')
    activeTrace = undefined

    // debug suppressed at default info level
    assert.equal(lines.length, 3)
    assert.equal(lines.some((l) => l.includes('hidden debug')), false)

    // Only warn & error forwarded to observability with traceId + workspaceId
    assert.equal(recorded.length, 2)
    assert.deepEqual(recorded[0], {
      ts: recorded[0]!.ts,
      level: 'warn',
      scope: 'http',
      message: 'slow query',
      traceId: 'tr_42',
      workspaceId: 'ws_7',
    })
    assert.deepEqual(recorded[1], {
      ts: recorded[1]!.ts,
      level: 'error',
      scope: 'db',
      message: 'write failed',
      traceId: 'tr_42',
      workspaceId: 'ws_7',
    })

    // BIU_LOG_LEVEL=error suppresses info/warn from sink while still emitting error
    process.env.BIU_LOG_LEVEL = 'error'
    lines.length = 0
    ctx.logger('boot').info('suppressed info')
    ctx.logger('boot').warn('suppressed warn')
    ctx.logger('boot').error('emitted error')
    assert.equal(lines.length, 1)
    assert.match(lines[0]!, /emitted error/)
  } finally {
    dispose()
    if (prevLevel === undefined) delete process.env.BIU_LOG_LEVEL
    else process.env.BIU_LOG_LEVEL = prevLevel
    if (prevFormat === undefined) delete process.env.BIU_LOG_FORMAT
    else process.env.BIU_LOG_FORMAT = prevFormat
  }
})

test('installUncaughtExceptionMonitor logs non-invasively to Cordis logger and observability without duplicating', () => {
  const ctx = new Context()
  const lines: string[] = []
  const recorded: Array<{ level: string; scope: string; message: string }> = []
  ctx.provide('observability' as never, {
    currentTrace: () => ({ traceId: 'tr_crash', workspaceId: 'ws_crash' }),
    recordLogEvent: (entry: { level: string; scope: string; message: string }) => {
      recorded.push(entry)
    },
  } as never)

  const listeners = new Set<(...args: unknown[]) => void>()
  const fakeProc = {
    on(event: string, fn: (...args: unknown[]) => void) {
      if (event === 'uncaughtExceptionMonitor') listeners.add(fn)
      return fakeProc as unknown as NodeJS.Process
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      if (event === 'uncaughtExceptionMonitor') listeners.delete(fn)
      return fakeProc as unknown as NodeJS.Process
    },
  }

  const disposeLog = attachHostLoggerExporter(ctx, (line) => lines.push(line))
  const disposeMonitor = installUncaughtExceptionMonitor(ctx, fakeProc)
  try {
    assert.equal(listeners.size, 1)
    for (const fn of listeners) fn(new Error('fatal boom'), 'uncaughtException')
    assert.equal(lines.length, 1)
    assert.match(lines[0]!, /uncaught exception \(uncaughtException\)/)
    assert.match(lines[0]!, /fatal boom/)
    assert.equal(recorded.length, 1)

    // Without logger exporter attached, still forwards directly to observability
    disposeLog()
    for (const fn of listeners) fn(new Error('direct boom'), 'unhandledRejection')
    assert.equal(recorded.length, 2)
    assert.match(recorded[1]!.message, /direct boom/)
  } finally {
    disposeMonitor()
    assert.equal(listeners.size, 0)
    disposeLog()
  }
})

test('summarizeHostDeployment and formatHostDeploymentSummary report active topology and drivers', () => {
  const ctx = new Context()
  ctx.provide('sqlDriver' as never)
  ctx.provide('realtime' as never)
  ctx.provide('blob' as never)
  ctx.provide('agentDispatch' as never)
  ctx.set('sqlDriver' as never, { dialect: 'postgres', isDistributed: true } as never)
  ctx.set('realtime' as never, { driver: 'redis', isDistributed: true } as never)
  ctx.set('blob' as never, { driver: 's3' } as never)
  ctx.set('agentDispatch' as never, { driver: 'redis', isDistributed: true } as never)

  const summary = summarizeHostDeployment(ctx, 'cloud-api')
  assert.deepEqual(summary, {
    profile: 'cloud-api',
    topology: 'cloud-split',
    sql: 'postgres',
    realtime: 'redis',
    blob: 's3',
    agentDispatch: 'redis',
  })
  assert.equal(
    formatHostDeploymentSummary(ctx, 'cloud-api'),
    'topology=cloud-split profile=cloud-api sql=postgres realtime=redis blob=s3 dispatch=redis',
  )

  // Cloud monolith: PostgreSQL + in-memory realtime + local-fs blob + in-process dispatch
  const monoCtx = new Context()
  monoCtx.provide('sqlDriver' as never)
  monoCtx.provide('realtime' as never)
  monoCtx.provide('blob' as never)
  monoCtx.provide('agentDispatch' as never)
  monoCtx.set('sqlDriver' as never, { dialect: 'postgres', isDistributed: true } as never)
  monoCtx.set('realtime' as never, { driver: 'memory', isDistributed: false } as never)
  monoCtx.set('blob' as never, { driver: 'local-fs' } as never)
  monoCtx.set('agentDispatch' as never, { driver: 'in-process', isDistributed: false } as never)
  assert.equal(
    formatHostDeploymentSummary(monoCtx, 'cloud-api'),
    'topology=cloud-monolith profile=cloud-api sql=postgres realtime=memory blob=local-fs dispatch=in-process',
  )
})

test('shouldCloseSharedSqliteOnShutdown skips SQLite shutdown in PostgreSQL and cloud modes and avoids static migrate import', () => {
  const src = readFileSync(resolve(import.meta.dirname, './index.ts'), 'utf8')
  assert.doesNotMatch(src, /^import\s+.*from\s+['"]@biu\/host-storage\/migrate['"]/m)

  const pgCtx = new Context()
  pgCtx.provide('sqlDriver' as never)
  pgCtx.set('sqlDriver' as never, { dialect: 'postgres', isDistributed: true } as never)
  assert.equal(shouldCloseSharedSqliteOnShutdown(pgCtx, { BIU_PROFILE: 'desktop' }), false)

  const sqliteCtx = new Context()
  sqliteCtx.provide('sqlDriver' as never)
  sqliteCtx.set('sqlDriver' as never, { dialect: 'sqlite', isDistributed: false } as never)
  assert.equal(shouldCloseSharedSqliteOnShutdown(sqliteCtx, { BIU_PROFILE: 'desktop' }), true)

  const bareCtx = new Context()
  assert.equal(shouldCloseSharedSqliteOnShutdown(bareCtx, { DATABASE_URL: 'postgres://u:p@localhost/biu' }), false)
  assert.equal(shouldCloseSharedSqliteOnShutdown(bareCtx, { BIU_PROFILE: 'cloud-api' }), false)
  assert.equal(shouldCloseSharedSqliteOnShutdown(bareCtx, { BIU_PROFILE: 'desktop' }), true)
})

test('shouldPublishDesktopRuntime is strictly desktop/offline only', () => {
  assert.equal(shouldPublishDesktopRuntime('desktop', false), true)
  assert.equal(shouldPublishDesktopRuntime('all', false), true)
  assert.equal(shouldPublishDesktopRuntime('desktop', true), false)
  assert.equal(shouldPublishDesktopRuntime('all', true), false)
  assert.equal(shouldPublishDesktopRuntime('cloud-api', false), false)
  assert.equal(shouldPublishDesktopRuntime('cloud-worker', false), false)
})

test('desktopRuntimeFilePath honours BIU_CLI_RUNTIME_FILE and defaults to ~/.biu/desktop-runtime.json', () => {
  assert.equal(desktopRuntimeFilePath({}, '/home/ada'), join('/home/ada', '.biu', 'desktop-runtime.json'))
  assert.equal(desktopRuntimeFilePath({ BIU_CLI_RUNTIME_FILE: '/tmp/rt.json' }, '/home/ada'), '/tmp/rt.json')
})

test('writeDesktopRuntimeFile is atomic with 0700 dir / 0600 file and removal is pid-guarded', () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-desktop-rt-'))
  try {
    const path = join(root, '.biu', 'desktop-runtime.json')
    writeDesktopRuntimeFile(path, { pid: 4242, host: 'http://127.0.0.1:3141', port: 3141, updatedAt: 1 })
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
      pid: 4242,
      host: 'http://127.0.0.1:3141',
      port: 3141,
      updatedAt: 1,
    })
    if (process.platform !== 'win32') {
      assert.equal(statSync(path).mode & 0o777, 0o600)
      assert.equal(statSync(join(root, '.biu')).mode & 0o777, 0o700)
    }
    assert.equal(removeDesktopRuntimeFile(path, 9999), false)
    assert.equal(existsSync(path), true)
    assert.equal(removeDesktopRuntimeFile(path, 4242), true)
    assert.equal(existsSync(path), false)
    assert.equal(removeDesktopRuntimeFile(path, 4242), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('installDesktopRuntimeDiscovery publishes on http/ready and cleans up on dispose (desktop only)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'biu-desktop-rt-'))
  const exitHandlers = new Set<() => void>()
  const fakeProc = {
    once: (_event: string, fn: () => void) => {
      exitHandlers.add(fn)
      return fakeProc
    },
    off: (_event: string, fn: () => void) => {
      exitHandlers.delete(fn)
      return fakeProc
    },
  } as unknown as Pick<NodeJS.Process, 'once' | 'off'>
  try {
    const path = join(root, 'rt.json')
    const env = { BIU_CLI_RUNTIME_FILE: path }

    // Cloud profiles never publish.
    for (const [profile, online] of [
      ['cloud-api', false],
      ['cloud-worker', false],
      ['desktop', true],
    ] as const) {
      const cloudCtx = new Context()
      installDesktopRuntimeDiscovery(cloudCtx, { profile, online, env, pid: 1, proc: fakeProc })
      cloudCtx.emit('http/ready', { port: 3141 })
      assert.equal(existsSync(path), false, `${profile} online=${online} must not write desktop-runtime.json`)
    }

    const ctx = new Context()
    installDesktopRuntimeDiscovery(ctx, { profile: 'desktop', online: false, env, pid: 777, now: () => 123, proc: fakeProc })
    ctx.emit('http/ready', { port: 3151 })
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
      pid: 777,
      host: 'http://127.0.0.1:3151',
      port: 3151,
      updatedAt: 123,
    })
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)

    // Another host took over the file: our shutdown must not delete it.
    writeFileSync(path, JSON.stringify({ pid: 888, host: 'http://127.0.0.1:3999', port: 3999, updatedAt: 1 }))
    for (const fn of [...exitHandlers]) fn()
    assert.equal(existsSync(path), true)

    // Our own record is removed on ctx.fiber.dispose().
    ctx.emit('http/ready', { port: 3151 })
    await ctx.fiber.dispose()
    assert.equal(existsSync(path), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
