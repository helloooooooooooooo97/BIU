import { act, useState } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { flushDeferredStorageWrites, removeStorageKey } from '@biu/biu-ui/client-storage'
import { bindSessionView, type SessionViewService } from '@biu/web-session-view'
import type { SlotsService } from '@biu/web-slots'
import type { SlotEntry, SlotProps } from '@biu/types/slots'
import { Workbench as SessionInspector } from './workbench.tsx'
import { setWorkbenchMode } from './workbench-store.ts'
import { registerShellDataBridge } from './data-bridge.ts'

const hits = new Map<string, number>()

function Pane({ paneId }: SlotProps) {
  const id = String(paneId ?? '')
  hits.set(id, (hits.get(id) ?? 0) + 1)
  return <article data-pane={id}>页面 {id}</article>
}

function entry(id: string, label: string, repeatable = false): SlotEntry {
  return {
    id,
    name: 'inspector-panels',
    order: 0,
    Component: Pane,
    props: () => ({
      tabId: id,
      tabLabel: label,
      requiresSession: true,
      centerKinds: ['session'],
      repeatable,
    }),
    children: [],
  }
}

function harness() {
  const pages = 'database:/pages::one'
  const tags = 'database:/tags'
  let state = {
    sessionId: 's1',
    sessions: [{ id: 's1', title: '会话', mascot: null, inspector: { tab: pages, opened: [pages, tags], dbPaths: {} } }],
    busySessions: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: { tab: pages, opened: [pages, tags], dbPaths: {} },
  }
  const listeners = new Set<() => void>()
  const publish = () => listeners.forEach((fn) => fn())
  const source = {
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    get: () => state,
    async patchInspector(_id: string, bind: { tab?: string; opened?: string[] }) {
      state = { ...state, sessionInspector: { ...state.sessionInspector, ...bind } }
      publish()
    },
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
  }
  const slotEntries = [entry('database:/pages', '页面', true), entry('database:/tags', '标签')]
  const slots = {
    subscribe(_name: string, _event: string, fn: () => void) {
      return () => fn()
    },
    getVersion: () => 1,
    list: () => slotEntries,
  }
  const widths: number[] = []
  const view = render(
    <div data-testid="app-shell">
      <SessionInspector
        open
        width={360}
        onWidthChange={(next) => widths.push(next)}
        useSessionView={bindSessionView(source as unknown as SessionViewService)}
        sessionView={source as unknown as SessionViewService}
        slots={slots as unknown as SlotsService}
        renderSlot={() => null}
      />
    </div>,
  )
  return { view, widths, pages, tags }
}

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = () => {}
})

afterEach(() => {
  cleanup()
  hits.clear()
  vi.restoreAllMocks()
})

test('opened inspector pages lazy-mount on activation and keep recently visited panes mounted', () => {
  const { view, pages, tags } = harness()
  // Initially only the active pane is mounted (lazy mount avoids 100-tab request storms)
  expect(view.getByTestId(`inspector-${pages}`).querySelector('[data-pane]')?.getAttribute('data-pane')).toBe(pages)
  expect(view.queryByTestId(`inspector-${tags}`)).toBeNull()
  expect(view.getByTestId(`inspector-${pages}`).className).toContain('is-active')
  expect(view.getByTestId('inspector-catalog').getAttribute('aria-hidden')).toBe('true')

  // Switching to tags mounts tags and keeps pages mounted in the LRU pool (hidden)
  fireEvent.click(view.getByTestId(`inspector-tab-${tags}`).querySelector('button')!)
  expect(view.getByTestId(`inspector-${tags}`).querySelector('[data-pane]')?.getAttribute('data-pane')).toBe(tags)
  expect(view.getByTestId(`inspector-${tags}`).className).toContain('is-active')
  expect(view.getByTestId(`inspector-${pages}`).getAttribute('aria-hidden')).toBe('true')
})

test('switching, closing, and resizing the inspector', () => {
  const { view, widths, pages, tags } = harness()
  hits.clear()
  fireEvent.click(view.getByTestId(`inspector-tab-${tags}`).querySelector('button')!)
  expect(view.getByTestId(`inspector-${tags}`).className).toContain('is-active')
  expect(view.getByTestId(`inspector-${pages}`).getAttribute('aria-hidden')).toBe('true')
  expect((hits.get(pages) ?? 0) + (hits.get(tags) ?? 0)).toBe(2)

  hits.clear()
  fireEvent.click(view.getByTestId(`inspector-tab-close-${pages}`))
  expect(view.container.querySelector(`[data-pane="${pages}"]`)).toBeNull()
  expect(view.getByTestId(`inspector-${tags}`).className).toContain('is-active')
  expect(hits.get(tags) ?? 0).toBe(0)
  expect(hits.has(pages)).toBe(false)

  fireEvent.pointerDown(view.getByTestId('inspector-resize'), { clientX: 400, pointerId: 1 })
  fireEvent.pointerMove(window, { clientX: 460 })
  fireEvent.pointerUp(window)
  // Default layout is 'inspector-left': dragging right (+60px) widens the workbench from 360 to 420
  expect(widths.at(-1)).toBe(420)
})

