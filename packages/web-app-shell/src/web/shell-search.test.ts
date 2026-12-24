import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import {
  SEARCH_SCOPES,
  ShellSearchPanel,
  openSearchHit,
  pickRecentHits,
  recordUpdatedAt,
  searchCollection,
  searchHref,
  tagsFromRecord,
  pluginRecordEnabled,
  visibleRowActions,
} from './shell-search.tsx'
import { postSearchHitAction } from './shell-search/data-sources.ts'
import { useShellSearchState } from './use-shell-workspace-sync.ts'
import { registerShellDataBridge } from './data-bridge.ts'
import { consumeComposerFocusPending, isComposerFocusPending } from './chat-overlay.ts'

afterEach(() => {
  cleanup()
  consumeComposerFocusPending()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('search opens inspector collections, not chat or database routes', () => {
  assert.equal(searchCollection('view'), '/views')
  assert.equal(searchCollection('session'), '/agents')
  assert.equal(searchCollection('member'), '/workspace-members')
  assert.equal(searchCollection('page'), '/pages')
  assert.equal(searchCollection('plugin'), '/plugins')
  assert.equal(searchCollection('tag'), '/tags')
  assert.deepEqual(
    SEARCH_SCOPES.map((item) => item.label),
    ['视图', '代理', '成员', '聊天记录', '页面', '插件', '标签'],
  )
})

test('openSearchHit reveals the record in the inspector', () => {
  const seen: Array<{ collection?: string; recordId?: string }> = []
  const onReveal = (event: Event) => {
    const detail = (event as CustomEvent).detail as { collection?: string; recordId?: string }
    seen.push(detail)
  }
  window.addEventListener('biu:inspector-reveal', onReveal)
  openSearchHit({ kind: 'page', id: 'p1' })
  openSearchHit({ kind: 'session', id: 'abc' })
  openSearchHit({ kind: 'view', id: 'pages::mine', record: { tablePath: '/pages', viewId: 'mine' } })
  window.removeEventListener('biu:inspector-reveal', onReveal)
  assert.deepEqual(seen, [
    { collection: '/pages', recordId: 'p1', unique: true },
    { collection: '/agents', recordId: 'abc', unique: true },
    { collection: '/pages', viewId: 'mine', unique: true },
  ])
})

test('searchHref opens the left main pane by changing the route', () => {
  assert.equal(searchHref({ kind: 'view', id: 'pages::mine', record: { tablePath: '/pages', viewId: 'mine' } }), '/database/pages/view/mine')
  assert.equal(searchHref({ kind: 'session', id: 'abc' }), '/agents/abc')
  assert.equal(searchHref({ kind: 'page', id: 'p1' }), '/database/pages/record/p1')
  assert.equal(searchHref({ kind: 'plugin', id: 'g1' }), '/database/plugins/record/g1')
  assert.equal(searchHref({ kind: 'tag', id: 'f1' }), '/database/tags/record/f1')
})

test('search hits collect 标签 from tag.tags and config.tag.tags', () => {
  assert.deepEqual(tagsFromRecord({ tags: ['a', 'b'] }), [])
  assert.deepEqual(tagsFromRecord({ tag: { tags: ['dp'] } }), ['dp'])
  assert.deepEqual(tagsFromRecord({ config: { tag: { tags: ['host-ui'] } } }), ['host-ui'])
  assert.deepEqual(tagsFromRecord({ tags: ['a'], tag: { tags: ['a', 'b'] } }), ['a', 'b'])
})

test('recordUpdatedAt prefers updatedAt then createdAt', () => {
  assert.equal(recordUpdatedAt({ updatedAt: 9, createdAt: 1 }), 9)
  assert.equal(recordUpdatedAt({ createdAt: 4 }), 4)
  assert.equal(recordUpdatedAt({}), 0)
})

test('pickRecentHits takes the newest records per kind', () => {
  assert.deepEqual(
    pickRecentHits(
      [
        { id: 'old', updatedAt: 1 },
        { id: 'new', updatedAt: 9 },
        { id: 'mid', updatedAt: 5 },
      ],
      2,
    ).map((item) => item.id),
    ['new', 'mid'],
  )
})

test('empty search fetches every kind sorted by updatedAt and displays empty hint when no hits exist', async () => {
  const seenRequests: Array<{ path: string; sort: string | null; dir: string | null }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/db/list') {
        seenRequests.push({
          path: url.searchParams.get('path') ?? '',
          sort: url.searchParams.get('sort'),
          dir: url.searchParams.get('dir'),
        })
      }
      return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )

  const view = render(
    createElement(
      MemoryRouter,
      { initialEntries: ['/'] },
      createElement(ShellSearchPanel, { sessions: [], onClose: () => {} }),
    ),
  )

  await waitFor(() => {
    assert.ok(view.getByText(/空着时视图、代理、成员、页面、插件、标签各按更新时间列最近/))
  })
  const paths = seenRequests.map((r) => r.path)
  for (const expectedPath of ['/views', '/agents', '/workspace-members', '/pages', '/plugins', '/tags']) {
    assert.ok(paths.includes(expectedPath), `expected empty search to query ${expectedPath}`)
  }
  assert.ok(seenRequests.every((r) => r.sort === 'updatedAt' && r.dir === 'desc'))
})

