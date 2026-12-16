import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { loadRecordLayouts } from '@biu/core-file-system/record-layouts'
import { hydrateRecordViewCatalog } from '@biu/core-file-system/record-view-catalog'
import { useEffectiveRecordDetailViews } from '@biu/core-file-system/view-detail-template'
import { recordContentFallback } from '@biu/core-file-system/database-ui'
import { recordPerfSample } from '@biu/web-client/perf-rum'
import { RenderBoundary } from '@biu/biu-ui/render-boundary'
import { useEditor } from '@tiptap/react'
import type { Editor } from '@tiptap/core'
import type { FsContentProps } from '@biu/type-file-system/ui'
import {
  makeEditorContentPayload,
  serializeDocCleanMarkdown,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import { useT } from '@biu/public-i18n/react'
import { recordEditorExtensions } from './kit.ts'
import { editorHostIsLive } from './editor-live.ts'
import { contentJumpForRecord } from './content-jump.ts'
import { editorDocSignatureIncremental, stripBlockIdStamps } from './block-id.ts'
import { useRecordComments } from './comment-store.ts'
import {
  PageHostShell,
  RecordEditorFailed,
  RecordEditorLoading,
  asMarkdown,
  collectionOf,
  pageTextBubbleOpen,
  recordTitle,
} from './record-editor-chrome.tsx'
import { EDITOR_I18N_NS, tEditor } from './locales/index.ts'
import {
  BASE_EDITOR_ATTRIBUTES,
  LOCAL_EDIT_MS,
  handleBaseEditorDragEvent,
  handleBaseEditorKeyDown,
  hydrateEditorContent,
  isEditorDocEmpty,
  isInitialLocalDocEmpty,
  jumpToPending,
  normalizeIncomingEditorDoc,
  recentlyLocalEdit,
  resetEditorStateOnRecordSwitch,
  safeSchemaValidatedDoc,
  scheduleLiveEditorSelectionStamp,
  serializeEditorDoc,
  shouldApplyRemoteMarkdown,
  syncDriftedCommentAnchors,
} from './record-editor/editor-helpers.ts'
import { resolveCollabAwarenessUser } from './record-editor/collab-awareness.ts'
import { useLocalCommitScheduler } from './record-editor/use-local-commit-scheduler.ts'
import { RecordEditorShell, type SourcePaneRenderProps } from './record-editor/record-editor-shell.tsx'
import { CollaborativeYjsSession } from './record-editor/collaborative-yjs-session.tsx'

const SourceEditor = lazy(() => import('./source-editor.tsx').then((m) => ({ default: m.SourceEditor })))

export { pageTextBubbleOpen, shouldApplyRemoteMarkdown, recentlyLocalEdit, resolveCollabAwarenessUser }

function ReadOnlySourcePane({
  source,
  sourceMarkdown,
  sourceCopied,
  onCopySourceMarkdown,
  sourceFind,
}: SourcePaneRenderProps) {
  const t = useT(EDITOR_I18N_NS)
  return (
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
              <SourceEditor ref={sourceFind} value={sourceMarkdown} writable={false} />
            </Suspense>
          </RenderBoundary>
        </>
      ) : null}
    </div>
  )
}

const renderReadOnlySourcePane = (props: SourcePaneRenderProps) => <ReadOnlySourcePane {...props} />

export function RecordEditor(props: FsContentProps) {
  const collection = collectionOf(props.path)
  const fallback = recordContentFallback(collection)
  const effective = useEffectiveRecordDetailViews(collection, props.record, fallback)
  const rawPresent = effective.contentViewId || fallback
  const present = rawPresent === 'table' ? fallback : rawPresent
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
  const useCollaborativeYjs = Boolean(props.collaborativeYjs && props.path && typeof WebSocket !== 'undefined')
  if (useCollaborativeYjs && props.path) {
    return (
      <CollaborativeYjsSession
        key={props.path}
        {...props}
        path={props.path}
        present={present}
        renderSourcePane={renderReadOnlySourcePane}
      />
    )
  }
  return <ControlledLocalSession {...props} present={present} />
}

