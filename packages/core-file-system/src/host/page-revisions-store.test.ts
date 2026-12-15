/** @vitest-environment node */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { writeEditorContentAsync } from '@biu/host-storage/editor-content'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { collapseDiffContext, lineDiff } from '@biu/types/text-diff'
import { PageRevisionStore } from './page-revisions-store.ts'
import { DatabaseService } from './index.ts'

test('lineDiff and collapseDiffContext produce accurate line hunks', () => {
  const before = ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8', 'L9', 'L10'].join('\n')
  const after = ['L1', 'L2', 'L3', 'L4', 'L5-mod', 'L6', 'L7', 'L8', 'L9', 'L10', 'L11'].join('\n')
  const lines = lineDiff(before, after)
  assert.equal(lines.some((l) => l.type === 'remove' && l.text === 'L5'), true)
  assert.equal(lines.some((l) => l.type === 'add' && l.text === 'L5-mod'), true)
  assert.equal(lines.some((l) => l.type === 'add' && l.text === 'L11'), true)

  const hunks = collapseDiffContext(lines, 1)
  assert.equal(hunks[0]?.kind, 'collapse')
  if (hunks[0]?.kind === 'collapse') assert.equal(hunks[0].count, 3)
})

test('PageRevisionStore coalesces same-user edits within window and splits on actor change or restore', async () => {
  const db = openAndMigrateBiu(':memory:')
  const driver = new SqliteAsyncDriver({ db, path: ':memory:', ownsDb: false })
  const store = new PageRevisionStore()
  const userA = { kind: 'user' as const, id: 'u-a', name: 'Alice' }
  const agent = { kind: 'agent' as const, id: 'sess-1', name: '小助手', sessionId: 'sess-1' }

  const v1 = (await store.recordAsync(driver, {
    recordId: 'p1',
    op: 'create',
    actor: userA,
    title: '初稿',
    body: '第一行',
    fields: { title: '初稿' },
    now: 1_000,
  }))!
  assert.equal(v1.version, 1)
  assert.equal(v1.summary, '创建了页面')

  // 用户在创建后马上编辑正文 -> 不和 create 合并，生成 #2
  const v2 = (await store.recordAsync(driver, {
    recordId: 'p1',
    op: 'content',
    actor: userA,
    title: '初稿',
    body: '第一行\n第二行',
    fields: { title: '初稿' },
    now: 2_000,
  }))!
  assert.equal(v2.version, 2)
  assert.equal(v2.addedLines, 1)

  // 同用户在 5 分钟内再改标题 + 正文 -> 合并进 #2
  const v2Merged = (await store.recordAsync(driver, {
    recordId: 'p1',
    op: 'fields',
    actor: userA,
    title: '架构设计',
    body: '第一行\n第二行\n第三行',
    fields: { title: '架构设计' },
    changes: [{ field: 'title', label: '标题', before: '初稿', after: '架构设计' }],
    now: 60_000,
  }))!
  assert.equal(v2Merged.version, 2)
  assert.equal(v2Merged.op, 'mixed')
  assert.equal(v2Merged.addedLines, 2)
  assert.match(v2Merged.summary, /修改了标题/)
  assert.match(v2Merged.summary, /编辑了正文/)

  // 切换到 Agent 编辑 -> 立即新起 #3
  const v3 = (await store.recordAsync(driver, {
    recordId: 'p1',
    op: 'content',
    actor: agent,
    title: '架构设计',
    body: '第一行\nAgent 润色\n第三行',
    fields: { title: '架构设计' },
    now: 65_000,
  }))!
  assert.equal(v3.version, 3)
  assert.equal(v3.actorKind, 'agent')
  assert.equal(v3.actorName, '小助手')

  const detail3 = (await store.getAsync(driver, 'p1', v3.id))!
  assert.equal(detail3.prevVersion, 2)
  assert.equal(detail3.prevBody, '第一行\n第二行\n第三行')
  assert.equal(detail3.body, '第一行\nAgent 润色\n第三行')

  // 恢复操作始终新起版本 #4
  const v4 = (await store.recordAsync(driver, {
    recordId: 'p1',
    op: 'restore',
    actor: userA,
    title: '初稿',
    body: '第一行',
    fields: { title: '初稿' },
    restoreFromVersion: 1,
    now: 70_000,
  }))!
  assert.equal(v4.version, 4)
  assert.equal(v4.summary, '恢复到版本 #1')

  const listed = await store.listAsync(driver, 'p1')
  assert.equal(listed.total, 4)
  assert.deepEqual(
    listed.items.map((item) => item.version),
    [4, 3, 2, 1],
  )
  await driver.close()
  db.close()
})

