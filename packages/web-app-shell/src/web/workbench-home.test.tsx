import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { registerHomeWidget, unregisterHomeWidget } from './home-widgets.ts'
import { setNoticesUnreadCount } from './notice-open.ts'
import { clearRecentVisits, recordRecentVisit, resetRecentVisitsCache } from './recent-visits.ts'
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
  resetRecentVisitsCache()
  HTMLElement.prototype.scrollIntoView = () => {}
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  resetRecentVisitsCache()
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
    expect(view.queryByTestId('workbench-home-rail')).toBeNull()
    expect(view.getByTestId('workbench-home-search-input')).toBeTruthy()
    expect(view.getByTestId('workbench-home-grid')).toBeTruthy()

    // 最近改动只收页面：视图与代理会话不再进这一栏
    await waitFor(() => {
      expect(view.getByTestId('workbench-home-recent-page-p-home-1')).toBeTruthy()
      expect(view.queryByTestId('workbench-home-recent-view-v-1')).toBeNull()
      expect(view.queryByTestId('workbench-home-recent-session-s-1')).toBeNull()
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

test('表格目录 navigates to dedicated directory page and Home does not render floating left nav rail', async () => {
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

  // Floating left nav rail is removed from Home
  expect(view.getByTestId('workbench-home-recent')).toBeTruthy()
  expect(view.queryByTestId('workbench-home-rail-dock')).toBeNull()
  expect(view.queryByTestId('workbench-home-rail')).toBeNull()

  // Clicking 表格目录 navigates out to dedicated directory page
  fireEvent.click(view.getByTestId('workbench-home-view-table'))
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

test('Home omits floating left rail and search box avoids focus highlight border', () => {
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

  expect(view.queryByTestId('workbench-home-rail')).toBeNull()
  expect(view.queryByTestId('workbench-home-rail-dock')).toBeNull()
  expect(view.queryByTestId('workbench-home-nav-home')).toBeNull()
  expect(view.queryByTestId('workbench-home-nav-catalog')).toBeNull()

  const css = readFileSync(
    resolve(process.cwd(), 'packages/web-app-shell/src/web/workbench-home.css'),
    'utf8',
  )
  expect(css).toMatch(/\.workbench-home-inner\s*\{[^}]*padding:\s*clamp\(32px,\s*6\.5vh,\s*68px\)\s+32px\s+56px;/s)
  expect(css).not.toMatch(/\.workbench-home-catalog-stage\s*\{[^}]*padding-left:/s)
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

    // 视图与代理会话不再作为最近改动卡片渲染
    expect(view.queryByTestId('workbench-home-recent-view-v-html')).toBeNull()
    expect(view.queryByTestId('workbench-home-recent-session-s-banner')).toBeNull()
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

  // Home no longer renders the floating left rail
  expect(view.queryByTestId('workbench-home-rail')).toBeNull()
  expect(view.queryByTestId('workbench-home-rail-add')).toBeNull()

  // Recent section is titled 最近更新 and lets users star/unstar cards directly
  expect(view.getByTestId('workbench-home-recent').textContent).toContain('最近更新')
  const starBtn = view.getByTestId('workbench-home-recent-star-page-p-add-1')
  expect(starBtn.getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(starBtn)
  expect(starBtn.getAttribute('aria-pressed')).toBe('true')
  expect(starBtn.className).toContain('is-starred')
  await waitFor(() => {
    expect(view.getByTestId('workbench-home-fav-record-p-add-1')).toBeTruthy()
  })
  expect(starredPosts.at(-1)).toEqual({
    starredRecords: [{ path: '/pages', recordId: 'p-add-1', label: '季度目标文档', emoji: '🎯' }],
  })

  // Clicking star again unstarring removes it from My Favorites
  fireEvent.click(starBtn)
  expect(starBtn.getAttribute('aria-pressed')).toBe('false')
  await waitFor(() => {
    expect(view.queryByTestId('workbench-home-fav-record-p-add-1')).toBeNull()
  })
})

test('typing in search and switching Activity widget tabs do not re-render unrelated Home widgets (INP isolation)', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  )

  let widgetRenders = 0
  const dispose = registerHomeWidget({
    id: 'plugin:inp-probe',
    title: 'INP 探针',
    category: 'plugin',
    defaultSpan: 1,
    defaultVisible: true,
    order: 58,
    render: () => {
      widgetRenders += 1
      return <div data-testid="inp-probe-widget">renders={widgetRenders}</div>
    },
  })

  try {
    const view = render(
      <WorkbenchHome
        leafId="leaf-1"
        homeOffers={SAMPLE_OFFERS}
        homeCatalogItems={SAMPLE_CATALOG_ITEMS}
        sessions={[]}
        onPickOffer={() => {}}
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId('inp-probe-widget')).toBeTruthy()
    })
    const rendersBefore = widgetRenders

    // Typing in search bar, changing scope, arrow navigation, and clearing search
    const input = view.getByTestId('workbench-home-search-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: '页' } })
    fireEvent.change(input, { target: { value: '页面' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Escape' })

    // Switching tabs inside Activity widget (Notices <-> Views)
    const activityWidget = view.getByTestId('workbench-home-activity-widget')
    const activityTabs = activityWidget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    expect(activityTabs.length).toBe(2)
    fireEvent.click(activityTabs[1]!)
    fireEvent.click(activityTabs[0]!)

    expect(widgetRenders).toBe(rendersBefore)
  } finally {
    dispose()
    unregisterHomeWidget('plugin:inp-probe')
  }
})

test('focusing Home global search shows locally cached recently visited pages and opens or clears them', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  )

  const revealed: Array<Record<string, unknown>> = []
  const onReveal = (event: Event) => {
    revealed.push((event as CustomEvent).detail as Record<string, unknown>)
  }
  window.addEventListener('biu:inspector-reveal', onReveal)

  try {
    // Simulate visiting two pages via biu:inspector-caption -> cached in localStorage
    emitAppEvent('biu:inspector-caption', {
      id: 'database:/pages',
      label: '架构方案设计',
      kind: 'record',
      emoji: '📐',
      active: true,
      collection: '/pages',
      recordId: 'p-arch-1',
      collectionLabel: '页面',
      path: '/pages/record/p-arch-1',
    })
    emitAppEvent('biu:inspector-caption', {
      id: 'database:/tags',
      label: '新媒体运营',
      kind: 'record',
      emoji: '📣',
      active: true,
      collection: '/tags',
      recordId: 'tag-19',
      collectionLabel: '标签',
      path: '/tags/record/tag-19',
    })

    const storedRaw = window.localStorage.getItem('biu:recent-visits:default')
    expect(storedRaw).toBeTruthy()
    expect(storedRaw).toContain('架构方案设计')
    expect(storedRaw).toContain('新媒体运营')

    const view = render(
      <WorkbenchHome
        leafId="leaf-1"
        homeOffers={SAMPLE_OFFERS}
        homeCatalogItems={SAMPLE_CATALOG_ITEMS}
        sessions={[]}
        onPickOffer={() => {}}
      />,
    )

    const input = view.getByTestId('workbench-home-search-input') as HTMLInputElement
    expect(view.queryByTestId('workbench-home-results')).toBeNull()

    // Focusing input pops up 最近访问 dropdown with most recent visit first
    fireEvent.focus(input)
    const recentBox = view.getByTestId('workbench-home-recent-visits')
    expect(recentBox.textContent).toContain('最近访问')
    expect(recentBox.textContent).toContain('新媒体运营')
    expect(recentBox.textContent).toContain('架构方案设计')

    // ArrowDown -> Enter opens second item (架构方案设计)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(revealed.at(-1)).toEqual({ collection: '/pages', recordId: 'p-arch-1', unique: true })
    expect(view.queryByTestId('workbench-home-results')).toBeNull()

    // Refocusing shows updated order and Clear wipes localStorage
    fireEvent.focus(input)
    fireEvent.click(view.getByTestId('workbench-home-recent-visits-clear'))
    expect(window.localStorage.getItem('biu:recent-visits:default')).toBeNull()
    expect(view.getByTestId('workbench-home-recent-visits').textContent).toContain('暂无最近访问的页面')

    // Escape dismisses the empty-query dropdown
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(view.queryByTestId('workbench-home-results')).toBeNull()
  } finally {
    clearRecentVisits()
    window.removeEventListener('biu:inspector-reveal', onReveal)
  }
})

test('最近更新 includes non-excluded collections from /data while filtering out agent, member, and channel', async () => {
  const revealed: Array<Record<string, unknown>> = []
  const starredPosts: Array<Record<string, unknown>> = []
  const seenUrls: string[] = []
  const onReveal = (event: Event) => {
    revealed.push((event as CustomEvent).detail as Record<string, unknown>)
  }
  window.addEventListener('biu:inspector-reveal', onReveal)

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    seenUrls.push(url)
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
    if (url.includes('path=%2Fdata')) {
      const now = Date.now()
      return new Response(
        JSON.stringify({
          items: [
            {
              id: '/agents::ag-1',
              sourceId: 'ag-1',
              title: '值班代理',
              table: '代理',
              tablePath: '/agents',
              updatedAt: now - 10_000,
            },
            {
              id: '/workspace-members::mem-1',
              sourceId: 'mem-1',
              title: '张三',
              table: '成员',
              tablePath: '/workspace-members',
              updatedAt: now - 15_000,
            },
            {
              id: '/channels::ch-1',
              sourceId: 'ch-1',
              title: '飞书通知频道',
              table: '频道',
              tablePath: '/channels',
              updatedAt: now - 20_000,
            },
            {
              id: '/tasks::t-1',
              sourceId: 't-1',
              title: '首页重构',
              table: '任务',
              tablePath: '/tasks',
              emoji: '📋',
              updatedAt: now - 30_000,
            },
            {
              id: '/tags::tag-19',
              sourceId: 'tag-19',
              title: '新媒体运营',
              table: '标签',
              tablePath: '/tags',
              emoji: '📣',
              updatedAt: now - 40_000,
            },
            {
              id: '/plugins::plg-1',
              sourceId: 'plg-1',
              title: '定时任务插件',
              table: '插件',
              tablePath: '/plugins',
              updatedAt: now - 50_000,
            },
            {
              id: '/pages::p-10',
              sourceId: 'p-10',
              title: '周报汇总',
              table: '页面',
              tablePath: '/pages',
              emoji: '📝',
              updatedAt: now - 60_000,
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
        sessions={[]}
        onPickOffer={() => {}}
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId('workbench-home-recent-record-t-1')).toBeTruthy()
      expect(view.getByTestId('workbench-home-recent-record-tag-19')).toBeTruthy()
      expect(view.getByTestId('workbench-home-recent-record-plg-1')).toBeTruthy()
      expect(view.getByTestId('workbench-home-recent-page-p-10')).toBeTruthy()
    })

    // Excluded collections (agent / member / channel) must never render in 最近更新
    expect(view.queryByTestId('workbench-home-recent-record-ag-1')).toBeNull()
    expect(view.queryByTestId('workbench-home-recent-record-mem-1')).toBeNull()
    expect(view.queryByTestId('workbench-home-recent-record-ch-1')).toBeNull()

    // Request to /data must pass $excludeTables filter for backend pushdown
    const dataUrl = seenUrls.find((u) => u.includes('path=%2Fdata')) ?? ''
    expect(decodeURIComponent(dataUrl)).toContain('"$excludeTables"')
    expect(decodeURIComponent(dataUrl)).toContain('"/agents"')
    expect(decodeURIComponent(dataUrl)).toContain('"/workspace-members"')
    expect(decodeURIComponent(dataUrl)).toContain('"/channels"')

    // Collection labels appear in card metadata
    expect(view.getByTestId('workbench-home-recent-record-t-1').textContent).toContain('任务')
    expect(view.getByTestId('workbench-home-recent-record-tag-19').textContent).toContain('标签')
    expect(view.getByTestId('workbench-home-recent-record-plg-1').textContent).toContain('插件')
    expect(view.getByTestId('workbench-home-recent-page-p-10').textContent).toContain('页面')

    // Clicking a non-page record opens its source collection & recordId
    fireEvent.click(view.getByTestId('workbench-home-recent-record-tag-19'))
    expect(revealed.at(-1)).toEqual({ collection: '/tags', recordId: 'tag-19', unique: true })

    fireEvent.click(view.getByTestId('workbench-home-recent-record-t-1'))
    expect(revealed.at(-1)).toEqual({ collection: '/tasks', recordId: 't-1', unique: true })

    // Starring a non-page record persists { path: '/tasks', recordId: 't-1', ... }
    fireEvent.click(view.getByTestId('workbench-home-recent-star-record-t-1'))
    await waitFor(() => {
      expect(starredPosts.length).toBe(1)
    })
    expect(starredPosts[0]).toEqual({
      starredRecords: [{ path: '/tasks', recordId: 't-1', label: '首页重构', emoji: '📋' }],
    })
  } finally {
    window.removeEventListener('biu:inspector-reveal', onReveal)
  }
})

test('renders 最近访问 widget above 最近更新 ordered by visitedAt with banner hydration, open, star, hide, and clear', async () => {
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
        JSON.stringify({ workspaceId: 'ws-1', starredRecords: [], starredViews: [], pinnedAgents: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('path=%2Fpages') && url.includes('p-visit-old')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'p-visit-old',
              title: '产品路线图',
              emoji: '🗺️',
              banner: { kind: 'image', url: '/api/db/file/roadmap.png', positionY: 35 },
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
    // 1. Empty state renders friendly hint and sits directly above 最近更新
    const view = render(
      <WorkbenchHome
        leafId="leaf-1"
        homeOffers={SAMPLE_OFFERS}
        homeCatalogItems={SAMPLE_CATALOG_ITEMS}
        sessions={[]}
        onPickOffer={() => {}}
      />,
    )
    const canvas = view.getByTestId('workbench-home-canvas')
    const slots = [...canvas.querySelectorAll('[data-widget-id]')].map((el) => el.getAttribute('data-widget-id'))
    expect(slots[0]).toBe('recent-visits')
    expect(slots[1]).toBe('recently-visited')
    expect(view.getByTestId('workbench-home-recent-visits-empty').textContent).toContain('暂无最近访问的页面')
    expect(view.queryByTestId('workbench-home-recent-visits-widget-clear')).toBeNull()

    // 2. Populating recent visits orders strictly by visitedAt desc
    recordRecentVisit({
      collection: '/pages',
      recordId: 'p-visit-old',
      title: '产品路线图',
      emoji: '🗺️',
      collectionLabel: '页面',
      visitedAt: 1000,
    })
    recordRecentVisit({
      collection: '/tags',
      recordId: 'tag-visit-new',
      title: '用户增长',
      emoji: '📈',
      collectionLabel: '标签',
      visitedAt: 5000,
    })

    await waitFor(() => {
      const widget = view.getByTestId('workbench-home-recent-visits-widget')
      const cards = [...widget.querySelectorAll('[data-testid^="workbench-home-visited-"]')].filter(
        (el) => !el.getAttribute('data-testid')?.includes('-star-'),
      )
      expect(cards.map((el) => el.getAttribute('data-testid'))).toEqual([
        'workbench-home-visited-record-tag-visit-new',
        'workbench-home-visited-page-p-visit-old',
      ])
      const pageCard = view.getByTestId('workbench-home-visited-page-p-visit-old')
      expect(pageCard.querySelector('img.workbench-home-recent-cover-img')?.getAttribute('src')).toBe(
        '/api/db/file/roadmap.png',
      )
    })

    // 3. Clicking the older card opens it and moves it to the front
    fireEvent.click(view.getByTestId('workbench-home-visited-page-p-visit-old'))
    expect(revealed.at(-1)).toEqual({ collection: '/pages', recordId: 'p-visit-old', unique: true })
    await waitFor(() => {
      const widget = view.getByTestId('workbench-home-recent-visits-widget')
      const cards = [...widget.querySelectorAll('[data-testid^="workbench-home-visited-"]')].filter(
        (el) => !el.getAttribute('data-testid')?.includes('-star-'),
      )
      expect(cards[0]?.getAttribute('data-testid')).toBe('workbench-home-visited-page-p-visit-old')
    })

    // 4. Starring persists to /api/account/starred
    fireEvent.click(view.getByTestId('workbench-home-visited-star-record-tag-visit-new'))
    await waitFor(() => {
      expect(starredPosts.at(-1)).toEqual({
        starredRecords: [{ path: '/tags', recordId: 'tag-visit-new', label: '用户增长', emoji: '📈' }],
      })
    })

    // 5. Widget can be hidden and re-added via Widget Library
    fireEvent.click(view.getByTestId('workbench-home-widgets-toggle'))
    fireEvent.click(view.getByTestId('workbench-home-widget-hide-recent-visits'))
    expect(view.queryByTestId('workbench-home-recent-visits-widget')).toBeNull()
    fireEvent.click(view.getByTestId('workbench-home-library-toggle-recent-visits'))
    expect(view.getByTestId('workbench-home-recent-visits-widget')).toBeTruthy()

    // 6. Clear button wipes visits and restores empty state
    fireEvent.click(view.getByTestId('workbench-home-recent-visits-widget-clear'))
    await waitFor(() => {
      expect(view.getByTestId('workbench-home-recent-visits-empty')).toBeTruthy()
    })
    expect(window.localStorage.getItem('biu:recent-visits:default')).toBeNull()
  } finally {
    clearRecentVisits()
    window.removeEventListener('biu:inspector-reveal', onReveal)
  }
})

test('home notices widget badge displays authoritative unread total (38) while keeping 5 preview rows and syncing live with sidebar', async () => {
  setNoticesUnreadCount(null)
  let totalUnread = 38
  const previewRows = Array.from({ length: 5 }, (_, idx) => ({
    id: `n-${idx + 1}`,
    title: `通知 ${idx + 1}`,
    read: false,
    updatedAt: Date.now() - idx * 60_000,
  }))

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    const decoded = decodeURIComponent(url)
    if (url.includes('path=%2Fnotices') && decoded.includes('"read":false')) {
      return new Response(
        JSON.stringify({
          items: [previewRows[0]],
          total: totalUnread,
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('path=%2Fnotices')) {
      return new Response(
        JSON.stringify({
          items: previewRows,
          total: 52,
          schema: { actions: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ items: [], total: 0, schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  try {
    const view = render(
      <WorkbenchHome
        leafId="leaf-unread"
        homeOffers={SAMPLE_OFFERS}
        homeCatalogItems={SAMPLE_CATALOG_ITEMS}
        sessions={[]}
        onPickOffer={() => {}}
      />,
    )

    await waitFor(() => {
      const widget = view.getByTestId('workbench-home-activity-widget')
      expect(widget.querySelectorAll('.workbench-home-widget-row').length).toBe(5)
      expect(view.getByTestId('workbench-home-unread-badge').textContent).toBe('38')
    })

    // Sidebar optimistic mark-read sync updates the home badge immediately
    setNoticesUnreadCount(37)
    await waitFor(() => {
      expect(view.getByTestId('workbench-home-unread-badge').textContent).toBe('37')
    })

    // Clearing sidebar override and emitting biu:notices-change refreshes authoritative total from host
    totalUnread = 41
    setNoticesUnreadCount(null)
    emitAppEvent('biu:notices-change')
    await waitFor(() => {
      expect(view.getByTestId('workbench-home-unread-badge').textContent).toBe('41')
    })
  } finally {
    setNoticesUnreadCount(null)
  }

  const homeCss = readFileSync(resolve(process.cwd(), 'packages/web-app-shell/src/web/workbench-home.css'), 'utf8')
  expect(homeCss).toMatch(/\.workbench-home-unread-dot\s*\{[^}]*background:\s*var\(--biu-color-emphasis\);/)
  expect(homeCss).toMatch(/\.workbench-home-unread-dot\s*\{[^}]*color:\s*var\(--biu-color-on-emphasis\);/)
  expect(homeCss).not.toMatch(/\.workbench-home-unread-dot\s*\{[^}]*(?:--biu-color-ink-red|--biu-color-danger)/)
})
