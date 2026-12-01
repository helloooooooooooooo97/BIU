import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { DEFAULT_CHROME_PATH } from '@biu/type-file-system/ui'
import { DatabaseUiService, normalizeCollectionPath } from './database-ui.ts'

test('registrations own reused objects independently and disposal is idempotent', () => {
  const ui = new DatabaseUiService(new Context())
  const View = () => null
  const view = { id: 'custom', label: 'Custom', plugin: 'test', View, Row: View, Body: View }
  const tools = { filterAllLabel: '全部' }
  const chrome = { Title: View }
  const cases = [
    { add: () => ui.decorate('/pages', chrome), read: () => ui.chrome('/pages').Title },
    { add: () => ui.registerView('/pages', view), read: () => ui.views('/pages')[0] },
    { add: () => ui.registerRowView('*', view), read: () => ui.rowViews('/pages')[0] },
    { add: () => ui.registerContentView('/pages', view), read: () => ui.contentViews('/pages')[0] },
    { add: () => ui.registerDetailTools('/pages', tools), read: () => ui.detailTools('/pages').filterAllLabel },
  ]
  for (const { add, read } of cases) {
    const first = add()
    const second = add()
    const registered = read()
    second.dispose()
    assert.equal(read(), registered)
    const snapshot = read()
    second.dispose()
    assert.equal(read(), snapshot)
    first.dispose()
    assert.equal(read(), undefined)
  }
})

test('normalizeCollectionPath strips trailing slash', () => {
  assert.equal(normalizeCollectionPath('/plugins/'), '/plugins')
  assert.equal(normalizeCollectionPath('plugins'), '/plugins')
})

test('decorate merges cells; later layer wins; dispose restores', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  const NameA = () => null
  const NameB = () => null
  const Tags = () => null
  const first = ui.decorate('/plugins', { cells: { name: NameA, tags: Tags } })
  const second = ui.decorate('/plugins', { cells: { name: NameB } })
  assert.equal(ui.chrome('/plugins').cells?.name, NameB)
  assert.equal(ui.chrome('/plugins').cells?.tags, Tags)
  first.dispose()
  assert.equal(ui.chrome('/plugins').cells?.name, NameB)
  assert.equal(ui.chrome('/plugins').cells?.tags, undefined)
  second.dispose()
  assert.equal(ui.chrome('/plugins').cells?.name, undefined)
})

test('decorate merges DetailBar; later layer wins', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  const First = () => null
  const Second = () => null
  ui.decorate('/pages', { DetailBar: First })
  assert.equal(ui.chrome('/pages').DetailBar, First)
  ui.decorate('/pages', { DetailBar: Second })
  assert.equal(ui.chrome('/pages').DetailBar, Second)
})

test('decorate merges Properties; later layer wins', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  const First = ({ children }: { children: unknown }) => children
  const Second = ({ children }: { children: unknown }) => children
  ui.decorate('/pages', { Properties: First as never })
  assert.equal(ui.chrome('/pages').Properties, First)
  ui.decorate('/pages', { Properties: Second as never })
  assert.equal(ui.chrome('/pages').Properties, Second)
})

test('decorate merges DetailTools; later layer wins', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  const First = () => null
  const Second = () => null
  ui.decorate('/pages', { DetailTools: First })
  assert.equal(ui.chrome('/pages').DetailTools, First)
  ui.decorate('/pages', { DetailTools: Second })
  assert.equal(ui.chrome('/pages').DetailTools, Second)
})

test('decorate merges Actions; later layer wins', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  const First = () => null
  const Second = () => null
  ui.decorate('/plugins', { Actions: First })
  assert.equal(ui.chrome('/plugins').Actions, First)
  ui.decorate('/plugins', { Actions: Second })
  assert.equal(ui.chrome('/plugins').Actions, Second)
})

test('decorate keeps Icon as the record mark, later layer wins', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  const IconA = () => null
  const IconB = () => null
  ui.decorate('/agents', { Icon: IconA })
  assert.equal(ui.chrome('/agents').Icon, IconA)
  ui.decorate('/agents', { Icon: IconB })
  assert.equal(ui.chrome('/agents').Icon, IconB)
})

test('decorate notifies subscribers', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  let n = 0
  const off = ui.subscribe(() => {
    n += 1
  })
  const handle = ui.decorate('/pages', { cells: {} })
  assert.equal(n, 1)
  handle.dispose()
  assert.equal(n, 2)
  off()
})

test('decorate panes with the same id keep a single pane', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  const PaneA = () => null
  const PaneB = () => null
  ui.decorate('/tasks', { panes: [{ id: 'script', label: '脚本 A', Pane: PaneA }] })
  ui.decorate('/tasks', { panes: [{ id: 'script', label: '脚本 B', Pane: PaneB }] })
  const panes = ui.chrome('/tasks').panes ?? []
  assert.equal(panes.length, 1)
  assert.equal(panes[0]?.label, '脚本 B')
  assert.equal(panes[0]?.Pane, PaneB)
})

