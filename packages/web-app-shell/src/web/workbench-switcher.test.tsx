/** @vitest-environment jsdom */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { flushDeferredStorageWrites } from '@biu/web-client/client-storage'
import { bindSessionView, type SessionViewService } from '@biu/web-session-view'
import type { SessionInspectorBind } from '@biu/types/session'
import type { SlotsService } from '@biu/web-slots'
import type { SlotEntry, SlotProps } from '@biu/types/slots'
import { Workbench } from './workbench.tsx'
import { createSingleLeaf, isSplitTree, listLeaves, splitLeaf } from './workbench-split-tree.ts'
import {
  DEFAULT_CUSTOM_WORKBENCH_ID,
  createCustomWorkbench,
  deleteCustomWorkbench,
  getWorkbenchState,
  resetWorkbenchStoreForTests,
  setWorkbenchMode,
  syncWorkbenchesFromServer,
} from './workbench-store.ts'
import { resolveHydratedWorkbenchLayout } from './workbench/layout-hydration.ts'

function Pane({ paneId }: SlotProps) {
  return <article data-pane={String(paneId ?? '')}>Pane {String(paneId ?? '')}</article>
}

function makeSlotEntry(id: string, label: string): SlotEntry {
  return {
    id,
    name: 'workbench-tabs',
    order: 1,
    Component: Pane,
    props: () => ({
      tabId: id,
      tabLabel: label,
      repeatable: true,
      requiresSession: false,
    }),
    children: [],
  }
}

function renderWorkbenchFixture(initialBind?: SessionInspectorBind) {
  const patched: Array<{ id: string; bind: SessionInspectorBind }> = []
  let state = {
    agentId: 's-1',
    sessions: [{ id: 's-1', title: '研发助手', eventCount: 2, updatedAt: 1700000001000 }],
    busyAgents: {},
    focusCallId: null,
    inspectorReady: true,
    sessionInspector: initialBind ?? { tab: 'database:/pages::1', opened: ['database:/pages::1'] },
  }
  const listeners = new Set<() => void>()
  const source = {
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    get: () => state,
    async patchInspector(id: string, bind: SessionInspectorBind) {
      patched.push({ id, bind })
      state = { ...state, sessionInspector: bind }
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
      makeSlotEntry('database:/pages', '页面'),
      makeSlotEntry('terminal', '终端'),
      makeSlotEntry('observability', '可观测性'),
    ],
  }
  const useSessionView = bindSessionView(source as unknown as SessionViewService)
  const view = render(
    <Workbench
      open
      width={640}
      onWidthChange={() => {}}
      useSessionView={useSessionView}
      sessionView={source as unknown as SessionViewService}
      slots={slots as unknown as SlotsService}
      renderSlot={() => null}
    />,
  )
  return { view, patched }
}

