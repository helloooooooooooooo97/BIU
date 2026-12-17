import { getLocale, t as i18nT, type Locale } from '@biu/public-i18n'
import { callApiResult } from '@biu/web-client/typed-api'
import { CHANNEL_CONTRACTS } from '@biu/types/api-contracts'
import { localizeSessionMascotTitle } from '@biu/types/session'
import { emitAppEvent } from '@biu/web-client/app-events'
import { normalizeRecordIconValue } from '@biu/biu-ui'
import { channelAppPath } from '@biu/web-session-view'
import { actionVisibleToUser } from '@biu/type-file-system'
import { localizeBuiltinViewTitle } from '../inspector-panels.ts'
import { setChatOverlay, requestComposerFocus } from '../chat-overlay.ts'
import {
  NAV_ACTION_IDS,
  OBSERVABILITY_COMMAND_KEYWORDS,
  PER_KIND,
  SEARCH_SCOPES,
  SEARCH_SKIP_ACTION_IDS,
  type SearchAction,
  type SearchHit,
  type SearchHitKind,
  type SearchKind,
  type SearchMascot,
} from './types.ts'

export function recordTitle(row: Record<string, unknown>) {
  const title = row.title ?? row.name ?? row.label
  const text = String(title ?? '').trim()
  return text || String(row.id ?? '')
}

function pushTags(into: string[], value: unknown) {
  if (!Array.isArray(value)) return
  for (const item of value) {
    const text = String(item ?? '').trim()
    if (text) into.push(text)
  }
}

/** 列表行上的标签：tag.tags、config.tag.tags；旧 tags 只当遗留标签名。 */
export function tagsFromRecord(row: Record<string, unknown>) {
  const tags: string[] = []
  const tag = row.tag
  if (tag && typeof tag === 'object' && !Array.isArray(tag)) {
    pushTags(tags, (tag as { tags?: unknown }).tags)
  }
  const config = row.config
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    const nested = (config as { tag?: unknown }).tag
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      pushTags(tags, (nested as { tags?: unknown }).tags)
    }
  }
  return [...new Set(tags)]
}

export function pluginRecordEnabled(row?: Record<string, unknown>) {
  return (
    row?.running === true ||
    row?.running === 'true' ||
    row?.enabled === true ||
    row?.enabled === 'true'
  )
}

/** 与列表 RecordMark 相同：支持 Emoji（最多两枚）、矢量图标（icon:...）与头像图片（img:... / img-circle:...）。 */
export function recordEmoji(row: Record<string, unknown>) {
  return normalizeRecordIconValue(row.emoji)
}

export function recordMascot(row: Record<string, unknown>): SearchMascot | undefined {
  const raw = row.mascot
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const mascot = raw as { shape?: unknown; color?: unknown; eye?: unknown }
  if (typeof mascot.shape !== 'string' || typeof mascot.color !== 'string') return undefined
  return {
    shape: mascot.shape,
    color: mascot.color,
    ...(typeof mascot.eye === 'number' ? { eye: mascot.eye } : {}),
  }
}

export function recordUpdatedAt(row: Record<string, unknown>) {
  const updated = Number(row.updatedAt)
  if (Number.isFinite(updated) && updated) return updated
  const created = Number(row.createdAt)
  return Number.isFinite(created) ? created : 0
}

export function pickRecentHits<T extends { id: string; updatedAt?: number }>(items: T[], limit = PER_KIND) {
  return [...items]
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || left.id.localeCompare(right.id))
    .slice(0, limit)
}

export function matchActionWhen(record: Record<string, unknown>, when?: Record<string, unknown>) {
  if (!when) return true
  for (const [key, expected] of Object.entries(when)) {
    const actual = record[key]
    if (expected === true || expected === false) {
      const flag = actual === true || actual === 'true'
      if (flag !== expected) return false
      continue
    }
    if (String(actual ?? '') !== String(expected)) return false
  }
  return true
}

export function placedRowActions(actions: SearchAction[] | undefined) {
  return (actions ?? []).filter((action) => {
    if (!actionVisibleToUser(action)) return false
    if (NAV_ACTION_IDS.has(action.id)) return false
    if (SEARCH_SKIP_ACTION_IDS.has(action.id)) return false
    const places = action.placement ?? ['row', 'detail']
    return places.includes('row')
  })
}

export function visibleRowActions(actions: SearchAction[] | undefined, record: Record<string, unknown> | undefined) {
  const row = record ?? {}
  return placedRowActions(actions).filter((action) => matchActionWhen(row, action.when))
}

export function searchCollection(kind: SearchHitKind) {
  if (kind === 'session') return '/agents'
  if (kind === 'command') return '/commands'
  return SEARCH_SCOPES.find((item) => item.id === kind)?.path ?? `/${kind}`
}

