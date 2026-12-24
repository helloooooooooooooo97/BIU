import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { DATABASE_CHANNEL } from '@biu/type-file-system'
import { AUTOMATIONS_COLLECTION_PATH, isSystemCollection } from '../../paths.ts'
import type { FileSystemAssets } from '../assets-store.ts'
import type { DatabaseHttpRouteContext } from '../http-routes-shared.ts'
import { DatabaseService } from '../index.ts'
import { SavedViewsStore } from '../saved-views.ts'
import { canActOnAutomationRecord } from './auth.ts'
import { automationsCollection } from './collection.ts'
import { registerDatabaseAutomationRoutes } from './http-routes.ts'

type RouteHandler = (route: {
  params: Record<string, string>
  query: URLSearchParams
  json: () => Promise<unknown>
  send: (status: number, body: unknown) => void
}) => Promise<void> | void

function matchRoutePath(pattern: string, pathname: string): Record<string, string> | null {
  const pParts = pattern.split('/')
  const aParts = pathname.split('/')
  if (pParts.length !== aParts.length) return null
  const params: Record<string, string> = {}
  for (let i = 0; i < pParts.length; i += 1) {
    const pp = pParts[i]!
    const ap = aParts[i]!
    if (pp.startsWith(':')) {
      params[pp.slice(1)] = decodeURIComponent(ap)
    } else if (pp !== ap) {
      return null
    }
  }
  return params
}

