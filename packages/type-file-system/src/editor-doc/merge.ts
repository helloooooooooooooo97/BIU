import {
  RECURSIVE_MERGE_CONTAINERS,
  type EditorDoc,
  type EditorDocConflict,
  type EditorDocMergeResult,
  type EditorNode,
} from './types.ts'
import {
  cloneEditorNode,
  editorNodeBlockId,
  ensureNonEmptyContainer,
  stableNodeJson,
} from './block-ids.ts'
import { normalizeEditorDoc } from './normalize.ts'

type GlobalBlockEntry = {
  parentId: string
  node: EditorNode
  hash: string
}

type MovePlanKind =
  | 'single-moved'
  | 'same-dest-moved'
  | 'both-moved-conflict'
  | 'moved-deleted-local'
  | 'moved-deleted-remote'
  | 'duplicate-insert-conflict'

type CrossContainerMovePlan = {
  blockId: string
  kind: MovePlanKind
  winnerParentId: string
  winnerSide: 'local' | 'remote' | 'both'
  base: EditorNode | null
  local: EditorNode | null
  remote: EditorNode | null
  baseHash: string
  localHash: string
  remoteHash: string
}

type MergeMoveContext = {
  baseGlobal: Map<string, GlobalBlockEntry>
  localGlobal: Map<string, GlobalBlockEntry>
  remoteGlobal: Map<string, GlobalBlockEntry>
  movePlans: Map<string, CrossContainerMovePlan>
  forceRecurseContainerIds: Set<string>
  emittedGlobalIds: Set<string>
  reportedConflictIds: Set<string>
}

function indexGlobalBlocks(
  nodes: readonly EditorNode[],
  rootParentId = '',
): { entries: Map<string, GlobalBlockEntry>; ancestors: Map<string, string[]> } {
  const entries = new Map<string, GlobalBlockEntry>()
  const ancestors = new Map<string, string[]>()

  const walk = (list: readonly EditorNode[], parentId: string, path: string[]) => {
    for (const node of list) {
      const id = editorNodeBlockId(node)
      if (id && !entries.has(id)) {
        entries.set(id, { parentId, node, hash: stableNodeJson(node) })
        ancestors.set(id, path)
      }
      if (Array.isArray(node.content) && node.content.length > 0) {
        const nextParent = id || parentId
        const nextPath = id ? [...path, id] : path
        walk(node.content, nextParent, nextPath)
      }
    }
  }

  walk(nodes, rootParentId, rootParentId ? [rootParentId] : [])
  return { entries, ancestors }
}

