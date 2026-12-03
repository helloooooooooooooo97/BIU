import { emitAppEvent, onAppEvent } from '@biu/biu-ui/app-events'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowPathIcon,
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  CheckIcon,
  ChevronDownIcon,
  CursorArrowRaysIcon,
  DocumentTextIcon,
  LockClosedIcon,
  RectangleGroupIcon,
  TrashIcon,
  UserGroupIcon,
  UserPlusIcon,
  ViewColumnsIcon,
} from '@heroicons/react/16/solid'
import { apiFetch } from '@biu/biu-ui/api-client'
import { onAppEvents } from '@biu/biu-ui/app-events'
import type { DbRecord } from '@biu/type-file-system'
import { PageBlockStage } from '@biu/core-editor/page-blocks-stage'
import { getBlockEditor, useBlockEditorVersion } from '@biu/core-editor/service'
import { isPageBlockId, pageBlockRecordId, parsePageBlockRecordId } from '@biu/core-editor/page-block-fence'
import type { PickRef } from '@biu/core-pick/web'
import { openBlockInInspector, openSourcePage, pageLabelOf, pageNameFromRecord } from './page-blocks-view.tsx'

export const CHAT_MESSAGE_EMBED_SLOT = 'channel-message-embed'

export type ChatEmbedSlotProps = {
  pick?: PickRef
  channelId?: string
  messageId?: string
  isDm?: boolean
  peerAccountId?: string
  peerName?: string
  channelName?: string
  compact?: boolean
}

export type GrantRole = 'viewer' | 'commenter' | 'editor' | 'manager'

export const GRANT_ROLE_OPTIONS: Array<{ role: GrantRole; label: string; desc: string }> = [
  { role: 'editor', label: '可编辑', desc: '默认 · 可查看、评论并修改正文' },
  { role: 'manager', label: '可管理', desc: '可查看、编辑并管理分享与权限' },
  { role: 'commenter', label: '可评论', desc: '可查看并发表评论' },
  { role: 'viewer', label: '可查看', desc: '仅可浏览页面内容' },
]

export function grantRoleLabel(role: GrantRole): string {
  return GRANT_ROLE_OPTIONS.find((item) => item.role === role)?.label ?? '可编辑'
}

type PreviewFetchResult<T> =
  | { status: 'ok'; record: DbRecord; content: T; pageTitle?: string; schemaFields?: Record<string, { label?: string }> }
  | { status: 'forbidden' }
  | { status: 'deleted' }
  | { status: 'removed'; sourcePageAlive: true }
  | { status: 'error'; message: string }

type PreviewStatusProbe = {
  status: 'accessible' | 'forbidden' | 'deleted'
  canRequest?: boolean
  sourcePageStatus?: 'accessible' | 'forbidden' | 'deleted'
}

async function probePreviewStatus(path: string): Promise<PreviewStatusProbe | null> {
  try {
    const res = await apiFetch(`/api/db/preview-status?path=${encodeURIComponent(path)}`)
    if (!res.ok) return null
    const body = (await res.json().catch(() => null)) as Partial<PreviewStatusProbe> | null
    if (body?.status === 'accessible' || body?.status === 'forbidden' || body?.status === 'deleted') {
      return {
        status: body.status,
        ...(typeof body.canRequest === 'boolean' ? { canRequest: body.canRequest } : {}),
        ...(body.sourcePageStatus ? { sourcePageStatus: body.sourcePageStatus } : {}),
      }
    }
    return null
  } catch {
    return null
  }
}

function isAlreadyAuthorizedError(message: string): boolean {
  return message.includes('已经拥有') || message.includes('更高权限')
}

const CACHE_TTL_MS = 15_000
const previewCache = new Map<string, { at: number; data: PreviewFetchResult<unknown> }>()
const inflightMap = new Map<string, Promise<PreviewFetchResult<unknown>>>()
let cacheRevision = 0
const revisionListeners = new Set<() => void>()

export function invalidateChatPreviewCache() {
  cacheRevision += 1
  previewCache.clear()
  inflightMap.clear()
  for (const fn of revisionListeners) fn()
}

