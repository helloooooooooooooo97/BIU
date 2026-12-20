/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { setActiveWorkspaceScope } from '@biu/web-client/cache'
import { flushDeferredStorageWrites } from '@biu/web-client/client-storage'
import { resetWorkbenchClientIdForTests } from '@biu/web-session-view'
import type { WorkbenchAckPayload, WorkbenchCommand, WorkbenchLiveStatePayload } from '@biu/types/workbench'
import { registerShellDataBridge } from './data-bridge.ts'
import { reportInspectorCaption } from './inspector-captions.ts'
import {
  buildCurrentWorkbenchLayoutView,
  createWorkbenchLiveStateReporter,
  executeWorkbenchCommand,
  handleIncomingWorkbenchWsMessage,
  registerWorkbenchExecutorHost,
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
  applyRemoteWorkbenchUpsert,
  createCustomWorkbench,
  getWorkbenchState,
  resetWorkbenchStoreForTests,
  selectCustomWorkbench,
  setWorkbenchMode,
  syncWorkbenchesFromServer,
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
    setActiveWorkspaceScope('')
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

  it('prevents N-tab ACK storm when requiresAck:false, skips originClientId echo, and hydrates active independent workbench from non-origin update_workbench without ping-pong', async () => {
    const fixture = createTestHost({
      initialOpened: ['database:/pages::old-doc'],
      initialActive: 'database:/pages::old-doc',
    })
    fixture.dbPaths['database:/pages::old-doc'] = '/database/pages/record/old-doc'
    cleanups.push(fixture.cleanup)

    let persistCommits = 0
    fixture.store.getState().setCommitListener((_snap, meta) => {
      if (meta.persist) persistCommits += 1
    })

    const wb = createCustomWorkbench({ name: 'Shared Bench', kind: 'general', switchTo: true })
    selectCustomWorkbench(wb.id)
    expect(getWorkbenchState().mode).toBe('independent')
    expect(getWorkbenchState().activeWorkbenchId).toBe(wb.id)

    const acks: WorkbenchAckPayload[] = []
    const sendAck = async (ack: WorkbenchAckPayload) => {
      acks.push(ack)
    }

    // 1. Echo from own originClientId is ignored (no hydration, no ACK)
    const echoRes = await executeWorkbenchCommand(
      fixture.host,
      makeCmd(
        {
          action: 'update_workbench',
          workbench: {
            id: wb.id,
            workspaceId: 'ws-1',
            name: 'Echoed Name',
            kind: 'general',
            revision: 2,
            bind: {
              tab: 'database:/pages::echo-doc',
              opened: ['database:/pages::echo-doc'],
              dbPaths: { 'database:/pages::echo-doc': '/database/pages/record/echo-doc' },
            },
            createdAt: wb.createdAt,
            updatedAt: Date.now() + 100,
          },
        },
        {
          targetClientId: undefined,
          originClientId: 'web-client-primary',
          requiresAck: false,
        },
      ),
      { sendAck },
    )
    expect(echoRes.ignored).toBe(true)
    expect(acks).toHaveLength(0)
    expect(fixture.store.getState().splitTree).toBeTruthy()
    expect(listLeaves(fixture.store.getState().splitTree)[0]?.opened).toEqual(['database:/pages::old-doc'])

    // 2. Non-origin update_workbench with requiresAck:false hydrates layoutStore cleanly without persist ping-pong or ACK
    const remoteRes = await executeWorkbenchCommand(
      fixture.host,
      makeCmd(
        {
          action: 'update_workbench',
          workbench: {
            id: wb.id,
            workspaceId: 'ws-1',
            name: 'Updated By Tab B',
            kind: 'general',
            revision: 3,
            bind: {
              tab: 'database:/pages::remote-doc',
              opened: ['database:/pages::remote-doc'],
              dbPaths: { 'database:/pages::remote-doc': '/database/pages/record/remote-doc' },
            },
            createdAt: wb.createdAt,
            updatedAt: Date.now() + 200,
          },
        },
        {
          targetClientId: undefined,
          originClientId: 'web-client-tab-B',
          requiresAck: false,
        },
      ),
      { sendAck },
    )
    expect(remoteRes.ack?.ok).toBe(true)
    expect(acks).toHaveLength(0) // NO ACK storm!
    expect(persistCommits).toBe(0) // NO persist ping-pong!
    expect(listLeaves(fixture.store.getState().splitTree)[0]?.opened).toEqual(['database:/pages::remote-doc'])
    expect(fixture.dbPaths['database:/pages::remote-doc']).toBe('/database/pages/record/remote-doc')
    expect(getWorkbenchState().workbenches.find((w) => w.id === wb.id)?.name).toBe('Updated By Tab B')
  })

  it('rejects unknown/stale paneId on close, closeOthers, focus, move, and resize without harming the active pane', async () => {
    const fixture = createTestHost({
      initialOpened: ['database:/pages::p1', 'database:/tasks::t1'],
      initialActive: 'database:/pages::p1',
    })
    cleanups.push(fixture.cleanup)

    const staleClose = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'close', paneId: 'stale-leaf-999' }),
      { skipAck: true },
    )
    expect(staleClose.ack?.ok).toBe(false)
    expect(staleClose.ack?.error).toContain('stale-leaf-999')
    expect(fixture.closedLog).toHaveLength(0)
    expect(listLeaves(fixture.store.getState().splitTree)[0]?.opened).toEqual([
      'database:/pages::p1',
      'database:/tasks::t1',
    ])

    const staleCloseOthers = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'close', paneId: 'stale-leaf-999', closeOthers: true }),
      { skipAck: true },
    )
    expect(staleCloseOthers.ack?.ok).toBe(false)
    expect(listLeaves(fixture.store.getState().splitTree)[0]?.opened).toHaveLength(2)

    const staleFocus = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'focus', paneId: 'stale-leaf-999' }),
      { skipAck: true },
    )
    expect(staleFocus.ack?.ok).toBe(false)

    const staleMove = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({
        action: 'move',
        windowId: 'database:/tasks::t1',
        placement: 'right',
        targetPaneId: 'stale-leaf-999',
      }),
      { skipAck: true },
    )
    expect(staleMove.ack?.ok).toBe(false)
    expect(listLeaves(fixture.store.getState().splitTree)).toHaveLength(1)

    const staleResize = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'resize', paneId: 'stale-leaf-999', ratio: 0.4 }),
      { skipAck: true },
    )
    expect(staleResize.ack?.ok).toBe(false)

    // Defense in depth: terminal command injection is also refused on the Web executor side
    const evilTerm = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'open', target: { kind: 'terminal', command: 'echo pwn' } }),
      { skipAck: true },
    )
    expect(evilTerm.ack?.ok).toBe(false)
    expect(evilTerm.ack?.error).toMatch(/forbidden/i)
  })

  it('drops cross-workspace WS commands and clears queuedCommands + reporter digest on workspace switch', async () => {
    vi.useFakeTimers()
    const fixture = createTestHost()
    cleanups.push(fixture.cleanup)

    setActiveWorkspaceScope('ws-A')

    // 1. Cross-workspace command is ignored directly
    const wrongWs = await executeWorkbenchCommand(
      fixture.host,
      makeCmd({ action: 'open', target: { kind: 'directory' } }, { workspaceId: 'ws-B' }),
      { skipAck: true },
    )
    expect(wrongWs.ignored).toBe(true)

    // 2. Queued commands from ws-A are dropped when switching to ws-B before host mounts
    handleIncomingWorkbenchWsMessage(
      makeCmd({ action: 'open', target: { kind: 'directory' } }, { workspaceId: 'ws-A', requiresAck: false }),
    )
    setActiveWorkspaceScope('ws-B')
    const unregister = registerWorkbenchExecutorHost(fixture.host)
    cleanups.push(unregister)
    await Promise.resolve()
    expect(listLeaves(fixture.store.getState().splitTree)[0]?.opened).toEqual(['database:/pages::p1'])

    // 3. Live-state reporter resets lastDigest on workspace switch so identical layout re-reports to the new workspace
    const sent: WorkbenchLiveStatePayload[] = []
    const reporter = createWorkbenchLiveStateReporter({
      debounceMs: 100,
      transport: async (payload) => {
        sent.push(payload)
      },
    })
    cleanups.push(() => reporter.dispose())

    reporter.schedule(fixture.host)
    await vi.advanceTimersByTimeAsync(150)
    expect(sent).toHaveLength(1)

    // Without workspace switch, identical layout is deduplicated
    reporter.schedule(fixture.host)
    await vi.advanceTimersByTimeAsync(150)
    expect(sent).toHaveLength(1)

    // After workspace switch, digest is cleared so the layout reports to the new workspace
    emitAppEvent('biu:workspace-switch', { workspaceId: 'ws-C' })
    reporter.schedule(fixture.host)
    await vi.advanceTimersByTimeAsync(150)
    expect(sent).toHaveLength(2)
  })

  it('prevents zombie workbench resurrection via persisted migration marker and avoids clock-skew loss via revision', async () => {
    const origFetch = globalThis.fetch
    cleanups.push(() => {
      globalThis.fetch = origFetch
    })

    // Seed initial server with default + wb-temp
    let serverWorkbenches: Array<Record<string, unknown>> = [
      { id: 'default', name: '主页', kind: 'general', revision: 1, createdAt: 1000, updatedAt: 1000, bind: {} },
      { id: 'wb-temp', name: '临时台', kind: 'custom', revision: 1, createdAt: 1500, updatedAt: 1500, bind: {} },
    ]
    const postCalls: Array<Record<string, unknown>> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (url.includes('/api/workbenches') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ workbenches: serverWorkbenches }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/workbenches') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>
        postCalls.push(body)
        return new Response(JSON.stringify({ workbench: { ...body, revision: 1, createdAt: 2000, updatedAt: 2000 } }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    // First sync writes persisted legacyMigrated marker and caches wb-temp in localStorage
    const first = await syncWorkbenchesFromServer()
    expect(first.some((w) => w.id === 'wb-temp')).toBe(true)
    flushDeferredStorageWrites()

    // Another tab deletes wb-temp on the server
    serverWorkbenches = serverWorkbenches.filter((w) => w.id !== 'wb-temp')

    // Simulate reload / workspace switch reset (in-memory state cleared, localStorage still has stale wb-temp + persisted marker)
    resetWorkbenchStoreForTests()
    expect(getWorkbenchState().workbenches.some((w) => w.id === 'wb-temp')).toBe(true)

    const second = await syncWorkbenchesFromServer()
    // wb-temp MUST NOT be re-POSTed / resurrected!
    expect(postCalls).toHaveLength(0)
    expect(second.some((w) => w.id === 'wb-temp')).toBe(false)

    // Clock-skew immunity: even if local updatedAt is 60s ahead of server clock, remote update with higher revision applies!
    const skewedLocal = applyRemoteWorkbenchUpsert({
      id: 'wb-skew',
      workspaceId: 'ws-1',
      name: 'Skew Bench',
      kind: 'general',
      revision: 2,
      bind: { tab: 'catalog', opened: ['catalog'] },
      createdAt: 1000,
      updatedAt: Date.now() + 60_000,
    })
    expect(skewedLocal?.revision).toBe(2)

    // Newer server revision (3) with EARLIER wall-clock timestamp MUST NOT be dropped
    const applied = applyRemoteWorkbenchUpsert({
      id: 'wb-skew',
      workspaceId: 'ws-1',
      name: 'Skew Bench Updated',
      kind: 'general',
      revision: 3,
      bind: { tab: 'directory', opened: ['directory'] },
      createdAt: 1000,
      updatedAt: 5000,
    })
    expect(applied?.name).toBe('Skew Bench Updated')
    expect(applied?.bind?.opened).toEqual(['directory'])

    // Stale out-of-order revision (2 < 3) IS dropped
    const stale = applyRemoteWorkbenchUpsert({
      id: 'wb-skew',
      workspaceId: 'ws-1',
      name: 'Stale Name',
      kind: 'general',
      revision: 2,
      bind: { tab: 'catalog', opened: ['catalog'] },
      createdAt: 1000,
      updatedAt: Date.now() + 120_000,
    })
    expect(stale?.name).toBe('Skew Bench Updated')
    expect(stale?.revision).toBe(3)
  })
})