describe('Top-Bar Multi-Workbench Switcher UI, Persistence V2, and Server Sync', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    HTMLElement.prototype.scrollIntoView = () => {}
    flushDeferredStorageWrites()
    window.localStorage.clear()
    resetWorkbenchStoreForTests()
    setWorkbenchMode('follow')
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
    flushDeferredStorageWrites()
    window.localStorage.clear()
    resetWorkbenchStoreForTests()
  })

  it('switches between follow mode and custom workbenches, creates preset workbench, saves current layout, renames inline, and deletes non-default workbenches', async () => {
    // Mock offline/no-op fetch so background CRUD sync never fails tests, and track URLs
    const fetchedUrls: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      fetchedUrls.push(url)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const { view } = renderWorkbenchFixture()

    // Initial state: follow mode — icon-only switcher trigger shows current Agent mascot without text label
    expect(view.queryByTestId('inspector-mode-toggle')).toBeNull()
    const trigger = view.getByTestId('workbench-switcher-trigger')
    expect(trigger.getAttribute('data-mode')).toBe('follow')
    expect(trigger.textContent?.trim()).toBe('')
    expect(trigger.getAttribute('title')).toBe('研发助手')
    expect(trigger.getAttribute('data-workbench-name')).toBe('研发助手')
    expect(trigger.querySelector('.sidebar-mascot')).toBeTruthy()

    // Open popover — first follow-mode item also displays current Agent mascot + name
    fireEvent.click(trigger)
    expect(view.getByTestId('workbench-switcher-popover')).toBeTruthy()
    const followRow = view.getByTestId('workbench-switcher-follow')
    expect(followRow.textContent).toContain('研发助手')
    expect(followRow.querySelector('.sidebar-mascot')).toBeTruthy()
    // Default workbench cannot be deleted
    expect(view.queryByTestId(`workbench-switcher-delete-${DEFAULT_CUSTOM_WORKBENCH_ID}`)).toBeNull()

    // 1. Create a new "研发" (coding) workbench from preset
    fireEvent.click(view.getByTestId('workbench-switcher-new'))
    fireEvent.change(view.getByTestId('workbench-switcher-create-name'), { target: { value: '前端研发台' } })
    await act(async () => {
      fireEvent.click(view.getByTestId('workbench-preset-coding'))
      await Promise.resolve()
    })

    const stateAfterCreate = getWorkbenchState()
    expect(stateAfterCreate.mode).toBe('independent')
    const codingWb = stateAfterCreate.workbenches.find((w) => w.name === '前端研发台')
    expect(codingWb).toBeTruthy()
    expect(codingWb?.kind).toBe('coding')
    // Coding preset seeds a 2-pane split layout (/pages + terminal)
    expect(codingWb?.bind?.splitTree && isSplitTree(codingWb.bind.splitTree)).toBe(true)
    const independentTrigger = view.getByTestId('workbench-switcher-trigger')
    expect(independentTrigger.getAttribute('title')).toBe('前端研发台')
    expect(independentTrigger.getAttribute('data-workbench-name')).toBe('前端研发台')
    expect(independentTrigger.querySelector('.workbench-switcher-pill-label')).toBeNull()
    expect(independentTrigger.textContent).not.toContain('前端研发台')
    expect(independentTrigger.querySelector('.workbench-switcher-pill-icon')).toBeTruthy()

    // 1b. Change workbench icon via RecordEmojiBoard (emoji + SVG icon + clear back to default)
    fireEvent.click(independentTrigger)
    fireEvent.click(view.getByTestId(`workbench-switcher-icon-${codingWb!.id}`))
    await waitFor(() => {
      expect(document.body.querySelector('.biu-icon-board')).toBeTruthy()
    })
    const rocketCell = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.biu-icon-board-cell')).find(
      (btn) => btn.textContent?.includes('🚀'),
    )
    expect(rocketCell).toBeTruthy()
    fireEvent.click(rocketCell!)
    expect(getWorkbenchState().workbenches.find((w) => w.id === codingWb!.id)?.icon).toBe('🚀')
    expect(view.getByTestId('workbench-switcher-trigger').textContent).toContain('🚀')
    // Popover remains open after picking an icon so the user can continue managing workbenches
    expect(view.getByTestId('workbench-switcher-popover')).toBeTruthy()

    // Pick a colored SVG icon from the Icons tab and verify RecordIconView renders SVG in the icon-only trigger
    fireEvent.click(view.getByTestId(`workbench-switcher-icon-${codingWb!.id}`))
    await waitFor(() => {
      expect(document.body.querySelector('.biu-icon-board')).toBeTruthy()
    })
    const boardTabs = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.biu-icon-board-tab'))
    expect(boardTabs.length).toBeGreaterThanOrEqual(2)
    fireEvent.click(boardTabs[1]!)
    const firstSvgCell = document.body.querySelector<HTMLButtonElement>('.biu-icon-board-grid.is-icons .biu-icon-board-cell')
    expect(firstSvgCell).toBeTruthy()
    fireEvent.click(firstSvgCell!)
    const updatedIcon = getWorkbenchState().workbenches.find((w) => w.id === codingWb!.id)?.icon ?? ''
    expect(updatedIcon.startsWith('icon:')).toBe(true)
    expect(view.getByTestId('workbench-switcher-trigger').querySelector('.workbench-switcher-pill-icon svg')).toBeTruthy()

    // Upload a custom avatar image: must NOT call FSDB /api/db/file/hash?path=/workbenches/... and should persist inline data URL
    fireEvent.click(view.getByTestId(`workbench-switcher-icon-${codingWb!.id}`))
    await waitFor(() => {
      expect(document.body.querySelector('.biu-icon-board')).toBeTruthy()
    })
    const tabsForAvatar = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.biu-icon-board-tab'))
    expect(tabsForAvatar.length).toBeGreaterThanOrEqual(3)
    fireEvent.click(tabsForAvatar[2]!)
    const fileInput = document.body.querySelector<HTMLInputElement>('.biu-icon-board-dropzone input[type="file"]')
    expect(fileInput).toBeTruthy()
    const fakePng = new File([new Uint8Array([137, 80, 78, 71])], 'bench-avatar.png', { type: 'image/png' })
    await act(async () => {
      fireEvent.change(fileInput!, { target: { files: [fakePng] } })
    })
    await waitFor(() => {
      const iconAfterUpload = getWorkbenchState().workbenches.find((w) => w.id === codingWb!.id)?.icon ?? ''
      expect(iconAfterUpload.startsWith('img:data:image/')).toBe(true)
    })
    expect(fetchedUrls.some((url) => url.includes('/api/db/file/') && url.includes('workbenches'))).toBe(false)
    // Close popover before next step
    fireEvent.click(view.getByTestId('workbench-switcher-trigger'))

    // 2. Re-open popover and save current layout as another workbench
    fireEvent.click(view.getByTestId('workbench-switcher-trigger'))
    fireEvent.click(view.getByTestId('workbench-switcher-save-current'))
    fireEvent.change(view.getByTestId('workbench-switcher-save-input'), { target: { value: '我的备份布局' } })
    await act(async () => {
      fireEvent.click(view.getByTestId('workbench-switcher-save-confirm'))
      await Promise.resolve()
    })
    const savedWb = getWorkbenchState().workbenches.find((w) => w.name === '我的备份布局')
    expect(savedWb).toBeTruthy()
    expect(savedWb?.bind?.splitTree && listLeaves(savedWb.bind.splitTree).length).toBe(2)

    // 3. Inline rename the saved workbench
    fireEvent.click(view.getByTestId('workbench-switcher-trigger'))
    fireEvent.click(view.getByTestId(`workbench-switcher-rename-${savedWb!.id}`))
    const renameInput = view.getByTestId('workbench-switcher-rename-input')
    fireEvent.change(renameInput, { target: { value: '日常主工作台' } })
    fireEvent.keyDown(renameInput, { key: 'Enter' })
    expect(getWorkbenchState().workbenches.find((w) => w.id === savedWb!.id)?.name).toBe('日常主工作台')

    // 4. Delete the renamed workbench -> falls back cleanly
    fireEvent.click(view.getByTestId(`workbench-switcher-delete-${savedWb!.id}`))
    expect(getWorkbenchState().workbenches.some((w) => w.id === savedWb!.id)).toBe(false)

    // 5. Switch back to follow mode
    fireEvent.click(view.getByTestId('workbench-switcher-follow'))
    expect(getWorkbenchState().mode).toBe('follow')
    expect(view.getByTestId('workbench-switcher-trigger').getAttribute('data-mode')).toBe('follow')
  })

  it('persists and hydrates SessionInspectorBind V2 (splitTree, focusedLeafId, windowMeta) while staying backward-compatible with legacy binds', async () => {
    const root = createSingleLeaf(['database:/pages::1'], 'database:/pages::1', 'leaf-left')
    const { tree: splitTree, newLeafId } = splitLeaf(root, 'leaf-left', 'row', 'terminal::t1', 'after', 0.6)
    const v2Bind: SessionInspectorBind = {
      tab: 'terminal::t1',
      opened: ['database:/pages::1', 'terminal::t1'],
      pinned: ['database:/pages::1'],
      dbPaths: { 'database:/pages::1': '/database/pages/record/r1' },
      splitTree,
      focusedLeafId: newLeafId,
      windowMeta: { 'terminal::t1': { cwd: '/workspace' } },
    }

    // Hydrates V2 splitTree, focusedLeafId, and windowMeta directly without needing localStorage splitTree
    const hydrated = resolveHydratedWorkbenchLayout(v2Bind, 'follow:s-1')
    expect(isSplitTree(hydrated.tree)).toBe(true)
    expect(hydrated.focusedLeafId).toBe(newLeafId)
    expect(hydrated.windowMeta).toEqual({ 'terminal::t1': { cwd: '/workspace' } })

    // Rendering Workbench with V2 bind restores 2 split panes immediately and patches V2 splitTree back on changes
    const { view, patched } = renderWorkbenchFixture(v2Bind)
    expect(view.getByTestId('session-inspector').getAttribute('data-split-count')).toBe('2')

    // Allow initial hydration microtask to complete before mutating tabs
    await act(async () => {
      await Promise.resolve()
    })

    await act(async () => {
      window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: 'observability' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(patched.length).toBeGreaterThan(0)
    const lastBind = patched.at(-1)!.bind
    expect(lastBind.splitTree).toBeTruthy()
    expect(lastBind.focusedLeafId).toBeTruthy()
    expect(lastBind.windowMeta).toEqual({ 'terminal::t1': { cwd: '/workspace' } })

    // Legacy bind without splitTree falls back cleanly to single leaf
    const legacyHydrated = resolveHydratedWorkbenchLayout(
      { tab: 'database:/pages::1', opened: ['database:/pages::1'] },
      'follow:legacy-agent',
    )
    expect(isSplitTree(legacyHydrated.tree)).toBe(false)
    expect(legacyHydrated.opened).toEqual(['database:/pages::1'])
  })

  it('syncs workbenches with /api/workbenches, auto-migrates legacy localStorage workbenches, and falls back gracefully offline', async () => {
    // Seed a legacy local workbench before syncing with server
    const legacyLocal = createCustomWorkbench({
      id: 'wb-legacy-local',
      name: '本地旧工作台',
      kind: 'writing',
      switchTo: false,
    })

    const postedBodies: Array<Record<string, unknown>> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (url.includes('/api/workbenches') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            workbenches: [
              {
                id: 'default',
                name: '主页',
                kind: 'general',
                icon: '🏠',
                createdAt: 1000,
                updatedAt: 1000,
              },
              {
                id: 'wb-cloud',
                name: '云端调研台',
                kind: 'research',
                icon: '🔬',
                createdAt: 2000,
                updatedAt: 2000,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/workbenches') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>
        postedBodies.push(body)
        return new Response(
          JSON.stringify({
            workbench: {
              ...body,
              createdAt: 3000,
              updatedAt: 3000,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const synced = await syncWorkbenchesFromServer()
    // Cloud workbench is loaded AND legacy local workbench was auto-migrated via POST
    expect(synced.some((w) => w.id === 'wb-cloud')).toBe(true)
    expect(synced.some((w) => w.id === legacyLocal.id)).toBe(true)
    expect(postedBodies.some((b) => b.id === 'wb-legacy-local')).toBe(true)

    // Guard: default workbench cannot be deleted via store API
    expect(deleteCustomWorkbench(DEFAULT_CUSTOM_WORKBENCH_ID)).toBe(false)

    // Offline fallback: network error keeps local workbenches intact without throwing
    globalThis.fetch = vi.fn(async () => {
      throw new Error('offline')
    }) as typeof fetch
    const offline = await syncWorkbenchesFromServer()
    expect(offline.length).toBeGreaterThanOrEqual(2)
  })
})