test('plugin search hits mark enabled icon with is-enabled class and render tags left of actions with ConfirmDialog', async () => {
  const actionPosts: Array<{ path?: string; action?: string }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/db/list' && url.searchParams.get('path') === '/plugins') {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'plug-on',
                title: 'Active Plugin',
                enabled: true,
                tag: { tags: ['prod'] },
                updatedAt: 200,
              },
              {
                id: 'plug-off',
                title: 'Stopped Plugin',
                enabled: false,
                updatedAt: 100,
              },
            ],
            schema: {
              actions: [
                { id: 'delete', label: '卸载', tone: 'danger', confirm: '确认卸载插件？' },
                { id: 'report', label: '汇报进度', placement: ['row', 'detail'], for: 'both' },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.pathname === '/api/db/action' && init?.method === 'POST') {
        actionPosts.push(JSON.parse(String(init.body ?? '{}')) as { path?: string; action?: string })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), { status: 200 })
    }),
  )

  assert.equal(pluginRecordEnabled({ enabled: true }), true)
  assert.equal(pluginRecordEnabled({ enabled: 'true' }), true)
  assert.equal(pluginRecordEnabled({ running: true }), true)
  assert.equal(pluginRecordEnabled({}), false)

  const view = render(
    createElement(
      MemoryRouter,
      { initialEntries: ['/'] },
      createElement(ShellSearchPanel, { sessions: [], onClose: () => {} }),
    ),
  )

  await waitFor(() => {
    assert.ok(view.getByText('Active Plugin'))
    assert.ok(view.getByText('Stopped Plugin'))
  })

  const hits = view.container.querySelectorAll('.shell-search-hit')
  assert.equal(hits.length, 2)
  assert.equal(hits[0]!.querySelector('.shell-search-hit-icon')?.classList.contains('is-enabled'), true)
  assert.equal(hits[1]!.querySelector('.shell-search-hit-icon')?.classList.contains('is-enabled'), false)
  assert.equal(view.container.querySelector('.plugin-enabled-dot'), null)

  // Tags render left of actions inside shell-search-hit-aside
  const aside = hits[0]!.querySelector('.shell-search-hit-aside')!
  const asideChildren = Array.from(aside.children)
  assert.equal(asideChildren[0]?.className, 'shell-search-hit-tags')
  assert.equal(asideChildren[1]?.className, 'shell-search-hit-actions')
  assert.match(asideChildren[0]!.textContent ?? '', /prod/)
  assert.equal(view.queryByRole('button', { name: '汇报进度' }), null)

  // Clicking a confirmed action opens ConfirmDialog (never window.confirm) and posts on confirm
  const dangerBtn = hits[0]!.querySelector('button.shell-search-hit-action.is-danger') as HTMLButtonElement
  assert.ok(dangerBtn)
  fireEvent.click(dangerBtn)
  const dialog = view.getByTestId('shell-search-action-dialog')
  assert.match(dialog.textContent ?? '', /确认卸载插件/)
  const confirmBtn = dialog.querySelector('button.is-danger') as HTMLButtonElement
  fireEvent.click(confirmBtn)

  await waitFor(() => {
    assert.deepEqual(actionPosts, [{ path: '/plugins/plug-on', action: 'delete' }])
  })
})

