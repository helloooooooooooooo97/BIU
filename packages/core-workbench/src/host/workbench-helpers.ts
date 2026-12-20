import { randomBytes } from 'node:crypto'
import { normalizeInspectorBind, type SessionInspectorBind } from '@biu/types/session'
import {
  allOpenedTabs,
  areWorkbenchTargetsEquivalent,
  buildSplitTreeFromDeclarativeLayout,
  clampSplitRatio,
  closeLeafInTree,
  closeTabInTree,
  collapseToSingleLeaf,
  computePositionHints,
  createSingleLeaf,
  findLeaf,
  findLeafByTab,
  findParentBranchForLeaf,
  listLeaves,
  moveTabToLeaf,
  moveTabToSplitEdge,
  normalizeSplitTree,
  normalizeWorkbenchWindowTarget,
  openTabWithPlacement,
  ROOT_LEAF_ID,
  setLeafActiveTab,
  setSplitRatio,
  workbenchTargetCollectionPath,
  workbenchTargetFromTabAndDbPath,
  workbenchTargetToDbPath,
  type DeclarativeLayoutNode,
  type SplitNode,
  type WorkbenchCommandOp,
  type WorkbenchPlacement,
  type WorkbenchWindowTarget,
} from '@biu/types/workbench'

export interface MaterializedWindow {
  windowId: string
  dbPath?: string
  windowMeta?: Record<string, unknown>
}

export function randomSuffix(): string {
  return randomBytes(3).toString('hex')
}

export function materializeWindowTarget(
  target: WorkbenchWindowTarget,
  usedWindowIds: ReadonlySet<string> = new Set(),
  preferredWindowId?: string,
): MaterializedWindow {
  const pickUnique = (base: string, alwaysSuffix = false): string => {
    if (preferredWindowId && !usedWindowIds.has(preferredWindowId)) return preferredWindowId
    if (!alwaysSuffix && !usedWindowIds.has(base)) return base
    let candidate = `${base}::${randomSuffix()}`
    while (usedWindowIds.has(candidate)) {
      candidate = `${base}::${randomSuffix()}`
    }
    return candidate
  }

  switch (target.kind) {
    case 'home':
      return { windowId: pickUnique('catalog') }
    case 'directory':
      return { windowId: pickUnique('directory') }
    case 'observability': {
      const meta: Record<string, unknown> = {}
      if (target.traceId) meta.traceId = target.traceId
      if (target.tab) meta.tab = target.tab
      return {
        windowId: pickUnique('observability'),
        ...(Object.keys(meta).length ? { windowMeta: meta } : {}),
      }
    }
    case 'terminal': {
      const explicitId = target.terminalId?.trim()
      const explicitWindowId = explicitId ? `terminal::${explicitId}` : ''
      const windowId =
        preferredWindowId && !usedWindowIds.has(preferredWindowId)
          ? preferredWindowId
          : explicitWindowId && !usedWindowIds.has(explicitWindowId)
            ? explicitWindowId
            : pickUnique('terminal', true)
      const meta: Record<string, unknown> = {}
      if (explicitId) meta.terminalId = explicitId
      if (target.agentId) meta.agentId = target.agentId
      if (target.cwd) meta.cwd = target.cwd
      if (target.launcher) meta.launcher = target.launcher
      return {
        windowId,
        ...(Object.keys(meta).length ? { windowMeta: meta } : {}),
      }
    }
    case 'plugin': {
      const base = `plugin:${target.pluginId}`
      const meta: Record<string, unknown> = {}
      if (target.params && Object.keys(target.params).length) meta.params = { ...target.params }
      return {
        windowId: pickUnique(base),
        ...(Object.keys(meta).length ? { windowMeta: meta } : {}),
      }
    }
    case 'collection': {
      const col = target.path.startsWith('/') ? target.path : `/${target.path}`
      const base = `database:${col}`
      const dbPath = workbenchTargetToDbPath(target) ?? `/database/${col.replace(/^\/+/, '')}`
      return {
        windowId: pickUnique(base),
        dbPath,
      }
    }
    case 'record': {
      const col = workbenchTargetCollectionPath(target) ?? '/pages'
      const base = `database:${col}`
      const dbPath = workbenchTargetToDbPath(target) ?? `/database/${col.replace(/^\/+/, '')}`
      return {
        windowId: pickUnique(base, true),
        dbPath,
      }
    }
  }
}

