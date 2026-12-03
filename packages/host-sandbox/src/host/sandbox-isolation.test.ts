import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as fs from '@biu/host-fs'
import * as sessionStore from '@biu/host-session-store'
import * as sessions from '@biu/host-sessions'
import * as subprocess from '@biu/host-subprocess'
import * as shell from '@biu/host-subprocess/shell'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-plugin-loader/data-dir'
import { runWithSession } from '@biu/host-sessions/scope'
import * as sandbox from './index.ts'

test('sanitizeSandboxEnv strips host secrets like API keys and admin passwords', () => {
  const prevKey = process.env.DEEPSEEK_API_KEY
  const prevAdmin = process.env.BIU_SUPER_ADMIN_PASSWORD
  process.env.DEEPSEEK_API_KEY = 'sk-host-secret-should-never-leak'
  process.env.BIU_SUPER_ADMIN_PASSWORD = 'super-secret-password'
  try {
    const env = sandbox.sanitizeSandboxEnv('/tmp/ws-a', { CUSTOM_FLAG: '1' })
    assert.equal(env.DEEPSEEK_API_KEY, undefined)
    assert.equal(env.BIU_SUPER_ADMIN_PASSWORD, undefined)
    assert.equal(env.HOME, '/tmp/ws-a')
    assert.equal(env.CORDIS_SANDBOX, '/tmp/ws-a')
    assert.equal(env.CUSTOM_FLAG, '1')
  } finally {
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevKey
    if (prevAdmin === undefined) delete process.env.BIU_SUPER_ADMIN_PASSWORD
    else process.env.BIU_SUPER_ADMIN_PASSWORD = prevAdmin
  }
})

test('buildBwrapArgv isolates workspace, pid, network, and maps subdirectory cwd', () => {
  const argv = sandbox.buildBwrapArgv(
    {
      root: '/srv/biu/workspaces/ws-1/work',
      cwd: '/srv/biu/workspaces/ws-1/work/sub/dir',
      argv: ['/bin/sh', '-lc', 'echo ok'],
      allowNetwork: false,
    },
    (p) => p === '/usr' || p === '/bin',
  )
  assert.ok(argv.includes('--unshare-pid'))
  assert.ok(argv.includes('--unshare-net'))
  assert.ok(argv.includes('--die-with-parent'))
  assert.ok(argv.includes('--clearenv'))
  const tmpfsIdx = argv.indexOf('--tmpfs')
  assert.ok(tmpfsIdx >= 2)
  assert.equal(argv[tmpfsIdx + 1], '/tmp')
  assert.equal(argv[tmpfsIdx - 2], '--size')
  assert.equal(argv[tmpfsIdx - 1], String(sandbox.DEFAULT_BWRAP_TMPFS_SIZE_BYTES))
  const bindIdx = argv.indexOf('--bind')
  assert.equal(argv[bindIdx + 1], '/srv/biu/workspaces/ws-1/work')
  assert.equal(argv[bindIdx + 2], '/workspace')
  const chdirIdx = argv.indexOf('--chdir')
  assert.equal(argv[chdirIdx + 1], '/workspace/sub/dir')
  assert.deepEqual(argv.slice(-4), ['--', '/bin/sh', '-lc', 'echo ok'])
})

test('buildSeatbeltProfile restricts writes and blocks sibling workspaces and secrets', () => {
  const profile = sandbox.buildSeatbeltProfile({
    root: '/srv/biu/workspaces/ws-1/work',
    cwd: '/srv/biu/workspaces/ws-1/work',
    argv: ['/bin/sh', '-lc', 'ls'],
    allowNetwork: false,
    dataRoot: '/srv/biu',
  })
  assert.match(profile, /\(deny file-write\*\)/)
  assert.match(profile, /\(deny file-read\* \(subpath ".*\/\.biu"\)\)/)
  assert.match(profile, /\(deny file-read\* \(subpath ".*\/workspaces"\)\)/)
  assert.match(profile, /\(allow file-read\* \(subpath ".*\/workspaces\/ws-1\/work"\)\)/)
  assert.match(profile, /\(deny network\*\)/)
})

