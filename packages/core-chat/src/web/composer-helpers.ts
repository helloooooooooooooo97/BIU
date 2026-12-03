import { apiFetch } from '@biu/biu-ui/api-client'
import { readStorageString, writeStorageString } from '@biu/biu-ui/client-storage'
import Placeholder from '@tiptap/extension-placeholder'
import type { Editor } from '@tiptap/react'
import type { DragEvent } from 'react'
import { pickKey, type PickService } from '@biu/core-pick/web'
import type { InboxQueueItem } from '@biu/web-session-view'
import type { SessionGoal } from '@biu/type-session'
import type { ContextWindow, ModelCapabilities, ReasoningEffort, SpeedMode, ThinkingMode } from '../shared/model-catalog.ts'
import { collectImageFiles } from './clipboard-images.ts'
import {
  COMPOSER_LINE_PX,
  editorCaretPlain,
  editorWrapsInCompactRow,
  serializeComposer,
} from './composer-tiptap.ts'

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

/** 按键不驱动受控 value；仅防抖更新发送按钮可用态，避免每个字符打穿 React 渲染。 */
export const INPUT_DEBOUNCE_MS = 120

/** 草稿持久化：跟随 session 存 localStorage，停止输入该时长后写入。草稿内容完整保存、完整恢复，不限制长度。 */
const DRAFT_KEY = 'chat.draft'
export const DRAFT_DEBOUNCE_MS = 300
const MAX_DRAFT_ENTRIES = 30
export const MAX_PENDING_IMAGES = 6

export type PendingImage = { id: string; name: string; mime: string; previewUrl: string; file: File }
export type ChatProvider = 'deepseek' | 'openai' | 'anthropic'

export type ModelOption = {
  id: string
  label: string
  provider: ChatProvider
  endpointId: string
  model: string
  note?: string
}

export type ToolCatalogItem = { name: string; description: string }

export type SlashState = {
  open: boolean
  query: string
  start: number
  end: number
}

export type ChatConfigPayload = {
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
}

export function runWithBoolFlag(flagRef: { current: boolean }, fn: () => void) {
  flagRef.current = true
  try {
    fn()
  } finally {
    flagRef.current = false
  }
}

export async function runAsyncFinally(task: () => Promise<void>, onFinally: () => void) {
  try {
    await task()
  } finally {
    onFinally()
  }
}

export function readDroppedUriList(dt: DataTransfer): string {
  try {
    return dt.getData('text/uri-list') || dt.getData('text/plain') || ''
  } catch {
    return ''
  }
}

export async function runBoolSafe(task: () => Promise<void>): Promise<boolean> {
  try {
    await task()
    return true
  } catch {
    return false
  }
}

