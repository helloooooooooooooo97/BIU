import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type RefObject } from 'react'
import type { Editor } from '@tiptap/core'
import { Selection } from '@tiptap/pm/state'
import { emitAppEvent } from '@biu/web-client/app-events'
import { matchesHotkey } from '@biu/biu-ui/hotkeys'
import type { FsContentProps, FsContentStatus } from '@biu/type-file-system/ui'
import { getPick } from '@biu/core-pick/web'
import type { SourceEditorHandle } from '../source-editor.tsx'
import {
  FOCUS_RECORD_TITLE,
  atFirstVisibleLine,
  focusRecordTitleNear,
  handleContentTitleNav,
  isDocStartSelection,
  shouldLeaveContentForTitle,
} from '../title-content-nav.ts'
import { applyEditorFind } from '../find-plugin.ts'
import { getPageFind, patchPageFind, usePageFind } from '../editor-view-state.ts'
import { readLastEditorColor } from '../color-swatches.ts'
import { pickFromEditor, pickFromLocus } from '../editor-ask.ts'
import { recordTitle } from '../record-editor-chrome.tsx'
import {
  forwardEditorInternalDragOver,
  forwardEditorInternalDrop,
  hasExternalFiles,
  loadPageFileImport,
} from './editor-helpers.ts'

