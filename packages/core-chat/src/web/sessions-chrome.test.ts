/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { ensureNamespaceLoaded, setLocalePreference } from '@biu/public-i18n'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { applyHostAgentState, clearAgentStatusesForTests, getAgentStatus } from '@biu/web-client/agent-status'
import type { SessionViewService, SessionViewState } from '@biu/web-session-view'
import { afterEach, test, vi } from 'vitest'
import { CHAT_I18N_NS } from './locales/index.ts'
import { RECORD_CHAT_FETCH_TURNS, SessionRecordChat, sessionsChrome } from './sessions-chrome.tsx'

afterEach(() => {
  cleanup()
  clearAgentStatusesForTests()
  setLocalePreference('zh-CN')
  vi.restoreAllMocks()
})

test('sessionsChrome renders standalone mascot icon, plain title label, and formatted mascot cells', () => {
  const chrome = sessionsChrome()
  assert.equal(typeof chrome.Title, 'function')
  assert.equal(typeof chrome.Icon, 'function')
  assert.equal(typeof chrome.Content, 'function')
  assert.equal(typeof chrome.cells?.mascotShape, 'function')
  assert.equal(typeof chrome.cells?.mascotColor, 'function')
  assert.equal(typeof chrome.cells?.mascotEye, 'function')

  const Icon = chrome.Icon!
  const Title = chrome.Title!
  const ShapeCell = chrome.cells!.mascotShape!
  const EyeCell = chrome.cells!.mascotEye!

  const record = { id: 'sess-1', mascot: { shape: 'blob', color: 'mint', eye: 0 } }
  const iconView = render(createElement(Icon, { record, size: 24 }))
  assert.ok(iconView.container.querySelector('.sidebar-mascot'))
  assert.equal(iconView.container.querySelector('.agent-status-ring'), null)
  iconView.unmount()

  applyHostAgentState({
    agentId: 'sess-1',
    revision: 1,
    state: 'waiting',
    waitingCount: 1,
    engine: { kind: 'native' },
    updatedAt: 100,
  })
  const waitingIconView = render(createElement(Icon, { record, size: 24 }))
  assert.ok(waitingIconView.container.querySelector('.agent-status-ring.is-waiting'))
  waitingIconView.unmount()

  const titleView = render(createElement(Title, { record, label: '研发助手' }))
  const titleEl = titleView.container.querySelector('.sessions-title-label')
  assert.ok(titleEl)
  assert.equal(titleEl.textContent, '研发助手')
  assert.equal(titleView.container.querySelector('.sessions-title'), null)
  titleView.unmount()

  const shapeView = render(
    createElement(ShapeCell, { field: 'mascotShape', spec: { type: 'string' }, value: 'blob', record, fallback: '' }),
  )
  assert.ok((shapeView.container.textContent ?? '').length > 0)
  shapeView.unmount()

  const invalidEye = render(
    createElement(EyeCell, { field: 'mascotEye', spec: { type: 'number' }, value: 'not-a-number', record, fallback: '' }),
  )
  assert.equal(invalidEye.container.textContent, '—')
})

test('sessionsChrome registers trajectory detailTab with TimelineGanttIcon and localized label', async () => {
  const chrome = sessionsChrome()
  assert.equal(chrome.detailTabs?.length, 1)
  const tab = chrome.detailTabs?.[0]
  assert.ok(tab)
  assert.equal(tab.id, 'trajectory')
  assert.equal(tab.kind, 'custom')
  assert.equal(typeof tab.Icon, 'function')
  assert.equal(typeof tab.Panel, 'function')
  assert.equal(tab.when?.({ id: 'agent-1' }), true)
  assert.equal(tab.when?.({ id: '' }), false)

  const iconView = render(createElement(tab.Icon!))
  assert.equal(iconView.container.querySelector('svg')?.getAttribute('data-icon'), 'trajectory-timeline')
  iconView.unmount()

  setLocalePreference('zh-CN')
  const zhLabel = typeof tab.label === 'function' ? tab.label({ id: 'agent-1' }) : tab.label
  assert.equal(zhLabel, '轨迹')

  await ensureNamespaceLoaded(CHAT_I18N_NS, 'en-US')
  setLocalePreference('en-US')
  const enLabel = typeof tab.label === 'function' ? tab.label({ id: 'agent-1' }) : tab.label
  assert.equal(enLabel, 'Trajectory')
})

