import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { getActiveWorkspaceScope, registerWorkspaceCache } from '@biu/web-client/cache'
import { currentStorageWorkspaceId } from '@biu/web-client/client-storage'
import { stashPendingObservabilityTarget } from '@biu/web-diagnostics/target'
import { getWorkbenchClientId } from '@biu/web-session-view'
import type { SessionInspectorBind } from '@biu/types/session'
import {
  WORKBENCH_PRESETS,
  allOpenedTabs,
  areWorkbenchTargetsEquivalent,
  buildWorkbenchLayoutView,
  computePositionHints,
  findLeaf,
  findLeafByTab,
  formatWorkbenchSummary,
  listLeaves,
  workbenchTargetCollectionPath,
  workbenchTargetFromTabAndDbPath,
  workbenchTargetToDbPath,
  type WorkbenchAckPayload,
  type WorkbenchCommand,
  type WorkbenchLayoutView,
  type WorkbenchLiveStatePayload,
  type WorkbenchPlacement,
  type WorkbenchWindowTarget,
} from '@biu/types/workbench'
import {
  restoreInspectorDbPaths,
  snapshotInspectorDbPaths,
} from './data-bridge.ts'
import { getInspectorCaption } from './inspector-captions.ts'
import { nextRepeatableTabId, slotTabId } from './inspector-panels.ts'
import {
  WORKBENCH_CATALOG_TAB_ID,
  WORKBENCH_DIRECTORY_TAB_ID,
  sameSplitTree,
  type WorkbenchLayoutStore,
} from './workbench-layout-store.ts'
import {
  DEFAULT_CUSTOM_WORKBENCH_ID,
  applyRemoteWorkbenchDelete,
  applyRemoteWorkbenchUpsert,
  buildInspectorBindFromDeclarativeLayout,
  getCustomWorkbenchBind,
  getWorkbenchState,
  hasPendingLocalBindSync,
  runWithoutRemoteBindSync,
  selectCustomWorkbench,
  setWorkbenchMode,
  syncWorkbenchesFromServer,
} from './workbench-store.ts'
import {
  resolveHydratedWorkbenchLayout,
  sameDbPathMap,
  sameStringList,
  sameWindowMetaMap,
} from './workbench/layout-hydration.ts'

export interface WorkbenchExecutorHost {
  getLayoutStore: () => WorkbenchLayoutStore
  getOpen: () => boolean
  getAgentId: () => string | null
  getSessionLabel: () => string
  getAllowedTabs: () => string[]
  getTabTitle: (windowId: string) => string | undefined
  captureBind: () => SessionInspectorBind
  onCloseTabs?: (removed: string[]) => void
}

export interface ExecuteWorkbenchCommandResult {
  ignored?: boolean
  ack?: WorkbenchAckPayload
}

const MAX_QUEUED_COMMANDS = 12
let activeHost: WorkbenchExecutorHost | null = null
const queuedCommands: WorkbenchCommand[] = []
const liveReporterResetters = new Set<() => void>()

function clearWorkspaceTransientState(): void {
  queuedCommands.length = 0
  for (const reset of liveReporterResetters) {
    try {
      reset()
    } catch {
      /* isolate resetter errors */
    }
  }
}

registerWorkspaceCache('workbench-command-executor', clearWorkspaceTransientState)
onAppEvent('biu:workspace-switch', clearWorkspaceTransientState)

function isCommandForCurrentWorkspace(cmd: WorkbenchCommand): boolean {
  const activeWs = getActiveWorkspaceScope().trim() || currentStorageWorkspaceId().trim()
  if (!activeWs) return true
  const cmdWs = String(cmd.workspaceId ?? '').trim()
  if (!cmdWs) return true
  return cmdWs === activeWs
}

function isValidWorkbenchCommand(raw: unknown): raw is WorkbenchCommand {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  if (typeof rec.commandId !== 'string' || !rec.commandId.trim()) return false
  if (!rec.op || typeof rec.op !== 'object' || Array.isArray(rec.op)) return false
  if (typeof (rec.op as Record<string, unknown>).action !== 'string') return false
  return true
}

/** 根据当前前端工作台状态构造语义化 `WorkbenchLayoutView`（含实时标题与方位提示）。 */
export function buildCurrentWorkbenchLayoutView(host: WorkbenchExecutorHost): WorkbenchLayoutView {
  const wbState = getWorkbenchState()
  const mode = wbState.mode
  const agentId = host.getAgentId()
  const activeCustom =
    wbState.workbenches.find((w) => w.id === wbState.activeWorkbenchId) ?? wbState.workbenches[0]
  const workbenchId =
    mode === 'independent'
      ? (activeCustom?.id ?? DEFAULT_CUSTOM_WORKBENCH_ID)
      : agentId
        ? `agent:${agentId}`
        : 'follow'
  const name =
    mode === 'independent'
      ? (activeCustom?.name ?? 'Home')
      : (host.getSessionLabel().trim() || agentId || 'Agent')
  const kind = mode === 'independent' ? (activeCustom?.kind ?? 'general') : 'general'

  const bind = host.captureBind()
  const splitTree = host.getLayoutStore().getState().splitTree
  const titles: Record<string, string> = {}
  for (const windowId of allOpenedTabs(splitTree)) {
    const caption = getInspectorCaption(windowId)?.label?.trim()
    const tabTitle = host.getTabTitle(windowId)?.trim()
    const resolved = caption || tabTitle
    if (resolved) titles[windowId] = resolved
  }

  return buildWorkbenchLayoutView({
    workbenchId,
    mode,
    name,
    kind,
    bind,
    titles,
  })
}

