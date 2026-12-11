import { Extension, mergeAttributes, Node } from '@tiptap/core'
import { Fragment, Slice, type Node as PmNode } from '@tiptap/pm/model'
import { NodeSelection, Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'
import { dropPoint } from '@tiptap/pm/transform'
import type { EditorView } from '@tiptap/pm/view'
import { ReactNodeViewRenderer } from '@tiptap/react'
import { ColumnsView } from './columns-view.tsx'
import {
  MIN_COLUMNS,
  clampColumnCount,
  columnsFenceOpen,
  emptyColumnsJSON,
  normalizeColumnRatios,
  takeColumnsFence,
} from './columns-md.ts'

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    columns: {
      insertColumns: (count?: number) => ReturnType
      setColumnsCount: (count: number, pos?: number) => ReturnType
      setColumnsRatios: (ratios: number[], pos?: number) => ReturnType
      unwrapColumns: (pos?: number) => ReturnType
    }
  }
}

function emptyColumnJson() {
  return { type: 'column', content: [{ type: 'paragraph' }] }
}

function nearestColumnsPos(state: EditorState, explicitPos?: number): number {
  if (typeof explicitPos === 'number' && explicitPos >= 0) {
    const at = state.doc.nodeAt(explicitPos)
    if (at?.type.name === 'columns') return explicitPos
  }
  const { $from } = state.selection
  for (let d = $from.depth; d > 0; d -= 1) {
    if ($from.node(d).type.name === 'columns') return $from.before(d)
  }
  const around = $from.nodeAfter ?? $from.nodeBefore
  if (around?.type.name === 'columns') {
    return $from.nodeAfter?.type.name === 'columns' ? $from.pos : $from.pos - around.nodeSize
  }
  let found = -1
  state.doc.descendants((node, pos) => {
    if (found >= 0) return false
    if (node.type.name === 'columns') found = pos
    return found < 0
  })
  return found
}

function selectionInColumn(state: EditorState, columnsPos: number, columnsNode: PmNode, which: 'first' | 'last'): Transaction | null {
  if (columnsNode.childCount === 0) return null
  const targetIndex = which === 'first' ? 0 : columnsNode.childCount - 1
  let offset = 1
  for (let i = 0; i < targetIndex; i += 1) {
    offset += columnsNode.child(i).nodeSize
  }
  const colPos = columnsPos + offset
  const colNode = columnsNode.child(targetIndex)
  const targetPos = which === 'first' ? colPos + 1 : colPos + colNode.nodeSize - 1
  const $pos = state.doc.resolve(Math.min(Math.max(1, targetPos), state.doc.content.size))
  const sel = TextSelection.findFrom($pos, which === 'first' ? 1 : -1, true)
  return sel ? state.tr.setSelection(sel) : null
}

function endOfTextblockSafe(view: { endOfTextblock: (dir: 'up' | 'down') => boolean }, dir: 'up' | 'down') {
  try {
    return view.endOfTextblock(dir)
  } catch {
    return true
  }
}

function columnDepth($pos: EditorState['selection']['$from']): number {
  for (let d = $pos.depth; d > 0; d -= 1) {
    if ($pos.node(d).type.name === 'column') return d
  }
  return -1
}

