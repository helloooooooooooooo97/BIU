import { Extension, type Editor } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { Node as PmNode } from '@tiptap/pm/model'
import { captureCommentAnchor, resolveCommentAnchor, type CommentAnchor } from './comment-anchor.ts'

export type CommentHighlightThread = {
  id: string
  status: 'open' | 'resolved'
  anchor: CommentAnchor | null
}

type MappedRange = {
  id: string
  from: number
  to: number
}

type PendingSelection = {
  from: number
  to: number
} | null

type CommentPluginState = {
  threads: CommentHighlightThread[]
  activeId: string
  pendingSelection: PendingSelection
  ranges: MappedRange[]
  decorations: DecorationSet
}

type CommentPluginMeta = {
  threads?: CommentHighlightThread[]
  activeId?: string
  pendingSelection?: PendingSelection
}

export const editorCommentsKey = new PluginKey<CommentPluginState>('editor-comments')

function computeOverlapFlags(ranges: readonly MappedRange[], docSize: number): boolean[] {
  const flags = new Array<boolean>(ranges.length).fill(false)
  if (ranges.length <= 1) return flags
  const validIndices: number[] = []
  for (let i = 0; i < ranges.length; i += 1) {
    const item = ranges[i]!
    if (item.to > item.from && item.from >= 0 && item.to <= docSize) {
      validIndices.push(i)
    }
  }
  if (validIndices.length <= 1) return flags
  // O(T log T) sweep-line instead of O(T^2) nested pairwise comparison
  validIndices.sort((a, b) => ranges[a]!.from - ranges[b]!.from || ranges[a]!.to - ranges[b]!.to)
  let maxEnd = -1
  let maxEndIdx = -1
  for (let k = 0; k < validIndices.length; k += 1) {
    const idx = validIndices[k]!
    const cur = ranges[idx]!
    if (maxEndIdx >= 0 && cur.from < maxEnd) {
      flags[idx] = true
      flags[maxEndIdx] = true
    }
    if (cur.to > maxEnd) {
      maxEnd = cur.to
      maxEndIdx = idx
    }
  }
  return flags
}

function buildDecorations(
  doc: PmNode,
  ranges: MappedRange[],
  activeId: string,
  pendingSelection: PendingSelection = null,
): DecorationSet {
  const decos: Decoration[] = []
  const docSize = doc.content.size
  const overlaps = computeOverlapFlags(ranges, docSize)
  for (let i = 0; i < ranges.length; i += 1) {
    const item = ranges[i]!
    if (item.to <= item.from || item.from < 0 || item.to > docSize) continue
    const classes = ['editor-comment-mark']
    if (overlaps[i]) classes.push('is-overlap')
    if (activeId && item.id === activeId) classes.push('is-active')
    decos.push(
      Decoration.inline(item.from, item.to, {
        class: classes.join(' '),
        'data-comment-id': item.id,
      }),
    )
  }
  if (
    pendingSelection &&
    pendingSelection.to > pendingSelection.from &&
    pendingSelection.from >= 0 &&
    pendingSelection.to <= docSize
  ) {
    decos.push(
      Decoration.inline(pendingSelection.from, pendingSelection.to, {
        class: 'editor-pending-selection',
      }),
    )
  }
  if (!decos.length) return DecorationSet.empty
  return DecorationSet.create(doc, decos)
}

function resolveOpenRanges(doc: PmNode, threads: CommentHighlightThread[]): MappedRange[] {
  const out: MappedRange[] = []
  for (const thread of threads) {
    if (thread.status !== 'open' || !thread.anchor) continue
    const hit = resolveCommentAnchor(doc, thread.anchor)
    if (hit && hit.to > hit.from) {
      out.push({ id: thread.id, from: hit.from, to: hit.to })
    }
  }
  return out
}

