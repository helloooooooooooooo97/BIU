import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'vitest'
import { Context, Service } from 'cordis'
import { runWithAccount, runWithRequestWorkspace, runWithSession } from './data-paths.ts'
import {
  CLOUD_VIRTUAL_ROOT,
  cloudUserWorkRoot,
  createCloudFolder,
  listCloudFolders,
  normalizeCloudFolderRel,
  resolveCloudFolderPhysical,
  resolveCloudProjectSync,
  resolveExecutionRoot,
} from './cloud-folders.ts'

test('cloudUserWorkRoot isolates per (workspaceId, accountId) and fails closed on missing tenant', () => {
  const home = mkdtempSync(join(tmpdir(), 'biu-cloud-folders-'))
  try {
    assert.throws(() => cloudUserWorkRoot('', 'acct-a', home), /workspace scope is required/)
    assert.throws(() => cloudUserWorkRoot('ws-1', '', home), /account scope is required/)

    const a1 = cloudUserWorkRoot('ws-1', 'acct-a', home)
    const b1 = cloudUserWorkRoot('ws-1', 'acct-b', home)
    const a2 = cloudUserWorkRoot('ws-2', 'acct-a', home)

    assert.notEqual(a1, b1)
    assert.notEqual(a1, a2)
    assert.ok(a1.endsWith(join('workspaces', 'ws-1', 'users', 'acct-a', 'work')))
    assert.ok(b1.endsWith(join('workspaces', 'ws-1', 'users', 'acct-b', 'work')))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('normalizeCloudFolderRel rejects host absolute paths and traversal', () => {
  assert.equal(normalizeCloudFolderRel(''), '')
  assert.equal(normalizeCloudFolderRel('/workspace'), '')
  assert.equal(normalizeCloudFolderRel('/workspace/'), '')
  assert.equal(normalizeCloudFolderRel('/workspace/my-app/sub'), 'my-app/sub')
  assert.equal(normalizeCloudFolderRel('my-app'), 'my-app')

  assert.throws(() => normalizeCloudFolderRel('/etc/passwd'), /不支持绑定宿主机路径/)
  assert.throws(() => normalizeCloudFolderRel('/Users/alice/code'), /不支持绑定宿主机路径/)
  assert.throws(() => normalizeCloudFolderRel('C:\\Users\\alice'), /不支持绑定宿主机路径/)
  assert.throws(() => normalizeCloudFolderRel('/workspace/../escape'), /不能越出个人工作区/)
  assert.throws(() => normalizeCloudFolderRel('../../escape'), /不能越出个人工作区/)
})

test('createCloudFolder and listCloudFolders stay scoped to each user and block symlink escapes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'biu-cloud-list-'))
  const outside = mkdtempSync(join(tmpdir(), 'biu-cloud-outside-'))
  try {
    const created = await createCloudFolder('ws-1', 'acct-a', CLOUD_VIRTUAL_ROOT, 'alpha-app', home)
    assert.equal(created.name, 'alpha-app')
    assert.equal(created.path, '/workspace/alpha-app')
    assert.equal(created.hasGit, false)

    const nested = await createCloudFolder('ws-1', 'acct-a', '/workspace/alpha-app', 'packages', home)
    assert.equal(nested.path, '/workspace/alpha-app/packages')

    // Hidden directories and symlinks escaping user root are excluded/blocked
    const rootA = cloudUserWorkRoot('ws-1', 'acct-a', home)
    mkdirSync(join(rootA, 'alpha-app', '.git'), { recursive: true })
    mkdirSync(join(rootA, '.hidden-dir'), { recursive: true })
    symlinkSync(outside, join(rootA, 'evil-link'))

    const listingA = await listCloudFolders('ws-1', 'acct-a', CLOUD_VIRTUAL_ROOT, home)
    assert.equal(listingA.current, '/workspace')
    assert.equal(listingA.parent, null)
    assert.deepEqual(
      listingA.folders.map((f) => ({ name: f.name, path: f.path, hasGit: f.hasGit })),
      [{ name: 'alpha-app', path: '/workspace/alpha-app', hasGit: true }],
    )

    const subListing = await listCloudFolders('ws-1', 'acct-a', '/workspace/alpha-app', home)
    assert.equal(subListing.current, '/workspace/alpha-app')
    assert.equal(subListing.parent, '/workspace')
    assert.equal(subListing.folders.length, 1)
    assert.equal(subListing.folders[0]?.name, 'packages')

    // Another account in the SAME workspace sees an empty personal directory
    const listingB = await listCloudFolders('ws-1', 'acct-b', CLOUD_VIRTUAL_ROOT, home)
    assert.deepEqual(listingB.folders, [])

    // Resolving symlink escape fails closed (both async and sync)
    await assert.rejects(
      () => resolveCloudFolderPhysical(rootA, '/workspace/evil-link'),
      /不能通过软链越出个人工作区/,
    )
    assert.equal(resolveCloudProjectSync(rootA, '/workspace/evil-link'), null)
    assert.ok(resolveCloudProjectSync(rootA, '/workspace/alpha-app')?.endsWith(join('work', 'alpha-app')))

    // Invalid folder names are rejected
    await assert.rejects(() => createCloudFolder('ws-1', 'acct-a', CLOUD_VIRTUAL_ROOT, '../bad', home))
    await assert.rejects(() => createCloudFolder('ws-1', 'acct-a', CLOUD_VIRTUAL_ROOT, '.secret', home))
    await assert.rejects(() => createCloudFolder('ws-1', 'acct-a', CLOUD_VIRTUAL_ROOT, 'a/b', home))
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('resolveExecutionRoot works with fs, in cloud profiles without fs, and with desktop fallbacks', async () => {
  const prevProfile = process.env.BIU_PROFILE
  const prevOnline = process.env.BIU_ONLINE
  const prevHome = process.env.BIU_HOME
  const prevWs = process.env.CORDIS_WORKSPACE
  const home = mkdtempSync(join(tmpdir(), 'biu-exec-root-'))
  try {
    process.env.BIU_HOME = home
    delete process.env.BIU_ONLINE
    process.env.BIU_PROFILE = 'desktop'

    // 1. Delegates to fs.effectiveRoot() when fs service is mounted
    const ctxWithFs = new Context()
    const customFsRoot = join(home, 'fs-mounted')
    class FakeFs extends Service {
      constructor(inner: Context) {
        super(inner, 'fs')
      }
      effectiveRoot() {
        return customFsRoot
      }
    }
    await ctxWithFs.plugin(FakeFs)
    assert.equal(resolveExecutionRoot(ctxWithFs), customFsRoot)

    // 2. Desktop without fs falls back to defaultRoot -> CORDIS_WORKSPACE -> cwd/.workspace
    const ctxNoFs = new Context()
    const explicitDefault = join(home, 'explicit-default')
    assert.equal(resolveExecutionRoot(ctxNoFs, explicitDefault), resolve(explicitDefault))

    const envWs = join(home, 'env-workspace')
    process.env.CORDIS_WORKSPACE = envWs
    assert.equal(resolveExecutionRoot(ctxNoFs), resolve(envWs))

    delete process.env.CORDIS_WORKSPACE
    assert.equal(resolveExecutionRoot(ctxNoFs), resolve(join(process.cwd(), '.workspace')))

    // 3. Cloud profile without fs resolves per-tenant work root and bound cloud project
    process.env.BIU_PROFILE = 'cloud-worker'
    const ctxCloud = new Context()
    class FakeSessions extends Service {
      constructor(inner: Context) {
        super(inner, 'sessions')
      }
      peek(id: string) {
        if (id === 'sess-proj') return { project: { path: '/workspace/demo-app' } }
        return undefined
      }
    }
    await ctxCloud.plugin(FakeSessions)

    const userRoot = runWithRequestWorkspace('ws-9', () =>
      runWithAccount('acct-9', () => resolveExecutionRoot(ctxCloud)),
    )
    assert.ok(userRoot.endsWith(join('workspaces', 'ws-9', 'users', 'acct-9', 'work')))

    await createCloudFolder('ws-9', 'acct-9', CLOUD_VIRTUAL_ROOT, 'demo-app', home)
    const boundRoot = runWithRequestWorkspace('ws-9', () =>
      runWithAccount('acct-9', () => runWithSession('sess-proj', () => resolveExecutionRoot(ctxCloud))),
    )
    assert.ok(boundRoot.endsWith(join('workspaces', 'ws-9', 'users', 'acct-9', 'work', 'demo-app')))

    // Fail-closed when tenant context is missing in cloud mode
    assert.throws(() => resolveExecutionRoot(ctxCloud), /workspace scope is required in cloud runtime/)
  } finally {
    if (prevProfile === undefined) delete process.env.BIU_PROFILE
    else process.env.BIU_PROFILE = prevProfile
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    if (prevWs === undefined) delete process.env.CORDIS_WORKSPACE
    else process.env.CORDIS_WORKSPACE = prevWs
    rmSync(home, { recursive: true, force: true })
  }
})
