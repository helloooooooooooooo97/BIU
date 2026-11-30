import { test } from 'vitest'
import assert from 'node:assert/strict'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { AgentCapabilitiesPopover } from './agent-capabilities-popover.tsx'

test('AgentCapabilitiesPopover shows tabbed MCP & skill lists with direct switches and no inheritance UI', async () => {
  const prevFetch = globalThis.fetch
  const mutations: Array<Record<string, unknown>> = []
  let mcpActive = false
  let skillActive = true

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
              active: mcpActive,
              autoInject: mcpActive,
              reason: mcpActive ? 'agent-on' : 'off',
              sourceLabel: mcpActive ? '已开启' : '已关闭',
            },
          ],
          skills: [
            {
              id: 'release-check',
              name: '发布检查',
              description: '发布前核对清单',
              source: '',
              active: skillActive,
              autoInject: skillActive,
              reason: skillActive ? 'agent-on' : 'agent-off',
              sourceLabel: skillActive ? '已开启' : '已关闭',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/activations/set')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      mutations.push(body)
      if (body.resourceKind === 'mcp') mcpActive = Boolean(body.enabled)
      if (body.resourceKind === 'skill') skillActive = Boolean(body.enabled)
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
      assert.ok(view.getByTestId('agent-cap-mcp-prod-db'))
    })

    // 不再显示「恢复继承」或「本代理已屏蔽」等继承文案
    assert.equal(view.getByTestId('agent-capabilities-popover').textContent?.includes('恢复继承'), false)

    // 1. 直接打开 MCP 开关
    fireEvent.click(view.getByTestId('agent-cap-mcp-toggle-prod-db'))
    await waitFor(() => {
      assert.equal(view.getByTestId('agent-cap-mcp-toggle-prod-db').getAttribute('aria-checked'), 'true')
    })
    assert.equal(mutations[0]?.resourceKind, 'mcp')
    assert.equal(mutations[0]?.scopeKind, 'agent')
    assert.equal(mutations[0]?.enabled, true)

    // 2. 切到技能 Tab 并直接关闭技能开关
    fireEvent.click(view.getByTestId('agent-cap-tab-skill'))
    await waitFor(() => {
      assert.ok(view.getByTestId('agent-cap-skill-release-check'))
    })
    fireEvent.click(view.getByTestId('agent-cap-skill-toggle-release-check'))
    await waitFor(() => {
      assert.equal(view.getByTestId('agent-cap-skill-toggle-release-check').getAttribute('aria-checked'), 'false')
    })
    assert.equal(mutations[1]?.resourceKind, 'skill')
    assert.equal(mutations[1]?.enabled, false)

    view.unmount()
  } finally {
    globalThis.fetch = prevFetch
  }
})
