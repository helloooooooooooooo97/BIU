import { t as i18nT } from '@biu/public-i18n'
import '../locales/index.ts'

export type SearchKind = 'view' | 'session' | 'member' | 'message' | 'page' | 'plugin' | 'tag'
export type SearchHitKind = SearchKind | 'command'

export type SearchScopeDef = {
  id: SearchKind
  labelKey: string
  readonly label: string
  path: string | null
}

function makeSearchScope(id: SearchKind, labelKey: string, path: string | null): SearchScopeDef {
  return {
    id,
    labelKey,
    path,
    get label() {
      return i18nT(`shell:${labelKey}`)
    },
  }
}

export const SEARCH_SCOPES: SearchScopeDef[] = [
  makeSearchScope('view', 'search.scope.view', '/views'),
  makeSearchScope('session', 'search.scope.session', null),
  makeSearchScope('member', 'search.scope.member', '/workspace-members'),
  makeSearchScope('message', 'search.scope.message', null),
  makeSearchScope('page', 'search.scope.page', '/pages'),
  makeSearchScope('plugin', 'search.scope.plugin', '/plugins'),
  makeSearchScope('tag', 'search.scope.tag', '/tags'),
]

export const PER_KIND = 8
export const DEBOUNCE_MS = 160
export const MAX_SEARCH_CACHE_ENTRIES = 40
export const NAV_ACTION_IDS = new Set(['open-split', 'open-page'])
/** Agent-only / internal actions that must never appear on search hits. */
export const SEARCH_SKIP_ACTION_IDS = new Set([
  'report',
  'progress',
  'inspect',
  'compact',
  'clear',
  'retrieve',
  'status',
])

export const LOCAL_INDEX_SEARCH_KINDS: readonly SearchKind[] = [
  'view',
  'session',
  'member',
  'page',
  'plugin',
  'tag',
]

export const OBSERVABILITY_COMMAND_KEYWORDS = [
  '观测',
  '全链路',
  '诊断',
  '瀑布',
  '性能',
  '慢请求',
  '慢sql',
  'observability',
  'diagnostics',
  'trace',
  'traces',
  'e2e',
  'waterfall',
  'span',
] as const

export type SearchAction = {
  id: string
  label: string
  tone?: 'danger'
  for?: 'both' | 'agent' | 'user'
  placement?: Array<'row' | 'detail'>
  confirm?: string
  when?: Record<string, unknown>
}

export type SearchMascot = { shape: string; color: string; eye?: number }

export type SearchHit = {
  kind: SearchHitKind
  id: string
  title: string
  tags?: string[]
  updatedAt?: number
  emoji?: string
  mascot?: SearchMascot
  record?: Record<string, unknown>
  actions?: SearchAction[]
}

export type SessionHint = {
  id: string
  title: string
  tags?: string[]
  updatedAt?: number
  emoji?: string
  mascot?: SearchMascot
}

export type SearchHitGroup = {
  kind: SearchHitKind
  label: string
  items: SearchHit[]
}
