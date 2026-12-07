/** @vitest-environment jsdom */
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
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

test('mcp chrome lists tools under the record properties', () => {
  assert.equal(mcpChrome.panes?.[0]?.id, 'tools')
  assert.equal(mcpChrome.panes?.[0]?.label, '工具')
  assert.equal(mcpChrome.panes?.[0]?.place, 'properties')
  assert.equal(mcpChrome.panes?.[0]?.badge?.({ id: 'fs', catalog: [{ name: 'a', allowed: true }] }), 1)
  assert.equal(typeof mcpChrome.cells?.allow, 'function')
  assert.equal(typeof mcpChrome.cells?.deny, 'function')
})

test('mcp tool cards render status dot and allow/deny controls, and inject positioning styles', async () => {
  const ToolsPane = mcpChrome.panes?.[0]?.Pane
  assert.ok(ToolsPane)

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
      createElement(ToolsPane, {
        record: {
          id: 'fs',
          allow: ['read_file'],
          deny: ['write_file'],
          catalog: [
            { name: 'read_file', description: '读文件', allowed: true },
            { name: 'write_file', description: '写文件', allowed: false },
          ],
        },
        path: '/mcp',
        schema: { fields: [] },
        records: [],
        onChange: () => undefined,
      } as never),
    )

    const items = view.container.querySelectorAll('li.mcp-tool')
    assert.equal(items.length, 2)
    assert.equal(view.container.querySelector('.mcp-tool-state'), null)

    // Allowed card shows top-right dot; blocked card omits dot and has is-blocked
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

    // Injected stylesheet positions .mcp-tool-dot in top-right and .mcp-tool-actions in bottom-right
    const styleEl = document.getElementById('biu-mcp-ui-style')
    assert.ok(styleEl)
    const css = styleEl.textContent ?? ''
    assert.match(css, /\.mcp-tool-dot\{[^}]*position:absolute/)
    assert.match(css, /\.mcp-tool-dot\{[^}]*top:10px/)
    assert.match(css, /\.mcp-tool-dot\{[^}]*right:10px/)
    assert.match(css, /\.mcp-tool-dot\{[^}]*background:var\(--biu-color-ok/)
    assert.match(css, /\.mcp-tool-actions\{[^}]*right:8px/)
    assert.match(css, /\.mcp-tool-actions\{[^}]*bottom:8px/)
  } finally {
    globalThis.fetch = prevFetch
  }
})
