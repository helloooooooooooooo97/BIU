import { t as i18nT } from '@biu/public-i18n'
import { callApi, callApiResult } from '@biu/web-client/typed-api'
import { CHANNEL_CONTRACTS, FSDB_CONTRACTS } from '@biu/types/api-contracts'
import { getActiveWorkspaceScope } from '@biu/web-client/cache'
import {
  searchLocalIndex,
  upsertLocalIndexEntries,
  type LocalIndexEntry,
  type LocalIndexEntryInput,
  type LocalIndexKind,
} from '@biu/web-client/local-index'
import { readActiveWorkspaceId } from '@biu/web-client/storage'
import { getWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import {
  LOCAL_INDEX_SEARCH_KINDS,
  PER_KIND,
  type SearchAction,
  type SearchHit,
  type SearchHitKind,
  type SearchKind,
} from './types.ts'
import { asSearchActions, hitFromRow, searchCollection, viewOpenTarget } from './record-utils.ts'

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

function resolveActiveAgentId(): string {
  if (typeof document === 'undefined') return ''
  const shellEl = document.querySelector('[data-testid="app-shell"]')
  const shellAgentId = String(shellEl?.getAttribute('data-agent-id') ?? '').trim()
  if (shellAgentId) return shellAgentId
  const match = typeof window !== 'undefined' ? window.location.pathname.match(/^\/agents\/([^/?#]+)/) : null
  if (match?.[1]) {
    try {
      return decodeURIComponent(match[1]).trim()
    } catch {
      return match[1].trim()
    }
  }
  return ''
}

export async function postSearchHitAction(hit: SearchHit, action: SearchAction): Promise<boolean> {
  const activeAgentId = resolveActiveAgentId()
  const res = await callApiResult(FSDB_CONTRACTS.action, {
    body: {
      path: `${searchCollection(hit.kind)}/${hit.id}`,
      action: action.id,
      ...(action.id === 'deliver' && activeAgentId ? { args: { agentId: activeAgentId, wait: false } } : {}),
    },
    allowEmptyResponse: true,
  })
  return res.ok
}

export async function fetchRemoteSearchKindHits(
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

export function resolveSearchWorkspaceId(explicit?: string): string {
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

export function queryLocalIndexHits(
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

export function warmLocalIndexFromHits(workspaceId: string, hits: readonly SearchHit[]): void {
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