test('clicking plus directly adds a data catalog tab without a popover and picking an already-open page opens a new tab without deduplication', () => {
  const { view } = harness()
  fireEvent.click(view.getByTestId('inspector-add'))
  expect(view.queryByTestId('inspector-add-menu')).toBeNull()
  const tabsAfterAdd = [...view.container.querySelectorAll('.inspector-tabs [role="tab"]')]
  expect(tabsAfterAdd.length).toBe(3)
  expect(tabsAfterAdd.at(-1)?.textContent).toContain('主页')
  expect(view.getByTestId('inspector-catalog').className).toContain('is-active')

  // 从新建的主页标签页中点选已打开的页面，不去重且保留主页标签页不关闭，新增页面标签页
  fireEvent.click(view.getByTestId('inspector-empty-database:/pages'))
  const tabsAfterPick = [...view.container.querySelectorAll('.inspector-tabs [role="tab"]')]
  expect(tabsAfterPick.length).toBe(4)
  expect(tabsAfterPick.some((el) => el.textContent?.includes('主页'))).toBe(true)
  expect(view.container.querySelectorAll('[data-pane]').length).toBe(2)
})

test('empty workbench shows default 主页 tab in header and plus adds another home tab', () => {
  const state = {
    sessionId: 's1',
    sessions: [{ id: 's1', title: '会话', mascot: null, inspector: { tab: '', opened: [] as string[], dbPaths: {} } }],
    busySessions: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: { tab: '', opened: [] as string[], dbPaths: {} },
  }
  const source = {
    subscribe: () => () => {},
    get: () => state,
    patchInspector: async () => {},
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
  }
  const slots = {
    subscribe: () => () => {},
    getVersion: () => 1,
    list: () => [entry('database:/pages', '页面', true)],
  }
  const view = render(
    <SessionInspector
      open
      width={360}
      onWidthChange={() => {}}
      useSessionView={bindSessionView(source as unknown as SessionViewService)}
      sessionView={source as unknown as SessionViewService}
      slots={slots as unknown as SlotsService}
      renderSlot={() => null}
    />,
  )

  const defaultTab = view.getByTestId('inspector-tab-catalog')
  expect(defaultTab.getAttribute('aria-selected')).toBe('true')
  expect(defaultTab.textContent).toContain('主页')
  expect(view.getByTestId('inspector-catalog').className).toContain('is-active')

  fireEvent.click(view.getByTestId('inspector-add'))
  expect(view.container.querySelectorAll('.inspector-tabs [role="tab"]').length).toBe(2)
})

test('a closed inspector is hidden', () => {
  const state = {
    sessionId: 's1',
    sessions: [{ id: 's1', title: '会话', mascot: null }],
    busySessions: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: { tab: '', opened: [] as string[], dbPaths: {} },
  }
  const source = {
    subscribe: () => () => {},
    get: () => state,
    patchInspector: async () => {},
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
  }
  const view = render(
    <SessionInspector
      open={false}
      width={360}
      onWidthChange={() => {}}
      useSessionView={bindSessionView(source as unknown as SessionViewService)}
      sessionView={source as unknown as SessionViewService}
      slots={{
        subscribe: () => () => {},
        getVersion: () => 1,
        list: () => [entry('database:/pages', '页面', true)],
      } as unknown as SlotsService}
      renderSlot={() => null}
    />,
  )
  expect(view.getByTestId('session-inspector').getAttribute('aria-hidden')).toBe('true')
  expect(view.getByTestId('session-inspector').className).toContain('is-closed')
})

test('persists and restores inspector tabs locally when session inspector is not ready (e.g. database route refresh)', () => {
  removeStorageKey('biu.inspector.bind')
  const state = {
    sessionId: 's1',
    sessions: [{ id: 's1', title: '会话', mascot: null }],
    busySessions: {},
    focusCallId: null,
    inspectorReady: false,
    sessionInspector: undefined,
  }
  const source = {
    subscribe: () => () => {},
    get: () => state,
    patchInspector: async () => {},
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
  }
  const slots = {
    subscribe: () => () => {},
    getVersion: () => 1,
    list: () => [
      {
        id: 'database:/pages',
        name: 'inspector-panels',
        order: 0,
        Component: Pane,
        props: () => ({ tabId: 'database:/pages', tabLabel: '页面', requiresSession: false, centerKinds: ['session', 'database'], repeatable: true }),
        children: [],
      },
    ],
  }

  const first = render(
    <SessionInspector
      open
      width={360}
      onWidthChange={() => {}}
      useSessionView={bindSessionView(source as unknown as SessionViewService)}
      sessionView={source as unknown as SessionViewService}
      slots={slots as unknown as SlotsService}
      renderSlot={() => null}
    />,
  )

  fireEvent(window, new CustomEvent('biu:inspector-tab', { detail: 'database:/pages::rec1' }))
  expect(first.getByTestId('inspector-database:/pages::rec1').className).toContain('is-active')
  flushDeferredStorageWrites()
  const saved = JSON.parse(window.localStorage.getItem('biu.inspector.bind') || '{}')
  expect(saved.tab).toBe('database:/pages::rec1')
  expect(saved.opened).toEqual(['catalog', 'database:/pages::rec1'])

  first.unmount()

  const second = render(
    <SessionInspector
      open
      width={360}
      onWidthChange={() => {}}
      useSessionView={bindSessionView(source as unknown as SessionViewService)}
      sessionView={source as unknown as SessionViewService}
      slots={slots as unknown as SlotsService}
      renderSlot={() => null}
    />,
  )
  expect(second.getByTestId('inspector-database:/pages::rec1').className).toContain('is-active')
  removeStorageKey('biu.inspector.bind')
})