export function setEditorComments(editor: Editor, threads: CommentHighlightThread[], activeId = '') {
  if (editor.isDestroyed) return
  const prev = editorCommentsKey.getState(editor.state)
  if (prev && threads.length === 0 && prev.threads.length === 0 && prev.ranges.length === 0 && prev.activeId === activeId) {
    return
  }
  editor.view.dispatch(
    editor.state.tr.setMeta(editorCommentsKey, {
      threads,
      activeId,
    } satisfies CommentPluginMeta),
  )
}

export function setActiveEditorComment(editor: Editor, activeId: string) {
  if (editor.isDestroyed) return
  const prev = editorCommentsKey.getState(editor.state)
  if (prev && prev.activeId === activeId) return
  editor.view.dispatch(
    editor.state.tr.setMeta(editorCommentsKey, {
      activeId,
    } satisfies CommentPluginMeta),
  )
}

export function setEditorPendingSelection(editor: Editor, pendingSelection: PendingSelection) {
  if (editor.isDestroyed) return
  const prev = editorCommentsKey.getState(editor.state)
  if (prev) {
    const cur = prev.pendingSelection
    if (cur === pendingSelection) return
    if (cur && pendingSelection && cur.from === pendingSelection.from && cur.to === pendingSelection.to) return
  }
  editor.view.dispatch(
    editor.state.tr.setMeta(editorCommentsKey, {
      pendingSelection,
    } satisfies CommentPluginMeta),
  )
}

export function getCommentRange(editor: Editor, threadId: string): { from: number; to: number } | null {
  if (editor.isDestroyed) return null
  const state = editorCommentsKey.getState(editor.state)
  const hit = state?.ranges.find((item) => item.id === threadId)
  return hit ? { from: hit.from, to: hit.to } : null
}

export function getCommentIdsAtPos(editor: Editor, pos: number): string[] {
  if (editor.isDestroyed) return []
  const state = editorCommentsKey.getState(editor.state)
  if (!state) return []
  return state.ranges.filter((item) => pos >= item.from && pos <= item.to).map((item) => item.id)
}

/**
 * Inspect mapped comment ranges after local edits and return updated anchors
 * for any thread whose text, offset, or blockId has drifted.
 */
export function collectDriftedCommentAnchors(
  editor: Editor,
  threads: CommentHighlightThread[],
): Array<{ id: string; anchor: CommentAnchor }> {
  if (editor.isDestroyed) return []
  const state = editorCommentsKey.getState(editor.state)
  if (!state) return []
  const rangeById = new Map(state.ranges.map((item) => [item.id, item]))
  const updates: Array<{ id: string; anchor: CommentAnchor }> = []
  for (const thread of threads) {
    if (thread.status !== 'open' || !thread.anchor) continue
    const range = rangeById.get(thread.id)
    if (!range || range.to <= range.from) continue
    const fresh = captureCommentAnchor(editor.state.doc, range.from, range.to)
    if (!fresh) continue
    const prev = thread.anchor
    const drifted =
      fresh.blockId !== prev.blockId ||
      fresh.offset !== prev.offset ||
      fresh.quote !== prev.quote ||
      fresh.prefix !== prev.prefix ||
      fresh.suffix !== prev.suffix
    if (drifted) {
      updates.push({
        id: thread.id,
        anchor: {
          ...fresh,
          originalQuote: prev.originalQuote || prev.quote,
        },
      })
    }
  }
  return updates
}