export function buildCurrentWorkbenchLiveSummary(host: WorkbenchExecutorHost): {
  workbenchMode: 'follow' | 'independent'
  workbenchId: string
  workbenchOpen: boolean
  workbenchSummary: string
  layout: WorkbenchLayoutView
} {
  const layout = buildCurrentWorkbenchLayoutView(host)
  return {
    workbenchMode: layout.mode,
    workbenchId: layout.workbenchId,
    workbenchOpen: host.getOpen(),
    workbenchSummary: formatWorkbenchSummary(layout),
    layout,
  }
}

function resolveLeafIdByRef(layoutStore: WorkbenchLayoutStore, ref?: string): string | null {
  const state = layoutStore.getState()
  const tree = state.splitTree
  const trimmed = ref?.trim()
  if (trimmed) {
    const directLeaf = findLeaf(tree, trimmed)
    if (directLeaf) return directLeaf.id
    const byWindow = findLeafByTab(tree, trimmed)
    if (byWindow) return byWindow.id
    const hints = computePositionHints(tree)
    const lower = trimmed.toLowerCase()
    for (const [leafId, hint] of Object.entries(hints)) {
      if (hint.toLowerCase() === lower) return leafId
    }
    return null
  }
  return state.focusedLeafId || listLeaves(tree)[0]?.id || null
}

function findExistingWindowForTarget(
  layoutStore: WorkbenchLayoutStore,
  target: WorkbenchWindowTarget,
): string | null {
  const state = layoutStore.getState()
  const dbPaths = snapshotInspectorDbPaths()
  const windowMeta = state.windowMeta
  for (const windowId of allOpenedTabs(state.splitTree)) {
    const existingTarget = workbenchTargetFromTabAndDbPath(windowId, dbPaths[windowId], windowMeta[windowId])
    if (areWorkbenchTargetsEquivalent(existingTarget, target)) {
      return windowId
    }
  }
  return null
}

function openTerminalViaEvent(
  target: Extract<WorkbenchWindowTarget, { kind: 'terminal' }>,
  opts: {
    placement: WorkbenchPlacement
    sourcePaneId?: string
    ratio?: number
    focus: boolean
    pin: boolean
    reuseExisting: boolean
  },
): Promise<{ ok: true; paneId: string } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (res: { ok: true; paneId: string } | { ok: false; error: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(res)
    }

    const split =
      opts.placement === 'left' ||
      opts.placement === 'right' ||
      opts.placement === 'top' ||
      opts.placement === 'bottom'
        ? opts.placement
        : undefined

    const launcher = target.launcher && target.launcher !== 'shell' ? target.launcher : undefined
    const timeoutMs = target.agentId && launcher && launcher !== 'biu' ? 5000 : 600
    const timer = setTimeout(() => {
      finish({ ok: false, error: 'timeout' })
    }, timeoutMs)
    const detail: Record<string, unknown> = {
      mode: launcher ? 'interactive' : 'shell',
      ...(launcher ? { cliId: launcher } : {}),
      ...(target.agentId ? { agentId: target.agentId } : {}),
      ...(target.cwd ? { cwd: target.cwd } : {}),
      ...(target.terminalId ? { terminalId: target.terminalId } : {}),
      reuseExisting: opts.reuseExisting,
      ...(split ? { split } : {}),
      ...(opts.ratio !== undefined ? { ratio: opts.ratio } : {}),
      ...(opts.sourcePaneId ? { sourcePaneId: opts.sourcePaneId } : {}),
      focus: opts.focus,
      pin: opts.pin,
      onOpened: (paneId: string) => finish({ ok: true, paneId }),
      onError: (error: string) => finish({ ok: false, error }),
    }

    emitAppEvent('biu:open-terminal-tab', detail as never)
  })
}

async function sendCommandAck(
  ack: WorkbenchAckPayload,
  sendAckImpl?: (payload: WorkbenchAckPayload) => Promise<void>,
): Promise<void> {
  if (sendAckImpl) {
    await sendAckImpl(ack)
    return
  }
  if (typeof fetch !== 'function') return
  try {
    await apiFetch('/api/workbench/ack', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ack),
    })
  } catch {
    /* offline or test without server */
  }
}

