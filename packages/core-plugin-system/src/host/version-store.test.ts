/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import { buildZipArchiveAsync } from './zip.ts'
import { PluginStoreService } from './store.ts'
import { PluginVersionStore } from './version-store.ts'

function stubHub(ctx: Context) {
  const mounted = new Map<string, { id: string; web?: string; enabled: boolean; state: string }>()
  class StubHub extends Service {
    constructor(c: Context) {
      super(c, 'hub')
    }
    async adopt(entry: { id: string; web?: string }) {
      mounted.set(entry.id, { id: entry.id, web: entry.web, enabled: true, state: 'active' })
    }
    async drop(id: string) {
      mounted.delete(id)
    }
    snapshot() {
      return { plugins: [...mounted.values()] }
    }
  }
  new StubHub(ctx)
  return mounted
}

function attachRealAccountService(ctx: Context, sqlitePath: string) {
  const driver = new SqliteAsyncDriver({ path: sqlitePath })
  const store = new CollabStore(driver)
  class RealAccountService extends Service {
    store = store
    constructor(c: Context) {
      super(c, 'account')
    }
  }
  new RealAccountService(ctx)
  return { store, close: () => driver.close() }
}

test('content-hash snapshots deduplicate unchanged source/releases and support source rollback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-ver-dedup-'))
  try {
    const ctx = new Context()
    stubHub(ctx)
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    // 1. 首次建沙箱生成 s1
    const s1 = await store.initSandbox({
      id: 'hash-demo',
      name: '哈希演示',
      headless: true,
      webJs: `export const name = 'hash-demo'\nexport function apply() { return 'V1_BODY' }\n`,
    })
    assert.equal(s1.sourceLabel, 's1')

    // 2. 写入完全相同内容：哈希不变，不产生 s2
    const sameWrite = await store.writeSandboxFile('hash-demo', 'web/index.tsx', {
      content: `export const name = 'hash-demo'\nexport function apply() { return 'V1_BODY' }\n`,
    })
    assert.equal(sameWrite.sourceLabel, 's1')

    // 3. 首次 pack 生成 v1；未改代码再次 pack 幂等复用 v1
    const p1 = await store.pack('hash-demo')
    assert.equal(p1.versionLabel, 'v1')
    assert.equal(p1.versionCreated, true)

    const p1Again = await store.pack('hash-demo')
    assert.equal(p1Again.codeVersion, p1.codeVersion)
    assert.equal(p1Again.versionLabel, 'v1')
    assert.equal(p1Again.versionCreated, false)

    // 4. 修改代码后自动生成 s2，再 pack 生成 v2
    const w2 = await store.writeSandboxFile('hash-demo', 'web/index.tsx', {
      content: `export const name = 'hash-demo'\nexport function apply() { return 'V2_BODY' }\n`,
    })
    assert.equal(w2.sourceLabel, 's2')
    const p2 = await store.pack('hash-demo')
    assert.equal(p2.versionLabel, 'v2')
    assert.equal(p2.versionCreated, true)
    assert.notEqual(p2.codeVersion, p1.codeVersion)

    // 5. 列表能看到 v2/v1 与 s2/s1
    const info = await store.listVersions('hash-demo')
    assert.deepEqual(
      info.releases.map((r) => r.label),
      ['v2', 'v1'],
    )
    assert.deepEqual(
      info.sources.map((s) => s.label),
      ['s2', 's1'],
    )

    // 6. 源码回溯到 s1（保留 v2 快照，并恢复沙箱文件内容为 V1_BODY）
    const rb = await store.rollbackSource('hash-demo', 's1')
    assert.equal(rb.restored.label, 's1')
    const restoredWeb = await readFile(join(dir, '.plugin-dev', 'hash-demo', 'web/index.tsx'), 'utf8')
    assert.match(restoredWeb, /V1_BODY/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('user pinned version survives developer repack, permission revocation, uninstall, destroy; superadmin takedown stops all', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-ver-cloud-'))
  const prevOnline = process.env.BIU_ONLINE
  const prevAdmin = process.env.BIU_SUPER_ADMIN_EMAIL
  let closeDb: (() => Promise<void>) | null = null
  try {
    process.env.BIU_ONLINE = '1'
    process.env.BIU_SUPER_ADMIN_EMAIL = 'admin@biu.test'

    const ctx = new Context()
    const mounted = stubHub(ctx)
    const attached = attachRealAccountService(ctx, join(dir, 'biu.sqlite'))
    const account = attached.store
    closeDb = attached.close
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    // 准备账号：超管（CollabStore 构造时已自动初始化）、开发者 dev、用户 alice、用户 bob，同属空间 ws
    const admin = await account.loginAsync('admin@biu.test', '123456')
    const dev = await account.registerAsync('Dev', Date.now(), '123456', 'dev@biu.test')
    const alice = await account.registerAsync('Alice', Date.now(), '123456', 'alice@biu.test')
    const bob = await account.registerAsync('Bob', Date.now(), '123456', 'bob@biu.test')
    const ws = await account.createWorkspaceAsync(dev.id, 'Team', Date.now())
    await account.addMemberAsync(dev.id, ws.id, admin.id)
    await account.addMemberAsync(dev.id, ws.id, alice.id)
    await account.addMemberAsync(dev.id, ws.id, bob.id)

    // 1. 开发者创建插件并发布 v1，共享给空间成员可读
    let v1Hash = ''
    let v2Hash = ''
    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.initSandbox({
          id: 'team-widget',
          name: '团队小部件',
          headless: true,
          webJs: `export const name = 'team-widget'\nexport function apply() { return 'RELEASE_V1' }\n`,
        })
        await account.attachAsync(ws.id, '/plugins', 'team-widget', Date.now(), {
          accessMode: 'members',
          memberDefaultRole: 'viewer',
        })
        const p1 = await store.pack('team-widget')
        v1Hash = p1.codeVersion
        assert.equal(p1.versionLabel, 'v1')
      }),
    )

    // 2. Alice 安装并锁定 v1
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        const installed = await store.installVersion('team-widget', 'v1')
        assert.equal(installed.versionLabel, 'v1')
        assert.equal(installed.codeVersion, v1Hash)
        const js = await store.readInstalledFile('team-widget', 'web.js')
        assert.match(js, /RELEASE_V1/)
      }),
    )

    // 3. 开发者修改代码并发布 v2；Bob 安装 v2；Alice 仍稳定运行 v1！
    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.writeSandboxFile('team-widget', 'web/index.tsx', {
          content: `export const name = 'team-widget'\nexport function apply() { return 'RELEASE_V2' }\n`,
        })
        const p2 = await store.pack('team-widget')
        v2Hash = p2.codeVersion
        assert.equal(p2.versionLabel, 'v2')
        assert.notEqual(v2Hash, v1Hash)
      }),
    )

    await runWithAccount(bob.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        const installed = await store.installVersion('team-widget', 'v2')
        assert.equal(installed.codeVersion, v2Hash)
        const bobJs = await store.readInstalledFile('team-widget', 'web.js', v2Hash)
        assert.match(bobJs, /RELEASE_V2/)
      }),
    )

    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        const aliceJs = await store.readInstalledFile('team-widget', 'web.js')
        assert.match(aliceJs, /RELEASE_V1/)
        const row = (await store.list()).find((item) => item.id === 'team-widget')
        assert.equal(row?.codeVersion, v1Hash)
        assert.equal(row?.versionLabel, 'v1')
        assert.equal(row?.latestVersion, v2Hash)
        assert.equal(row?.latestVersionLabel, 'v2')
      }),
    )

    // 4. 开发者收回分享权限（改为 private）—— Alice 依然能看、能跑、能下载 v1，但看不到 v2 和开发者源码！
    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await account.authorization.setAccessModeAsync(
          { type: 'account', accountId: dev.id, workspaceId: ws.id },
          { type: 'record', workspaceId: ws.id, collection: '/plugins', recordId: 'team-widget' },
          'private',
        )
      }),
    )

    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        assert.equal(await account.canAccessPluginAsync(alice.id, ws.id, 'team-widget'), true)
        const row = (await store.list()).find((item) => item.id === 'team-widget')
        assert.equal(row?.detached, true)
        assert.equal(row?.codeVersion, v1Hash)

        const verInfo = await store.listVersions('team-widget')
        assert.equal(verInfo.detached, true)
        assert.deepEqual(
          verInfo.releases.map((r) => r.codeHash),
          [v1Hash],
        )
        assert.equal(verInfo.sources.length, 0)

        // 不能装作者未共享的 v2
        await assert.rejects(() => store.installVersion('team-widget', 'v2'), /无权安装/)

        // 但 v1 照常读取、下载 ZIP（ZIP 合法且不含源码）
        const js = await store.readInstalledFile('team-widget', 'web.js', v1Hash)
        assert.match(js, /RELEASE_V1/)
        const zip = await store.downloadReleaseZip('team-widget', 'v1')
        assert.equal(zip.buffer[0], 0x50) // 'P'
        assert.equal(zip.buffer[1], 0x4b) // 'K'
        assert.equal(zip.buffer[2], 0x03)
        assert.equal(zip.buffer[3], 0x04)
        assert.equal(zip.buffer.toString('utf8').includes('/source/'), false)
      }),
    )

    // 5. 开发者先给自己安装并锁定 v1，再彻底删除插件（uninstall + destroy）——
    //    开发者自己的锁定副本必须一并清除，不再以 detached 幽灵行复活；
    //    而其他成员 Alice 关掉再重新打开，依然能正常运行自己的独立快照 v1！
    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.openPlugin('team-widget')
        assert.equal(await account.hasUserPluginInstallAsync(dev.id, ws.id, 'team-widget'), true)
        await store.uninstall('team-widget')
        assert.equal(await account.hasUserPluginInstallAsync(dev.id, ws.id, 'team-widget'), false)
        const afterUninstall = await store.list()
        assert.equal(afterUninstall.some((item) => item.id === 'team-widget'), false)
        await store.destroy('team-widget')
        assert.equal(await account.hasUserPluginInstallAsync(dev.id, ws.id, 'team-widget'), false)
        assert.equal((await store.list()).some((item) => item.id === 'team-widget'), false)
        assert.equal((await store.listSandboxes()).some((item) => item.id === 'team-widget'), false)
      }),
    )
    // hub 因为还有活跃用户 Alice/Bob 保持挂载
    assert.equal(mounted.has('team-widget'), true)

    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.close('team-widget')
        const reopened = await store.openPlugin('team-widget')
        assert.equal(reopened?.detached, true)
        assert.equal(reopened?.running, true)
        assert.equal(reopened?.codeVersion, v1Hash)
        const js = await store.readInstalledFile('team-widget', 'web.js', v1Hash)
        assert.match(js, /RELEASE_V1/)
      }),
    )

    // 6. 普通成员无法执行合规强制下架；超级管理员执行合规强制下架后，Alice 与 Bob 的独立快照立刻全部失效！
    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await assert.rejects(() => store.takedownPlugin('team-widget', '越权'), /只有超级管理员/)
      }),
    )

    await runWithAccount(admin.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        const td = await store.takedownPlugin('team-widget', '存在安全风险')
        assert.equal(td.takedown.active, true)
      }),
    )
    assert.equal(mounted.has('team-widget'), false)

    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        assert.equal(await account.canAccessPluginAsync(alice.id, ws.id, 'team-widget'), false)
        await assert.rejects(() => store.readInstalledFile('team-widget', 'web.js', v1Hash), /not found/)
        await assert.rejects(() => store.openPlugin('team-widget'), /合规下架/)
        await assert.rejects(() => store.downloadReleaseZip('team-widget', 'v1'), /合规下架/)
      }),
    )

    // 7. 超级管理员解除下架后，Alice 可恢复运行并可自行移除副本
    await runWithAccount(admin.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.liftTakedown('team-widget')
      }),
    )
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        const reopened = await store.openPlugin('team-widget')
        assert.equal(reopened?.running, true)
        await store.uninstallMyInstall('team-widget')
        assert.equal(await account.hasUserPluginInstallAsync(alice.id, ws.id, 'team-widget'), false)
      }),
    )
  } finally {
    await closeDb?.()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevAdmin === undefined) delete process.env.BIU_SUPER_ADMIN_EMAIL
    else process.env.BIU_SUPER_ADMIN_EMAIL = prevAdmin
    await rm(dir, { recursive: true, force: true })
  }
})

