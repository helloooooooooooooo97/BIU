import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount } from '@biu/host-runtime/data-paths'
import { apply as applyAccount, type AccountService } from './index.ts'
import { CollabStore } from './store.ts'
import { workspaceMembersCollection } from './workspace-members-collection.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('workspace members collection lists and manages only the active workspace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-members-collection-'))
  dirs.push(dir)
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    const store = new CollabStore(driver)
    const ada = await store.registerAsync('', Date.now(), 'secret1', 'ada@example.com')
    const bob = await store.registerAsync('', Date.now(), 'secret1', 'bob@example.com')
    const cara = await store.registerAsync('', Date.now(), 'secret1', 'cara@example.com')
    const workspace = await store.createWorkspaceAsync(ada.id, 'Product')
    await store.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
    await store.setActiveAsync(ada.id, workspace.id)
    await store.setActiveAsync(bob.id, workspace.id)
    await store.setActiveAsync(bob.id, workspace.id)
    const collection = workspaceMembersCollection(store)
    assert.equal(collection.view?.inspector, true)
    assert.equal(collection.records?.update, true)
    assert.equal(typeof collection.update, 'function')
    assert.deepEqual(collection.schema.fields.role.enumLabels, {
      owner: '所有者',
      admin: '管理员',
      member: '成员',
      viewer: '访客',
    })
    assert.equal(collection.schema.fields.email.writable, undefined)

    const before = await runWithAccount(ada.id, () => collection.list())
    assert.deepEqual(before.map((row) => row.email).sort(), ['ada@example.com', 'bob@example.com'])

    const created = await runWithAccount(ada.id, () => collection.create!([{ email: cara.email }]))
    assert.equal(created[0]?.email, cara.email)
    await store.setActiveAsync(cara.id, workspace.id)
    assert.deepEqual(
      (await runWithAccount(cara.id, () => collection.list())).map((row) => row.email).sort(),
      ['ada@example.com', 'bob@example.com', 'cara@example.com'],
    )

    const promoted = await runWithAccount(ada.id, () => collection.update!(bob.id, { role: 'admin' }))
    assert.equal(promoted.role, 'admin')
    const viewer = await runWithAccount(ada.id, () => collection.update!(bob.id, { role: 'viewer' }))
    assert.equal(viewer.role, 'viewer')
    await assert.rejects(
      async () => runWithAccount(bob.id, () => collection.update!(cara.id, { role: 'admin' })),
      /只有所有者可以这样做/,
    )
    await assert.rejects(
      async () => runWithAccount(bob.id, () => collection.remove!({ ids: [cara.id] })),
      /所有者或管理员/,
    )
    assert.notEqual(await runWithAccount(ada.id, () => collection.get(cara.id)), null)
  } finally {
    await driver.close()
  }
})

test('a device-only workspace lists the owner and LAN visitors, but not email invites', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-local-members-collection-'))
  dirs.push(dir)
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    const store = new CollabStore(driver)
    const ada = await store.registerAsync('', Date.now(), 'secret1', 'local-ada@example.com')
    const workspace = await store.createWorkspaceAsync(ada.id, 'Private device')
    await store.setActiveAsync(ada.id, workspace.id)
    const collection = workspaceMembersCollection(store, () => false, true)

    assert.equal(collection.view?.title, '成员')
    const listed = await runWithAccount(ada.id, () => collection.list())
    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.id, ada.id)
    await assert.rejects(
      async () => runWithAccount(ada.id, () => collection.create!([{ email: 'nobody@example.com' }])),
      /邮箱邀请/,
    )
    const guest = await store.rememberLanMemberAsync(workspace.id, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    assert.equal(guest?.id.startsWith('lan_'), true)
    const again = await store.rememberLanMemberAsync(workspace.id, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    assert.equal(again?.id, guest?.id)
    const withLan = await runWithAccount(ada.id, () => collection.list())
    assert.equal(withLan.length, 2)
    assert.ok(withLan.some((row) => row.id === guest?.id))
  } finally {
    await driver.close()
  }
})