test('SessionRecordChat fetches recent turns with no-store and subscribes to live sessionView updates', async () => {
  const requests: Array<{ url: string; cache?: RequestCache }> = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    requests.push({ url, cache: init?.cache })
    return new Response(
      JSON.stringify({
        events: [
          { seq: 1, type: 'user/message', ts: 1700000000000, text: '历史提问' },
          { seq: 2, type: 'assistant/message', ts: 1700000001000, text: '历史回复' },
        ],
        hasMore: false,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })

  let subscribed = 0
  const state = {
    agentId: 'other-session',
    sessions: [],
    nodes: [],
    trajectory: [],
    inbox: [],
    pending: false,
    switchingSession: false,
    hasMoreOlder: false,
    loadingOlder: false,
    busyAgents: {},
  } as unknown as SessionViewState
  const sessionView = {
    subscribe: () => {
      subscribed += 1
      return () => undefined
    },
    get: () => state,
  } as unknown as SessionViewService

  const view = render(
    createElement(
      MemoryRouter,
      null,
      createElement(SessionRecordChat, {
        path: '/agents',
        record: { id: 'sess-42' },
        field: 'content',
        spec: { type: 'file' },
        value: null,
        schema: { fields: { ...REQUIRED_RECORD_FIELDS } },
        sessionView,
      }),
    ),
  )

  assert.ok(view.container.querySelector('.chat-pane-embed'))
  assert.ok(subscribed >= 1)

  await waitFor(() => {
    assert.ok(
      requests.some(
        (req) => req.url === `/api/agents/sess-42?turns=${RECORD_CHAT_FETCH_TURNS}` && req.cache === 'no-store',
      ),
    )
  })
})

test('SessionRecordChat ignores stale lower-revision agent/state and HTTP snapshots', async () => {
  const handlers = new Map<string, Set<(payload: unknown) => void>>()
  const snapshot = {
    onMessage: (type: string, fn: (payload: unknown) => void) => {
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
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    return new Response(
      JSON.stringify({
        events: [],
        agentState: {
          agentId: 'sess-stale',
          revision: 1,
          state: 'idle',
          engine: { kind: 'native' },
          updatedAt: 100,
        },
        hasMore: false,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })

  applyHostAgentState({
    agentId: 'sess-stale',
    revision: 5,
    state: 'working',
    engine: { kind: 'native' },
    updatedAt: 500,
  })

  const state = {
    agentId: 'other-session',
    sessions: [],
    nodes: [],
    trajectory: [],
    inbox: [],
    switchingSession: false,
    hasMoreOlder: false,
    loadingOlder: false,
    agentStates: {},
  } as unknown as SessionViewState
  const sessionView = {
    subscribe: () => () => undefined,
    get: () => state,
  } as unknown as SessionViewService

  render(
    createElement(
      MemoryRouter,
      null,
      createElement(SessionRecordChat, {
        path: '/agents',
        record: { id: 'sess-stale' },
        field: 'content',
        spec: { type: 'file' },
        value: null,
        schema: { fields: { ...REQUIRED_RECORD_FIELDS } },
        sessionView,
        snapshot,
      }),
    ),
  )

  await waitFor(() => {
    assert.equal(getAgentStatus('sess-stale')?.state, 'working')
  })

  // Stale WS agent/state (rev 2 < 5) must be dropped without overwriting active state
  act(() => {
    for (const fn of handlers.get('agent/state') ?? []) {
      fn({
        agentId: 'sess-stale',
        revision: 2,
        state: 'idle',
        engine: { kind: 'native' },
        updatedAt: 200,
      })
    }
  })
  assert.equal(getAgentStatus('sess-stale')?.state, 'working')
})
