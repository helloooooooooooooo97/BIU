/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from 'cordis'
import { openAndMigrateBiu, runWithAccount, runWithRequestWorkspace } from '@biu/host-plugin-loader/data-dir'
import { CollabStore } from '@biu/host-account/store'
import { PluginStoreService } from './store.ts'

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
  const db = openAndMigrateBiu(sqlitePath)
  const store = new CollabStore(db)
  class RealAccountService extends Service {
    store = store
    constructor(c: Context) {
      super(c, 'account')
    }
  }
  new RealAccountService(ctx)
  return { store, close: () => db.close() }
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
  let closeDb: (() => void) | null = null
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
    const admin = account.login('admin@biu.test', '123456')
    const dev = account.register('Dev', Date.now(), '123456', 'dev@biu.test')
    const alice = account.register('Alice', Date.now(), '123456', 'alice@biu.test')
    const bob = account.register('Bob', Date.now(), '123456', 'bob@biu.test')
    const ws = account.createWorkspace(dev.id, 'Team', Date.now())
    account.addMember(dev.id, ws.id, admin.id)
    account.addMember(dev.id, ws.id, alice.id)
    account.addMember(dev.id, ws.id, bob.id)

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
        account.attach(ws.id, '/plugins', 'team-widget', Date.now(), {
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
        account.authorization.setAccessMode(
          { type: 'account', accountId: dev.id, workspaceId: ws.id },
          { type: 'record', workspaceId: ws.id, collection: '/plugins', recordId: 'team-widget' },
          'private',
        )
      }),
    )

    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        assert.equal(account.canAccessPlugin(alice.id, ws.id, 'team-widget'), true)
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

    // 5. 开发者彻底删除插件（uninstall + destroy）—— Alice 关掉再重新打开，依然能正常运行自己的独立快照 v1！
    await runWithAccount(dev.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await store.destroy('team-widget')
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
        assert.equal(account.canAccessPlugin(alice.id, ws.id, 'team-widget'), false)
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
        assert.equal(account.hasUserPluginInstall(alice.id, ws.id, 'team-widget'), false)
      }),
    )
  } finally {
    closeDb?.()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevAdmin === undefined) delete process.env.BIU_SUPER_ADMIN_EMAIL
    else process.env.BIU_SUPER_ADMIN_EMAIL = prevAdmin
    await rm(dir, { recursive: true, force: true })
  }
})