test('default empty inspector renders the 6 curated collections as a table with descriptions and opens on click', () => {
  const state = {
    sessionId: 's1',
    sessions: [{ id: 's1', title: '会话', mascot: null }],
    busySessions: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: { tab: '', opened: [] as string[], dbPaths: {} },
  }
  const source = {
    subscribe: () => () => {},
    get: () => state,
    patchInspector: async () => {},
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
  }
  const slots = {
    subscribe: () => () => {},
    getVersion: () => 1,
    list: () => [
      entry('database:/mcp', 'MCP', true),
      entry('database:/skills', '技能', true),
      entry('database:/plugins', '插件', true),
      entry('database:/tags', '标签', true),
      entry('database:/pages', '页面', true),
      entry('database:/data', '数据', true),
      entry('database:/agents', '代理', true),
    ],
  }
  const view = render(
    <SessionInspector
      open
      width={480}
      onWidthChange={() => {}}
      useSessionView={bindSessionView(source as unknown as SessionViewService)}
      sessionView={source as unknown as SessionViewService}
      slots={slots as unknown as SlotsService}
      renderSlot={() => null}
    />,
  )
  const catalog = view.getByTestId('inspector-catalog')
  expect(catalog.className).toContain('is-active')
  const cards = [...catalog.querySelectorAll('[data-testid^="inspector-empty-database:"]')]
  expect(cards.map((card) => card.getAttribute('data-testid'))).toEqual([
    'inspector-empty-database:/data',
    'inspector-empty-database:/agents',
    'inspector-empty-database:/pages',
    'inspector-empty-database:/tags',
    'inspector-empty-database:/plugins',
    'inspector-empty-database:/skills',
    'inspector-empty-database:/mcp',
  ])

  // Switch to the Directory tab (/directory) where curated collections render as a full table with descriptions
  fireEvent.click(within(view.getByTestId('workbench-home-rail')).getByRole('button', { name: '目录' }))
  const directory = view.getByTestId('inspector-directory')
  expect(directory.className).toContain('is-active')
  expect(directory.textContent).toContain('汇总工作区全部业务数据记录')
  expect(directory.textContent).toContain('外部 MCP 服务器')

  fireEvent.click(within(directory).getByTestId('inspector-empty-database:/mcp'))
  expect(view.getByTestId('inspector-catalog').getAttribute('aria-hidden')).toBe('true')
  expect(view.container.querySelector('[data-pane^="database:/mcp"]')).toBeTruthy()
})

test('prunes abandoned panes on restore and when opening from the catalog', () => {
  const abandoned = 'database:/pages::dup-old'
  const live = 'database:/pages::live'
  const abandonedSet = new Set<string>()
  registerShellDataBridge({
    isInspectorPaneAbandoned: (id) => abandonedSet.has(id),
    restoreInspectorDbPaths: (paths) => {
      abandonedSet.clear()
      const seen = new Set<string>()
      for (const [id, p] of Object.entries(paths ?? {})) {
        if (seen.has(p)) {
          abandonedSet.add(id)
          window.dispatchEvent(new CustomEvent('biu:inspector-pane-closed', { detail: id }))
        } else {
          seen.add(p)
        }
      }
    },
  })
  try {
    const state = {
      sessionId: 's-abandoned',
      sessions: [{ id: 's-abandoned', title: '会话', mascot: null }],
      busySessions: {},
      focusCallId: null,
      inspectorReady: true,
      sessionInspector: {
        tab: live,
        opened: [live, abandoned],
        dbPaths: {
          [live]: '/database/pages/view/all',
          [abandoned]: '/database/pages/view/all',
        },
      },
    }
    const source = {
      subscribe: () => () => {},
      get: () => state,
      patchInspector: async () => {},
      clearInspectCall() {},
      ensureTrajectory() {},
      releaseTrajectory() {},
    }
    const slots = {
      subscribe: () => () => {},
      getVersion: () => 1,
      list: () => [entry('database:/pages', '页面', true)],
    }
    const view = render(
      <SessionInspector
        open
        width={480}
        onWidthChange={() => {}}
        useSessionView={bindSessionView(source as unknown as SessionViewService)}
        sessionView={source as unknown as SessionViewService}
        slots={slots as unknown as SlotsService}
        renderSlot={() => null}
      />,
    )
    const tabs = [...view.container.querySelectorAll('[role="tab"]')]
    expect(tabs.length).toBe(1)
    expect(view.queryByTestId(`inspector-tab-${abandoned}`)).toBeNull()
    expect(view.getByTestId(`inspector-tab-${live}`)).toBeTruthy()
  } finally {
    registerShellDataBridge({
      isInspectorPaneAbandoned: () => false,
      restoreInspectorDbPaths: () => undefined,
    })
  }
})

