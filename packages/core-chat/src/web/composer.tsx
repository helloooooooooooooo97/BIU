import { readStorageString, writeStorageString } from '@biu/biu-ui/client-storage'
import { apiFetch } from '@biu/biu-ui/api-client'
import { onAppEvent, onAppEvents } from '@biu/biu-ui/app-events'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react'
import { ArrowUpIcon, ChevronDownIcon, FlagIcon, PauseIcon, PencilSquareIcon, PlayIcon, PlusIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { useLocation, useNavigate } from 'react-router-dom'
import { EditorContent, useEditor } from '@tiptap/react'
import Placeholder from '@tiptap/extension-placeholder'
import type { SlotProps } from '@biu/web-slots'
import { bindSessionView, useSessionViewValue, type InboxQueueItem, type SessionViewService } from '@biu/web-session-view'

function runWithBoolFlag(flagRef: { current: boolean }, fn: () => void) {
  flagRef.current = true
  try {
    fn()
  } finally {
    flagRef.current = false
  }
}

async function runAsyncFinally(task: () => Promise<void>, onFinally: () => void) {
  try {
    await task()
  } finally {
    onFinally()
  }
}

function readDroppedUriList(dt: DataTransfer): string {
  try {
    return dt.getData('text/uri-list') || dt.getData('text/plain') || ''
  } catch {
    return ''
  }
}

async function runBoolSafe(task: () => Promise<void>): Promise<boolean> {
  try {
    await task()
    return true
  } catch {
    return false
  }
}
import type { SessionGoal } from '@biu/type-session'
import {
  consumePlainPasteIntent,
  filePickFromPath,
  isPlainPasteHotkey,
  markPlainPasteIntent,
  pickKey,
  readPickClipboard,
  textPickFromPlain,
  usePickState,
  type PickService,
} from '@biu/core-pick/web'
import { HeadlessDismiss } from '@biu/biu-ui'
import { composerDocExtensions } from './composer-kit.ts'
import {
  COMPOSER_LINE_PX,
  COMPOSER_PASTE_PICK_CHARS,
  collectPickKeys,
  deletePlainRange,
  editorCaretPlain,
  editorWrapsInCompactRow,
  insertPickChips,
  jsonFromDraft,
  composerEditorReady,
  runComposerCommands,
  serializeComposer,
} from './composer-tiptap.ts'
import { ModelConfigDialog } from './model-config-dialog.tsx'
import { modelModeSuffix } from './model-mode.tsx'
import { ComposerModelMenu } from './composer-model-menu.tsx'
import type { ContextWindow, ModelCapabilities, ModelModeValues, ReasoningEffort, SpeedMode, ThinkingMode } from '../shared/model-catalog.ts'
import { EFFORT_KNOB, THINKING_KNOB } from '../shared/model-catalog.ts'
import { ImageThumbs } from './image-thumbs.tsx'
import { collectClipboardImages, collectImageFiles } from './clipboard-images.ts'
import { collectDroppedFilePaths, fileAbsolutePath } from './drop-file-paths.ts'
import { filePickFromUpload, filesNeedingUpload, uploadComposerFile } from './upload-composer-file.ts'
import { focusComposerEditor, isComposerFocusPending } from '@biu/web-app-shell/chat-overlay'
import { shouldNavigateToSession } from './composer-nav.ts'
import { getChatConfig } from './chat-config.ts'

/** 按键不驱动受控 value；仅防抖更新发送按钮可用态，避免每个字符打穿 React 渲染。 */
const INPUT_DEBOUNCE_MS = 120

export { COMPOSER_PASTE_PICK_CHARS }

/** 草稿持久化：跟随 session 存 localStorage，停止输入该时长后写入。草稿内容完整保存、完整恢复，不限制长度。 */
const DRAFT_KEY = 'chat.draft'
const DRAFT_DEBOUNCE_MS = 300
const MAX_DRAFT_ENTRIES = 30

function readDraftMap(): Record<string, string> {
  try {
    const raw = readStorageString(DRAFT_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') out[k] = v
      }
      return out
    }
  } catch {
    /* 忽略：localStorage 不可用则静默降级，不影响输入 */
  }
  return {}
}

function writeDraft(sessionId: string, text: string) {
  try {
    const map = readDraftMap()
    delete map[sessionId]
    map[sessionId] = text
    const keys = Object.keys(map)
    if (keys.length > MAX_DRAFT_ENTRIES) {
      for (const stale of keys.slice(0, keys.length - MAX_DRAFT_ENTRIES)) {
        delete map[stale]
      }
    }
    writeStorageString(DRAFT_KEY, JSON.stringify(map))
  } catch {
    /* 忽略：localStorage 不可用则静默降级，不影响输入 */
  }
}

function clearDraft(sessionId: string) {
  try {
    const map = readDraftMap()
    if (!(sessionId in map)) return
    delete map[sessionId]
    writeStorageString(DRAFT_KEY, JSON.stringify(map))
  } catch {
    /* ignore */
  }
}

const MAX_PENDING_IMAGES = 6

type PendingImage = { id: string; name: string; mime: string; previewUrl: string; file: File }

function readFileDataUrl(file: File): Promise<{ name: string; mime: string; url: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('read image failed'))
    reader.onload = () => {
      resolve({
        name: file.name || 'image.png',
        mime: file.type || 'image/png',
        url: String(reader.result ?? ''),
      })
    }
    reader.readAsDataURL(file)
  })
}
type ChatProvider = 'deepseek' | 'openai' | 'anthropic'

type ModelOption = {
  id: string
  label: string
  provider: ChatProvider
  endpointId: string
  model: string
  note?: string
}