function moveColumnSelection(state: EditorState, dir: 1 | -1): Transaction | null {
  const { selection } = state
  if (!selection.empty) return null
  const { $from } = selection
  const colD = columnDepth($from)

  if (colD < 0) {
    // Entering columns from outside
    if ($from.depth !== 1) return null
    const parentPos = $from.before(1)
    if (dir === 1) {
      if ($from.parentOffset !== $from.parent.content.size) return null
      const nextPos = parentPos + $from.node(1).nodeSize
      const next = nextPos < state.doc.content.size ? state.doc.nodeAt(nextPos) : null
      if (next?.type.name === 'columns') return selectionInColumn(state, nextPos, next, 'first')
      return null
    }
    if ($from.parentOffset !== 0) return null
    if (parentPos <= 0) return null
    const prev = state.doc.resolve(parentPos).nodeBefore
    if (prev?.type.name === 'columns') {
      return selectionInColumn(state, parentPos - prev.nodeSize, prev, 'last')
    }
    return null
  }

  const columnsD = colD - 1
  if (columnsD < 1 || $from.node(columnsD).type.name !== 'columns') return null
  const colNode = $from.node(colD)
  const colStart = $from.start(colD)
  const colEnd = $from.end(colD)

  if (dir === 1) {
    const atEnd = $from.pos >= colEnd - 1 && $from.parentOffset === $from.parent.content.size
    if (!atEnd) return null
  } else {
    const atStart = $from.pos <= colStart + 1 && $from.parentOffset === 0
    if (!atStart) return null
  }

  const columnsNode = $from.node(columnsD)
  const colIndex = $from.index(columnsD)
  const nextIndex = colIndex + dir

  if (nextIndex >= 0 && nextIndex < columnsNode.childCount) {
    let offset = 1
    for (let i = 0; i < nextIndex; i += 1) offset += columnsNode.child(i).nodeSize
    const targetColPos = $from.before(columnsD) + offset
    const targetCol = columnsNode.child(nextIndex)
    const rawPos = dir === 1 ? targetColPos + 1 : targetColPos + targetCol.nodeSize - 1
    const sel = TextSelection.findFrom(state.doc.resolve(rawPos), dir, true)
    return sel ? state.tr.setSelection(sel) : null
  }

  // Exiting columns container
  const columnsPos = $from.before(columnsD)
  if (dir === 1) {
    const afterPos = columnsPos + columnsNode.nodeSize
    if (afterPos < state.doc.content.size) {
      const sel = TextSelection.findFrom(state.doc.resolve(afterPos), 1, true)
      if (sel) return state.tr.setSelection(sel)
    } else if (colNode.childCount > 0) {
      const para = state.schema.nodes.paragraph
      if (para) {
        const tr = state.tr.insert(afterPos, para.create())
        return tr.setSelection(TextSelection.create(tr.doc, afterPos + 1))
      }
    }
  } else if (columnsPos > 0) {
    const sel = TextSelection.findFrom(state.doc.resolve(columnsPos), -1, true)
    if (sel) return state.tr.setSelection(sel)
  }
  return null
}

