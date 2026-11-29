import { memo, useEffect, useMemo, useState } from 'react'
import {
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  CheckIcon,
  CursorArrowRaysIcon,
  DocumentTextIcon,
  LockClosedIcon,
  RectangleGroupIcon,
  TrashIcon,
  UserGroupIcon,
  ViewColumnsIcon,
} from '@heroicons/react/16/solid'
import { apiFetch } from '@biu/biu-ui/api-client'
import { onAppEvents } from '@biu/biu-ui/app-events'
import { parseFsdbChange, type DbRecord } from '@biu/type-file-system'
import {
  PageBlockStage,
  getBlockEditor,
  isPageBlockId,
  pageBlockRecordId,
  parsePageBlockRecordId,
  useBlockEditorVersion,
} from '@biu/core-editor/web'
import type { PickRef } from '@biu/core-pick/web'
import { openBlockInInspector, openSourcePage, pageLabelOf, pageNameFromRecord } from './page-blocks-view.tsx'

export const CHAT_MESSAGE_EMBED_SLOT = 'channel-message-embed'

export type ChatEmbedSlotProps = {
  pick?: PickRef
  channelId?: string
  messageId?: string
  compact?: boolean
}

type PreviewFetchResult<T> =
  | { status: 'ok'; record: DbRecord; content: T; pageTitle?: string; schemaFields?: Record<string, { label?: string }> }
  | { status: 'forbidden' }
  | { status: 'deleted'; sourcePageAlive?: boolean }
  | { status: 'error'; message: string }

const CACHE_TTL_MS = 15_000
const previewCache = new Map<string, { at: number; data: PreviewFetchResult<unknown> }>()
const inflightMap = new Map<string, Promise<PreviewFetchResult<unknown>>>()
const sourcePageProbeCache = new Map<string, { at: number; data: { alive: boolean; title: string } }>()
const sourcePageProbeInflight = new Map<string, Promise<{ alive: boolean; title: string }>>()
let cacheRevision = 0
const revisionListeners = new Set<() => void>()

export function invalidateChatPreviewCache() {
  cacheRevision += 1
  previewCache.clear()
  inflightMap.clear()
  sourcePageProbeCache.clear()
  sourcePageProbeInflight.clear()
  for (const fn of revisionListeners) fn()
}

let eventsBound = false
function ensurePreviewCacheEvents() {
  if (eventsBound || typeof window === 'undefined') return
  eventsBound = true
  const bump = () => invalidateChatPreviewCache()
  const onFsdbChange = (event: Event) => {
    const detail = parseFsdbChange(event)
    if (detail.scope === 'tags' || detail.scope === 'views') return
    if (detail.path && detail.path !== '/' && detail.path !== '/pages' && detail.path !== '/editor-blocks') {
      return
    }
    invalidateChatPreviewCache()
  }
  window.addEventListener('fsdb:change', onFsdbChange)
  onAppEvents(['biu:account-token', 'biu:workspace-profile'], bump)
}

