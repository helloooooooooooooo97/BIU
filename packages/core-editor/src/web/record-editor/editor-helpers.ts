import type { DragEvent, MutableRefObject } from 'react'
import type { Editor } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import { matchesHotkey } from '@biu/biu-ui/hotkeys'
import {
  isEditorDoc,
  normalizeEditorDoc,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import { editorSchema } from '@biu/type-file-system/editor-schema'
import { handleColumnsDrop } from '../columns.ts'
import { handleContentTitleNav } from '../title-content-nav.ts'
import { tryContentJump } from '../content-jump.ts'
import { markdownLocusFromSelection } from '../markdown-locus.ts'
import { EDITOR_RECORD_CONTEXT_META } from '../filter-plugin.ts'
import {
  applyStoredBlockIds,
  encodeBlankParagraphsForParse,
  restoreBlankParagraphs,
  serializePmDocIncremental,
  stripBlockIdStamps,
} from '../block-id.ts'
import { collectDriftedCommentAnchors } from '../comment-plugin.ts'
import type { useRecordComments } from '../comment-store.ts'
import { collectionOf } from '../record-editor-chrome.tsx'
import { getPageFind, patchPageFind } from '../editor-view-state.ts'
import type { InlineEditAnchorRect } from '../inline-edit-popover.tsx'

export const BANNER_STYLE = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px',
  padding: '8px 12px',
  marginBottom: '10px',
  borderRadius: '8px',
  border: '1px solid var(--biu-color-warning, #d97706)',
  background: 'color-mix(in srgb, var(--biu-color-warning, #d97706) 10%, transparent)',
  fontSize: '13px',
} as const

export const BASE_EDITOR_ATTRIBUTES = {
  class: 'tiptap',
  role: 'textbox',
  'data-testid': 'page-editor',
} as const

export const LOCAL_EDIT_MS = 600

export function forwardEditorInternalDragOver(editor: Editor | null, event: DragEvent<HTMLDivElement>) {
  if (!editor || editor.isDestroyed || !editor.view.dragging?.slice) return
  event.preventDefault()
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = editor.view.dragging.move && !event.altKey ? 'move' : 'copy'
  }
}

export function forwardEditorInternalDrop(editor: Editor | null, event: DragEvent<HTMLDivElement>) {
  if (!editor || editor.isDestroyed) return
  const activeDrag = editor.view.dragging
  if (!activeDrag?.slice) return
  const moved = Boolean(activeDrag.move) && !event.altKey
  if (handleColumnsDrop(editor.view, event.nativeEvent, activeDrag.slice, moved)) {
    event.preventDefault()
    editor.view.dragging = null
  }
}

export function loadPageFileImport() {
  return import('../page-file-import.ts')
}

export function hasExternalFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false
  return Array.from(dt.types ?? []).includes('Files')
}

export { ensureTrailingParagraph, ensureTrailingParagraphAndFocus } from '../trailing-paragraph.ts'

export function isEditorDocEmpty(editor: Editor | null | undefined): boolean {
  if (!editor || editor.isDestroyed) return false
  const doc = editor.state.doc
  if (doc.childCount === 0) return true
  if (doc.childCount > 1) return false
  const first = doc.firstChild
  if (!first || first.type.name !== 'paragraph') return false
  return first.content.size === 0 && first.textContent.length === 0
}

export function resolveSelectionPopoverCoords(
  editor: Editor,
  from: number,
  to: number,
): { top: number; left: number; rect: InlineEditAnchorRect } {
  try {
    const startCoords = editor.view.coordsAtPos(from)
    const endCoords = to > from ? editor.view.coordsAtPos(to) : startCoords
    const rect: InlineEditAnchorRect = {
      top: Math.round(Math.min(startCoords.top, endCoords.top)),
      bottom: Math.round(Math.max(startCoords.bottom, endCoords.bottom)),
      left: Math.round(startCoords.left),
      right: Math.round(Math.max(startCoords.right, endCoords.right)),
    }
    return {
      top: rect.bottom + 8,
      left: rect.left,
      rect,
    }
  } catch {
    return { top: 120, left: 120, rect: { top: 92, bottom: 112, left: 120, right: 120 } }
  }
}

/** 本地刚打过字或仍有未提交防抖/空闲落盘时不要用远端正文盖掉本地编辑；只看聚焦会挡住 db_content 的实时套入。 */
export function shouldApplyRemoteMarkdown(args: {
  focused: boolean
  live: boolean
  hasJump: boolean
  recentlyLocal: boolean
  pendingLocalCommit?: boolean
}) {
  if (args.pendingLocalCommit) return false
  if (args.hasJump) return true
  if (args.focused && args.live && args.recentlyLocal) return false
  return true
}

export function recentlyLocalEdit(typedAt: number, now = Date.now()) {
  return now - typedAt < LOCAL_EDIT_MS
}

export function jumpToPending(editor: Editor, markdown: string, recordId: string, force = false) {
  const run = () => {
    if (editor.isDestroyed) return
    tryContentJump(editor, markdown, recordId, force)
  }
  run()
  requestAnimationFrame(run)
}

export function serializeEditorDoc(editor: Editor): EditorDoc {
  return serializePmDocIncremental(editor.state.doc)
}

export function safeSchemaValidatedDoc(raw: unknown): EditorDoc | null {
  if (!raw || !isEditorDoc(raw)) return null
  const normalized = normalizeEditorDoc(raw).doc
  if (normalized.content.length === 0) return null
  try {
    const pmDoc = editorSchema.nodeFromJSON(normalized)
    pmDoc.check()
    return normalized
  } catch {
    return null
  }
}