test('inspector mode toggle switches between follow (per-agent desktop) and independent (detached desktop)', async () => {
  localStorage.clear()
  const listeners = new Set<() => void>()
  const patched: Array<{ id: string; bind: { tab?: string; opened?: string[] } }> = []
  const bySession: Record<string, { tab: string; opened: string[] }> = {
    's-1': { tab: 'database:/pages', opened: ['database:/pages'] },
    's-2': { tab: 'database:/agents', opened: ['database:/agents'] },
  }
  let state = {
    sessionId: 's-1',
    sessions: [
      { id: 's-1', title: 'Agent One' },
      { id: 's-2', title: 'Agent Two' },
    ],
    busySessions: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: bySession['s-1'],
  }
  const setSession = (id: string) => {
    state = { ...state, sessionId: id, sessionInspector: bySession[id] }
    for (const fn of listeners) fn()
  }
  const source = {
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    get: () => state,
    async patchInspector(id: string, bind: { tab?: string; opened?: string[] }) {
      patched.push({ id, bind })
      bySession[id] = { tab: bind.tab ?? '', opened: bind.opened ?? [] }
    },
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
  }
  const slots = {
    subscribe: () => () => {},
    getVersion: () => 1,
    list: () => [
      entry('database:/pages', '页面'),
      entry('database:/agents', '代理'),
      entry('database:/skills', '技能'),
    ],
  }
  const view = render(
    <SessionInspector
      open
      width={480}
      onWidthChange={() => {}}
      useSessionView={bindSessionView(source as unknown as SessionViewService)}
      sessionView={source as unknown as SessionViewService}
      slots={slots as unknown as SlotsService}
      renderSlot={() => null}
    />,
  )

  const modeBtn = view.getByTestId('inspector-mode-toggle')
  expect(modeBtn.getAttribute('data-mode')).toBe('follow')
  expect(view.getByTestId('inspector-tab-database:/pages')).toBeTruthy()

  // 跟随模式：切换主 agent 时同步切换检查器桌面
  await act(async () => {
    setSession('s-2')
  })
  expect(view.getByTestId('inspector-tab-database:/agents')).toBeTruthy()
  expect(view.queryByTestId('inspector-tab-database:/pages')).toBeNull()

  // 切到独立模式：加载独立桌面（初始为空），不关联主 agent
  patched.length = 0
  await act(async () => {
    fireEvent.click(modeBtn)
  })
  expect(modeBtn.getAttribute('data-mode')).toBe('independent')
  expect(view.queryByTestId('inspector-tab-database:/agents')).toBeNull()

  // 在独立模式下打开新标签：绝不写回当前主 agent（s-2）
  patched.length = 0
  await act(async () => {
    window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: 'database:/skills' }))
    await Promise.resolve()
  })
  expect(view.getByTestId('inspector-tab-database:/skills')).toBeTruthy()
  expect(patched.length).toBe(0)

  // 独立模式下切换主 agent（s-2 -> s-1）：检查器保持不动，仍显示独立桌面的技能页
  await act(async () => {
    setSession('s-1')
    await Promise.resolve()
  })
  expect(view.getByTestId('inspector-tab-database:/skills')).toBeTruthy()
  expect(view.queryByTestId('inspector-tab-database:/pages')).toBeNull()
  expect(patched.length).toBe(0)

  // 切回跟随模式：立刻恢复当前主 agent（s-1）自己的桌面，且不把独立桌面污染给 s-1
  await act(async () => {
    fireEvent.click(modeBtn)
    await Promise.resolve()
  })
  expect(modeBtn.getAttribute('data-mode')).toBe('follow')
  expect(view.getByTestId('inspector-tab-database:/pages')).toBeTruthy()
  expect(view.queryByTestId('inspector-tab-database:/skills')).toBeNull()
  expect(patched.length).toBe(0)

  // 再次切回独立模式：独立桌面保留之前打开的技能页
  await act(async () => {
    fireEvent.click(modeBtn)
    await Promise.resolve()
  })
  expect(modeBtn.getAttribute('data-mode')).toBe('independent')
  expect(view.getByTestId('inspector-tab-database:/skills')).toBeTruthy()
  localStorage.clear()
})

