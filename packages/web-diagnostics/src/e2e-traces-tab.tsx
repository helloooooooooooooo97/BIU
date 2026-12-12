import { useEffect, useRef, useState } from 'react'
import {
  ArrowTopRightOnSquareIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClipboardDocumentIcon,
  MagnifyingGlassIcon,
} from '@heroicons/react/16/solid'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { useT } from '@biu/public-i18n/react'
import { fetchTraceById } from './api.ts'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import {
  computePercentile,
  mergeBackendTraces,
  mergeRouteTraces,
  readLiveBrowserRouteTraces,
  resolveTraceSpans,
  spanKindClass,
} from './span-utils.ts'
import {
  formatClock,
  formatCount,
  formatMs,
  type ClientRouteFetchItem,
  type ClientRouteTraceSample,
  type DiagnosticsClientErrorItem,
  type DiagnosticsServerLogItem,
  type DiagnosticsSnapshot,
  type DiagnosticsTraceItem,
  type DiagnosticsTraceSpan,
} from './types.ts'

ensureDiagnosticsLocales()

export type E2eFilterMode = 'all' | 'slow' | 'errors' | 'sql' | 'agent'

const FILTER_MODES: readonly E2eFilterMode[] = ['all', 'slow', 'errors', 'sql', 'agent']
const SLOW_ROUTE_THRESHOLD_MS = 300

interface JoinedFetchRow {
  key: string
  fetch: ClientRouteFetchItem
  trace?: DiagnosticsTraceItem
  spans: DiagnosticsTraceSpan[]
  synthesizedSpans: boolean
}

interface E2eTimelineEntry {
  id: string
  kind: 'route' | 'unlinked'
  routeGroup: string
  navId?: string
  route: string
  rawPath?: string
  trigger: ClientRouteTraceSample['trigger'] | 'direct'
  startedAt: number
  durationMs: number
  fetchRows: JoinedFetchRow[]
  linkedTraces: DiagnosticsTraceItem[]
  derivedAgentTraces: DiagnosticsTraceItem[]
  serverLogs: DiagnosticsServerLogItem[]
  clientErrors: DiagnosticsClientErrorItem[]
  totalApiCount: number
  totalSqlCount: number
  totalSqlMs: number
  errorCount: number
  hasSlow: boolean
  hasSql: boolean
  hasAgent: boolean
}

type InspectedNode =
  | { kind: 'entry' }
  | { kind: 'fetch'; fetchKey: string }
  | { kind: 'span'; fetchKey: string; spanId: string; traceId?: string; isAgentSpan?: boolean }
  | { kind: 'agent'; traceId: string }
  | { kind: 'server-log'; index: number }
  | { kind: 'client-error'; index: number }

function clampPct(value: number, min = 0, max = 100): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

function computeBarStyle(startOffsetMs: number, durationMs: number, timelineMs: number): { left: string; width: string } {
  const safeTotal = Math.max(timelineMs, 0.1)
  const leftPct = clampPct((Math.max(0, startOffsetMs) / safeTotal) * 100, 0, 98.5)
  const rawWidthPct = (Math.max(0.1, durationMs) / safeTotal) * 100
  const widthPct = clampPct(rawWidthPct, 1.5, 100 - leftPct)
  return {
    left: `${leftPct.toFixed(2)}%`,
    width: `${widthPct.toFixed(2)}%`,
  }
}

function buildJoinedFetchRow(
  key: string,
  fetchItem: ClientRouteFetchItem,
  trace: DiagnosticsTraceItem | undefined,
): JoinedFetchRow {
  if (!trace) {
    return {
      key,
      fetch: fetchItem,
      spans: [],
      synthesizedSpans: false,
    }
  }
  const resolved = resolveTraceSpans(trace)
  return {
    key,
    fetch: {
      ...fetchItem,
      status: fetchItem.status ?? trace.status,
      error: Boolean(fetchItem.error || (fetchItem.status ?? trace.status) >= 400),
    },
    trace,
    spans: resolved.spans,
    synthesizedSpans: resolved.synthesized,
  }
}

