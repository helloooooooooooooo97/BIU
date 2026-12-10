import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { loadRecordLayouts } from '@biu/core-file-system/record-layouts'
import { hydrateRecordViewCatalog } from '@biu/core-file-system/record-view-catalog'
import { useEffectiveRecordDetailViews } from '@biu/core-file-system/view-detail-template'
import { recordContentFallback } from '@biu/core-file-system/database-ui'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { recordPerfSample } from '@biu/web-client/perf-rum'
import { matchesHotkey } from '@biu/biu-ui/hotkeys'
import { RenderBoundary } from '@biu/biu-ui/render-boundary'
import type { SourceEditorHandle } from './source-editor.tsx'
const SourceEditor = lazy(() => import('./source-editor.tsx').then((m) => ({ default: m.SourceEditor })))
import { restorePageScroll } from './editor-scroll-pin.ts'
import { EditorContent, useEditor } from '@tiptap/react'
import type { Editor } from '@tiptap/core'
import { isHistoryTransaction, redoDepth, undoDepth } from '@tiptap/pm/history'
import { EditorState, Selection } from '@tiptap/pm/state'
import type { FsContentProps } from '@biu/type-file-system/ui'
import {
  isEditorDoc,
  makeEditorContentPayload,
  normalizeEditorDoc,
  serializeDocCleanMarkdown,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import { recordEditorExtensions } from './kit.ts'
import { handleColumnsDrop } from './columns.ts'
import { PageBlockHandle } from './page-block-handle.tsx'
import { editorHostIsLive } from './editor-live.ts'
import { FOCUS_RECORD_CONTENT, FOCUS_RECORD_TITLE, enterContentFromTitle, handleContentTitleNav, shouldLeaveContentForTitle, focusRecordTitleNear, isDocStartSelection, atFirstVisibleLine, type FocusRecordContentDetail } from './title-content-nav.ts'
import { tryContentJump, contentJumpForRecord } from './content-jump.ts'
import { CONTENT_JUMP_EVENT } from '@biu/type-file-system'
import { bindEditorTextHost, getPick } from '@biu/core-pick/web'
import { markdownLocusFromElement, markdownLocusFromSelection } from './markdown-locus.ts'
import { applyEditorFind } from './find-plugin.ts'
import {
  applyStoredBlockIds,
  editorDocSignatureIncremental,
  encodeBlankParagraphsForParse,
  restoreBlankParagraphs,
  serializePmDocIncremental,
  stripBlockIdStamps,
} from './block-id.ts'
import { getLivePageEditor, setLivePageEditor } from './editor-live-instance.ts'
import { PAGE_FIND_OPEN_EVENT, getPageFind, patchEditorCommentsUi, patchPageFind, usePageFind } from './editor-view-state.ts'
import { collectDriftedCommentAnchors } from './comment-plugin.ts'
import { useRecordComments } from './comment-store.ts'
import type { InlineEditAnchorRect, InlineEditPreviewUpdate, InlineEditTarget } from './inline-edit-popover.tsx'
import {
  applyMarkdownInlineEdit,
  getInlineEditDiffRange,
  setInlineEditDiffPreview,
  setInlineEditTargetRange,
} from './inline-edit-diff-plugin.ts'
import { readLastEditorColor } from './color-swatches.ts'
import { pickFromEditor, pickFromLocus } from './editor-ask.ts'
import {
  INACTIVE_WINDOW_METRICS,
  areEditorDocsEqual,
  clearLargeDocRedo,
  createLargeDocHistory,
  createLargeDocWindow,
  estimateBlockIndexAtOffset,
  findBlocksMatchingQuery,
  findFirstChangedBlockIndex,
  isLargeDoc,
  mergeWindowSliceIntoFullDoc,
  needsWindowSlide,
  popLargeDocRedo,
  popLargeDocUndo,
  pushLargeDocHistory,
  sliceWindowDoc,
  slideLargeDocWindow,
  windowMetricsOf,
  type LargeDocHistoryState,
  type LargeDocWindowMetrics,
  type LargeDocWindowState,
} from './large-doc-window.ts'
import {
  Bubble,
  PageHostShell,
  RecordEditorFailed,
  RecordEditorLoading,
  TableBar,
  asMarkdown,
  collectionOf,
  pageTextBubbleOpen,
  recordTitle,
} from './record-editor-chrome.tsx'
import { useRecordEditorComments } from './use-record-editor-comments.ts'
import { useT } from '@biu/public-i18n/react'
import { EDITOR_I18N_NS, tEditor } from './locales/index.ts'

const CommentInlinePopover = lazy(() =>
  import('./comment-panel.tsx').then((m) => ({ default: m.CommentInlinePopover })),
)
const CommentPanel = lazy(() =>
  import('./comment-panel.tsx').then((m) => ({ default: m.CommentPanel })),
)
const InlineEditPopover = lazy(() =>
  import('./inline-edit-popover.tsx').then((m) => ({ default: m.InlineEditPopover })),
)
const PageBlocksTable = lazy(() =>
  import('./page-blocks-table.tsx').then((m) => ({ default: m.PageBlocksTable })),
)
const EmptyPageImportBar = lazy(() =>
  import('./empty-page-import-bar.tsx').then((m) => ({ default: m.EmptyPageImportBar })),
)

function forwardEditorInternalDragOver(editor: Editor | null, event: DragEvent<HTMLDivElement>) {
  if (!editor || editor.isDestroyed || !editor.view.dragging?.slice) return
  event.preventDefault()
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = editor.view.dragging.move && !event.altKey ? 'move' : 'copy'
  }
}

function forwardEditorInternalDrop(editor: Editor | null, event: DragEvent<HTMLDivElement>) {
  if (!editor || editor.isDestroyed) return
  const activeDrag = editor.view.dragging
  if (!activeDrag?.slice) return
  const moved = Boolean(activeDrag.move) && !event.altKey
  if (handleColumnsDrop(editor.view, event.nativeEvent, activeDrag.slice, moved)) {
    event.preventDefault()
    ;(editor.view as unknown as { dragging: unknown }).dragging = null
  }
}

function loadPageFileImport() {
  return import('./page-file-import.ts')
}

function isEditorDocEmpty(editor: Editor | null | undefined): boolean {
  if (!editor || editor.isDestroyed) return false
  const doc = editor.state.doc
  if (doc.childCount === 0) return true
  if (doc.childCount > 1) return false
  const first = doc.firstChild
  if (!first || first.type.name !== 'paragraph') return false
  return first.content.size === 0 && first.textContent.length === 0
}

export { pageTextBubbleOpen }

