import { useEffect, type MutableRefObject, type RefObject } from 'react'
import type { Editor } from '@tiptap/react'
import { runWithBoolFlag } from '@biu/biu-ui/composer-dom'
import {
  COMPOSER_LINE_PX,
  collectPickKeys,
  composerEditorReady,
  editorWrapsInCompactRow,
  insertPickChips,
  runComposerCommands,
} from '@biu/core-chat/composer-tiptap'
import { pickKey, usePickState, type PickService } from '@biu/core-pick/web'
import { focusComposerEditor, isComposerFocusPending } from '@biu/web-app-shell/chat-overlay'
import { onAppEvent } from '@biu/web-client/app-events'
import {
  CHANNEL_MENTION_PLUGIN_KEY,
  clearChannelDraft,
  exitSuggestion,
  readChannelDraft,
  serializeChannelComposer,
  writeChannelDraft,
} from '../channel-composer-tiptap.ts'

export type ComposerLiveState = {
  channelId: string
  route: string
  pick?: PickService
  embed: boolean
  attachmentsCount: number
  hasExternalChips: boolean
  uploadFiles: (files: FileList | File[]) => Promise<void>
  removeLastAttachment: () => void
}

export function useComposerLifecycle({
  editor,
  editorRef,
  formRef,
  draftKey,
  embed,
  pick,
  pickKeysRef,
  activeDraftChannelRef,
  restoringDraftRef,
  liveRef,
  attachmentsCount,
  hasExternalChips,
  scheduleCanSubmit,
  cancelSubmitDebounce,
  flushDraftTimer,
  setEditorHasChips,
  setExpanded,
  resetAttachments,
  clearMentionSession,
}: {
  editor: Editor | null
  editorRef: MutableRefObject<Editor | null>
  formRef: RefObject<HTMLFormElement | null>
  draftKey: string
  embed: boolean
  pick?: PickService
  pickKeysRef: MutableRefObject<Set<string>>
  activeDraftChannelRef: MutableRefObject<string | null>
  restoringDraftRef: MutableRefObject<boolean>
  liveRef: MutableRefObject<ComposerLiveState>
  attachmentsCount: number
  hasExternalChips: boolean
  scheduleCanSubmit: (hasTextOrChips: boolean, attachmentCount: number, immediate?: boolean) => void
  cancelSubmitDebounce: () => void
  flushDraftTimer: () => void
  setEditorHasChips: (hasChips: boolean) => void
  setExpanded: (expanded: boolean) => void
  resetAttachments: (resetUploading?: boolean) => void
  clearMentionSession: () => void
}) {
  const { refs: pickRefs } = usePickState(embed ? (pick ?? null) : pick)

  // 响应全局聚焦事件
  useEffect(() => {
    if (embed) return
    const onFocus = () => {
      focusComposerEditor(editorRef.current)
    }
    return onAppEvent('biu:composer-focus', onFocus)
  }, [embed, editorRef])

  useEffect(() => {
    if (embed || !composerEditorReady(editor)) return
    if (isComposerFocusPending()) {
      focusComposerEditor(editor)
    }
  }, [embed, editor])

  // 卸载清理定时器
  useEffect(
    () => () => {
      cancelSubmitDebounce()
      flushDraftTimer()
    },
    [cancelSubmitDebounce, flushDraftTimer],
  )

  // 同步外部附件/引用状态对提交按钮和展开态的影响
  useEffect(() => {
    const packed = serializeChannelComposer(editorRef.current)
    const hasContent = Boolean(packed.plain.trim()) || packed.hasChips
    scheduleCanSubmit(hasContent, attachmentsCount, true)
    if (hasExternalChips || packed.plain.includes('\n') || packed.hasChips) {
      setExpanded(true)
    } else if (composerEditorReady(editorRef.current)) {
      const el = editorRef.current.view.dom
      const form = formRef.current
      const wraps = form ? editorWrapsInCompactRow(form, el) : el.scrollHeight > COMPOSER_LINE_PX + 4
      setExpanded(wraps)
    }
  }, [attachmentsCount, editorRef, formRef, hasExternalChips, scheduleCanSubmit, setExpanded])

  // 按 draftKey（频道或子话题）隔离并持久化草稿（含 @ 芯片与 Pick 芯片）
  useEffect(() => {
    if (!composerEditorReady(editor)) return
    const prevId = activeDraftChannelRef.current
    const switching = Boolean(prevId && prevId !== draftKey)
    flushDraftTimer()
    if (switching && prevId) {
      const prevPacked = serializeChannelComposer(editor)
      if (prevPacked.text.trim() || prevPacked.hasChips) {
        writeChannelDraft(prevId, editor.getJSON())
      } else {
        clearChannelDraft(prevId)
      }
    }
    activeDraftChannelRef.current = draftKey
    if (!draftKey) return

    const draft = readChannelDraft(draftKey)
    const currentPick = liveRef.current.pick
    const keep = !switching ? (currentPick?.refs.slice() ?? []) : []
    runWithBoolFlag(restoringDraftRef, () => {
      if (!currentPick?.picking) currentPick?.clear()
      pickKeysRef.current = new Set()
      if (switching) {
        resetAttachments(true)
        exitSuggestion(editor.view, CHANNEL_MENTION_PLUGIN_KEY)
        clearMentionSession()
      }
      if (draft) {
        runComposerCommands(editor, (ed) => ed.commands.setContent(draft))
        const { refs } = serializeChannelComposer(editor)
        if (refs.length) currentPick?.addMany(refs)
      } else {
        runComposerCommands(editor, (ed) => ed.commands.clearContent())
      }
      if (keep.length && !currentPick?.picking) currentPick?.addMany(keep)
      pickKeysRef.current = collectPickKeys(editor)
    })

    const restored = serializeChannelComposer(editor)
    setEditorHasChips(restored.hasChips)
    scheduleCanSubmit(
      Boolean(restored.plain.trim()) || restored.hasChips,
      switching ? 0 : liveRef.current.attachmentsCount,
      true,
    )
    setExpanded(restored.plain.includes('\n') || restored.hasChips)
    if (!liveRef.current.embed && isComposerFocusPending()) {
      focusComposerEditor(editor)
    }
  }, [
    activeDraftChannelRef,
    clearMentionSession,
    draftKey,
    editor,
    flushDraftTimer,
    liveRef,
    pickKeysRef,
    resetAttachments,
    restoringDraftRef,
    scheduleCanSubmit,
    setEditorHasChips,
    setExpanded,
  ])

  // 同步全局 ⌘L Pick 拾取芯片进入编辑器
  useEffect(() => {
    if (!composerEditorReady(editor)) return
    const missing = pickRefs.filter((r) => !pickKeysRef.current.has(pickKey(r)))
    const nextKeys = new Set(pickRefs.map((item) => pickKey(item)))
    pickKeysRef.current = nextKeys
    queueMicrotask(() => {
      if (!composerEditorReady(editor)) return
      const stillMissing = missing.filter((r) => !collectPickKeys(editor).has(pickKey(r)))
      if (stillMissing.length) insertPickChips(editor, stillMissing)
      pickKeysRef.current = collectPickKeys(editor)
      const draft = pick?.takeDraft()
      if (draft?.text) {
        const prefix = serializeChannelComposer(editor).plain.trim() ? ' ' : ''
        editor.chain().focus().insertContent(`${prefix}${draft.text}`).run()
      }
      const packed = serializeChannelComposer(editor)
      setEditorHasChips(packed.hasChips)
      scheduleCanSubmit(Boolean(packed.plain.trim()) || packed.hasChips, liveRef.current.attachmentsCount, true)
      if (draft?.send) queueMicrotask(() => formRef.current?.requestSubmit())
    })
  }, [editor, formRef, liveRef, pick, pickKeysRef, pickRefs, scheduleCanSubmit, setEditorHasChips])
}
