import { Extension, mergeAttributes, Node } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'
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
            nextCols.push(colType.create(null, finalMerged))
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

function selectionFromColumnClick(view: EditorView, event: MouseEvent): Transaction | null {
  const target = event.target
  if (!(target instanceof Element) || target.closest('[data-biu-ignore]')) return null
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