function ControlledLocalSession({
  record,
  value,
  doc,
  conflict,
  onResolveConflict,
  writable,
  readOnly,
  onChange,
  path,
  status = 'ready',
  onRetry,
  present,
}: FsContentProps & { present: string }) {
  const [initialDocState] = useState(() => {
    const normalized = safeSchemaValidatedDoc(doc)
    const hydratedAtMount = Boolean(normalized && status !== 'loading' && status !== 'failed')
    return { markdown: asMarkdown(value), rawDoc: doc ?? null, doc: normalized, hydratedAtMount }
  })
  const [docEmpty, setDocEmpty] = useState(() => isInitialLocalDocEmpty(initialDocState.markdown, initialDocState.doc))
  const [editorFocused, setEditorFocused] = useState(false)
  const saved = useRef(initialDocState.markdown)
  const savedDocSig = useRef('')
  const baseDocRef = useRef<EditorDoc | null>(initialDocState.doc)
  const hydratedDocRef = useRef<unknown>(initialDocState.hydratedAtMount ? initialDocState.rawDoc : null)
  const { typedAtRef, hasPendingLocalCommit, cancelScheduledCommit, scheduleCommit, scheduleMicrotaskCommit } =
    useLocalCommitScheduler()
  const locusTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => { if (locusTimer.current) window.clearTimeout(locusTimer.current) }, [])
  const remoteTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const recordIdRef = useRef(record.id)
  const valueRef = useRef(value)
  const docRef = useRef(doc)
  const onChangeRef = useRef(onChange)
  const hydratedId = useRef<string | null>(initialDocState.hydratedAtMount ? record.id : null)
  const lastHydratedRecordId = useRef<string | null>(initialDocState.hydratedAtMount ? record.id : null)
  const editorRef = useRef<Editor | null>(null)
  const pathRef = useRef(path)
  const writableRef = useRef(writable)
  const titleRef = useRef(recordTitle(record))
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

  const commitEditorChange = (current: Editor, syncCommentAnchors = false, changeCb?: typeof onChangeRef.current) => {
    const resolvedChangeCb = changeCb === undefined ? onChangeRef.current : changeCb
    if (current.isDestroyed || writableRef.current === false) return
    const commitStart = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const nextDoc = serializeEditorDoc(current)
    const nextSig = editorDocSignatureIncremental(nextDoc)
    if (!savedDocSig.current && baseDocRef.current) {
      savedDocSig.current = editorDocSignatureIncremental(baseDocRef.current)
    }
    if (nextSig === savedDocSig.current) return
    savedDocSig.current = nextSig
    resolvedChangeCb?.(makeEditorContentPayload('', nextDoc, { baseDoc: baseDocRef.current }))
    const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - commitStart
    if (elapsed >= 50) recordPerfSample('editor.save', elapsed)
    if (syncCommentAnchors) {
      syncDriftedCommentAnchors(current, commentThreadsRef.current, updateAnchorRef.current)
    }
  }

  const effectiveWritable = writable !== false && !readOnly && status !== 'loading' && status !== 'failed'
  const extensions = useMemo(() => recordEditorExtensions(), [])

  const editor = useEditor(
    {
      immediatelyRender: false,
      shouldRerenderOnTransaction: false,
      editable: effectiveWritable,
      extensions,
      content: initialDocState.doc ?? '',
      editorProps: {
        attributes: { ...BASE_EDITOR_ATTRIBUTES, 'aria-label': tEditor('editor.bodyAria') },
        handleKeyDown: (view, event) => handleBaseEditorKeyDown(view, event, recordIdRef.current),
        handleDOMEvents: { dragenter: handleBaseEditorDragEvent, dragover: handleBaseEditorDragEvent },
      },
      onSelectionUpdate: ({ editor: current }) => scheduleLiveEditorSelectionStamp(current, pathRef, titleRef, locusTimer),
      onCreate: ({ editor: current }) => {
        setDocEmpty(isEditorDocEmpty(current))
        setEditorFocused(current.isFocused)
      },
      onFocus: () => setEditorFocused(true),
      onTransaction: ({ editor: current, transaction }) => {
        if (!transaction.docChanged) return
        setDocEmpty(isEditorDocEmpty(current))
      },
      onUpdate: ({ editor: current }) => {
        if (hydratedId.current !== recordIdRef.current) return
        if (writableRef.current === false) return
        scheduleCommit(() => {
          if (current.isDestroyed || writableRef.current === false) return
          commitEditorChange(current, true)
        })
      },
      onBlur: ({ editor: current }) => {
        setEditorFocused(false)
        if (hydratedId.current !== recordIdRef.current) return
        if (writableRef.current === false) return
        scheduleMicrotaskCommit(() => {
          if (current.isDestroyed || writableRef.current === false) return
          commitEditorChange(current, false)
        })
      },
    },
    [],
  )
  useLayoutEffect(() => { editorRef.current = editor ?? null }, [editor])

  useEffect(() => {
    if (hydratedId.current !== null && hydratedId.current !== record.id) hydratedId.current = null
    if (remoteTimer.current) {
      clearTimeout(remoteTimer.current)
      remoteTimer.current = null
    }
  }, [record.id])

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const md = asMarkdown(value)
    const runJump = (fallbackDoc: EditorDoc | null, force: boolean) => {
      if (!contentJumpForRecord(record.id)) return
      const text = md || serializeDocCleanMarkdown(fallbackDoc ?? serializeEditorDoc(editor))
      jumpToPending(editor, stripBlockIdStamps(text).text, record.id, force)
    }
    if (hydratedId.current === record.id && doc && doc === hydratedDocRef.current && md === saved.current) {
      runJump(null, true)
      return
    }
    const incomingDoc = normalizeIncomingEditorDoc(doc)
    if (hydratedId.current !== record.id) {
      if (status === 'loading' || status === 'failed') return
      const switchingRecord = lastHydratedRecordId.current !== null && lastHydratedRecordId.current !== record.id
      hydratedId.current = record.id
      lastHydratedRecordId.current = record.id
      hydratedDocRef.current = doc ?? null
      hydrateEditorContent(editor, md, incomingDoc)
      if (switchingRecord) resetEditorStateOnRecordSwitch(editor, path, record.id)
      saved.current = md
      if (incomingDoc) {
        savedDocSig.current = ''
        baseDocRef.current = incomingDoc
        runJump(incomingDoc, true)
      } else {
        const currentDoc = serializeEditorDoc(editor)
        savedDocSig.current = editorDocSignatureIncremental(currentDoc)
        baseDocRef.current = currentDoc
        if (contentJumpForRecord(record.id)) jumpToPending(editor, stripBlockIdStamps(md).text, record.id, true)
      }
      return
    }
    const isSameContent = (nextMd: string, nextDoc: EditorDoc | null) => {
      const nextSig = nextDoc ? editorDocSignatureIncremental(nextDoc) : ''
      if (nextDoc && !savedDocSig.current && baseDocRef.current) {
        savedDocSig.current = editorDocSignatureIncremental(baseDocRef.current)
      }
      return nextDoc ? nextSig === savedDocSig.current : nextMd === saved.current
    }
    if (isSameContent(md, incomingDoc)) {
      if (incomingDoc) {
        saved.current = md
        baseDocRef.current = incomingDoc
        hydratedDocRef.current = doc ?? null
      }
      runJump(incomingDoc, false)
      return
    }
    const paint = (nextMd: string, nextDoc?: EditorDoc | null, rawDoc?: unknown) => {
      hydrateEditorContent(editor, nextMd, nextDoc)
      hydratedDocRef.current = rawDoc ?? null
      const resolvedDoc = nextDoc ?? serializeEditorDoc(editor)
      saved.current = nextMd
      savedDocSig.current = editorDocSignatureIncremental(resolvedDoc)
      baseDocRef.current = resolvedDoc
      if (contentJumpForRecord(record.id)) {
        const jumpText = saved.current || serializeDocCleanMarkdown(resolvedDoc)
        jumpToPending(editor, stripBlockIdStamps(jumpText).text, record.id, true)
      }
    }
    const canPaint = () =>
      shouldApplyRemoteMarkdown({
        focused: editor.isFocused,
        live: editorHostIsLive(editor),
        hasJump: Boolean(contentJumpForRecord(record.id)),
        recentlyLocal: recentlyLocalEdit(typedAtRef.current),
        pendingLocalCommit: hasPendingLocalCommit(),
      })
    if (!canPaint()) {
      if (remoteTimer.current) clearTimeout(remoteTimer.current)
      const wait = () => {
        if (editor.isDestroyed) return
        const nextMd = asMarkdown(valueRef.current)
        const nextRawDoc = docRef.current
        const nextDoc = normalizeIncomingEditorDoc(nextRawDoc)
        if (isSameContent(nextMd, nextDoc)) {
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
  }, [editor, record.id, value, doc, status, path])

  useEffect(() => () => { if (remoteTimer.current) clearTimeout(remoteTimer.current) }, [])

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

  const flushBeforeSourceRead = (current: Editor) => {
    if (cancelScheduledCommit()) commitEditorChange(current, false)
  }

  return (
    <RecordEditorShell
      editor={editor}
      record={record}
      value={value}
      doc={doc}
      conflict={conflict}
      onResolveConflict={onResolveConflict}
      effectiveWritable={effectiveWritable}
      path={path}
      status={status}
      onRetry={onRetry}
      present={present}
      docEmpty={docEmpty}
      editorFocused={editorFocused}
      comments={comments}
      onBeforeSourceRead={flushBeforeSourceRead}
      renderSourcePane={renderReadOnlySourcePane}
    />
  )
}
