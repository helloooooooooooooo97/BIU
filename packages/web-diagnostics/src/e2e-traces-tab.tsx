import { useEffect, useState } from 'react'
import { ArrowPathIcon } from '@heroicons/react/24/outline'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { useT } from '@biu/public-i18n/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { fetchTraceById } from './api.ts'
import { ensureE2eProStyles } from './e2e-styles.ts'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import {
  buildRouteHealthMatrix,
  computePercentile,
  mergeBackendTraces,
  mergeRouteTraces,
  readLiveBrowserRouteTraces,
  type RouteMatrixSortKey,
} from './span-utils.ts'
import type { ClientRouteTraceSample, DiagnosticsTraceItem } from './types.ts'
import {
  buildE2eDataset,
  buildE2eRouteAggregations,
  computeActiveTimelineScale,
  computeBarStyle,
  computeGroupBarLayout,
  filterEntriesAfterWatermark,
  matchesE2eEntry,
} from './e2e-traces/helpers.ts'
import { E2eRouteAggregationTable, E2eRouteHealthMatrix } from './e2e-traces/route-tables.tsx'
import { E2eInspectorDrawer } from './e2e-traces/span-detail.tsx'
import { E2eFilterToolbar, E2eKpiSummaryBar, E2eRecordingStrip } from './e2e-traces/trace-filters.tsx'
import { E2eTraceListPane } from './e2e-traces/trace-list.tsx'
import {
  MAX_LEFT_PANE_WIDTH,
  MIN_LEFT_PANE_WIDTH,
  type ClearSessionWatermark,
  type DiagnosticsE2eTracesTabProps,
  type E2eDatasetSnapshot,
  type E2eFilterMode,
  type E2eRouteAggregationRow,
  type E2eTimelineEntry,
  type InspectedNode,
  type JoinedFetchRow,
  type WaterfallZoomState,
} from './e2e-traces/types.ts'
import {
  createClearSessionState,
  useE2eDeepLink,
  useLeftPaneSplitter,
  useLiveRouteStreamSubscription,
} from './e2e-traces/use-e2e-state.ts'
import { E2eWaterfallPanel } from './e2e-traces/waterfall-panel.tsx'

ensureDiagnosticsLocales()

export {
  buildE2eDataset,
  buildE2eRouteAggregations,
  computeBarStyle,
  computeGroupBarLayout,
  type DiagnosticsE2eTracesTabProps,
  type E2eFilterMode,
  type E2eRouteAggregationRow,
  type E2eTimelineEntry,
  type JoinedFetchRow,
}