export function readDraftMap(): Record<string, string> {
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

export function writeDraft(sessionId: string, text: string) {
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

export function clearDraft(sessionId: string) {
  try {
    const map = readDraftMap()
    if (!(sessionId in map)) return
    delete map[sessionId]
    writeStorageString(DRAFT_KEY, JSON.stringify(map))
  } catch {
    /* ignore */
  }
}

export function readFileDataUrl(file: File): Promise<{ name: string; mime: string; url: string }> {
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

export async function readAllPendingImageDataUrls(
  images: PendingImage[],
): Promise<Array<{ name: string; mime: string; url: string }> | null> {
  try {
    return await Promise.all(images.map((item) => readFileDataUrl(item.file)))
  } catch {
    return null
  }
}

export function appendPendingImages(prev: PendingImage[], files: File[]): PendingImage[] {
  const next = collectImageFiles(files)
  if (!next.length) return prev
  const room = MAX_PENDING_IMAGES - prev.length
  const take = next.slice(0, Math.max(0, room)).map((file) => ({
    id: `${Date.now()}-${file.name}-${file.size}-${Math.random().toString(36).slice(2, 8)}`,
    name: file.name || 'image.png',
    mime: file.type || 'image/png',
    previewUrl: URL.createObjectURL(file),
    file,
  }))
  return take.length ? [...prev, ...take] : prev
}

export function revokePendingImages(images: PendingImage[]): PendingImage[] {
  for (const item of images) URL.revokeObjectURL(item.previewUrl)
  return []
}

export function removePendingImageAt(prev: PendingImage[], index: number): PendingImage[] {
  const hit = prev[index]
  if (hit) URL.revokeObjectURL(hit.previewUrl)
  return prev.filter((_, i) => i !== index)
}

export function popLastPendingImage(prev: PendingImage[]): PendingImage[] {
  const last = prev[prev.length - 1]
  if (last) URL.revokeObjectURL(last.previewUrl)
  return prev.slice(0, -1)
}

export function readSlashAtCursor(value: string, cursor: number): SlashState | null {
  const before = value.slice(0, cursor)
  const match = /(?:^|\s)\/([^\s/]*)$/.exec(before)
  if (!match) return null
  const token = match[1] ?? ''
  const start = before.length - token.length - 1
  return { open: true, query: token, start, end: cursor }
}

export function filterSlashCatalog(
  catalog: ToolCatalogItem[],
  picked: string[],
  slash: SlashState | null,
): ToolCatalogItem[] {
  if (!slash?.open) return []
  const q = slash.query.trim().toLowerCase()
  const base = catalog.filter((item) => !picked.includes(item.name))
  if (!q) return base.slice(0, 12)
  return base
    .filter((item) => item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q))
    .slice(0, 12)
}

export function matchModelOption(catalog: ModelOption[], provider: string, model: string): ModelOption {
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

export function normalizeModelCatalog(
  rawCatalog: ChatConfigPayload['modelCatalog'],
): ModelOption[] {
  if (!Array.isArray(rawCatalog) || !rawCatalog.length) return []
  return rawCatalog.map((m) => ({
    id: m.id,
    label: m.label,
    provider: m.provider as ChatProvider,
    endpointId: m.endpointId || m.provider,
    model: m.model,
    ...(m.note ? { note: m.note } : {}),
  }))
}

export function parseEndpointConfig(
  data: ChatConfigPayload,
  includeDefaults: boolean,
): { providers: Record<string, boolean>; labels: Record<string, string> } {
  const providers: Record<string, boolean> = {}
  const labels: Record<string, string> = includeDefaults
    ? { deepseek: 'DeepSeek', anthropic: 'Claude', openai: 'GPT' }
    : {}
  if (Array.isArray(data.endpoints)) {
    for (const ep of data.endpoints) {
      providers[ep.id] = Boolean(ep?.configured)
      if (ep.label) labels[ep.id] = ep.label
    }
  }
  if (data.providers) {
    for (const [k, v] of Object.entries(data.providers)) {
      providers[k] = Boolean(v?.configured)
    }
  }
  return { providers, labels }
}

export async function postChatConfig<T>(body: Record<string, unknown>): Promise<T | null> {
  const res = await apiFetch('/api/chat/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) return null
  return (await res.json()) as T
}

export function composerPlaceholderExtension() {
  return Placeholder.configure({
    placeholder: ({ editor: ed }) =>
      ed.options.editorProps?.attributes &&
      typeof ed.options.editorProps.attributes === 'object' &&
      'data-pending' in ed.options.editorProps.attributes &&
      ed.options.editorProps.attributes['data-pending'] === 'true'
        ? 'Add a follow up…'
        : 'Add a follow up',
  })
}

export function hasOnlyEmptyEditorDoc(view: {
  state: {
    doc: {
      content: { size: number }
      textBetween: (from: number, to: number, blockSeparator: string, leafText: string) => string
      descendants: (fn: (node: { type: { name: string } }) => void) => void
    }
  }
}): boolean {
  const doc = view.state.doc
  const plain = doc.textBetween(0, doc.content.size, '\n', '')
  let chips = false
  doc.descendants((node) => {
    if (node.type.name === 'pickChip') chips = true
  })
  return !plain.trim() && !chips
}

export function handleComposerEditorKeyDown(opts: {
  view: Parameters<typeof hasOnlyEmptyEditorDoc>[0]
  event: KeyboardEvent
  mentionOpen: boolean
  slash: SlashState | null
  filtered: ToolCatalogItem[]
  activeIndex: number
  hasPendingImages: boolean
  stepSlashIndex: (delta: number, length: number) => void
  closeSlash: () => void
  pickTool: (name: string) => void
  requestSubmit: () => void
  popLastImage: () => void
}): boolean {
  const { event, mentionOpen, slash, filtered, activeIndex, hasPendingImages } = opts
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
  if (slash?.open && filtered.length) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      opts.stepSlashIndex(event.key === 'ArrowDown' ? 1 : -1, filtered.length)
      return true
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      opts.closeSlash()
      return true
    }
    if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
      if (event.isComposing) return false
      event.preventDefault()
      const item = filtered[activeIndex] ?? filtered[0]
      if (item) opts.pickTool(item.name)
      return true
    }
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    opts.requestSubmit()
    return true
  }
  if ((event.key === 'Backspace' || event.key === 'Delete') && hasPendingImages && hasOnlyEmptyEditorDoc(opts.view)) {
    event.preventDefault()
    opts.popLastImage()
    return true
  }
  return false
}

export function syncComposerEditorUpdate(opts: {
  editor: Editor
  form: HTMLFormElement | null
  picked: string[]
  pendingImageCount: number
  pick?: PickService
  scheduleCanSubmit: (plain: string, tools: string[], picks: number, imageCount: number) => void
  setExpanded: (expanded: boolean) => void
  schedulePersistDraft: (text: string) => void
  setSlash: (next: SlashState | null) => void
}): Set<string> {
  const { editor, form, picked, pendingImageCount, pick } = opts
  const packed = serializeComposer(editor)
  opts.scheduleCanSubmit(packed.plain, picked, packed.refs.length, pendingImageCount)
  const forcedExpanded =
    packed.plain.includes('\n') || packed.refs.length > 0 || picked.length > 0 || pendingImageCount > 0
  if (forcedExpanded) {
    opts.setExpanded(true)
  } else {
    const el = editor.view.dom
    const wraps = form ? editorWrapsInCompactRow(form, el) : el.scrollHeight > COMPOSER_LINE_PX + 4
    opts.setExpanded(wraps)
  }
  opts.schedulePersistDraft(packed.text)
  const caret = editorCaretPlain(editor)
  opts.setSlash(readSlashAtCursor(caret.value, caret.cursor))
  const liveKeys = new Set(packed.refs.map((ref) => pickKey(ref)))
  for (const ref of pick?.refs ?? []) {
    const key = pickKey(ref)
    if (!liveKeys.has(key)) pick?.remove(key)
  }
  return liveKeys
}

export function handleComposerFormDragOver(event: DragEvent<HTMLFormElement>) {
  if ([...(event.dataTransfer?.types ?? [])].includes('Files')) {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }
}

export async function sendComposerPayload(
  target: ChatComposerTarget,
  editorText: string,
  picked: string[],
  pendingImages: PendingImage[],
): Promise<boolean | 'read-failed'> {
  const tools = [...picked]
  const fallback = tools.length ? `请使用工具：${tools.join(', ')}` : pendingImages.length ? '（图片）' : ''
  const text = editorText || fallback
  const packed = await readAllPendingImageDataUrls(pendingImages)
  if (!packed) return 'read-failed'
  return runBoolSafe(() =>
    target.send(
      text,
      'wake',
      tools,
      packed.filter((item) => /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(item.url)),
    ),
  )
}


