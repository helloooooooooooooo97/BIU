import {
  editorNodeBlockId,
  serializeDocFallbackMarkdown,
  type EditorDoc,
  type EditorNode,
} from '@biu/type-file-system/editor-doc'

/** 顶层块数超过该阈值时启用窗口化挂载，避免 ProseMirror 一次性创建数千~数万个 DOM 节点。 */
export const LARGE_DOC_WINDOW_THRESHOLD = 300
/** 单次挂载到 ProseMirror 的活跃编辑窗口块数（首开与键入成本恒定 O(WINDOW_SIZE)）。 */
export const LARGE_DOC_WINDOW_SIZE = 160
/** 距离窗口边缘小于该块数时触发滑动换窗。 */
export const LARGE_DOC_WINDOW_OVERSCAN = 40

export interface LargeDocWindowState {
  active: boolean
  fullDoc: EditorDoc
  start: number
  end: number
  beforeHeight: number
  afterHeight: number
  totalBlocks: number
  /** 每个顶层块的估算高度表（支持滚动坐标 ↔ 块索引快速映射，也支持实测高度回填）。 */
  heights: number[]
}

export interface LargeDocWindowMetrics {
  active: boolean
  start: number
  end: number
  beforeHeight: number
  afterHeight: number
  totalBlocks: number
}

export const INACTIVE_WINDOW_METRICS: LargeDocWindowMetrics = {
  active: false,
  start: 0,
  end: 0,
  beforeHeight: 0,
  afterHeight: 0,
  totalBlocks: 0,
}

export function isLargeDoc(
  doc: EditorDoc | null | undefined,
  threshold = LARGE_DOC_WINDOW_THRESHOLD,
): doc is EditorDoc {
  return Boolean(doc && Array.isArray(doc.content) && doc.content.length > threshold)
}

const MAX_TREE_DEPTH = 64
const CYCLE_CHECK_DEPTH = 8
const blockHeightCache = new WeakMap<EditorNode, number>()

function estimateInlineTextLength(node: EditorNode | null | undefined, depth = 0, seen?: WeakSet<object>): number {
  if (!node || typeof node !== 'object' || depth > MAX_TREE_DEPTH) return 0
  let visited = seen
  if (depth >= CYCLE_CHECK_DEPTH) {
    visited ??= new WeakSet<object>()
    if (visited.has(node)) return 0
    visited.add(node)
  }
  let len = 0
  if (typeof node.text === 'string') len += node.text.length
  if (Array.isArray(node.content)) {
    for (let i = 0; i < node.content.length; i += 1) {
      const child = node.content[i]
      if (child) len += estimateInlineTextLength(child, depth + 1, visited)
    }
  }
  return len
}

export function estimateEditorBlockHeight(node: EditorNode | undefined): number {
  if (!node || typeof node !== 'object') return 34
  const cached = blockHeightCache.get(node)
  if (cached !== undefined) return cached
  let height: number
  const type = node.type
  if (type === 'heading') {
    const level = Number((node.attrs as { level?: unknown } | undefined)?.level) || 2
    height = level <= 1 ? 52 : level === 2 ? 44 : 38
  } else if (type === 'pageBlock' || type === 'editorBlock' || type === 'codeBlock') {
    height = 160
  } else if (type === 'horizontalRule') {
    height = 24
  } else if (type === 'table') {
    const rows = Array.isArray(node.content) ? node.content.length : 2
    height = Math.min(480, Math.max(80, rows * 40))
  } else if (type === 'bulletList' || type === 'orderedList' || type === 'taskList') {
    const items = Array.isArray(node.content) ? node.content.length : 1
    height = Math.max(36, items * 30)
  } else if (type === 'blockquote') {
    const children = Array.isArray(node.content) ? node.content.length : 1
    height = Math.max(44, children * 34)
  } else {
    const textLen = estimateInlineTextLength(node)
    height = 34 + Math.floor(textLen / 90) * 24
  }
  blockHeightCache.set(node, height)
  return height
}

