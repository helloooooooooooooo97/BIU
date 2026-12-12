import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import * as fs from '@biu/host-exec/fs'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as subprocess from '@biu/host-exec/subprocess'
import * as shell from '@biu/host-exec/shell'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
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

test('sandbox resource limits parse env overrides, support BIU_SANDBOX_LIMITS=0, and wrap bwrap/seatbelt argv', () => {
  const prevLimits = process.env.BIU_SANDBOX_LIMITS
  const prevMem = process.env.BIU_SANDBOX_MAX_MEM_MB
  const prevProcs = process.env.BIU_SANDBOX_MAX_PROCS
  const prevNofile = process.env.BIU_SANDBOX_MAX_NOFILE
  const prevCpu = process.env.BIU_SANDBOX_MAX_CPU_SEC
  try {
    delete process.env.BIU_SANDBOX_LIMITS
    delete process.env.BIU_SANDBOX_MAX_MEM_MB
    delete process.env.BIU_SANDBOX_MAX_PROCS
    delete process.env.BIU_SANDBOX_MAX_NOFILE
    delete process.env.BIU_SANDBOX_MAX_CPU_SEC

    // Safe defaults
    assert.deepEqual(sandbox.resolveSandboxResourceLimits(), sandbox.DEFAULT_SANDBOX_LIMITS)

    // Linux bwrap with prlimit available
    const bwrapWithPrlimit = sandbox.buildBwrapArgv(
      {
        root: '/srv/biu/ws',
        cwd: '/srv/biu/ws',
        argv: ['/bin/sh', '-lc', 'echo ok'],
      },
      () => false,
      '/usr/bin/prlimit',
    )
    const sepIdx = bwrapWithPrlimit.indexOf('--')
    assert.deepEqual(bwrapWithPrlimit.slice(sepIdx), [
      '--',
      '/usr/bin/prlimit',
      `--as=${1024 * 1024 * 1024}`,
      '--nproc=128',
      '--nofile=256',
      '--cpu=300',
      '--',
      '/bin/sh',
      '-lc',
      'echo ok',
    ])

    // Linux bwrap fallback to POSIX /bin/sh ulimit wrapper when prlimit is absent
    const bwrapFallback = sandbox.buildBwrapArgv(
      {
        root: '/srv/biu/ws',
        cwd: '/srv/biu/ws',
        argv: ['/bin/sh', '-lc', 'echo ok'],
      },
      () => false,
      null,
    )
    const fallbackSep = bwrapFallback.indexOf('--')
    assert.equal(bwrapFallback[fallbackSep + 1], '/bin/sh')
    assert.equal(bwrapFallback[fallbackSep + 2], '-c')
    assert.match(bwrapFallback[fallbackSep + 3]!, /ulimit -v 1048576/)
    assert.match(bwrapFallback[fallbackSep + 3]!, /ulimit -u 128/)
    assert.match(bwrapFallback[fallbackSep + 3]!, /ulimit -n 256/)
    assert.match(bwrapFallback[fallbackSep + 3]!, /ulimit -t 300/)
    assert.match(bwrapFallback[fallbackSep + 3]!, /exec "\$@"/)
    assert.deepEqual(bwrapFallback.slice(-4), ['--', '/bin/sh', '-lc', 'echo ok'])

    // Env var overrides propagate to both prlimit and macOS seatbelt argv
    process.env.BIU_SANDBOX_MAX_MEM_MB = '512'
    process.env.BIU_SANDBOX_MAX_PROCS = '64'
    process.env.BIU_SANDBOX_MAX_NOFILE = '128'
    process.env.BIU_SANDBOX_MAX_CPU_SEC = '45'
    assert.deepEqual(sandbox.resolveSandboxResourceLimits(), {
      enabled: true,
      maxMemMb: 512,
      maxProcs: 64,
      maxNofile: 128,
      maxCpuSec: 45,
    })

    const customPrlimit = sandbox.buildBwrapArgv(
      {
        root: '/srv/biu/ws',
        cwd: '/srv/biu/ws',
        argv: ['node', '-v'],
      },
      () => false,
      '/usr/bin/prlimit',
    )
    assert.ok(customPrlimit.includes(`--as=${512 * 1024 * 1024}`))
    assert.ok(customPrlimit.includes('--nproc=64'))
    assert.ok(customPrlimit.includes('--nofile=128'))
    assert.ok(customPrlimit.includes('--cpu=45'))

    // macOS seatbelt uses POSIX ulimit guards for macOS-supported limits (avoiding unsupported -v/-u)
    const seatbeltArgv = sandbox.buildSeatbeltArgv({
      root: '/srv/biu/ws',
      cwd: '/srv/biu/ws',
      argv: ['/bin/sh', '-lc', 'echo hi'],
      dataRoot: '/srv/biu',
    })
    assert.equal(seatbeltArgv[0], '-p')
    assert.equal(seatbeltArgv[2], '--')
    assert.equal(seatbeltArgv[3], '/bin/sh')
    assert.equal(seatbeltArgv[4], '-c')
    assert.match(seatbeltArgv[5]!, /ulimit -n 128/)
    assert.match(seatbeltArgv[5]!, /ulimit -t 45/)
    assert.doesNotMatch(seatbeltArgv[5]!, /ulimit -v/)
    assert.doesNotMatch(seatbeltArgv[5]!, /ulimit -u/)
    assert.match(seatbeltArgv[5]!, /exec "\$@"/)
    assert.deepEqual(seatbeltArgv.slice(-4), ['--', '/bin/sh', '-lc', 'echo hi'])

    // BIU_SANDBOX_LIMITS=0 escape hatch disables wrapping cleanly
    process.env.BIU_SANDBOX_LIMITS = '0'
    const unwrappedBwrap = sandbox.buildBwrapArgv(
      {
        root: '/srv/biu/ws',
        cwd: '/srv/biu/ws',
        argv: ['echo', 'raw'],
      },
      () => false,
      '/usr/bin/prlimit',
    )
    assert.deepEqual(unwrappedBwrap.slice(-3), ['--', 'echo', 'raw'])
    assert.equal(unwrappedBwrap.includes('/usr/bin/prlimit'), false)

    const unwrappedSeatbelt = sandbox.buildSeatbeltArgv({
      root: '/srv/biu/ws',
      cwd: '/srv/biu/ws',
      argv: ['echo', 'raw'],
      dataRoot: '/srv/biu',
    })
    assert.deepEqual(unwrappedSeatbelt.slice(2), ['--', 'echo', 'raw'])
  } finally {
    if (prevLimits === undefined) delete process.env.BIU_SANDBOX_LIMITS
    else process.env.BIU_SANDBOX_LIMITS = prevLimits
    if (prevMem === undefined) delete process.env.BIU_SANDBOX_MAX_MEM_MB
    else process.env.BIU_SANDBOX_MAX_MEM_MB = prevMem
    if (prevProcs === undefined) delete process.env.BIU_SANDBOX_MAX_PROCS
    else process.env.BIU_SANDBOX_MAX_PROCS = prevProcs
    if (prevNofile === undefined) delete process.env.BIU_SANDBOX_MAX_NOFILE
    else process.env.BIU_SANDBOX_MAX_NOFILE = prevNofile
    if (prevCpu === undefined) delete process.env.BIU_SANDBOX_MAX_CPU_SEC
    else process.env.BIU_SANDBOX_MAX_CPU_SEC = prevCpu
  }
})

