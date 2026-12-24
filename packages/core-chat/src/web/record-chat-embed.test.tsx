/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import type { SessionViewService, SessionViewState } from '@biu/web-session-view'
import { scrollComposerSelectionIntoEditor } from './composer-helpers.ts'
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

test('SessionRecordChat uses embed ChatStage variant, unpins immediately on upward wheel/touchmove, and guards programmatic scrollTop writes', async () => {
  const resizeCallbacks: Array<() => void> = []
  class FakeResizeObserver {
    private cb: () => void
    constructor(cb: () => void) {
      this.cb = cb
      resizeCallbacks.push(cb)
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/chat/config') {
        return new Response(JSON.stringify({ provider: 'deepseek', model: 'deepseek-v4-flash', toolCatalog: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/agent-scroll' && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            id: 'agent-scroll',
            busy: false,
            hasMore: false,
            events: [
              { type: 'user/message', text: '滚动问题一', kind: 'wake', seq: 1, ts: 1000 },
              { type: 'assistant/message', text: '滚动回复一', seq: 2, ts: 1001 },
              { type: 'turn/end', turn: 1, reason: 'complete', seq: 3, ts: 1002 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }),
  )

  const { service } = makeFakeSessionView('agent-sidebar')
  const { bus, emit } = makeSnapshotBus()
  const view = render(
    <MemoryRouter>
      <div className="fsdb-right-body" data-testid="embed-scroller">
        <SessionRecordChat
          record={{ id: 'agent-scroll', title: '滚动测试代理' }}
          field="events"
          spec={{ type: 'file', label: '会话' }}
          value={null}
          sessionView={service}
          snapshot={bus}
        />
      </div>
    </MemoryRouter>,
  )

  const scroller = view.getByTestId('embed-scroller')
  let mockScrollHeight = 1600
  let mockScrollTop = 0
  let dispatchSyncScrollOnWrite = false
  Object.defineProperty(scroller, 'scrollHeight', { get: () => mockScrollHeight, configurable: true })
  Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true })
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => mockScrollTop,
    set: (v: number) => {
      mockScrollTop = v
      if (dispatchSyncScrollOnWrite) {
        scroller.dispatchEvent(new Event('scroll'))
      }
    },
    configurable: true,
  })

  await waitFor(() => {
    assert.ok(view.getByText('滚动回复一'))
  })

  // 1) ChatStage must use embed variant utilities (never overflow-y-auto / overscroll-contain / flex-1)
  const stage = view.container.querySelector('.chat-stage') as HTMLElement | null
  assert.ok(stage)
  assert.match(stage.className, /\bflex-none\b/)
  assert.match(stage.className, /\boverflow-visible\b/)
  assert.match(stage.className, /\boverscroll-auto\b/)
  assert.doesNotMatch(stage.className, /\bflex-1\b|\boverflow-y-auto\b|\boverflow-x-hidden\b|\boverscroll-contain\b/)

  assert.equal(scroller.scrollTop, 1600)

  // 2) Programmatic scrollTop shrink triggering synchronous scroll must NOT falsely unpin stickToBottomRef
  dispatchSyncScrollOnWrite = true
  mockScrollHeight = 1400
  act(() => {
    for (const cb of resizeCallbacks) cb()
  })
  assert.equal(scroller.scrollTop, 1400)
  // Still pinned: growing content keeps sticking to bottom
  mockScrollHeight = 1700
  act(() => {
    for (const cb of resizeCallbacks) cb()
  })
  assert.equal(scroller.scrollTop, 1700)
  dispatchSyncScrollOnWrite = false

  // 3) Upward wheel immediately unpins BEFORE any scroll event fires, so ResizeObserver does not yank scrollTop back
  fireEvent.wheel(scroller, { deltaY: -40 })
  mockScrollTop = 900
  mockScrollHeight = 2000
  act(() => {
    for (const cb of resizeCallbacks) cb()
  })
  assert.equal(scroller.scrollTop, 900, 'upward wheel must immediately unpin stickToBottom before ResizeObserver')
  fireEvent.scroll(scroller)

  // 4) Scrolling back down to bottom re-pins stickToBottom
  mockScrollTop = 1400 // scrollHeight(2000) - clientHeight(600) = 1400 -> distanceFromChatBottom === 0
  fireEvent.scroll(scroller)
  mockScrollHeight = 2200
  act(() => {
    for (const cb of resizeCallbacks) cb()
  })
  assert.equal(scroller.scrollTop, 2200, 'scrolling back to bottom must re-pin stickToBottom')

  // 5) Upward touchmove (finger dragging down => clientY increases) immediately unpins before streaming/ResizeObserver
  fireEvent.touchStart(scroller, { touches: [{ clientY: 200 }] })
  fireEvent.touchMove(scroller, { touches: [{ clientY: 240 }] })
  mockScrollTop = 1100
  mockScrollHeight = 2500
  act(() => {
    emit('session', {
      agentId: 'agent-scroll',
      event: { type: 'assistant/chunk', text: '追加流式内容', seq: 10, ts: 2000 },
    })
    for (const cb of resizeCallbacks) cb()
  })
  assert.equal(scroller.scrollTop, 1100, 'upward touchmove must immediately unpin stickToBottom')
})