function buildE2eDataset(
  routeTraces: readonly ClientRouteTraceSample[],
  backendTraces: readonly DiagnosticsTraceItem[],
  serverLogs: readonly DiagnosticsServerLogItem[],
  clientErrors: readonly DiagnosticsClientErrorItem[],
): {
  entries: E2eTimelineEntry[]
  linkedBackendTraceCount: number
} {
  const traceById = new Map<string, DiagnosticsTraceItem>()
  const tracesByParent = new Map<string, DiagnosticsTraceItem[]>()

  for (const tr of backendTraces) {
    traceById.set(tr.traceId, tr)
    const parent = tr.parentTraceId?.trim()
    if (parent) {
      const list = tracesByParent.get(parent)
      if (list) list.push(tr)
      else tracesByParent.set(parent, [tr])
    }
  }

  const claimedTraceIds = new Set<string>()
  const entries: E2eTimelineEntry[] = []

  for (const rt of routeTraces) {
    const navId = rt.navId.trim()
    const linkedMap = new Map<string, DiagnosticsTraceItem>()

    for (const child of tracesByParent.get(navId) ?? []) {
      linkedMap.set(child.traceId, child)
    }
    for (const f of rt.fetches ?? []) {
      const tid = f.traceId?.trim()
      if (tid) {
        const hit = traceById.get(tid)
        if (hit) linkedMap.set(hit.traceId, hit)
      }
    }
    // Second-hop derived traces (e.g. async agent turn triggered by an HTTP request in this route)
    for (const tr of [...linkedMap.values()]) {
      for (const grandChild of tracesByParent.get(tr.traceId) ?? []) {
        linkedMap.set(grandChild.traceId, grandChild)
      }
    }

    for (const tid of linkedMap.keys()) {
      claimedTraceIds.add(tid)
    }

    const fetchRows: JoinedFetchRow[] = []
    const matchedInFetchRows = new Set<string>()
    const rawFetches = (rt.fetches ?? []).slice().sort((a, b) => a.startOffsetMs - b.startOffsetMs)

    for (let i = 0; i < rawFetches.length; i += 1) {
      const f = rawFetches[i]!
      const tid = f.traceId?.trim()
      const trace = tid ? linkedMap.get(tid) ?? traceById.get(tid) : undefined
      if (trace) {
        matchedInFetchRows.add(trace.traceId)
        claimedTraceIds.add(trace.traceId)
      }
      fetchRows.push(buildJoinedFetchRow(`${navId}:f:${i}:${tid ?? f.path}`, f, trace))
    }

    const derivedAgentTraces: DiagnosticsTraceItem[] = []
    for (const tr of linkedMap.values()) {
      if (matchedInFetchRows.has(tr.traceId)) continue
      if (tr.kind === 'agent' || tr.kind === 'task') {
        derivedAgentTraces.push(tr)
      } else {
        const approxOffset = Math.max(0, Math.min(Math.max(rt.durationMs, tr.totalMs), tr.ts - rt.startedAt))
        fetchRows.push(
          buildJoinedFetchRow(
            `${navId}:b:${tr.traceId}`,
            {
              traceId: tr.traceId,
              method: tr.method,
              path: tr.pattern,
              status: tr.status,
              startOffsetMs: Number.isFinite(approxOffset) ? approxOffset : 0,
              durationMs: tr.totalMs,
              error: tr.status >= 400,
            },
            tr,
          ),
        )
      }
    }

    fetchRows.sort((a, b) => a.fetch.startOffsetMs - b.fetch.startOffsetMs)
    derivedAgentTraces.sort((a, b) => a.ts - b.ts)

    const allLinkedTraces = [...linkedMap.values()]
    const linkedTraceIdSet = new Set<string>(allLinkedTraces.map((tr) => tr.traceId))
    for (const row of fetchRows) {
      if (row.fetch.traceId) linkedTraceIdSet.add(row.fetch.traceId)
    }

    const matchedServerLogs = serverLogs.filter((log) => Boolean(log.traceId && linkedTraceIdSet.has(log.traceId)))
    const matchedClientErrors = clientErrors.filter(
      (err) =>
        err.navId === navId ||
        Boolean(err.traceId && linkedTraceIdSet.has(err.traceId)),
    )

    let totalSqlCount = 0
    let totalSqlMs = 0
    let traceErrors = 0
    let hasSlowTrace = false
    let hasSpanSql = false
    let hasSpanAgent = derivedAgentTraces.length > 0

    for (const tr of allLinkedTraces) {
      totalSqlCount += tr.sqlCount
      totalSqlMs += tr.sqlMs
      if (tr.status >= 400) traceErrors += 1
      if (tr.totalMs >= SLOW_ROUTE_THRESHOLD_MS || tr.nPlusOne) hasSlowTrace = true
      if (tr.kind === 'agent') hasSpanAgent = true
      for (const sp of tr.spans ?? []) {
        if (sp.kind === 'sql') hasSpanSql = true
        if (sp.kind === 'llm' || sp.kind === 'mcp') hasSpanAgent = true
        if (sp.status === 'error') traceErrors += 1
      }
    }

    const fetchErrorCount = fetchRows.filter((r) => r.fetch.error || (r.fetch.status ?? 200) >= 400).length
    const errorCount =
      Math.max(rt.errorCount, fetchErrorCount, traceErrors) +
      matchedClientErrors.length +
      matchedServerLogs.filter((l) => l.level === 'error').length
    const totalApiCount = Math.max(rt.fetchCount, fetchRows.length)

    entries.push({
      id: `route:${navId}`,
      kind: 'route',
      routeGroup: rt.route || '/',
      navId,
      route: rt.route || '/',
      rawPath: rt.rawPath,
      trigger: rt.trigger,
      startedAt: rt.startedAt,
      durationMs: rt.durationMs,
      fetchRows,
      linkedTraces: allLinkedTraces,
      derivedAgentTraces,
      serverLogs: matchedServerLogs,
      clientErrors: matchedClientErrors,
      totalApiCount,
      totalSqlCount,
      totalSqlMs,
      errorCount,
      hasSlow: rt.durationMs >= SLOW_ROUTE_THRESHOLD_MS || hasSlowTrace,
      hasSql: totalSqlCount > 0 || hasSpanSql,
      hasAgent: hasSpanAgent,
    })
  }

  const linkedBackendTraceCount = claimedTraceIds.size

  // Collect remaining unlinked backend traces so no trace is ever hidden
  const remaining = backendTraces.filter((tr) => !claimedTraceIds.has(tr.traceId))
  const unlinkedVisited = new Set<string>()

  for (const tr of remaining) {
    if (unlinkedVisited.has(tr.traceId)) continue
    // If this trace is a child of another unlinked trace in `remaining`, let the parent claim it
    if (tr.parentTraceId && traceById.has(tr.parentTraceId) && !claimedTraceIds.has(tr.parentTraceId)) {
      continue
    }

    const sharedParent = tr.parentTraceId?.trim()
    const cluster: DiagnosticsTraceItem[] = [tr]
    unlinkedVisited.add(tr.traceId)

    // Group siblings sharing the same remote parentTraceId
    if (sharedParent) {
      for (const other of remaining) {
        if (!unlinkedVisited.has(other.traceId) && other.parentTraceId?.trim() === sharedParent) {
          cluster.push(other)
          unlinkedVisited.add(other.traceId)
        }
      }
    }
    // Also attach direct child traces (e.g. agent turn spawned by this direct HTTP call)
    for (const member of [...cluster]) {
      for (const child of tracesByParent.get(member.traceId) ?? []) {
        if (!claimedTraceIds.has(child.traceId) && !unlinkedVisited.has(child.traceId)) {
          cluster.push(child)
          unlinkedVisited.add(child.traceId)
        }
      }
    }

    cluster.sort((a, b) => a.ts - b.ts)
    const first = cluster[0]!
    const startedAt = first.ts
    const syncTraces = cluster.filter((c) => c.kind !== 'agent' && c.kind !== 'task')
    const agentTraces = cluster.filter((c) => c.kind === 'agent' || c.kind === 'task')
    const primarySync = syncTraces.length > 0 ? syncTraces : cluster

    const fetchRows: JoinedFetchRow[] = primarySync.map((item, idx) =>
      buildJoinedFetchRow(
        `unlinked:${first.traceId}:${idx}`,
        {
          traceId: item.traceId,
          method: item.method,
          path: item.pattern,
          status: item.status,
          startOffsetMs: Math.max(0, item.ts - startedAt),
          durationMs: item.totalMs,
          error: item.status >= 400,
        },
        item,
      ),
    )

    const derivedAgents = syncTraces.length > 0 ? agentTraces : []
    const endTs = Math.max(...primarySync.map((item) => item.ts + item.totalMs), startedAt + first.totalMs)
    const durationMs = Math.max(first.totalMs, endTs - startedAt)
    const clusterIds = new Set(cluster.map((c) => c.traceId))
    const matchedServerLogs = serverLogs.filter((log) => Boolean(log.traceId && clusterIds.has(log.traceId)))
    const matchedClientErrors = clientErrors.filter(
      (err) =>
        (sharedParent && err.navId === sharedParent) ||
        Boolean(err.traceId && clusterIds.has(err.traceId)),
    )

    let totalSqlCount = 0
    let totalSqlMs = 0
    let errorCount = matchedClientErrors.length + matchedServerLogs.filter((l) => l.level === 'error').length
    let hasSlow = durationMs >= SLOW_ROUTE_THRESHOLD_MS
    let hasSql = false
    let hasAgent = agentTraces.length > 0

    for (const item of cluster) {
      totalSqlCount += item.sqlCount
      totalSqlMs += item.sqlMs
      if (item.sqlCount > 0) hasSql = true
      if (item.status >= 400) errorCount += 1
      if (item.totalMs >= SLOW_ROUTE_THRESHOLD_MS || item.nPlusOne) hasSlow = true
      if (item.kind === 'agent') hasAgent = true
      for (const sp of item.spans ?? []) {
        if (sp.kind === 'sql') hasSql = true
        if (sp.kind === 'llm' || sp.kind === 'mcp') hasAgent = true
        if (sp.status === 'error') errorCount += 1
      }
    }

    const routeLabel = first.clientRoute || first.pattern || 'direct'
    entries.push({
      id: sharedParent ? `unlinked:nav:${sharedParent}` : `unlinked:tr:${first.traceId}`,
      kind: 'unlinked',
      routeGroup: routeLabel,
      navId: sharedParent || undefined,
      route: routeLabel,
      trigger: 'direct',
      startedAt,
      durationMs,
      fetchRows,
      linkedTraces: cluster,
      derivedAgentTraces: derivedAgents,
      serverLogs: matchedServerLogs,
      clientErrors: matchedClientErrors,
      totalApiCount: fetchRows.length,
      totalSqlCount,
      totalSqlMs,
      errorCount,
      hasSlow,
      hasSql,
      hasAgent,
    })
  }

  return { entries, linkedBackendTraceCount }
}