function usePreviewRevision(): number {
  const [rev, setRev] = useState(cacheRevision)
  useEffect(() => {
    ensurePreviewCacheEvents()
    const fn = () => setRev(cacheRevision)
    revisionListeners.add(fn)
    return () => {
      revisionListeners.delete(fn)
    }
  }, [])
  return rev
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function parseTwoSegmentPath(raw: string): { collection: string; recordId: string } | null {
  const clean = raw.trim().replace(/^\/+/, '').replace(/\/+$/, '')
  if (!clean) return null
  const parts = clean.split('/')
  if (parts.length !== 2) return null
  const collection = `/${parts[0]}`
  const recordId = parts[1]?.trim() ?? ''
  if (!recordId) return null
  return { collection, recordId }
}

/** 解析指向 `/pages/<id>` 的引用（排除文本选区、插件块等子级 Pick，避免重复渲染）。 */
export function resolvePageRecordId(pick: PickRef | undefined): string | null {
  if (!pick) return null
  const kind = String(pick.kind ?? '').trim().toLowerCase()
  if (
    kind === 'block' ||
    kind === 'plugin' ||
    kind === 'sandbox' ||
    kind === 'html' ||
    kind === 'text' ||
    kind === 'file'
  ) {
    return null
  }
  const path = String(pick.path ?? '').trim()
  if (path) {
    const parsed = parseTwoSegmentPath(path)
    if (parsed && parsed.collection === '/pages') return parsed.recordId
    if (parsed && parsed.collection !== '/pages') return null
  }
  const route = String(pick.route ?? '').trim()
  const routeMatch = /\/database\/pages\/record\/([^/?#]+)/.exec(route)
  if (routeMatch?.[1]) {
    const id = safeDecode(routeMatch[1]).trim()
    if (id) return id
  }
  if (kind === 'page' || kind === 'pages') {
    const id = String(pick.id ?? '').trim()
    if (id) return id
  }
  return null
}

/** 解析指向 `/editor-blocks/<recordId>` 的引用（同时兼容 `@` 组件芯片、链接粘贴与 `⌘L` 框选插件块）。 */
export function resolveBlockRecordId(pick: PickRef | undefined): string | null {
  if (!pick) return null
  const path = String(pick.path ?? '').trim()
  if (path.startsWith('/editor-blocks/')) {
    const id = path.slice('/editor-blocks/'.length).trim()
    if (id) return id
  }
  const route = String(pick.route ?? '').trim()
  const routeMatch = /\/database\/editor-blocks\/record\/([^/?#]+)/.exec(route)
  if (routeMatch?.[1]) {
    const id = safeDecode(routeMatch[1]).trim()
    if (id) return id
  }
  const kind = String(pick.kind ?? '').trim().toLowerCase()
  const id = String(pick.id ?? '').trim()
  if ((kind === 'block' || kind === 'blocks' || kind === 'editor-blocks') && id && parsePageBlockRecordId(id)) {
    return id
  }
  // ⌘L Pick 点选页面内的插件块：kind='plugin', id='<blockId>', path='/<collection>/<pageId>'
  if (kind === 'plugin' && isPageBlockId(id) && path) {
    const host = parseTwoSegmentPath(path)
    if (host) {
      return pageBlockRecordId(host.collection, host.recordId, id)
    }
  }
  return null
}

/** 提取适合在聊天卡片展示的 2 行纯文本摘要（移除 Markdown 语法与 pageBlock 代码围栏）。 */
export function extractMarkdownExcerpt(raw: unknown, maxChars = 160): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  let text = raw
    .replace(/^:::(?:editorBlock|pageBlock)[^\n]*\n[\s\S]*?\n:::/gm, '[组件]')
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\[@[^\]]*label="([^"]+)"[^\]]*\]/g, '@$1')
    .replace(/\[@[^\]]*\]/g, '')
    .replace(/^[#>*\-\d.\s]+/gm, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars - 1).trimEnd()}…`
  }
  return text
}

const SKIP_PREVIEW_FIELDS = new Set([
  'id',
  'title',
  'name',
  'label',
  'icon',
  'banner',
  'notes',
  'content',
  'tag',
  'tags',
  'createdAt',
  'updatedAt',
  'createdBy',
  'updatedBy',
  'deletedAt',
  'collection',
  'workspaceId',
  'share',
  'version',
])

type RecordTagSummary = {
  tags: string[]
  props: Array<{ key: string; label: string; value: string }>
}

function formatPropValue(val: unknown): string {
  if (val == null) return ''
  if (typeof val === 'boolean') return val ? '是' : '否'
  if (typeof val === 'number') {
    if (val > 1_500_000_000_000 && val < 3_000_000_000_000) {
      try {
        return new Date(val).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })
      } catch {
        return String(val)
      }
    }
    return String(val)
  }
  if (typeof val === 'string') return val.trim()
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item) : ''))
      .filter(Boolean)
      .slice(0, 3)
      .join('、')
  }
  return ''
}

export function extractPageSummaryMeta(
  record: DbRecord,
  schemaFields?: Record<string, { label?: string }>,
): RecordTagSummary {
  const tags: string[] = []
  const props: Array<{ key: string; label: string; value: string }> = []
  const seenKeys = new Set<string>()

  const rawTag = record.tag
  let tagObj: { tags?: unknown; values?: Record<string, Record<string, unknown>> } | null = null
  if (rawTag && typeof rawTag === 'object' && !Array.isArray(rawTag)) {
    tagObj = rawTag as { tags?: unknown; values?: Record<string, Record<string, unknown>> }
  } else if (typeof rawTag === 'string' && rawTag.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawTag) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        tagObj = parsed as { tags?: unknown; values?: Record<string, Record<string, unknown>> }
      }
    } catch {
      /* ignore */
    }
  }
  if (Array.isArray(tagObj?.tags)) {
    for (const t of tagObj.tags) {
      const s = String(t ?? '').trim()
      if (s && !tags.includes(s)) tags.push(s)
    }
  }
  if (tagObj?.values && typeof tagObj.values === 'object') {
    for (const group of Object.values(tagObj.values)) {
      if (!group || typeof group !== 'object') continue
      for (const [k, v] of Object.entries(group)) {
        if (props.length >= 4 || SKIP_PREVIEW_FIELDS.has(k) || seenKeys.has(k)) continue
        const formatted = formatPropValue(v)
        if (!formatted || formatted.length > 48) continue
        seenKeys.add(k)
        props.push({ key: k, label: k, value: formatted })
      }
    }
  }

  for (const [k, v] of Object.entries(record)) {
    if (props.length >= 4 || SKIP_PREVIEW_FIELDS.has(k) || k.startsWith('_') || seenKeys.has(k)) continue
    const formatted = formatPropValue(v)
    if (!formatted || formatted.length > 48) continue
    seenKeys.add(k)
    props.push({ key: k, label: schemaFields?.[k]?.label || k, value: formatted })
  }

  return { tags: tags.slice(0, 4), props }
}

