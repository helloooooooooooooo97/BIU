export type SplitDirection = 'row' | 'column'
export type SplitEdge = 'left' | 'right' | 'top' | 'bottom'
export type PaneDropZone = 'center' | SplitEdge

export type SplitLeafNode = {
  kind: 'leaf'
  id: string
  opened: string[]
  activeTab: string
}

export type SplitBranchNode = {
  kind: 'split'
  id: string
  direction: SplitDirection
  /** 0.15 ~ 0.85, proportion of `first` child */
  ratio: number
  first: SplitNode
  second: SplitNode
}

export type SplitNode = SplitLeafNode | SplitBranchNode

export type SplitRect = {
  left: number
  top: number
  width: number
  height: number
}

export type SplitLeafLayout = {
  leaf: SplitLeafNode
  rect: SplitRect
}

export type SplitDividerLayout = {
  branchId: string
  direction: SplitDirection
  ratio: number
  branchRect: SplitRect
  position: number
}

export type SplitLayout = {
  leaves: SplitLeafLayout[]
  dividers: SplitDividerLayout[]
}

export const MIN_SPLIT_RATIO = 0.15
export const MAX_SPLIT_RATIO = 0.85
export const DEFAULT_SPLIT_RATIO = 0.5
export const ROOT_LEAF_ID = 'leaf-root'

let seqCounter = 0