function shouldAutoOpenWorkbench(action: WorkbenchCommand['op']['action'], op: WorkbenchCommand['op']): boolean {
  if (
    action === 'open' ||
    action === 'focus' ||
    action === 'move' ||
    action === 'apply_layout' ||
    action === 'switch_workbench' ||
    action === 'set_mode'
  ) {
    return true
  }
  if (action === 'create_workbench' && op.action === 'create_workbench' && op.switchTo) {
    return true
  }
  return false
}

function isMultiWorkbenchSyncAction(action: WorkbenchCommand['op']['action']): boolean {
  return (
    action === 'create_workbench' ||
    action === 'update_workbench' ||
    action === 'delete_workbench' ||
    action === 'sync_workbenches'
  )
}

function hydrateLayoutStoreForIndependentWorkbench(
  layoutStore: WorkbenchLayoutStore,
  workbenchId: string,
  explicitBind?: SessionInspectorBind,
): void {
  const bind = explicitBind ?? getCustomWorkbenchBind(workbenchId)
  const nextDbPaths = bind?.dbPaths ?? {}
  const dbPathsChanged = !sameDbPathMap(nextDbPaths, snapshotInspectorDbPaths())
  const hydrated = resolveHydratedWorkbenchLayout(bind, `independent:${workbenchId || DEFAULT_CUSTOM_WORKBENCH_ID}`)
  const curState = layoutStore.getState()
  const curOpened = allOpenedTabs(curState.splitTree)
  if (
    !dbPathsChanged &&
    sameSplitTree(curState.splitTree, hydrated.tree) &&
    curState.focusedLeafId === hydrated.focusedLeafId &&
    sameStringList(curOpened, hydrated.opened) &&
    sameStringList(curState.pinned, hydrated.pinned) &&
    sameWindowMetaMap(curState.windowMeta, hydrated.windowMeta)
  ) {
    return
  }
  runWithoutRemoteBindSync(() => {
    if (dbPathsChanged) {
      restoreInspectorDbPaths({ ...nextDbPaths })
    }
    layoutStore.getState().commitTree(hydrated.tree, hydrated.focusedLeafId, {
      pinned: hydrated.pinned,
      windowMeta: hydrated.windowMeta,
      emitOpened: true,
      persist: false,
    })
  })
}

/**
 * 执行单条 Host → Web 工作台编排指令，并向 Host 回传语义化 `WorkbenchAckPayload`。
 */