test('DatabaseService records /pages create, field/tag updates, content edits, restore, and purge cleanup', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const pageRows = new Map<string, { id: string; title: string; notes: string; parentId: string; dependsOn: string[]; createdAt: number; updatedAt: number }>()
  let seq = 0

  db.register({
    id: 'pages',
    path: '/pages',
    records: { create: true, update: true, delete: true },
    schema: {
      contentField: 'notes',
      contentBackend: 'editorContent',
      parentField: 'parentId',
      builtins: ['tag'],
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', label: '标题', writable: true },
        notes: { type: 'file', label: '正文', writable: true },
        parentId: { type: 'ref', label: '父级', writable: true },
        dependsOn: { type: 'multi-ref', label: '依赖', writable: true },
      },
    },
    list: async () => [...pageRows.values()],
    get: async (id) => pageRows.get(id) ?? null,
    create: async (rows) => {
      const out = []
      for (const r of rows) {
        seq += 1
        const id = `pg_${seq}`
        const now = Date.now()
        const rec = {
          id,
          title: String(r.title ?? '未命名页面'),
          notes: '',
          parentId: String(r.parentId ?? ''),
          dependsOn: Array.isArray(r.dependsOn) ? r.dependsOn.map(String) : [],
          createdAt: now,
          updatedAt: now,
        }
        pageRows.set(id, rec)
        out.push(rec)
      }
      return out
    },
    update: async (id, patch, opts) => {
      const cur = pageRows.get(id)!
      if (patch.title !== undefined) cur.title = String(patch.title)
      if (patch.parentId !== undefined) cur.parentId = String(patch.parentId)
      if (patch.dependsOn !== undefined) cur.dependsOn = Array.isArray(patch.dependsOn) ? patch.dependsOn.map(String) : []
      if (patch.notes !== undefined && opts?.persistContent !== false) {
        await writeEditorContentAsync(db.tags.ensureDriver(), '/pages', id, String(patch.notes))
      }
      cur.updatedAt = Date.now()
      return { ...cur }
    },
    remove: async (q) => {
      for (const id of q.ids ?? []) pageRows.delete(id)
      return q.ids ?? []
    },
  })

  // 新建一个自定义标签以验证标签属性变更追踪
  await db.tags.upsertAsync({
    id: 'tag-spec',
    label: '需求',
    fields: [{ key: '状态', label: '状态', type: 'select', enum: ['草稿', '定稿'] }],
  })

  const created = await db.create('/pages', [{ title: '版本测试页', notes: '初始正文\n第二行' }])
  const pageId = String(created.items[0]!.value.id)

  // 修改标题与标签属性
  await db.update(`/pages/${pageId}`, {
    title: '版本测试页 v2',
    tag: { tags: ['tag-spec'], values: { 'tag-spec': { 状态: '定稿' } } },
  })

  // 编辑正文
  await db.writeContent(`/pages/${pageId}`, '初始正文\n改写后的第二行\n新增第三行')

  const listed = await db.listPageRevisions(pageId)
  assert.equal(listed.total, 2) // #1 create + #2 coalesced user edits
  assert.equal(listed.items[0]?.version, 2)
  assert.equal(listed.items[1]?.version, 1)
  assert.ok(listed.items[0]?.changes.some((c) => c.label === '标题'))
  assert.ok(listed.items[0]?.changes.some((c) => c.label === '标签'))
  assert.ok(listed.items[0]?.changes.some((c) => c.label === '状态' && c.after === '定稿'))

  // 恢复到 #1（初始版本）
  const rev1Id = listed.items[1]!.id
  const restored = await db.restorePageRevision(pageId, rev1Id)
  assert.equal(restored.ok, true)
  assert.equal(restored.value.title, '版本测试页')
  assert.equal(restored.body, '初始正文\n第二行')

  const afterRestoreContent = await db.content(`/pages/${pageId}`)
  assert.equal(afterRestoreContent.value, '初始正文\n第二行')

  const listedAfter = await db.listPageRevisions(pageId)
  assert.equal(listedAfter.total, 3)
  assert.equal(listedAfter.items[0]?.op, 'restore')
  assert.equal(listedAfter.items[0]?.summary, '恢复到版本 #1')

  // 彻底删除页面时同步清理历史版本
  await db.remove('/pages', { ids: [pageId], purge: true })
  assert.equal((await db.revisions.listAsync(db.tags.ensureDriver(), pageId)).total, 0)
})

