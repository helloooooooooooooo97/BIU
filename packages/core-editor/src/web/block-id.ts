import { Extension } from '@tiptap/core'
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state'
import { AddMarkStep, AttrStep, RemoveMarkStep, ReplaceAroundStep, ReplaceStep } from '@tiptap/pm/transform'
import type { Node as PmNode } from '@tiptap/pm/model'
import type { Editor } from '@tiptap/core'
import { kindLabel } from './block-kind-label.ts'

export { kindLabel }
import {
  ADDRESSABLE_BLOCK_TYPES,
  matchFenceCloseLine,
  normalizeEditorDoc,
  parseFenceOpenLine,
  stableNodeJson,
  type EditorDoc,
  type EditorNode,
} from '@biu/type-file-system/editor-doc'
import { createPageBlockId, isPageBlockId } from '../page-block-fence.ts'
import { withCodeFenceId } from './code-md.ts'

const assignKey = new PluginKey('page-block-ids-all')
const STAMP_LINE = / <!-- biu:([a-z0-9]{6,32}) -->/gi
const STAMP_TEST = / <!-- biu:([a-z0-9]{6,32}) -->/i
const BLOCK_TYPES = new Set<string>(ADDRESSABLE_BLOCK_TYPES)

function isAddressablePmNode(node: PmNode): boolean {
  if (!BLOCK_TYPES.has(node.type.name)) return false
  return node.type.name === 'editorBlock' || 'blockId' in node.attrs
}

function walkAddressableSubtree(
  root: PmNode,
  rootPos: number,
  fn: (node: PmNode, pos: number) => void,
) {
  if (isAddressablePmNode(root)) {
    fn(root, rootPos)
  }
  if (root.isTextblock || root.isLeaf) return
  const base = rootPos + 1
  root.descendants((desc, relPos) => {
    if (isAddressablePmNode(desc)) {
      fn(desc, base + relPos)
    }
    if (desc.isTextblock || desc.isLeaf) return false
    return true
  })
}

function walkAllAddressable(doc: PmNode, fn: (node: PmNode, pos: number) => void) {
  doc.descendants((node, pos) => {
    if (isAddressablePmNode(node)) {
      fn(node, pos)
    }
    if (node.isTextblock || node.isLeaf) return false
    return true
  })
}

export function nodeBlockId(node: PmNode) {
  if (node.type.name === 'editorBlock' && isPageBlockId(node.attrs.id)) return String(node.attrs.id).trim()
  return isPageBlockId(node.attrs.blockId) ? String(node.attrs.blockId).trim() : ''
}

function isRemoteSyncTransaction(tr: Transaction): boolean {
  if (tr.getMeta('y-sync$')) return true
  const root = tr.getMeta('appendedTransaction') as Transaction | undefined
  return Boolean(root?.getMeta('y-sync$'))
}

function isEditorBlockIdDesynced(node: PmNode): boolean {
  if (node.type.name !== 'editorBlock') return false
  const id = isPageBlockId(node.attrs.id) ? String(node.attrs.id).trim() : ''
  const blockId = isPageBlockId(node.attrs.blockId) ? String(node.attrs.blockId).trim() : ''
  if (!id || !blockId) return true
  return id !== blockId || node.attrs.id !== id || node.attrs.blockId !== blockId
}

function isNodeBlockIdDirty(node: PmNode, idCounts: ReadonlyMap<string, number>): boolean {
  const id = nodeBlockId(node)
  if (!id) return true
  if ((idCounts.get(id) ?? 0) > 1) return true
  return isEditorBlockIdDesynced(node)
}