export function useEditorShellInteractions({
  editor,
  record,
  path,
  source,
  effectiveWritable,
  status,
  sourceFind,
  startInlineEditFromSelection,
  startCommentFromSelection,
}: {
  editor: Editor | null
  record: FsContentProps['record']
  path?: string
  source: boolean
  effectiveWritable: boolean
  status: FsContentStatus
  sourceFind: RefObject<SourceEditorHandle | null>
  startInlineEditFromSelection: () => void
  startCommentFromSelection: () => void
}) {
  const [fileDragOver, setFileDragOver] = useState(false)
  const fileDragDepthRef = useRef(0)
  const find = usePageFind(record.id)

  const runFind = (query: string, index: number) => {
    const next = source
      ? sourceFind.current?.applyFind(query, index) ?? { total: 0, index: 0 }
      : !editor || editor.isDestroyed
        ? { total: 0, index: 0 }
        : applyEditorFind(editor, query, index)
    const cur = getPageFind(record.id)
    if (cur.index !== next.index || cur.total !== next.total) patchPageFind(record.id, next)
  }

  useEffect(() => {
    if (!find.open) {
      if (source) sourceFind.current?.applyFind('', 0)
      else if (editor && !editor.isDestroyed) applyEditorFind(editor, '', 0)
      if (find.total) patchPageFind(record.id, { total: 0, index: 0 })
      return
    }
    if (!source) {
      runFind(find.query, find.index)
      return
    }
    const id = requestAnimationFrame(() => runFind(find.query, find.index))
    return () => cancelAnimationFrame(id)
  }, [find.open, find.query, find.index, source, editor, record.id])

  const currentPick = () => {
    if (source) return pickFromLocus(path, sourceFind.current?.getLocus() ?? null, undefined, recordTitle(record))
    if (!editor || editor.isDestroyed) return null
    return pickFromEditor(editor, path, recordTitle(record))
  }

  const sendToChat = () => {
    const ref = currentPick()
    if (ref) getPick()?.attach([ref])
  }

  const onEditorHotkey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === ' ' && event.target === event.currentTarget) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const native = event.nativeEvent
    if (matchesHotkey(native, 'Mod+f')) {
      event.preventDefault()
      event.stopPropagation()
      const { from, to } = !source && editor && !editor.isDestroyed ? editor.state.selection : { from: 0, to: 0 }
      patchPageFind(record.id, {
        open: true,
        query: from !== to ? editor!.state.doc.textBetween(from, to) : getPageFind(record.id).query,
      })
      return
    }
    if (matchesHotkey(native, 'Mod+l')) {
      event.preventDefault()
      event.stopPropagation()
      sendToChat()
      return
    }
    if (matchesHotkey(native, 'Mod+k') && !source && effectiveWritable && editor && !editor.isDestroyed) {
      event.preventDefault()
      event.stopPropagation()
      startInlineEditFromSelection()
      return
    }
    if (matchesHotkey(native, 'Mod+m')) {
      event.preventDefault()
      event.stopPropagation()
      startCommentFromSelection()
      return
    }
    if (matchesHotkey(native, 'Mod+Shift+h') && !source && effectiveWritable && editor && !editor.isDestroyed) {
      const last = readLastEditorColor()
      if (last) {
        event.preventDefault()
        event.stopPropagation()
        if (last.kind === 'text') editor.chain().focus().setColor(last.value).run()
        else editor.chain().focus().setHighlight({ color: last.value }).run()
      }
      return
    }
    if (event.defaultPrevented) return
    if (!source && editor && !editor.isDestroyed && handleContentTitleNav(editor.view, event.nativeEvent)) {
      event.stopPropagation()
      return
    }
    const atDocStart = source
      ? Boolean(sourceFind.current?.isAtStart())
      : Boolean(
          editor &&
            !editor.isDestroyed &&
            (isDocStartSelection(
              editor.state.selection.from,
              editor.state.selection.empty,
              Selection.atStart(editor.state.doc).from,
            ) ||
              (event.key === 'ArrowUp' && atFirstVisibleLine(editor.view))),
        )
    const nested = Boolean(
      !source && editor && !editor.isDestroyed && editor.state.selection.$from.depth > 1,
    )
    if (atDocStart && shouldLeaveContentForTitle(event.key, event, 0, true, 0, nested)) {
      event.preventDefault()
      event.stopPropagation()
      if (!focusRecordTitleNear(event.currentTarget)) {
        emitAppEvent(FOCUS_RECORD_TITLE)
      }
    }
  }

  const onEditorFileDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (source || !effectiveWritable || status !== 'ready') return
    if (!hasExternalFiles(event.dataTransfer)) return
    fileDragDepthRef.current += 1
    setFileDragOver(true)
  }

  const onEditorFileDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (source || !effectiveWritable || status !== 'ready') return
    if (!hasExternalFiles(event.dataTransfer)) {
      forwardEditorInternalDragOver(editor, event)
      return
    }
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }

  const onEditorFileDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!hasExternalFiles(event.dataTransfer)) return
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1)
    if (fileDragDepthRef.current === 0) setFileDragOver(false)
  }

  const onEditorFileDrop = (event: DragEvent<HTMLDivElement>) => {
    fileDragDepthRef.current = 0
    setFileDragOver(false)
    if (event.defaultPrevented) return
    if (source || !effectiveWritable || status !== 'ready') return
    if (!editor || editor.isDestroyed) return
    const rawFiles = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : []
    if (!rawFiles.length) {
      forwardEditorInternalDrop(editor, event)
      return
    }
    event.preventDefault()
    void loadPageFileImport().then(({ collectPageImportFiles, importFilesIntoEditor }) => {
      if (editor.isDestroyed) return
      const files = collectPageImportFiles(rawFiles)
      if (!files.length) return
      void importFilesIntoEditor(editor, files, { resourcePath: path || undefined })
    })
  }

  const onEditorBlankMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    event.preventDefault()
    if (status === 'loading' || status === 'failed') return
    if (!source && effectiveWritable && editor && !editor.isDestroyed) {
      editor.commands.focus('end')
      return
    }
    event.currentTarget.focus({ preventScroll: true })
  }

  return {
    fileDragOver,
    sendToChat,
    onEditorHotkey,
    onEditorFileDragEnter,
    onEditorFileDragOver,
    onEditorFileDragLeave,
    onEditorFileDrop,
    onEditorBlankMouseDown,
  }
}