test('supports nested Split Right and Split Down, tab context menu move-split, Cmd+\\ shortcut, and auto-collapse', () => {
  localStorage.clear()
  setWorkbenchMode('follow')
  const { view, pages, tags } = harness()
  const aside = view.getByTestId('session-inspector')
  expect(aside.getAttribute('data-split-count')).toBe('1')

  // 1. Open the single More (⋯) menu and click Split Right: duplicates repeatable pages pane side-by-side
  expect(view.queryByTestId('inspector-split-right')).toBeNull()
  expect(view.container.querySelector('.app-side-bar-head')).toBeTruthy()
  fireEvent.click(view.getByTestId('inspector-pane-more'))
  fireEvent.click(view.getByTestId('inspector-split-right'))
  expect(aside.getAttribute('data-split-count')).toBe('2')
  expect(view.getByTestId('inspector-split-branch-row')).toBeTruthy()
  // Split mode omits the redundant top summary row; global mode toggle moves into the top-left pane header
  expect(view.container.querySelector('.app-side-bar-head')).toBeNull()
  expect(view.getByTestId('inspector-mode-toggle')).toBeTruthy()
  // Both leaves are mounted simultaneously
  expect(view.container.querySelectorAll('[data-pane]').length).toBe(2)

  // Multi-pane leaf header also collapses split/close actions under a single More (⋯) menu
  const leafMoreButtons = view.container.querySelectorAll('[data-testid^="inspector-pane-more-"]')
  expect(leafMoreButtons.length).toBe(2)
  fireEvent.click(leafMoreButtons[1]!)
  const closeLeafBtn = document.body.querySelector('[data-testid^="inspector-pane-close-"]')
  expect(closeLeafBtn).toBeTruthy()
  // Press Escape to dismiss popover cleanly
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(document.body.querySelector('[data-testid^="inspector-pane-close-"]')).toBeNull()

  // 2. Press Cmd+Shift+\ to Split Down inside the focused right leaf -> 3 nested leaves!
  fireEvent.keyDown(window, { key: '\\', metaKey: true, shiftKey: true })
  expect(aside.getAttribute('data-split-count')).toBe('3')
  expect(view.getByTestId('inspector-split-branch-column')).toBeTruthy()

  // 3. Open a pane's More (⋯) menu and click "合并为单栏" to collapse all 3 panes back to single leaf
  const moreInThree = view.container.querySelector('[data-testid^="inspector-pane-more-"]')!
  fireEvent.click(moreInThree)
  const collapseBtn = document.body.querySelector('[data-testid^="inspector-pane-collapse-"]')!
  fireEvent.click(collapseBtn)
  expect(aside.getAttribute('data-split-count')).toBe('1')
  expect(view.container.querySelector('.app-side-bar-head')).toBeTruthy()
  expect(view.queryByTestId('inspector-split-branch-row')).toBeNull()
  expect(view.getByTestId(`inspector-tab-${pages}`)).toBeTruthy()
  expect(view.getByTestId(`inspector-tab-${tags}`)).toBeTruthy()

  // 4. Right-click tab to move into a right split pane, then close it -> auto-collapses back to 1 pane!
  fireEvent.contextMenu(view.getByTestId(`inspector-tab-slot-${tags}`), { clientX: 200, clientY: 120 })
  expect(view.getByTestId('inspector-tab-context-menu')).toBeTruthy()
  fireEvent.click(view.getByTestId('inspector-ctx-move-right'))
  expect(aside.getAttribute('data-split-count')).toBe('2')

  fireEvent.click(view.getByTestId(`inspector-tab-close-${tags}`))
  expect(aside.getAttribute('data-split-count')).toBe('1')
  localStorage.clear()
})