export function listDocBlocks(doc: PmNode) {
  const out: { id: string; kind: string; label: string; pos: number; parentId?: string }[] = []
  const stack: Array<{ end: number; id: string }> = []
  doc.descendants((node, pos) => {
    while (stack.length > 0 && pos >= stack[stack.length - 1]!.end) {
      stack.pop()
    }
    const id = nodeBlockId(node)
    if (id && isAddressablePmNode(node)) {
      const parentId = stack.length > 0 ? stack[stack.length - 1]!.id : undefined
      const label = node.textContent.replace(/\s+/g, ' ').trim() || kindLabel(node.type.name)
      out.push({
        id,
        kind: node.type.name,
        label,
        pos,
        ...(parentId ? { parentId } : {}),
      })
      if (!node.isTextblock && !node.isLeaf) {
        stack.push({ end: pos + node.nodeSize, id })
      }
    }
    if (node.isTextblock || node.isLeaf) return false
    return true
  })
  return out
}

type BlockIdPluginState = {
  idCounts: Map<string, number>
  /** 本次事务触及范围内缺少 blockId 或出现重复 blockId 的块位置（含任意深度嵌套块，按 pos 降序） */
  dirtyPositions: number[]
  /** 无法增量推导或收到显式 assignKey meta 时退回全量校验 */
  fullScan: boolean
}

const EMPTY_POSITIONS: number[] = []

function buildInitialBlockIdState(doc: PmNode): BlockIdPluginState {
  const idCounts = new Map<string, number>()
  const dirtyPositions: number[] = []
  walkAllAddressable(doc, (node, pos) => {
    const id = nodeBlockId(node)
    if (!id) {
      dirtyPositions.push(pos)
      return
    }
    const nextCount = (idCounts.get(id) ?? 0) + 1
    idCounts.set(id, nextCount)
    if (nextCount > 1 || isEditorBlockIdDesynced(node)) {
      dirtyPositions.push(pos)
    }
  })
  if (dirtyPositions.length > 1) dirtyPositions.sort((a, b) => b - a)
  return { idCounts, dirtyPositions, fullScan: false }
}

/** 返回文档中与 `[from, to]` 相交的顶层子块索引半开区间 `[startIdx, endIdx)` 及首块起始偏移。 */
function topLevelChildRange(doc: PmNode, from: number, to: number): { startIdx: number; endIdx: number; startPos: number } {
  const size = doc.content.size
  const clampedFrom = Math.max(0, Math.min(from, size))
  const clampedTo = Math.max(clampedFrom, Math.min(to, size))
  const $from = doc.resolve(clampedFrom)
  const $to = doc.resolve(clampedTo)
  const startIdx = $from.index(0)
  const endIdx = $to.indexAfter(0)
  const startPos = $from.depth >= 1 ? $from.before(1) : clampedFrom
  return { startIdx, endIdx, startPos }
}

function adjustIdCount(counts: Map<string, number>, id: string, delta: number) {
  if (!id) return
  const next = (counts.get(id) ?? 0) + delta
  if (next <= 0) counts.delete(id)
  else counts.set(id, next)
}

function isPureInlineSlice(slice: ReplaceStep['slice']): boolean {
  if (slice.openStart !== 0 || slice.openEnd !== 0) return false
  let inlineOnly = true
  slice.content.forEach((child) => {
    if (!child.isInline) inlineOnly = false
  })
  return inlineOnly
}

export function getBlockIdCounts(state: EditorState): ReadonlyMap<string, number> | null {
  return assignKey.getState(state)?.idCounts ?? null
}

