import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { afterEach, test } from 'vitest'
import { Context, Service } from 'cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeAllSharedBiuConnections, openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { openWorkspaceBiuForBase } from '@biu/host-drivers-local/sqlite-shards'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import { workspaceMembersCollection } from '@biu/host-account/workspace-members-collection'
import { REQUIRED_RECORD_FIELDS, type CollectionSpec, type DbRecord } from '@biu/type-file-system'
import { DatabaseService } from './index.ts'
import { SavedViewsStore, viewRecordId, viewsCollection } from './saved-views.ts'
import { registerDatabaseHttpRoutes } from './http-routes.ts'

const dirs: string[] = []
afterEach(() => {
  closeAllSharedBiuConnections()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type RouteHandler = (route: {
  params: Record<string, string>
  query: URLSearchParams
  req: { headers: Record<string, string> }
  res: { writeHead: () => void; end: () => void }
  json: () => Promise<unknown>
  bytes: () => Promise<Uint8Array>
  send: (status: number, body: unknown) => void
}) => unknown | Promise<unknown>

function createMockHttp() {
  const routes: Array<{ method: string; pattern: string; handler: RouteHandler }> = []
  return {
    route(method: string, pattern: string, handler: RouteHandler) {
      routes.push({ method: method.toUpperCase(), pattern, handler })
    },
    broadcast() {},
    async call(method: string, urlPath: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
      const [pathname, rawQuery = ''] = urlPath.split('?')
      const segments = pathname!.split('/').filter(Boolean)
      for (const entry of routes) {
        if (entry.method !== method.toUpperCase()) continue
        const pSegs = entry.pattern.split('/').filter(Boolean)
        if (pSegs.length !== segments.length) continue
        const params: Record<string, string> = {}
        let ok = true
        for (let i = 0; i < pSegs.length; i += 1) {
          if (pSegs[i]!.startsWith(':')) {
            params[pSegs[i]!.slice(1)] = decodeURIComponent(segments[i]!)
          } else if (pSegs[i] !== segments[i]) {
            ok = false
            break
          }
        }
        if (!ok) continue
        let status = 200
        let sent: unknown = null
        await entry.handler({
          params,
          query: new URLSearchParams(rawQuery),
          req: { headers: {} },
          res: { writeHead() {}, end() {} },
          json: async () => body,
          bytes: async () => new Uint8Array(),
          send: (s, b) => {
            status = s
            sent = b
          },
        })
        return { status, body: (sent ?? {}) as Record<string, unknown> }
      }
      throw new Error(`unmatched route: ${method} ${urlPath}`)
    },
  }
}

async function setupHttpEnv(dataLocation: 'cloud' | 'device' = 'cloud') {
  const dir = mkdtempSync(join(tmpdir(), 'biu-batch-mv-'))
  dirs.push(dir)
  const dbPath = join(dir, 'biu.sqlite')
  const sqlite = openAndMigrateBiu(dbPath)
  const driver = new SqliteAsyncDriver({ path: dbPath })
  const collab = new CollabStore(driver)
  const http = createMockHttp()
  const ctx = new Context()
  ;(ctx as unknown as { http: typeof http }).http = http
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  const savedViews = new SavedViewsStore().setSqlDriver(driver)

  const docs = new Map<string, DbRecord>()
  const docsSpec: CollectionSpec = {
    id: 'docs',
    path: '/docs',
    label: '文档',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        status: { type: 'select', writable: true, enum: ['draft', 'done'] },
      },
    },
    records: { create: true, update: true, delete: true },
    list: () => [...docs.values()],
    get: (id) => docs.get(id) ?? null,
    create: (records) =>
      records.map((rec, i) => {
        const id = String(rec.id ?? `doc_${docs.size + i + 1}`)
        const saved: DbRecord = { id, title: String(rec.title ?? ''), status: String(rec.status ?? 'draft') }
        docs.set(id, saved)
        return saved
      }),
    update: (id, patch) => {
      const next = { ...docs.get(id)!, ...patch, id }
      docs.set(id, next)
      return next
    },
    remove: (q) => {
      for (const id of q.ids ?? []) docs.delete(id)
      return q.ids ?? []
    },
  }
  db.register(docsSpec)
  db.register(workspaceMembersCollection(collab))
  db.register(viewsCollection(savedViews, () => db.collectionsList().map((item) => db.publishCollection(item)), () => ''))

  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => dataLocation
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)

  const ada = await collab.registerAsync('Ada', Date.now(), 'secret1', 'ada@example.com')
  const bob = await collab.registerAsync('Bob', Date.now(), 'secret1', 'bob@example.com')
  const cara = await collab.registerAsync('Cara', Date.now(), 'secret1', 'cara@example.com')
  const ws = await collab.createWorkspaceAsync(ada.id, 'Acme')
  await collab.addMemberByEmailAsync(ada.id, ws.id, bob.email)
  await collab.addMemberByEmailAsync(ada.id, ws.id, cara.email)
  await collab.updateMemberRoleAsync(ada.id, ws.id, cara.id, 'viewer')
  await collab.setActiveAsync(ada.id, ws.id)
  await collab.setActiveAsync(bob.id, ws.id)
  await collab.setActiveAsync(cara.id, ws.id)

  savedViews.setWorkspaceResolver(() => ws.id)
  type ViewFrame = {
    workspaceId: string
    accountId: string
    isWorkspaceAdmin: boolean
    isInternalMember: boolean
    shareScopes: Map<string, 'personal' | 'workspace' | 'shared'>
    externalSharedIds: Set<string>
    memberViewGrantCounts: Map<string, number>
    decisions: Map<string, { allowed: boolean; effectiveRole?: 'owner' | 'manager' | 'editor' | 'commenter' | 'viewer' }>
    pendingEffects: Array<Promise<unknown>>
  }
  const viewAls = new AsyncLocalStorage<ViewFrame>()
  const authorizeView = (
    wsId: string,
    col: string,
    view: { id: string },
    accId: string,
    action: 'resource:read' | 'resource:update' | 'resource:manage-permissions' | 'resource:delete',
  ) => {
    const recId = viewRecordId(col, view.id)
    const frame = viewAls.getStore()
    if (frame && frame.workspaceId === wsId && frame.accountId === accId) {
      const hit = frame.decisions.get(`${action}\0${recId}`)
      if (hit) return hit
    }
    return { allowed: false as const }
  }
  savedViews.setPolicyGuard({
    withWarmedPolicy: async (workspaceId, accountId, viewIds, fn) => {
      const [role, member, shareScopes, externalSharedIds, memberViewGrantCounts] = await Promise.all([
        accountId ? collab.memberRoleAsync(accountId, workspaceId) : Promise.resolve(null),
        accountId ? collab.memberByIdAsync(workspaceId, accountId) : Promise.resolve(null),
        collab.collectionOwnershipAsync(workspaceId, '/views'),
        collab.collectionExternalSharedIdsAsync(workspaceId, '/views'),
        collab.memberViewGrantCountsAsync(workspaceId),
      ])
      const decisions = new Map<
        string,
        { allowed: boolean; effectiveRole?: 'owner' | 'manager' | 'editor' | 'commenter' | 'viewer' }
      >()
      if (accountId && viewIds.length > 0) {
        const uniqueIds = [...new Set(viewIds)]
        const actor = { type: 'account' as const, accountId, workspaceId }
        const actions = [
          'resource:read',
          'resource:update',
          'resource:manage-permissions',
          'resource:delete',
        ] as const
        await Promise.all(
          uniqueIds.flatMap((recId) =>
            actions.map(async (act) => {
              const dec = await collab.authorization.authorizeAsync(actor, act, {
                type: 'record',
                workspaceId,
                collection: '/views',
                recordId: recId,
              })
              decisions.set(`${act}\0${recId}`, dec.allowed ? { allowed: true, effectiveRole: dec.effectiveRole } : { allowed: false })
            }),
          ),
        )
      }
      const frame: ViewFrame = {
        workspaceId,
        accountId,
        isWorkspaceAdmin: !accountId || role === 'owner' || role === 'admin',
        isInternalMember: !accountId || member?.member_kind === 'member',
        shareScopes,
        externalSharedIds,
        memberViewGrantCounts,
        decisions,
        pendingEffects: [],
      }
      const result = await viewAls.run(frame, fn)
      if (frame.pendingEffects.length > 0) await Promise.all(frame.pendingEffects)
      return result
    },
    workspaceOwner: () => ada.id,
    isWorkspaceAdmin: (wsId, accId) => {
      const frame = viewAls.getStore()
      if (frame && frame.workspaceId === wsId && frame.accountId === accId) return frame.isWorkspaceAdmin
      return false
    },
    isInternalMember: (wsId, accId) => {
      const frame = viewAls.getStore()
      if (frame && frame.workspaceId === wsId && frame.accountId === accId) return frame.isInternalMember
      return true
    },
    memberViewGrantCount: (wsId, viewId) => {
      const frame = viewAls.getStore()
      if (frame && frame.workspaceId === wsId) return frame.memberViewGrantCounts.get(viewId) ?? 0
      return 0
    },
    onMemberViewChanged: () => collab.authorization.invalidateAll(),
    canSeeView: (wsId, col, view, accId) => authorizeView(wsId, col, view, accId, 'resource:read').allowed,
    canModifyView: (wsId, col, view, accId) => authorizeView(wsId, col, view, accId, 'resource:update').allowed,
    canManageView: (wsId, col, view, accId) => authorizeView(wsId, col, view, accId, 'resource:manage-permissions').allowed,
    canRemoveView: (wsId, col, view, accId) => authorizeView(wsId, col, view, accId, 'resource:delete').allowed,
    viewRoleFor: (wsId, col, view, accId) => {
      const d = authorizeView(wsId, col, view, accId, 'resource:read')
      return d.allowed ? (d.effectiveRole ?? null) : null
    },
    shareScopesFor: (wsId) => {
      const frame = viewAls.getStore()
      if (frame && frame.workspaceId === wsId) return frame.shareScopes
      return new Map()
    },
    externalSharedIdsFor: (wsId) => {
      const frame = viewAls.getStore()
      if (frame && frame.workspaceId === wsId) return frame.externalSharedIds
      return new Set()
    },
    onCreated: (wsId, col, view, ownerId, initial) => {
      const recId = viewRecordId(col, view.id)
      const policy = {
        accessMode: initial?.accessMode ?? ('members' as const),
        memberDefaultRole: initial?.memberDefaultRole ?? (view.locked ? ('viewer' as const) : ('editor' as const)),
      }
      const frame = viewAls.getStore()
      if (frame && frame.workspaceId === wsId) {
        if (!frame.shareScopes.has(recId)) {
          frame.shareScopes.set(recId, policy.accessMode === 'members' ? 'workspace' : 'personal')
        }
        if (frame.accountId && !frame.decisions.has(`resource:read\0${recId}`)) {
          const isOwner = (ownerId || ada.id) === frame.accountId
          if (isOwner || frame.isWorkspaceAdmin) {
            const topRole = isOwner ? ('owner' as const) : ('manager' as const)
            frame.decisions.set(`resource:read\0${recId}`, { allowed: true, effectiveRole: topRole })
            frame.decisions.set(`resource:update\0${recId}`, { allowed: true, effectiveRole: topRole })
            frame.decisions.set(`resource:manage-permissions\0${recId}`, { allowed: true, effectiveRole: topRole })
            frame.decisions.set(`resource:delete\0${recId}`, { allowed: true, effectiveRole: topRole })
          } else if (policy.accessMode === 'members' && frame.isInternalMember) {
            const defRole = policy.memberDefaultRole === 'editor' ? ('editor' as const) : ('viewer' as const)
            frame.decisions.set(`resource:read\0${recId}`, { allowed: true, effectiveRole: defRole })
            frame.decisions.set(
              `resource:update\0${recId}`,
              defRole === 'editor' ? { allowed: true, effectiveRole: 'editor' } : { allowed: false },
            )
            frame.decisions.set(`resource:manage-permissions\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:delete\0${recId}`, { allowed: false })
          } else {
            frame.decisions.set(`resource:read\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:update\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:manage-permissions\0${recId}`, { allowed: false })
            frame.decisions.set(`resource:delete\0${recId}`, { allowed: false })
          }
        }
        frame.pendingEffects.push(collab.attachAsAsync(wsId, '/views', recId, ownerId || ada.id, policy))
        return
      }
      void collab.attachAsAsync(wsId, '/views', recId, ownerId || ada.id, policy)
    },
    onRemoved: (wsId, col, viewId) => {
      const recId = viewRecordId(col, viewId)
      const frame = viewAls.getStore()
      if (frame && frame.workspaceId === wsId) {
        frame.pendingEffects.push(collab.detachRecordAsync(wsId, '/views', recId))
        frame.pendingEffects.push(db.shares.revokeRecordAsync('/views', recId))
        return
      }
      void collab.detachRecordAsync(wsId, '/views', recId)
      void db.shares.revokeRecordAsync('/views', recId)
    },
  })
  collab.authorization.setMemberViewLockChecker((wsId, viewId) => savedViews.isLockedMemberView(wsId, viewId))
  collab.authorization.setMemberViewMatcherAsync(async (wsId, viewId, accId) => {
    const view = savedViews.getMemberView(wsId, viewId)
    if (!view || !view.locked) return false
    const m = await collab.memberByIdAsync(wsId, accId)
    if (!m) return false
    const roleFilter = view.filters?.role
    if (roleFilter && m.role !== roleFilter) return false
    const kindFilter = view.filters?.membershipKind
    if (kindFilter && m.member_kind !== kindFilter) return false
    return true
  })

  registerDatabaseHttpRoutes(ctx, db, {
    savedViews,
    shares: db.shares,
    tags: db.tags,
    assets: db.assets,
    activeDataLocation: () => dataLocation,
  })

  const asUser = <T>(accId: string, fn: () => Promise<T> | T) =>
    runWithRequestWorkspace(ws.id, () => runWithAccount(accId, fn))

  return { db, collab, savedViews, http, sqlite, dbPath, ws, ada, bob, cara, asUser }
}

