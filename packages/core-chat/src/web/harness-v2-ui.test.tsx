/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import type { ComponentProps } from 'react'
import { MemoryRouter } from 'react-router-dom'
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

function stubConfigFetch(toolCatalog: Array<{ name: string; description: string }> = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/chat/config')) {
        return new Response(
          JSON.stringify({
            agentMode: 'standard',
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

test('running composer shows steer/queue badges on inbox chips and submits steer by default', async () => {
  stubConfigFetch([{ name: 'search', description: '搜索代码' }])
  const sent: Array<{ text: string; kind?: string; extraTools?: string[] }> = []
  const flushed: number[] = []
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
      flushed.push(1)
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

  const badges = await waitFor(() => {
    const found = screen.getAllByTestId('composer-inbox-kind')
    assert.equal(found.length, 3)
    return found
  })
  assert.deepEqual(
    badges.map((item) => item.textContent),
    ['纠偏', '排队', '排队'],
  )
  assert.ok(badges[0]!.classList.contains('composer-inbox-kind-steer'))

  // 插队打断 flushes the queue
  fireEvent.click(screen.getByTestId('composer-inbox-flush'))
  await waitFor(() => assert.equal(flushed.length, 1))

  // default send mode while running = steer
  const toggle = screen.getByTestId('composer-send-mode')
  assert.equal(toggle.getAttribute('data-send-mode'), 'steer')
  const submit = document.querySelector<HTMLButtonElement>('.composer-send')!
  assert.equal(submit.getAttribute('data-send-kind'), 'steer')
  assert.equal(submit.title, '步间纠偏（下一步注入，不中断）')

  const textbox = await waitFor(() => screen.getByRole('textbox', { name: '会话输入' }))
  async function submitWithPickedTool() {
    fireEvent.click(screen.getByRole('button', { name: '添加工具' }))
    const listbox = await waitFor(() => screen.getByRole('listbox', { name: '工具列表' }))
    await waitFor(() => assert.equal(listbox.querySelectorAll('[role="option"]').length, 1))
    fireEvent.keyDown(textbox, { key: 'Enter' })
    await waitFor(() => assert.ok(screen.getByRole('button', { name: /\/search/ })))
    fireEvent.keyDown(textbox, { key: 'Enter' })
  }

  await submitWithPickedTool()
  await waitFor(() => assert.equal(sent.length, 1))
  assert.equal(sent[0]?.kind, 'steer')
  assert.deepEqual(sent[0]?.extraTools, ['search'])

  // toggle to queue → plain wake
  fireEvent.click(screen.getByTestId('composer-send-mode'))
  assert.equal(screen.getByTestId('composer-send-mode').getAttribute('data-send-mode'), 'queue')
  await submitWithPickedTool()
  await waitFor(() => assert.equal(sent.length, 2))
  assert.equal(sent[1]?.kind, 'wake')
})
