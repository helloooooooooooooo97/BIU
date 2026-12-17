import { startTransition, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useT } from '@biu/public-i18n/react'
import { localizeSessionMascotTitle } from '@biu/types/session'
import { onAppEvent } from '@biu/web-client/app-events'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'
import {
  hydrateWorkspaceLocalIndex,
  subscribeLocalIndex,
  upsertLocalIndexEntries,
  type LocalIndexEntryInput,
} from '@biu/web-client/local-index'
import {
  DEBOUNCE_MS,
  MAX_SEARCH_CACHE_ENTRIES,
  PER_KIND,
  SEARCH_SCOPES,
  type SearchAction,
  type SearchHit,
  type SearchHitGroup,
  type SearchKind,
  type SessionHint,
} from './types.ts'
import { matchLocal, matchesObservabilityCommand, pickRecentHits } from './record-utils.ts'
import {
  fetchRemoteSearchKindHits,
  queryLocalIndexHits,
  resolveSearchWorkspaceId,
  warmLocalIndexFromHits,
} from './data-sources.ts'

const activeSearchCacheResetters = new Set<() => void>()
registerWorkspaceCache('shell-search', () => {
  for (const reset of activeSearchCacheResetters) reset()
})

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