export function hydrateEditorMarkdown(editor: Editor, raw: string) {
  const { text, ids } = stripBlockIdStamps(raw)
  try {
    editor.commands.setContent(encodeBlankParagraphsForParse(text), { contentType: 'markdown', emitUpdate: false })
    restoreBlankParagraphs(editor)
    applyStoredBlockIds(editor, ids)
    editor.state.doc.check()
  } catch {
    editor.commands.setContent('', { emitUpdate: false })
  }
}

export function hydrateEditorContent(editor: Editor, rawMarkdown: string, structuredDoc?: EditorDoc | null) {
  if (structuredDoc && isEditorDoc(structuredDoc)) {
    const normalized = normalizeEditorDoc(structuredDoc).doc
    try {
      if (normalized.content.length > 0) {
        const pmDoc = editor.schema.nodeFromJSON(normalized)
        pmDoc.check()
        editor.commands.setContent(normalized, { emitUpdate: false })
        return
      }
    } catch {
      /* fall back to Markdown hydration if a schema node is incompatible */
    }
  }
  hydrateEditorMarkdown(editor, rawMarkdown)
}

export function stampLiveEditor(
  root: HTMLElement | null,
  next: { path?: string; title?: string; line?: number; insert?: number },
) {
  if (!root) return
  if (next.path) root.dataset.livePath = next.path
  else delete root.dataset.livePath
  if (next.title) root.dataset.liveTitle = next.title
  else delete root.dataset.liveTitle
  if (next.line != null) root.dataset.liveLine = String(next.line)
  else delete root.dataset.liveLine
  if (next.insert != null) root.dataset.liveInsert = String(next.insert)
  else delete root.dataset.liveInsert
  root.dataset.liveAt = String(Date.now())
}

export function scheduleLiveEditorSelectionStamp(
  current: Editor,
  pathRef: MutableRefObject<string | undefined>,
  titleRef: MutableRefObject<string>,
  locusTimer: MutableRefObject<number | undefined>,
) {
  const host = current.view.dom.closest('.page-editor')
  if (!(host instanceof HTMLElement)) return
  // Stamp path/title/timestamp synchronously (O(1)); defer full markdown locus to idle
  // so cursor movement and typing never serialize 1000-block docs synchronously.
  if (pathRef.current) host.dataset.livePath = pathRef.current
  else delete host.dataset.livePath
  if (titleRef.current) host.dataset.liveTitle = titleRef.current
  else delete host.dataset.liveTitle
  host.dataset.liveAt = String(Date.now())
  if (locusTimer.current) window.clearTimeout(locusTimer.current)
  locusTimer.current = window.setTimeout(() => {
    locusTimer.current = undefined
    if (current.isDestroyed) return
    const liveHost = current.view.dom.closest('.page-editor')
    if (!(liveHost instanceof HTMLElement)) return
    const locus = markdownLocusFromSelection(current)
    stampLiveEditor(liveHost, {
      path: pathRef.current,
      title: titleRef.current,
      line: locus?.start_line,
      insert: locus?.insert,
    })
  }, 150)
}

export function handleBaseEditorKeyDown(
  view: Parameters<typeof handleContentTitleNav>[0],
  event: globalThis.KeyboardEvent,
  activeRecordId: string,
) {
  if (matchesHotkey(event, 'Mod+f')) {
    event.preventDefault()
    const { from, to } = view.state.selection
    patchPageFind(activeRecordId, {
      open: true,
      query: from !== to ? view.state.doc.textBetween(from, to) : getPageFind(activeRecordId).query,
    })
    return true
  }
  return handleContentTitleNav(view, event)
}

export function handleBaseEditorDragEvent(
  view: Parameters<typeof handleContentTitleNav>[0],
  event: globalThis.DragEvent,
) {
  if (!view.dragging?.slice) return false
  event.preventDefault()
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = view.dragging.move && !event.altKey ? 'move' : 'copy'
  }
  return false
}

export function isInitialLocalDocEmpty(markdown: string, doc: EditorDoc | null): boolean {
  if (markdown.length > 0) return false
  if (doc?.content?.length) {
    return (
      doc.content.length === 1 &&
      doc.content[0]?.type === 'paragraph' &&
      (!Array.isArray(doc.content[0]?.content) || doc.content[0].content.length === 0)
    )
  }
  return true
}

export function normalizeIncomingEditorDoc(rawDoc: unknown): EditorDoc | null {
  return rawDoc && isEditorDoc(rawDoc) ? normalizeEditorDoc(rawDoc).doc : null
}

export function resetEditorStateOnRecordSwitch(editor: Editor, path: string | undefined, recordId: string): void {
  if (editor.isDestroyed) return
  // 复用 TipTap 实例切换文档时重置 ProseMirror State，确保撤销栈（Cmd+Z）按文档严格隔离，耗时 <1ms
  editor.view.updateState(EditorState.create({ doc: editor.state.doc, plugins: editor.state.plugins }))
  editor.view.dispatch(
    editor.state.tr.setMeta(EDITOR_RECORD_CONTEXT_META, { collection: collectionOf(path), recordId }),
  )
}

export function syncDriftedCommentAnchors(
  editor: Editor,
  threads: ReturnType<typeof useRecordComments>['threads'],
  updateThreadAnchor: ReturnType<typeof useRecordComments>['updateThreadAnchor'],
): void {
  const drifted = collectDriftedCommentAnchors(
    editor,
    threads.map((item) => ({
      id: item.root.id,
      status: item.root.status,
      anchor: item.root.anchor,
    })),
  )
  for (const item of drifted) {
    void updateThreadAnchor(item.id, item.anchor)
  }
}
