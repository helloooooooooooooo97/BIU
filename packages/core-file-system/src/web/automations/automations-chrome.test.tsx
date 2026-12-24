/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { AutomationRuleView, CollectionSchema, DbRecord } from '@biu/type-file-system'
import { RecordDetail } from '../record-detail.tsx'
import { AutomationConfigDetailPane, automationsChrome } from './automations-chrome.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const SAMPLE_RULE: AutomationRuleView = {
  id: 'auto_1',
  workspaceId: '',
  collectionPath: '/comments',
  name: '新批注自动派单',
  description: '创建批注时触发',
  scope: 'workspace',
  status: 'enabled',
  conditionMode: 'independent',
  scopeViewId: '',
  triggerType: 'record.created',
  trigger: { type: 'record.created' },
  conditionTree: { op: 'and', children: [] },
  actions: [
    {
      id: 'act_1',
      type: 'agent.spawn',
      templateRef: 'standard',
      titleTemplate: '修复 {{record.title}}',
      promptTemplate: '请处理 {{record.path}}',
    },
  ],
  cooldownSec: 10,
  createdBy: 'local',
  runAsAccountId: 'local',
  lastRunAt: 1_700_000_000_000,
  lastRunStatus: 'succeeded',
  consecutiveErrors: 0,
  revision: 1,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  canManage: true,
}

const SAMPLE_RECORD: DbRecord = {
  id: SAMPLE_RULE.id,
  title: SAMPLE_RULE.name,
  description: SAMPLE_RULE.description,
  collectionPath: SAMPLE_RULE.collectionPath,
  scope: SAMPLE_RULE.scope,
  status: SAMPLE_RULE.status,
  conditionMode: SAMPLE_RULE.conditionMode,
  scopeViewId: '',
  triggerType: SAMPLE_RULE.triggerType,
  trigger: JSON.stringify(SAMPLE_RULE.trigger),
  conditionTree: JSON.stringify(SAMPLE_RULE.conditionTree),
  actions: JSON.stringify(SAMPLE_RULE.actions),
  cooldownSec: SAMPLE_RULE.cooldownSec,
  runAsAccountId: SAMPLE_RULE.runAsAccountId,
  lastRunAt: SAMPLE_RULE.lastRunAt,
  lastRunStatus: SAMPLE_RULE.lastRunStatus,
  consecutiveErrors: SAMPLE_RULE.consecutiveErrors,
  revision: SAMPLE_RULE.revision,
}

const AUTOMATIONS_SCHEMA: CollectionSchema = {
  labelField: 'title',
  columns: [
    'title',
    'collectionPath',
    'status',
    'scope',
    'triggerType',
    'conditionMode',
    'lastRunAt',
    'lastRunStatus',
  ],
  fields: {
    title: { type: 'string', label: '名称', writable: true },
    description: { type: 'string', label: '描述', writable: true },
    collectionPath: { type: 'string', label: '目标表', writable: true },
    scope: { type: 'select', label: '归属', writable: true, enum: ['personal', 'workspace'] },
    status: { type: 'select', label: '状态', writable: true, enum: ['enabled', 'disabled'] },
    conditionMode: { type: 'select', label: '条件模式', writable: true, enum: ['independent', 'view_ref'] },
    scopeViewId: { type: 'string', label: '绑定视图', writable: true },
    triggerType: { type: 'string', label: '触发类型', computed: true },
    trigger: { type: 'string', label: '触发器', writable: true },
    conditionTree: { type: 'string', label: '条件树', writable: true },
    actions: { type: 'string', label: '动作列表', writable: true },
    cooldownSec: { type: 'number', label: '冷却(秒)', writable: true },
    runAsAccountId: { type: 'string', label: '执行身份', computed: true },
    lastRunAt: { type: 'datetime', label: '最近运行', computed: true },
    lastRunStatus: { type: 'string', label: '最近结果', computed: true },
    consecutiveErrors: { type: 'number', label: '连续失败', computed: true },
    revision: { type: 'number', label: '版本', computed: true },
    createdAt: { type: 'datetime', label: '创建时间', computed: true },
    updatedAt: { type: 'datetime', label: '更新时间', computed: true },
  },
}

