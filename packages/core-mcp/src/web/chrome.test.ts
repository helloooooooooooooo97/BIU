/** @vitest-environment jsdom */
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { WrenchScrewdriverIcon } from '@heroicons/react/16/solid'
import { catalogOf, namesOf, asNameList, mcpChrome } from './chrome.tsx'
import './index.tsx'

afterEach(() => {
  cleanup()
})

test('catalogOf reads server tools from the record', () => {
  const tools = catalogOf({
    id: 'fs',
    catalog: [
      { name: 'read_file', description: '读文件', allowed: true },
      { name: 'write_file', allowed: false },
      { name: '', allowed: true },
    ],
  })
  assert.deepEqual(tools.map((item) => item.name), ['read_file', 'write_file'])
  assert.equal(tools[0]?.allowed, true)
  assert.equal(tools[1]?.allowed, false)
  assert.deepEqual(namesOf({ id: 'fs', catalog: tools }), ['read_file', 'write_file'])
})

test('asNameList keeps allow/deny as exact tool names', () => {
  assert.deepEqual(asNameList(['read_file', ' write_file ', '']), ['read_file', 'write_file'])
})

test('mcp chrome exposes tools as a top-level detail tab instead of an inline properties pane', () => {
  assert.equal(mcpChrome.panes, undefined)
  assert.equal(mcpChrome.detailTabs?.length, 1)

  const tab = mcpChrome.detailTabs?.[0]
  assert.ok(tab)
  assert.equal(tab.id, 'tools')
  assert.equal(typeof tab.label, 'function')
  assert.equal(typeof tab.label === 'function' ? tab.label({ id: 'fs' }) : tab.label, '工具')
  assert.equal(tab.Icon, WrenchScrewdriverIcon)
  assert.equal(tab.kind, 'custom')
  assert.equal(tab.badge?.({ id: 'fs', catalog: [{ name: 'a', allowed: true }, { name: 'b', allowed: false }] }), 2)
  assert.equal(tab.badge?.({ id: 'fs', catalog: [] }), undefined)
  assert.equal(typeof mcpChrome.cells?.allow, 'function')
  assert.equal(typeof mcpChrome.cells?.deny, 'function')
})

test('mcp tools detail tab panel renders full-width tool cards, status dot, allow/deny controls, and empty state', async () => {
  const ToolsPanel = mcpChrome.detailTabs?.[0]?.Panel
  assert.ok(ToolsPanel)

  const posted: Array<{ url: string; body: unknown }> = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    posted.push({
      url: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch

  try {
    const view = render(
      createElement(ToolsPanel, {
        record: {
          id: 'fs',
          allow: ['read_file'],
          deny: ['write_file'],
          catalog: [
            { name: 'read_file', description: '读文件', allowed: true },
            { name: 'write_file', description: '写文件', allowed: false },
          ],
        },
        collectionPath: '/mcp',
        active: true,
      }),
    )

    assert.ok(view.container.querySelector('[data-testid="mcp-tools-panel"]'))
    const items = view.container.querySelectorAll('li.mcp-tool')
    assert.equal(items.length, 2)
    assert.equal(view.container.querySelector('.mcp-tool-state'), null)

    // Tool names and descriptions render clearly inside .mcp-tool-copy
    assert.equal(items[0]?.querySelector('.mcp-tool-name')?.textContent, 'read_file')
    assert.equal(items[0]?.querySelector('.mcp-tool-desc')?.textContent, '读文件')
    assert.equal(items[1]?.querySelector('.mcp-tool-name')?.textContent, 'write_file')
    assert.equal(items[1]?.querySelector('.mcp-tool-desc')?.textContent, '写文件')

    // Allowed card shows exposed dot; blocked card omits dot and has is-blocked
    assert.ok(items[0]?.querySelector('.mcp-tool-dot'))
    assert.equal(items[0]?.classList.contains('is-blocked'), false)
    assert.equal(items[1]?.querySelector('.mcp-tool-dot'), null)
    assert.equal(items[1]?.classList.contains('is-blocked'), true)

    // Filter action buttons live in .mcp-tool-actions and reflect pressed state
    assert.ok(items[0]?.querySelector('.mcp-tool-actions'))
    const allowButtons = screen.getAllByRole('button', { name: '仅允许' })
    const denyButtons = screen.getAllByRole('button', { name: '禁用' })
    assert.equal(allowButtons[0]?.getAttribute('aria-pressed'), 'true')
    assert.equal(denyButtons[1]?.getAttribute('aria-pressed'), 'true')

    fireEvent.click(allowButtons[1]!)
    assert.equal(posted.length, 1)
    assert.equal(posted[0]?.url, '/api/db/update')
    assert.deepEqual(posted[0]?.body, { path: '/mcp/fs', content: { allow: ['read_file', 'write_file'] } })

    // Built-in MCP server hides allow/deny controls
    cleanup()
    const builtinView = render(
      createElement(ToolsPanel, {
        record: {
          id: 'biu-builtin',
          builtin: true,
          catalog: [{ name: 'db_read', description: '读取记录', allowed: true }],
        },
        collectionPath: '/mcp',
        active: true,
      }),
    )
    assert.equal(builtinView.container.querySelectorAll('li.mcp-tool').length, 1)
    assert.equal(builtinView.container.querySelector('.mcp-tool-actions'), null)

    // Empty catalog renders empty hint inside the panel
    cleanup()
    const emptyView = render(
      createElement(ToolsPanel, {
        record: { id: 'empty', catalog: [] },
        collectionPath: '/mcp',
        active: true,
      }),
    )
    assert.ok(emptyView.container.querySelector('[data-testid="mcp-tools-panel"]'))
    assert.ok(emptyView.container.querySelector('.mcp-tools-empty'))

    // Injected stylesheet styles the top-level panel and row cards cleanly
    const styleEl = document.getElementById('biu-mcp-ui-style')
    assert.ok(styleEl)
    const css = styleEl.textContent ?? ''
    assert.match(css, /\.mcp-tools-panel\{[^}]*display:flex/)
    assert.match(css, /\.mcp-tool\{[^}]*justify-content:space-between/)
    assert.match(css, /\.mcp-tool-dot\{[^}]*background:var\(--biu-color-ok/)
    assert.match(css, /\.mcp-tool-actions\{[^}]*display:flex/)
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('McpActivationAction hides enable/disable buttons and shield for builtin servers', () => {
  const Action = mcpChrome.Action
  assert.ok(Action)

  const builtinView = render(
    createElement(Action, {
      action: { id: 'disable', label: '停用' },
      record: { id: 'echo', builtin: true, enabled: true, activationScope: '内置' },
      busy: false,
      run: () => undefined,
      renderDefault: () => createElement('button', { type: 'button', 'data-testid': 'default-btn' }, '停用'),
    }),
  )
  assert.equal(builtinView.container.innerHTML, '')
  builtinView.unmount()

  const normalView = render(
    createElement(Action, {
      action: { id: 'disable', label: '停用' },
      record: { id: 'safety-agent-os', builtin: false, enabled: true, activationScope: '全部代理' },
      busy: false,
      run: () => undefined,
      renderDefault: () => createElement('button', { type: 'button', 'data-testid': 'default-btn' }, '停用'),
    }),
  )
  assert.ok(normalView.container.querySelector('[data-testid="default-btn"]'))
  assert.ok(normalView.container.querySelector('[data-testid="activation-batch-shield-mcp-safety-agent-os"]'))
})
