import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { WorkbenchDirectoryView, WorkbenchHome, extractCreatedId } from './workbench-home.tsx'
import type { WorkbenchTabMeta } from './workbench-stage-pane.tsx'
import { inspectorCollectionMeta } from './inspector-panels.ts'

function makeOffer(path: string, label: string): WorkbenchTabMeta {
  return {
    entry: null,
    id: `database:${path}`,
    label,
    Icon: undefined,
    iconName: '',
    description: '',
    Tab: undefined,
    ensureTrajectory: false,
    focusOnCall: false,
    common: false,
    repeatable: true,
    action: '',
  }
}

const SAMPLE_OFFERS: WorkbenchTabMeta[] = [
  makeOffer('/data', '数据'),
  makeOffer('/agents', '代理'),
  makeOffer('/pages', '页面'),
  makeOffer('/tags', '标签'),
  makeOffer('/plugins', '插件'),
  makeOffer('/mcp', 'MCP'),
]

const SAMPLE_CATALOG_ITEMS = SAMPLE_OFFERS.map((item) => {
  const meta = inspectorCollectionMeta(item.id, item.label, item.description)
  return {
    id: item.id,
    label: item.label,
    path: meta.path,
    group: meta.group,
    description: meta.description,
  }
})

beforeEach(() => {
  window.localStorage.clear()
  HTMLElement.prototype.scrollIntoView = () => {}
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.restoreAllMocks()
})

