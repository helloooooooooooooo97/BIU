import type { PointerEvent as ReactPointerEvent } from 'react'
import {
  compareOrderKeys,
  generateOrderKeyBetween,
  generateOrderKeysBetween,
  normalizeOrderKey,
  type DbRecord,
} from '@biu/type-file-system'
import { runTableDragScrollStep, tableVertScroller } from './table-drag-scroll.ts'

export type RowDropPosition = 'before' | 'inside' | 'after'

export type FlatRowEntry = {
  id: string
  row: DbRecord
  parentId: string
  depth: number
  hasKids: boolean
  expanded: boolean
  groupKey?: string
}

export type RowDropTarget = {
  targetId: string
  position: RowDropPosition
  nextParentId: string
  indicatorDepth: number
  lineTargetId: string
  lineEdge: 'top' | 'bottom' | 'inside'
}

export type RowReorderPatch = {
  id: string
  patch: Record<string, unknown>
  prev: Record<string, unknown>
}

export type RowReorderPlan = {
  draggedId: string
  nextParentId: string
  parentChanged: boolean
  patches: RowReorderPatch[]
}

const DRAG_THRESHOLD_PX = 5
const AUTO_EXPAND_MS = 480
const DEFAULT_INDENT_STEP_PX = 20

export function isDescendantOrSelf(
  entries: readonly FlatRowEntry[],
  draggedId: string,
  candidateId: string,
): boolean {
  if (!draggedId || !candidateId) return false
  if (candidateId === draggedId) return true
  const parentById = new Map<string, string>()
  for (const entry of entries) {
    parentById.set(entry.id, entry.parentId)
  }
  let cursor = candidateId
  const seen = new Set<string>()
  let hops = 0
  while (cursor && hops < 128) {
    if (cursor === draggedId) return true
    if (seen.has(cursor)) break
    seen.add(cursor)
    cursor = parentById.get(cursor) ?? ''
    hops += 1
  }
  return false
}

export function resolveRowDropTarget(
  entries: readonly FlatRowEntry[],
  draggedId: string,
  targetIndex: number,
  ratioY: number,
  deltaX: number,
  opts: {
    treeOn: boolean
    allowReparent: boolean
    indentStepPx?: number
  },
): RowDropTarget | null {
  if (targetIndex < 0 || targetIndex >= entries.length) return null
  const dragged = entries.find((item) => item.id === draggedId)
  const target = entries[targetIndex]
  if (!dragged || !target) return null
  if (dragged.groupKey !== target.groupKey) return null
  if (isDescendantOrSelf(entries, draggedId, target.id)) return null

  const clampedY = Math.max(0, Math.min(1, ratioY))
  const canTree = Boolean(opts.treeOn && opts.allowReparent)

  if (!canTree) {
    const position: RowDropPosition = clampedY < 0.5 ? 'before' : 'after'
    return {
      targetId: target.id,
      position,
      nextParentId: dragged.parentId,
      indicatorDepth: 0,
      lineTargetId: target.id,
      lineEdge: position === 'before' ? 'top' : 'bottom',
    }
  }

  let position: RowDropPosition
  let nextParentId: string
  let indicatorDepth: number
  let lineEdge: 'top' | 'bottom' | 'inside'

  if (clampedY < 0.25) {
    position = 'before'
    nextParentId = target.parentId
    indicatorDepth = target.depth
    lineEdge = 'top'
  } else if (clampedY <= 0.75) {
    position = 'inside'
    nextParentId = target.id
    indicatorDepth = target.depth + 1
    lineEdge = 'inside'
  } else {
    position = 'after'
    lineEdge = 'bottom'
    if (target.expanded && target.hasKids) {
      // 目标节点已展开且下方紧跟其子节点：落在下沿意味着插到其第一个子节点之前
      nextParentId = target.id
      indicatorDepth = target.depth + 1
    } else {
      nextParentId = target.parentId
      indicatorDepth = target.depth
      const nextEntry = entries[targetIndex + 1]
      const minDepth = nextEntry && nextEntry.groupKey === target.groupKey ? Math.min(target.depth, nextEntry.depth) : 0
      const stepPx = opts.indentStepPx ?? DEFAULT_INDENT_STEP_PX
      // 当位于子树最后一项下方且鼠标向左滑动时，支持平滑提升层级（Outdent）
      if (target.depth > minDepth && deltaX < -stepPx) {
        const steps = Math.min(target.depth - minDepth, Math.floor(-deltaX / stepPx))
        const byId = new Map<string, FlatRowEntry>()
        for (const item of entries) byId.set(item.id, item)
        let curParent = target.parentId
        let curDepth = target.depth
        for (let i = 0; i < steps && curParent; i += 1) {
          const parentEntry = byId.get(curParent)
          curParent = parentEntry?.parentId ?? ''
          curDepth = Math.max(0, curDepth - 1)
        }
        nextParentId = curParent
        indicatorDepth = curDepth
      }
    }
  }

  if (nextParentId && isDescendantOrSelf(entries, draggedId, nextParentId)) return null

  return {
    targetId: target.id,
    position,
    nextParentId,
    indicatorDepth,
    lineTargetId: target.id,
    lineEdge,
  }
}