test('search hit marks render record emoji when set and fall back to session mascot', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/db/list' && url.searchParams.get('path') === '/pages') {
        return new Response(
          JSON.stringify({
            items: [{ id: 'p-emoji', title: 'Rocket Note', emoji: '🚀', updatedAt: 300 }],
            schema: { actions: [] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), { status: 200 })
    }),
  )

  const view = render(
    createElement(
      MemoryRouter,
      { initialEntries: ['/'] },
      createElement(ShellSearchPanel, {
        sessions: [{ id: 's-mascot', title: 'Mascot Agent', updatedAt: 200 }],
        onClose: () => {},
      }),
    ),
  )

  await waitFor(() => {
    assert.ok(view.getByText('Rocket Note'))
    assert.ok(view.getByText('Mascot Agent'))
  })

  const emojiMark = view.container.querySelector('.fsdb-record-emoji')
  assert.ok(emojiMark)
  assert.match(emojiMark.textContent ?? '', /🚀/)
  // Scope tab labels include 标签, 视图, 插件 (and not legacy 类型)
  const scopeTabs = view.getByRole('tablist', { name: '搜索范围' })
  assert.match(scopeTabs.textContent ?? '', /视图/)
  assert.match(scopeTabs.textContent ?? '', /插件/)
  assert.match(scopeTabs.textContent ?? '', /标签/)
  assert.doesNotMatch(scopeTabs.textContent ?? '', /类型/)
})

test('search hits hide agent-only actions', () => {
  assert.deepEqual(
    visibleRowActions(
      [
        { id: 'start', label: '运行' },
        { id: 'progress', label: '进度', for: 'agent' },
        { id: 'progress-row', label: '进度', for: 'agent', placement: ['row'] },
      ],
      { id: 's1' },
    ).map((item) => item.id),
    ['start'],
  )
})

test('search hits never show report even if placement is row', () => {
  assert.deepEqual(
    visibleRowActions(
      [
        { id: 'report', label: '汇报进度', placement: ['row', 'detail'], for: 'both' },
        { id: 'deliver', label: '派工', placement: ['row', 'detail'], for: 'both' },
      ],
      { id: 't1' },
    ).map((item) => item.id),
    ['deliver'],
  )
})

