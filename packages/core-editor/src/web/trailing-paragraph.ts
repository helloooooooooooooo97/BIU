import type { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'

/**
 * Ensure the document ends with a trailing paragraph after local block insertions
 * (without mutating remote Yjs sync transactions) so non-text blocks at the bottom
 * always leave an editable line below them.
 */
export function ensureTrailingParagraph(editor: Editor | null | undefined): boolean {
  if (!editor || editor.isDestroyed || !editor.isEditable) return false
  const { state, view } = editor
  const { doc, schema } = state
  const paragraphType = schema.nodes.paragraph
  if (!paragraphType) return false
  if (doc.lastChild && doc.lastChild.type === paragraphType) return false
  const tr = state.tr.insert(doc.content.size, paragraphType.create())
  view.dispatch(tr)
  return true
}

/**
 * Focus the trailing line of the document; if the last block is not a paragraph
 * (e.g. HTML block, sandbox, table, code block, image, columns, slide), append a
 * fresh empty paragraph below it and place the caret inside it.
 */
export function ensureTrailingParagraphAndFocus(editor: Editor | null | undefined): boolean {
  if (!editor || editor.isDestroyed || !editor.isEditable) return false
  const { state, view } = editor
  const { doc, schema } = state
  const paragraphType = schema.nodes.paragraph
  const last = doc.lastChild

  if (paragraphType && (!last || last.type !== paragraphType)) {
    const insertPos = doc.content.size
    const tr = state.tr.insert(insertPos, paragraphType.create())
    tr.setSelection(TextSelection.create(tr.doc, insertPos + 1))
    view.dispatch(tr.scrollIntoView())
    view.focus()
    return true
  }

  const endSel = TextSelection.atEnd(doc)
  if (!state.selection.eq(endSel)) {
    view.dispatch(state.tr.setSelection(endSel).scrollIntoView())
  }
  view.focus()
  return true
}