function setupCollectionTestHarness(mode: 'device' | 'cloud' = 'device') {
  const ctx = new Context()
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  const savedViews = new SavedViewsStore()
  savedViews.setSqlDriver(driver)
  savedViews.setWorkspaceResolver(() => 'ws_1')
  db.savedViews = savedViews

  const members = new Map<string, { role: string; member_kind: string }>([
    ['u_admin', { role: 'admin', member_kind: 'member' }],
    ['u_alice', { role: 'member', member_kind: 'member' }],
    ['u_bob', { role: 'member', member_kind: 'member' }],
    ['u_guest', { role: 'viewer', member_kind: 'guest' }],
  ])

  const wsMembers = new Map<string, Map<string, { role: string; member_kind: string }>>([
    ['ws_1', members],
    [
      'ws_2',
      new Map([
        ['u_other_admin', { role: 'admin', member_kind: 'member' }],
        ['u_charlie', { role: 'member', member_kind: 'member' }],
      ]),
    ],
  ])
  const wsOwners = new Map<string, string>([
    ['ws_1', 'u_admin'],
    ['ws_2', 'u_other_admin'],
  ])

  const routes: Array<{ method: string; pattern: string; handler: RouteHandler }> = []
  const broadcasts: Array<{ type: string; payload: unknown; workspaceId?: string; accountId?: string }> = []
  const dbChanges: Array<string | undefined> = []
  const pushedNotices: Array<Record<string, unknown>> = []
  const commentRows = new Map<string, Record<string, unknown>>([
    ['c_1', { id: 'c_1', title: 'Sample comment', status: 'open' }],
  ])
  let commentSeq = 2

  const ctxAny = ctx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
  ctxAny.provide('account')
  ctxAny.set('account', {
    store: {
      peekActiveWorkspaceId: () => 'ws_1',
      workspaceOwnerIdAsync: async (wsId: string) => wsOwners.get(wsId) ?? null,
      memberRoleAsync: async (accountId: string, wsId: string) => wsMembers.get(wsId)?.get(accountId)?.role ?? null,
      memberByIdAsync: async (wsId: string, accountId: string) => wsMembers.get(wsId)?.get(accountId) ?? null,
    },
  })
  ctxAny.provide('http')
  ctxAny.set('http', {
    route: (method: string, pattern: string, handler: RouteHandler) => {
      routes.push({ method: method.toUpperCase(), pattern, handler })
    },
    broadcast: (type: string, payload: unknown, workspaceId?: string, accountId?: string) => {
      broadcasts.push({ type, payload, workspaceId, accountId })
    },
  })
  ctxAny.provide('notices')
  ctxAny.set('notices', {
    push: async (n: Record<string, unknown>) => {
      pushedNotices.push(n)
    },
  })

  ctx.on('database/change', (path) => {
    dbChanges.push(typeof path === 'string' ? path : undefined)
  })

  db.register({
    id: 'comments',
    path: '/comments',
    records: { create: true, update: true, delete: true },
    schema: {
      labelField: 'title',
      fields: {
        id: { type: 'string' },
        title: { type: 'string', writable: true },
        status: { type: 'string', writable: true },
      },
    },
    list: () => [...commentRows.values()].map((r) => ({ ...r })) as Array<{ id: string }>,
    get: (id) => (commentRows.has(id) ? ({ ...commentRows.get(id)! } as { id: string }) : null),
    create: (rows) =>
      rows.map((raw) => {
        const id = String(raw.id ?? `c_${commentSeq++}`)
        const rec = { id, ...raw }
        commentRows.set(id, rec)
        return rec
      }),
    update: (id, patch) => {
      const existing = commentRows.get(id)
      if (!existing) throw new Error(`missing comment ${id}`)
      const next = { ...existing, ...patch, id }
      commentRows.set(id, next)
      return next
    },
    remove: ({ ids = [] }) => {
      for (const id of ids) commentRows.delete(id)
      return ids
    },
  })

  const activeDataLocation = () => mode
  db.register(
    automationsCollection(ctx, db.automations, db.automationEngine, {
      getSavedViews: () => db.savedViews,
      activeDataLocation,
    }),
  )

  const routeCtx: DatabaseHttpRouteContext = {
    ctx,
    db,
    savedViews,
    shares: db.shares,
    tags: db.tags,
    assets: {} as FileSystemAssets,
    activeDataLocation,
    ensureSeedsForPath: () => undefined,
    requireSavedViewsPath: async () => undefined,
  }
  registerDatabaseAutomationRoutes(routeCtx, db.automations, db.automationEngine)

  async function callRoute(method: string, urlPath: string, body?: unknown) {
    const parsed = new URL(urlPath, 'http://localhost')
    const upper = method.toUpperCase()
    let matched: { handler: RouteHandler; params: Record<string, string> } | null = null
    for (const r of routes) {
      if (r.method !== upper) continue
      const params = matchRoutePath(r.pattern, parsed.pathname)
      if (params) {
        matched = { handler: r.handler, params }
        break
      }
    }
    if (!matched) throw new Error(`no route matched ${upper} ${urlPath}`)
    let status = 200
    let responseBody: unknown = undefined
    await matched.handler({
      params: matched.params,
      query: parsed.searchParams,
      json: async () => body ?? {},
      send: (s, b) => {
        status = s
        responseBody = b
      },
    })
    return { status, body: responseBody as Record<string, unknown> }
  }

  return { ctx, driver, db, savedViews, callRoute, broadcasts, dbChanges, pushedNotices }
}

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