type ToolCatalogItem = { name: string; description: string }

type SlashState = {
  open: boolean
  query: string
  start: number
  end: number
}

function readSlashAtCursor(value: string, cursor: number): SlashState | null {
  const before = value.slice(0, cursor)
  const match = /(?:^|\s)\/([^\s/]*)$/.exec(before)
  if (!match) return null
  const token = match[1] ?? ''
  const start = before.length - token.length - 1
  return { open: true, query: token, start, end: cursor }
}

function matchModelOption(catalog: ModelOption[], provider: string, model: string): ModelOption {
  return (
    catalog.find((item) => item.provider === provider && item.model === model) ??
    catalog.find((item) => item.model === model) ?? {
      id: `${provider}:${model}`,
      label: model,
      provider: (provider as ChatProvider) ?? 'deepseek',
      endpointId: provider || 'deepseek',
      model,
    }
  )
}

export type ChatComposerTarget = {
  sessionId: string | null
  pending: boolean
  inbox: InboxQueueItem[]
  goal?: SessionGoal
  send: (
    text: string,
    kind?: 'wake' | 'inject',
    extraTools?: string[],
    images?: Array<{ name: string; mime: string; url: string }>,
  ) => Promise<void>
  cancel: () => Promise<void>
  flushInbox: () => Promise<boolean | void>
  dropInboxItem: (itemId: string) => Promise<boolean>
  controlGoal: (action: 'pause' | 'resume' | 'clear') => Promise<void>
  ensureSession: () => Promise<string>
}

export const EmbeddedChatComposer = memo(function EmbeddedChatComposer({
  target,
  embed = true,
}: {
  target: ChatComposerTarget
  embed?: boolean
}) {
  return <ChatComposerCore embed={embed} target={target} />
})

export const ChatComposer = memo(function ChatComposer(props: SlotProps) {
  return <BoundChatComposer {...props} />
})

const BoundChatComposer = memo(function BoundChatComposer(props: SlotProps) {
  const useSessionView = props.useSessionView as ReturnType<typeof bindSessionView>
  const sessionView = props.sessionView as SessionViewService
  const sessionSource = sessionView ?? useSessionView
  const pending = useSessionViewValue(sessionSource, (state) => state.pending)
  const inbox = useSessionViewValue(sessionSource, (state) => state.inbox)
  const sessionId = useSessionViewValue(sessionSource, (state) => state.sessionId)
  const goal = useSessionViewValue(sessionSource, (state) => state.sessions.find((item) => item.id === state.sessionId)?.goal)
  const target = useMemo<ChatComposerTarget>(
    () => ({
      sessionId,
      pending,
      inbox,
      goal,
      send: (text, kind, extraTools, images) => sessionView.send(text, kind, extraTools, images),
      cancel: () => sessionView.cancel(),
      flushInbox: () => sessionView.flushInbox(),
      dropInboxItem: (itemId) => sessionView.dropInboxItem(itemId),
      controlGoal: (action) => sessionView.controlGoal(action),
      ensureSession: () => sessionView.ensureSession(),
    }),
    [goal, inbox, pending, sessionId, sessionView],
  )
  return (
    <ChatComposerCore
      embed={false}
      target={target}
      pick={props.pick as PickService | undefined}
      sessionView={sessionView}
    />
  )
})