test('CSS cascade layers keep embedded scroll, sticky overrides, and grid stage rows unshadowed by @layer utilities', () => {
  const root = resolve(import.meta.dirname, '../../../..')
  const styleCss = readFileSync(resolve(root, 'web/style.css'), 'utf8')
  const overlayCss = readFileSync(resolve(root, 'packages/web-app-shell/src/web/overlay-chat.css'), 'utf8')
  const workbenchCss = readFileSync(resolve(root, 'packages/web-app-shell/src/web/workbench.css'), 'utf8')

  const extractLayer = (css: string, layerName: string): string => {
    const marker = `@layer ${layerName} {`
    const start = css.indexOf(marker)
    if (start < 0) return ''
    let depth = 0
    for (let i = start + marker.length - 1; i < css.length; i += 1) {
      const ch = css[i]
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) return css.slice(start + marker.length, i)
      }
    }
    return ''
  }

  const styleComponents = extractLayer(styleCss, 'components')
  const styleUtilities = extractLayer(styleCss, 'utilities')
  const overlayComponents = extractLayer(overlayCss, 'components')
  const overlayUtilities = extractLayer(overlayCss, 'utilities')
  const workbenchComponents = extractLayer(workbenchCss, 'components')
  const workbenchUtilities = extractLayer(workbenchCss, 'utilities')

  // .sticky -> position: static overrides must live in @layer utilities so Tailwind @layer utilities .sticky cannot override them
  assert.doesNotMatch(styleComponents, /\.chat-pane \.chat-stage \.sticky\s*\{/)
  assert.match(styleUtilities, /\.chat-pane \.chat-stage \.sticky\s*\{[^}]*position:\s*static/s)
  assert.match(styleUtilities, /\.chat-pane \.chat-stage \.chat-turn\.is-live\s*>\s*\[data-chat-kind='user'\]\s*\{[^}]*position:\s*sticky/s)

  assert.doesNotMatch(overlayComponents, /\.chat-overlay-panel \.chat-stage \.sticky\s*\{/)
  assert.match(overlayUtilities, /\.chat-overlay-panel \.chat-stage \.sticky\s*\{[^}]*position:\s*static/s)
  assert.match(
    overlayUtilities,
    /\.chat-overlay-panel \.chat-stage \.chat-turn\.is-live\s*>\s*\[data-chat-kind='user'\]\s*\{[^}]*position:\s*sticky/s,
  )

  // Defensive grid-template-rows: minmax(0, 1fr) on stage grid wrappers
  assert.match(styleComponents, /\.inspector-stage,\s*\.app-stage\s*\{[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\)/s)
  assert.match(workbenchCss, /\.inspector-split-leaf-stage\s*\{[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\)/s)

  // Embedded agent detail scroller must reset scroll-padding-bottom to 0 and disable scroll anchoring on sticky composer
  assert.match(
    styleComponents,
    /\.fsdb-right-body:has\(\.fsdb-detail-stage \.chat-pane-embed\)[\s\S]*?scroll-padding-bottom:\s*0;/,
  )
  assert.match(styleComponents, /\.chat-pane-embed-composer\s*\{[^}]*overflow-anchor:\s*none;/s)

  // Secondary split leaf separates non-scrolling .chat-split-body / .chat-pane-embed from scrolling .chat-stage
  // and mirrors primary .chat-stage / .chat-composer-dock geometry (independent agent-center container, var(--biu-pad-page), var(--biu-chat-max-width), 21px bottom baseline)
  assert.match(styleComponents, /\.chat-pane-embed\s*\{[^}]*padding:\s*0 10px 0;/s)
  assert.match(styleComponents, /\.chat-pane-embed-composer\s*\{[^}]*padding:\s*0 0 calc\(1rem \+ 5px\);/s)
  assert.match(workbenchComponents, /\.chat-split-leaf\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*agent-center;/s)
  assert.match(
    workbenchComponents,
    /@container agent-center \(max-width:\s*960px\)\s*\{[^}]*\.chat-split-body \.chat-stage,\s*\.chat-split-body \.chat-pane-embed-composer\s*\{[^}]*--biu-pad-page:\s*clamp\(32px,\s*calc\(\(100cqi - 640px\) \/ 2\),\s*80px\);/s,
  )
  assert.match(workbenchComponents, /\.chat-split-body\s*\{[^}]*position:\s*relative;[^}]*overflow:\s*hidden;/s)
  assert.doesNotMatch(workbenchComponents, /\.chat-split-body\s*\{[^}]*overflow-y:\s*auto;/s)
  assert.match(
    workbenchComponents,
    /\.chat-split-body\s*>\s*\.chat-pane-embed\s*\{[^}]*flex:\s*1 1 0%;[^}]*height:\s*100%;[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;[^}]*padding:\s*0;[^}]*border-radius:\s*0;[^}]*box-sizing:\s*border-box;/s,
  )
  assert.match(
    workbenchComponents,
    /\.chat-split-body\s+\.chat-overlay-thread\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*flex:\s*1 1 0%;[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;/s,
  )
  assert.match(
    workbenchComponents,
    /\.chat-split-body\s+\.chat-stage\s*>\s*\*\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*var\(--biu-chat-max-width\);[^}]*margin-inline:\s*auto;/s,
  )
  assert.match(
    workbenchComponents,
    /\.chat-split-body\s+\.chat-pane-embed-composer\s*\{[^}]*position:\s*absolute;[^}]*left:\s*0;[^}]*right:\s*0;[^}]*bottom:\s*0;[^}]*padding:\s*0 var\(--biu-pad-page\) calc\(1rem \+ 5px\);/s,
  )
  assert.match(
    workbenchComponents,
    /\.chat-split-body\s+\.chat-pane-embed-composer\s*>\s*\*\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*var\(--biu-chat-max-width\);[^}]*margin-inline:\s*auto;/s,
  )
  assert.match(
    workbenchUtilities,
    /\.chat-split-body\s+\.chat-stage\s*\{[^}]*flex:\s*1 1 0%;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;[^}]*scroll-padding-bottom:\s*0;[^}]*padding-inline:\s*var\(--biu-pad-page\);[^}]*padding-top:\s*0;[^}]*padding-bottom:\s*18rem;/s,
  )
})