function applyBlockIdState(
  tr: Transaction,
  prev: BlockIdPluginState,
  oldDoc: PmNode,
  newDoc: PmNode,
): BlockIdPluginState {
  if (tr.getMeta(assignKey)) {
    return { ...buildInitialBlockIdState(newDoc), fullScan: true }
  }
  if (!tr.docChanged) {
    return prev.fullScan
      ? { idCounts: prev.idCounts, dirtyPositions: prev.dirtyPositions, fullScan: false }
      : prev
  }

  // O(1) 热路径：单步原位编辑（99.9% 的打字/删除/行内格式化，含嵌套在分栏/表格/列表/引用内的文本块），
  // 未发生块结构变更且所在 textblock 已有唯一合法 blockId，直接返回 prev 零遍历
  const singleStep = tr.steps.length === 1 ? tr.steps[0]! : null
  if (singleStep && prev.dirtyPositions.length === 0 && !prev.fullScan) {
    if (singleStep instanceof AddMarkStep || singleStep instanceof RemoveMarkStep) {
      return prev
    }
    if (singleStep instanceof ReplaceStep && isPureInlineSlice(singleStep.slice)) {
      const oldSize = oldDoc.content.size
      const newSize = newDoc.content.size
      const newEnd = singleStep.from + singleStep.slice.size
      if (
        singleStep.from >= 0 &&
        singleStep.to <= oldSize &&
        singleStep.from <= newSize &&
        newEnd <= newSize
      ) {
        const $oldFrom = oldDoc.resolve(singleStep.from)
        const $oldTo = oldDoc.resolve(singleStep.to)
        if ($oldFrom.depth >= 1 && $oldFrom.sameParent($oldTo) && $oldFrom.parent.isTextblock) {
          const $newFrom = newDoc.resolve(singleStep.from)
          const $newTo = newDoc.resolve(newEnd)
          if (
            $newFrom.depth === $oldFrom.depth &&
            $newFrom.sameParent($newTo) &&
            $newFrom.parent.isTextblock &&
            $newFrom.parent.type === $oldFrom.parent.type &&
            $newFrom.before($newFrom.depth) === $oldFrom.before($oldFrom.depth)
          ) {
            const oldParent = $oldFrom.parent
            const newParent = $newFrom.parent
            if (!isAddressablePmNode(newParent)) {
              return prev
            }
            const oldId = nodeBlockId(oldParent)
            const newId = nodeBlockId(newParent)
            if (newId && oldId === newId && (prev.idCounts.get(newId) ?? 0) === 1) {
              return prev
            }
          }
        }
      }
    }
  }

  // O(ChangedSubtree) 增量更新：仅扫描每步涉及的顶层块子树
  const idCounts = new Map(prev.idCounts)
  const finalRanges: Array<{ from: number; to: number }> = []
  for (let s = 0; s < tr.steps.length; s += 1) {
    const step = tr.steps[s]!
    const beforeDoc = tr.docs[s]!
    const afterDoc = s + 1 < tr.docs.length ? tr.docs[s + 1]! : newDoc
    const afterMapping = tr.mapping.slice(s + 1)
    let prevOldEnd = -1
    let prevNewEnd = -1
    const applyRange = (oldStart: number, oldEnd: number, newStart: number, newEnd: number) => {
      const oldRange = topLevelChildRange(beforeDoc, oldStart, oldEnd)
      const oldFromIdx = Math.max(oldRange.startIdx, prevOldEnd)
      for (let idx = oldFromIdx; idx < oldRange.endIdx; idx += 1) {
        walkAddressableSubtree(beforeDoc.child(idx), 0, (node) => {
          adjustIdCount(idCounts, nodeBlockId(node), -1)
        })
      }
      prevOldEnd = Math.max(prevOldEnd, oldRange.endIdx)

      const newRange = topLevelChildRange(afterDoc, newStart, newEnd)
      const newFromIdx = Math.max(newRange.startIdx, prevNewEnd)
      for (let idx = newFromIdx; idx < newRange.endIdx; idx += 1) {
        walkAddressableSubtree(afterDoc.child(idx), 0, (node) => {
          adjustIdCount(idCounts, nodeBlockId(node), 1)
        })
      }
      prevNewEnd = Math.max(prevNewEnd, newRange.endIdx)

      const mappedFrom = afterMapping.map(newStart, -1)
      const mappedTo = afterMapping.map(newEnd, 1)
      finalRanges.push({
        from: Math.min(mappedFrom, mappedTo),
        to: Math.max(mappedFrom, mappedTo),
      })
    }

    if (step instanceof ReplaceAroundStep) {
      // ReplaceAroundStep 的 StepMap 仅报告两端开闭标签区间，遗漏中间被 lift/wrap 的 gap；
      // 按完整 [step.from, step.to] -> [step.from, newEnd] 统一更新 idCounts 与脏块范围。
      const newEnd = step.from + (step.gapTo - step.gapFrom) + step.slice.size
      applyRange(step.from, step.to, step.from, newEnd)
    } else if (step instanceof AttrStep) {
      // AttrStep 的 StepMap 为空，需显式覆盖被修改属性节点所在的顶层块子树。
      const beforeNode = beforeDoc.nodeAt(step.pos)
      const afterNode = afterDoc.nodeAt(step.pos)
      const oldEnd = step.pos + (beforeNode ? beforeNode.nodeSize : 1)
      const newEnd = step.pos + (afterNode ? afterNode.nodeSize : 1)
      applyRange(step.pos, oldEnd, step.pos, newEnd)
    } else {
      step.getMap().forEach(applyRange)
    }
  }

  // 远端协同（Yjs y-sync$）事务只更新 idCounts，不触发本地重分配，避免多端 ping-pong
  if (isRemoteSyncTransaction(tr)) {
    return { idCounts, dirtyPositions: EMPTY_POSITIONS, fullScan: false }
  }

  const dirtySet = new Set<number>()
  for (const oldPos of prev.dirtyPositions) {
    const mapped = tr.mapping.mapResult(oldPos)
    if (mapped.deleted || mapped.pos < 0 || mapped.pos >= newDoc.content.size) continue
    const node = newDoc.nodeAt(mapped.pos)
    if (node && isAddressablePmNode(node) && isNodeBlockIdDirty(node, idCounts)) {
      dirtySet.add(mapped.pos)
    }
  }
  for (let r = 0; r < finalRanges.length; r += 1) {
    const { from, to } = finalRanges[r]!
    const range = topLevelChildRange(newDoc, from, to)
    let pos = range.startPos
    for (let idx = range.startIdx; idx < range.endIdx; idx += 1) {
      const child = newDoc.child(idx)
      walkAddressableSubtree(child, pos, (node, nodePos) => {
        if (isNodeBlockIdDirty(node, idCounts)) {
          dirtySet.add(nodePos)
        }
      })
      pos += child.nodeSize
    }
  }

  const dirtyPositions = dirtySet.size ? [...dirtySet].sort((a, b) => b - a) : EMPTY_POSITIONS
  return { idCounts, dirtyPositions, fullScan: false }
}