test('default chrome applies to every table and a later table layer wins', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  const DefaultContent = () => null
  const OverrideContent = () => null
  const DefaultTools = () => null
  ui.decorate(DEFAULT_CHROME_PATH, { Content: DefaultContent, DetailTools: DefaultTools })
  assert.equal(ui.chrome('/skills').Content, DefaultContent)
  assert.equal(ui.chrome('/mcp').Content, DefaultContent)
  assert.equal(ui.chrome('/skills').DetailTools, DefaultTools)
  ui.decorate('/skills', { Content: OverrideContent })
  assert.equal(ui.chrome('/skills').Content, OverrideContent)
  assert.equal(ui.chrome('/mcp').Content, DefaultContent)
})

test('registerView is scoped to the collection that registered it', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  const Graph = () => null
  const first = ui.registerView('/tasks', { id: 'graph', label: '依赖图', View: Graph })
  assert.equal(ui.views('/tasks').length, 1)
  assert.equal(ui.views('/tasks')[0]?.id, 'graph')
  assert.equal(ui.views('/plugins').length, 0)
  const later = ui.registerView('/tasks', { id: 'graph', label: 'DAG', View: Graph })
  assert.equal(ui.views('/tasks').length, 1)
  assert.equal(ui.views('/tasks')[0]?.label, 'DAG')
  later.dispose()
  assert.equal(ui.views('/tasks')[0]?.label, '依赖图')
  first.dispose()
  assert.equal(ui.views('/tasks').length, 0)
})

test('registerRowView merges star path with the collection', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  const Card = () => null
  const Task = () => null
  ui.registerRowView('*', { id: 'card', label: '卡片', Row: Card })
  ui.registerRowView('/tasks', { id: 'task-card', label: '任务卡', Row: Task })
  ui.registerRowView('/plugins', { id: 'plugin-card', label: '插件卡', Row: Card })
  assert.equal(ui.rowViews('/tasks').map((item) => item.id).join(','), 'card,task-card')
  assert.equal(ui.rowViews('/plugins').map((item) => item.id).join(','), 'card,plugin-card')
  const later = ui.registerRowView('/tasks', { id: 'card', label: '任务默认卡', Row: Task })
  assert.equal(ui.rowViews('/tasks').find((item) => item.id === 'card')?.label, '任务默认卡')
  later.dispose()
  assert.equal(ui.rowViews('/tasks').find((item) => item.id === 'card')?.label, '卡片')
})

test('content views inherit /* unless the collection registered its own', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  ui.registerContentView(DEFAULT_CHROME_PATH, { id: 'doc', label: '文档' })
  ui.registerContentView(DEFAULT_CHROME_PATH, { id: 'hidden', label: '不该出现' })
  ui.registerDetailTools(DEFAULT_CHROME_PATH, { sorts: [{ id: 'doc', label: '原文顺序' }] })
  assert.deepEqual(ui.contentViews('/tasks').map((item) => item.id), ['doc'])
  assert.equal(ui.detailTools('/tasks').sorts?.[0]?.id, 'doc')
  ui.registerContentView('/agents', { id: 'chat', label: '聊天' })
  assert.deepEqual(ui.contentViews('/agents').map((item) => item.id), ['chat'])
  assert.equal(ui.detailTools('/agents').sorts, undefined)
  assert.equal(ui.detailTools('/agents').Search, undefined)
  assert.deepEqual(ui.contentViews('/mcp').map((item) => item.id), ['doc'])
})

test('databaseUi registrations dispose automatically when plugin fiber unmounts', async () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  const CustomView = () => null
  const CustomRow = () => null
  const fiber = ctx.plugin({
    name: 'temp-view-plugin',
    inject: ['databaseUi'],
    apply(inner) {
      inner.databaseUi.registerView('/pages', { id: 'kanban', label: '看板', plugin: 'temp-view-plugin', View: CustomView })
      inner.databaseUi.registerRowView('/pages', { id: 'card-row', label: '卡片行', plugin: 'temp-view-plugin', Row: CustomRow })
    },
  })
  await fiber
  assert.equal(ui.views('/pages').some((v) => v.id === 'kanban'), true)
  assert.equal(ui.rowViews('/pages').some((v) => v.id === 'card-row'), true)
  await fiber.dispose()
  assert.equal(ui.views('/pages').some((v) => v.id === 'kanban'), false)
  assert.equal(ui.rowViews('/pages').some((v) => v.id === 'card-row'), false)
})

test('refresh notifies chrome subscribers', () => {
  const ctx = new Context()
  const ui = new DatabaseUiService(ctx)
  let n = 0
  ui.subscribe(() => {
    n += 1
  })
  ui.refresh()
  assert.equal(n, 1)
})
