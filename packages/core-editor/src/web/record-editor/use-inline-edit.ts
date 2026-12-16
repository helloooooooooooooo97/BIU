import { useCallback, useEffect, useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { InlineEditPreviewUpdate, InlineEditTarget } from '../inline-edit-popover.tsx'
import {
  applyMarkdownInlineEdit,
  getInlineEditDiffRange,
  setInlineEditDiffPreview,
  setInlineEditTargetRange,
} from '../inline-edit-diff-plugin.ts'
import { resolveSelectionPopoverCoords } from './editor-helpers.ts'
import type { PendingInlineEditConflict } from './editor-banners.tsx'

export function useInlineEdit({
  editor,
  recordId,
  source,
  effectiveWritable,
}: {
  editor: Editor | null
  recordId: string
  source: boolean
  effectiveWritable: boolean
}) {
  const [inlineEditTarget, setInlineEditTarget] = useState<InlineEditTarget | null>(null)
  const [inlineEditDiffActive, setInlineEditDiffActive] = useState(false)
  const [pendingInlineEditConflict, setPendingInlineEditConflict] = useState<PendingInlineEditConflict | null>(null)

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const nextEditable = effectiveWritable && !inlineEditDiffActive
    if (editor.isEditable !== nextEditable) {
      editor.setEditable(nextEditable)
    }
  }, [editor, effectiveWritable, inlineEditDiffActive])

  useEffect(() => {
    if (effectiveWritable) return
    setInlineEditTarget(null)
    setInlineEditDiffActive(false)
    setPendingInlineEditConflict(null)
    if (editor && !editor.isDestroyed) setInlineEditDiffPreview(editor, null)
  }, [effectiveWritable, editor])

  useEffect(() => {
    setInlineEditTarget(null)
    setInlineEditDiffActive(false)
    setPendingInlineEditConflict(null)
    if (editor && !editor.isDestroyed) setInlineEditDiffPreview(editor, null)
  }, [recordId, editor])

  const startInlineEditFromSelection = () => {
    if (source || !effectiveWritable || !editor || editor.isDestroyed) return
    const { from, to } = editor.state.selection
    const currentDoc = editor.state.doc
    const selection = to > from ? currentDoc.textBetween(from, to, '\n') : ''
    const before = currentDoc.textBetween(Math.max(0, from - 400), from, '\n')
    const after = currentDoc.textBetween(to, Math.min(currentDoc.content.size, to + 400), '\n')
    const { top, left, rect } = resolveSelectionPopoverCoords(editor, from, to)
    setPendingInlineEditConflict(null)
    setInlineEditDiffActive(false)
    setInlineEditTargetRange(editor, { from, to })
    setInlineEditTarget({ from, to, selection, before, after, top, left, rect })
  }

  const handleInlineEditPreviewChange = useCallback(
    (preview: InlineEditPreviewUpdate | null) => {
      if (!editor || editor.isDestroyed) return
      if (!preview || !inlineEditTarget) {
        setInlineEditDiffActive(false)
        setInlineEditDiffPreview(editor, null, { keepTargetRange: Boolean(inlineEditTarget) })
        return
      }
      const liveRange = getInlineEditDiffRange(editor)
      if (liveRange?.invalidated) {
        setInlineEditDiffActive(false)
        setInlineEditDiffPreview(editor, null)
        return
      }
      const from = liveRange ? liveRange.from : inlineEditTarget.from
      const to = liveRange ? liveRange.to : inlineEditTarget.to
      setInlineEditDiffActive(true)
      setInlineEditDiffPreview(editor, {
        from,
        to,
        originalText: inlineEditTarget.selection,
        proposedText: preview.proposedText,
        streaming: preview.streaming,
      })
    },
    [editor, inlineEditTarget],
  )

  const applyInlineEdit = (text: string, target: InlineEditTarget) => {
    const liveRange = editor && !editor.isDestroyed ? getInlineEditDiffRange(editor) : null
    setInlineEditDiffActive(false)
    setInlineEditTarget(null)
    if (!editor || editor.isDestroyed) return
    if (liveRange?.modifiedRemotely) {
      // Refuse silent overwrite when a remote collaborator or Agent concurrently edited the target range.
      setInlineEditDiffPreview(editor, null, { keepTargetRange: !liveRange.invalidated })
      if (effectiveWritable) editor.setEditable(true)
      setPendingInlineEditConflict({
        text,
        range: { from: liveRange.from, to: liveRange.to },
        canForceApply: !liveRange.invalidated,
      })
      return
    }
    setInlineEditDiffPreview(editor, null)
    if (effectiveWritable) editor.setEditable(true)
    if (liveRange?.invalidated) return
    const range = liveRange
      ? { from: liveRange.from, to: liveRange.to }
      : { from: target.from, to: target.to }
    applyMarkdownInlineEdit(editor, range, text)
  }

  const forceApplyInlineEditConflict = () => {
    const pending = pendingInlineEditConflict
    setPendingInlineEditConflict(null)
    if (!pending || !editor || editor.isDestroyed || !effectiveWritable) return
    const liveRange = getInlineEditDiffRange(editor)
    setInlineEditDiffPreview(editor, null)
    if (liveRange?.invalidated) return
    const range = liveRange ? { from: liveRange.from, to: liveRange.to } : pending.range
    applyMarkdownInlineEdit(editor, range, pending.text)
  }

  const discardInlineEditConflict = () => {
    setPendingInlineEditConflict(null)
    if (editor && !editor.isDestroyed) {
      setInlineEditDiffPreview(editor, null)
    }
  }

  const closeInlineEdit = () => {
    setInlineEditDiffActive(false)
    setInlineEditTarget(null)
    if (editor && !editor.isDestroyed) {
      setInlineEditDiffPreview(editor, null)
      editor.commands.focus()
    }
  }

  return {
    inlineEditTarget,
    setInlineEditTarget,
    inlineEditDiffActive,
    pendingInlineEditConflict,
    startInlineEditFromSelection,
    handleInlineEditPreviewChange,
    applyInlineEdit,
    forceApplyInlineEditConflict,
    discardInlineEditConflict,
    closeInlineEdit,
  }
}