function assignDirtyBlockIds(state: EditorState, pluginState: BlockIdPluginState): Transaction | null {
  if (pluginState.fullScan) return assignTopLevelBlockIds(state)
  if (!pluginState.dirtyPositions.length) return null
  const seen = new Set<string>(pluginState.idCounts.keys())
  const remaining = new Map(pluginState.idCounts)
  let tr: Transaction | null = null
  for (const pos of pluginState.dirtyPositions) {
    const node = state.doc.nodeAt(pos)
    if (!node || !isAddressablePmNode(node)) continue
    const id = nodeBlockId(node)
    const isDuplicate = Boolean(id && (remaining.get(id) ?? 0) > 1)
    const isDesynced = isEditorBlockIdDesynced(node)
    if (id && !isDuplicate && !isDesynced) continue
    if (id && !isDuplicate && isDesynced) {
      tr = (tr ?? state.tr).setNodeMarkup(pos, undefined, { ...node.attrs, id, blockId: id })
      continue
    }
    if (id) remaining.set(id, (remaining.get(id) ?? 1) - 1)
    let next = createPageBlockId()
    while (seen.has(next)) next = createPageBlockId()
    seen.add(next)
    const attrs: Record<string, unknown> = { ...node.attrs, blockId: next }
    if (node.type.name === 'editorBlock') attrs.id = next
    tr = (tr ?? state.tr).setNodeMarkup(pos, undefined, attrs)
  }
  return tr
}

