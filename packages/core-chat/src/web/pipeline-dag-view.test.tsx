/** @vitest-environment jsdom */
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { clearAgentStatusesForTests } from '@biu/web-client/agent-status'
import type { SessionViewService } from '@biu/web-session-view'
import { PipelineDagView, type PipelineDagResponseDto } from './pipeline-dag-view.tsx'
import { HandoffCreateDialogHost } from './handoff-dialog.tsx'

afterEach(() => {
  cleanup()
  clearAgentStatusesForTests()
})

test('PipelineDagView renders layered SVG DAG, previews node without switching left chat, starts ready node, and creates next step via HandoffCreateDialogHost', async () => {
  const prevFetch = globalThis.fetch
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []

  const dagResponse: PipelineDagResponseDto = {
    pipelineKey: 'pipeline:/wt:a1',
    worktreeKey: '/wt',
    worktreePath: '/repo/.worktrees/feat-x',
    rootAgentId: 'a1',
    title: '功能开发流',
    completedCount: 1,
    totalCount: 3,
    gitSummary: 'git status --short:\nM src/index.ts',
    nodes: [
      {
        id: 'a1',
        title: '设计编码',
        layer: 1,
        dependsOn: [],
        dependents: ['a2'],
        state: 'idle',
        lastTurnEndReason: 'complete',
        completed: true,
        blocked: false,
        ready: false,
        prereqCompleted: 0,
        prereqTotal: 0,
        handoffMode: 'manual',
        lastReplySummary: '已完成核心功能开发',
        runtime: 'native',
        updatedAt: 100,
      },
      {
        id: 'a2',
        title: '代码审查',
        layer: 2,
        dependsOn: ['a1'],
        dependents: ['a3'],
        state: 'idle',
        completed: false,
        blocked: false,
        ready: true,
        prereqCompleted: 1,
        prereqTotal: 1,
        handoffMode: 'manual',
        pipelinePrompt: '检查边界条件与测试覆盖',
        lastReplySummary: '',
        runtime: 'acp',
        acp: { preset: 'gemini', command: 'gemini' },
        updatedAt: 90,
      },
      {
        id: 'a3',
        title: '回归验收',
        layer: 3,
        dependsOn: ['a2'],
        dependents: [],
        state: 'idle',
        completed: false,
        blocked: true,
        ready: false,
        prereqCompleted: 0,
        prereqTotal: 1,
        handoffMode: 'auto',
        lastReplySummary: '',
        runtime: 'native',
        updatedAt: 80,
      },
    ],
    edges: [
      { from: 'a1', to: 'a2' },
      { from: 'a2', to: 'a3' },
    ],
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
    calls.push({ url, method, body })
    if (url.includes('/api/agents/a1/pipeline')) {
      return new Response(JSON.stringify(dagResponse), { status: 200 })
    }
    if (url.includes('/api/agents/a2/handoff') && method === 'POST') {
      return new Response(JSON.stringify({ ok: true, agentId: 'a2', packet: '[Pipeline Handoff]' }), { status: 200 })
    }
    if (url.includes('/api/agents/a2/config') && method === 'PATCH') {
      if (body?.handoffMode === 'auto' || body?.handoffMode === 'manual') {
        dagResponse.nodes[1]!.handoffMode = body.handoffMode
      }
      return new Response(JSON.stringify({ ok: true, handoffMode: body?.handoffMode }), { status: 200 })
    }
    if (url.includes('/api/chat/config')) {
      return new Response(
        JSON.stringify({
          modelCatalog: [{ id: 'm1', label: 'Claude Sonnet', provider: 'anthropic', model: 'claude-sonnet-4', endpointConfigured: true }],
        }),
        { status: 200 },
      )
    }
    if (url.includes('/api/chat/acp/presets')) {
      return new Response(
        JSON.stringify({
          supported: true,
          presets: [{ id: 'gemini', label: 'Gemini CLI', command: 'gemini', args: ['--acp'], available: true }],
        }),
        { status: 200 },
      )
    }
    if (url.endsWith('/api/agents') && method === 'POST') {
      return new Response(JSON.stringify({ id: 'a4', title: body?.title }), { status: 201 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch

  const state = {
    agentId: 'a1',
    agentStates: {},
    sessions: [
      {
        id: 'a1',
        title: '设计编码',
        eventCount: 2,
        updatedAt: 100,
        lastTurnEndReason: 'complete',
        project: { name: 'feat-x', path: '/repo/.worktrees/feat-x', boundAt: 1 },
      },
      {
        id: 'a2',
        title: '代码审查',
        eventCount: 1,
        updatedAt: 90,
        dependsOn: ['a1'],
        project: { name: 'feat-x', path: '/repo/.worktrees/feat-x', boundAt: 1 },
      },
    ],
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: () => () => undefined,
    refreshSessions: async () => undefined,
  } as unknown as SessionViewService

  const openedAgents: string[] = []
  const openedPipes: string[] = []
  const offAgent = onAppEvent('biu:open-agent', (d) => openedAgents.push(d.agentId))
  const offPipe = onAppEvent('biu:open-pipeline-tab', (d) => openedPipes.push(d.rootAgentId))

  try {
    render(
      <>
        <PipelineDagView
          paneId="pipeline::a1"
          active
          useSessionView={useSessionView}
          sessionView={sessionView}
          renderSlot={() => null}
        />
        <HandoffCreateDialogHost
          useSessionView={useSessionView}
          sessionView={sessionView}
          renderSlot={() => null}
        />
      </>,
    )

    await waitFor(() => {
      assert.equal(screen.getAllByTestId('pipeline-dag-node').length, 3)
    })

    // 2 SVG bezier edges drawn between L1 -> L2 -> L3
    assert.equal(screen.getAllByTestId('pipeline-dag-edge').length, 2)
    assert.equal(screen.getByTestId('pipeline-dag-progress').textContent, '1/3')

    // Clicking node a2 previews its handoff packet WITHOUT switching left main chat
    const nodeCards = screen.getAllByTestId('pipeline-dag-node')
    await act(async () => {
      fireEvent.click(nodeCards[1]!)
    })
    assert.equal(openedAgents.length, 0)
    // No native <select> exists in DAG drawer — uses custom segmented control instead
    assert.equal(document.querySelectorAll('select').length, 0)
    assert.equal(screen.getByTestId('pipeline-drawer-mode-manual').getAttribute('aria-checked'), 'true')
    assert.equal(screen.getByTestId('pipeline-drawer-mode-auto').getAttribute('aria-checked'), 'false')
    await act(async () => {
      fireEvent.click(screen.getByTestId('pipeline-drawer-mode-auto'))
    })
    await waitFor(() => {
      assert.equal(screen.getByTestId('pipeline-drawer-mode-auto').getAttribute('aria-checked'), 'true')
    })
    const modePatch = calls.find((c) => c.method === 'PATCH' && c.url.includes('/api/agents/a2/config'))
    assert.equal(modePatch?.body?.handoffMode, 'auto')

    const packetText = screen.getByTestId('pipeline-drawer-handoff-packet').textContent ?? ''
    assert.ok(packetText.includes('已完成核心功能开发'))
    assert.ok(packetText.includes('M src/index.ts'))
    assert.ok(packetText.includes('检查边界条件与测试覆盖'))

    // Clicking explicit "打开会话" emits biu:open-agent
    await act(async () => {
      fireEvent.click(screen.getByTestId('pipeline-drawer-open-agent'))
    })
    assert.deepEqual(openedAgents, ['a2'])

    // Clicking "启动" on unlocked node a2 triggers POST /api/agents/a2/handoff
    await act(async () => {
      fireEvent.click(screen.getByTestId('pipeline-node-start-a2'))
    })
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.includes('/api/agents/a2/handoff')))

    // Clicking "+ 下一棒" on node a1 opens HandoffCreateDialogHost with custom model popover (no native <select>)
    await act(async () => {
      fireEvent.click(screen.getByTestId('pipeline-node-add-next-a1'))
    })
    await waitFor(() => {
      assert.ok(screen.getByTestId('handoff-create-dialog'))
    })
    assert.equal(document.querySelectorAll('select').length, 0)

    // Open custom model popover, pick Gemini CLI (ACP), verify menu closes
    await act(async () => {
      fireEvent.click(screen.getByTestId('handoff-model-select'))
    })
    await waitFor(() => {
      assert.ok(screen.getByTestId('handoff-model-option-acp:gemini'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('handoff-model-option-acp:gemini'))
    })
    assert.equal(screen.queryByTestId('handoff-model-menu'), null)

    await act(async () => {
      fireEvent.change(screen.getByTestId('handoff-title-input'), { target: { value: '安全审计' } })
      fireEvent.change(screen.getByTestId('handoff-prompt-input'), { target: { value: '审计鉴权与边界' } })
      fireEvent.click(screen.getByTestId('handoff-mode-auto'))
      // Uncheck immediate start to verify pure creation payload
      const startNow = screen.queryByTestId('handoff-start-now') as HTMLInputElement | null
      if (startNow?.checked) fireEvent.click(startNow)
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('handoff-submit-btn'))
    })

    await waitFor(() => {
      const createCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/agents'))
      assert.ok(createCall)
      assert.equal(createCall.body?.title, '安全审计')
      assert.deepEqual(createCall.body?.dependsOn, ['a1'])
      assert.equal(createCall.body?.handoffMode, 'auto')
      assert.equal(createCall.body?.pipelinePrompt, '审计鉴权与边界')
      assert.equal(createCall.body?.projectPath, '/repo/.worktrees/feat-x')
      assert.equal(createCall.body?.runtime, 'acp')
      assert.equal((createCall.body?.acp as { preset?: string } | undefined)?.preset, 'gemini')
    })
    assert.ok(openedPipes.includes('a1'))

    // Also test direct event trigger from ReplyActions / Chat More Menu
    await act(async () => {
      emitAppEvent('biu:open-handoff-dialog', { sourceAgentId: 'a2' })
    })
    await waitFor(() => {
      assert.ok(screen.getByTestId('handoff-create-dialog'))
    })
  } finally {
    offAgent()
    offPipe()
    globalThis.fetch = prevFetch
  }
})

test('PipelineDagView renders top Loop controls: enable dialog, Loop progress pill, round switcher with history banner/ledger, mode toggle, continue & stop', async () => {
  const prevFetch = globalThis.fetch
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
  let loopEnabled = false
  let loopMode: 'manual' | 'auto' = 'manual'
  let loopStatus: 'running' | 'paused_manual' | 'completed' | 'stopped' = 'paused_manual'
  let currentIteration = 2

  const makeDag = (viewedIteration: number): PipelineDagResponseDto => ({
    pipelineKey: 'pipeline:/repo/.worktrees/pipeline-dag-loop:r1-a',
    worktreeKey: '/repo/.worktrees/pipeline-dag-loop',
    worktreePath: '/repo/.worktrees/pipeline-dag-loop',
    branch: 'pipeline/dag-loop',
    isPipelineBranch: true,
    rootAgentId: viewedIteration === 1 ? 'r1-a' : 'r2-a',
    title: 'pipeline/dag-loop',
    completedCount: viewedIteration === 1 ? 2 : 1,
    totalCount: 2,
    nodes: [
      {
        id: viewedIteration === 1 ? 'r1-a' : 'r2-a',
        title: '规划',
        layer: 1,
        dependsOn: [],
        dependents: [viewedIteration === 1 ? 'r1-b' : 'r2-b'],
        state: 'idle',
        lastTurnEndReason: 'complete',
        completed: true,
        blocked: false,
        ready: false,
        prereqCompleted: 0,
        prereqTotal: 0,
        handoffMode: 'manual',
        lastReplySummary: `round ${viewedIteration} plan`,
        runtime: 'native',
        updatedAt: 100,
      },
      {
        id: viewedIteration === 1 ? 'r1-b' : 'r2-b',
        title: '编码',
        layer: 2,
        dependsOn: [viewedIteration === 1 ? 'r1-a' : 'r2-a'],
        dependents: [],
        state: 'idle',
        ...(viewedIteration === 1 ? { lastTurnEndReason: 'complete' } : {}),
        completed: viewedIteration === 1,
        blocked: false,
        ready: viewedIteration !== 1,
        prereqCompleted: 1,
        prereqTotal: 1,
        handoffMode: 'auto',
        lastReplySummary: `round ${viewedIteration} code`,
        runtime: 'native',
        updatedAt: 110,
      },
    ],
    edges: [{ from: viewedIteration === 1 ? 'r1-a' : 'r2-a', to: viewedIteration === 1 ? 'r1-b' : 'r2-b' }],
    ...(loopEnabled
      ? {
          loop: {
            loopRunId: 'loop-99',
            status: loopStatus,
            loopMode,
            maxIterations: 5,
            stopOnNoChange: true,
            currentIteration,
            viewedIteration,
            seedPrompt: '持续打磨质量',
            iterations: [
              {
                iteration: 1,
                status: 'completed',
                rootAgentId: 'r1-a',
                nodeCount: 2,
                startedAt: 1,
                endedAt: 2,
                ledgerSummary: '第1轮完成了基础实现',
              },
              {
                iteration: 2,
                status: loopStatus === 'stopped' ? 'stopped' : 'completed',
                rootAgentId: 'r2-a',
                nodeCount: 2,
                startedAt: 3,
                ...(loopStatus === 'stopped' ? { stopReason: 'user_stopped' } : {}),
                ledgerSummary: '第2轮补充了边界测试',
              },
            ],
          },
        }
      : {}),
  })

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
    calls.push({ url, method, body })

    if (url.includes('/api/agents/') && url.includes('/pipeline/loop') && method === 'POST') {
      loopEnabled = true
      if (body?.loopMode === 'auto' || body?.loopMode === 'manual') loopMode = body.loopMode
      return new Response(JSON.stringify({ ok: true, loop: { loopRunId: 'loop-99' } }), { status: 201 })
    }
    if (url.includes('/api/agents/') && url.includes('/pipeline')) {
      const m = /[?&]iteration=(\d+)/.exec(url)
      const iter = m ? Number(m[1]) : currentIteration
      return new Response(JSON.stringify(makeDag(iter)), { status: 200 })
    }
    if (url.includes('/api/pipeline-loops/loop-99') && method === 'PATCH') {
      if (body?.loopMode === 'auto' || body?.loopMode === 'manual') loopMode = body.loopMode
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    if (url.includes('/api/pipeline-loops/loop-99/continue') && method === 'POST') {
      currentIteration = 3
      loopStatus = 'running'
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    if (url.includes('/api/pipeline-loops/loop-99/stop') && method === 'POST') {
      loopStatus = 'stopped'
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch

  const state = {
    agentId: 'r2-a',
    agentStates: {},
    sessions: [],
  }
  const useSessionView = ((select: (s: typeof state) => unknown) => select(state)) as never
  const sessionView = {
    get: () => state,
    subscribe: () => () => undefined,
    refreshSessions: async () => undefined,
  } as unknown as SessionViewService

  try {
    render(
      <PipelineDagView
        paneId="pipeline::r2-a"
        active
        useSessionView={useSessionView}
        sessionView={sessionView}
        renderSlot={() => null}
      />,
    )

    // 1. Ordinary pipeline/ branch shows "开启 Loop" button and submits enable modal
    await waitFor(() => {
      assert.ok(screen.getByTestId('pipeline-dag-enable-loop'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('pipeline-dag-enable-loop'))
    })
    await waitFor(() => {
      assert.ok(screen.getByTestId('pipeline-loop-enable-dialog'))
    })
    await act(async () => {
      fireEvent.change(screen.getByTestId('pipeline-loop-max-input'), { target: { value: '5' } })
      fireEvent.change(screen.getByTestId('pipeline-loop-seed-input'), { target: { value: '持续打磨质量' } })
      fireEvent.click(screen.getByTestId('pipeline-loop-enable-submit'))
    })

    // 2. Switches to Loop top toolbar with badge, round switcher, mode toggle, continue & stop
    await waitFor(() => {
      assert.ok(screen.getByTestId('pipeline-dag-loop-badge'))
    })
    assert.equal(document.querySelectorAll('select').length, 0)
    assert.ok((screen.getByTestId('pipeline-dag-loop-badge').textContent ?? '').includes('2/5'))

    // Switch to historical round 1 -> fetches ?iteration=1, displays history banner & round 1 ledger
    await act(async () => {
      fireEvent.click(screen.getByTestId('pipeline-dag-round-1'))
    })
    await waitFor(() => {
      assert.ok(screen.getByTestId('pipeline-dag-history-banner'))
    })
    assert.ok(calls.some((c) => c.url.includes('?iteration=1')))
    assert.ok((screen.getByTestId('pipeline-dag-ledger-text').textContent ?? '').includes('第1轮完成了基础实现'))

    // Return to latest round
    await act(async () => {
      fireEvent.click(screen.getByTestId('pipeline-dag-return-latest'))
    })
    await waitFor(() => {
      assert.equal(screen.queryByTestId('pipeline-dag-history-banner'), null)
    })

    // Toggle loop mode manual -> auto
    await act(async () => {
      fireEvent.click(screen.getByTestId('pipeline-dag-loop-mode-auto'))
    })
    assert.ok(calls.some((c) => c.method === 'PATCH' && c.url.includes('/api/pipeline-loops/loop-99') && c.body?.loopMode === 'auto'))

    // Continue next round
    await act(async () => {
      fireEvent.click(screen.getByTestId('pipeline-dag-loop-continue'))
    })
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.includes('/api/pipeline-loops/loop-99/continue')))

    // Stop loop
    await waitFor(() => {
      assert.ok(screen.getByTestId('pipeline-dag-loop-stop'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('pipeline-dag-loop-stop'))
    })
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.includes('/api/pipeline-loops/loop-99/stop')))
  } finally {
    globalThis.fetch = prevFetch
  }
})