function isSyntheticMissingBlock(record: DbRecord, content: unknown): boolean {
  const kind = String(record.blockKind ?? record.kind ?? '').trim()
  const plugin = String(record.plugin ?? '').trim()
  const hasContent =
    content != null &&
    (typeof content === 'string' ? content.trim().length > 0 : Object.keys(content as Record<string, unknown>).length > 0)
  return !kind && !plugin && !hasContent
}

async function probeSourcePage(recordId: string): Promise<{ alive: boolean; title: string }> {
  const parsed = parsePageBlockRecordId(recordId)
  if (!parsed || parsed.collection !== '/pages' || !parsed.pageId) {
    return { alive: false, title: '' }
  }
  const pageId = parsed.pageId
  const now = Date.now()
  const cachedPage = previewCache.get(`page:${pageId}`)
  if (cachedPage && now - cachedPage.at < CACHE_TTL_MS) {
    if (cachedPage.data.status === 'ok') {
      return { alive: true, title: pageNameFromRecord(cachedPage.data.record, pageId) }
    }
    if (cachedPage.data.status === 'deleted' || cachedPage.data.status === 'forbidden') {
      return { alive: false, title: '' }
    }
  }
  const cachedProbe = sourcePageProbeCache.get(pageId)
  if (cachedProbe && now - cachedProbe.at < CACHE_TTL_MS) {
    return cachedProbe.data
  }
  const inflight = sourcePageProbeInflight.get(pageId)
  if (inflight) return inflight

  const req = (async (): Promise<{ alive: boolean; title: string }> => {
    try {
      const pRes = await apiFetch(`/api/db/read?path=${encodeURIComponent(`/pages/${pageId}`)}`)
      if (!pRes.ok) return { alive: false, title: '' }
      const pBody = (await pRes.json().catch(() => ({}))) as { value?: DbRecord }
      return {
        alive: true,
        title: pageNameFromRecord(pBody.value, pageId),
      }
    } catch {
      return { alive: false, title: '' }
    }
  })()
    .then((result) => {
      sourcePageProbeCache.set(pageId, { at: Date.now(), data: result })
      return result
    })
    .finally(() => {
      if (sourcePageProbeInflight.get(pageId) === req) sourcePageProbeInflight.delete(pageId)
    })
  sourcePageProbeInflight.set(pageId, req)
  return req
}

async function fetchRecordWithCache<T>(
  cacheKey: string,
  loader: () => Promise<PreviewFetchResult<T>>,
): Promise<PreviewFetchResult<T>> {
  const now = Date.now()
  const cached = previewCache.get(cacheKey)
  if (cached && now - cached.at < CACHE_TTL_MS) {
    return cached.data as PreviewFetchResult<T>
  }
  const existing = inflightMap.get(cacheKey)
  if (existing) return existing as Promise<PreviewFetchResult<T>>
  const req = loader()
    .then((result) => {
      previewCache.set(cacheKey, { at: Date.now(), data: result })
      return result
    })
    .finally(() => {
      if (inflightMap.get(cacheKey) === req) inflightMap.delete(cacheKey)
    })
  inflightMap.set(cacheKey, req as Promise<PreviewFetchResult<unknown>>)
  return req
}

