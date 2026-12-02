/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import type { SessionViewService, SessionViewState } from '@biu/web-session-view'
import { SessionRecordChat, type SessionSnapshotBus } from './sessions-chrome.tsx'
import { ChannelStage } from './channel-view.tsx'
import { resetChannelStore } from './channel-store.ts'

beforeEach(() => {
  localStorage.clear()
  resetChannelStore()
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

function makeFakeSessionView(activeSessionId: string): {
  service: SessionViewService
  sendSpy: ReturnType<typeof vi.fn>
} {
  const sendSpy = vi.fn(async () => undefined)
  const state = {
    sessionId: activeSessionId,
    sessions: [{ id: activeSessionId, title: '侧栏代理', eventCount: 1, updatedAt: 1 }],
    nodes: [],
    events: [],
    pending: false,
    inbox: [],
    busySessions: {},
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
    ensureSession: vi.fn(async () => activeSessionId),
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
          busy: false,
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
      return new Response(JSON.stringify({ sessionId: 'agent-opened', busy: true, queued: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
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
      sessionId: 'agent-opened',
      event: { type: 'assistant/chunk', text: '正在分析…', seq: 10, ts: 2000 },
    })
  })
  await waitFor(() => {
    assert.ok(view.getByText('正在分析…'))
  })
})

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

test('embedded ChannelStage renders real IM messages (with PickChip, not raw markdown), includes composer, and keeps thread state local', async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://test.local')
    if (url.pathname === '/api/channels/ch-space' && (!init?.method || init.method === 'GET')) {
      return new Response(
        JSON.stringify({
          myAccountId: 'acc-97',
          canManageMembers: true,
          channel: {
            id: 'ch-space',
            workspaceId: 'ws-1',
            kind: 'channel',
            dmKey: '',
            name: '空间群',
            topic: '',
            accessMode: 'workspace',
            createdBy: 'acc-97',
            createdAt: 1,
            updatedAt: 2,
            memberCount: 2,
            agentCount: 1,
            lastMessageAt: 2000,
            lastMessageText: 'hi',
          },
          members: [
            { id: 'm-1', channelId: 'ch-space', memberType: 'account', memberId: 'acc-97', name: '97', role: 'owner', createdAt: 1 },
          ],
          messages: [
            {
              id: 'msg-1',
              channelId: 'ch-space',
              seq: 1,
              senderType: 'account',
              senderId: 'acc-97',
              senderName: '97',
              text: '你好 <pick>{"kind":"block","id":"/pages/p1::b1","label":"1. Two Sum"}</pick>',
              mentions: [],
              attachments: [],
              reactions: [],
              createdAt: 1000,
              threadSummary: { replyCount: 1, lastReplyAt: 1500, participantCount: 1, participantNames: ['97'] },
            },
          ],
          activities: [],
          hasMoreMessages: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.pathname === '/api/channels/ch-space/threads/msg-1') {
      return new Response(
        JSON.stringify({
          root: {
            id: 'msg-1',
            channelId: 'ch-space',
            seq: 1,
            senderType: 'account',
            senderId: 'acc-97',
            senderName: '97',
            text: '你好',
            mentions: [],
            attachments: [],
            reactions: [],
            createdAt: 1000,
          },
          replies: [
            {
              id: 'msg-r1',
              channelId: 'ch-space',
              seq: 2,
              senderType: 'account',
              senderId: 'acc-97',
              senderName: '97',
              threadRootId: 'msg-1',
              text: '讨论串里的回复',
              mentions: [],
              attachments: [],
              reactions: [],
              createdAt: 1500,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.pathname === '/api/channels/ch-space/read') {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)

  const view = render(
    <MemoryRouter initialEntries={['/database/channels/record/ch-space']}>
      <LocationProbe />
      <ChannelStage channelId="ch-space" embed />
    </MemoryRouter>,
  )

  await waitFor(() => {
    assert.ok(view.getByTestId('channel-record-chat'))
    assert.ok(view.getByTestId('channel-messages'))
    assert.ok(view.getByText('1. Two Sum'))
    assert.ok(view.getByTestId('channel-record-composer'))
    assert.ok(view.container.querySelector('form.composer-pill'))
  })

  // 嵌入态不应重复渲染顶部主频道 header 或右侧悬浮头像轨
  assert.equal(view.queryByTestId('channel-title'), null)
  assert.equal(view.queryByTestId('channel-floating-rail'), null)
  // 原文中的 <pick> JSON 不应作为纯文本裸露
  assert.doesNotMatch(view.getByTestId('channel-messages').textContent ?? '', /<pick>/)

  // 点击讨论串时应保持在本地状态，不污染记录详情 URL 的 searchParams
  const threadBtn = view.getByTestId('channel-thread-bar-msg-1')
  fireEvent.click(threadBtn)
  await waitFor(() => {
    assert.ok(view.getByText('讨论串里的回复'))
    assert.ok(view.getByTestId('channel-breadcrumb-parent'))
  })
  assert.equal(view.getByTestId('loc-probe').textContent, '/database/channels/record/ch-space')
})

test('embedded ChannelStage lazily mounts recent messages, reveals older on demand, and auto-scrolls outer scroller to bottom', async () => {
  const manyMessages = Array.from({ length: 16 }, (_, i) => ({
    id: `m-${i + 1}`,
    channelId: 'ch-many',
    seq: i + 1,
    senderType: 'account' as const,
    senderId: 'acc-97',
    senderName: '97',
    text: `频道消息-${i + 1}`,
    mentions: [],
    attachments: [],
    reactions: [],
    createdAt: 1000 + i * 100,
  }))
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/channels/ch-many' && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            myAccountId: 'acc-97',
            canManageMembers: true,
            channel: {
              id: 'ch-many',
              workspaceId: 'ws-1',
              kind: 'channel',
              dmKey: '',
              name: '长聊天频道',
              topic: '',
              accessMode: 'workspace',
              createdBy: 'acc-97',
              createdAt: 1,
              updatedAt: 2,
              memberCount: 1,
              agentCount: 0,
              lastMessageAt: 3000,
              lastMessageText: '频道消息-16',
            },
            members: [
              { id: 'm-1', channelId: 'ch-many', memberType: 'account', memberId: 'acc-97', name: '97', role: 'owner', createdAt: 1 },
            ],
            messages: manyMessages,
            activities: [],
            hasMoreMessages: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true, members: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )

  const view = render(
    <MemoryRouter initialEntries={['/database/channels/record/ch-many']}>
      <div className="fsdb-right-body" data-testid="channel-embed-scroller">
        <ChannelStage channelId="ch-many" embed />
      </div>
    </MemoryRouter>,
  )

  const scroller = view.getByTestId('channel-embed-scroller')
  Object.defineProperty(scroller, 'scrollHeight', { value: 1800, configurable: true })
  Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true })

  // 首屏仅挂载最近 12 条（5..16），更早的 1..4 暂不挂载
  await waitFor(() => {
    assert.ok(view.getByText('频道消息-16'))
    assert.ok(view.getByText('频道消息-5'))
    assert.ok(view.getByTestId('channel-load-older'))
  })
  assert.equal(view.queryByText('频道消息-1'), null)
  assert.equal(scroller.scrollTop, 1800)

  // 点击加载更早消息后才展开 1..4
  fireEvent.click(view.getByTestId('channel-load-older'))
  await waitFor(() => {
    assert.ok(view.getByText('频道消息-1'))
  })
})