export function buildMergeMoveContext(
  baseNodes: readonly EditorNode[],
  localNodes: readonly EditorNode[],
  remoteNodes: readonly EditorNode[],
  rootParentId = '',
): MergeMoveContext {
  const bIdx = indexGlobalBlocks(baseNodes, rootParentId)
  const lIdx = indexGlobalBlocks(localNodes, rootParentId)
  const rIdx = indexGlobalBlocks(remoteNodes, rootParentId)
  const movePlans = new Map<string, CrossContainerMovePlan>()
  const forceRecurseContainerIds = new Set<string>()

  const markAncestors = (ancMap: Map<string, string[]>, id: string, parentId: string) => {
    if (parentId) forceRecurseContainerIds.add(parentId)
    const anc = ancMap.get(id)
    if (anc) {
      for (const a of anc) {
        if (a) forceRecurseContainerIds.add(a)
      }
    }
  }

  const allIds = new Set<string>([...bIdx.entries.keys(), ...lIdx.entries.keys(), ...rIdx.entries.keys()])
  for (const id of allIds) {
    const b = bIdx.entries.get(id)
    const l = lIdx.entries.get(id)
    const r = rIdx.entries.get(id)

    if (b && l && r) {
      const localMoved = l.parentId !== b.parentId
      const remoteMoved = r.parentId !== b.parentId
      if (!localMoved && !remoteMoved) continue

      if (localMoved && !remoteMoved) {
        movePlans.set(id, {
          blockId: id,
          kind: 'single-moved',
          winnerParentId: l.parentId,
          winnerSide: 'local',
          base: b.node,
          local: l.node,
          remote: r.node,
          baseHash: b.hash,
          localHash: l.hash,
          remoteHash: r.hash,
        })
      } else if (!localMoved && remoteMoved) {
        movePlans.set(id, {
          blockId: id,
          kind: 'single-moved',
          winnerParentId: r.parentId,
          winnerSide: 'remote',
          base: b.node,
          local: l.node,
          remote: r.node,
          baseHash: b.hash,
          localHash: l.hash,
          remoteHash: r.hash,
        })
      } else if (l.parentId === r.parentId) {
        movePlans.set(id, {
          blockId: id,
          kind: 'same-dest-moved',
          winnerParentId: l.parentId,
          winnerSide: 'both',
          base: b.node,
          local: l.node,
          remote: r.node,
          baseHash: b.hash,
          localHash: l.hash,
          remoteHash: r.hash,
        })
      } else {
        movePlans.set(id, {
          blockId: id,
          kind: 'both-moved-conflict',
          winnerParentId: l.parentId,
          winnerSide: 'local',
          base: b.node,
          local: l.node,
          remote: r.node,
          baseHash: b.hash,
          localHash: l.hash,
          remoteHash: r.hash,
        })
      }
      markAncestors(bIdx.ancestors, id, b.parentId)
      markAncestors(lIdx.ancestors, id, l.parentId)
      markAncestors(rIdx.ancestors, id, r.parentId)
    } else if (b && l && !r && l.parentId !== b.parentId) {
      movePlans.set(id, {
        blockId: id,
        kind: 'moved-deleted-local',
        winnerParentId: l.parentId,
        winnerSide: 'local',
        base: b.node,
        local: l.node,
        remote: null,
        baseHash: b.hash,
        localHash: l.hash,
        remoteHash: '',
      })
      markAncestors(bIdx.ancestors, id, b.parentId)
      markAncestors(lIdx.ancestors, id, l.parentId)
    } else if (b && !l && r && r.parentId !== b.parentId) {
      movePlans.set(id, {
        blockId: id,
        kind: 'moved-deleted-remote',
        winnerParentId: r.parentId,
        winnerSide: 'remote',
        base: b.node,
        local: null,
        remote: r.node,
        baseHash: b.hash,
        localHash: '',
        remoteHash: r.hash,
      })
      markAncestors(bIdx.ancestors, id, b.parentId)
      markAncestors(rIdx.ancestors, id, r.parentId)
    } else if (!b && l && r && l.parentId !== r.parentId) {
      movePlans.set(id, {
        blockId: id,
        kind: 'duplicate-insert-conflict',
        winnerParentId: l.parentId,
        winnerSide: 'local',
        base: null,
        local: l.node,
        remote: r.node,
        baseHash: '',
        localHash: l.hash,
        remoteHash: r.hash,
      })
      markAncestors(lIdx.ancestors, id, l.parentId)
      markAncestors(rIdx.ancestors, id, r.parentId)
    }
  }

  return {
    baseGlobal: bIdx.entries,
    localGlobal: lIdx.entries,
    remoteGlobal: rIdx.entries,
    movePlans,
    forceRecurseContainerIds,
    emittedGlobalIds: new Set<string>(),
    reportedConflictIds: new Set<string>(),
  }
}