test('member views API supports locked dynamic groups, unlocked snapshot resolve, and freeze/revoke release', async () => {
  const { db, collab, savedViews, http, ws, ada, bob, cara, asUser } = await setupHttpEnv()

  // Seed default workspace member views (member/external/guest) first
  await savedViews.runWithWarmedPolicyAsync(ada.id, async () => {
    savedViews.ensureSeedViews('/workspace-members', { path: '/workspace-members', label: '空间成员' })
    await savedViews.flushAsync()
  })

  // Admin creates a locked member view (role=member -> matches Bob) and Bob creates a personal shortcut view
  await savedViews.runWithWarmedPolicyAsync(ada.id, async () => {
    savedViews.applyPatch(
      '/workspace-members',
      { upsert: [{ id: 'mv-editors', name: '编辑成员', locked: true, accessMode: 'members', filters: { role: 'member' } }] },
      ada.id,
    )
    await savedViews.flushAsync()
  })
  await savedViews.runWithWarmedPolicyAsync(bob.id, async () => {
    savedViews.applyPatch(
      '/workspace-members',
      { upsert: [{ id: 'mv-bob-shortcut', name: 'Bob快捷名单', locked: false, accessMode: 'private', filters: { role: 'viewer' } }] },
      bob.id,
    )
    await savedViews.flushAsync()
  })

  // Ada sees locked view, NOT Bob's personal view
  const adaViewsRes = await asUser(ada.id, () => http.call('GET', '/api/db/member-views'))
  assert.equal(adaViewsRes.status, 200)
  const adaViews = adaViewsRes.body.views as Array<{ id: string; isLocked: boolean; memberCount: number; grantCount: number }>
  assert.equal(adaViews.some((v) => v.id === 'mv-editors' && v.isLocked && v.memberCount === 1), true)
  assert.equal(adaViews.some((v) => v.id === 'mv-bob-shortcut'), false)

  // Bob sees both locked view and his own personal shortcut view, and can resolve shortcut members
  const bobResolve = await asUser(bob.id, () => http.call('GET', '/api/db/member-views/mv-bob-shortcut/resolve'))
  assert.equal(bobResolve.status, 200)
  assert.deepEqual((bobResolve.body.members as Array<{ id: string }>).map((m) => m.id), [cara.id])
  // Ada cannot resolve Bob's personal view
  const adaResolveBob = await asUser(ada.id, () => http.call('GET', '/api/db/member-views/mv-bob-shortcut/resolve'))
  assert.equal(adaResolveBob.status, 404)

  // Ada creates a private doc and grants mv-editors dynamically
  await asUser(ada.id, () => db.create('/docs', [{ id: 'd1', title: '内部方案' }], { scope: 'personal' }))
  await asUser(ada.id, () => collab.grantMemberViewAsync(ada.id, '/docs', 'd1', 'mv-editors', 'editor'))

  // Bob can read d1 via mv-editors; silent unlock is blocked by MEMBER_VIEW_REFERENCED
  assert.equal((await asUser(bob.id, () => db.list('/docs'))).items.length, 1)
  await assert.rejects(
    () =>
      savedViews.runWithWarmedPolicyAsync(ada.id, async () => {
        savedViews.applyPatch(
          '/workspace-members',
          { upsert: [{ id: 'mv-editors', locked: false }] },
          ada.id,
        )
      }),
    /MEMBER_VIEW_REFERENCED/,
  )

  // Non-admin cannot call release
  const bobRelease = await asUser(bob.id, () =>
    http.call('POST', '/api/db/member-views/mv-editors/release', { action: 'unlock', mode: 'freeze' }),
  )
  assert.equal(bobRelease.status, 403)

  // Admin releases with mode='freeze' -> Bob's access is frozen to static account grant and view becomes unlocked
  const freezeRes = await asUser(ada.id, () =>
    http.call('POST', '/api/db/member-views/mv-editors/release', { action: 'unlock', mode: 'freeze' }),
  )
  assert.equal(freezeRes.status, 200)
  assert.equal(freezeRes.body.frozenRecords, 1)
  assert.equal(freezeRes.body.expandedGrants, 1)
  assert.equal(savedViews.isLockedMemberView(ws.id, 'mv-editors'), false)
  // Bob STILL reads d1 via the frozen static grant!
  assert.equal((await asUser(bob.id, () => db.list('/docs'))).items.length, 1)

  // Re-lock and test mode='revoke' + action='delete'
  await savedViews.runWithWarmedPolicyAsync(ada.id, async () => {
    savedViews.applyPatch(
      '/workspace-members',
      { upsert: [{ id: 'mv-editors', locked: true }] },
      ada.id,
    )
    await savedViews.flushAsync()
  })
  await asUser(ada.id, () => db.create('/docs', [{ id: 'd2', title: '机密方案' }], { scope: 'personal' }))
  await asUser(ada.id, () => collab.grantMemberViewAsync(ada.id, '/docs', 'd2', 'mv-editors', 'viewer'))
  assert.equal((await asUser(bob.id, () => db.list('/docs'))).items.some((r) => r.id === 'd2'), true)

  const revokeDel = await asUser(ada.id, () =>
    http.call('POST', '/api/db/member-views/mv-editors/release', { action: 'delete', mode: 'revoke' }),
  )
  assert.equal(revokeDel.status, 200)
  assert.equal(revokeDel.body.revokedRecords, 1)
  assert.equal(savedViews.getMemberView(ws.id, 'mv-editors'), null)
  // Bob loses access to d2 immediately after revoke
  assert.equal((await asUser(bob.id, () => db.list('/docs'))).items.some((r) => r.id === 'd2'), false)
})

