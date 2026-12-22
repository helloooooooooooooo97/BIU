import { test } from 'vitest'
import assert from 'node:assert/strict'
import { withBuiltinFields } from '@biu/type-file-system'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { NoticesStore } from './notices-store.ts'
import { noticesCollection } from './notices-collection.ts'

test('notices collection exposes an agent blurb, content builtin, and writable read flag', async () => {
  const store = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  try {
    await store.pushAsync({ kind: 'approval', title: '需要审批：bash', sourceKey: 'approval:1' })
    const textRow = await store.pushAsync({
      kind: 'task',
      title: 'PR #3008 已合并',
      body: '详情见 https://github.com/org/repo/pull/3008',
      sourceKey: 'task:pr-3008',
    })
    const filesPayload = [{ name: 'orphan.png', href: '/api/db/file/orphan.png', image: true }]
    const fileRow = await store.pushAsync({
      kind: 'system',
      title: '有 1 个附件没人用了',
      body: '清理说明',
      content: filesPayload,
      sourceKey: 'cleanup:1',
    })
    const spec = noticesCollection(store)
    assert.equal(spec.path, '/notices')
    assert.match(String(spec.view?.blurb), /db_list \/notices/)
    assert.doesNotMatch(String(spec.view?.blurb), /回合结束/)
    assert.doesNotMatch(String(spec.view?.blurb), /审批由系统写入/)
    assert.equal(spec.view?.inspector, false)
    assert.deepEqual(spec.schema.builtins, ['content'])

    const resolvedFields = withBuiltinFields(spec.schema.fields, spec.schema.contentField, 'title', spec.schema.builtins)
    assert.equal(resolvedFields.content?.type, 'file')
    assert.equal(resolvedFields.content?.writable, undefined)

    const textRecord = await spec.get!(textRow!.id)
    assert.equal(textRecord?.content, '详情见 https://github.com/org/repo/pull/3008')

    const fileRecord = await spec.get!(fileRow!.id)
    assert.deepEqual(fileRecord?.content, filesPayload)
    assert.equal(fileRecord?.body, '清理说明')

    const rows = await spec.list()
    const approvalRow = rows.find((r) => r.kind === 'approval')
    assert.equal(approvalRow?.read, false)
    const updated = await spec.update!(String(approvalRow!.id), { read: true })
    assert.equal(updated.read, true)
  } finally {
    store.dispose()
  }
})
