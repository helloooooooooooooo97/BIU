import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { AUTOMATIONS_COLLECTION_PATH, isSystemCollection } from '../../paths.ts'
import { DatabaseService } from '../index.ts'
import { SavedViewsStore } from '../saved-views.ts'
import { canActOnAutomationRecord } from './auth.ts'
import { automationsCollection } from './collection.ts'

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

  const ctxAny = ctx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
  ctxAny.provide('account')
  ctxAny.set('account', {
    store: {
      workspaceOwnerIdAsync: async () => 'u_admin',
      memberRoleAsync: async (accountId: string) => members.get(accountId)?.role ?? null,
      memberByIdAsync: async (_wsId: string, accountId: string) => members.get(accountId) ?? null,
    },
  })

  db.register({
    id: 'comments',
    path: '/comments',
    records: { create: false, update: false, delete: false },
    schema: {
      labelField: 'title',
      fields: {
        id: { type: 'string' },
        title: { type: 'string', writable: true },
        status: { type: 'string', writable: true },
      },
    },
    list: () => [{ id: 'c_1', title: 'Sample comment', status: 'open' }],
    get: (id) => (id === 'c_1' ? { id: 'c_1', title: 'Sample comment', status: 'open' } : null),
  })

  db.register(
    automationsCollection(ctx, db.automations, db.automationEngine, {
      getSavedViews: () => db.savedViews,
      activeDataLocation: () => mode,
    }),
  )

  return { ctx, driver, db, savedViews }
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
})
