import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react'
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
import { EditorState, Selection } from '@tiptap/pm/state'
import type { FsContentProps, FsContentStatus } from '@biu/type-file-system/ui'
import {
  isEditorDoc,
  makeEditorContentPayload,
  normalizeEditorDoc,
  serializeDocCleanMarkdown,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import { editorSchema } from '@biu/type-file-system/editor-schema'
import { recordEditorExtensions } from './kit.ts'
import { handleColumnsDrop } from './columns.ts'
import { PageBlockHandle } from './page-block-handle.tsx'
import { editorHostIsLive } from './editor-live.ts'
import {
  FOCUS_RECORD_CONTENT,
  FOCUS_RECORD_TITLE,
  enterContentFromTitle,
  handleContentTitleNav,
  shouldLeaveContentForTitle,
  focusRecordTitleNear,
  isDocStartSelection,
  atFirstVisibleLine,
  type FocusRecordContentDetail,
} from './title-content-nav.ts'
import { tryContentJump, contentJumpForRecord } from './content-jump.ts'
import { CONTENT_JUMP_EVENT } from '@biu/type-file-system'
import { bindEditorTextHost, getPick } from '@biu/core-pick/web'
import { markdownLocusFromElement, markdownLocusFromSelection } from './markdown-locus.ts'
import { applyEditorFind } from './find-plugin.ts'
import { EDITOR_RECORD_CONTEXT_META } from './filter-plugin.ts'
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
import {
  acquireYjsDocSession,
  getCurrentYjsEndpointKey,
  subscribeYjsEndpointKey,
  type BiuYjsDocSession,
} from './yjs-multiplex-provider.ts'
import {
  readWorkspaceProfile,
  subscribeWorkspaceProfile,
  type WorkspaceProfile,
} from '@biu/web-client/workspace-profile'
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
const EmptyPageImportBar = lazy(() =>
  import('./empty-page-import-bar.tsx').then((m) => ({ default: m.EmptyPageImportBar })),
)

const BANNER_STYLE = {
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

function safeSchemaValidatedDoc(raw: unknown): EditorDoc | null {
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

function hydrateEditorMarkdown(editor: Editor, raw: string) {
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

function hydrateEditorContent(editor: Editor, rawMarkdown: string, structuredDoc?: EditorDoc | null) {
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

function scheduleLiveEditorSelectionStamp(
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

function handleBaseEditorKeyDown(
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

function handleBaseEditorDragEvent(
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

const BASE_EDITOR_ATTRIBUTES = {
  class: 'tiptap',
  role: 'textbox',
  'data-testid': 'page-editor',
} as const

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
    return <CollaborativeYjsSession key={props.path} {...props} path={props.path} present={present} />
  }
  return <ControlledLocalSession {...props} present={present} />
}

const COLLAB_CURSOR_PALETTE = [
  '#2563eb',
  '#d97706',
  '#059669',
  '#dc2626',
  '#7c3aed',
  '#0891b2',
  '#db2777',
  '#ea580c',
] as const

function pickCollabCursorColor(seed: string): string {
  let hash = 2166136261
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return COLLAB_CURSOR_PALETTE[(hash >>> 0) % COLLAB_CURSOR_PALETTE.length]!
}

const ROLE_CURSOR_COLOR = {
  owner: 'var(--biu-color-ink-gold, #dea20c)',
  manager: 'var(--biu-color-ink-purple, #4227c9)',
  editor: 'var(--biu-color-ink-green, #118a1e)',
  commenter: 'var(--biu-color-ink-blue, #1a54c4)',
  viewer: 'var(--biu-color-ink-gray, #7f8283)',
} as const

function extractRecordCreatorAccountId(record: FsContentProps['record'] | undefined): string {
  if (!record) return ''
  const raw = record.createdBy
  if (typeof raw === 'string') return raw.trim()
  if (raw && typeof raw === 'object') {
    const obj = raw as { accountId?: unknown; id?: unknown }
    if (typeof obj.accountId === 'string' && obj.accountId.trim()) return obj.accountId.trim()
    if (typeof obj.id === 'string' && obj.id.trim()) return obj.id.trim()
  }
  return ''
}

function resolveCollabRecordRole(
  record: FsContentProps['record'] | undefined,
  profile: WorkspaceProfile,
): keyof typeof ROLE_CURSOR_COLOR | null {
  if (!record) return null
  const myAccountId = profile.accountId?.trim() || ''
  const creatorId = extractRecordCreatorAccountId(record)
  if (myAccountId && creatorId && myAccountId === creatorId) return 'owner'

  const rawRole = typeof record.shareRole === 'string' ? record.shareRole.trim().toLowerCase() : ''
  if (rawRole === 'owner' || rawRole === '创建者' || rawRole === '所有者') return 'owner'
  if (rawRole === 'manager' || rawRole === '管理' || rawRole === '管理员') return 'manager'
  if (rawRole === 'editor' || rawRole === '编辑') return 'editor'
  if (rawRole === 'commenter' || rawRole === '评论') return 'commenter'
  if (rawRole === 'viewer' || rawRole === '查看' || rawRole === '阅读') return 'viewer'
  return null
}

export function resolveCollabAwarenessUser(
  profile: WorkspaceProfile,
  clientId: number,
  record?: FsContentProps['record'],
): { name: string; color: string } {
  const name = profile.name.trim() || profile.fallbackName?.trim() || '协作者'
  const role = resolveCollabRecordRole(record, profile)
  const colorSeed = profile.accountId?.trim() || name || `client:${clientId}`
  return {
    name,
    color: role ? ROLE_CURSOR_COLOR[role] : pickCollabCursorColor(colorSeed),
  }
}

function CollaborativeYjsSession(props: FsContentProps & { path: string; present: string }) {
  const { path, yjsSnapshot, record } = props
  const endpointKey = useSyncExternalStore(
    subscribeYjsEndpointKey,
    getCurrentYjsEndpointKey,
    getCurrentYjsEndpointKey,
  )
  const initialSnapshotRef = useRef(yjsSnapshot)
  const initialRecordRef = useRef(record)
  const [session, setSession] = useState<BiuYjsDocSession | null>(null)

  useLayoutEffect(() => {
    const acquired = acquireYjsDocSession(path, {
      endpointKey,
      initialYjsSnapshotBase64: initialSnapshotRef.current ?? undefined,
    })
    acquired.awareness.setLocalStateField(
      'user',
      resolveCollabAwarenessUser(readWorkspaceProfile(), acquired.ydoc.clientID, initialRecordRef.current),
    )
    setSession(acquired)
    return () => {
      acquired.release()
    }
  }, [path, endpointKey])

  if (!session) {
    return <div className="page-editor" data-testid="page-editor-pending" />
  }

  return (
    <CollaborativeYjsDocEditor
      key={`${endpointKey}:${path}:${session.ydoc.clientID}`}
      {...props}
      session={session}
    />
  )
}

function CollaborativeYjsDocEditor({
  session,
  record,
  value,
  doc,
  conflict,
  onResolveConflict,
  writable,
  readOnly,
  path,
  status = 'ready',
  onRetry,
  present,
}: FsContentProps & { path: string; present: string; session: BiuYjsDocSession }) {
  const t = useT(EDITOR_I18N_NS)
  const source = present === 'source'
  const subscribeStatus = useCallback(
    (onStoreChange: () => void) => session.subscribeStatus(onStoreChange),
    [session],
  )
  const getStatus = useCallback(() => session.getStatus(), [session])
  const sessionStatus = useSyncExternalStore(subscribeStatus, getStatus, getStatus)
  const workspaceProfile = useSyncExternalStore(
    subscribeWorkspaceProfile,
    readWorkspaceProfile,
    readWorkspaceProfile,
  )

  const createdByAccountId = extractRecordCreatorAccountId(record)
  const shareRole = typeof record.shareRole === 'string' ? record.shareRole : ''

  useEffect(() => {
    const nextUser = resolveCollabAwarenessUser(workspaceProfile, session.ydoc.clientID, record)
    const prev = session.awareness.getLocalState()?.user as { name?: string; color?: string } | undefined
    if (prev?.name === nextUser.name && prev?.color === nextUser.color) return
    session.awareness.setLocalStateField('user', nextUser)
  }, [
    session,
    workspaceProfile.accountId,
    workspaceProfile.fallbackName,
    workspaceProfile.name,
    createdByAccountId,
    shareRole,
  ])

  const permissionLocked =
    sessionStatus.status === 'revoked' ||
    sessionStatus.status === 'read-only' ||
    sessionStatus.status === 'forbidden'
  const effectiveWritable =
    writable !== false && !readOnly && !permissionLocked && status !== 'loading' && status !== 'failed'

  const [docEmpty, setDocEmpty] = useState(true)
  const [editorFocused, setEditorFocused] = useState(false)
  const [docVersion, setDocVersion] = useState(0)
  const [collabCopied, setCollabCopied] = useState(false)
  const collabCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const locusTimer = useRef<number | undefined>(undefined)
  const commentDriftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sourceRef = useRef(source)
  const recordIdRef = useRef(record.id)
  const pathRef = useRef<string | undefined>(path)
  const titleRef = useRef(recordTitle(record))
  const effectiveWritableRef = useRef(effectiveWritable)
  const comments = useRecordComments(path)
  const commentThreadsRef = useRef(comments.threads)
  const updateAnchorRef = useRef(comments.updateThreadAnchor)

  useLayoutEffect(() => {
    sourceRef.current = source
    recordIdRef.current = record.id
    pathRef.current = path
    titleRef.current = recordTitle(record)
    effectiveWritableRef.current = effectiveWritable
    commentThreadsRef.current = comments.threads
    updateAnchorRef.current = comments.updateThreadAnchor
  })

  useEffect(
    () => () => {
      if (locusTimer.current) window.clearTimeout(locusTimer.current)
      if (commentDriftTimerRef.current) clearTimeout(commentDriftTimerRef.current)
      if (collabCopyTimerRef.current) clearTimeout(collabCopyTimerRef.current)
    },
    [],
  )

  const extensions = useMemo(
    () =>
      recordEditorExtensions({
        collaboration: {
          document: session.ydoc,
          awareness: session.awareness,
        },
      }),
    [session],
  )

  const editor = useEditor(
    {
      immediatelyRender: false,
      shouldRerenderOnTransaction: false,
      editable: effectiveWritable,
      extensions,
      editorProps: {
        attributes: {
          ...BASE_EDITOR_ATTRIBUTES,
          'aria-label': tEditor('editor.bodyAria'),
        },
        handleKeyDown: (view, event) => handleBaseEditorKeyDown(view, event, recordIdRef.current),
        handleDOMEvents: {
          dragenter: handleBaseEditorDragEvent,
          dragover: handleBaseEditorDragEvent,
        },
      },
      onSelectionUpdate: ({ editor: current }) => {
        scheduleLiveEditorSelectionStamp(current, pathRef, titleRef, locusTimer)
      },
      onCreate: ({ editor: current }) => {
        setDocEmpty(isEditorDocEmpty(current))
        setEditorFocused(current.isFocused)
      },
      onFocus: () => {
        setEditorFocused(true)
      },
      onBlur: () => {
        setEditorFocused(false)
      },
      onTransaction: ({ editor: current, transaction }) => {
        if (!transaction.docChanged) return
        setDocEmpty(isEditorDocEmpty(current))
        if (sourceRef.current) {
          setDocVersion((prev) => prev + 1)
        }
      },
      onUpdate: ({ editor: current }) => {
        if (!effectiveWritableRef.current) return
        if (commentDriftTimerRef.current) clearTimeout(commentDriftTimerRef.current)
        commentDriftTimerRef.current = setTimeout(() => {
          commentDriftTimerRef.current = null
          if (current.isDestroyed) return
          const drifted = collectDriftedCommentAnchors(
            current,
            commentThreadsRef.current.map((item) => ({
              id: item.root.id,
              status: item.root.status,
              anchor: item.root.anchor,
            })),
          )
          for (const item of drifted) {
            void updateAnchorRef.current(item.id, item.anchor)
          }
        }, 800)
      },
    },
    [extensions],
  )

  const onCopyCollabMarkdown = () => {
    if (!editor || editor.isDestroyed) return
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return
    const markdown = serializeDocCleanMarkdown(serializeEditorDoc(editor))
    void navigator.clipboard.writeText(markdown).then(
      () => {
        setCollabCopied(true)
        if (collabCopyTimerRef.current) clearTimeout(collabCopyTimerRef.current)
        collabCopyTimerRef.current = setTimeout(() => {
          collabCopyTimerRef.current = null
          setCollabCopied(false)
        }, 1800)
      },
      () => undefined,
    )
  }

  const collabBanner = permissionLocked ? (
    <div
      className="page-editor-conflict page-editor-collab-banner"
      data-testid="page-editor-collab-banner"
      data-collab-status={sessionStatus.status}
      role="alert"
      style={BANNER_STYLE}
    >
      <span>
        {sessionStatus.status === 'revoked'
          ? t('editor.collabRevokedNotice')
          : sessionStatus.status === 'read-only'
            ? t('editor.collabReadOnlyNotice')
            : t('editor.collabForbiddenNotice')}
      </span>
      <button
        type="button"
        className="page-editor-retry"
        data-testid="page-editor-collab-copy"
        onClick={onCopyCollabMarkdown}
      >
        {collabCopied ? t('source.copied') : t('source.copyMarkdown')}
      </button>
    </div>
  ) : null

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
      docVersion={docVersion}
      topBanner={collabBanner}
    />
  )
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
    return {
      markdown: asMarkdown(value),
      rawDoc: doc ?? null,
      doc: normalized,
      hydratedAtMount,
    }
  })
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
        attributes: {
          ...BASE_EDITOR_ATTRIBUTES,
          'aria-label': tEditor('editor.bodyAria'),
        },
        handleKeyDown: (view, event) => handleBaseEditorKeyDown(view, event, recordIdRef.current),
        handleDOMEvents: {
          dragenter: handleBaseEditorDragEvent,
          dragover: handleBaseEditorDragEvent,
        },
      },
      onSelectionUpdate: ({ editor: current }) => {
        scheduleLiveEditorSelectionStamp(current, pathRef, titleRef, locusTimer)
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
      },
      onUpdate: ({ editor: current }) => {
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
    const incomingDoc = doc && isEditorDoc(doc) ? normalizeEditorDoc(doc).doc : null
    if (hydratedId.current !== record.id) {
      if (status === 'loading' || status === 'failed') return
      const switchingRecord = lastHydratedRecordId.current !== null && lastHydratedRecordId.current !== record.id
      hydratedId.current = record.id
      lastHydratedRecordId.current = record.id
      hydratedDocRef.current = doc ?? null
      hydrateEditorContent(editor, md, incomingDoc)
      if (switchingRecord && !editor.isDestroyed) {
        // 复用 TipTap 实例切换文档时重置 ProseMirror State，确保撤销栈（Cmd+Z）按文档严格隔离，耗时 <1ms
        editor.view.updateState(
          EditorState.create({
            doc: editor.state.doc,
            plugins: editor.state.plugins,
          }),
        )
        editor.view.dispatch(
          editor.state.tr.setMeta(EDITOR_RECORD_CONTEXT_META, {
            collection: collectionOf(path),
            recordId: record.id,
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
      hydrateEditorContent(editor, nextMd, nextDoc)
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
  }, [editor, record.id, value, doc, status, path])

  useEffect(() => () => {
    if (remoteTimer.current) clearTimeout(remoteTimer.current)
  }, [])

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
    if (cancelScheduledCommit()) {
      commitEditorChange(current, false)
    }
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
    />
  )
}

function RecordEditorShell({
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
}: {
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
}) {
  const t = useT(EDITOR_I18N_NS)
  const source = present === 'source'
  const [fileDragOver, setFileDragOver] = useState(false)
  const fileDragDepthRef = useRef(0)
  const sourceFind = useRef<SourceEditorHandle>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const find = usePageFind(record.id)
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
  const [pendingInlineEditConflict, setPendingInlineEditConflict] = useState<{
    text: string
    range: { from: number; to: number }
    canForceApply: boolean
  } | null>(null)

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

  useEffect(() => {
    setInlineEditTarget(null)
    setInlineEditDiffActive(false)
    setPendingInlineEditConflict(null)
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

  const hasExternalFiles = (dt: DataTransfer | null | undefined) => {
    if (!dt) return false
    return Array.from(dt.types ?? []).includes('Files')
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
          <div
            className="page-editor-conflict page-editor-inline-conflict"
            data-testid="page-editor-inline-conflict"
            role="alert"
            style={BANNER_STYLE}
          >
            <span>{t('editor.inlineEditRemoteConflict')}</span>
            <div style={{ display: 'flex', gap: '6px' }}>
              {pendingInlineEditConflict.canForceApply ? (
                <button
                  type="button"
                  className="page-editor-retry"
                  data-testid="page-editor-inline-conflict-force"
                  onClick={forceApplyInlineEditConflict}
                >
                  {t('editor.inlineEditForceApply')}
                </button>
              ) : null}
              <button
                type="button"
                className="page-editor-retry"
                data-testid="page-editor-inline-conflict-discard"
                onClick={discardInlineEditConflict}
              >
                {t('editor.inlineEditDiscard')}
              </button>
            </div>
          </div>
        ) : null}
        {conflict ? (
          <div
            className="page-editor-conflict"
            data-testid="page-editor-conflict"
            role="alert"
            style={BANNER_STYLE}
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