export const column = Node.create({
  name: 'column',
  content: 'block+',
  isolating: true,
  defining: true,
  allowGapCursor: false,
  parseHTML() {
    return [{ tag: 'section[data-column]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['section', mergeAttributes(HTMLAttributes, { 'data-column': '' }), 0]
  },
  renderMarkdown: (node, h) => {
    const body = h.renderChildren(Array.isArray(node.content) ? node.content : [], '\n\n')
    return `:::column\n${String(body ?? '').trim()}\n:::\n`
  },
})

export const columns = Node.create({
  name: 'columns',
  group: 'block',
  content: 'column+',
  isolating: true,
  defining: true,
  selectable: false,
  allowGapCursor: false,
  addAttributes() {
    return {
      ratios: {
        default: [1, 1],
        parseHTML: (el) => normalizeColumnRatios(el.getAttribute('data-ratios')),
        renderHTML: (attrs) => {
          const norm = normalizeColumnRatios(attrs.ratios)
          return { 'data-ratios': norm.join(',') }
        },
      },
    }
  },
  parseHTML() {
    return [
      {
        tag: 'div[data-columns]',
        getAttrs: (el) => {
          if (!(el instanceof HTMLElement)) return false
          return {
            ratios: normalizeColumnRatios(el.getAttribute('data-ratios')),
          }
        },
      },
    ]
  },
  renderHTML({ node, HTMLAttributes }) {
    const ratios = normalizeColumnRatios(node.attrs.ratios, node.childCount || MIN_COLUMNS)
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        'data-columns': '',
        'data-ratios': ratios.join(','),
      }),
      0,
    ]
  },
  parseMarkdown: (token, helpers) => {
    const cols = Array.isArray((token as { columns?: unknown }).columns)
      ? (token as { columns: unknown[] }).columns
      : []
    const content = (cols.length >= MIN_COLUMNS ? cols : [[], []]).map((tokens) => {
      const kids = helpers.parseChildren(Array.isArray(tokens) ? tokens : [])
      return helpers.createNode('column', {}, kids.length ? kids : [{ type: 'paragraph' }])
    })
    const ratios = normalizeColumnRatios((token as { ratios?: unknown }).ratios, content.length)
    return helpers.createNode('columns', { ratios }, content)
  },
  renderMarkdown: (node, h) => {
    const cols = Array.isArray(node.content) ? node.content : []
    const ratios = normalizeColumnRatios(node.attrs?.ratios, cols.length || MIN_COLUMNS)
    const body = cols
      .map((col) => {
        const inner = h.renderChildren(
          Array.isArray((col as { content?: unknown }).content) ? (col as { content: unknown[] }).content : [],
          '\n\n',
        )
        return `:::column\n${String(inner ?? '').trim()}\n:::`
      })
      .join('\n\n')
    return `${columnsFenceOpen(ratios)}\n${body}\n:::`
  },
  markdownTokenizer: {
    name: 'columns',
    level: 'block',
    start(src) {
      return src.match(/^:::columns/m)?.index ?? -1
    },
    tokenize(src, _tokens, helpers) {
      const taken = takeColumnsFence(src)
      if (!taken) return undefined
      const blockTokens = helpers && typeof helpers.blockTokens === 'function' ? helpers.blockTokens.bind(helpers) : null
      return {
        type: 'columns',
        raw: taken.raw,
        ratios: taken.ratios,
        columns: taken.columns.map((md) => (blockTokens ? blockTokens(md || '') : [])),
      }
    },
  },
  addCommands() {
    return {
      insertColumns:
        (count = MIN_COLUMNS) =>
        ({ chain }) =>
          chain()
            .insertContent(emptyColumnsJSON(count))
            .command(({ state, dispatch }) => {
              const pos = nearestColumnsPos(state)
              if (pos < 0) return false
              const node = state.doc.nodeAt(pos)
              if (!node) return false
              const tr = selectionInColumn(state, pos, node, 'first')
              if (tr && dispatch) dispatch(tr)
              return true
            })
            .run(),
      setColumnsCount:
        (rawCount, explicitPos) =>
        ({ state, tr, dispatch }) => {
          const targetCount = clampColumnCount(rawCount)
          const pos = nearestColumnsPos(state, explicitPos)
          if (pos < 0) return false
          const node = state.doc.nodeAt(pos)
          if (!node || node.type.name !== 'columns') return false
          if (node.childCount === targetCount) return true

          const existing: PmNode[] = []
          node.content.forEach((child) => existing.push(child))

          const nextCols: PmNode[] = []
          if (targetCount > existing.length) {
            for (const c of existing) nextCols.push(c)
            while (nextCols.length < targetCount) {
              nextCols.push(state.schema.nodeFromJSON(emptyColumnJson()))
            }
          } else {
            for (let i = 0; i < targetCount - 1; i += 1) {
              nextCols.push(existing[i]!)
            }
            // Merge trailing columns' non-empty content into the last remaining column so no content is lost
            const mergedChildren: PmNode[] = []
            for (let i = targetCount - 1; i < existing.length; i += 1) {
              const col = existing[i]!
              col.content.forEach((child) => {
                const isEmptyPara = child.type.name === 'paragraph' && child.content.size === 0
                if (!isEmptyPara || mergedChildren.length === 0) {
                  mergedChildren.push(child)
                }
              })
            }
            const colType = state.schema.nodes.column
            if (!colType) return false
            const finalMerged =
              mergedChildren.length > 0
                ? mergedChildren
                : [state.schema.nodes.paragraph!.create()]
            nextCols.push(colType.create(existing[targetCount - 1]?.attrs ?? null, finalMerged))
          }

          if (dispatch) {
            const nextRatios = Array(targetCount).fill(1)
            tr.setNodeMarkup(pos, undefined, { ...node.attrs, ratios: nextRatios })
            tr.replaceWith(pos + 1, pos + node.nodeSize - 1, nextCols)
            const sel = TextSelection.findFrom(tr.doc.resolve(Math.min(pos + 2, tr.doc.content.size)), 1, true)
            if (sel) tr.setSelection(sel)
            dispatch(tr)
          }
          return true
        },
      setColumnsRatios:
        (ratios, explicitPos) =>
        ({ state, tr, dispatch }) => {
          const pos = nearestColumnsPos(state, explicitPos)
          if (pos < 0) return false
          const node = state.doc.nodeAt(pos)
          if (!node || node.type.name !== 'columns') return false
          if (dispatch) {
            tr.setNodeMarkup(pos, undefined, {
              ...node.attrs,
              ratios: normalizeColumnRatios(ratios, node.childCount),
            })
            dispatch(tr)
          }
          return true
        },
      unwrapColumns:
        (explicitPos) =>
        ({ state, tr, dispatch }) => {
          const pos = nearestColumnsPos(state, explicitPos)
          if (pos < 0) return false
          const node = state.doc.nodeAt(pos)
          if (!node || node.type.name !== 'columns') return false
          const blocks: PmNode[] = []
          node.content.forEach((col) => {
            col.content.forEach((child) => {
              const isEmptyPara = child.type.name === 'paragraph' && child.content.size === 0
              if (!isEmptyPara) blocks.push(child)
            })
          })
          if (blocks.length === 0 && state.schema.nodes.paragraph) {
            blocks.push(state.schema.nodes.paragraph.create())
          }
          if (dispatch) {
            tr.replaceWith(pos, pos + node.nodeSize, blocks)
            const sel = TextSelection.findFrom(tr.doc.resolve(Math.min(pos + 1, tr.doc.content.size)), 1, true)
            if (sel) tr.setSelection(sel)
            dispatch(tr)
          }
          return true
        },
    }
  },
  addNodeView() {
    return ReactNodeViewRenderer(ColumnsView)
  },
})