function matchesE2eEntry(
  entry: E2eTimelineEntry,
  filterMode: E2eFilterMode,
  routeFilter: string,
  needle: string,
): boolean {
  if (filterMode === 'slow' && !entry.hasSlow) return false
  if (filterMode === 'errors' && entry.errorCount <= 0) return false
  if (filterMode === 'sql' && !entry.hasSql) return false
  if (filterMode === 'agent' && !entry.hasAgent) return false
  if (routeFilter && entry.route !== routeFilter) return false
  if (!needle) return true

  if (entry.route.toLowerCase().includes(needle)) return true
  if (entry.rawPath?.toLowerCase().includes(needle)) return true
  if (entry.navId?.toLowerCase().includes(needle)) return true

  for (const row of entry.fetchRows) {
    if (row.fetch.path.toLowerCase().includes(needle)) return true
    if (row.fetch.method.toLowerCase().includes(needle)) return true
    if (row.fetch.traceId?.toLowerCase().includes(needle)) return true
    for (const sp of row.spans) {
      if (sp.name.toLowerCase().includes(needle) || sp.kind.toLowerCase().includes(needle)) return true
    }
  }
  for (const tr of entry.linkedTraces) {
    if (tr.traceId.toLowerCase().includes(needle)) return true
    if (tr.pattern.toLowerCase().includes(needle)) return true
    if (tr.workspaceId?.toLowerCase().includes(needle)) return true
    for (const sql of tr.topSql) {
      if (sql.fingerprint.toLowerCase().includes(needle)) return true
    }
  }
  return false
}

function CopyableCode({
  value,
  copiedKey,
  activeCopied,
  onCopy,
  copyLabel,
  copiedLabel,
  testId,
}: {
  value: string
  copiedKey: string
  activeCopied: string
  onCopy: (key: string, text: string) => void
  copyLabel: string
  copiedLabel: string
  testId?: string
}) {
  const isCopied = activeCopied === copiedKey
  return (
    <span className="biu-diag-controls">
      <span className="biu-diag-code" data-testid={testId}>
        {value}
      </span>
      <button
        type="button"
        className={`biu-diag-copy-btn${isCopied ? ' is-copied' : ''}`}
        onClick={() => onCopy(copiedKey, value)}
      >
        {isCopied ? (
          <CheckIcon width={11} height={11} aria-hidden />
        ) : (
          <ClipboardDocumentIcon width={11} height={11} aria-hidden />
        )}
        {isCopied ? copiedLabel : copyLabel}
      </button>
    </span>
  )
}