test('ulimit wrapper preserves exact stdout, stderr, and non-zero exit codes', async () => {
  const ctx = new Context()
  const root = mkdtempSync(join(tmpdir(), 'biu-ulimit-exec-'))
  try {
    await ctx.plugin(tools)
    await ctx.plugin(fs, { root })
    await ctx.plugin(sandbox, { driver: 'env-only' })
    await ctx.plugin(subprocess)

    const bounded = sandbox.wrapArgvWithResourceLimits(
      ['/bin/sh', '-c', 'echo out-msg; echo err-msg >&2; exit 7'],
      { platform: 'darwin' },
    )
    const res = await ctx.subprocess.run({ argv: bounded, cwd: root })
    assert.equal(res.code, 7)
    assert.equal(res.stdout.trim(), 'out-msg')
    assert.equal(res.stderr.trim(), 'err-msg')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('D6(b): SandboxService.resolveCwd rejects symlink cwd escaping tenant workspace in isolated mode', async () => {
  const prevProfile = process.env.BIU_PROFILE
  const prevHome = process.env.BIU_HOME
  const prevDriver = process.env.BIU_SANDBOX_DRIVER
  const prevUnsafe = process.env.BIU_ALLOW_UNSAFE_SANDBOX
  const tempHome = mkdtempSync(join(tmpdir(), 'biu-sbx-d6b-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'biu-sbx-d6b-outside-'))
  process.env.BIU_PROFILE = 'cloud-api'
  process.env.BIU_HOME = tempHome
  process.env.BIU_SANDBOX_DRIVER = 'env-only'
  process.env.BIU_ALLOW_UNSAFE_SANDBOX = '1'
  const ctx = new Context()
  try {
    const { symlinkSync, mkdirSync } = await import('node:fs')
    await ctx.plugin(tools)
    await ctx.plugin(sessionStore, { driver: 'memory' })
    await ctx.plugin(sessions)
    await ctx.plugin(fs, { root: join(tempHome, 'default') })
    await ctx.plugin(sandbox)

    runWithRequestWorkspace('ws-d6', () =>
      runWithAccount('acc-d6', () => {
        const tenantRoot = ctx.fs.effectiveRoot()
        mkdirSync(tenantRoot, { recursive: true })
        symlinkSync(outsideDir, join(tenantRoot, 'link-out'))
        symlinkSync(join(outsideDir, 'missing-subdir'), join(tenantRoot, 'dangling-out'))

        assert.throws(
          () => ctx.sandbox.wrap({ argv: ['echo', 'hi'], cwd: 'link-out' }),
          /cwd outside sandbox/,
        )
        assert.throws(
          () => ctx.sandbox.wrap({ argv: ['echo', 'hi'], cwd: '/workspace/link-out' }),
          /cwd outside sandbox/,
        )
        assert.throws(
          () => ctx.sandbox.wrap({ argv: ['echo', 'hi'], cwd: 'dangling-out' }),
          /cwd outside sandbox/,
        )
      }),
    )
  } finally {
    await ctx.fiber.dispose()
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    if (prevDriver === undefined) delete process.env.BIU_SANDBOX_DRIVER
    else process.env.BIU_SANDBOX_DRIVER = prevDriver
    if (prevUnsafe === undefined) delete process.env.BIU_ALLOW_UNSAFE_SANDBOX
    else process.env.BIU_ALLOW_UNSAFE_SANDBOX = prevUnsafe
    rmSync(tempHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    rmSync(outsideDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
})

test('Linux Docker container sandbox: probeBwrapUsable & BIU_CONTAINER_SANDBOX=1 fallback enforces secret sanitization and resource limits', async () => {
  assert.equal(sandbox.probeBwrapUsable('/usr/bin/bwrap', () => {}), true)
  assert.equal(
    sandbox.probeBwrapUsable('/usr/bin/bwrap', () => {
      throw new Error('bwrap: Creating new namespace failed: Operation not permitted')
    }),
    false,
  )

  // When bwrap works on Linux, prefer full bwrap even inside a container
  assert.equal(
    sandbox.resolveSandboxDriver(true, undefined, {
      platform: 'linux',
      bwrapAvailable: true,
      containerSandbox: true,
    }),
    'bwrap',
  )
  // When unprivileged Docker seccomp blocks bwrap namespaces and BIU_CONTAINER_SANDBOX=1 is set, degrade to 'container'
  assert.equal(
    sandbox.resolveSandboxDriver(true, undefined, {
      platform: 'linux',
      bwrapAvailable: false,
      containerSandbox: true,
    }),
    'container',
  )
  // Without BIU_CONTAINER_SANDBOX=1, falls back to 'env-only' (which assertSandboxDriverAllowed rejects fail-closed)
  assert.equal(
    sandbox.resolveSandboxDriver(true, undefined, {
      platform: 'linux',
      bwrapAvailable: false,
      containerSandbox: false,
    }),
    'env-only',
  )

  const prevOnline = process.env.BIU_ONLINE
  const prevHome = process.env.BIU_HOME
  const prevDriver = process.env.BIU_SANDBOX_DRIVER
  const prevContainer = process.env.BIU_CONTAINER_SANDBOX
  const prevUnsafe = process.env.BIU_ALLOW_UNSAFE_SANDBOX
  const prevSecret = process.env.BIU_DATABASE_URL
  const tempHome = mkdtempSync(join(tmpdir(), 'biu-container-sbx-'))
  process.env.BIU_ONLINE = '1'
  process.env.BIU_HOME = tempHome
  process.env.BIU_SANDBOX_DRIVER = 'container'
  process.env.BIU_CONTAINER_SANDBOX = '1'
  delete process.env.BIU_ALLOW_UNSAFE_SANDBOX
  process.env.BIU_DATABASE_URL = 'postgres://biu:topsecret@postgres:5432/biu'
  const containerCtx = new Context()
  try {
    await containerCtx.plugin(tools)
    await containerCtx.plugin(fs, { root: join(tempHome, 'default') })
    await containerCtx.plugin(sandbox)
    await containerCtx.plugin(subprocess)
    await containerCtx.plugin(shell)

    const out = (await runWithRequestWorkspace('ws-docker', () =>
      runWithAccount('acct-docker', () =>
        containerCtx.tools.invoke('bash', { command: 'echo "DB=${BIU_DATABASE_URL:-stripped}|PWD=$(pwd)"' }),
      ),
    )) as { code: number | null; stdout: string }
    assert.equal(out.code, 0)
    assert.match(out.stdout, /DB=stripped\|PWD=/)
    assert.equal(out.stdout.includes('topsecret'), false)
  } finally {
    await containerCtx.fiber.dispose()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    if (prevDriver === undefined) delete process.env.BIU_SANDBOX_DRIVER
    else process.env.BIU_SANDBOX_DRIVER = prevDriver
    if (prevContainer === undefined) delete process.env.BIU_CONTAINER_SANDBOX
    else process.env.BIU_CONTAINER_SANDBOX = prevContainer
    if (prevUnsafe === undefined) delete process.env.BIU_ALLOW_UNSAFE_SANDBOX
    else process.env.BIU_ALLOW_UNSAFE_SANDBOX = prevUnsafe
    if (prevSecret === undefined) delete process.env.BIU_DATABASE_URL
    else process.env.BIU_DATABASE_URL = prevSecret
    rmSync(tempHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
})