export function assignTopLevelBlockIds(state: EditorState): Transaction | null {
  const seen = new Set<string>()
  const patch: { pos: number; node: PmNode; keepId?: string }[] = []
  walkAllAddressable(state.doc, (node, pos) => {
    const id = nodeBlockId(node)
    if (!id || seen.has(id)) {
      patch.push({ pos, node })
      return
    }
    seen.add(id)
    if (isEditorBlockIdDesynced(node)) {
      patch.push({ pos, node, keepId: id })
    }
  })
  if (!patch.length) return null
  let tr = state.tr
  for (const { pos, node, keepId } of patch.slice().sort((a, b) => b.pos - a.pos)) {
    let next = keepId ?? createPageBlockId()
    if (!keepId) {
      while (seen.has(next)) next = createPageBlockId()
      seen.add(next)
    }
    const attrs: Record<string, unknown> = { ...node.attrs, blockId: next }
    if (node.type.name === 'editorBlock') attrs.id = next
    tr = tr.setNodeMarkup(pos, undefined, attrs)
  }
  return tr
}

/**
 * Re-apply stripped `<!-- biu:id -->` stamps to top-level blocks.
 * CRITICAL FIX: skip `editorBlock` and `codeBlock` nodes that already carry their native `{id=...}`
 * attribute from their fence opener so IDs NEVER shift across mixed documents!
 */
export function applyStoredBlockIds(editor: Editor, ids: string[]) {
  if (editor.isDestroyed || !ids.length) return
  let tr = editor.state.tr
  let i = 0
  let dirty = false
  editor.state.doc.forEach((node, pos) => {
    if (node.type.name === 'paragraph' && !node.textContent.trim() && node.childCount === 0) return
    // Blocks whose id lives inside their fence header (`:::editorBlock {id=...}`, `:::code {id=...}`)
    // never emit `<!-- biu:... -->`, so they must NOT consume an entry from `ids[]`.
    if (node.type.name === 'editorBlock' && isPageBlockId(node.attrs.id)) {
      const id = String(node.attrs.id).trim()
      if (node.attrs.blockId !== id || node.attrs.id !== id) {
        tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, id, blockId: id })
        dirty = true
      }
      return
    }
    if (node.type.name === 'codeBlock' && isPageBlockId(node.attrs.blockId)) return
    const want = ids[i++]
    if (!want) return
    if (nodeBlockId(node) === want && !isEditorBlockIdDesynced(node)) return
    const attrs: Record<string, unknown> = { ...node.attrs, blockId: want }
    if (node.type.name === 'editorBlock') attrs.id = want
    tr = tr.setNodeMarkup(pos, undefined, attrs)
    dirty = true
  })
  if (dirty) editor.view.dispatch(tr.setMeta(assignKey, true))
}

const BLANK_P_SENTINEL = '\u200BBIU_BLANK_PARAGRAPH\u200B'
const LEAD_SPACE_PREFIX = '\u200BBIU_LS:'
const LIST_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s/

/**
 * CommonMark collapses consecutive blank lines, strips 1-3 leading spaces on paragraphs,
 * and turns 4+ leading spaces into indented code blocks.
 * Encode extra blank-line runs and paragraph leading spaces outside fenced blocks / containers / lists
 * into temporary sentinels so they survive Markdown roundtrip cleanly without &nbsp;.
 *
 * CRITICAL FIX: uses a proper nested container stack (not a single boolean) so `:::table`/`:::slide`
 * inner `:::td`/`:::cell` closes do NOT prematurely exit fence mode and leak sentinels into cells!
 */