function rewriteInsertedSubtree(
  node: EditorNode,
  side: 'local' | 'remote',
  conflicts: EditorDocConflict[],
  changedBlockIds: string[],
  moveCtx: MergeMoveContext,
): EditorNode | null {
  if (moveCtx.movePlans.size === 0) return cloneEditorNode(node)
  const clone = cloneEditorNode(node)
  if (!Array.isArray(clone.content) || clone.content.length === 0) return clone

  const parentId = editorNodeBlockId(clone)
  const nextKids: EditorNode[] = []
  let changed = false
  for (const child of clone.content) {
    const childId = editorNodeBlockId(child)
    if (childId) {
      const plan = moveCtx.movePlans.get(childId)
      if (plan) {
        changed = true
        if (
          plan.winnerParentId !== parentId ||
          (plan.winnerSide !== 'both' && plan.winnerSide !== side) ||
          moveCtx.emittedGlobalIds.has(childId)
        ) {
          continue
        }
        moveCtx.emittedGlobalIds.add(childId)
        nextKids.push(resolveMovedPlanNode(plan, conflicts, changedBlockIds, moveCtx))
        changedBlockIds.push(childId)
        continue
      }
      if (moveCtx.emittedGlobalIds.has(childId)) {
        changed = true
        continue
      }
      moveCtx.emittedGlobalIds.add(childId)
    }
    const rewrittenChild = rewriteInsertedSubtree(child, side, conflicts, changedBlockIds, moveCtx)
    if (rewrittenChild) {
      if (rewrittenChild !== child) changed = true
      nextKids.push(rewrittenChild)
    } else {
      changed = true
    }
  }

  if (!changed) return clone
  return { ...clone, content: ensureNonEmptyContainer(clone, nextKids) }
}

function resolveMovedPlanNode(
  plan: CrossContainerMovePlan,
  conflicts: EditorDocConflict[],
  changedBlockIds: string[],
  moveCtx: MergeMoveContext,
): EditorNode {
  if (plan.kind === 'both-moved-conflict') {
    if (!moveCtx.reportedConflictIds.has(plan.blockId)) {
      conflicts.push({
        blockId: plan.blockId,
        reason: 'both-modified',
        base: plan.base,
        local: plan.local,
        remote: plan.remote,
      })
      moveCtx.reportedConflictIds.add(plan.blockId)
    }
    return rewriteInsertedSubtree(plan.local!, 'local', conflicts, changedBlockIds, moveCtx) ?? cloneEditorNode(plan.local!)
  }
  if (plan.kind === 'moved-deleted-local') {
    if (!moveCtx.reportedConflictIds.has(plan.blockId)) {
      conflicts.push({
        blockId: plan.blockId,
        reason: 'modified-deleted',
        base: plan.base,
        local: plan.local,
        remote: null,
      })
      moveCtx.reportedConflictIds.add(plan.blockId)
    }
    return rewriteInsertedSubtree(plan.local!, 'local', conflicts, changedBlockIds, moveCtx) ?? cloneEditorNode(plan.local!)
  }
  if (plan.kind === 'moved-deleted-remote') {
    if (!moveCtx.reportedConflictIds.has(plan.blockId)) {
      conflicts.push({
        blockId: plan.blockId,
        reason: 'modified-deleted',
        base: plan.base,
        local: null,
        remote: plan.remote,
      })
      moveCtx.reportedConflictIds.add(plan.blockId)
    }
    return rewriteInsertedSubtree(plan.remote!, 'remote', conflicts, changedBlockIds, moveCtx) ?? cloneEditorNode(plan.remote!)
  }
  if (plan.kind === 'duplicate-insert-conflict') {
    if (!moveCtx.reportedConflictIds.has(plan.blockId)) {
      conflicts.push({
        blockId: plan.blockId,
        reason: 'both-modified',
        base: null,
        local: plan.local,
        remote: plan.remote,
      })
      moveCtx.reportedConflictIds.add(plan.blockId)
    }
    return rewriteInsertedSubtree(plan.local!, 'local', conflicts, changedBlockIds, moveCtx) ?? cloneEditorNode(plan.local!)
  }

  return mergeThreeWayNode(
    plan.blockId,
    plan.base!,
    plan.local!,
    plan.remote!,
    plan.baseHash,
    plan.localHash,
    plan.remoteHash,
    conflicts,
    changedBlockIds,
    moveCtx,
  )
}

