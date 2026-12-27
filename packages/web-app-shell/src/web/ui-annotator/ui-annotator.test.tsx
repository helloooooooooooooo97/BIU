// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { ShellSidePlaces } from '../shell-notices.tsx'
import {
  buildStableSelector,
  captureUiElementAnchor,
  locateUiAnchorElement,
  sampleElementStyles,
} from './dom-sampler.ts'
import {
  GlobalUiAnnotatorOverlay,
  isAnnotatorToggleShortcut,
} from './ui-annotator-overlay.tsx'
import { captureElementScreenshot } from './screenshot.ts'
import { emitAppEvent } from '@biu/web-client/app-events'
import { invalidateApiInflight } from '@biu/web-client/api-client'
import { resetUiAnnotatorStoreForTests, setUiAnnotatorActive, setUiAnnotatorPinsVisible } from './store.ts'

describe('Global UI annotator DOM sampling utilities', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('builds stable selectors prioritizing data-testid, id, and semantic classes', () => {
    const root = document.createElement('div')
    root.innerHTML = `
      <section class="panel-card flex gap-2">
        <button data-testid="primary-cta">保存</button>
        <div id="custom-header">标题</div>
        <span class="badge-pill text-sm">标签</span>
      </section>
    `
    document.body.appendChild(root)

    const cta = root.querySelector('[data-testid="primary-cta"]') as HTMLElement
    const header = root.querySelector('#custom-header') as HTMLElement
    const badge = root.querySelector('.badge-pill') as HTMLElement

    assert.equal(buildStableSelector(cta), '[data-testid="primary-cta"]')
    assert.equal(buildStableSelector(header), '#custom-header')
    assert.match(buildStableSelector(badge), /span\.badge-pill/)
  })

  it('samples key computed visual styles and captures a structured ui-element anchor', () => {
    const btn = document.createElement('button')
    btn.setAttribute('data-testid', 'sample-target')
    btn.textContent = '发布版本'
    btn.style.fontSize = '14px'
    btn.style.fontWeight = '600'
    btn.style.lineHeight = '20px'
    btn.style.color = 'rgb(17, 24, 39)'
    btn.style.backgroundColor = 'rgb(243, 244, 246)'
    btn.style.padding = '6px 12px'
    btn.style.margin = '4px'
    btn.style.gap = '8px'
    btn.style.borderRadius = '8px'
    btn.style.display = 'inline-flex'
    btn.style.width = '120px'
    btn.style.height = '32px'
    btn.getBoundingClientRect = () =>
      ({ left: 40, top: 80, right: 160, bottom: 112, width: 120, height: 32, x: 40, y: 80, toJSON: () => ({}) }) as DOMRect
    document.body.appendChild(btn)

    const styles = sampleElementStyles(btn)
    assert.equal(styles.fontSize, '14px')
    assert.equal(styles.fontWeight, '600')
    assert.equal(styles.lineHeight, '20px')
    assert.equal(styles.color, 'rgb(17, 24, 39)')
    assert.equal(styles.backgroundColor, 'rgb(243, 244, 246)')
    assert.equal(styles.padding, '6px 12px')
    assert.equal(styles.margin, '4px')
    assert.equal(styles.gap, '8px')
    assert.equal(styles.borderRadius, '8px')
    assert.equal(styles.display, 'inline-flex')
    assert.equal(styles.width, '120px')
    assert.equal(styles.height, '32px')

    const anchor = captureUiElementAnchor(btn, '/agents/s-1?view=full', 100, 96)
    assert.equal(anchor.kind, 'ui-element')
    assert.equal(anchor.route, '/agents/s-1?view=full')
    assert.equal(anchor.selector, '[data-testid="sample-target"]')
    assert.equal(anchor.testId, 'sample-target')
    assert.equal(anchor.tagName, 'button')
    assert.equal(anchor.textPreview, '发布版本')
    assert.equal(anchor.rect.x, 40)
    assert.equal(anchor.rect.y, 80)
    assert.equal(anchor.rect.width, 120)
    assert.equal(anchor.rect.height, 32)
    assert.equal(anchor.offsetRatioX, 0.5)
    assert.equal(anchor.offsetRatioY, 0.5)
    assert.equal(locateUiAnchorElement(anchor), btn)
  })
})

