import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { onAppEvent } from '@biu/web-client/app-events'
import { RenderBoundary } from '@biu/biu-ui/render-boundary'
import { EditorContent } from '@tiptap/react'
import type { Editor } from '@tiptap/core'
import type { FsContentProps, FsContentStatus } from '@biu/type-file-system/ui'
import {
  isEditorDoc,
  normalizeEditorDoc,
  serializeDocCleanMarkdown,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import { CONTENT_JUMP_EVENT } from '@biu/type-file-system'
import { bindEditorTextHost } from '@biu/core-pick/web'
import type { SourceEditorHandle } from '../source-editor.tsx'
import { PageBlockHandle } from '../page-block-handle.tsx'
import { editorHostIsLive } from '../editor-live.ts'
import {
  FOCUS_RECORD_CONTENT,
  enterContentFromTitle,
  type FocusRecordContentDetail,
} from '../title-content-nav.ts'
import { markdownLocusFromElement, markdownLocusFromSelection } from '../markdown-locus.ts'
import { EDITOR_RECORD_CONTEXT_META } from '../filter-plugin.ts'
import { stripBlockIdStamps } from '../block-id.ts'
import { getLivePageEditor, setLivePageEditor } from '../editor-live-instance.ts'
import { PAGE_FIND_OPEN_EVENT, patchEditorCommentsUi, patchPageFind } from '../editor-view-state.ts'
import type { useRecordComments } from '../comment-store.ts'
import {
  Bubble,
  RecordEditorFailed,
  RecordEditorLoading,
  TableBar,
  asMarkdown,
  collectionOf,
  recordTitle,
} from '../record-editor-chrome.tsx'
import { useRecordEditorComments } from '../use-record-editor-comments.ts'
import { jumpToPending, serializeEditorDoc } from './editor-helpers.ts'
import { InlineEditConflictBanner, RecordConflictBanner } from './editor-banners.tsx'
import { useInlineEdit } from './use-inline-edit.ts'
import { useEditorShellInteractions } from './use-editor-shell-interactions.ts'

const CommentInlinePopover = lazy(() =>
  import('../comment-panel.tsx').then((m) => ({ default: m.CommentInlinePopover })),
)
const CommentPanel = lazy(() =>
  import('../comment-panel.tsx').then((m) => ({ default: m.CommentPanel })),
)
const InlineEditPopover = lazy(() =>
  import('../inline-edit-popover.tsx').then((m) => ({ default: m.InlineEditPopover })),
)
const EmptyPageImportBar = lazy(() =>
  import('../empty-page-import-bar.tsx').then((m) => ({ default: m.EmptyPageImportBar })),
)

export interface SourcePaneRenderProps {
  source: boolean
  sourceMarkdown: string
  sourceCopied: boolean
  onCopySourceMarkdown: () => void
  sourceFind: RefObject<SourceEditorHandle | null>
}

export interface RecordEditorShellProps {
  editor: Editor | null
  record: FsContentProps['record']
  value: unknown
  doc?: EditorDoc | null
  conflict?: FsContentProps['conflict']
  onResolveConflict?: FsContentProps['onResolveConflict']
  effectiveWritable: boolean
  path?: string
  status?: FsContentStatus
  onRetry?: () => void
  present: string
  docEmpty: boolean
  editorFocused: boolean
  comments: ReturnType<typeof useRecordComments>
  docVersion?: number
  onBeforeSourceRead?: (editor: Editor) => void
  topBanner?: ReactNode
  renderSourcePane: (props: SourcePaneRenderProps) => ReactNode
}

export function RecordEditorShell({
  editor,
  record,
  value,
  doc,
  conflict,
  onResolveConflict,
  effectiveWritable,
  path,
  status = 'ready',
  onRetry,
  present,
  docEmpty,
  editorFocused,
  comments,
  docVersion = 0,
  onBeforeSourceRead,
  topBanner,
  renderSourcePane,
}: RecordEditorShellProps) {
  const source = present === 'source'
  const sourceFind = useRef<SourceEditorHandle>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const onBeforeSourceReadRef = useRef(onBeforeSourceRead)
  useLayoutEffect(() => {
    onBeforeSourceReadRef.current = onBeforeSourceRead
  })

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
    if (!editor || editor.isDestroyed) return
    editor.view.dispatch(
      editor.state.tr.setMeta(EDITOR_RECORD_CONTEXT_META, {
        collection: collectionOf(path),
        recordId: record.id,
      }),
    )
  }, [editor, path, record.id])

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
      onBeforeSourceReadRef.current?.(editor)
      setSourceMarkdown(serializeDocCleanMarkdown(serializeEditorDoc(editor)))
      return
    }
    if (doc && isEditorDoc(doc)) {
      setSourceMarkdown(serializeDocCleanMarkdown(normalizeEditorDoc(doc).doc))
      return
    }
    setSourceMarkdown(stripBlockIdStamps(asMarkdown(value)).text)
  }, [source, editor, doc, value, docVersion])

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
      const md = asMarkdown(value) || serializeDocCleanMarkdown(serializeEditorDoc(editor))
      jumpToPending(editor, md, record.id, true)
    })
  }, [editor, record.id, value])

  const {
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
  } = useInlineEdit({
    editor,
    recordId: record.id,
    source,
    effectiveWritable,
  })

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

  const {
    fileDragOver,
    sendToChat,
    onEditorHotkey,
    onEditorFileDragEnter,
    onEditorFileDragOver,
    onEditorFileDragLeave,
    onEditorFileDrop,
    onEditorBlankMouseDown,
    onEditorTailMouseDown,
  } = useEditorShellInteractions({
    editor,
    record,
    path,
    source,
    effectiveWritable,
    status,
    sourceFind,
    startInlineEditFromSelection,
    startCommentFromSelection,
  })

  if (status === 'loading') return <RecordEditorLoading />
  if (status === 'failed') return <RecordEditorFailed onRetry={onRetry} />
  if (!editor) return <div className="page-editor" data-testid="page-editor-pending" />

  const showEmptyImportBar =
    docEmpty && !editorFocused && !inlineEditTarget && !source && present === 'doc' && effectiveWritable && status === 'ready'

  return (
    <div
      ref={hostRef}
      className={`page-editor${source ? ' is-source' : ''}${present === 'outline' ? ' is-outline' : ''}${commentsOpen ? ' has-comments' : ''}${fileDragOver ? ' is-file-drag' : ''}`}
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
        {topBanner}
        {pendingInlineEditConflict ? (
          <InlineEditConflictBanner
            conflict={pendingInlineEditConflict}
            onForceApply={forceApplyInlineEditConflict}
            onDiscard={discardInlineEditConflict}
          />
        ) : null}
        {conflict ? (
          <RecordConflictBanner conflict={conflict} onResolveConflict={onResolveConflict} />
        ) : null}
        {renderSourcePane({
          source,
          sourceMarkdown,
          sourceCopied,
          onCopySourceMarkdown,
          sourceFind,
        })}
        <div hidden={source}>
          <div
            className="page-editor-doc"
            data-empty-import={showEmptyImportBar ? '1' : undefined}
            onClick={onDocCommentClick}
          >
            <RenderBoundary label="editor/content">
              <EditorContent editor={editor} />
            </RenderBoundary>
            {showEmptyImportBar ? (
              <Suspense fallback={null}>
                <EmptyPageImportBar editor={editor} resourcePath={path || undefined} onAskAi={startInlineEditFromSelection} />
              </Suspense>
            ) : !source && effectiveWritable && status === 'ready' ? (
              <div
                className="page-editor-tail"
                data-testid="page-editor-tail"
                aria-hidden="true"
                onMouseDown={onEditorTailMouseDown}
              />
            ) : null}
          </div>
          {effectiveWritable ? <PageBlockHandle editor={editor} /> : null}
          {effectiveWritable ? (
            <Bubble
              editor={editor}
              onSendChat={sendToChat}
              onAddComment={path ? startCommentFromSelection : undefined}
              onInlineEdit={startInlineEditFromSelection}
              hidden={Boolean(inlineEditTarget || inlineComment)}
            />
          ) : null}
          {inlineComment && path ? (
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
          {inlineEditTarget && effectiveWritable ? (
            <RenderBoundary label="editor/inline-edit">
              <Suspense fallback={null}>
                <InlineEditPopover
                  target={inlineEditTarget}
                  title={recordTitle(record)}
                  anchorRef={hostRef}
                  onPreviewChange={handleInlineEditPreviewChange}
                  onApply={applyInlineEdit}
                  onClose={closeInlineEdit}
                />
              </Suspense>
            </RenderBoundary>
          ) : null}
          {effectiveWritable ? <TableBar editor={editor} /> : null}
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
