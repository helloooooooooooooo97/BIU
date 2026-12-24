/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { AutomationRuleView, AutomationRunView } from '@biu/type-file-system'
import { BrowserDialogs } from '../browser-dialogs.tsx'
import { AutomationDrawer } from './automation-drawer.tsx'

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
  description: '',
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
  lastRunAt: Date.now(),
  lastRunStatus: 'dead_letter',
  consecutiveErrors: 1,
  revision: 1,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  canManage: true,
}

const SAMPLE_RUN: AutomationRunView = {
  id: 'run_1',
  automationId: 'auto_1',
  workspaceId: '',
  collectionPath: '/comments',
  triggerType: 'record.created',
  triggerRecordId: 'c_1',
  triggerPayload: { recordId: 'c_1' },
  causeRootEventId: 'evt_1',
  causeDepth: 0,
  status: 'dead_letter',
  errorMessage: 'HTTP 500',
  durationMs: 120,
  startedAt: Date.now(),
  finishedAt: Date.now(),
  steps: [
    {
      id: 'step_1',
      runId: 'run_1',
      stepIndex: 0,
      actionType: 'webhook.post',
      status: 'dead_letter',
      attempt: 3,
      nextRetryAt: 0,
      input: { url: 'https://hooks.example.com' },
      output: { httpStatus: 500 },
      errorMessage: 'HTTP 500',
      durationMs: 120,
      createdAt: Date.now(),
    },
  ],
}