test('batch permissions API previews manageable counts, skips unmanageable records, and applies in single transaction', async () => {
  const { db, http, ada, bob, cara, asUser } = await setupHttpEnv()

  // Ada creates 2 docs (done & draft), Bob creates 2 docs (done & draft)
  await asUser(ada.id, () =>
    db.create(
      '/docs',
      [
        { id: 'a-done', title: 'Ada Done', status: 'done' },
        { id: 'a-draft', title: 'Ada Draft', status: 'draft' },
      ],
      { scope: 'workspace' },
    ),
  )
  await asUser(bob.id, () =>
    db.create(
      '/docs',
      [
        { id: 'b-done', title: 'Bob Done', status: 'done' },
        { id: 'b-draft', title: 'Bob Draft', status: 'draft' },
      ],
      { scope: 'personal' },
    ),
  )

  // Bob previews batch over filter { status: 'done' } -> sees a-done (workspace viewer/editor, not manageable) + b-done (owner, manageable)
  const preview = await asUser(bob.id, () =>
    http.call('POST', '/api/db/batch-permissions/preview', {
      collection: '/docs',
      filter: { status: 'done' },
    }),
  )
  assert.equal(preview.status, 200)
  assert.equal(preview.body.totalCount, 2)
  assert.equal(preview.body.manageableCount, 1)
  assert.equal(preview.body.skippedCount, 1)

  // Bob applies batch grant to Cara over filter { status: 'done' } -> updates ONLY b-done, skips a-done
  const applyGrant = await asUser(bob.id, () =>
    http.call('POST', '/api/db/batch-permissions/apply', {
      collection: '/docs',
      filter: { status: 'done' },
      mode: 'grant',
      role: 'viewer',
      subjects: [{ type: 'account', id: cara.id }],
    }),
  )
  assert.equal(applyGrant.status, 200)
  assert.equal(applyGrant.body.updatedCount, 1)
  assert.equal(applyGrant.body.skippedCount, 1)
  assert.deepEqual(applyGrant.body.updatedIds, ['b-done'])
  assert.equal((await asUser(cara.id, () => db.list('/docs'))).items.some((r) => r.id === 'b-done'), true)

  // Bob switches b-done & b-draft to members via recordIds mode (does NOT wipe Cara's explicit grant!)
  const applyMode = await asUser(bob.id, () =>
    http.call('POST', '/api/db/batch-permissions/apply', {
      collection: '/docs',
      recordIds: ['b-done', 'b-draft'],
      mode: 'access_mode',
      accessMode: 'members',
      memberDefaultRole: 'viewer',
    }),
  )
  assert.equal(applyMode.status, 200)
  assert.equal(applyMode.body.updatedCount, 2)
  assert.equal((await asUser(ada.id, () => db.list('/docs'))).items.some((r) => r.id === 'b-draft'), true)

  // Bob switches back to private -> Cara STILL retains her explicit grant on b-done, loses access to b-draft!
  await asUser(bob.id, () =>
    http.call('POST', '/api/db/batch-permissions/apply', {
      collection: '/docs',
      recordIds: ['b-done', 'b-draft'],
      mode: 'access_mode',
      accessMode: 'private',
    }),
  )
  const caraAfter = await asUser(cara.id, () => db.list('/docs'))
  assert.equal(caraAfter.items.some((r) => r.id === 'b-done'), true)
  assert.equal(caraAfter.items.some((r) => r.id === 'b-draft'), false)

  // Bob revokes Cara's grant on b-done -> Cara loses access to b-done
  const applyRevoke = await asUser(bob.id, () =>
    http.call('POST', '/api/db/batch-permissions/apply', {
      collection: '/docs',
      recordIds: ['b-done'],
      mode: 'revoke',
      subjects: [{ type: 'account', id: cara.id }],
    }),
  )
  assert.equal(applyRevoke.status, 200)
  assert.equal(applyRevoke.body.updatedCount, 1)
  assert.equal((await asUser(cara.id, () => db.list('/docs'))).items.some((r) => r.id === 'b-done'), false)
})

