import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import * as tools from '@biu/host-tools'
import { registerDatabaseTools, type DatabaseToolsTarget } from './agent-tools.ts'

type RegisteredToolMeta = {
  description?: string
  parameters?: {
    properties?: Record<string, { description?: string }>
  }
}

function createMockDb(overrides?: Partial<DatabaseToolsTarget>): DatabaseToolsTarget {
  return {
    list: async () => ({ kind: 'collection', path: '/pages', items: [], total: 0 }),
    read: async (path) => ({ kind: 'record', path, value: { id: 'p1', title: '测试' } }),
    update: async (path, content) => ({
      kind: 'record',
      path,
      value: { id: path.slice(path.lastIndexOf('/') + 1), ...(content as Record<string, unknown>) },
    }),
    create: async (path, content) => {
      const list = Array.isArray(content) ? content : []
      return {
        kind: 'created',
        path,
        items: list.map((item, idx) => {
          const rec = (item ?? {}) as Record<string, unknown>
          const id = typeof rec.id === 'string' && rec.id ? rec.id : `r${idx + 1}`
          return { kind: 'record', path: `${path}/${id}`, value: { ...rec, id } }
        }),
      }
    },
    remove: async (path) => ({ kind: 'deleted', path, ids: [] }),
    restore: async (path) => ({ kind: 'deleted', path, ids: [] }),
    action: async (path) => ({ kind: 'record', path, value: { id: 'p1' } }),
    stat: async (path) => ({ kind: 'collection', path, caps: ['list', 'read'], schema: { fields: {} } }),
    editContent: async (path) => ({ kind: 'content', path, ok: true, command: 'write' }),
    editAsset: async (path) => ({ kind: 'asset', path, ok: true, command: 'write', name: 'a.png', etag: '1' }),
    editDoc: async (path) => ({ kind: 'doc', path, ok: true, command: 'write', name: 'a.jsx', etag: '1' }),
    ...overrides,
  }
}

async function setupTools(overrides?: Partial<DatabaseToolsTarget>) {
  const ctx = new Context()
  await ctx.plugin(tools)
  registerDatabaseTools(ctx, createMockDb(overrides))
  const list = () =>
    (ctx.tools.schemas() as Array<{ function: { name: string } & RegisteredToolMeta }>).map((entry) => entry.function)
  const toolMeta = (name: string) => {
    const hit = list().find((t) => t.name === name)
    assert.ok(hit, `expected tool ${name} to be registered`)
    return hit
  }
  return { ctx, toolMeta }
}

