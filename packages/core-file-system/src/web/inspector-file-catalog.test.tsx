import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { ensureLocaleLoaded, setLocalePreference } from '@biu/public-i18n'
import { onAppEvent } from '@biu/web-client/app-events'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { INSPECTOR_CATALOG_COLLECTION_PATH, defaultSeedViewsForCollection } from '../catalog-views.ts'
import { AGENT_ACTIVITY_STATE_TONES, enumDisplayLabel, enumDisplayTone } from '../shared/field-primitives.ts'
import { filterFieldValueOptions, groupListKeys, groupRecords } from '../shared/fields.ts'
import {
  localizeSelectGroupBuckets,
  overlayLiveAgentActivityOnBuckets,
  overlayLiveAgentActivityOnRows,
} from './use-browser-table-model.ts'
import { localizeSeededViewName } from '../shared/locales/index.ts'
import { InspectorFileCatalog } from './inspector-file-catalog.tsx'
import { localizeRecordTitle } from './sidebar-preview.ts'
import { listStaticAttributeGroups, queryStaticCollection, type StaticCollectionSource } from './static-collection.ts'
import { rememberViews } from './view-storage.ts'

beforeAll(async () => {
  await Promise.all([import('./browser.tsx'), import('./view-order-menu.tsx')])
}, 20000)

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('fsdb-right-body') ? 600 : 37
  })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('fsdb-right-body') ? 600 : 37
  })
})