test('unified /views record ACL, lazy seed views, field-level patch with revision, locked freeze, and zero-leak public view share', async () => {
  const { db, collab, http, ada, bob, asUser } = await setupHttpEnv()

  // 1. GET /api/db/saved-views lazily seeds default workspace view ('all') for /docs
  const firstGet = await asUser(ada.id, () => http.call('GET', '/api/db/saved-views?path=/docs'))
  assert.equal(firstGet.status, 200)
  const seeded = firstGet.body.views as Array<{ id: string; name: string; locked: boolean; revision: number; shareScope?: string }>
  assert.equal(seeded.length, 1)
  assert.equal(seeded[0]?.id, 'all')
  assert.equal(seeded[0]?.locked, false)
  assert.equal(seeded[0]?.revision, 1)
  assert.equal(seeded[0]?.shareScope, 'workspace')

  // 2. Field-level patch updates columns without clobbering name/filters and increments server revision
  const patch1 = await asUser(bob.id, () =>
    http.call('POST', '/api/db/saved-views', {
      path: '/docs',
      upsert: [{ id: 'all', columns: ['title', 'status'] }],
    }),
  )
  assert.equal(patch1.status, 200)
  const afterPatch1 = (patch1.body.views as Array<{ id: string; name: string; columns: string[]; revision: number }>)[0]!
  assert.equal(afterPatch1.name, seeded[0]!.name)
  assert.deepEqual(afterPatch1.columns, ['title', 'status'])
  assert.equal(afterPatch1.revision, 2)

  // 3. Locking view freezes config edits (even for owner) until unlocked
  const lockRes = await asUser(ada.id, () =>
    http.call('POST', '/api/db/saved-views', { path: '/docs', upsert: [{ id: 'all', locked: true }] }),
  )
  assert.equal(lockRes.status, 200)
  const blockedEdit = await asUser(ada.id, () =>
    http.call('POST', '/api/db/saved-views', { path: '/docs', upsert: [{ id: 'all', query: 'should-fail' }] }),
  )
  assert.equal(blockedEdit.status, 403)
  assert.match(String(blockedEdit.body.error), /VIEW_LOCKED/)

  // 4. Ada creates a view WITHOUT explicit accessMode -> defaults to personal (private), invisible to Bob until shared
  const createPriv = await asUser(ada.id, () =>
    http.call('POST', '/api/db/saved-views', {
      path: '/docs',
      upsert: [{ id: 'v_done', name: '已完成视图', filters: { status: 'done' } }],
    }),
  )
  assert.equal(createPriv.status, 200)
  const adaCreated = (createPriv.body.views as Array<{ id: string; shareScope?: string }>).find((v) => v.id === 'v_done')
  assert.equal(adaCreated?.shareScope, 'personal')
  const bobBeforeShare = await asUser(bob.id, () => http.call('GET', '/api/db/saved-views?path=/docs'))
  assert.equal((bobBeforeShare.body.views as Array<{ id: string }>).some((v) => v.id === 'v_done'), false)

  // 4b. Locked view cannot be deleted directly until unlocked, and even after unlocking nobody can delete or privatize the ONLY remaining workspace view ('all')
  const delLocked = await asUser(ada.id, () =>
    http.call('POST', '/api/db/saved-views', { path: '/docs', remove: ['all'] }),
  )
  assert.equal(delLocked.status, 403)
  assert.match(String(delLocked.body.error), /VIEW_LOCKED/)
  const unlockRes = await asUser(ada.id, () =>
    http.call('POST', '/api/db/saved-views', { path: '/docs', upsert: [{ id: 'all', locked: false }] }),
  )
  assert.equal(unlockRes.status, 200)
  const delLastWs = await asUser(ada.id, () =>
    http.call('POST', '/api/db/saved-views', { path: '/docs', remove: ['all'] }),
  )
  assert.equal(delLastWs.status, 400)
  assert.match(String(delLastWs.body.error), /至少保留一个空间视图/)
  await assert.rejects(
    async () => {
      await asUser(ada.id, () => collab.setRecordAccessModeAsync(ada.id, '/views', 'docs::all', 'private'))
    },
    /至少保留一个空间视图/,
  )

  await asUser(ada.id, () => collab.shareWithEmailAsync(ada.id, '/views', 'docs::v_done', bob.email, 'viewer', 'internal'))
  const bobAfterShare = await asUser(bob.id, () => http.call('GET', '/api/db/saved-views?path=/docs'))
  const sharedViewForBob = (bobAfterShare.body.views as Array<{ id: string; shareScope?: string; viewRole?: string }>).find(
    (v) => v.id === 'v_done',
  )
  assert.ok(sharedViewForBob)
  assert.equal(sharedViewForBob.shareScope, 'shared')
  assert.equal(sharedViewForBob.viewRole, 'viewer')

  // 5. Zero-leak public view share: 2 docs match status=done, but ONLY 1 doc has a public share
  await asUser(ada.id, () =>
    db.create(
      '/docs',
      [
        { id: 'pub_done', title: '公开已完成', status: 'done' },
        { id: 'priv_done', title: '私密已完成', status: 'done' },
      ],
      { scope: 'personal' },
    ),
  )
  await asUser(ada.id, () => http.call('POST', '/api/db/shares', { kind: 'record', collection: '/docs', recordId: 'pub_done' }))
  const viewShareRes = await asUser(ada.id, () =>
    http.call('POST', '/api/db/shares', { kind: 'record', collection: '/views', recordId: 'docs::v_done' }),
  )
  assert.equal(viewShareRes.status, 200)
  const token = String((viewShareRes.body.share as { token: string }).token)

  // GET /api/db/shares returns real-time zero-leak stats: 2 matched, 1 public
  const statsRes = await asUser(ada.id, () =>
    http.call('GET', '/api/db/shares?kind=record&collection=%2Fviews&recordId=docs%3A%3Av_done'),
  )
  assert.equal(statsRes.status, 200)
  assert.deepEqual(statsRes.body.viewPublicStats, { matchedCount: 2, publicCount: 1 })

  // Opening the public link returns ONLY pub_done (priv_done is NEVER leaked)
  const publicSnap = await http.call('GET', `/api/share/${encodeURIComponent(token)}`)
  assert.equal(publicSnap.status, 200)
  assert.equal(publicSnap.body.kind, 'view')
  const rows = publicSnap.body.records as Array<{ id: string }>
  assert.deepEqual(rows.map((r) => r.id), ['pub_done'])
})