describe('Global UI annotator sidebar entry, zero-interference mode, and /comments persistence', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    invalidateApiInflight()
    resetUiAnnotatorStoreForTests()
  })

  afterEach(() => {
    cleanup()
    invalidateApiInflight()
    resetUiAnnotatorStoreForTests()
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('omits 批注 entry and quick toggles from ShellSidePlaces so 主页 sits directly above 设置', () => {
    const view = render(
      <MemoryRouter initialEntries={['/agents/s-1']}>
        <ShellSidePlaces onSettings={() => {}} onSearch={() => {}} inspectorOpen />
      </MemoryRouter>,
    )

    const places = view.getByTestId('shell-side-places')
    const navButtons = Array.from(places.querySelectorAll('button.app-side-actions-item'))
    const exploreBtn = view.getByTestId('chrome-explore')
    const settingsBtn = view.getByTestId('chrome-settings')

    assert.equal(view.queryByTestId('chrome-comments-row'), null)
    assert.equal(view.queryByTestId('chrome-comments'), null)
    assert.equal(view.queryByTestId('chrome-annotator-pins-toggle'), null)
    assert.equal(view.queryByTestId('chrome-annotator-toggle'), null)
    assert.equal(navButtons.indexOf(exploreBtn) + 1, navButtons.indexOf(settingsBtn))
  })

  it('matches ⌘M toggle shortcut, rejects other modifiers/old shortcut, and guards Ctrl+M on macOS and inside inputs/terminals', () => {
    const origPlatform = Object.getOwnPropertyDescriptor(window.navigator, 'platform')
    const setPlatform = (value: string) => {
      Object.defineProperty(window.navigator, 'platform', { value, configurable: true })
    }

    try {
      setPlatform('MacIntel')
      assert.equal(
        isAnnotatorToggleShortcut(new KeyboardEvent('keydown', { metaKey: true, code: 'KeyM', key: 'm' })),
        true,
      )
      assert.equal(
        isAnnotatorToggleShortcut(new KeyboardEvent('keydown', { metaKey: true, key: 'M' })),
        true,
      )
      assert.equal(
        isAnnotatorToggleShortcut(new KeyboardEvent('keydown', { metaKey: true, shiftKey: true, code: 'KeyM', key: 'M' })),
        false,
      )
      assert.equal(
        isAnnotatorToggleShortcut(new KeyboardEvent('keydown', { metaKey: true, altKey: true, code: 'KeyM', key: 'm' })),
        false,
      )
      assert.equal(
        isAnnotatorToggleShortcut(new KeyboardEvent('keydown', { metaKey: true, ctrlKey: true, code: 'KeyM', key: 'm' })),
        false,
      )
      assert.equal(
        isAnnotatorToggleShortcut(new KeyboardEvent('keydown', { metaKey: true, shiftKey: true, code: 'Period', key: '>' })),
        false,
      )
      assert.equal(
        isAnnotatorToggleShortcut(new KeyboardEvent('keydown', { ctrlKey: true, code: 'KeyM', key: 'm' })),
        false,
      )

      setPlatform('Linux x86_64')
      assert.equal(
        isAnnotatorToggleShortcut(new KeyboardEvent('keydown', { ctrlKey: true, code: 'KeyM', key: 'm' })),
        true,
      )
      const xterm = document.createElement('div')
      xterm.className = 'xterm'
      const termInput = document.createElement('textarea')
      xterm.appendChild(termInput)
      document.body.appendChild(xterm)
      const termEvent = new KeyboardEvent('keydown', { ctrlKey: true, code: 'KeyM', key: 'm', bubbles: true })
      Object.defineProperty(termEvent, 'target', { value: termInput })
      assert.equal(isAnnotatorToggleShortcut(termEvent), false)

      const input = document.createElement('input')
      document.body.appendChild(input)
      input.focus()
      assert.equal(
        isAnnotatorToggleShortcut(new KeyboardEvent('keydown', { ctrlKey: true, code: 'KeyM', key: 'm' })),
        false,
      )
      input.remove()
      xterm.remove()
    } finally {
      if (origPlatform) Object.defineProperty(window.navigator, 'platform', origPlatform)
    }
  })

  it('hides all pins and overlays when annotator mode is OFF, shows open pins when ON, and creates /comments records', async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = []
    const storedComments: Array<Record<string, unknown>> = [
      {
        id: 'cmt-open-1',
        title: '按钮圆角不统一',
        body: '圆角需要改为 8px',
        targetPath: '/agents/s-1',
        threadId: 'cmt-open-1',
        parentId: '',
        status: 'open',
        author: 'Alice',
        anchor: JSON.stringify({
          kind: 'ui-element',
          route: '/agents/s-1',
          selector: '[data-testid="target-widget"]',
          testId: 'target-widget',
          tagName: 'button',
          rect: { x: 20, y: 20, width: 120, height: 36, viewportW: 1280, viewportH: 800 },
          computedStyles: { borderRadius: '4px', fontSize: '14px' },
          offsetRatioX: 0.5,
          offsetRatioY: 0.5,
        }),
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        id: 'cmt-resolved-2',
        title: '已修复的问题',
        body: '已处理',
        targetPath: '/agents/s-1',
        threadId: 'cmt-resolved-2',
        parentId: '',
        status: 'resolved',
        author: 'Bob',
        anchor: JSON.stringify({
          kind: 'ui-element',
          route: '/agents/s-1',
          selector: '[data-testid="target-widget"]',
          testId: 'target-widget',
          tagName: 'button',
          rect: { x: 20, y: 20, width: 120, height: 36, viewportW: 1280, viewportH: 800 },
          computedStyles: { borderRadius: '8px' },
        }),
        createdAt: 900,
        updatedAt: 950,
      },
    ]

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined
      requests.push({ url, method, body: bodyStr })

      if (url.includes('/api/db/list')) {
        return new Response(JSON.stringify({ items: storedComments }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/db/file/hash/')) {
        return new Response(
          JSON.stringify({ ok: true, name: 'hash-shot-123.png', href: '/api/db/file/hash-shot-123.png' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/db/create')) {
        const parsed = JSON.parse(bodyStr ?? '{}') as { path: string; records: Array<Record<string, unknown>> }
        const rec = parsed.records[0]!
        const created = {
          id: 'cmt-new-3',
          title: rec.title || rec.body,
          body: rec.body,
          targetPath: rec.targetPath,
          threadId: rec.threadId || 'cmt-new-3',
          parentId: rec.parentId || '',
          status: rec.status || 'open',
          anchor: rec.anchor,
          author: 'Tester',
          createdAt: 2000,
          updatedAt: 2000,
        }
        storedComments.push(created)
        return new Response(
          JSON.stringify({ items: [{ kind: 'record', path: `/comments/${created.id}`, value: created }] }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      if (url.includes('/api/db/update')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const view = render(
      <MemoryRouter initialEntries={['/agents/s-1?tab=chat']}>
        <button data-testid="target-widget" type="button">
          测试按钮
        </button>
        <GlobalUiAnnotatorOverlay />
      </MemoryRouter>,
    )

    const targetWidget = view.getByTestId('target-widget')
    targetWidget.getBoundingClientRect = () =>
      ({ left: 20, top: 20, right: 140, bottom: 56, width: 120, height: 36, x: 20, y: 20, toJSON: () => ({}) }) as DOMRect

    // 1. Inactive mode: ZERO pins, ZERO status bar, ZERO overlays
    assert.equal(view.queryByTestId('ui-annotator-status-bar'), null)
    assert.equal(view.queryByTestId('ui-annotator-pin-cmt-open-1'), null)
    assert.equal(view.queryByTestId('ui-annotator-pin-cmt-resolved-2'), null)

    // 2. Enable via ⌘M shortcut
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { metaKey: true, code: 'KeyM', key: 'm', cancelable: true }))
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 10))
    })

    // Status bar & open pin appear; resolved comment stays hidden
    assert.ok(view.getByTestId('ui-annotator-status-bar'))
    assert.ok(view.getByTestId('ui-annotator-pin-cmt-open-1'))
    assert.equal(view.queryByTestId('ui-annotator-pin-cmt-resolved-2'), null)

    // 3. Click element to sample & submit a new UI comment into /comments
    await act(async () => {
      fireEvent.click(targetWidget, { clientX: 60, clientY: 38 })
      await Promise.resolve()
    })
    assert.ok(view.getByTestId('ui-annotator-draft-popover'))

    fireEvent.change(view.getByTestId('ui-annotator-draft-title'), { target: { value: '按钮对比度不足' } })
    fireEvent.change(view.getByTestId('ui-annotator-draft-body'), { target: { value: '深色模式下文字对比度偏低' } })

    // Paste an image into the draft popover
    const pastedFile = new File(['png-bytes'], 'paste.png', { type: 'image/png' })
    fireEvent.paste(view.getByTestId('ui-annotator-draft-popover'), {
      clipboardData: {
        files: [pastedFile],
        items: [],
        getData: () => '',
      },
    })

    await act(async () => {
      fireEvent.click(view.getByTestId('ui-annotator-draft-submit'))
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 10))
    })

    const uploadReq = requests.find((r) => r.url.includes('/api/db/file/hash/'))
    assert.ok(uploadReq, 'expected pasted screenshot to be uploaded via /api/db/file/hash/')
    assert.equal(uploadReq.method, 'PUT')

    const createReq = requests.find((r) => r.url.includes('/api/db/create'))
    assert.ok(createReq, 'expected comment to be created via /api/db/create')
    const createPayload = JSON.parse(createReq.body ?? '{}') as {
      path: string
      records: Array<{ title?: string; body: string; targetPath: string; status: string; anchor: string }>
    }
    assert.equal(createPayload.path, '/comments')
    assert.equal(createPayload.records[0]?.title, '按钮对比度不足')
    assert.equal(createPayload.records[0]?.body, '深色模式下文字对比度偏低')
    assert.equal(createPayload.records[0]?.targetPath, '/agents/s-1')
    assert.equal(createPayload.records[0]?.status, 'open')
    const createdAnchor = JSON.parse(createPayload.records[0]!.anchor) as Record<string, unknown>
    assert.equal(createdAnchor.kind, 'ui-element')
    assert.equal(createdAnchor.route, '/agents/s-1?tab=chat')
    assert.equal(createdAnchor.selector, '[data-testid="target-widget"]')
    assert.equal(createdAnchor.screenshotUrl, '/api/db/file/hash-shot-123.png')

    // Draft popover closes cleanly without error and the new pin opens with clickable zoomable screenshot
    assert.equal(view.queryByTestId('ui-annotator-draft-popover'), null)
    const pinPopover = view.getByTestId('ui-annotator-pin-popover')
    assert.ok(pinPopover)
    const shotBtn = view.getByTestId('ui-annotator-pin-shots').querySelector('button')
    assert.ok(shotBtn, 'expected pin screenshot to be clickable for zoom')
    fireEvent.click(shotBtn)
    assert.ok(document.body.querySelector('[data-testid="ui-annotator-lightbox"][role="dialog"]'))
    // Esc closes only the lightbox without closing the pin popover or exiting annotator mode
    fireEvent.keyDown(window, { key: 'Escape' })
    assert.equal(document.body.querySelector('[data-testid="ui-annotator-lightbox"][role="dialog"]'), null)
    assert.ok(view.getByTestId('ui-annotator-pin-popover'))
    assert.ok(view.getByTestId('ui-annotator-status-bar'))

    // 4. Pressing ⌘M again exits annotator mode -> pins & status bar disappear immediately
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { metaKey: true, code: 'KeyM', key: 'm', cancelable: true }))
      await Promise.resolve()
    })
    assert.equal(view.queryByTestId('ui-annotator-status-bar'), null)
    assert.equal(view.queryByTestId('ui-annotator-pin-cmt-open-1'), null)

    // 5. biu:start-ui-annotator event opens global annotator mode and pins
    await act(async () => {
      emitAppEvent('biu:start-ui-annotator')
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 10))
    })
    assert.ok(view.getByTestId('ui-annotator-status-bar'))
    assert.ok(view.getByTestId('ui-annotator-pin-cmt-open-1'))

    await act(async () => {
      setUiAnnotatorActive(false)
      await Promise.resolve()
    })
    assert.equal(view.queryByTestId('ui-annotator-status-bar'), null)
  })

  it('supports pins-only toggle, status filtering (open/resolved/all), PinPopover resolve/reopen, detail jump, persistent shell pins, and orphan fallback', async () => {
    const updateCalls: Array<{ path: string; content: Record<string, unknown> }> = []
    const reveals: unknown[] = []
    const onReveal = (event: Event) => {
      reveals.push((event as CustomEvent).detail)
    }
    window.addEventListener('biu:inspector-reveal', onReveal)

    const storedComments: Array<Record<string, unknown>> = [
      {
        id: 'cmt-open-1',
        title: '按钮圆角不统一',
        body: '圆角需要改为 8px',
        targetPath: '/agents/s-1',
        threadId: 'cmt-open-1',
        parentId: '',
        status: 'open',
        author: 'Alice',
        anchor: JSON.stringify({
          kind: 'ui-element',
          route: '/agents/s-1',
          selector: '[data-testid="target-widget"]',
          testId: 'target-widget',
          tagName: 'button',
          textPreview: '测试按钮',
          rect: { x: 20, y: 20, width: 120, height: 36, viewportW: 1280, viewportH: 800 },
          computedStyles: { borderRadius: '4px' },
          offsetRatioX: 0.5,
          offsetRatioY: 0.5,
        }),
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        id: 'cmt-resolved-2',
        title: '已修复的问题',
        body: '已处理完成',
        targetPath: '/agents/s-1',
        threadId: 'cmt-resolved-2',
        parentId: '',
        status: 'resolved',
        author: 'Bob',
        anchor: JSON.stringify({
          kind: 'ui-element',
          route: '/agents/s-1',
          selector: '[data-testid="target-widget"]',
          testId: 'target-widget',
          tagName: 'button',
          rect: { x: 20, y: 20, width: 120, height: 36, viewportW: 1280, viewportH: 800 },
          computedStyles: { borderRadius: '8px' },
        }),
        createdAt: 900,
        updatedAt: 950,
      },
      {
        id: 'cmt-orphan-3',
        title: '失锚的旧按钮批注',
        body: '这个元素已经被移除',
        targetPath: '/agents/s-1',
        threadId: 'cmt-orphan-3',
        parentId: '',
        status: 'open',
        author: 'Carol',
        anchor: JSON.stringify({
          kind: 'ui-element',
          route: '/agents/s-1',
          selector: '[data-testid="missing-widget"]',
          testId: 'missing-widget',
          tagName: 'button',
          textPreview: '已移除按钮',
          rect: { x: 200, y: 200, width: 100, height: 32, viewportW: 1280, viewportH: 800 },
          computedStyles: {},
        }),
        createdAt: 950,
        updatedAt: 950,
      },
      {
        id: 'cmt-sidebar-4',
        title: '侧边栏批注入口样式',
        body: '跨路由也应该看到侧栏图钉',
        targetPath: '/pages/other-doc',
        threadId: 'cmt-sidebar-4',
        parentId: '',
        status: 'open',
        author: 'Dave',
        anchor: JSON.stringify({
          kind: 'ui-element',
          route: '/pages/other-doc',
          selector: '[data-testid="chrome-settings"]',
          testId: 'chrome-settings',
          tagName: 'button',
          textPreview: '设置',
          rect: { x: 8, y: 140, width: 200, height: 32, viewportW: 1280, viewportH: 800 },
          computedStyles: {},
          offsetRatioX: 0.8,
          offsetRatioY: 0.5,
        }),
        createdAt: 960,
        updatedAt: 960,
      },
    ]

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined
      if (url.includes('/api/db/list')) {
        return new Response(JSON.stringify({ items: storedComments }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/db/update')) {
        const parsed = JSON.parse(bodyStr ?? '{}') as { path: string; content: Record<string, unknown> }
        updateCalls.push(parsed)
        const id = parsed.path.replace('/comments/', '')
        const row = storedComments.find((item) => item.id === id)
        if (row && parsed.content.status) row.status = parsed.content.status
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    try {
      const view = render(
        <MemoryRouter initialEntries={['/agents/s-1']}>
          <ShellSidePlaces onSettings={() => {}} onSearch={() => {}} inspectorOpen />
          <button data-testid="target-widget" type="button">
            测试按钮
          </button>
          <GlobalUiAnnotatorOverlay />
        </MemoryRouter>,
      )

      const targetWidget = view.getByTestId('target-widget')
      targetWidget.getBoundingClientRect = () =>
        ({ left: 20, top: 20, right: 140, bottom: 56, width: 120, height: 36, x: 20, y: 20, toJSON: () => ({}) }) as DOMRect
      const chromeSettings = view.getByTestId('chrome-settings')
      chromeSettings.getBoundingClientRect = () =>
        ({ left: 8, top: 140, right: 208, bottom: 172, width: 200, height: 32, x: 8, y: 140, toJSON: () => ({}) }) as DOMRect

      // 1. Toggle pins visibility directly without entering click-to-sample mode
      await act(async () => {
        setUiAnnotatorPinsVisible(true)
        await Promise.resolve()
        await new Promise((r) => setTimeout(r, 20))
      })
      assert.equal(reveals.length, 0)

      // Open pins appear (including persistent sidebar pin!), resolved pin is hidden under default 'open' filter
      const openPin = view.getByTestId('ui-annotator-pin-cmt-open-1')
      assert.equal(openPin.getAttribute('data-status'), 'open')
      assert.ok(view.getByTestId('ui-annotator-pin-cmt-sidebar-4'))
      assert.equal(view.queryByTestId('ui-annotator-pin-cmt-resolved-2'), null)

      // Orphan pill shows 1 unlocated pin on this route
      const orphanPill = view.getByTestId('ui-annotator-orphan-pill')
      assert.match(orphanPill.textContent ?? '', /1/)
      fireEvent.click(orphanPill)
      const orphanItem = view.getByTestId('ui-annotator-orphan-item-cmt-orphan-3')
      fireEvent.click(orphanItem)
      assert.ok(view.getByTestId('ui-annotator-pin-popover'))
      assert.match(view.getByTestId('ui-annotator-pin-popover').textContent ?? '', /失锚的旧按钮批注/)

      // 2. Switch filter to 'resolved' -> only resolved pin is visible, orphan pill disappears
      fireEvent.click(view.getByTestId('ui-annotator-filter-resolved'))
      const resolvedPin = view.getByTestId('ui-annotator-pin-cmt-resolved-2')
      assert.equal(resolvedPin.getAttribute('data-status'), 'resolved')
      assert.equal(view.queryByTestId('ui-annotator-pin-cmt-open-1'), null)
      assert.equal(view.queryByTestId('ui-annotator-orphan-pill'), null)

      // 3. Switch filter to 'all' -> both open and resolved pins are visible
      fireEvent.click(view.getByTestId('ui-annotator-filter-all'))
      assert.ok(view.getByTestId('ui-annotator-pin-cmt-open-1'))
      assert.ok(view.getByTestId('ui-annotator-pin-cmt-resolved-2'))

      // 4. Open PinPopover on open pin, resolve it, then reopen it
      fireEvent.click(view.getByTestId('ui-annotator-pin-cmt-open-1'))
      assert.equal(view.getByTestId('ui-annotator-pin-status-badge').textContent, '未解决')
      await act(async () => {
        fireEvent.click(view.getByTestId('ui-annotator-resolve-btn'))
        await Promise.resolve()
        await new Promise((r) => setTimeout(r, 10))
      })
      assert.equal(updateCalls[0]?.path, '/comments/cmt-open-1')
      assert.equal(updateCalls[0]?.content.status, 'resolved')
      assert.equal(view.getByTestId('ui-annotator-pin-status-badge').textContent, '已解决')

      // Reopen via one-click button
      await act(async () => {
        fireEvent.click(view.getByTestId('ui-annotator-resolve-btn'))
        await Promise.resolve()
        await new Promise((r) => setTimeout(r, 10))
      })
      assert.equal(updateCalls[1]?.path, '/comments/cmt-open-1')
      assert.equal(updateCalls[1]?.content.status, 'open')
      assert.equal(view.getByTestId('ui-annotator-pin-status-badge').textContent, '未解决')

      // 5. Open detail record from PinPopover
      fireEvent.click(view.getByTestId('ui-annotator-open-detail-btn'))
      assert.deepEqual(reveals[0], { collection: '/comments', recordId: 'cmt-open-1', unique: true })

      // 6. Enter annotating mode and toggle pins off/on inside toolbar without exiting annotating mode
      fireEvent.click(view.getByTestId('ui-annotator-enter-annotate'))
      const toolbarPinsBtn = view.getByTestId('ui-annotator-toggle-pins')
      assert.equal(toolbarPinsBtn.getAttribute('aria-pressed'), 'true')
      fireEvent.click(toolbarPinsBtn)
      assert.equal(toolbarPinsBtn.getAttribute('aria-pressed'), 'false')
      assert.equal(view.queryByTestId('ui-annotator-pin-cmt-open-1'), null)
      assert.ok(view.getByTestId('ui-annotator-status-bar'))

      fireEvent.click(toolbarPinsBtn)
      assert.ok(view.getByTestId('ui-annotator-pin-cmt-open-1'))

      // 7. Exit hides everything immediately
      fireEvent.click(view.getByTestId('ui-annotator-exit'))
      assert.equal(view.queryByTestId('ui-annotator-status-bar'), null)
      assert.equal(view.queryByTestId('ui-annotator-pin-cmt-open-1'), null)
    } finally {
      window.removeEventListener('biu:inspector-reveal', onReveal)
    }
  })
})

describe('Global UI annotator screenshot style cloning', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('preserves justify-items and justify-self in cloned SVG inline styles', async () => {
    const btn = document.createElement('button')
    btn.style.display = 'inline-grid'
    btn.style.justifyItems = 'center'
    btn.style.alignItems = 'center'
    btn.style.justifySelf = 'end'
    btn.getBoundingClientRect = () =>
      ({ left: 10, top: 10, right: 42, bottom: 42, width: 32, height: 32, x: 10, y: 10, toJSON: () => ({}) }) as DOMRect
    const icon = document.createElement('span')
    icon.style.justifySelf = 'center'
    icon.textContent = '+'
    btn.appendChild(icon)
    document.body.appendChild(btn)

    let capturedSvg = ''
    const origGetContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function () {
      return {
        scale: () => {},
        drawImage: () => {},
        save: () => {},
        fillRect: () => {},
        strokeRect: () => {},
        restore: () => {},
      } as unknown as CanvasRenderingContext2D
    } as unknown as typeof HTMLCanvasElement.prototype.getContext

    const origImage = globalThis.Image
    globalThis.Image = class MockImage {
      crossOrigin = ''
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(value: string) {
        if (value.startsWith('data:image/svg+xml;charset=utf-8,')) {
          capturedSvg = decodeURIComponent(value.slice('data:image/svg+xml;charset=utf-8,'.length))
        }
        queueMicrotask(() => this.onerror?.())
      }
    } as unknown as typeof Image

    try {
      await captureElementScreenshot(btn, { timeoutMs: 200 })
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext
      globalThis.Image = origImage
    }

    assert.match(capturedSvg, /justify-items:center/)
    assert.match(capturedSvg, /justify-self:end/)
    assert.match(capturedSvg, /justify-self:center/)
    assert.match(capturedSvg, /align-items:center/)
  })

  it('prefers .biu-float card over .biu-float-overlay so overlay backdrop does not replace float content', async () => {
    const overlay = document.createElement('div')
    overlay.className = 'biu-float-overlay'
    overlay.style.position = 'fixed'
    overlay.style.top = '0px'
    overlay.style.left = '0px'
    overlay.style.width = '1280px'
    overlay.style.height = '800px'
    overlay.style.backgroundColor = 'rgba(0, 0, 0, 0.45)'
    overlay.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    const card = document.createElement('div')
    card.className = 'biu-float'
    card.style.position = 'relative'
    card.style.width = '400px'
    card.style.height = '260px'
    card.style.backgroundColor = 'rgb(255, 255, 255)'
    card.getBoundingClientRect = () =>
      ({ left: 440, top: 270, right: 840, bottom: 530, width: 400, height: 260, x: 440, y: 270, toJSON: () => ({}) }) as DOMRect

    const btn = document.createElement('button')
    btn.textContent = '确认'
    btn.getBoundingClientRect = () =>
      ({ left: 450, top: 280, right: 530, bottom: 312, width: 80, height: 32, x: 450, y: 280, toJSON: () => ({}) }) as DOMRect

    card.appendChild(btn)
    overlay.appendChild(card)
    document.body.appendChild(overlay)

    let capturedSvg = ''
    const origGetContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function () {
      return {
        scale: () => {},
        drawImage: () => {},
        save: () => {},
        fillRect: () => {},
        strokeRect: () => {},
        restore: () => {},
      } as unknown as CanvasRenderingContext2D
    } as unknown as typeof HTMLCanvasElement.prototype.getContext

    const origImage = globalThis.Image
    globalThis.Image = class MockImage {
      crossOrigin = ''
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(value: string) {
        if (value.startsWith('data:image/svg+xml;charset=utf-8,')) {
          capturedSvg = decodeURIComponent(value.slice('data:image/svg+xml;charset=utf-8,'.length))
        }
        queueMicrotask(() => this.onerror?.())
      }
    } as unknown as typeof Image

    try {
      await captureElementScreenshot(btn, { padding: 28, timeoutMs: 200 })
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext
      globalThis.Image = origImage
    }

    assert.doesNotMatch(capturedSvg, /biu-float-overlay/)
    assert.match(capturedSvg, /biu-float/)
    assert.match(capturedSvg, /确认/)
    // boxLeft = 450 - 28 = 422, boxTop = 280 - 28 = 252
    // rootRect (card) left = 440, top = 270 -> offsetX = 18, offsetY = 18
    assert.match(capturedSvg, /position:absolute;left:18px;top:18px;width:400px;height:260px/)
    assert.match(capturedSvg, /background:rgb\(255, 255, 255\)/)
  })

  it('normalizes position: fixed and position: sticky capture roots so foreignObject keeps offset alignment', async () => {
    const captureForPosition = async (position: 'fixed' | 'sticky') => {
      document.body.innerHTML = ''
      const overlay = document.createElement('div')
      overlay.className = 'custom-modal-root'
      overlay.style.position = position
      overlay.style.top = '0px'
      overlay.style.left = '0px'
      overlay.style.right = '0px'
      overlay.style.bottom = '0px'
      overlay.style.margin = '12px'
      overlay.style.width = '1000px'
      overlay.style.height = '700px'
      overlay.style.backgroundColor = 'rgb(240, 240, 240)'
      overlay.getBoundingClientRect = () =>
        ({ left: 0, top: 0, right: 1000, bottom: 700, width: 1000, height: 700, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

      const btn = document.createElement('button')
      btn.textContent = `按钮-${position}`
      btn.getBoundingClientRect = () =>
        ({ left: 300, top: 200, right: 420, bottom: 240, width: 120, height: 40, x: 300, y: 200, toJSON: () => ({}) }) as DOMRect
      overlay.appendChild(btn)
      document.body.appendChild(overlay)

      let capturedSvg = ''
      const origGetContext = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function () {
        return {
          scale: () => {},
          drawImage: () => {},
          save: () => {},
          fillRect: () => {},
          strokeRect: () => {},
          restore: () => {},
        } as unknown as CanvasRenderingContext2D
      } as unknown as typeof HTMLCanvasElement.prototype.getContext

      const origImage = globalThis.Image
      globalThis.Image = class MockImage {
        crossOrigin = ''
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        set src(value: string) {
          if (value.startsWith('data:image/svg+xml;charset=utf-8,')) {
            capturedSvg = decodeURIComponent(value.slice('data:image/svg+xml;charset=utf-8,'.length))
          }
          queueMicrotask(() => this.onerror?.())
        }
      } as unknown as typeof Image

      try {
        await captureElementScreenshot(btn, { padding: 28, timeoutMs: 200 })
      } finally {
        HTMLCanvasElement.prototype.getContext = origGetContext
        globalThis.Image = origImage
      }
      return capturedSvg
    }

    for (const pos of ['fixed', 'sticky'] as const) {
      const svg = await captureForPosition(pos)
      assert.match(svg, /class="custom-modal-root"/)
      assert.doesNotMatch(svg, new RegExp(`position:${pos}`))
      assert.match(svg, /position:relative;top:auto;right:auto;bottom:auto;left:auto;margin:0/)
      // boxLeft = 300 - 28 = 272, boxTop = 200 - 28 = 172 -> offsetX = -272, offsetY = -172
      assert.match(svg, /position:absolute;left:-272px;top:-172px;width:1000px;height:700px/)
    }
  })
})