function resolveSelectionPopoverCoords(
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

const LOCAL_EDIT_MS = 600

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

function jumpToPending(editor: Editor, markdown: string, recordId: string, force = false) {
  const run = () => {
    if (editor.isDestroyed) return
    tryContentJump(editor, markdown, recordId, force)
  }
  run()
  requestAnimationFrame(run)
}

function serializeEditorDoc(editor: Editor): EditorDoc {
  return serializePmDocIncremental(editor.state.doc)
}

function hydrateEditorMarkdown(editor: Editor, raw: string) {
  const { text, ids } = stripBlockIdStamps(raw)
  editor.commands.setContent(encodeBlankParagraphsForParse(text), { contentType: 'markdown', emitUpdate: false })
  restoreBlankParagraphs(editor)
  applyStoredBlockIds(editor, ids)
}

function hydrateEditorContent(editor: Editor, rawMarkdown: string, structuredDoc?: EditorDoc | null) {
  if (structuredDoc && isEditorDoc(structuredDoc)) {
    const normalized = normalizeEditorDoc(structuredDoc).doc
    try {
      editor.commands.setContent(normalized, { emitUpdate: false })
      return
    } catch {
      /* fall back to Markdown hydration if a schema node is incompatible */
    }
  }
  hydrateEditorMarkdown(editor, rawMarkdown)
}

function stampLiveEditor(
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

export function RecordEditor(props: FsContentProps) {
  const collection = collectionOf(props.path)
  const fallback = recordContentFallback(collection)
  const effective = useEffectiveRecordDetailViews(collection, props.record, fallback)
  const present = effective.contentViewId || fallback
  useEffect(() => {
    hydrateRecordViewCatalog(collection, props.record.id, {
      views: props.record.views,
      propViews: props.record.propViews,
      layouts: props.record.layouts,
    })
    void loadRecordLayouts(collection, props.record.id, props.record.layouts, fallback)
  }, [collection, fallback, props.record.id, props.record.views, props.record.propViews, props.record.layouts])
  if (props.status === 'loading') return <RecordEditorLoading />
  if (props.status === 'failed') return <RecordEditorFailed onRetry={props.onRetry} />
  if (present === 'hidden') return null
  if (effective.contentViews.some((item) => item.id === present)) {
    return <PageHostShell {...props} viewId={present} />
  }
  return <PageDocEditor {...props} present={present} />
}

function findEditorScrollParent(el: HTMLElement | null): HTMLElement | Window {
  if (typeof window === 'undefined') return el as unknown as Window
  let cur: HTMLElement | null = el?.parentElement ?? null
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const oy = window.getComputedStyle(cur).overflowY
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return cur
    cur = cur.parentElement
  }
  return window
}

function runWithSlideGuard(ref: { current: boolean }, fn: () => void) {
  ref.current = true
  try {
    fn()
  } finally {
    ref.current = false
  }
}

/**
 * 窗口换页/重水合时用全新 ProseMirror EditorState 替换挂载切片，
 * 彻底隔离旧窗口的 history 步进（避免旧窗口 ReplaceStep / 过期选区位置污染新窗口）。
 */
function replaceEditorWindowDoc(
  editor: Editor,
  sliceDoc: EditorDoc,
  opts?: { focusEdge?: 'start' | 'end'; focusLocalBlockIndex?: number },
) {
  if (editor.isDestroyed) return
  try {
    const nextPmDoc = editor.schema.nodeFromJSON(sliceDoc)
    let selection: Selection | undefined
    if (
      typeof opts?.focusLocalBlockIndex === 'number' &&
      opts.focusLocalBlockIndex >= 0 &&
      opts.focusLocalBlockIndex < nextPmDoc.childCount
    ) {
      let pos = 0
      for (let i = 0; i < opts.focusLocalBlockIndex; i += 1) {
        pos += nextPmDoc.child(i).nodeSize
      }
      selection = Selection.near(nextPmDoc.resolve(Math.min(pos + 1, nextPmDoc.content.size)))
    }
    const nextState = EditorState.create({
      doc: nextPmDoc,
      selection,
      plugins: editor.state.plugins,
    })
    editor.view.updateState(nextState)
  } catch {
    hydrateEditorContent(editor, '', sliceDoc)
    if (!editor.isDestroyed) {
      editor.view.updateState(
        EditorState.create({
          doc: editor.state.doc,
          plugins: editor.state.plugins,
        }),
      )
    }
  }
  if (opts?.focusEdge === 'start') {
    editor.commands.focus('start')
  } else if (opts?.focusEdge === 'end') {
    editor.commands.focus('end')
  }
}

function PageDocEditor({
  record,
  value,
  doc,
  conflict,
  onResolveConflict,
  writable,
  onChange,
  path,
  status = 'ready',
  onRetry,
  present,
}: FsContentProps & { present: string }) {
  const t = useT(EDITOR_I18N_NS)
  const source = present === 'source'
  const [initialDocState] = useState(() => {
    const normalized = doc && isEditorDoc(doc) ? normalizeEditorDoc(doc).doc : null
    const hydratedAtMount = Boolean(normalized && status !== 'loading' && status !== 'failed')
    const windowState =
      hydratedAtMount && normalized && isLargeDoc(normalized)
        ? createLargeDocWindow(normalized, 0)
        : null
    return {
      markdown: asMarkdown(value),
      rawDoc: doc ?? null,
      doc: normalized,
      mountDoc: windowState ? sliceWindowDoc(windowState) : normalized,
      window: windowState,
      hydratedAtMount,
    }
  })
  const docWindowRef = useRef<LargeDocWindowState | null>(initialDocState.window)
  const windowEntryDocRef = useRef<EditorDoc | null>(initialDocState.window?.fullDoc ?? null)
  const largeDocHistoryRef = useRef<LargeDocHistoryState>(createLargeDocHistory())
  const [windowMetrics, setWindowMetrics] = useState<LargeDocWindowMetrics>(() =>
    windowMetricsOf(initialDocState.window),
  )
  const [docEmpty, setDocEmpty] = useState(() => {
    if (initialDocState.markdown.length > 0) return false
    if (initialDocState.doc?.content?.length) {
      return (
        initialDocState.doc.content.length === 1 &&
        initialDocState.doc.content[0]?.type === 'paragraph' &&
        (!Array.isArray(initialDocState.doc.content[0]?.content) ||
          initialDocState.doc.content[0].content.length === 0)
      )
    }
    return true
  })
  const [editorFocused, setEditorFocused] = useState(false)
  const [fileDragOver, setFileDragOver] = useState(false)
  const fileDragDepthRef = useRef(0)
  const slidingWindowRef = useRef(false)
  const docContainerRef = useRef<HTMLDivElement>(null)
  const saved = useRef(initialDocState.markdown)
  const savedDocSig = useRef('')
  const baseDocRef = useRef<EditorDoc | null>(initialDocState.doc)
  const hydratedDocRef = useRef<unknown>(initialDocState.hydratedAtMount ? initialDocState.rawDoc : null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const maxCommitTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const idleCommitRef = useRef<number | null>(null)
  const pendingMicrotaskSeqRef = useRef(0)
  const pendingMicrotaskActiveRef = useRef(false)
  const hasPendingLocalCommit = () =>
    timer.current !== null ||
    maxCommitTimer.current !== null ||
    idleCommitRef.current !== null ||
    pendingMicrotaskActiveRef.current
  const cancelScheduledCommit = () => {
    let hadPending = false
    if (timer.current) {
      clearTimeout(timer.current)
      timer.current = null
      hadPending = true
    }
    if (maxCommitTimer.current) {
      clearTimeout(maxCommitTimer.current)
      maxCommitTimer.current = null
      hadPending = true
    }
    if (idleCommitRef.current != null) {
      if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleCommitRef.current)
      }
      idleCommitRef.current = null
      hadPending = true
    }
    if (pendingMicrotaskActiveRef.current) {
      pendingMicrotaskSeqRef.current += 1
      pendingMicrotaskActiveRef.current = false
      hadPending = true
    }
    return hadPending
  }
  const locusTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => { if (locusTimer.current) window.clearTimeout(locusTimer.current) }, [])
  const remoteTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const typedAt = useRef(0)
  const recordIdRef = useRef(record.id)
  const valueRef = useRef(value)
  const docRef = useRef(doc)
  const onChangeRef = useRef(onChange)
  const hydratedId = useRef<string | null>(initialDocState.hydratedAtMount ? record.id : null)
  const lastHydratedRecordId = useRef<string | null>(initialDocState.hydratedAtMount ? record.id : null)
  const sourceFind = useRef<SourceEditorHandle>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<Editor | null>(null)
  const pathRef = useRef(path)
  const writableRef = useRef(writable)
  const titleRef = useRef(recordTitle(record))
  const find = usePageFind(record.id)
  const comments = useRecordComments(path || '')
  const commentThreadsRef = useRef(comments.threads)
  const updateAnchorRef = useRef(comments.updateThreadAnchor)
  useLayoutEffect(() => {
    recordIdRef.current = record.id
    valueRef.current = value
    docRef.current = doc
    onChangeRef.current = onChange
    pathRef.current = path
    writableRef.current = writable
    titleRef.current = recordTitle(record)
    commentThreadsRef.current = comments.threads
    updateAnchorRef.current = comments.updateThreadAnchor
  })

  const applyWindowSlide = (
    current: Editor,
    targetIndex: number,
    opts?: { force?: boolean; focusEdge?: 'start' | 'end' },
  ) => {
    const win = docWindowRef.current
    if (!win?.active || current.isDestroyed) return false
    const editedSlice = serializeEditorDoc(current)
    const { next, changed } = slideLargeDocWindow(win, editedSlice, targetIndex, { force: opts?.force })
    if (!changed) {
      docWindowRef.current = next
      if (next.totalBlocks !== win.totalBlocks) {
        setWindowMetrics(windowMetricsOf(next))
      }
      return false
    }
    const baselineDoc = windowEntryDocRef.current ?? win.fullDoc
    if (!areEditorDocsEqual(baselineDoc, next.fullDoc)) {
      const focusBlockIndex = findFirstChangedBlockIndex(
        baselineDoc,
        next.fullDoc,
        win.start,
        Math.max(win.end, win.start + editedSlice.content.length),
      )
      largeDocHistoryRef.current = pushLargeDocHistory(
        largeDocHistoryRef.current,
        baselineDoc,
        next.fullDoc,
        focusBlockIndex,
      )
    }
    docWindowRef.current = next
    windowEntryDocRef.current = next.fullDoc
    runWithSlideGuard(slidingWindowRef, () => {
      replaceEditorWindowDoc(current, sliceWindowDoc(next), { focusEdge: opts?.focusEdge })
    })
    setWindowMetrics(windowMetricsOf(next))
    return true
  }

  const commitEditorChange = (current: Editor, syncCommentAnchors = false, changeCb?: typeof onChangeRef.current) => {
    const resolvedChangeCb = changeCb === undefined ? onChangeRef.current : changeCb
    if (current.isDestroyed || writableRef.current === false) return
    const commitStart = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const activeWin = docWindowRef.current
    let nextDoc: EditorDoc
    if (activeWin?.active) {
      const mergedWin = mergeWindowSliceIntoFullDoc(activeWin, serializeEditorDoc(current))
      docWindowRef.current = mergedWin
      if (mergedWin.totalBlocks !== activeWin.totalBlocks) {
        setWindowMetrics(windowMetricsOf(mergedWin))
      }
      nextDoc = mergedWin.fullDoc
    } else {
      nextDoc = serializeEditorDoc(current)
    }
    const nextSig = editorDocSignatureIncremental(nextDoc)
    if (!savedDocSig.current && baseDocRef.current) {
      savedDocSig.current = editorDocSignatureIncremental(baseDocRef.current)
    }
    if (nextSig === savedDocSig.current) return
    savedDocSig.current = nextSig
    resolvedChangeCb?.(makeEditorContentPayload('', nextDoc, { baseDoc: baseDocRef.current }))
    const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - commitStart
    if (elapsed >= 50) {
      recordPerfSample('editor.save', elapsed)
    }
    if (syncCommentAnchors) {
      const drifted = collectDriftedCommentAnchors(
        current,
        commentThreadsRef.current.map((t) => ({ id: t.root.id, status: t.root.status, anchor: t.root.anchor })),
      )
      for (const item of drifted) {
        void updateAnchorRef.current(item.id, item.anchor)
      }
    }
  }

  const EDITOR_COMMIT_DEBOUNCE_MS = 400
  const EDITOR_COMMIT_MAX_WAIT_MS = 2_000

  const scheduleEditorCommit = (current: Editor) => {
    typedAt.current = Date.now()
    if (timer.current) {
      clearTimeout(timer.current)
      timer.current = null
    }
    if (idleCommitRef.current != null) {
      if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleCommitRef.current)
      }
      idleCommitRef.current = null
    }
    if (pendingMicrotaskActiveRef.current) {
      pendingMicrotaskSeqRef.current += 1
      pendingMicrotaskActiveRef.current = false
    }
    const flushNow = () => {
      if (timer.current) {
        clearTimeout(timer.current)
        timer.current = null
      }
      if (maxCommitTimer.current) {
        clearTimeout(maxCommitTimer.current)
        maxCommitTimer.current = null
      }
      const runCommit = () => {
        idleCommitRef.current = null
        if (current.isDestroyed || writableRef.current === false) return
        commitEditorChange(current, true)
      }
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        idleCommitRef.current = window.requestIdleCallback(runCommit, { timeout: 250 })
      } else {
        const seq = ++pendingMicrotaskSeqRef.current
        pendingMicrotaskActiveRef.current = true
        queueMicrotask(() => {
          if (pendingMicrotaskSeqRef.current !== seq) return
          pendingMicrotaskActiveRef.current = false
          runCommit()
        })
      }
    }
    timer.current = setTimeout(flushNow, EDITOR_COMMIT_DEBOUNCE_MS)
    // Guarantee bounded commit latency even under sustained continuous typing (prevents save starvation)
    if (maxCommitTimer.current === null) {
      maxCommitTimer.current = setTimeout(flushNow, EDITOR_COMMIT_MAX_WAIT_MS)
    }
  }

  const applyCrossWindowHistoryStep = (current: Editor, direction: 'undo' | 'redo') => {
    const activeWin = docWindowRef.current
    if (!activeWin?.active || current.isDestroyed || writableRef.current === false) return false
    const syncedWin = mergeWindowSliceIntoFullDoc(activeWin, serializeEditorDoc(current))
    const stepped =
      direction === 'undo'
        ? popLargeDocUndo(largeDocHistoryRef.current, syncedWin.fullDoc)
        : popLargeDocRedo(largeDocHistoryRef.current, syncedWin.fullDoc)
    if (!stepped) return false
    largeDocHistoryRef.current = stepped.history
    const restoredWin = createLargeDocWindow(stepped.entry.fullDoc, stepped.entry.focusBlockIndex, {
      threshold: 0,
    })
    docWindowRef.current = restoredWin
    windowEntryDocRef.current = restoredWin.fullDoc
    const focusLocalBlockIndex = Math.max(
      0,
      Math.min(restoredWin.end - restoredWin.start - 1, stepped.entry.focusBlockIndex - restoredWin.start),
    )
    runWithSlideGuard(slidingWindowRef, () => {
      replaceEditorWindowDoc(current, sliceWindowDoc(restoredWin), { focusLocalBlockIndex })
    })
    setWindowMetrics(windowMetricsOf(restoredWin))
    setDocEmpty(isEditorDocEmpty(current))
    scheduleEditorCommit(current)
    return true
  }

  const extensions = useMemo(() => recordEditorExtensions(), [])

  const editor = useEditor(
    {
      immediatelyRender: false,
      shouldRerenderOnTransaction: false,
      editable: writable !== false && status !== 'loading' && status !== 'failed',
      extensions,
      content: initialDocState.mountDoc ?? '',
      editorProps: {
        attributes: {
          class: 'tiptap',
          role: 'textbox',
          'aria-label': tEditor('editor.bodyAria'),
          'data-testid': 'page-editor',
        },
        handleKeyDown: (view, event) => {
          if (matchesHotkey(event, 'Mod+f')) {
            event.preventDefault()
            const { from, to } = view.state.selection
            const activeRecordId = recordIdRef.current
            patchPageFind(activeRecordId, {
              open: true,
              query: from !== to ? view.state.doc.textBetween(from, to) : getPageFind(activeRecordId).query,
            })
            return true
          }
          if (docWindowRef.current?.active && view.editable && writableRef.current !== false) {
            const isRedo =
              matchesHotkey(event, 'Mod+Shift+z', { ignoreRepeat: false }) ||
              matchesHotkey(event, 'Mod+y', { ignoreRepeat: false })
            const isUndo = !isRedo && matchesHotkey(event, 'Mod+z', { ignoreRepeat: false })
            if (isUndo || isRedo) {
              const localDepth = isUndo ? undoDepth(view.state) : redoDepth(view.state)
              if (localDepth > 0) return false
              const current = editorRef.current
              if (current && !current.isDestroyed && applyCrossWindowHistoryStep(current, isUndo ? 'undo' : 'redo')) {
                event.preventDefault()
                return true
              }
            }
          }
          return handleContentTitleNav(view, event)
        },
        handleDOMEvents: {
          dragenter(view, event) {
            if (!view.dragging?.slice) return false
            event.preventDefault()
            if (event.dataTransfer) {
              event.dataTransfer.dropEffect = view.dragging.move && !event.altKey ? 'move' : 'copy'
            }
            return false
          },
          dragover(view, event) {
            if (!view.dragging?.slice) return false
            event.preventDefault()
            if (event.dataTransfer) {
              event.dataTransfer.dropEffect = view.dragging.move && !event.altKey ? 'move' : 'copy'
            }
            return false
          },
        },
      },
      onSelectionUpdate: ({ editor: current }) => {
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
      },
      onCreate: ({ editor: current }) => {
        setDocEmpty(isEditorDocEmpty(current))
        setEditorFocused(current.isFocused)
      },
      onFocus: () => {
        setEditorFocused(true)
      },
      onTransaction: ({ editor: current, transaction }) => {
        if (!transaction.docChanged) return
        setDocEmpty(isEditorDocEmpty(current))
        if (
          !slidingWindowRef.current &&
          docWindowRef.current?.active &&
          !isHistoryTransaction(transaction) &&
          largeDocHistoryRef.current.redoStack.length > 0
        ) {
          largeDocHistoryRef.current = clearLargeDocRedo(largeDocHistoryRef.current)
        }
      },
      onUpdate: ({ editor: current }) => {
        if (slidingWindowRef.current) return
        if (hydratedId.current !== recordIdRef.current) return
        if (writableRef.current === false) return
        scheduleEditorCommit(current)
      },
      onBlur: ({ editor: current }) => {
        setEditorFocused(false)
        if (hydratedId.current !== recordIdRef.current) return
        if (writableRef.current === false) return
        cancelScheduledCommit()
        const seq = ++pendingMicrotaskSeqRef.current
        pendingMicrotaskActiveRef.current = true
        queueMicrotask(() => {
          if (pendingMicrotaskSeqRef.current !== seq) return
          pendingMicrotaskActiveRef.current = false
          if (current.isDestroyed || writableRef.current === false) return
          commitEditorChange(current, false)
        })
      },
    },
    [],
  )
  useLayoutEffect(() => {
    editorRef.current = editor ?? null
  }, [editor])

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    setLivePageEditor(editor)
    return () => {
      if (getLivePageEditor() === editor) setLivePageEditor(null)
    }
  }, [editor])

  useEffect(() => {
    return onAppEvent(PAGE_FIND_OPEN_EVENT, (detail) => {
      const id = (detail as { recordId?: string } | undefined)?.recordId
      if (id && id !== record.id) return
      patchPageFind(record.id, { open: true })
    })
  }, [editor, record.id])

  useEffect(() => {
    if (hydratedId.current !== null && hydratedId.current !== record.id) {
      hydratedId.current = null
    }
    if (remoteTimer.current) {
      clearTimeout(remoteTimer.current)
      remoteTimer.current = null
    }
  }, [record.id])

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const md = asMarkdown(value)
    // 首帧 useEditor 已直接用 initialDocState.doc 挂载完毕：同引用 doc 直接跳过重复 setContent / 序列化 / 哈希
    if (hydratedId.current === record.id && doc && doc === hydratedDocRef.current && md === saved.current) {
      if (contentJumpForRecord(record.id)) {
        const jumpText = md || serializeDocCleanMarkdown(serializeEditorDoc(editor))
        jumpToPending(editor, stripBlockIdStamps(jumpText).text, record.id, true)
      }
      return
    }
    const hydrateWithWindow = (nextMd: string, nextDoc?: EditorDoc | null, resetCenter = false) => {
      if (nextDoc && isLargeDoc(nextDoc)) {
        const prevWin = docWindowRef.current
        const center =
          !resetCenter && prevWin?.active && hydratedId.current === record.id
            ? Math.min(nextDoc.content.length - 1, Math.floor((prevWin.start + prevWin.end) / 2))
            : 0
        const nextWin = createLargeDocWindow(nextDoc, center)
        docWindowRef.current = nextWin
        windowEntryDocRef.current = nextWin.fullDoc
        setWindowMetrics(windowMetricsOf(nextWin))
        runWithSlideGuard(slidingWindowRef, () => {
          replaceEditorWindowDoc(editor, sliceWindowDoc(nextWin))
        })
        return
      }
      if (docWindowRef.current?.active) {
        docWindowRef.current = null
        windowEntryDocRef.current = null
        setWindowMetrics(INACTIVE_WINDOW_METRICS)
      }
      hydrateEditorContent(editor, nextMd, nextDoc)
    }
    const incomingDoc = doc && isEditorDoc(doc) ? normalizeEditorDoc(doc).doc : null
    if (hydratedId.current !== record.id) {
      if (status === 'loading' || status === 'failed') return
      const switchingRecord = lastHydratedRecordId.current !== null && lastHydratedRecordId.current !== record.id
      hydratedId.current = record.id
      lastHydratedRecordId.current = record.id
      hydratedDocRef.current = doc ?? null
      if (switchingRecord) {
        largeDocHistoryRef.current = createLargeDocHistory()
      }
      hydrateWithWindow(md, incomingDoc, switchingRecord)
      if (switchingRecord && !editor.isDestroyed) {
        // 复用 TipTap 实例切换文档时重置 ProseMirror State，确保撤销栈（Cmd+Z）按文档严格隔离，耗时 <1ms
        editor.view.updateState(
          EditorState.create({
            doc: editor.state.doc,
            plugins: editor.state.plugins,
          }),
        )
      }
      if (incomingDoc) {
        // 结构化 AST 直出打开时延迟 doc 签名计算，避免首开同步全量序列化大文档
        saved.current = md
        savedDocSig.current = ''
        baseDocRef.current = incomingDoc
        if (contentJumpForRecord(record.id)) {
          const jumpText = md || serializeDocCleanMarkdown(incomingDoc)
          jumpToPending(editor, stripBlockIdStamps(jumpText).text, record.id, true)
        }
      } else {
        const currentDoc = serializeEditorDoc(editor)
        saved.current = md
        savedDocSig.current = editorDocSignatureIncremental(currentDoc)
        baseDocRef.current = currentDoc
        if (contentJumpForRecord(record.id)) {
          jumpToPending(editor, stripBlockIdStamps(md).text, record.id, true)
        }
      }
      return
    }
    const incomingSig = incomingDoc ? editorDocSignatureIncremental(incomingDoc) : ''
    if (incomingDoc && !savedDocSig.current && baseDocRef.current) {
      savedDocSig.current = editorDocSignatureIncremental(baseDocRef.current)
    }
    const matches = incomingDoc ? incomingSig === savedDocSig.current : md === saved.current
    if (matches) {
      if (incomingDoc) {
        saved.current = md
        baseDocRef.current = incomingDoc
        hydratedDocRef.current = doc ?? null
      }
      if (contentJumpForRecord(record.id)) {
        const jumpText = md || (incomingDoc ? serializeDocCleanMarkdown(incomingDoc) : serializeDocCleanMarkdown(serializeEditorDoc(editor)))
        jumpToPending(editor, stripBlockIdStamps(jumpText).text, record.id)
      }
      return
    }
    const paint = (nextMd: string, nextDoc?: EditorDoc | null, rawDoc?: unknown) => {
      hydrateWithWindow(nextMd, nextDoc)
      hydratedDocRef.current = rawDoc ?? null
      if (nextDoc) {
        saved.current = nextMd
        savedDocSig.current = editorDocSignatureIncremental(nextDoc)
        baseDocRef.current = nextDoc
      } else {
        const currentDoc = serializeEditorDoc(editor)
        saved.current = nextMd
        savedDocSig.current = editorDocSignatureIncremental(currentDoc)
        baseDocRef.current = currentDoc
      }
      if (contentJumpForRecord(record.id)) {
        const jumpText = saved.current || (nextDoc ? serializeDocCleanMarkdown(nextDoc) : serializeDocCleanMarkdown(serializeEditorDoc(editor)))
        jumpToPending(editor, stripBlockIdStamps(jumpText).text, record.id, true)
      }
    }
    const canPaint = () =>
      shouldApplyRemoteMarkdown({
        focused: editor.isFocused,
        live: editorHostIsLive(editor),
        hasJump: Boolean(contentJumpForRecord(record.id)),
        recentlyLocal: recentlyLocalEdit(typedAt.current),
        pendingLocalCommit: hasPendingLocalCommit(),
      })
    if (!canPaint()) {
      if (remoteTimer.current) clearTimeout(remoteTimer.current)
      const wait = () => {
        if (editor.isDestroyed) return
        const nextMd = asMarkdown(valueRef.current)
        const nextRawDoc = docRef.current
        const nextDoc = nextRawDoc && isEditorDoc(nextRawDoc) ? normalizeEditorDoc(nextRawDoc).doc : null
        const nextSig = nextDoc ? editorDocSignatureIncremental(nextDoc) : ''
        if (nextDoc && !savedDocSig.current && baseDocRef.current) {
          savedDocSig.current = editorDocSignatureIncremental(baseDocRef.current)
        }
        if (nextDoc ? nextSig === savedDocSig.current : nextMd === saved.current) {
          if (nextDoc) {
            saved.current = nextMd
            baseDocRef.current = nextDoc
            hydratedDocRef.current = nextRawDoc ?? null
          }
          return
        }
        if (!canPaint()) {
          remoteTimer.current = setTimeout(wait, LOCAL_EDIT_MS)
          return
        }
        paint(nextMd, nextDoc, nextRawDoc)
      }
      remoteTimer.current = setTimeout(wait, LOCAL_EDIT_MS)
      return
    }
    paint(md, incomingDoc, doc)
  }, [editor, record.id, value, doc, status])

  useEffect(() => () => {
    if (remoteTimer.current) clearTimeout(remoteTimer.current)
  }, [])

  // 大文档窗口滚动驱动：当视口接近当前 ProseMirror 窗口边界时无感滑窗，确保任何时刻只挂载 ~160 个块
  useEffect(() => {
    if (!windowMetrics.active || source || present === 'table' || !editor || editor.isDestroyed) return
    const docEl = docContainerRef.current
    if (!docEl || typeof window === 'undefined') return
    const scrollParent = findEditorScrollParent(docEl)
    let rafId = 0
    const syncScrollWindow = () => {
      rafId = 0
      const win = docWindowRef.current
      if (!win?.active || editor.isDestroyed) return
      const docRect = docEl.getBoundingClientRect()
      const viewportMidY =
        scrollParent === window
          ? window.innerHeight * 0.5
          : (scrollParent as HTMLElement).getBoundingClientRect().top + (scrollParent as HTMLElement).clientHeight * 0.5
      const relY = viewportMidY - docRect.top
      const targetIdx = estimateBlockIndexAtOffset(win, relY)
      if (!needsWindowSlide(win, targetIdx)) return
      const prevBefore = win.beforeHeight
      if (applyWindowSlide(editor, targetIdx)) {
        const nextBefore = docWindowRef.current?.beforeHeight ?? prevBefore
        const delta = nextBefore - prevBefore
        if (delta !== 0 && scrollParent !== window) {
          // 保持视觉位置不跳动（高度估算表已按块估算，微差自动抵消）
          const el = scrollParent as HTMLElement
          if (Math.abs(delta) > 0 && el.scrollTop + delta >= 0) {
            /* spacers already preserve total document flow height */
          }
        }
      }
    }
    const onScroll = () => {
      if (rafId) return
      rafId = requestAnimationFrame(syncScrollWindow)
    }
    scrollParent.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scrollParent.removeEventListener('scroll', onScroll)
      if (rafId) cancelAnimationFrame(rafId)
    }
  }, [windowMetrics.active, source, present, editor])

  useEffect(() => {
    if (!editor || editor.isDestroyed || source) return
    const el = editor.view.dom
    bindEditorTextHost(el, {
      path: path || undefined,
      title: recordTitle(record) || undefined,
      locusFromSelection: () => markdownLocusFromSelection(editor),
      locusFromElement: (node) => markdownLocusFromElement(editor, node),
    })
    return () => bindEditorTextHost(el, null)
  }, [editor, source, path, record])

  const [sourceMarkdown, setSourceMarkdown] = useState('')
  const [sourceCopied, setSourceCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    },
    [],
  )

  useEffect(() => {
    if (!source) {
      setSourceMarkdown('')
      setSourceCopied(false)
      return
    }
    if (editor && !editor.isDestroyed) {
      if (cancelScheduledCommit()) {
        commitEditorChange(editor, false)
      }
      let liveDoc: EditorDoc
      if (docWindowRef.current?.active) {
        const merged = mergeWindowSliceIntoFullDoc(docWindowRef.current, serializeEditorDoc(editor))
        docWindowRef.current = merged
        liveDoc = merged.fullDoc
      } else {
        liveDoc = serializeEditorDoc(editor)
      }
      setSourceMarkdown(serializeDocCleanMarkdown(liveDoc))
      return
    }
    if (doc && isEditorDoc(doc)) {
      setSourceMarkdown(serializeDocCleanMarkdown(normalizeEditorDoc(doc).doc))
      return
    }
    setSourceMarkdown(stripBlockIdStamps(asMarkdown(value)).text)
  }, [source, editor, doc, value])

  const onCopySourceMarkdown = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return
    void navigator.clipboard.writeText(sourceMarkdown).then(
      () => {
        setSourceCopied(true)
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null
          setSourceCopied(false)
        }, 1800)
      },
      () => undefined,
    )
  }

  useLayoutEffect(() => {
    restorePageScroll()
    const id = requestAnimationFrame(() => {
      restorePageScroll()
      requestAnimationFrame(restorePageScroll)
    })
    return () => cancelAnimationFrame(id)
  }, [source, present])

  const [inlineEditTarget, setInlineEditTarget] = useState<InlineEditTarget | null>(null)
  const [inlineEditDiffActive, setInlineEditDiffActive] = useState(false)

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const nextEditable = writable !== false && status !== 'loading' && status !== 'failed' && !inlineEditDiffActive
    if (editor.isEditable !== nextEditable) {
      editor.setEditable(nextEditable)
    }
  }, [editor, writable, status, inlineEditDiffActive])

  useEffect(() => {
    const flushOnChange = onChange
    return () => {
      if (cancelScheduledCommit()) {
        const current = editorRef.current
        if (current && !current.isDestroyed && writableRef.current !== false) {
          commitEditorChange(current, false, flushOnChange)
        }
      }
    }
  }, [record.id])

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    return onAppEvent(FOCUS_RECORD_CONTENT, (rawDetail) => {
      if (editor.isDestroyed || !editorHostIsLive(editor)) return
      if (status === 'loading' || status === 'failed') return
      const detail = rawDetail as FocusRecordContentDetail | undefined
      if (detail?.recordId && detail.recordId !== record.id) return
      enterContentFromTitle(editor, detail)
    })
  }, [editor, record.id, status])

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    return onAppEvent(CONTENT_JUMP_EVENT, () => {
      if (editor.isDestroyed) return
      jumpToPending(editor, asMarkdown(value), record.id, true)
    })
  }, [editor, record.id, value])

  const runFind = (query: string, index: number) => {
    if (!source && editor && !editor.isDestroyed && docWindowRef.current?.active && query.trim()) {
      const mergedWin = mergeWindowSliceIntoFullDoc(docWindowRef.current, serializeEditorDoc(editor))
      docWindowRef.current = mergedWin
      const blockMatches = findBlocksMatchingQuery(mergedWin.fullDoc, query)
      const total = blockMatches.reduce((sum, item) => sum + item.count, 0)
      if (total > 0) {
        const wrapped = ((index % total) + total) % total
        let acc = 0
        let targetBlockIdx = blockMatches[0]!.blockIndex
        let localOffsetInBlock = 0
        for (const item of blockMatches) {
          if (wrapped < acc + item.count) {
            targetBlockIdx = item.blockIndex
            localOffsetInBlock = wrapped - acc
            break
          }
          acc += item.count
        }
        applyWindowSlide(editor, targetBlockIdx)
        const activeWin = docWindowRef.current
        const localBefore = blockMatches
          .filter((item) => item.blockIndex >= activeWin.start && item.blockIndex < targetBlockIdx)
          .reduce((sum, item) => sum + item.count, 0)
        applyEditorFind(editor, query, localBefore + localOffsetInBlock)
        const cur = getPageFind(record.id)
        if (cur.index !== wrapped || cur.total !== total) patchPageFind(record.id, { total, index: wrapped })
        return
      }
      applyEditorFind(editor, query, 0)
      const cur = getPageFind(record.id)
      if (cur.index !== 0 || cur.total !== 0) patchPageFind(record.id, { total: 0, index: 0 })
      return
    }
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

  useEffect(() => {
    setInlineEditTarget(null)
    setInlineEditDiffActive(false)
    if (editor && !editor.isDestroyed) setInlineEditDiffPreview(editor, null)
  }, [record.id, editor])

  const {
    commentsUi,
    commentsOpen,
    detachedCommentIds,
    orderedCommentThreads,
    commentAnchorTops,
    draftCommentTop,
    inlineComment,
    setInlineComment,
    startCommentFromSelection,
    selectCommentThread,
    askAiForComment,
    onDocCommentClick,
  } = useRecordEditorComments({
    editor,
    hostRef,
    record,
    path,
    source,
    value,
    doc,
    comments,
    inlineEditTarget,
    inlineEditDiffActive,
    setInlineEditTarget,
  })

  const startInlineEditFromSelection = () => {
    if (source || writable === false || !editor || editor.isDestroyed) return
    const { from, to } = editor.state.selection
    const doc = editor.state.doc
    const selection = to > from ? doc.textBetween(from, to, '\n') : ''
    const before = doc.textBetween(Math.max(0, from - 400), from, '\n')
    const after = doc.textBetween(to, Math.min(doc.content.size, to + 400), '\n')
    const { top, left, rect } = resolveSelectionPopoverCoords(editor, from, to)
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
    setInlineEditDiffPreview(editor, null)
    if (writable !== false && status !== 'loading' && status !== 'failed') {
      editor.setEditable(true)
    }
    if (liveRange?.invalidated) return
    const range = liveRange ? { from: liveRange.from, to: liveRange.to } : { from: target.from, to: target.to }
    applyMarkdownInlineEdit(editor, range, text)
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
    if (matchesHotkey(native, 'Mod+k') && !source && writable !== false && editor && !editor.isDestroyed) {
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
    if (matchesHotkey(native, 'Mod+Shift+h') && !source && editor && !editor.isDestroyed) {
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
    const activeWinForNav = !source && editor && !editor.isDestroyed ? docWindowRef.current : null
    if (activeWinForNav?.active && editor) {
      const sel = editor.state.selection
      if (event.key === 'ArrowUp' && activeWinForNav.start > 0 && atDocStart) {
        event.preventDefault()
        event.stopPropagation()
        applyWindowSlide(editor, Math.max(0, activeWinForNav.start - 1), { force: true, focusEdge: 'start' })
        return
      }
      const atWinEnd = sel.empty && sel.from >= Selection.atEnd(editor.state.doc).from
      if (event.key === 'ArrowDown' && activeWinForNav.end < activeWinForNav.totalBlocks && atWinEnd) {
        event.preventDefault()
        event.stopPropagation()
        applyWindowSlide(editor, Math.min(activeWinForNav.totalBlocks - 1, activeWinForNav.end), {
          force: true,
          focusEdge: 'end',
        })
        return
      }
    }
    if (atDocStart && shouldLeaveContentForTitle(event.key, event, 0, true, 0, nested)) {
      event.preventDefault()
      event.stopPropagation()
      if (!focusRecordTitleNear(event.currentTarget)) {
        emitAppEvent(FOCUS_RECORD_TITLE)
      }
    }
  }

  const hasExternalFiles = (dt: DataTransfer | null | undefined) => {
    if (!dt) return false
    return Array.from(dt.types ?? []).includes('Files')
  }

  const onEditorFileDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (source || present === 'table' || writable === false || status !== 'ready') return
    if (!hasExternalFiles(event.dataTransfer)) return
    fileDragDepthRef.current += 1
    setFileDragOver(true)
  }

  const onEditorFileDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (source || present === 'table' || writable === false || status !== 'ready') return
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
    if (source || present === 'table' || writable === false || status !== 'ready') return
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
    if (present === 'table') return
    if (!source && writable !== false && editor && !editor.isDestroyed) {
      editor.commands.focus('end')
      return
    }
    event.currentTarget.focus({ preventScroll: true })
  }

  if (status === 'loading') return <RecordEditorLoading />
  if (status === 'failed') return <RecordEditorFailed onRetry={onRetry} />
  if (!editor) return <div className="page-editor" data-testid="page-editor-pending" />

  const showEmptyImportBar =
    docEmpty && !editorFocused && !inlineEditTarget && !source && present === 'doc' && writable !== false && status === 'ready'

  return (
    <div
      ref={hostRef}
      className={`page-editor${source ? ' is-source' : ''}${present === 'outline' ? ' is-outline' : ''}${present === 'table' ? ' is-table' : ''}${commentsOpen ? ' has-comments' : ''}${fileDragOver ? ' is-file-drag' : ''}`}
      data-page-record={record.id}
      data-page-path={path || ''}
      tabIndex={-1}
      onMouseDown={onEditorBlankMouseDown}
      onKeyDownCapture={onEditorHotkey}
      onDragEnter={onEditorFileDragEnter}
      onDragOver={onEditorFileDragOver}
      onDragLeave={onEditorFileDragLeave}
      onDrop={onEditorFileDrop}
    >
      <div className="page-editor-main">
        {conflict ? (
          <div
            className="page-editor-conflict"
            data-testid="page-editor-conflict"
            role="alert"
            style={{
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
            }}
          >
            <span>
              {t('editor.conflictNotice', {
                count: conflict.conflicts.length || 1,
                expected: conflict.expectedVersion,
                actual: conflict.actualVersion,
              })}
            </span>
            <div style={{ display: 'flex', gap: '6px' }}>
              {conflict.mergedPreview ? (
                <button
                  type="button"
                  className="page-editor-retry"
                  data-testid="page-editor-conflict-merge"
                  onClick={() => onResolveConflict?.('apply-merged')}
                >
                  {t('editor.conflictApplyMerged')}
                </button>
              ) : null}
              <button
                type="button"
                className="page-editor-retry"
                data-testid="page-editor-conflict-keep-local"
                onClick={() => onResolveConflict?.('keep-local')}
              >
                {t('editor.conflictKeepLocal')}
              </button>
              <button
                type="button"
                className="page-editor-retry"
                data-testid="page-editor-conflict-take-remote"
                onClick={() => onResolveConflict?.('take-remote')}
              >
                {t('editor.conflictTakeRemote')}
              </button>
            </div>
          </div>
        ) : null}
        <div hidden={!source}>
          {source ? (
            <>
              <div className="page-source-bar" data-testid="page-source-readonly-bar">
                <span className="page-source-bar-label">{t('source.readOnlyPreview')}</span>
                <button
                  type="button"
                  className={`page-source-copy${sourceCopied ? ' is-copied' : ''}`}
                  data-testid="page-source-copy"
                  onClick={onCopySourceMarkdown}
                >
                  {sourceCopied ? t('source.copied') : t('source.copyMarkdown')}
                </button>
              </div>
              <RenderBoundary label="editor/source">
                <Suspense fallback={null}>
                  <SourceEditor
                    ref={sourceFind}
                    value={sourceMarkdown}
                    writable={false}
                  />
                </Suspense>
              </RenderBoundary>
            </>
          ) : null}
        </div>
        <div hidden={source}>
          {present === 'table' ? (
            <RenderBoundary label="editor/blocks-table">
              <Suspense fallback={null}>
                <PageBlocksTable editor={editor} recordId={record.id} path={path} writable={writable !== false && status === 'ready'} />
              </Suspense>
            </RenderBoundary>
          ) : null}
          <div
            ref={docContainerRef}
            className="page-editor-doc"
            data-doc-windowed={windowMetrics.active ? '1' : '0'}
            data-doc-total-blocks={windowMetrics.active ? String(windowMetrics.totalBlocks) : undefined}
            data-empty-import={showEmptyImportBar ? '1' : undefined}
            hidden={present === 'table'}
            onClick={onDocCommentClick}
          >
            {windowMetrics.active && windowMetrics.beforeHeight > 0 ? (
              <div
                className="editor-doc-window-spacer"
                data-doc-window="before"
                style={{ height: windowMetrics.beforeHeight }}
                aria-hidden
              />
            ) : null}
            <RenderBoundary label="editor/content">
              <EditorContent editor={editor} />
            </RenderBoundary>
            {showEmptyImportBar ? (
              <Suspense fallback={null}>
                <EmptyPageImportBar editor={editor} resourcePath={path || undefined} onAskAi={startInlineEditFromSelection} />
              </Suspense>
            ) : null}
            {windowMetrics.active && windowMetrics.afterHeight > 0 ? (
              <div
                className="editor-doc-window-spacer"
                data-doc-window="after"
                style={{ height: windowMetrics.afterHeight }}
                aria-hidden
              />
            ) : null}
          </div>
          {present !== 'table' && writable !== false ? <PageBlockHandle editor={editor} /> : null}
          {present !== 'table' && writable !== false ? (
            <Bubble
              editor={editor}
              onSendChat={sendToChat}
              onAddComment={path ? startCommentFromSelection : undefined}
              onInlineEdit={startInlineEditFromSelection}
              hidden={Boolean(inlineEditTarget || inlineComment)}
            />
          ) : null}
          {inlineComment && present !== 'table' && path ? (
            <Suspense fallback={null}>
              <CommentInlinePopover
                target={inlineComment}
                threads={orderedCommentThreads}
                totalOpenCount={commentsUi.openCount}
                detachedIds={detachedCommentIds}
                anchorRef={hostRef}
                onClose={() => {
                  setInlineComment(null)
                  if (!commentsUi.open) patchEditorCommentsUi(record.id, { activeId: '' })
                }}
                onOpenAll={(activeId) => {
                  setInlineComment(null)
                  patchEditorCommentsUi(record.id, {
                    open: true,
                    ...(commentsUi.filter === 'resolved' ? { filter: 'open' } : {}),
                    ...(activeId ? { activeId } : {}),
                  })
                }}
                onCreateThread={async (body, anchor) => {
                  await comments.createThread(body, anchor)
                }}
                onReplyThread={async (threadId, body) => {
                  await comments.replyThread(threadId, body)
                }}
                onSetStatus={async (threadId, nextStatus) => {
                  await comments.setThreadStatus(threadId, nextStatus)
                }}
                onDelete={async (id) => {
                  await comments.deleteComment(id)
                  if (commentsUi.activeId === id) patchEditorCommentsUi(record.id, { activeId: '' })
                }}
                onAskAi={askAiForComment}
              />
            </Suspense>
          ) : null}
          {inlineEditTarget && present !== 'table' && writable !== false ? (
            <RenderBoundary label="editor/inline-edit">
              <Suspense fallback={null}>
                <InlineEditPopover
                  target={inlineEditTarget}
                  title={recordTitle(record)}
                  anchorRef={hostRef}
                  onPreviewChange={handleInlineEditPreviewChange}
                  onApply={applyInlineEdit}
                  onClose={() => {
                    setInlineEditDiffActive(false)
                    setInlineEditTarget(null)
                    if (editor && !editor.isDestroyed) {
                      setInlineEditDiffPreview(editor, null)
                      editor.commands.focus()
                    }
                  }}
                />
              </Suspense>
            </RenderBoundary>
          ) : null}
          {present !== 'table' && writable !== false ? <TableBar editor={editor} /> : null}
        </div>
      </div>
      {commentsOpen ? (
        <RenderBoundary label="editor/comments">
          <Suspense fallback={null}>
            <CommentPanel
              threads={orderedCommentThreads}
              filter={commentsUi.filter}
              activeId={commentsUi.activeId}
              detachedIds={detachedCommentIds}
              anchorTops={commentAnchorTops}
              draftAnchor={commentsUi.draftAnchor}
              draftTop={draftCommentTop}
              onCancelDraft={() => patchEditorCommentsUi(record.id, { draftAnchor: null })}
              onCreateThread={async (body, anchor) => {
                const created = await comments.createThread(body, anchor)
                if (created) patchEditorCommentsUi(record.id, { activeId: created.id })
              }}
              onReplyThread={async (threadId, body) => {
                await comments.replyThread(threadId, body)
              }}
              onSetStatus={async (threadId, nextStatus) => {
                await comments.setThreadStatus(threadId, nextStatus)
              }}
              onDelete={async (id) => {
                await comments.deleteComment(id)
                if (commentsUi.activeId === id) patchEditorCommentsUi(record.id, { activeId: '' })
              }}
              onSelectThread={selectCommentThread}
              onAskAi={askAiForComment}
            />
          </Suspense>
        </RenderBoundary>
      ) : null}
    </div>
  )
}