test('member activity aggregates heatmap, coalesces rapid updates, and is transparent to workspace members', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-member-activity-'))
  dirs.push(dir)
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    const store = new CollabStore(driver)
    const now = Date.now()
    const dayMs = 24 * 60 * 60 * 1000
    const ada = await store.registerAsync('Ada', now - 10 * dayMs, 'secret1', 'ada-act@example.com')
    const bob = await store.registerAsync('Bob', now - 10 * dayMs, 'secret2', 'bob-act@example.com')
    const workspace = await store.createWorkspaceAsync(ada.id, 'Team', now - 10 * dayMs)
    await store.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
    await store.setActiveAsync(ada.id, workspace.id)
    await store.setActiveAsync(bob.id, workspace.id)
    await store.attachAsync(workspace.id, '/pages', 'p1', now - dayMs, { accessMode: 'members' })

    // 昨天 1 次创建
    store.recordActivity({
      workspaceId: workspace.id,
      actorId: ada.id,
      category: 'data',
      action: 'record.create',
      collection: '/pages',
      recordId: 'p1',
      recordTitle: '周报',
      now: now - dayMs,
    })
    // 今天 5 分钟内连续编辑同一记录 3 次 -> 自动合并为 1 条（count = 3）
    store.recordActivity({
      workspaceId: workspace.id,
      actorId: ada.id,
      category: 'data',
      action: 'record.update',
      collection: '/pages',
      recordId: 'p1',
      recordTitle: '周报',
      now: now - 60_000,
    })
    store.recordActivity({
      workspaceId: workspace.id,
      actorId: ada.id,
      category: 'data',
      action: 'record.update',
      collection: '/pages',
      recordId: 'p1',
      recordTitle: '周报 v2',
      now: now - 30_000,
    })
    store.recordActivity({
      workspaceId: workspace.id,
      actorId: ada.id,
      category: 'data',
      action: 'record.update',
      collection: '/pages',
      recordId: 'p1',
      recordTitle: '周报 v3',
      now: now - 10_000,
    })
    // 今天 1 次 MCP 工具调用
    store.recordActivity({
      workspaceId: workspace.id,
      actorId: ada.id,
      via: 'mcp',
      category: 'automation',
      action: 'mcp.call',
      detail: '调用 MCP 工具 db_create',
      now,
    })

    // Bob 作为普通空间成员可以透明查看 Ada 的活动统计与热力图
    const summary = await store.memberActivityAsync(bob.id, ada.id, { days: 14, now })
    assert.equal(summary.member.status, 'online')
    assert.equal(summary.stats.totalEvents, 5)
    assert.equal(summary.stats.activeDays, 2)
    assert.equal(summary.stats.currentStreak, 2)
    assert.equal(summary.stats.byCategory.data, 4)
    assert.equal(summary.stats.byCategory.automation, 1)
    assert.equal(summary.stats.byVia.mcp, 1)
    assert.equal(summary.heatmap.length, 14)
    assert.equal(summary.heatmap[summary.heatmap.length - 1]?.count, 4)
    assert.equal(summary.heatmap[summary.heatmap.length - 2]?.count, 1)
    // 连续编辑已合并，recent 共 3 条（MCP + 合并后的编辑 + 昨天的创建）
    assert.equal(summary.recent.length, 3)
    assert.equal(summary.recent[1]?.count, 3)
    assert.equal(summary.recent[1]?.recordTitle, '周报 v3')

    // 成员列表带上 status 和 lastActiveAt
    const collection = workspaceMembersCollection(store)
    const listed = await runWithAccount(bob.id, () => collection.list())
    const adaRow = listed.find((row) => row.id === ada.id)
    assert.equal(adaRow?.status, 'online')
    assert.ok(Number(adaRow?.lastActiveAt) >= now - 1000)
  } finally {
    await driver.close()
  }
})