async function loadPageRecordPreview(recordId: string): Promise<PreviewFetchResult<string>> {
  return fetchRecordWithCache<string>(`page:${recordId}`, async () => {
    const path = `/pages/${recordId}`
    const res = await apiFetch(`/api/db/read?path=${encodeURIComponent(path)}`)
    if (res.status === 403) return { status: 'forbidden' }
    if (res.status === 404) return { status: 'deleted' }
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { code?: string; error?: string }
      if (errBody.code === 'FORBIDDEN') return { status: 'forbidden' }
      if (errBody.code === 'NOT_FOUND') return { status: 'deleted' }
      return { status: 'error', message: errBody.error || res.statusText }
    }
    const body = (await res.json()) as {
      value?: DbRecord
      schema?: { fields?: Record<string, { label?: string }> }
    }
    if (!body.value) return { status: 'deleted' }

    let content: string = typeof body.value.notes === 'string' ? body.value.notes : ''
    if (!content) {
      try {
        const cRes = await apiFetch(`/api/db/content?path=${encodeURIComponent(path)}`)
        if (cRes.ok) {
          const cBody = (await cRes.json()) as { value?: unknown }
          if (typeof cBody.value === 'string') content = cBody.value
        }
      } catch {
        /* ignore excerpt fetch failure */
      }
    }
    return {
      status: 'ok' as const,
      record: body.value,
      content,
      schemaFields: body.schema?.fields,
    }
  })
}

async function loadBlockRecordPreview(recordId: string): Promise<PreviewFetchResult<unknown>> {
  return fetchRecordWithCache<unknown>(`block:${recordId}`, async () => {
    const path = `/editor-blocks/${recordId}`
    const res = await apiFetch(`/api/db/read?path=${encodeURIComponent(path)}`)
    if (res.status === 403) return { status: 'forbidden' }
    if (res.status === 404) {
      const parent = await probeSourcePage(recordId)
      return { status: 'deleted', sourcePageAlive: parent.alive }
    }
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { code?: string; error?: string }
      if (errBody.code === 'FORBIDDEN') return { status: 'forbidden' }
      if (errBody.code === 'NOT_FOUND') {
        const parent = await probeSourcePage(recordId)
        return { status: 'deleted', sourcePageAlive: parent.alive }
      }
      return { status: 'error', message: errBody.error || res.statusText }
    }
    const body = (await res.json()) as { value?: DbRecord }
    if (!body.value) {
      const parent = await probeSourcePage(recordId)
      return { status: 'deleted', sourcePageAlive: parent.alive }
    }

    // 后端合成的已删除块若已附带 sourcePageAlive，直接返回，避免无意义的 /api/db/content 与 404 /pages/<id> 探活请求
    if (isSyntheticMissingBlock(body.value, body.value.data) && typeof body.value.sourcePageAlive === 'boolean') {
      return { status: 'deleted', sourcePageAlive: body.value.sourcePageAlive }
    }

    let content: unknown = body.value.data
    try {
      const cRes = await apiFetch(`/api/db/content?path=${encodeURIComponent(path)}`)
      if (cRes.ok) {
        const cBody = (await cRes.json()) as { value?: unknown }
        if (cBody.value !== undefined && cBody.value !== '') content = cBody.value
      }
    } catch {
      /* fallback to row.data */
    }

    // page-blocks-collection 对索引中不存在的块会返回 syntheticBlockRecord（无 blockKind/plugin/data）
    if (isSyntheticMissingBlock(body.value, content)) {
      if (typeof body.value.sourcePageAlive === 'boolean') {
        return { status: 'deleted', sourcePageAlive: body.value.sourcePageAlive }
      }
      const parent = await probeSourcePage(recordId)
      return { status: 'deleted', sourcePageAlive: parent.alive }
    }

    let pageTitle = pageLabelOf(body.value)
    if (!pageTitle) {
      const parent = await probeSourcePage(recordId)
      if (parent.title) pageTitle = parent.title
    }

    return { status: 'ok', record: body.value, content, pageTitle }
  })
}

/**
 * 视口可见性监听：必须挂在稳定不销毁的外层容器节点上，
 * 避免 loading -> loaded 切换 DOM 节点导致旧节点卸载触发 isIntersecting=false。
 */