test('local device workspace LAN view share exposes all rows matching the view without per-record public links', async () => {
  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '0'
  try {
    const { db, http, ada, ws } = await setupHttpEnv('device')
    const asUser = <T>(accountId: string, fn: () => T) =>
      runWithAccount(accountId, () => runWithRequestWorkspace(ws.id, fn))

    const createView = await asUser(ada.id, () =>
      http.call('POST', '/api/db/saved-views', {
        path: '/docs',
        upsert: [
          {
            id: 'v_local_done',
            name: '本机已完成',
            mode: 'table',
            filters: { status: 'done' },
            columns: ['title', 'status'],
          },
        ],
      }),
    )
    assert.equal(createView.status, 200)

    await asUser(ada.id, () =>
      db.create('/docs', [
        { id: 'd_done_1', title: '本机完成一', status: 'done' },
        { id: 'd_done_2', title: '本机完成二', status: 'done' },
        { id: 'd_draft', title: '本机草稿', status: 'draft' },
      ]),
    )

    // Enable LAN share on the view ONLY (no individual records are publicly shared)
    const viewShareRes = await asUser(ada.id, () =>
      http.call('POST', '/api/db/shares', { kind: 'record', collection: '/views', recordId: 'docs::v_local_done' }),
    )
    assert.equal(viewShareRes.status, 200)
    const token = String((viewShareRes.body.share as { token: string }).token)

    // GET /api/db/shares reports all matching rows as included in local LAN share
    const statsRes = await asUser(ada.id, () =>
      http.call('GET', '/api/db/shares?kind=record&collection=%2Fviews&recordId=docs%3A%3Av_local_done'),
    )
    assert.equal(statsRes.status, 200)
    assert.deepEqual(statsRes.body.viewPublicStats, { matchedCount: 2, publicCount: 2 })

    // Opening the LAN link returns ALL matching rows (excluding non-matching draft)
    const lanSnap = await http.call('GET', `/api/share/${encodeURIComponent(token)}`)
    assert.equal(lanSnap.status, 200)
    assert.equal(lanSnap.body.kind, 'view')
    const rows = lanSnap.body.records as Array<{ id: string }>
    assert.deepEqual(rows.map((r) => r.id).sort(), ['d_done_1', 'd_done_2'])

    // Clicking any matched row inside the LAN view can fetch its content
    const contentRes = await http.call('GET', `/api/share/${encodeURIComponent(token)}/content/d_done_2`)
    assert.equal(contentRes.status, 200)
    assert.equal(contentRes.body.id, 'd_done_2')

    // Non-matching rows remain hidden (404)
    const draftRes = await http.call('GET', `/api/share/${encodeURIComponent(token)}/content/d_draft`)
    assert.equal(draftRes.status, 404)
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
  }
})