test('GET /api/account/member-activity resolves grant record titles via $ids filter including untitled and trashed records', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-member-grants-'))
  dirs.push(dir)
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  const routes = new Map<string, (route: Record<string, unknown>) => Promise<void>>()
  const listCalls: Array<{ path: string; filter?: Record<string, unknown>; page?: Record<string, unknown> }> = []

  const ctx = new Context()
  ctx.provide('http')
  ctx.set('http', {
    route(method: string, path: string, handler: (route: Record<string, unknown>) => Promise<void>) {
      routes.set(`${method} ${path}`, handler)
    },
    broadcast() {},
    disconnectRevokedSessions() {},
  })
  ctx.provide('database')
  ctx.set('database', {
    register() { return () => {} },
    collection(path: string) {
      return path === '/pages' ? { label: '页面', schema: { labelField: 'title' } } : undefined
    },
    async list(path: string, filter?: Record<string, unknown>, page?: Record<string, unknown>) {
      listCalls.push({ path, filter, page })
      const ids = Array.isArray(filter?.$ids) ? (filter.$ids as string[]) : []
      if (filter?.deleted) {
        return {
          items: ids.includes('pg_trash') ? [{ id: 'pg_trash', title: '已归档方案' }] : [],
        }
      }
      const rows: Array<Record<string, unknown>> = []
      if (ids.includes('pg_named')) rows.push({ id: 'pg_named', title: '常用业务系统集成' })
      if (ids.includes('pg_empty')) rows.push({ id: 'pg_empty', title: '' })
      return { items: rows }
    },
  })
  await ctx.plugin({ apply: applyAccount }, { sqlDriver: driver })
  try {
    const account = ctx.get('account') as AccountService
    const ada = await account.store.registerAsync('Ada', Date.now(), 'secret1', 'ada-grants@example.com')
    const workspace = await account.store.createWorkspaceAsync(ada.id, 'Main')
    await account.store.setActiveAsync(ada.id, workspace.id)
    const now = Date.now()
    for (const [idx, recId] of (['pg_named', 'pg_empty', 'pg_trash'] as const).entries()) {
      await account.store.attachAsync(workspace.id, '/pages', recId, now - idx)
    }
    const session = await account.store.loginAsync('ada-grants@example.com', 'secret1')

    const handler = routes.get('GET /api/account/member-activity')
    assert.ok(handler)
    let status = 0
    let body: Record<string, unknown> = {}
    await handler({
      req: { headers: { authorization: `Bearer ${session.token}` }, method: 'GET' },
      res: { setHeader() {} },
      query: new URLSearchParams({ memberId: ada.id }),
      send(code: number, payload: Record<string, unknown>) {
        status = code
        body = payload
      },
    })

    assert.equal(status, 200)
    assert.equal(listCalls.length, 2)
    assert.deepEqual(listCalls[0]?.filter, { $ids: ['pg_named', 'pg_empty', 'pg_trash'] })
    assert.deepEqual(listCalls[1]?.filter, { $ids: ['pg_trash'], deleted: true })
    const records = (body.grants as { records: Array<{ recordId: string; title: string; collectionLabel: string }> }).records
    const byId = new Map(records.map((item) => [item.recordId, item]))
    assert.equal(byId.get('pg_named')?.title, '常用业务系统集成')
    assert.equal(byId.get('pg_named')?.collectionLabel, '页面')
    assert.equal(byId.get('pg_empty')?.title, '未命名页面')
    assert.equal(byId.get('pg_trash')?.title, '已归档方案')
  } finally {
    await ctx.fiber.dispose()
    await driver.close()
  }
})