export const editorComments = Extension.create({
  name: 'editorComments',
  addProseMirrorPlugins() {
    return [
      new Plugin<CommentPluginState>({
        key: editorCommentsKey,
        state: {
          init: () => ({
            threads: [],
            activeId: '',
            pendingSelection: null,
            ranges: [],
            decorations: DecorationSet.empty,
          }),
          apply(tr, prev) {
            const meta = tr.getMeta(editorCommentsKey) as CommentPluginMeta | undefined
            const threads = meta?.threads ?? prev.threads
            const activeId = meta?.activeId !== undefined ? meta.activeId : prev.activeId
            let pendingSelection =
              meta?.pendingSelection !== undefined ? meta.pendingSelection : prev.pendingSelection
            if (tr.docChanged && pendingSelection) {
              const from = tr.mapping.map(pendingSelection.from, 1)
              const to = tr.mapping.map(pendingSelection.to, -1)
              pendingSelection = to > from && from >= 0 && to <= tr.doc.content.size ? { from, to } : null
            }
            if (meta?.threads) {
              const ranges = resolveOpenRanges(tr.doc, threads)
              return {
                threads,
                activeId,
                pendingSelection,
                ranges,
                decorations: buildDecorations(tr.doc, ranges, activeId, pendingSelection),
              }
            }
            if (tr.docChanged) {
              // O(1) 热路径：无评论且无待评论选区时直接复用旧状态，零分配
              if (
                threads.length === 0 &&
                prev.ranges.length === 0 &&
                !prev.pendingSelection &&
                !pendingSelection &&
                activeId === prev.activeId
              ) {
                return prev
              }
              const docSize = tr.doc.content.size
              const mapped: MappedRange[] = []
              const mappedIds = new Set<string>()
              let deletedAny = false
              let editedInsideAny = false
              for (let i = 0; i < prev.ranges.length; i += 1) {
                const item = prev.ranges[i]!
                const from = tr.mapping.map(item.from, 1)
                const to = tr.mapping.map(item.to, -1)
                if (to > from && from >= 0 && to <= docSize) {
                  if (to - from !== item.to - item.from) editedInsideAny = true
                  mapped.push({ id: item.id, from, to })
                  mappedIds.add(item.id)
                } else {
                  deletedAny = true
                }
              }
              let recoveredAny = false
              const isYjsSync = Boolean(tr.getMeta('y-sync$'))
              if ((isYjsSync || prev.ranges.length === 0) && threads.length > 0) {
                for (const thread of threads) {
                  if (thread.status !== 'open' || !thread.anchor || mappedIds.has(thread.id)) continue
                  const hit = resolveCommentAnchor(tr.doc, thread.anchor)
                  if (hit && hit.to > hit.from && hit.from >= 0 && hit.to <= docSize) {
                    mapped.push({ id: thread.id, from: hit.from, to: hit.to })
                    mappedIds.add(thread.id)
                    recoveredAny = true
                  }
                }
              }
              const activeChanged = meta?.activeId !== undefined && meta.activeId !== prev.activeId
              const pendingMetaChanged = meta?.pendingSelection !== undefined
              const pendingDropped = Boolean(prev.pendingSelection && !pendingSelection)
              // 正常在评论区间外打字时直接 map DecorationSet，无需重建装饰与重算重叠
              const decorations =
                !deletedAny &&
                !editedInsideAny &&
                !recoveredAny &&
                !activeChanged &&
                !pendingMetaChanged &&
                !pendingDropped
                  ? prev.decorations.map(tr.mapping, tr.doc)
                  : buildDecorations(tr.doc, mapped, activeId, pendingSelection)
              return {
                threads,
                activeId,
                pendingSelection,
                ranges: mapped,
                decorations,
              }
            }
            const activeChanged = meta?.activeId !== undefined && meta.activeId !== prev.activeId
            const pendingChanged =
              meta?.pendingSelection !== undefined &&
              (pendingSelection?.from !== prev.pendingSelection?.from ||
                pendingSelection?.to !== prev.pendingSelection?.to)
            if (activeChanged || pendingChanged) {
              return {
                ...prev,
                activeId,
                pendingSelection,
                decorations: buildDecorations(tr.doc, prev.ranges, activeId, pendingSelection),
              }
            }
            return prev
          },
        },
        props: {
          decorations(state) {
            return editorCommentsKey.getState(state)?.decorations ?? DecorationSet.empty
          },
        },
      }),
    ]
  },
})