test('zip upload, public plugin submission, super-admin review (public vs builtin), and version-bound cross-workspace visibility', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-public-review-'))
  const prevOnline = process.env.BIU_ONLINE
  const prevAdmin = process.env.BIU_SUPER_ADMIN_EMAIL
  let closeDb: (() => Promise<void>) | null = null
  try {
    process.env.BIU_ONLINE = '1'
    process.env.BIU_SUPER_ADMIN_EMAIL = 'admin@biu.test'

    const ctx = new Context()
    stubHub(ctx)
    const attached = attachRealAccountService(ctx, join(dir, 'biu.sqlite'))
    const account = attached.store
    closeDb = attached.close
    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    const admin = await account.loginAsync('admin@biu.test', '123456')
    const dev = await account.registerAsync('DevA', Date.now(), '123456', 'deva@biu.test')
    const outsiderB = await account.registerAsync('BobB', Date.now(), '123456', 'bobb@biu.test')
    const outsiderC = await account.registerAsync('CarolC', Date.now(), '123456', 'carolc@biu.test')
    const wsA = await account.createWorkspaceAsync(dev.id, 'SpaceA', Date.now())
    const wsB = await account.createWorkspaceAsync(outsiderB.id, 'SpaceB', Date.now())
    const wsC = await account.createWorkspaceAsync(outsiderC.id, 'SpaceC', Date.now())

    // 1. 开发者在 SpaceA 打包 v1 并提交为公共插件审核
    let v1Hash = ''
    let v2Hash = ''
    let subId = ''
    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(wsA.id, async () => {
        await store.initSandbox({
          id: 'community-calc',
          name: '社区计算器',
          author: 'DevA',
          headless: true,
          webJs: `export const name = 'community-calc'\nexport function apply() { return 'CALC_V1' }\n`,
        })
        await account.attachAsync(wsA.id, '/plugins', 'community-calc', Date.now(), { accessMode: 'private' })
        const p1 = await store.pack('community-calc')
        v1Hash = p1.codeVersion
        const sub = await store.submitPublicPlugin('community-calc', 'v1', '首发稳定版')
        subId = sub.id
        assert.equal(sub.status, 'pending')
        assert.equal(sub.versionHash, v1Hash)
      }),
    )

    // 2. 审核前：跨空间用户 BobB 无法安装或查看；非超管也无法查看管理面板或审批
    await runWithAccount(outsiderB.id, () =>
      runWithRequestWorkspace(wsB.id, async () => {
        await assert.rejects(() => store.installVersion('community-calc', 'v1'), /其他空间占用|无权安装/)
        await assert.rejects(() => store.listPublicPluginAdminData(), /超级管理员/)
        await assert.rejects(
          () => store.reviewPublicPluginSubmission(subId, { approve: true }),
          /超级管理员/,
        )
      }),
    )

    // 3. 超级管理员在设置面板看到待审核投稿，并批准为「公共插件（不升为 builtin，保留原作者）」
    await runWithAccount(admin.id, () =>
      runWithRequestWorkspace(wsA.id, async () => {
        const panel = await store.listPublicPluginAdminData()
        assert.equal(panel.submissions.length, 1)
        assert.equal(panel.submissions[0]?.status, 'pending')
        assert.equal(panel.submissions[0]?.note, '首发稳定版')

        const approved = await store.reviewPublicPluginSubmission(subId, {
          approve: true,
          promoteBuiltin: false,
          reviewNote: '代码清晰，同意上架',
        })
        assert.equal(approved.status, 'approved')
        assert.equal(approved.promoteBuiltin, false)
        assert.equal(store.isBuiltin('community-calc'), false)
        assert.equal(await store.isPublicPluginAsync('community-calc'), true)
      }),
    )

    // 4. 开发者继续在 SpaceA 迭代未审核的 v2
    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(wsA.id, async () => {
        await store.writeSandboxFile('community-calc', 'web/index.tsx', {
          content: `export const name = 'community-calc'\nexport function apply() { return 'CALC_V2_UNREVIEWED' }\n`,
        })
        const p2 = await store.pack('community-calc')
        v2Hash = p2.codeVersion
        assert.notEqual(v2Hash, v1Hash)
      }),
    )

    // 5. 跨空间用户 BobB 只能看到并安装已过审的 v1，绝不能看到或安装未审核的 v2！
    await runWithAccount(outsiderB.id, () =>
      runWithRequestWorkspace(wsB.id, async () => {
        const row = (await store.list()).find((item) => item.id === 'community-calc')
        assert.equal(row?.publicPlugin, true)
        assert.equal(row?.author, 'DevA')
        assert.equal(row?.latestVersion, v1Hash)

        const vers = await store.listVersions('community-calc')
        assert.deepEqual(
          vers.releases.map((r) => r.codeHash),
          [v1Hash],
        )
        assert.equal(vers.sources.length, 0)

        await assert.rejects(() => store.installVersion('community-calc', v2Hash), /尚未通过公共插件审核/)
        const inst = await store.installVersion('community-calc')
        assert.equal(inst.codeVersion, v1Hash)
        const js = await store.readInstalledFile('community-calc', 'web.js', v1Hash)
        assert.match(js, /CALC_V1/)
      }),
    )

    // 6. 超管撤销公共上架：新用户 CarolC 不能再安装，但已安装的 BobB 仍可继续正常运行 v1！
    await runWithAccount(admin.id, () =>
      runWithRequestWorkspace(wsA.id, async () => {
        await store.revokePublicPlugin('community-calc')
        assert.equal(await store.isPublicPluginAsync('community-calc'), false)
      }),
    )
    await runWithAccount(outsiderC.id, () =>
      runWithRequestWorkspace(wsC.id, async () => {
        await assert.rejects(() => store.installVersion('community-calc', v1Hash), /其他空间占用|无权安装/)
      }),
    )
    await runWithAccount(outsiderB.id, () =>
      runWithRequestWorkspace(wsB.id, async () => {
        const js = await store.readInstalledFile('community-calc', 'web.js', v1Hash)
        assert.match(js, /CALC_V1/)
      }),
    )

    // 7. 离线 .zip 上传：安全拦截云端 host.js / 伪装 builtin；合法纯前端 .zip 可直接导入并投稿，且超管可批准并升为官方内置！
    const badHostZip = await buildZipArchiveAsync([
      {
        path: 'bad-host/manifest.json',
        data: Buffer.from(JSON.stringify({ id: 'bad-host', name: 'BadHost', headless: true })),
      },
      { path: 'bad-host/host.js', data: Buffer.from('export function apply() {}') },
    ])
    const badBuiltinZip = await buildZipArchiveAsync([
      {
        path: 'bad-builtin/manifest.json',
        data: Buffer.from(JSON.stringify({ id: 'bad-builtin', name: 'BadBuiltin', headless: true, builtin: true })),
      },
      { path: 'bad-builtin/web.js', data: Buffer.from('export const name="bad-builtin";export function apply(){}') },
    ])
    const goodZip = await buildZipArchiveAsync([
      {
        path: 'uploaded-pack/manifest.json',
        data: Buffer.from(JSON.stringify({ id: 'uploaded-pack', name: '离线上传插件', author: 'DevA', headless: true })),
      },
      {
        path: 'uploaded-pack/web.js',
        data: Buffer.from('export const name="uploaded-pack";export function apply(){return "ZIP_OK"}\n'),
      },
    ])

    let uploadSubId = ''
    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(wsA.id, async () => {
        await assert.rejects(() => store.importPluginZip(badHostZip), /禁止创建、打包或运行非内置的服务端/)
        await assert.rejects(() => store.importPluginZip(badBuiltinZip), /只有超级管理员/)

        const imported = await store.importPluginZip(goodZip, { submitPublic: true, note: 'ZIP 离线投稿' })
        assert.equal(imported.id, 'uploaded-pack')
        assert.equal(imported.versionLabel, 'v1')
        assert.ok(imported.submission?.id)
        uploadSubId = imported.submission!.id
      }),
    )

    await runWithAccount(admin.id, () =>
      runWithRequestWorkspace(wsA.id, async () => {
        const promoted = await store.reviewPublicPluginSubmission(uploadSubId, {
          approve: true,
          promoteBuiltin: true,
        })
        assert.equal(promoted.status, 'approved')
        assert.equal(promoted.promoteBuiltin, true)
        assert.equal(store.isBuiltin('uploaded-pack'), true)
      }),
    )
  } finally {
    await closeDb?.()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevAdmin === undefined) delete process.env.BIU_SUPER_ADMIN_EMAIL
    else process.env.BIU_SUPER_ADMIN_EMAIL = prevAdmin
    await rm(dir, { recursive: true, force: true })
  }
})

