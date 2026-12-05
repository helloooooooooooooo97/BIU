import type { Editor } from '@tiptap/core'
import {
  pickIdFromText,
  pickPreview,
  withPickLocus,
  type PickRef,
} from '@biu/core-pick/web'
import { markdownLocusFromSelection, type MarkdownLocus } from './markdown-locus.ts'

export function pickFromLocus(
  path: string | undefined,
  locus: MarkdownLocus | null,
  route = typeof window === 'undefined' ? '' : window.location.pathname,
  title?: string,
): PickRef | null {
  if (!locus) return null
  const hasSel = Boolean(locus.selection?.trim())
  const hasInsert = locus.insert != null
  if (!hasSel && !hasInsert && !locus.text.trim()) return null
  const label = pickPreview(locus.selection || locus.text, 80) || (locus.start_line ? `L${locus.start_line}` : '')
  if (!label) return null
  return withPickLocus(
    {
      kind: 'text',
      id: pickIdFromText(locus.text || `${locus.start_line}:${locus.insert ?? ''}`),
      label,
      route,
      ...(path ? { path } : {}),
      ...(title?.trim() ? { title: title.trim() } : {}),
    },
    locus,
  )
}

export function pickFromEditor(editor: Editor, path: string | undefined, title?: string): PickRef | null {
  if (editor.isDestroyed) return null
  return pickFromLocus(path, markdownLocusFromSelection(editor), undefined, title)
}