export function encodeBlankParagraphsForParse(raw: string): string {
  const norm = String(raw ?? '').replace(/\r\n/g, '\n')
  if (!norm) return ''
  const lines = norm.split('\n')
  const out: string[] = []
  let tickFence: { char: '`' | '~'; len: number } | null = null
  const colonStack: Array<{ name: string; len: number }> = []
  let inList = false
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trimStart()

    if (tickFence) {
      const closeRe = tickFence.char === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/
      const close = closeRe.exec(trimmed)
      if (close && close[1]!.length >= tickFence.len) tickFence = null
      out.push(line)
      i += 1
      continue
    }

    if (colonStack.length > 0) {
      const top = colonStack[colonStack.length - 1]!
      const opaque = top.name === 'code' || top.name === 'editorBlock' || top.name === 'pageBlock'
      if (!opaque) {
        const subOpen = parseFenceOpenLine(line)
        if (subOpen) {
          colonStack.push({ name: subOpen.name, len: subOpen.colons })
          out.push(line)
          i += 1
          continue
        }
      }
      const closeColons = matchFenceCloseLine(line, top.len)
      if (closeColons > 0) {
        const nextLine = lines[i + 1]
        const canClose =
          !opaque ||
          top.len >= 4 ||
          nextLine === undefined ||
          !nextLine.trim() ||
          /^(?::{3,}|`{3,}|~{3,})/.test(nextLine)
        if (canClose) colonStack.pop()
      }
      out.push(line)
      i += 1
      continue
    }

    const tickOpen = /^(`{3,}|~{3,})/.exec(trimmed)
    if (tickOpen) {
      tickFence = { char: tickOpen[1]![0] as '`' | '~', len: tickOpen[1]!.length }
      inList = false
      out.push(line)
      i += 1
      continue
    }

    const fenceOpen = parseFenceOpenLine(line)
    if (fenceOpen) {
      colonStack.push({ name: fenceOpen.name, len: fenceOpen.colons })
      inList = false
      out.push(line)
      i += 1
      continue
    }

    if (line.trim() !== '') {
      if (LIST_LINE_RE.test(line)) {
        inList = true
        out.push(line)
      } else if (!inList && /^ +/.test(line)) {
        const spaces = line.match(/^ +/)![0]!.length
        out.push(`${LEAD_SPACE_PREFIX}${spaces}\u200B${line.slice(spaces)}`)
      } else {
        if (!/^ +/.test(line)) inList = false
        out.push(line)
      }
      i += 1
      continue
    }

    // Count consecutive blank lines outside fences
    inList = false
    const start = i
    while (i < lines.length && lines[i]!.trim() === '') i += 1
    const blankCount = i - start
    const atStart = start === 0
    const atEnd = i === lines.length

    if (atStart && atEnd) {
      const emptyCount = Math.floor((blankCount + 1) / 2)
      if (emptyCount > 1) {
        for (let k = 0; k < emptyCount; k += 1) {
          if (k > 0) out.push('')
          out.push(BLANK_P_SENTINEL)
        }
      }
      continue
    }

    const emptyCount = atStart || atEnd ? Math.floor(blankCount / 2) : Math.floor((blankCount - 1) / 2)
    if (emptyCount <= 0) {
      for (let k = 0; k < blankCount; k += 1) out.push('')
      continue
    }

    if (!atStart) out.push('')
    for (let k = 0; k < emptyCount; k += 1) {
      if (k > 0) out.push('')
      out.push(BLANK_P_SENTINEL)
    }
    if (!atEnd) out.push('')
  }

  return out.join('\n')
}

/**
 * Restore blank-paragraph and leading-space sentinels across the ENTIRE document tree
 * (`descendants`, not just top-level `forEach`) so sentinels can never leak into tables/slides/lists.
 */
export function restoreBlankParagraphs(editor: Editor) {
  if (editor.isDestroyed) return
  let tr = editor.state.tr
  let dirty = false
  const ops: Array<{ from: number; to: number; text?: string }> = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'paragraph') return
    if (node.textContent === BLANK_P_SENTINEL) {
      ops.push({ from: pos + 1, to: pos + node.nodeSize - 1 })
      return false
    }
    const first = node.firstChild
    if (first?.isText && first.text?.startsWith(LEAD_SPACE_PREFIX)) {
      const m = first.text.match(/^\u200BBIU_LS:(\d+)\u200B/)
      if (m) {
        const rawCount = Number(m[1]) || 0
        const count = Number.isFinite(rawCount) ? Math.max(0, Math.min(256, Math.floor(rawCount))) : 0
        ops.push({
          from: pos + 1,
          to: pos + 1 + m[0].length,
          text: ' '.repeat(count),
        })
      }
    }
    return false
  })
  for (let i = ops.length - 1; i >= 0; i -= 1) {
    const op = ops[i]!
    if (op.text) tr = tr.insertText(op.text, op.from, op.to)
    else tr = tr.delete(op.from, op.to)
    dirty = true
  }
  if (dirty) editor.view.dispatch(tr.setMeta('addToHistory', false))
}