function columnsPosForElement(view: EditorView, root: HTMLElement): number {
  if (!view.dom.contains(root)) return -1
  let found = -1
  view.state.doc.descendants((node, pos) => {
    if (found >= 0 || node.type.name !== 'columns') return found < 0
    const dom = view.nodeDOM(pos)
    if (!(dom instanceof Element)) return true
    if (dom === root || root.contains(dom) || dom.contains(root)) found = pos
    return found < 0
  })
  return found
}

function columnIndexFromPoint(root: Element, x: number, y: number): number {
  const cols = [...root.querySelectorAll('[data-column]')]
  if (!cols.length) return 0
  const hit = cols.findIndex((col) => {
    const box = col.getBoundingClientRect()
    return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
  })
  if (hit >= 0) return hit
  let best = 0
  let dist = Number.POSITIVE_INFINITY
  cols.forEach((col, index) => {
    const box = col.getBoundingClientRect()
    const dx = x < box.left ? box.left - x : x > box.right ? x - box.right : 0
    const dy = y < box.top ? box.top - y : y > box.bottom ? y - box.bottom : 0
    const next = dx * dx + dy * dy
    if (next < dist) {
      dist = next
      best = index
    }
  })
  return best
}

function eventTargetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target
  if (target && typeof target === 'object' && 'parentElement' in target) {
    const parent = (target as { parentElement?: unknown }).parentElement
    if (parent instanceof Element) return parent
  }
  return null
}

function posAtCoordsSafe(view: EditorView, coords: { left: number; top: number }) {
  try {
    return view.posAtCoords(coords)
  } catch {
    return null
  }
}

function selectionFromColumnClick(view: EditorView, event: MouseEvent): Transaction | null {
  const target = eventTargetElement(event.target)
  if (!target || target.closest('[data-biu-ignore]')) return null
  const root = target.closest('[data-columns], .react-renderer.node-columns')
  if (!(root instanceof HTMLElement)) return null
  const colEl = target.closest('[data-column]')
  // If user clicked directly on populated inner content (not the column backdrop and not an empty column),
  // let ProseMirror place the caret at the exact character clicked.
  if (colEl instanceof HTMLElement && target !== colEl && (colEl.textContent ?? '').trim().length > 0) {
    return null
  }
  const columnsPos = columnsPosForElement(view, root)
  if (columnsPos < 0) return null
  const columnsNode = view.state.doc.nodeAt(columnsPos)
  if (!columnsNode || columnsNode.type.name !== 'columns' || columnsNode.childCount === 0) return null

  const cols = [...root.querySelectorAll('[data-column]')]
  const directIdx = colEl ? cols.indexOf(colEl) : -1
  const index = directIdx >= 0 ? directIdx : columnIndexFromPoint(root, event.clientX, event.clientY)
  const clamped = Math.max(0, Math.min(index, columnsNode.childCount - 1))

  let colPos = columnsPos + 1
  for (let i = 0; i < clamped; i += 1) {
    colPos += columnsNode.child(i).nodeSize
  }
  const colNode = columnsNode.child(clamped)
  const endPos = Math.min(colPos + colNode.nodeSize - 1, view.state.doc.content.size)
  const sel = TextSelection.findFrom(view.state.doc.resolve(endPos), -1, true)
  if (!sel) return null
  return view.state.tr.setSelection(sel)
}

function unwrapOpenColumnSlice(slice: Slice): Slice {
  let cur = slice
  while (
    cur.openStart > 0 &&
    cur.openEnd > 0 &&
    cur.content.childCount === 1 &&
    (cur.content.firstChild?.type.name === 'columns' || cur.content.firstChild?.type.name === 'column')
  ) {
    cur = new Slice(cur.content.firstChild.content, cur.openStart - 1, cur.openEnd - 1)
  }
  return cur
}

function sliceContainsColumns(slice: Slice): boolean {
  let found = false
  slice.content.descendants((node) => {
    if (node.type.name === 'columns') {
      found = true
      return false
    }
    return !found
  })
  return found
}

