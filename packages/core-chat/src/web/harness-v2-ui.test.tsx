/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import type { ComponentProps } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { onAppEvent } from '@biu/web-client/app-events'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { bindSessionView, type SessionViewService, type SessionViewState } from '@biu/web-session-view'
import { ApprovalsRail } from './approvals.tsx'
import { resetChatConfigGet } from './chat-config.ts'
import { EmbeddedChatComposer, type ChatComposerTarget } from './composer.tsx'
import { resolveComposerSendKind } from './composer-helpers.ts'

beforeEach(() => {
  localStorage.clear()
  resetChatConfigGet()
  const rect = () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) })
  if (typeof Range !== 'undefined' && !Range.prototype.getClientRects) {
    Range.prototype.getClientRects = (() => [rect()]) as unknown as Range['getClientRects']
    Range.prototype.getBoundingClientRect = rect as unknown as Range['getBoundingClientRect']
  }
  if (typeof Element !== 'undefined' && !Element.prototype.getClientRects) {
    Element.prototype.getClientRects = (() => [rect()]) as unknown as Element['getClientRects']
  }
  if (typeof Text !== 'undefined' && !(Text.prototype as unknown as { getClientRects?: unknown }).getClientRects) {
    ;(Text.prototype as unknown as { getClientRects: unknown }).getClientRects = () => [rect()]
  }
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function makeSessionView(overrides: Partial<SessionViewState> = {}) {
  const state = {
    agentId: 's-1',
    sessions: [{ id: 's-1', title: 'Test Agent', updatedAt: Date.now() }],
    nodes: [],
    trajectory: [],
    inbox: [],
    approvals: [],
    approvalMode: 'auto',
    pending: false,
    ...overrides,
  } as unknown as SessionViewState
  const decideApproval = vi.fn(async () => undefined)
  const setApprovalMode = vi.fn(async () => undefined)
  const view = {
    subscribe: () => () => undefined,
    get: () => state,
    load: async () => undefined,
    setApprovalMode,
    decideApproval,
  } as unknown as SessionViewService
  return { view, decideApproval, setApprovalMode }
}

function renderRail(view: SessionViewService) {
  return render(
    <MemoryRouter>
      <ApprovalsRail
        {...({
          sessionView: view,
          useSessionView: bindSessionView(view),
          renderSlot: () => null,
        } as unknown as ComponentProps<typeof ApprovalsRail>)}
      />
    </MemoryRouter>,
  )
}

function stubConfigFetch(
  toolCatalog: Array<{ name: string; description: string }> = [],
  agentMode: 'minimal' | 'file' | 'plan' | 'standard' = 'standard',
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/chat/config')) {
        return new Response(
          JSON.stringify({
            agentMode,
            provider: 'deepseek',
            model: 'deepseek-v4',
            toolCatalog,
            providers: { deepseek: { configured: true } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 })
    }),
  )
}

test('Agent mode menu stays strictly tool-scope modes (minimal / file / standard) without Plan', async () => {
  stubConfigFetch()
  const { view } = makeSessionView()
  renderRail(view)

  fireEvent.click(await screen.findByRole('button', { name: /Agent 模式/ }))
  const menu = await screen.findByRole('menu')
  const options = within(menu).getAllByRole('menuitemradio')
  assert.deepEqual(
    options.map((item) => item.textContent?.trim()),
    ['极简', '数据', '标准'],
  )
  assert.equal(within(menu).queryByRole('menuitemradio', { name: /计划/ }), null)
  // solid 16px heroicons only: icons render as filled svg
  assert.ok(menu.querySelectorAll('svg[fill="currentColor"]').length >= 3)

  fireEvent.click(within(menu).getByRole('menuitemradio', { name: /数据/ }))
  await waitFor(() => {
    const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    const posted = calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
    assert.ok(posted, 'POST /api/chat/config expected')
    assert.deepEqual(JSON.parse(String((posted![1] as RequestInit).body)), { agentMode: 'file' })
  })
})