export function computeWindowBounds(
  total: number,
  centerIndex: number,
  windowSize = LARGE_DOC_WINDOW_SIZE,
): { start: number; end: number } {
  if (total <= 0) return { start: 0, end: 0 }
  if (total <= windowSize) return { start: 0, end: total }
  const clampedCenter = Math.max(0, Math.min(total - 1, Math.floor(centerIndex)))
  const half = Math.floor(windowSize / 2)
  let start = clampedCenter - half
  if (start < 0) start = 0
  let end = start + windowSize
  if (end > total) {
    end = total
    start = Math.max(0, end - windowSize)
  }
  return { start, end }
}

function sumRange(arr: readonly number[], from: number, to: number): number {
  let total = 0
  const s = Math.max(0, from)
  const e = Math.min(arr.length, to)
  for (let i = s; i < e; i += 1) total += arr[i]!
  return total
}

export function createLargeDocWindow(
  fullDoc: EditorDoc,
  centerIndex = 0,
  opts?: { threshold?: number; windowSize?: number },
): LargeDocWindowState {
  const threshold = opts?.threshold ?? LARGE_DOC_WINDOW_THRESHOLD
  const windowSize = opts?.windowSize ?? LARGE_DOC_WINDOW_SIZE
  const content = fullDoc.content
  const totalBlocks = content.length
  if (totalBlocks <= threshold) {
    return {
      active: false,
      fullDoc,
      start: 0,
      end: totalBlocks,
      beforeHeight: 0,
      afterHeight: 0,
      totalBlocks,
      heights: [],
    }
  }
  const heights = new Array<number>(totalBlocks)
  for (let i = 0; i < totalBlocks; i += 1) {
    heights[i] = estimateEditorBlockHeight(content[i])
  }
  const { start, end } = computeWindowBounds(totalBlocks, centerIndex, windowSize)
  return {
    active: true,
    fullDoc,
    start,
    end,
    beforeHeight: sumRange(heights, 0, start),
    afterHeight: sumRange(heights, end, totalBlocks),
    totalBlocks,
    heights,
  }
}

export function windowMetricsOf(state: LargeDocWindowState | null | undefined): LargeDocWindowMetrics {
  if (!state || !state.active) return INACTIVE_WINDOW_METRICS
  return {
    active: true,
    start: state.start,
    end: state.end,
    beforeHeight: state.beforeHeight,
    afterHeight: state.afterHeight,
    totalBlocks: state.totalBlocks,
  }
}

export function sliceWindowDoc(state: LargeDocWindowState): EditorDoc {
  if (!state.active) return state.fullDoc
  return {
    type: 'doc',
    content: state.fullDoc.content.slice(state.start, state.end),
  }
}

/**
 * 将活跃窗口内 ProseMirror 编辑后的局部 slice 回写到完整文档，
 * 窗口外所有未触碰块 100% 保持原对象引用（确保下游增量 Diff/签名 O(Δ) 零拷贝）。
 */
export function mergeWindowSliceIntoFullDoc(
  state: LargeDocWindowState,
  editedSlice: EditorDoc,
): LargeDocWindowState {
  if (!state.active) {
    return {
      ...state,
      fullDoc: editedSlice,
      end: editedSlice.content.length,
      totalBlocks: editedSlice.content.length,
    }
  }
  const prevContent = state.fullDoc.content
  const sliceNodes = editedSlice.content
  const oldSliceLen = state.end - state.start
  let unchanged = sliceNodes.length === oldSliceLen
  if (unchanged) {
    for (let i = 0; i < sliceNodes.length; i += 1) {
      if (prevContent[state.start + i] !== sliceNodes[i]) {
        unchanged = false
        break
      }
    }
  }
  if (unchanged) return state

  const nextContent = new Array<EditorNode>(prevContent.length - oldSliceLen + sliceNodes.length)
  for (let i = 0; i < state.start; i += 1) nextContent[i] = prevContent[i]!
  for (let i = 0; i < sliceNodes.length; i += 1) nextContent[state.start + i] = sliceNodes[i]!
  const tailOffset = state.start + sliceNodes.length
  for (let i = state.end; i < prevContent.length; i += 1) {
    nextContent[tailOffset + (i - state.end)] = prevContent[i]!
  }

  const nextHeights = new Array<number>(nextContent.length)
  for (let i = 0; i < state.start; i += 1) nextHeights[i] = state.heights[i] ?? 34
  for (let i = 0; i < sliceNodes.length; i += 1) {
    const prevIdx = state.start + i
    const unchangedNode = i < oldSliceLen && prevContent[prevIdx] === sliceNodes[i]
    nextHeights[prevIdx] = unchangedNode ? (state.heights[prevIdx] ?? 34) : estimateEditorBlockHeight(sliceNodes[i])
  }
  for (let i = state.end; i < state.heights.length; i += 1) {
    nextHeights[tailOffset + (i - state.end)] = state.heights[i] ?? 34
  }

  const nextEnd = state.start + sliceNodes.length
  return {
    active: true,
    fullDoc: { type: 'doc', content: nextContent },
    start: state.start,
    end: nextEnd,
    beforeHeight: state.beforeHeight,
    afterHeight: state.afterHeight,
    totalBlocks: nextContent.length,
    heights: nextHeights,
  }
}