function useViewportVisibility(node: HTMLElement | null) {
  const hasIO = typeof IntersectionObserver !== 'undefined'
  const [everVisible, setEverVisible] = useState(!hasIO)
  const [currentlyVisible, setCurrentlyVisible] = useState(!hasIO)

  useEffect(() => {
    if (!hasIO) {
      setEverVisible(true)
      setCurrentlyVisible(true)
      return
    }
    if (!node) return

    // 同步首帧视口判断：刚发出的消息已在视口内时立刻可见，无闪烁
    if (typeof window !== 'undefined' && typeof node.getBoundingClientRect === 'function') {
      const rect = node.getBoundingClientRect()
      const vh = window.innerHeight || 0
      if (vh > 0 && rect.height > 0 && rect.bottom >= -240 && rect.top <= vh + 240) {
        setEverVisible(true)
        setCurrentlyVisible(true)
      }
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const hit = entries.some((entry) => entry.isIntersecting)
        setCurrentlyVisible(hit)
        if (hit) setEverVisible(true)
      },
      { rootMargin: '240px 0px' },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasIO, node])

  return { everVisible, currentlyVisible }
}

async function submitAccessRequest(collection: string, recordId: string) {
  const res = await apiFetch('/api/account/access-requests', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      collection,
      recordId,
      requestedRole: 'viewer',
      note: '来自聊天预览卡片申请访问',
    }),
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error || '提交申请失败')
  }
}

async function grantRecordToChannel(collection: string, recordId: string, channelId: string) {
  const res = await apiFetch('/api/account/access', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      collection,
      recordId,
      role: 'viewer',
      channelId,
    }),
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error || '授权失败')
  }
}