export async function executeWorkbenchCommand(
  host: WorkbenchExecutorHost,
  cmd: WorkbenchCommand,
  opts?: {
    sendAck?: (payload: WorkbenchAckPayload) => Promise<void>
    skipAck?: boolean
  },
): Promise<ExecuteWorkbenchCommandResult> {
  if (!isCommandForCurrentWorkspace(cmd)) {
    return { ignored: true }
  }

  const myClientId = getWorkbenchClientId()
  if (cmd.originClientId && cmd.originClientId === myClientId) {
    if (
      cmd.op.action === 'update_workbench' ||
      (cmd.requiresAck === false &&
        (cmd.op.action === 'create_workbench' || cmd.op.action === 'delete_workbench'))
    ) {
      return { ignored: true }
    }
  }

  const isTarget = !cmd.targetClientId || cmd.targetClientId === myClientId

  if (!isTarget) {
    // Non-target browser tabs only mirror multi-workbench metadata silently (never duplicate terminals or double-ACK)
    if (isMultiWorkbenchSyncAction(cmd.op.action)) {
      if (cmd.op.action === 'create_workbench') {
        applyRemoteWorkbenchUpsert(cmd.op.workbench, { switchTo: false })
      } else if (cmd.op.action === 'update_workbench') {
        const upserted = applyRemoteWorkbenchUpsert(cmd.op.workbench, { switchTo: false })
        const curWb = getWorkbenchState()
        if (
          upserted &&
          curWb.mode === 'independent' &&
          curWb.activeWorkbenchId === upserted.id &&
          cmd.op.workbench.bind &&
          !hasPendingLocalBindSync(upserted.id)
        ) {
          hydrateLayoutStoreForIndependentWorkbench(host.getLayoutStore(), upserted.id, upserted.bind)
        }
      } else if (cmd.op.action === 'delete_workbench') {
        applyRemoteWorkbenchDelete(cmd.op.workbenchId, cmd.op.fallbackWorkbenchId)
      } else if (cmd.op.action === 'sync_workbenches') {
        void syncWorkbenchesFromServer()
      }
    }
    return { ignored: true }
  }

  if (!host.getOpen() && shouldAutoOpenWorkbench(cmd.op.action, cmd.op)) {
    emitAppEvent('biu:workbench-open')
    emitAppEvent('biu:inspector-open')
  }

  const layoutStore = host.getLayoutStore()
  let switchedToFollow = false

  // Optional workbench/mode precondition on window-level commands only (NEVER on metadata sync actions
  // like `update_workbench`, otherwise a debounced PATCH echo forcibly yanks the user back to the
  // previous workbench/mode in an infinite 450ms ping-pong loop!).
  if (
    cmd.op.action !== 'switch_workbench' &&
    cmd.op.action !== 'set_mode' &&
    !isMultiWorkbenchSyncAction(cmd.op.action)
  ) {
    if (cmd.mode === 'follow' && getWorkbenchState().mode !== 'follow') {
      setWorkbenchMode('follow')
      switchedToFollow = true
    } else if (cmd.workbenchId) {
      if (cmd.workbenchId.startsWith('agent:')) {
        if (getWorkbenchState().mode !== 'follow') {
          setWorkbenchMode('follow')
          switchedToFollow = true
        }
      } else if (getWorkbenchState().workbenches.some((w) => w.id === cmd.workbenchId)) {
        const curWb = getWorkbenchState()
        if (curWb.mode !== 'independent' || curWb.activeWorkbenchId !== cmd.workbenchId) {
          selectCustomWorkbench(cmd.workbenchId)
          hydrateLayoutStoreForIndependentWorkbench(layoutStore, cmd.workbenchId)
        }
      }
    }
  }

  let ok = true
  let error: string | undefined
  let resultWindowId: string | undefined
  let resultPaneId: string | undefined

  try {
    const op = cmd.op
    switch (op.action) {
      case 'open': {
        const placement: WorkbenchPlacement = op.placement ?? 'tab'
        const focus = op.focus !== false
        const reuseExisting = op.reuseExisting !== false
        const pin = op.pin === true
        const ratio = op.ratio
        const curState = layoutStore.getState()
        const sourceLeafId =
          resolveLeafIdByRef(layoutStore, op.relativeTo) ??
          curState.focusedLeafId ??
          listLeaves(curState.splitTree)[0]!.id
        const sourceLeaf = findLeaf(curState.splitTree, sourceLeafId)

        if (op.target.kind === 'terminal' && typeof op.target.command === 'string' && op.target.command.trim().length > 0) {
          ok = false
          error = 'Arbitrary terminal command execution via workbench is forbidden.'
          break
        }

        if (reuseExisting) {
          const existingId = findExistingWindowForTarget(layoutStore, op.target)
          if (existingId) {
            if (placement === 'tab') {
              const owner = findLeafByTab(layoutStore.getState().splitTree, existingId)
              if (owner) {
                if (focus) layoutStore.getState().setTabInLeaf(owner.id, existingId)
                if (pin) layoutStore.getState().setPinTab(existingId, true)
                resultWindowId = existingId
                resultPaneId = owner.id
                break
              }
            } else {
              const res = layoutStore.getState().openTabWithPlacement(sourceLeafId, existingId, placement, {
                ratio,
                focus,
                pin,
                reuseExisting: true,
              })
              resultWindowId = existingId
              resultPaneId = res.leafId
              break
            }
          }
        }

        const target = op.target
        if (target.kind === 'home') {
          const opened = allOpenedTabs(layoutStore.getState().splitTree)
          const windowId =
            op.windowId ||
            (opened.includes(WORKBENCH_CATALOG_TAB_ID)
              ? nextRepeatableTabId(WORKBENCH_CATALOG_TAB_ID)
              : WORKBENCH_CATALOG_TAB_ID)
          const res = layoutStore.getState().openTabWithPlacement(sourceLeafId, windowId, placement, {
            ratio,
            focus,
            pin,
            reuseExisting,
          })
          resultWindowId = windowId
          resultPaneId = res.leafId
        } else if (target.kind === 'directory') {
          const windowId = op.windowId || nextRepeatableTabId(WORKBENCH_DIRECTORY_TAB_ID)
          const res = layoutStore.getState().openTabWithPlacement(sourceLeafId, windowId, placement, {
            ratio,
            focus,
            pin,
            reuseExisting,
            preserveEmptyHome: true,
          })
          resultWindowId = windowId
          resultPaneId = res.leafId
        } else if (target.kind === 'observability') {
          const allowed = host.getAllowedTabs()
          if (!allowed.includes('observability')) {
            ok = false
            error = 'Observability panel is not enabled or accessible for the current account.'
            break
          }
          if (target.traceId || target.tab) {
            stashPendingObservabilityTarget({
              ...(target.traceId ? { traceId: target.traceId } : {}),
              ...(target.tab ? { tab: target.tab as never } : {}),
            })
          }
          const windowId = op.windowId || 'observability'
          if (target.traceId || target.tab) {
            layoutStore.getState().setWindowMeta(windowId, {
              ...(target.traceId ? { traceId: target.traceId } : {}),
              ...(target.tab ? { tab: target.tab } : {}),
            })
          }
          const res = layoutStore.getState().openTabWithPlacement(sourceLeafId, windowId, placement, {
            ratio,
            focus,
            pin,
            reuseExisting,
            preserveEmptyHome: true,
          })
          resultWindowId = windowId
          resultPaneId = res.leafId
        } else if (target.kind === 'plugin') {
          const baseTabId = `plugin:${target.pluginId}`
          const allowed = host.getAllowedTabs()
          const matchedBase = allowed.includes(baseTabId)
            ? baseTabId
            : allowed.includes(target.pluginId)
              ? target.pluginId
              : null
          if (!matchedBase) {
            ok = false
            error = `Plugin "${target.pluginId}" is not installed or enabled.`
            break
          }
          const windowId = op.windowId || matchedBase
          if (target.params && Object.keys(target.params).length > 0) {
            layoutStore.getState().setWindowMeta(windowId, { params: { ...target.params } })
          }
          const res = layoutStore.getState().openTabWithPlacement(sourceLeafId, windowId, placement, {
            ratio,
            focus,
            pin,
            reuseExisting,
            preserveEmptyHome: true,
          })
          resultWindowId = windowId
          resultPaneId = res.leafId
        } else if (target.kind === 'record' || target.kind === 'collection') {
          const col = workbenchTargetCollectionPath(target)
          const dbPath = op.dbPath || workbenchTargetToDbPath(target)
          if (!col || !dbPath) {
            ok = false
            error = 'Invalid record or collection target path.'
            break
          }
          const baseTabId = `database:${col}`
          const windowId = op.windowId || nextRepeatableTabId(baseTabId)
          restoreInspectorDbPaths({ ...snapshotInspectorDbPaths(), [windowId]: dbPath })
          const res = layoutStore.getState().openTabWithPlacement(sourceLeafId, windowId, placement, {
            ratio,
            focus,
            pin,
            reuseExisting,
            preserveEmptyHome: true,
          })
          resultWindowId = windowId
          resultPaneId = res.leafId
        } else if (target.kind === 'terminal') {
          const termRes = await openTerminalViaEvent(target, {
            placement,
            sourcePaneId: sourceLeaf?.activeTab || undefined,
            ratio,
            focus,
            pin,
            reuseExisting,
          })
          if (termRes.ok) {
            const paneId = termRes.paneId
            const meta: Record<string, unknown> = {}
            if (target.terminalId) meta.terminalId = target.terminalId
            if (target.agentId) meta.agentId = target.agentId
            if (target.cwd) meta.cwd = target.cwd
            if (target.launcher) meta.launcher = target.launcher
            if (Object.keys(meta).length > 0) {
              layoutStore.getState().setWindowMeta(paneId, meta)
            }
            // If placement was 'replace' or tab wasn't landed yet, ensure placement in layoutStore
            const curOwner = findLeafByTab(layoutStore.getState().splitTree, paneId)
            if (placement === 'replace' || !curOwner) {
              const placed = layoutStore.getState().openTabWithPlacement(sourceLeafId, paneId, placement, {
                ratio,
                focus,
                pin,
                reuseExisting: true,
                preserveEmptyHome: true,
              })
              resultPaneId = placed.leafId
            } else {
              resultPaneId = curOwner.id
            }
            resultWindowId = paneId
          } else if (termRes.error === 'timeout' && host.getAllowedTabs().includes('terminal')) {
            // Fallback when terminal slot is registered directly (e.g. lightweight harness without core-terminal listener)
            const sessionId =
              target.terminalId?.trim() || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
            const windowId = op.windowId || `terminal::${sessionId}`
            const meta: Record<string, unknown> = { terminalId: sessionId }
            if (target.agentId) meta.agentId = target.agentId
            if (target.cwd) meta.cwd = target.cwd
            if (target.launcher) meta.launcher = target.launcher
            layoutStore.getState().setWindowMeta(windowId, meta)
            const placed = layoutStore.getState().openTabWithPlacement(sourceLeafId, windowId, placement, {
              ratio,
              focus,
              pin,
              reuseExisting,
              preserveEmptyHome: true,
            })
            resultWindowId = windowId
            resultPaneId = placed.leafId
          } else {
            ok = false
            error = termRes.error === 'timeout' ? 'Terminal is not available in this environment.' : termRes.error
          }
        }
        break
      }

      case 'focus': {
        const state = layoutStore.getState()
        if (op.windowId) {
          const owner = findLeafByTab(state.splitTree, op.windowId)
          if (!owner) {
            ok = false
            error = `Window "${op.windowId}" not found.`
            break
          }
          layoutStore.getState().setTabInLeaf(owner.id, op.windowId)
          resultWindowId = op.windowId
          resultPaneId = owner.id
        } else if (op.paneId) {
          const targetLeafId = resolveLeafIdByRef(layoutStore, op.paneId)
          const leaf = targetLeafId ? findLeaf(state.splitTree, targetLeafId) : null
          if (!leaf) {
            ok = false
            error = `Pane "${op.paneId}" not found.`
            break
          }
          layoutStore.getState().setTabInLeaf(leaf.id, leaf.activeTab)
          resultPaneId = leaf.id
          resultWindowId = leaf.activeTab || undefined
        } else {
          ok = false
          error = 'Either windowId or paneId must be provided to focus.'
        }
        break
      }

      case 'close': {
        const state = layoutStore.getState()
        if (op.closeOthers) {
          let keepId = op.windowId || ''
          if (!keepId && op.paneId) {
            const targetLeafId = resolveLeafIdByRef(layoutStore, op.paneId)
            if (!targetLeafId) {
              ok = false
              error = `Pane "${op.paneId}" not found.`
              break
            }
            keepId = findLeaf(state.splitTree, targetLeafId)?.activeTab || ''
          } else if (!keepId) {
            keepId = findLeaf(state.splitTree, state.focusedLeafId)?.activeTab || ''
          }
          const owner = keepId ? findLeafByTab(state.splitTree, keepId) : null
          if (!owner || !keepId) {
            ok = false
            error = 'No target window found for closeOthers.'
            break
          }
          const res = layoutStore.getState().closeOtherTabsInLeaf(owner.id, keepId)
          if (res?.removed.length) host.onCloseTabs?.(res.removed)
          resultPaneId = owner.id
          resultWindowId = keepId
        } else if (op.windowId) {
          if (state.pinned.includes(op.windowId)) {
            ok = false
            error = `Window "${op.windowId}" is pinned; unpin it before closing.`
            break
          }
          if (!findLeafByTab(state.splitTree, op.windowId)) {
            ok = false
            error = `Window "${op.windowId}" not found.`
            break
          }
          const res = layoutStore.getState().closeTab(op.windowId)
          if (res?.removed.length) host.onCloseTabs?.(res.removed)
          resultPaneId = res?.snapshot.focusedLeafId
          resultWindowId = res?.snapshot.activeTab || undefined
        } else if (op.paneId) {
          const leafId = resolveLeafIdByRef(layoutStore, op.paneId)
          if (!leafId || !findLeaf(state.splitTree, leafId)) {
            ok = false
            error = `Pane "${op.paneId}" not found.`
            break
          }
          const res = layoutStore.getState().closeLeaf(leafId)
          if (res.removedTabs.length) host.onCloseTabs?.(res.removedTabs)
          resultPaneId = res.snapshot.focusedLeafId
          resultWindowId = res.snapshot.activeTab || undefined
        } else {
          const focused = findLeaf(state.splitTree, state.focusedLeafId) ?? listLeaves(state.splitTree)[0]
          const active = focused?.activeTab
          if (!active) {
            ok = false
            error = 'No active window to close.'
            break
          }
          if (state.pinned.includes(active)) {
            ok = false
            error = `Window "${active}" is pinned; unpin it before closing.`
            break
          }
          const res = layoutStore.getState().closeTab(active)
          if (res?.removed.length) host.onCloseTabs?.(res.removed)
          resultPaneId = res?.snapshot.focusedLeafId
          resultWindowId = res?.snapshot.activeTab || undefined
        }
        break
      }

      case 'move': {
        let targetPaneId: string
        if (op.targetPaneId) {
          const resolved = resolveLeafIdByRef(layoutStore, op.targetPaneId)
          if (!resolved) {
            ok = false
            error = `Pane "${op.targetPaneId}" not found.`
            break
          }
          targetPaneId = resolved
        } else {
          targetPaneId = layoutStore.getState().focusedLeafId
        }
        const snap = layoutStore
          .getState()
          .moveTabWithPlacement(op.windowId, op.placement, targetPaneId, { ratio: op.ratio })
        if (!snap) {
          ok = false
          error = `Window "${op.windowId}" not found.`
          break
        }
        resultWindowId = op.windowId
        resultPaneId = snap.focusedLeafId
        break
      }

      case 'pin':
      case 'unpin': {
        const snap = layoutStore.getState().setPinTab(op.windowId, op.action === 'pin')
        if (!snap) {
          ok = false
          error = `Window "${op.windowId}" not found.`
          break
        }
        resultWindowId = op.windowId
        resultPaneId = findLeafByTab(snap.tree, op.windowId)?.id
        break
      }

      case 'resize': {
        let paneId: string | undefined
        if (op.paneId) {
          const resolved = resolveLeafIdByRef(layoutStore, op.paneId)
          if (!resolved) {
            ok = false
            error = `Pane "${op.paneId}" not found.`
            break
          }
          paneId = resolved
        }
        const snap = layoutStore.getState().resizeBranch({ branchId: op.branchId, paneId }, op.ratio)
        if (!snap) {
          ok = false
          error = 'No split branch found to resize.'
          break
        }
        resultPaneId = paneId ?? snap.focusedLeafId
        break
      }

      case 'collapse_splits': {
        const snap = layoutStore.getState().collapseSplits()
        resultPaneId = snap.focusedLeafId
        resultWindowId = snap.activeTab || undefined
        break
      }

      case 'apply_layout': {
        const bind = buildInspectorBindFromDeclarativeLayout(op.layout)
        // Validate any plugin windows referenced in the declarative layout
        const allowed = host.getAllowedTabs()
        const missingPlugins: string[] = []
        for (const id of bind.opened ?? []) {
          const base = slotTabId(id)
          if (base.startsWith('plugin:') && !allowed.includes(base) && !allowed.includes(base.slice('plugin:'.length))) {
            missingPlugins.push(base.slice('plugin:'.length))
          }
        }
        if (missingPlugins.length > 0) {
          ok = false
          error = `Plugin(s) not installed or enabled: ${missingPlugins.join(', ')}`
          break
        }
        if (bind.dbPaths) {
          restoreInspectorDbPaths({ ...snapshotInspectorDbPaths(), ...bind.dbPaths })
        }
        if (bind.splitTree) {
          const snap = layoutStore.getState().commitTree(bind.splitTree, bind.focusedLeafId, {
            pinned: [],
            windowMeta: bind.windowMeta ?? {},
            emitOpened: true,
            persist: true,
          })
          resultPaneId = snap.focusedLeafId
          resultWindowId = snap.activeTab || undefined
        }
        break
      }

      case 'switch_workbench': {
        if (op.mode === 'follow' || (op.workbenchId && op.workbenchId.startsWith('agent:'))) {
          if (getWorkbenchState().mode !== 'follow') switchedToFollow = true
          setWorkbenchMode('follow')
        } else if (op.workbenchId) {
          let exists = getWorkbenchState().workbenches.some((w) => w.id === op.workbenchId)
          if (!exists) {
            await syncWorkbenchesFromServer()
            exists = getWorkbenchState().workbenches.some((w) => w.id === op.workbenchId)
          }
          if (!exists) {
            ok = false
            error = `Workbench "${op.workbenchId}" not found.`
            break
          }
          const prevWb = getWorkbenchState()
          selectCustomWorkbench(op.workbenchId)
          if (prevWb.mode !== 'independent' || prevWb.activeWorkbenchId !== op.workbenchId) {
            hydrateLayoutStoreForIndependentWorkbench(layoutStore, op.workbenchId)
          }
        } else if (op.mode === 'independent') {
          const prevWb = getWorkbenchState()
          setWorkbenchMode('independent')
          const nextId = getWorkbenchState().activeWorkbenchId
          if (prevWb.mode !== 'independent') {
            hydrateLayoutStoreForIndependentWorkbench(layoutStore, nextId)
          }
        } else {
          ok = false
          error = 'Either workbenchId or mode must be provided.'
        }
        break
      }

      case 'set_mode': {
        if (op.mode === 'follow') {
          if (getWorkbenchState().mode !== 'follow') switchedToFollow = true
          setWorkbenchMode('follow')
        } else if (op.mode === 'independent' && op.workbenchId) {
          const prevWb = getWorkbenchState()
          if (prevWb.workbenches.some((w) => w.id === op.workbenchId)) {
            selectCustomWorkbench(op.workbenchId)
            if (prevWb.mode !== 'independent' || prevWb.activeWorkbenchId !== op.workbenchId) {
              hydrateLayoutStoreForIndependentWorkbench(layoutStore, op.workbenchId)
            }
          } else {
            setWorkbenchMode('independent')
            if (prevWb.mode !== 'independent') {
              hydrateLayoutStoreForIndependentWorkbench(layoutStore, getWorkbenchState().activeWorkbenchId)
            }
          }
        } else {
          const prevWb = getWorkbenchState()
          setWorkbenchMode(op.mode)
          if (op.mode === 'independent' && prevWb.mode !== 'independent') {
            hydrateLayoutStoreForIndependentWorkbench(layoutStore, getWorkbenchState().activeWorkbenchId)
          }
        }
        break
      }

      case 'create_workbench': {
        const upserted = applyRemoteWorkbenchUpsert(op.workbench, { switchTo: op.switchTo })
        if (!upserted) {
          ok = false
          error = 'Invalid workbench payload.'
          break
        }
        if (op.switchTo) {
          hydrateLayoutStoreForIndependentWorkbench(layoutStore, upserted.id, upserted.bind)
        }
        break
      }

      case 'update_workbench': {
        const upserted = applyRemoteWorkbenchUpsert(op.workbench, { switchTo: false })
        if (!upserted) {
          ok = false
          error = 'Invalid workbench payload.'
          break
        }
        const curWb = getWorkbenchState()
        if (
          curWb.mode === 'independent' &&
          curWb.activeWorkbenchId === upserted.id &&
          op.workbench.bind &&
          !hasPendingLocalBindSync(upserted.id)
        ) {
          hydrateLayoutStoreForIndependentWorkbench(layoutStore, upserted.id, upserted.bind)
        }
        break
      }

      case 'delete_workbench': {
        const prevActive = getWorkbenchState().activeWorkbenchId
        const prevMode = getWorkbenchState().mode
        const removed = applyRemoteWorkbenchDelete(op.workbenchId, op.fallbackWorkbenchId)
        if (!removed) {
          ok = false
          error = `Workbench "${op.workbenchId}" not found.`
          break
        }
        const nextActive = getWorkbenchState().activeWorkbenchId
        if (prevMode === 'independent' && prevActive === op.workbenchId && nextActive !== prevActive) {
          hydrateLayoutStoreForIndependentWorkbench(layoutStore, nextActive)
        }
        break
      }

      case 'sync_workbenches': {
        await syncWorkbenchesFromServer()
        if (op.mode === 'follow') {
          if (getWorkbenchState().mode !== 'follow') switchedToFollow = true
          setWorkbenchMode('follow')
        } else if (op.activeWorkbenchId) {
          const prevWb = getWorkbenchState()
          selectCustomWorkbench(op.activeWorkbenchId)
          if (prevWb.mode !== 'independent' || prevWb.activeWorkbenchId !== op.activeWorkbenchId) {
            hydrateLayoutStoreForIndependentWorkbench(layoutStore, op.activeWorkbenchId)
          }
        }
        break
      }
    }
  } catch (err) {
    ok = false
    error = err instanceof Error ? err.message : String(err)
  }

  const layout = buildCurrentWorkbenchLayoutView(host)
  const omitBind =
    switchedToFollow &&
    (cmd.op.action === 'switch_workbench' || cmd.op.action === 'set_mode' || cmd.op.action === 'sync_workbenches')
  const bind = omitBind ? undefined : host.captureBind()
  const ack: WorkbenchAckPayload = {
    commandId: cmd.commandId,
    clientId: myClientId,
    ok,
    ...(error ? { error } : {}),
    ...(resultWindowId ? { windowId: resultWindowId } : {}),
    ...(resultPaneId ? { paneId: resultPaneId } : {}),
    workbenchId: layout.workbenchId,
    mode: layout.mode,
    layout,
    ...(bind ? { bind } : {}),
  }

  if (!opts?.skipAck && cmd.requiresAck !== false) {
    await sendCommandAck(ack, opts?.sendAck)
  }

  return { ack }
}