test('search hit actions delegate to registered collection chrome.Actions and emit fsdb:change after running', async () => {
  const ranCalls: Array<{ path?: string; action?: string }> = []
  let fsdbChanges = 0
  const onChange = () => {
    fsdbChanges += 1
  }
  window.addEventListener('fsdb:change', onChange)

  const unregister = registerShellDataBridge({
    getDatabaseUi: () => ({
      chrome: (collectionPath: string) =>
        collectionPath === '/pages'
          ? {
              Actions: ({ actions, record, place, run }) =>
                createElement(
                  'button',
                  {
                    type: 'button',
                    'data-testid': 'custom-chrome-action',
                    'data-place': place,
                    'data-record-id': String(record.id ?? ''),
                    onClick: () => run(actions[0]!),
                  },
                  `Custom:${actions[0]?.label ?? ''}`,
                ),
            }
          : undefined,
    }),
  })

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/db/list' && url.searchParams.get('path') === '/pages') {
        return new Response(
          JSON.stringify({
            items: [{ id: 'p-act', title: 'Actionable Page', updatedAt: 100 }],
            schema: { actions: [{ id: 'deliver', label: '派工', placement: ['row'] }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.pathname === '/api/db/action' && init?.method === 'POST') {
        ranCalls.push(JSON.parse(String(init.body ?? '{}')) as { path?: string; action?: string })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), { status: 200 })
    }),
  )

  try {
    const view = render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/'] },
        createElement(ShellSearchPanel, { sessions: [], onClose: () => {} }),
      ),
    )

    const customBtn = await view.findByTestId('custom-chrome-action')
    assert.equal(customBtn.getAttribute('data-place'), 'row')
    assert.equal(customBtn.getAttribute('data-record-id'), 'p-act')
    assert.equal(customBtn.textContent, 'Custom:派工')

    fireEvent.click(customBtn)
    await waitFor(() => {
      assert.deepEqual(ranCalls, [{ path: '/pages/p-act', action: 'deliver' }])
      assert.equal(fsdbChanges, 1)
    })

    // Verify deliver action picks up active agentId from app-shell without brand-corner-mascot
    ranCalls.length = 0
    const shellStub = document.createElement('div')
    shellStub.setAttribute('data-testid', 'app-shell')
    shellStub.setAttribute('data-agent-id', 'agent-from-shell')
    document.body.appendChild(shellStub)
    try {
      const ok = await postSearchHitAction(
        { kind: 'page', id: 'p-act', title: 'Actionable Page', updatedAt: 100 },
        { id: 'deliver', label: '派工', placement: ['row'] },
      )
      assert.equal(ok, true)
      assert.deepEqual(ranCalls, [
        { path: '/pages/p-act', action: 'deliver', args: { agentId: 'agent-from-shell', wait: false } },
      ])
    } finally {
      shellStub.remove()
    }
  } finally {
    unregister()
    window.removeEventListener('fsdb:change', onChange)
  }
})

test('⌘⇧F always opens global search; ⌘F skips the page editor', () => {
  function Harness() {
    const { searchOpen, closeSearch } = useShellSearchState()
    return createElement(
      'div',
      null,
      createElement('div', { 'data-testid': 'search-open' }, String(searchOpen)),
      createElement('button', { type: 'button', onClick: closeSearch }, 'close'),
      createElement('div', { className: 'page-editor' }, createElement('input', { 'data-testid': 'editor-input' })),
    )
  }
  const view = render(createElement(Harness))
  const editorInput = view.getByTestId('editor-input')
  const openState = () => view.getByTestId('search-open').textContent

  assert.equal(openState(), 'false')
  fireEvent.keyDown(editorInput, { key: 'f', metaKey: true })
  assert.equal(openState(), 'false')
  fireEvent.keyDown(editorInput, { key: 'F', ctrlKey: true, shiftKey: true })
  assert.equal(openState(), 'true')
  fireEvent.click(view.getByText('close'))
  assert.equal(openState(), 'false')
  fireEvent.keyDown(window, { key: 'f', metaKey: true })
  assert.equal(openState(), 'true')
  fireEvent.click(view.getByText('close'))
  fireEvent.keyDown(window, { key: 'f', shiftKey: true })
  assert.equal(openState(), 'false')
})

test('opening a session on the left via Shift+Enter navigates, closes search, and requests composer focus', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ items: [], schema: { actions: [] } }), { status: 200 })),
  )

  let closed = false
  const view = render(
    createElement(
      MemoryRouter,
      { initialEntries: ['/'] },
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: '/',
          element: createElement(ShellSearchPanel, {
            sessions: [{ id: 'sess-left', title: 'Left Agent', updatedAt: 500 }],
            onClose: () => {
              closed = true
            },
          }),
        }),
        createElement(Route, {
          path: '/agents/:agentId',
          element: createElement('div', { 'data-testid': 'agent-route-landed' }, 'agent-landed'),
        }),
      ),
    ),
  )

  await waitFor(() => {
    assert.ok(view.getByText('Left Agent'))
  })

  const input = view.getByTestId('shell-search-input')
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })

  await waitFor(() => {
    assert.equal(closed, true)
    assert.ok(view.getByTestId('agent-route-landed'))
  })
  assert.equal(isComposerFocusPending(), true)
})