test('AutomationDrawer lists rules, toggles status, creates rule with imported view filters, and replays failed run', async () => {
  let rules: AutomationRuleView[] = [SAMPLE_RULE]
  let createdPayload: Record<string, unknown> | null = null
  let patchedStatus = ''
  let replayedRunId = ''

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost')
    const method = (init?.method ?? 'GET').toUpperCase()

    if (url.pathname === '/api/db/automations' && method === 'GET') {
      return new Response(JSON.stringify({ automations: rules, canCreateWorkspaceRule: true }), { status: 200 })
    }
    if (url.pathname === '/api/db/automations' && method === 'POST') {
      createdPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      const created: AutomationRuleView = {
        ...SAMPLE_RULE,
        id: 'auto_new',
        name: String(createdPayload.name ?? 'New'),
        conditionTree: (createdPayload.conditionTree as Record<string, unknown>) ?? { op: 'and', children: [] },
      }
      rules = [...rules, created]
      return new Response(JSON.stringify({ automation: created }), { status: 201 })
    }
    if (url.pathname === '/api/db/automations/auto_1' && method === 'PATCH') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { status?: string }
      patchedStatus = body.status ?? ''
      rules = rules.map((r) => (r.id === 'auto_1' ? { ...r, status: (body.status ?? r.status) as AutomationRuleView['status'] } : r))
      return new Response(JSON.stringify({ automation: rules[0] }), { status: 200 })
    }
    if (url.pathname === '/api/db/automations/auto_1/runs' && method === 'GET') {
      return new Response(JSON.stringify({ runs: [SAMPLE_RUN] }), { status: 200 })
    }
    if (url.pathname === '/api/db/automations/auto_1/runs/run_1/replay' && method === 'POST') {
      replayedRunId = 'run_1'
      return new Response(JSON.stringify({ ok: true, run: { ...SAMPLE_RUN, status: 'succeeded' } }), { status: 200 })
    }
    if (url.pathname === '/api/db/list') {
      return new Response(JSON.stringify({ items: [{ id: 'ag_1', title: '主代理' }] }), { status: 200 })
    }
    if (url.pathname === '/api/db/saved-views') {
      return new Response(JSON.stringify({ views: [] }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)

  const currentViewFilter = {
    kind: 'group' as const,
    id: 'g_open',
    combinator: 'and' as const,
    children: [{ kind: 'rule' as const, id: 'r_open', field: 'status', op: 'eq' as const, value: 'open' }],
  }

  const view = render(
    <AutomationDrawer
      open
      collectionPath="/comments"
      activeView={{
        id: 'v_open',
        name: '未解决',
        mode: 'table',
        locked: false,
        sortField: 'title',
        sortDir: 'asc',
        filters: {},
        filterTree: currentViewFilter,
        columns: ['title', 'status'],
        groupBy: '',
        tree: false,
        freezeTitle: false,
        wrap: false,
        truncate: true,
        query: '',
        rank: 0,
      }}
      currentViewFilterTree={currentViewFilter}
      filterFields={[
        { key: 'title', kind: 'string', field: { type: 'string', label: '标题' } },
        { key: 'status', kind: 'string', field: { type: 'string', label: '状态' } },
      ]}
      filterValueOptions={() => []}
      localData
      onClose={() => {}}
    />,
  )

  // 1. Existing rule rendered
  const card = await waitFor(() => view.getByTestId('fsdb-auto-card-auto_1'))
  assert.ok(card.textContent?.includes('新批注自动派单'))

  // 2. Toggle switch disables rule
  fireEvent.click(view.getByTestId('fsdb-auto-toggle-auto_1'))
  await waitFor(() => assert.equal(patchedStatus, 'disabled'))

  // 3. Create new rule and import current view filter snapshot
  fireEvent.click(view.getByTestId('fsdb-auto-new-rule-btn'))
  fireEvent.change(await waitFor(() => view.getByTestId('fsdb-auto-name-input')), {
    target: { value: '导入视图条件规则' },
  })
  fireEvent.click(view.getByTestId('fsdb-auto-import-view-filters'))
  fireEvent.click(view.getByTestId('fsdb-auto-save-btn'))

  await waitFor(() => assert.ok(createdPayload !== null))
  assert.equal(createdPayload!.name, '导入视图条件规则')
  assert.equal(createdPayload!.conditionMode, 'independent')
  assert.deepEqual(createdPayload!.conditionTree, currentViewFilter)

  // 4. Go back, open rule -> Run History -> Replay dead_letter run
  fireEvent.click(view.getByTestId('fsdb-auto-back-btn'))
  fireEvent.click(await waitFor(() => view.getByTestId('fsdb-auto-card-auto_1')))
  fireEvent.click(await waitFor(() => view.getByTestId('fsdb-auto-open-runs-btn')))
  const replayBtn = await waitFor(() => view.getByTestId('fsdb-auto-replay-run_1'))
  fireEvent.click(replayBtn)
  await waitFor(() => assert.equal(replayedRunId, 'run_1'))
})

test('BrowserDialogs renders detach-automation-view dialog for 409 AUTOMATION_VIEW_REFERENCED', async () => {
  let resolvedMode: 'snapshot' | 'pause' | null | undefined
  const view = render(
    <BrowserDialogs
      dlg={{
        kind: 'detach-automation-view',
        viewName: '待处理批注',
        automations: [{ id: 'a1', name: '自动派单' }],
        resolve: (mode) => {
          resolvedMode = mode
        },
      }}
      setDlg={() => {}}
      collectionPath="/comments"
      labelOf={() => ''}
      bulkFields={[]}
      bulkEditKey=""
      setBulkEditKey={() => {}}
      bulkEditRaw=""
      setBulkEditRaw={() => {}}
      bulkTagIds={[]}
      setBulkTagIds={() => {}}
      onDeleteRecord={() => {}}
      onDeleteRecords={() => {}}
      onBulkEdit={() => {}}
      onBulkTag={() => {}}
      onExecuteAction={() => {}}
    />,
  )

  const radios = view.getAllByRole('radio')
  assert.equal(radios.length, 2)
  // Default selection is 'snapshot'; switch to 'pause' and confirm
  fireEvent.click(radios[1]!)
  const confirmBtn = view.getByRole('button', { name: /暂停关联自动化并删除视图/ })
  fireEvent.click(confirmBtn)
  assert.equal(resolvedMode, 'pause')
})

test('RuleEditor renders agent avatars in targetAgentId and parentAgentId AutoSelect trigger and menu options', async () => {
  const agentSendRule: AutomationRuleView = {
    ...SAMPLE_RULE,
    id: 'auto_send',
    name: '唤醒指定代理',
    actions: [
      {
        id: 'act_send',
        type: 'agent.send',
        targetAgentId: 'ag_mascot',
        promptTemplate: '处理 {{record.title}}',
        busyPolicy: 'queue',
      },
      {
        id: 'act_spawn',
        type: 'agent.spawn',
        templateRef: 'standard',
        parentAgentId: 'ag_emoji',
        titleTemplate: '子任务 {{record.title}}',
        promptTemplate: '处理 {{record.path}}',
      },
    ],
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost')
    if (url.pathname === '/api/db/automations') {
      return new Response(JSON.stringify({ automations: [agentSendRule], canCreateWorkspaceRule: true }), { status: 200 })
    }
    if (url.pathname === '/api/db/list') {
      return new Response(
        JSON.stringify({
          items: [
            { id: 'ag_mascot', title: 'BIU负责人', mascot: { shape: 'cat', color: 'blue', eye: 1 } },
            { id: 'ag_flat', title: '值班代理', mascotShape: 'round', mascotColor: 'orange', mascotEye: 2 },
            { id: 'ag_emoji', title: 'Emoji代理', emoji: '🤖' },
          ],
        }),
        { status: 200 },
      )
    }
    if (url.pathname === '/api/db/saved-views') {
      return new Response(JSON.stringify({ views: [] }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)

  const view = render(
    <AutomationDrawer
      open
      collectionPath="/comments"
      currentViewFilterTree={{ kind: 'group', id: 'g_root', combinator: 'and', children: [] }}
      filterFields={[]}
      filterValueOptions={() => []}
      localData
      onClose={() => {}}
    />,
  )

  fireEvent.click(await waitFor(() => view.getByTestId('fsdb-auto-card-auto_send')))

  // Trigger for agent.send targetAgentId shows mascot avatar
  const targetTrigger = await waitFor(() => {
    const el = view.getByTestId('fsdb-auto-target-agent-0')
    assert.ok(el.textContent?.includes('BIU负责人'))
    assert.ok(el.querySelector('.fsdb-auto-select-icon svg'))
    return el
  })

  // Open targetAgentId dropdown and verify option avatars (mascot + flat mascot + emoji)
  fireEvent.click(targetTrigger)
  const targetOptions = await waitFor(() => {
    const opts = document.body.querySelectorAll('.fsdb-auto-select-menu [role="option"]')
    assert.equal(opts.length, 4) // placeholder + 3 agents
    return Array.from(opts)
  })
  assert.equal(targetOptions[0]?.querySelector('.fsdb-auto-select-icon'), null)
  assert.ok(targetOptions[1]?.querySelector('.fsdb-auto-select-icon svg'))
  assert.ok(targetOptions[2]?.querySelector('.fsdb-auto-select-icon svg'))
  assert.ok(targetOptions[3]?.querySelector('.fsdb-auto-select-icon')?.textContent?.includes('🤖'))

  // Close target dropdown by selecting the same option
  fireEvent.click(targetOptions[1]!)

  // Trigger for agent.spawn parentAgentId shows emoji avatar
  const parentTrigger = view.getByTestId('fsdb-auto-parent-agent-1')
  assert.ok(parentTrigger.textContent?.includes('Emoji代理'))
  assert.ok(parentTrigger.querySelector('.fsdb-auto-select-icon')?.textContent?.includes('🤖'))

  // Open parentAgentId dropdown and verify option avatars
  fireEvent.click(parentTrigger)
  const parentOptions = await waitFor(() => {
    const opts = document.body.querySelectorAll('.fsdb-auto-select-menu [role="option"]')
    assert.equal(opts.length, 4)
    return Array.from(opts)
  })
  assert.ok(parentOptions[1]?.querySelector('.fsdb-auto-select-icon svg'))
  assert.ok(parentOptions[2]?.querySelector('.fsdb-auto-select-icon svg'))
  assert.ok(parentOptions[3]?.querySelector('.fsdb-auto-select-icon')?.textContent?.includes('🤖'))
})
