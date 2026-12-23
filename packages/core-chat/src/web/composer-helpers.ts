import { apiFetch } from '@biu/web-client/api-client'
import Placeholder from '@tiptap/extension-placeholder'
import type { Editor } from '@tiptap/react'
import { pickKey, type PickService } from '@biu/core-pick/web'
import type { InboxQueueItem } from '@biu/web-session-view'
import type { SessionGoal } from '@biu/types/session'
import type {
  ChatProvider,
  ChatPublicConfig,
  ContextWindow,
  EndpointView,
  ModelCapabilities,
  ModelDef,
  ProviderView,
  ReasoningEffort,
  SpeedMode,
  ThinkingMode,
  ToolCatalogItem,
} from '../shared/model-catalog.ts'
import { collectImageFiles } from './clipboard-images.ts'
import {
  COMPOSER_LINE_PX,
  editorWrapsInCompactRow,
  serializeComposer,
} from './composer-tiptap.ts'
import { tChat } from './locales/index.ts'

export type ChatComposerTarget = {
  agentId: string | null
  pending: boolean
  inbox: InboxQueueItem[]
  goal?: SessionGoal
  send: (
    text: string,
    kind?: 'wake' | 'inject' | 'steer',
    extraTools?: string[],
    images?: Array<{ name: string; mime: string; url: string }>,
  ) => Promise<void>
  cancel: () => Promise<void>
  flushInbox: () => Promise<boolean | void>
  steerInbox?: (itemId?: string) => Promise<boolean | void>
  dropInboxItem: (itemId: string) => Promise<boolean>
  controlGoal: (action: 'pause' | 'resume' | 'clear') => Promise<void>
  ensureSession: () => Promise<string>
}

/** 按键不驱动受控 value；仅防抖更新发送按钮可用态，避免每个字符打穿 React 渲染。 */
export const INPUT_DEBOUNCE_MS = 120

/** 草稿持久化防抖时长：停止输入该时长后写入。 */
export const DRAFT_DEBOUNCE_MS = 300
export const MAX_PENDING_IMAGES = 6
export { clearDraft, readDraftMap, writeDraft } from './composer-drafts.ts'

export type PendingImage = { id: string; name: string; mime: string; previewUrl: string; file: File }
export type { ChatProvider, ChatPublicConfig, EndpointView, ModelDef, ProviderView, ToolCatalogItem }
export type ModelOption = ModelDef
export type ChatConfigPayload = ChatPublicConfig

export type SlashState = {
  open: boolean
  query: string
}

export { handleComposerFormDragOver, runWithBoolFlag } from '@biu/biu-ui/composer-dom'

export function readDroppedUriList(dt: DataTransfer, allowPlainFallback = true): string {
  try {
    return dt.getData('text/uri-list') || (allowPlainFallback ? dt.getData('text/plain') : '') || ''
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
  rawCatalog: ReadonlyArray<{
    id: string
    label: string
    provider: string
    endpointId?: string
    model: string
    note?: string
  }> | undefined,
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
        ? tChat('composer.placeholderPending')
        : tChat('composer.placeholder'),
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
  slashOpen: boolean
  slashHasItems: boolean
  hasPendingImages: boolean
  requestSubmit: () => void
  popLastImage: () => void
}): boolean {
  const { event, mentionOpen, slashOpen, slashHasItems, hasPendingImages } = opts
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
  if (slashOpen) {
    if (event.key === 'Escape') return false
    if (
      slashHasItems &&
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
    event.stopPropagation()
    if (!event.repeat) {
      opts.requestSubmit()
    }
    return true
  }
  if ((event.key === 'Backspace' || event.key === 'Delete') && hasPendingImages && hasOnlyEmptyEditorDoc(opts.view)) {
    event.preventDefault()
    opts.popLastImage()
    return true
  }
  return false
}

export function scrollComposerSelectionIntoEditor(view: {
  dom: HTMLElement
  state: { selection: { head: number } }
  coordsAtPos: (pos: number, side?: number) => { top: number; bottom: number }
}): boolean {
  const box = view.dom.closest<HTMLElement>('.composer-editor')
  if (!box || box.scrollHeight <= box.clientHeight + 1) return true
  try {
    const caret = view.coordsAtPos(view.state.selection.head, 1)
    const rect = box.getBoundingClientRect()
    if (rect.height <= 0) return true
    const margin = 4
    if (caret.top < rect.top + margin) {
      box.scrollTop -= rect.top + margin - caret.top
    } else if (caret.bottom > rect.bottom - margin) {
      box.scrollTop += caret.bottom - (rect.bottom - margin)
    }
  } catch {
    /* jsdom 或尚未完成布局时忽略坐标查询异常 */
  }
  return true
}

export function syncComposerEditorUpdate(opts: {
  editor: Editor
  form: HTMLFormElement | null
  picked: string[]
  pendingImageCount: number
  pick?: PickService
  scheduleCanSubmit: (plain: string, tools: string[], picks: number, imageCount: number) => void
  setExpanded: (expanded: boolean) => void
  setHasEditorPicks?: (hasPicks: boolean) => void
  schedulePersistDraft: (text: string) => void
}): Set<string> {
  const { editor, form, picked, pendingImageCount, pick } = opts
  const packed = serializeComposer(editor)
  opts.setHasEditorPicks?.(packed.refs.length > 0)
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
  const liveKeys = new Set(packed.refs.map((ref) => pickKey(ref)))
  for (const ref of pick?.refs ?? []) {
    const key = pickKey(ref)
    if (!liveKeys.has(key)) pick?.remove(key)
  }
  return liveKeys
}

/** 运行中发送模式：steer = 步间纠偏（不中断，下一步注入）；queue = 排队等本轮结束。 */
export type ComposerSendMode = 'steer' | 'queue'

/** 运行中默认步间纠偏；空闲时一律 wake。 */
export function resolveComposerSendKind(pending: boolean, mode: ComposerSendMode): 'wake' | 'steer' {
  return pending && mode === 'steer' ? 'steer' : 'wake'
}

/** 队列 chip 的展示分类：steer → 纠偏，其余 → 排队。 */
export function inboxKindBadge(kind: string): 'steer' | 'queue' {
  return kind === 'steer' ? 'steer' : 'queue'
}

export async function sendComposerPayload(
  target: ChatComposerTarget,
  editorText: string,
  picked: string[],
  pendingImages: PendingImage[],
  kind: 'wake' | 'inject' | 'steer' = 'wake',
): Promise<boolean | 'read-failed'> {
  const tools = [...picked]
  const fallback = tools.length
    ? tChat('composer.useToolsFallback', { tools: tools.join(', ') })
    : pendingImages.length
      ? tChat('composer.imagePlaceholder')
      : ''
  const text = editorText || fallback
  const packed = await readAllPendingImageDataUrls(pendingImages)
  if (!packed) return 'read-failed'
  return runBoolSafe(() =>
    target.send(
      text,
      kind,
      tools,
      packed.filter((item) => /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(item.url)),
    ),
  )
}