export function needsWindowSlide(
  state: LargeDocWindowState,
  targetIndex: number,
  overscan = LARGE_DOC_WINDOW_OVERSCAN,
): boolean {
  if (!state.active) return false
  const clamped = Math.max(0, Math.min(state.totalBlocks - 1, Math.floor(targetIndex)))
  if (clamped < state.start || clamped >= state.end) return true
  if (state.start > 0 && clamped < state.start + overscan) return true
  if (state.end < state.totalBlocks && clamped >= state.end - overscan) return true
  return false
}

export function slideLargeDocWindow(
  state: LargeDocWindowState,
  editedSlice: EditorDoc | null,
  targetIndex: number,
  opts?: { windowSize?: number; overscan?: number; force?: boolean },
): { next: LargeDocWindowState; changed: boolean } {
  const merged = editedSlice ? mergeWindowSliceIntoFullDoc(state, editedSlice) : state
  if (!merged.active) return { next: merged, changed: false }
  const overscan = opts?.overscan ?? LARGE_DOC_WINDOW_OVERSCAN
  if (!opts?.force && !needsWindowSlide(merged, targetIndex, overscan)) {
    return { next: merged, changed: false }
  }
  const windowSize = opts?.windowSize ?? LARGE_DOC_WINDOW_SIZE
  const { start, end } = computeWindowBounds(merged.totalBlocks, targetIndex, windowSize)
  if (start === merged.start && end === merged.end) {
    return { next: merged, changed: false }
  }
  return {
    changed: true,
    next: {
      ...merged,
      start,
      end,
      beforeHeight: sumRange(merged.heights, 0, start),
      afterHeight: sumRange(merged.heights, end, merged.totalBlocks),
    },
  }
}

/** 将文档内相对 Y 坐标（px）映射到对应的顶层块索引。 */
export function estimateBlockIndexAtOffset(state: LargeDocWindowState, offsetY: number): number {
  if (!state.active || !state.heights.length) return 0
  if (offsetY <= 0) return 0
  let acc = 0
  for (let i = 0; i < state.heights.length; i += 1) {
    acc += state.heights[i]!
    if (acc >= offsetY) return i
  }
  return state.heights.length - 1
}

function subtreeContainsBlockId(
  node: EditorNode | null | undefined,
  blockId: string,
  depth = 0,
  seen?: WeakSet<object>,
): boolean {
  if (!node || typeof node !== 'object' || depth > MAX_TREE_DEPTH) return false
  let visited = seen
  if (depth >= CYCLE_CHECK_DEPTH) {
    visited ??= new WeakSet<object>()
    if (visited.has(node)) return false
    visited.add(node)
  }
  if (editorNodeBlockId(node) === blockId) return true
  if (Array.isArray(node.content)) {
    for (let i = 0; i < node.content.length; i += 1) {
      if (subtreeContainsBlockId(node.content[i], blockId, depth + 1, visited)) return true
    }
  }
  return false
}

export function findBlockIndexById(doc: EditorDoc, blockId: string): number {
  if (!blockId || !Array.isArray(doc?.content)) return -1
  const content = doc.content
  for (let i = 0; i < content.length; i += 1) {
    const child = content[i]
    if (child && editorNodeBlockId(child) === blockId) return i
  }
  for (let i = 0; i < content.length; i += 1) {
    const child = content[i]
    if (child && Array.isArray(child.content) && subtreeContainsBlockId(child, blockId)) return i
  }
  return -1
}

