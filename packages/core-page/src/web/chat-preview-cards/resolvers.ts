import { formatDateTimeIntl } from '@biu/public-i18n'
import type { DbRecord } from '@biu/type-file-system'
import { isPageBlockId, pageBlockRecordId, parsePageBlockRecordId } from '@biu/type-file-system/page-block-fence'
import type { PickRef } from '@biu/core-pick/web'
import { tPage } from '../locales/index.ts'
import type { RecordTagSummary } from './types.ts'

export function isAlreadyAuthorizedError(message: string): boolean {
  const lower = message.toLowerCase()
  return (
    message.includes('已经拥有') ||
    message.includes('已拥有该权限') ||
    message.includes('更高权限') ||
    (lower.includes('already') && lower.includes('access'))
  )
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
    .replace(/^:::(?:editorBlock|pageBlock)[^\n]*\n[\s\S]*?\n:::/gm, tPage('excerpt.block'))
    .replace(/```[\s\S]*?```/g, tPage('excerpt.code'))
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
  'emoji',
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
  'dependsOn',
  'views',
  'propViews',
  'layouts',
  'inheritPermissions',
  'inheritanceMode',
  'accessMode',
  'version',
])

export function recordHeaderIcon(record: DbRecord): string {
  const raw = record.emoji || record.icon
  return typeof raw === 'string' && raw.trim() ? raw.trim() : ''
}

export function formatPropValue(val: unknown): string {
  if (val == null) return ''
  if (typeof val === 'boolean') return val ? tPage('prop.yes') : tPage('prop.no')
  if (typeof val === 'number') {
    if (val > 1_500_000_000_000 && val < 3_000_000_000_000) {
      return formatDateTimeIntl(val, { month: 'short', day: 'numeric' }) || String(val)
    }
    return String(val)
  }
  if (typeof val === 'string') return val.trim()
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item) : ''))
      .filter(Boolean)
      .slice(0, 3)
      .join(tPage('prop.listSeparator'))
  }
  return ''
}

export function extractPageSummaryMeta(
  record: DbRecord,
  schemaFields?: Record<string, { label?: string }>,
): RecordTagSummary {
  const props: Array<{ key: string; label: string; value: string }> = []
  const seenKeys = new Set<string>()

  const rawTag = record.tag
  let tagObj: { values?: Record<string, Record<string, unknown>> } | null = null
  if (rawTag && typeof rawTag === 'object' && !Array.isArray(rawTag)) {
    tagObj = rawTag as { values?: Record<string, Record<string, unknown>> }
  } else if (typeof rawTag === 'string' && rawTag.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawTag) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        tagObj = parsed as { values?: Record<string, Record<string, unknown>> }
      }
    } catch {
      /* ignore */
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

  return { props }
}

/** 仅当记录权限角色明确为非管理角色时隐藏授权入口；管理/所有者或本地无 role 标记时允许尝试授权。 */
export function canManageRecord(record: DbRecord): boolean {
  const raw = String(record.shareRole ?? '').trim().toLowerCase()
  if (!raw) return true
  return raw === '管理' || raw === 'manager' || raw === 'owner' || raw === '所有者' || raw === '管理员'
}