test('dynamic chat group (channel) batch authorization grants live access to members and revokes immediately upon leaving', async () => {
  const { db, collab, http, sqlite, dbPath, ws, ada, bob, cara, asUser } = await setupHttpEnv()
  const wsId = ws.id
  const now = Date.now()

  // Seed a private group channel (Ada + Bob) and a 1v1 DM channel (Ada + Bob)
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'channel',
      dm_key TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      topic TEXT NOT NULL DEFAULT '',
      access_mode TEXT NOT NULL DEFAULT 'private',
      created_by TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_members (
      channel_id TEXT NOT NULL,
      member_type TEXT NOT NULL,
      member_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      context_mode TEXT NOT NULL DEFAULT 'summary',
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      hidden_at INTEGER NOT NULL DEFAULT 0,
      added_by TEXT NOT NULL DEFAULT '',
      added_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, member_type, member_id)
    );
  `)
  sqlite
    .prepare(
      `INSERT INTO channels (id, workspace_id, kind, dm_key, name, topic, access_mode, created_by, created_at, updated_at)
       VALUES (?, ?, 'channel', '', '核心研发群', '', 'private', ?, ?, ?),
              (?, ?, 'dm', 'dm-key', 'Bob', '', 'private', ?, ?, ?)`,
    )
    .run('ch-dev', wsId, ada.id, now, now, 'dm-ada-bob', wsId, ada.id, now, now)
  sqlite
    .prepare(
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
       VALUES ('ch-dev', 'account', ?, 'owner', ?, ?),
              ('ch-dev', 'account', ?, 'member', ?, ?),
              ('dm-ada-bob', 'account', ?, 'owner', ?, ?),
              ('dm-ada-bob', 'account', ?, 'member', ?, ?)`,
    )
    .run(ada.id, ada.id, now, bob.id, ada.id, now, ada.id, ada.id, now, bob.id, ada.id, now)

  await asUser(ada.id, () =>
    db.create(
      '/docs',
      [
        { id: 'doc-ch-1', title: '研发架构文档', status: 'done' },
        { id: 'doc-ch-2', title: '发布清单', status: 'done' },
      ],
      { scope: 'personal' },
    ),
  )

  // 1. GET /api/db/member-views exposes visible group channels (excluding DM)
  const listed = await asUser(ada.id, () => http.call('GET', '/api/db/member-views'))
  assert.equal(listed.status, 200)
  const channels = (listed.body.channels ?? []) as Array<{ id: string; name: string; memberCount: number }>
  assert.equal(channels.length, 1)
  assert.equal(channels[0]?.id, 'ch-dev')
  assert.equal(channels[0]?.name, '核心研发群')
  assert.equal(channels[0]?.memberCount, 2)

  // 2. DM channel is rejected as dynamic grant subject
  const dmGrant = await asUser(ada.id, () =>
    http.call('POST', '/api/db/batch-permissions/apply', {
      collection: '/docs',
      recordIds: ['doc-ch-1'],
      mode: 'grant',
      role: 'viewer',
      subjects: [{ type: 'channel', id: 'dm-ada-bob' }],
    }),
  )
  assert.equal(dmGrant.status, 400)

  // 3. Batch-grant both docs to ch-dev dynamically -> Bob sees both, Cara sees neither
  const batchGrant = await asUser(ada.id, () =>
    http.call('POST', '/api/db/batch-permissions/apply', {
      collection: '/docs',
      recordIds: ['doc-ch-1', 'doc-ch-2'],
      mode: 'grant',
      role: 'editor',
      subjects: [{ type: 'channel', id: 'ch-dev' }],
    }),
  )
  assert.equal(batchGrant.status, 200)
  assert.equal(batchGrant.body.updatedCount, 2)

  const bobList1 = await asUser(bob.id, () => db.list('/docs'))
  assert.deepEqual(bobList1.items.map((r) => r.id).sort(), ['doc-ch-1', 'doc-ch-2'])
  const caraList1 = await asUser(cara.id, () => db.list('/docs'))
  assert.equal(caraList1.items.length, 0)

  // recordAccess surfaces the channel grant and roleChain explains dynamic channel source
  const bobAccess = await asUser(bob.id, () => collab.recordAccessAsync(bob.id, '/docs', 'doc-ch-1'))
  assert.equal(bobAccess.scope, 'shared')
  assert.equal(bobAccess.channels.length, 1)
  assert.equal(bobAccess.channels[0]?.name, '核心研发群')
  assert.equal(bobAccess.channels[0]?.role, 'editor')
  assert.equal(bobAccess.roleChain[0]?.source, 'channel-grant')
  assert.match(bobAccess.roleChain[0]?.detail ?? '', /聊天组/)

  // 4. Cara joins ch-dev -> immediately gains access; Bob leaves ch-dev -> immediately loses access!
  const chDb = openWorkspaceBiuForBase(dbPath, wsId)
  chDb
    .prepare(
      `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_by, added_at)
       VALUES ('ch-dev', 'account', ?, 'member', ?, ?)`,
    )
    .run(cara.id, ada.id, now + 10)
  chDb
    .prepare(`DELETE FROM channel_members WHERE channel_id = 'ch-dev' AND member_type = 'account' AND member_id = ?`)
    .run(bob.id)
  collab.authorization.invalidateAll()

  const bobListAfterLeave = await asUser(bob.id, () => db.list('/docs'))
  assert.equal(bobListAfterLeave.items.length, 0)
  const caraListAfterJoin = await asUser(cara.id, () => db.list('/docs'))
  assert.deepEqual(caraListAfterJoin.items.map((r) => r.id).sort(), ['doc-ch-1', 'doc-ch-2'])

  // 5. Batch revoke on doc-ch-1 removes channel grant from doc-ch-1 only; cleanupChannelGrants cleans remaining
  const batchRevoke = await asUser(ada.id, () =>
    http.call('POST', '/api/db/batch-permissions/apply', {
      collection: '/docs',
      recordIds: ['doc-ch-1'],
      mode: 'revoke',
      subjects: [{ type: 'channel', id: 'ch-dev' }],
    }),
  )
  assert.equal(batchRevoke.status, 200)
  assert.equal(batchRevoke.body.updatedCount, 1)
  const caraAfterRevokeOne = await asUser(cara.id, () => db.list('/docs'))
  assert.deepEqual(caraAfterRevokeOne.items.map((r) => r.id), ['doc-ch-2'])

  assert.equal(await collab.cleanupChannelGrantsAsync(wsId, 'ch-dev'), 1)
  const caraAfterCleanup = await asUser(cara.id, () => db.list('/docs'))
  assert.equal(caraAfterCleanup.items.length, 0)
})

