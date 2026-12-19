import type { Editor } from '@tiptap/core'
import type { Node as PmNode, NodeType } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'

function isEmptyParagraph(node: PmNode | null | undefined, paragraphType: NodeType): boolean {
  return Boolean(node && node.type === paragraphType && node.content.size === 0)
}

/**
 * Ensure the document ends with an empty trailing paragraph after local block
 * insertions (without mutating remote Yjs sync transactions) so the bottom of
 * the page always has an editable line ready.
 */
export function ensureTrailingParagraph(editor: Editor | null | undefined): boolean {
  if (!editor || editor.isDestroyed || !editor.isEditable) return false
  const { state, view } = editor
  const { doc, schema } = state
  const paragraphType = schema.nodes.paragraph
  if (!paragraphType) return false
  if (isEmptyParagraph(doc.lastChild, paragraphType)) return false
  const tr = state.tr.insert(doc.content.size, paragraphType.create())
  view.dispatch(tr)
  return true
}

/**
 * Focus the trailing empty line of the document; if the last block is not an
 * empty paragraph (including a non-empty text paragraph, heading, list, HTML
 * block, sandbox, table, code block, image, columns, or slide), append a fresh
 * empty paragraph below it and place the caret inside it.
 */
export function ensureTrailingParagraphAndFocus(editor: Editor | null | undefined): boolean {
  if (!editor || editor.isDestroyed || !editor.isEditable) return false
  const { state, view } = editor
  const { doc, schema } = state
  const paragraphType = schema.nodes.paragraph
  const last = doc.lastChild

  if (paragraphType && !isEmptyParagraph(last, paragraphType)) {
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
