/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, describe, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ensureLocaleLoaded, setLocalePreference } from '@biu/public-i18n'
import { Context } from 'cordis'
import * as sessionView from './index.ts'
import { bindSessionView, type SessionViewService } from './index.ts'
import { SessionConfigDialog } from './session-config-dialog.tsx'

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  })
}

describe('SessionConfigDialog polling visibility', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    setVisibilityState('visible')
  })

  it('pauses 5s inspector polling while document is hidden and refreshes immediately on visible', async () => {
    vi.useFakeTimers()
    setVisibilityState('visible')
    const prevFetch = globalThis.fetch
    let inspectorHits = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/agents/s-poll/inspector') {
        inspectorHits += 1
        return new Response(
          JSON.stringify({
            agentId: 's-poll',
            agentMode: 'standard',
            extraTools: [],
            sources: [],
            tools: [],
          }),
          { status: 200 },
        )
      }
      if (url === '/api/agents') {
        return new Response(JSON.stringify({ sessions: [{ id: 's-poll', title: 'Poll' }] }), { status: 200 })
      }
      if (url === '/api/approvals') {
        return new Response(JSON.stringify({ mode: 'auto', pending: [] }), { status: 200 })
      }
      if (url === '/api/db/tags') {
        return new Response(JSON.stringify({ tags: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof globalThis.fetch

    const ctx = new Context()
    const fiber = await ctx.plugin(sessionView)
    const view = ctx.sessionView as SessionViewService
    view.ingest('s-poll', { type: 'session/open', version: 1, seq: 0, ts: 1 })
    const useSessionView = bindSessionView(view)

    try {
      await act(async () => {
        render(
          <SessionConfigDialog
            open
            onClose={() => undefined}
            useSessionView={useSessionView}
            sessionView={view}
          />,
        )
        await Promise.resolve()
      })
      assert.equal(inspectorHits, 1)

      // While visible, 5s interval triggers another inspector fetch
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      assert.equal(inspectorHits, 2)

      // Hide tab: polling pauses completely
      await act(async () => {
        setVisibilityState('hidden')
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(15000)
      })
      assert.equal(inspectorHits, 2)

      // Return to visible: immediate refresh + resumes 5s polling
      await act(async () => {
        setVisibilityState('visible')
        document.dispatchEvent(new Event('visibilitychange'))
        await Promise.resolve()
      })
      assert.equal(inspectorHits, 3)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      assert.equal(inspectorHits, 4)
    } finally {
      await fiber.dispose()
      globalThis.fetch = prevFetch
    }
  })

  it('renders split sidebar nav, switches panes, filters tools, and uses Agent settings copy in en-US', async () => {
    setLocalePreference('en-US')
    await ensureLocaleLoaded('en-US')
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/agents/s-ui/inspector') {
        return new Response(
          JSON.stringify({
            agentId: 's-ui',
            title: 'Researcher',
            agentMode: 'standard',
            extraTools: [],
            sources: [],
            tools: [
              { name: 'db_list', description: 'List records', source: 'db', active: true, configurable: false },
              { name: 'bash', description: 'Run shell command', source: 'minimal', active: false, configurable: true },
            ],
            contextWindowTokens: 200_000,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/db/tags') {
        return new Response(JSON.stringify({ tags: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof globalThis.fetch

    const ctx = new Context()
    const fiber = await ctx.plugin(sessionView)
    const view = ctx.sessionView as SessionViewService
    view.ingest('s-ui', { type: 'session/open', version: 1, seq: 0, ts: 1 })
    const useSessionView = bindSessionView(view)
    let closed = 0

    try {
      await act(async () => {
        render(
          <SessionConfigDialog
            open
            onClose={() => {
              closed += 1
            }}
            useSessionView={useSessionView}
            sessionView={view}
            capabilitiesSection={<div data-testid="mock-caps">Skills & MCP</div>}
          />,
        )
        await Promise.resolve()
      })

      assert.equal(screen.getByRole('heading', { level: 2 }).textContent, 'Agent settings')
      assert.ok(screen.getByTestId('config-session-title'))
      assert.ok(screen.getByTestId('config-system-prompt'))

      // Switch to Context & Display pane
      fireEvent.click(screen.getByTestId('config-nav-context'))
      assert.ok(screen.getByTestId('config-auto-compact'))

      // Switch to Capabilities pane
      fireEvent.click(screen.getByTestId('config-nav-capabilities'))
      assert.ok(screen.getByTestId('config-capabilities-section'))
      assert.ok(screen.getByTestId('mock-caps'))

      // Switch to Tools pane and search
      fireEvent.click(screen.getByTestId('config-nav-tools'))
      assert.equal(screen.getByTestId('config-tools').querySelectorAll('li').length, 2)
      fireEvent.change(screen.getByTestId('config-tools-search'), { target: { value: 'bash' } })
      assert.equal(screen.getByTestId('config-tools').querySelectorAll('li').length, 1)

      // Escape closes modal
      fireEvent.keyDown(window, { key: 'Escape' })
      assert.equal(closed, 1)
    } finally {
      await setLocalePreference('zh-CN')
      await fiber.dispose()
      globalThis.fetch = prevFetch
    }
  })

  it('supports switching to Local ACP CLI runtime, selecting Gemini CLI preset, and probing ACP handshake', async () => {
    const prevFetch = globalThis.fetch
    const patchBodies: Array<Record<string, unknown>> = []
    const testBodies: Array<Record<string, unknown>> = []
    let currentConfig: Record<string, unknown> = { runtime: 'native' }

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/chat/acp/presets') {
        return new Response(
          JSON.stringify({
            supported: true,
            presets: [
              {
                id: 'gemini',
                label: 'Gemini CLI (ACP)',
                command: 'gemini',
                args: ['--acp'],
                commandLine: 'gemini --acp',
                note: 'Google Gemini CLI ACP',
                available: true,
                resolvedPath: '/usr/local/bin/gemini',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url === '/api/agents/s-acp/inspector') {
        return new Response(
          JSON.stringify({
            agentId: 's-acp',
            title: 'ACP Agent',
            agentMode: 'standard',
            extraTools: [],
            config: currentConfig,
            effective: currentConfig,
            tools: [],
          }),
          { status: 200 },
        )
      }
      if (url === '/api/agents/s-acp/engine' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        patchBodies.push(body)
        currentConfig = {
          ...currentConfig,
          runtime: body.kind === 'acp' ? 'acp' : 'native',
          ...(body.acp ? { acp: body.acp } : {}),
        }
        return new Response(
          JSON.stringify({
            ok: true,
            agentId: 's-acp',
            agentState: {
              agentId: 's-acp',
              revision: 2,
              state: 'idle',
              engine:
                body.kind === 'acp' && body.acp
                  ? { kind: 'acp', acp: body.acp }
                  : { kind: 'native' },
              updatedAt: Date.now(),
            },
            config: currentConfig,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/chat/acp/test' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        testBodies.push(body)
        return new Response(
          JSON.stringify({
            ok: true,
            detail: 'ACP 握手成功：Gemini CLI v0.9.0（protocol v1）',
            latencyMs: 42,
            protocolVersion: 1,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/db/tags') {
        return new Response(JSON.stringify({ tags: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof globalThis.fetch

    const ctx = new Context()
    const fiber = await ctx.plugin(sessionView)
    const view = ctx.sessionView as SessionViewService
    view.ingest('s-acp', { type: 'session/open', version: 1, seq: 0, ts: 1 })
    const useSessionView = bindSessionView(view)

    try {
      await act(async () => {
        render(
          <SessionConfigDialog
            open
            onClose={() => undefined}
            useSessionView={useSessionView}
            sessionView={view}
          />,
        )
        await Promise.resolve()
        await Promise.resolve()
      })

      assert.ok(screen.getByTestId('config-runtime-section'))
      await act(async () => {
        fireEvent.click(screen.getByTestId('config-runtime-acp'))
        await Promise.resolve()
        await Promise.resolve()
      })
      assert.equal(patchBodies.length, 1)
      assert.equal(patchBodies[0]?.kind, 'acp')
      assert.deepEqual(patchBodies[0]?.acp, {
        preset: 'gemini',
        command: 'gemini',
        args: ['--acp'],
      })

      assert.ok(screen.getByTestId('config-acp-preset-gemini'))
      await act(async () => {
        fireEvent.click(screen.getByTestId('config-acp-test'))
        await Promise.resolve()
        await Promise.resolve()
      })
      assert.equal(testBodies.length, 1)
      assert.equal(testBodies[0]?.commandLine, 'gemini --acp')
      assert.match(screen.getByTestId('config-acp-probe-result').textContent ?? '', /Gemini CLI/)
    } finally {
      await fiber.dispose()
      globalThis.fetch = prevFetch
    }
  })

  it('targets the explicit agentId prop instead of the active session when configured from another row', async () => {
    const prevFetch = globalThis.fetch
    const requestedUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      requestedUrls.push(url)
      if (url === '/api/agents/s-other/inspector') {
        return new Response(
          JSON.stringify({
            agentId: 's-other',
            title: 'Other Agent',
            config: { title: 'Other Agent' },
            agentMode: 'standard',
            extraTools: [],
            tools: [],
          }),
          { status: 200 },
        )
      }
      if (url === '/api/agents/s-active/inspector') {
        return new Response(
          JSON.stringify({
            agentId: 's-active',
            title: 'Active Agent',
            config: { title: 'Active Agent' },
            agentMode: 'standard',
            extraTools: [],
            tools: [],
          }),
          { status: 200 },
        )
      }
      if (url === '/api/db/tags') {
        return new Response(JSON.stringify({ tags: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof globalThis.fetch

    const ctx = new Context()
    const fiber = await ctx.plugin(sessionView)
    const view = ctx.sessionView as SessionViewService
    view.ingest('s-active', { type: 'session/open', version: 1, seq: 0, ts: 1 })
    const useSessionView = bindSessionView(view)

    try {
      await act(async () => {
        render(
          <SessionConfigDialog
            open
            agentId="s-other"
            onClose={() => undefined}
            useSessionView={useSessionView}
            sessionView={view}
          />,
        )
        await Promise.resolve()
        await Promise.resolve()
      })

      assert.equal(requestedUrls.includes('/api/agents/s-other/inspector'), true)
      assert.equal(requestedUrls.includes('/api/agents/s-active/inspector'), false)
      assert.equal((screen.getByTestId('config-session-title') as HTMLInputElement).value, 'Other Agent')
      assert.equal(view.get().agentId, 's-active')
    } finally {
      await fiber.dispose()
      globalThis.fetch = prevFetch
    }
  })

  it('shows auto-compact input and Clear context action in Context tab for ACP sessions and invokes /api/db/action clear', async () => {
    const prevFetch = globalThis.fetch
    const actionBodies: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/agents/s-acp-ctx/inspector') {
        return new Response(
          JSON.stringify({
            agentId: 's-acp-ctx',
            title: 'ACP Context Agent',
            agentMode: 'standard',
            extraTools: [],
            config: {
              runtime: 'acp',
              acp: { preset: 'gemini', command: 'gemini', args: ['--acp'], remoteSessionId: 'sid-1' },
              autoCompactInputTokens: 320_000,
            },
            effective: { runtime: 'acp' },
            tools: [],
            contextWindow: '1m',
            contextWindowTokens: 1_000_000,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/db/action' && init?.method === 'POST') {
        actionBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true, agentId: 's-acp-ctx', acpReset: true }), { status: 200 })
      }
      if (url === '/api/db/tags') {
        return new Response(JSON.stringify({ tags: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof globalThis.fetch

    const ctx = new Context()
    const fiber = await ctx.plugin(sessionView)
    const view = ctx.sessionView as SessionViewService
    view.ingest('s-acp-ctx', { type: 'session/open', version: 1, seq: 0, ts: 1 })
    const useSessionView = bindSessionView(view)

    try {
      await act(async () => {
        render(
          <SessionConfigDialog
            open
            onClose={() => undefined}
            useSessionView={useSessionView}
            sessionView={view}
          />,
        )
        await Promise.resolve()
        await Promise.resolve()
      })

      fireEvent.click(screen.getByTestId('config-nav-context'))
      const autoCompactInput = screen.getByTestId('config-auto-compact') as HTMLInputElement
      assert.equal(autoCompactInput.value, '320000')

      const clearBtn = screen.getByTestId('config-clear-context')
      await act(async () => {
        fireEvent.click(clearBtn)
        await Promise.resolve()
        await Promise.resolve()
      })
      assert.equal(actionBodies.length, 1)
      assert.deepEqual(actionBodies[0], { path: '/agents/s-acp-ctx', action: 'clear' })
    } finally {
      await fiber.dispose()
      globalThis.fetch = prevFetch
    }
  })
})