test('global search lists workspace members with avatars and pressing Enter opens 1v1 DM chat', async () => {
  const memberAvatar = 'data:image/svg+xml;utf8,member-97-avatar'
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://test.local')
    if (url.pathname === '/api/db/list' && url.searchParams.get('path') === '/workspace-members') {
      return new Response(
        JSON.stringify({
          items: [
            { id: 'acc-97', title: '97', email: '97@example.com', avatar: memberAvatar, updatedAt: 100 },
          ],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.pathname === '/api/channels/dm' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as { targetAccountId?: string }
      assert.equal(body.targetAccountId, 'acc-97')
      return new Response(
        JSON.stringify({ channel: { id: 'dm-with-97' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)

  let closed = false
  const view = render(
    createElement(
      MemoryRouter,
      { initialEntries: ['/'] },
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: '/',
          element: createElement(ShellSearchPanel, {
            sessions: [],
            onClose: () => {
              closed = true
            },
          }),
        }),
        createElement(Route, {
          path: '/channels/:channelId',
          element: createElement('div', { 'data-testid': 'channel-route-landed' }, 'dm-landed'),
        }),
      ),
    ),
  )

  await waitFor(() => {
    assert.ok(view.getByText('97'))
  })

  const avatarImg = view.container.querySelector(`img[src="${memberAvatar}"]`)
  assert.ok(avatarImg, 'member search hit must show real workspace avatar')

  const input = view.getByTestId('shell-search-input')
  fireEvent.keyDown(input, { key: 'Enter' })

  await waitFor(() => {
    assert.equal(closed, true)
    assert.ok(view.getByTestId('channel-route-landed'))
  })
})

test('global search preserves cache across scope switches after fsdb:change and skips /agents when sessions prop is supplied', async () => {
  const fetchedPaths: string[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://test.local')
    if (url.pathname === '/api/db/list') {
      const path = url.searchParams.get('path') ?? ''
      fetchedPaths.push(path)
      if (path === '/pages') {
        return new Response(
          JSON.stringify({ items: [{ id: 'p-1', title: 'Alpha Page', updatedAt: 100 }], schema: { actions: [] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
    }
    return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)

  const view = render(
    createElement(
      MemoryRouter,
      { initialEntries: ['/'] },
      createElement(ShellSearchPanel, {
        sessions: [{ id: 's-local', title: 'Local Agent', updatedAt: 200 }],
        onClose: () => {},
      }),
    ),
  )

  await waitFor(() => {
    assert.ok(view.getByText('Alpha Page'))
    assert.ok(view.getByText('Local Agent'))
  })
  assert.equal(fetchedPaths.includes('/agents'), false, 'must not redundantly fetch /agents when sessions prop is provided')

  // Trigger a single fsdb:change reload -> invalidates cache once
  fetchedPaths.length = 0
  window.dispatchEvent(new Event('fsdb:change'))
  await waitFor(() => {
    assert.ok(fetchedPaths.includes('/pages'))
  })

  // Switching scope after reloadSeq >= 1 must reuse the populated cache without re-fetching /pages
  fetchedPaths.length = 0
  fireEvent.click(view.getByRole('button', { name: '页面' }))
  await waitFor(() => {
    assert.ok(view.getByText('Alpha Page'))
  })
  assert.equal(fetchedPaths.includes('/pages'), false, 'cache must not be cleared again when reloadSeq did not change')
})