function collectNodePlainText(node: EditorNode | null | undefined, out: string[], depth = 0, seen?: WeakSet<object>): void {
  if (!node || typeof node !== 'object' || depth > MAX_TREE_DEPTH) return
  let visited = seen
  if (depth >= CYCLE_CHECK_DEPTH) {
    visited ??= new WeakSet<object>()
    if (visited.has(node)) return
    visited.add(node)
  }
  if (typeof node.text === 'string' && node.text) out.push(node.text)
  if (Array.isArray(node.content)) {
    for (let i = 0; i < node.content.length; i += 1) {
      const child = node.content[i]
      if (child) collectNodePlainText(child, out, depth + 1, visited)
    }
  }
}

export function findBlocksMatchingQuery(
  doc: EditorDoc,
  rawQuery: string,
): Array<{ blockIndex: number; blockId: string; count: number }> {
  const needle = rawQuery.trim().toLowerCase()
  if (!needle || !Array.isArray(doc?.content)) return []
  const matches: Array<{ blockIndex: number; blockId: string; count: number }> = []
  const content = doc.content
  const parts: string[] = []
  for (let i = 0; i < content.length; i += 1) {
    const node = content[i]
    if (!node || typeof node !== 'object') continue
    parts.length = 0
    collectNodePlainText(node, parts)
    if (!parts.length) continue
    const haystack = parts.join(' ').toLowerCase()
    let pos = haystack.indexOf(needle)
    if (pos < 0) continue
    let count = 0
    while (pos >= 0) {
      count += 1
      pos = haystack.indexOf(needle, pos + needle.length)
    }
    matches.push({ blockIndex: i, blockId: editorNodeBlockId(node), count })
  }
  return matches
}

/** 从任意窗口状态安全提取完整文档 Markdown（供源码视图切换使用）。 */
export function fullDocMarkdownFromWindow(state: LargeDocWindowState): string {
  return serializeDocFallbackMarkdown(state.fullDoc)
}

export const LARGE_DOC_HISTORY_MAX_ENTRIES = 50

export interface LargeDocHistoryEntry {
  fullDoc: EditorDoc
  focusBlockIndex: number
}

export interface LargeDocHistoryState {
  undoStack: LargeDocHistoryEntry[]
  redoStack: LargeDocHistoryEntry[]
}

export function createLargeDocHistory(): LargeDocHistoryState {
  return { undoStack: [], redoStack: [] }
}

function areJsonValuesEqual(a: unknown, b: unknown, depth = 0, seen?: WeakMap<object, WeakSet<object>>): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (depth > MAX_TREE_DEPTH) return false
  let map = seen
  if (depth >= CYCLE_CHECK_DEPTH) {
    map ??= new WeakMap<object, WeakSet<object>>()
    let peers = map.get(a)
    if (peers?.has(b)) return true
    if (!peers) {
      peers = new WeakSet<object>()
      map.set(a, peers)
    }
    peers.add(b)
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!areJsonValuesEqual(a[i], b[i], depth + 1, map)) return false
    }
    return true
  }
  if (Array.isArray(b)) return false
  const aRec = a as Record<string, unknown>
  const bRec = b as Record<string, unknown>
  const aKeys = Object.keys(aRec)
  const bKeys = Object.keys(bRec)
  if (aKeys.length !== bKeys.length) return false
  for (let i = 0; i < aKeys.length; i += 1) {
    const key = aKeys[i]!
    if (!Object.prototype.hasOwnProperty.call(bRec, key)) return false
    if (!areJsonValuesEqual(aRec[key], bRec[key], depth + 1, map)) return false
  }
  return true
}

/**
 * 快速结构相等检查：大文档窗口化编辑后未触碰的块保持原对象引用，
 * 命中 `===` 零拷贝短路，10,000 块文档对比耗时 < 0.1ms。
 */
export function areEditorDocsEqual(
  a: EditorDoc | null | undefined,
  b: EditorDoc | null | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const aContent = a.content
  const bContent = b.content
  if (aContent.length !== bContent.length) return false
  for (let i = 0; i < aContent.length; i += 1) {
    if (aContent[i] === bContent[i]) continue
    if (!areJsonValuesEqual(aContent[i], bContent[i])) return false
  }
  return true
}