test('uninstallMyInstall falls back to activeWorkspaceId when request workspace is empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-uninstall-ws-fallback-'))
  const prevOnline = process.env.BIU_ONLINE
  let closeDb: (() => Promise<void>) | null = null
  try {
    process.env.BIU_ONLINE = '1'
    const ctx = new Context()
    stubHub(ctx)
    const attached = attachRealAccountService(ctx, join(dir, 'biu.sqlite'))
    const account = attached.store
    closeDb = attached.close

    const dev = await account.registerAsync('Dev', Date.now(), 'secret123456', 'dev-fb@biu.test')
    const alice = await account.registerAsync('Alice', Date.now(), 'secret123456', 'alice-fb@biu.test')
    const ws = await account.createWorkspaceAsync(alice.id, 'Fallback Team', Date.now())
    const wsId = ws.id
    await account.addMemberAsync(alice.id, wsId, dev.id)
    await account.setActiveAsync(alice.id, wsId)
    assert.equal(await runWithAccount(alice.id, () => account.activeWorkspaceIdAsync()), wsId)

    const store = new PluginStoreService(
      ctx,
      join(dir, '.plugin'),
      join(dir, 'store.json'),
      join(dir, '.plugin-dev'),
    ).open()

    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(wsId, async () => {
        await store.initSandbox({
          id: 'ghost-fb',
          name: 'Ghost Fallback',
          headless: true,
          webJs: `export const name = 'ghost-fb'\nexport function apply() { return 'V1' }\n`,
        })
        await account.attachAsync(wsId, '/plugins', 'ghost-fb', Date.now(), {
          accessMode: 'members',
          memberDefaultRole: 'viewer',
        })
        await store.pack('ghost-fb')
      }),
    )
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(wsId, async () => {
        await store.openPlugin('ghost-fb')
        assert.equal(await account.hasUserPluginInstallAsync(alice.id, wsId, 'ghost-fb'), true)
      }),
    )
    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(wsId, async () => {
        await store.uninstall('ghost-fb')
      }),
    )

    // Without runWithRequestWorkspace (simulating desktop/local request with empty workspaceId),
    // list() surfaces the detached plugin via activeWorkspaceId() and uninstallMyInstall() must remove it.
    await runWithAccount(alice.id, async () => {
      const before = await store.list()
      assert.equal(before.some((row) => row.id === 'ghost-fb' && row.detached === true), true)
      await store.uninstallMyInstall('ghost-fb')
      assert.equal(await account.hasUserPluginInstallAsync(alice.id, wsId, 'ghost-fb'), false)
      const after = await store.list()
      assert.equal(after.some((row) => row.id === 'ghost-fb'), false)
    })
  } finally {
    await closeDb?.()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await rm(dir, { recursive: true, force: true })
  }
})

