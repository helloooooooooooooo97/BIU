import { useCallback, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react'
import { useLocation } from 'react-router-dom'
import { useEditor, type Editor } from '@tiptap/react'
import { matchesHotkey } from '@biu/biu-ui/hotkeys'
import {
  COMPOSER_LINE_PX,
  COMPOSER_PASTE_PICK_CHARS,
  composerEditorReady,
  editorWrapsInCompactRow,
  insertPickChips,
  runComposerCommands,
} from '@biu/core-chat/composer-tiptap'
import {
  consumePlainPasteIntent,
  markPlainPasteIntent,
  pickKey,
  readPickClipboard,
  textPickFromPlain,
  type PickService,
} from '@biu/core-pick/web'
import { useT } from '@biu/public-i18n/react'
import { focusComposerEditor, isComposerFocusPending } from '@biu/web-app-shell/chat-overlay'
import {
  CHANNEL_MENTION_PLUGIN_KEY,
  clearChannelDraft,
  exitSuggestion,
  isChannelEditorEmpty,
  serializeChannelComposer,
  writeChannelDraft,
} from '../channel-composer-tiptap.ts'
import { notifyChannelTyping } from '../channel-store.ts'
import { CHANNELS_I18N_NS } from '../locales/index.ts'
import {
  DRAFT_DEBOUNCE_MS,
  INPUT_DEBOUNCE_MS,
  collectClipboardFiles,
  type ChannelComposerBundle,
  type UnifiedMentionOption,
} from './types-and-helpers.ts'
import { useComposerLifecycle, type ComposerLiveState } from './use-composer-lifecycle.ts'

export function useComposerEditor({
  channelId,
  draftKey,
  embed,
  editorBundle,
  editorRef,
  formRef,
  pick,
  pickKeysRef,
  attachmentsCount,
  hasExternalChips,
  allMentionOptions,
  uploadFiles,
  removeLastAttachment,
  resetAttachments,
  clearMentionSession,
}: {
  channelId: string
  draftKey: string
  embed: boolean
  editorBundle: ChannelComposerBundle
  editorRef: MutableRefObject<Editor | null>
  formRef: RefObject<HTMLFormElement | null>
  pick?: PickService
  pickKeysRef: MutableRefObject<Set<string>>
  attachmentsCount: number
  hasExternalChips: boolean
  allMentionOptions: UnifiedMentionOption[]
  uploadFiles: (files: FileList | File[]) => Promise<void>
  removeLastAttachment: () => void
  resetAttachments: (resetUploading?: boolean) => void
  clearMentionSession: () => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  const location = useLocation()
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeDraftChannelRef = useRef<string | null>(null)
  const restoringDraftRef = useRef(false)
  const lastTypingSentRef = useRef(0)
  const canSubmitRef = useRef(false)

  const [canSubmit, setCanSubmit] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [editorHasChips, setEditorHasChips] = useState(false)

  const cancelSubmitDebounce = useCallback(() => {
    if (debounceRef.current != null) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
  }, [])

  const scheduleCanSubmit = useCallback(
    (hasTextOrChips: boolean, attachmentCount: number, immediate = false) => {
      const next = hasTextOrChips || attachmentCount > 0
      cancelSubmitDebounce()
      if (immediate || next === canSubmitRef.current) {
        canSubmitRef.current = next
        setCanSubmit(next)
        return
      }
      debounceRef.current = setTimeout(() => {
        debounceRef.current = null
        canSubmitRef.current = next
        setCanSubmit(next)
      }, INPUT_DEBOUNCE_MS)
    },
    [cancelSubmitDebounce],
  )

  const flushDraftTimer = useCallback(() => {
    if (draftTimerRef.current != null) {
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
  }, [])

  const live = useRef<ComposerLiveState & { allMentionOptions: UnifiedMentionOption[] }>({
    channelId,
    route: location.pathname,
    pick,
    embed,
    attachmentsCount,
    hasExternalChips,
    allMentionOptions,
    uploadFiles,
    removeLastAttachment,
  })
  useLayoutEffect(() => {
    live.current = {
      channelId,
      route: location.pathname,
      pick,
      embed,
      attachmentsCount,
      hasExternalChips,
      allMentionOptions,
      uploadFiles,
      removeLastAttachment,
    }
  })

  const editor = useEditor({
    immediatelyRender: false,
    extensions: editorBundle.extensions,
    editorProps: {
      attributes: {
        class: 'composer-tiptap',
        role: 'textbox',
        'aria-label': t('composer.inputAria'),
        'data-testid': 'channel-composer-input',
      },
      handlePaste(_view, event) {
        const plainOnly = consumePlainPasteIntent()
        const files = collectClipboardFiles(event.clipboardData)
        if (files.length > 0) {
          event.preventDefault()
          void live.current.uploadFiles(files)
          return true
        }
        const raw = event.clipboardData?.getData('text/plain') ?? ''
        if (plainOnly) return false
        const copiedPicks = readPickClipboard(event.clipboardData, raw)
        if (copiedPicks?.length) {
          event.preventDefault()
          if (editorRef.current) {
            insertPickChips(editorRef.current, copiedPicks)
          } else if (live.current.pick) {
            live.current.pick.addMany(copiedPicks)
          }
          return true
        }
        if (raw.trim().length < COMPOSER_PASTE_PICK_CHARS) return false
        const ref = textPickFromPlain(live.current.route, raw)
        if (!ref) return false
        event.preventDefault()
        if (live.current.pick) {
          live.current.pick.add(ref)
        } else if (editorRef.current) {
          insertPickChips(editorRef.current, [ref])
        }
        return true
      },
      handleDrop(_view, event) {
        const files = event.dataTransfer?.files
        if (files && files.length > 0) {
          event.preventDefault()
          void live.current.uploadFiles(files)
          return true
        }
        return false
      },
      handleKeyDown(view, event) {
        if (matchesHotkey(event, 'Mod+Shift+v', { ignoreRepeat: false })) {
          markPlainPasteIntent()
          return false
        }
        const mentionPluginState = CHANNEL_MENTION_PLUGIN_KEY.getState(view.state) as
          | { active?: boolean }
          | undefined
        if (mentionPluginState?.active) {
          if (event.key === 'Escape') return false
          if (
            live.current.allMentionOptions.length > 0 &&
            (event.key === 'ArrowDown' ||
              event.key === 'ArrowUp' ||
              event.key === 'Tab' ||
              (event.key === 'Enter' && !event.shiftKey))
          ) {
            return false
          }
        }
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
          event.preventDefault()
          formRef.current?.requestSubmit()
          return true
        }
        if (
          (event.key === 'Backspace' || event.key === 'Delete') &&
          live.current.attachmentsCount > 0 &&
          isChannelEditorEmpty(editorRef.current)
        ) {
          event.preventDefault()
          live.current.removeLastAttachment()
          return true
        }
        return false
      },
    },
    onCreate: ({ editor: created }) => {
      if (!embed && isComposerFocusPending()) {
        focusComposerEditor(created)
      }
    },
    onUpdate: ({ editor: ed }) => {
      const packed = serializeChannelComposer(ed)
      const hasContent = Boolean(packed.plain.trim()) || packed.hasChips
      setEditorHasChips(packed.hasChips)
      scheduleCanSubmit(hasContent, live.current.attachmentsCount)

      const forcedExpanded =
        packed.plain.includes('\n') || packed.hasChips || live.current.hasExternalChips
      if (forcedExpanded) {
        setExpanded(true)
      } else {
        const el = ed.view.dom
        const form = formRef.current
        const wraps = form ? editorWrapsInCompactRow(form, el) : el.scrollHeight > COMPOSER_LINE_PX + 4
        setExpanded(wraps)
      }

      if (!restoringDraftRef.current) {
        const targetChannel = activeDraftChannelRef.current ?? live.current.channelId
        if (targetChannel) {
          if (draftTimerRef.current != null) clearTimeout(draftTimerRef.current)
          draftTimerRef.current = setTimeout(() => {
            draftTimerRef.current = null
            if (!composerEditorReady(ed)) return
            if (activeDraftChannelRef.current && activeDraftChannelRef.current !== targetChannel) return
            if (hasContent) writeChannelDraft(targetChannel, ed.getJSON())
            else clearChannelDraft(targetChannel)
          }, DRAFT_DEBOUNCE_MS)
        }
        if (packed.plain.trim() && Date.now() - lastTypingSentRef.current > 2500) {
          lastTypingSentRef.current = Date.now()
          void notifyChannelTyping(live.current.channelId)
        }
      }

      const liveKeys = new Set(packed.refs.map((ref) => pickKey(ref)))
      for (const r of live.current.pick?.refs ?? []) {
        const key = pickKey(r)
        if (!liveKeys.has(key)) live.current.pick?.remove(key)
      }
      pickKeysRef.current = liveKeys
    },
  })

  useLayoutEffect(() => {
    editorRef.current = editor
  }, [editor, editorRef])

  useComposerLifecycle({
    editor,
    editorRef,
    formRef,
    draftKey,
    embed,
    pick,
    pickKeysRef,
    activeDraftChannelRef,
    restoringDraftRef,
    liveRef: live,
    attachmentsCount,
    hasExternalChips,
    scheduleCanSubmit,
    cancelSubmitDebounce,
    flushDraftTimer,
    setEditorHasChips,
    setExpanded,
    resetAttachments,
    clearMentionSession,
  })

  const setText = useCallback(
    (rawText: string) => {
      const ed = editorRef.current
      if (!ed) return
      const lines = String(rawText ?? '').split(/\r?\n/)
      const doc = {
        type: 'doc',
        content: lines.map((line) => ({
          type: 'paragraph',
          ...(line ? { content: [{ type: 'text', text: line }] } : {}),
        })),
      }
      runComposerCommands(ed, (inner) => inner.commands.setContent(doc))
      focusComposerEditor(ed)
    },
    [editorRef],
  )

  const clearEditorInput = useCallback(() => {
    cancelSubmitDebounce()
    flushDraftTimer()
    runComposerCommands(editorRef.current, (ed) => {
      ed.commands.clearContent(true)
      exitSuggestion(ed.view, CHANNEL_MENTION_PLUGIN_KEY)
    })
    clearChannelDraft(draftKey)
    pick?.clear()
    pickKeysRef.current = new Set()
    canSubmitRef.current = false
    setCanSubmit(false)
    setEditorHasChips(false)
    setExpanded(false)
  }, [cancelSubmitDebounce, draftKey, editorRef, flushDraftTimer, pick, pickKeysRef])

  return {
    editor,
    canSubmit,
    expanded,
    editorHasChips,
    setText,
    clearEditorInput,
    cancelSubmitDebounce,
  }
}
