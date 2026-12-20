/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onAppEvent } from '@biu/web-client/app-events'
import { flushDeferredStorageWrites } from '@biu/web-client/client-storage'
import { resetWorkbenchClientIdForTests } from '@biu/web-session-view'
import type { WorkbenchAckPayload, WorkbenchCommand, WorkbenchLiveStatePayload } from '@biu/types/workbench'
import { registerShellDataBridge } from './data-bridge.ts'
import { reportInspectorCaption } from './inspector-captions.ts'
import {
  buildCurrentWorkbenchLayoutView,
  createWorkbenchLiveStateReporter,
  executeWorkbenchCommand,
  resetWorkbenchExecutorForTests,
  type WorkbenchExecutorHost,
} from './workbench-command-executor.ts'
import {
  WORKBENCH_CATALOG_TAB_ID,
  createWorkbenchLayoutStore,
} from './workbench-layout-store.ts'
import { createSingleLeaf, listLeaves, ROOT_LEAF_ID } from './workbench-split-tree.ts'
import {
  DEFAULT_CUSTOM_WORKBENCH_ID,
  createCustomWorkbench,
  getWorkbenchState,
  resetWorkbenchStoreForTests,
  setWorkbenchMode,
} from './workbench-store.ts'

function createTestHost(opts?: {
  open?: boolean
  agentId?: string | null
  allowedTabs?: string[]
  initialOpened?: string[]
  initialActive?: string
}) {
  const dbPaths: Record<string, string> = {}
  const unregisterBridge = registerShellDataBridge({
    getInspectorDbPath: (paneId) => (paneId ? dbPaths[paneId] : undefined),
    snapshotInspectorDbPaths: () => ({ ...dbPaths }),
    restoreInspectorDbPaths: (paths) => {
      for (const k of Object.keys(dbPaths)) delete dbPaths[k]
      Object.assign(dbPaths, paths ?? {})
    },
    subscribeInspectorDbPath: () => () => {},
  })

  const store = createWorkbenchLayoutStore({
    splitTree: createSingleLeaf(
      opts?.initialOpened ?? ['database:/pages::p1'],
      opts?.initialActive ?? 'database:/pages::p1',
      ROOT_LEAF_ID,
    ),
  })
  dbPaths['database:/pages::p1'] = '/database/pages/record/p1'

  const closedLog: string[] = []
  let openState = opts?.open ?? true
  const allowedTabs = opts?.allowedTabs ?? [
    'database:/pages',
    'database:/tasks',
    'terminal',
    'observability',
    'plugin:agent-pond',
    WORKBENCH_CATALOG_TAB_ID,
    'directory',
  ]

  const host: WorkbenchExecutorHost = {
    getLayoutStore: () => store,
    getOpen: () => openState,
    getAgentId: () => opts?.agentId ?? 'agent-1',
    getSessionLabel: () => '研发助手',
    getAllowedTabs: () => allowedTabs,
    getTabTitle: (windowId) => (windowId === 'catalog' ? '主页' : undefined),
    captureBind: () => {
      const s = store.getState()
      const focus = listLeaves(s.splitTree).find((l) => l.id === s.focusedLeafId) ?? listLeaves(s.splitTree)[0]
      return {
        tab: focus?.activeTab ?? '',
        opened: listLeaves(s.splitTree).flatMap((l) => l.opened),
        pinned: s.pinned,
        dbPaths: { ...dbPaths },
        splitTree: s.splitTree,
        focusedLeafId: s.focusedLeafId,
        ...(Object.keys(s.windowMeta).length > 0 ? { windowMeta: s.windowMeta } : {}),
      }
    },
    onCloseTabs: (removed) => closedLog.push(...removed),
  }

  return {
    host,
    store,
    dbPaths,
    closedLog,
    setOpen: (next: boolean) => {
      openState = next
    },
    cleanup: () => {
      unregisterBridge()
    },
  }
}

