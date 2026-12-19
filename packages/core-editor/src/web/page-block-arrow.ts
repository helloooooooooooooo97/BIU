import type { ResolvedPos } from '@tiptap/pm/model'
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

export function adjacentPageBlockPos($pos: ResolvedPos, dir: 1 | -1): number | null {
  for (let depth = $pos.depth; depth >= 1; depth--) {
    const parent = $pos.node(depth - 1)
    const index = dir > 0 ? $pos.indexAfter(depth - 1) : $pos.index(depth - 1) - 1
    if (index < 0 || index >= parent.childCount) continue
    const child = parent.child(index)
    if (child.type.name !== 'editorBlock') return null
    return dir > 0 ? $pos.after(depth) : $pos.before(depth) - child.nodeSize
  }
  return null
}

function atTextblockEdge($pos: ResolvedPos, dir: 1 | -1) {
  return dir > 0 ? $pos.parentOffset === $pos.parent.content.size : $pos.parentOffset === 0
}

function endOfTextblockSafe(view: EditorView, dir: 'up' | 'down') {
  try {
    return view.endOfTextblock(dir)
  } catch {
    return true
  }
}

/** 上下键会跳过 atom。贴着 sandbox 时改成 NodeSelection，外框才能变蓝；末尾块按 Enter / ArrowDown 时自动在下方补一个空段落。 */
export function handlePageBlockArrow(view: EditorView, event: KeyboardEvent): boolean {
  if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return false
  const { state } = view
  const sel = state.selection
  if (event.key === 'Enter') {
    if (!(sel instanceof NodeSelection) || sel.node.type.name !== 'editorBlock' || !view.editable) return false
    const paragraph = state.schema.nodes.paragraph
    if (!paragraph) return false
    event.preventDefault()
    const tr = state.tr.insert(sel.to, paragraph.create())
    tr.setSelection(TextSelection.create(tr.doc, sel.to + 1))
    view.dispatch(tr.scrollIntoView())
    return true
  }
  const dir = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
  if (!dir) return false
  if (sel instanceof NodeSelection && sel.node.type.name === 'editorBlock') {
    const next = Selection.near(state.doc.resolve(dir > 0 ? sel.to : sel.from), dir)
    if (next.eq(sel)) {
      if (dir > 0 && view.editable && sel.to === state.doc.content.size) {
        const paragraph = state.schema.nodes.paragraph
        if (paragraph) {
          event.preventDefault()
          const tr = state.tr.insert(sel.to, paragraph.create())
          tr.setSelection(TextSelection.create(tr.doc, sel.to + 1))
          view.dispatch(tr.scrollIntoView())
          return true
        }
      }
      return false
    }
    event.preventDefault()
    view.dispatch(state.tr.setSelection(next).scrollIntoView())
    return true
  }
  if (!sel.empty) return false
  const $pos = dir > 0 ? sel.$to : sel.$from
  if (!atTextblockEdge($pos, dir) && !endOfTextblockSafe(view, dir > 0 ? 'down' : 'up')) return false
  const pos = adjacentPageBlockPos($pos, dir)
  if (pos == null) return false
  event.preventDefault()
  view.dispatch(state.tr.setSelection(NodeSelection.create(state.doc, pos)).scrollIntoView())
  return true
}