function isEmptySingleParagraphColumn(colNode: PmNode): boolean {
  return (
    colNode.childCount === 1 &&
    colNode.firstChild?.type.name === 'paragraph' &&
    colNode.firstChild.content.size === 0
  )
}

type ExtendedDragging = {
  slice?: Slice
  move?: boolean
  node?: NodeSelection
  from?: number
  to?: number
}

type MovedSourceRange = {
  from: number
  to: number
  isNode: boolean
}

type ColumnsDropTarget = {
  columnsPos: number
  columnsNode: PmNode
  root: HTMLElement | null
  columnIndex: number
  dropPos: number | null
}

function resolveColumnsDropTarget(
  view: EditorView,
  event: DragEvent,
  slice?: Slice | null,
): ColumnsDropTarget | null {
  const targetEl = eventTargetElement(event.target)
  if (targetEl?.closest('.page-columns-bar')) return null

  const hasCoords = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)

  // 1. Direct DOM target inside [data-columns] (including columns stage, grid gaps, and dividers)
  const directRoot = targetEl?.closest('[data-columns], .react-renderer.node-columns') ?? null
  if (directRoot instanceof HTMLElement) {
    const columnsPos = columnsPosForElement(view, directRoot)
    if (columnsPos >= 0) {
      const columnsNode = view.state.doc.nodeAt(columnsPos)
      if (columnsNode && columnsNode.type.name === 'columns' && columnsNode.childCount > 0) {
        const colEl = targetEl?.closest('[data-column]') ?? null
        const cols = [...directRoot.querySelectorAll('[data-column]')]
        const directIdx = colEl ? cols.indexOf(colEl) : -1
        const index = directIdx >= 0 ? directIdx : columnIndexFromPoint(directRoot, event.clientX, event.clientY)
        const clamped = Math.max(0, Math.min(index, columnsNode.childCount - 1))
        return { columnsPos, columnsNode, root: directRoot, columnIndex: clamped, dropPos: null }
      }
    }
  }

  // 2. Fallback via posAtCoords + dropPoint so any drop where prosemirror-dropcursor drew inside a column lands there
  if (hasCoords) {
    const coords = posAtCoordsSafe(view, { left: event.clientX, top: event.clientY })
    if (coords) {
      const candidates: number[] = []
      if (slice && slice.size > 0) {
        const dp = dropPoint(view.state.doc, coords.pos, slice)
        if (dp != null) candidates.push(dp)
      }
      if (!candidates.includes(coords.pos)) candidates.push(coords.pos)
      for (const rawPos of candidates) {
        const safePos = Math.max(0, Math.min(rawPos, view.state.doc.content.size))
        const $pos = view.state.doc.resolve(safePos)
        const colD = columnDepth($pos)
        if (colD >= 2 && $pos.node(colD - 1).type.name === 'columns') {
          const columnsPos = $pos.before(colD - 1)
          const columnsNode = $pos.node(colD - 1)
          if (columnsNode.childCount > 0) {
            const columnIndex = Math.max(0, Math.min($pos.index(colD - 1), columnsNode.childCount - 1))
            const dom = view.nodeDOM(columnsPos)
            return {
              columnsPos,
              columnsNode,
              root: dom instanceof HTMLElement ? dom : null,
              columnIndex,
              dropPos: $pos.depth === colD ? safePos : null,
            }
          }
        }
      }
    }

    // 3. Fallback bounding-box hit test against rendered [data-columns] containers
    //    (allow a horizontal gutter margin so releasing slightly over the left block-handle rail still resolves cleanly)
    const roots = view.dom.querySelectorAll('[data-columns], .react-renderer.node-columns')
    let paddedMatch: ColumnsDropTarget | null = null
    for (const el of roots) {
      if (!(el instanceof HTMLElement)) continue
      const box = el.getBoundingClientRect()
      if (box.width <= 0 || box.height <= 0) continue
      const inY = event.clientY >= box.top && event.clientY <= box.bottom
      if (!inY) continue
      const exactX = event.clientX >= box.left && event.clientX <= box.right
      const paddedX = event.clientX >= box.left - 36 && event.clientX <= box.right + 24
      if (!exactX && !paddedX) continue
      const columnsPos = columnsPosForElement(view, el)
      if (columnsPos < 0) continue
      const columnsNode = view.state.doc.nodeAt(columnsPos)
      if (!columnsNode || columnsNode.type.name !== 'columns' || columnsNode.childCount === 0) continue
      const clampedX = Math.max(box.left + 1, Math.min(event.clientX, box.right - 1))
      const index = columnIndexFromPoint(el, clampedX, event.clientY)
      const target: ColumnsDropTarget = {
        columnsPos,
        columnsNode,
        root: el,
        columnIndex: Math.max(0, Math.min(index, columnsNode.childCount - 1)),
        dropPos: null,
      }
      if (exactX) return target
      if (!paddedMatch) paddedMatch = target
    }
    if (paddedMatch) return paddedMatch
  }

  return null
}

