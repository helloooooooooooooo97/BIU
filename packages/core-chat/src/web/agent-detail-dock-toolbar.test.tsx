/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { MemoryRouter } from 'react-router-dom'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { Context } from 'cordis'
import * as slotsPlugin from '@biu/web-slots'
import { bindProjectView, ProjectViewService } from '@biu/web-slots/project-view'
import { bindSessionView, type SessionViewService, type SessionViewState } from '@biu/web-session-view'
import { setChatOverlay } from '@biu/web-app-shell/chat-overlay'
import { onAppEvent } from '@biu/web-client/app-events'
import { resetWorkspaceEndpoint, setWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { clearAgentStatusesForTests } from '@biu/web-client/agent-status'
import { ApprovalsRail } from './approvals.tsx'
import { resetChatConfigGet } from './chat-config.ts'
import { SessionRecordChat } from './sessions-chrome.tsx'
import {
  registerChatScrollToBottom,
  resetChatScrollBottomForTests,
  setChatScrollAway,
} from './thread/scroll-bottom-store.ts'

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeSessionView(overrides: Partial<SessionViewState> = {}) {
  const setApprovalMode = vi.fn(async () => undefined)
  const decideApproval = vi.fn(async () => undefined)
  const refreshSessions = vi.fn(async () => undefined)
  const setProjectMeta = vi.fn()
  const state = {
    agentId: 'agent-main',
    sessions: [
      {
        id: 'agent-main',
        title: '主对话代理',
        eventCount: 2,
        updatedAt: 100,
        project: { name: 'main-repo', path: '/workspace/main-repo', boundAt: 10 },
      },
      {
        id: 'agent-detail',
        title: '详情页子代理',
        eventCount: 2,
        updatedAt: 200,
        project: { name: 'detail-repo', path: '/workspace/detail-repo', boundAt: 20 },
      },
    ],
    nodes: [],
    events: [],
    trajectory: [],
    inbox: [],
    approvals: [],
    approvalMode: 'auto',
    pending: false,
    switchingSession: false,
    hasMoreOlder: false,
    loadingOlder: false,
    agentStates: {},
    ...overrides,
  } as unknown as SessionViewState
  const service = {
    subscribe: () => () => undefined,
    get: () => state,
    load: async () => undefined,
    loadOlder: async () => false,
    refreshSessions,
    setApprovalMode,
    decideApproval,
    setProjectMeta,
  } as unknown as SessionViewService
  return { service, state, setApprovalMode, decideApproval, refreshSessions, setProjectMeta }
}

beforeEach(() => {
  localStorage.clear()
  resetChatConfigGet()
  resetChatScrollBottomForTests()
  resetWorkspaceEndpoint()
  clearAgentStatusesForTests()
  setChatOverlay(false)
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
  setChatOverlay(false)
  resetChatConfigGet()
  resetChatScrollBottomForTests()
  resetWorkspaceEndpoint()
  clearAgentStatusesForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Agent detail dock toolbar & multi-instance isolation', () => {
  it('renders dock toolbar above embedded composer with project, header-tools, terminal, template, and approval controls while hiding overlay-only controls', async () => {
    setChatOverlay(true)
    const terminalEvents: Array<Record<string, unknown>> = []
    const workbenchTerminalEvents: Array<Record<string, unknown>> = []
    const offTerminal = onAppEvent('biu:open-chat-terminal', (detail) => {
      terminalEvents.push((detail ?? {}) as Record<string, unknown>)
    })
    const offWorkbenchTerminal = onAppEvent('biu:open-terminal-tab', (detail) => {
      workbenchTerminalEvents.push((detail ?? {}) as Record<string, unknown>)
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({
            views: [{ id: 'all', name: '全部代理', locked: false, viewRole: 'owner', recordTemplates: [] }],
          })
        }
        if (url.includes('/api/agents/agent-detail/inspector')) {
          return jsonResponse({ agentId: 'agent-detail', agentMode: 'file', templateId: 'file' })
        }
        if (url.includes('/api/agents/agent-detail')) {
          return jsonResponse({
            id: 'agent-detail',
            events: [],
            project: { name: 'detail-repo', path: '/workspace/detail-repo', boundAt: 20 },
          })
        }
        return jsonResponse({ agentMode: 'standard', configured: true, toolCatalog: [] })
      }),
    )

    try {
      const ctx = new Context()
      await ctx.plugin(slotsPlugin)
      ctx.slots.fill('root', () => null, {
        children: { 'header-tools': { kind: 'list' } },
      })
      ctx.slots.place(
        'header-tools',
        () => createElement('button', { type: 'button', 'data-testid': 'detail-pick-toggle' }, 'Pick'),
        { key: 'pick-toggle', order: 10 },
      )
      const { service } = makeSessionView()

      const view = render(
        <MemoryRouter>
          <SessionRecordChat
            record={{ id: 'agent-detail', title: '详情页子代理' }}
            field="events"
            spec={{ type: 'file', label: '会话' }}
            value={[]}
            sessionView={service}
            slots={ctx.slots}
          />
        </MemoryRouter>,
      )

      const composerArea = view.getByTestId('session-record-composer')
      const toolbar = within(composerArea).getByRole('toolbar')
      assert.ok(toolbar.classList.contains('chat-dock-toolbar'))

      // Left controls: project folder (bound to detail-repo), header-tools slot, terminal button
      assert.ok(within(toolbar).getByRole('button', { name: '项目文件夹：detail-repo' }))
      assert.ok(within(toolbar).getByTestId('detail-pick-toggle'))
      const termBtn = within(toolbar).getByTestId('dock-open-terminal')
      assert.ok(termBtn)

      // Right controls: scroll-to-bottom, agent template trigger, approval mode trigger
      assert.ok(within(toolbar).getByTestId('chat-scroll-to-bottom'))
      assert.ok(within(toolbar).getByTestId('agent-mode-trigger'))
      assert.ok(within(toolbar).getByTestId('approval-mode-trigger'))

      // Main-overlay-only toggle must NOT appear in detail page even when overlayOpen=true
      assert.equal(within(toolbar).queryByTestId('chat-overlay-thread-toggle'), null)

      // Terminal button targets detail agent & its project cwd inline (not workbench tab)
      fireEvent.click(termBtn)
      assert.equal(workbenchTerminalEvents.length, 0)
      assert.equal(terminalEvents.length, 1)
      assert.equal(terminalEvents[0]?.agentId, 'agent-detail')
      assert.equal(terminalEvents[0]?.cwd, '/workspace/detail-repo')
      assert.equal(terminalEvents[0]?.title, '详情页子代理')
    } finally {
      offTerminal()
      offWorkbenchTerminal()
    }
  })

  it('scopes template switch, project binding, and approval cards strictly to detail targetAgentId without mutating main agent', async () => {
    setWorkspaceEndpoint({ mode: 'cloud', origin: 'https://cloud.example.com', workspaceId: 'ws-1', token: 'tok' })
    const calls: Array<{ method: string; url: string; body?: unknown }> = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        calls.push({ method, url, body })

        if (method === 'GET' && url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({
            views: [
              {
                id: 'all',
                name: '全部代理',
                locked: false,
                viewRole: 'owner',
                recordTemplates: [
                  {
                    id: 'tpl_detail',
                    title: '子代理专用模板',
                    agent: { baseMode: 'minimal', tools: [], extraTools: [], skills: [] },
                    updatedAt: 500,
                  },
                ],
              },
            ],
          })
        }
        if (method === 'GET' && url.includes('/api/agents/agent-main/inspector')) {
          return jsonResponse({ agentId: 'agent-main', agentMode: 'standard', templateId: 'standard' })
        }
        if (method === 'GET' && url.includes('/api/agents/agent-detail/inspector')) {
          return jsonResponse({ agentId: 'agent-detail', agentMode: 'standard', templateId: 'standard' })
        }
        if (method === 'PATCH' && url.includes('/api/agents/agent-detail/config')) {
          return jsonResponse({ ok: true })
        }
        if (method === 'GET' && url.includes('/api/workspace/folders')) {
          return jsonResponse({
            current: '/workspace',
            parent: null,
            folders: [{ name: 'new-detail-proj', path: '/workspace/new-detail-proj', hasGit: true, updatedAt: 10 }],
          })
        }
        if (method === 'PUT' && url.includes('/api/agents/agent-detail/project')) {
          return jsonResponse({
            ok: true,
            project: { name: 'new-detail-proj', path: '/workspace/new-detail-proj', boundAt: 300 },
          })
        }
        if (method === 'GET' && url.includes('/api/agents/agent-detail')) {
          return jsonResponse({
            id: 'agent-detail',
            events: [],
            project: { name: 'detail-repo', path: '/workspace/detail-repo', boundAt: 20 },
          })
        }
        return jsonResponse({ agentMode: 'standard', configured: true, toolCatalog: [] })
      }),
    )

    const ctx = new Context()
    const projectView = new ProjectViewService(ctx)
    await projectView.attachSession('agent-main', { name: 'main-repo', path: '/workspace/main-repo', boundAt: 10 })
    const useProjectView = bindProjectView(projectView)

    const { service, setApprovalMode, decideApproval, setProjectMeta } = makeSessionView({
      approvals: [
        { id: 'ap-main', name: 'bash', args: { cmd: 'pwd' }, agentId: 'agent-main' },
        { id: 'ap-detail', name: 'write_file', args: { path: 'a.ts' }, agentId: 'agent-detail' },
      ],
    })
    const useSessionView = bindSessionView(service)

    const view = render(
      <MemoryRouter>
        <div data-testid="main-dock-host">
          <ApprovalsRail
            sessionView={service}
            useSessionView={useSessionView}
            projectView={projectView}
            useProjectView={useProjectView}
            renderSlot={() => null}
          />
        </div>
        <div data-testid="detail-dock-host">
          <SessionRecordChat
            record={{ id: 'agent-detail', title: '详情页子代理' }}
            field="events"
            spec={{ type: 'file', label: '会话' }}
            value={[]}
            sessionView={service}
          />
        </div>
      </MemoryRouter>,
    )

    const mainHost = view.getByTestId('main-dock-host')
    const detailHost = view.getByTestId('detail-dock-host')

    // 1) Detail approval card shows ONLY agent-detail's pending approval (not ap-main)
    const detailCards = detailHost.querySelectorAll('.dock-approval-card')
    assert.equal(detailCards.length, 1)
    assert.match(detailCards[0]?.textContent ?? '', /write_file/)
    assert.doesNotMatch(detailCards[0]?.textContent ?? '', /bash/)
    fireEvent.click(within(detailHost).getByTestId('approval-allow-once'))
    assert.deepEqual(decideApproval.mock.calls, [['ap-detail', true, { scope: 'once' }]])

    // 2) Template switch in detail page ONLY patches /api/agents/agent-detail/config (never main, never global /api/chat/config)
    fireEvent.click(within(detailHost).getByTestId('agent-mode-trigger'))
    await waitFor(() => {
      assert.ok(within(detailHost).getByTestId('agent-template-option-tpl_detail'))
    })
    fireEvent.click(within(detailHost).getByTestId('agent-template-option-tpl_detail'))
    await waitFor(() => {
      assert.ok(calls.some((c) => c.method === 'PATCH' && c.url.includes('/api/agents/agent-detail/config')))
    })
    assert.equal(
      calls.some((c) => c.method === 'PATCH' && c.url.includes('/api/agents/agent-main/config')),
      false,
      'must never patch main agent config',
    )
    assert.equal(
      calls.some((c) => c.method === 'POST' && c.url.includes('/api/chat/config')),
      false,
      'detail template switch must not overwrite global /api/chat/config default',
    )

    // 3) Approval mode switch in detail page invokes setApprovalMode without touching main agentId
    fireEvent.click(within(detailHost).getByTestId('approval-mode-trigger'))
    const approvalMenu = within(detailHost).getByRole('menu')
    fireEvent.click(within(approvalMenu).getByRole('menuitemradio', { name: /拦截/ }))
    assert.deepEqual(setApprovalMode.mock.calls, [['hold']])
    assert.equal(service.get().agentId, 'agent-main')

    // 4) Project binding in detail page opens ONLY ONE cloud picker and binds ONLY agent-detail without touching global projectView
    fireEvent.click(within(detailHost).getByRole('button', { name: '项目文件夹：detail-repo' }))
    await waitFor(() => {
      assert.equal(document.querySelectorAll('[data-testid="cloud-folder-picker"]').length, 1)
      assert.ok(document.querySelector('[data-testid="cloud-folder-item-new-detail-proj"]'))
    })
    // Global projectView for main agent remains completely untouched
    assert.equal(projectView.get().pickerOpen, false)
    assert.equal(projectView.get().agentId, 'agent-main')
    assert.equal(projectView.get().project?.name, 'main-repo')

    fireEvent.click(document.querySelector('[data-testid="cloud-folder-item-new-detail-proj"]')!)
    fireEvent.click(document.querySelector('[data-testid="cloud-folder-bind-btn"]')!)
    await waitFor(() => {
      assert.equal(document.querySelectorAll('[data-testid="cloud-folder-picker"]').length, 0)
      assert.ok(within(detailHost).getByRole('button', { name: '项目文件夹：new-detail-proj' }))
    })
    assert.ok(calls.some((c) => c.method === 'PUT' && c.url.includes('/api/agents/agent-detail/project')))
    assert.equal(calls.some((c) => c.method === 'PUT' && c.url.includes('/api/agents/agent-main/project')), false)
    assert.equal(projectView.get().project?.name, 'main-repo')
    assert.equal(setProjectMeta.mock.calls.length, 0)
    assert.ok(within(mainHost).getByRole('button', { name: '项目文件夹：main-repo' }))
  })

  it('prevents duplicate SaveTemplateDialog instances when main dock and detail dock are mounted simultaneously', async () => {
    const inspectorCalls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/inspector')) inspectorCalls.push(url)
        if (url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({
            views: [{ id: 'all', name: '全部代理', locked: false, viewRole: 'owner', recordTemplates: [] }],
          })
        }
        if (url.includes('/api/agents/agent-main/inspector')) {
          return jsonResponse({ agentId: 'agent-main', title: '主代理快照', agentMode: 'standard' })
        }
        if (url.includes('/api/agents/agent-detail/inspector')) {
          return jsonResponse({ agentId: 'agent-detail', title: '详情代理快照', agentMode: 'minimal' })
        }
        if (url.includes('/api/agents/agent-detail')) {
          return jsonResponse({ id: 'agent-detail', events: [] })
        }
        return jsonResponse({ agentMode: 'standard', configured: true, toolCatalog: [] })
      }),
    )

    const ctx = new Context()
    const projectView = new ProjectViewService(ctx)
    const useProjectView = bindProjectView(projectView)
    const { service } = makeSessionView()
    const useSessionView = bindSessionView(service)

    const view = render(
      <MemoryRouter>
        <div data-testid="main-dock-host">
          <ApprovalsRail
            sessionView={service}
            useSessionView={useSessionView}
            projectView={projectView}
            useProjectView={useProjectView}
            renderSlot={() => null}
          />
        </div>
        <div data-testid="detail-dock-host">
          <SessionRecordChat
            record={{ id: 'agent-detail', title: '详情页子代理' }}
            field="events"
            spec={{ type: 'file', label: '会话' }}
            value={[]}
            sessionView={service}
          />
        </div>
      </MemoryRouter>,
    )

    const detailHost = view.getByTestId('detail-dock-host')

    // Case 1: Clicking "Save as template" inside detail toolbar opens exactly ONE dialog targeted to agent-detail
    fireEvent.click(within(detailHost).getByTestId('agent-mode-trigger'))
    fireEvent.click(within(detailHost).getByTestId('agent-mode-save-template'))

    await waitFor(() => {
      const dialogs = document.querySelectorAll('[data-testid="save-template-dialog"]')
      assert.equal(dialogs.length, 1)
      const nameInput = document.querySelector('[data-testid="save-template-name"]') as HTMLInputElement | null
      assert.equal(nameInput?.value, '详情代理快照')
    })
    assert.ok(inspectorCalls.some((u) => u.includes('/api/agents/agent-detail/inspector')))

    // Close it
    fireEvent.click(document.querySelector('[data-testid="save-template-cancel"]')!)
    await waitFor(() => {
      assert.equal(document.querySelectorAll('[data-testid="save-template-dialog"]').length, 0)
    })

    // Case 2: Global biu:open-save-template-dialog event opens exactly ONE dialog (main host only, no duplicate)
    act(() => {
      window.dispatchEvent(
        new CustomEvent('biu:open-save-template-dialog', {
          cancelable: true,
          detail: { agentId: 'agent-main', defaultTitle: '主代理快照' },
        }),
      )
    })

    await waitFor(() => {
      const dialogs = document.querySelectorAll('[data-testid="save-template-dialog"]')
      assert.equal(dialogs.length, 1, 'global event must open exactly one SaveTemplateDialog')
      const nameInput = document.querySelector('[data-testid="save-template-name"]') as HTMLInputElement | null
      assert.equal(nameInput?.value, '主代理快照')
    })
  })

  it('isolates scroll-to-bottom state and click handler between main chat and detail chat', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({
            views: [{ id: 'all', name: '全部代理', locked: false, viewRole: 'owner', recordTemplates: [] }],
          })
        }
        if (url.includes('/api/agents/agent-detail')) {
          return jsonResponse({
            id: 'agent-detail',
            events: [
              { type: 'user/message', text: '问', kind: 'wake', seq: 1, ts: 1000 },
              { type: 'assistant/message', text: '答', seq: 2, ts: 1001 },
            ],
          })
        }
        return jsonResponse({ agentMode: 'standard', configured: true, toolCatalog: [] })
      }),
    )

    const mainScrollSpy = vi.fn()
    const unregisterMain = registerChatScrollToBottom(mainScrollSpy)

    try {
      const ctx = new Context()
      const projectView = new ProjectViewService(ctx)
      const useProjectView = bindProjectView(projectView)
      const { service } = makeSessionView()
      const useSessionView = bindSessionView(service)

      const view = render(
        <MemoryRouter>
          <div data-testid="main-dock-host">
            <ApprovalsRail
              sessionView={service}
              useSessionView={useSessionView}
              projectView={projectView}
              useProjectView={useProjectView}
              renderSlot={() => null}
            />
          </div>
          <div className="fsdb-right-body" data-testid="detail-scroller">
            <div data-testid="detail-dock-host">
              <SessionRecordChat
                record={{ id: 'agent-detail', title: '详情页子代理' }}
                field="events"
                spec={{ type: 'file', label: '会话' }}
                value={null}
                sessionView={service}
              />
            </div>
          </div>
        </MemoryRouter>,
      )

      const scroller = view.getByTestId('detail-scroller')
      const detailScrollTo = vi.fn((opts?: ScrollToOptions) => {
        if (opts && typeof opts.top === 'number') scroller.scrollTop = opts.top
      })
      Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true })
      Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true })
      Object.defineProperty(scroller, 'scrollTo', { value: detailScrollTo, configurable: true })
      scroller.scrollTop = 1400

      await waitFor(
        () => {
          assert.ok(view.getByText('答'))
        },
        { timeout: 5000 },
      )

      const mainScrollBtn = within(view.getByTestId('main-dock-host')).getByTestId('chat-scroll-to-bottom')
      const detailScrollBtn = within(view.getByTestId('detail-dock-host')).getByTestId('chat-scroll-to-bottom')

      // Scrolling main chat away ONLY shows main button, NOT detail button
      act(() => {
        setChatScrollAway(true)
      })
      assert.equal(mainScrollBtn.classList.contains('is-visible'), true)
      assert.equal(detailScrollBtn.classList.contains('is-visible'), false)

      act(() => {
        setChatScrollAway(false)
      })
      assert.equal(mainScrollBtn.classList.contains('is-visible'), false)

      // Scrolling detail container up (>160px from bottom) ONLY shows detail button, NOT main button
      scroller.scrollTop = 1000
      fireEvent.scroll(scroller)
      assert.equal(detailScrollBtn.classList.contains('is-visible'), true)
      assert.equal(mainScrollBtn.classList.contains('is-visible'), false)

      // Clicking detail scroll-to-bottom scrolls detail scroller and NEVER calls main handler
      fireEvent.click(detailScrollBtn)
      assert.equal(detailScrollTo.mock.calls.length, 1)
      assert.equal(mainScrollSpy.mock.calls.length, 0)
      assert.equal(detailScrollBtn.classList.contains('is-visible'), false)
    } finally {
      unregisterMain()
    }
  })

  it('defines narrow-container @container chat-dock safeguards in chat-dock.css', () => {
    const css = readFileSync(resolve(import.meta.dirname, './chat-dock.css'), 'utf8')
    assert.match(css, /\.dock-icon-btn\s*\{[^}]*flex:\s*none;/s)
    assert.match(css, /@container chat-dock \(max-width:\s*320px\)/)
    assert.match(css, /100cqi/)
  })
})