function stubAutomationFetch(ruleRef: { current: AutomationRuleView }, onPatch?: (body: Record<string, unknown>) => void) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost')
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === '/api/db/automations' && method === 'GET') {
        return new Response(
          JSON.stringify({ automations: [ruleRef.current], canCreateWorkspaceRule: true }),
          { status: 200 },
        )
      }
      if (url.pathname === `/api/db/automations/${SAMPLE_RULE.id}` && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        onPatch?.(body)
        ruleRef.current = { ...ruleRef.current, ...body, revision: ruleRef.current.revision + 1 }
        return new Response(JSON.stringify({ automation: ruleRef.current }), { status: 200 })
      }
      if (url.pathname === '/api/db/stat') {
        return new Response(
          JSON.stringify({ schema: { labelField: 'title', fields: { status: { type: 'string', label: '状态' } } } }),
          { status: 200 },
        )
      }
      if (url.pathname === '/api/db/list') {
        return new Response(JSON.stringify({ items: [] }), { status: 200 })
      }
      if (url.pathname === '/api/db/saved-views') {
        return new Response(JSON.stringify({ views: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }),
  )
}

test('automationsChrome preserves default Properties table, renders config pane in body, and keeps runs tab', () => {
  assert.equal(automationsChrome.Properties, undefined)
  assert.equal(automationsChrome.Content, undefined)
  assert.equal(automationsChrome.panes?.length, 1)
  assert.equal(automationsChrome.panes?.[0]?.id, 'automation-config')
  assert.equal(automationsChrome.panes?.[0]?.place, 'body')
  assert.equal(automationsChrome.detailTabs?.some((tab) => tab.id === 'runs'), true)
})

test('AutomationConfigDetailPane omits duplicate meta chips and name/scope inputs and saves rule changes', async () => {
  const ruleRef = { current: { ...SAMPLE_RULE } }
  let patched: Record<string, unknown> | null = null
  stubAutomationFetch(ruleRef, (body) => {
    patched = body
  })

  const view = render(<AutomationConfigDetailPane record={SAMPLE_RECORD} />)
  await waitFor(() => assert.ok(view.getByTestId('fsdb-auto-trigger-select')))
  assert.equal(view.container.querySelector('.fsdb-auto-detail-meta'), null)
  assert.equal(view.queryByTestId('fsdb-auto-name-input'), null)

  fireEvent.click(view.getByTestId('fsdb-auto-save-btn'))
  await waitFor(() => assert.ok(patched !== null))
  assert.equal(patched!.name, SAMPLE_RULE.name)
  assert.equal(patched!.collectionPath, SAMPLE_RULE.collectionPath)
})

test('RecordDetail renders standard property table without raw JSON fields above the automation config pane', async () => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
  const ruleRef = { current: { ...SAMPLE_RULE } }
  stubAutomationFetch(ruleRef)

  const view = render(
    <RecordDetail
      selected={SAMPLE_RECORD}
      schema={AUTOMATIONS_SCHEMA}
      collectionPath="/automations"
      chrome={automationsChrome}
      readOnly={false}
      draft={{}}
      setDraft={() => {}}
      detailBody={null}
      labelOf={(rec) => String(rec.title ?? rec.id)}
      renderCell={(rec, key) => <span>{String(rec[key] ?? '')}</span>}
      writeOne={async () => {}}
      writePatch={async () => {}}
    />,
  )

  const propTable = view.container.querySelector('.fsdb-detail-aside table')
  assert.ok(propTable, 'expected standard BIU property table to render')
  const propLabels = Array.from(propTable.querySelectorAll('tbody tr')).map((row) =>
    row.querySelector('.fsdb-proprow-k')?.textContent?.trim() ?? '',
  )
  assert.ok(propLabels.some((k) => k.includes('目标表')), `expected 目标表 in ${JSON.stringify(propLabels)}`)
  assert.ok(propLabels.some((k) => k.includes('状态')), `expected 状态 in ${JSON.stringify(propLabels)}`)
  assert.ok(propLabels.some((k) => k.includes('触发类型')), `expected 触发类型 in ${JSON.stringify(propLabels)}`)
  assert.equal(
    propLabels.some((k) => k === '触发器' || k === '条件树' || k === '动作列表'),
    false,
    `did not expect raw JSON fields in ${JSON.stringify(propLabels)}`,
  )

  const configPane = view.getByTestId('fsdb-pane-automation-config')
  assert.ok(configPane)
  await waitFor(() => assert.ok(view.getByTestId('fsdb-auto-trigger-select')))
  assert.ok(configPane.contains(view.getByTestId('fsdb-auto-trigger-select')))
})