test('PageRevisionStore stores compact fast-diff deltas, deduplicates unchanged bodies, and preserves lossless reads across checkpoints and pruning', async () => {
  const db = openAndMigrateBiu(':memory:')
  const driver = new SqliteAsyncDriver({ db, path: ':memory:', ownsDb: false })
  const store = new PageRevisionStore()
  const userA = { kind: 'user' as const, id: 'u-a', name: 'Alice' }
  const userB = { kind: 'user' as const, id: 'u-b', name: 'Bob' }

  try {
    // 1. Create a ~6KB CJK + emoji document and apply 25 distinct revisions (alternating actors so none coalesce)
    const baseLines = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 段：BIU 零基础设施高性能优化方案 🚀 数据行内容 ${'甲乙丙丁'.repeat(8)}`)
    const expectedBodies: string[] = []
    const expectedDocs: string[] = []
    const revIds: number[] = []

    const v1Body = baseLines.join('\n')
    const v1Doc = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: v1Body }] }] })
    const r1 = (await store.recordAsync(driver, {
      recordId: 'delta-page',
      op: 'create',
      actor: userA,
      title: '大文档',
      body: v1Body,
      docJson: v1Doc,
      fields: { title: '大文档' },
      now: 1_000,
    }))!
    expectedBodies.push(v1Body)
    expectedDocs.push(v1Doc)
    revIds.push(r1.id)

    let curLines = [...baseLines]
    for (let step = 2; step <= 25; step += 1) {
      const actor = step % 2 === 0 ? userB : userA
      if (step % 5 === 0) {
        const sameBody = curLines.join('\n')
        const sameDoc = expectedDocs[expectedDocs.length - 1]!
        const rec = (await store.recordAsync(driver, {
          recordId: 'delta-page',
          op: 'fields',
          actor,
          title: `大文档 v${step}`,
          body: sameBody,
          docJson: sameDoc,
          fields: { title: `大文档 v${step}` },
          changes: [{ field: 'title', label: '标题', before: `v${step - 1}`, after: `v${step}` }],
          now: step * 1_000,
        }))!
        expectedBodies.push(sameBody)
        expectedDocs.push(sameDoc)
        revIds.push(rec.id)
      } else {
        curLines[step % curLines.length] = `第 ${step} 次修改 ✨ 更新后的中文段落内容`
        const nextBody = curLines.join('\n')
        const nextDoc = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: nextBody }] }] })
        const rec = (await store.recordAsync(driver, {
          recordId: 'delta-page',
          op: 'content',
          actor,
          title: `大文档 v${step}`,
          body: nextBody,
          docJson: nextDoc,
          fields: { title: `大文档 v${step}` },
          now: step * 1_000,
        }))!
        expectedBodies.push(nextBody)
        expectedDocs.push(nextDoc)
        revIds.push(rec.id)
      }
    }

    const rawRows = db
      .prepare(`SELECT version, body, body_encoding, doc_json, doc_encoding FROM page_revisions WHERE record_id = 'delta-page' ORDER BY version ASC`)
      .all() as Array<{ version: number; body: string; body_encoding: string; doc_json: string; doc_encoding: string }>
    assert.equal(rawRows.length, 25)
    assert.equal(rawRows[0]!.body_encoding, 'full', 'v1 must be full checkpoint')
    assert.equal(rawRows[19]!.body_encoding, 'full', 'v20 must be periodic full checkpoint')
    assert.equal(rawRows[4]!.body_encoding, 'same', 'unchanged field-only v5 must store encoding=same')
    assert.equal(rawRows[4]!.body, '', 'encoding=same must store 0 bytes for body')
    assert.equal(rawRows[1]!.body_encoding, 'diff', 'small localized edit must store compact fast-diff delta')

    const totalStoredBytes = rawRows.reduce((acc, r) => acc + r.body.length + r.doc_json.length, 0)
    const naiveFullBytes = expectedBodies.reduce((acc, b, idx) => acc + b.length + expectedDocs[idx]!.length, 0)
    assert.ok(
      totalStoredBytes < naiveFullBytes * 0.2,
      `delta storage (${totalStoredBytes}B) should be <20% of full snapshot storage (${naiveFullBytes}B)`,
    )

    for (let i = 0; i < revIds.length; i += 1) {
      const detail = (await store.getAsync(driver, 'delta-page', revIds[i]!))!
      assert.equal(detail.version, i + 1)
      assert.equal(detail.body, expectedBodies[i], `mismatch body at v${i + 1}`)
      assert.equal(detail.docJson, expectedDocs[i], `mismatch docJson at v${i + 1}`)
      assert.equal(detail.prevBody, i === 0 ? '' : expectedBodies[i - 1], `mismatch prevBody at v${i + 1}`)
    }

    const pruneBodies = new Map<number, string>()
    let text = '基础长文档内容\n' + '行数据内容测试'.repeat(60)
    for (let v = 1; v <= 160; v += 1) {
      const actor = v % 2 === 0 ? userB : userA
      text = `${text.slice(0, 200)}[v${v}]${text.slice(200)}`
      const rec = (await store.recordAsync(driver, {
        recordId: 'prune-page',
        op: v === 1 ? 'create' : 'content',
        actor,
        title: `P${v}`,
        body: text,
        fields: { title: `P${v}` },
        now: v * 1_000,
      }))!
      pruneBodies.set(rec.version, text)
    }

    const listedPruned = await store.listAsync(driver, 'prune-page', { limit: 200 })
    assert.equal(listedPruned.total, 150)
    const oldest = listedPruned.items[listedPruned.items.length - 1]!
    assert.equal(oldest.version, 11)
    const oldestRow = db
      .prepare(`SELECT body_encoding FROM page_revisions WHERE id = ?`)
      .get(oldest.id) as { body_encoding: string }
    assert.equal(oldestRow.body_encoding, 'full', 'pruning must materialize oldest surviving row to full')

    for (const checkItem of [oldest, listedPruned.items[listedPruned.items.length - 5]!, listedPruned.items[0]!]) {
      const detail = (await store.getAsync(driver, 'prune-page', checkItem.id))!
      assert.equal(detail.body, pruneBodies.get(checkItem.version), `post-prune mismatch at v${checkItem.version}`)
    }
  } finally {
    await driver.close()
    db.close()
  }
})

test('B5: PageRevisionStore.recordAsync preserves doc_json AST when op=fields omits docJson (both coalesced and outside coalesce window)', async () => {
  const db = openAndMigrateBiu(':memory:')
  const driver = new SqliteAsyncDriver({ db, path: ':memory:', ownsDb: false })
  const store = new PageRevisionStore()
  const alice = { kind: 'user' as const, id: 'alice', name: 'Alice' }
  const richDoc = JSON.stringify({
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { blockId: 'b1' }, content: [{ type: 'text', text: 'Rich AST paragraph' }] },
      { type: 'editorBlock', attrs: { blockId: 'b2', kind: 'callout', plugin: 'core', data: { tone: 'info' } } },
    ],
  })

  try {
    await store.recordAsync(driver, {
      recordId: 'p-ast',
      op: 'create',
      actor: alice,
      title: 'v1',
      body: 'init',
      fields: { title: 'v1' },
      now: 1_000,
    })

    const rev2 = (await store.recordAsync(driver, {
      recordId: 'p-ast',
      op: 'content',
      actor: alice,
      title: 'v1',
      body: 'Rich AST paragraph',
      docJson: richDoc,
      fields: { title: 'v1' },
      now: 10_000,
    }))!
    assert.equal(rev2.version, 2)

    const coalesced = (await store.recordAsync(driver, {
      recordId: 'p-ast',
      op: 'fields',
      actor: alice,
      title: 'Renamed Title',
      body: 'Rich AST paragraph',
      fields: { title: 'Renamed Title' },
      changes: [{ field: 'title', label: '标题', before: 'v1', after: 'Renamed Title' }],
      now: 12_000,
    }))!
    assert.equal(coalesced.id, rev2.id, 'must coalesce into version 2')
    assert.equal((await store.getAsync(driver, 'p-ast', rev2.id))?.docJson, richDoc, 'coalesced fields edit must preserve doc_json AST')

    const rev3 = (await store.recordAsync(driver, {
      recordId: 'p-ast',
      op: 'fields',
      actor: alice,
      title: 'Renamed Again',
      body: 'Rich AST paragraph',
      fields: { title: 'Renamed Again' },
      changes: [{ field: 'title', label: '标题', before: 'Renamed Title', after: 'Renamed Again' }],
      now: 400_000,
    }))!
    assert.equal(rev3.version, 3)
    assert.equal((await store.getAsync(driver, 'p-ast', rev3.id))?.docJson, richDoc, 'non-coalesced fields edit must preserve doc_json AST')
  } finally {
    await driver.close()
    db.close()
  }
})

test('B5: db.update(fields) and db.restorePageRevision preserve EditorDoc AST end-to-end', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const pageRows = new Map<string, { id: string; title: string; notes: string; parentId: string; dependsOn: string[]; createdAt: number; updatedAt: number }>()

  db.register({
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      contentField: 'notes',
      parentField: 'parentId',
      contentBackend: 'editorContent',
      fields: {
        id: { type: 'string' },
        title: { type: 'string', label: '标题', writable: true },
        notes: { type: 'file', label: '正文', writable: true },
        parentId: { type: 'ref', label: '父级', writable: true },
        dependsOn: { type: 'multi-ref', label: '依赖', writable: true },
        createdAt: { type: 'datetime' },
        updatedAt: { type: 'datetime' },
      },
    },
    records: { create: true, update: true, delete: true },
    list: async () => [...pageRows.values()],
    get: async (id) => pageRows.get(id) ?? null,
    create: async (rows) =>
      rows.map((r, i) => {
        const id = String(r.id || `ast-p-${i + 1}`)
        const rec = {
          id,
          title: String(r.title ?? '未命名'),
          notes: '',
          parentId: String(r.parentId ?? ''),
          dependsOn: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        pageRows.set(id, rec)
        return rec
      }),
    update: async (id, patch) => {
      const cur = pageRows.get(id)!
      if (patch.title !== undefined) cur.title = String(patch.title)
      if (patch.notes !== undefined) cur.notes = String(patch.notes)
      cur.updatedAt = Date.now()
      return { ...cur }
    },
    remove: async (q) => {
      for (const id of q.ids ?? []) pageRows.delete(id)
      return q.ids ?? []
    },
  })

  try {
    const created = await db.create('/pages', [{ id: 'doc-p1', title: 'Doc V1 Page' }])
    const pageId = String(created.items[0]!.value.id)
    const richDoc = {
      type: 'doc' as const,
      content: [
        { type: 'paragraph', attrs: { blockId: 'blk11111' }, content: [{ type: 'text', text: 'Structured AST body' }] },
      ],
    }

    // Write structured doc-v1 content
    await db.writeContent(`/pages/${pageId}`, 'Structured AST body', undefined, { doc: richDoc })

    // Immediately rename title (triggers op='fields' within coalesce window!)
    await db.update(`/pages/${pageId}`, { title: 'Doc V1 Renamed' })

    const revsAfterRename = await db.listPageRevisions(pageId)
    const latestRev = await db.getPageRevision(pageId, revsAfterRename.items[0]!.id)
    assert.ok(latestRev.docJson, 'op=fields coalesced revision must preserve docJson')
    assert.deepEqual(JSON.parse(latestRev.docJson!), richDoc)

    // Restore back to that revision -> op='restore' revision MUST also retain docJson!
    const restored = await db.restorePageRevision(pageId, latestRev.id)
    assert.equal(restored.ok, true)
    assert.ok(restored.revision)
    const restoreRevDetail = await db.getPageRevision(pageId, restored.revision!.id)
    assert.equal(restoreRevDetail.op, 'restore')
    assert.ok(restoreRevDetail.docJson, 'op=restore revision must preserve docJson AST')
    assert.deepEqual(JSON.parse(restoreRevDetail.docJson!), richDoc)
  } finally {
    await ctx.fiber.dispose()
  }
})