test('cloud runtime isolates directories per (workspaceId, accountId), supports personal project binding, and strips host secrets in bash', async () => {
  const prevOnline = process.env.BIU_ONLINE
  const prevHome = process.env.BIU_HOME
  const prevDriver = process.env.BIU_SANDBOX_DRIVER
  const prevUnsafe = process.env.BIU_ALLOW_UNSAFE_SANDBOX
  const prevSecret = process.env.DEEPSEEK_API_KEY
  const tempHome = mkdtempSync(join(tmpdir(), 'biu-cloud-sbx-'))
  process.env.BIU_ONLINE = '1'
  process.env.BIU_HOME = tempHome
  // Force env-only in unit test when running inside nested OS sandboxes
  process.env.BIU_SANDBOX_DRIVER = 'env-only'
  process.env.BIU_ALLOW_UNSAFE_SANDBOX = '1'
  process.env.DEEPSEEK_API_KEY = 'sk-must-not-appear-in-bash'
  try {
    const ctx = new Context()
    await ctx.plugin(tools)
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)
    await ctx.plugin(fs, { root: join(tempHome, 'default') })
    await ctx.plugin(sandbox)
    await ctx.plugin(subprocess)
    await ctx.plugin(shell)

    const withTenant = <T,>(wsId: string, accountId: string, fn: () => T) =>
      runWithRequestWorkspace(wsId, () => runWithAccount(accountId, fn))

    // Fail-closed when accountId is missing
    assert.throws(
      () => runWithRequestWorkspace('ws-alpha', () => ctx.fs.effectiveRoot()),
      /account scope is required in cloud runtime/,
    )

    // Different workspaces AND different accounts in the same workspace get isolated directories
    const rootAlphaA = withTenant('ws-alpha', 'acct-a', () => ctx.fs.effectiveRoot())
    const rootAlphaB = withTenant('ws-alpha', 'acct-b', () => ctx.fs.effectiveRoot())
    const rootBetaA = withTenant('ws-beta', 'acct-a', () => ctx.fs.effectiveRoot())
    assert.notEqual(rootAlphaA, rootAlphaB)
    assert.notEqual(rootAlphaA, rootBetaA)
    assert.ok(rootAlphaA.endsWith(join('workspaces', 'ws-alpha', 'users', 'acct-a', 'work')))
    assert.ok(rootAlphaB.endsWith(join('workspaces', 'ws-alpha', 'users', 'acct-b', 'work')))
    assert.ok(rootBetaA.endsWith(join('workspaces', 'ws-beta', 'users', 'acct-a', 'work')))

    // Virtual /workspace path maps cleanly into the current user's personal workspace
    withTenant('ws-alpha', 'acct-a', () => {
      assert.equal(ctx.fs.resolve('/workspace/hello.txt'), join(rootAlphaA, 'hello.txt'))
      assert.throws(() => ctx.fs.resolve('/etc/passwd'), /path escapes workspace/)
    })

    // Write isolated file in ws-alpha/acct-a and verify acct-b cannot see it
    writeFileSync(join(rootAlphaA, 'note.txt'), 'alpha-a-only', 'utf8')
    const res = (await withTenant('ws-alpha', 'acct-a', () =>
      ctx.tools.invoke('bash', { command: 'cat note.txt && echo "|KEY=$DEEPSEEK_API_KEY"' }),
    )) as { code: number | null; stdout: string }
    assert.equal(res.code, 0)
    assert.match(res.stdout, /alpha-a-only/)
    assert.match(res.stdout, /\|KEY=\s*$/)

    const resB = (await withTenant('ws-alpha', 'acct-b', () =>
      ctx.tools.invoke('bash', { command: 'test ! -e note.txt && echo isolated' }),
    )) as { code: number | null; stdout: string }
    assert.equal(resB.code, 0)
    assert.match(resB.stdout, /isolated/)

    // Binding a cloud project folder scopes effectiveRoot + bash strictly to that personal subfolder
    const rec = await ctx.sessions.create()
    const bound = await withTenant('ws-alpha', 'acct-a', () =>
      ctx.sessions.setProject(rec.id, { path: '/workspace/my-app', create: true }),
    )
    assert.equal(bound?.name, 'my-app')
    assert.equal(bound?.path, '/workspace/my-app')
    await withTenant('ws-alpha', 'acct-a', () =>
      runWithSession(rec.id, async () => {
        const projRoot = ctx.fs.effectiveRoot()
        assert.ok(projRoot.endsWith(join('workspaces', 'ws-alpha', 'users', 'acct-a', 'work', 'my-app')))
        await ctx.fs.write('README.md', 'scoped-project')
        const out = (await ctx.tools.invoke('bash', { command: 'cat README.md' })) as { code: number | null; stdout: string }
        assert.equal(out.code, 0)
        assert.match(out.stdout, /scoped-project/)
      }),
    )
    // Host absolute paths are rejected in cloud mode
    await assert.rejects(
      () => withTenant('ws-alpha', 'acct-a', () => ctx.sessions.setProject(rec.id, { path: '/etc' })),
      /云端项目路径必须在 \/workspace 内/,
    )
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    if (prevDriver === undefined) delete process.env.BIU_SANDBOX_DRIVER
    else process.env.BIU_SANDBOX_DRIVER = prevDriver
    if (prevUnsafe === undefined) delete process.env.BIU_ALLOW_UNSAFE_SANDBOX
    else process.env.BIU_ALLOW_UNSAFE_SANDBOX = prevUnsafe
    if (prevSecret === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevSecret
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('SandboxService.wrap fails closed in cloud mode when driver degrades to env-only or none', async () => {
  const prevOnline = process.env.BIU_ONLINE
  const prevDriver = process.env.BIU_SANDBOX_DRIVER
  const prevUnsafe = process.env.BIU_ALLOW_UNSAFE_SANDBOX
  const tempHome = mkdtempSync(join(tmpdir(), 'biu-cloud-failclosed-'))
  process.env.BIU_ONLINE = '1'
  delete process.env.BIU_ALLOW_UNSAFE_SANDBOX
  try {
    const ctx = new Context()
    await ctx.plugin(tools)
    await ctx.plugin(fs, { root: join(tempHome, 'default') })
    await ctx.plugin(sandbox)

    const withTenant = <T,>(fn: () => T) =>
      runWithRequestWorkspace('ws-test', () => runWithAccount('acct-test', fn))

    process.env.BIU_SANDBOX_DRIVER = 'env-only'
    assert.throws(
      () => withTenant(() => ctx.sandbox.wrap({ argv: ['/bin/sh', '-lc', 'echo hi'] })),
      /Cloud runtime requires an OS-level sandbox/,
    )

    process.env.BIU_SANDBOX_DRIVER = 'none'
    assert.throws(
      () => withTenant(() => ctx.sandbox.wrap({ argv: ['/bin/sh', '-lc', 'echo hi'] })),
      /Cloud runtime requires an OS-level sandbox/,
    )

    // Explicit dev opt-in allows env-only
    process.env.BIU_ALLOW_UNSAFE_SANDBOX = '1'
    process.env.BIU_SANDBOX_DRIVER = 'env-only'
    const wrapped = withTenant(() => ctx.sandbox.wrap({ argv: ['/bin/sh', '-lc', 'echo hi'] }))
    assert.equal(wrapped.driver, 'env-only')
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevDriver === undefined) delete process.env.BIU_SANDBOX_DRIVER
    else process.env.BIU_SANDBOX_DRIVER = prevDriver
    if (prevUnsafe === undefined) delete process.env.BIU_ALLOW_UNSAFE_SANDBOX
    else process.env.BIU_ALLOW_UNSAFE_SANDBOX = prevUnsafe
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('ConcurrencyLimiter caps simultaneous sandbox executions', async () => {
  const limiter = new subprocess.ConcurrencyLimiter()
  let active = 0
  let peak = 0
  const tasks = Array.from({ length: 8 }, async () => {
    const release = await limiter.acquire(3)
    active += 1
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, 20))
    active -= 1
    release()
  })
  await Promise.all(tasks)
  assert.equal(peak, 3)
  assert.equal(active, 0)
})

test('sandbox, subprocess, and shell boot and run in cloud-api/cloud-worker without fs service', async () => {
  const prevProfile = process.env.BIU_PROFILE
  const prevOnline = process.env.BIU_ONLINE
  const prevHome = process.env.BIU_HOME
  const prevDriver = process.env.BIU_SANDBOX_DRIVER
  const prevUnsafe = process.env.BIU_ALLOW_UNSAFE_SANDBOX
  const tempHome = mkdtempSync(join(tmpdir(), 'biu-cloud-nofs-'))
  delete process.env.BIU_ONLINE
  process.env.BIU_PROFILE = 'cloud-worker'
  process.env.BIU_HOME = tempHome
  process.env.BIU_SANDBOX_DRIVER = 'env-only'
  process.env.BIU_ALLOW_UNSAFE_SANDBOX = '1'
  try {
    const ctx = new Context()
    await ctx.plugin(tools)
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)
    // Intentionally do NOT mount `fs` (desktop-only in cordis.plugins.json)
    await ctx.plugin(sandbox)
    await ctx.plugin(subprocess)
    await ctx.plugin(shell)

    const withTenant = <T,>(wsId: string, accountId: string, fn: () => T) =>
      runWithRequestWorkspace(wsId, () => runWithAccount(accountId, fn))

    // Sandbox + bash execute immediately inside per-tenant cloud work root
    const res = (await withTenant('ws-cloud', 'acct-cloud', () =>
      ctx.tools.invoke('bash', { command: 'pwd' }),
    )) as { code: number | null; stdout: string }
    assert.equal(res.code, 0)
    assert.ok(
      res.stdout.trim().endsWith(join('workspaces', 'ws-cloud', 'users', 'acct-cloud', 'work')),
      `unexpected pwd: ${res.stdout}`,
    )

    // Bound cloud project subfolder is also respected without fs mounted
    const rec = await ctx.sessions.create()
    await withTenant('ws-cloud', 'acct-cloud', () =>
      ctx.sessions.setProject(rec.id, { path: '/workspace/worker-proj', create: true }),
    )
    const projRes = (await withTenant('ws-cloud', 'acct-cloud', () =>
      runWithSession(rec.id, () => ctx.tools.invoke('bash', { command: 'pwd' })),
    )) as { code: number | null; stdout: string }
    assert.equal(projRes.code, 0)
    assert.ok(
      projRes.stdout.trim().endsWith(join('workspaces', 'ws-cloud', 'users', 'acct-cloud', 'work', 'worker-proj')),
      `unexpected project pwd: ${projRes.stdout}`,
    )
  } finally {
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    if (prevDriver === undefined) delete process.env.BIU_SANDBOX_DRIVER
    else process.env.BIU_SANDBOX_DRIVER = prevDriver
    if (prevUnsafe === undefined) delete process.env.BIU_ALLOW_UNSAFE_SANDBOX
    else process.env.BIU_ALLOW_UNSAFE_SANDBOX = prevUnsafe
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('bwrap tmpfs --size honors BIU_SANDBOX_TMPFS_SIZE and human units, and static probes are cached', () => {
  const prevSize = process.env.BIU_SANDBOX_TMPFS_SIZE
  try {
    assert.equal(sandbox.parseTmpfsSizeBytes('256m'), 256 * 1024 * 1024)
    assert.equal(sandbox.parseTmpfsSizeBytes('1g'), 1024 * 1024 * 1024)
    assert.equal(sandbox.parseTmpfsSizeBytes('2048k'), 2048 * 1024)
    assert.equal(sandbox.parseTmpfsSizeBytes('invalid'), sandbox.DEFAULT_BWRAP_TMPFS_SIZE_BYTES)

    process.env.BIU_SANDBOX_TMPFS_SIZE = '128m'
    const argv = sandbox.buildBwrapArgv(
      {
        root: '/srv/biu/ws',
        cwd: '/srv/biu/ws',
        argv: ['/bin/sh', '-lc', 'true'],
      },
      () => false,
    )
    const tmpfsIdx = argv.indexOf('--tmpfs')
    assert.equal(argv[tmpfsIdx - 2], '--size')
    assert.equal(argv[tmpfsIdx - 1], String(128 * 1024 * 1024))

    sandbox.clearSandboxProbeCache()
    let realpathCalls = 0
    const fakeRealpath = (p: string) => {
      realpathCalls += 1
      return p
    }
    const opts = {
      root: '/srv/biu/ws-cache-test',
      cwd: '/srv/biu/ws-cache-test',
      argv: ['/bin/sh', '-lc', 'true'],
      dataRoot: '/srv/biu',
    }
    sandbox.buildSeatbeltProfile(opts, fakeRealpath)
    const firstCalls = realpathCalls
    assert.ok(firstCalls >= 5)
    sandbox.buildSeatbeltProfile(opts, fakeRealpath)
    assert.equal(realpathCalls, firstCalls, 'second buildSeatbeltProfile call should hit probe cache')
  } finally {
    sandbox.clearSandboxProbeCache()
    if (prevSize === undefined) delete process.env.BIU_SANDBOX_TMPFS_SIZE
    else process.env.BIU_SANDBOX_TMPFS_SIZE = prevSize
  }
})