export function mergeThreeWayNode(
  id: string,
  baseNode: EditorNode,
  localNode: EditorNode,
  remoteNode: EditorNode,
  bHash: string,
  lHash: string,
  rHash: string,
  conflicts: EditorDocConflict[],
  changedBlockIds: string[],
  moveCtx: MergeMoveContext,
): EditorNode {
  const canRecurse =
    RECURSIVE_MERGE_CONTAINERS.has(baseNode.type) &&
    localNode.type === baseNode.type &&
    remoteNode.type === baseNode.type &&
    Array.isArray(baseNode.content) &&
    Array.isArray(localNode.content) &&
    Array.isArray(remoteNode.content)

  const mustRecurse = canRecurse && moveCtx.forceRecurseContainerIds.has(id)

  if (!mustRecurse) {
    if (lHash === rHash) {
      return cloneEditorNode(localNode)
    }
    if (lHash === bHash) {
      changedBlockIds.push(id)
      return cloneEditorNode(remoteNode)
    }
    if (rHash === bHash) {
      changedBlockIds.push(id)
      return cloneEditorNode(localNode)
    }
  }

  if (canRecurse) {
    const bAttrSig = stableNodeJson(baseNode.attrs ?? {})
    const lAttrSig = stableNodeJson(localNode.attrs ?? {})
    const rAttrSig = stableNodeJson(remoteNode.attrs ?? {})
    const attrsConflict = lAttrSig !== rAttrSig && lAttrSig !== bAttrSig && rAttrSig !== bAttrSig
    const mergedAttrs =
      lAttrSig === bAttrSig
        ? cloneEditorNode(remoteNode.attrs ?? {})
        : cloneEditorNode(localNode.attrs ?? {})
    const mergedKids = ensureNonEmptyContainer(
      baseNode,
      mergeNodeListsRecursive(
        baseNode.content!,
        localNode.content!,
        remoteNode.content!,
        conflicts,
        changedBlockIds,
        moveCtx,
        id,
      ),
    )
    if (attrsConflict) {
      conflicts.push({ blockId: id, reason: 'both-modified', base: baseNode, local: localNode, remote: remoteNode })
      moveCtx.reportedConflictIds.add(id)
    }
    return { ...cloneEditorNode(baseNode), attrs: mergedAttrs, content: mergedKids }
  }

  conflicts.push({ blockId: id, reason: 'both-modified', base: baseNode, local: localNode, remote: remoteNode })
  moveCtx.reportedConflictIds.add(id)
  return cloneEditorNode(localNode)
}

export function deduplicateMergedTree(
  nodes: EditorNode[],
  conflicts: EditorDocConflict[],
  moveCtx: MergeMoveContext,
): EditorNode[] {
  const seen = new Set<string>()
  const walk = (list: EditorNode[], parentNode?: EditorNode): EditorNode[] => {
    const out: EditorNode[] = []
    for (const node of list) {
      const id = editorNodeBlockId(node)
      if (id) {
        if (seen.has(id)) {
          if (!moveCtx.reportedConflictIds.has(id)) {
            conflicts.push({
              blockId: id,
              reason: 'both-modified',
              base: moveCtx.baseGlobal.get(id)?.node ?? null,
              local: moveCtx.localGlobal.get(id)?.node ?? null,
              remote: moveCtx.remoteGlobal.get(id)?.node ?? null,
            })
            moveCtx.reportedConflictIds.add(id)
          }
          continue
        }
        seen.add(id)
      }
      if (Array.isArray(node.content)) {
        const nextKids = walk(node.content, node)
        out.push({ ...node, content: nextKids })
      } else {
        out.push(node)
      }
    }
    return parentNode ? ensureNonEmptyContainer(parentNode, out) : out
  }
  return walk(nodes)
}

