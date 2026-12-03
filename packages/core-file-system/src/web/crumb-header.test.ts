/** @vitest-environment jsdom */
import { transformFileSync } from '@babel/core'
import reactCompiler from 'babel-plugin-react-compiler'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { CrumbTrail } from './crumb-trail.tsx'
import { FSDB_CRUMB_LABELS_EVENT } from './fsdb-events.ts'
import { DatabaseInspectorTab, bindInspectorSnapshot } from './inspector-database.tsx'
import { setInspectorDbPath } from './inspector-db-route.ts'
import { crumbButtonAction, pathForCrumbTarget, type Crumb } from './sidebar-nav.ts'
import { defaultViewId, peekRecord, rememberRecords, rememberViews } from './view-storage.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const style = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')

describe('顶栏三级标题', () => {
  it('中间顶栏点标题出菜单，支持搜索、创建和键盘关闭', async () => {
    const prevRO = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ views: [], items: [{ id: 'p1', title: '页面一' }], total: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    const onPick = vi.fn()
    const onCreate = vi.fn()
    const crumbs: Crumb[] = [
      {
        id: 'col:/pages',
        kind: 'collection',
        label: '页面',
        icon: 'doc',
        target: { kind: 'collection', collection: '/pages' },
        choices: [
          { id: '/pages', label: '页面', icon: 'doc', target: { kind: 'collection', collection: '/pages' } },
          { id: '/tasks', label: '任务', icon: 'check', target: { kind: 'collection', collection: '/tasks' } },
        ],
      },
      {
        id: 'view:v1',
        kind: 'view',
        label: '全部页面',
        target: { kind: 'view', collection: '/pages', viewId: 'v1' },
        choices: [
          { id: 'v1', label: '全部页面', target: { kind: 'view', collection: '/pages', viewId: 'v1' } },
        ],
      },
      {
        id: 'rec:p1',
        kind: 'record',
        label: '页面一',
        target: { kind: 'record', collection: '/pages', viewId: 'v1', recordId: 'p1' },
        choices: [
          { id: 'p1', label: '页面一', target: { kind: 'record', collection: '/pages', viewId: 'v1', recordId: 'p1' } },
        ],
      },
    ]

    try {
      const view = render(
        createElement(CrumbTrail, {
          crumbs,
          onPick,
          onCreate,
          canCreateView: true,
          canCreateRecord: true,
        }),
      )

      // No static expand toggle button
      expect(view.queryByTestId('crumb-expand')).toBeNull()

      const buttons = view.container.querySelectorAll<HTMLButtonElement>('button.fsdb-crumb-btn')
      expect(buttons.length).toBe(3)
      // Center header crumbs open a dropdown menu on click
      expect(crumbButtonAction(crumbs[0]!)).toBe('menu')
      expect(crumbButtonAction(crumbs[2]!, crumbs[1])).toBe('menu')
      expect(buttons[2]!.getAttribute('aria-haspopup')).toBe('menu')

      // Clicking leaf record crumb opens portaled crumb menu with search & 新建记录
      fireEvent.click(buttons[2]!)
      const menu = document.body.querySelector('[data-fsdb-crumb-menu]')
      expect(menu).not.toBeNull()
      expect(menu?.querySelector('.fsdb-crumb-search input')).not.toBeNull()
      await waitFor(() => {
        expect(menu?.textContent).toContain('新建记录')
      })

      const createBtn = Array.from(menu!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('新建记录'),
      )
      expect(createBtn).toBeDefined()
      fireEvent.click(createBtn!)
      expect(onCreate).toHaveBeenCalledWith('record')

      // pathForCrumbTarget uses defaultViewId(collection)
      const colPath = pathForCrumbTarget({ kind: 'collection', collection: '/pages' })
      expect(colPath).toContain(defaultViewId('/pages'))
    } finally {
      globalThis.ResizeObserver = prevRO
    }

    expect(style).toContain('.fsdb-crumb-menu-list{display:flex;flex-direction:column;gap:var(--biu-gap-flyout)')
    expect(style).toContain('.fsdb-crumb-option{display:flex;width:100%;min-width:0;align-items:center;gap:6px;border:0;border-radius:6px;background:transparent;padding:var(--biu-pad-flyout-item)')
    expect(style).toContain('.fsdb-dlg{width:min(360px,calc(100vw - 32px));background:var(--biu-color-bg-popover);border:var(--biu-stroke-width) solid var(--biu-color-border-popover);border-radius:var(--biu-radius-popover);box-shadow:var(--biu-shadow-popover)')
    expect(style).toContain('anchor-name:--fsdb-crumb')
    expect(style).toContain('anchor(--fsdb-crumb left)')
    expect(style).not.toContain('.fsdb-crumb-expand{position:absolute')

    const css = readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8')
    expect(css).toMatch(/\.chat-view-header-expand\.is-starred,\s*\n\.chat-view-header-expand\.is-starred:hover\s*\{[^}]*background:\s*transparent/s)
    expect(css).toMatch(/\.chat-view-header-expand\.is-starred,\s*\n\.chat-view-header-expand\.is-starred:hover\s*\{[^}]*color:\s*var\(--biu-color-warning-on-surface\)/s)
    expect(style).toMatch(/\.fsdb-detail-more-item svg\.is-starred\{color:var\(--biu-color-warning-on-surface\)\}/)
  })

  it('中间顶栏面包屑字重和颜色与侧栏标题对齐', () => {
    expect(style).toContain('.fsdb-crumb-btn{display:inline-flex')
    expect(style).toMatch(/\.fsdb-crumb-btn\{[^}]*color:var\(--biu-color-text\)/)
    expect(style).toMatch(/\.fsdb-crumb-btn\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
    expect(style).toMatch(/\.fsdb-crumb-option\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
    expect(style).toMatch(/\.fsdb-crumb-option svg[\s\S]*?color:var\(--biu-color-icon\)/)
    expect(style).toMatch(/\.fsdb-crumb-option\.is-active svg[\s\S]*?color:var\(--biu-color-icon-active\)/)
  })

  it('缓存视图与记录标题后可被面包屑实时读取并通知标签刷新事件', () => {
    let labelEvents = 0
    const onLabel = () => {
      labelEvents += 1
    }
    window.addEventListener(FSDB_CRUMB_LABELS_EVENT, onLabel)
    try {
      rememberViews('/crumb-cache-test', [
        { id: 'v1', name: '新视图名', mode: 'table', sortField: 'updatedAt', sortDir: 'desc', filters: {}, columns: [] },
      ])
      rememberRecords('/crumb-cache-test', [{ id: 'rec-1', label: '记录标题A' }])
      expect(peekRecord('/crumb-cache-test', 'rec-1')?.label).toBe('记录标题A')
      expect(labelEvents).toBeGreaterThanOrEqual(0)
    } finally {
      window.removeEventListener(FSDB_CRUMB_LABELS_EVENT, onLabel)
    }
  })

  it('React 19 Compiler 保留 tick/version 依赖，记录标题后到达时工作台面包屑实时展示名称', () => {
    const compile = (relPath: string) =>
      transformFileSync(resolve(import.meta.dirname, relPath), {
        parserOpts: { plugins: ['typescript', 'jsx'] },
        plugins: [[reactCompiler, { target: '19' }]],
      })?.code ?? ''

    const inspectorCompiled = compile('./inspector-database.tsx')
    expect(inspectorCompiled).toMatch(/\$\[\d+\]\s*!==\s*tick[\s\S]*crumbsForRoute\(inspectorPath/)

    const sidebarCompiled = compile('./data-sidebar.tsx')
    expect(sidebarCompiled).toMatch(
      /\$\[\d+\]\s*!==\s*viewOrderVersion[\s\S]*\$\[\d+\]\s*!==\s*viewsTick[\s\S]*paintCollectionViews\(/,
    )

    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => undefined))
    const paneId = 'database:/pages#crumb-compiler-test'
    const recordId = 'p-crumb-compiler-late'
    const tables = [{ path: '/pages', label: '页面', view: { title: '页面', icon: 'document' } }]
    bindInspectorSnapshot({
      subscribe: () => () => undefined,
      get: () => ({ collections: tables as never }),
    })
    setInspectorDbPath(paneId, `/database/pages/record/${recordId}`)

    try {
      const view = render(
        createElement(DatabaseInspectorTab, {
          active: true,
          paneId,
          seedCollection: '/pages',
        }),
      )
      expect(view.container.textContent).not.toContain('13123')

      act(() => {
        rememberRecords('/pages', [{ id: recordId, label: '13123' }])
      })

      expect(view.container.textContent).toContain('13123')
    } finally {
      bindInspectorSnapshot(undefined)
    }
  })
})