test('collection records.share and records.batchPermissions flags control schema, caps, /api/db/shares, and /api/db/batch-permissions/*', async () => {
  const { db, http, ada, asUser } = await setupHttpEnv()

  const noShareRows: DbRecord[] = [{ id: 'ns-1', title: '无分享表记录' }]
  db.register({
    id: 'no-share-col',
    path: '/no-share',
    label: '无分享',
    schema: { columns: ['title'], fields: { title: { type: 'string', label: '标题', writable: true } } },
    records: { create: false, update: false, delete: false, share: false, batchPermissions: false },
    list: () => noShareRows,
    get: (id) => noShareRows.find((r) => r.id === id) ?? null,
  })

  const noBatchRows: DbRecord[] = []
  db.register({
    id: 'no-batch-col',
    path: '/no-batch',
    label: '禁批量授权',
    schema: { columns: ['title'], fields: { title: { type: 'string', label: '标题', writable: true } } },
    records: { create: true, update: true, delete: false, share: true, batchPermissions: false },
    list: () => noBatchRows,
    get: (id) => noBatchRows.find((r) => r.id === id) ?? null,
    create: (rows) => {
      const created = rows.map((r, i) => ({ ...r, id: String(r.id || `nb-${Date.now()}-${i}`) } as DbRecord))
      noBatchRows.push(...created)
      return created
    },
    update: (id, patch) => {
      const target = noBatchRows.find((r) => r.id === id)!
      Object.assign(target, patch)
      return target
    },
  })
  await asUser(ada.id, () => db.create('/no-batch', [{ id: 'nb-1', title: '禁批量授权表记录' }], { scope: 'personal' }))
  const nbId = 'nb-1'

  const rootStat = await asUser(ada.id, () => db.stat('/'))
  assert.equal(rootStat.kind, 'root')
  if (rootStat.kind === 'root') {
    const nsInfo = rootStat.collections.find((c) => c.path === '/no-share')
    assert.equal(nsInfo?.caps?.share, false)
    assert.equal(nsInfo?.caps?.batchPermissions, false)
    const nbInfo = rootStat.collections.find((c) => c.path === '/no-batch')
    assert.equal(nbInfo?.caps?.share, true)
    assert.equal(nbInfo?.caps?.batchPermissions, false)
  }

  const nsStat = await asUser(ada.id, () => db.stat('/no-share'))
  assert.equal(nsStat.kind, 'collection')
  if (nsStat.kind === 'collection') {
    assert.equal(nsStat.schema.fields.shareRole, undefined)
    assert.equal(nsStat.schema.records?.share, false)
    assert.equal(nsStat.schema.records?.batchPermissions, false)
  }

  // /no-share rejects record share, preview, and apply
  const nsShare = await asUser(ada.id, () =>
    http.call('POST', '/api/db/shares', { kind: 'record', collection: '/no-share', recordId: 'ns-1' }),
  )
  assert.equal(nsShare.status, 400)

  const nsPreview = await asUser(ada.id, () =>
    http.call('POST', '/api/db/batch-permissions/preview', { collection: '/no-share', recordIds: ['ns-1'] }),
  )
  assert.equal(nsPreview.status, 400)

  const nsApply = await asUser(ada.id, () =>
    http.call('POST', '/api/db/batch-permissions/apply', {
      collection: '/no-share',
      recordIds: ['ns-1'],
      mode: 'access_mode',
      accessMode: 'members',
    }),
  )
  assert.equal(nsApply.status, 400)

  // Even when records in /no-share are not shareable, sharing a /no-share VIEW is allowed
  const nsViews = await asUser(ada.id, () => http.call('GET', '/api/db/saved-views?path=%2Fno-share'))
  assert.equal(nsViews.status, 200)
  const nsViewShare = await asUser(ada.id, () =>
    http.call('POST', '/api/db/shares', { kind: 'record', collection: '/views', recordId: 'no-share::all' }),
  )
  assert.equal(nsViewShare.status, 200)

  // /no-batch allows share while rejecting batch preview/apply
  const nbShare = await asUser(ada.id, () =>
    http.call('POST', '/api/db/shares', { kind: 'record', collection: '/no-batch', recordId: nbId }),
  )
  assert.equal(nbShare.status, 200)

  const nbPreview = await asUser(ada.id, () =>
    http.call('POST', '/api/db/batch-permissions/preview', { collection: '/no-batch', recordIds: [nbId] }),
  )
  assert.equal(nbPreview.status, 400)

  const nbApply = await asUser(ada.id, () =>
    http.call('POST', '/api/db/batch-permissions/apply', {
      collection: '/no-batch',
      recordIds: [nbId],
      mode: 'access_mode',
      accessMode: 'members',
    }),
  )
  assert.equal(nbApply.status, 400)
})

