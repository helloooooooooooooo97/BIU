import {
  RECURSIVE_MERGE_CONTAINERS,
  type EditorDoc,
  type EditorDocConflict,
  type EditorDocMergeResult,
  type EditorDocPatch,
  type EditorNode,
} from './types.ts'
import {
  blockContentHash,
  cloneEditorNode,
  editorNodeBlockId,
  stableNodeJson,
} from './block-ids.ts'
import { normalizeEditorDoc } from './normalize.ts'
import { buildMergeMoveContext, deduplicateMergedTree, mergeThreeWayNode } from './merge.ts'

export function isEditorDocPatch(value: unknown): value is EditorDocPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return rec.kind === 'editor-doc-patch-v1'
}

/**
 * Compute a minimal block-level delta patch between `baseRaw` and `nextRaw`.
 * For single-block edits in a large document, this shrinks the wire payload by >99%
 * compared to sending `{ value, doc, baseDoc }`.
 */
export function computeEditorDocPatch(baseRaw: EditorDoc, nextRaw: EditorDoc): EditorDocPatch {
  const baseNeedsNorm = baseRaw.content.some((node) => !editorNodeBlockId(node))
  const nextNeedsNorm = nextRaw.content.some((node) => !editorNodeBlockId(node))
  const base = baseNeedsNorm ? normalizeEditorDoc(baseRaw).doc : baseRaw
  const next = nextNeedsNorm ? normalizeEditorDoc(nextRaw).doc : nextRaw

  const baseById = new Map<string, { node: EditorNode; hash?: string }>()
  const baseOrder: string[] = []
  for (const node of base.content) {
    const id = editorNodeBlockId(node)
    if (!id) continue
    baseOrder.push(id)
    baseById.set(id, { node })
  }

  const nextIds = new Set<string>()
  const nextOrder: string[] = []
  const update: Record<string, EditorNode> = {}
  const insert: Array<{ after: string; node: EditorNode }> = []
  const baseHashes: Record<string, string> = {}
  const baseNodes: Record<string, EditorNode> = {}

  let prevId = ''
  for (const node of next.content) {
    const id = editorNodeBlockId(node)
    if (!id) continue
    nextIds.add(id)
    nextOrder.push(id)
    const prev = baseById.get(id)
    if (!prev) {
      insert.push({ after: prevId, node: cloneEditorNode(node) })
    } else if (prev.node !== node) {
      const prevHash = (prev.hash ??= blockContentHash(prev.node))
      const nextHash = blockContentHash(node)
      if (nextHash !== prevHash) {
        update[id] = cloneEditorNode(node)
        baseHashes[id] = prevHash
        if (RECURSIVE_MERGE_CONTAINERS.has(prev.node.type) && node.type === prev.node.type) {
          baseNodes[id] = cloneEditorNode(prev.node)
        }
      }
    }
    prevId = id
  }

  const remove: string[] = []
  for (const id of baseOrder) {
    if (!nextIds.has(id)) {
      remove.push(id)
      const prev = baseById.get(id)
      if (prev) baseHashes[id] = (prev.hash ??= blockContentHash(prev.node))
    }
  }

  const survivingBase = baseOrder.filter((id) => nextIds.has(id))
  const survivingNext = nextOrder.filter((id) => baseById.has(id))
  const reordered =
    survivingBase.length !== survivingNext.length ||
    survivingBase.some((id, index) => survivingNext[index] !== id)

  const patch: EditorDocPatch = { kind: 'editor-doc-patch-v1' }
  if (Object.keys(update).length > 0) patch.update = update
  if (insert.length > 0) patch.insert = insert
  if (remove.length > 0) patch.remove = remove
  if (reordered) patch.order = nextOrder
  if (Object.keys(baseHashes).length > 0) patch.baseHashes = baseHashes
  if (Object.keys(baseNodes).length > 0) patch.baseNodes = baseNodes
  return patch
}

/**
 * Apply an `EditorDocPatch` onto `remoteRaw`.
 * - When `strictMerge` is `false` (version matches), applies deterministically in O(blocks).
 * - When `strictMerge` is `true` (concurrent edit bumped version), performs block-level 3-way merge
 *   using `patch.baseHashes` (and recursive container 3-way merge using `patch.baseNodes` when present)
 *   without needing the client to upload `baseDoc`.
 */