test('URL routing follows workbench navigation and hydrates from workbench deep links without loops', async () => {
  localStorage.clear()
  setWorkbenchMode('follow')
  const navigated: Array<{ to: string; replace?: boolean }> = []
  const dbPaths: Record<string, string> = {}
  const dbListeners = new Set<() => void>()
  registerShellDataBridge({
    getInspectorDbPath: (paneId) => (paneId ? dbPaths[paneId] : undefined),
    snapshotInspectorDbPaths: () => ({ ...dbPaths }),
    restoreInspectorDbPaths: (paths) => {
      for (const k of Object.keys(dbPaths)) delete dbPaths[k]
      Object.assign(dbPaths, paths ?? {})
      for (const fn of dbListeners) fn()
    },
    subscribeInspectorDbPath: (fn) => {
      dbListeners.add(fn)
      return () => dbListeners.delete(fn)
    },
  })
  try {
    const mockState = {
      sessionId: 's-url',
      sessions: [{ id: 's-url', title: 'URL Agent' }],
      busySessions: {},
      focusCallId: null,
      inspectorReady: true,
      sessionInspector: { tab: 'database:/pages', opened: ['database:/pages'] },
    }
    const source = {
      subscribe: () => () => {},
      get: () => mockState,
      async patchInspector() {},
      clearInspectCall() {},
      ensureTrajectory() {},
      releaseTrajectory() {},
    }
    const slots = {
      subscribe: () => () => {},
      getVersion: () => 1,
      list: () => [entry('database:/pages', '页面'), entry('database:/tags', '标签')],
    }

    const view = render(
      <SessionInspector
        open
        width={480}
        onWidthChange={() => {}}
        useSessionView={bindSessionView(source as unknown as SessionViewService)}
        sessionView={source as unknown as SessionViewService}
        slots={slots as unknown as SlotsService}
        renderSlot={() => null}
        collections={[{ path: '/pages' }, { path: '/tags' }]}
        locationPathname="/w/unknown-wb/pages/record/r-99"
        onNavigate={(to, opts) => {
          navigated.push({ to, replace: opts?.replace })
        }}
      />,
    )

    // Unknown wbId falls back to default workbench and opens /pages/record/r-99
    await act(async () => {
      await Promise.resolve()
    })
    expect(Object.values(dbPaths)).toContain('/database/pages/record/r-99')
    // Fallback normalizes URL via replace: true to /w/default/pages/record/r-99
    expect(navigated.some((n) => n.to === '/w/default/pages/record/r-99' && n.replace === true)).toBe(true)

    // Re-rendering with the normalized URL must not trigger an infinite navigate loop
    const countBefore = navigated.length
    view.rerender(
      <SessionInspector
        open
        width={480}
        onWidthChange={() => {}}
        useSessionView={bindSessionView(source as unknown as SessionViewService)}
        sessionView={source as unknown as SessionViewService}
        slots={slots as unknown as SlotsService}
        renderSlot={() => null}
        collections={[{ path: '/pages' }, { path: '/tags' }]}
        locationPathname="/w/default/pages/record/r-99"
        onNavigate={(to, opts) => {
          navigated.push({ to, replace: opts?.replace })
        }}
      />,
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(navigated.length).toBe(countBefore)
  } finally {
    registerShellDataBridge({
      getInspectorDbPath: () => undefined,
      snapshotInspectorDbPaths: () => ({}),
      restoreInspectorDbPaths: () => undefined,
      subscribeInspectorDbPath: () => () => {},
    })
    localStorage.clear()
  }
})

test('biu:inspector-tab with split:right opens a right split pane and reuses it on subsequent opens from the left pane', () => {
  localStorage.clear()
  setWorkbenchMode('follow')
  const { view, pages } = harness()
  const aside = view.getByTestId('session-inspector')
  expect(aside.getAttribute('data-split-count')).toBe('1')

  // Open a record in the right split from the table pane
  act(() => {
    window.dispatchEvent(
      new CustomEvent('biu:inspector-tab', {
        detail: { tabId: `${pages}::rec-1`, split: 'right', sourcePaneId: pages },
      }),
    )
  })
  expect(aside.getAttribute('data-split-count')).toBe('2')
  expect(view.getByTestId('inspector-split-branch-row')).toBeTruthy()
  expect(view.getByTestId(`inspector-tab-${pages}`)).toBeTruthy()
  expect(view.getByTestId(`inspector-tab-${pages}::rec-1`)).toBeTruthy()

  // Open another record in the right split from the left table pane -> reuses right split pane (still 2 panes)
  act(() => {
    window.dispatchEvent(
      new CustomEvent('biu:inspector-tab', {
        detail: { tabId: `${pages}::rec-2`, split: 'right', sourcePaneId: pages },
      }),
    )
  })
  expect(aside.getAttribute('data-split-count')).toBe('2')
  expect(view.getByTestId(`inspector-tab-${pages}::rec-2`)).toBeTruthy()

  // Open a record as a new tab in the left table pane (without split) -> stays in the left pane
  act(() => {
    window.dispatchEvent(
      new CustomEvent('biu:inspector-tab', {
        detail: { tabId: `${pages}::rec-3`, sourcePaneId: pages },
      }),
    )
  })
  expect(aside.getAttribute('data-split-count')).toBe('2')
  const leftLeaf = view.getByTestId(`inspector-tab-${pages}`).closest('[data-testid^="inspector-split-leaf-"]')
  expect(leftLeaf?.querySelector(`[data-testid="inspector-tab-${pages}::rec-3"]`)).toBeTruthy()
  localStorage.clear()
})

test('every split pane shows a direct close × button that closes the pane, and the last pane × closes the workbench', () => {
  localStorage.clear()
  setWorkbenchMode('follow')
  let workbenchClosed = 0
  const mockState = {
    sessionId: 's-close-x',
    sessions: [{ id: 's-close-x', title: 'Close X Agent' }],
    busySessions: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: { tab: 'database:/pages', opened: ['database:/pages'] },
  }
  const source = {
    subscribe: () => () => {},
    get: () => mockState,
    async patchInspector() {},
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
  }
  const slots = {
    subscribe: () => () => {},
    getVersion: () => 1,
    list: () => [entry('database:/pages', '页面'), entry('database:/tags', '标签')],
  }

  const view = render(
    <SessionInspector
      open
      width={640}
      onWidthChange={() => {}}
      onCloseWorkbench={() => {
        workbenchClosed += 1
      }}
      useSessionView={bindSessionView(source as unknown as SessionViewService)}
      sessionView={source as unknown as SessionViewService}
      slots={slots as unknown as SlotsService}
      renderSlot={() => null}
      collections={[{ path: '/pages' }, { path: '/tags' }]}
    />,
  )

  const aside = view.getByTestId('session-inspector')
  expect(aside.getAttribute('data-split-count')).toBe('1')
  expect(view.getByTestId('workbench-close')).toBeTruthy()

  // Split right -> 2 panes, both panes get a direct × close button (no workbench-close while split)
  fireEvent.click(view.getByTestId('inspector-pane-more'))
  fireEvent.click(view.getByTestId('inspector-split-right'))
  expect(aside.getAttribute('data-split-count')).toBe('2')
  const paneCloseButtons = view.container.querySelectorAll('[data-testid^="workbench-pane-close-"]')
  expect(paneCloseButtons.length).toBe(2)
  expect(view.queryByTestId('workbench-close')).toBeNull()

  // Clicking × on a split pane closes that pane (2 -> 1), NOT the whole workbench
  fireEvent.click(paneCloseButtons[1]!)
  expect(aside.getAttribute('data-split-count')).toBe('1')
  expect(workbenchClosed).toBe(0)

  // Now only 1 pane remains -> its × button closes the workbench
  fireEvent.click(view.getByTestId('workbench-close'))
  expect(workbenchClosed).toBe(1)
  localStorage.clear()
})

test('follow mode does not bounce URL back to stale sessionId while switching agents via sidebar link', async () => {
  localStorage.clear()
  setWorkbenchMode('follow')
  const navigated: Array<{ to: string; replace?: boolean }> = []
  let mockState = {
    sessionId: 's-1',
    sessions: [
      { id: 's-1', title: '代理 A', createdAt: 1, updatedAt: 1 },
      { id: 's-2', title: '代理 B', createdAt: 2, updatedAt: 2 },
    ],
    busySessions: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: { tab: '', opened: [] as string[] },
  }
  const listeners = new Set<() => void>()
  const source = {
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    get: () => mockState,
    async patchInspector() {},
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
  }
  const slots = {
    subscribe: () => () => {},
    getVersion: () => 1,
    list: () => [entry('database:/pages', '页面')],
  }

  const view = render(
    <SessionInspector
      open
      width={480}
      onWidthChange={() => {}}
      useSessionView={bindSessionView(source as unknown as SessionViewService)}
      sessionView={source as unknown as SessionViewService}
      slots={slots as unknown as SlotsService}
      renderSlot={() => null}
      collections={[{ path: '/pages' }]}
      locationPathname="/agents/s-1"
      onNavigate={(to, opts) => {
        navigated.push({ to, replace: opts?.replace })
      }}
    />,
  )

  await act(async () => {
    await Promise.resolve()
  })
  navigated.length = 0

  // Simulate clicking another agent in the left sidebar: URL updates to /agents/s-2
  // before parent AppShell's sessionView.applyRoute updates sessionId from s-1 to s-2.
  view.rerender(
    <SessionInspector
      open
      width={480}
      onWidthChange={() => {}}
      useSessionView={bindSessionView(source as unknown as SessionViewService)}
      sessionView={source as unknown as SessionViewService}
      slots={slots as unknown as SlotsService}
      renderSlot={() => null}
      collections={[{ path: '/pages' }]}
      locationPathname="/agents/s-2"
      onNavigate={(to, opts) => {
        navigated.push({ to, replace: opts?.replace })
      }}
    />,
  )

  await act(async () => {
    await Promise.resolve()
  })
  // Must NOT revert URL back to /agents/s-1
  expect(navigated).toEqual([])

  // Once sessionView catches up to s-2, follow mode canonicalizes to /agents/s-2/w/home and never bounces back to s-1
  act(() => {
    mockState = { ...mockState, sessionId: 's-2' }
    for (const fn of listeners) fn()
  })
  await act(async () => {
    await Promise.resolve()
  })
  expect(navigated.every((item) => item.to.startsWith('/agents/s-2'))).toBe(true)
  expect(navigated).toEqual([{ to: '/agents/s-2/w/home', replace: false }])
  localStorage.clear()
})

test('opening other tabs from 首页 keeps 首页 open and never triggers self-echo hydration loops', async () => {
  localStorage.clear()
  setWorkbenchMode('follow')
  let mockState = {
    sessionId: 's-home-keep',
    sessions: [{ id: 's-home-keep', title: 'Home Agent' }],
    busySessions: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: { tab: '', opened: [] as string[], pinned: [] as string[], dbPaths: {} as Record<string, string> },
  }
  const listeners = new Set<() => void>()
  let patchCount = 0
  const source = {
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    get: () => mockState,
    async patchInspector(_id: string, bind: { tab?: string; opened?: string[]; pinned?: string[]; dbPaths?: Record<string, string> }) {
      patchCount += 1
      mockState = {
        ...mockState,
        sessionInspector: {
          tab: bind.tab ?? '',
          opened: [...(bind.opened ?? [])],
          pinned: [...(bind.pinned ?? [])],
          dbPaths: { ...(bind.dbPaths ?? {}) },
        },
      }
      for (const fn of listeners) fn()
    },
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
  }
  const slots = {
    subscribe: () => () => {},
    getVersion: () => 1,
    list: () => [
      entry('database:/pages', '页面', true),
      entry('database:/tags', '标签'),
      entry('database:/mcp', 'MCP', true),
    ],
  }
  const useSessionView = bindSessionView(source as unknown as SessionViewService)
  const navHistory: string[] = []

  function RoutedWorkbench() {
    const [pathname, setPathname] = useState('/agents/s-home-keep/w/home')
    return (
      <SessionInspector
        open
        width={640}
        onWidthChange={() => {}}
        useSessionView={useSessionView}
        sessionView={source as unknown as SessionViewService}
        slots={slots as unknown as SlotsService}
        renderSlot={() => null}
        collections={[{ path: '/pages' }, { path: '/tags' }, { path: '/mcp' }]}
        locationPathname={pathname}
        onNavigate={(to) => {
          navHistory.push(to)
          setPathname(to)
        }}
      />
    )
  }

  const view = render(<RoutedWorkbench />)
  await act(async () => {
    await Promise.resolve()
  })

  // 1. Clicking a shortcut on 首页 opens the collection in a new tab WITHOUT closing 首页
  await act(async () => {
    fireEvent.click(view.getByTestId('inspector-empty-database:/pages'))
    await Promise.resolve()
  })
  expect(view.getByTestId('inspector-tab-catalog')).toBeTruthy()
  expect(view.container.querySelectorAll('.inspector-tabs [role="tab"]').length).toBe(2)

  // 2. Switch back to 首页 and open 数据目录 -> 首页 still stays open
  await act(async () => {
    fireEvent.click(view.getByTestId('inspector-tab-catalog').querySelector('button')!)
    await Promise.resolve()
  })
  await act(async () => {
    fireEvent.click(within(view.getByTestId('workbench-home-rail')).getByRole('button', { name: '目录' }))
    await Promise.resolve()
  })
  expect(view.getByTestId('inspector-tab-catalog')).toBeTruthy()
  expect(view.getByTestId('inspector-directory').className).toContain('is-active')
  expect(view.container.querySelectorAll('.inspector-tabs [role="tab"]').length).toBe(3)

  // 3. Switch back to 首页 and open a non-repeatable tab -> 首页 still stays open; revealing it again activates it without closing 首页
  await act(async () => {
    fireEvent.click(view.getByTestId('inspector-tab-catalog').querySelector('button')!)
    await Promise.resolve()
  })
  await act(async () => {
    fireEvent.click(view.getByTestId('inspector-empty-database:/tags'))
    await Promise.resolve()
  })
  expect(view.getByTestId('inspector-tab-catalog')).toBeTruthy()
  expect(view.getByTestId('inspector-tab-database:/tags')).toBeTruthy()

  await act(async () => {
    fireEvent.click(view.getByTestId('inspector-tab-catalog').querySelector('button')!)
    await Promise.resolve()
  })
  await act(async () => {
    window.dispatchEvent(new CustomEvent('biu:inspector-tab', { detail: 'database:/tags' }))
    await Promise.resolve()
  })
  expect(view.getByTestId('inspector-tab-catalog')).toBeTruthy()
  expect(view.getByTestId('inspector-tab-database:/tags').getAttribute('aria-selected')).toBe('true')

  // Guard: finite patchInspector & navigation counts (no update-depth loop)
  expect(patchCount).toBeLessThan(12)
  expect(navHistory.length).toBeLessThan(12)
  localStorage.clear()
})

test('left floating navigation rail stays visible across 主页, 数据目录, and collection view panes with live active state', async () => {
  localStorage.clear()
  setWorkbenchMode('follow')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/api/account/starred')) {
      return new Response(
        JSON.stringify({
          workspaceId: 'ws-1',
          starredRecords: [],
          starredViews: [{ path: '/pages', viewId: '__collection__', name: '页面' }],
          pinnedAgents: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ items: [], schema: { actions: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const state = {
    sessionId: 's-rail',
    sessions: [{ id: 's-rail', title: 'Rail Agent' }],
    busySessions: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: { tab: '', opened: [] as string[], dbPaths: {} },
  }
  const source = {
    subscribe: () => () => {},
    get: () => state,
    patchInspector: async () => {},
    clearInspectCall() {},
    ensureTrajectory() {},
    releaseTrajectory() {},
  }
  const slots = {
    subscribe: () => () => {},
    getVersion: () => 1,
    list: () => [
      entry('database:/pages', '页面', true),
      entry('database:/plugins', '插件', true),
    ],
  }

  const view = render(
    <SessionInspector
      open
      width={1100}
      onWidthChange={() => {}}
      useSessionView={bindSessionView(source as unknown as SessionViewService)}
      sessionView={source as unknown as SessionViewService}
      slots={slots as unknown as SlotsService}
      renderSlot={() => null}
    />,
  )

  // Flush starred fetch so pinned /pages icon mounts inside the rail
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

  // 1. On 主页: rail is visible and 主页 icon is active
  expect(view.getAllByTestId('workbench-home-rail').length).toBe(1)
  expect(view.getByTestId('workbench-home-nav-home').className).toContain('is-active')
  expect(view.getByTestId('workbench-home-nav-catalog').className).not.toContain('is-active')
  expect(view.getByTestId('workbench-home-rail-dir-pages')).toBeTruthy()

  // 2. Switch to 数据目录: rail remains visible and 目录 icon becomes active
  await act(async () => {
    fireEvent.click(view.getByTestId('workbench-home-nav-catalog'))
    await Promise.resolve()
  })
  expect(view.getByTestId('inspector-directory').className).toContain('is-active')
  expect(view.getByTestId('workbench-home-rail')).toBeTruthy()
  expect(view.getByTestId('workbench-home-nav-catalog').className).toContain('is-active')
  expect(view.getByTestId('workbench-home-nav-home').className).not.toContain('is-active')

  // 3. Open 页面 view from pinned rail icon: rail stays visible on the view pane and 页面 icon becomes active
  await act(async () => {
    fireEvent.click(view.getByTestId('workbench-home-rail-dir-pages'))
    await Promise.resolve()
  })
  expect(view.container.querySelector('[data-pane^="database:/pages"]')).toBeTruthy()
  expect(view.getByTestId('workbench-home-rail')).toBeTruthy()
  expect(view.getByTestId('workbench-home-rail-dir-pages').className).toContain('is-active')
  expect(view.getByTestId('workbench-home-nav-home').className).not.toContain('is-active')
  expect(view.getByTestId('workbench-home-nav-catalog').className).not.toContain('is-active')

  // 4. Click 主页 icon on the rail from the collection view -> switches back to 主页
  await act(async () => {
    fireEvent.click(view.getByTestId('workbench-home-nav-home'))
    await Promise.resolve()
  })
  expect(view.getByTestId('inspector-catalog').className).toContain('is-active')
  expect(view.getByTestId('workbench-home-nav-home').className).toContain('is-active')
  localStorage.clear()
})
