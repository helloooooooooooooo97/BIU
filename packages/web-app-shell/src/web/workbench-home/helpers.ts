import { t as i18nT } from '@biu/public-i18n'
import { normalizeRecordIconValue } from '@biu/biu-ui'
import { apiFetch } from '@biu/web-client/api-client'
import { callApiResult } from '@biu/web-client/typed-api'
import { FSDB_CONTRACTS } from '@biu/types/api-contracts'
import { recordUpdatedAt } from '../shell-search.tsx'
import {
  normalizeHomeStarredRecords,
  normalizeHomeStarredViews,
  normalizePinnedAgents,
} from '../workbench-nav-rail.tsx'
import type {
  HomeFeedSnapshot,
  RecentCardBanner,
  RecentDataRow,
  RecentNoticeRow,
  RecentPageRow,
  RecentViewRow,
  StarredRecordMeta,
} from './types.ts'

export const RECENT_UPDATED_EXCLUDED_COLLECTIONS = [
  '/agents',
  '/sessions',
  '/workspace-members',
  '/channels',
  '/_inspector-catalog',
  '/data',
  '/trash',
] as const

const RECENT_UPDATED_EXCLUDED_SET = new Set<string>(RECENT_UPDATED_EXCLUDED_COLLECTIONS)

export function normalizeRecentCollectionPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '/') return ''
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  const normalized = withSlash.replace(/\/+$/, '')
  if (!normalized || normalized === '/') return ''
  return normalized === '/sessions' ? '/agents' : normalized
}

export function isExcludedRecentUpdatedCollection(path: string): boolean {
  const normalized = normalizeRecentCollectionPath(path)
  return !normalized || RECENT_UPDATED_EXCLUDED_SET.has(normalized)
}

export function greetingKeyForHour(hour: number) {
  if (hour >= 5 && hour < 11) return 'workbench.home.greeting.morning'
  if (hour >= 11 && hour < 14) return 'workbench.home.greeting.noon'
  if (hour >= 14 && hour < 18) return 'workbench.home.greeting.afternoon'
  return 'workbench.home.greeting.evening'
}

export function rowTitle(row: Record<string, unknown>, fallback = i18nT('shell:workbench.home.unnamed')) {
  const raw = String(row.title ?? row.name ?? row.label ?? '').trim()
  return raw || fallback
}

export function isSafeBannerImageUrl(raw: string): boolean {
  const url = raw.trim()
  if (!url) return false
  if (url.startsWith('/api/')) return true
  if (url.startsWith('data:image/')) return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export function clampBannerPositionY(value: unknown, fallback = 50): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10))
}

export function parseRecentBanner(raw: unknown): RecentCardBanner | null {
  if (raw == null || raw === false || raw === '') return null
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return null
    if (isSafeBannerImageUrl(text) && !text.startsWith('<')) {
      return { kind: 'image', url: text, positionY: 50 }
    }
    return { kind: 'html', html: text }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (rec.kind === 'image' || (typeof rec.url === 'string' && !rec.html && !rec.source)) {
    const url = typeof rec.url === 'string' ? rec.url.trim() : ''
    if (!isSafeBannerImageUrl(url)) return null
    const fallbackBg = typeof rec.fallbackBg === 'string' && rec.fallbackBg.trim() ? rec.fallbackBg.trim() : undefined
    return {
      kind: 'image',
      url,
      positionY: clampBannerPositionY(rec.positionY, 50),
      ...(fallbackBg ? { fallbackBg } : {}),
    }
  }
  const html = typeof rec.html === 'string' ? rec.html : typeof rec.source === 'string' ? rec.source : ''
  if (!html.trim()) return null
  return { kind: rec.kind === 'htmlframe' ? 'htmlframe' : 'html', html }
}