function makeCmd(op: WorkbenchCommand['op'], extra?: Partial<WorkbenchCommand>): WorkbenchCommand {
  return {
    commandId: extra?.commandId ?? `cmd-${Math.random().toString(36).slice(2, 8)}`,
    workspaceId: 'ws-1',
    targetClientId: extra?.targetClientId ?? 'web-client-primary',
    op,
    issuedAt: Date.now(),
    ...extra,
  }
}

describe('workbench-command-executor', () => {
  const cleanups: Array<() => void> = []

  beforeEach(() => {
    flushDeferredStorageWrites()
    window.localStorage.clear()
    resetWorkbenchStoreForTests()
    resetWorkbenchExecutorForTests()
    resetWorkbenchClientIdForTests('web-client-primary')
    setWorkbenchMode('follow')
  })

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.()
    flushDeferredStorageWrites()
    window.localStorage.clear()
    resetWorkbenchStoreForTests()
    resetWorkbenchExecutorForTests()
    resetWorkbenchClientIdForTests()
    vi.useRealTimers()
  })

  it('auto-opens collapsed workbench, opens records/collections/plugins/home/directory/observability with 4-direction splits, and sends semantic ACK', async () => {
    const fixture = createTestHost({ open: false })
    cleanups.push(fixture.cleanup)
    reportInspectorCaption('database:/pages::p1', { label: '项目规划' })

    let openEmitted = 0
    cleanups.push(
      onAppEvent('biu:workbench-open', () => {
        openEmitted += 1
        fixture.setOpen(true)
      }),
    )

    const acks: WorkbenchAckPayload[] = []
    const sendAck = async (ack: WorkbenchAckPayload) => {
      acks.push(ack)
    }

    // 1. Open record on right with ratio 0.4
    const r1 = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({
        action: 'open',
        target: { kind: 'record', path: '/pages/meeting-1' },
        placement: 'right',
        ratio: 0.4,
      }),
      { sendAck },
    )
    expect(openEmitted).toBe(1)
    expect(r1.ack?.ok).toBe(true)
    expect(r1.ack?.windowId).toMatch(/^database:\/pages::/)
    expect(fixture.dbPaths[r1.ack!.windowId!]).toBe('/database/pages/record/meeting-1')
    expect(r1.ack?.layout?.panes).toHaveLength(2)
    expect(r1.ack?.layout?.panes.map((p) => p.positionHint)).toEqual(['left', 'right'])
    expect(r1.ack?.layout?.panes[0]!.windows[0]!.title).toBe('项目规划')

    // 2. Open collection with viewId on bottom of right pane (using positionHint as relativeTo!)
    const r2 = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({
        action: 'open',
        target: { kind: 'collection', path: '/tasks', viewId: 'kanban' },
        placement: 'bottom',
        relativeTo: 'right',
        ratio: 0.35,
      }),
      { sendAck },
    )
    expect(r2.ack?.ok).toBe(true)
    expect(fixture.dbPaths[r2.ack!.windowId!]).toBe('/database/tasks/view/kanban')
    expect(r2.ack?.layout?.panes).toHaveLength(3)

    // 3. Open enabled plugin on left with pin=true
    const r3 = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({
        action: 'open',
        target: { kind: 'plugin', pluginId: 'agent-pond', params: { filter: 'active' } },
        placement: 'left',
        relativeTo: 'left',
        pin: true,
      }),
      { sendAck },
    )
    expect(r3.ack?.ok).toBe(true)
    expect(r3.ack?.windowId).toBe('plugin:agent-pond')
    expect(fixture.store.getState().pinned).toContain('plugin:agent-pond')
    expect(fixture.store.getState().windowMeta['plugin:agent-pond']).toEqual({ params: { filter: 'active' } })

    // 4. Opening an uninstalled plugin returns a clear actionable error
    const rMissing = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({
        action: 'open',
        target: { kind: 'plugin', pluginId: 'non-existent-plugin' },
        placement: 'tab',
      }),
      { sendAck },
    )
    expect(rMissing.ack?.ok).toBe(false)
    expect(rMissing.ack?.error).toContain('non-existent-plugin')

    // 5. Open observability with traceId + directory + home
    const rObs = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({
        action: 'open',
        target: { kind: 'observability', traceId: 'tr-99' },
        placement: 'tab',
      }),
      { sendAck },
    )
    expect(rObs.ack?.ok).toBe(true)
    expect(rObs.ack?.windowId).toBe('observability')

    const rDir = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'open', target: { kind: 'directory' }, placement: 'tab' }),
      { sendAck },
    )
    expect(rDir.ack?.ok).toBe(true)
    expect(rDir.ack?.windowId).toMatch(/^directory::/)

    const rHome = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'open', target: { kind: 'home' }, placement: 'tab' }),
      { sendAck },
    )
    expect(rHome.ack?.ok).toBe(true)
    expect(rHome.ack?.windowId).toBe('catalog')

    // 6. Reuse existing record when reuseExisting=true
    const rReuse = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({
        action: 'open',
        target: { kind: 'record', path: '/pages/meeting-1' },
        placement: 'tab',
        reuseExisting: true,
      }),
      { sendAck },
    )
    expect(rReuse.ack?.ok).toBe(true)
    expect(rReuse.ack?.windowId).toBe(r1.ack?.windowId)

    expect(acks).toHaveLength(8)
  })

  it('opens terminal via biu:open-terminal-tab callback without duplicating panes, and ignores non-matching targetClientId', async () => {
    const fixture = createTestHost()
    cleanups.push(fixture.cleanup)

    let terminalCalls = 0
    cleanups.push(
      onAppEvent('biu:open-terminal-tab', (raw) => {
        terminalCalls += 1
        const detail = raw as Record<string, unknown>
        const paneId = 'terminal::live-pty-1'
        fixture.store.getState().openTabWithPlacement(ROOT_LEAF_ID, paneId, (detail.split as 'right') ?? 'tab', {
          ratio: detail.ratio as number | undefined,
        })
        ;(detail.onOpened as ((id: string) => void) | undefined)?.(paneId)
      }),
    )

    const acks: WorkbenchAckPayload[] = []
    const sendAck = async (ack: WorkbenchAckPayload) => {
      acks.push(ack)
    }

    // Non-target tab MUST ignore command, not open terminal, and not double-ACK
    const ignored = await executeWorkbenchCommand(
      fixture.host,
      makeCmd(
        { action: 'open', target: { kind: 'terminal', cwd: '/repo' }, placement: 'right', ratio: 0.45 },
        { targetClientId: 'web-client-other' },
      ),
      { sendAck },
    )
    expect(ignored.ignored).toBe(true)
    expect(terminalCalls).toBe(0)
    expect(acks).toHaveLength(0)

    // Matching targetClientId executes and ACKs with the real terminal paneId
    const res = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'open', target: { kind: 'terminal', cwd: '/repo' }, placement: 'right', ratio: 0.45 }),
      { sendAck },
    )
    expect(res.ack?.ok).toBe(true)
    expect(terminalCalls).toBe(1)
    expect(res.ack?.windowId).toBe('terminal::live-pty-1')
    expect(res.ack?.layout?.panes).toHaveLength(2)
    expect(acks).toHaveLength(1)
  })

  it('executes focus, pin/unpin, move, resize, close, collapse_splits, and apply_layout', async () => {
    const fixture = createTestHost({
      initialOpened: ['database:/pages::p1', 'database:/tasks::t1'],
      initialActive: 'database:/pages::p1',
    })
    fixture.dbPaths['database:/tasks::t1'] = '/database/tasks'
    cleanups.push(fixture.cleanup)

    // Move tasks to right split
    const moved = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'move', windowId: 'database:/tasks::t1', placement: 'right', ratio: 0.4 }),
      { skipAck: true },
    )
    expect(moved.ack?.ok).toBe(true)
    expect(moved.ack?.layout?.panes).toHaveLength(2)

    // Resize branch via paneId
    const resized = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'resize', paneId: 'left', ratio: 0.35 }),
      { skipAck: true },
    )
    expect(resized.ack?.ok).toBe(true)
    expect(resized.ack?.layout?.splitTree.kind === 'split' ? resized.ack.layout.splitTree.ratio : 0).toBe(0.35)

    // Focus left pane by positionHint
    const focused = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'focus', paneId: 'left' }),
      { skipAck: true },
    )
    expect(focused.ack?.ok).toBe(true)
    expect(focused.ack?.windowId).toBe('database:/pages::p1')

    // Pin protects from close; unpin allows close
    await executeWorkbenchCommand(fixture.host, makeCmd({ action: 'pin', windowId: 'database:/tasks::t1' }), {
      skipAck: true,
    })
    const blockedClose = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'close', windowId: 'database:/tasks::t1' }),
      { skipAck: true },
    )
    expect(blockedClose.ack?.ok).toBe(false)

    await executeWorkbenchCommand(fixture.host, makeCmd({ action: 'unpin', windowId: 'database:/tasks::t1' }), {
      skipAck: true,
    })
    const closed = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'close', windowId: 'database:/tasks::t1' }),
      { skipAck: true },
    )
    expect(closed.ack?.ok).toBe(true)
    expect(fixture.closedLog).toContain('database:/tasks::t1')
    expect(closed.ack?.layout?.panes).toHaveLength(1)

    // Declarative apply_layout builds 3-pane layout atomically
    const applied = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({
        action: 'apply_layout',
        layout: {
          kind: 'split',
          direction: 'row',
          ratio: 0.55,
          first: { kind: 'leaf', focused: true, windows: [{ kind: 'record', path: '/pages/spec-1' }] },
          second: {
            kind: 'split',
            direction: 'column',
            ratio: 0.5,
            first: { kind: 'leaf', windows: [{ kind: 'terminal' }] },
            second: { kind: 'leaf', windows: [{ kind: 'observability' }] },
          },
        },
      }),
      { skipAck: true },
    )
    expect(applied.ack?.ok).toBe(true)
    expect(applied.ack?.layout?.panes).toHaveLength(3)
    expect(applied.ack?.layout?.panes.map((p) => p.positionHint)).toEqual(['left', 'top-right', 'bottom-right'])

    // Collapse all splits back to 1 pane
    const collapsed = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'collapse_splits' }),
      { skipAck: true },
    )
    expect(collapsed.ack?.ok).toBe(true)
    expect(collapsed.ack?.layout?.panes).toHaveLength(1)
  })

  it('handles Phase 2 multi-workbench commands (create/update/switch/set_mode/delete)', async () => {
    const fixture = createTestHost()
    cleanups.push(fixture.cleanup)

    const now = Date.now()
    const created = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({
        action: 'create_workbench',
        switchTo: true,
        workbench: {
          id: 'wb-dev',
          workspaceId: 'ws-1',
          name: '研发台',
          kind: 'coding',
          icon: '💻',
          bind: { tab: 'catalog', opened: ['catalog'] },
          createdAt: now,
          updatedAt: now,
        },
      }),
      { skipAck: true },
    )
    expect(created.ack?.ok).toBe(true)
    expect(getWorkbenchState().mode).toBe('independent')
    expect(getWorkbenchState().activeWorkbenchId).toBe('wb-dev')

    await executeWorkbenchCommand(
      fixture.host,
      makeCmd({
        action: 'update_workbench',
        workbench: {
          id: 'wb-dev',
          workspaceId: 'ws-1',
          name: '核心研发台',
          kind: 'coding',
          icon: '🛠️',
          bind: { tab: 'catalog', opened: ['catalog'] },
          createdAt: now,
          updatedAt: now + 100,
        },
      }),
      { skipAck: true },
    )
    expect(getWorkbenchState().workbenches.find((w) => w.id === 'wb-dev')?.name).toBe('核心研发台')

    await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'set_mode', mode: 'follow' }),
      { skipAck: true },
    )
    expect(getWorkbenchState().mode).toBe('follow')

    await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'switch_workbench', workbenchId: 'wb-dev' }),
      { skipAck: true },
    )
    expect(getWorkbenchState().mode).toBe('independent')
    expect(getWorkbenchState().activeWorkbenchId).toBe('wb-dev')

    await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'delete_workbench', workbenchId: 'wb-dev', fallbackWorkbenchId: DEFAULT_CUSTOM_WORKBENCH_ID }),
      { skipAck: true },
    )
    expect(getWorkbenchState().workbenches.some((w) => w.id === 'wb-dev')).toBe(false)
    expect(getWorkbenchState().activeWorkbenchId).toBe(DEFAULT_CUSTOM_WORKBENCH_ID)
  })

  it('synchronously hydrates target workbench bind on switch_workbench & cross-workbench ops, and omits bind when switching to follow mode', async () => {
    const fixture = createTestHost({
      initialOpened: ['database:/pages::follow-doc'],
      initialActive: 'database:/pages::follow-doc',
    })
    fixture.dbPaths['database:/pages::follow-doc'] = '/database/pages/record/follow-doc'
    cleanups.push(fixture.cleanup)

    const now = Date.now()
    // Seed a custom workbench with its own distinct bind (not switching yet)
    await executeWorkbenchCommand(
      fixture.host,
      makeCmd({
        action: 'create_workbench',
        switchTo: false,
        workbench: {
          id: 'wb-target',
          workspaceId: 'ws-1',
          name: '独立目标台',
          kind: 'writing',
          icon: '✍️',
          bind: {
            tab: 'database:/pages::wb-doc',
            opened: ['database:/pages::wb-doc'],
            dbPaths: { 'database:/pages::wb-doc': '/database/pages/record/wb-doc' },
          },
          createdAt: now,
          updatedAt: now,
        },
      }),
      { skipAck: true },
    )

    // 1. switch_workbench to wb-target must synchronously hydrate wb-target's layout & dbPaths into ACK (not follow-doc!)
    const switched = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'switch_workbench', workbenchId: 'wb-target' }),
      { skipAck: true },
    )
    expect(switched.ack?.ok).toBe(true)
    expect(switched.ack?.workbenchId).toBe('wb-target')
    expect(switched.ack?.bind?.opened).toEqual(['database:/pages::wb-doc'])
    expect(switched.ack?.bind?.dbPaths).toEqual({ 'database:/pages::wb-doc': '/database/pages/record/wb-doc' })
    expect(switched.ack?.layout?.panes[0]?.windows[0]?.windowId).toBe('database:/pages::wb-doc')

    // 2. set_mode to follow must omit bind from ACK so independent layout never overwrites agent follow bind
    const toFollow = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'set_mode', mode: 'follow' }),
      { skipAck: true },
    )
    expect(toFollow.ack?.ok).toBe(true)
    expect(toFollow.ack?.mode).toBe('follow')
    expect(toFollow.ack?.bind).toBeUndefined()

    // 3. Cross-workbench window op targeting wb-target hydrates wb-target first, then opens the new window
    const crossOpen = await executeWorkbenchCommand(
      fixture.host,
      makeCmd(
        { action: 'open', target: { kind: 'record', path: '/pages/added-in-target' }, placement: 'right' },
        { workbenchId: 'wb-target' },
      ),
      { skipAck: true },
    )
    expect(crossOpen.ack?.ok).toBe(true)
    expect(crossOpen.ack?.workbenchId).toBe('wb-target')
    expect(crossOpen.ack?.bind?.opened).toContain('database:/pages::wb-doc')
    expect(crossOpen.ack?.bind?.opened).not.toContain('database:/pages::follow-doc')
    expect(crossOpen.ack?.layout?.panes).toHaveLength(2)
  })

  it('debounces and deduplicates live-state reports via createWorkbenchLiveStateReporter', async () => {
    vi.useFakeTimers()
    const fixture = createTestHost()
    cleanups.push(fixture.cleanup)

    const sent: WorkbenchLiveStatePayload[] = []
    const reporter = createWorkbenchLiveStateReporter({
      debounceMs: 200,
      transport: async (payload) => {
        sent.push(payload)
      },
    })
    cleanups.push(() => reporter.dispose())

    // Rapid schedule calls collapse into 1 report
    reporter.schedule(fixture.host)
    reporter.schedule(fixture.host)
    reporter.schedule(fixture.host)
    await vi.advanceTimersByTimeAsync(250)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.clientId).toBe('web-client-primary')
    expect(sent[0]!.layout.panes).toHaveLength(1)

    // Identical layout does not re-send
    reporter.schedule(fixture.host)
    await vi.advanceTimersByTimeAsync(250)
    expect(sent).toHaveLength(1)

    // Mutating layout triggers a new report
    fixture.store.getState().openTabWithPlacement(ROOT_LEAF_ID, 'directory::d1', 'right')
    reporter.schedule(fixture.host)
    await vi.advanceTimersByTimeAsync(250)
    expect(sent).toHaveLength(2)
    expect(sent[1]!.layout.panes).toHaveLength(2)

    const view = buildCurrentWorkbenchLayoutView(fixture.host)
    expect(view.panes.map((p) => p.positionHint)).toEqual(['left', 'right'])
  })

  it('update_workbench broadcast never yanks user back to a previous workbench or mode (prevents 450ms ping-pong bounce)', async () => {
    const fixture = createTestHost()
    cleanups.push(fixture.cleanup)

    // User creates workbench B and switches to it (or switches to follow mode)
    const wbA = getWorkbenchState().workbenches[0]!
    const wbB = createCustomWorkbench({ name: 'Workspace B', kind: 'general', switchTo: true })
    expect(getWorkbenchState().mode).toBe('independent')
    expect(getWorkbenchState().activeWorkbenchId).toBe(wbB.id)

    // Delayed PATCH /api/workbenches/<wbA.id> echoes back via WS with { workbenchId: wbA.id, mode: 'independent' }
    const res1 = await executeWorkbenchCommand(
      fixture.host,
      makeCmd(
        {
          action: 'update_workbench',
          workbench: {
            id: wbA.id,
            workspaceId: 'ws-1',
            name: wbA.name,
            kind: wbA.kind,
            bind: {},
            createdAt: wbA.createdAt,
            updatedAt: Date.now() + 1000,
          },
        },
        { workbenchId: wbA.id, mode: 'independent' },
      ),
      { skipAck: true },
    )
    expect(res1.ack?.ok).toBe(true)
    expect(getWorkbenchState().activeWorkbenchId).toBe(wbB.id)

    // Also when user switched to follow mode, update_workbench for wbB must NOT yank back to independent
    setWorkbenchMode('follow')
    const res2 = await executeWorkbenchCommand(
      fixture.host,
      makeCmd(
        {
          action: 'update_workbench',
          workbench: {
            id: wbB.id,
            workspaceId: 'ws-1',
            name: wbB.name,
            kind: wbB.kind,
            bind: {},
            createdAt: wbB.createdAt,
            updatedAt: Date.now() + 2000,
          },
        },
        { workbenchId: wbB.id, mode: 'independent' },
      ),
      { skipAck: true },
    )
    expect(res2.ack?.ok).toBe(true)
    expect(getWorkbenchState().mode).toBe('follow')
  })
})
