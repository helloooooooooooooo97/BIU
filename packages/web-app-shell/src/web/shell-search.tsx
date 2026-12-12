import './shell-search.css'
import { getLocale, t as i18nT, type Locale } from '@biu/public-i18n'
import { useLocale, useT } from '@biu/public-i18n/react'
import './locales/index.ts'
import { callApi, callApiResult } from '@biu/web-client/typed-api'
import { CHANNEL_CONTRACTS, FSDB_CONTRACTS } from '@biu/types/api-contracts'
import { localizeSessionMascotTitle } from '@biu/types/session'
import { localizeBuiltinViewTitle } from './inspector-panels.ts'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { BoundedMap, getActiveWorkspaceScope, registerWorkspaceCache } from '@biu/web-client/cache'
import {
  hydrateWorkspaceLocalIndex,
  searchLocalIndex,
  subscribeLocalIndex,
  upsertLocalIndexEntries,
  type LocalIndexEntry,
  type LocalIndexEntryInput,
  type LocalIndexKind,
} from '@biu/web-client/local-index'
import { readActiveWorkspaceId } from '@biu/web-client/storage'
import { getWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  ArchiveBoxArrowDownIcon,
  ArrowPathIcon,
  ChatBubbleLeftRightIcon,
  CpuChipIcon,
  CursorArrowRaysIcon,
  DocumentIcon,
  MagnifyingGlassIcon,
  PaperAirplaneIcon,
  PencilSquareIcon,
  PlayIcon,
  SparklesIcon,
  PuzzlePieceIcon,
  TagIcon,
  Squares2X2Icon,
  StopIcon,
  TableCellsIcon,
  UsersIcon,
} from '@heroicons/react/16/solid'
import { ConfirmDialog, RecordIconView, TagChip, TagChips, normalizeRecordIconValue } from '@biu/biu-ui'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { actionTone } from '@biu/biu-ui/tag-chip'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { channelAppPath } from '@biu/web-session-view'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import { actionVisibleToUser } from '@biu/type-file-system'
import type { CollectionActionInfo, DbRecord } from '@biu/type-file-system'
import { getDatabaseUi, loadTags } from './data-bridge.ts'
import { setChatOverlay, requestComposerFocus } from './chat-overlay.ts'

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

const PER_KIND = 8
const DEBOUNCE_MS = 160
const MAX_SEARCH_CACHE_ENTRIES = 40
const activeSearchCacheResetters = new Set<() => void>()
registerWorkspaceCache('shell-search', () => {
  for (const reset of activeSearchCacheResetters) reset()
})
const NAV_ACTION_IDS = new Set(['open-split', 'open-page'])
/** Agent-only / internal actions that must never appear on search hits. */
const SEARCH_SKIP_ACTION_IDS = new Set([
  'report',
  'progress',
  'inspect',
  'compact',
  'clear',
  'retrieve',
  'status',
])

type SearchAction = {
  id: string
  label: string
  tone?: 'danger'
  for?: 'both' | 'agent' | 'user'
  placement?: Array<'row' | 'detail'>
  confirm?: string
  when?: Record<string, unknown>
}

type SearchMascot = { shape: string; color: string; eye?: number }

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

