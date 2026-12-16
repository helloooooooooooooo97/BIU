import type { EditorDoc } from './types.ts'
import { parseMarkdownBlocksRaw } from './markdown-blocks.ts'
import { normalizeEditorDoc } from './normalize.ts'

export { parseInlineMarkdownToNodes } from './markdown-inline.ts'

/**
 * Lightweight, deterministic host-side parser from Markdown into normalized `EditorDoc` blocks.
 * Used when Markdown arrives from external/Agent `db_content` writes or legacy migration where
 * TipTap's browser DOM isn't running. Preserves every `editorBlock`, `codeBlock`, `heading`,
 * `blockquote`, `bulletList`, `orderedList`, `horizontalRule`, `table`, `slide`, `blockMath`,
 * `image`, and `paragraph` with exact blockIds!
 */
export function parseMarkdownBlocks(rawMarkdown: string): { doc: EditorDoc; rawBlocks: Map<string, string> } {
  const parsed = parseMarkdownBlocksRaw(rawMarkdown)
  if (parsed.doc.content.length === 0) return parsed
  return { doc: normalizeEditorDoc(parsed.doc).doc, rawBlocks: parsed.rawBlocks }
}