let eventsBound = false
function ensurePreviewCacheEvents() {
  if (eventsBound || typeof window === 'undefined') return
  eventsBound = true
  const bump = () => invalidateChatPreviewCache()
  onAppEvent('fsdb:change', bump)
  onAppEvents(['biu:account-token', 'biu:workspace-profile'], bump)
}

export function usePreviewRevision(): number {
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

/** 解析指向 `/pages/<id>` 的单条记录引用（排除 Range Pick 多选、文本选区、插件块与集合级路径）。 */
export function resolvePageRecordId(pick: PickRef | undefined): string | null {
  if (!pick) return null
  if (Array.isArray(pick.cells) && pick.cells.length > 0) return null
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
    if (path === '/pages' || path === '/pages/') return null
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
  'shareScope',
  'shareRole',
  'parentId',
  'layouts',
  'inheritPermissions',
  'inheritanceMode',
  'accessMode',
  'version',
])

type RecordTagSummary = {
  tags: string[]
  props: Array<{ key: string; label: string; value: string }>
}

export function formatPropValue(val: unknown): string {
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

/** 仅当记录权限角色明确为非管理角色时隐藏授权入口；管理/所有者或本地无 role 标记时允许尝试授权。 */
export function canManageRecord(record: DbRecord): boolean {
  const raw = String(record.shareRole ?? '').trim().toLowerCase()
  if (!raw) return true
  return raw === '管理' || raw === 'manager' || raw === 'owner' || raw === '所有者' || raw === '管理员'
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
  try {
    const pRes = await apiFetch(`/api/db/read?path=${encodeURIComponent(`/pages/${parsed.pageId}`)}`)
    if (!pRes.ok) return { alive: false, title: '' }
    const pBody = (await pRes.json().catch(() => ({}))) as { value?: DbRecord }
    return {
      alive: true,
      title: pageNameFromRecord(pBody.value, parsed.pageId),
    }
  } catch {
    return { alive: false, title: '' }
  }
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

export type PageMetaFetchResult =
  | { status: 'ok'; record: DbRecord; schemaFields?: Record<string, { label?: string }> }
  | { status: 'forbidden' }
  | { status: 'deleted' }
  | { status: 'error'; message: string }

export async function loadPageRecordMeta(recordId: string): Promise<PageMetaFetchResult> {
  const result = await fetchRecordWithCache<string>(`page-meta:${recordId}`, async () => {
    const path = `/pages/${recordId}`
    const res = await apiFetch(`/api/db/read?path=${encodeURIComponent(path)}`)
    if (res.status === 403) return { status: 'forbidden' }
    if (res.status === 404) {
      const probe = await probePreviewStatus(path)
      return probe?.status === 'deleted' ? { status: 'deleted' } : { status: 'forbidden' }
    }
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { code?: string; error?: string }
      if (errBody.code === 'FORBIDDEN') return { status: 'forbidden' }
      if (errBody.code === 'NOT_FOUND') {
        const probe = await probePreviewStatus(path)
        return probe?.status === 'deleted' ? { status: 'deleted' } : { status: 'forbidden' }
      }
      return { status: 'error', message: errBody.error || res.statusText }
    }
    const body = (await res.json()) as {
      value?: DbRecord
      schema?: { fields?: Record<string, { label?: string }> }
    }
    if (!body.value) return { status: 'deleted' }
    return {
      status: 'ok' as const,
      record: body.value,
      content: '',
      schemaFields: body.schema?.fields,
    }
  })
  if (result.status === 'ok') {
    return { status: 'ok', record: result.record, schemaFields: result.schemaFields }
  }
  if (result.status === 'error') return { status: 'error', message: result.message }
  if (result.status === 'deleted') return { status: 'deleted' }
  return { status: 'forbidden' }
}

async function loadPageRecordPreview(recordId: string): Promise<PreviewFetchResult<string>> {
  return fetchRecordWithCache<string>(`page:${recordId}`, async () => {
    const path = `/pages/${recordId}`
    const res = await apiFetch(`/api/db/read?path=${encodeURIComponent(path)}`)
    if (res.status === 403) return { status: 'forbidden' }
    if (res.status === 404) {
      const probe = await probePreviewStatus(path)
      return probe?.status === 'deleted' ? { status: 'deleted' } : { status: 'forbidden' }
    }
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { code?: string; error?: string }
      if (errBody.code === 'FORBIDDEN') return { status: 'forbidden' }
      if (errBody.code === 'NOT_FOUND') {
        const probe = await probePreviewStatus(path)
        return probe?.status === 'deleted' ? { status: 'deleted' } : { status: 'forbidden' }
      }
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

async function classifyMissingBlock(recordId: string): Promise<PreviewFetchResult<unknown>> {
  const path = `/editor-blocks/${recordId}`
  const probe = await probePreviewStatus(path)
  if (probe) {
    if (probe.status === 'forbidden') return { status: 'forbidden' }
    if (probe.status === 'deleted') {
      return probe.sourcePageStatus === 'accessible'
        ? { status: 'removed', sourcePageAlive: true }
        : { status: 'deleted' }
    }
  }
  const parent = await probeSourcePage(recordId)
  if (parent.alive) return { status: 'removed', sourcePageAlive: true }
  const parsed = parsePageBlockRecordId(recordId)
  return parsed?.collection === '/pages' ? { status: 'forbidden' } : { status: 'deleted' }
}

async function loadBlockRecordPreview(recordId: string): Promise<PreviewFetchResult<unknown>> {
  return fetchRecordWithCache<unknown>(`block:${recordId}`, async () => {
    const path = `/editor-blocks/${recordId}`
    const res = await apiFetch(`/api/db/read?path=${encodeURIComponent(path)}`)
    if (res.status === 403) return { status: 'forbidden' }
    if (res.status === 404) return classifyMissingBlock(recordId)
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { code?: string; error?: string }
      if (errBody.code === 'FORBIDDEN') return { status: 'forbidden' }
      if (errBody.code === 'NOT_FOUND') return classifyMissingBlock(recordId)
      return { status: 'error', message: errBody.error || res.statusText }
    }
    const body = (await res.json()) as { value?: DbRecord }
    if (!body.value) return classifyMissingBlock(recordId)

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

    if (isSyntheticMissingBlock(body.value, content)) {
      return classifyMissingBlock(recordId)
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
export function useViewportVisibility(node: HTMLElement | null) {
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

export async function submitAccessRequest(collection: string, recordId: string, requestedRole: GrantRole = 'editor') {
  const res = await apiFetch('/api/account/access-requests', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      collection,
      recordId,
      requestedRole,
      note: '来自聊天预览卡片申请访问',
    }),
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error || '提交申请失败')
  }
}

async function resolveWorkspaceMemberContact(
  accountId: string,
): Promise<{ email: string; collaboratorKind: 'internal' | 'external' } | null> {
  const cleanId = accountId.trim()
  if (!cleanId) return null
  const parseRow = (row: Record<string, unknown> | undefined) => {
    const email = String(row?.email ?? '').trim()
    if (!email) return null
    const kind = String(row?.membershipKind ?? row?.member_kind ?? 'member').trim()
    return {
      email,
      collaboratorKind: (kind === 'member' ? 'internal' : 'external') as 'internal' | 'external',
    }
  }
  try {
    const readRes = await apiFetch(`/api/db/read?path=${encodeURIComponent(`/workspace-members/${cleanId}`)}`)
    if (readRes.ok) {
      const readBody = (await readRes.json().catch(() => ({}))) as { value?: Record<string, unknown> }
      const hit = parseRow(readBody.value)
      if (hit) return hit
    }
  } catch {
    /* fallback to list */
  }
  try {
    const listRes = await apiFetch('/api/db/list?path=%2Fworkspace-members&limit=200')
    if (listRes.ok) {
      const listBody = (await listRes.json().catch(() => ({}))) as { items?: Array<Record<string, unknown>> }
      const matched = (listBody.items ?? []).find((item) => String(item.id ?? '').trim() === cleanId)
      const hit = parseRow(matched)
      if (hit) return hit
    }
  } catch {
    /* ignore */
  }
  return null
}

export async function grantRecordFromChat(payload: {
  collection: string
  recordId: string
  role: GrantRole
  channelId?: string
  accountId?: string
}) {
  const res = await apiFetch('/api/account/access', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    const errMsg = body.error || '授权失败'
    // 兼容尚未重启/升级到 accountId 路由的后端：自动反查 /workspace-members 邮箱并降级按 email 授权
    if (payload.accountId && res.status === 400 && errMsg.includes('邮箱')) {
      const contact = await resolveWorkspaceMemberContact(payload.accountId)
      if (contact) {
        const retryRes = await apiFetch('/api/account/access', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            collection: payload.collection,
            recordId: payload.recordId,
            role: payload.role,
            email: contact.email,
            collaboratorKind: contact.collaboratorKind,
          }),
        })
        if (retryRes.ok) {
          if (typeof window !== 'undefined') {
            emitAppEvent('fsdb:change')
          }
          return
        }
        const retryBody = (await retryRes.json().catch(() => ({}))) as { error?: string }
        throw new Error(retryBody.error || errMsg)
      }
    }
    throw new Error(errMsg)
  }
  if (typeof window !== 'undefined') {
    emitAppEvent('fsdb:change')
  }
}

/** 聊天流中的 Page Record 活体预览卡（方案 A 中性无权/已删卡片 + 区分私聊个人授权与群聊动态授权）。 */
export const PageRecordPreviewCard = memo(function PageRecordPreviewCard({
  pick,
  channelId,
  isDm,
  peerAccountId,
  peerName,
}: ChatEmbedSlotProps) {
  const recordId = useMemo(() => resolvePageRecordId(pick), [pick])
  const rev = usePreviewRevision()
  const [cardNode, setCardNode] = useState<HTMLDivElement | null>(null)
  const { everVisible } = useViewportVisibility(cardNode)

  const [state, setState] = useState<PreviewFetchResult<string> | null>(null)
  const [reqPhase, setReqPhase] = useState<'idle' | 'submitting' | 'sent' | 'error'>('idle')
  const [reqError, setReqError] = useState('')
  const [grantMenuOpen, setGrantMenuOpen] = useState(false)
  const [grantMenuPos, setGrantMenuPos] = useState<{ top?: number; bottom?: number; right: number } | null>(null)
  const [grantPhase, setGrantPhase] = useState<'idle' | 'granting' | 'granted' | 'error'>('idle')
  const [grantedRole, setGrantedRole] = useState<GrantRole | null>(null)
  const [grantError, setGrantError] = useState('')
  const grantBtnRef = useRef<HTMLButtonElement | null>(null)
  const grantMenuRef = useRef<HTMLDivElement | null>(null)

  const toggleGrantMenu = () => {
    if (grantMenuOpen) {
      setGrantMenuOpen(false)
      return
    }
    const rect = grantBtnRef.current?.getBoundingClientRect()
    if (rect && typeof window !== 'undefined') {
      const right = Math.max(8, window.innerWidth - rect.right)
      const spaceBelow = window.innerHeight - rect.bottom
      if (spaceBelow < 190 && rect.top > 190) {
        setGrantMenuPos({ bottom: Math.max(8, window.innerHeight - rect.top + 6), right })
      } else {
        setGrantMenuPos({ top: Math.max(8, rect.bottom + 6), right })
      }
    } else {
      setGrantMenuPos({ top: 48, right: 16 })
    }
    setGrantMenuOpen(true)
  }

  useEffect(() => {
    if (!grantMenuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (grantBtnRef.current?.contains(target) || grantMenuRef.current?.contains(target)) return
      setGrantMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setGrantMenuOpen(false)
    }
    const onScrollOrResize = () => setGrantMenuOpen(false)
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', onScrollOrResize, true)
    window.addEventListener('resize', onScrollOrResize)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', onScrollOrResize, true)
      window.removeEventListener('resize', onScrollOrResize)
    }
  }, [grantMenuOpen])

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
  const grantTarget =
    isDm && peerAccountId
      ? { kind: 'account' as const, id: peerAccountId, label: peerName?.trim() || '对方' }
      : !isDm && channelId
        ? { kind: 'channel' as const, id: channelId, label: '本群' }
        : null

  const runGrant = (role: GrantRole) => {
    if (!grantTarget) return
    setGrantMenuOpen(false)
    setGrantPhase('granting')
    setGrantError('')
    const payload =
      grantTarget.kind === 'account'
        ? { collection: '/pages', recordId, role, accountId: grantTarget.id }
        : { collection: '/pages', recordId, role, channelId: grantTarget.id }
    void grantRecordFromChat(payload)
      .then(() => {
        setGrantedRole(role)
        setGrantPhase('granted')
      })
      .catch((err) => {
        setGrantPhase('error')
        setGrantError(err instanceof Error ? err.message : '授权失败')
      })
  }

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
          <div className="flex shrink-0 items-center gap-1.5">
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
                      const msg = err instanceof Error ? err.message : '申请失败'
                      if (isAlreadyAuthorizedError(msg)) {
                        setReqPhase('idle')
                        setState({ status: 'deleted' })
                        return
                      }
                      setReqPhase('error')
                      setReqError(msg)
                    })
                }}
              >
                {reqPhase === 'submitting' ? '提交中…' : '申请访问'}
              </button>
            )}
            <button
              type="button"
              data-testid={`chat-page-preview-retry-${recordId}`}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title="重新检查权限"
              aria-label="重新检查权限"
              onClick={() => invalidateChatPreviewCache()}
            >
              <ArrowPathIcon className="size-3.5" />
            </button>
          </div>
          {reqError ? (
            <div className="w-full text-[11.5px] text-(--biu-color-danger)" data-testid={`chat-page-preview-req-error-${recordId}`}>
              {reqError}
            </div>
          ) : null}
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

    if (state.status !== 'ok') return null

    const { record, content, schemaFields } = state
    const title = String(record.title ?? record.name ?? record.label ?? fallbackLabel ?? recordId).trim() || recordId
    const icon = typeof record.icon === 'string' && record.icon.trim() ? record.icon.trim() : ''
    const scopeLabel = typeof record.shareScope === 'string' ? record.shareScope.trim() : ''
    const excerpt = extractMarkdownExcerpt(content)
    const meta = extractPageSummaryMeta(record, schemaFields)
    const showGrant = Boolean(grantTarget && canManageRecord(record))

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
            {scopeLabel ? (
              <span className="shrink-0 text-[11px] text-(--biu-color-text-subtle)">
                · {scopeLabel}
              </span>
            ) : null}
          </button>

          <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
            {showGrant && grantTarget ? (
              <div className="relative">
                <button
                  ref={grantBtnRef}
                  type="button"
                  disabled={grantPhase === 'granting'}
                  data-testid={`chat-page-preview-grant-${recordId}`}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-md border-0 px-1.5 py-1 text-[11px] font-medium transition-colors ${
                    grantPhase === 'granted'
                      ? 'bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/15 dark:text-emerald-400'
                      : 'bg-transparent text-(--biu-color-text-subtle) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)'
                  }`}
                  title={
                    grantTarget.kind === 'account'
                      ? `将此页面直接授权给 ${grantTarget.label}`
                      : '将此页面动态授权给当前群聊（退群自动收回）'
                  }
                  onClick={toggleGrantMenu}
                >
                  {grantPhase === 'granted' ? (
                    <>
                      <CheckIcon className="size-3.5" />
                      <span>
                        已授权给{grantTarget.label}（{grantRoleLabel(grantedRole ?? 'editor')}）
                      </span>
                    </>
                  ) : (
                    <>
                      {grantTarget.kind === 'account' ? (
                        <UserPlusIcon className="size-3.5" />
                      ) : (
                        <UserGroupIcon className="size-3.5" />
                      )}
                      <span>{grantPhase === 'granting' ? '授权中…' : `授权给${grantTarget.label}`}</span>
                      <ChevronDownIcon className="size-3 opacity-70" />
                    </>
                  )}
                </button>
                {grantMenuOpen && grantMenuPos && typeof document !== 'undefined'
                  ? createPortal(
                      <div
                        ref={grantMenuRef}
                        role="menu"
                        data-testid={`chat-page-preview-grant-menu-${recordId}`}
                        style={{
                          position: 'fixed',
                          zIndex: 9999,
                          right: grantMenuPos.right,
                          ...(grantMenuPos.top !== undefined ? { top: grantMenuPos.top } : {}),
                          ...(grantMenuPos.bottom !== undefined ? { bottom: grantMenuPos.bottom } : {}),
                        }}
                        className="w-48 rounded-[var(--biu-radius-popover)] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) p-1 shadow-(--biu-shadow-popover)"
                      >
                        <div className="px-2 py-1 text-[10.5px] font-medium text-(--biu-color-text-subtle)">
                          {grantTarget.kind === 'account'
                            ? `个人授权 · ${grantTarget.label}`
                            : '动态群授权 · 退群收回'}
                        </div>
                        {GRANT_ROLE_OPTIONS.map((opt) => (
                          <button
                            key={opt.role}
                            type="button"
                            role="menuitem"
                            data-testid={`chat-page-preview-grant-role-${opt.role}-${recordId}`}
                            className="flex w-full cursor-pointer flex-col items-start rounded-md border-0 bg-transparent px-2 py-1.5 text-left transition-colors hover:bg-(--biu-color-bg-popover-hover)"
                            onClick={() => runGrant(opt.role)}
                          >
                            <span className="text-[12px] font-medium text-(--biu-color-text)">{opt.label}</span>
                            <span className="text-[10.5px] text-(--biu-color-text-subtle)">{opt.desc}</span>
                          </button>
                        ))}
                      </div>,
                      document.body,
                    )
                  : null}
              </div>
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

        {grantError ? (
          <div
            data-testid={`chat-page-preview-grant-error-${recordId}`}
            className="text-[11.5px] text-(--biu-color-danger)"
          >
            授权失败：{grantError}
          </div>
        ) : null}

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

/** 聊天流中的 Page Block 活体预览卡（复用 PageBlockStage、稳定视口懒挂载防卡顿、方案 A 中性无权态与删块溯源）。 */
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
          <div className="flex shrink-0 items-center gap-1.5">
            {canRequestParent && parsedId ? (
              reqPhase === 'sent' ? (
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
                        const msg = err instanceof Error ? err.message : '申请失败'
                        if (isAlreadyAuthorizedError(msg)) {
                          setReqPhase('idle')
                          setState({ status: 'removed', sourcePageAlive: true })
                          return
                        }
                        setReqPhase('error')
                        setReqError(msg)
                      })
                  }}
                >
                  {reqPhase === 'submitting' ? '提交中…' : '申请访问源页面'}
                </button>
              )
            ) : null}
            <button
              type="button"
              data-testid={`chat-block-preview-retry-${recordId}`}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
              title="重新检查权限"
              aria-label="重新检查权限"
              onClick={() => invalidateChatPreviewCache()}
            >
              <ArrowPathIcon className="size-3.5" />
            </button>
          </div>
          {reqError ? <div className="w-full text-[11.5px] text-(--biu-color-danger)">{reqError}</div> : null}
        </div>
      )
    }

    if (state.status === 'deleted') {
      return (
        <div
          data-testid={`chat-block-preview-deleted-${recordId}`}
          className="flex items-center gap-2 rounded-xl border border-dashed border-(--biu-color-border) bg-(--biu-color-bg-subtle)/70 px-3.5 py-2 text-[12px] text-(--biu-color-text-subtle)"
        >
          <TrashIcon className="size-3.5 shrink-0 opacity-70" />
          <span className="truncate">
            原页面或组件已删除
            {fallbackLabel && fallbackLabel !== recordId ? `（原引用：${fallbackLabel}）` : ''}
          </span>
        </div>
      )
    }

    if (state.status === 'removed') {
      return (
        <div
          data-testid={`chat-block-preview-deleted-${recordId}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-(--biu-color-border) bg-(--biu-color-bg-subtle)/70 px-3.5 py-2 text-[12px] text-(--biu-color-text-subtle)"
        >
          <div className="flex min-w-0 items-center gap-2">
            <TrashIcon className="size-3.5 shrink-0 opacity-70" />
            <span className="truncate">
              该组件已从原页面移除
              {fallbackLabel && fallbackLabel !== recordId ? `（原引用：${fallbackLabel}）` : ''}
            </span>
          </div>
          {parsedId?.collection === '/pages' && parsedId.pageId ? (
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
