import { emitAppEvent, onAppEvent, onAppEvents } from '@biu/web-client/app-events'
import {
  getAgentStatusesSnapshot,
  isAgentStateActive,
  subscribeAgentStatuses,
  switchAgentEngine,
} from '@biu/web-client/agent-status'
import { matchesHotkey } from '@biu/biu-ui/hotkeys'
import './composer.css'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type FormEvent } from 'react'
import { ArrowUpIcon, ChevronDownIcon, FlagIcon, PauseIcon, PencilSquareIcon, PlayIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { useLocation, useNavigate } from 'react-router-dom'
import { EditorContent, useEditor } from '@tiptap/react'
import type { SlotProps } from '@biu/web-slots'
import { bindSessionView, useSessionViewValue, type ApprovalMode, type InboxQueueItem, type SessionListItem, type SessionViewService } from '@biu/web-session-view'
import {
  consumePlainPasteIntent,
  filePickFromPath,
  formatPicks,
  markPlainPasteIntent,
  pickKey,
  readPickClipboard,
  textPickFromPlain,
  usePickState,
  type PickRef,
  type PickService,
} from '@biu/core-pick/web'
import { ConfirmDialog, HeadlessDismiss } from '@biu/biu-ui'
import { AcpCliIcon } from '@biu/biu-ui/acp-cli-icon'
import { BiuOfficialAvatar } from '@biu/biu-ui/workspace-avatar'
import { focusComposerEditor, isComposerFocusPending } from '@biu/web-app-shell/chat-overlay'
import { consumeComposerModelMenuOpen, writeNativeModelPreview } from './composer-drafts.ts'
import { composerDocExtensions } from './composer-kit.ts'
import {
  COMPOSER_PASTE_PICK_CHARS,
  collectPickKeys,
  composerEditorReady,
  insertPickChips,
  jsonFromDraft,
  runComposerCommands,
  serializeComposer,
} from './composer-tiptap.ts'
import { ModelConfigDialog } from './model-config-dialog.tsx'
import { modelModeSuffix } from './model-mode.tsx'
import { ComposerModelMenu } from './composer-model-menu.tsx'
import { collectClipboardImages, collectImageFiles } from './clipboard-images.ts'
import { collectDroppedFilePaths, fileAbsolutePath } from './drop-file-paths.ts'
import { filePickFromUpload, filesNeedingUpload, uploadComposerFile } from './upload-composer-file.ts'
import { shouldNavigateToSession } from './composer-nav.ts'
import { getChatConfig } from './chat-config.ts'
import {
  appendPendingImages,
  clearDraft,
  composerPlaceholderExtension,
  handleComposerEditorKeyDown,
  handleComposerFormDragOver,
  popLastPendingImage,
  readDraftMap,
  readDroppedUriList,
  removePendingImageAt,
  revokePendingImages,
  runBoolSafe,
  runWithBoolFlag,
  scrollComposerSelectionIntoEditor,
  sendComposerPayload,
  syncComposerEditorUpdate,
  writeDraft,
  type ChatComposerTarget,
  type PendingImage,
  type ToolCatalogItem,
} from './composer-helpers.ts'
import { terminalCliDisplayLabel, useComposerAcp } from './use-composer-acp.ts'
import { useComposerModel } from './use-composer-model.ts'
import { COMPOSER_SLASH_PLUGIN_KEY, useComposerSlash } from './use-composer-slash.ts'
import { useComposerTimers } from './use-composer-timers.ts'
import {
  ComposerPendingImages,
  ComposerPlusButton,
  ComposerSlashMenu,
  ComposerSubmitButtons,
  ComposerToolChips,
} from './composer-slash-menu.tsx'
import { useLocale, useT } from '@biu/public-i18n/react'
import { localizeModelLabel } from '../shared/model-catalog.ts'
import { CHAT_I18N_NS, tChat } from './locales/index.ts'

export { COMPOSER_PASTE_PICK_CHARS }
export type { ChatComposerTarget }

export const EmbeddedChatComposer = memo(function EmbeddedChatComposer({
  target,
  embed = true,
  pick,
  sessionView,
  activeSession = null,
  approvalMode = 'auto',
}: {
  target: ChatComposerTarget
  embed?: boolean
  pick?: PickService
  sessionView?: SessionViewService
  activeSession?: SessionListItem | null
  approvalMode?: ApprovalMode
}) {
  return (
    <ChatComposerCore
      embed={embed}
      target={target}
      pick={pick}
      sessionView={sessionView}
      activeSession={activeSession}
      approvalMode={approvalMode}
    />
  )
})

export const ChatComposer = memo(function ChatComposer(props: SlotProps) {
  const useSessionView = props.useSessionView as ReturnType<typeof bindSessionView>
  const sessionView = props.sessionView as SessionViewService
  const sessionSource = sessionView ?? useSessionView
  const inbox = useSessionViewValue(sessionSource, (state) => state.inbox)
  const agentId = useSessionViewValue(sessionSource, (state) => state.agentId)
  const pending = useSyncExternalStore(
    subscribeAgentStatuses,
    () => Boolean(agentId && isAgentStateActive(getAgentStatusesSnapshot().get(agentId)?.state)),
    () => Boolean(agentId && isAgentStateActive(getAgentStatusesSnapshot().get(agentId)?.state)),
  )
  const activeSession = useSessionViewValue(
    sessionSource,
    (state) => state.sessions.find((item) => item.id === state.agentId) ?? null,
  )
  const approvalMode = useSessionViewValue(sessionSource, (state) => state.approvalMode)
  const goal = activeSession?.goal
  const target = useMemo<ChatComposerTarget>(
    () => ({
      agentId,
      pending,
      inbox,
      goal,
      send: (text, kind, extraTools, images) => sessionView.send(text, kind, extraTools, images),
      cancel: () => sessionView.cancel(),
      flushInbox: () => sessionView.flushInbox(),
      steerInbox: (itemId) => sessionView.steerInbox(itemId),
      dropInboxItem: (itemId) => sessionView.dropInboxItem(itemId),
      controlGoal: (action) => sessionView.controlGoal(action),
      ensureSession: () => sessionView.ensureSession(),
    }),
    [agentId, goal, inbox, pending, sessionView],
  )
  return (
    <ChatComposerCore
      embed={false}
      target={target}
      pick={props.pick as PickService | undefined}
      sessionView={sessionView}
      activeSession={activeSession}
      approvalMode={approvalMode}
    />
  )
})

const ChatComposerCore = memo(function ChatComposerCore({
  embed,
  target,
  pick,
  sessionView,
  activeSession = null,
  approvalMode = 'auto',
}: {
  embed: boolean
  target: ChatComposerTarget
  pick?: PickService
  sessionView?: SessionViewService
  activeSession?: SessionListItem | null
  approvalMode?: ApprovalMode
}) {
  const t = useT(CHAT_I18N_NS)
  const locale = useLocale()
  const formRef = useRef<HTMLFormElement>(null)
  const pickKeysRef = useRef(new Set<string>())
  const activeDraftSessionRef = useRef<string | null>(null)
  const restoringDraftRef = useRef(false)
  const submittingRef = useRef(false)
  const [expanded, setExpanded] = useState(false)
  const [hasEditorPicks, setHasEditorPicks] = useState(false)
  const [picked, setPicked] = useState<string[]>([])
  const [modelOpen, setModelOpen] = useState(() => !embed && consumeComposerModelMenuOpen())
  const [configOpen, setConfigOpen] = useState(false)
  const [releaseConfirmOpen, setReleaseConfirmOpen] = useState(false)
  const [releasingTakeover, setReleasingTakeover] = useState(false)
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([])
  const { pending, inbox, agentId, goal } = target
  const terminalBinding = useSyncExternalStore(
    subscribeAgentStatuses,
    () => {
      const snap = agentId ? getAgentStatusesSnapshot().get(agentId) : undefined
      return snap?.engine.kind === 'terminal-cli' && snap.engine.terminal?.terminalSessionId
        ? snap.engine.terminal
        : null
    },
    () => null,
  )
  const agentActive = useSyncExternalStore(
    subscribeAgentStatuses,
    () => Boolean(agentId && isAgentStateActive(getAgentStatusesSnapshot().get(agentId)?.state)),
    () => false,
  )
  const terminalTakeover = useMemo(
    () =>
      terminalBinding && agentId
        ? {
            agentId,
            paneId: `terminal::${terminalBinding.terminalSessionId}`,
            sessionId: terminalBinding.terminalSessionId,
            cliId: terminalBinding.cliId,
            cliLabel: terminalCliDisplayLabel(terminalBinding.cliId),
          }
        : null,
    [agentId, terminalBinding],
  )
  const takeoverAgentRunning = Boolean(pending || agentActive)

  useEffect(() => {
    if (!terminalTakeover) {
      setReleaseConfirmOpen(false)
      setReleasingTakeover(false)
    }
  }, [terminalTakeover, agentId])
  // 内嵌输入框（如代理详情页）未显式注入独立 PickService 时，传 null 明确拒绝回退全局 PickService，
  // 防止左侧主会话的附件/引用通过全局单例串台到其他代理输入框。
  const { refs: pickRefs } = usePickState(embed ? (pick ?? null) : pick)
  const navigate = useNavigate()
  const location = useLocation()

  const {
    canSubmit,
    cancelCanSubmitTimer,
    cancelDraftTimer,
    resetCanSubmit,
    scheduleCanSubmitValue,
    scheduleDraftWrite,
  } = useComposerTimers()

  const {
    catalog, setCatalog, modelOption, modelBusy, thinking, reasoningEffort, contextWindow,
    speed, modelCaps, allModels, modelProviders, endpointLabels, selectModel, patchModelMode,
  } = useComposerModel(modelOpen)

  const {
    acpSupported, acpPresets, acpModels, acpModelsLoading, acpBusy, isAcp, activeAcp, acpLabel, acpModelName,
    selectAcpPreset, selectAcpSubModel, selectAcpConfigOption, switchToNative, toggleApprovalMode,
  } = useComposerAcp({
    agentId,
    activeSession,
    approvalMode,
    modelOpen,
    ensureSession: target.ensureSession,
    sessionView,
  })

  useEffect(() => {
    if (embed) return
    return onAppEvents(['biu:open-model-config', 'biu:open-model-menu'], (type) => {
      if (type === 'biu:open-model-config') {
        setModelOpen(false)
        setConfigOpen(true)
      } else {
        setConfigOpen(false)
        setModelOpen(true)
      }
    })
  }, [embed])

  function openModelConfig() {
    setModelOpen(false)
    setConfigOpen(true)
  }

  function scheduleCanSubmit(value: string, tools?: string[], picks?: number, imageCount?: number) {
    const resolvedTools = tools ?? picked
    const resolvedPicks = picks ?? pickRefs.length
    const resolvedImageCount = imageCount ?? pendingImages.length
    scheduleCanSubmitValue(
      Boolean(value.trim()) || resolvedTools.length > 0 || resolvedPicks > 0 || resolvedImageCount > 0,
    )
  }

  const { slash, slashExtension, filtered, activeIndex, setActiveIndex, keyboardNavSeq, pickTool, closeSlash } =
    useComposerSlash({ catalog, picked, setPicked, scheduleCanSubmit })

  function schedulePersistDraft(text: string) {
    if (restoringDraftRef.current) return
    const targetId = activeDraftSessionRef.current ?? live.current.target.agentId
    if (!targetId) return
    scheduleDraftWrite(targetId, text)
  }

  const addImageFiles = useCallback((files: File[]) => {
    setPendingImages((prev) => appendPendingImages(prev, files))
  }, [])

  const takeDroppedRef = useRef<
    (dt: DataTransfer | null | undefined, opts?: { allowPlainUriFallback?: boolean; skipImages?: boolean }) => boolean
  >(() => false)
  const insertLocalPickChipsRef = useRef<(refs: PickRef[], expectedAgentId?: string | null) => void>(() => undefined)
  const live = useRef({ filtered, pick, pickRefs, pendingImages, picked, catalog, route: location.pathname, target, embed })
  useLayoutEffect(() => {
    live.current = { filtered, pick, pickRefs, pendingImages, picked, catalog, route: location.pathname, target, embed }
  })

  useEffect(
    () => () => {
      revokePendingImages(live.current.pendingImages)
    },
    [],
  )

  const extensions = useMemo(
    () => [...composerDocExtensions(), composerPlaceholderExtension(), slashExtension],
    [slashExtension],
  )

  const editor = useEditor({
    immediatelyRender: false,
    extensions,
    editorProps: {
      attributes: { class: 'composer-tiptap', role: 'textbox', 'aria-label': tChat('composer.inputAria') },
      handleScrollToSelection(view) {
        return scrollComposerSelectionIntoEditor(view)
      },
      handlePaste(_view, event) {
        const plainOnly = consumePlainPasteIntent()
        const images = collectClipboardImages(event.clipboardData)
        const handledFiles =
          !plainOnly && event.clipboardData?.files?.length
            ? takeDroppedRef.current(event.clipboardData, { allowPlainUriFallback: false, skipImages: true })
            : false
        if (images.length || handledFiles) {
          event.preventDefault()
          if (images.length) addImageFiles(images)
          return true
        }
        const raw = event.clipboardData?.getData('text/plain') ?? ''
        if (plainOnly) return false
        const copiedPicks = readPickClipboard(event.clipboardData, raw)
        if (copiedPicks?.length) {
          event.preventDefault()
          insertLocalPickChipsRef.current(copiedPicks)
          return true
        }
        if (raw.trim().length < COMPOSER_PASTE_PICK_CHARS) return false
        const ref = textPickFromPlain(live.current.route, raw)
        if (!ref) return false
        event.preventDefault()
        insertLocalPickChipsRef.current([ref])
        return true
      },
      handleDrop(_view, event) {
        const hasFiles = [...(event.dataTransfer?.types ?? [])].includes('Files')
        if (takeDroppedRef.current(event.dataTransfer) || hasFiles) {
          event.preventDefault()
          return true
        }
        return false
      },
      handleKeyDown(view, event) {
        if (matchesHotkey(event, 'Mod+Shift+v', { ignoreRepeat: false })) {
          markPlainPasteIntent()
          return false
        }
        const mentionOpen = Boolean(
          typeof document !== 'undefined' && document.querySelector('[data-testid="page-mention"]'),
        )
        const slashState = COMPOSER_SLASH_PLUGIN_KEY.getState(view.state) as { active?: boolean } | undefined
        return handleComposerEditorKeyDown({
          view,
          event,
          mentionOpen,
          slashOpen: Boolean(slashState?.active),
          slashHasItems: live.current.filtered.length > 0,
          hasPendingImages: live.current.pendingImages.length > 0,
          requestSubmit: () => formRef.current?.requestSubmit(),
          popLastImage: () => setPendingImages(popLastPendingImage),
        })
      },
    },
    onCreate: ({ editor: created }) => {
      if (!live.current.embed && isComposerFocusPending()) {
        focusComposerEditor(created)
      }
    },
    onUpdate: ({ editor: ed }) => {
      pickKeysRef.current = syncComposerEditorUpdate({
        editor: ed,
        form: formRef.current,
        picked: live.current.picked,
        pendingImageCount: live.current.pendingImages.length,
        pick: live.current.pick,
        scheduleCanSubmit,
        setExpanded,
        setHasEditorPicks,
        schedulePersistDraft,
      })
    },
  })

  const editorRef = useRef(editor)
  const pickLatestRef = useRef(pick)
  const embedLatestRef = useRef(embed)
  useLayoutEffect(() => {
    editorRef.current = editor
    pickLatestRef.current = pick
    embedLatestRef.current = embed
  })

  useEffect(() => {
    if (embed) return
    return onAppEvent('biu:composer-focus', () => {
      focusComposerEditor(editorRef.current)
    })
  }, [embed])

  useEffect(() => {
    if (embed || !composerEditorReady(editor)) return
    if (isComposerFocusPending()) focusComposerEditor(editor)
  }, [embed, editor])

  useEffect(() => {
    if (!composerEditorReady(editor)) return
    const prevId = activeDraftSessionRef.current
    const switching = Boolean(prevId && prevId !== agentId)
    cancelDraftTimer()
    if (switching && prevId) {
      const prevPacked = serializeComposer(editor)
      if (prevPacked.text.trim()) writeDraft(prevId, prevPacked.text)
      else clearDraft(prevId)
    }
    activeDraftSessionRef.current = agentId
    if (!agentId) return

    const pick = pickLatestRef.current
    const draft = readDraftMap()[agentId]
    // 仅在输入框首次挂载（从其他页面带入 ⌘L 引用）时保留 pick.refs；切换 Agent 时严禁把上一个 Agent 的引用带入新 Agent。
    const keep = !switching ? (pick?.refs.slice() ?? []) : []
    runWithBoolFlag(restoringDraftRef, () => {
      if (!pick?.picking) pick?.clear()
      pickKeysRef.current = new Set()
      if (switching) {
        setPicked([])
        setPendingImages(revokePendingImages)
      }
      if (typeof draft === 'string' && draft) {
        runComposerCommands(editor, (ed) => ed.commands.setContent(jsonFromDraft(draft)))
        const { refs } = serializeComposer(editor)
        setHasEditorPicks(refs.length > 0)
      } else {
        runComposerCommands(editor, (ed) => ed.commands.clearContent())
        setHasEditorPicks(false)
      }
      if (keep.length && !pick?.picking) pick?.addMany(keep)
      pickKeysRef.current = collectPickKeys(editor)
    })
    if (!embedLatestRef.current && isComposerFocusPending()) {
      focusComposerEditor(editor)
    }
  }, [agentId, editor, cancelDraftTimer])

  useEffect(() => {
    if (!composerEditorReady(editor)) return
    const missing = pickRefs.filter((ref) => !pickKeysRef.current.has(pickKey(ref)))
    pickKeysRef.current = new Set(pickRefs.map((item) => pickKey(item)))
    queueMicrotask(() => {
      if (!composerEditorReady(editor)) return
      const stillMissing = missing.filter((ref) => !collectPickKeys(editor).has(pickKey(ref)))
      insertPickChips(editor, stillMissing)
      pickKeysRef.current = collectPickKeys(editor)
      const draft = pick?.takeDraft()
      if (draft?.text) {
        const prefix = serializeComposer(editor).plain.trim() ? ' ' : ''
        editor.chain().focus(undefined, { scrollIntoView: false }).insertContent(`${prefix}${draft.text}`).run()
      }
      const packed = serializeComposer(editor)
      setHasEditorPicks(packed.refs.length > 0)
      scheduleCanSubmit(packed.plain, picked, packed.refs.length, pendingImages.length)
      if (draft?.send) queueMicrotask(() => formRef.current?.requestSubmit())
    })
  }, [pickRefs, editor, picked.length, pendingImages.length])

  const insertLocalPickChips = useCallback((refs: PickRef[], expectedAgentId?: string | null) => {
    if (!refs.length) return
    const currentAgentId = live.current.target.agentId
    if (expectedAgentId && currentAgentId && currentAgentId !== expectedAgentId) {
      // 异步上传期间用户切换了会话：绝不把上一个会话的附件塞进当前会话，改写回原会话草稿
      const prevDraft = readDraftMap()[expectedAgentId] ?? ''
      const formatted = formatPicks(refs)
      if (formatted) {
        writeDraft(expectedAgentId, prevDraft.trim() ? `${prevDraft.trim()} ${formatted}` : formatted)
      }
      return
    }
    const ed = editorRef.current
    if (composerEditorReady(ed)) {
      insertPickChips(ed, refs)
    }
  }, [])

  const takeDroppedFiles = useCallback(
    (
      dt: DataTransfer | null | undefined,
      opts?: { allowPlainUriFallback?: boolean; skipImages?: boolean },
    ) => {
      if (!dt) return false
      const uriList = readDroppedUriList(dt, opts?.allowPlainUriFallback ?? true)
      const files = dt.files
      const paths = collectDroppedFilePaths(files, { uriList })
      const images = opts?.skipImages ? [] : collectImageFiles(files).filter((file) => !fileAbsolutePath(file))
      const uploads = filesNeedingUpload(files)
      if (!paths.length && !images.length && !uploads.length) return false
      if (paths.length) {
        const refs = paths
          .map((path) => filePickFromPath(path, live.current.route))
          .filter((ref): ref is NonNullable<typeof ref> => Boolean(ref))
        if (refs.length) insertLocalPickChips(refs)
      }
      if (images.length) addImageFiles(images)
      if (uploads.length) {
        void (async () => {
          const uploadAgentId = await live.current.target.ensureSession()
          const refs: PickRef[] = []
          for (const file of uploads) {
            const path = await uploadComposerFile(uploadAgentId, file)
            const ref = filePickFromUpload(path, file, live.current.route)
            if (ref) refs.push(ref)
          }
          if (!refs.length) return
          insertLocalPickChips(refs, uploadAgentId)
        })()
      }
      return true
    },
    [addImageFiles, insertLocalPickChips],
  )
  useLayoutEffect(() => {
    insertLocalPickChipsRef.current = insertLocalPickChips
    takeDroppedRef.current = takeDroppedFiles
  })

  function clearInput(opts?: { revokeImages?: boolean }) {
    const shouldRevoke = opts?.revokeImages ?? true
    resetCanSubmit()
    cancelDraftTimer()
    runComposerCommands(editor, (ed) => ed.commands.clearContent(true))
    closeSlash(editor)
    setPicked([])
    setHasEditorPicks(false)
    setPendingImages((prev) => (shouldRevoke ? revokePendingImages(prev) : []))
    pickKeysRef.current = new Set()
    setExpanded(false)
  }

  function onDrop(event: DragEvent<HTMLFormElement>) {
    const hasFiles = [...(event.dataTransfer?.types ?? [])].includes('Files')
    if (takeDroppedFiles(event.dataTransfer) || hasFiles) event.preventDefault()
  }

  const openSlashMenu = useCallback(() => {
    if (!composerEditorReady(editor)) return
    const slashState = COMPOSER_SLASH_PLUGIN_KEY.getState(editor.state) as { active?: boolean } | undefined
    if (slashState?.active) {
      editor.commands.focus(undefined, { scrollIntoView: false })
    } else {
      const { $from } = editor.state.selection
      const before = editor.state.doc.textBetween($from.start(), $from.pos, '\n', '\0')
      const needsSpace = before.length > 0 && !/[\s\0]$/.test(before)
      editor.chain().focus(undefined, { scrollIntoView: false }).insertContent(`${needsSpace ? ' ' : ''}/`).run()
    }
    if (catalog.length === 0) {
      void getChatConfig<{ toolCatalog?: ToolCatalogItem[] }>()
        .then((data) => setCatalog((Array.isArray(data?.toolCatalog) ? data.toolCatalog : []).filter((item) => item?.name)))
        .catch(() => {})
    }
  }, [catalog.length, editor, setCatalog])

  function handleEditInboxItem(item: InboxQueueItem) {
    if (terminalTakeover) return
    void (async () => {
      const ok = await target.dropInboxItem(item.id)
      if (!ok || !composerEditorReady(editor)) return
      runComposerCommands(editor, (ed) => {
        ed.commands.setContent(jsonFromDraft(item.text))
        ed.commands.focus('end', { scrollIntoView: false })
      })
      const packed = serializeComposer(editor)
      scheduleCanSubmit(item.text, picked, Math.max(packed.refs.length, pickRefs.length), pendingImages.length)
    })()
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault()
    // 外部 CLI 终端接管期间硬拦截：禁止 Web 向同一 CLI 会话并发写入
    if (terminalTakeover) return
    if (slash?.open && filtered.length) {
      const item = filtered[activeIndex] ?? filtered[0]
      if (item) pickTool(item.name)
      return
    }
    if (submittingRef.current) return
    cancelCanSubmitTimer()
    const packedEditor = serializeComposer(editor)
    const content = packedEditor.plain.trim()
    // 空回车 + 队列非空：运行中原生模式先走步间 Steer；若已空闲 / ACP / 全部已在 steer 中则直接 flush 立即发送
    if (!content && !picked.length && !packedEditor.refs.length && !pendingImages.length) {
      if (inbox.length) {
        const shouldFlushNow =
          !pending || isAcp || inbox.every((item) => item.kind === 'steer') || !target.steerInbox
        const triggerSend = shouldFlushNow ? () => target.flushInbox() : () => target.steerInbox!()
        submittingRef.current = true
        try {
          await runBoolSafe(() => triggerSend().then(() => undefined))
        } finally {
          submittingRef.current = false
        }
      }
      return
    }

    const submitAgentId = embed ? target.agentId : (sessionView?.get().agentId ?? target.agentId)
    const submittedText = packedEditor.text
    const submittedRefs = packedEditor.refs.slice()
    const submittedJson = composerEditorReady(editor) ? editor.getJSON() : null
    const submittedPicked = picked.slice()
    const submittedImages = pendingImages.slice()
    const submittedPickRefs = pick?.refs.slice() ?? []

    submittingRef.current = true
    // 同步立即清空输入框与待发状态，防止异步入队/发送期间连按回车重复提交
    runWithBoolFlag(restoringDraftRef, () => {
      clearInput({ revokeImages: false })
      pick?.clear()
    })
    if (submitAgentId) {
      clearDraft(submitAgentId)
      cancelDraftTimer()
    }

    try {
      const result = await sendComposerPayload(
        target,
        submittedText,
        submittedPicked,
        submittedImages,
      )
      if (result !== true) {
        /* error 已写入 sessionView；若仍在原会话且用户未输入新内容，则回填草稿与待发附件 */
        const currentId = embed
          ? live.current.target.agentId
          : (sessionView?.get().agentId ?? live.current.target.agentId)
        const currentPacked = serializeComposer(editorRef.current)
        const canRestore =
          currentId === submitAgentId &&
          !currentPacked.plain.trim() &&
          currentPacked.refs.length === 0 &&
          live.current.picked.length === 0 &&
          live.current.pendingImages.length === 0
        if (canRestore) {
          runWithBoolFlag(restoringDraftRef, () => {
            const ed = editorRef.current
            if (composerEditorReady(ed)) {
              if (submittedJson) runComposerCommands(ed, (cur) => cur.commands.setContent(submittedJson))
              else if (submittedText) runComposerCommands(ed, (cur) => cur.commands.setContent(jsonFromDraft(submittedText)))
              pickKeysRef.current = collectPickKeys(ed)
            }
            if (submittedPickRefs.length && pickLatestRef.current && !pickLatestRef.current.picking) {
              pickLatestRef.current.addMany(submittedPickRefs)
            }
            setHasEditorPicks(submittedRefs.length > 0)
            setPicked(submittedPicked)
            setPendingImages(submittedImages)
            scheduleCanSubmit(submittedText, submittedPicked, submittedRefs.length, submittedImages.length)
          })
          if (submitAgentId && submittedText.trim()) writeDraft(submitAgentId, submittedText)
        } else {
          revokePendingImages(submittedImages)
          if (submitAgentId && submittedText.trim() && !readDraftMap()[submitAgentId]) {
            writeDraft(submitAgentId, submittedText)
          }
        }
        return
      }
      revokePendingImages(submittedImages)
      if (!embed && submitAgentId && shouldNavigateToSession(location.pathname, submitAgentId)) {
        navigate(`/agents/${submitAgentId}`)
      }
    } finally {
      submittingRef.current = false
    }
  }

  const modeValues = { thinking, speed, effort: reasoningEffort, context: contextWindow }
  const modeSuffix = modelModeSuffix(modeValues, modelCaps)
  const nativeModelLabel = `${localizeModelLabel(modelOption, locale)}${modeSuffix ? ` · ${modeSuffix}` : ''}`

  useEffect(() => {
    if (!isAcp && nativeModelLabel) {
      writeNativeModelPreview(nativeModelLabel)
    }
  }, [isAcp, nativeModelLabel])

  return (
    <div className="composer-stack" data-biu-ignore>
      {goal && (goal.status === 'pursuing' || goal.status === 'paused') ? (
        <div className={`composer-goal is-${goal.status}`} data-testid="composer-goal">
          <span
            className="composer-goal-mark"
            title={goal.status === 'paused' ? t('composer.goalPaused') : t('composer.goalPursuing')}
            aria-label={goal.status === 'paused' ? t('composer.goalPaused') : t('composer.goalPursuing')}
          >
            <FlagIcon className="size-4" aria-hidden />
          </span>
          <div className="composer-goal-text" title={goal.objective}>{goal.objective}</div>
          <div className="composer-goal-actions">
            {goal.status === 'pursuing' ? (
              <button type="button" className="composer-goal-btn" title={t('composer.pause')} aria-label={t('composer.pauseGoal')} onClick={() => void target.controlGoal('pause')} onMouseDown={(event) => event.preventDefault()}>
                <PauseIcon className="size-4" aria-hidden />
              </button>
            ) : (
              <button type="button" className="composer-goal-btn" title={t('composer.resume')} aria-label={t('composer.resumeGoal')} onClick={() => void target.controlGoal('resume')} onMouseDown={(event) => event.preventDefault()}>
                <PlayIcon className="size-4" aria-hidden />
              </button>
            )}
            <button type="button" className="composer-goal-btn" title={t('composer.clear')} aria-label={t('composer.clearGoal')} onClick={() => void target.controlGoal('clear')} onMouseDown={(event) => event.preventDefault()}>
              <XMarkIcon className="size-4" aria-hidden />
            </button>
          </div>
        </div>
      ) : null}
      {inbox.length > 0 && !terminalTakeover ? (
        <div className="composer-inbox" aria-label={t('composer.queuedAria')}>
          <div className="composer-inbox-head">
            <span>{t('composer.queuedHeader', { count: inbox.length })}</span>
          </div>
          <ul className="composer-inbox-list">
            {inbox.map((item) => {
              const steering = item.kind === 'steer'
              const triggerRowSteer = () => {
                if (terminalTakeover) return
                // 已空闲 / ACP（无步间钩子） / 已在 steer 中再次点击 → 直接 flush 立即发送，永不卡死
                if (steering || !pending || isAcp || !target.steerInbox) {
                  void runBoolSafe(() => target.flushInbox().then(() => undefined))
                  return
                }
                void runBoolSafe(() => target.steerInbox!(item.id).then(() => undefined))
              }
              return (
                <li key={item.id} className={`composer-inbox-item${steering ? ' is-steering' : ''}`} data-inbox-kind={item.kind}>
                  <span className="composer-inbox-text" title={item.text}>{item.text}</span>
                  <div className="composer-inbox-actions">
                    <button
                      type="button"
                      className={`composer-inbox-btn${steering ? ' is-active' : ''}`}
                      data-testid="composer-inbox-steer"
                      title={steering ? t('composer.steerPending') : t('composer.steer')}
                      aria-label={steering ? t('composer.steerPending') : t('composer.steer')}
                      onClick={triggerRowSteer}
                      onMouseDown={(event) => event.preventDefault()}
                    >
                      <ArrowUpIcon className="size-3.5" aria-hidden />
                    </button>
                    <button type="button" className="composer-inbox-btn" title={t('composer.edit')} aria-label={t('composer.editQueued')} onClick={() => handleEditInboxItem(item)}>
                      <PencilSquareIcon className="size-4" aria-hidden />
                    </button>
                    <button type="button" className="composer-inbox-btn" title={t('composer.delete')} aria-label={t('composer.deleteQueued')} onClick={() => void target.dropInboxItem(item.id)}>
                      <XMarkIcon className="size-4" aria-hidden />
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}

      {terminalTakeover ? (
        <div
          className="composer-pill is-takeover"
          role="status"
          aria-disabled="true"
          data-testid="composer-takeover"
          data-cli-id={terminalTakeover.cliId}
        >
          <div className="composer-pill-row">
            <span className="composer-plus is-disabled" aria-hidden>
              <AcpCliIcon preset={terminalTakeover.cliId} size={14} />
            </span>
            <div className="composer-editor">
              <div className="composer-tiptap composer-takeover-placeholder" title={t('composer.takeoverHint')}>
                {t('composer.takeoverTitle', { cli: terminalTakeover.cliLabel })}
              </div>
            </div>
            <div className="composer-pill-right">
              <button
                type="button"
                className="composer-takeover-action is-focus"
                data-testid="composer-takeover-focus"
                onClick={() =>
                  emitAppEvent('biu:focus-terminal-tab', {
                    paneId: terminalTakeover.paneId,
                  })
                }
              >
                {t('composer.takeoverOpenTerminal')}
              </button>
              <button
                type="button"
                className="composer-takeover-action is-release"
                data-testid="composer-takeover-release"
                onClick={() => setReleaseConfirmOpen(true)}
              >
                {t('composer.takeoverRelease')}
              </button>
            </div>
          </div>
        </div>
      ) : (
      <form
        ref={formRef}
        className={`composer-pill${expanded ? ' is-expanded' : ''}${hasEditorPicks || pickRefs.length || picked.length || pendingImages.length ? ' has-chips' : ''}`}
        onSubmit={onSubmit}
        onDragOver={handleComposerFormDragOver}
        onDrop={onDrop}
      >
        <ComposerSlashMenu
          slash={slash}
          filtered={filtered}
          activeIndex={activeIndex}
          keyboardNavSeq={keyboardNavSeq}
          anchorRef={formRef}
          onHoverIndex={setActiveIndex}
          onPickTool={pickTool}
        />
        <ComposerToolChips
          picked={picked}
          onRemove={(name) => {
            setPicked((prev) => {
              const next = prev.filter((item) => item !== name)
              const packed = serializeComposer(editor)
              scheduleCanSubmit(packed.plain, next, packed.refs.length)
              return next
            })
          }}
        />
        <ComposerPendingImages
          images={pendingImages}
          onRemove={(index) => setPendingImages((prev) => removePendingImageAt(prev, index))}
        />

        <div className="composer-pill-row">
          <ComposerPlusButton onClick={openSlashMenu} />
          <div className="composer-editor">
            {composerEditorReady(editor) ? (
              <EditorContent editor={editor} />
            ) : (
              <div className="composer-tiptap" data-testid="composer-pending" />
            )}
          </div>
          <div className="composer-pill-right">
            <div className="composer-model">
              <button
                type="button"
                className={`composer-model-trigger${isAcp ? ' is-acp' : ''}`}
                aria-haspopup="listbox"
                aria-expanded={modelOpen}
                disabled={modelBusy || acpBusy}
                title={t('composer.selectModel')}
                data-testid="composer-model-trigger"
                onClick={() => setModelOpen((open) => !open)}
              >
                {isAcp ? (
                  <AcpCliIcon preset={activeAcp?.preset} command={activeAcp?.command} size={14} />
                ) : (
                  <BiuOfficialAvatar size={14} className="shrink-0" />
                )}
                <span className="composer-model-label">
                  {isAcp
                    ? (acpModelName || acpLabel)
                    : nativeModelLabel}
                </span>
                <ChevronDownIcon className="size-3.5" />
              </button>
              {modelOpen ? (
                <HeadlessDismiss
                  onDismiss={() => setModelOpen(false)}
                  inside={(node) =>
                    Boolean(
                      node instanceof Element
                        ? node.closest('.composer-model, .composer-model-flyout, .biu-confirm-overlay, .biu-confirm-dialog')
                        : null,
                    )
                  }
                >
                  <ComposerModelMenu
                    models={allModels.filter((m) => modelProviders?.[m.endpointId])}
                    current={modelOption}
                    endpointLabels={endpointLabels}
                    mode={modeValues}
                    capabilities={modelCaps}
                    disabled={modelBusy || acpBusy}
                    acpSupported={acpSupported}
                    acpPresets={acpPresets}
                    activeAcp={activeAcp}
                    acpModels={acpModels}
                    acpModelsLoading={acpModelsLoading}
                    approvalMode={approvalMode}
                    onSelect={(option) => {
                      setModelOpen(false)
                      return (async () => {
                        if (agentId && (isAcp || terminalBinding)) {
                          await switchAgentEngine(agentId, {
                            kind: 'native',
                            provider:
                              option.provider === 'deepseek' ||
                              option.provider === 'openai' ||
                              option.provider === 'anthropic'
                                ? option.provider
                                : undefined,
                            model: option.model,
                          }).catch(() => undefined)
                        }
                        await selectModel(option)
                      })()
                    }}
                    onSelectAcp={(preset) => {
                      setModelOpen(false)
                      return selectAcpPreset(preset)
                    }}
                    onSelectNative={() => {
                      setModelOpen(false)
                      return switchToNative()
                    }}
                    onSelectAcpModel={(modelId) => {
                      setModelOpen(false)
                      void selectAcpSubModel(modelId)
                    }}
                    onSelectAcpConfigOption={(configId, value) => {
                      void selectAcpConfigOption(configId, value)
                    }}
                    onToggleApprovalMode={() => void toggleApprovalMode()}
                    projectPath={activeSession?.project?.path?.trim() || undefined}
                    agentId={agentId}
                    agentTitle={activeSession?.title}
                    onOpenCliTerminal={(cliId, mode, title, initialCommand, targetAgentId) => {
                      setModelOpen(false)
                      const resolvedAgentId =
                        mode === 'interactive' ? (targetAgentId ?? agentId)?.trim() || undefined : undefined
                      const cwd = activeSession?.project?.path?.trim() || undefined
                      if (mode === 'interactive' && resolvedAgentId && cliId && cliId !== 'biu') {
                        return switchAgentEngine(resolvedAgentId, {
                          kind: 'terminal-cli',
                          cliId,
                          ...(cwd ? { cwd } : {}),
                          ...(title ? { title } : {}),
                        })
                          .then((res) => {
                            emitAppEvent('biu:open-terminal-tab', {
                              cliId,
                              mode,
                              cwd,
                              title,
                              agentId: resolvedAgentId,
                              ...(res.terminalSessionId ? { terminalSessionId: res.terminalSessionId } : {}),
                            })
                          })
                          .catch(() => undefined)
                      }
                      emitAppEvent('biu:open-terminal-tab', {
                        cliId,
                        mode,
                        cwd,
                        title,
                        initialCommand,
                        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
                      })
                    }}
                    onMode={(next) => void patchModelMode(next)}
                    onAddModels={openModelConfig}
                  />
                </HeadlessDismiss>
              ) : null}
            </div>
            <ComposerSubmitButtons
              pending={pending}
              canSubmit={canSubmit}
              inbox={inbox}
              onCancel={() => void target.cancel()}
            />
          </div>
        </div>
      </form>
      )}
      <ModelConfigDialog open={configOpen} onClose={() => setConfigOpen(false)} />
      {releaseConfirmOpen && terminalTakeover ? (
        <ConfirmDialog
          testId="composer-takeover-release-confirm"
          danger
          confirmDisabled={releasingTakeover}
          title={t('composer.takeoverReleaseConfirmTitle')}
          message={
            takeoverAgentRunning
              ? t('composer.takeoverReleaseConfirmMessageWorking', { cli: terminalTakeover.cliLabel })
              : t('composer.takeoverReleaseConfirmMessage', { cli: terminalTakeover.cliLabel })
          }
          confirmLabel={t('composer.takeoverReleaseConfirmAction')}
          onCancel={() => {
            if (releasingTakeover) return
            setReleaseConfirmOpen(false)
          }}
          onConfirm={() => {
            if (releasingTakeover) return
            const targetId = terminalTakeover.agentId
            setReleasingTakeover(true)
            void switchAgentEngine(targetId, { kind: 'release-terminal' })
              .catch(() => undefined)
              .finally(() => {
                setReleasingTakeover(false)
                setReleaseConfirmOpen(false)
              })
          }}
        />
      ) : null}
    </div>
  )
})