function mergeNodeListsRecursive(
  baseList: readonly EditorNode[],
  localList: readonly EditorNode[],
  remoteList: readonly EditorNode[],
  conflicts: EditorDocConflict[],
  changedBlockIds: string[],
  moveCtx: MergeMoveContext,
  curParentId = '',
): EditorNode[] {
  const mapById = (nodes: readonly EditorNode[]) => {
    const map = new Map<string, { node: EditorNode; index: number; hash: string }>()
    nodes.forEach((node, index) => {
      const id = editorNodeBlockId(node)
      if (id) map.set(id, { node, index, hash: stableNodeJson(node) })
    })
    return map
  }

  const baseMap = mapById(baseList)
  const localMap = mapById(localList)
  const remoteMap = mapById(remoteList)

  const collectInsertions = (nodes: readonly EditorNode[]) => {
    const buckets = new Map<string, EditorNode[]>()
    let anchor = ''
    for (const node of nodes) {
      const id = editorNodeBlockId(node)
      if (baseMap.has(id)) {
        anchor = id
      } else {
        const list = buckets.get(anchor) ?? []
        list.push(node)
        buckets.set(anchor, list)
      }
    }
    return buckets
  }

  const localIns = collectInsertions(localList)
  const remoteIns = collectInsertions(remoteList)
  const mergedContent: EditorNode[] = []
  const emittedIds = new Set<string>()

  const emitInsertedNode = (node: EditorNode, side: 'local' | 'remote') => {
    const id = editorNodeBlockId(node)
    if (id && (emittedIds.has(id) || moveCtx.emittedGlobalIds.has(id))) return

    const plan = id ? moveCtx.movePlans.get(id) : undefined
    if (plan) {
      if (plan.winnerParentId !== curParentId) return
      if (plan.winnerSide !== 'both' && plan.winnerSide !== side) return
      const resolved = resolveMovedPlanNode(plan, conflicts, changedBlockIds, moveCtx)
      emittedIds.add(id)
      moveCtx.emittedGlobalIds.add(id)
      mergedContent.push(resolved)
      changedBlockIds.push(id)
      return
    }

    if (id && !moveCtx.baseGlobal.has(id) && moveCtx.localGlobal.has(id) && moveCtx.remoteGlobal.has(id)) {
      const lEntry = moveCtx.localGlobal.get(id)!
      const rEntry = moveCtx.remoteGlobal.get(id)!
      if (lEntry.hash !== rEntry.hash) {
        if (!moveCtx.reportedConflictIds.has(id)) {
          conflicts.push({ blockId: id, reason: 'both-modified', base: null, local: lEntry.node, remote: rEntry.node })
          moveCtx.reportedConflictIds.add(id)
        }
        emittedIds.add(id)
        moveCtx.emittedGlobalIds.add(id)
        const kept = rewriteInsertedSubtree(lEntry.node, 'local', conflicts, changedBlockIds, moveCtx)
        if (kept) mergedContent.push(kept)
        changedBlockIds.push(id)
        return
      }
    }

    const rewritten = rewriteInsertedSubtree(node, side, conflicts, changedBlockIds, moveCtx)
    if (!rewritten) return
    if (id) {
      emittedIds.add(id)
      moveCtx.emittedGlobalIds.add(id)
      changedBlockIds.push(id)
    }
    mergedContent.push(rewritten)
  }

  const emitBucket = (anchor: string) => {
    const rList = remoteIns.get(anchor) ?? []
    const lList = localIns.get(anchor) ?? []
    for (const node of rList) emitInsertedNode(node, 'remote')
    for (const node of lList) emitInsertedNode(node, 'local')
  }

  emitBucket('')

  for (const baseNode of baseList) {
    const id = editorNodeBlockId(baseNode)
    const bHash = baseMap.get(id)!.hash
    const l = localMap.get(id)
    const r = remoteMap.get(id)

    if (l && r) {
      const mergedNode = mergeThreeWayNode(
        id,
        baseNode,
        l.node,
        r.node,
        bHash,
        l.hash,
        r.hash,
        conflicts,
        changedBlockIds,
        moveCtx,
      )
      mergedContent.push(mergedNode)
      emittedIds.add(id)
      if (id) moveCtx.emittedGlobalIds.add(id)
    } else if (!l && !r) {
      // Both deleted or moved out -> drop from this parent
    } else if (!l && r) {
      const movePlan = moveCtx.movePlans.get(id)
      if (movePlan && movePlan.winnerParentId !== curParentId) {
        changedBlockIds.push(id)
      } else if (r.hash === bHash) {
        changedBlockIds.push(id)
      } else {
        conflicts.push({ blockId: id, reason: 'modified-deleted', base: baseNode, local: null, remote: r.node })
        moveCtx.reportedConflictIds.add(id)
        const kept = rewriteInsertedSubtree(r.node, 'remote', conflicts, changedBlockIds, moveCtx)
        if (kept) {
          mergedContent.push(kept)
          emittedIds.add(id)
          if (id) moveCtx.emittedGlobalIds.add(id)
        }
      }
    } else if (l && !r) {
      const movePlan = moveCtx.movePlans.get(id)
      if (movePlan && movePlan.winnerParentId !== curParentId) {
        changedBlockIds.push(id)
      } else if (l.hash === bHash) {
        changedBlockIds.push(id)
      } else {
        conflicts.push({ blockId: id, reason: 'modified-deleted', base: baseNode, local: l.node, remote: null })
        moveCtx.reportedConflictIds.add(id)
        const kept = rewriteInsertedSubtree(l.node, 'local', conflicts, changedBlockIds, moveCtx)
        if (kept) {
          mergedContent.push(kept)
          emittedIds.add(id)
          if (id) moveCtx.emittedGlobalIds.add(id)
        }
      }
    }

    emitBucket(id)
  }

  return mergedContent
}

