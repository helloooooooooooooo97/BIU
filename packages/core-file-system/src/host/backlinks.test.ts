import { describe, it, vi } from 'vitest'
import assert from 'node:assert/strict'
import { writeEditorContent } from '@biu/host-storage/editor-content'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { queryRecordBacklinks, type BacklinksQueryHost } from './backlinks.ts'
import { TagStore } from './tags-store.ts'
import { tagsCollection } from './tags-collection.ts'

function createHarness(hiddenIds = new Set<string>()) {
  const store = new TagStore().open(':memory:')
  const db = store.ensure()
  const now = Date.now()

  const pages = new Map<string, DbRecord>()
  const addPage = (id: string, title: string, opts?: { parentId?: string; dependsOn?: string[]; notes?: string; emoji?: string }) => {
    const row: DbRecord = {
      id,
      title,
      parentId: opts?.parentId ?? null,
      dependsOn: opts?.dependsOn ?? [],
      emoji: opts?.emoji ?? '',
      createdAt: now,
      updatedAt: now,
    }
    pages.set(id, row)
    db.prepare(
      `INSERT OR REPLACE INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, title, opts?.parentId ?? null, JSON.stringify(opts?.dependsOn ?? []), opts?.emoji ?? '', now, now)
    if (opts?.notes !== undefined) {
      writeEditorContent(db, '/pages', id, opts.notes)
    }
  }

  const pagesSpec: CollectionSpec = {
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      fields: {
        title: { type: 'string', label: '标题' },
        parentId: { type: 'ref', label: '父页面' },
        dependsOn: { type: 'multi-ref', label: '依赖' },
      },
    },
    list: (q) => {
      const all = [...pages.values()]
      if (!q?.ids?.length) return all
      const want = new Set(q.ids)
      return all.filter((item) => want.has(String(item.id)))
    },
    get: (id) => pages.get(id) ?? null,
  }

  const tagsSpec = tagsCollection(store, () => [
    { path: '/pages', label: '页面', id: 'pages' },
    { path: '/tags', label: '标签', id: 'tags' },
  ])

  const specs = new Map<string, CollectionSpec>([
    ['/pages', pagesSpec],
    ['/tags', tagsSpec],
  ])

  const host: BacklinksQueryHost = {
    tags: store,
    collection: (pathOrId) => specs.get(pathOrId),
    collectionsList: () => [...specs.values()],
    visibleRecords: (_collection, rows) => rows.filter((row) => !hiddenIds.has(String(row.id ?? ''))),
    assertLiveRecord: (spec, id) => {
      if (store.isDeleted(spec.path, id)) throw new Error(`unknown record: ${spec.path}/${id}`)
      if (hiddenIds.has(id)) throw new Error('forbidden')
    },
  }

  return { store, db, host, addPage }
}

describe('queryRecordBacklinks', () => {
  it('returns mentions (with live projected labels) and structured field relations for a Page, excluding self and trash', async () => {
    const { store, host, addPage } = createHarness()

    store.upsert(
      {
        id: 'fish',
        label: '鱼获',
        fields: [
          { key: 'island', type: 'ref', label: '所属小岛' },
          { key: 'related', type: 'multi-ref', label: '关联文档' },
        ],
      },
      '在标签笔记里也提到了 [@ id="page/p-target"]。',
    )

    addPage('p-target', '架构设计方案', {
      notes: '自引用 [@ id="page/p-target"] 不应出现在反向引用中。',
    })
    addPage('p-mention', '周报 W50', {
      notes: '本周重点推进 [@ id="page/p-target"]，同时整理 [@ id="tag/fish"] 字段规范。',
    })
    addPage('p-child', '子任务 A', { parentId: 'p-target' })
    addPage('p-dep', '实现任务 B', { dependsOn: ['p-target'] })
    addPage('p-tag-ref', '小岛记录 C')
    store.writeRecordTag(
      '/pages',
      'p-tag-ref',
      { tags: ['fish'], values: { fish: { island: 'p-target', related: ['p-target', 'p-other'] } } },
      '小岛记录 C',
    )
    addPage('p-trashed', '回收站页面', {
      dependsOn: ['p-target'],
      notes: '已删页面的 [@ id="page/p-target"] 引用',
    })
    store.markDeleted('/pages', 'p-trashed')

    const res = await queryRecordBacklinks(host, '/pages/p-target')
    assert.equal(res.path, '/pages/p-target')

    // Mentions: p-mention + tag/fish (not p-target self, not p-trashed)
    assert.equal(res.mentions.length, 2)
    assert.deepEqual(
      res.mentions.map((m) => `${m.sourceCollection}/${m.sourceId}`).sort(),
      ['/pages/p-mention', '/tags/fish'],
    )
    const weekly = res.mentions.find((m) => m.sourceId === 'p-mention')
    assert.ok(weekly)
    assert.equal(weekly!.sourceTitle, '周报 W50')
    assert.match(weekly!.snippets[0]?.text ?? '', /\[@ id="page\/p-target" label="架构设计方案"\]/)
    assert.match(weekly!.snippets[0]?.text ?? '', /\[@ id="tag\/fish" label="鱼获"\]/)

    // Relations: parentId (p-child), dependsOn (p-dep), tag::fish::island + tag::fish::related (p-tag-ref), NOT p-trashed
    assert.equal(res.relations.length, 4)
    assert.deepEqual(
      res.relations.map((r) => `${r.sourceId}:${r.fieldKey}:${r.fieldLabel}`).sort(),
      [
        'p-child:parentId:父页面',
        'p-dep:dependsOn:依赖',
        'p-tag-ref:tag::fish::island:所属小岛',
        'p-tag-ref:tag::fish::related:关联文档',
      ],
    )
    assert.deepEqual(res.counts, { mentions: 2, relations: 4, total: 6 })
  })

  it('distinguishes inline @tag mentions from stamped tag records', async () => {
    const { store, host, addPage } = createHarness()
    store.upsert({ id: 'fish', label: '鱼获', fields: [] })
    addPage('p-stamped', '已贴标记录', { notes: '普通正文，未 @ 提及标签' })
    store.writeRecordTag('/pages', 'p-stamped', { tags: ['fish'], values: {} }, '已贴标记录')
    addPage('p-discussed', '讨论文档', { notes: '我们在讨论 [@ id="tag/fish"] 的字段设计' })

    const res = await queryRecordBacklinks(host, '/tags/fish')
    assert.equal(res.mentions.length, 1)
    assert.equal(res.mentions[0]?.sourceId, 'p-discussed')
    assert.equal(res.relations.length, 0)
    assert.deepEqual(res.counts, { mentions: 1, relations: 0, total: 1 })
  })

  it('enforces RBAC visibility on both backlink sources and snippet title projection', async () => {
    const hidden = new Set(['p-secret-src', 'p-secret-other'])
    const { host, addPage } = createHarness(hidden)
    addPage('p-target', '公开目标页')
    addPage('p-secret-other', '绝密标题')
    addPage('p-secret-src', '私密来源页', {
      dependsOn: ['p-target'],
      notes: '私密提及 [@ id="page/p-target"]',
    })
    addPage('p-public-src', '公开来源页', {
      notes: '公开提及 [@ id="page/p-target"] 以及 [@ id="page/p-secret-other"]',
    })

    const res = await queryRecordBacklinks(host, '/pages/p-target')
    assert.equal(res.mentions.length, 1)
    assert.equal(res.mentions[0]?.sourceId, 'p-public-src')
    assert.equal(res.relations.length, 0)
    // Snippet must not leak the secret page title
    assert.doesNotMatch(res.mentions[0]?.snippets[0]?.text ?? '', /绝密标题/)
  })

  it('batches record_meta and tag lookups without N+1 editor_content or single-row deleted_at queries', async () => {
    const { store, db, host, addPage } = createHarness()

    // Seed 20 tags with notes and multiple ref/multi-ref fields
    for (let i = 0; i < 20; i += 1) {
      store.upsert(
        {
          id: `tag-${i}`,
          label: `标签 ${i}`,
          fields: [
            { key: 'refA', type: 'ref', label: '引用A' },
            { key: 'refB', type: 'multi-ref', label: '引用B' },
          ],
        },
        i === 0 ? '标签正文提及 [@ id="page/p-hub"]' : `普通标签说明 ${i}`,
      )
    }

    addPage('p-hub', '核心枢纽文档')
    for (let i = 0; i < 20; i += 1) {
      addPage(`p-src-${i}`, `来源页 ${i}`, {
        parentId: i % 3 === 0 ? 'p-hub' : undefined,
        dependsOn: i % 4 === 0 ? ['p-hub'] : [],
        notes: `关联 [@ id="page/p-hub"] 与 [@ id="tag/tag-${i % 5}"]`,
      })
      store.writeRecordMeta('/pages', `p-src-${i}`, { emoji: '📄' })
      if (i % 5 === 0) {
        store.writeRecordTag(
          '/pages',
          `p-src-${i}`,
          { tags: [`tag-${i}`], values: { [`tag-${i}`]: { refA: 'p-hub', refB: ['p-hub'] } } },
          `来源页 ${i}`,
        )
      }
      if (i === 19) {
        store.markDeleted('/pages', `p-src-${i}`)
      }
    }

    const executedSqls: string[] = []
    const countedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = target.prepare(sql)
            return new Proxy(stmt, {
              get(sTarget, sProp, sReceiver) {
                if (sProp === 'get' || sProp === 'all' || sProp === 'run') {
                  return (...args: unknown[]) => {
                    executedSqls.push(sql)
                    return (sTarget[sProp] as (...a: unknown[]) => unknown)(...args)
                  }
                }
                const val = Reflect.get(sTarget, sProp, sReceiver)
                return typeof val === 'function' ? val.bind(sTarget) : val
              },
            })
          }
        }
        const val = Reflect.get(target, prop, receiver)
        return typeof val === 'function' ? val.bind(target) : val
      },
    })
    const ensureSpy = vi.spyOn(store, 'ensure').mockReturnValue(countedDb)

    try {
      const res = await queryRecordBacklinks(host, '/pages/p-hub')
      assert.equal(res.mentions.length, 20) // 19 live pages + tag-0
      assert.ok(res.relations.length > 0)

      const editorContentSqls = executedSqls.filter((sql) => sql.includes('FROM editor_content')).length
      const singleDeletedSqls = executedSqls.filter((sql) =>
        sql.includes('SELECT deleted_at FROM record_meta WHERE collection = ? AND record_id = ?'),
      ).length
      const tagAttrSqls = executedSqls.filter((sql) => sql.includes('FROM tag_attr_index')).length

      assert.equal(editorContentSqls, 0, 'backlinks must not query editor_content for tag bodies')
      assert.equal(
        singleDeletedSqls,
        1,
        'only the target record assertLiveRecord checks single-row deleted_at; all backlink sources/mentions batch record_meta',
      )
      assert.equal(tagAttrSqls, 1, 'backlinks must batch all ref/multi-ref fields into 1 tag_attr_index query')
      assert.ok(executedSqls.length <= 15, `expected <= 15 batched SQLs on cold handle, got ${executedSqls.length}`)

      // Warm handle skips sqlite_master & tag schema list queries, staying <= 10 SQLs regardless of 20+ tags & pages
      executedSqls.length = 0
      const warmRes = await queryRecordBacklinks(host, '/pages/p-hub')
      assert.equal(warmRes.mentions.length, 20)
      assert.ok(executedSqls.length <= 10, `expected <= 10 batched SQLs on warm handle, got ${executedSqls.length}`)
    } finally {
      ensureSpy.mockRestore()
    }
  })
})