export function recentBannerSrcDoc(html: string): string {
  const trimmed = html.trim()
  if (/^\s*<(!doctype|html[\s>])/i.test(trimmed)) return trimmed
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;height:100%;max-height:100%;overflow:hidden;background:transparent}*{box-sizing:border-box}</style></head><body>${html}</body></html>`
}

export function parsePageRow(row: Record<string, unknown>): RecentPageRow | null {
  const id = String(row.id ?? '').trim()
  if (!id) return null
  const banner = parseRecentBanner(row.banner) ?? undefined
  return {
    id,
    title: rowTitle(row, i18nT('shell:workbench.home.unnamedPage')),
    emoji: normalizeRecordIconValue(row.emoji) || undefined,
    ...(banner ? { banner } : {}),
    updatedAt: recordUpdatedAt(row),
    record: row,
  }
}

export function parseDataOverviewRow(row: Record<string, unknown>): RecentDataRow | null {
  const collection = normalizeRecentCollectionPath(String(row.tablePath ?? ''))
  if (isExcludedRecentUpdatedCollection(collection)) return null
  const rawSourceId = String(row.sourceId ?? '').trim()
  const rawId = String(row.id ?? '').trim()
  const stampedPrefix = `${collection}::`
  const id =
    rawSourceId ||
    (rawId.startsWith(stampedPrefix) ? rawId.slice(stampedPrefix.length).trim() : rawId)
  if (!id) return null
  const banner = parseRecentBanner(row.banner) ?? undefined
  const fallbackTitle =
    collection === '/pages'
      ? i18nT('shell:workbench.home.unnamedPage')
      : i18nT('shell:workbench.home.unnamed')
  const collectionLabel = String(row.table ?? '').trim() || collection.replace(/^\/+/, '')
  return {
    id,
    collection,
    collectionLabel,
    title: rowTitle(row, fallbackTitle),
    emoji: normalizeRecordIconValue(row.emoji) || undefined,
    ...(banner ? { banner } : {}),
    updatedAt: recordUpdatedAt(row),
    record: row,
  }
}

export function parseViewRow(row: Record<string, unknown>): RecentViewRow | null {
  const id = String(row.id ?? '').trim()
  const tablePath = String(row.tablePath ?? '').trim()
  const viewId = String(row.viewId ?? '').trim()
  if (!id || !tablePath || !viewId) return null
  const banner = parseRecentBanner(row.banner) ?? undefined
  return {
    id,
    title: rowTitle(row, i18nT('shell:workbench.home.unnamedView')),
    tablePath,
    viewId,
    ...(banner ? { banner } : {}),
    updatedAt: recordUpdatedAt(row),
    record: row,
  }
}

export function parseNoticeRow(row: Record<string, unknown>): RecentNoticeRow | null {
  const id = String(row.id ?? '').trim()
  if (!id) return null
  const read = row.read === true || row.read === 'true'
  return {
    id,
    title: rowTitle(row, String(row.body ?? i18nT('shell:workbench.home.newNotice')).slice(0, 60)),
    read,
    href: typeof row.href === 'string' ? row.href.trim() : undefined,
    updatedAt: recordUpdatedAt(row),
    record: row,
  }
}

export function extractCreatedId(data: Record<string, unknown> | undefined): string {
  if (!data) return ''
  const items = data.items
  if (Array.isArray(items) && items.length) {
    const first = items[0]
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      const rec = first as { id?: unknown; path?: unknown; value?: unknown }
      if (rec.value && typeof rec.value === 'object' && !Array.isArray(rec.value)) {
        const vid = (rec.value as { id?: unknown }).id
        if (typeof vid === 'string' && vid.trim()) return vid.trim()
      }
      if (typeof rec.id === 'string' && rec.id.trim()) return rec.id.trim()
      if (typeof rec.path === 'string' && rec.path.trim()) {
        const seg = rec.path.trim().split('/').filter(Boolean).pop()
        if (seg) return seg
      }
    }
  }
  const ids = data.ids
  if (Array.isArray(ids) && typeof ids[0] === 'string' && ids[0].trim()) return ids[0].trim()
  if (typeof data.id === 'string' && data.id.trim()) return data.id.trim()
  const record = data.record
  if (record && typeof record === 'object' && !Array.isArray(record)) {
    const rid = (record as { id?: unknown }).id
    if (typeof rid === 'string' && rid.trim()) return rid.trim()
  }
  return ''
}

export async function fetchHomeNoticesSummary(
  signal: AbortSignal,
): Promise<{ recentNotices?: RecentNoticeRow[]; unreadNoticeCount?: number } | null> {
  try {
    const [noticesRes, unreadNoticesRes] = await Promise.all([
      callApiResult(FSDB_CONTRACTS.list, {
        query: { path: '/notices', limit: 5, offset: 0, q: '', sort: 'updatedAt', dir: 'desc', filter: '{}' },
        signal,
      }),
      callApiResult(FSDB_CONTRACTS.list, {
        query: {
          path: '/notices',
          limit: 1,
          offset: 0,
          q: '',
          sort: 'updatedAt',
          dir: 'desc',
          filter: JSON.stringify({ read: false }),
          columns: 'id',
        },
        signal,
      }),
    ])
    if (signal.aborted) return null
    const out: { recentNotices?: RecentNoticeRow[]; unreadNoticeCount?: number } = {}
    if (noticesRes.ok) {
      const rows = Array.isArray((noticesRes.data as { items?: unknown }).items)
        ? (noticesRes.data as { items: Array<Record<string, unknown>> }).items
        : []
      out.recentNotices = rows.map(parseNoticeRow).filter((row): row is RecentNoticeRow => Boolean(row))
    }
    if (unreadNoticesRes.ok) {
      const total = (unreadNoticesRes.data as { total?: unknown }).total
      if (typeof total === 'number' && Number.isFinite(total)) {
        out.unreadNoticeCount = Math.max(0, Math.floor(total))
      }
    }
    if (out.unreadNoticeCount === undefined && out.recentNotices) {
      out.unreadNoticeCount = out.recentNotices.filter((row) => !row.read).length
    }
    return out
  } catch {
    return null
  }
}

export async function fetchHomeFeedSnapshot(signal: AbortSignal): Promise<HomeFeedSnapshot | null> {
  try {
    const [dataRes, pagesRes, viewsRes, noticesSummary, agentsRes, starredRes] = await Promise.all([
      callApiResult(FSDB_CONTRACTS.list, {
        query: {
          path: '/data',
          limit: 24,
          offset: 0,
          q: '',
          sort: 'updatedAt',
          dir: 'desc',
          filter: JSON.stringify({ $excludeTables: RECENT_UPDATED_EXCLUDED_COLLECTIONS }),
          columns: 'id,title,table,tablePath,sourceId,emoji,banner,updatedAt,createdAt',
        },
        signal,
      }),
      callApiResult(FSDB_CONTRACTS.list, {
        query: {
          path: '/pages',
          limit: 8,
          offset: 0,
          q: '',
          sort: 'updatedAt',
          dir: 'desc',
          filter: '{}',
          columns: 'id,title,emoji,banner,updatedAt,createdAt',
        },
        signal,
      }),
      callApiResult(FSDB_CONTRACTS.list, {
        query: {
          path: '/views',
          limit: 6,
          offset: 0,
          q: '',
          sort: 'updatedAt',
          dir: 'desc',
          filter: '{}',
          columns: 'id,title,tablePath,viewId,banner,updatedAt,createdAt',
        },
        signal,
      }),
      fetchHomeNoticesSummary(signal),
      callApiResult(FSDB_CONTRACTS.list, {
        query: {
          path: '/agents',
          limit: 12,
          offset: 0,
          q: '',
          sort: 'updatedAt',
          dir: 'desc',
          filter: '{}',
          columns: 'id,banner',
        },
        signal,
      }),
      apiFetch('/api/account/starred', { signal })
        .then(async (res) => (res.ok ? ((await res.json()) as Record<string, unknown>) : null))
        .catch(() => null),
    ])
    if (signal.aborted) return null

    const out: HomeFeedSnapshot = {}
    if (dataRes.ok) {
      const rows = Array.isArray((dataRes.data as { items?: unknown }).items)
        ? (dataRes.data as { items: Array<Record<string, unknown>> }).items
        : []
      out.recentData = rows.map(parseDataOverviewRow).filter((row): row is RecentDataRow => Boolean(row))
    }
    if (pagesRes.ok) {
      const rows = Array.isArray((pagesRes.data as { items?: unknown }).items)
        ? (pagesRes.data as { items: Array<Record<string, unknown>> }).items
        : []
      out.recentPages = rows.map(parsePageRow).filter((row): row is RecentPageRow => Boolean(row))
    }
    if (viewsRes.ok) {
      const rows = Array.isArray((viewsRes.data as { items?: unknown }).items)
        ? (viewsRes.data as { items: Array<Record<string, unknown>> }).items
        : []
      out.recentViews = rows
        .map(parseViewRow)
        .filter((row): row is RecentViewRow => Boolean(row && row.tablePath !== '/_inspector-catalog'))
    }
    if (noticesSummary?.recentNotices) {
      out.recentNotices = noticesSummary.recentNotices
    }
    if (noticesSummary?.unreadNoticeCount !== undefined) {
      out.unreadNoticeCount = noticesSummary.unreadNoticeCount
    }
    if (agentsRes.ok) {
      const rows = Array.isArray((agentsRes.data as { items?: unknown }).items)
        ? (agentsRes.data as { items: Array<Record<string, unknown>> }).items
        : []
      const nextBanners: Record<string, RecentCardBanner> = {}
      for (const row of rows) {
        const id = String(row.id ?? '').trim()
        const parsed = id ? parseRecentBanner(row.banner) : null
        if (id && parsed) nextBanners[id] = parsed
      }
      out.agentBanners = nextBanners
    }
    if (starredRes && typeof starredRes === 'object') {
      if (Array.isArray(starredRes.starredViews)) {
        out.starredViews = normalizeHomeStarredViews(starredRes.starredViews)
      }
      if (Array.isArray(starredRes.starredRecords)) {
        out.starredRecords = normalizeHomeStarredRecords(starredRes.starredRecords)
      }
      if (Array.isArray(starredRes.pinnedAgents)) {
        out.pinnedAgents = normalizePinnedAgents(starredRes.pinnedAgents)
      }
    }
    return out
  } catch {
    // Silent fallback when offline or in isolated unit tests
    return null
  }
}

export async function fetchStarredRecordMeta(
  byPath: Map<string, string[]>,
  signal: AbortSignal,
): Promise<Record<string, StarredRecordMeta>> {
  const nextMeta: Record<string, StarredRecordMeta> = {}
  await Promise.all(
    [...byPath.entries()].map(async ([colPath, ids]) => {
      try {
        const res = await callApiResult(FSDB_CONTRACTS.list, {
          query: {
            path: colPath,
            limit: Math.min(ids.length, 30),
            offset: 0,
            q: '',
            filter: JSON.stringify({ $ids: ids }),
            columns: 'id,title,emoji,banner',
          },
          signal,
        })
        if (!res.ok || signal.aborted) return
        const rows = Array.isArray((res.data as { items?: unknown }).items)
          ? (res.data as { items: Array<Record<string, unknown>> }).items
          : []
        for (const row of rows) {
          const id = String(row.id ?? '').trim()
          if (!id) continue
          const banner = parseRecentBanner(row.banner) ?? undefined
          const emoji = normalizeRecordIconValue(row.emoji) || undefined
          const title = String(row.title ?? row.name ?? row.label ?? '').trim() || undefined
          nextMeta[`${colPath}::${id}`] = {
            ...(title ? { title } : {}),
            ...(emoji ? { emoji } : {}),
            ...(banner ? { banner } : {}),
          }
        }
      } catch {
        // ignore individual collection lookup errors
      }
    }),
  )
  return nextMeta
}

export async function createHomePageRequest(title?: string): Promise<{ ok: boolean; createdId: string | null }> {
  const cleanTitle = (title ?? '').trim() || i18nT('shell:workbench.home.unnamedPage')
  const res = await callApiResult(FSDB_CONTRACTS.create, {
    body: { path: '/pages', records: [{ title: cleanTitle }] },
  })
  if (!res.ok) return { ok: false, createdId: null }
  return { ok: true, createdId: extractCreatedId(res.data as Record<string, unknown>) || null }
}