test('PATCH /api/account/workspaces/:id renames a cloud workspace directly in online runtime without requiring cloud_connections', async () => {
  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const dir = mkdtempSync(join(tmpdir(), 'biu-online-rename-'))
  dirs.push(dir)
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  const routes = new Map<string, (route: Record<string, unknown>) => Promise<void>>()
  const ctx = new Context()
  ctx.provide('http')
  ctx.set('http', {
    route(method: string, path: string, handler: (route: Record<string, unknown>) => Promise<void>) {
      routes.set(`${method} ${path}`, handler)
    },
    broadcast() {},
    disconnectRevokedSessions() {},
  })
  await ctx.plugin({ apply: applyAccount }, { sqlDriver: driver })
  try {
    const account = ctx.get('account') as AccountService
    const ada = await account.store.registerAsync('Ada', Date.now(), 'secret1', 'ada-online@example.com')
    const workspace = await account.store.createWorkspaceAsync(ada.id, '云端空间')
    await account.store.setActiveAsync(ada.id, workspace.id)
    const session = await account.store.loginAsync('ada-online@example.com', 'secret1')

    const handler = routes.get('PATCH /api/account/workspaces/:id')
    assert.ok(handler)
    let status = 0
    let body: Record<string, unknown> = {}
    await handler({
      req: { headers: { authorization: `Bearer ${session.token}` }, method: 'PATCH' },
      res: { setHeader() {} },
      params: { id: workspace.id },
      async json() {
        return { name: '云213端空间' }
      },
      send(code: number, payload: Record<string, unknown>) {
        status = code
        body = payload
      },
    })

    assert.equal(status, 200)
    assert.equal(body.id, workspace.id)
    assert.equal(body.name, '云213端空间')
  } finally {
    await ctx.fiber.dispose()
    await driver.close()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('workspace members delete action is only available to workspace managers who strictly outrank the target member', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-member-remove-action-'))
  dirs.push(dir)
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    const store = new CollabStore(driver)
    const owner = await store.registerAsync('Owner', Date.now(), 'secret1', 'owner@example.com')
    const admin1 = await store.registerAsync('Admin1', Date.now(), 'secret1', 'admin1@example.com')
    const admin2 = await store.registerAsync('Admin2', Date.now(), 'secret1', 'admin2@example.com')
    const editor = await store.registerAsync('Editor', Date.now(), 'secret1', 'editor@example.com')
    const viewer = await store.registerAsync('Viewer', Date.now(), 'secret1', 'viewer@example.com')
    const workspace = await store.createWorkspaceAsync(owner.id, 'RBAC Team')
    for (const user of [admin1, admin2, editor, viewer]) {
      await store.addMemberByEmailAsync(owner.id, workspace.id, user.email)
      await store.setActiveAsync(user.id, workspace.id)
    }
    await store.setActiveAsync(owner.id, workspace.id)
    await store.updateMemberRoleAsync(owner.id, workspace.id, admin1.id, 'admin')
    await store.updateMemberRoleAsync(owner.id, workspace.id, admin2.id, 'admin')
    await store.updateMemberRoleAsync(owner.id, workspace.id, viewer.id, 'viewer')

    const collection = workspaceMembersCollection(store)
    const delAction = collection.actions?.find((a) => a.id === 'delete')
    assert.ok(delAction)
    assert.equal(delAction.label, '移除')
    assert.equal(delAction.tone, 'danger')
    assert.deepEqual(delAction.when, { canRemove: true })

    const canRemoveMap = async (actorId: string) => {
      const listed = await runWithAccount(actorId, () => collection.list())
      return Object.fromEntries(listed.map((row) => [row.email, row.canRemove]))
    }

    // Owner can remove admin/editor/viewer, never self
    assert.deepEqual(await canRemoveMap(owner.id), {
      'owner@example.com': false,
      'admin1@example.com': true,
      'admin2@example.com': true,
      'editor@example.com': true,
      'viewer@example.com': true,
    })
    // Admin can remove editor/viewer, never owner, another admin, or self
    assert.deepEqual(await canRemoveMap(admin1.id), {
      'owner@example.com': false,
      'admin1@example.com': false,
      'admin2@example.com': false,
      'editor@example.com': true,
      'viewer@example.com': true,
    })
    // Editor and viewer cannot remove anyone
    for (const nonManager of [editor.id, viewer.id]) {
      const flags = await canRemoveMap(nonManager)
      assert.equal(Object.values(flags).every((v) => v === false), true)
    }
  } finally {
    await driver.close()
  }
})