test('Agent mode preserves server plan state on trigger without re-adding Plan to tool-scope menu and allows switching to standard', async () => {
  stubConfigFetch([], 'plan')
  const { view } = makeSessionView()
  renderRail(view)

  const trigger = await screen.findByRole('button', { name: /Agent 模式：计划/ })
  fireEvent.click(trigger)
  const menu = await screen.findByRole('menu')
  const options = within(menu).getAllByRole('menuitemradio')
  assert.deepEqual(
    options.map((item) => item.textContent?.trim()),
    ['极简', '数据', '标准'],
  )
  assert.equal(within(menu).queryByRole('menuitemradio', { name: /计划/ }), null)
  assert.equal(
    options.every((item) => item.getAttribute('aria-checked') === 'false'),
    true,
  )

  fireEvent.click(within(menu).getByRole('menuitemradio', { name: /标准/ }))
  await waitFor(() => {
    const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    const posted = calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
    assert.ok(posted, 'switching from plan to standard must POST /api/chat/config')
    assert.deepEqual(JSON.parse(String((posted![1] as RequestInit).body)), { agentMode: 'standard' })
  })
})

test('Approval mode menu offers Accept Edits and forwards it to setApprovalMode', async () => {
  stubConfigFetch()
  const { view, setApprovalMode } = makeSessionView({ approvalMode: 'accept-edits' })
  renderRail(view)

  const trigger = await screen.findByRole('button', { name: /工具审批：接受编辑/ })
  fireEvent.click(trigger)
  const menu = await screen.findByRole('menu')
  const options = within(menu).getAllByRole('menuitemradio')
  assert.deepEqual(
    options.map((item) => item.textContent?.trim()),
    ['自动', '接受编辑', '拦截'],
  )
  assert.equal(within(menu).getByRole('menuitemradio', { name: /接受编辑/ }).getAttribute('aria-checked'), 'true')

  fireEvent.click(within(menu).getByRole('menuitemradio', { name: /拦截/ }))
  assert.deepEqual(setApprovalMode.mock.calls[0], ['hold'])
})

test('Approval card offers once / session / deny with scoped decisions', async () => {
  stubConfigFetch()
  const { view, decideApproval } = makeSessionView({
    approvals: [{ id: 'ap-1', name: 'bash', args: { command: 'git status' } }] as never,
  })
  renderRail(view)

  const actions = document.querySelector('.dock-approval-card-actions') as HTMLElement
  assert.ok(actions)
  const labels = within(actions)
    .getAllByRole('button')
    .map((item) => item.textContent?.trim())
  assert.deepEqual(labels, ['允许本次', '本会话始终允许', '拒绝'])
  assert.equal(screen.queryByTestId('brand-corner-mascot'), null)

  fireEvent.click(screen.getByTestId('approval-allow-once'))
  fireEvent.click(screen.getByTestId('approval-allow-session'))
  fireEvent.click(screen.getByTestId('approval-deny'))
  assert.deepEqual(decideApproval.mock.calls, [
    ['ap-1', true, { scope: 'once' }],
    ['ap-1', true, { scope: 'session' }],
    ['ap-1', false],
  ])
})

test('resolveComposerSendKind steers while running and wakes when idle', () => {
  assert.equal(resolveComposerSendKind(true, 'steer'), 'steer')
  assert.equal(resolveComposerSendKind(true, 'queue'), 'wake')
  assert.equal(resolveComposerSendKind(false, 'steer'), 'wake')
})

