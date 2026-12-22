import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { DatabaseAccessPolicy } from './access-policy.ts'
import { TagStore } from './tags-store.ts'

const originalOnline = process.env.BIU_ONLINE

afterEach(() => {
  if (originalOnline === undefined) delete process.env.BIU_ONLINE
  else process.env.BIU_ONLINE = originalOnline
})

test('DatabaseAccessPolicy fails closed in cloud RBAC mode when actor or workspace membership is missing', async () => {
  process.env.BIU_ONLINE = '1'
  const tags = new TagStore().setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  await tags.upsertAsync({ id: 'orphan-tag', name: 'Orphan', fields: [] })

  const policy = new DatabaseAccessPolicy({
    tags,
    shares: { listRecords: () => [], listRecordsAsync: async () => [] } as never,
    collabStore: () => ({
      activeWorkspaceIdAsync: async () => null,
      membershipAsync: async () => ({ active: null, home: null, mine: new Set(), any: new Set() }),
    }) as never,
    authorization: () =>
      ({
        currentActorAsync: async () => null,
        authorizeAsync: async () => ({ allowed: false }),
      }) as never,
  } as never)

  // visibleRecords must NOT leak tenant rows when actor/membership is missing
  const visible = await policy.visibleRecordsAsync('/pages', [{ id: 'p1' }, { id: 'p2' }], 'resource:read')
  assert.deepEqual(visible, [])

  // Builtin plugin, skill, and agent-template rows remain readable (and reject mutations)
  const pluginRows = await policy.visibleRecordsAsync(
    '/plugins',
    [
      { id: 'builtin-1', builtin: true },
      { id: 'custom-1', builtin: false },
    ] as Array<{ id: string; builtin?: boolean }>,
    'resource:read',
  )
  assert.deepEqual(
    pluginRows.map((r) => r.id),
    ['builtin-1'],
  )

  const skillRows = await policy.visibleRecordsAsync(
    '/skills',
    [
      { id: 'biu-orchestrate', builtin: true },
      { id: 'custom-skill', builtin: false },
    ] as Array<{ id: string; builtin?: boolean }>,
    'resource:read',
  )
  assert.deepEqual(
    skillRows.map((r) => r.id),
    ['biu-orchestrate'],
  )

  const templateRows = await policy.visibleRecordsAsync(
    '/agent-templates',
    [
      { id: 'standard', builtin: true },
      { id: 'minimal' },
      { id: 'custom-tpl', builtin: false },
    ] as Array<{ id: string; builtin?: boolean }>,
    'resource:read',
  )
  assert.deepEqual(
    templateRows.map((r) => r.id),
    ['standard', 'minimal'],
  )

  // Missing-record assertLiveRecordAsync recognizes known builtin skill/template IDs for read and rejects write/delete
  await policy.assertLiveRecordAsync({ id: 'skills', path: '/skills' } as never, 'biu-orchestrate', 'resource:read')
  await policy.assertLiveRecordAsync({ id: 'agent-templates', path: '/agent-templates' } as never, 'standard', 'resource:read')
  await assert.rejects(
    () => policy.assertLiveRecordAsync({ id: 'skills', path: '/skills' } as never, 'biu-orchestrate', 'resource:update'),
    (err: Error & { status?: number }) => err.status === 403,
  )
  await assert.rejects(
    () => policy.assertLiveRecordAsync({ id: 'agent-templates', path: '/agent-templates' } as never, 'standard', 'resource:delete'),
    (err: Error & { status?: number }) => err.status === 403,
  )
  await assert.rejects(
    () => policy.assertLiveRecordAsync({ id: 'skills', path: '/skills' } as never, 'unknown-skill', 'resource:read'),
    /unknown record/,
  )

  // assertLiveRecord must throw instead of silently passing
  await assert.rejects(
    () => policy.assertLiveRecordAsync({ id: 'pages', path: '/pages' } as never, 'p1', 'resource:read'),
    /unknown record/,
  )

  // Unattributed tags fail closed in cloud RBAC mode
  assert.equal(await policy.indexTagVisibleAsync('orphan-tag', 'acc-a'), false)
})