/** 供 `SnapshotService` 在收到 WS `type === 'workbench'` 消息时直接转发。 */
export function handleIncomingWorkbenchWsMessage(payload: unknown): void {
  if (!isValidWorkbenchCommand(payload)) return
  if (!isCommandForCurrentWorkspace(payload)) return
  if (!activeHost) {
    if (queuedCommands.length < MAX_QUEUED_COMMANDS) {
      queuedCommands.push(payload)
    }
    return
  }
  void executeWorkbenchCommand(activeHost, payload)
}

/** 注册当前活动的工作台执行宿主（由 `<Workbench>` 挂载时调用），并立即回放冷启动期间排队的指令。 */
export function registerWorkbenchExecutorHost(host: WorkbenchExecutorHost): () => void {
  activeHost = host
  if (queuedCommands.length > 0) {
    const pending = queuedCommands.splice(0, queuedCommands.length)
    for (const cmd of pending) {
      if (isCommandForCurrentWorkspace(cmd)) {
        void executeWorkbenchCommand(host, cmd)
      }
    }
  }
  return () => {
    if (activeHost === host) {
      activeHost = null
    }
  }
}

export function resetWorkbenchExecutorForTests(): void {
  activeHost = null
  clearWorkspaceTransientState()
}

/**
 * 创建防抖的实时工作台状态上报器（`PUT /api/workbench/live-state`），
 * 自动对相同快照去重并吞掉离线/未认证网络异常。
 */