afterEach(async () => {
  cleanup()
  window.localStorage.clear()
  window.sessionStorage.clear()
  rememberViews(INSPECTOR_CATALOG_COLLECTION_PATH, [])
  await setLocalePreference('zh-CN')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const SAMPLE_ITEMS = [
  { id: 'database:/data', label: '数据', path: '/data', group: '总览', description: '汇总工作区全部业务数据记录，方便跨表统一浏览、检索、筛选与快速跳转。', icon: 'circle-stack' },
  { id: 'database:/pages', label: '页面', path: '/pages', group: '核心数据', description: '存放文档、笔记与知识库页面，支持树形层级组织、富文本编辑、标签归类与分享协作。', icon: 'document' },
  { id: 'database:/tags', label: '标签', path: '/tags', group: '公共数据', description: '定义全局标签与自定义属性字段，可贴到任意记录上实现多维分类与结构化扩展。', icon: 'tag' },
  { id: 'database:/plugins', label: '插件', path: '/plugins', group: '公共数据', description: '管理已安装与开发中的扩展插件，为工作区提供自定义界面、页面块与扩展工具能力。', icon: 'puzzle-piece' },
  { id: 'database:/skills', label: '技能', path: '/skills', group: '公共数据', description: '沉淀可复用的代理技能与工作流规范，配置适用场景与启用范围，引导代理按规执行。', icon: 'academic-cap' },
  { id: 'database:/mcp', label: 'MCP', path: '/mcp', group: '公共数据', description: '配置外部 MCP 服务器连接（stdio / HTTP / SSE），为代理接入第三方工具与外部数据源。', icon: 'link' },
]

test('queryStaticCollection and listStaticAttributeGroups support search, filter, sort, and group counts', () => {
  const source: StaticCollectionSource = {
    stat: {
      schema: {
        labelField: 'title',
        columns: ['title', 'group', 'description'],
        fields: {
          ...REQUIRED_RECORD_FIELDS,
          title: { type: 'string', label: '数据项' },
          group: { type: 'select', label: '分类', enum: ['总览', '核心数据', '公共数据'] },
          description: { type: 'string', label: '作用与说明' },
          order: { type: 'number', label: '顺序' },
        },
      },
    },
    items: SAMPLE_ITEMS.map((item, idx) => ({
      id: item.id,
      title: item.label,
      group: item.group,
      description: item.description,
      order: idx + 1,
    })),
  }

  const searched = queryStaticCollection(source, { query: 'stdio', sortField: 'order', sortDir: 'asc' })
  expect(searched.total).toBe(1)
  expect(searched.items[0]?.title).toBe('MCP')

  const filtered = queryStaticCollection(source, { filters: { group: '公共数据' }, sortField: 'order', sortDir: 'asc' })
  expect(filtered.items.map((row) => row.title)).toEqual(['标签', '插件', '技能', 'MCP'])

  const groups = listStaticAttributeGroups(source, { groupBy: 'group' })
  expect(groups).toEqual([
    { key: '总览', total: 1 },
    { key: '核心数据', total: 1 },
    { key: '公共数据', total: 4 },
  ])
})

test('InspectorFileCatalog persists views via /api/db/saved-views without list/stat requests and opens row on click', async () => {
  const dataFetches: string[] = []
  const savedViewsPosts: Array<Record<string, unknown>> = []
  let serverViews = defaultSeedViewsForCollection({ path: INSPECTOR_CATALOG_COLLECTION_PATH, label: '数据目录' }).map((s) => s.view)
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.includes('/api/db/saved-views')) {
      if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          path?: string
          upsert?: Array<Record<string, unknown>>
          remove?: string[]
        }
        savedViewsPosts.push(body as Record<string, unknown>)
        for (const patch of body.upsert ?? []) {
          const id = String(patch.id ?? '')
          const idx = serverViews.findIndex((v) => v.id === id)
          if (idx >= 0) serverViews[idx] = { ...serverViews[idx]!, ...patch } as typeof serverViews[number]
          else serverViews.push(patch as unknown as typeof serverViews[number])
        }
        if (body.remove?.length) {
          serverViews = serverViews.filter((v) => !body.remove!.includes(v.id))
        }
        return new Response(JSON.stringify({ ok: true, views: serverViews }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ views: serverViews }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (
      url.includes('/api/db/list') ||
      url.includes('/api/db/stat') ||
      url.includes('/api/account/presence') ||
      url.includes('/api/account/me')
    ) {
      dataFetches.push(url)
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  const picked: string[] = []
  const view = render(<InspectorFileCatalog items={SAMPLE_ITEMS} onPick={(id) => picked.push(id)} />)

  await waitFor(
    () => {
      expect(view.getByTestId('inspector-database')).toBeTruthy()
      expect(view.container.querySelectorAll('tbody tr[data-record-id]').length).toBe(6)
      expect(view.container.querySelector('.fsdb-detail-icon-slot')).toBeTruthy()
      expect(view.container.querySelector('.fsdb-detail-title')).toBeTruthy()
      expect(view.getByTestId('fsdb-share-toggle')).toBeTruthy()
      // Default view groups by 分类 (group) with TagChip headers and wrap=false
      const groupTags = view.container.querySelectorAll('.tasks-queue-ghead .biu-tag')
      expect(groupTags.length).toBeGreaterThanOrEqual(3)
    },
    { timeout: 5000 },
  )

  const tableText = view.getByTestId('inspector-file-catalog').textContent ?? ''
  for (const item of SAMPLE_ITEMS) {
    expect(tableText).toContain(item.label)
    expect(tableText).toContain(item.description)
  }

  const mcpRow = view.container.querySelector<HTMLTableRowElement>('tbody tr[data-record-id="database:/mcp"]')
  expect(mcpRow).toBeTruthy()
  const descCell = mcpRow!.querySelector('td[data-col-key="summary"]')
  expect(descCell).toBeTruthy()
  // Clicking the row/cell itself does not open; matches other table views
  fireEvent.click(descCell!)
  expect(picked).toEqual([])
  // Hovering the row reveals the open icon button, and clicking it opens the collection
  expect(view.container.querySelector('.fsdb-row-drag')).toBeNull()
  fireEvent.mouseEnter(mcpRow!)
  const openBtn = await waitFor(() => {
    const btn = mcpRow!.querySelector<HTMLButtonElement>('[data-testid="record-title-open"]')
    expect(btn).toBeTruthy()
    return btn!
  })
  fireEvent.click(openBtn)
  expect(picked).toEqual(['database:/mcp'])
  expect(dataFetches).toEqual([])
  expect(view.container.querySelector('[data-testid="record-viewers-rail"]')).toBeNull()

  // Create a new view -> persists via POST /api/db/saved-views with path '/_inspector-catalog'
  const viewTrigger = view.container.querySelector<HTMLButtonElement>('.tasks-viewdd-btn')
  expect(viewTrigger).toBeTruthy()
  fireEvent.click(viewTrigger!)
  const addBtn = await waitFor(() => {
    const btn = document.body.querySelector<HTMLButtonElement>('.tasks-viewdd-saveas')
    expect(btn).toBeTruthy()
    return btn!
  })
  fireEvent.click(addBtn)

  await waitFor(() => {
    expect(savedViewsPosts.some((body) => body.path === INSPECTOR_CATALOG_COLLECTION_PATH)).toBe(true)
    expect(serverViews.length).toBe(2)
  })
})

test('InspectorFileCatalog renders grouped rows and English tab caption when items carry localized English group names', async () => {
  setLocalePreference('en-US')
  await ensureLocaleLoaded('en-US')
  const serverViews = defaultSeedViewsForCollection({ path: INSPECTOR_CATALOG_COLLECTION_PATH, label: '数据目录' }).map((s) => s.view)
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/api/db/saved-views')) {
      return new Response(JSON.stringify({ views: serverViews }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const captions: string[] = []
  const off = onAppEvent('biu:inspector-caption', (detail) => {
    if (detail?.id === 'directory' && typeof detail?.label === 'string' && detail.label) {
      captions.push(detail.label)
    }
  })

  const enItems = [
    { id: 'database:/data', label: 'Data', path: '/data', group: 'Overview', description: 'All workspace records.', icon: 'circle-stack' },
    { id: 'database:/pages', label: 'Pages', path: '/pages', group: 'Core Data', description: 'Docs and notes.', icon: 'document' },
    { id: 'database:/plugins', label: 'Plugins', path: '/plugins', group: 'Public Data', description: 'Extensions.', icon: 'puzzle-piece' },
  ]

  try {
    const view = render(<InspectorFileCatalog items={enItems} onPick={() => {}} />)
    await waitFor(() => {
      expect(view.container.querySelector('tbody tr[data-record-id="database:/data"]')).toBeTruthy()
      expect(view.container.querySelector('tbody tr[data-record-id="database:/pages"]')).toBeTruthy()
      expect(view.container.querySelector('tbody tr[data-record-id="database:/plugins"]')).toBeTruthy()
    })
    expect(view.container.textContent).not.toContain('No records')
    expect(captions.at(-1)).toBe('Data Catalog')
  } finally {
    off()
  }
})

test('localizes legacy seeded views, default record titles, and built-in system select enums in en-US and zh-CN', () => {
  expect(localizeSeededViewName('全部聊天', '/channels', 'all', 'en-US')).toBe('All Channels')
  expect(localizeSeededViewName('全部聊天', '/channels', 'all', 'zh-CN')).toBe('全部频道')
  expect(localizeRecordTitle({ id: 'ch-1', title: '空间群' }, '空间群', '/channels', 'en-US')).toBe('Workspace')
  expect(localizeRecordTitle({ id: 'p-1', title: '未命名页面' }, '未命名页面', '/pages', 'en-US')).toBe('Untitled Page')
  expect(localizeRecordTitle({ id: 'v-1', title: '全部聊天', tablePath: '/channels', viewId: 'all' }, '全部聊天', '/views', 'en-US')).toBe('All Channels')

  const channelKind = { type: 'select' as const, enum: ['channel', 'dm', 'announcement', 'forum'] }
  expect(enumDisplayLabel(channelKind, 'channel', 'en-US')).toBe('Channel')
  expect(enumDisplayLabel(channelKind, 'channel', 'zh-CN')).toBe('频道')

  const memberRole = {
    type: 'select' as const,
    enum: ['owner', 'admin', 'member', 'viewer'],
    enumLabels: { owner: '所有者', admin: '管理员', member: '成员', viewer: '访客' },
  }
  expect(enumDisplayLabel(memberRole, 'owner', 'en-US')).toBe('Owner')
  expect(enumDisplayLabel(memberRole, 'owner', 'zh-CN')).toBe('所有者')

  const commentStatus = { type: 'select' as const, enum: ['open', 'resolved'] }
  expect(enumDisplayLabel(commentStatus, 'open', 'en-US')).toBe('Open')
  expect(enumDisplayLabel(commentStatus, 'open', 'zh-CN')).toBe('未解决')

  const mcpStatus = { type: 'select' as const, enum: ['idle', 'connecting', 'ready', 'error'] }
  expect(enumDisplayLabel(mcpStatus, 'ready', 'en-US')).toBe('Ready')
  expect(enumDisplayLabel(mcpStatus, 'ready', 'zh-CN')).toBe('就绪')
})

test('localizes /agents activityState labels across cells, groups, filters, and cached buckets while preserving keys and order', () => {
  const activityField = {
    type: 'select' as const,
    label: '状态',
    enum: ['waiting', 'working', 'error', 'review', 'idle'],
    computed: true,
    writable: false,
    sortable: true,
  }
  const agentsSchema = {
    labelField: 'title',
    fields: {
      id: { type: 'string' as const, label: 'ID' },
      createdAt: { type: 'datetime' as const, label: '创建时间' },
      updatedAt: { type: 'datetime' as const, label: '更新时间' },
      title: { type: 'string' as const, label: '标题', writable: true },
      activityState: activityField,
    },
  }
  const rows = [
    { id: 'a1', title: 'Agent 1', activityState: 'working' },
    { id: 'a2', title: 'Agent 2', activityState: 'error' },
    { id: 'a3', title: 'Agent 3', activityState: 'idle' },
  ]

  try {
    setLocalePreference('zh-CN')
    expect(enumDisplayLabel(activityField, 'waiting')).toBe('等待审批')
    expect(enumDisplayLabel(activityField, 'working')).toBe('运行中')
    expect(enumDisplayLabel(activityField, 'error')).toBe('出错')
    expect(enumDisplayLabel(activityField, 'review')).toBe('待审阅')
    expect(enumDisplayLabel(activityField, 'idle')).toBe('空闲')
    expect(groupListKeys(agentsSchema, 'activityState').slice(0, 5)).toEqual([
      { key: 'waiting', label: '等待审批' },
      { key: 'working', label: '运行中' },
      { key: 'error', label: '出错' },
      { key: 'review', label: '待审阅' },
      { key: 'idle', label: '空闲' },
    ])
    expect(groupRecords(rows, agentsSchema, 'activityState').map((b) => ({ key: b.key, label: b.label }))).toEqual([
      { key: 'working', label: '运行中' },
      { key: 'error', label: '出错' },
      { key: 'idle', label: '空闲' },
    ])
    expect(filterFieldValueOptions(rows, 'activityState', activityField)).toEqual([
      { value: 'waiting', label: '等待审批' },
      { value: 'working', label: '运行中' },
      { value: 'error', label: '出错' },
      { value: 'review', label: '待审阅' },
      { value: 'idle', label: '空闲' },
    ])

    const cachedZh = groupRecords(rows, agentsSchema, 'activityState')
    setLocalePreference('en-US')
    expect(groupListKeys(agentsSchema, 'activityState').slice(0, 5)).toEqual([
      { key: 'waiting', label: 'Waiting' },
      { key: 'working', label: 'Working' },
      { key: 'error', label: 'Error' },
      { key: 'review', label: 'Review' },
      { key: 'idle', label: 'Idle' },
    ])
    expect(filterFieldValueOptions(rows, 'activityState', activityField)).toEqual([
      { value: 'waiting', label: 'Waiting' },
      { value: 'working', label: 'Working' },
      { value: 'error', label: 'Error' },
      { value: 'review', label: 'Review' },
      { value: 'idle', label: 'Idle' },
    ])
    const refreshedEn = localizeSelectGroupBuckets(cachedZh, agentsSchema, 'activityState', [], 'en-US')
    expect(refreshedEn.map((b) => ({ key: b.key, label: b.label }))).toEqual([
      { key: 'working', label: 'Working' },
      { key: 'error', label: 'Error' },
      { key: 'idle', label: 'Idle' },
    ])
    expect(localizeSelectGroupBuckets(refreshedEn, agentsSchema, 'activityState', [], 'en-US')).toBe(refreshedEn)

    // Ensure mcpStatus enum (idle/connecting/ready/error) stays distinct
    const mcpStatus = { type: 'select' as const, enum: ['idle', 'connecting', 'ready', 'error'] }
    expect(enumDisplayLabel(mcpStatus, 'error', 'zh-CN')).toBe('错误')
    expect(enumDisplayLabel(mcpStatus, 'idle', 'zh-CN')).toBe('空闲')
    expect(enumDisplayTone(mcpStatus, 'error')).toBeUndefined()
    expect(enumDisplayTone(activityField, 'working')).toBe(AGENT_ACTIVITY_STATE_TONES.working)
    expect(enumDisplayTone(activityField, 'waiting')).toBe(AGENT_ACTIVITY_STATE_TONES.waiting)
    expect(enumDisplayTone(activityField, 'review')).toBe(AGENT_ACTIVITY_STATE_TONES.review)
    expect(enumDisplayTone(activityField, 'error')).toBe(AGENT_ACTIVITY_STATE_TONES.error)
    expect(enumDisplayTone(activityField, 'idle')).toBe(AGENT_ACTIVITY_STATE_TONES.idle)
  } finally {
    setLocalePreference('zh-CN')
  }
})

test('overlays live agent statuses onto /agents rows and activityState buckets cleanly', () => {
  const activityField = {
    type: 'select' as const,
    label: '状态',
    enum: ['waiting', 'working', 'error', 'review', 'idle'],
    computed: true,
    writable: false,
    sortable: true,
  }
  const rows = [
    { id: 'a1', title: 'Agent 1', activityState: 'review' },
    { id: 'a2', title: 'Agent 2', activityState: 'idle' },
  ]
  const unchanged = new Map([['a1', { state: 'review' as const }]])
  expect(overlayLiveAgentActivityOnRows(rows, unchanged)).toBe(rows)

  const reviewed = new Map([['a1', { state: 'idle' as const }]])
  expect(overlayLiveAgentActivityOnRows(rows, reviewed)).toEqual([
    { id: 'a1', title: 'Agent 1', activityState: 'idle' },
    { id: 'a2', title: 'Agent 2', activityState: 'idle' },
  ])

  const buckets = [
    { key: 'review', label: '待审阅', rows: [rows[0]!], total: 1 },
    { key: 'idle', label: '空闲', rows: [rows[1]!], total: 5 },
  ]
  expect(overlayLiveAgentActivityOnBuckets(buckets, 'activityState', activityField, unchanged, 'zh-CN')).toBe(buckets)
  const moved = overlayLiveAgentActivityOnBuckets(buckets, 'activityState', activityField, reviewed, 'zh-CN')
  expect(moved).toEqual([
    { key: 'review', label: '待审阅', rows: [], total: 0 },
    {
      key: 'idle',
      label: '空闲',
      rows: [{ id: 'a1', title: 'Agent 1', activityState: 'idle' }, rows[1]!],
      total: 6,
    },
  ])

  // Creating a missing target bucket inserts in semantic priority order
  const workingMoved = overlayLiveAgentActivityOnBuckets(
    buckets,
    'activityState',
    activityField,
    new Map([['a2', { state: 'working' as const }]]),
    'zh-CN',
  )
  expect(workingMoved.map((b) => ({ key: b.key, label: b.label, total: b.total }))).toEqual([
    { key: 'working', label: '运行中', total: 1 },
    { key: 'review', label: '待审阅', total: 1 },
    { key: 'idle', label: '空闲', total: 4 },
  ])

  // When grouped by another field, patch activityState in place without moving rows
  const byTag = [{ key: 'ops', label: 'ops', rows }]
  expect(overlayLiveAgentActivityOnBuckets(byTag, 'tag', undefined, reviewed, 'zh-CN')).toEqual([
    {
      key: 'ops',
      label: 'ops',
      rows: [{ id: 'a1', title: 'Agent 1', activityState: 'idle' }, rows[1]!],
    },
  ])
})
