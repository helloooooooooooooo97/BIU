import { test } from 'vitest'
import assert from 'node:assert/strict'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { AgentCapabilitiesPopover } from './agent-capabilities-popover.tsx'

test('AgentCapabilitiesPopover shows MCP & skill overview and allows overriding global off per agent', async () => {
  const prevFetch = globalThis.fetch
  const mutations: Array<Record<string, unknown>> = []
  let skillOverride: 'inherit' | 'on' | 'off' = 'inherit'
  let mcpOverride: 'inherit' | 'on' | 'off' = 'inherit'

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/api/activations/agent/ag-1')) {
      return new Response(
        JSON.stringify({
          agentId: 'ag-1',
          isOwner: true,
          canEdit: true,
          canManageWorkspace: true,
          mcps: [
            {
              id: 'prod-db',
              name: 'prod-db',
              status: 'ready',
              builtin: false,
              toolCount: 4,
              totalToolCount: 4,
              error: '',
              agentOverride: mcpOverride,
              active: mcpOverride === 'on',
              autoInject: mcpOverride === 'on',
              reason: mcpOverride === 'on' ? 'agent-on' : 'off',
              sourceLabel: mcpOverride === 'on' ? '本代理单独开启' : '默认关闭',
              inheritedSourceLabel: '默认关闭',
            },
          ],
          skills: [
            {
              id: 'release-check',
              name: '发布检查',
              description: '发布前核对清单',
              source: '',
              agentOverride: skillOverride,
              active: skillOverride !== 'off',
              autoInject: skillOverride !== 'off',
              reason: skillOverride === 'off' ? 'agent-off' : 'all',
              sourceLabel: skillOverride === 'off' ? '本代理已屏蔽' : '空间默认',
              inheritedSourceLabel: '空间默认',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/activations/set')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      mutations.push(body)
      if (body.resourceKind === 'mcp') mcpOverride = body.override as 'inherit' | 'on' | 'off'
      if (body.resourceKind === 'skill') skillOverride = body.override as 'inherit' | 'on' | 'off'
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 })
  }) as typeof fetch

  try {
    const view = render(
      <MemoryRouter>
        <AgentCapabilitiesPopover useSessionView={(sel) => sel({ sessionId: 'ag-1' })} />
      </MemoryRouter>,
    )

    fireEvent.click(view.getByTestId('agent-capabilities-toggle'))
    await waitFor(() => {
      assert.ok(view.getByTestId('agent-capabilities-popover'))
      assert.ok(view.getByTestId('agent-cap-mcp-prod-db').textContent?.includes('默认关闭'))
      assert.ok(view.getByTestId('agent-cap-skill-release-check').textContent?.includes('空间默认'))
    })

    // 1. 不继承全局关闭：将默认关闭的 MCP 在当前代理单独开启
    fireEvent.click(view.getByTestId('agent-cap-mcp-toggle-prod-db'))
    await waitFor(() => {
      assert.ok(view.getByTestId('agent-cap-mcp-prod-db').textContent?.includes('本代理单独开启'))
      assert.ok(view.getByTestId('agent-cap-mcp-reset-prod-db'))
    })
    assert.equal(mutations[0]?.resourceKind, 'mcp')
    assert.equal(mutations[0]?.scopeKind, 'agent')
    assert.equal(mutations[0]?.override, 'on')

    // 2. 将空间默认的技能在当前代理单独屏蔽
    fireEvent.click(view.getByTestId('agent-cap-skill-toggle-release-check'))
    await waitFor(() => {
      assert.ok(view.getByTestId('agent-cap-skill-release-check').textContent?.includes('本代理已屏蔽'))
      assert.ok(view.getByTestId('agent-cap-skill-reset-release-check'))
    })
    assert.equal(mutations[1]?.override, 'off')

    // 3. 点击恢复继承
    fireEvent.click(view.getByTestId('agent-cap-mcp-reset-prod-db'))
    await waitFor(() => {
      assert.ok(view.getByTestId('agent-cap-mcp-prod-db').textContent?.includes('默认关闭'))
    })
    assert.equal(mutations[2]?.override, 'inherit')
    view.unmount()
  } finally {
    globalThis.fetch = prevFetch
  }
})