function recordTitle(row: Record<string, unknown>) {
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
function recordEmoji(row: Record<string, unknown>) {
  return normalizeRecordIconValue(row.emoji)
}

function recordMascot(row: Record<string, unknown>): SearchMascot | undefined {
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

export function visibleRowActions(actions: SearchAction[] | undefined, record: Record<string, unknown> | undefined) {
  const row = record ?? {}
  return placedRowActions(actions).filter((action) => matchActionWhen(row, action.when))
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

export function searchCollection(kind: SearchHitKind) {
  if (kind === 'session') return '/agents'
  if (kind === 'command') return '/commands'
  return SEARCH_SCOPES.find((item) => item.id === kind)?.path ?? `/${kind}`
}

function viewOpenTarget(hit: { kind: SearchHitKind; id: string; record?: Record<string, unknown> }) {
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

function matchLocal(title: string, id: string, needle: string) {
  if (!needle) return true
  return title.toLowerCase().includes(needle) || id.toLowerCase().includes(needle)
}

function asSearchActions(value: unknown): SearchAction[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is SearchAction => {
    if (!item || typeof item !== 'object') return false
    const action = item as SearchAction
    return typeof action.id === 'string' && typeof action.label === 'string' && actionVisibleToUser(action)
  })
}

function hitFromRow(kind: SearchKind, row: Record<string, unknown>, actions: SearchAction[]): SearchHit {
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

async function listKind(path: string, query: string, signal: AbortSignal) {
  const body = (await callApi(FSDB_CONTRACTS.list, {
    query: {
      path,
      limit: PER_KIND,
      offset: 0,
      q: query,
      sort: 'updatedAt',
      dir: 'desc',
      filter: '{}',
    },
    signal,
  })) as {
    items?: Array<Record<string, unknown>>
    schema?: { actions?: unknown }
  }
  return {
    items: Array.isArray(body.items) ? body.items : [],
    actions: asSearchActions(body.schema?.actions),
  }
}

function actionGlyph(id: string) {
  const cls = 'size-4'
  if (id === 'start' || id === 'play' || id === 'run' || id === 'open' || id === 'enable') return <PlayIcon aria-hidden className={cls} />
  if (id === 'stop' || id === 'close' || id === 'pause' || id === 'disable') return <StopIcon aria-hidden className={cls} />
  if (id === 'pack') return <ArchiveBoxArrowDownIcon aria-hidden className={cls} />
  if (id === 'uninstall' || id === 'delete' || id === 'remove') return <TrashGlyph aria-hidden className={cls} />
  if (id === 'edit') return <PencilSquareIcon aria-hidden className={cls} />
  if (id === 'rename') return <SparklesIcon aria-hidden className={cls} />
  if (id === 'refresh') return <ArrowPathIcon aria-hidden className={cls} />
  if (id === 'deliver') return <PaperAirplaneIcon aria-hidden className={cls} />
  return null
}

function tagChipLabel(id: string) {
  return loadTags().find((tag) => tag.id === id)?.label || id
}

function HitRecordTags({ tags }: { tags?: string[] }) {
  const list = (tags ?? []).map((tag) => tag.trim()).filter(Boolean)
  if (!list.length) return null
  const shown = list.slice(0, 2)
  const extra = list.length - shown.length
  return (
    <TagChips>
      {shown.map((tag) => (
        <TagChip key={tag} id={tag} label={tagChipLabel(tag)} />
      ))}
      {extra > 0 ? <TagChip id={`+${extra}`} label={`+${extra}`} /> : null}
    </TagChips>
  )
}

async function postSearchHitAction(hit: SearchHit, action: SearchAction): Promise<boolean> {
  const cornerSessionId = String(
    document.querySelector('[data-testid="brand-corner-mascot"]')?.getAttribute('data-session-id') ?? '',
  ).trim()
  const res = await callApiResult(FSDB_CONTRACTS.action, {
    body: {
      path: `${searchCollection(hit.kind)}/${hit.id}`,
      action: action.id,
      ...(action.id === 'deliver' && cornerSessionId ? { args: { sessionId: cornerSessionId, wait: false } } : {}),
    },
    allowEmptyResponse: true,
  })
  return res.ok
}

function HitActions({ hit }: { hit: SearchHit }) {
  const [record, setRecord] = useState(hit.record ?? { id: hit.id })
  const [pendingAction, setPendingAction] = useState<SearchAction | null>(null)
  const acting = useRef(false)
  const Actions = getDatabaseUi()?.chrome(searchCollection(hit.kind))?.Actions
  const placed = placedRowActions(hit.actions)
  const actions = visibleRowActions(hit.actions, record).filter((action) => actionGlyph(action.id))
  useEffect(() => {
    setRecord(hit.record ?? { id: hit.id })
  }, [hit.id, hit.record])
  const execute = (action: SearchAction) => {
    if (acting.current) return
    acting.current = true
    void postSearchHitAction(hit, action)
      .then((ok) => {
        if (ok) emitAppEvent('fsdb:change')
      })
      .finally(() => {
        acting.current = false
      })
  }
  const run = (action: SearchAction) => {
    if (action.confirm) {
      setPendingAction(action)
      return
    }
    execute(action)
  }
  let controls = null
  if (Actions) {
    if (placed.length) controls = (
      <span className="shell-search-hit-actions" data-biu-ignore onClick={(event) => event.stopPropagation()}>
        <Actions
          actions={placed as CollectionActionInfo[]}
          record={record as DbRecord}
          busy={false}
          place="row"
          run={(action) => run(action)}
        />
      </span>
    )
  } else if (actions.length) {
    controls = (
      <span className="shell-search-hit-actions" data-biu-ignore>
        {actions.map((action) => (
          <button
            key={action.id}
            type="button"
            className={`shell-search-hit-action${action.tone === 'danger' ? ' is-danger' : ''}`}
            style={{ '--biu-tag': actionTone(action.id, action.tone) } as CSSProperties}
            aria-label={action.label}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              run(action)
            }}
          >
            {actionGlyph(action.id)}
            <span>{action.label}</span>
          </button>
        ))}
      </span>
    )
  }
  return (
    <>
      {controls}
      {pendingAction ? (
        <ConfirmDialog
          title={pendingAction.label}
          message={pendingAction.confirm}
          confirmLabel={pendingAction.label}
          danger={pendingAction.tone === 'danger'}
          testId="shell-search-action-dialog"
          onCancel={() => setPendingAction(null)}
          onConfirm={() => {
            const action = pendingAction
            setPendingAction(null)
            execute(action)
          }}
        />
      ) : null}
    </>
  )
}

export function KindGlyph({ kind, compact }: { kind: SearchHitKind | 'all'; compact?: boolean }) {
  const className = compact ? 'size-3 shrink-0' : 'size-4 shrink-0'
  if (kind === 'all') return <Squares2X2Icon className={className} />
  if (kind === 'command') return <CpuChipIcon className={className} />
  if (kind === 'view') return <TableCellsIcon className={className} />
  if (kind === 'session') return <CursorArrowRaysIcon className={className} />
  if (kind === 'member') return <UsersIcon className={className} />
  if (kind === 'message') return <ChatBubbleLeftRightIcon className={className} />
  if (kind === 'page') return <DocumentIcon className={className} />
  if (kind === 'plugin') return <PuzzlePieceIcon className={className} />
  return <TagIcon className={className} />
}

function HitMark({ hit }: { hit: SearchHit }) {
  const emoji = (hit.emoji || recordEmoji(hit.record ?? {})).trim()
  if (emoji) return <RecordIconView value={emoji} className="fsdb-record-emoji" />
  if (hit.kind === 'session') {
    const identity = resolveSessionMascot(hit.id, hit.mascot ?? recordMascot(hit.record ?? {}))
    return <SidebarMascot size={20} sessionId={hit.id} identity={identity} animate={false} title="" />
  }
  if (hit.kind === 'member') {
    const avatar = typeof hit.record?.avatar === 'string' ? hit.record.avatar.trim() : ''
    if (avatar) return <img src={avatar} alt="" className="size-5 rounded-full object-cover" />
    return <AiAvatar seed={hit.id} size={20} className="rounded-full" />
  }
  return <KindGlyph kind={hit.kind} />
}

async function fetchRemoteSearchKindHits(
  item: { id: SearchKind; path: string },
  needle: string,
  signal: AbortSignal,
  onSessionActions: (actions: SearchAction[]) => void,
): Promise<SearchHit[]> {
  try {
    if (item.id === 'message') {
      const res = await callApiResult(CHANNEL_CONTRACTS.search, {
        query: { q: needle, limit: PER_KIND },
        signal,
      })
      if (!res.ok) return []
      const hits = res.data.hits as Array<{
        id: string
        channelId: string
        channelName: string
        senderName: string
        text: string
        createdAt: number
      }>
      return (Array.isArray(hits) ? hits : []).map((h) => {
        const channelLabel =
          h.channelName === '空间群'
            ? i18nT('shell:workbench.store.workspaceChannel')
            : h.channelName
        return {
          kind: 'message' as const,
          id: h.id,
          title: `${h.senderName} · #${channelLabel}: ${h.text.slice(0, 80)}`,
          updatedAt: h.createdAt,
          record: h as unknown as Record<string, unknown>,
        }
      })
    }
    const listedKind = await listKind(item.path, needle, signal)
    if (item.id === 'session') onSessionActions(listedKind.actions)
    return listedKind.items.map((row) => hitFromRow(item.id, row, listedKind.actions))
  } catch {
    return []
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

const LOCAL_INDEX_SEARCH_KINDS: readonly SearchKind[] = ['view', 'session', 'member', 'page', 'plugin', 'tag']

function resolveSearchWorkspaceId(explicit?: string): string {
  const clean = String(explicit ?? '').trim()
  if (clean) return clean
  return (
    getWorkspaceEndpoint().workspaceId ||
    getActiveWorkspaceScope() ||
    readActiveWorkspaceId() ||
    'default'
  )
}

function searchKindToLocalKind(kind: SearchHitKind): LocalIndexKind | null {
  if (kind === 'message' || kind === 'command') return null
  if (kind === 'page') return 'page'
  if (kind === 'session') return 'session'
  return 'record'
}

function localEntryToSearchKind(entry: LocalIndexEntry): SearchKind | null {
  if (entry.collection === '/pages' || entry.kind === 'page') return 'page'
  if (entry.collection === '/agents' || entry.kind === 'session' || entry.kind === 'agent') return 'session'
  if (entry.collection === '/views') return 'view'
  if (entry.collection === '/workspace-members') return 'member'
  if (entry.collection === '/plugins') return 'plugin'
  if (entry.collection === '/tags') return 'tag'
  return null
}

function searchHitToLocalEntry(hit: SearchHit, workspaceId: string): LocalIndexEntryInput | null {
  const localKind = searchKindToLocalKind(hit.kind)
  if (!localKind || !hit.id) return null
  const view = hit.kind === 'view' ? viewOpenTarget(hit) : null
  const subtitle = view
    ? `${view.collection}#${view.viewId}`
    : typeof hit.record?.email === 'string'
      ? hit.record.email
      : undefined
  return {
    id: hit.id,
    kind: localKind,
    collection: searchCollection(hit.kind),
    title: hit.title || hit.id,
    subtitle,
    tags: hit.tags,
    icon: hit.emoji,
    updatedAt: hit.updatedAt ?? 0,
    workspaceId,
  }
}

function localEntryToSearchHit(
  entry: LocalIndexEntry,
  sessionActions?: SearchAction[],
): SearchHit | null {
  const kind = localEntryToSearchKind(entry)
  if (!kind) return null
  const record: Record<string, unknown> = {
    id: entry.id,
    title: entry.title,
    updatedAt: entry.updatedAt,
  }
  if (entry.icon) record.emoji = entry.icon
  if (kind === 'view' && entry.subtitle && entry.subtitle.startsWith('/')) {
    const hashIdx = entry.subtitle.indexOf('#')
    if (hashIdx > 0) {
      record.tablePath = entry.subtitle.slice(0, hashIdx)
      record.viewId = entry.subtitle.slice(hashIdx + 1)
    }
  }
  return {
    kind,
    id: entry.id,
    title: entry.title,
    tags: entry.tags,
    updatedAt: entry.updatedAt,
    emoji: entry.icon,
    record,
    ...(kind === 'session' && sessionActions ? { actions: sessionActions } : {}),
  }
}

function queryLocalIndexHits(
  workspaceId: string,
  needle: string,
  scope: 'all' | SearchKind,
  sessionActions?: SearchAction[],
): SearchHit[] {
  const kinds = scope === 'all'
    ? LOCAL_INDEX_SEARCH_KINDS
    : scope === 'message'
      ? []
      : [scope]
  if (kinds.length === 0) return []
  const out: SearchHit[] = []
  for (const kind of kinds) {
    const collection = searchCollection(kind)
    const entries = searchLocalIndex(workspaceId, needle, {
      collection,
      limit: PER_KIND,
    })
    for (const entry of entries) {
      const hit = localEntryToSearchHit(entry, sessionActions)
      if (hit && hit.kind === kind) out.push(hit)
    }
  }
  return out
}

function warmLocalIndexFromHits(workspaceId: string, hits: readonly SearchHit[]): void {
  if (!hits.length) return
  const entries: LocalIndexEntryInput[] = []
  for (const hit of hits) {
    const entry = searchHitToLocalEntry(hit, workspaceId)
    if (entry) entries.push(entry)
  }
  if (entries.length > 0) {
    upsertLocalIndexEntries(workspaceId, entries)
  }
}

const OBSERVABILITY_COMMAND_KEYWORDS = [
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

function matchesObservabilityCommand(needle: string, localizedTitle: string): boolean {
  if (!needle) return false
  if (localizedTitle.toLowerCase().includes(needle)) return true
  return OBSERVABILITY_COMMAND_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw))
}

export function useGlobalSearch({
  sessions,
  query,
  scope,
  enabled = true,
  workspaceId,
  isSuperAdmin = false,
}: {
  sessions: SessionHint[]
  query: string
  scope: 'all' | SearchKind
  enabled?: boolean
  workspaceId?: string
  isSuperAdmin?: boolean
}) {
  const locale = useLocale()
  const t = useT('shell')
  const activeWorkspaceId = resolveSearchWorkspaceId(workspaceId)
  const [remoteState, setRemoteState] = useState<{
    needle: string
    hits: SearchHit[]
    resolvedKinds: SearchKind[]
  }>({ needle: '', hits: [], resolvedKinds: [] })
  const [busy, setBusy] = useState(false)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [localIndexRev, setLocalIndexRev] = useState(0)
  const lastClearedReloadSeqRef = useRef(0)
  const cacheRef = useRef(new BoundedMap<string, SearchHit[]>(MAX_SEARCH_CACHE_ENTRIES))
  const hasLocalSessions = sessions.length > 0
  const [sessionActions, setSessionActions] = useState<SearchAction[] | undefined>(undefined)

  useEffect(() => {
    const reset = () => {
      cacheRef.current.clear()
      setReloadSeq((seq) => seq + 1)
    }
    activeSearchCacheResetters.add(reset)
    return () => {
      activeSearchCacheResetters.delete(reset)
    }
  }, [])

  useEffect(() => {
    return onAppEvent('fsdb:change', () => setReloadSeq((seq) => seq + 1))
  }, [])

  // Background-hydrate persisted IndexedDB metadata index & subscribe to cross-tab updates
  useEffect(() => {
    if (!enabled) return
    void hydrateWorkspaceLocalIndex(activeWorkspaceId)
    return subscribeLocalIndex((changedWorkspaceId) => {
      if (changedWorkspaceId === activeWorkspaceId) {
        setLocalIndexRev((rev) => rev + 1)
      }
    })
  }, [enabled, activeWorkspaceId])

  // Organically warm local index from already-loaded session hints with zero extra API calls
  useEffect(() => {
    if (!enabled || !sessions.length) return
    const entries: LocalIndexEntryInput[] = sessions.map((item) => ({
      id: item.id,
      kind: 'session',
      collection: '/agents',
      title: item.title || item.id,
      tags: item.tags,
      icon: item.emoji,
      updatedAt: item.updatedAt ?? 0,
      workspaceId: activeWorkspaceId,
    }))
    upsertLocalIndexEntries(activeWorkspaceId, entries)
  }, [enabled, activeWorkspaceId, sessions])

  // Zero-debounce immediate needle so local metadata search paints on keystroke 1 (0ms)
  const needle = query.trim().toLowerCase()

  const localSessions = useMemo(() => {
    if (!enabled) return []
    const matched = sessions
      .filter((item) => {
        const localized = localizeSessionMascotTitle(item.title, item.mascot, locale) || item.title
        return matchLocal(item.title, item.id, needle) || matchLocal(localized, item.id, needle)
      })
      .map((item) => ({
        kind: 'session' as const,
        id: item.id,
        title: localizeSessionMascotTitle(item.title, item.mascot, locale) || item.title || item.id,
        tags: (item.tags ?? []).map((tag) => tag.trim()).filter(Boolean),
        updatedAt: item.updatedAt ?? 0,
        emoji: item.emoji,
        mascot: item.mascot,
        record: {
          id: item.id,
          title: item.title,
          tags: item.tags,
          emoji: item.emoji,
          mascot: item.mascot,
          updatedAt: item.updatedAt,
        },
        actions: sessionActions,
      }))
    return pickRecentHits(matched)
  }, [enabled, locale, needle, sessions, sessionActions])

  const localIndexHits = useMemo(() => {
    if (!enabled || localIndexRev < 0) return []
    return queryLocalIndexHits(activeWorkspaceId, needle, scope, sessionActions)
  }, [enabled, activeWorkspaceId, needle, scope, sessionActions, localIndexRev])

  useEffect(() => {
    if (!enabled) {
      setBusy(false)
      return
    }
    const keyOf = (kind: SearchKind) => `${kind}\0${needle}`
    const listed = SEARCH_SCOPES.map((item) => ({
      id: item.id,
      path: item.id === 'session' ? '/agents' : item.id === 'message' ? '__channel_messages__' : item.path,
    })).filter((item): item is { id: SearchKind; path: string } => Boolean(item.path))
    const remote = listed.filter((item) => {
      if (scope !== 'all' && item.id !== scope) return false
      if (item.id === 'message' && !needle) return false
      if (item.id === 'session' && hasLocalSessions) return false
      return true
    })
    const allRemote = listed
    if (reloadSeq !== lastClearedReloadSeqRef.current) {
      lastClearedReloadSeqRef.current = reloadSeq
      cacheRef.current.clear()
    }
    const collectCachedSnapshot = () => {
      const resolvedKinds: SearchKind[] = []
      const hits: SearchHit[] = []
      for (const item of allRemote) {
        const key = keyOf(item.id)
        if (cacheRef.current.has(key)) {
          resolvedKinds.push(item.id)
          const rows = cacheRef.current.get(key)
          if (rows?.length) hits.push(...rows)
        }
      }
      return { needle, hits, resolvedKinds }
    }
    const cachedSnapshot = collectCachedSnapshot()
    if (cachedSnapshot.resolvedKinds.length) {
      startTransition(() => setRemoteState(cachedSnapshot))
    }
    if (!remote.length) {
      setBusy(false)
      return
    }
    const missing = remote.filter((item) => !cacheRef.current.has(keyOf(item.id)))
    if (!missing.length) {
      startTransition(() => setRemoteState(cachedSnapshot))
      setBusy(false)
      return
    }
    const ac = new AbortController()
    const timer = window.setTimeout(() => {
      setBusy(true)
      void Promise.all(
        missing.map((item) => fetchRemoteSearchKindHits(item, needle, ac.signal, setSessionActions)),
      ).then((groups) => {
        if (ac.signal.aborted) return
        const freshHits: SearchHit[] = []
        groups.forEach((rows, index) => {
          const kind = missing[index]?.id
          if (!kind) return
          cacheRef.current.set(keyOf(kind), rows)
          freshHits.push(...rows)
        })
        warmLocalIndexFromHits(activeWorkspaceId, freshHits)
        setRemoteState(collectCachedSnapshot())
        setBusy(false)
      })
    }, needle ? DEBOUNCE_MS : 0)
    return () => {
      ac.abort()
      window.clearTimeout(timer)
    }
  }, [enabled, needle, scope, reloadSeq, hasLocalSessions, activeWorkspaceId])

  const grouped = useMemo<SearchHitGroup[]>(() => {
    if (!enabled) return []
    const isCurrentRemote = remoteState.needle === needle
    const remote = isCurrentRemote
      ? remoteState.hits.filter((item) => scope === 'all' || item.kind === scope)
      : []
    const resolvedKindSet = new Set<SearchKind>(isCurrentRemote ? remoteState.resolvedKinds : [])
    const order: SearchKind[] = ['view', 'session', 'member', 'message', 'page', 'plugin', 'tag']
    const domainGroups: SearchHitGroup[] = order
      .map((kind): SearchHitGroup => {
        const fromRemote = remote.filter((item) => item.kind === kind)
        const fromSessionProp = kind === 'session' && (scope === 'all' || scope === 'session') ? localSessions : []
        // For empty query once the server's authoritative recent list arrives, prefer server hits
        // so deleted/stale items do not linger; for typed queries always merge & dedupe seamlessly.
        const includeLocalIndex = Boolean(needle) || !resolvedKindSet.has(kind)
        const fromLocalIndex = includeLocalIndex
          ? localIndexHits.filter((item) => item.kind === kind)
          : []
        const seen = new Set<string>()
        const merged: SearchHit[] = []
        for (const item of fromRemote) {
          if (seen.has(item.id)) continue
          seen.add(item.id)
          merged.push(item)
        }
        for (const item of fromSessionProp) {
          if (seen.has(item.id)) continue
          seen.add(item.id)
          merged.push(item)
        }
        for (const item of fromLocalIndex) {
          if (seen.has(item.id)) continue
          seen.add(item.id)
          merged.push(item)
        }
        const scopeDef = SEARCH_SCOPES.find((item) => item.id === kind)
        return {
          kind,
          label: scopeDef ? t(scopeDef.labelKey) : kind,
          items: needle ? merged.slice(0, PER_KIND) : pickRecentHits(merged),
        }
      })
      .filter((group) => group.items.length)
    if (isSuperAdmin && scope === 'all' && needle) {
      const cmdTitle = t('search.command.observability')
      if (matchesObservabilityCommand(needle, cmdTitle)) {
        return [
          {
            kind: 'command',
            label: t('search.scope.command'),
            items: [
              {
                kind: 'command',
                id: 'open-observability',
                title: cmdTitle,
              },
            ],
          },
          ...domainGroups,
        ]
      }
    }
    return domainGroups
  }, [enabled, isSuperAdmin, remoteState, needle, localSessions, localIndexHits, scope, t])

  const flat = useMemo(() => grouped.flatMap((group) => group.items), [grouped])

  return { needle, grouped, flat, busy }
}

function displaySearchHitTitle(item: SearchHit, locale: Locale = getLocale()): string {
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

export function SearchHitRow({
  item,
  index,
  active,
  onHover,
  onSelect,
}: {
  item: SearchHit
  index: number
  active: boolean
  onHover: (index: number) => void
  onSelect: (item: SearchHit, side: 'right' | 'left') => void
}) {
  const locale = useLocale()
  const displayTitle = displaySearchHitTitle(item, locale)
  const tags = (item.kind === 'session' || item.kind === 'page' || item.kind === 'plugin')
    ? item.tags
    : undefined
  const actions = visibleRowActions(item.actions, item.record ?? { id: item.id })
  const hasGlyphActions = (item.actions ?? []).some((action) => actionGlyph(action.id))
  return (
    <div
      role="option"
      aria-selected={active}
      data-search-hit={index}
      className={`shell-search-hit${active ? ' is-active' : ''}`}
      onMouseEnter={() => onHover(index)}
      onClick={(event) => onSelect(item, event.shiftKey ? 'left' : 'right')}
    >
      <span
        className={`shell-search-hit-icon${item.kind === 'plugin' && pluginRecordEnabled(item.record) ? ' is-enabled' : ''}`}
        aria-hidden
      >
        <HitMark hit={item} />
      </span>
      <span className="shell-search-hit-title">
        <span className="shell-search-hit-title-text">{displayTitle}</span>
      </span>
      {tags?.length || actions.length || hasGlyphActions ? (
        <span className="shell-search-hit-aside">
          {tags?.length ? (
            <span className="shell-search-hit-tags">
              <HitRecordTags tags={tags} />
            </span>
          ) : null}
          {hasGlyphActions ? <HitActions hit={item} /> : null}
        </span>
      ) : null}
    </div>
  )
}

export function ShellSearchPanel({
  sessions,
  onClose,
  focusSeq = 0,
  workspaceId,
  isSuperAdmin = false,
}: {
  sessions: SessionHint[]
  onClose: () => void
  focusSeq?: number
  workspaceId?: string
  isSuperAdmin?: boolean
}) {
  const t = useT('shell')
  const navigate = useNavigate()
  const inputRef = useRef<HTMLInputElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'all' | SearchKind>('all')
  const [active, setActive] = useState(0)

  useLayoutEffect(() => {
    const node = inputRef.current
    if (!node) return
    node.focus()
  }, [focusSeq])

  const { needle, grouped, flat, busy } = useGlobalSearch({
    sessions,
    query,
    scope,
    enabled: true,
    workspaceId,
    isSuperAdmin,
  })

  const current = flat[Math.min(active, Math.max(0, flat.length - 1))]

  useLayoutEffect(() => {
    const root = bodyRef.current
    if (!root) return
    const node = root.querySelector<HTMLElement>(`[data-search-hit="${active}"]`)
    if (typeof node?.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
  }, [active, flat.length])

  const openHit = (hit: SearchHit, side: 'right' | 'left') => {
    executeSearchHitOpen(hit, side, { navigate, onDone: onClose })
  }

  const indexedGroups = useMemo(() => {
    const out: Array<{ group: (typeof grouped)[number]; entries: Array<{ item: SearchHit; index: number }> }> = []
    let idx = 0
    for (const group of grouped) {
      const entries: Array<{ item: SearchHit; index: number }> = []
      for (const item of group.items) {
        entries.push({ item, index: idx })
        idx += 1
      }
      out.push({ group, entries })
    }
    return out
  }, [grouped])

  return (
    <div
      className="shell-search-overlay"
      data-testid="shell-search-overlay"
      onClick={onClose}
    >
      <div
        className="shell-search-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('search.dialogAria')}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="shell-search-field">
          <button
            type="button"
            className="shell-search-go"
            title={t('search.search')}
            aria-label={t('search.search')}
            aria-busy={busy}
            onClick={() => inputRef.current?.focus()}
          >
            <MagnifyingGlassIcon className="size-4 shrink-0" />
          </button>
          <input
            ref={inputRef}
            className="shell-search-input"
            autoFocus
            placeholder={
              scope === 'all'
                ? t('search.placeholderAll')
                : t('search.placeholderScope', {
                    label: (() => {
                      const def = SEARCH_SCOPES.find((item) => item.id === scope)
                      return def ? t(def.labelKey) : ''
                    })(),
                  })
            }
            value={query}
            data-testid="shell-search-input"
            onChange={(event) => {
              setQuery(event.target.value)
              setActive(0)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                onClose()
                return
              }
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setActive((prev) => Math.min(prev + 1, Math.max(0, flat.length - 1)))
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setActive((prev) => Math.max(prev - 1, 0))
                return
              }
              if (event.key === 'Enter' && current) {
                event.preventDefault()
                openHit(current, event.shiftKey ? 'left' : 'right')
              }
            }}
          />
        </div>
        <div className="shell-search-scopes" role="tablist" aria-label={t('search.scopesAria')}>
          <TagChips>
            <TagChip
              id="all"
              label={t('search.scope.all')}
              active={scope === 'all'}
              icon={<KindGlyph kind="all" compact />}
              onClick={() => setScope('all')}
            />
            {SEARCH_SCOPES.map((item) => (
              <TagChip
                key={item.id}
                id={item.id}
                label={t(item.labelKey)}
                active={scope === item.id}
                icon={<KindGlyph kind={item.id} compact />}
                onClick={() => setScope(item.id)}
              />
            ))}
          </TagChips>
        </div>
        <div ref={bodyRef} className="shell-search-body" aria-busy={busy}>
          {!needle && scope === 'all' && !flat.length && !busy ? (
            <p className="shell-search-hint">
              {t('search.emptyHint', { count: PER_KIND })}
            </p>
          ) : null}
          {indexedGroups.map(({ group, entries }) => (
            <section key={group.kind} className="shell-search-group">
              {scope === 'all' ? <h3 className="shell-search-group-title">{group.label}</h3> : null}
              {entries.map(({ item, index }) => (
                <SearchHitRow
                  key={`${item.kind}:${item.id}`}
                  item={item}
                  index={index}
                  active={index === active}
                  onHover={setActive}
                  onSelect={openHit}
                />
              ))}
            </section>
          ))}
          {!busy && needle && !flat.length ? (
            <p className="shell-search-hint">{t('search.noResults', { query: query.trim() })}</p>
          ) : null}
        </div>
        <div className="shell-search-foot">
          <span>{t('search.footSearch')}</span>
          <span>{t('search.footSelect')}</span>
          <span>{t('search.footRight')}</span>
          <span>{t('search.footLeft')}</span>
          <span>{t('search.footClose')}</span>
        </div>
      </div>
    </div>
  )
}