function nextNodeId(prefix: 'leaf' | 'split'): string {
  seqCounter += 1
  return `${prefix}-${Date.now().toString(36)}-${seqCounter.toString(36)}`
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, Math.round(ratio * 1000) / 1000))
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const clean = String(item ?? '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

export function createSingleLeaf(opened: readonly string[], activeTab = '', id = ROOT_LEAF_ID): SplitLeafNode {
  const list = dedupeStrings(opened)
  const active = activeTab && list.includes(activeTab) ? activeTab : activeTab || list[0] || ''
  return {
    kind: 'leaf',
    id,
    opened: list,
    activeTab: active,
  }
}

export function isSplitTree(node: SplitNode): boolean {
  return node.kind === 'split'
}

export function listLeaves(node: SplitNode): SplitLeafNode[] {
  if (node.kind === 'leaf') return [node]
  return [...listLeaves(node.first), ...listLeaves(node.second)]
}

/**
 * 将二叉树分栏布局展平为绝对百分比矩形 + 分隔线列表。
 * 配合扁平列表按 leaf.id 渲染，保证单栏↔分栏、2栏→3栏、关栏/合栏时
 * 所有存活分栏的 React Fiber 位置与 key 始终不变，彻底消除整棵树 unmount/remount 卡顿。
 */
export function computeSplitLayout(node: SplitNode): SplitLayout {
  const leaves: SplitLeafLayout[] = []
  const dividers: SplitDividerLayout[] = []
  const walk = (cur: SplitNode, rect: SplitRect) => {
    if (cur.kind === 'leaf') {
      leaves.push({ leaf: cur, rect })
      return
    }
    const r = clampSplitRatio(cur.ratio)
    if (cur.direction === 'row') {
      const firstW = rect.width * r
      const secondW = rect.width - firstW
      dividers.push({
        branchId: cur.id,
        direction: 'row',
        ratio: r,
        branchRect: rect,
        position: rect.left + firstW,
      })
      walk(cur.first, { left: rect.left, top: rect.top, width: firstW, height: rect.height })
      walk(cur.second, { left: rect.left + firstW, top: rect.top, width: secondW, height: rect.height })
    } else {
      const firstH = rect.height * r
      const secondH = rect.height - firstH
      dividers.push({
        branchId: cur.id,
        direction: 'column',
        ratio: r,
        branchRect: rect,
        position: rect.top + firstH,
      })
      walk(cur.first, { left: rect.left, top: rect.top, width: rect.width, height: firstH })
      walk(cur.second, { left: rect.left, top: rect.top + firstH, width: rect.width, height: secondH })
    }
  }
  walk(node, { left: 0, top: 0, width: 1, height: 1 })
  return { leaves, dividers }
}

export function allOpenedTabs(node: SplitNode): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const leaf of listLeaves(node)) {
    for (const id of leaf.opened) {
      if (seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

export function findLeaf(node: SplitNode, leafId: string): SplitLeafNode | null {
  if (node.kind === 'leaf') return node.id === leafId ? node : null
  return findLeaf(node.first, leafId) ?? findLeaf(node.second, leafId)
}

export function findLeafByTab(node: SplitNode, tabId: string): SplitLeafNode | null {
  if (!tabId) return null
  if (node.kind === 'leaf') return node.opened.includes(tabId) ? node : null
  return findLeafByTab(node.first, tabId) ?? findLeafByTab(node.second, tabId)
}

export function updateLeaf(
  node: SplitNode,
  leafId: string,
  updater: (leaf: SplitLeafNode) => SplitLeafNode,
): SplitNode {
  if (node.kind === 'leaf') {
    return node.id === leafId ? updater(node) : node
  }
  const nextFirst = updateLeaf(node.first, leafId, updater)
  const nextSecond = updateLeaf(node.second, leafId, updater)
  if (nextFirst === node.first && nextSecond === node.second) return node
  return { ...node, first: nextFirst, second: nextSecond }
}

/** 清理掉包含空标签组的非根叶子并向上提拔兄弟节点。 */
function pruneEmptyLeaves(node: SplitNode): SplitNode | null {
  if (node.kind === 'leaf') {
    return node.opened.length > 0 ? node : null
  }
  const first = pruneEmptyLeaves(node.first)
  const second = pruneEmptyLeaves(node.second)
  if (!first && !second) return null
  if (!first) return second
  if (!second) return first
  if (first === node.first && second === node.second) return node
  return { ...node, first, second }
}

function replaceLeafWithNode(
  node: SplitNode,
  leafId: string,
  replacement: SplitNode,
): SplitNode {
  if (node.kind === 'leaf') {
    return node.id === leafId ? replacement : node
  }
  const nextFirst = replaceLeafWithNode(node.first, leafId, replacement)
  const nextSecond = replaceLeafWithNode(node.second, leafId, replacement)
  if (nextFirst === node.first && nextSecond === node.second) return node
  return { ...node, first: nextFirst, second: nextSecond }
}

/**
 * 在指定分栏内向右（row）或向下（column）递归拆分出一个新分栏，放入 `newTabId`。
 * `placement === 'before'` 用于向左 / 向上边缘拖放拆分。
 */
export function splitLeaf(
  root: SplitNode,
  targetLeafId: string,
  direction: SplitDirection,
  newTabId: string,
  placement: 'after' | 'before' = 'after',
): { tree: SplitNode; newLeafId: string } {
  const target = findLeaf(root, targetLeafId)
  if (!target) {
    return { tree: root, newLeafId: listLeaves(root)[0]?.id ?? ROOT_LEAF_ID }
  }
  const newLeafId = nextNodeId('leaf')
  const newLeaf = createSingleLeaf(newTabId ? [newTabId] : [], newTabId, newLeafId)
  const branch: SplitBranchNode = {
    kind: 'split',
    id: nextNodeId('split'),
    direction,
    ratio: DEFAULT_SPLIT_RATIO,
    first: placement === 'before' ? newLeaf : target,
    second: placement === 'before' ? target : newLeaf,
  }
  return {
    tree: replaceLeafWithNode(root, targetLeafId, branch),
    newLeafId,
  }
}

export function setSplitRatio(root: SplitNode, branchId: string, ratio: number): SplitNode {
  if (root.kind === 'leaf') return root
  const clamped = clampSplitRatio(ratio)
  if (root.id === branchId) {
    if (root.ratio === clamped) return root
    return { ...root, ratio: clamped }
  }
  const nextFirst = setSplitRatio(root.first, branchId, clamped)
  const nextSecond = setSplitRatio(root.second, branchId, clamped)
  if (nextFirst === root.first && nextSecond === root.second) return root
  return { ...root, first: nextFirst, second: nextSecond }
}

export function setLeafActiveTab(root: SplitNode, leafId: string, tabId: string): SplitNode {
  return updateLeaf(root, leafId, (leaf) => {
    if (leaf.activeTab === tabId) return leaf
    return { ...leaf, activeTab: tabId }
  })
}

export function addOrActivateTabInLeaf(root: SplitNode, leafId: string, tabId: string): { tree: SplitNode; leafId: string } {
  const existing = findLeafByTab(root, tabId)
  if (existing) {
    return { tree: setLeafActiveTab(root, existing.id, tabId), leafId: existing.id }
  }
  const target = findLeaf(root, leafId) ?? listLeaves(root)[0]
  if (!target) {
    const fresh = createSingleLeaf([tabId], tabId)
    return { tree: fresh, leafId: fresh.id }
  }
  return {
    tree: updateLeaf(root, target.id, (leaf) => ({
      ...leaf,
      opened: leaf.opened.includes(tabId) ? leaf.opened : [...leaf.opened, tabId],
      activeTab: tabId,
    })),
    leafId: target.id,
  }
}

/** 找到指定分栏右侧最近的兄弟分栏（沿 `row` 分栏祖先查找）。 */
export function findRightSiblingLeaf(root: SplitNode, sourceLeafId: string): SplitLeafNode | null {
  if (root.kind === 'leaf') return null
  const inFirst = Boolean(findLeaf(root.first, sourceLeafId))
  if (inFirst) {
    const inner = findRightSiblingLeaf(root.first, sourceLeafId)
    if (inner) return inner
    if (root.direction === 'row') {
      return listLeaves(root.second)[0] ?? null
    }
    return null
  }
  return findRightSiblingLeaf(root.second, sourceLeafId)
}

/** 在指定分栏的右侧分栏打开标签页：已有右侧分栏则直接在该分栏新开标签，否则向右拆出新分栏。 */
export function openTabInRightSplit(
  root: SplitNode,
  sourceLeafId: string,
  tabId: string,
  emptyFallbackTabId?: string,
): { tree: SplitNode; leafId: string } {
  const existing = findLeafByTab(root, tabId)
  if (existing) {
    return { tree: setLeafActiveTab(root, existing.id, tabId), leafId: existing.id }
  }
  const sourceLeaf = findLeaf(root, sourceLeafId) ?? listLeaves(root)[0]
  if (!sourceLeaf) {
    const fresh = createSingleLeaf([tabId], tabId)
    return { tree: fresh, leafId: fresh.id }
  }
  let baseTree = root
  if (sourceLeaf.opened.length === 0 && emptyFallbackTabId) {
    baseTree = updateLeaf(baseTree, sourceLeaf.id, (cur) => ({
      ...cur,
      opened: [emptyFallbackTabId],
      activeTab: emptyFallbackTabId,
    }))
  }
  const rightSibling = findRightSiblingLeaf(baseTree, sourceLeaf.id)
  if (rightSibling) {
    return addOrActivateTabInLeaf(baseTree, rightSibling.id, tabId)
  }
  const { tree, newLeafId } = splitLeaf(baseTree, sourceLeaf.id, 'row', tabId, 'after')
  return { tree, leafId: newLeafId }
}

export function replaceTabInLeaf(
  root: SplitNode,
  leafId: string,
  oldTabId: string,
  newTabId: string,
): SplitNode {
  return updateLeaf(root, leafId, (leaf) => {
    const nextOpened = leaf.opened.includes(oldTabId)
      ? leaf.opened.map((id) => (id === oldTabId ? newTabId : id))
      : [...leaf.opened, newTabId]
    return {
      ...leaf,
      opened: dedupeStrings(nextOpened),
      activeTab: newTabId,
    }
  })
}

export function closeTabInTree(
  root: SplitNode,
  tabId: string,
  focusedLeafId: string,
): { tree: SplitNode; focusedLeafId: string; activeTab: string } {
  const owner = findLeafByTab(root, tabId)
  if (!owner) {
    const focus = findLeaf(root, focusedLeafId) ?? listLeaves(root)[0]!
    return { tree: root, focusedLeafId: focus.id, activeTab: focus.activeTab }
  }
  const nextOpened = owner.opened.filter((id) => id !== tabId)
  const nextActive = owner.activeTab === tabId ? (nextOpened.at(-1) ?? '') : owner.activeTab
  const updated = updateLeaf(root, owner.id, (leaf) => ({
    ...leaf,
    opened: nextOpened,
    activeTab: nextActive,
  }))
  if (root.kind === 'leaf') {
    return { tree: updated, focusedLeafId: owner.id, activeTab: nextActive }
  }
  const pruned = pruneEmptyLeaves(updated) ?? createSingleLeaf([], '', ROOT_LEAF_ID)
  const focus = findLeaf(pruned, focusedLeafId) ?? listLeaves(pruned)[0]!
  return { tree: pruned, focusedLeafId: focus.id, activeTab: focus.activeTab }
}

export function closeLeafInTree(
  root: SplitNode,
  leafId: string,
  focusedLeafId: string,
): { tree: SplitNode; focusedLeafId: string; removedTabs: string[] } {
  const target = findLeaf(root, leafId)
  if (!target) {
    const focus = findLeaf(root, focusedLeafId) ?? listLeaves(root)[0]!
    return { tree: root, focusedLeafId: focus.id, removedTabs: [] }
  }
  if (root.kind === 'leaf') {
    return { tree: createSingleLeaf([], '', root.id), focusedLeafId: root.id, removedTabs: target.opened }
  }
  const emptied = updateLeaf(root, leafId, (leaf) => ({ ...leaf, opened: [], activeTab: '' }))
  const pruned = pruneEmptyLeaves(emptied) ?? createSingleLeaf([], '', ROOT_LEAF_ID)
  const focus =
    focusedLeafId === leafId
      ? listLeaves(pruned)[0]!
      : (findLeaf(pruned, focusedLeafId) ?? listLeaves(pruned)[0]!)
  return { tree: pruned, focusedLeafId: focus.id, removedTabs: target.opened }
}

/**
 * 将 `tabId` 从来源分栏移动到目标分栏（同栏排序或跨栏转移）。
 * 若来源分栏变空且树中仍有其他分栏，自动折叠回收来源分栏。
 */
export function moveTabToLeaf(
  root: SplitNode,
  tabId: string,
  targetLeafId: string,
  anchorTabId?: string,
  position: 'before' | 'after' = 'after',
): { tree: SplitNode; focusedLeafId: string } {
  const source = findLeafByTab(root, tabId)
  const target = findLeaf(root, targetLeafId)
  if (!source || !target) {
    return { tree: root, focusedLeafId: target?.id ?? source?.id ?? ROOT_LEAF_ID }
  }

  if (source.id === target.id) {
    if (!anchorTabId || anchorTabId === tabId) {
      return { tree: setLeafActiveTab(root, source.id, tabId), focusedLeafId: source.id }
    }
    const without = source.opened.filter((id) => id !== tabId)
    const idx = without.indexOf(anchorTabId)
    if (idx < 0) return { tree: root, focusedLeafId: source.id }
    const insertAt = position === 'after' ? idx + 1 : idx
    without.splice(insertAt, 0, tabId)
    return {
      tree: updateLeaf(root, source.id, (leaf) => ({ ...leaf, opened: without, activeTab: tabId })),
      focusedLeafId: source.id,
    }
  }

  // 跨栏移动：先从来源移除，再插入目标分栏，最后自动回收空栏
  let nextTree = updateLeaf(root, source.id, (leaf) => {
    const rest = leaf.opened.filter((id) => id !== tabId)
    const active = leaf.activeTab === tabId ? (rest.at(-1) ?? '') : leaf.activeTab
    return { ...leaf, opened: rest, activeTab: active }
  })
  nextTree = updateLeaf(nextTree, target.id, (leaf) => {
    const base = leaf.opened.filter((id) => id !== tabId)
    if (anchorTabId) {
      const idx = base.indexOf(anchorTabId)
      if (idx >= 0) {
        base.splice(position === 'after' ? idx + 1 : idx, 0, tabId)
        return { ...leaf, opened: base, activeTab: tabId }
      }
    }
    base.push(tabId)
    return { ...leaf, opened: base, activeTab: tabId }
  })
  const pruned = pruneEmptyLeaves(nextTree) ?? createSingleLeaf([tabId], tabId, target.id)
  return { tree: pruned, focusedLeafId: target.id }
}

/**
 * 将 `tabId` 拖放到目标分栏的四条边缘热区之一（left/right/top/bottom），直接拆出新分栏并把 `tabId` 移入。
 */
export function moveTabToSplitEdge(
  root: SplitNode,
  tabId: string,
  targetLeafId: string,
  edge: SplitEdge,
): { tree: SplitNode; focusedLeafId: string } {
  const source = findLeafByTab(root, tabId)
  const target = findLeaf(root, targetLeafId)
  if (!source || !target) {
    return { tree: root, focusedLeafId: target?.id ?? source?.id ?? ROOT_LEAF_ID }
  }
  // 同一分栏且只有这一张标签页时，不允许自己跟自己拆成空栏
  if (source.id === target.id && source.opened.length <= 1) {
    return { tree: root, focusedLeafId: source.id }
  }
  const direction: SplitDirection = edge === 'left' || edge === 'right' ? 'row' : 'column'
  const placement: 'before' | 'after' = edge === 'left' || edge === 'top' ? 'before' : 'after'

  // 先在目标分栏旁拆出新分栏（放入 tabId）
  const { tree: splitTree, newLeafId } = splitLeaf(root, target.id, direction, tabId, placement)
  // 再从原分栏移除 tabId，若原分栏变空则自动回收
  const withoutSource = updateLeaf(splitTree, source.id, (leaf) => {
    const rest = leaf.opened.filter((id) => id !== tabId)
    const active = leaf.activeTab === tabId ? (rest.at(-1) ?? '') : leaf.activeTab
    return { ...leaf, opened: rest, activeTab: active }
  })
  const pruned = pruneEmptyLeaves(withoutSource) ?? createSingleLeaf([tabId], tabId, newLeafId)
  return { tree: pruned, focusedLeafId: newLeafId }
}

/** 合并所有分栏回到单栏，保留全部已打开标签页并聚焦原焦点标签。 */
export function collapseToSingleLeaf(root: SplitNode, focusedLeafId: string): { tree: SplitLeafNode; focusedLeafId: string } {
  const focus = findLeaf(root, focusedLeafId) ?? listLeaves(root)[0]
  const all = allOpenedTabs(root)
  const active = focus?.activeTab && all.includes(focus.activeTab) ? focus.activeTab : (all[0] ?? '')
  const single = createSingleLeaf(all, active, ROOT_LEAF_ID)
  return { tree: single, focusedLeafId: single.id }
}

/** 给定鼠标相对于分栏内容区的坐标，计算五区拖放热区（四边 24% 为拆分热区，中心为移入分栏）。 */
export function resolvePaneDropZone(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
): PaneDropZone {
  if (rect.width <= 0 || rect.height <= 0) return 'center'
  const rx = (clientX - rect.left) / rect.width
  const ry = (clientY - rect.top) / rect.height
  const edge = 0.24
  const dLeft = rx
  const dRight = 1 - rx
  const dTop = ry
  const dBottom = 1 - ry
  const minEdge = Math.min(dLeft, dRight, dTop, dBottom)
  if (minEdge > edge) return 'center'
  if (minEdge === dLeft) return 'left'
  if (minEdge === dRight) return 'right'
  if (minEdge === dTop) return 'top'
  return 'bottom'
}

/**
 * 校验并反序列化持久化的分栏树，并与最新的 `validOpened` 对齐：
 * - 删除已不存在的标签页并回收空分栏；
 * - 将 `validOpened` 中未出现在树里的标签页补入首个分栏。
 */
export function normalizeSplitTree(
  raw: unknown,
  validOpened: readonly string[],
  fallbackActiveTab = '',
): SplitNode {
  const validList = dedupeStrings(validOpened)
  const validSet = new Set(validList)
  const usedTabs = new Set<string>()
  const usedLeafIds = new Set<string>()

  const walk = (node: unknown): SplitNode | null => {
    if (!node || typeof node !== 'object') return null
    const rec = node as Record<string, unknown>
    if (rec.kind === 'leaf') {
      const rawId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : nextNodeId('leaf')
      const id = usedLeafIds.has(rawId) ? nextNodeId('leaf') : rawId
      usedLeafIds.add(id)
      const rawOpened = Array.isArray(rec.opened) ? rec.opened.map(String) : []
      const filtered: string[] = []
      for (const tabId of rawOpened) {
        if (!validSet.has(tabId) || usedTabs.has(tabId)) continue
        usedTabs.add(tabId)
        filtered.push(tabId)
      }
      if (!filtered.length) return null
      const rawActive = typeof rec.activeTab === 'string' ? rec.activeTab.trim() : ''
      const activeTab = rawActive && filtered.includes(rawActive) ? rawActive : filtered[0]!
      return { kind: 'leaf', id, opened: filtered, activeTab }
    }
    if (rec.kind === 'split') {
      const direction: SplitDirection = rec.direction === 'column' ? 'column' : 'row'
      const first = walk(rec.first)
      const second = walk(rec.second)
      if (!first && !second) return null
      if (!first) return second
      if (!second) return first
      const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : nextNodeId('split')
      const ratio = clampSplitRatio(typeof rec.ratio === 'number' ? rec.ratio : DEFAULT_SPLIT_RATIO)
      return { kind: 'split', id, direction, ratio, first, second }
    }
    return null
  }

  let tree = walk(raw)
  if (!tree) {
    return createSingleLeaf(validList, fallbackActiveTab)
  }

  const missing = validList.filter((id) => !usedTabs.has(id))
  if (missing.length) {
    const firstLeaf = listLeaves(tree)[0]!
    tree = updateLeaf(tree, firstLeaf.id, (leaf) => ({
      ...leaf,
      opened: [...leaf.opened, ...missing],
      activeTab: leaf.activeTab || missing[0]!,
    }))
  }
  return tree
}

/** 找到分栏树最左上角的叶子分栏 ID（用于承载模式切换、侧栏展开等左上角全局控件）。 */
export function findTopLeftLeafId(node: SplitNode): string {
  let cur = node
  while (cur.kind === 'split') {
    cur = cur.first
  }
  return cur.id
}

/** 找到分栏树最右上角的叶子分栏 ID（用于承载聊天展开、浮层收起等右上角全局控件）。 */
export function findTopRightLeafId(node: SplitNode): string {
  let cur = node
  while (cur.kind === 'split') {
    cur = cur.direction === 'row' ? cur.second : cur.first
  }
  return cur.id
}

/** 收集所有紧贴工作台顶边的叶子分栏 ID（用于顶栏 44px 对齐）。 */
export function collectTopEdgeLeafIds(node: SplitNode): Set<string> {
  const result = new Set<string>()
  const walk = (cur: SplitNode) => {
    if (cur.kind === 'leaf') {
      result.add(cur.id)
      return
    }
    walk(cur.first)
    if (cur.direction === 'row') {
      walk(cur.second)
    }
  }
  walk(node)
  return result
}