export function applyEditorDocPatch(
  remoteRaw: EditorDoc,
  patch: EditorDocPatch,
  opts?: { strictMerge?: boolean },
): EditorDocMergeResult {
  const strict = opts?.strictMerge === true
  const remote = strict ? normalizeEditorDoc(remoteRaw).doc : remoteRaw
  const updateMap = patch.update ?? {}
  const removeSet = new Set(patch.remove ?? [])
  const inserts = patch.insert ?? []
  const baseHashes = patch.baseHashes ?? {}
  const baseNodes = patch.baseNodes ?? {}

  const conflicts: EditorDocConflict[] = []
  const changedBlockIds: string[] = []

  const nextNodes: EditorNode[] = []
  const handledUpdates = new Set<string>()

  for (const remoteNode of remote.content) {
    const id = editorNodeBlockId(remoteNode)

    if (removeSet.has(id)) {
      if (!strict || !baseHashes[id] || blockContentHash(remoteNode) === baseHashes[id]) {
        changedBlockIds.push(id)
        continue
      }
      conflicts.push({ blockId: id, reason: 'modified-deleted', base: null, local: null, remote: remoteNode })
      nextNodes.push(remoteNode)
      continue
    }

    if (Object.prototype.hasOwnProperty.call(updateMap, id)) {
      handledUpdates.add(id)
      const localNode = updateMap[id]!
      if (!strict) {
        nextNodes.push(localNode)
        changedBlockIds.push(id)
      } else {
        const remoteHash = blockContentHash(remoteNode)
        const localHash = blockContentHash(localNode)
        if (localHash === remoteHash || !baseHashes[id] || remoteHash === baseHashes[id]) {
          nextNodes.push(localNode)
          if (localHash !== remoteHash) changedBlockIds.push(id)
        } else {
          const baseNode = baseNodes[id]
          if (
            baseNode &&
            RECURSIVE_MERGE_CONTAINERS.has(remoteNode.type) &&
            baseNode.type === remoteNode.type &&
            localNode.type === remoteNode.type &&
            Array.isArray(baseNode.content) &&
            Array.isArray(localNode.content) &&
            Array.isArray(remoteNode.content)
          ) {
            const moveCtx = buildMergeMoveContext([baseNode], [localNode], [remoteNode], '')
            const mergedNode = mergeThreeWayNode(
              id,
              baseNode,
              localNode,
              remoteNode,
              stableNodeJson(baseNode),
              stableNodeJson(localNode),
              stableNodeJson(remoteNode),
              conflicts,
              changedBlockIds,
              moveCtx,
            )
            const deduped = deduplicateMergedTree([mergedNode], conflicts, moveCtx)[0] ?? mergedNode
            nextNodes.push(deduped)
            if (blockContentHash(deduped) !== remoteHash && !changedBlockIds.includes(id)) {
              changedBlockIds.push(id)
            }
          } else {
            conflicts.push({ blockId: id, reason: 'both-modified', base: baseNode ?? null, local: localNode, remote: remoteNode })
            nextNodes.push(localNode)
          }
        }
      }
      continue
    }

    nextNodes.push(remoteNode)
  }

  // Updates targeting blocks that remote deleted concurrently
  for (const [id, localNode] of Object.entries(updateMap)) {
    if (handledUpdates.has(id)) continue
    if (strict) {
      conflicts.push({ blockId: id, reason: 'modified-deleted', base: baseNodes[id] ?? null, local: localNode, remote: null })
    }
    nextNodes.push(localNode)
    changedBlockIds.push(id)
  }

  // Apply insertions anchored after their preceding blockId (preserving multi-insert chains)
  if (inserts.length > 0) {
    const existingIds = new Set(nextNodes.map(editorNodeBlockId))
    for (const item of inserts) {
      const node = item.node
      const id = editorNodeBlockId(node)
      if (id && existingIds.has(id)) {
        const existingIdx = nextNodes.findIndex((candidate) => editorNodeBlockId(candidate) === id)
        if (existingIdx >= 0) {
          const existing = nextNodes[existingIdx]!
          const existingHash = blockContentHash(existing)
          const incomingHash = blockContentHash(node)
          if (!strict) {
            nextNodes[existingIdx] = node
            if (existingHash !== incomingHash) changedBlockIds.push(id)
          } else if (existingHash !== incomingHash) {
            conflicts.push({ blockId: id, reason: 'both-modified', base: null, local: node, remote: existing })
            nextNodes[existingIdx] = node
          }
        }
        continue
      }
      if (id) {
        existingIds.add(id)
        changedBlockIds.push(id)
      }
      if (!item.after) {
        nextNodes.unshift(node)
      } else {
        const idx = nextNodes.findIndex((candidate) => editorNodeBlockId(candidate) === item.after)
        if (idx >= 0) nextNodes.splice(idx + 1, 0, node)
        else nextNodes.push(node)
      }
    }
  }

  // Apply explicit reorder if surviving blocks were reordered
  let orderedNodes = nextNodes
  if (Array.isArray(patch.order) && patch.order.length > 0) {
    const byId = new Map<string, EditorNode>()
    for (const node of nextNodes) {
      const id = editorNodeBlockId(node)
      if (id) byId.set(id, node)
    }
    const reorderedList: EditorNode[] = []
    const emitted = new Set<string>()
    for (const id of patch.order) {
      const node = byId.get(id)
      if (node && !emitted.has(id)) {
        emitted.add(id)
        reorderedList.push(node)
      }
    }
    for (const node of nextNodes) {
      const id = editorNodeBlockId(node)
      if (!id || !emitted.has(id)) reorderedList.push(node)
    }
    orderedNodes = reorderedList
  }

  const mergedDoc: EditorDoc = { type: 'doc', content: orderedNodes }
  if (conflicts.length > 0) {
    return { ok: false, conflicts, mergedPreview: mergedDoc }
  }
  const merged = changedBlockIds.length > 0 || Boolean(patch.order?.length)
  return { ok: true, doc: mergedDoc, merged, changedBlockIds }
}
