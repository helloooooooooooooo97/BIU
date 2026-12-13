/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { buildAccessExplanation } from '../access-explanation.ts'
import { SHARE_ROLE_ENUM, accessLabel, roleActionLabel } from '../shared/authz-labels.ts'
import { ShareRoleDetail, ShareScopeDetail } from './share-chain-detail.tsx'
import { ROLE_OPTIONS, ShareSelect, ShareToggle } from './share-controls.tsx'
import { ShareButton, SharePanel, ShareRoleLabel, ShareScopeLabel } from './share-popover.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function mockShareApis(opts?: {
  pendingRequests?: Array<Record<string, unknown>>
  share?: Record<string, unknown> | null
  inheritanceMode?: 'inherit' | 'custom'
}) {
  const requests: Array<{ url: string; method: string; body?: string }> = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    const method = String(init?.method ?? 'GET').toUpperCase()
    requests.push({ url, method, body: init?.body ? String(init.body) : undefined })

    if (url.includes('/api/db/shares')) {
      return new Response(
        JSON.stringify({ share: opts?.share ?? null, inheritedShare: null }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/account/access-requests')) {
      return new Response(
        JSON.stringify({ items: opts?.pendingRequests ?? [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/account/access')) {
      return new Response(
        JSON.stringify({
          canManage: true,
          inheritance: {
            mode: opts?.inheritanceMode ?? 'inherit',
            hasParent: true,
            parent: { collection: '/pages', recordId: 'parent-1', title: '上级文档' },
            ancestors: [],
          },
          memberViews: [],
          collaborators: [],
          inherited: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/db/list') || url.includes('/api/db/member-views')) {
      return new Response(JSON.stringify({ items: [], total: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  return requests
}

test('SharePanel renders compact public link settings without resource counts, copies link+password together, and switches to LAN copy in localOnly mode', async () => {
  mockShareApis()

  // Cloud mode: exposes both 公开分享 and 邀请协作 tabs
  const cloudView = render(
    createElement(SharePanel, {
      target: { kind: 'record', collection: '/pages', recordId: 'p1', title: '测试页' },
      embedded: true,
      localOnly: false,
      defaultTab: 'public',
    }),
  )
  await waitFor(() => {
    assert.match(cloudView.container.textContent ?? '', /公开分享/)
    assert.match(cloudView.container.textContent ?? '', /邀请协作/)
  })
  assert.equal(cloudView.container.querySelector('.fsdb-share-resources'), null)
  assert.match(cloudView.container.textContent ?? '', /开启并复制/)
  assert.doesNotMatch(cloudView.container.textContent ?? '', /复制链接和密码/)
  cleanup()

  // Device workspace (localOnly): shows 局域网分享 and hides collaboration tab
  const lanView = render(
    createElement(SharePanel, {
      target: { kind: 'record', collection: '/pages', recordId: 'p1', title: '本地页' },
      embedded: true,
      localOnly: true,
      defaultTab: 'public',
    }),
  )
  await waitFor(() => {
    assert.match(lanView.container.textContent ?? '', /局域网分享|同一局域网/)
  })
  assert.doesNotMatch(lanView.container.textContent ?? '', /邀请协作/)
})

test('SharePanel collaboration tab stacks internal/external sections, renders inheritance toggle, role hints, and pending access requests', async () => {
  mockShareApis({
    pendingRequests: [
      {
        id: 'req-1',
        requesterAccountId: 'acc-2',
        requesterName: 'Bob',
        requestedRole: 'editor',
        message: '需要编辑',
        createdAt: 1,
      },
    ],
  })

  const view = render(
    createElement(SharePanel, {
      target: { kind: 'record', collection: '/plugins', recordId: 'plg-1', title: '示例插件' },
      embedded: true,
      localOnly: false,
      defaultTab: 'collaboration',
    }),
  )

  await waitFor(() => {
    assert.ok(view.queryByTestId('fsdb-share-member-search'))
  })

  // No redundant header; stacked 内部协作者 before 外部协作者
  assert.equal(view.container.querySelector('header.fsdb-share-head'), null)
  const headings = Array.from(view.container.querySelectorAll('h3')).map((h) => h.textContent?.trim())
  const internalIdx = headings.indexOf('内部协作者')
  const externalIdx = headings.indexOf('外部协作者')
  assert.ok(internalIdx >= 0)
  assert.ok(externalIdx > internalIdx)

  // Search combobox & inheritance toggle
  assert.equal(view.getByTestId('fsdb-share-member-search').getAttribute('role'), 'combobox')
  assert.ok(view.getByTestId('fsdb-share-inherit-toggle'))
  assert.match(view.container.textContent ?? '', /继承上级权限/)

  // Plugin role hint
  const pluginHint = view.getByTestId('fsdb-share-plugin-roles-hint')
  assert.match(pluginHint.textContent ?? '', /插件权限：可查看可在自己账号下独立运行或停止/)

  // Pending access requests with approve / reject buttons
  await waitFor(() => {
    assert.ok(view.queryByTestId('fsdb-share-pending-requests'))
  })
  assert.ok(view.getByTestId('fsdb-share-request-approve'))
  assert.ok(view.getByTestId('fsdb-share-request-reject'))
  cleanup()

  // MCP and Skills role hints render for their respective collections
  mockShareApis()
  const mcpView = render(
    createElement(SharePanel, {
      target: { kind: 'record', collection: '/mcp', recordId: 'm1', title: 'MCP' },
      embedded: true,
      localOnly: false,
      defaultTab: 'collaboration',
    }),
  )
  await waitFor(() => {
    assert.ok(mcpView.queryByTestId('fsdb-share-mcp-roles-hint'))
  })
  cleanup()

  mockShareApis()
  const skillView = render(
    createElement(SharePanel, {
      target: { kind: 'record', collection: '/skills', recordId: 's1', title: 'Skill' },
      embedded: true,
      localOnly: false,
      defaultTab: 'collaboration',
    }),
  )
  await waitFor(() => {
    assert.ok(skillView.queryByTestId('fsdb-share-skill-roles-hint'))
  })
})

test('ShareScopeLabel, ShareRoleLabel, ShareScopeDetail, and ShareRoleDetail unify on SharePanel and keep builtins non-interactive', async () => {
  // Capsule labels carry consistent tone classes
  const roleLabelView = render(createElement(ShareRoleLabel, { label: '管理' }))
  assert.ok(roleLabelView.container.querySelector('.fsdb-scope-tag.is-manage'))
  cleanup()

  const scopeLabelView = render(createElement(ShareScopeLabel, { label: '共享' }))
  assert.ok(scopeLabelView.container.querySelector('.fsdb-scope-tag.is-shared'))
  cleanup()

  // Builtin plugins render non-interactive capsule without opening SharePanel
  const builtinScope = render(
    createElement(ShareScopeDetail, {
      label: '共享',
      collection: '/plugins',
      recordId: 'core',
      title: '内置插件',
      builtin: true,
    }),
  )
  const builtinTag = builtinScope.getByTestId('fsdb-scope-tag')
  assert.equal(builtinTag.tagName, 'SPAN')
  fireEvent.click(builtinTag)
  assert.equal(document.body.querySelector('.fsdb-share-panel'), null)
  cleanup()

  // Non-builtin role capsule opens unified SharePanel on click
  mockShareApis()
  const roleDetail = render(
    createElement(ShareRoleDetail, {
      label: '编辑',
      collection: '/pages',
      recordId: 'p1',
      title: '页面',
      localOnly: false,
    }),
  )
  const roleBtn = roleDetail.getByTestId('fsdb-role-tag')
  assert.equal(roleBtn.tagName, 'BUTTON')
  fireEvent.click(roleBtn)
  await waitFor(() => {
    assert.ok(document.body.querySelector('.fsdb-share-panel'))
  })
})

test('ShareToggle and ShareSelect controls toggle switches and select options via floating menu', () => {
  const onToggle = vi.fn()
  const toggleView = render(
    createElement(ShareToggle, { on: false, label: '启用分享', testId: 'test-share-toggle', onChange: onToggle }),
  )
  const sw = toggleView.getByTestId('test-share-toggle') as HTMLButtonElement
  assert.ok(sw)
  assert.equal(sw.getAttribute('aria-checked'), 'false')
  fireEvent.click(sw)
  assert.deepEqual(onToggle.mock.calls, [[true]])
  cleanup()

  const onSelect = vi.fn()
  const selectView = render(
    createElement(ShareSelect, {
      value: 'viewer',
      options: ROLE_OPTIONS,
      ariaLabel: '权限角色',
      onChange: onSelect,
    }),
  )
  const trigger = selectView.container.querySelector<HTMLButtonElement>('button[aria-label="权限角色"]')
  assert.ok(trigger)
  fireEvent.click(trigger)
  const menu = document.body.querySelector('.fsdb-share-select-menu')
  assert.ok(menu)
  const editorOpt = Array.from(menu.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
    b.textContent?.includes('可编辑'),
  )
  assert.ok(editorOpt)
  fireEvent.click(editorOpt)
  assert.deepEqual(onSelect.mock.calls, [['editor']])
})

test('access explanation, commenter role labels, and share CSS invariants stay consistent', () => {
  assert.equal(roleActionLabel('commenter'), '可评论')
  assert.equal(roleActionLabel('评论'), '可评论')
  assert.equal(accessLabel('commenter'), '评论')
  assert.equal(accessLabel('评论'), '评论')
  assert.equal(SHARE_ROLE_ENUM.includes('评论'), true)

  const builtinExplain = buildAccessExplanation({
    collection: '/plugins',
    recordId: 'core',
    localOnly: false,
    builtin: true,
  })
  assert.equal(builtinExplain.myAccess.paths[0]?.title, '内置插件')
  assert.equal(builtinExplain.visibility.scope, 'shared')

  const lanExplain = buildAccessExplanation({
    collection: '/pages',
    recordId: 'p1',
    localOnly: true,
    publicShares: [{ collection: '/pages', kind: 'record', recordId: 'p1' }],
  })
  assert.equal(lanExplain.visibility.summary, '已开启局域网分享')

  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(css, /\.fsdb-share-panel\{[^}]*width:min\(380px/)
  assert.match(css, /\.fsdb-share-panel\{[^}]*background:var\(--biu-color-bg-popover\)/)
  assert.doesNotMatch(css, /\.fsdb-share-panel\{[^}]*background:var\(--biu-color-surface/)
  assert.match(css, /\.fsdb-share-panel\.is-embedded\{position:static\}/)
  assert.match(css, /\.fsdb-share-toggle\.is-on/)
  assert.match(css, /\.fsdb-share-link-row/)
  assert.match(css, /\.fsdb-share-invite-row\{[^}]*grid-template-columns:minmax\(0,1fr\) 78px 52px/)
  assert.match(css, /\.fsdb-page \.tasks-toolbar\{[^}]*z-index:50/)
  assert.match(css, /\.fsdb-right \.chat-view-header:has\(\.fsdb-share-panel\)[\s\S]{0,80}\{[^}]*z-index:var\(--biu-z-dropdown\)/)
  assert.match(css, /\.fsdb-scope-tag\.is-manage[^{]*\{[^}]*--biu-tag:var\(--biu-color-ink-purple\)/)
  assert.match(css, /\.fsdb-scope-tag\.is-edit[^{]*\{[^}]*--biu-tag:var\(--biu-color-ink-green\)/)
  assert.match(css, /\.fsdb-scope-tag\.is-read[^{]*\{[^}]*--biu-tag:var\(--biu-color-ink-gray\)/)
  assert.match(css, /\.fsdb-scope-tag\{[^}]*color:var\(--biu-tag\)/)
  assert.match(css, /\.fsdb-scope-tag\.is-shared,[\s\S]*?--biu-tag:var\(--biu-color-ink-blue\)/)
  assert.match(css, /\.fsdb-scope-tag\{[^}]*border-radius:var\(--biu-radius-sm\)/)
  assert.match(css, /\.fsdb-scope-tag\{[^}]*height:var\(--biu-space-5\)/)
  assert.match(
    css,
    /\.fsdb-scope-tag\.is-personal,\.fsdb-scope-pill\.is-personal,\.fsdb-scope-tag\.is-read,\.fsdb-scope-pill\.is-read\{--biu-tag:var\(--biu-color-ink-gray\)\}/,
  )
  assert.match(css, /\.fsdb-scope-tag\.is-workspace,[\s\S]*?--biu-tag:var\(--biu-color-ink-green\)/)
  assert.match(css, /\.fsdb-scope-tag\.is-comment/)
})

test('ShareButton passive view check omits includeStats while SharePanel public tab requests includeStats=1 for /views', async () => {
  const requests = mockShareApis()
  const target = { kind: 'record' as const, collection: '/views', recordId: 'data::all', title: '全部数据' }

  const btnView = render(createElement(ShareButton, { target, localOnly: false }))
  await waitFor(() => {
    assert.equal(
      requests.some((r) => r.url.includes('/api/db/shares') && !r.url.includes('includeStats')),
      true,
    )
  })
  assert.equal(
    requests.some((r) => r.url.includes('includeStats=1')),
    false,
    'passive toolbar ShareButton mount must not trigger viewPublicStats scan',
  )
  btnView.unmount()

  const panelRequests = mockShareApis()
  render(
    createElement(SharePanel, {
      target,
      embedded: true,
      localOnly: false,
      defaultTab: 'public',
    }),
  )
  await waitFor(() => {
    assert.equal(
      panelRequests.some((r) => r.url.includes('/api/db/shares') && r.url.includes('includeStats=1')),
      true,
    )
  })
})