export function DiagnosticsE2eTracesTab({
  snapshot,
  initialNavId,
  initialTraceId,
  onInitialTargetConsumed,
  onInspectSlowTrace,
}: {
  snapshot: DiagnosticsSnapshot
  initialNavId?: string
  initialTraceId?: string
  onInitialTargetConsumed?: () => void
  onInspectSlowTrace?: (traceId: string) => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const [searchText, setSearchText] = useState('')
  const [filterMode, setFilterMode] = useState<E2eFilterMode>('all')
  const [routeFilter, setRouteFilter] = useState('')
  const [selectedEntryId, setSelectedEntryId] = useState('')
  const [inspectedNode, setInspectedNode] = useState<InspectedNode>({ kind: 'entry' })
  const [expandedFetchMap, setExpandedFetchMap] = useState<Record<string, boolean>>({})
  const [copiedKey, setCopiedKey] = useState('')
  const [extraTraces, setExtraTraces] = useState<DiagnosticsTraceItem[]>([])
  const [extraRouteTraces, setExtraRouteTraces] = useState<ClientRouteTraceSample[]>([])
  const [remoteLookupBusy, setRemoteLookupBusy] = useState(false)

  const liveBrowserRoutes = readLiveBrowserRouteTraces()
  const mergedRoutes = mergeRouteTraces(snapshot, liveBrowserRoutes, extraRouteTraces)
  const mergedBackend = mergeBackendTraces(snapshot, extraTraces)
  const serverLogs = snapshot.recentLogs ?? []
  const clientErrors = snapshot.clientErrors ?? []

  const { entries, linkedBackendTraceCount } = buildE2eDataset(
    mergedRoutes,
    mergedBackend,
    serverLogs,
    clientErrors,
  )

  const routeOnlyEntries = entries.filter((e) => e.kind === 'route')
  const p95RouteMs = computePercentile(
    routeOnlyEntries.map((e) => e.durationMs),
    95,
  )
  const errorEntryCount = entries.filter((e) => e.errorCount > 0).length

  // Distinct route options with counts
  const routeCounts = new Map<string, number>()
  for (const e of entries) {
    routeCounts.set(e.route, (routeCounts.get(e.route) ?? 0) + 1)
  }
  const routeOptions = [...routeCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))

  const needle = searchText.trim().toLowerCase()
  const filteredEntries = entries.filter((e) => matchesE2eEntry(e, filterMode, routeFilter, needle))
  const filteredRoutes = filteredEntries.filter((e) => e.kind === 'route')
  const filteredUnlinked = filteredEntries.filter((e) => e.kind === 'unlinked')

  // Group unlinked entries by routeGroup (`clientRoute || pattern`)
  const unlinkedByGroup = new Map<string, E2eTimelineEntry[]>()
  for (const item of filteredUnlinked) {
    const list = unlinkedByGroup.get(item.routeGroup)
    if (list) list.push(item)
    else unlinkedByGroup.set(item.routeGroup, [item])
  }

  const activeEntry =
    filteredEntries.find((e) => e.id === selectedEntryId) ??
    entries.find((e) => e.id === selectedEntryId) ??
    filteredEntries[0] ??
    null

  const entriesRef = useRef(entries)
  const onConsumedRef = useRef(onInitialTargetConsumed)
  useEffect(() => {
    entriesRef.current = entries
    onConsumedRef.current = onInitialTargetConsumed
  })

  // Deep-link handling for initialNavId / initialTraceId
  useEffect(() => {
    const targetNav = initialNavId?.trim() ?? ''
    const targetTrace = initialTraceId?.trim() ?? ''
    if (!targetNav && !targetTrace) return

    let cancelled = false
    setFilterMode('all')
    setRouteFilter('')
    setSearchText('')

    const currentEntries = entriesRef.current
    const selectInEntries = (): boolean => {
      if (targetNav) {
        const hit = currentEntries.find((e) => e.navId === targetNav)
        if (hit) {
          setSelectedEntryId(hit.id)
          if (targetTrace) {
            const fetchRow = hit.fetchRows.find(
              (r) => r.fetch.traceId === targetTrace || r.trace?.traceId === targetTrace,
            )
            if (fetchRow) {
              setInspectedNode({ kind: 'fetch', fetchKey: fetchRow.key })
              return true
            }
            const agentHit = hit.derivedAgentTraces.find((a) => a.traceId === targetTrace)
            if (agentHit) {
              setInspectedNode({ kind: 'agent', traceId: agentHit.traceId })
              return true
            }
          }
          setInspectedNode({ kind: 'entry' })
          return true
        }
      }
      if (targetTrace) {
        for (const e of currentEntries) {
          const fetchRow = e.fetchRows.find((r) => r.fetch.traceId === targetTrace || r.trace?.traceId === targetTrace)
          if (fetchRow) {
            setSelectedEntryId(e.id)
            setInspectedNode({ kind: 'fetch', fetchKey: fetchRow.key })
            return true
          }
          const agentHit = e.derivedAgentTraces.find((a) => a.traceId === targetTrace)
          if (agentHit) {
            setSelectedEntryId(e.id)
            setInspectedNode({ kind: 'agent', traceId: agentHit.traceId })
            return true
          }
        }
      }
      return false
    }

    if (selectInEntries()) {
      onConsumedRef.current?.()
      return
    }

    const queryId = targetTrace || targetNav
    setRemoteLookupBusy(true)
    void fetchTraceById(queryId).then((res) => {
      if (cancelled) return
      setRemoteLookupBusy(false)
      if (res.ok) {
        const fetchedTraces: DiagnosticsTraceItem[] = []
        if (res.data.trace) fetchedTraces.push(res.data.trace)
        for (const rel of res.data.relatedTraces ?? []) fetchedTraces.push(rel)
        if (fetchedTraces.length > 0) {
          setExtraTraces((prev) => [...prev, ...fetchedTraces])
        }
        if (res.data.routeTrace) {
          const rt = res.data.routeTrace
          setExtraRouteTraces((prev) => [...prev, rt])
          setSelectedEntryId(`route:${rt.navId}`)
        } else if (res.data.trace?.parentTraceId) {
          setSelectedEntryId(`route:${res.data.trace.parentTraceId}`)
        } else if (res.data.trace) {
          setSelectedEntryId(`unlinked:tr:${res.data.trace.traceId}`)
        }
      }
      onConsumedRef.current?.()
    })

    return () => {
      cancelled = true
    }
  }, [initialNavId, initialTraceId])

  const handleCopy = (key: string, text: string) => {
    void copyTextToClipboard(text).then((ok) => {
      if (ok) setCopiedKey(key)
    })
  }

  const handleFetchRemoteTrace = async (traceId: string) => {
    const clean = traceId.trim()
    if (!clean || remoteLookupBusy) return
    setRemoteLookupBusy(true)
    const res = await fetchTraceById(clean)
    setRemoteLookupBusy(false)
    if (res.ok) {
      const nextTraces: DiagnosticsTraceItem[] = []
      if (res.data.trace) nextTraces.push(res.data.trace)
      for (const rel of res.data.relatedTraces ?? []) nextTraces.push(rel)
      if (nextTraces.length > 0) setExtraTraces((prev) => [...prev, ...nextTraces])
      if (res.data.routeTrace) {
        const rt = res.data.routeTrace
        setExtraRouteTraces((prev) => [...prev, rt])
      }
    }
  }

  const filterLabel = (mode: E2eFilterMode): string => {
    if (mode === 'slow') return t('e2e.filterSlow')
    if (mode === 'errors') return t('e2e.filterErrors')
    if (mode === 'sql') return t('e2e.filterSql')
    if (mode === 'agent') return t('e2e.filterAgent')
    return t('e2e.filterAll')
  }

  const triggerLabel = (trigger: E2eTimelineEntry['trigger']): string => {
    return t(`e2e.trigger.${trigger}`)
  }

  // Compute waterfall scale for activeEntry
  let timelineMs = 1
  let slowestFetchIdx = -1
  if (activeEntry) {
    let maxSyncEnd = Math.max(activeEntry.durationMs, 1)
    let slowestDur = -1
    for (let i = 0; i < activeEntry.fetchRows.length; i += 1) {
      const row = activeEntry.fetchRows[i]!
      const dur = Math.max(row.fetch.durationMs, row.trace?.totalMs ?? 0)
      if (dur > slowestDur) {
        slowestDur = dur
        slowestFetchIdx = i
      }
      maxSyncEnd = Math.max(maxSyncEnd, row.fetch.startOffsetMs + dur)
      for (const sp of row.spans) {
        maxSyncEnd = Math.max(maxSyncEnd, row.fetch.startOffsetMs + sp.startOffsetMs + sp.durationMs)
      }
    }
    let maxAsyncEnd = maxSyncEnd
    for (const ag of activeEntry.derivedAgentTraces) {
      const offset = Math.max(0, ag.ts - activeEntry.startedAt)
      maxAsyncEnd = Math.max(maxAsyncEnd, offset + ag.totalMs)
    }
    timelineMs = maxAsyncEnd <= maxSyncEnd * 4 ? maxAsyncEnd : maxSyncEnd
  }

  const isFetchExpanded = (row: JoinedFetchRow, idx: number, totalFetches: number): boolean => {
    const explicit = expandedFetchMap[row.key]
    if (typeof explicit === 'boolean') return explicit
    if (row.spans.length === 0) return false
    if (totalFetches <= 5) return true
    const hasErr = Boolean(row.fetch.error || (row.fetch.status ?? 200) >= 400 || row.spans.some((s) => s.status === 'error'))
    return hasErr || idx === slowestFetchIdx
  }

  const toggleFetchExpanded = (row: JoinedFetchRow, currentOpen: boolean) => {
    setExpandedFetchMap((prev) => ({ ...prev, [row.key]: !currentOpen }))
  }

  const renderEntryCard = (entry: E2eTimelineEntry) => {
    const isSelected = activeEntry?.id === entry.id
    const testId =
      entry.kind === 'route'
        ? `diag-e2e-route-item-${entry.navId}`
        : `diag-e2e-unlinked-item-${entry.navId ?? entry.linkedTraces[0]?.traceId ?? entry.id}`
    return (
      <button
        key={entry.id}
        type="button"
        data-testid={testId}
        className={`biu-diag-e2e-item${isSelected ? ' is-selected' : ''}${entry.errorCount > 0 ? ' is-error' : ''}`}
        onClick={() => {
          setSelectedEntryId(entry.id)
          setInspectedNode({ kind: 'entry' })
        }}
      >
        <div className="biu-diag-e2e-item-top">
          <span className="biu-diag-e2e-route-name" title={entry.rawPath || entry.route}>
            {entry.route}
          </span>
          <strong>{formatMs(entry.durationMs)}</strong>
        </div>
        <div className="biu-diag-e2e-item-meta">
          <span className={`biu-diag-tag${entry.kind === 'unlinked' ? '' : ' is-accent'}`}>
            {triggerLabel(entry.trigger)}
          </span>
          <span>{formatClock(entry.startedAt)}</span>
          <span className="biu-diag-tag">{t('e2e.apiCount', { count: entry.totalApiCount })}</span>
          {entry.totalSqlCount > 0 ? (
            <span className="biu-diag-tag is-warn">
              {t('e2e.sqlSummary', { count: entry.totalSqlCount, ms: formatMs(entry.totalSqlMs) })}
            </span>
          ) : null}
          {entry.derivedAgentTraces.length > 0 ? (
            <span className="biu-diag-tag is-accent">
              {t('e2e.agentCount', { count: entry.derivedAgentTraces.length })}
            </span>
          ) : null}
          {entry.errorCount > 0 ? (
            <span className="biu-diag-tag is-danger">{t('e2e.errorBadge', { count: entry.errorCount })}</span>
          ) : null}
        </div>
      </button>
    )
  }

  const renderInspector = (entry: E2eTimelineEntry) => {
    const copyLabel = t('common.copy')
    const copiedLabel = t('common.copied')

    if (inspectedNode.kind === 'span') {
      let targetSpan: DiagnosticsTraceSpan | undefined
      let parentTrace: DiagnosticsTraceItem | undefined
      if (inspectedNode.isAgentSpan && inspectedNode.traceId) {
        parentTrace = entry.derivedAgentTraces.find((a) => a.traceId === inspectedNode.traceId)
        targetSpan = parentTrace ? resolveTraceSpans(parentTrace).spans.find((s) => s.spanId === inspectedNode.spanId) : undefined
      } else {
        const row = entry.fetchRows.find((r) => r.key === inspectedNode.fetchKey)
        parentTrace = row?.trace
        targetSpan = row?.spans.find((s) => s.spanId === inspectedNode.spanId)
      }
      if (targetSpan) {
        const metaEntries = Object.entries(targetSpan.meta ?? {})
        return (
          <div className="biu-diag-inspector" data-testid="diag-e2e-inspector">
            <div className="biu-diag-section-head">
              <div className="biu-diag-trace-meta">
                <span className="biu-diag-tag is-accent">{t('e2e.inspectorSpan')}</span>
                <span className={`biu-diag-tag ${targetSpan.status === 'error' ? 'is-danger' : 'is-ok'}`}>
                  {t(`e2e.spanKind.${targetSpan.kind}`)} · {targetSpan.status.toUpperCase()}
                </span>
                <strong>{formatMs(targetSpan.durationMs)}</strong>
              </div>
              {parentTrace && onInspectSlowTrace ? (
                <button
                  type="button"
                  className="biu-diag-btn"
                  data-testid="diag-e2e-open-slow-trace"
                  onClick={() => onInspectSlowTrace(parentTrace.traceId)}
                >
                  <ArrowTopRightOnSquareIcon aria-hidden />
                  {t('e2e.openInSlowTraces')}
                </button>
              ) : null}
            </div>

            <div className="biu-diag-topsql-row">
              <span className="biu-diag-sql-text" data-testid="diag-e2e-inspector-span-name">
                {targetSpan.name}
              </span>
              <button
                type="button"
                className={`biu-diag-copy-btn${copiedKey === `span:${targetSpan.spanId}` ? ' is-copied' : ''}`}
                onClick={() => handleCopy(`span:${targetSpan.spanId}`, targetSpan.name)}
              >
                {copiedKey === `span:${targetSpan.spanId}` ? copiedLabel : copyLabel}
              </button>
            </div>

            <div className="biu-diag-inspector-grid">
              {entry.navId ? (
                <div className="biu-diag-kv">
                  <span className="biu-diag-kv-key">{t('e2e.metaNavId')}</span>
                  <CopyableCode
                    value={entry.navId}
                    copiedKey={`nav:${entry.navId}`}
                    activeCopied={copiedKey}
                    onCopy={handleCopy}
                    copyLabel={copyLabel}
                    copiedLabel={copiedLabel}
                    testId="diag-e2e-inspector-nav-id"
                  />
                </div>
              ) : null}
              {parentTrace ? (
                <div className="biu-diag-kv">
                  <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
                  <CopyableCode
                    value={parentTrace.traceId}
                    copiedKey={`tr:${parentTrace.traceId}`}
                    activeCopied={copiedKey}
                    onCopy={handleCopy}
                    copyLabel={copyLabel}
                    copiedLabel={copiedLabel}
                    testId="diag-e2e-inspector-trace-id"
                  />
                </div>
              ) : null}
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaSpanId')}</span>
                <span className="biu-diag-kv-val">{targetSpan.spanId}</span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaOffset')}</span>
                <span className="biu-diag-kv-val">+{formatMs(targetSpan.startOffsetMs)}</span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaDuration')}</span>
                <span className="biu-diag-kv-val">{formatMs(targetSpan.durationMs)}</span>
              </div>
              {parentTrace?.workspaceId ? (
                <div className="biu-diag-kv">
                  <span className="biu-diag-kv-key">{t('e2e.metaWorkspace')}</span>
                  <span className="biu-diag-kv-val">{parentTrace.workspaceId}</span>
                </div>
              ) : null}
            </div>

            {metaEntries.length > 0 ? (
              <div className="biu-diag-section">
                <span className="biu-diag-card-label">{t('e2e.metaAttributes')}</span>
                <div className="biu-diag-chips" data-testid="diag-e2e-inspector-meta">
                  {metaEntries.map(([k, v]) => (
                    <span key={k} className="biu-diag-chip">
                      {k}={String(v)}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        )
      }
    }

    if (inspectedNode.kind === 'fetch') {
      const row = entry.fetchRows.find((r) => r.key === inspectedNode.fetchKey)
      if (row) {
        const trace = row.trace
        const traceId = row.fetch.traceId || trace?.traceId
        return (
          <div className="biu-diag-inspector" data-testid="diag-e2e-inspector">
            <div className="biu-diag-section-head">
              <div className="biu-diag-trace-meta">
                <span className="biu-diag-tag is-accent">{t('e2e.inspectorFetch')}</span>
                <span className="biu-diag-tag">{row.fetch.method}</span>
                {row.fetch.status !== undefined ? (
                  <span
                    className={`biu-diag-tag is-${row.fetch.status >= 500 ? 'danger' : row.fetch.status >= 400 ? 'warn' : 'ok'}`}
                  >
                    {row.fetch.status}
                  </span>
                ) : null}
                <span className="biu-diag-code">{row.fetch.path}</span>
              </div>
              <div className="biu-diag-controls">
                {!trace && traceId ? (
                  <button
                    type="button"
                    className="biu-diag-btn"
                    disabled={remoteLookupBusy}
                    onClick={() => void handleFetchRemoteTrace(traceId)}
                  >
                    <MagnifyingGlassIcon aria-hidden />
                    {t('e2e.lookupRemoteTrace')}
                  </button>
                ) : null}
                {traceId && onInspectSlowTrace ? (
                  <button
                    type="button"
                    className="biu-diag-btn"
                    data-testid="diag-e2e-open-slow-trace"
                    onClick={() => onInspectSlowTrace(traceId)}
                  >
                    <ArrowTopRightOnSquareIcon aria-hidden />
                    {t('e2e.openInSlowTraces')}
                  </button>
                ) : null}
              </div>
            </div>

            <div className="biu-diag-inspector-grid">
              {entry.navId ? (
                <div className="biu-diag-kv">
                  <span className="biu-diag-kv-key">{t('e2e.metaNavId')}</span>
                  <CopyableCode
                    value={entry.navId}
                    copiedKey={`nav:${entry.navId}`}
                    activeCopied={copiedKey}
                    onCopy={handleCopy}
                    copyLabel={copyLabel}
                    copiedLabel={copiedLabel}
                    testId="diag-e2e-inspector-nav-id"
                  />
                </div>
              ) : null}
              {traceId ? (
                <div className="biu-diag-kv">
                  <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
                  <CopyableCode
                    value={traceId}
                    copiedKey={`tr:${traceId}`}
                    activeCopied={copiedKey}
                    onCopy={handleCopy}
                    copyLabel={copyLabel}
                    copiedLabel={copiedLabel}
                    testId="diag-e2e-inspector-trace-id"
                  />
                </div>
              ) : null}
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaOffset')}</span>
                <span className="biu-diag-kv-val">+{formatMs(row.fetch.startOffsetMs)}</span>
              </div>
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaDuration')}</span>
                <span className="biu-diag-kv-val">
                  {formatMs(row.fetch.durationMs)}
                  {trace ? ` (Server ${formatMs(trace.totalMs)})` : ''}
                </span>
              </div>
              {trace ? (
                <>
                  <div className="biu-diag-kv">
                    <span className="biu-diag-kv-key">SQL</span>
                    <span className="biu-diag-kv-val">
                      {trace.sqlCount} ({formatMs(trace.sqlMs)})
                    </span>
                  </div>
                  <div className="biu-diag-kv">
                    <span className="biu-diag-kv-key">{t('e2e.metaWorkspace')}</span>
                    <span className="biu-diag-kv-val">{trace.workspaceId || 'host'}</span>
                  </div>
                </>
              ) : null}
            </div>

            {trace && trace.topSql.length > 0 ? (
              <div className="biu-diag-topsql-list">
                <span className="biu-diag-card-label">Top SQL ({trace.topSql.length})</span>
                {trace.topSql.slice(0, 3).map((sql, i) => (
                  <div key={`${trace.traceId}-sql-${i}`} className="biu-diag-topsql-row">
                    <span className="biu-diag-sql-text">{sql.fingerprint}</span>
                    <strong>{formatMs(sql.durationMs)}</strong>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        )
      }
    }

    if (inspectedNode.kind === 'agent') {
      const ag = entry.derivedAgentTraces.find((a) => a.traceId === inspectedNode.traceId)
      if (ag) {
        return (
          <div className="biu-diag-inspector" data-testid="diag-e2e-inspector">
            <div className="biu-diag-section-head">
              <div className="biu-diag-trace-meta">
                <span className="biu-diag-tag is-accent">{t('e2e.derivedAgentLabel')}</span>
                <span className="biu-diag-code">{ag.pattern}</span>
                <strong>{formatMs(ag.totalMs)}</strong>
              </div>
            </div>
            <div className="biu-diag-inspector-grid">
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
                <CopyableCode
                  value={ag.traceId}
                  copiedKey={`tr:${ag.traceId}`}
                  activeCopied={copiedKey}
                  onCopy={handleCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-trace-id"
                />
              </div>
              {ag.parentTraceId ? (
                <div className="biu-diag-kv">
                  <span className="biu-diag-kv-key">{t('e2e.metaParentTraceId')}</span>
                  <span className="biu-diag-kv-val">{ag.parentTraceId}</span>
                </div>
              ) : null}
              <div className="biu-diag-kv">
                <span className="biu-diag-kv-key">SQL</span>
                <span className="biu-diag-kv-val">
                  {ag.sqlCount} ({formatMs(ag.sqlMs)})
                </span>
              </div>
            </div>
          </div>
        )
      }
    }

    if (inspectedNode.kind === 'server-log') {
      const log = entry.serverLogs[inspectedNode.index]
      if (log) {
        return (
          <div className="biu-diag-inspector" data-testid="diag-e2e-inspector">
            <div className="biu-diag-trace-meta">
              <span className={`biu-diag-tag is-${log.level === 'error' ? 'danger' : 'warn'}`}>
                {t('e2e.serverLogLabel')} · {log.level.toUpperCase()}
              </span>
              <span className="biu-diag-chip">{log.scope}</span>
              <span className="biu-diag-muted">{formatClock(log.ts)}</span>
              {log.traceId ? (
                <CopyableCode
                  value={log.traceId}
                  copiedKey={`log-tr:${log.traceId}`}
                  activeCopied={copiedKey}
                  onCopy={handleCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-trace-id"
                />
              ) : null}
            </div>
            <div className="biu-diag-log-msg">{log.message}</div>
          </div>
        )
      }
    }

    if (inspectedNode.kind === 'client-error') {
      const err = entry.clientErrors[inspectedNode.index]
      if (err) {
        return (
          <div className="biu-diag-inspector" data-testid="diag-e2e-inspector">
            <div className="biu-diag-trace-meta">
              <span className="biu-diag-tag is-danger">{t('e2e.clientErrorLabel')}</span>
              <span className="biu-diag-chip">{err.source}</span>
              <span className="biu-diag-muted">{formatClock(err.ts)}</span>
              {err.traceId ? (
                <CopyableCode
                  value={err.traceId}
                  copiedKey={`err-tr:${err.traceId}`}
                  activeCopied={copiedKey}
                  onCopy={handleCopy}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  testId="diag-e2e-inspector-trace-id"
                />
              ) : null}
            </div>
            <div className="biu-diag-log-msg">{err.message}</div>
            {err.stack ? <pre className="biu-diag-stack">{err.stack}</pre> : null}
          </div>
        )
      }
    }

    // Default: Route / Entry summary inspector
    const primaryTrace = entry.kind === 'unlinked' ? entry.linkedTraces[0] : undefined
    return (
      <div className="biu-diag-inspector" data-testid="diag-e2e-inspector">
        <div className="biu-diag-section-head">
          <div className="biu-diag-trace-meta">
            <span className="biu-diag-tag is-accent">
              {entry.kind === 'route' ? t('e2e.inspectorRoute') : t('e2e.inspectorTrace')}
            </span>
            <span className="biu-diag-code">{entry.route}</span>
            <strong>{formatMs(entry.durationMs)}</strong>
          </div>
        </div>
        <div className="biu-diag-inspector-grid">
          {entry.navId ? (
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaNavId')}</span>
              <CopyableCode
                value={entry.navId}
                copiedKey={`nav:${entry.navId}`}
                activeCopied={copiedKey}
                onCopy={handleCopy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
                testId="diag-e2e-inspector-nav-id"
              />
            </div>
          ) : null}
          {primaryTrace ? (
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaTraceId')}</span>
              <CopyableCode
                value={primaryTrace.traceId}
                copiedKey={`tr:${primaryTrace.traceId}`}
                activeCopied={copiedKey}
                onCopy={handleCopy}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
                testId="diag-e2e-inspector-trace-id"
              />
            </div>
          ) : null}
          {entry.rawPath ? (
            <div className="biu-diag-kv">
              <span className="biu-diag-kv-key">{t('e2e.metaRawPath')}</span>
              <span className="biu-diag-kv-val">{entry.rawPath}</span>
            </div>
          ) : null}
          <div className="biu-diag-kv">
            <span className="biu-diag-kv-key">{t('e2e.metaTrigger')}</span>
            <span className="biu-diag-kv-val">{triggerLabel(entry.trigger)}</span>
          </div>
          <div className="biu-diag-kv">
            <span className="biu-diag-kv-key">API / SQL</span>
            <span className="biu-diag-kv-val">
              {entry.totalApiCount} API · {entry.totalSqlCount} SQL ({formatMs(entry.totalSqlMs)})
            </span>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="biu-diag-section" data-testid="diag-tab-e2e-traces">
      {/* Top KPI Summary Bar */}
      <div className="biu-diag-grid-4" data-testid="diag-e2e-kpis">
        <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-routes">
          <span className="biu-diag-card-label">{t('e2e.kpiRoutes')}</span>
          <div className="biu-diag-kpi-val">{formatCount(routeOnlyEntries.length)}</div>
        </div>
        <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-linked">
          <span className="biu-diag-card-label">{t('e2e.kpiLinkedTraces')}</span>
          <div className="biu-diag-kpi-val">
            {formatCount(linkedBackendTraceCount)} / {formatCount(mergedBackend.length)}
          </div>
        </div>
        <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-p95">
          <span className="biu-diag-card-label">{t('e2e.kpiP95Latency')}</span>
          <div
            className={`biu-diag-kpi-val${
              p95RouteMs != null && p95RouteMs >= 1000
                ? ' is-danger'
                : p95RouteMs != null && p95RouteMs >= SLOW_ROUTE_THRESHOLD_MS
                  ? ' is-warn'
                  : ''
            }`}
          >
            {formatMs(p95RouteMs)}
          </div>
        </div>
        <div className="biu-diag-card is-flat" data-testid="diag-e2e-kpi-errors">
          <span className="biu-diag-card-label">{t('e2e.kpiErrors')}</span>
          <div className={`biu-diag-kpi-val${errorEntryCount > 0 ? ' is-danger' : ' is-ok'}`}>
            {formatCount(errorEntryCount)}
          </div>
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="biu-diag-toolbar">
        <div className="biu-diag-controls" style={{ flex: 1 }}>
          <input
            type="search"
            className="biu-diag-input"
            style={{ flex: 1, minWidth: 200 }}
            data-testid="diag-e2e-search"
            placeholder={t('e2e.searchPlaceholder')}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
          />
          <select
            className="biu-diag-select"
            aria-label={t('e2e.routeSelectAria')}
            data-testid="diag-e2e-route-select"
            value={routeFilter}
            onChange={(e) => setRouteFilter(e.target.value)}
          >
            <option value="">{t('e2e.routeAll', { count: entries.length })}</option>
            {routeOptions.map(([route, cnt]) => (
              <option key={route} value={route}>
                {route} ({cnt})
              </option>
            ))}
          </select>
          {searchText || filterMode !== 'all' || routeFilter ? (
            <button
              type="button"
              className="biu-diag-btn"
              data-testid="diag-e2e-clear-filters"
              onClick={() => {
                setSearchText('')
                setFilterMode('all')
                setRouteFilter('')
              }}
            >
              {t('common.clear')}
            </button>
          ) : null}
        </div>

        <div className="biu-diag-seg" role="group" aria-label={t('e2e.filterAria')}>
          {FILTER_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              data-testid={`diag-e2e-filter-${mode}`}
              className={`biu-diag-seg-btn${filterMode === mode ? ' is-active' : ''}`}
              onClick={() => setFilterMode(mode)}
            >
              {filterLabel(mode)}
            </button>
          ))}
        </div>
      </div>

      {filteredEntries.length === 0 ? (
        <div className="biu-diag-empty" data-testid="diag-e2e-empty">
          {entries.length === 0 ? t('e2e.emptyNone') : t('e2e.emptyFiltered')}
        </div>
      ) : (
        <div className="biu-diag-e2e-split">
          {/* Left Master List */}
          <div className="biu-diag-e2e-pane" data-testid="diag-e2e-list">
            {filteredRoutes.length > 0 ? (
              <>
                <div className="biu-diag-e2e-group-label">
                  <span>{t('e2e.groupRoutes', { count: filteredRoutes.length })}</span>
                </div>
                <div className="biu-diag-e2e-list">{filteredRoutes.map(renderEntryCard)}</div>
              </>
            ) : null}

            {filteredUnlinked.length > 0 ? (
              <>
                <div className="biu-diag-e2e-group-label" data-testid="diag-e2e-unlinked-group">
                  <span>{t('e2e.groupUnlinked', { count: filteredUnlinked.length })}</span>
                </div>
                <div className="biu-diag-e2e-list">
                  {[...unlinkedByGroup.entries()].map(([groupName, groupItems]) => (
                    <div key={groupName} className="biu-diag-section" style={{ gap: 4 }}>
                      <span className="biu-diag-muted" style={{ paddingLeft: 4 }}>
                        {groupName} ({groupItems.length})
                      </span>
                      {groupItems.map(renderEntryCard)}
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </div>

          {/* Right Detail Waterfall + Span Inspector */}
          {activeEntry ? (
            <div className="biu-diag-e2e-pane" data-testid="diag-e2e-waterfall">
              <div className="biu-diag-section-head">
                <div>
                  <h4 className="biu-diag-section-title">{t('e2e.waterfallTitle')}</h4>
                  <span className="biu-diag-muted">{t('e2e.waterfallSubtitle')}</span>
                </div>
                <div className="biu-diag-trace-meta">
                  {activeEntry.navId ? <span className="biu-diag-chip">nav:{activeEntry.navId}</span> : null}
                  <span className="biu-diag-tag is-accent">{formatMs(timelineMs)}</span>
                </div>
              </div>

              <div className="biu-diag-gantt">
                {/* Unified millisecond ruler */}
                <div className="biu-diag-gantt-ruler" data-testid="diag-e2e-ruler">
                  <span>{activeEntry.route}</span>
                  <div className="biu-diag-gantt-ticks">
                    <span>0ms</span>
                    <span>{formatMs(timelineMs * 0.25)}</span>
                    <span>{formatMs(timelineMs * 0.5)}</span>
                    <span>{formatMs(timelineMs * 0.75)}</span>
                    <span>{formatMs(timelineMs)}</span>
                  </div>
                </div>

                {/* Layer 1: Frontend Route Bar */}
                {activeEntry.kind === 'route' ? (
                  <div className="biu-diag-gantt-layer">
                    <div className="biu-diag-gantt-layer-title">{t('e2e.layerRoute')}</div>
                    <div
                      role="button"
                      tabIndex={0}
                      data-testid="diag-e2e-bar-route"
                      className={`biu-diag-gantt-row${inspectedNode.kind === 'entry' ? ' is-selected' : ''}`}
                      onClick={() => setInspectedNode({ kind: 'entry' })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setInspectedNode({ kind: 'entry' })
                        }
                      }}
                    >
                      <div className="biu-diag-gantt-label">
                        <span className="biu-diag-tag is-accent">{triggerLabel(activeEntry.trigger)}</span>
                        <span className="biu-diag-gantt-name">{activeEntry.route}</span>
                      </div>
                      <div className="biu-diag-gantt-track">
                        <div
                          className={`biu-diag-gantt-bar is-route${activeEntry.errorCount > 0 ? ' is-error' : ''}`}
                          style={computeBarStyle(0, activeEntry.durationMs, timelineMs)}
                        />
                        <span className="biu-diag-gantt-dur">{formatMs(activeEntry.durationMs)}</span>
                      </div>
                    </div>
                  </div>
                ) : null}

                {/* Layer 2 & Layer 3: API Fetch Bars + Expandable Backend Internal Span Waterfall */}
                <div className="biu-diag-gantt-layer">
                  <div className="biu-diag-gantt-layer-title">
                    {t('e2e.layerFetches', { count: activeEntry.fetchRows.length })}
                  </div>
                  {activeEntry.fetchRows.map((row, idx) => {
                    const expanded = isFetchExpanded(row, idx, activeEntry.fetchRows.length)
                    const isFetchSelected =
                      inspectedNode.kind === 'fetch' && inspectedNode.fetchKey === row.key
                    const status = row.fetch.status ?? row.trace?.status
                    const isErr = Boolean(row.fetch.error || (status !== undefined && status >= 400))
                    const dur = Math.max(row.fetch.durationMs, row.trace?.totalMs ?? 0)

                    return (
                      <div key={row.key} className="biu-diag-section" style={{ gap: 2 }}>
                        <div
                          role="button"
                          tabIndex={0}
                          data-testid={`diag-e2e-fetch-row-${idx}`}
                          data-trace-id={row.fetch.traceId || row.trace?.traceId || undefined}
                          className={`biu-diag-gantt-row${isFetchSelected ? ' is-selected' : ''}`}
                          onClick={() => setInspectedNode({ kind: 'fetch', fetchKey: row.key })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              setInspectedNode({ kind: 'fetch', fetchKey: row.key })
                            }
                          }}
                        >
                          <div className="biu-diag-gantt-label">
                            {row.spans.length > 0 ? (
                              <button
                                type="button"
                                className="biu-diag-chevron-btn"
                                data-testid={`diag-e2e-fetch-toggle-${idx}`}
                                aria-expanded={expanded}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleFetchExpanded(row, expanded)
                                }}
                              >
                                {expanded ? (
                                  <ChevronDownIcon width={12} height={12} aria-hidden />
                                ) : (
                                  <ChevronRightIcon width={12} height={12} aria-hidden />
                                )}
                              </button>
                            ) : (
                              <span style={{ width: 16, flex: 'none' }} />
                            )}
                            {status !== undefined ? (
                              <span
                                className={`biu-diag-tag is-${status >= 500 ? 'danger' : status >= 400 ? 'warn' : 'ok'}`}
                              >
                                {status}
                              </span>
                            ) : null}
                            <span className="biu-diag-gantt-name" title={`${row.fetch.method} ${row.fetch.path}`}>
                              {row.fetch.method} {row.fetch.path}
                            </span>
                          </div>

                          <div className="biu-diag-gantt-track">
                            <div
                              className={`biu-diag-gantt-bar is-fetch${isErr ? ' is-error' : ''}`}
                              style={computeBarStyle(row.fetch.startOffsetMs, dur, timelineMs)}
                            />
                            <span className="biu-diag-gantt-dur">{formatMs(dur)}</span>
                          </div>
                        </div>

                        {/* Layer 3: Backend Internal Spans */}
                        {expanded && row.spans.length > 0 ? (
                          <div className="biu-diag-section" style={{ gap: 2 }} data-testid={`diag-e2e-spans-${idx}`}>
                            {row.spans.map((span) => {
                              const isSpanSelected =
                                inspectedNode.kind === 'span' &&
                                inspectedNode.fetchKey === row.key &&
                                inspectedNode.spanId === span.spanId
                              const absStart = row.fetch.startOffsetMs + Math.max(0, span.startOffsetMs)
                              return (
                                <div
                                  key={span.spanId}
                                  role="button"
                                  tabIndex={0}
                                  data-testid={`diag-e2e-span-${span.spanId}`}
                                  data-span-kind={span.kind}
                                  className={`biu-diag-gantt-row is-span${isSpanSelected ? ' is-selected' : ''}`}
                                  onClick={() =>
                                    setInspectedNode({
                                      kind: 'span',
                                      fetchKey: row.key,
                                      spanId: span.spanId,
                                      traceId: row.trace?.traceId,
                                    })
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault()
                                      setInspectedNode({
                                        kind: 'span',
                                        fetchKey: row.key,
                                        spanId: span.spanId,
                                        traceId: row.trace?.traceId,
                                      })
                                    }
                                  }}
                                >
                                  <div className="biu-diag-gantt-label is-nested">
                                    <span className={`biu-diag-swatch ${spanKindClass(span.kind)}`} />
                                    <span className="biu-diag-gantt-name" title={span.name}>
                                      {span.name}
                                    </span>
                                  </div>
                                  <div className="biu-diag-gantt-track">
                                    <div
                                      className={`biu-diag-gantt-bar ${spanKindClass(span.kind)}${
                                        span.status === 'error' ? ' is-error' : ''
                                      }`}
                                      style={computeBarStyle(absStart, span.durationMs, timelineMs)}
                                    />
                                    <span className="biu-diag-gantt-dur">{formatMs(span.durationMs)}</span>
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                </div>

                {/* Layer 4: Async Derived Agent Traces & Correlated Logs / Client Errors */}
                {activeEntry.derivedAgentTraces.length > 0 ||
                activeEntry.serverLogs.length > 0 ||
                activeEntry.clientErrors.length > 0 ? (
                  <div className="biu-diag-gantt-layer" data-testid="diag-e2e-layer-async">
                    <div className="biu-diag-gantt-layer-title">
                      {t('e2e.layerAsyncAndLogs', {
                        count:
                          activeEntry.derivedAgentTraces.length +
                          activeEntry.serverLogs.length +
                          activeEntry.clientErrors.length,
                      })}
                    </div>

                    {activeEntry.derivedAgentTraces.map((ag) => {
                      const agOffset = Math.max(0, ag.ts - activeEntry.startedAt)
                      const agSpans = resolveTraceSpans(ag).spans
                      const isAgSelected = inspectedNode.kind === 'agent' && inspectedNode.traceId === ag.traceId
                      return (
                        <div key={ag.traceId} className="biu-diag-section" style={{ gap: 2 }}>
                          <div
                            role="button"
                            tabIndex={0}
                            data-testid={`diag-e2e-agent-${ag.traceId}`}
                            className={`biu-diag-gantt-row${isAgSelected ? ' is-selected' : ''}`}
                            onClick={() => setInspectedNode({ kind: 'agent', traceId: ag.traceId })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                setInspectedNode({ kind: 'agent', traceId: ag.traceId })
                              }
                            }}
                          >
                            <div className="biu-diag-gantt-label">
                              <span className="biu-diag-tag is-accent">AGENT</span>
                              <span className="biu-diag-gantt-name">{ag.pattern}</span>
                            </div>
                            <div className="biu-diag-gantt-track">
                              <div
                                className={`biu-diag-gantt-bar is-agent${ag.status >= 400 ? ' is-error' : ''}`}
                                style={computeBarStyle(agOffset, ag.totalMs, timelineMs)}
                              />
                              <span className="biu-diag-gantt-dur">{formatMs(ag.totalMs)}</span>
                            </div>
                          </div>

                          {agSpans.map((sp) => {
                            const isSelected =
                              inspectedNode.kind === 'span' &&
                              inspectedNode.isAgentSpan &&
                              inspectedNode.spanId === sp.spanId
                            return (
                              <div
                                key={sp.spanId}
                                role="button"
                                tabIndex={0}
                                data-testid={`diag-e2e-span-${sp.spanId}`}
                                className={`biu-diag-gantt-row is-span${isSelected ? ' is-selected' : ''}`}
                                onClick={() =>
                                  setInspectedNode({
                                    kind: 'span',
                                    fetchKey: `agent:${ag.traceId}`,
                                    spanId: sp.spanId,
                                    traceId: ag.traceId,
                                    isAgentSpan: true,
                                  })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault()
                                    setInspectedNode({
                                      kind: 'span',
                                      fetchKey: `agent:${ag.traceId}`,
                                      spanId: sp.spanId,
                                      traceId: ag.traceId,
                                      isAgentSpan: true,
                                    })
                                  }
                                }}
                              >
                                <div className="biu-diag-gantt-label is-nested">
                                  <span className={`biu-diag-swatch ${spanKindClass(sp.kind)}`} />
                                  <span className="biu-diag-gantt-name">{sp.name}</span>
                                </div>
                                <div className="biu-diag-gantt-track">
                                  <div
                                    className={`biu-diag-gantt-bar ${spanKindClass(sp.kind)}${
                                      sp.status === 'error' ? ' is-error' : ''
                                    }`}
                                    style={computeBarStyle(agOffset + sp.startOffsetMs, sp.durationMs, timelineMs)}
                                  />
                                  <span className="biu-diag-gantt-dur">{formatMs(sp.durationMs)}</span>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      )
                    })}

                    {activeEntry.serverLogs.map((log, idx) => (
                      <div
                        key={`srv-log-${log.ts}-${idx}`}
                        role="button"
                        tabIndex={0}
                        data-testid={`diag-e2e-log-${idx}`}
                        className={`biu-diag-log-item is-${log.level}`}
                        style={{ cursor: 'pointer' }}
                        onClick={() => setInspectedNode({ kind: 'server-log', index: idx })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setInspectedNode({ kind: 'server-log', index: idx })
                          }
                        }}
                      >
                        <div className="biu-diag-trace-meta">
                          <span className={`biu-diag-tag is-${log.level === 'error' ? 'danger' : 'warn'}`}>
                            {log.level.toUpperCase()}
                          </span>
                          <span className="biu-diag-chip">{log.scope}</span>
                          <span className="biu-diag-code">{log.message}</span>
                        </div>
                      </div>
                    ))}

                    {activeEntry.clientErrors.map((err, idx) => (
                      <div
                        key={`cli-err-${err.ts}-${idx}`}
                        role="button"
                        tabIndex={0}
                        data-testid={`diag-e2e-client-error-${idx}`}
                        className="biu-diag-log-item is-error"
                        style={{ cursor: 'pointer' }}
                        onClick={() => setInspectedNode({ kind: 'client-error', index: idx })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setInspectedNode({ kind: 'client-error', index: idx })
                          }
                        }}
                      >
                        <div className="biu-diag-trace-meta">
                          <span className="biu-diag-tag is-danger">{t('e2e.clientErrorLabel')}</span>
                          <span className="biu-diag-chip">{err.source}</span>
                          <span className="biu-diag-code">{err.message}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              {/* Span / Trace Detail Inspector Panel */}
              {renderInspector(activeEntry)}
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}
