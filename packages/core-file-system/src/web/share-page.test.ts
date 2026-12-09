/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { buildShareSnapshot } from '../host/share-payload.ts'
import { SHARE_PAGE_PREFS } from './page-width.ts'
import { RecordLinkChips, jumpRecord } from './record-link-cell.tsx'
import { ShareOwnerCorner, registerShareOwnerExtra } from './share-owner-corner.tsx'
import { ShareRoot } from './share-page.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function stubBrowserGlobals() {
  const prevRO = globalThis.ResizeObserver
  const prevMM = window.matchMedia
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
  return () => {
    globalThis.ResizeObserver = prevRO
    window.matchMedia = prevMM
  }
}

test('share page renders collectionLabel without readonly badge, supports theme toggle, download picker, and lazy record body fetch', async () => {
  const restore = stubBrowserGlobals()
  const fetchedUrls: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    fetchedUrls.push(url)
    if (url.includes('/api/share/tok_view/content/p1')) {
      return new Response(JSON.stringify({ content: '# 正文内容' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/share/tok_view')) {
      return new Response(
        JSON.stringify({
          token: 'tok_view',
          kind: 'view',
          collection: '/pages',
          collectionLabel: '产品文档',
          allowCopy: true,
          schema: { labelField: 'title', fields: { title: { type: 'string', label: '标题' }, status: { type: 'select', label: '状态' } } },
          view: { id: 'v1', name: '全部文档', mode: 'table', groupBy: 'status', sortField: 'updatedAt', sortDir: 'desc', filters: {}, columns: ['title', 'status'] },
          records: [{ id: 'p1', title: '发布说明', status: '进行中' }],
          tags: [],
          owner: { accountId: 'acc_97', name: '97', avatar: '' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  try {
    const view = render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/share/tok_view'] },
        createElement(ShareRoot),
      ),
    )
    await waitFor(() => {
      assert.match(view.container.textContent ?? '', /产品文档/)
    })

    // Header uses collectionLabel, has no 只读 badge, and no legacy loading text
    assert.doesNotMatch(view.container.textContent ?? '', /只读/)
    assert.equal(view.container.querySelector('.fsdb-share-badge'), null)
    assert.doesNotMatch(view.container.textContent ?? '', /正在打开/)

    // Record body is NOT fetched before a row is opened
    assert.equal(fetchedUrls.some((u) => u.includes('/content/p1')), false)

    // Theme toggle switches session theme label
    const themeBtn = view.getByTestId('fsdb-share-theme')
    const beforeLabel = themeBtn.getAttribute('aria-label') ?? themeBtn.getAttribute('title') ?? ''
    assert.match(beforeLabel, /夜间模式|日间模式/)
    fireEvent.click(themeBtn)
    const afterLabel = themeBtn.getAttribute('aria-label') ?? themeBtn.getAttribute('title') ?? ''
    assert.notEqual(afterLabel, beforeLabel)

    // Download picker merges resources into one popover (no separate fsdb-share-resources)
    assert.equal(view.queryByTestId('fsdb-share-resources'), null)
    const dlBtn = view.getByTestId('fsdb-share-download')
    fireEvent.click(dlBtn)
    const dlPop = document.body.querySelector('[data-testid="fsdb-share-download-pop"]')
    assert.ok(dlPop)
    assert.match(dlPop.textContent ?? '', /全部页面（zip）|页面 Markdown/)
  } finally {
    restore()
  }
})

test('share page layout prefs and responsive CSS invariants stay intact', () => {
  assert.equal(SHARE_PAGE_PREFS.wide, true)
  assert.equal(SHARE_PAGE_PREFS.outlinePin, true)
  assert.equal(SHARE_PAGE_PREFS.navPin, true)

  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(css, /@media \(max-width:720px\)\{/)
  assert.match(css, /--fsdb-share-pad:24px/)
  assert.match(css, /\.fsdb-share-page \.fsdb-detail-main > :not\(\.fsdb-page-banner\):not\(\.tasks-toolbar\)\{padding-left:var\(--fsdb-share-pad\);padding-right:var\(--fsdb-share-pad\)\}/)
  assert.match(css, /\.fsdb-share-list\{padding:var\(--fsdb-share-pad\) 0\}/)
  assert.match(css, /\.fsdb-crumbs\.is-leaf-only \.fsdb-crumb:not\(:last-child\)\{display:none\}/)
  assert.match(css, /\.fsdb-share-record-nav\{display:none/)
  assert.match(css, /\.fsdb-share-page \.fsdb-detail-float-nav\{display:none\}/)
  assert.match(css, /\.fsdb-crumbs \.fsdb-record-mark\.is-sm,\.fsdb-crumb-option \.fsdb-record-mark\.is-sm\{width:16px;height:16px\}/)
  assert.match(css, /\.fsdb-crumbs \.fsdb-record-mark\.is-sm>svg,\.fsdb-crumb-option \.fsdb-record-mark\.is-sm>svg\{width:16px;height:16px/)
  assert.match(css, /\.fsdb-crumb-btn \.chat-view-project-name,\.fsdb-crumb-option \.chat-view-project-name\{[^}]*min-width:0/)
  assert.match(css, /\.fsdb-crumb-btn>svg,\.fsdb-crumb-btn>\.fsdb-record-mark,\.fsdb-crumb-btn>\.fsdb-record-emoji[^}]*\{flex:none\}/)
  assert.match(css, /\.heading-outline-host\.is-sheet/)
  assert.match(css, /\.fsdb-share-loading\{/)
  assert.match(css, /\.fsdb-share-spinner\{/)
  assert.match(css, /\.fsdb-share-page\{[^}]*color:var\(--biu-color-text\)/)
  assert.doesNotMatch(css, /\.fsdb-share-page\{[^}]*color:var\(--biu-color-text,#2c2c2b\)/)
  assert.doesNotMatch(css, /html\.share \.heading-outline-host:not\(\.is-sheet\) \.chat-outline\{opacity:1\}/)
  assert.match(css, /html\[data-nav-pin="1"\] \.fsdb-detail-float-nav\{[^}]*opacity:1/)
  assert.match(css, /\.fsdb-share-dl-item\{/)
  assert.match(css, /\.fsdb-share-owner-face\{/)
})

test('share page record links delegate to custom onOpen callback instead of leaving the share page', () => {
  const opened: string[] = []
  jumpRecord('/pages', 'p2', (id) => opened.push(id))
  assert.deepEqual(opened, ['p2'])

  opened.length = 0
  const view = render(
    createElement(RecordLinkChips, {
      fieldKey: 'parentId',
      value: 'p2',
      records: [{ id: 'p2', title: '关联文档' }],
      collectionPath: '/pages',
      onOpen: (id) => opened.push(id),
    }),
  )
  const chip = view.container.querySelector<HTMLButtonElement>('button.fsdb-ref-chip')
  assert.ok(chip)
  fireEvent.click(chip)
  assert.deepEqual(opened, ['p2'])
})

test('share corner renders owner photo, creator AiAvatar, BrandMascot fallback, and plugin extras', () => {
  const disposeExtra = registerShareOwnerExtra('test-extra', () =>
    createElement('span', { 'data-testid': 'owner-extra-item' }, '联系我'),
  )
  try {
    // Photo avatar
    const photoView = render(
      createElement(ShareOwnerCorner, {
        owner: { accountId: 'acc_1', name: 'Alice', avatar: 'data:image/png;base64,abc' },
        open: true,
        onOpenChange: () => undefined,
      }),
    )
    const toggle = photoView.getByTestId('fsdb-share-owner-toggle')
    assert.ok(toggle.querySelector('img.fsdb-share-owner-face'))
    assert.ok(photoView.container.querySelector('[data-share-owner-extras]'))
    assert.ok(photoView.getByTestId('owner-extra-item'))
    cleanup()

    // Creator without uploaded photo renders AiAvatar (36px on corner button, 40px in open card)
    const aiView = render(
      createElement(ShareOwnerCorner, {
        owner: { accountId: 'acc_97', name: '97', avatar: '' },
        open: true,
        onOpenChange: () => undefined,
      }),
    )
    const svgs = aiView.container.querySelectorAll('svg[data-ai-avatar="mesh"]')
    assert.equal(svgs.length, 2)
    assert.equal(svgs[0]?.getAttribute('width'), '36')
    assert.equal(svgs[1]?.getAttribute('width'), '40')
    cleanup()

    // Anonymous owner falls back to BrandMascot
    const mascotView = render(
      createElement(ShareOwnerCorner, {
        owner: undefined,
        open: false,
        onOpenChange: () => undefined,
      }),
    )
    assert.ok(mascotView.getByTestId('brand-mascot'))
    assert.equal(mascotView.getByTestId('fsdb-share-owner-toggle').getAttribute('data-dock-tip'), '分享者')
  } finally {
    disposeExtra()
  }
})

test('buildShareSnapshot resolves creator profile with custom photo or default empty avatar', async () => {
  const fakeDb = {
    stat: async () => ({ kind: 'collection', label: '页面', schema: { labelField: 'title', fields: { title: { type: 'text', label: '标题' } } } }),
    list: async () => ({ items: [] }),
    read: async () => ({
      value: {
        id: 'p1',
        title: '测试页',
        createdBy: { kind: 'user', accountId: 'acc_97', name: '97' },
      },
    }),
    content: async () => ({ value: '# hi' }),
  }
  const fakeViews = { viewsFor: () => [] }
  const share = {
    token: 'tok_1',
    kind: 'record' as const,
    collection: '/pages',
    viewId: '',
    recordId: 'p1',
    hasPassword: false,
    sharePlugins: false,
    allowCopy: true,
    workspaceId: 'ws_1',
    createdBy: 'acc_other',
    createdAt: 1,
    updatedAt: 1,
  }
  const snap = await buildShareSnapshot(fakeDb as never, fakeViews as never, share, {
    workspaceId: 'ws_1',
    collabStore: {
      publicMemberProfile: (wsId, accId) =>
        wsId === 'ws_1' && accId === 'acc_97'
          ? { accountId: 'acc_97', name: '97', avatar: 'data:image/png;base64,abc' }
          : null,
    },
  })
  assert.deepEqual(snap.owner, {
    accountId: 'acc_97',
    name: '97',
    avatar: 'data:image/png;base64,abc',
  })

  const snapDefaultAvatar = await buildShareSnapshot(fakeDb as never, fakeViews as never, share, {
    workspaceId: 'ws_1',
    collabStore: {
      publicMemberProfile: () => ({ accountId: 'acc_97', name: '97', avatar: '' }),
    },
  })
  assert.deepEqual(snapDefaultAvatar.owner, {
    accountId: 'acc_97',
    name: '97',
    avatar: '',
  })
})