export function findFirstChangedBlockIndex(
  prevDoc: EditorDoc,
  nextDoc: EditorDoc,
  hintStart = 0,
  hintEnd?: number,
): number {
  const prevContent = prevDoc.content
  const nextContent = nextDoc.content
  const maxLen = Math.max(prevContent.length, nextContent.length)
  if (maxLen === 0) return 0
  const start = Math.max(0, Math.min(hintStart, maxLen - 1))
  const end = Math.min(maxLen, hintEnd == null ? maxLen : Math.max(start, hintEnd))
  for (let i = start; i < end; i += 1) {
    if (prevContent[i] === nextContent[i]) continue
    if (!areJsonValuesEqual(prevContent[i], nextContent[i])) return i
  }
  if (start > 0 || end < maxLen) {
    for (let i = 0; i < maxLen; i += 1) {
      if (i >= start && i < end) continue
      if (prevContent[i] === nextContent[i]) continue
      if (!areJsonValuesEqual(prevContent[i], nextContent[i])) return i
    }
  }
  return Math.max(0, Math.min(start, maxLen - 1))
}

export function pushLargeDocHistory(
  history: LargeDocHistoryState,
  prevDoc: EditorDoc,
  nextDoc: EditorDoc,
  focusBlockIndex: number,
  maxEntries = LARGE_DOC_HISTORY_MAX_ENTRIES,
): LargeDocHistoryState {
  if (areEditorDocsEqual(prevDoc, nextDoc)) return history
  const top = history.undoStack[history.undoStack.length - 1]
  if (top && areEditorDocsEqual(top.fullDoc, prevDoc)) {
    return history.redoStack.length > 0 ? { undoStack: history.undoStack, redoStack: [] } : history
  }
  const clampedFocus = Math.max(
    0,
    Math.min(Math.max(0, prevDoc.content.length - 1), Math.floor(focusBlockIndex)),
  )
  const nextUndo = [...history.undoStack, { fullDoc: prevDoc, focusBlockIndex: clampedFocus }]
  if (nextUndo.length > maxEntries) {
    nextUndo.splice(0, nextUndo.length - maxEntries)
  }
  return {
    undoStack: nextUndo,
    redoStack: [],
  }
}

export function clearLargeDocRedo(history: LargeDocHistoryState): LargeDocHistoryState {
  if (history.redoStack.length === 0) return history
  return { undoStack: history.undoStack, redoStack: [] }
}

export function popLargeDocUndo(
  history: LargeDocHistoryState,
  currentDoc: EditorDoc,
  maxEntries = LARGE_DOC_HISTORY_MAX_ENTRIES,
): { history: LargeDocHistoryState; entry: LargeDocHistoryEntry } | null {
  if (history.undoStack.length === 0) return null
  const nextUndo = history.undoStack.slice()
  let entry: LargeDocHistoryEntry | undefined
  while (nextUndo.length > 0) {
    const candidate = nextUndo.pop()!
    if (!areEditorDocsEqual(candidate.fullDoc, currentDoc)) {
      entry = candidate
      break
    }
  }
  if (!entry) return null
  const nextRedo = [...history.redoStack, { fullDoc: currentDoc, focusBlockIndex: entry.focusBlockIndex }]
  if (nextRedo.length > maxEntries) {
    nextRedo.splice(0, nextRedo.length - maxEntries)
  }
  return {
    entry,
    history: {
      undoStack: nextUndo,
      redoStack: nextRedo,
    },
  }
}

export function popLargeDocRedo(
  history: LargeDocHistoryState,
  currentDoc: EditorDoc,
  maxEntries = LARGE_DOC_HISTORY_MAX_ENTRIES,
): { history: LargeDocHistoryState; entry: LargeDocHistoryEntry } | null {
  if (history.redoStack.length === 0) return null
  const nextRedo = history.redoStack.slice()
  let entry: LargeDocHistoryEntry | undefined
  while (nextRedo.length > 0) {
    const candidate = nextRedo.pop()!
    if (!areEditorDocsEqual(candidate.fullDoc, currentDoc)) {
      entry = candidate
      break
    }
  }
  if (!entry) return null
  const nextUndo = [...history.undoStack, { fullDoc: currentDoc, focusBlockIndex: entry.focusBlockIndex }]
  if (nextUndo.length > maxEntries) {
    nextUndo.splice(0, nextUndo.length - maxEntries)
  }
  return {
    entry,
    history: {
      undoStack: nextUndo,
      redoStack: nextRedo,
    },
  }
}
