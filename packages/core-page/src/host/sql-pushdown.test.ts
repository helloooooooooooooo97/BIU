import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { queryPagesGroupPageAsync, queryPagesListPageAsync } from './sql-query-async.ts'
import { PagesStore } from './store.ts'

const temps: string[] = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-sql-pushdown-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

describe('Phase 1 SQL pushdown correctness', () => {
  it('pushes down sort, pagination, trash, FTS5 search, tag_attr_index filter/sort, and SQL GROUP BY', async () => {
    const dir = makeTempDir()
    const db = openAndMigrateBiu(join(dir, 'biu.sqlite'), { foreignKeys: false })
    const driver = new SqliteAsyncDriver({ db, ownsDb: false })

    try {
      const insertPage = db.prepare(
        `INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at)
         VALUES (?, ?, ?, '[]', '', ?, ?)`,
      )
      insertPage.run('p1', '多维表格粘贴优化', null, 1000, 3000)
      insertPage.run('p2', '修复列宽拖拽问题', null, 2000, 5000)
      insertPage.run('p3', '新增数据库块组件', 'p1', 3000, 4000)
      insertPage.run('p4', '已删除的草稿页面', null, 4000, 6000)

      // Mark p4 deleted in record_meta
      db.prepare(`INSERT INTO record_meta (collection, record_id, deleted_at) VALUES ('/pages', 'p4', 9999)`).run()

      // Seed tag_stamps & tag_attr_index
      const insertStamp = db.prepare(`INSERT INTO tag_stamps (tag_id, collection, record_id, title) VALUES (?, '/pages', ?, ?)`)
      const insertAttr = db.prepare(
        `INSERT INTO tag_attr_index (collection, pack_id, field_key, record_id, val_text, val_num) VALUES ('/pages', ?, ?, ?, ?, ?)`,
      )
      insertStamp.run('tag-10', 'p1', '多维表格粘贴优化')
      insertStamp.run('tag-10', 'p2', '修复列宽拖拽问题')
      insertStamp.run('tag-10', 'p3', '新增数据库块组件')

      insertAttr.run('tag-10', '项目', 'p1', 'BIU', null)
      insertAttr.run('tag-10', '项目', 'p2', 'BIU', null)
      insertAttr.run('tag-10', '项目', 'p3', 'Cordis', null)

      insertAttr.run('tag-10', '+', 'p1', '1453', 1453)
      insertAttr.run('tag-10', '+', 'p2', '5', 5)
      insertAttr.run('tag-10', '+', 'p3', '576', 576)

      // 1. Default non-trash list sorted by updatedAt DESC (excludes p4)
      const res1 = await queryPagesListPageAsync(driver, {
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 2,
        offset: 0,
      })
      assert.ok(res1)
      assert.equal(res1.total, 3)
      assert.deepEqual(res1.rows.map((r) => r.id), ['p2', 'p3'])

      // 2. Trash mode returns only p4
      const trashRes = await queryPagesListPageAsync(driver, {
        trash: true,
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(trashRes)
      assert.equal(trashRes.total, 1)
      assert.deepEqual(trashRes.rows.map((r) => r.id), ['p4'])

      // 3. FTS5 search
      const ftsRes = await queryPagesListPageAsync(driver, {
        q: '粘贴',
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(ftsRes)
      assert.equal(ftsRes.total, 1)
      assert.deepEqual(ftsRes.rows.map((r) => r.id), ['p1'])

      // 4. Filter by dynamic tag attribute (`tag::tag-10::项目 = BIU`) + sort by numeric `tag::tag-10::+` DESC
      const attrRes = await queryPagesListPageAsync(driver, {
        tagId: 'tag-10',
        filter: { 'tag::tag-10::项目': 'BIU' },
        sortField: 'tag::tag-10::+',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(attrRes)
      assert.equal(attrRes.total, 2)
      assert.deepEqual(attrRes.rows.map((r) => r.id), ['p1', 'p2'])

      // 5. SQL GROUP BY on dynamic tag attribute
      const groups = await queryPagesGroupPageAsync(driver, {
        field: 'tag::tag-10::项目',
        tagId: 'tag-10',
      })
      assert.ok(groups)
      assert.deepEqual(groups, [
        { key: 'BIU', count: 2 },
        { key: 'Cordis', count: 1 },
      ])

      // 5b. SQL GROUP BY rejects datetime grain suffixes and non-discrete tag field types (datetime / number / multi-select)
      assert.equal(
        await queryPagesGroupPageAsync(driver, {
          field: 'tag::tag-10::提交时间::day',
          tagId: 'tag-10',
        }),
        null,
      )
      db.prepare(
        `INSERT OR REPLACE INTO tags (id, label, fields_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      ).run(
        'tag-10',
        '代码提交',
        JSON.stringify([
          { key: '项目', type: 'select' },
          { key: '提交时间', type: 'datetime' },
          { key: '+', type: 'number' },
          { key: '标签', type: 'multi-select' },
        ]),
        1000,
        1000,
      )
      assert.ok(await queryPagesGroupPageAsync(driver, { field: 'tag::tag-10::项目', tagId: 'tag-10' }))
      assert.equal(await queryPagesGroupPageAsync(driver, { field: 'tag::tag-10::提交时间', tagId: 'tag-10' }), null)
      assert.equal(await queryPagesGroupPageAsync(driver, { field: 'tag::tag-10::+', tagId: 'tag-10' }), null)
      // Unindexed multi-select returns null safely until tag_group_fields/tag_group_values is populated
      assert.equal(await queryPagesGroupPageAsync(driver, { field: 'tag::tag-10::标签', tagId: 'tag-10' }), null)

      // 5c. SQL GROUP BY & WHERE pushdown for multi-select & person via tag_group_values
      db.prepare(
        `INSERT OR REPLACE INTO tags (id, label, fields_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      ).run(
        'tag-10',
        '代码提交',
        JSON.stringify([
          { key: '项目', type: 'select' },
          { key: '提交时间', type: 'datetime' },
          { key: '+', type: 'number' },
          { key: '标签', type: 'multi-select' },
          { key: '负责人', type: 'person' },
        ]),
        1000,
        1000,
      )
      db.exec(`
        CREATE TABLE IF NOT EXISTS tag_group_fields (
          collection TEXT NOT NULL, field TEXT NOT NULL, signature TEXT NOT NULL,
          PRIMARY KEY (collection, field)
        );
        CREATE TABLE IF NOT EXISTS tag_group_values (
          collection TEXT NOT NULL, field TEXT NOT NULL, record_id TEXT NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY (collection, field, record_id, value)
        );
        CREATE INDEX IF NOT EXISTS tag_group_lookup ON tag_group_values(collection, field, value, record_id);
      `)
      const multiField = 'tag::tag-10::标签'
      const personField = 'tag::tag-10::负责人'
      db.prepare(`INSERT OR REPLACE INTO tag_group_fields VALUES ('/pages', ?, 'sig-multi')`).run(multiField)
      db.prepare(`INSERT OR REPLACE INTO tag_group_fields VALUES ('/pages', ?, 'sig-person')`).run(personField)
      const insGroupVal = db.prepare(`INSERT OR IGNORE INTO tag_group_values VALUES ('/pages', ?, ?, ?)`)
      // p1: ['web', 'host'], p2: ['host'], p3: unset
      insGroupVal.run(multiField, 'p1', 'web')
      insGroupVal.run(multiField, 'p1', 'host')
      insGroupVal.run(multiField, 'p2', 'host')
      // p1: [user:acc_1, s1 (agent sessionId)], p2: [user:acc_1], p3: unset
      insGroupVal.run(personField, 'p1', 'user:acc_1')
      insGroupVal.run(personField, 'p1', 's1')
      insGroupVal.run(personField, 'p2', 'user:acc_1')

      const multiGroups = await queryPagesGroupPageAsync(driver, { field: multiField, tagId: 'tag-10' })
      assert.deepEqual(multiGroups, [
        { key: 'host', count: 2 },
        { key: '', count: 1 },
        { key: 'web', count: 1 },
      ])
      const personGroups = await queryPagesGroupPageAsync(driver, { field: personField, tagId: 'tag-10' })
      assert.deepEqual(personGroups, [
        { key: 'user:acc_1', count: 2 },
        { key: '', count: 1 },
        { key: 's1', count: 1 },
      ])

      // Flat equality filter on multi-select & person (both user:id and agent sessionId) pushes down via tag_group_values
      const multiWebRows = await queryPagesListPageAsync(driver, {
        tagId: 'tag-10',
        filter: { [multiField]: 'web' },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(multiWebRows)
      assert.deepEqual(multiWebRows.rows.map((r) => r.id), ['p1'])

      const personAccRows = await queryPagesListPageAsync(driver, {
        tagId: 'tag-10',
        filter: { [personField]: 'user:acc_1' },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(personAccRows)
      assert.deepEqual(personAccRows.rows.map((r) => r.id), ['p2', 'p1'])

      const personAgentRows = await queryPagesListPageAsync(driver, {
        tagId: 'tag-10',
        filter: { [personField]: 's1' },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(personAgentRows)
      assert.deepEqual(personAgentRows.rows.map((r) => r.id), ['p1'])

      // $tree is_empty / eq / neq on person pushes down via tag_group_values; raw name filter safely falls back to null
      const personEmptyRows = await queryPagesListPageAsync(driver, {
        tagId: 'tag-10',
        filter: {
          $tree: {
            kind: 'group',
            combinator: 'and',
            children: [{ kind: 'rule', field: personField, op: 'is_empty', value: '' }],
          },
        },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(personEmptyRows)
      assert.deepEqual(personEmptyRows.rows.map((r) => r.id), ['p3'])

      const personNeqRows = await queryPagesListPageAsync(driver, {
        tagId: 'tag-10',
        filter: {
          $tree: {
            kind: 'group',
            combinator: 'and',
            children: [{ kind: 'rule', field: personField, op: 'neq', value: 'user:acc_1' }],
          },
        },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(personNeqRows)
      assert.deepEqual(personNeqRows.rows.map((r) => r.id), ['p3'])

      // Raw display name filter (without ':' canonical prefix) returns null for JS name-match fallback
      assert.equal(
        await queryPagesListPageAsync(driver, {
          tagId: 'tag-10',
          filter: { [personField]: '97' },
          sortField: 'updatedAt',
          sortDir: 'desc',
          limit: 10,
          offset: 0,
        }),
        null,
      )

      // 6. Graceful fallback (returns null) for unsupported $tree or unknown columns
      assert.equal(
        await queryPagesListPageAsync(driver, {
          filter: { $tree: { op: 'and', rules: [] } },
          sortField: 'updatedAt',
          sortDir: 'desc',
          limit: 10,
          offset: 0,
        }),
        null,
      )
      assert.equal(
        await queryPagesListPageAsync(driver, {
          sortField: 'createdBy',
          sortDir: 'desc',
          limit: 10,
          offset: 0,
        }),
        null,
      )

      // 7. FTS5 update/delete trigger sync & synced editor_content body search
      db.prepare(`UPDATE pages SET title = '全新检索词 Alpha99' WHERE id = 'p2'`).run()
      const updatedFts = await queryPagesListPageAsync(driver, {
        q: 'Alpha99',
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(updatedFts)
      assert.deepEqual(updatedFts.rows.map((r) => r.id), ['p2'])

      // CJK 3+ char FTS5 trigram search on title
      const cjkTitleFts = await queryPagesListPageAsync(driver, {
        q: '多维表格',
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(cjkTitleFts)
      assert.deepEqual(cjkTitleFts.rows.map((r) => r.id), ['p1'])

      // Synced editor_content body search via FTS5 trigram trigger
      db.prepare(
        `INSERT INTO editor_content (collection, record_id, body, updated_at, version)
         VALUES ('/pages', 'p3', '这是一段包含量子计算架构设计的正文内容', 5000, 1)`,
      ).run()
      const bodyFts = await queryPagesListPageAsync(driver, {
        q: '量子计算',
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(bodyFts)
      assert.deepEqual(bodyFts.rows.map((r) => r.id), ['p3'])

      // 8. $tree filter tree SQL pushdown (AND/OR groups, contains, gt, tag, tag::pack::field)
      const treeRes = await queryPagesListPageAsync(driver, {
        filter: {
          $tree: {
            kind: 'group',
            combinator: 'or',
            children: [
              { kind: 'rule', id: 'r1', field: 'title', op: 'contains', value: '粘贴' },
              {
                kind: 'group',
                id: 'g2',
                combinator: 'and',
                children: [
                  { kind: 'rule', id: 'r2', field: 'tag::tag-10::项目', op: 'eq', value: 'Cordis' },
                  { kind: 'rule', id: 'r3', field: 'tag::tag-10::+', op: 'gt', value: '500' },
                ],
              },
            ],
          },
        },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(treeRes)
      assert.deepEqual(treeRes.rows.map((r) => r.id), ['p3', 'p1'])

      // 9. $treeRoot SQL pushdown: p3 has parent p1 -> hidden in root list unless p1 is excluded or search matches p3
      const rootRes = await queryPagesListPageAsync(driver, {
        filter: { $treeRoot: 'parentId' },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(rootRes)
      assert.deepEqual(rootRes.rows.map((r) => r.id), ['p2', 'p1'])

      // When RBAC ids exclude p1, p3 is promoted to root in SQL
      const promotedRootRes = await queryPagesListPageAsync(driver, {
        ids: ['p2', 'p3'],
        filter: { $treeRoot: 'parentId' },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(promotedRootRes)
      assert.deepEqual(promotedRootRes.rows.map((r) => r.id), ['p2', 'p3'])

      // Search in tree mode promotes matching child p3 whose parent p1 doesn't match
      const searchTreeRes = await queryPagesListPageAsync(driver, {
        q: '数据库块',
        filter: { $treeRoot: 'parentId' },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(searchTreeRes)
      assert.deepEqual(searchTreeRes.rows.map((r) => r.id), ['p3'])

      // 10. Keyset cursor pagination ($cursor)
      const cursorPage = await queryPagesListPageAsync(driver, {
        filter: { $cursor: { value: 5000, id: 'p2' } },
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(cursorPage)
      assert.deepEqual(cursorPage.rows.map((r) => r.id), ['p3', 'p1'])
    } finally {
      db.close()
    }
  })

  it('PagesStore.create uses O(1) ID existence check and syncs FTS5 automatically', async () => {
    const dir = makeTempDir()
    const driver = new SqliteAsyncDriver({ path: join(dir, '.biu/biu.sqlite') })
    try {
      const store = new PagesStore(
        {
          resolve: (rel) => join(dir, rel),
          read: async () => '',
          write: async () => undefined,
          list: async () => [],
        },
        join(dir, 'assets'),
        undefined,
        driver,
      )
      const p1 = await store.create({ title: 'First Page Sync' })
      const p2 = await store.create({ title: 'Second Page Sync', parentId: p1.id })

      const page = await store.listPage({
        q: 'Second',
        sortField: 'updatedAt',
        sortDir: 'desc',
        limit: 10,
        offset: 0,
      })
      assert.ok(page)
      assert.equal(page.total, 1)
      assert.equal(page.rows[0]?.id, p2.id)
      assert.equal(page.rows[0]?.parentId, p1.id)
    } finally {
      await driver.close()
    }
  })
})