function resolveMovedSourceRange(view: EditorView): MovedSourceRange | null {
  const state = view.state
  const docSize = state.doc.content.size
  const dragging = (view as unknown as { dragging?: ExtendedDragging | null }).dragging

  if (dragging?.node instanceof NodeSelection) {
    const { from, to } = dragging.node
    if (from >= 0 && to <= docSize && from < to) {
      const at = state.doc.nodeAt(from)
      if (at && from + at.nodeSize === to) {
        return { from, to, isNode: true }
      }
    }
  }

  if (typeof dragging?.from === 'number' && typeof dragging?.to === 'number') {
    const { from, to } = dragging
    if (from >= 0 && to <= docSize && from < to) {
      const at = state.doc.nodeAt(from)
      return { from, to, isNode: Boolean(at && from + at.nodeSize === to) }
    }
  }

  if (!state.selection.empty) {
    return {
      from: state.selection.from,
      to: state.selection.to,
      isNode: state.selection instanceof NodeSelection,
    }
  }

  return null
}

function soleProtectedContainerChildRangeFor(
  state: EditorState,
  from: number,
  to: number,
): { from: number; to: number } | null {
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null
  if (from < 0 || to > state.doc.content.size || from >= to) return null
  const $from = state.doc.resolve(from)
  for (let d = $from.depth; d > 0; d -= 1) {
    const name = $from.node(d).type.name
    if (name !== 'column' && name !== 'slideCell') continue
    const start = $from.start(d)
    const end = $from.end(d)
    if (from === start && to === end) {
      return { from: start, to: end }
    }
  }
  return null
}

function deleteMovedSelectionSafely(state: EditorState, tr: Transaction, sourceRange: MovedSourceRange | null): boolean {
  if (!sourceRange) return false
  if (!Number.isInteger(sourceRange.from) || !Number.isInteger(sourceRange.to)) return false
  if (sourceRange.from < 0 || sourceRange.to > tr.doc.content.size || sourceRange.from >= sourceRange.to) return false
  const sole = soleProtectedContainerChildRangeFor(state, sourceRange.from, sourceRange.to)
  const para = state.schema.nodes.paragraph
  if (sole && para && sole.from >= 0 && sole.to <= tr.doc.content.size && sole.from < sole.to) {
    tr.replaceWith(sole.from, sole.to, para.create())
  } else {
    tr.delete(sourceRange.from, sourceRange.to)
  }
  return true
}

function normalizeDroppedFragmentForParent(
  schema: EditorState['schema'],
  parent: PmNode,
  indexFrom: number,
  indexTo: number,
  slice: Slice,
): Fragment | null {
  if (parent.inlineContent || slice.content.childCount === 0) return null
  const first = slice.content.firstChild
  if (!first) return null

  if (first.isInline && schema.nodes.paragraph) {
    let allInline = true
    slice.content.forEach((child) => {
      if (!child.isInline) allInline = false
    })
    if (allInline) {
      const wrapped = Fragment.from(schema.nodes.paragraph.create(null, slice.content))
      if (parent.canReplace(indexFrom, indexTo, wrapped)) return wrapped
    }
  }

  if (first.type.name === 'listItem' && schema.nodes.bulletList) {
    let allListItems = true
    slice.content.forEach((child) => {
      if (child.type.name !== 'listItem') allListItems = false
    })
    if (allListItems) {
      const wrapped = Fragment.from(schema.nodes.bulletList.create(null, slice.content))
      if (parent.canReplace(indexFrom, indexTo, wrapped)) return wrapped
    }
  }

  if (first.type.name === 'taskItem' && schema.nodes.taskList) {
    let allTaskItems = true
    slice.content.forEach((child) => {
      if (child.type.name !== 'taskItem') allTaskItems = false
    })
    if (allTaskItems) {
      const wrapped = Fragment.from(schema.nodes.taskList.create(null, slice.content))
      if (parent.canReplace(indexFrom, indexTo, wrapped)) return wrapped
    }
  }

  if (parent.canReplace(indexFrom, indexTo, slice.content)) {
    return slice.content
  }

  return null
}