/**
 * Fence-aware stamp stripping: only strips `<!-- biu:id -->` outside opaque code/editorBlock fences
 * so literal examples inside code blocks or HTML blocks are NEVER corrupted!
 */
export function stripBlockIdStamps(raw: string) {
  const ids: string[] = []
  const lines = String(raw ?? '').split('\n')
  const out: string[] = []
  let tickFence: { char: '`' | '~'; len: number } | null = null
  let opaqueColon: number | null = null

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const trimmed = line.trimStart()

    if (tickFence) {
      const closeRe = tickFence.char === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/
      const close = closeRe.exec(trimmed)
      if (close && close[1]!.length >= tickFence.len) tickFence = null
      out.push(line)
      continue
    }

    if (opaqueColon != null) {
      const closeColons = matchFenceCloseLine(line, opaqueColon)
      const nextLine = lines[i + 1]
      if (
        closeColons > 0 &&
        (opaqueColon >= 4 || nextLine === undefined || !nextLine.trim() || /^(?::{3,}|`{3,}|~{3,})/.test(nextLine))
      ) {
        opaqueColon = null
      }
      out.push(line)
      continue
    }

    const tickOpen = /^(`{3,}|~{3,})/.exec(trimmed)
    if (tickOpen) {
      tickFence = { char: tickOpen[1]![0] as '`' | '~', len: tickOpen[1]!.length }
      out.push(
        line.replace(STAMP_LINE, (_, id: string) => {
          ids.push(id)
          return ''
        }),
      )
      continue
    }

    const fenceOpen = parseFenceOpenLine(line)
    if (fenceOpen && (fenceOpen.name === 'code' || fenceOpen.name === 'editorBlock' || fenceOpen.name === 'pageBlock')) {
      opaqueColon = fenceOpen.colons
      out.push(line)
      continue
    }

    out.push(
      line.replace(STAMP_LINE, (_, id: string) => {
        ids.push(id)
        return ''
      }),
    )
  }

  return { text: out.join('\n'), ids }
}

function serializeChild(editor: Editor, node: PmNode) {
  const manager = editor.storage.markdown?.manager as { serialize?: (json: unknown) => string } | undefined
  const json = { type: 'doc', content: [node.toJSON()] }
  const chunk = manager?.serialize?.(json)
  return String(chunk ?? '').trimEnd()
}

function stampChunk(chunk: string, id: string) {
  if (!chunk) return chunk
  if (/^:{3,}(?:editorBlock|pageBlock)\b/.test(chunk) && /\bid=/.test(chunk.slice(0, 160))) return chunk
  const nl = chunk.indexOf('\n')
  const first = nl < 0 ? chunk : chunk.slice(0, nl)
  const rest = nl < 0 ? '' : chunk.slice(nl)
  const codeHead = withCodeFenceId(first, id)
  if (codeHead) return `${codeHead}${rest}`
  if (STAMP_TEST.test(first)) return chunk
  return `${first} <!-- biu:${id} -->${rest}`
}

const chunkCache = new WeakMap<PmNode, string>()
const docNodeJsonCache = new WeakMap<PmNode, EditorNode>()
const editorNodeSigCache = new WeakMap<EditorNode, string>()

function subtreeNeedsNormalization(root: PmNode): boolean {
  if (isAddressablePmNode(root)) {
    if (!nodeBlockId(root)) return true
    if (root.type.name === 'editorBlock' && root.attrs.blockId !== root.attrs.id) return true
  } else if (!nodeBlockId(root)) {
    return true
  }
  if (root.isTextblock || root.isLeaf) return false
  let missing = false
  root.descendants((desc) => {
    if (missing) return false
    if (isAddressablePmNode(desc)) {
      if (!nodeBlockId(desc)) {
        missing = true
        return false
      }
      if (desc.type.name === 'editorBlock' && desc.attrs.blockId !== desc.attrs.id) {
        missing = true
        return false
      }
    }
    if (desc.isTextblock || desc.isLeaf) return false
    return true
  })
  return missing
}

/**
 * 增量将 ProseMirror 文档转为 EditorDoc：
 * 借助 WeakMap<PmNode, EditorNode> 复用未修改顶层块的对象引用，
 * 1000 块文档单块编辑时仅对 1 个变更块执行 toJSON()，且下游 computeEditorDocPatch 凭引用相等跳过 999 块哈希。
 */
export function serializePmDocIncremental(pmDoc: PmNode): EditorDoc {
  const content: EditorNode[] = []
  let needsNorm = false
  pmDoc.forEach((child) => {
    let cached = docNodeJsonCache.get(child)
    if (!cached) {
      cached = child.toJSON() as EditorNode
      if (subtreeNeedsNormalization(child)) {
        needsNorm = true
      } else {
        docNodeJsonCache.set(child, cached)
      }
    }
    content.push(cached)
  })
  const raw: EditorDoc = { type: 'doc', content }
  return needsNorm ? normalizeEditorDoc(raw).doc : raw
}

/** 按顶层 EditorNode 缓存规范化 JSON 签名，避免每次自动保存对整篇 1000 块文档做全量 stableNodeJson。 */
export function editorDocSignatureIncremental(doc: EditorDoc): string {
  const parts: string[] = new Array(doc.content.length)
  for (let i = 0; i < doc.content.length; i += 1) {
    const node = doc.content[i]!
    let sig = editorNodeSigCache.get(node)
    if (sig === undefined) {
      sig = stableNodeJson(node)
      editorNodeSigCache.set(node, sig)
    }
    parts[i] = sig
  }
  return parts.join('\0')
}

export function cachedBlockChunks<T extends object>(
  nodes: readonly T[],
  cache: WeakMap<T, string>,
  serialize: (node: T) => string,
  shouldCache?: (node: T) => boolean,
) {
  let fresh = 0
  const parts: string[] = []
  for (const node of nodes) {
    const cacheable = shouldCache ? shouldCache(node) : true
    let chunk = cacheable ? cache.get(node) : undefined
    if (chunk == null) {
      chunk = serialize(node)
      if (cacheable) cache.set(node, chunk)
      fresh += 1
    }
    parts.push(chunk)
  }
  return { markdown: parts.join('\n\n'), fresh }
}

export function markdownWithBlockIds(editor: Editor) {
  const nodes: PmNode[] = []
  editor.state.doc.forEach((node) => nodes.push(node))
  return cachedBlockChunks(
    nodes,
    chunkCache,
    (node) => {
      const id = nodeBlockId(node) || createPageBlockId()
      return stampChunk(serializeChild(editor, node), id)
    },
    // Avoid caching editorBlock nodes without an explicit plugin attr because the plugin registry may hydrate later.
    (node) => !(node.type.name === 'editorBlock' && !String(node.attrs?.plugin ?? '').trim()),
  ).markdown
}

export const pageBlockIds = Extension.create({
  name: 'pageBlockIds',
  addGlobalAttributes() {
    return [
      {
        types: [...BLOCK_TYPES],
        attributes: {
          blockId: {
            default: '',
            rendered: false,
            keepOnSplit: false,
          },
        },
      },
    ]
  },
  addProseMirrorPlugins() {
    return [
      new Plugin<BlockIdPluginState>({
        key: assignKey,
        state: {
          init: (_config, state) => buildInitialBlockIdState(state.doc),
          apply(tr, prev, oldState, newState) {
            return applyBlockIdState(tr, prev, oldState.doc, newState.doc)
          },
        },
        appendTransaction(transactions, _old, state) {
          const hasExplicitAssign = transactions.some((item) => Boolean(item.getMeta(assignKey)))
          if (!hasExplicitAssign && transactions.some((item) => isRemoteSyncTransaction(item))) return null
          if (!hasExplicitAssign && !transactions.some((item) => item.docChanged)) return null
          const pluginState = assignKey.getState(state)
          if (!pluginState) return assignTopLevelBlockIds(state)
          return assignDirtyBlockIds(state, pluginState)
        },
      }),
    ]
  },
})
