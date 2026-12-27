/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement, type ComponentProps } from 'react'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from 'cordis'
import { emitAppEvent, onAppEvent, type OpenViewTemplatesEventDetail } from '@biu/web-client/app-events'
import { bindProjectView, ProjectViewService } from '@biu/web-slots/project-view'
import {
  bindSessionView,
  type SessionViewService,
  type SessionViewState,
} from '@biu/web-session-view'
import { SessionConfigDialog } from '@biu/web-session-view/dialog'
import { ApprovalsRail } from './approvals.tsx'
import { resetChatConfigGet } from './chat-config.ts'

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeSessionView(overrides: Partial<SessionViewState> = {}): SessionViewService {
  const state = {
    agentId: 'agent-1',
    sessions: [{ id: 'agent-1', title: 'Code Reviewer', updatedAt: Date.now() }],
    nodes: [],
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
  return {
    subscribe: () => () => undefined,
    get: () => state,
    load: async () => undefined,
    loadOlder: async () => false,
    refreshSessions: async () => undefined,
    setApprovalMode: vi.fn(async () => undefined),
    decideApproval: vi.fn(async () => undefined),
  } as unknown as SessionViewService
}

function renderApprovalsRail(sessionView: SessionViewService) {
  const ctx = new Context()
  const projectView = new ProjectViewService(ctx)
  const useProjectView = bindProjectView(projectView)
  const useSessionView = bindSessionView(sessionView)
  return render(
    createElement(ApprovalsRail, {
      sessionView,
      useSessionView,
      projectView,
      useProjectView,
      renderSlot: () => null,
    } as unknown as ComponentProps<typeof ApprovalsRail>),
  )
}

beforeEach(() => {
  resetChatConfigGet()
})

afterEach(() => {
  cleanup()
  resetChatConfigGet()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ApprovalsRail View-Owned Agent Template menu & SaveTemplateDialog', () => {
  it('renders builtin templates first, then custom view templates sorted by updatedAt desc, hides plan, and refreshes on view fsdb:change', async () => {
    let customTemplates: Array<Record<string, unknown>> = [
      {
        id: 'tpl_older',
        title: '旧自定义',
        emoji: '🧭',
        description: '较早更新的模板',
        agent: { baseMode: 'standard', tools: [], extraTools: [], skills: [] },
        updatedAt: 100,
      },
      {
        id: 'tpl_newer',
        title: '代码审查官',
        emoji: '🔍',
        description: '严格代码审查',
        agent: { baseMode: 'minimal', tools: [], extraTools: [], skills: [] },
        updatedAt: 200,
      },
    ]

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
                recordTemplates: customTemplates,
              },
            ],
          })
        }
        if (method === 'GET' && url.includes('/api/agents/agent-1/inspector')) {
          return jsonResponse({
            agentId: 'agent-1',
            agentMode: 'standard',
            templateId: 'standard',
            extraTools: [],
            tools: [],
          })
        }
        if (method === 'PATCH' && url.includes('/api/agents/agent-1/config')) {
          return jsonResponse({ ok: true })
        }
        if (method === 'POST' && url.includes('/api/chat/config')) {
          return jsonResponse({ agentMode: body?.agentMode ?? 'minimal', templateId: body?.templateId ?? 'tpl_newer' })
        }
        return jsonResponse({ agentMode: 'standard' })
      }),
    )

    const sessionView = makeSessionView()
    renderApprovalsRail(sessionView)

    fireEvent.click(screen.getByTestId('agent-mode-trigger'))

    await waitFor(() => {
      assert.ok(screen.getByTestId('agent-template-option-tpl_newer'))
    })

    const radios = screen.getAllByRole('menuitemradio')
    const ids = radios.map((el) => el.getAttribute('data-testid'))
    assert.deepEqual(ids, [
      'agent-template-option-minimal',
      'agent-template-option-file',
      'agent-template-option-standard',
      'agent-template-option-tpl_newer',
      'agent-template-option-tpl_older',
    ])
    assert.equal(screen.queryByTestId('agent-template-option-plan'), null)

    // Selecting a custom template updates both session config and global default
    fireEvent.click(screen.getByTestId('agent-template-option-tpl_newer'))
    await waitFor(() => {
      const patchCall = calls.find((c) => c.method === 'PATCH' && c.url.includes('/api/agents/agent-1/config'))
      assert.ok(patchCall)
      assert.deepEqual(patchCall.body, {
        templateId: 'tpl_newer',
        agentMode: 'minimal',
        applyTemplateDefaults: true,
      })
      const globalCall = calls.find((c) => c.method === 'POST' && c.url.includes('/api/chat/config'))
      assert.ok(globalCall)
      assert.deepEqual(globalCall.body, {
        templateId: 'tpl_newer',
        agentMode: 'minimal',
      })
    })

    // Add a new template and emit fsdb:change for views -> list auto-refreshes
    customTemplates = [
      ...customTemplates,
      {
        id: 'tpl_fresh',
        title: '架构规划师',
        emoji: '📐',
        description: '架构方案设计',
        agent: { baseMode: 'standard', tools: [], extraTools: [], skills: [] },
        updatedAt: 300,
      },
    ]
    await act(async () => {
      emitAppEvent('fsdb:change', { scope: 'views', path: '/agents' })
    })
    fireEvent.click(screen.getByTestId('agent-mode-trigger'))
    await waitFor(() => {
      assert.ok(screen.getByTestId('agent-template-option-tpl_fresh'))
    })
  })

  it('clicking ! or Manage All opens dedicated view-templates tab (biu:open-view-templates) without switching mode', async () => {
    const calls: Array<{ method: string; url: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        calls.push({ method, url })
        if (method === 'GET' && url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({
            views: [
              {
                id: 'all',
                name: '全部代理',
                locked: false,
                viewRole: 'editor',
                recordTemplates: [
                  {
                    id: 'tpl_review',
                    title: '代码审查官',
                    emoji: '🔍',
                    description: '审查 PR',
                    agent: { baseMode: 'minimal', tools: [], extraTools: [], skills: [] },
                    updatedAt: 500,
                  },
                ],
              },
            ],
          })
        }
        if (method === 'GET' && url.includes('/api/agents/agent-1/inspector')) {
          return jsonResponse({ agentId: 'agent-1', agentMode: 'standard', templateId: 'standard', extraTools: [], tools: [] })
        }
        return jsonResponse({})
      }),
    )

    const openedEvents: OpenViewTemplatesEventDetail[] = []
    const offOpen = onAppEvent('biu:open-view-templates', (detail) => openedEvents.push(detail))

    try {
      const sessionView = makeSessionView()
      renderApprovalsRail(sessionView)

      fireEvent.click(screen.getByTestId('agent-mode-trigger'))
      await waitFor(() => {
        assert.ok(screen.getByTestId('agent-template-inspect-tpl_review'))
      })

      const inspectBtn = screen.getByTestId('agent-template-inspect-tpl_review')
      assert.equal(inspectBtn.tagName, 'BUTTON')
      assert.ok(inspectBtn.classList.contains('is-clickable'))

      fireEvent.click(inspectBtn)

      // Menu closes immediately
      assert.equal(screen.queryByRole('menu'), null)
      // Emitted biu:open-view-templates targeting the owning view and templateId
      assert.deepEqual(openedEvents, [
        {
          collectionPath: '/agents',
          viewId: 'all',
          viewName: '全部代理',
          templateId: 'tpl_review',
        },
      ])
      // Did NOT switch mode
      assert.equal(
        calls.some((c) => c.method === 'PATCH' || (c.method === 'POST' && c.url.includes('/api/chat/config'))),
        false,
      )

      // Clicking "Manage all templates" opens the view-templates tab for the current view
      fireEvent.click(screen.getByTestId('agent-mode-trigger'))
      fireEvent.click(screen.getByTestId('agent-mode-manage-templates'))
      assert.equal(screen.queryByRole('menu'), null)
      assert.deepEqual(openedEvents.at(-1), {
        collectionPath: '/agents',
        viewId: 'all',
        viewName: '全部代理',
      })

      // Approval mode menu: ! icons remain non-clickable <span> tooltips
      fireEvent.click(screen.getByTestId('approval-mode-trigger'))
      const approvalMenu = screen.getByRole('menu')
      const hints = approvalMenu.querySelectorAll('.dock-icon-hint')
      assert.equal(hints.length, 3)
      for (const hint of hints) {
        assert.equal(hint.tagName, 'SPAN')
        assert.equal(hint.classList.contains('is-clickable'), false)
      }
      fireEvent.click(hints[0]!)
      assert.equal(openedEvents.length, 2)
      assert.equal((sessionView.setApprovalMode as unknown as ReturnType<typeof vi.fn>).mock.calls.length, 0)
    } finally {
      offOpen()
    }
  })

  it('Save current config as template writes into target /agents view via POST /api/db/saved-views and opens view-templates tab', async () => {
    const savedBodies: Array<Record<string, unknown>> = []
    let storedTemplates: Array<Record<string, unknown>> = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined

        if (method === 'GET' && url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({
            views: [
              {
                id: 'all',
                name: '全部代理',
                locked: false,
                viewRole: 'owner',
                recordTemplates: storedTemplates,
              },
            ],
          })
        }
        if (method === 'GET' && url.includes('/api/agents/agent-1/inspector')) {
          return jsonResponse({
            agentId: 'agent-1',
            title: '安全审计助手',
            agentMode: 'minimal',
            templateId: 'minimal',
            extraTools: ['db_read'],
            skills: ['biu-orchestrate'],
            toolsWhitelist: ['bash', 'str_replace_editor', 'db_read'],
            effective: {
              agentMode: 'minimal',
              systemPrompt: '你是严格的安全审计员',
              extraTools: ['db_read'],
              skills: ['biu-orchestrate'],
              tools: ['bash', 'str_replace_editor', 'db_read'],
              runtime: 'acp',
              acp: {
                command: 'agy',
                args: ['acp'],
                model: 'gemini-helium',
                configOptions: { thought_level: 'high' },
              },
            },
            tools: [],
          })
        }
        if (method === 'POST' && url.includes('/api/db/saved-views')) {
          savedBodies.push(body ?? {})
          const upsert = Array.isArray(body?.upsert) ? (body.upsert[0] as Record<string, unknown>) : {}
          storedTemplates = Array.isArray(upsert.recordTemplates)
            ? (upsert.recordTemplates as Array<Record<string, unknown>>)
            : []
          return jsonResponse({
            ok: true,
            views: [
              {
                id: 'all',
                name: '全部代理',
                locked: false,
                viewRole: 'owner',
                recordTemplates: storedTemplates,
              },
            ],
          })
        }
        return jsonResponse({})
      }),
    )

    const openedEvents: OpenViewTemplatesEventDetail[] = []
    const offOpen = onAppEvent('biu:open-view-templates', (detail) => openedEvents.push(detail))

    try {
      const sessionView = makeSessionView()
      renderApprovalsRail(sessionView)

      fireEvent.click(screen.getByTestId('agent-mode-trigger'))
      fireEvent.click(screen.getByTestId('agent-mode-save-template'))

      await waitFor(() => {
        assert.equal(Boolean(screen.queryByTestId('save-template-dialog')), true)
        assert.equal((screen.getByTestId('save-template-name') as HTMLInputElement).value, '安全审计助手')
      })

      const engineCheckbox = screen.getByTestId('save-template-include-engine') as HTMLInputElement
      assert.equal(engineCheckbox.checked, false)

      fireEvent.change(screen.getByTestId('save-template-emoji'), { target: { value: '🛡️' } })
      fireEvent.change(screen.getByTestId('save-template-name'), { target: { value: '安全审计模板' } })
      fireEvent.change(screen.getByTestId('save-template-description'), { target: { value: '只读审计 + 漏洞排查' } })
      fireEvent.click(screen.getByTestId('save-template-submit'))

      await waitFor(() => {
        assert.equal(Boolean(screen.queryByTestId('save-template-dialog')), false)
      })

      assert.equal(savedBodies.length, 1)
      assert.equal(savedBodies[0]?.path, '/agents')
      const firstUpsert = (savedBodies[0]?.upsert as Array<Record<string, unknown>>)[0]!
      assert.equal(firstUpsert.id, 'all')
      const firstList = firstUpsert.recordTemplates as Array<Record<string, unknown>>
      assert.equal(firstList.length, 1)
      assert.equal(firstList[0]?.title, '安全审计模板')
      assert.equal(firstList[0]?.emoji, '🛡️')
      assert.equal(firstList[0]?.body, '你是严格的安全审计员')
      assert.deepEqual(firstList[0]?.agent, {
        baseMode: 'minimal',
        tools: ['bash', 'str_replace_editor', 'db_read'],
        extraTools: ['db_read'],
        skills: ['biu-orchestrate'],
        runtime: '',
        provider: '',
        model: '',
        acpCommand: '',
        acpModel: '',
        acpConfigOptions: '',
      })

      // Newly created template appears in the mode menu right away
      const firstId = String(firstList[0]?.id)
      fireEvent.click(screen.getByTestId('agent-mode-trigger'))
      await waitFor(() => {
        assert.ok(screen.getByTestId(`agent-template-option-${firstId}`))
      })

      // Now test "Save & Open Details" with engine defaults checked
      fireEvent.click(screen.getByTestId('agent-mode-save-template'))
      await waitFor(() => {
        assert.ok(screen.getByTestId('save-template-dialog'))
      })
      fireEvent.click(screen.getByTestId('save-template-include-engine'))
      fireEvent.click(screen.getByTestId('save-template-save-and-open'))

      await waitFor(() => {
        assert.equal(Boolean(screen.queryByTestId('save-template-dialog')), false)
      })
      assert.equal(savedBodies.length, 2)
      const secondList = ((savedBodies[1]?.upsert as Array<Record<string, unknown>>)[0]!.recordTemplates as Array<
        Record<string, unknown>
      >)
      const secondTpl = secondList[1]!
      assert.equal((secondTpl.agent as Record<string, unknown>).runtime, 'acp')
      assert.equal((secondTpl.agent as Record<string, unknown>).acpCommand, 'agy acp')
      assert.equal((secondTpl.agent as Record<string, unknown>).acpModel, 'gemini-helium')
      assert.equal((secondTpl.agent as Record<string, unknown>).acpConfigOptions, '{"thought_level":"high"}')
      assert.deepEqual(openedEvents, [
        {
          collectionPath: '/agents',
          viewId: 'all',
          viewName: '全部代理',
          templateId: String(secondTpl.id),
        },
      ])
    } finally {
      offOpen()
    }
  })

  it('SessionConfigDialog Save as template shortcut opens SaveTemplateDialog via event bridge', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({ views: [{ id: 'all', name: '全部代理', locked: false, recordTemplates: [] }] })
        }
        if (url.includes('/api/agents/agent-1/inspector')) {
          return jsonResponse({
            agentId: 'agent-1',
            title: '配置页代理',
            agentMode: 'standard',
            extraTools: [],
            sources: [],
            tools: [],
          })
        }
        if (url.includes('/api/db/tags')) {
          return jsonResponse({ tags: [] })
        }
        if (url.includes('/api/chat/acp/presets')) {
          return jsonResponse({ supported: false, presets: [] })
        }
        return jsonResponse({})
      }),
    )

    const sessionView = makeSessionView()
    const useSessionView = bindSessionView(sessionView)
    const ctx = new Context()
    const projectView = new ProjectViewService(ctx)
    const useProjectView = bindProjectView(projectView)
    let configClosed = 0

    render(
      createElement(
        'div',
        null,
        createElement(ApprovalsRail, {
          sessionView,
          useSessionView,
          projectView,
          useProjectView,
          renderSlot: () => null,
        } as unknown as ComponentProps<typeof ApprovalsRail>),
        createElement(SessionConfigDialog, {
          open: true,
          onClose: () => {
            configClosed += 1
          },
          sessionView,
          useSessionView,
        }),
      ),
    )

    await waitFor(() => {
      assert.ok(screen.getByTestId('config-save-as-template'))
    })

    fireEvent.click(screen.getByTestId('config-save-as-template'))

    assert.equal(configClosed, 1)
    await waitFor(() => {
      assert.ok(screen.getByTestId('save-template-dialog'))
    })
  })

  it('SaveTemplateDialog displays follow-default label for empty skills and count for explicit skills', async () => {
    let skills: string[] = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/db/saved-views?path=%2Fagents')) {
          return jsonResponse({ views: [{ id: 'all', name: '全部代理', locked: false, recordTemplates: [] }] })
        }
        if (url.includes('/api/agents/agent-1/inspector')) {
          return jsonResponse({
            agentId: 'agent-1',
            title: '技能预览测试',
            agentMode: 'standard',
            extraTools: [],
            skills,
            toolsWhitelist: [],
            effective: {
              agentMode: 'standard',
              skills,
              tools: [],
            },
          })
        }
        return jsonResponse({})
      }),
    )

    const sessionView = makeSessionView()
    renderApprovalsRail(sessionView)

    const readSkillsPreviewText = () => {
      const preview = screen.getByTestId('save-template-preview')
      const items = [...preview.querySelectorAll('.tpl-save-preview-item')]
      const skillsItem = items.find((el) => el.querySelector('.tpl-save-preview-key')?.textContent === '技能')
      return skillsItem?.querySelector('.tpl-save-preview-val')?.textContent?.trim()
    }

    // Empty skills -> "跟随默认"
    fireEvent.click(screen.getByTestId('agent-mode-trigger'))
    fireEvent.click(screen.getByTestId('agent-mode-save-template'))
    await waitFor(() => {
      assert.equal(readSkillsPreviewText(), '跟随默认')
    })

    fireEvent.click(screen.getByTestId('save-template-cancel'))
    await waitFor(() => {
      assert.equal(screen.queryByTestId('save-template-dialog'), null)
    })

    // Explicit skills -> "2 项"
    skills = ['a', 'b']
    fireEvent.click(screen.getByTestId('agent-mode-trigger'))
    fireEvent.click(screen.getByTestId('agent-mode-save-template'))
    await waitFor(() => {
      assert.equal(readSkillsPreviewText(), '2 项')
    })
  })
})