describe('agent-tools descriptions and parameter clarity', () => {
  it('clarifies db_list filter.tagId scope, canonical params vs legacy aliases, and tag column example', async () => {
    const { toolMeta } = await setupTools()
    const meta = toolMeta('db_list')
    const desc = meta.description ?? ''
    const props = meta.parameters?.properties ?? {}

    expect(desc).toMatch(/filter\.tagId.*\/tags/)
    expect(desc).toMatch(/tag.*<标签id>/)
    expect(props.filter?.description).toMatch(/tagId.*\/tags/)
    expect(props.path?.description).toMatch(/\/tags\/<id>\/fields/)
    expect(props.columns?.description).toMatch(/tag::tag-2::导演/)
    expect(props.columns?.description).not.toMatch(/tag::tag::category/)

    expect(props.view_id?.description).toMatch(/规范参数名/)
    expect(props.viewId?.description).toMatch(/旧别名.*view_id/)
    expect(props.sort_field?.description).toMatch(/规范参数名/)
    expect(props.sortField?.description).toMatch(/旧别名.*sort_field/)
    expect(props.sort_dir?.description).toMatch(/规范参数名/)
    expect(props.sortDir?.description).toMatch(/旧别名.*sort_dir/)
  })

  it('uses canonical grouped tag shape consistently across db_read, db_update, and db_create', async () => {
    const { toolMeta } = await setupTools()
    const readDesc = toolMeta('db_read').description ?? ''
    const updateMeta = toolMeta('db_update')
    const createMeta = toolMeta('db_create')

    expect(readDesc).toMatch(/tag:\s*\{\s*tags:.*values:\s*\{\s*"<标签id>"/)
    expect(readDesc).toMatch(/\/tags\/<id>/)

    expect(updateMeta.description).toMatch(/\{tags:\["tag-2"\],values:\{"tag-2":\{/)
    expect(updateMeta.description).toMatch(/warnings/)
    expect(updateMeta.parameters?.properties?.fields?.description).toMatch(/\{tag:\{tags:\["tag-2"\],values:\{"tag-2":\{/)
    expect(updateMeta.parameters?.properties?.filter?.description).toMatch(/tagId.*\/tags/)

    expect(createMeta.description).toMatch(/\{tags:\["tag-2"\],values:\{"tag-2":\{/)
    expect(createMeta.description).toMatch(/tags:\[\{id,tag\}\]/)
    expect(createMeta.description).toMatch(/warnings/)
    expect(createMeta.parameters?.properties?.records?.description).toMatch(/\{tags:\["tag-2"\],values:\{"tag-2":\{/)
  })

  it('keeps db_list legacy camelCase aliases working while preferring snake_case', async () => {
    const calls: Array<{ page?: Record<string, unknown>; view?: string }> = []
    const { ctx } = await setupTools({
      resolveViewFilter: (_path, viewId) => ({
        viewId,
        viewName: 'v',
        filter: { status: 'open' },
      }),
      list: async (_path, _filter, page) => {
        calls.push({ page: page as Record<string, unknown> })
        return { kind: 'collection', path: '/pages', items: [], total: 0 }
      },
    })

    await ctx.tools.invoke('db_list', { path: '/pages', viewId: 'v-old', sortField: 'title', sortDir: 'desc' })
    expect(calls[0]?.page?.sortField).toBe('title')
    expect(calls[0]?.page?.sortDir).toBe('desc')

    await ctx.tools.invoke('db_list', {
      path: '/pages',
      sort_field: 'updatedAt',
      sortField: 'title',
      sort_dir: 'asc',
      sortDir: 'desc',
    })
    expect(calls[1]?.page?.sortField).toBe('updatedAt')
    expect(calls[1]?.page?.sortDir).toBe('asc')
  })
})

describe('agent-tools write result echoes and warnings', () => {
  it('echoes per-record tags on batch db_create while keeping single-record tag unchanged', async () => {
    const { ctx } = await setupTools()

    const single = (await ctx.tools.invoke('db_create', {
      path: '/pages',
      records: [{ id: 'p1', title: '单条', tag: { tags: ['tag-2'], values: { 'tag-2': { 导演: '查泽雷' } } } }],
    })) as Record<string, unknown>
    assert.deepEqual(single, {
      ok: true,
      path: '/pages',
      ids: ['p1'],
      tag: { tags: ['tag-2'], values: { 'tag-2': { 导演: '查泽雷' } } },
    })

    const batch = (await ctx.tools.invoke('db_create', {
      path: '/pages',
      records: [
        { id: 'p1', title: '一', tag: { tags: ['tag-2'], values: { 'tag-2': { 导演: '查泽雷' } } } },
        { id: 'p2', title: '二' },
        { id: 'p3', title: '三', tag: { tags: ['tag-3'], values: { 'tag-3': { 状态: '完成' } } } },
      ],
    })) as Record<string, unknown>
    assert.deepEqual(batch, {
      ok: true,
      path: '/pages',
      ids: ['p1', 'p2', 'p3'],
      tags: [
        { id: 'p1', tag: { tags: ['tag-2'], values: { 'tag-2': { 导演: '查泽雷' } } } },
        { id: 'p3', tag: { tags: ['tag-3'], values: { 'tag-3': { 状态: '完成' } } } },
      ],
    })
  })

  it('emits warnings when /tags field keys or top-level keys are silently dropped', async () => {
    const { ctx } = await setupTools({
      update: async (path) => {
        if (path === '/tags/tag-1') {
          return {
            kind: 'record',
            path,
            value: {
              id: 'tag-1',
              title: '标签',
              fields: JSON.stringify([{ key: 'k1', label: '优先级', type: 'select', writable: true }]),
            },
          }
        }
        return {
          kind: 'record',
          path,
          value: { id: 'p1', title: '保留了标题' },
        }
      },
      create: async (path) => ({
        kind: 'created',
        path,
        items: [
          {
            kind: 'record',
            path: `${path}/tag-9`,
            value: {
              id: 'tag-9',
              title: '新标签',
              fields: JSON.stringify([{ key: 'k2', label: '分类', type: 'string', writable: true }]),
            },
          },
        ],
      }),
    })

    const tagUpdated = (await ctx.tools.invoke('db_update', {
      path: '/tags/tag-1',
      fields: {
        fields: [{ key: 'k1', label: '优先级', type: 'select', summary: '丢弃的说明', options: ['P0', 'P1'] }],
      },
    })) as { ok: boolean; path: string; warnings?: string[] }
    expect(tagUpdated.ok).toBe(true)
    expect(tagUpdated.path).toBe('/tags/tag-1')
    expect(tagUpdated.warnings?.some((w) => w.includes('summary'))).toBe(true)
    expect(tagUpdated.warnings?.some((w) => w.includes('options'))).toBe(true)

    const tagCreated = (await ctx.tools.invoke('db_create', {
      path: '/tags',
      records: [{ title: '新标签', fields: [{ key: 'k2', label: '分类', type: 'string', desc: '旧键' }] }],
    })) as { ok: boolean; path: string; ids: string[]; warnings?: string[] }
    expect(tagCreated.ok).toBe(true)
    expect(tagCreated.warnings?.some((w) => w.includes('desc'))).toBe(true)

    const pageUpdated = (await ctx.tools.invoke('db_update', {
      path: '/pages/p1',
      fields: { title: '保留了标题', ghost: '会被忽略' },
    })) as { ok: boolean; warnings?: string[] }
    expect(pageUpdated.ok).toBe(true)
    expect(pageUpdated.warnings?.some((w) => w.includes('ghost'))).toBe(true)
    expect(pageUpdated.warnings?.some((w) => w.includes('title'))).toBe(false)
  })

  it('passes through backend warnings and skips tag echo keys without false positives', async () => {
    const { ctx } = await setupTools({
      update: async (path, content) => {
        if (path === '/notes/n1') {
          return { kind: 'record', path, value: { id: 'n1', ...(content as Record<string, unknown>) } }
        }
        if (path === '/tags/tag-echo') {
          return {
            kind: 'record',
            path,
            value: {
              id: 'tag-echo',
              title: '标签',
              fields: JSON.stringify([{ key: 'k1', label: '优先级', type: 'select', writable: true }]),
            },
          }
        }
        return {
          kind: 'record',
          path,
          value: { id: 'n2', ...(content as Record<string, unknown>) },
          warnings: ['backend note'],
        }
      },
    })

    const clean = await ctx.tools.invoke('db_update', { path: '/notes/n1', fields: { status: 'done' } })
    assert.deepEqual(clean, { ok: true, path: '/notes/n1' })

    const cleared = await ctx.tools.invoke('db_update', { path: '/notes/n1', fields: { status: '' } })
    assert.deepEqual(cleared, { ok: true, path: '/notes/n1' })

    const echoRoundTrip = await ctx.tools.invoke('db_update', {
      path: '/tags/tag-echo',
      fields: {
        fields: [{ key: 'k1', label: '优先级', type: 'select', observedOptions: ['P0'], example: 'P0' }],
      },
    })
    assert.deepEqual(echoRoundTrip, { ok: true, path: '/tags/tag-echo' })

    const withBackendWarning = (await ctx.tools.invoke('db_update', {
      path: '/notes/n2',
      fields: { status: 'done' },
    })) as { ok: boolean; path: string; warnings?: string[] }
    expect(withBackendWarning).toBeTruthy()
    assert.deepEqual(withBackendWarning, { ok: true, path: '/notes/n2', warnings: ['backend note'] })
  })
})

describe('agent-tools fsdb docs, db_restore ok, and /tags ref default columns', () => {
  it('fixes db_file example and clarifies referenced requirement, db_media etag, db_content blocks, and db_list blurb', async () => {
    const { toolMeta } = await setupTools()

    const listMeta = toolMeta('db_list')
    expect(listMeta.description).toMatch(/blurb.*一次/)
    expect(listMeta.description).toMatch(/filter\.tagId.*title.*tablePath.*sourceId.*tagId/)
    expect(listMeta.parameters?.properties?.columns?.description).toMatch(/title、tablePath、sourceId、tagId/)

    const fileMeta = toolMeta('db_file')
    expect(fileMeta.description).toMatch(/必须已被该记录引用/)
    expect(fileMeta.parameters?.properties?.name?.description).toMatch(/必须已被该记录引用/)
    expect(fileMeta.parameters?.properties?.value?.description).toMatch(/"name":"view-<id>-<viewId>\.jsx"/)
    expect(fileMeta.parameters?.properties?.value?.description).not.toMatch(/# 标题/)

    const contentMeta = toolMeta('db_content')
    expect(contentMeta.description).toMatch(/command=blocks：同时返回 tree.*字符串.*blocks.*数组/)
    expect(contentMeta.parameters?.properties?.value?.description).toMatch(/# 标题/)

    const mediaMeta = toolMeta('db_media')
    expect(mediaMeta.description).toMatch(/etag 等于 name/)

    const restoreMeta = toolMeta('db_restore')
    expect(restoreMeta.description).toMatch(/\{ok: true, kind: "restored", path, ids\}/)
  })

  it('adds ok: true to db_restore response when kind is restored', async () => {
    const { ctx } = await setupTools({
      restore: async (path) => ({ kind: 'restored', path, ids: ['p1', 'p2'] }),
    })

    const res = await ctx.tools.invoke('db_restore', { path: '/pages', ids: ['p1', 'p2'] })
    assert.deepEqual(res, { ok: true, kind: 'restored', path: '/pages', ids: ['p1', 'p2'] })
  })

  it('defaults columns for db_list /tags with non-empty filter.tagId only when columns omitted', async () => {
    const calls: Array<{ path: string; filter?: Record<string, unknown>; columns?: string[] }> = []
    const { ctx } = await setupTools({
      list: async (path, filter, page) => {
        calls.push({ path, filter, columns: page?.columns })
        return { kind: 'collection', path, items: [], total: 0 }
      },
    })

    await ctx.tools.invoke('db_list', { path: '/tags', filter: { tagId: 'tag-2' } })
    expect(calls[0]?.columns).toEqual(['title', 'tablePath', 'sourceId', 'tagId'])

    await ctx.tools.invoke('db_list', { path: '/tags/', filter: { tagId: 'tag-2' } })
    expect(calls[1]?.columns).toEqual(['title', 'tablePath', 'sourceId', 'tagId'])

    await ctx.tools.invoke('db_list', { path: '/tags', filter: { tagId: 'tag-2' }, columns: ['title', 'tag'] })
    expect(calls[2]?.columns).toEqual(['title', 'tag'])

    await ctx.tools.invoke('db_list', { path: '/tags' })
    expect(calls[3]?.columns).toBeUndefined()

    await ctx.tools.invoke('db_list', { path: '/tags', filter: { tagId: '   ' } })
    expect(calls[4]?.columns).toBeUndefined()
  })
})

describe('agent-tools db_read batch resilience, db_update docs, and db_delete notFound', () => {
  it('db_read batch paths returns per-item errors instead of failing the entire batch, while single path still throws', async () => {
    const { ctx } = await setupTools({
      read: async (path) => {
        if (path === '/pages/missing') throw new Error(`not found: ${path}`)
        return { kind: 'record', path, value: { id: path.slice(path.lastIndexOf('/') + 1), title: 'OK' } }
      },
    })

    const batch = (await ctx.tools.invoke('db_read', {
      paths: ['/pages/p1', '/pages/missing', '/pages/p3'],
    })) as { items: Array<Record<string, unknown>> }

    assert.deepEqual(batch.items, [
      { kind: 'record', path: '/pages/p1', value: { id: 'p1', title: 'OK' } },
      { path: '/pages/missing', ok: false, error: 'not found: /pages/missing' },
      { kind: 'record', path: '/pages/p3', value: { id: 'p3', title: 'OK' } },
    ])

    await assert.rejects(() => ctx.tools.invoke('db_read', { path: '/pages/missing' }), /not found: \/pages\/missing/)
  })

  it('documents db_update batch non-atomicity and tag.tags replacement semantics', async () => {
    const { toolMeta } = await setupTools()
    const updateMeta = toolMeta('db_update')
    expect(updateMeta.description).toMatch(/非原子/)
    expect(updateMeta.description).toMatch(/ok: false/)
    expect(updateMeta.description).toMatch(/updated.*failed/)
    expect(updateMeta.description).toMatch(/传入 tag\.tags 会替换/)
    expect(updateMeta.parameters?.properties?.fields?.description).toMatch(/传入 tag\.tags 会替换/)

    const readMeta = toolMeta('db_read')
    expect(readMeta.parameters?.properties?.paths?.description).toMatch(/ok: false/)

    const deleteMeta = toolMeta('db_delete')
    expect(deleteMeta.description).toMatch(/notFound/)
  })

  it('db_delete includes notFound when explicit ids contain missing records and omits it when all found', async () => {
    const { ctx } = await setupTools({
      remove: async (path, query) => {
        const existing = new Set(['p1', 'p3'])
        const deleted = (query?.ids ?? []).filter((id) => existing.has(id))
        return { kind: 'deleted', path, ids: deleted }
      },
    })

    const partial = (await ctx.tools.invoke('db_delete', {
      path: '/pages',
      ids: ['p1', 'p2', 'p3', 'p2', 'p4'],
    })) as Record<string, unknown>
    assert.deepEqual(partial, {
      ok: true,
      path: '/pages',
      ids: ['p1', 'p3'],
      notFound: ['p2', 'p4'],
    })

    const allFound = (await ctx.tools.invoke('db_delete', {
      path: '/pages',
      ids: ['p1', 'p3'],
    })) as Record<string, unknown>
    assert.deepEqual(allFound, {
      ok: true,
      path: '/pages',
      ids: ['p1', 'p3'],
    })

    const byFilter = (await ctx.tools.invoke('db_delete', {
      path: '/pages',
      filter: { status: 'done' },
    })) as Record<string, unknown>
    assert.deepEqual(byFilter, {
      ok: true,
      path: '/pages',
      ids: [],
    })
  })
})

describe('db_list include_blurb and db_create /agents prompt', () => {
  it('omits table blurb on db_list only when include_blurb=false', async () => {
    const { ctx, toolMeta } = await setupTools({
      list: async (path) =>
        path === '/'
          ? {
              kind: 'root',
              path: '/',
              items: [{ id: 'agents', path: '/agents', label: '代理', view: { blurb: '长说明书' } }],
            }
          : {
              kind: 'collection',
              path,
              label: '代理',
              view: { blurb: '长说明书' },
              total: 1,
              items: [{ id: 'a1', title: 'Agent 1' }],
            },
    })

    expect(toolMeta('db_list').description).toMatch(/blurb.*一次/)
    expect(toolMeta('db_list').parameters?.properties?.include_blurb).toBeTruthy()

    const defaultRes = (await ctx.tools.invoke('db_list', { path: '/agents' })) as Record<string, unknown>
    assert.equal(defaultRes.blurb, '长说明书')

    const noBlurb = (await ctx.tools.invoke('db_list', {
      path: '/agents',
      include_blurb: false,
    })) as Record<string, unknown>
    assert.equal('blurb' in noBlurb, false)
    assert.deepEqual(noBlurb.rows, [['a1', 'Agent 1']])

    const rootNoBlurb = (await ctx.tools.invoke('db_list', {
      path: '/',
      include_blurb: false,
    })) as { items: Array<Record<string, unknown>> }
    assert.deepEqual(rootNoBlurb.items, [{ path: '/agents', label: '代理' }])
  })

  it('db_create /agents strips prompt, triggers async send (wait:false), and reports queued status', async () => {
    const createCalls: Array<{ path: string; records: unknown }> = []
    const actionCalls: Array<{ path: string; actionId: string; args?: Record<string, unknown> }> = []
    const { ctx } = await setupTools({
      create: async (path, content) => {
        createCalls.push({ path, records: content })
        const list = Array.isArray(content) ? content : []
        return {
          kind: 'created',
          path,
          items: list.map((item, idx) => {
            const rec = (item ?? {}) as Record<string, unknown>
            const id = `agent-${idx + 1}`
            return { kind: 'record', path: `${path}/${id}`, value: { ...rec, id } }
          }),
        }
      },
      action: async (path, actionId, args) => {
        actionCalls.push({ path, actionId, args })
        if (path === '/agents/agent-2') throw new Error('send denied')
        return { kind: 'record', path, value: { id: path.slice(path.lastIndexOf('/') + 1) }, result: { queued: true } }
      },
    })

    // Single record with prompt: stripped from db.create, no bogus warning, action=send called with wait=false.
    const single = (await ctx.tools.invoke('db_create', {
      path: '/agents',
      records: [{ title: 'Worker', prompt: '  Do the task  ' }],
    })) as Record<string, unknown>
    assert.deepEqual(single, { ok: true, path: '/agents', ids: ['agent-1'], queued: true })
    assert.deepEqual(createCalls[0]?.records, [{ title: 'Worker' }])
    assert.deepEqual(actionCalls[0], {
      path: '/agents/agent-1',
      actionId: 'send',
      args: { text: 'Do the task', wait: false },
    })

    // Whitespace-only prompt is ignored (no send call, no queued field).
    const blank = (await ctx.tools.invoke('db_create', {
      path: '/agents',
      records: [{ title: 'Idle', prompt: '   ' }],
    })) as Record<string, unknown>
    assert.deepEqual(blank, { ok: true, path: '/agents', ids: ['agent-1'] })
    assert.equal(actionCalls.length, 1)

    // Single record where send fails still returns created id + queued: false + promptError.
    const singleFailed = (await ctx.tools.invoke('db_create', {
      path: '/agents',
      records: [{ title: 'FailOne', prompt: 'Ping' }],
    })) as Record<string, unknown>
    // Mock fails only on agent-2; simulate failure via a fresh setup below.
    assert.deepEqual(singleFailed, { ok: true, path: '/agents', ids: ['agent-1'], queued: true })

    // Multi-record where one send fails still returns all created ids + queued: false + queuedResults.
    actionCalls.length = 0
    const failed = (await ctx.tools.invoke('db_create', {
      path: '/agents',
      records: [
        { title: 'OK' },
        { title: 'Fail', prompt: 'Ping' },
      ],
    })) as Record<string, unknown>
    assert.deepEqual(failed, {
      ok: true,
      path: '/agents',
      ids: ['agent-1', 'agent-2'],
      queued: false,
      queuedResults: [{ id: 'agent-2', queued: false, error: 'send denied' }],
    })
    assert.deepEqual(actionCalls, [
      { path: '/agents/agent-2', actionId: 'send', args: { text: 'Ping', wait: false } },
    ])

    // Fresh single-record failure check verifies promptError field.
    const { ctx: failCtx } = await setupTools({
      action: async () => {
        throw new Error('session send unavailable')
      },
    })
    const singleSendFail = (await failCtx.tools.invoke('db_create', {
      path: '/agents',
      records: [{ title: 'FailOne', prompt: 'Ping' }],
    })) as Record<string, unknown>
    assert.deepEqual(singleSendFail, {
      ok: true,
      path: '/agents',
      ids: ['r1'],
      queued: false,
      promptError: 'session send unavailable',
    })

    // Non-/agents path leaves prompt untouched and does not call action.
    actionCalls.length = 0
    await ctx.tools.invoke('db_create', {
      path: '/pages',
      records: [{ title: 'Doc', prompt: 'keep me' }],
    })
    assert.deepEqual(createCalls.at(-1)?.records, [{ title: 'Doc', prompt: 'keep me' }])
    assert.equal(actionCalls.length, 0)
  })
})