export function createWorkbenchLiveStateReporter(opts?: {
  debounceMs?: number
  transport?: (payload: WorkbenchLiveStatePayload) => Promise<void>
}) {
  const debounceMs = opts?.debounceMs ?? 300
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastDigest = ''
  let disposed = false

  const resetDigest = () => {
    lastDigest = ''
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
  liveReporterResetters.add(resetDigest)

  const flush = async (host: WorkbenchExecutorHost) => {
    if (disposed) return
    const layout = buildCurrentWorkbenchLayoutView(host)
    const bind = host.captureBind()
    const agentId = host.getAgentId()
    const payload: WorkbenchLiveStatePayload = {
      clientId: getWorkbenchClientId(),
      ...(agentId ? { agentId } : {}),
      workbenchOpen: host.getOpen(),
      mode: layout.mode,
      workbenchId: layout.workbenchId,
      layout,
      bind,
      updatedAt: Date.now(),
    }
    const { updatedAt: _omit, ...comparable } = payload
    const digest = JSON.stringify(comparable)
    if (digest === lastDigest) return
    lastDigest = digest

    if (opts?.transport) {
      try {
        await opts.transport(payload)
      } catch {
        /* ignore */
      }
      return
    }
    if (typeof fetch !== 'function') return
    try {
      await apiFetch('/api/workbench/live-state', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
    } catch {
      /* offline or test */
    }
  }

  return {
    schedule(host: WorkbenchExecutorHost) {
      if (disposed) return
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        void flush(host)
      }, debounceMs)
    },
    flushNow(host: WorkbenchExecutorHost) {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      return flush(host)
    },
    resetDigest,
    dispose() {
      disposed = true
      liveReporterResetters.delete(resetDigest)
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}

export { WORKBENCH_PRESETS }
