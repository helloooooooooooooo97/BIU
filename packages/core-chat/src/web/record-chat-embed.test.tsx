/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import type { SessionViewService, SessionViewState } from '@biu/web-session-view'
import { SessionRecordChat, type SessionSnapshotBus } from './sessions-chrome.tsx'

beforeEach(() => {
  localStorage.clear()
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function makeFakeSessionView(activeAgentId: string): {
  service: SessionViewService
  sendSpy: ReturnType<typeof vi.fn>
} {
  const sendSpy = vi.fn(async () => undefined)
  const state = {
    agentId: activeAgentId,
    sessions: [{ id: activeAgentId, title: '侧栏代理', eventCount: 1, updatedAt: 1 }],
    nodes: [],
    events: [],
    inbox: [],
    agentStates: {},
    error: undefined,
  } as unknown as SessionViewState
  const service = {
    subscribe: () => () => undefined,
    get: () => state,
    send: sendSpy,
    cancel: vi.fn(async () => undefined),
    flushInbox: vi.fn(async () => false),
    dropInboxItem: vi.fn(async () => true),
    controlGoal: vi.fn(async () => undefined),
    ensureSession: vi.fn(async () => activeAgentId),
    refreshSessions: vi.fn(async () => undefined),
  } as unknown as SessionViewService
  return { service, sendSpy }
}

function makeSnapshotBus() {
  const handlers = new Map<string, Set<(payload: unknown) => void>>()
  const bus: SessionSnapshotBus = {
    onMessage: (type, fn) => {
      let set = handlers.get(type)
      if (!set) {
        set = new Set()
        handlers.set(type, set)
      }
      set.add(fn)
      return () => {
        set?.delete(fn)
      }
    },
  }
  const emit = (type: string, payload: unknown) => {
    for (const fn of handlers.get(type) ?? []) fn(payload)
  }
  return { bus, emit }
}

function LocationProbe() {
  const loc = useLocation()
  return <div data-testid="loc-probe">{`${loc.pathname}${loc.search}`}</div>
}

test('SessionRecordChat renders composer below messages, sends to record.id independently of active sidebar session, and streams live WS replies', async () => {
  const sentBodies: Array<{ url: string; body: Record<string, unknown> }> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://test.local')
    if (url.pathname === '/api/chat/config') {
      return new Response(JSON.stringify({ provider: 'deepseek', model: 'deepseek-v4-flash', toolCatalog: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.pathname === '/api/agents/agent-opened' && (!init?.method || init.method === 'GET')) {
      return new Response(
        JSON.stringify({
          id: 'agent-opened',
          agentState: {
            agentId: 'agent-opened',
            revision: 1,
            state: 'idle',
            engine: { kind: 'native' },
            updatedAt: 1005,
          },
          events: [
            { type: 'user/message', text: '历史问题一', kind: 'wake', seq: 1, ts: 1000 },
            { type: 'assistant/message', text: '历史回复一', seq: 2, ts: 1001 },
            { type: 'turn/end', turn: 1, reason: 'complete', seq: 3, ts: 1002 },
            { type: 'user/message', text: '历史问题二', kind: 'wake', seq: 4, ts: 1003 },
            { type: 'assistant/message', text: '历史回复二', seq: 5, ts: 1004 },
            { type: 'turn/end', turn: 2, reason: 'complete', seq: 6, ts: 1005 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.pathname === '/api/agents/agent-opened/messages' && init?.method === 'POST') {
      sentBodies.push({ url: url.pathname, body: JSON.parse(String(init.body ?? '{}')) })
      return new Response(
        JSON.stringify({
          agentId: 'agent-opened',
          agentState: {
            agentId: 'agent-opened',
            revision: 2,
            state: 'working',
            engine: { kind: 'native' },
            updatedAt: 1010,
          },
          queued: false,
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)

  const { service, sendSpy } = makeFakeSessionView('agent-sidebar')
  const { bus, emit } = makeSnapshotBus()
  localStorage.setItem('chat.draft', JSON.stringify({ 'agent-opened': '帮我分析一下' }))

  const view = render(
    <MemoryRouter initialEntries={['/database/agents/record/agent-opened']}>
      <LocationProbe />
      <SessionRecordChat
        record={{ id: 'agent-opened', title: '用户消息分析代理' }}
        field="events"
        spec={{ type: 'file', label: '会话' }}
        value={null}
        sessionView={service}
        snapshot={bus}
      />
    </MemoryRouter>,
  )

  await waitFor(
    () => {
      assert.ok(view.getByText('历史回复一'))
      assert.ok(view.getByText('历史回复二'))
      assert.ok(view.getByTestId('session-record-composer'))
      const sendBtn = view.container.querySelector('button.composer-send') as HTMLButtonElement | null
      assert.ok(sendBtn && !sendBtn.disabled)
    },
    { timeout: 5000 },
  )

  // 默认排序应为时间正序：较早消息在上、最新消息在最下方
  const threadText = view.getByTestId('session-record-chat').textContent ?? ''
  assert.ok(threadText.indexOf('历史回复一') < threadText.indexOf('历史回复二'))

  const form = view.container.querySelector('form.composer-pill') as HTMLFormElement
  assert.ok(form)
  fireEvent.submit(form)

  await waitFor(() => {
    assert.equal(sentBodies.length, 1)
  })
  assert.equal(sentBodies[0]?.url, '/api/agents/agent-opened/messages')
  assert.equal(sentBodies[0]?.body.text, '帮我分析一下')
  assert.equal(sentBodies[0]?.body.wait, false)
  // 不应走侧栏 sessionView.send，且不应把当前记录页路由跳走
  assert.equal(sendSpy.mock.calls.length, 0)
  assert.equal(view.getByTestId('loc-probe').textContent, '/database/agents/record/agent-opened')

  // 实时 WS 事件流回该代理（即使侧栏当前开着别的代理）
  act(() => {
    emit('session', {
      agentId: 'agent-opened',
      event: { type: 'assistant/chunk', text: '正在分析…', seq: 10, ts: 2000 },
    })
  })
  await waitFor(() => {
    assert.ok(view.getByText('正在分析…'))
  })
}, 15_000)

test('SessionRecordChat lazily mounts only recent turns, loads older turns on demand, and auto-scrolls outer scroller to bottom', async () => {
  const recentEvents = Array.from({ length: 8 }, (_, idx) => {
    const turn = idx + 1
    const base = turn * 3
    return [
      { type: 'user/message' as const, text: `用户问题-${turn}`, kind: 'wake' as const, seq: base, ts: 1000 + base },
      { type: 'assistant/message' as const, text: `助手回复-${turn}`, seq: base + 1, ts: 1001 + base },
      { type: 'turn/end' as const, turn, reason: 'complete' as const, seq: base + 2, ts: 1002 + base },
    ]
  }).flat()
  const fetchedUrls: string[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://test.local')
    fetchedUrls.push(`${url.pathname}${url.search}`)
    if (url.pathname === '/api/chat/config') {
      return new Response(JSON.stringify({ provider: 'deepseek', model: 'deepseek-v4-flash', toolCatalog: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.pathname === '/api/agents/agent-lazy' && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ id: 'agent-lazy', busy: false, hasMore: true, events: recentEvents }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.pathname === '/api/agents/agent-lazy/events') {
      return new Response(
        JSON.stringify({
          id: 'agent-lazy',
          hasMore: false,
          events: [
            { type: 'user/message', text: '更早问题-0', kind: 'wake', seq: 1, ts: 500 },
            { type: 'assistant/message', text: '更早回复-0', seq: 2, ts: 501 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)

  const { service } = makeFakeSessionView('agent-sidebar')
  const view = render(
    <MemoryRouter>
      <div className="fsdb-right-body" data-testid="embed-scroller">
        <SessionRecordChat
          record={{ id: 'agent-lazy', title: '长会话代理' }}
          field="events"
          spec={{ type: 'file', label: '会话' }}
          value={null}
          sessionView={service}
        />
      </div>
    </MemoryRouter>,
  )

  const scroller = view.getByTestId('embed-scroller')
  Object.defineProperty(scroller, 'scrollHeight', { value: 1600, configurable: true })
  Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true })

  // 首屏只挂最近 6 轮（3..8），较早的 1..2 暂不挂载
  await waitFor(
    () => {
      assert.ok(view.getByText('助手回复-8'))
      assert.ok(view.getByText('助手回复-3'))
      assert.ok(view.getByTestId('session-record-load-older'))
    },
    { timeout: 5000 },
  )
  assert.equal(view.queryByText('助手回复-1'), null)
  assert.ok(fetchedUrls.some((u) => u.startsWith('/api/agents/agent-lazy?turns=12')))
  // 首次挂载自动下滚到底部
  assert.equal(scroller.scrollTop, 1600)

  // 点击加载更早消息：先展开本地窗口中的 1..2
  fireEvent.click(view.getByTestId('session-record-load-older'))
  await waitFor(() => {
    assert.ok(view.getByText('助手回复-1'))
  })

  // 再次点击：向服务端按 beforeSeq 拉取更早历史
  fireEvent.click(view.getByTestId('session-record-load-older'))
  await waitFor(() => {
    assert.ok(view.getByText('更早回复-0'))
  })
  assert.ok(fetchedUrls.some((u) => u.startsWith('/api/agents/agent-lazy/events?beforeSeq=3&turns=12')))
})

test('SessionRecordChat hides embedded composer when readOnly is true', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(JSON.stringify({ id: 'agent-ro', busy: false, events: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  )
  const { service } = makeFakeSessionView('agent-sidebar')
  const view = render(
    <MemoryRouter>
      <SessionRecordChat
        record={{ id: 'agent-ro', title: '只读代理' }}
        field="events"
        spec={{ type: 'file', label: '会话' }}
        value={[]}
        readOnly
        sessionView={service}
      />
    </MemoryRouter>,
  )
  await waitFor(() => {
    assert.ok(view.getByTestId('session-record-chat'))
  })
  assert.equal(view.queryByTestId('session-record-composer'), null)
})

test('SessionRecordChat passes activeSession into embedded composer so ACP runtime icon matches primary composer', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/chat/config') {
        return new Response(JSON.stringify({ provider: 'deepseek', model: 'deepseek-v4-flash', toolCatalog: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/acp/presets') {
        return new Response(JSON.stringify({ supported: true, presets: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({
          id: 'agent-acp',
          agentState: {
            agentId: 'agent-acp',
            revision: 1,
            state: 'idle',
            engine: {
              kind: 'acp',
              acp: { preset: 'claude', command: 'npx', args: ['-y', '@zed-industries/claude-code-acp'], model: 'opus' },
            },
            updatedAt: 100,
          },
          events: [],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )
    }),
  )

  const { service } = makeFakeSessionView('agent-sidebar')
  const state = service.get()
  ;(state.sessions as unknown as Array<Record<string, unknown>>).push({
    id: 'agent-acp',
    title: 'ACP 代理',
    eventCount: 1,
    updatedAt: 2,
    runtime: 'acp',
    acp: { preset: 'claude', command: 'npx', args: ['-y', '@zed-industries/claude-code-acp'], model: 'opus' },
  })

  const view = render(
    <MemoryRouter>
      <SessionRecordChat
        record={{ id: 'agent-acp', title: 'ACP 代理' }}
        field="events"
        spec={{ type: 'file', label: '会话' }}
        value={[]}
        sessionView={service}
      />
    </MemoryRouter>,
  )

  await waitFor(() => {
    const trigger = view.container.querySelector('[data-testid="composer-model-trigger"]')
    assert.ok(trigger, 'embedded composer should render model trigger')
    assert.ok(trigger.classList.contains('is-acp'), 'embedded composer should reflect ACP runtime from activeSession')
    assert.ok(trigger.querySelector('svg[data-acp-icon="claude-code"]'), 'embedded composer should render Claude ACP icon')
  })
})