export function DiagnosticsE2eTracesTab({
  snapshot,
  initialNavId,
  initialTraceId,
  initialSqlFilter,
  onInitialTargetConsumed,
  onClearInitialSqlFilter,
  onInspectSlowTrace,
}: DiagnosticsE2eTracesTabProps) {
  ensureE2eProStyles()
  const t = useT(DIAGNOSTICS_I18N_NS)
  const [searchText, setSearchText] = useState(() => initialSqlFilter?.trim() ?? '')
  const [activeSqlFilter, setActiveSqlFilter] = useState(() => initialSqlFilter?.trim() ?? '')
  const [filterMode, setFilterMode] = useState<E2eFilterMode>('all')
  const [routeFilter, setRouteFilter] = useState('')
  const [selectedEntryId, setSelectedEntryId] = useState('')
  const [inspectedNode, setInspectedNode] = useState<InspectedNode>({ kind: 'entry' })
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [copiedKey, setCopiedKey] = useState('')
  const [extraTraces, setExtraTraces] = useState<DiagnosticsTraceItem[]>([])
  const [extraRouteTraces, setExtraRouteTraces] = useState<ClientRouteTraceSample[]>([])
  const [remoteLookupBusy, setRemoteLookupBusy] = useState(false)

  // Pro Recording, Matrix, Critical Path, Split & Zoom states
  const [isPaused, setIsPaused] = useState(false)
  const [frozenSnapshot, setFrozenSnapshot] = useState<E2eDatasetSnapshot | null>(null)
  const [clearWatermark, setClearWatermark] = useState<ClearSessionWatermark | null>(null)
  const [, setLiveStreamTick] = useState(0)
  const [showCriticalPath, setShowCriticalPath] = useState(false)
  const [showRouteMatrix, setShowRouteMatrix] = useState(false)
  const [matrixSortBy, setMatrixSortBy] = useState<RouteMatrixSortKey>('p95')
  const [matrixSortDir, setMatrixSortDir] = useState<'asc' | 'desc'>('desc')
  const [zoomState, setZoomState] = useState<WaterfallZoomState | null>(null)

  const {
    leftPaneWidth,
    isDraggingSplitter,
    handleSplitterPointerDown,
    handleSplitterPointerMove,
    handleSplitterPointerUp,
  } = useLeftPaneSplitter()

  useLiveRouteStreamSubscription(isPaused, () => setLiveStreamTick((n) => n + 1))

  // Sync incoming cross-tab SQL fingerprint filter
  useEffect(() => {
    const cleanSql = initialSqlFilter?.trim() ?? ''
    if (!cleanSql) return
    setSearchText(cleanSql)
    setActiveSqlFilter(cleanSql)
    setFilterMode('all')
    setRouteFilter('')
  }, [initialSqlFilter])

  const liveBrowserRoutes = readLiveBrowserRouteTraces()
  const mergedRoutes = mergeRouteTraces(snapshot, liveBrowserRoutes, extraRouteTraces)
  const mergedBackend = mergeBackendTraces(snapshot, extraTraces)
  const serverLogs = snapshot.recentLogs ?? []
  const clientErrors = snapshot.clientErrors ?? []

  const rawLiveDataset = buildE2eDataset(mergedRoutes, mergedBackend, serverLogs, clientErrors)
  const liveEntriesAfterClear = filterEntriesAfterWatermark(rawLiveDataset.entries, clearWatermark)

  const liveDataset: E2eDatasetSnapshot = {
    entries: liveEntriesAfterClear,
    linkedBackendTraceCount: clearWatermark
      ? liveEntriesAfterClear.reduce((sum, e) => sum + (e.kind === 'route' ? e.linkedTraces.length : 0), 0)
      : rawLiveDataset.linkedBackendTraceCount,
    totalBackendCount: clearWatermark
      ? liveEntriesAfterClear.reduce((sum, e) => sum + e.linkedTraces.length, 0)
      : mergedBackend.length,
  }

  const activeDataset = isPaused && frozenSnapshot ? frozenSnapshot : liveDataset
  const entries = activeDataset.entries
  const linkedBackendTraceCount = activeDataset.linkedBackendTraceCount
  const totalBackendCount = activeDataset.totalBackendCount

  let pausedNewCount = 0
  if (isPaused && frozenSnapshot) {
    const frozenIds = new Set(frozenSnapshot.entries.map((e) => e.id))
    for (const liveItem of liveEntriesAfterClear) {
      if (!frozenIds.has(liveItem.id)) pausedNewCount += 1
    }
  }

  const routeOnlyEntries = entries.filter((e) => e.kind === 'route')
  const routeAggregations = buildE2eRouteAggregations(routeOnlyEntries)
  const p95RouteMs = computePercentile(
    routeOnlyEntries.map((e) => e.durationMs),
    95,
  )
  const errorEntryCount = entries.filter((e) => e.errorCount > 0).length

  const matrixSourceEntries = routeOnlyEntries.length > 0 ? routeOnlyEntries : entries
  const matrixRows = buildRouteHealthMatrix(matrixSourceEntries, matrixSortBy, matrixSortDir)

  const routeCounts = new Map<string, number>()
  for (const e of entries) {
    routeCounts.set(e.route, (routeCounts.get(e.route) ?? 0) + 1)
  }
  const routeOptions = [...routeCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))

  const needle = searchText.trim().toLowerCase()
  const filteredEntries = entries.filter((e) => matchesE2eEntry(e, filterMode, routeFilter, needle))
  const filteredRoutes = filteredEntries.filter((e) => e.kind === 'route')
  const filteredUnlinked = filteredEntries.filter((e) => e.kind === 'unlinked')

  const unlinkedByGroup = new Map<string, E2eTimelineEntry[]>()
  for (const item of filteredUnlinked) {
    const list = unlinkedByGroup.get(item.routeGroup)
    if (list) list.push(item)
    else unlinkedByGroup.set(item.routeGroup, [item])
  }

  const orderedVisibleEntries: E2eTimelineEntry[] = [
    ...filteredRoutes,
    ...[...unlinkedByGroup.values()].flat(),
  ]

  const activeEntry =
    filteredEntries.find((e) => e.id === selectedEntryId) ??
    entries.find((e) => e.id === selectedEntryId) ??
    orderedVisibleEntries[0] ??
    null

  useE2eDeepLink({
    initialNavId,
    initialTraceId,
    entries,
    onInitialTargetConsumed,
    setFilterMode,
    setRouteFilter,
    setSearchText,
    setActiveSqlFilter,
    setInspectorOpen,
    setSelectedEntryId,
    setInspectedNode,
    setRemoteLookupBusy,
    setExtraTraces,
    setExtraRouteTraces,
  })

  const handleTogglePause = () => {
    if (!isPaused) {
      setFrozenSnapshot(liveDataset)
      setIsPaused(true)
    } else {
      setIsPaused(false)
      setFrozenSnapshot(null)
    }
  }

  const handleClearSession = () => {
    createClearSessionState(rawLiveDataset.entries, isPaused, {
      setClearWatermark,
      setFrozenSnapshot,
      setSelectedEntryId,
      setInspectedNode,
      setZoomState,
      bumpTick: () => setLiveStreamTick((n) => n + 1),
    })
  }

  const handleRestoreSession = () => {
    setClearWatermark(null)
    if (isPaused) {
      setIsPaused(false)
      setFrozenSnapshot(null)
    }
    setLiveStreamTick((n) => n + 1)
  }

  const handleCompanionSplit = () => {
    emitAppEvent('biu:open-observability-tab', { tab: 'e2e-traces', split: 'right' })
  }

  const handleToggleMatrixSort = (col: RouteMatrixSortKey) => {
    if (matrixSortBy === col) {
      setMatrixSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'))
    } else {
      setMatrixSortBy(col)
      setMatrixSortDir(col === 'route' ? 'asc' : 'desc')
    }
  }

  const handleToggleRouteFilter = (route: string) => {
    setRouteFilter((prev) => (prev === route ? '' : route))
  }

  const handleSearchChange = (val: string) => {
    setSearchText(val)
    if (!val.trim() && activeSqlFilter) {
      setActiveSqlFilter('')
      onClearInitialSqlFilter?.()
    }
  }

  const handleClearSqlFilter = () => {
    setActiveSqlFilter('')
    setSearchText('')
    onClearInitialSqlFilter?.()
  }

  const handleClearAllFilters = () => {
    setSearchText('')
    setActiveSqlFilter('')
    setFilterMode('all')
    setRouteFilter('')
    onClearInitialSqlFilter?.()
  }

  const handleFilterBySql = (sqlFingerprint: string) => {
    const clean = sqlFingerprint.trim()
    if (!clean) return
    setSearchText(clean)
    setActiveSqlFilter(clean)
    setFilterMode('all')
    setRouteFilter('')
  }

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

  const { timelineMs, slowestFetchIdx } = computeActiveTimelineScale(activeEntry)
  const activeZoom =
    zoomState && activeEntry && zoomState.entryId === activeEntry.id ? zoomState : null

  const handleSelectEntry = (entryId: string) => {
    setSelectedEntryId(entryId)
    setInspectedNode({ kind: 'entry' })
  }

  const handleInspectNode = (node: InspectedNode) => {
    setInspectedNode(node)
    setInspectorOpen(true)
  }

  const handleWorkspaceKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      if (activeZoom) {
        e.preventDefault()
        setZoomState(null)
        return
      }
      if (inspectorOpen) {
        e.preventDefault()
        setInspectorOpen(false)
        return
      }
    }

    const targetTag = (e.target as HTMLElement | null)?.tagName
    if (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT') {
      return
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (orderedVisibleEntries.length === 0) return
      e.preventDefault()
      const curIdx = orderedVisibleEntries.findIndex((item) => item.id === activeEntry?.id)
      const nextIdx =
        e.key === 'ArrowDown'
          ? curIdx < 0
            ? 0
            : Math.min(orderedVisibleEntries.length - 1, curIdx + 1)
          : curIdx <= 0
            ? 0
            : curIdx - 1
      const nextItem = orderedVisibleEntries[nextIdx]
      if (nextItem && nextItem.id !== activeEntry?.id) {
        handleSelectEntry(nextItem.id)
      }
    }
  }

  const splitCssVars = {
    '--biu-e2e-left-w': `${leftPaneWidth}px`,
  } as React.CSSProperties

  return (
    <div
      className="biu-diag-section biu-e2e-pro-root"
      data-testid="diag-tab-e2e-traces"
      tabIndex={-1}
      onKeyDown={handleWorkspaceKeyDown}
    >
      <E2eRecordingStrip
        isPaused={isPaused}
        pausedNewCount={pausedNewCount}
        hasClearWatermark={Boolean(clearWatermark)}
        showCriticalPath={showCriticalPath}
        showRouteMatrix={showRouteMatrix}
        onTogglePause={handleTogglePause}
        onClearSession={handleClearSession}
        onRestoreSession={handleRestoreSession}
        onToggleCriticalPath={() => setShowCriticalPath((prev) => !prev)}
        onToggleRouteMatrix={() => setShowRouteMatrix((prev) => !prev)}
        onCompanionSplit={handleCompanionSplit}
      />

      <E2eKpiSummaryBar
        routeCount={routeOnlyEntries.length}
        linkedBackendTraceCount={linkedBackendTraceCount}
        totalBackendCount={totalBackendCount}
        p95RouteMs={p95RouteMs}
        errorEntryCount={errorEntryCount}
      />

      {showRouteMatrix && matrixRows.length > 0 ? (
        <E2eRouteHealthMatrix
          rows={matrixRows}
          activeRouteFilter={routeFilter}
          sortBy={matrixSortBy}
          sortDir={matrixSortDir}
          onToggleSort={handleToggleMatrixSort}
          onSelectRoute={handleToggleRouteFilter}
        />
      ) : null}

      {routeAggregations.length > 0 ? (
        <E2eRouteAggregationTable
          rows={routeAggregations}
          activeRouteFilter={routeFilter}
          onToggleRouteFilter={handleToggleRouteFilter}
        />
      ) : null}

      <E2eFilterToolbar
        searchText={searchText}
        activeSqlFilter={activeSqlFilter}
        filterMode={filterMode}
        routeFilter={routeFilter}
        totalEntriesCount={entries.length}
        routeOptions={routeOptions}
        onSearchChange={handleSearchChange}
        onClearSqlFilter={handleClearSqlFilter}
        onRouteFilterChange={setRouteFilter}
        onFilterModeChange={setFilterMode}
        onClearAllFilters={handleClearAllFilters}
      />

      {filteredEntries.length === 0 ? (
        <div className="biu-diag-empty" data-testid="diag-e2e-empty">
          <div>{entries.length === 0 ? t('e2e.emptyNone') : t('e2e.emptyFiltered')}</div>
          {clearWatermark ? (
            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                className="biu-diag-btn is-primary"
                onClick={handleRestoreSession}
              >
                <ArrowPathIcon aria-hidden />
                {t('e2ePro.restoreAll')}
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <div
          className={`biu-diag-e2e-split is-pro${inspectorOpen && activeEntry ? ' has-inspector' : ''}`}
          style={splitCssVars}
        >
          <E2eTraceListPane
            leftPaneWidth={leftPaneWidth}
            filteredRoutes={filteredRoutes}
            filteredUnlinked={filteredUnlinked}
            unlinkedByGroup={unlinkedByGroup}
            activeEntryId={activeEntry?.id}
            onSelectEntry={handleSelectEntry}
          />

          <div
            role="separator"
            aria-orientation="vertical"
            aria-valuenow={leftPaneWidth}
            aria-valuemin={MIN_LEFT_PANE_WIDTH}
            aria-valuemax={MAX_LEFT_PANE_WIDTH}
            data-testid="diag-e2e-splitter-left"
            className={`biu-e2e-splitter${isDraggingSplitter ? ' is-dragging' : ''}`}
            onPointerDown={handleSplitterPointerDown}
            onPointerMove={handleSplitterPointerMove}
            onPointerUp={handleSplitterPointerUp}
            onPointerCancel={handleSplitterPointerUp}
          />

          {activeEntry ? (
            <E2eWaterfallPanel
              activeEntry={activeEntry}
              timelineMs={timelineMs}
              slowestFetchIdx={slowestFetchIdx}
              inspectedNode={inspectedNode}
              inspectorOpen={inspectorOpen}
              showCriticalPath={showCriticalPath}
              activeZoom={activeZoom}
              onSetZoomState={setZoomState}
              onOpenInspector={() => setInspectorOpen(true)}
              onInspectNode={handleInspectNode}
            />
          ) : null}

          {activeEntry && inspectorOpen ? (
            <E2eInspectorDrawer
              entry={activeEntry}
              inspectedNode={inspectedNode}
              timelineMs={timelineMs}
              copiedKey={copiedKey}
              remoteLookupBusy={remoteLookupBusy}
              onCopy={handleCopy}
              onClose={() => setInspectorOpen(false)}
              onFilterBySql={handleFilterBySql}
              onFetchRemoteTrace={(traceId) => void handleFetchRemoteTrace(traceId)}
              onInspectSlowTrace={onInspectSlowTrace}
            />
          ) : null}
        </div>
      )}
    </div>
  )
}