test('saved-views API seeds and persists /_inspector-catalog views in SQLite across workspace members', async () => {
  const { http, ada, bob, asUser } = await setupHttpEnv()

  // 1. GET /api/db/saved-views?path=/_inspector-catalog lazily seeds the default 数据目录 view
  const firstGet = await asUser(ada.id, () => http.call('GET', '/api/db/saved-views?path=%2F_inspector-catalog'))
  assert.equal(firstGet.status, 200)
  const seeded = firstGet.body.views as Array<{ id: string; name: string; sortField?: string; groupBy?: string }>
  assert.equal(seeded.length, 1)
  assert.equal(seeded[0]?.id, 'all')
  assert.equal(seeded[0]?.name, '数据目录')
  assert.equal(seeded[0]?.sortField, 'order')

  // 2. POST /api/db/saved-views persists edits (groupBy / sort / new view) to the database
  const patched = await asUser(ada.id, () =>
    http.call('POST', '/api/db/saved-views', {
      path: '/_inspector-catalog',
      upsert: [
        { id: 'all', groupBy: 'group', sortField: 'title', sortDir: 'desc' },
        { id: 'v_custom_cat', name: '公共目录', mode: 'table', columns: ['title', 'group'], accessMode: 'members', memberDefaultRole: 'editor' },
      ],
    }),
  )
  assert.equal(patched.status, 200)

  // 3. Another workspace member (or another device) reads the exact persisted views from SQLite
  const bobGet = await asUser(bob.id, () => http.call('GET', '/api/db/saved-views?path=%2F_inspector-catalog'))
  assert.equal(bobGet.status, 200)
  const bobViews = bobGet.body.views as Array<{ id: string; name: string; groupBy?: string; sortField?: string; sortDir?: string }>
  assert.equal(bobViews.length, 2)
  const allView = bobViews.find((v) => v.id === 'all')
  assert.equal(allView?.groupBy, 'group')
  assert.equal(allView?.sortField, 'title')
  assert.equal(allView?.sortDir, 'desc')
  assert.ok(bobViews.some((v) => v.id === 'v_custom_cat' && v.name === '公共目录'))

  // 4. Sharing the /_inspector-catalog view itself succeeds (GET/POST /api/db/shares and public snapshot)
  const sharePost = await asUser(ada.id, () =>
    http.call('POST', '/api/db/shares', { kind: 'record', collection: '/views', recordId: '_inspector-catalog::all' }),
  )
  assert.equal(sharePost.status, 200)
  const shareToken = String((sharePost.body.share as { token?: string } | null)?.token ?? '')
  assert.ok(shareToken)

  const shareGet = await asUser(ada.id, () =>
    http.call('GET', '/api/db/shares?kind=record&collection=%2Fviews&recordId=_inspector-catalog%3A%3Aall'),
  )
  assert.equal(shareGet.status, 200)
  assert.ok(shareGet.body.share)

  const snapGet = await http.call('GET', `/api/share/${encodeURIComponent(shareToken)}`)
  assert.equal(snapGet.status, 200)
  assert.equal(snapGet.body.kind, 'view')
})