function insertDroppedSlice(tr: Transaction, from: number, to: number, slice: Slice): boolean {
  const docSize = tr.doc.content.size
  if (!Number.isInteger(from) || !Number.isInteger(to)) return false
  if (from < 0 || to < from || to > docSize) return false
  if (!slice || slice.size === 0) return false
  const $from = tr.doc.resolve(from)
  const $to = tr.doc.resolve(to)
  if ($from.sameParent($to)) {
    const normalized = normalizeDroppedFragmentForParent(
      tr.doc.type.schema,
      $from.parent,
      $from.index(),
      $to.index(),
      slice,
    )
    if (normalized) {
      tr.replaceWith(from, to, normalized)
      return true
    }
  }
  try {
    tr.replaceRange(from, to, slice)
    return true
  } catch {
    return false
  }
}

function setDroppedSelection(tr: Transaction, mappedFrom: number, slice: Slice) {
  const docSize = tr.doc.content.size
  if (docSize <= 0) return
  const clampedFrom = Math.max(0, Math.min(mappedFrom, docSize))
  const isSingleNode = slice.openStart === 0 && slice.openEnd === 0 && slice.content.childCount === 1
  const first = slice.content.firstChild
  if (isSingleNode && first && NodeSelection.isSelectable(first) && first.isAtom && clampedFrom < docSize) {
    try {
      tr.setSelection(NodeSelection.create(tr.doc, clampedFrom))
      return
    } catch {
      /* fall through to text selection */
    }
  }
  const safePos = Math.min(Math.max(1, clampedFrom + 1), docSize)
  const $safe = tr.doc.resolve(safePos)
  const sel = TextSelection.findFrom($safe, 1, true) ?? TextSelection.findFrom($safe, -1, true)
  if (sel) tr.setSelection(sel)
}

export function handleColumnsDrop(view: EditorView, event: DragEvent, rawSlice: Slice, moved: boolean): boolean {
  if (!view || view.isDestroyed) return false
  if (!rawSlice || rawSlice.size === 0) return false
  const slice = unwrapOpenColumnSlice(rawSlice)
  if (slice.size === 0) return false
  const dropTarget = resolveColumnsDropTarget(view, event, slice)
  const sourceRange = moved ? resolveMovedSourceRange(view) : null

  // Case 1: Dropping inside a Columns container
  if (dropTarget) {
    if (sliceContainsColumns(slice)) return true
    const { columnsPos, columnsNode, columnIndex } = dropTarget
    const docSize = view.state.doc.content.size
    if (
      columnsPos < 0 ||
      columnsPos + columnsNode.nodeSize > docSize ||
      columnIndex < 0 ||
      columnIndex >= columnsNode.childCount
    ) {
      return false
    }

    let colPos = columnsPos + 1
    for (let i = 0; i < columnIndex; i += 1) {
      colPos += columnsNode.child(i).nodeSize
    }
    const colNode = columnsNode.child(columnIndex)
    const colStart = colPos + 1
    const colEnd = colPos + colNode.nodeSize - 1
    if (colStart < 0 || colEnd < colStart || colEnd > docSize) return false

    let rawFrom = colEnd
    let rawTo = colEnd
    if (isEmptySingleParagraphColumn(colNode)) {
      rawFrom = colStart
      rawTo = colEnd
    } else {
      let picked = false
      colNode.forEach((_child, offset) => {
        if (picked) return
        const childPos = colStart + offset
        const childDom = view.nodeDOM(childPos)
        if (childDom instanceof Element) {
          const rect = childDom.getBoundingClientRect()
          if (rect.height > 0 && event.clientY < rect.top + rect.height / 2) {
            rawFrom = childPos
            rawTo = childPos
            picked = true
          }
        }
      })
      if (!picked && dropTarget.dropPos != null && dropTarget.dropPos >= colStart && dropTarget.dropPos <= colEnd) {
        rawFrom = dropTarget.dropPos
        rawTo = dropTarget.dropPos
      }
    }

    // No-op when dropping a moved block back onto its own exact range
    if (moved && sourceRange && rawFrom >= sourceRange.from && rawTo <= sourceRange.to) {
      return true
    }

    const tr = view.state.tr
    const beforeDoc = tr.doc
    if (moved && sourceRange) {
      deleteMovedSelectionSafely(view.state, tr, sourceRange)
    }
    const mappedFrom = tr.mapping.map(rawFrom)
    const mappedTo = rawFrom === rawTo ? mappedFrom : tr.mapping.map(rawTo)
    if (!insertDroppedSlice(tr, mappedFrom, mappedTo, slice)) return false
    if (tr.doc.eq(beforeDoc)) return true
    setDroppedSelection(tr, mappedFrom, slice)
    if (view.isDestroyed) return false
    view.focus()
    view.dispatch(tr.setMeta('uiEvent', 'drop'))
    return true
  }

  // Case 2: Dragging the sole block OUT of a column or slideCell onto top-level document
  if (moved && sourceRange && soleProtectedContainerChildRangeFor(view.state, sourceRange.from, sourceRange.to)) {
    if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return false
    const coords = posAtCoordsSafe(view, { left: event.clientX, top: event.clientY })
    if (!coords) return false
    const docSize = view.state.doc.content.size
    const clampedCoordPos = Math.max(0, Math.min(coords.pos, docSize))
    const rawInsertPos = dropPoint(view.state.doc, clampedCoordPos, slice) ?? clampedCoordPos
    const insertPos = Math.max(0, Math.min(rawInsertPos, docSize))
    if (insertPos >= sourceRange.from && insertPos <= sourceRange.to) return true
    const tr = view.state.tr
    const beforeDoc = tr.doc
    deleteMovedSelectionSafely(view.state, tr, sourceRange)
    const mappedPos = tr.mapping.map(insertPos)
    if (!insertDroppedSlice(tr, mappedPos, mappedPos, slice)) return false
    if (tr.doc.eq(beforeDoc)) return true
    setDroppedSelection(tr, mappedPos, slice)
    if (view.isDestroyed) return false
    view.focus()
    view.dispatch(tr.setMeta('uiEvent', 'drop'))
    return true
  }

  return false
}