export function viewOpenTarget(hit: { kind: SearchHitKind; id: string; record?: Record<string, unknown> }) {
  const tablePath = String(hit.record?.tablePath ?? '').trim()
  const viewId = String(hit.record?.viewId ?? '').trim()
  if (hit.kind !== 'view' || !tablePath || !viewId) return null
  return { collection: tablePath, viewId }
}

/** Enter：右侧检查器打开，不改路由、不换主 Session。 */
export function openSearchHit(hit: { kind: SearchHitKind; id: string; record?: Record<string, unknown> }) {
  if (hit.kind === 'command' && hit.id === 'open-observability') {
    emitAppEvent('biu:open-observability-tab', { tab: 'e2e-traces' })
    return
  }
  const view = viewOpenTarget(hit)
  emitAppEvent('biu:inspector-reveal', {
    ...(view ?? { collection: searchCollection(hit.kind), recordId: hit.id }),
    unique: true,
  })
}

/** Shift+Enter：左侧主区打开并改路由；只有会话会换成主 Session。 */
export function searchHref(hit: { kind: SearchHitKind; id: string; record?: Record<string, unknown> }) {
  const view = viewOpenTarget(hit)
  if (view) return `/database${view.collection}/view/${encodeURIComponent(view.viewId)}`
  if (hit.kind === 'session') return `/agents/${encodeURIComponent(hit.id)}`
  const collection = searchCollection(hit.kind)
  return `/database${collection}/record/${encodeURIComponent(hit.id)}`
}

export function matchLocal(title: string, id: string, needle: string) {
  if (!needle) return true
  return title.toLowerCase().includes(needle) || id.toLowerCase().includes(needle)
}

export function asSearchActions(value: unknown): SearchAction[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is SearchAction => {
    if (!item || typeof item !== 'object') return false
    const action = item as SearchAction
    return typeof action.id === 'string' && typeof action.label === 'string' && actionVisibleToUser(action)
  })
}

export function hitFromRow(kind: SearchKind, row: Record<string, unknown>, actions: SearchAction[]): SearchHit {
  const id = String(row.id ?? '')
  return {
    kind,
    id,
    title: recordTitle(row),
    tags: tagsFromRecord(row),
    updatedAt: recordUpdatedAt(row),
    emoji: recordEmoji(row),
    mascot: recordMascot(row),
    record: row,
    actions,
  }
}

export function executeSearchHitOpen(
  hit: SearchHit,
  side: 'right' | 'left',
  opts?: { navigate?: (to: string) => void; onDone?: () => void },
) {
  if (hit.kind === 'command' && hit.id === 'open-observability') {
    emitAppEvent('biu:open-observability-tab', { tab: 'e2e-traces' })
    opts?.onDone?.()
    return
  }
  if (hit.kind === 'message') {
    const chId = String(hit.record?.channelId ?? '').trim()
    opts?.onDone?.()
    if (chId && opts?.navigate) {
      setChatOverlay(false)
      opts.navigate(`${channelAppPath(chId)}?msg=${encodeURIComponent(hit.id)}`)
    }
    return
  }
  if (hit.kind === 'member') {
    opts?.onDone?.()
    void callApiResult(CHANNEL_CONTRACTS.openOrCreateDm, {
      body: { targetAccountId: hit.id },
    })
      .then((res) => (res.ok ? (res.data as { channel?: { id?: string } }) : null))
      .then((body) => {
        const channelId = String(body?.channel?.id ?? '').trim()
        if (!channelId || !opts?.navigate) return
        setChatOverlay(false)
        opts.navigate(channelAppPath(channelId))
      })
      .catch(() => undefined)
    return
  }
  if (side === 'left' && hit.kind === 'session' && opts?.navigate) {
    const href = searchHref(hit)
    setChatOverlay(false)
    opts.navigate(href)
  } else {
    openSearchHit(hit)
  }
  opts?.onDone?.()
  if (side === 'left' && hit.kind === 'session') requestComposerFocus()
}

export function matchesObservabilityCommand(needle: string, localizedTitle: string): boolean {
  if (!needle) return false
  if (localizedTitle.toLowerCase().includes(needle)) return true
  return OBSERVABILITY_COMMAND_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw))
}

export function displaySearchHitTitle(item: SearchHit, locale: Locale = getLocale()): string {
  const raw = String(item.title ?? '')
  if (!raw) return raw
  if (item.kind === 'view') {
    const view = viewOpenTarget(item)
    return localizeBuiltinViewTitle(raw, view?.collection, view?.viewId, locale)
  }
  if (item.kind === 'page' && raw === '未命名页面') {
    return i18nT('shell:workbench.home.unnamedPage', undefined, { locale })
  }
  if (item.kind === 'session') {
    const mascot = item.mascot ?? recordMascot(item.record ?? {})
    return localizeSessionMascotTitle(raw, mascot, locale) || raw
  }
  return raw
}
