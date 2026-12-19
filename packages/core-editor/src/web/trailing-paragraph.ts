import { Extension, type Editor } from '@tiptap/core'
import type { Node as PmNode, NodeType } from '@tiptap/pm/model'
import { Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

const trailingLineKey = new PluginKey('page-trailing-line')

function isEmptyParagraph(node: PmNode | null | undefined, paragraphType: NodeType): boolean {
  return Boolean(node && node.type === paragraphType && node.content.size === 0)
}

function endOfTextblockSafe(view: EditorView, dir: 'up' | 'down'): boolean {
  try {
    return view.endOfTextblock(dir)
  } catch {
    return true
  }
}

/**
 * When the user presses plain ArrowDown on the last visual line of the document's
 * final block (whether a normal paragraph with even a single space, a heading,
 * code block, list, blockquote, or table), materialize and focus a fresh empty
 * trailing paragraph underneath — without mutating Y.Doc on background or remote
 * transactions.
 */
export function handleTrailingLineArrowDown(view: EditorView, event: KeyboardEvent): boolean {
  if (
    event.key !== 'ArrowDown' ||
    event.shiftKey ||
    event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.isComposing
  ) {
    return false
  }
  if (!view.editable) return false

  const { state } = view
  const { doc, schema, selection } = state
  if (!(selection instanceof TextSelection) || !selection.empty) return false

  const paragraphType = schema.nodes.paragraph
  if (!paragraphType) return false

  const last = doc.lastChild
  if (!last || isEmptyParagraph(last, paragraphType)) return false

  const { $from } = selection
  if ($from.depth < 1) return false
  if ($from.index(0) !== doc.childCount - 1) return false

  // Stay inside multi-line textblocks until the caret is on the final visual line.
  if ($from.parentOffset < $from.parent.content.size && !endOfTextblockSafe(view, 'down')) {
    return false
  }

  // If the last top-level block is a container (list, table, blockquote, columns, slide),
  // let normal ArrowDown move into any subsequent textblock inside that container first.
  const afterCurrentTextblock = $from.after($from.depth)
  if (afterCurrentTextblock < doc.content.size) {
    const nextInside = Selection.findFrom(doc.resolve(afterCurrentTextblock), 1, true)
    if (nextInside) return false
  }

  event.preventDefault()
  const insertPos = doc.content.size
  const tr = state.tr.insert(insertPos, paragraphType.create())
  tr.setSelection(TextSelection.create(tr.doc, insertPos + 1))
  view.dispatch(tr.scrollIntoView())
  return true
}

/**
 * Virtual trailing line keyboard bridge.
 * Works together with `.page-editor-tail` (click below any last block) so every
 * block at the bottom of the page — including a normal paragraph with even a
 * single space — behaves as if an empty trailing line is always waiting below it,
 * with zero background Y.Doc mutations.
 */
export const pageTrailingLine = Extension.create({
  name: 'pageTrailingLine',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: trailingLineKey,
        props: {
          handleKeyDown(view, event) {
            return handleTrailingLineArrowDown(view, event)
          },
        },
      }),
    ]
  },
})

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