test('renders Notion Home with greeting, recently visited cards, compact shortcuts, live widgets, and left navigation rail', async () => {
  const revealed: Array<Record<string, unknown>> = []
  const onReveal = (event: Event) => {
    revealed.push((event as CustomEvent).detail as Record<string, unknown>)
  }
  window.addEventListener('biu:inspector-reveal', onReveal)

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('path=%2Fpages')) {
      return new Response(
        JSON.stringify({
          items: [{ id: 'p-home-1', title: 'Notion Home 设计笔记', emoji: '📝', updatedAt: Date.now() - 60_000 }],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('path=%2Fviews')) {
      return new Response(
        JSON.stringify({
          items: [{ id: 'v-1', title: '代码提交视图', tablePath: '/pages', viewId: 'commits', updatedAt: Date.now() - 120_000 }],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('path=%2Fnotices')) {
      return new Response(
        JSON.stringify({
          items: [{ id: 'n-1', title: 'PR #2601 已合并', read: false, updatedAt: Date.now() - 30_000 }],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const picked: Array<{ id: string; opts?: { newTab?: boolean; split?: 'right' }; leafId: string }> = []
  try {
    const view = render(
      <WorkbenchHome
        leafId="leaf-1"
        homeOffers={SAMPLE_OFFERS}
        homeCatalogItems={SAMPLE_CATALOG_ITEMS}
        sessions={[{ id: 's-1', title: '产品助手', updatedAt: Date.now() - 90_000 }]}
        onPickOffer={(item, opts, leafId) => picked.push({ id: item.id, opts, leafId })}
      />,
    )

    expect(view.getByTestId('workbench-home-greeting').textContent).toMatch(/好/)
    expect(view.getByTestId('workbench-home-rail')).toBeTruthy()
    expect(view.getByTestId('workbench-home-search-input')).toBeTruthy()
    expect(view.getByTestId('workbench-home-grid')).toBeTruthy()

    // Recently visited cards + widgets hydrate from /pages, /views, /notices and local sessions
    await waitFor(() => {
      expect(view.getByTestId('workbench-home-recent-page-p-home-1')).toBeTruthy()
      expect(view.getByTestId('workbench-home-recent-view-v-1')).toBeTruthy()
      expect(view.getByTestId('workbench-home-recent-session-s-1')).toBeTruthy()
      expect(view.getByTestId('workbench-home-pages-widget').textContent).toContain('Notion Home 设计笔记')
      expect(view.getByTestId('workbench-home-activity-widget').textContent).toContain('PR #2601 已合并')
    })

    // Click recent page card opens record in workbench
    fireEvent.click(view.getByTestId('workbench-home-recent-page-p-home-1'))
    expect(revealed.at(-1)).toEqual({ collection: '/pages', recordId: 'p-home-1', unique: true })

    // Click compact shortcuts (normal, Cmd+click) without split-right button
    expect(view.queryByLabelText('在右侧分栏打开 MCP')).toBeNull()
    fireEvent.click(view.getByTestId('inspector-empty-database:/pages'))
    fireEvent.click(view.getByTestId('inspector-empty-database:/tags'), { metaKey: true })

    expect(picked).toEqual([
      { id: 'database:/pages', opts: undefined, leafId: 'leaf-1' },
      { id: 'database:/tags', opts: { newTab: true }, leafId: 'leaf-1' },
    ])
  } finally {
    window.removeEventListener('biu:inspector-reveal', onReveal)
  }
})

test('left navigation rail 目录 and 表格目录 navigate to dedicated directory page while left rail stays Home-only', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  )

  const openedDirs: Array<{ opts?: { newTab?: boolean; split?: 'right' }; leafId: string }> = []
  const view = render(
    <WorkbenchHome
      leafId="leaf-1"
      homeOffers={SAMPLE_OFFERS}
      homeCatalogItems={SAMPLE_CATALOG_ITEMS}
      sessions={[]}
      onPickOffer={() => {}}
      onOpenDirectory={(opts, leafId) => openedDirs.push({ opts, leafId })}
    />,
  )

  // Left rail is present on Home and only contains 首页 / 目录 (no search/shortcuts)
  expect(view.getByTestId('workbench-home-recent')).toBeTruthy()
  expect(view.getByTestId('workbench-home-rail-dock')).toBeTruthy()
  expect(view.queryByTestId('workbench-home-nav-search')).toBeNull()
  expect(view.queryByTestId('workbench-home-nav-shortcuts')).toBeNull()

  // Clicking 目录 on left rail or 表格目录 navigates out to dedicated directory page instead of toggling inline
  fireEvent.click(view.getByTestId('workbench-home-nav-catalog'))
  fireEvent.click(view.getByTestId('workbench-home-view-table'), { metaKey: true })
  expect(openedDirs).toEqual([
    { opts: undefined, leafId: 'leaf-1' },
    { opts: { newTab: true }, leafId: 'leaf-1' },
  ])
  expect(window.localStorage.getItem('biu:workbench-home-section')).toBeNull()
  view.unmount()

  // Dedicated directory page renders table without Home left floating rail
  const pickedFromDir: string[] = []
  const dirView = render(
    <WorkbenchDirectoryView
      leafId="leaf-1"
      homeOffers={SAMPLE_OFFERS}
      homeCatalogItems={SAMPLE_CATALOG_ITEMS}
      onPickOffer={(item) => pickedFromDir.push(item.id)}
    />,
  )
  expect(dirView.getByTestId('workbench-directory-stage')).toBeTruthy()
  expect(dirView.queryByTestId('workbench-home-rail-dock')).toBeNull()
  expect(dirView.queryByTestId('workbench-home-rail')).toBeNull()
  fireEvent.click(dirView.getByTestId('inspector-empty-database:/pages'))
  expect(pickedFromDir).toEqual(['database:/pages'])
})

test('left floating rail is slim icon-only and search box avoids focus highlight border', () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  )

  const view = render(
    <WorkbenchHome
      leafId="leaf-1"
      homeOffers={SAMPLE_OFFERS}
      homeCatalogItems={SAMPLE_CATALOG_ITEMS}
      sessions={[]}
      onPickOffer={() => {}}
    />,
  )

  for (const [id, label] of [
    ['home', '主页'],
    ['catalog', '目录'],
  ] as const) {
    const btn = view.getByTestId(`workbench-home-nav-${id}`)
    expect(btn.textContent?.trim()).toBe('')
    expect(btn.getAttribute('aria-label')).toBe(label)
    expect(btn.getAttribute('title')).toBeTruthy()
  }
  expect(view.queryByTestId('workbench-home-nav-search')).toBeNull()
  expect(view.queryByTestId('workbench-home-nav-shortcuts')).toBeNull()

  const css = readFileSync(
    resolve(process.cwd(), 'packages/web-app-shell/src/web/workbench-home.css'),
    'utf8',
  )
  expect(css).toMatch(/\.workbench-home-rail-dock\s*\{[^}]*position:\s*absolute;[^}]*left:\s*12px;[^}]*top:\s*50%;/s)
  expect(css).toMatch(/\.workbench-home-rail\s*\{[^}]*padding:\s*4px;[^}]*border-radius:\s*999px;/s)
  expect(css).toMatch(/\.workbench-home-rail-btn\s*\{[^}]*width:\s*30px;[^}]*height:\s*30px;/s)
  expect(css).toMatch(/\.workbench-home-inner\s*\{[^}]*padding:\s*clamp\(32px,\s*6\.5vh,\s*68px\)\s+32px\s+56px;/s)
  expect(css).not.toMatch(/\.workbench-home-catalog-stage\s*\{[^}]*padding-left:/s)
  expect(css).not.toMatch(/\.workbench-home-rail\s*\{[^}]*position:\s*static;/s)
  expect(css).toMatch(/@container\s*\(max-width:\s*1000px\)\s*\{[\s\S]*?\.workbench-home-rail-dock\s*\{[^}]*display:\s*none;/s)
  expect(css).not.toMatch(/\.workbench-home\.is-catalog-mode\s+\.workbench-home-rail/s)
  expect(css).not.toMatch(/\.workbench-home-rail\s*\{[^}]*bottom:\s*16px;/s)
  expect(css).toMatch(/\.workbench-home-add-search\s*\{[^}]*flex:\s*none;[^}]*height:\s*36px;[^}]*min-height:\s*36px;/s)
  expect(css).toMatch(/\.workbench-home-search\s*\{[^}]*border-radius:\s*var\(--biu-radius-full\);/s)
  expect(css).toMatch(
    /\.workbench-home-search:focus-within,\s*\.workbench-home-search\.is-active\s*\{[^}]*border-color:\s*var\(--biu-color-border-strong\);[^}]*outline:\s*none;/s,
  )
  expect(css).not.toMatch(/\.workbench-home-search(?::hover|:focus-within|\.is-active)\s*\{[^}]*color-mix/s)
})