test('SessionRecordChat inside .chat-split-body binds scroll, auto-scroll, prefetch, and scroll-to-bottom to .chat-stage with composer detached outside scroll layer', async () => {
  const resizeTargets: Element[] = []
  const resizeCallbacks: Array<() => void> = []
  class FakeResizeObserver {
    private cb: () => void
    constructor(cb: () => void) {
      this.cb = cb
      resizeCallbacks.push(cb)
    }
    observe(target: Element) {
      resizeTargets.push(target)
    }
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)

  const recentEvents = Array.from({ length: 8 }, (_, idx) => {
    const turn = idx + 1
    const base = turn * 3
    return [
      { type: 'user/message' as const, text: `分栏问题-${turn}`, kind: 'wake' as const, seq: base, ts: 1000 + base },
      { type: 'assistant/message' as const, text: `分栏回复-${turn}`, seq: base + 1, ts: 1001 + base },
      { type: 'turn/end' as const, turn, reason: 'complete' as const, seq: base + 2, ts: 1002 + base },
    ]
  }).flat()

  const fetchedUrls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      fetchedUrls.push(`${url.pathname}${url.search}`)
      if (url.pathname === '/api/chat/config') {
        return new Response(JSON.stringify({ provider: 'deepseek', model: 'deepseek-v4-flash', toolCatalog: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/agent-split' && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ id: 'agent-split', busy: false, hasMore: true, events: recentEvents }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }),
  )

  const { service } = makeFakeSessionView('agent-sidebar')
  const view = render(
    <MemoryRouter>
      <div className="chat-split-body" data-testid="split-body">
        <SessionRecordChat
          record={{ id: 'agent-split', title: '副分栏代理' }}
          field="events"
          spec={{ type: 'file', label: '会话' }}
          value={null}
          sessionView={service}
        />
      </div>
    </MemoryRouter>,
  )

  await waitFor(() => {
    assert.ok(view.getByText('分栏回复-8'))
    assert.ok(view.getByTestId('session-record-composer'))
  })

  const splitBody = view.getByTestId('split-body')
  const stage = view.container.querySelector('.chat-stage') as HTMLElement | null
  const composer = view.getByTestId('session-record-composer')
  const scrollBtn = view.getByTestId('chat-scroll-to-bottom')
  assert.ok(stage)
  // Composer must live outside .chat-stage (sibling of .chat-overlay-thread under .chat-pane-embed)
  assert.equal(stage.contains(composer), false)
  assert.equal(composer.parentElement, view.getByTestId('session-record-chat'))
  assert.equal(composer.previousElementSibling?.classList.contains('chat-overlay-thread'), true)

  // ResizeObserver must observe .chat-stage (and inner children once mounted)
  assert.ok(resizeTargets.includes(stage))

  let splitBodyScrollTop = 0
  Object.defineProperty(splitBody, 'scrollTop', {
    get: () => splitBodyScrollTop,
    set: (v: number) => {
      splitBodyScrollTop = v
    },
    configurable: true,
  })

  let stageScrollHeight = 1600
  let stageScrollTop = 0
  const scrollToSpy = vi.fn(({ top }: { top: number }) => {
    stageScrollTop = top
  })
  Object.defineProperty(stage, 'scrollHeight', { get: () => stageScrollHeight, configurable: true })
  Object.defineProperty(stage, 'clientHeight', { value: 600, configurable: true })
  Object.defineProperty(stage, 'scrollTop', {
    get: () => stageScrollTop,
    set: (v: number) => {
      stageScrollTop = v
    },
    configurable: true,
  })
  Object.defineProperty(stage, 'scrollTo', { value: scrollToSpy, configurable: true })

  // Trigger resize auto-scroll: .chat-stage scrolls to bottom, .chat-split-body remains untouched at 0
  act(() => {
    for (const cb of resizeCallbacks) cb()
  })
  assert.equal(stage.scrollTop, 1600)
  assert.equal(splitBody.scrollTop, 0)

  // Scrolling up far from top shows scroll-to-bottom button WITHOUT prematurely loading older turns
  fireEvent.wheel(stage, { deltaY: -80 })
  stageScrollTop = 500
  fireEvent.scroll(stage)
  assert.ok(scrollBtn.classList.contains('is-visible'))
  assert.equal(view.queryByText('分栏回复-1'), null)

  // Scrolling back near top (scrollTop <= 240) triggers lazy reveal of older turns
  stageScrollTop = 100
  fireEvent.scroll(stage)
  await waitFor(() => {
    assert.ok(view.getByText('分栏回复-1'))
  })

  // Clicking scroll-to-bottom button scrolls .chat-stage back to bottom
  fireEvent.click(scrollBtn)
  assert.equal(scrollToSpy.mock.calls.length, 1)
  assert.equal(scrollToSpy.mock.calls[0]?.[0]?.top, 1600)
  assert.equal(splitBody.scrollTop, 0)
  assert.equal(scrollBtn.classList.contains('is-visible'), false)

  // Growing content while pinned keeps .chat-stage stuck at bottom
  stageScrollHeight = 2000
  act(() => {
    for (const cb of resizeCallbacks) cb()
  })
  assert.equal(stage.scrollTop, 2000)
  assert.equal(splitBody.scrollTop, 0)
})

test('typing or focusing inside SessionRecordChat embedded composer while scrolled up does not scroll messages down or re-pin to bottom', async () => {
  const resizeCallbacks: Array<() => void> = []
  class FakeResizeObserver {
    constructor(cb: () => void) {
      resizeCallbacks.push(cb)
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/chat/config') {
        return new Response(JSON.stringify({ provider: 'deepseek', model: 'deepseek-v4-flash', toolCatalog: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/agent-typing-scroll' && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            id: 'agent-typing-scroll',
            busy: false,
            hasMore: false,
            events: [
              { type: 'user/message', text: '历史问题', kind: 'wake', seq: 1, ts: 1000 },
              { type: 'assistant/message', text: '历史长回复', seq: 2, ts: 1001 },
              { type: 'turn/end', turn: 1, reason: 'complete', seq: 3, ts: 1002 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }),
  )

  const { service } = makeFakeSessionView('agent-sidebar')
  const { bus, emit } = makeSnapshotBus()
  const view = render(
    <MemoryRouter>
      <div className="fsdb-right-body" data-testid="embed-scroller">
        <SessionRecordChat
          record={{ id: 'agent-typing-scroll', title: '打字防滚测试' }}
          field="events"
          spec={{ type: 'file', label: '会话' }}
          value={null}
          sessionView={service}
          snapshot={bus}
        />
      </div>
    </MemoryRouter>,
  )

  const scroller = view.getByTestId('embed-scroller')
  let mockScrollHeight = 2000
  let mockScrollTop = 0
  Object.defineProperty(scroller, 'scrollHeight', { get: () => mockScrollHeight, configurable: true })
  Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true })
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => mockScrollTop,
    set: (v: number) => {
      mockScrollTop = v
    },
    configurable: true,
  })

  const textbox = await waitFor(() => {
    assert.ok(view.getByText('历史长回复'))
    const el = view.container.querySelector<HTMLElement>('[data-testid="session-record-composer"] [role="textbox"]')
    assert.ok(el)
    return el
  })

  // User scrolls up to read history (away from bottom: maxScroll = 1400, user stops at 850)
  fireEvent.wheel(scroller, { deltaY: -80 })
  mockScrollTop = 850
  fireEvent.scroll(scroller)

  // User focuses composer and types characters; simulate browser native caret/focus downward scroll jump
  fireEvent.focusIn(textbox)
  fireEvent.keyDown(textbox, { key: 'a' })
  fireEvent.input(textbox)
  mockScrollTop = 920
  fireEvent.scroll(scroller)
  assert.equal(scroller.scrollTop, 850, 'typing in embedded composer must restore pre-typing scrollTop instead of drifting down')

  // Even a larger browser scroll jump near the bottom during typing must be rejected and NOT re-pin stickToBottom
  fireEvent.keyDown(textbox, { key: 'b' })
  mockScrollTop = 1380
  fireEvent.scroll(scroller)
  assert.equal(scroller.scrollTop, 850)

  // Incoming streaming output + ResizeObserver must STILL respect user's away-from-bottom reading position
  mockScrollHeight = 2400
  act(() => {
    emit('session', {
      agentId: 'agent-typing-scroll',
      event: { type: 'assistant/chunk', text: '后台流式新内容', seq: 10, ts: 2000 },
    })
    for (const cb of resizeCallbacks) cb()
  })
  assert.equal(scroller.scrollTop, 850, 'streaming updates while typing away from bottom must not yank viewport down')

  // Explicit downward wheel clears the typing guard and lets the user scroll manually
  fireEvent.wheel(scroller, { deltaY: 120 })
  mockScrollTop = 1100
  fireEvent.scroll(scroller)
  assert.equal(scroller.scrollTop, 1100)
})

test('scrollComposerSelectionIntoEditor scrolls only .composer-editor and never outer .fsdb-right-body', () => {
  const outer = document.createElement('div')
  outer.className = 'fsdb-right-body'
  let outerTop = 420
  Object.defineProperty(outer, 'scrollTop', {
    get: () => outerTop,
    set: (v: number) => {
      outerTop = v
    },
    configurable: true,
  })

  const box = document.createElement('div')
  box.className = 'composer-editor'
  let boxTop = 0
  Object.defineProperty(box, 'scrollHeight', { value: 320, configurable: true })
  Object.defineProperty(box, 'clientHeight', { value: 120, configurable: true })
  Object.defineProperty(box, 'scrollTop', {
    get: () => boxTop,
    set: (v: number) => {
      boxTop = v
    },
    configurable: true,
  })
  box.getBoundingClientRect = () => ({ top: 500, bottom: 620, left: 0, right: 300, width: 300, height: 120, x: 0, y: 500, toJSON: () => ({}) })

  const dom = document.createElement('div')
  box.appendChild(dom)
  outer.appendChild(box)

  const handled = scrollComposerSelectionIntoEditor({
    dom,
    state: { selection: { head: 10 } },
    coordsAtPos: () => ({ top: 615, bottom: 640 }),
  })

  assert.equal(handled, true)
  assert.equal(box.scrollTop, 24, 'only internal .composer-editor should scroll to reveal caret')
  assert.equal(outer.scrollTop, 420, 'outer .fsdb-right-body must never be scrolled by composer selection reveal')
})