export function normalizeDeclarativeLayout(
  raw: unknown,
  depth = 0,
): DeclarativeLayoutNode<WorkbenchWindowTarget> | null {
  if (depth > 16 || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (rec.kind === 'leaf') {
    const rawWindows = Array.isArray(rec.windows) ? rec.windows : []
    const windows: WorkbenchWindowTarget[] = []
    for (const item of rawWindows) {
      const target = normalizeWorkbenchWindowTarget(item)
      if (target) windows.push(target)
    }
    if (!windows.length) return null
    const activeIndex =
      typeof rec.activeIndex === 'number' && Number.isInteger(rec.activeIndex) && rec.activeIndex >= 0
        ? rec.activeIndex
        : undefined
    return {
      kind: 'leaf',
      ...(typeof rec.id === 'string' && rec.id.trim() ? { id: rec.id.trim().slice(0, 80) } : {}),
      windows,
      ...(activeIndex !== undefined ? { activeIndex } : {}),
      ...(rec.focused === true ? { focused: true } : {}),
    }
  }
  if (rec.kind === 'split') {
    const first = normalizeDeclarativeLayout(rec.first, depth + 1)
    const second = normalizeDeclarativeLayout(rec.second, depth + 1)
    if (!first || !second) return null
    const direction = rec.direction === 'column' ? 'column' : 'row'
    const ratio = typeof rec.ratio === 'number' && Number.isFinite(rec.ratio) ? clampSplitRatio(rec.ratio) : undefined
    return {
      kind: 'split',
      ...(typeof rec.id === 'string' && rec.id.trim() ? { id: rec.id.trim().slice(0, 80) } : {}),
      direction,
      ...(ratio !== undefined ? { ratio } : {}),
      first,
      second,
    }
  }
  return null
}

export function buildBindFromDeclarativeLayout(
  layout: DeclarativeLayoutNode<WorkbenchWindowTarget>,
): SessionInspectorBind {
  const used = new Set<string>()
  const dbPaths: Record<string, string> = {}
  const windowMeta: Record<string, Record<string, unknown>> = {}

  const built = buildSplitTreeFromDeclarativeLayout(layout, (win) => {
    const materialized = materializeWindowTarget(win, used)
    used.add(materialized.windowId)
    if (materialized.dbPath) dbPaths[materialized.windowId] = materialized.dbPath
    if (materialized.windowMeta) windowMeta[materialized.windowId] = materialized.windowMeta
    return materialized.windowId
  })

  const focusedLeaf = findLeaf(built.tree, built.focusedLeafId) ?? listLeaves(built.tree)[0]
  const activeTab = focusedLeaf?.activeTab || built.opened[0] || 'catalog'
  const raw: SessionInspectorBind = {
    tab: activeTab,
    opened: built.opened.length ? built.opened : [activeTab],
    pinned: [],
    splitTree: built.tree,
    focusedLeafId: built.focusedLeafId,
    ...(Object.keys(dbPaths).length ? { dbPaths } : {}),
    ...(Object.keys(windowMeta).length ? { windowMeta } : {}),
  }
  return normalizeInspectorBind(raw) ?? raw
}

export function ensureBindTree(bind: SessionInspectorBind | undefined): {
  tree: SplitNode
  focusedLeafId: string
  opened: string[]
  pinned: string[]
  dbPaths: Record<string, string>
  windowMeta: Record<string, Record<string, unknown>>
} {
  const normalized = normalizeInspectorBind(bind) ?? {}
  const opened = Array.isArray(normalized.opened)
    ? [...normalized.opened]
    : normalized.tab
      ? [normalized.tab]
      : ['catalog']
  const fallbackTab = normalized.tab || opened[0] || 'catalog'
  const tree = normalized.splitTree
    ? normalizeSplitTree(normalized.splitTree, opened, fallbackTab)
    : createSingleLeaf(opened, fallbackTab, ROOT_LEAF_ID)
  const leaves = listLeaves(tree)
  const focusedLeafId =
    (normalized.focusedLeafId && findLeaf(tree, normalized.focusedLeafId)?.id) ||
    leaves[0]?.id ||
    ROOT_LEAF_ID
  return {
    tree,
    focusedLeafId,
    opened: allOpenedTabs(tree),
    pinned: [...(normalized.pinned ?? [])],
    dbPaths: { ...(normalized.dbPaths ?? {}) },
    windowMeta: Object.fromEntries(
      Object.entries(normalized.windowMeta ?? {}).map(([k, v]) => [k, { ...v }]),
    ),
  }
}

export function resolvePaneId(
  tree: SplitNode,
  ref: string | undefined,
  fallbackPaneId: string,
): string {
  const clean = String(ref ?? '').trim()
  if (!clean) return fallbackPaneId
  if (findLeaf(tree, clean)) return clean
  const byTab = findLeafByTab(tree, clean)
  if (byTab) return byTab.id
  const hints = computePositionHints(tree)
  const lower = clean.toLowerCase()
  for (const [leafId, hint] of Object.entries(hints)) {
    if (hint.toLowerCase() === lower) return leafId
  }
  return fallbackPaneId
}

export function findExistingWindowForTarget(
  opened: readonly string[],
  dbPaths: Readonly<Record<string, string>>,
  windowMeta: Readonly<Record<string, Record<string, unknown>>>,
  target: WorkbenchWindowTarget,
): string | null {
  for (const windowId of opened) {
    const existingTarget = workbenchTargetFromTabAndDbPath(windowId, dbPaths[windowId], windowMeta[windowId])
    if (areWorkbenchTargetsEquivalent(existingTarget, target)) {
      return windowId
    }
  }
  return null
}

function finalizeBind(
  tree: SplitNode,
  focusedLeafId: string,
  pinned: readonly string[],
  dbPaths: Record<string, string>,
  windowMeta: Record<string, Record<string, unknown>>,
): SessionInspectorBind {
  const opened = allOpenedTabs(tree)
  const openedSet = new Set(opened)
  const focus = findLeaf(tree, focusedLeafId) ?? listLeaves(tree)[0]
  const tab = focus?.activeTab || opened[0] || ''
  const nextPinned = [...new Set(pinned.filter((id) => openedSet.has(id)))]
  const nextDbPaths: Record<string, string> = {}
  for (const [k, v] of Object.entries(dbPaths)) {
    if (openedSet.has(k)) nextDbPaths[k] = v
  }
  const nextWindowMeta: Record<string, Record<string, unknown>> = {}
  for (const [k, v] of Object.entries(windowMeta)) {
    if (openedSet.has(k) && v && Object.keys(v).length > 0) nextWindowMeta[k] = v
  }
  const raw: SessionInspectorBind = {
    ...(tab ? { tab } : {}),
    opened,
    pinned: nextPinned,
    splitTree: tree,
    focusedLeafId: focus?.id || ROOT_LEAF_ID,
    ...(Object.keys(nextDbPaths).length ? { dbPaths: nextDbPaths } : {}),
    ...(Object.keys(nextWindowMeta).length ? { windowMeta: nextWindowMeta } : {}),
  }
  return normalizeInspectorBind(raw) ?? raw
}

export type ApplyOpResult =
  | { ok: true; bind: SessionInspectorBind; windowId?: string; paneId?: string }
  | { ok: false; error: string }

/**
 * 纯服务端状态机：当无活跃浏览器回执（离线/CLI/定时任务）时，
 * 复用 `@biu/types/workbench` 纯分屏树函数计算结果并落盘，确保与前端执行器 100% 一致。
 */
export function applyOpToBind(
  currentBind: SessionInspectorBind | undefined,
  op: WorkbenchCommandOp,
): ApplyOpResult {
  const state = ensureBindTree(currentBind)
  const { pinned, dbPaths, windowMeta } = state

  switch (op.action) {
    case 'open': {
      const placement: WorkbenchPlacement = op.placement ?? 'tab'
      const reuse = op.reuseExisting !== false
      const sourceLeafId = resolvePaneId(state.tree, op.relativeTo, state.focusedLeafId)
      const usedSet = new Set(state.opened)

      let windowId: string | null = null
      if (reuse) {
        windowId = findExistingWindowForTarget(state.opened, dbPaths, windowMeta, op.target)
      }
      if (!windowId) {
        const materialized = materializeWindowTarget(op.target, usedSet, op.windowId)
        windowId = materialized.windowId
        if (op.dbPath ?? materialized.dbPath) {
          dbPaths[windowId] = op.dbPath ?? materialized.dbPath!
        }
        if (materialized.windowMeta) {
          windowMeta[windowId] = materialized.windowMeta
        }
      } else {
        const nextDbPath = op.dbPath ?? workbenchTargetToDbPath(op.target)
        if (nextDbPath) dbPaths[windowId] = nextDbPath
      }

      const opened = openTabWithPlacement(state.tree, sourceLeafId, windowId, placement, {
        ratio: op.ratio,
        focus: op.focus,
        reuseExisting: reuse,
        fallbackTab: 'catalog',
      })
      const nextFocused = op.focus === false ? state.focusedLeafId : opened.leafId
      if (op.pin && !pinned.includes(windowId)) {
        pinned.push(windowId)
      }
      const nextBind = finalizeBind(opened.tree, nextFocused, pinned, dbPaths, windowMeta)
      return { ok: true, bind: nextBind, windowId, paneId: opened.leafId }
    }

    case 'focus': {
      if (op.windowId) {
        const leaf = findLeafByTab(state.tree, op.windowId)
        if (!leaf) return { ok: false, error: `window not found: ${op.windowId}` }
        const nextTree = setLeafActiveTab(state.tree, leaf.id, op.windowId)
        const nextBind = finalizeBind(nextTree, leaf.id, pinned, dbPaths, windowMeta)
        return { ok: true, bind: nextBind, windowId: op.windowId, paneId: leaf.id }
      }
      if (op.paneId) {
        const targetPaneId = resolvePaneId(state.tree, op.paneId, '')
        const leaf = targetPaneId ? findLeaf(state.tree, targetPaneId) : null
        if (!leaf) return { ok: false, error: `pane not found: ${op.paneId}` }
        const nextBind = finalizeBind(state.tree, leaf.id, pinned, dbPaths, windowMeta)
        return { ok: true, bind: nextBind, windowId: leaf.activeTab || undefined, paneId: leaf.id }
      }
      return { ok: false, error: 'focus requires windowId or paneId' }
    }

    case 'close': {
      if (op.closeOthers) {
        let keepWindowId = op.windowId || ''
        if (!keepWindowId && op.paneId) {
          const targetPaneId = resolvePaneId(state.tree, op.paneId, '')
          if (!targetPaneId) return { ok: false, error: `pane not found: ${op.paneId}` }
          keepWindowId = findLeaf(state.tree, targetPaneId)?.activeTab || ''
        } else if (!keepWindowId) {
          keepWindowId = findLeaf(state.tree, state.focusedLeafId)?.activeTab || ''
        }
        const owner = keepWindowId ? findLeafByTab(state.tree, keepWindowId) : null
        if (!owner || !keepWindowId) return { ok: false, error: 'no target window to keep' }
        const pinnedSet = new Set(pinned)
        const toRemove = owner.opened.filter((id) => id !== keepWindowId && !pinnedSet.has(id))
        let nextTree = state.tree
        let nextFocus = owner.id
        for (const id of toRemove) {
          const res = closeTabInTree(nextTree, id, nextFocus)
          nextTree = res.tree
          nextFocus = res.focusedLeafId
        }
        nextTree = setLeafActiveTab(nextTree, owner.id, keepWindowId)
        const nextBind = finalizeBind(nextTree, owner.id, pinned, dbPaths, windowMeta)
        return { ok: true, bind: nextBind, windowId: keepWindowId, paneId: owner.id }
      }

      if (op.windowId) {
        if (pinned.includes(op.windowId)) {
          return { ok: false, error: `Window "${op.windowId}" is pinned; unpin it before closing.` }
        }
        if (!findLeafByTab(state.tree, op.windowId)) {
          return { ok: false, error: `window not found: ${op.windowId}` }
        }
        const closed = closeTabInTree(state.tree, op.windowId, state.focusedLeafId)
        const nextBind = finalizeBind(closed.tree, closed.focusedLeafId, pinned, dbPaths, windowMeta)
        return { ok: true, bind: nextBind, windowId: closed.activeTab || undefined, paneId: closed.focusedLeafId }
      }

      if (op.paneId) {
        const targetPaneId = resolvePaneId(state.tree, op.paneId, '')
        if (!targetPaneId || !findLeaf(state.tree, targetPaneId)) {
          return { ok: false, error: `pane not found: ${op.paneId}` }
        }
        const closed = closeLeafInTree(state.tree, targetPaneId, state.focusedLeafId)
        const nextBind = finalizeBind(closed.tree, closed.focusedLeafId, pinned, dbPaths, windowMeta)
        return { ok: true, bind: nextBind, paneId: closed.focusedLeafId }
      }

      // Default: close active window in focused pane
      const focusedLeaf = findLeaf(state.tree, state.focusedLeafId) ?? listLeaves(state.tree)[0]
      if (!focusedLeaf?.activeTab) return { ok: false, error: 'no active window to close' }
      if (pinned.includes(focusedLeaf.activeTab)) {
        return { ok: false, error: `Window "${focusedLeaf.activeTab}" is pinned; unpin it before closing.` }
      }
      const closed = closeTabInTree(state.tree, focusedLeaf.activeTab, state.focusedLeafId)
      const nextBind = finalizeBind(closed.tree, closed.focusedLeafId, pinned, dbPaths, windowMeta)
      return { ok: true, bind: nextBind, windowId: closed.activeTab || undefined, paneId: closed.focusedLeafId }
    }

    case 'move': {
      if (!findLeafByTab(state.tree, op.windowId)) {
        return { ok: false, error: `window not found: ${op.windowId}` }
      }
      let targetPaneId = state.focusedLeafId
      if (op.targetPaneId) {
        targetPaneId = resolvePaneId(state.tree, op.targetPaneId, '')
        if (!targetPaneId) return { ok: false, error: `pane not found: ${op.targetPaneId}` }
      }
      const moved =
        op.placement === 'tab'
          ? moveTabToLeaf(state.tree, op.windowId, targetPaneId)
          : moveTabToSplitEdge(state.tree, op.windowId, targetPaneId, op.placement, op.ratio)
      const nextBind = finalizeBind(moved.tree, moved.focusedLeafId, pinned, dbPaths, windowMeta)
      return { ok: true, bind: nextBind, windowId: op.windowId, paneId: moved.focusedLeafId }
    }

    case 'pin': {
      if (!findLeafByTab(state.tree, op.windowId)) {
        return { ok: false, error: `window not found: ${op.windowId}` }
      }
      if (!pinned.includes(op.windowId)) pinned.push(op.windowId)
      const nextBind = finalizeBind(state.tree, state.focusedLeafId, pinned, dbPaths, windowMeta)
      return { ok: true, bind: nextBind, windowId: op.windowId, paneId: state.focusedLeafId }
    }

    case 'unpin': {
      if (!findLeafByTab(state.tree, op.windowId)) {
        return { ok: false, error: `window not found: ${op.windowId}` }
      }
      const nextPinned = pinned.filter((id) => id !== op.windowId)
      const nextBind = finalizeBind(state.tree, state.focusedLeafId, nextPinned, dbPaths, windowMeta)
      return { ok: true, bind: nextBind, windowId: op.windowId, paneId: state.focusedLeafId }
    }

    case 'resize': {
      const ratio = clampSplitRatio(op.ratio)
      let branchId = op.branchId?.trim() || ''
      if (!branchId && op.paneId) {
        const targetPaneId = resolvePaneId(state.tree, op.paneId, '')
        if (!targetPaneId) return { ok: false, error: `pane not found: ${op.paneId}` }
        const parent = findParentBranchForLeaf(state.tree, targetPaneId)
        if (parent) branchId = parent.id
      }
      if (!branchId && state.tree.kind === 'split') {
        branchId = state.tree.id
      }
      if (!branchId) {
        return { ok: false, error: 'workbench is not currently split' }
      }
      const nextTree = setSplitRatio(state.tree, branchId, ratio)
      const nextBind = finalizeBind(nextTree, state.focusedLeafId, pinned, dbPaths, windowMeta)
      return { ok: true, bind: nextBind, paneId: state.focusedLeafId }
    }

    case 'collapse_splits': {
      const collapsed = collapseToSingleLeaf(state.tree, state.focusedLeafId)
      const nextBind = finalizeBind(collapsed.tree, collapsed.focusedLeafId, pinned, dbPaths, windowMeta)
      return { ok: true, bind: nextBind, paneId: collapsed.focusedLeafId }
    }

    case 'apply_layout': {
      const nextBind = buildBindFromDeclarativeLayout(op.layout)
      return { ok: true, bind: nextBind, paneId: nextBind.focusedLeafId }
    }

    default:
      return { ok: true, bind: finalizeBind(state.tree, state.focusedLeafId, pinned, dbPaths, windowMeta) }
  }
}