test('supports inline global search, keyboard navigation, Escape reset, and quick page creation from query', async () => {
  const revealed: Array<Record<string, unknown>> = []
  const onReveal = (event: Event) => {
    revealed.push((event as CustomEvent).detail as Record<string, unknown>)
  }
  window.addEventListener('biu:inspector-reveal', onReveal)

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.includes('/api/db/create') && (init?.method ?? 'GET').toUpperCase() === 'POST') {
      return new Response(
        JSON.stringify({
          kind: 'created',
          path: '/pages',
          items: [{ kind: 'record', path: '/pages/p-created-1', value: { id: 'p-created-1', title: '笔记' } }],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )
    }
    if (url.includes('/api/db/list') && url.includes('path=%2Fpages')) {
      return new Response(
        JSON.stringify({
          items: [{ id: 'p-google', title: 'Google 模式笔记设计', updatedAt: 2000 }],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/channels/search')) {
      return new Response(JSON.stringify({ hits: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const picked: string[] = []
  try {
    const view = render(
      <WorkbenchHome
        leafId="leaf-1"
        homeOffers={SAMPLE_OFFERS}
        homeCatalogItems={SAMPLE_CATALOG_ITEMS}
        sessions={[]}
        onPickOffer={(item) => picked.push(item.id)}
      />,
    )

    const input = view.getByTestId('workbench-home-search-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: '笔记' } })
    expect(view.getByTestId('workbench-home-results')).toBeTruthy()
    expect(view.getByTestId('workbench-home-catalog-hit-database:/pages')).toBeTruthy()

    await waitFor(() => {
      expect(view.getByTestId('workbench-home-results').textContent).toContain('Google 模式笔记设计')
    })

    // ArrowDown -> Enter opens page hit
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(revealed.at(-1)).toEqual({ collection: '/pages', recordId: 'p-google', unique: true })

    // ArrowUp -> Enter opens matching directory item
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(picked).toEqual(['database:/pages'])

    // Clicking outside dismisses floating results; refocusing input reopens them
    fireEvent.pointerDown(view.getByTestId('workbench-home-greeting'))
    expect(view.queryByTestId('workbench-home-results')).toBeNull()
    fireEvent.focus(input)
    expect(view.getByTestId('workbench-home-results')).toBeTruthy()

    // Click quick-create row from query
    fireEvent.click(view.getByTestId('workbench-home-create-from-query'))
    await waitFor(() => {
      expect(revealed.at(-1)).toEqual({ collection: '/pages', recordId: 'p-created-1', unique: true })
    })
    expect(input.value).toBe('')
  } finally {
    window.removeEventListener('biu:inspector-reveal', onReveal)
  }
})

test('clicking + 新建页面 opens the newly created page record rather than falling back to /pages collection view', async () => {
  const revealed: Array<Record<string, unknown>> = []
  const onReveal = (event: Event) => {
    revealed.push((event as CustomEvent).detail as Record<string, unknown>)
  }
  window.addEventListener('biu:inspector-reveal', onReveal)

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.includes('/api/db/create') && (init?.method ?? 'GET').toUpperCase() === 'POST') {
      return new Response(
        JSON.stringify({
          kind: 'created',
          path: '/pages',
          items: [{ kind: 'record', path: '/pages/p-new-page-99', value: { id: 'p-new-page-99', title: '未命名页面' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const picked: string[] = []
  try {
    const view = render(
      <WorkbenchHome
        leafId="leaf-1"
        homeOffers={SAMPLE_OFFERS}
        homeCatalogItems={SAMPLE_CATALOG_ITEMS}
        sessions={[]}
        onPickOffer={(item) => picked.push(item.id)}
      />,
    )

    const newPageBtn = view.getByTestId('workbench-home-new-page')
    expect(newPageBtn.textContent?.trim()).toBe('')
    expect(newPageBtn.getAttribute('aria-label')).toBe('新建页面')
    expect(newPageBtn.getAttribute('title')).toBe('新建页面')

    fireEvent.click(newPageBtn)
    await waitFor(() => {
      expect(revealed.at(-1)).toEqual({ collection: '/pages', recordId: 'p-new-page-99', unique: true })
    })
    expect(picked).toEqual([])
    expect(extractCreatedId({ items: [{ path: '/pages/p-path-only' }] })).toBe('p-path-only')
  } finally {
    window.removeEventListener('biu:inspector-reveal', onReveal)
  }
})

test('recent visited cards render image and html banners when records have banners', async () => {
  const seenUrls: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    seenUrls.push(url)
    if (url.includes('path=%2Fpages')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'p-img',
              title: '带封面图的页面',
              updatedAt: 3000,
              banner: {
                kind: 'image',
                url: '/api/db/file/banner-photo.png',
                positionY: 28,
                fallbackBg: 'rgb(18, 52, 86)',
              },
            },
            {
              id: 'p-plain',
              title: '无封面页面',
              updatedAt: 2500,
            },
          ],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('path=%2Fviews')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'v-html',
              title: '带自定义背景的视图',
              tablePath: '/pages',
              viewId: 'custom-v',
              updatedAt: 2000,
              banner: { kind: 'html', html: '<div style="background:#336699"></div>' },
            },
          ],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('path=%2Fagents')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 's-banner',
              banner: { kind: 'image', url: 'https://example.com/agent-cover.jpg', positionY: 60 },
            },
          ],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const view = render(
    <WorkbenchHome
      leafId="leaf-1"
      homeOffers={SAMPLE_OFFERS}
      homeCatalogItems={SAMPLE_CATALOG_ITEMS}
      sessions={[{ id: 's-banner', title: '带封面代理', updatedAt: 1500 }]}
      onPickOffer={() => {}}
    />,
  )

  await waitFor(() => {
    const pageCard = view.getByTestId('workbench-home-recent-page-p-img')
    const img = pageCard.querySelector('img.workbench-home-recent-cover-img') as HTMLImageElement | null
    expect(img).toBeTruthy()
    expect(img?.getAttribute('src')).toBe('/api/db/file/banner-photo.png')
    expect(img?.style.objectPosition).toBe('50% 28%')

    const plainCard = view.getByTestId('workbench-home-recent-page-p-plain')
    expect(plainCard.querySelector('img.workbench-home-recent-cover-img')).toBeNull()
    expect(plainCard.querySelector('iframe.workbench-home-recent-cover-frame')).toBeNull()

    const viewCard = view.getByTestId('workbench-home-recent-view-v-html')
    const iframe = viewCard.querySelector('iframe.workbench-home-recent-cover-frame')
    expect(iframe).toBeTruthy()

    const sessionCard = view.getByTestId('workbench-home-recent-session-s-banner')
    const sessionImg = sessionCard.querySelector('img.workbench-home-recent-cover-img') as HTMLImageElement | null
    expect(sessionImg?.getAttribute('src')).toBe('https://example.com/agent-cover.jpg')
    expect(sessionImg?.style.objectPosition).toBe('50% 60%')
  })

  expect(seenUrls.some((u) => u.includes('path=%2Fpages') && u.includes('banner'))).toBe(true)
  expect(seenUrls.some((u) => u.includes('path=%2Fviews') && u.includes('banner'))).toBe(true)
  expect(seenUrls.some((u) => u.includes('path=%2Fagents') && u.includes('banner'))).toBe(true)
})

test('renders standalone 我的收藏 section synced with /api/account/starred and live starred events', async () => {
  const revealed: Array<Record<string, unknown>> = []
  const starredPosts: Array<Record<string, unknown>> = []
  const onReveal = (event: Event) => {
    revealed.push((event as CustomEvent).detail as Record<string, unknown>)
  }
  window.addEventListener('biu:inspector-reveal', onReveal)

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.includes('/api/account/starred')) {
      if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
        starredPosts.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(
        JSON.stringify({
          workspaceId: 'ws-1',
          starredRecords: [{ path: '/pages', recordId: 'p-fav-1', label: '滕王阁序', emoji: '📜' }],
          starredViews: [{ path: '/pages', viewId: 'v-fav-1', name: '精华文档' }],
          pinnedAgents: ['agent-fav-1'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('path=%2Fpages') && url.includes('p-fav-1')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'p-fav-1',
              title: '滕王阁序',
              emoji: '📜',
              banner: { kind: 'image', url: '/api/db/file/tengwang.png', positionY: 40 },
            },
          ],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  try {
    const view = render(
      <WorkbenchHome
        leafId="leaf-1"
        homeOffers={SAMPLE_OFFERS}
        homeCatalogItems={SAMPLE_CATALOG_ITEMS}
        sessions={[{ id: 'agent-fav-1', title: '写作助手', updatedAt: 5000 }]}
        onPickOffer={() => {}}
      />,
    )

    expect(view.getByTestId('workbench-home-favorites')).toBeTruthy()
    await waitFor(() => {
      const recCard = view.getByTestId('workbench-home-fav-record-p-fav-1')
      expect(recCard.textContent).toContain('滕王阁序')
      expect(recCard.querySelector('img.workbench-home-recent-cover-img')?.getAttribute('src')).toBe('/api/db/file/tengwang.png')
      expect(view.getByTestId('workbench-home-fav-view-v-fav-1').textContent).toContain('精华文档')
      expect(view.getByTestId('workbench-home-fav-agent-agent-fav-1').textContent).toContain('写作助手')
    })

    // Click starred record opens it directly
    fireEvent.click(view.getByTestId('workbench-home-fav-record-p-fav-1'))
    expect(revealed.at(-1)).toEqual({ collection: '/pages', recordId: 'p-fav-1', unique: true })

    // Click starred view opens it directly
    fireEvent.click(view.getByTestId('workbench-home-fav-view-v-fav-1'))
    expect(revealed.at(-1)).toEqual({ collection: '/pages', viewId: 'v-fav-1', unique: true })

    // Quick unstar removes card and persists to /api/account/starred
    fireEvent.click(view.getByLabelText('取消收藏 滕王阁序'))
    await waitFor(() => {
      expect(view.queryByTestId('workbench-home-fav-record-p-fav-1')).toBeNull()
    })
    expect(starredPosts.at(-1)).toEqual({ starredRecords: [] })

    // External biu:starred-change event immediately updates the section
    emitAppEvent('biu:starred-change', {
      starredRecords: [{ path: '/tags', recordId: 'tag-9', label: '产品规划' }],
      source: 'starred-storage',
    })
    await waitFor(() => {
      expect(view.getByTestId('workbench-home-fav-record-tag-9').textContent).toContain('产品规划')
    })
  } finally {
    window.removeEventListener('biu:inspector-reveal', onReveal)
  }
})

test('left rail + button opens floating popover to add pages and collections to Home favorites', async () => {
  const starredPosts: Array<Record<string, unknown>> = []
  const picked: string[] = []

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.includes('/api/account/starred')) {
      if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
        starredPosts.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(
        JSON.stringify({ workspaceId: 'ws-1', starredRecords: [], starredViews: [], pinnedAgents: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('path=%2Fpages')) {
      return new Response(
        JSON.stringify({
          items: [{ id: 'p-add-1', title: '季度目标文档', emoji: '🎯', updatedAt: 4000 }],
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const view = render(
    <WorkbenchHome
      leafId="leaf-1"
      homeOffers={SAMPLE_OFFERS}
      homeCatalogItems={SAMPLE_CATALOG_ITEMS}
      sessions={[]}
      onPickOffer={(item) => picked.push(item.id)}
    />,
  )

  await waitFor(() => {
    expect(view.getByTestId('workbench-home-recent-page-p-add-1')).toBeTruthy()
  })

  const rail = view.getByTestId('workbench-home-rail')
  const addBtn = view.getByTestId('workbench-home-rail-add')
  expect(rail.contains(addBtn)).toBe(true)
  fireEvent.click(addBtn)

  const popover = await waitFor(() => view.getByTestId('workbench-home-add-popover'))
  expect(popover).toBeTruthy()

  // Add a page from the floating popover -> appears in 我的收藏 and posts starredRecords
  fireEvent.click(view.getByTestId('workbench-home-add-item-p-add-1'))
  await waitFor(() => {
    expect(view.getByTestId('workbench-home-fav-record-p-add-1').textContent).toContain('季度目标文档')
  })
  expect(
    starredPosts.some(
      (body) =>
        Array.isArray(body.starredRecords) &&
        body.starredRecords.some((r: { recordId?: string }) => r.recordId === 'p-add-1'),
    ),
  ).toBe(true)

  // Switch to 目录 tab and add a collection -> appears right above + inside the left rail (not duplicated in 我的收藏)
  fireEvent.click(view.getByTestId('workbench-home-add-tab-catalog'))
  fireEvent.click(view.getByTestId('workbench-home-add-item-plugins'))
  await waitFor(() => {
    expect(view.getByTestId('workbench-home-rail-dir-plugins')).toBeTruthy()
  })
  const dirBtn = view.getByTestId('workbench-home-rail-dir-plugins')
  expect(rail.contains(dirBtn)).toBe(true)
  // Pinned directory sits before + inside the left rail
  expect(Boolean(dirBtn.compareDocumentPosition(addBtn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
  expect(view.queryByTestId('workbench-home-fav-view-__collection__')).toBeNull()
  fireEvent.click(dirBtn)
  expect(picked).toEqual(['database:/plugins'])
})