describe('/automations filesystem collection', () => {
  test('registers as a non-shareable system collection with CRUD, secret redaction, and immutable runAsAccountId', async () => {
    const { db, driver } = setupCollectionTestHarness('device')
    cleanups.push(() => void driver.close())

    assert.equal(isSystemCollection(AUTOMATIONS_COLLECTION_PATH), true)
    const spec = db.collection(AUTOMATIONS_COLLECTION_PATH)
    assert.ok(spec)
    assert.equal(spec.records?.share, false)
    assert.equal(spec.records?.batchPermissions, false)

    const created = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () =>
        db.create(AUTOMATIONS_COLLECTION_PATH, {
          title: 'Auto notify',
          collectionPath: '/comments',
          scope: 'personal',
          status: 'enabled',
          trigger: JSON.stringify({ type: 'record.created' }),
          conditionTree: JSON.stringify({ kind: 'group', combinator: 'and', children: [] }),
          actions: JSON.stringify([
            {
              id: 'wh_1',
              type: 'webhook.post',
              url: 'https://example.com/hook',
              method: 'POST',
              signingSecret: 'super-secret-token',
              headers: { Authorization: 'Bearer top-secret' },
            },
          ]),
        }),
      ),
    )

    const rec = created.items[0]!.value!
    assert.equal(rec.title, 'Auto notify')
    assert.equal(rec.collectionPath, '/comments')
    assert.equal(rec.scope, 'personal')
    assert.equal(rec.runAsAccountId, 'u_alice')
    assert.equal(String(rec.actions).includes('super-secret-token'), false)
    assert.equal(String(rec.actions).includes('top-secret'), false)

    const listed = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    assert.equal(listed.items.length, 1)
    assert.equal(String(listed.items[0]!.actions).includes('super-secret-token'), false)

    // Generic update strictly rejects mutating computed runAsAccountId
    await assert.rejects(
      () =>
        runWithRequestWorkspace('ws_1', () =>
          runWithAccount('u_alice', () =>
            db.update(`${AUTOMATIONS_COLLECTION_PATH}/${rec.id}`, {
              runAsAccountId: 'u_admin',
            }),
          ),
        ),
      /field not writable: runAsAccountId/,
    )

    const updated = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () =>
        db.update(`${AUTOMATIONS_COLLECTION_PATH}/${rec.id}`, {
          title: 'Auto notify v2',
        }),
      ),
    )
    assert.equal(updated.value!.title, 'Auto notify v2')
    assert.equal(updated.value!.runAsAccountId, 'u_alice')

    // Record actions: disable -> enable -> test -> delete
    const disabled = (await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () => db.action(`${AUTOMATIONS_COLLECTION_PATH}/${rec.id}`, 'disable')),
    )) as { value?: { status?: string } }
    assert.equal(disabled.value?.status, 'disabled')

    const enabled = (await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () => db.action(`${AUTOMATIONS_COLLECTION_PATH}/${rec.id}`, 'enable')),
    )) as { value?: { status?: string } }
    assert.equal(enabled.value?.status, 'enabled')

    const removed = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () => db.remove(AUTOMATIONS_COLLECTION_PATH, { ids: [rec.id] })),
    )
    assert.deepEqual(removed.ids, [rec.id])
  })

  test('enforces cloud RBAC: personal/workspace scope isolation, guest deny, and view_ref check', async () => {
    const { db, driver } = setupCollectionTestHarness('cloud')
    cleanups.push(() => void driver.close())

    // Guest denied
    await assert.rejects(
      () =>
        runWithRequestWorkspace('ws_1', () =>
          runWithAccount('u_guest', () =>
            db.create(AUTOMATIONS_COLLECTION_PATH, {
              title: 'Guest rule',
              collectionPath: '/comments',
              actions: JSON.stringify([{ id: 'n_1', type: 'notice.send', titleTemplate: 'hi' }]),
            }),
          ),
        ),
      /permission denied/,
    )

    // Member cannot create workspace rule
    await assert.rejects(
      () =>
        runWithRequestWorkspace('ws_1', () =>
          runWithAccount('u_alice', () =>
            db.create(AUTOMATIONS_COLLECTION_PATH, {
              title: 'WS rule by member',
              collectionPath: '/comments',
              scope: 'workspace',
              actions: JSON.stringify([{ id: 'n_1', type: 'notice.send', titleTemplate: 'hi' }]),
            }),
          ),
        ),
      /permission denied/,
    )

    // Admin creates workspace rule
    const wsRule = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () =>
        db.create(AUTOMATIONS_COLLECTION_PATH, {
          title: 'WS rule',
          collectionPath: '/comments',
          scope: 'workspace',
          actions: JSON.stringify([{ id: 'n_1', type: 'notice.send', titleTemplate: 'ws' }]),
        }),
      ),
    )

    // Alice creates personal rule
    const aliceRule = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () =>
        db.create(AUTOMATIONS_COLLECTION_PATH, {
          title: 'Alice personal',
          collectionPath: '/comments',
          scope: 'personal',
          actions: JSON.stringify([{ id: 'n_2', type: 'notice.send', titleTemplate: 'alice' }]),
        }),
      ),
    )

    // Bob sees workspace rule, NOT Alice's personal rule; guest sees none
    const wsRuleRec = wsRule.items[0]!.value!
    const aliceRuleRec = aliceRule.items[0]!.value!
    const bobList = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_bob', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    assert.deepEqual(bobList.items.map((r) => r.id), [wsRuleRec.id])

    const guestList = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_guest', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    assert.equal(guestList.items.length, 0)

    // Bob cannot update/delete workspace rule or Alice's personal rule
    await assert.rejects(
      () =>
        runWithRequestWorkspace('ws_1', () =>
          runWithAccount('u_bob', () =>
            db.update(`${AUTOMATIONS_COLLECTION_PATH}/${wsRuleRec.id}`, { title: 'Hacked' }),
          ),
        ),
      /permission denied/,
    )
    await assert.rejects(
      () =>
        runWithRequestWorkspace('ws_1', () =>
          runWithAccount('u_bob', () =>
            db.update(`${AUTOMATIONS_COLLECTION_PATH}/${aliceRuleRec.id}`, { title: 'Hacked' }),
          ),
        ),
      /permission denied|unknown/,
    )

    // Admin can see and update both
    const adminList = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    assert.equal(adminList.items.length, 2)

    // view_ref rejects unknown/unreadable view
    await assert.rejects(
      () =>
        runWithRequestWorkspace('ws_1', () =>
          runWithAccount('u_alice', () =>
            db.create(AUTOMATIONS_COLLECTION_PATH, {
              title: 'Bad view ref',
              collectionPath: '/comments',
              conditionMode: 'view_ref',
              scopeViewId: 'missing-view-id',
              actions: JSON.stringify([{ id: 'n_3', type: 'notice.send', titleTemplate: 'bad' }]),
            }),
          ),
        ),
      /permission denied/,
    )

    // Sharing actions are always denied by policy helper
    assert.equal(
      canActOnAutomationRecord('resource:share', wsRuleRec, { accountId: 'u_admin', isAdmin: true, isGuest: false }),
      false,
    )
    assert.equal(
      canActOnAutomationRecord('resource:manage-permissions', wsRuleRec, {
        accountId: 'u_admin',
        isAdmin: true,
        isGuest: false,
      }),
      false,
    )
  })

  test('POST/PATCH/DELETE /api/db/automations immediately reflect in db.list/db.read and broadcast /automations refresh', async () => {
    const { db, driver, callRoute, broadcasts, dbChanges } = setupCollectionTestHarness('device')
    cleanups.push(() => void driver.close())

    // Simulate opening /automations when empty first (would previously poison visibleCache with []).
    const initialList = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    assert.equal(initialList.total, 0)
    assert.deepEqual(initialList.items, [])

    const createRes = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () =>
        callRoute('POST', '/api/db/automations', {
          collectionPath: '/comments',
          name: 'REST created rule',
          scope: 'workspace',
          status: 'enabled',
          trigger: { type: 'record.created' },
          conditionTree: { kind: 'group', combinator: 'and', children: [] },
          actions: [{ id: 'n_1', type: 'notice.send', titleTemplate: 'New: {{record.title}}' }],
        }),
      ),
    )
    assert.equal(createRes.status, 201)
    const createdId = String((createRes.body.automation as { id: string }).id)
    assert.ok(createdId)

    // db.list and db.read immediately return the rule created via REST API
    const afterCreateList = (await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )) as { total: number; items: Array<Record<string, unknown>> }
    assert.equal(afterCreateList.total, 1)
    assert.equal(afterCreateList.items[0]!.id, createdId)
    assert.equal(afterCreateList.items[0]!.title, 'REST created rule')

    const afterCreateRead = (await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () => db.read(`${AUTOMATIONS_COLLECTION_PATH}/${createdId}`)),
    )) as { value?: { id?: string; title?: string } }
    assert.equal(afterCreateRead.value?.id, createdId)
    assert.equal(afterCreateRead.value?.title, 'REST created rule')

    // Flush microtask queue so broadcast hub emits DATABASE_CHANNEL event
    await new Promise<void>((resolve) => queueMicrotask(resolve))
    assert.ok(dbChanges.includes(AUTOMATIONS_COLLECTION_PATH))
    assert.ok(
      broadcasts.some(
        (b) =>
          b.type === DATABASE_CHANNEL &&
          (b.payload as { scope?: string; path?: string })?.scope === 'records' &&
          (b.payload as { path?: string })?.path === AUTOMATIONS_COLLECTION_PATH &&
          b.workspaceId === 'ws_1',
      ),
    )

    // PATCH updates are immediately reflected in db.list
    const patchRes = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () =>
        callRoute('PATCH', `/api/db/automations/${createdId}`, {
          name: 'REST updated rule',
          status: 'disabled',
        }),
      ),
    )
    assert.equal(patchRes.status, 200)
    const afterPatchList = (await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )) as { items: Array<Record<string, unknown>> }
    assert.equal(afterPatchList.items[0]!.title, 'REST updated rule')
    assert.equal(afterPatchList.items[0]!.status, 'disabled')

    // Out-of-band direct store update (simulating engine / scheduler / another replica without bump) is never stale
    await db.automations.updateRuleAsync(createdId, { name: 'Out-of-band updated' })
    const afterOutOfBand = (await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )) as { items: Array<Record<string, unknown>> }
    assert.equal(afterOutOfBand.items[0]!.title, 'Out-of-band updated')

    // Real (non-dryRun) test execution bumps /automations and updates lastRunStatus
    dbChanges.length = 0
    const testRes = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () =>
        callRoute('POST', `/api/db/automations/${createdId}/test`, {
          recordId: 'c_1',
          dryRun: false,
        }),
      ),
    )
    assert.equal(testRes.status, 200)
    assert.ok(dbChanges.includes(AUTOMATIONS_COLLECTION_PATH))
    const afterTestList = (await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )) as { items: Array<Record<string, unknown>> }
    assert.equal(afterTestList.items[0]!.lastRunStatus, 'succeeded')

    // DELETE removes the rule immediately from db.list
    const delRes = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () => callRoute('DELETE', `/api/db/automations/${createdId}`)),
    )
    assert.equal(delRes.status, 200)
    const afterDeleteList = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    assert.equal(afterDeleteList.total, 0)
    assert.deepEqual(afterDeleteList.items, [])
  })

  test('rule created via db.create(/automations) appears in GET /api/db/automations and triggers AutomationEngine', async () => {
    const { db, driver, callRoute, pushedNotices } = setupCollectionTestHarness('device')
    cleanups.push(() => void driver.close())

    const created = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () =>
        db.create(AUTOMATIONS_COLLECTION_PATH, {
          title: 'FSDB created rule',
          collectionPath: '/comments',
          scope: 'workspace',
          status: 'enabled',
          trigger: JSON.stringify({ type: 'record.created' }),
          conditionTree: JSON.stringify({ kind: 'group', combinator: 'and', children: [] }),
          actions: JSON.stringify([
            {
              id: 'notice_1',
              type: 'notice.send',
              titleTemplate: 'Triggered: {{record.title}}',
              bodyTemplate: 'Comment {{record.id}}',
            },
          ]),
          cooldownSec: 0,
        }),
      ),
    )
    const recId = created.items[0]!.value!.id

    const restList = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () => callRoute('GET', '/api/db/automations')),
    )
    assert.equal(restList.status, 200)
    const automations = restList.body.automations as Array<{ id: string; name: string }>
    assert.equal(automations.length, 1)
    assert.equal(automations[0]!.id, recId)
    assert.equal(automations[0]!.name, 'FSDB created rule')

    // Creating a matching /comments record triggers the automation rule via AutomationEngine
    await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () => db.create('/comments', { title: 'Hello automation', status: 'open' })),
    )
    await db.automationEngine.drainAsync()
    assert.equal(pushedNotices.length, 1)
    assert.equal(pushedNotices[0]!.title, 'Triggered: Hello automation')
  })

  test('cloud multi-tenant mode keeps REST and /automations collection aligned with workspace & scope isolation', async () => {
    const { db, driver, callRoute } = setupCollectionTestHarness('cloud')
    cleanups.push(() => void driver.close())

    // Prime empty list for ws_1 admin & bob
    const emptyWs1 = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_bob', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    assert.equal(emptyWs1.total, 0)

    // Admin creates a workspace rule in ws_1 via REST
    const ws1RuleRes = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () =>
        callRoute('POST', '/api/db/automations', {
          collectionPath: '/comments',
          name: 'WS1 workspace rule',
          scope: 'workspace',
          status: 'enabled',
          trigger: { type: 'record.created' },
          actions: [{ id: 'n_ws1', type: 'notice.send', titleTemplate: 'ws1' }],
        }),
      ),
    )
    assert.equal(ws1RuleRes.status, 201)
    const ws1RuleId = String((ws1RuleRes.body.automation as { id: string }).id)

    // Alice creates a personal rule in ws_1 via REST
    const aliceRuleRes = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () =>
        callRoute('POST', '/api/db/automations', {
          collectionPath: '/comments',
          name: 'Alice personal rule',
          scope: 'personal',
          status: 'enabled',
          trigger: { type: 'record.created' },
          actions: [{ id: 'n_alice', type: 'notice.send', titleTemplate: 'alice' }],
        }),
      ),
    )
    assert.equal(aliceRuleRes.status, 201)
    const aliceRuleId = String((aliceRuleRes.body.automation as { id: string }).id)

    // Another workspace admin creates a rule in ws_2 via REST
    const ws2RuleRes = await runWithRequestWorkspace('ws_2', () =>
      runWithAccount('u_other_admin', () =>
        callRoute('POST', '/api/db/automations', {
          collectionPath: '/comments',
          name: 'WS2 workspace rule',
          scope: 'workspace',
          status: 'enabled',
          trigger: { type: 'record.created' },
          actions: [{ id: 'n_ws2', type: 'notice.send', titleTemplate: 'ws2' }],
        }),
      ),
    )
    assert.equal(ws2RuleRes.status, 201)
    const ws2RuleId = String((ws2RuleRes.body.automation as { id: string }).id)

    // Bob in ws_1 sees only ws_1 workspace rule via both REST and db.list
    const bobList = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_bob', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    const bobRest = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_bob', () => callRoute('GET', '/api/db/automations')),
    )
    assert.deepEqual(
      bobList.items.map((r) => r.id),
      [ws1RuleId],
    )
    assert.deepEqual(
      (bobRest.body.automations as Array<{ id: string }>).map((r) => r.id),
      [ws1RuleId],
    )

    // Alice in ws_1 sees both ws_1 workspace rule and her personal rule (sorted identically in both)
    const aliceList = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    const aliceRest = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_alice', () => callRoute('GET', '/api/db/automations')),
    )
    assert.deepEqual(
      new Set(aliceList.items.map((r) => r.id)),
      new Set([ws1RuleId, aliceRuleId]),
    )
    assert.deepEqual(
      new Set((aliceRest.body.automations as Array<{ id: string }>).map((r) => r.id)),
      new Set([ws1RuleId, aliceRuleId]),
    )

    // Admin in ws_1 sees both ws_1 rules, NOT ws_2 rule
    const adminList = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_admin', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    assert.deepEqual(
      new Set(adminList.items.map((r) => r.id)),
      new Set([ws1RuleId, aliceRuleId]),
    )

    // Cross-workspace read in ws_1 cannot see ws_2 rule
    await assert.rejects(
      () =>
        runWithRequestWorkspace('ws_1', () =>
          runWithAccount('u_admin', () => db.read(`${AUTOMATIONS_COLLECTION_PATH}/${ws2RuleId}`)),
        ),
      /unknown record/,
    )

    // Charlie in ws_2 sees only ws_2 rule
    const charlieList = await runWithRequestWorkspace('ws_2', () =>
      runWithAccount('u_charlie', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    assert.deepEqual(
      charlieList.items.map((r) => r.id),
      [ws2RuleId],
    )

    // Guest in ws_1 sees none
    const guestList = await runWithRequestWorkspace('ws_1', () =>
      runWithAccount('u_guest', () => db.list(AUTOMATIONS_COLLECTION_PATH)),
    )
    assert.equal(guestList.total, 0)
  })
})