test('PluginVersionStore cloud BlobStorePort shares releases, sources, zips, and takedowns across stateless pods without shared PVC', async () => {
  const podADir = await mkdtemp(join(tmpdir(), 'biu-plug-pod-a-'))
  const podBDir = await mkdtemp(join(tmpdir(), 'biu-plug-pod-b-'))
  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  try {
    const objects = new Map<string, Buffer>()
    const sharedBlob = {
      driver: 's3',
      isDistributed: true,
      async put(key: string, data: Buffer | Uint8Array | string) {
        const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data)
        objects.set(key, buf)
        return { key, size: buf.length, updatedAt: Date.now() }
      },
      async get(key: string) {
        const buf = objects.get(key)
        return buf ? Buffer.from(buf) : null
      },
      async head(key: string) {
        const buf = objects.get(key)
        return buf ? { key, size: buf.length, updatedAt: Date.now() } : null
      },
      async delete(key: string) {
        return objects.delete(key)
      },
      async list(prefix = '') {
        return [...objects.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort()
      },
      async putCas() {
        throw new Error('unused')
      },
      async getCas() {
        return null
      },
      signAssetTicket() {
        return { uid: '', ws: '', exp: 0, sig: '' }
      },
      verifyAssetTicket() {
        return null
      },
      resolveDownloadUrl(name: string) {
        return `/api/db/file/${name}`
      },
    }

    const podAVersions = new PluginVersionStore(join(podADir, '.plugin-versions'), { blob: sharedBlob })
    const podBVersions = new PluginVersionStore(join(podBDir, '.plugin-versions'), { blob: sharedBlob })
    assert.equal(podAVersions.isBlobBacked(), true)
    assert.equal(podBVersions.isBlobBacked(), true)

    // Pod A captures a source snapshot and a packed release from temporary staging dirs
    const srcStaging = join(podADir, 'sandbox')
    const relStaging = join(podADir, 'packed')
    await mkdir(srcStaging, { recursive: true })
    await mkdir(relStaging, { recursive: true })
    await writeFile(join(srcStaging, 'web.tsx'), 'export default function CloudPlugin() { return null }\n')
    const manifest = {
      id: 'cloud-widget',
      name: 'Cloud Widget',
      description: 'Shared across pods',
      blurb: 'Cloud widget blurb',
      tags: ['cloud'],
      author: 'dev-1',
      authorUrl: '',
      createdAt: Date.now(),
    }
    await writeFile(join(relStaging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    await writeFile(join(relStaging, 'web.js'), 'export default "cloud-widget-v1";\n')

    const srcSnap = await podAVersions.captureSourceSnapshot('cloud-widget', srcStaging, { actorId: 'dev-1' })
    assert.ok(srcSnap?.created)
    const relSnap = await podAVersions.captureReleaseSnapshot('cloud-widget', relStaging, 'a1b2c3d4e5f6', {
      manifest,
      sourceHash: srcSnap!.entry.sourceHash,
      actorId: 'dev-1',
    })
    assert.equal(relSnap.created, true)
    assert.ok(objects.has('plugins/cloud-widget/index.json'))
    assert.ok(objects.has('plugins/cloud-widget/releases/a1b2c3d4e5f6/web.js'))

    // Pod B (completely separate filesystem!) immediately resolves, reads files, builds zip, and materializes release
    assert.deepEqual(await podBVersions.listPluginIdsWithReleasesAsync(), ['cloud-widget'])
    const resolvedOnB = await podBVersions.resolveReleaseAsync('cloud-widget', 'v1')
    assert.equal(resolvedOnB?.entry.codeHash, 'a1b2c3d4e5f6')
    const webJsOnB = await podBVersions.readReleaseFile('cloud-widget', 'a1b2c3d4e5f6', 'web.js')
    assert.equal(webJsOnB, 'export default "cloud-widget-v1";\n')

    const zipOnB = await podBVersions.buildReleaseZip('cloud-widget', 'v1', { includeSource: true })
    assert.ok(zipOnB.buffer.length > 0)
    assert.equal(zipOnB.entry.codeHash, 'a1b2c3d4e5f6')

    const materialized = await podBVersions.materializeReleaseDirAsync('cloud-widget', 'a1b2c3d4e5f6')
    assert.ok(materialized)
    assert.equal(await readFile(join(materialized!, 'web.js'), 'utf8'), 'export default "cloud-widget-v1";\n')

    // Takedown on Pod A is visible immediately on Pod B
    await podAVersions.setTakedownAsync('cloud-widget', true, { reason: 'policy', by: 'admin-1' })
    const tdOnB = await podBVersions.getTakedownAsync('cloud-widget')
    assert.equal(tdOnB?.active, true)
    assert.equal(tdOnB?.reason, 'policy')
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await rm(podADir, { recursive: true, force: true })
    await rm(podBDir, { recursive: true, force: true })
  }
})

test('PluginVersionStore checks isDistributed instead of driver name so LocalFsBlobDriver stays local in desktop mode', async () => {
  const { Context } = await import('cordis')
  const { LocalFsBlobDriver } = await import('../../../host-drivers-local/src/host/blob-fs.ts')
  const prevOnline = process.env.BIU_ONLINE
  const dir = await mkdtemp(join(tmpdir(), 'biu-plug-cap-'))
  const ctx = new Context()
  try {
    delete process.env.BIU_ONLINE
    const localBlob = new LocalFsBlobDriver(ctx, { rootDir: dir })
    const desktopVersions = new PluginVersionStore(join(dir, '.plugin-versions'), { blob: localBlob })
    assert.equal(localBlob.driver, 'local-fs')
    assert.equal(localBlob.isDistributed, false)
    assert.equal(desktopVersions.isBlobBacked(), false, 'LocalFsBlobDriver must NOT trigger cloud blob mode in desktop')

    const distBlob = Object.create(localBlob, {
      isDistributed: { value: true, enumerable: true },
    }) as import('@biu/host-runtime/ports').BlobStorePort
    const distVersions = new PluginVersionStore(join(dir, '.plugin-versions'), {
      blob: distBlob,
    })
    assert.equal(distVersions.isBlobBacked(), true, 'distributed BlobStorePort must enable blob-backed plugin versions')

    process.env.BIU_ONLINE = '1'
    assert.equal(desktopVersions.isBlobBacked(), true, 'cloud hostMode must enable blob-backed plugin versions')
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
