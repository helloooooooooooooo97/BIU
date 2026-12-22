/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement, type ComponentProps } from 'react'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from 'cordis'
import { emitAppEvent, onAppEvent, type InspectorRevealEventDetail } from '@biu/web-client/app-events'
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

describe('ApprovalsRail Agent Template menu & SaveTemplateDialog', () => {
  it('AC-07: renders builtin templates first, then custom templates sorted by updatedAt desc, hides plan, and refreshes on fsdb:change', async () => {
    let listItems: Array<Record<string, unknown>> = [
      { id: 'standard', title: '标准', builtin: true, baseMode: 'standard', updatedAt: 10 },
      { id: 'plan', title: '计划', builtin: true, baseMode: 'plan', updatedAt: 5 },
      {
        id: 'tpl_older',
        title: '旧自定义',
        emoji: '🧭',
        description: '较早更新的模板',
        builtin: false,
        baseMode: 'standard',
        updatedAt: 100,
      },
      { id: 'minimal', title: '极简', builtin: true, baseMode: 'minimal', updatedAt: 10 },
      {
        id: 'tpl_newer',
        title: '代码审查官',
        emoji: '🔍',
        description: '严格代码审查',
        builtin: false,
        baseMode: 'minimal',
        updatedAt: 200,
      },
      { id: 'file', title: '数据', builtin: true, baseMode: 'file', updatedAt: 10 },
    ]

    const calls: Array<{ method: string; url: string; body?: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        calls.push({ method, url, body })

        if (method === 'GET' && url.includes('/api/db/list?path=/agent-templates&includeSchema=0')) {
          return jsonResponse({ items: listItems })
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

    // Add a new template and emit fsdb:change -> list auto-refreshes
    listItems = [
      ...listItems,
      {
        id: 'tpl_fresh',
        title: '架构规划师',
        emoji: '📐',
        description: '架构方案设计',
        builtin: false,
        baseMode: 'standard',
        updatedAt: 300,
      },
    ]
    await act(async () => {
      emitAppEvent('fsdb:change', { scope: 'records', path: '/agent-templates' })
    })
    fireEvent.click(screen.getByTestId('agent-mode-trigger'))
    await waitFor(() => {
      assert.ok(screen.getByTestId('agent-template-option-tpl_fresh'))
    })
  })

  it('AC-08: clicking ! on a template does NOT switch mode, closes menu, and emits biu:inspector-reveal; approval ! remains non-clickable', async () => {
    const calls: Array<{ method: string; url: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        calls.push({ method, url })
        if (method === 'GET' && url.includes('/api/db/list?path=/agent-templates')) {
          return jsonResponse({
            items: [
              { id: 'minimal', title: '极简', builtin: true, baseMode: 'minimal' },
              { id: 'file', title: '数据', builtin: true, baseMode: 'file' },
              { id: 'standard', title: '标准', builtin: true, baseMode: 'standard' },
              {
                id: 'tpl_review',
                title: '代码审查官',
                emoji: '🔍',
                description: '审查 PR',
                builtin: false,
                baseMode: 'minimal',
                updatedAt: 500,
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

    const reveals: Array<InspectorRevealEventDetail | undefined> = []
    const offReveal = onAppEvent('biu:inspector-reveal', (detail) => reveals.push(detail))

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
      // Emitted inspector reveal for that template record
      assert.deepEqual(reveals, [
        {
          collection: '/agent-templates',
          recordId: 'tpl_review',
          unique: true,
        },
      ])
      // Did NOT switch mode
      assert.equal(
        calls.some((c) => c.method === 'PATCH' || (c.method === 'POST' && c.url.includes('/api/chat/config'))),
        false,
      )

      // Clicking "Manage all templates" reveals collection
      fireEvent.click(screen.getByTestId('agent-mode-trigger'))
      fireEvent.click(screen.getByTestId('agent-mode-manage-templates'))
      assert.equal(screen.queryByRole('menu'), null)
      assert.deepEqual(reveals.at(-1), {
        collection: '/agent-templates',
        unique: true,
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
      assert.equal(reveals.length, 2)
      assert.equal((sessionView.setApprovalMode as unknown as ReturnType<typeof vi.fn>).mock.calls.length, 0)
    } finally {
      offReveal()
    }
  })

  it('AC-09: Save current config as template prefills inspector snapshot and submits POST /api/db/create to /agent-templates', async () => {
    const createBodies: Array<Record<string, unknown>> = []
    let templates: Array<Record<string, unknown>> = [
      { id: 'minimal', title: '极简', builtin: true, baseMode: 'minimal' },
      { id: 'file', title: '数据', builtin: true, baseMode: 'file' },
      { id: 'standard', title: '标准', builtin: true, baseMode: 'standard' },
    ]

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined

        if (method === 'GET' && url.includes('/api/db/list?path=/agent-templates')) {
          return jsonResponse({ items: templates })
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
        if (method === 'POST' && url.includes('/api/db/create')) {
          createBodies.push(body ?? {})
          const rec = Array.isArray(body?.records) ? (body.records[0] as Record<string, unknown>) : {}
          templates = [
            ...templates,
            {
              id: 'tpl_sec_audit',
              title: String(rec.title ?? '安全审计模板'),
              emoji: rec.emoji,
              description: rec.description,
              builtin: false,
              baseMode: String(rec.baseMode ?? 'minimal'),
              updatedAt: Date.now(),
            },
          ]
          return jsonResponse({
            kind: 'created',
            path: '/agent-templates',
            items: [{ path: '/agent-templates/tpl_sec_audit', value: { id: 'tpl_sec_audit' } }],
          })
        }
        return jsonResponse({})
      }),
    )

    const reveals: Array<InspectorRevealEventDetail | undefined> = []
    const offReveal = onAppEvent('biu:inspector-reveal', (detail) => reveals.push(detail))

    try {
      const sessionView = makeSessionView()
      renderApprovalsRail(sessionView)

      fireEvent.click(screen.getByTestId('agent-mode-trigger'))
      fireEvent.click(screen.getByTestId('agent-mode-save-template'))

      await waitFor(() => {
        assert.equal(Boolean(screen.queryByTestId('save-template-dialog')), true)
        assert.equal((screen.getByTestId('save-template-name') as HTMLInputElement).value, '安全审计助手')
      })

      // Checkbox is unchecked by default
      const engineCheckbox = screen.getByTestId('save-template-include-engine') as HTMLInputElement
      assert.equal(engineCheckbox.checked, false)

      // Preview reflects inspector snapshot
      const previewText = screen.getByTestId('save-template-preview').textContent ?? ''
      assert.match(previewText, /极简/)
      assert.match(previewText, /3/)
      assert.match(previewText, /1/)

      fireEvent.change(screen.getByTestId('save-template-emoji'), { target: { value: '🛡️' } })
      fireEvent.change(screen.getByTestId('save-template-name'), { target: { value: '安全审计模板' } })
      fireEvent.change(screen.getByTestId('save-template-description'), { target: { value: '只读审计 + 漏洞排查' } })
      fireEvent.click(screen.getByTestId('save-template-submit'))

      await waitFor(() => {
        assert.equal(Boolean(screen.queryByTestId('save-template-dialog')), false)
      })

      assert.equal(createBodies.length, 1)
      assert.equal(createBodies[0]?.path, '/agent-templates')
      assert.deepEqual(createBodies[0]?.records, [
        {
          title: '安全审计模板',
          emoji: '🛡️',
          description: '只读审计 + 漏洞排查',
          baseMode: 'minimal',
          tools: ['bash', 'str_replace_editor', 'db_read'],
          extraTools: ['db_read'],
          skills: ['biu-orchestrate'],
          systemPrompt: '你是严格的安全审计员',
        },
      ])

      // Newly created template appears in the menu right away
      fireEvent.click(screen.getByTestId('agent-mode-trigger'))
      await waitFor(() => {
        assert.ok(screen.getByTestId('agent-template-option-tpl_sec_audit'))
      })

      // Now test "Save & Open Details" with engine defaults checked
      fireEvent.click(screen.getByTestId('agent-mode-save-template'))
      await waitFor(() => {
        assert.ok(screen.getByTestId('save-template-dialog'))
        assert.equal((screen.getByTestId('save-template-name') as HTMLInputElement).value, '安全审计助手')
      })
      fireEvent.click(screen.getByTestId('save-template-include-engine'))
      fireEvent.click(screen.getByTestId('save-template-save-and-open'))

      await waitFor(() => {
        assert.equal(Boolean(screen.queryByTestId('save-template-dialog')), false)
      })
      assert.equal(createBodies.length, 2)
      const secondRec = (createBodies[1]?.records as Array<Record<string, unknown>>)[0]!
      assert.equal(secondRec.runtime, 'acp')
      assert.equal(secondRec.acpCommand, 'agy acp')
      assert.equal(secondRec.acpModel, 'gemini-helium')
      assert.equal(secondRec.acpConfigOptions, '{"thought_level":"high"}')
      assert.deepEqual(reveals, [
        {
          collection: '/agent-templates',
          recordId: 'tpl_sec_audit',
          unique: true,
        },
      ])
    } finally {
      offReveal()
    }
  })

  it('SessionConfigDialog Save as template shortcut opens SaveTemplateDialog via event bridge', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/db/list?path=/agent-templates')) {
          return jsonResponse({ items: [] })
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
})