const ChatComposerCore = memo(function ChatComposerCore({
  embed,
  target,
  pick,
  sessionView,
}: {
  embed: boolean
  target: ChatComposerTarget
  pick?: PickService
  sessionView?: SessionViewService
}) {
  const formRef = useRef<HTMLFormElement>(null)
  const pickKeysRef = useRef(new Set<string>())
  const pendingRef = useRef(false)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeDraftSessionRef = useRef<string | null>(null)
  const restoringDraftRef = useRef(false)
  const canSubmitRef = useRef(false)
  const [canSubmit, setCanSubmit] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [catalog, setCatalog] = useState<ToolCatalogItem[]>([])
  const [picked, setPicked] = useState<string[]>([])
  const [slash, setSlash] = useState<SlashState | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const slashMenuRef = useRef<HTMLDivElement>(null)
  const slashKeyboardNavRef = useRef(false)
  const [modelOpen, setModelOpen] = useState(false)
  const [modelOption, setModelOption] = useState<ModelOption>({
    id: 'deepseek-flash',
    label: 'DeepSeek Flash',
    provider: 'deepseek',
    endpointId: 'deepseek',
    model: 'deepseek-v4-flash',
  })
  const [modelBusy, setModelBusy] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)
  const [thinking, setThinking] = useState<ThinkingMode>('disabled')
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('max')
  const [contextWindow, setContextWindow] = useState<ContextWindow>('200k')
  const [speed, setSpeed] = useState<SpeedMode>('slow')
  const [modelCaps, setModelCaps] = useState<ModelCapabilities>({ knobs: [THINKING_KNOB, EFFORT_KNOB] })
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([])
  /** 全部目录模型（含未配置的），用于下拉只展示已配置入口，但当前选中可能来自任一。 */
  const [allModels, setAllModels] = useState<ModelOption[]>([])
  /** 各入口是否已配置 token（key = endpointId）。 */
  const [modelProviders, setModelProviders] = useState<Record<string, boolean> | null>(null)
  /** 入口展示名 */
  const [endpointLabels, setEndpointLabels] = useState<Record<string, string>>({})
  const { pending, inbox, sessionId, goal } = target
  const { refs: pickRefs } = usePickState(pick)
  const navigate = useNavigate()
  const location = useLocation()

  useEffect(() => {
    if (embed) return
    const openConfig = () => {
      setModelOpen(false)
      setConfigOpen(true)
    }
    const openMenu = () => {
      setConfigOpen(false)
      setModelOpen(true)
    }
    return onAppEvents(['biu:open-model-config', 'biu:open-model-menu'], (type) => {
      if (type === 'biu:open-model-config') openConfig()
      else openMenu()
    })
  }, [embed])

  function openModelConfig() {
    setModelOpen(false)
    setConfigOpen(true)
  }

  useLayoutEffect(() => {
    pendingRef.current = pending
  }, [pending])

  useEffect(() => {
    let cancelled = false

    function applyConfig(data: {
      toolCatalog?: ToolCatalogItem[]
      provider?: string
      endpointId?: string
      model?: string
      thinking?: ThinkingMode
      reasoningEffort?: ReasoningEffort
      contextWindow?: ContextWindow
      speed?: SpeedMode
      capabilities?: ModelCapabilities
      providers?: Record<string, { configured?: boolean }>
      endpoints?: Array<{ id: string; label?: string; configured?: boolean }>
      modelCatalog?: Array<{
        id: string
        label: string
        provider: string
        endpointId?: string
        model: string
        note?: string
        endpointConfigured?: boolean
      }>
    }) {
      if (cancelled) return
      const items = Array.isArray(data.toolCatalog) ? data.toolCatalog : []
      setCatalog(items.filter((item) => item?.name))
      if (Array.isArray(data.modelCatalog) && data.modelCatalog.length) {
        const catalog = data.modelCatalog.map((m) => ({
          id: m.id,
          label: m.label,
          provider: m.provider as ChatProvider,
          endpointId: m.endpointId || m.provider,
          model: m.model,
          ...(m.note ? { note: m.note } : {}),
        }))
        setAllModels(catalog)
        if (data.provider && data.model)
          setModelOption(matchModelOption(catalog, data.provider, data.model))
      } else if (data.provider && data.model) {
        setModelOption(matchModelOption([], data.provider, data.model))
      }
      if (data.thinking === 'enabled' || data.thinking === 'disabled') setThinking(data.thinking)
      if (data.reasoningEffort === 'high' || data.reasoningEffort === 'max') setReasoningEffort(data.reasoningEffort)
      if (data.contextWindow === '200k' || data.contextWindow === '1m') setContextWindow(data.contextWindow)
      if (data.speed === 'fast' || data.speed === 'slow') setSpeed(data.speed)
      if (data.capabilities) setModelCaps(data.capabilities)
      const cfg: Record<string, boolean> = {}
      const labels: Record<string, string> = {
        deepseek: 'DeepSeek',
        anthropic: 'Claude',
        openai: 'GPT',
      }
      if (Array.isArray(data.endpoints)) {
        for (const ep of data.endpoints) {
          cfg[ep.id] = Boolean(ep?.configured)
          if (ep.label) labels[ep.id] = ep.label
        }
      }
      if (data.providers) {
        for (const [k, v] of Object.entries(data.providers)) cfg[k] = Boolean(v?.configured)
      }
      if (Object.keys(cfg).length) setModelProviders(cfg)
      setEndpointLabels(labels)
    }

    function reload() {
      void getChatConfig<Parameters<typeof applyConfig>[0]>()
        .then((data) => {
          if (data) applyConfig(data)
        })
        .catch(() => {
          /* ignore */
        })
    }

    reload()
    const off = onAppEvent('biu:chat-config-changed', () => reload())
    return () => {
      cancelled = true
      off()
    }
  }, [])

  useEffect(() => {
    if (!modelOpen) return
    // 打开下拉时强制刷新，保证 Settings 里新加的模型立刻可见
    void getChatConfig({ refresh: true })
      .then((data) => {
        if (!data) return
        const modelCatalog = data.modelCatalog as
          | Array<{
              id: string
              label: string
              provider: string
              endpointId?: string
              model: string
              note?: string
            }>
          | undefined
        if (Array.isArray(modelCatalog) && modelCatalog.length) {
          const catalog = modelCatalog.map((m) => ({
            id: m.id,
            label: m.label,
            provider: m.provider as ChatProvider,
            endpointId: m.endpointId || m.provider,
            model: m.model,
            ...(m.note ? { note: m.note } : {}),
          }))
          setAllModels(catalog)
          if (typeof data.provider === 'string' && typeof data.model === 'string') {
            setModelOption(matchModelOption(catalog, data.provider, data.model))
          }
        }
        const cfg: Record<string, boolean> = {}
        const labels: Record<string, string> = {}
        const endpoints = data.endpoints as Array<{ id: string; label?: string; configured?: boolean }> | undefined
        if (Array.isArray(endpoints)) {
          for (const ep of endpoints) {
            cfg[ep.id] = Boolean(ep?.configured)
            if (ep.label) labels[ep.id] = ep.label
          }
        }
        const providers = data.providers as Record<string, { configured?: boolean }> | undefined
        if (providers) {
          for (const [k, v] of Object.entries(providers)) cfg[k] = Boolean(v?.configured)
        }
        if (Object.keys(cfg).length) setModelProviders(cfg)
        setEndpointLabels((prev) => ({ ...prev, ...labels }))
      })
      .catch(() => {
        /* ignore */
      })
  }, [modelOpen])

  const filtered = useMemo(() => {
    if (!slash?.open) return []
    const q = slash.query.trim().toLowerCase()
    const base = catalog.filter((item) => !picked.includes(item.name))
    if (!q) return base.slice(0, 12)
    return base
      .filter((item) => item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q))
      .slice(0, 12)
  }, [catalog, picked, slash])

  useEffect(() => {
    setActiveIndex(0)
  }, [slash?.query, slash?.open, filtered.length])

  function scheduleCanSubmit(
    value: string,
    tools?: string[],
    picks?: number,
    imageCount?: number,
  ) {
    const resolvedTools = tools ?? picked
    const resolvedPicks = picks ?? pickRefs.length
    const resolvedImageCount = imageCount ?? pendingImages.length
    const next = Boolean(value.trim()) || resolvedTools.length > 0 || resolvedPicks > 0 || resolvedImageCount > 0
    if (debounceRef.current != null) clearTimeout(debounceRef.current)
    if (next === canSubmitRef.current) {
      if (next) {
        canSubmitRef.current = true
        setCanSubmit(true)
      }
      return
    }
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null
      canSubmitRef.current = next
      setCanSubmit(next)
    }, INPUT_DEBOUNCE_MS)
  }

  function schedulePersistDraft(text: string) {
    if (restoringDraftRef.current) return
    const targetId = activeDraftSessionRef.current ?? live.current.target.sessionId
    if (!targetId) return
    if (draftTimerRef.current != null) clearTimeout(draftTimerRef.current)
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null
      if (text.trim()) writeDraft(targetId, text)
      else clearDraft(targetId)
    }, DRAFT_DEBOUNCE_MS)
  }

  function flushDraftTimer() {
    if (draftTimerRef.current != null) {
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
  }

  const addImageFiles = useCallback((files: File[]) => {
    const next = collectImageFiles(files)
    if (!next.length) return
    setPendingImages((prev) => {
      const room = MAX_PENDING_IMAGES - prev.length
      const take = next.slice(0, Math.max(0, room)).map((file) => ({
        id: `${Date.now()}-${file.name}-${file.size}-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name || 'image.png',
        mime: file.type || 'image/png',
        previewUrl: URL.createObjectURL(file),
        file,
      }))
      return take.length ? [...prev, ...take] : prev
    })
  }, [])

  const takeDroppedRef = useRef<(dt: DataTransfer | null | undefined) => boolean>(() => false)

  const live = useRef({
    slash,
    filtered,
    pick,
    pickRefs,
    pendingImages,
    picked,
    catalog,
    route: location.pathname,
    target,
    embed,
  })
  const pickToolRef = useRef<(name: string) => void>(() => {})
  const activeIndexRef = useRef(0)
  useLayoutEffect(() => {
    live.current = { slash, filtered, pick, pickRefs, pendingImages, picked, catalog, route: location.pathname, target, embed }
    activeIndexRef.current = activeIndex
  })

  useEffect(() => {
    if (!slashKeyboardNavRef.current) return
    slashKeyboardNavRef.current = false
    const menu = slashMenuRef.current
    if (!menu) return
    if (activeIndex === 0) {
      menu.scrollTop = 0
      return
    }
    const active = menu.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
    if (typeof active?.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' })
    }
  }, [activeIndex, slash?.open, filtered.length])

  const extensions = useMemo(
    () => [
      ...composerDocExtensions(),
      Placeholder.configure({
        placeholder: ({ editor: ed }) =>
          ed.options.editorProps?.attributes &&
          typeof ed.options.editorProps.attributes === 'object' &&
          'data-pending' in ed.options.editorProps.attributes &&
          ed.options.editorProps.attributes['data-pending'] === 'true'
            ? 'Add a follow up…'
            : 'Add a follow up',
      }),
    ],
    [],
  )

  const editor = useEditor({
    immediatelyRender: false,
    extensions,
    editorProps: {
      attributes: {
        class: 'composer-tiptap',
        role: 'textbox',
        'aria-label': '会话输入',
      },
      handlePaste(_view, event) {
        const plainOnly = consumePlainPasteIntent()
        const images = collectClipboardImages(event.clipboardData)
        if (images.length) {
          event.preventDefault()
          addImageFiles(images)
          return true
        }
        const raw = event.clipboardData?.getData('text/plain') ?? ''
        if (plainOnly) return false
        const copiedPicks = readPickClipboard(event.clipboardData, raw)
        if (copiedPicks?.length) {
          event.preventDefault()
          if (editorRef.current) insertPickChips(editorRef.current, copiedPicks)
          else live.current.pick?.addMany(copiedPicks)
          return true
        }
        if (raw.trim().length < COMPOSER_PASTE_PICK_CHARS) return false
        const ref = textPickFromPlain(live.current.route, raw)
        if (!ref) return false
        event.preventDefault()
        live.current.pick?.add(ref)
        return true
      },
      handleDrop(_view, event) {
        const hasFiles = [...(event.dataTransfer?.types ?? [])].includes('Files')
        const handled = takeDroppedRef.current(event.dataTransfer)
        if (handled || hasFiles) {
          event.preventDefault()
          return true
        }
        return false
      },
      handleKeyDown(_view, event) {
        if (isPlainPasteHotkey(event)) {
          markPlainPasteIntent()
          return false
        }
        const mentionOpen =
          typeof document !== 'undefined' && document.querySelector('[data-testid="page-mention"]')
        if (
          mentionOpen &&
          (event.key === 'Enter' ||
            event.key === 'Tab' ||
            event.key === 'ArrowUp' ||
            event.key === 'ArrowDown' ||
            event.key === 'Escape')
        ) {
          return false
        }
        const menu = live.current.slash
        const list = live.current.filtered
        if (menu?.open && list.length) {
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            slashKeyboardNavRef.current = true
            setActiveIndex((i) => (i + 1) % list.length)
            return true
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault()
            slashKeyboardNavRef.current = true
            setActiveIndex((i) => (i - 1 + list.length) % list.length)
            return true
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            setSlash(null)
            return true
          }
          if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
            if (event.isComposing) return false
            event.preventDefault()
            const item = list[activeIndexRef.current] ?? list[0]
            if (item) pickToolRef.current(item.name)
            return true
          }
        }
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault()
          formRef.current?.requestSubmit()
          return true
        }
        if (
          (event.key === 'Backspace' || event.key === 'Delete') &&
          live.current.pendingImages.length
        ) {
          const doc = _view.state.doc
          const plain = doc.textBetween(0, doc.content.size, '\n', '')
          let chips = false
          doc.descendants((node) => {
            if (node.type.name === 'pickChip') chips = true
          })
          if (!plain.trim() && !chips) {
            event.preventDefault()
            setPendingImages((prev) => {
              const last = prev[prev.length - 1]
              if (last) URL.revokeObjectURL(last.previewUrl)
              return prev.slice(0, -1)
            })
            return true
          }
        }
        return false
      },
    },
    onCreate: ({ editor: created }) => {
      if (!live.current.embed && isComposerFocusPending()) {
        focusComposerEditor(created as unknown as Parameters<typeof focusComposerEditor>[0])
      }
    },
    onUpdate: ({ editor: ed }) => {
      const packed = serializeComposer(ed)
      scheduleCanSubmit(packed.plain, live.current.picked, packed.refs.length, live.current.pendingImages.length)
      const forcedExpanded =
        packed.plain.includes('\n') ||
        packed.refs.length > 0 ||
        live.current.picked.length > 0 ||
        live.current.pendingImages.length > 0
      if (forcedExpanded) {
        setExpanded(true)
      } else {
        const el = ed.view.dom
        const form = formRef.current
        const wraps = form ? editorWrapsInCompactRow(form, el) : el.scrollHeight > COMPOSER_LINE_PX + 4
        setExpanded(wraps)
      }
      schedulePersistDraft(packed.text)
      const caret = editorCaretPlain(ed)
      setSlash(readSlashAtCursor(caret.value, caret.cursor))
      const liveKeys = new Set(packed.refs.map((ref) => pickKey(ref)))
      for (const ref of live.current.pick?.refs ?? []) {
        const key = pickKey(ref)
        if (!liveKeys.has(key)) live.current.pick?.remove(key)
      }
      pickKeysRef.current = liveKeys
    },
  })

  const editorRef = useRef(editor)
  useLayoutEffect(() => {
    editorRef.current = editor
  }, [editor])

  useEffect(() => {
    if (embed) return
    const onFocus = () => {
      focusComposerEditor(editorRef.current as unknown as Parameters<typeof focusComposerEditor>[0])
    }
    return onAppEvent('biu:composer-focus', onFocus)
  }, [embed])

  useEffect(() => {
    if (embed || !composerEditorReady(editor)) return
    if (isComposerFocusPending()) focusComposerEditor(editor as unknown as Parameters<typeof focusComposerEditor>[0])
  }, [embed, editor])

  useEffect(
    () => () => {
      if (debounceRef.current != null) clearTimeout(debounceRef.current)
      if (draftTimerRef.current != null) clearTimeout(draftTimerRef.current)
    },
    [],
  )

  const pickLatestRef = useRef(pick)
  const embedLatestRef = useRef(embed)
  useLayoutEffect(() => {
    pickLatestRef.current = pick
    embedLatestRef.current = embed
  })

  useEffect(() => {
    if (!composerEditorReady(editor)) return
    const prevId = activeDraftSessionRef.current
    const switching = Boolean(prevId && prevId !== sessionId)
    flushDraftTimer()
    if (switching && prevId) {
      const prevPacked = serializeComposer(editor)
      if (prevPacked.text.trim()) writeDraft(prevId, prevPacked.text)
      else clearDraft(prevId)
    }
    activeDraftSessionRef.current = sessionId
    if (!sessionId) return

    const curPick = pickLatestRef.current
    const draft = readDraftMap()[sessionId]
    // 仅在输入框首次挂载（从其他页面带入 ⌘L 引用）时保留 pick.refs；切换 Agent 时严禁把上一个 Agent 的引用带入新 Agent。
    const keep = !switching ? (curPick?.refs.slice() ?? []) : []
    runWithBoolFlag(restoringDraftRef, () => {
      if (!curPick?.picking) curPick?.clear()
      pickKeysRef.current = new Set()
      if (switching) {
        setPicked([])
        setPendingImages((prev) => {
          for (const item of prev) URL.revokeObjectURL(item.previewUrl)
          return []
        })
      }
      if (typeof draft === 'string' && draft) {
        runComposerCommands(editor, (ed) => ed.commands.setContent(jsonFromDraft(draft)))
        const { refs } = serializeComposer(editor)
        if (refs.length) curPick?.addMany(refs)
      } else {
        runComposerCommands(editor, (ed) => ed.commands.clearContent())
      }
      if (keep.length && !curPick?.picking) curPick?.addMany(keep)
      pickKeysRef.current = collectPickKeys(editor)
    })
    if (!embedLatestRef.current && isComposerFocusPending()) focusComposerEditor(editor as unknown as Parameters<typeof focusComposerEditor>[0])
  }, [sessionId, editor])

  useEffect(() => {
    if (!composerEditorReady(editor)) return
    const missing = pickRefs.filter((ref) => !pickKeysRef.current.has(pickKey(ref)))
    const nextKeys = new Set(pickRefs.map((item) => pickKey(item)))
    pickKeysRef.current = nextKeys
    queueMicrotask(() => {
      if (!composerEditorReady(editor)) return
      const stillMissing = missing.filter((ref) => !collectPickKeys(editor).has(pickKey(ref)))
      insertPickChips(editor, stillMissing)
      pickKeysRef.current = collectPickKeys(editor)
      const draft = pick?.takeDraft()
      if (draft?.text) {
        const prefix = serializeComposer(editor).plain.trim() ? ' ' : ''
        editor.chain().focus().insertContent(`${prefix}${draft.text}`).run()
      }
      const packed = serializeComposer(editor)
      scheduleCanSubmit(packed.plain, picked, packed.refs.length, pendingImages.length)
      if (draft?.send) queueMicrotask(() => formRef.current?.requestSubmit())
    })
  }, [pickRefs, editor, picked.length, pendingImages.length])

  const takeDroppedFiles = useCallback(
    (dt: DataTransfer | null | undefined) => {
      if (!dt) return false
      const uriList = readDroppedUriList(dt)
      const files = dt.files
      const paths = collectDroppedFilePaths(files, { uriList })
      const images = collectImageFiles(files).filter((file) => !fileAbsolutePath(file))
      const uploads = filesNeedingUpload(files)
      if (!paths.length && !images.length && !uploads.length) return false
      if (paths.length) {
        const refs = paths
          .map((path) => filePickFromPath(path, live.current.route))
          .filter((ref): ref is NonNullable<typeof ref> => Boolean(ref))
        if (refs.length) {
          if (live.current.pick) live.current.pick.addMany(refs)
          else if (editor) insertPickChips(editor, refs)
        }
      }
      if (images.length) addImageFiles(images)
      if (uploads.length) {
        void (async () => {
          const uploadSessionId = await live.current.target.ensureSession()
          const refs = []
          for (const file of uploads) {
            const path = await uploadComposerFile(uploadSessionId, file)
            const ref = filePickFromUpload(path, file, live.current.route)
            if (ref) refs.push(ref)
          }
          if (!refs.length) return
          const ed = editorRef.current
          if (live.current.pick) live.current.pick.addMany(refs)
          else if (ed) insertPickChips(ed, refs)
        })()
      }
      return true
    },
    [addImageFiles, editor],
  )
  useLayoutEffect(() => {
    takeDroppedRef.current = takeDroppedFiles
  })

  function clearInput() {
    if (debounceRef.current != null) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
    flushDraftTimer()
    runComposerCommands(editor, (ed) => ed.commands.clearContent(true))
    canSubmitRef.current = false
    setCanSubmit(false)
    setSlash(null)
    setPicked([])
    setPendingImages((prev) => {
      for (const item of prev) URL.revokeObjectURL(item.previewUrl)
      return []
    })
    pickKeysRef.current = new Set()
    setExpanded(false)
  }

  function onDrop(event: DragEvent<HTMLFormElement>) {
    const hasFiles = [...(event.dataTransfer?.types ?? [])].includes('Files')
    const handled = takeDroppedFiles(event.dataTransfer)
    if (handled || hasFiles) event.preventDefault()
  }

  const openSlashMenu = useCallback(() => {
    if (!editor) return
    const { value, cursor } = editorCaretPlain(editor)
    const needsSpace = cursor > 0 && !/\s$/.test(value.slice(0, cursor))
    editor.chain().focus().insertContent(`${needsSpace ? ' ' : ''}/`).run()
    const caret = editorCaretPlain(editor)
    setSlash(readSlashAtCursor(caret.value, caret.cursor))
    if (catalog.length === 0) {
      void getChatConfig<{ toolCatalog?: ToolCatalogItem[] }>()
        .then((data) => {
          const items = Array.isArray(data?.toolCatalog) ? data.toolCatalog : []
          setCatalog(items.filter((item) => item?.name))
        })
        .catch(() => {
          /* ignore */
        })
    }
  }, [catalog.length, editor])

  const pickTool = (name: string, slashState: SlashState | null = slash) => {
    if (name === 'goal') {
      if (editor && slashState) {
        deletePlainRange(editor, slashState.start, slashState.end)
        editor.chain().focus().insertContent('/goal ').run()
      }
      setSlash(null)
      const packed = serializeComposer(editor)
      scheduleCanSubmit(packed.plain, picked, packed.refs.length)
      return
    }
    setPicked((prev) => {
      const nextTools = prev.includes(name) ? prev : [...prev, name]
      if (editor && slashState) deletePlainRange(editor, slashState.start, slashState.end)
      const packed = serializeComposer(editor)
      scheduleCanSubmit(packed.plain, nextTools, packed.refs.length)
      return nextTools
    })
    setSlash(null)
  }
  useLayoutEffect(() => {
    pickToolRef.current = pickTool
  })

  async function selectModel(option: ModelOption) {
    if (modelBusy || option.id === modelOption.id) return
    setModelBusy(true)
    await runAsyncFinally(
      async () => {
        const res = await apiFetch('/api/chat/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            endpointId: option.endpointId,
            provider: option.provider,
            model: option.model,
          }),
        })
        if (!res.ok) return
        const data = (await res.json()) as {
          provider?: string
          model?: string
          thinking?: ThinkingMode
          reasoningEffort?: ReasoningEffort
          contextWindow?: ContextWindow
          speed?: SpeedMode
          capabilities?: ModelCapabilities
        }
        if (data.provider && data.model) setModelOption(matchModelOption(allModels, data.provider, data.model))
        else setModelOption(option)
        if (data.thinking === 'enabled' || data.thinking === 'disabled') setThinking(data.thinking)
        if (data.reasoningEffort === 'high' || data.reasoningEffort === 'max') setReasoningEffort(data.reasoningEffort)
        if (data.contextWindow === '200k' || data.contextWindow === '1m') setContextWindow(data.contextWindow)
        if (data.speed === 'fast' || data.speed === 'slow') setSpeed(data.speed)
        if (data.capabilities) setModelCaps(data.capabilities)
      },
      () => setModelBusy(false),
    )
  }

  async function patchModelMode(next: Partial<ModelModeValues>) {
    setModelBusy(true)
    await runAsyncFinally(
      async () => {
        const res = await apiFetch('/api/chat/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            thinking: next.thinking,
            speed: next.speed,
            reasoningEffort: next.effort,
            contextWindow: next.context,
          }),
        })
        if (!res.ok) return
        const data = (await res.json()) as {
          thinking?: ThinkingMode
          reasoningEffort?: ReasoningEffort
          contextWindow?: ContextWindow
          speed?: SpeedMode
          capabilities?: ModelCapabilities
        }
        if (data.thinking === 'enabled' || data.thinking === 'disabled') setThinking(data.thinking)
        if (data.reasoningEffort === 'high' || data.reasoningEffort === 'max') setReasoningEffort(data.reasoningEffort)
        if (data.contextWindow === '200k' || data.contextWindow === '1m') setContextWindow(data.contextWindow)
        if (data.speed === 'fast' || data.speed === 'slow') setSpeed(data.speed)
        if (data.capabilities) setModelCaps(data.capabilities)
      },
      () => setModelBusy(false),
    )
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault()
    if (slash?.open && filtered.length) {
      const item = filtered[activeIndex] ?? filtered[0]
      if (item) pickTool(item.name)
      return
    }
    if (debounceRef.current != null) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
    const packedEditor = serializeComposer(editor)
    const content = packedEditor.plain.trim()
    // 空回车 + 队列有 wake：abort 当前回合并立刻 claim
    if (!content && !picked.length && !packedEditor.refs.length && !pendingImages.length) {
      if (inbox.some((item) => item.kind === 'wake')) {
        try {
          await target.flushInbox()
        } catch {
          /* error 已写入目标会话状态 */
        }
      }
      return
    }
    const tools = [...picked]
    const fallback = tools.length ? `请使用工具：${tools.join(', ')}` : pendingImages.length ? '（图片）' : ''
    const text = packedEditor.text || fallback
    let packed: Array<{ name: string; mime: string; url: string }>
    try {
      packed = await Promise.all(pendingImages.map((item) => readFileDataUrl(item.file)))
    } catch {
      return
    }
    const sent = await runBoolSafe(() =>
      target.send(
        text,
        'wake',
        tools,
        packed.filter((item) => /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(item.url)),
      ),
    )
    if (!sent) {
      /* error 已写入 sessionView；输入与待发图片保留 */
      return
    }
    clearInput()
    pick?.clear()
    const id = embed ? target.sessionId : (sessionView?.get().sessionId ?? target.sessionId)
    if (id) {
      clearDraft(id)
      flushDraftTimer()
    }
    if (!embed && id && shouldNavigateToSession(location.pathname, id)) navigate(`/agents/${id}`)
  }

  return (
    <div className="composer-stack" data-biu-ignore>
      {goal && (goal.status === 'pursuing' || goal.status === 'paused') ? (
        <div className={`composer-goal is-${goal.status}`} data-testid="composer-goal">
          <span className="composer-goal-mark" title={goal.status === 'paused' ? 'Goal 已暂停' : 'Goal 推进中'} aria-label={goal.status === 'paused' ? 'Goal 已暂停' : 'Goal 推进中'}>
            <FlagIcon className="size-4" aria-hidden />
          </span>
          <div className="composer-goal-text" title={goal.objective}>
            {goal.objective}
          </div>
          <div className="composer-goal-actions">
            {goal.status === 'pursuing' ? (
              <button
                type="button"
                className="composer-goal-btn"
                title="暂停"
                aria-label="暂停 Goal"
                onClick={() => void target.controlGoal('pause')}
                onMouseDown={(event) => event.preventDefault()}
              >
                <PauseIcon className="size-4" aria-hidden />
              </button>
            ) : (
              <button
                type="button"
                className="composer-goal-btn"
                title="继续"
                aria-label="继续 Goal"
                onClick={() => void target.controlGoal('resume')}
                onMouseDown={(event) => event.preventDefault()}
              >
                <PlayIcon className="size-4" aria-hidden />
              </button>
            )}
            <button
              type="button"
              className="composer-goal-btn"
              title="清除"
              aria-label="清除 Goal"
              onClick={() => void target.controlGoal('clear')}
              onMouseDown={(event) => event.preventDefault()}
            >
              <XMarkIcon className="size-4" aria-hidden />
            </button>
          </div>
        </div>
      ) : null}
      {inbox.length > 0 ? (
        <div className="composer-inbox" aria-label="排队中">
          <div className="composer-inbox-head">排队中 · {inbox.length}</div>
          <ul className="composer-inbox-list">
            {inbox.map((item) => {
              const kind = item.kind === 'wake' || item.kind === 'inject' ? item.kind : 'queued'
              return (
              <li key={item.id} className="composer-inbox-item">
                <span className={`composer-inbox-kind composer-inbox-kind-${kind}`}>
                  {kind}
                </span>
                <span className="composer-inbox-text" title={item.text}>
                  {item.text}
                </span>
                <div className="composer-inbox-actions">
                  <button
                    type="button"
                    className="composer-inbox-btn"
                    title="编辑"
                    aria-label="编辑排队消息"
                    onClick={() => {
                      void (async () => {
                        const ok = await target.dropInboxItem(item.id)
                        if (!ok || !composerEditorReady(editor)) return
                        runComposerCommands(editor, (ed) => {
                          ed.commands.setContent(jsonFromDraft(item.text))
                          ed.commands.focus('end')
                        })
                        scheduleCanSubmit(item.text, picked, pickRefs.length, pendingImages.length)
                      })()
                    }}
                  >
                    <PencilSquareIcon className="size-4" aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="composer-inbox-btn"
                    title="删除"
                    aria-label="删除排队消息"
                    onClick={() => void target.dropInboxItem(item.id)}
                  >
                    <XMarkIcon className="size-4" aria-hidden />
                  </button>
                </div>
              </li>
              )
            })}
          </ul>
        </div>
      ) : null}

      <form
        ref={formRef}
        className={`composer-pill${expanded ? ' is-expanded' : ''}${pickRefs.length || picked.length || pendingImages.length ? ' has-chips' : ''}`}
        onSubmit={onSubmit}
        onDragOver={(event) => {
          if ([...(event.dataTransfer?.types ?? [])].includes('Files')) {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
          }
        }}
        onDrop={onDrop}
      >
      {slash?.open ? (
        <div ref={slashMenuRef} className="composer-slash" role="listbox" aria-label="工具列表">
          <div className="composer-slash-head">命令与工具 · 输入过滤 · Enter 选用</div>
          {filtered.length === 0 ? (
            <div className="composer-slash-empty">没有匹配的工具</div>
          ) : (
            filtered.map((item, index) => (
              <button
                key={item.name}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                className={`composer-slash-item${index === activeIndex ? ' is-active' : ''}`}
                onMouseEnter={() => {
                  slashKeyboardNavRef.current = false
                  setActiveIndex(index)
                }}
                onClick={() => pickTool(item.name)}
              >
                <span className="composer-slash-name">/{item.name}</span>
                <span className="composer-slash-desc">{item.description || '—'}</span>
              </button>
            ))
          )}
        </div>
      ) : null}

      {picked.length ? (
        <div className="composer-tool-chips" aria-label="本回合额外工具">
          {picked.map((name) => (
            <button
              key={name}
              type="button"
              className="composer-tool-chip"
              title={`移除 ${name}`}
              onClick={() => {
                setPicked((prev) => {
                  const next = prev.filter((item) => item !== name)
                  const packed = serializeComposer(editor)
                  scheduleCanSubmit(packed.plain, next, packed.refs.length)
                  return next
                })
              }}
            >
              <span>/{name}</span>
              <span aria-hidden>×</span>
            </button>
          ))}
        </div>
      ) : null}

      {pendingImages.length ? (
        <ImageThumbs
          images={pendingImages.map((item) => ({
            name: item.name,
            mime: item.mime,
            url: item.previewUrl,
          }))}
          onRemove={(index) => {
            setPendingImages((prev) => {
              const hit = prev[index]
              if (hit) URL.revokeObjectURL(hit.previewUrl)
              return prev.filter((_, i) => i !== index)
            })
          }}
        />
      ) : null}

      <div className="composer-pill-row">
        <button
          type="button"
          className="composer-plus"
          title="添加工具 (/)"
          aria-label="添加工具"
          onClick={openSlashMenu}
        >
          <PlusIcon className="size-4" />
        </button>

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
              className="composer-model-trigger"
              aria-haspopup="listbox"
              aria-expanded={modelOpen}
              disabled={modelBusy}
              title="选择模型"
              onClick={() => setModelOpen((open) => !open)}
            >
              <span className="composer-model-label">
                {modelOption.label}
                {modelModeSuffix(
                  { thinking, speed, effort: reasoningEffort, context: contextWindow },
                  modelCaps,
                )
                  ? ` · ${modelModeSuffix({ thinking, speed, effort: reasoningEffort, context: contextWindow }, modelCaps)}`
                  : ''}
              </span>
              <ChevronDownIcon className="size-3.5" />
            </button>
            {modelOpen ? (
              <HeadlessDismiss onDismiss={() => setModelOpen(false)} inside={(node) => Boolean((node instanceof Element ? node.closest('.composer-model, .composer-model-flyout') : null))}>
                <ComposerModelMenu
                  models={allModels.filter((m) => modelProviders?.[m.endpointId])}
                  current={modelOption}
                  endpointLabels={endpointLabels}
                  mode={{ thinking, speed, effort: reasoningEffort, context: contextWindow }}
                  capabilities={modelCaps}
                  disabled={modelBusy}
                  onSelect={(option) => void selectModel(option)}
                  onMode={(next) => void patchModelMode(next)}
                  onAddModels={openModelConfig}
                />
              </HeadlessDismiss>
            ) : null}
          </div>

          {pending ? (
            <button
              type="button"
              className="composer-stop"
              title="停止"
              aria-label="停止生成"
              onClick={() => void target.cancel()}
              onMouseDown={(event) => event.preventDefault()}
            >
              <span className="composer-stop-square" aria-hidden />
            </button>
          ) : null}
          <button
            type="submit"
            className="composer-send"
            disabled={!canSubmit}
            aria-label={pending ? 'Queue' : 'Send'}
            title={pending ? (inbox.some((item) => item.kind === 'wake') ? '注入排队' : '加入排队') : '发送'}
          >
            <ArrowUpIcon className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>
    </form>
    <ModelConfigDialog open={configOpen} onClose={() => setConfigOpen(false)} />
    </div>
  )
})