test('running composer keeps clean Cursor UX: submits to queue by default, clicking send on a queued row triggers true mid-turn steer', async () => {
  stubConfigFetch([{ name: 'search', description: '搜索代码' }])
  const sent: Array<{ text: string; kind?: string; extraTools?: string[] }> = []
  const steered: Array<string | undefined> = []
  let flushedCount = 0
  const target: ChatComposerTarget = {
    agentId: 'sess-steer',
    pending: true,
    inbox: [
      { id: 'i-1', kind: 'steer', text: '换个思路' },
      { id: 'i-2', kind: 'wake', text: '之后再看日志' },
      { id: 'i-3', kind: 'inject', text: '补充一句' },
    ],
    send: async (text, kind, extraTools) => {
      sent.push({ text, kind, extraTools })
    },
    cancel: async () => undefined,
    flushInbox: async () => {
      flushedCount += 1
      return true
    },
    steerInbox: async (itemId) => {
      steered.push(itemId)
      return true
    },
    dropInboxItem: async () => true,
    controlGoal: async () => undefined,
    ensureSession: async () => 'sess-steer',
  }

  render(
    <MemoryRouter initialEntries={['/agents/sess-steer']}>
      <EmbeddedChatComposer target={target} />
    </MemoryRouter>,
  )

  // No extra mode toggle in the composer bar
  assert.equal(screen.queryByTestId('composer-send-mode'), null)
  assert.equal(screen.queryByTestId('composer-inbox-kind'), null)
  assert.equal(screen.queryByTestId('composer-inbox-flush'), null)

  // Each queued row has an enabled Send button; already-steering rows stay clickable to force-flush
  const steerButtons = await waitFor(() => {
    const found = screen.getAllByTestId('composer-inbox-steer') as HTMLButtonElement[]
    assert.equal(found.length, 3)
    return found
  })
  assert.equal(steerButtons[0]!.disabled, false)
  assert.equal(steerButtons[0]!.classList.contains('is-active'), true)
  assert.equal(steerButtons[1]!.disabled, false)

  // Clicking send on an already-steering row triggers immediate flushInbox
  fireEvent.click(steerButtons[0]!)
  await waitFor(() => assert.equal(flushedCount, 1))

  // Clicking send on a queued wake row triggers true mid-turn steer for that item
  fireEvent.click(steerButtons[1]!)
  await waitFor(() => assert.deepEqual(steered, ['i-2']))

  // Submitting from the composer while running queues (wake) by default
  const submit = document.querySelector<HTMLButtonElement>('.composer-send')!
  assert.equal(submit.getAttribute('data-send-kind'), 'queue')

  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  fireEvent.click(screen.getByRole('button', { name: '添加工具' }))
  const listbox = await waitFor(() => screen.getByRole('listbox', { name: '工具列表' }))
  await waitFor(() => assert.equal(listbox.querySelectorAll('[role="option"]').length, 1))
  fireEvent.keyDown(textbox, { key: 'Enter' })
  await waitFor(() => assert.ok(screen.getByRole('button', { name: /\/search/ })))
  fireEvent.keyDown(textbox, { key: 'Enter' })

  await waitFor(() => assert.equal(sent.length, 1))
  assert.equal(sent[0]?.kind, 'wake')
  assert.deepEqual(sent[0]?.extraTools, ['search'])
})

test('ApprovalsRail renders open-in-terminal icon button in toolbar-start and emits biu:open-chat-terminal (not workbench tab) for native and ACP sessions', async () => {
  stubConfigFetch()
  const chatTerminalEvents: Array<Record<string, unknown>> = []
  const workbenchTerminalEvents: Array<Record<string, unknown>> = []
  const offChat = onAppEvent('biu:open-chat-terminal', (payload) => {
    chatTerminalEvents.push((payload ?? {}) as Record<string, unknown>)
  })
  const offWorkbench = onAppEvent('biu:open-terminal-tab', (payload) => {
    workbenchTerminalEvents.push((payload ?? {}) as Record<string, unknown>)
  })
  try {
    // 1. Native BIU session -> `biu attach <agentId>` with session cwd
    const native = makeSessionView({
      agentId: 'sess-native-1',
      sessions: [
        {
          id: 'sess-native-1',
          title: 'Native',
          eventCount: 2,
          updatedAt: Date.now(),
          project: { name: 'demo', path: '/tmp/demo-proj', boundAt: Date.now() },
        },
      ],
    })
    const rendered = renderRail(native.view)
    const btn = await screen.findByTestId('dock-open-terminal')
    assert.ok(btn.closest('.chat-dock-toolbar-start'), 'button sits in toolbar-start right after folder/pick icons')
    fireEvent.click(btn)
    assert.equal(workbenchTerminalEvents.length, 0)
    assert.equal(chatTerminalEvents.length, 1)
    assert.deepEqual(chatTerminalEvents[0], {
      cliId: 'biu',
      mode: 'interactive',
      cwd: '/tmp/demo-proj',
      title: 'Native',
      initialCommand: 'biu attach sess-native-1',
      agentId: 'sess-native-1',
    })
    rendered.unmount()

    // 2. ACP CLI session -> launches matching CLI interactively with session agentId
    const acp = makeSessionView({
      agentId: 'sess-acp-1',
      sessions: [
        {
          id: 'sess-acp-1',
          title: 'Claude',
          eventCount: 2,
          updatedAt: Date.now(),
          runtime: 'acp',
          acp: { preset: 'claude-code', command: 'claude' },
          project: { name: 'demo', path: '/tmp/demo-acp', boundAt: Date.now() },
        },
      ],
    })
    renderRail(acp.view)
    fireEvent.click(await screen.findByTestId('dock-open-terminal'))
    assert.equal(workbenchTerminalEvents.length, 0)
    assert.equal(chatTerminalEvents.length, 2)
    assert.deepEqual(chatTerminalEvents[1], {
      cliId: 'claude-code',
      mode: 'interactive',
      cwd: '/tmp/demo-acp',
      title: 'Claude',
      agentId: 'sess-acp-1',
    })
  } finally {
    offChat()
    offWorkbench()
  }
})
