import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { useEditor } from '@tiptap/react'
import type { FsContentProps } from '@biu/type-file-system/ui'
import { serializeDocCleanMarkdown } from '@biu/type-file-system/editor-doc'
import {
  readWorkspaceProfile,
  subscribeWorkspaceProfile,
} from '@biu/web-client/workspace-profile'
import { recordEditorExtensions } from '../kit.ts'
import { useRecordComments } from '../comment-store.ts'
import { recordTitle } from '../record-editor-chrome.tsx'
import {
  acquireYjsDocSession,
  getCurrentYjsEndpointKey,
  subscribeYjsEndpointKey,
  type BiuYjsDocSession,
} from '../yjs-multiplex-provider.ts'
import { tEditor } from '../locales/index.ts'
import {
  BASE_EDITOR_ATTRIBUTES,
  handleBaseEditorDragEvent,
  handleBaseEditorKeyDown,
  isEditorDocEmpty,
  scheduleLiveEditorSelectionStamp,
  serializeEditorDoc,
  syncDriftedCommentAnchors,
} from './editor-helpers.ts'
import { extractRecordCreatorAccountId, resolveCollabAwarenessUser } from './collab-awareness.ts'
import { CollabPermissionBanner } from './editor-banners.tsx'
import { RecordEditorShell, type SourcePaneRenderProps } from './record-editor-shell.tsx'

export function CollaborativeYjsSession(
  props: FsContentProps & {
    path: string
    present: string
    renderSourcePane: (props: SourcePaneRenderProps) => ReactNode
  },
) {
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
  renderSourcePane,
}: FsContentProps & {
  path: string
  present: string
  session: BiuYjsDocSession
  renderSourcePane: (props: SourcePaneRenderProps) => ReactNode
}) {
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
          syncDriftedCommentAnchors(current, commentThreadsRef.current, updateAnchorRef.current)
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
    <CollabPermissionBanner
      status={sessionStatus.status}
      copied={collabCopied}
      onCopyMarkdown={onCopyCollabMarkdown}
    />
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
      renderSourcePane={renderSourcePane}
    />
  )
}