/**
 * Industry-standard Recursive Block-Level 3-Way Merge (`mergeEditorDocs(base, local, remote)`).
 *
 * - Non-overlapping block edits (including concurrent edits inside different columns or table cells!)
 *   merge automatically with ZERO data loss and ZERO false conflicts.
 * - Cross-container block moves are tracked globally so moving a block while the other side edits it
 *   keeps the moved location with the content edit (zero duplication!), and conflicting cross-container
 *   moves emit a `both-modified` conflict with a deduplicated `mergedPreview`.
 * - Independent insertions at different positions are both preserved.
 * - Independent deletions are honored unless the other side modified the deleted block.
 * - True same-block concurrent edits return structured `conflicts` + a non-destructive
 *   `mergedPreview` (keeping local version on conflicted blocks by default so user input
 *   is never silently discarded).
 */
export function mergeEditorDocs(baseRaw: EditorDoc, localRaw: EditorDoc, remoteRaw: EditorDoc): EditorDocMergeResult {
  const base = normalizeEditorDoc(baseRaw).doc
  const local = normalizeEditorDoc(localRaw).doc
  const remote = normalizeEditorDoc(remoteRaw).doc

  const conflicts: EditorDocConflict[] = []
  const changedBlockIds: string[] = []
  const moveCtx = buildMergeMoveContext(base.content, local.content, remote.content, '')
  const rawMergedContent = mergeNodeListsRecursive(
    base.content,
    local.content,
    remote.content,
    conflicts,
    changedBlockIds,
    moveCtx,
    '',
  )
  const mergedContent = deduplicateMergedTree(rawMergedContent, conflicts, moveCtx)

  const mergedDoc: EditorDoc = { type: 'doc', content: mergedContent }
  if (conflicts.length > 0) {
    return { ok: false, conflicts, mergedPreview: mergedDoc }
  }
  const merged = stableNodeJson(mergedDoc) !== stableNodeJson(remote)
  return { ok: true, doc: mergedDoc, merged, changedBlockIds }
}