/** 聊天流中的 Page Record 活体预览卡（按观看者实时鉴权，支持一键右侧打开、授权给本聊天组、申请访问及已删除降级）。 */
export const PageRecordPreviewCard = memo(function PageRecordPreviewCard({
  pick,
  channelId,
}: ChatEmbedSlotProps) {
  const recordId = useMemo(() => resolvePageRecordId(pick), [pick])
  const rev = usePreviewRevision()
  const [cardNode, setCardNode] = useState<HTMLDivElement | null>(null)
  const { everVisible } = useViewportVisibility(cardNode)

  const [state, setState] = useState<PreviewFetchResult<string> | null>(null)
  const [reqPhase, setReqPhase] = useState<'idle' | 'submitting' | 'sent' | 'error'>('idle')
  const [reqError, setReqError] = useState('')
  const [grantPhase, setGrantPhase] = useState<'idle' | 'granting' | 'granted' | 'denied'>('idle')

  useEffect(() => {
    if (!recordId || !everVisible) return
    let alive = true
    void loadPageRecordPreview(recordId).then((result) => {
      if (alive) setState(result)
    })
    return () => {
      alive = false
    }
  }, [recordId, everVisible, rev])

  if (!recordId) return null

  const fallbackLabel = String(pick?.label ?? pick?.title ?? '').trim()

  const renderInner = () => {
    if (!state) {
      return (
        <div
          data-testid={`chat-page-preview-loading-${recordId}`}
          className="flex items-center gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2.5 text-[12px] text-(--biu-color-text-subtle)"
        >
          <DocumentTextIcon className="size-4 shrink-0 opacity-50" />
          <span className="truncate">正在加载页面预览{fallbackLabel ? `：${fallbackLabel}` : '…'}</span>
        </div>
      )
    }

    if (state.status === 'forbidden') {
      return (
        <div
          data-testid={`chat-page-preview-locked-${recordId}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2.5 text-[12.5px]"
        >
          <div className="flex min-w-0 items-center gap-2 text-(--biu-color-text-muted)">
            <LockClosedIcon className="size-4 shrink-0 text-(--biu-color-icon)" />
            <span className="truncate">无权查看此页面</span>
          </div>
          <div className="flex items-center gap-2">
            {reqPhase === 'sent' ? (
              <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-emerald-600 dark:text-emerald-400">
                <CheckIcon className="size-3.5" />
                已提交申请
              </span>
            ) : (
              <button
                type="button"
                disabled={reqPhase === 'submitting'}
                data-testid={`chat-page-preview-request-${recordId}`}
                className="cursor-pointer rounded-md border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-2.5 py-1 text-[11.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover) disabled:opacity-50"
                onClick={() => {
                  setReqPhase('submitting')
                  setReqError('')
                  void submitAccessRequest('/pages', recordId)
                    .then(() => setReqPhase('sent'))
                    .catch((err) => {
                      setReqPhase('error')
                      setReqError(err instanceof Error ? err.message : '申请失败')
                    })
                }}
              >
                {reqPhase === 'submitting' ? '提交中…' : '申请访问'}
              </button>
            )}
            {reqError ? <span className="text-[11px] text-(--biu-color-danger)">{reqError}</span> : null}
          </div>
        </div>
      )
    }

    if (state.status === 'deleted') {
      return (
        <div
          data-testid={`chat-page-preview-deleted-${recordId}`}
          className="flex items-center gap-2 rounded-xl border border-dashed border-(--biu-color-border) bg-(--biu-color-bg-subtle)/70 px-3.5 py-2 text-[12px] text-(--biu-color-text-subtle)"
        >
          <TrashIcon className="size-3.5 shrink-0 opacity-70" />
          <span className="truncate">
            页面已删除或移入回收站
            {fallbackLabel && fallbackLabel !== recordId ? `（原引用：${fallbackLabel}）` : ''}
          </span>
        </div>
      )
    }

    if (state.status === 'error') {
      return (
        <div className="flex items-center gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2 text-[12px] text-(--biu-color-text-subtle)">
          <DocumentTextIcon className="size-3.5 shrink-0 opacity-60" />
          <span className="truncate">页面预览加载失败：{state.message}</span>
        </div>
      )
    }

    const { record, content, schemaFields } = state
    const title = String(record.title ?? record.name ?? record.label ?? fallbackLabel ?? recordId).trim() || recordId
    const icon = typeof record.icon === 'string' && record.icon.trim() ? record.icon.trim() : ''
    const excerpt = extractMarkdownExcerpt(content)
    const meta = extractPageSummaryMeta(record, schemaFields)

    return (
      <article
        data-testid={`chat-page-preview-${recordId}`}
        className="group/pagecard flex flex-col gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2.5 transition-colors"
      >
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left"
            onClick={() => openSourcePage(recordId)}
            title={`在右侧打开页面：${title}`}
          >
            {icon ? (
              <span className="shrink-0 text-[15px] leading-none" aria-hidden>
                {icon}
              </span>
            ) : (
              <DocumentTextIcon className="size-4 shrink-0 text-(--biu-color-icon)" />
            )}
            <span className="truncate text-[13.5px] font-semibold text-(--biu-color-text) group-hover/pagecard:underline">
              {title}
            </span>
            <span className="shrink-0 rounded bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[10.5px] font-medium text-(--biu-color-text-subtle)">
              页面
            </span>
          </button>

          <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
            {channelId && grantPhase !== 'denied' ? (
              <button
                type="button"
                disabled={grantPhase === 'granting' || grantPhase === 'granted'}
                data-testid={`chat-page-preview-grant-${recordId}`}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1.5 py-1 text-[11px] font-medium text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text) disabled:cursor-default"
                title="将此页面的查看权限动态授权给当前聊天组（退群自动收回）"
                onClick={() => {
                  setGrantPhase('granting')
                  void grantRecordToChannel('/pages', recordId, channelId)
                    .then(() => setGrantPhase('granted'))
                    .catch(() => setGrantPhase('denied'))
                }}
              >
                {grantPhase === 'granted' ? (
                  <>
                    <CheckIcon className="size-3.5 text-emerald-500" />
                    <span className="text-emerald-600 dark:text-emerald-400">已授权本聊天</span>
                  </>
                ) : (
                  <>
                    <UserGroupIcon className="size-3.5" />
                    <span>{grantPhase === 'granting' ? '授权中…' : '授权本聊天'}</span>
                  </>
                )}
              </button>
            ) : null}
            <button
              type="button"
              data-testid={`chat-page-preview-open-${recordId}`}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1.5 py-1 text-[11px] font-medium text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title="在右侧检查器打开"
              onClick={() => openSourcePage(recordId)}
            >
              <ViewColumnsIcon className="size-3.5" />
              <span>打开</span>
            </button>
          </div>
        </div>

        {meta.props.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {meta.props.map((item) => (
              <span
                key={item.key}
                className="inline-flex max-w-[200px] items-center gap-1 rounded-md bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[11px]"
              >
                <span className="shrink-0 text-(--biu-color-text-subtle)">{item.label}</span>
                <span className="truncate font-medium text-(--biu-color-text)">{item.value}</span>
              </span>
            ))}
          </div>
        ) : null}

        {excerpt ? (
          <p className="m-0 line-clamp-2 text-[12.5px] leading-[1.5] text-(--biu-color-text-muted)">
            {excerpt}
          </p>
        ) : null}
      </article>
    )
  }

  return <div ref={setCardNode}>{renderInner()}</div>
})

/** 聊天流中的 Page Block 活体预览卡（复用 PageBlockStage、稳定视口懒挂载防卡顿、继承父 Page RBAC 与删块溯源）。 */
export const PageBlockPreviewCard = memo(function PageBlockPreviewCard({
  pick,
}: ChatEmbedSlotProps) {
  useBlockEditorVersion()
  const recordId = useMemo(() => resolveBlockRecordId(pick), [pick])
  const rev = usePreviewRevision()
  const [cardNode, setCardNode] = useState<HTMLDivElement | null>(null)
  const { everVisible, currentlyVisible } = useViewportVisibility(cardNode)

  const [state, setState] = useState<PreviewFetchResult<unknown> | null>(null)
  const [interactive, setInteractive] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [reqPhase, setReqPhase] = useState<'idle' | 'submitting' | 'sent' | 'error'>('idle')
  const [reqError, setReqError] = useState('')

  useEffect(() => {
    if (!recordId || !everVisible) return
    let alive = true
    void loadBlockRecordPreview(recordId).then((result) => {
      if (alive) setState(result)
    })
    return () => {
      alive = false
    }
  }, [recordId, everVisible, rev])

  if (!recordId) return null

  const fallbackLabel = String(pick?.label ?? pick?.title ?? '').trim()
  const parsedId = parsePageBlockRecordId(recordId)

  const renderInner = () => {
    if (!state) {
      return (
        <div
          data-testid={`chat-block-preview-loading-${recordId}`}
          className="flex items-center gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2.5 text-[12px] text-(--biu-color-text-subtle)"
        >
          <RectangleGroupIcon className="size-4 shrink-0 opacity-50" />
          <span className="truncate">正在加载组件预览{fallbackLabel ? `：${fallbackLabel}` : '…'}</span>
        </div>
      )
    }

    if (state.status === 'forbidden') {
      const canRequestParent = Boolean(parsedId?.collection === '/pages' && parsedId.pageId)
      return (
        <div
          data-testid={`chat-block-preview-locked-${recordId}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2.5 text-[12.5px]"
        >
          <div className="flex min-w-0 items-center gap-2 text-(--biu-color-text-muted)">
            <LockClosedIcon className="size-4 shrink-0 text-(--biu-color-icon)" />
            <span className="truncate">无权查看此组件</span>
          </div>
          {canRequestParent && parsedId ? (
            <div className="flex items-center gap-2">
              {reqPhase === 'sent' ? (
                <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-emerald-600 dark:text-emerald-400">
                  <CheckIcon className="size-3.5" />
                  已提交申请
                </span>
              ) : (
                <button
                  type="button"
                  disabled={reqPhase === 'submitting'}
                  data-testid={`chat-block-preview-request-${recordId}`}
                  className="cursor-pointer rounded-md border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-2.5 py-1 text-[11.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover) disabled:opacity-50"
                  onClick={() => {
                    setReqPhase('submitting')
                    setReqError('')
                    void submitAccessRequest(parsedId.collection, parsedId.pageId)
                      .then(() => setReqPhase('sent'))
                      .catch((err) => {
                        setReqPhase('error')
                        setReqError(err instanceof Error ? err.message : '申请失败')
                      })
                  }}
                >
                  {reqPhase === 'submitting' ? '提交中…' : '申请访问源页面'}
                </button>
              )}
              {reqError ? <span className="text-[11px] text-(--biu-color-danger)">{reqError}</span> : null}
            </div>
          ) : null}
        </div>
      )
    }

    if (state.status === 'deleted') {
      const canOpenSourcePage = Boolean(state.sourcePageAlive && parsedId?.collection === '/pages' && parsedId.pageId)
      return (
        <div
          data-testid={`chat-block-preview-deleted-${recordId}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-(--biu-color-border) bg-(--biu-color-bg-subtle)/70 px-3.5 py-2 text-[12px] text-(--biu-color-text-subtle)"
        >
          <div className="flex min-w-0 items-center gap-2">
            <TrashIcon className="size-3.5 shrink-0 opacity-70" />
            <span className="truncate">
              {canOpenSourcePage ? '该组件已从原页面移除' : '原页面或组件已删除'}
              {fallbackLabel && fallbackLabel !== recordId ? `（原引用：${fallbackLabel}）` : ''}
            </span>
          </div>
          {canOpenSourcePage && parsedId ? (
            <button
              type="button"
              data-testid={`chat-block-preview-source-page-${recordId}`}
              className="shrink-0 cursor-pointer rounded-md border border-(--biu-color-border) bg-(--biu-color-bg-muted) px-2 py-0.5 text-[11.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover)"
              onClick={() => openSourcePage(parsedId.pageId)}
            >
              查看原页面
            </button>
          ) : null}
        </div>
      )
    }

    if (state.status === 'error') {
      return (
        <div className="flex items-center gap-2 rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3.5 py-2 text-[12px] text-(--biu-color-text-subtle)">
          <RectangleGroupIcon className="size-3.5 shrink-0 opacity-60" />
          <span className="truncate">组件预览加载失败：{state.message}</span>
        </div>
      )
    }

    const { record, content, pageTitle } = state
    const kind = String(record.blockKind ?? record.kind ?? '').trim()
    const spec = getBlockEditor()?.block(kind)
    const kindLabel = spec?.label || kind || '组件'
    const rawTitle = String(record.title ?? '').trim()
    const rawBlockId = String(record.blockId ?? parsedId?.blockId ?? '').trim()
    const title = (rawTitle && rawTitle !== rawBlockId ? rawTitle : fallbackLabel || kindLabel) || kindLabel
    const pageId = String(record.pageId ?? parsedId?.pageId ?? '').trim()
    const pageLabel = pageLabelOf(record, pageTitle)

    return (
      <article
        data-testid={`chat-block-preview-${recordId}`}
        className="flex flex-col overflow-hidden rounded-xl border border-(--biu-color-border) bg-(--biu-color-bg-subtle)"
      >
        <header className="flex items-center justify-between gap-2 border-b border-(--biu-color-border) bg-(--biu-color-bg-muted)/55 px-3 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <RectangleGroupIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
            <span className="truncate text-[12.5px] font-semibold text-(--biu-color-text)">{title}</span>
            {kindLabel && kindLabel !== title ? (
              <span className="shrink-0 rounded bg-(--biu-color-bg-muted) px-1.5 py-0.5 text-[10.5px] font-medium text-(--biu-color-text-subtle)">
                {kindLabel}
              </span>
            ) : null}
            {pageId ? (
              <button
                type="button"
                data-testid={`chat-block-preview-breadcrumb-${recordId}`}
                className="min-w-0 max-w-[140px] cursor-pointer truncate border-0 bg-transparent p-0 text-[11.5px] text-(--biu-color-text-subtle) transition-colors hover:text-(--biu-color-text) hover:underline"
                title={pageLabel ? `打开来源页面：${pageLabel}` : '打开来源页面'}
                onClick={() => openSourcePage(pageId)}
              >
                · {pageLabel || '来源页面'}
              </button>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-0.5 whitespace-nowrap">
            <button
              type="button"
              data-testid={`chat-block-preview-interact-${recordId}`}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md border-0 px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
                interactive
                  ? 'bg-(--biu-color-bg-hover) text-(--biu-color-text) ring-1 ring-inset ring-(--biu-color-border)'
                  : 'bg-transparent text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)'
              }`}
              title={interactive ? '切回只读预览（防滚屏误触）' : '启用组件交互'}
              onClick={() => setInteractive((v) => !v)}
            >
              <CursorArrowRaysIcon className="size-3.5" />
              <span>{interactive ? '交互中' : '交互'}</span>
            </button>
            <button
              type="button"
              data-testid={`chat-block-preview-expand-${recordId}`}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title={expanded ? '收起高度' : '展开完整高度'}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? <ArrowsPointingInIcon className="size-3.5" /> : <ArrowsPointingOutIcon className="size-3.5" />}
              <span>{expanded ? '收起' : '展开'}</span>
            </button>
            <button
              type="button"
              data-testid={`chat-block-preview-open-${recordId}`}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title="在右侧检查器打开组件"
              onClick={() => openBlockInInspector(recordId)}
            >
              <ViewColumnsIcon className="size-3.5" />
              <span>打开</span>
            </button>
          </div>
        </header>

        <div
          className={`relative px-3 py-2.5 ${expanded ? '' : 'max-h-[340px] overflow-hidden'}`}
        >
          {currentlyVisible ? (
            <div
              className={`page-editor page-blocks-view ${interactive ? '' : 'pointer-events-none select-none'}`}
            >
              <PageBlockStage row={record} raw={content ?? record.data} writable={interactive} />
            </div>
          ) : (
            <div className="flex h-[120px] items-center justify-center text-[12px] text-(--biu-color-text-subtle)">
              组件滚出视口已暂停渲染
            </div>
          )}

          {!expanded && currentlyVisible ? (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 bottom-0 h-7 bg-gradient-to-t from-(--biu-color-bg-subtle) to-transparent"
            />
          ) : null}
        </div>
      </article>
    )
  }

  return <div ref={setCardNode}>{renderInner()}</div>
})