export function computeRowReorderPlan(opts: {
  entries: readonly FlatRowEntry[]
  draggedId: string
  drop: RowDropTarget
  parentKey?: string | null
  siblingsForParent: (parentId: string) => DbRecord[]
}): RowReorderPlan | null {
  const { entries, draggedId, drop, parentKey, siblingsForParent } = opts
  const dragged = entries.find((item) => item.id === draggedId)
  const target = entries.find((item) => item.id === drop.targetId)
  if (!dragged || !target) return null
  if (drop.nextParentId && isDescendantOrSelf(entries, draggedId, drop.nextParentId)) return null

  const parentChanged = Boolean(parentKey && dragged.parentId !== drop.nextParentId)
  const rawSiblings = siblingsForParent(drop.nextParentId)
  const siblings = rawSiblings.filter((row) => String(row.id) !== draggedId)

  let insertIndex = siblings.length
  if (drop.position === 'inside') {
    insertIndex = siblings.length
  } else if (drop.position === 'before') {
    const idx = siblings.findIndex((row) => String(row.id) === drop.targetId)
    insertIndex = idx >= 0 ? idx : 0
  } else {
    // drop.position === 'after'
    if (drop.nextParentId === drop.targetId) {
      insertIndex = 0
    } else if (drop.nextParentId === target.parentId) {
      const idx = siblings.findIndex((row) => String(row.id) === drop.targetId)
      insertIndex = idx >= 0 ? idx + 1 : siblings.length
    } else {
      // Outdent 到某祖先层：找到目标所在分支在 nextParentId 下的直接子祖先，插在其后
      const byId = new Map<string, FlatRowEntry>()
      for (const item of entries) byId.set(item.id, item)
      let anchor = target
      let hops = 0
      while (anchor && anchor.parentId !== drop.nextParentId && anchor.parentId && hops < 128) {
        const up = byId.get(anchor.parentId)
        if (!up) break
        anchor = up
        hops += 1
      }
      const idx = siblings.findIndex((row) => String(row.id) === anchor.id)
      insertIndex = idx >= 0 ? idx + 1 : siblings.length
    }
  }

  // 同父级且视觉位置未变：不产生多余写库
  if (!parentChanged) {
    const originalIdx = rawSiblings.findIndex((row) => String(row.id) === draggedId)
    if (originalIdx === insertIndex) return null
  }

  const patches: RowReorderPatch[] = []
  const prevRow = insertIndex > 0 ? siblings[insertIndex - 1] : undefined
  const nextRow = insertIndex < siblings.length ? siblings[insertIndex] : undefined
  const prevKey = normalizeOrderKey(prevRow?.sortOrder)
  const nextKey = normalizeOrderKey(nextRow?.sortOrder)

  const makeDraggedPatch = (sortOrder: string): RowReorderPatch => {
    const patch: Record<string, unknown> = { sortOrder }
    const prev: Record<string, unknown> = { sortOrder: String(dragged.row.sortOrder ?? '') }
    if (parentChanged && parentKey) {
      patch[parentKey] = drop.nextParentId
      prev[parentKey] = dragged.parentId
    }
    return { id: draggedId, patch, prev }
  }

  const fastPathValid =
    (!prevRow || Boolean(prevKey)) &&
    (!nextRow || Boolean(nextKey) || true) &&
    (!prevKey || !nextKey || compareOrderKeys(prevKey, nextKey) < 0)

  if (fastPathValid && (!prevRow || Boolean(prevKey))) {
    // 若 nextRow 尚无 sortOrder，新 key 只需 > prevKey（因非空 sortOrder 排在空 sortOrder 之前）
    const upperBound = nextKey || null
    const nextOrder = generateOrderKeyBetween(prevKey || null, upperBound)
    patches.push(makeDraggedPatch(nextOrder))
  } else {
    // 惰性补齐：只需为 insertIndex 之前尚无合法递增 sortOrder 的兄弟 + 被拖行分配严格递增键
    // 若 nextKey 存在，全部新键严格落在 (anchorBefore, nextKey) 区间内；否则落在 (anchorBefore, null)
    let start = insertIndex - 1
    while (start > 0) {
      const curKey = normalizeOrderKey(siblings[start]?.sortOrder)
      const beforeKey = normalizeOrderKey(siblings[start - 1]?.sortOrder)
      const validCur = Boolean(curKey) && (!nextKey || compareOrderKeys(curKey, nextKey) < 0)
      const validPair = Boolean(beforeKey) && validCur && compareOrderKeys(beforeKey, curKey) < 0
      if (validPair) break
      start -= 1
    }
    // 若 start 本身没有合法 key，确保包含它
    const startKey = normalizeOrderKey(siblings[start]?.sortOrder)
    if (!startKey || (nextKey && compareOrderKeys(startKey, nextKey) >= 0)) {
      // 从 0 开始或从前一个合法 key 之后开始补齐
      while (start > 0) {
        const k = normalizeOrderKey(siblings[start - 1]?.sortOrder)
        if (k && (!nextKey || compareOrderKeys(k, nextKey) < 0)) break
        start -= 1
      }
    } else {
      start += 1
    }

    const prefixToFill = siblings.slice(start, insertIndex)
    const anchorBefore = start > 0 ? normalizeOrderKey(siblings[start - 1]?.sortOrder) : ''
    const upperBound = nextKey || null
    const keys = generateOrderKeysBetween(anchorBefore || null, upperBound, prefixToFill.length + 1)

    for (let i = 0; i < prefixToFill.length; i += 1) {
      const row = prefixToFill[i]!
      const key = keys[i]!
      patches.push({
        id: String(row.id),
        patch: { sortOrder: key },
        prev: { sortOrder: String(row.sortOrder ?? '') },
      })
    }
    patches.push(makeDraggedPatch(keys[prefixToFill.length]!))
  }

  return {
    draggedId,
    nextParentId: drop.nextParentId,
    parentChanged,
    patches,
  }
}