const columnsNavKey = new PluginKey('columns-nav')

export const columnsNav = Extension.create({
  name: 'columnsNav',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: columnsNavKey,
        appendTransaction(_trs, _old, state) {
          const empty: number[] = []
          state.doc.descendants((node, pos) => {
            if (node.type.name === 'column' && node.childCount === 0) empty.push(pos)
          })
          if (!empty.length) return null
          const paragraph = state.schema.nodes.paragraph
          if (!paragraph) return null
          let tr = state.tr
          for (const pos of empty.reverse()) tr = tr.insert(pos + 1, paragraph.create())
          return tr
        },
        props: {
          handleDrop(view, event, slice, moved) {
            return handleColumnsDrop(view, event, slice, moved)
          },
          handleKeyDown(view, event) {
            if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false
            const dir = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
            if (!dir) return false
            if (!endOfTextblockSafe(view, dir === 1 ? 'down' : 'up')) return false
            const tr = moveColumnSelection(view.state, dir as 1 | -1)
            if (!tr) return false
            event.preventDefault()
            view.dispatch(tr.scrollIntoView())
            return true
          },
          handleDOMEvents: {
            dragenter(view, event) {
              const dragging = (view as unknown as { dragging?: ExtendedDragging | null }).dragging
              if (!dragging?.slice) return false
              if (!resolveColumnsDropTarget(view, event, dragging.slice)) return false
              event.preventDefault()
              if (event.dataTransfer) {
                const moved = Boolean(dragging.move) && !event.altKey
                event.dataTransfer.dropEffect = moved ? 'move' : 'copy'
              }
              return true
            },
            dragover(view, event) {
              const dragging = (view as unknown as { dragging?: ExtendedDragging | null }).dragging
              if (!dragging?.slice) return false
              if (!resolveColumnsDropTarget(view, event, dragging.slice)) return false
              event.preventDefault()
              if (event.dataTransfer) {
                const moved = Boolean(dragging.move) && !event.altKey
                event.dataTransfer.dropEffect = moved ? 'move' : 'copy'
              }
              return true
            },
            drop(view, event) {
              const dragging = (view as unknown as { dragging?: ExtendedDragging | null }).dragging
              if (!dragging?.slice) return false
              const moved = Boolean(dragging.move) && !event.altKey
              const handled = handleColumnsDrop(view, event, dragging.slice, moved)
              if (!handled) return false
              event.preventDefault()
              ;(view as unknown as { dragging: unknown }).dragging = null
              return true
            },
            mousedown(view, event) {
              const tr = selectionFromColumnClick(view, event)
              if (!tr) return false
              event.preventDefault()
              view.focus()
              view.dispatch(tr.scrollIntoView())
              return true
            },
          },
        },
      }),
    ]
  },
})

export const columnsExtensions = [columns, column, columnsNav]