export type TableRowDragOptions = {
  rowId: string
  label: string
  treeOn: boolean
  allowReparent: boolean
  getTable: () => HTMLTableElement | null
  getShell: () => HTMLElement | null
  getEntries: () => FlatRowEntry[]
  onAutoExpand?: (parentId: string) => void
  onCommit: (drop: RowDropTarget) => void
}

const INDENT_STEP_PX = 20

export function startTableRowDrag(
  event: ReactPointerEvent<HTMLElement>,
  options: TableRowDragOptions,
) {
  if (event.button !== 0) return
  event.preventDefault()
  event.stopPropagation()

  const startX = event.clientX
  const startY = event.clientY
  let active = false
  let ghost: HTMLDivElement | null = null
  let lineEl: HTMLDivElement | null = null
  let insideEl: HTMLDivElement | null = null
  let currentDrop: RowDropTarget | null = null
  let expandTimer = 0
  let expandTargetId = ''
  let scrollRaf = 0
  let lastPtr = { x: startX, y: startY }

  const clearExpandTimer = () => {
    if (expandTimer) {
      window.clearTimeout(expandTimer)
      expandTimer = 0
    }
    expandTargetId = ''
  }

  const hideIndicators = () => {
    if (lineEl) lineEl.style.display = 'none'
    if (insideEl) insideEl.style.display = 'none'
  }

  const ensureIndicators = (shell: HTMLElement) => {
    if (!lineEl) {
      lineEl = document.createElement('div')
      lineEl.className = 'fsdb-row-drop-line'
      lineEl.style.display = 'none'
      shell.appendChild(lineEl)
    }
    if (!insideEl) {
      insideEl = document.createElement('div')
      insideEl.className = 'fsdb-row-drop-inside'
      insideEl.style.display = 'none'
      shell.appendChild(insideEl)
    }
  }

  const paintIndicator = (drop: RowDropTarget | null, hitTr: HTMLTableRowElement | null) => {
    const shell = options.getShell()
    if (!drop || !hitTr || !shell) {
      hideIndicators()
      return
    }
    ensureIndicators(shell)
    const shellRect = shell.getBoundingClientRect()
    const trRect = hitTr.getBoundingClientRect()
    const indentPx = options.treeOn ? Math.min(8, drop.indicatorDepth) * INDENT_STEP_PX : 0

    if (drop.lineEdge === 'inside') {
      if (lineEl) lineEl.style.display = 'none'
      if (insideEl) {
        insideEl.style.display = 'block'
        insideEl.style.top = `${trRect.top - shellRect.top}px`
        insideEl.style.height = `${trRect.height}px`
        insideEl.style.left = '0px'
        insideEl.style.width = `${shellRect.width}px`
      }
      return
    }

    if (insideEl) insideEl.style.display = 'none'
    if (lineEl) {
      const y = drop.lineEdge === 'top' ? trRect.top - shellRect.top : trRect.bottom - shellRect.top
      lineEl.style.display = 'block'
      lineEl.style.top = `${y - 1}px`
      lineEl.style.left = `${indentPx}px`
      lineEl.style.width = `${Math.max(40, shellRect.width - indentPx)}px`
    }
  }

  const updateHit = (clientX: number, clientY: number) => {
    const table = options.getTable()
    if (!table) {
      currentDrop = null
      hideIndicators()
      clearExpandTimer()
      return
    }
    const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tbody tr[data-record-id]'))
    if (!rows.length) {
      currentDrop = null
      hideIndicators()
      clearExpandTimer()
      return
    }

    let hitTr: HTMLTableRowElement | null = null
    let ratioY = 0.5
    for (const tr of rows) {
      const rect = tr.getBoundingClientRect()
      if (rect.height <= 0) continue
      if (clientY >= rect.top && clientY <= rect.bottom) {
        hitTr = tr
        ratioY = (clientY - rect.top) / rect.height
        break
      }
    }
    if (!hitTr) {
      const first = rows[0]!
      const last = rows[rows.length - 1]!
      const firstRect = first.getBoundingClientRect()
      const lastRect = last.getBoundingClientRect()
      if (clientY < firstRect.top) {
        hitTr = first
        ratioY = 0.05
      } else if (clientY > lastRect.bottom) {
        hitTr = last
        ratioY = 0.95
      }
    }

    const targetId = hitTr?.dataset.recordId ?? ''
    const entries = options.getEntries()
    const targetIndex = targetId ? entries.findIndex((item) => item.id === targetId) : -1
    const drop = resolveRowDropTarget(entries, options.rowId, targetIndex, ratioY, clientX - startX, {
      treeOn: options.treeOn,
      allowReparent: options.allowReparent,
      indentStepPx: INDENT_STEP_PX,
    })

    currentDrop = drop
    paintIndicator(drop, drop ? hitTr : null)

    // 悬停在折叠的父节点中部时，480ms 后自动展开子节点方便继续拖入子层级
    if (drop && drop.position === 'inside' && options.onAutoExpand) {
      const targetEntry = entries[targetIndex]
      if (targetEntry && targetEntry.hasKids && !targetEntry.expanded) {
        if (expandTargetId !== targetEntry.id) {
          clearExpandTimer()
          expandTargetId = targetEntry.id
          expandTimer = window.setTimeout(() => {
            expandTimer = 0
            options.onAutoExpand?.(targetEntry.id)
          }, AUTO_EXPAND_MS)
        }
      } else {
        clearExpandTimer()
      }
    } else {
      clearExpandTimer()
    }
  }

  const tickScroll = () => {
    scrollRaf = 0
    if (!active) return
    const scroller = tableVertScroller(options.getTable())
    if (!scroller) return
    const dy = runTableDragScrollStep({
      scroller,
      clientX: lastPtr.x,
      clientY: lastPtr.y,
      selectText: false,
    })
    if (dy) {
      updateHit(lastPtr.x, lastPtr.y)
      scrollRaf = requestAnimationFrame(tickScroll)
    }
  }

  const cleanup = () => {
    clearExpandTimer()
    if (scrollRaf) cancelAnimationFrame(scrollRaf)
    scrollRaf = 0
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onCancel)
    window.removeEventListener('keydown', onKeyDown)
    if (ghost) {
      ghost.remove()
      ghost = null
    }
    if (lineEl) {
      lineEl.remove()
      lineEl = null
    }
    if (insideEl) {
      insideEl.remove()
      insideEl = null
    }
    document.body.classList.remove('fsdb-row-dragging')
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      currentDrop = null
      cleanup()
    }
  }

  const onMove = (e: PointerEvent) => {
    lastPtr = { x: e.clientX, y: e.clientY }
    if (!active) {
      const dx = e.clientX - startX
      const dy = e.clientY - startY
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
      active = true
      document.body.classList.add('fsdb-row-dragging')
      ghost = document.createElement('div')
      ghost.className = 'fsdb-row-drag-ghost'
      ghost.textContent = options.label || options.rowId
      document.body.appendChild(ghost)
    }
    if (ghost) {
      ghost.style.left = `${e.clientX + 14}px`
      ghost.style.top = `${e.clientY - 14}px`
    }
    updateHit(e.clientX, e.clientY)
    if (!scrollRaf) scrollRaf = requestAnimationFrame(tickScroll)
  }

  const onUp = () => {
    const drop = active ? currentDrop : null
    cleanup()
    if (drop) options.onCommit(drop)
  }

  const onCancel = () => {
    cleanup()
  }

  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onCancel)
  window.addEventListener('keydown', onKeyDown)
}
