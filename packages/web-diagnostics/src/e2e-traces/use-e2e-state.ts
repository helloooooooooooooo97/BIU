import { useEffect, useRef, useState } from 'react'
import { fetchTraceById } from '../api.ts'
import {
  clearLiveBrowserRouteTraces,
  readLiveBrowserRouteTraces,
  safeSetPointerCapture,
  subscribeLiveBrowserRouteTraces,
} from '../span-utils.ts'
import type { ClientRouteTraceSample, DiagnosticsTraceItem } from '../types.ts'
import { clampNumber } from './helpers.ts'
import {
  DEFAULT_LEFT_PANE_WIDTH,
  MAX_LEFT_PANE_WIDTH,
  MIN_LEFT_PANE_WIDTH,
  type ClearSessionWatermark,
  type E2eDatasetSnapshot,
  type E2eFilterMode,
  type E2eTimelineEntry,
  type InspectedNode,
  type WaterfallZoomState,
} from './types.ts'

export function useLiveRouteStreamSubscription(
  isPaused: boolean,
  onTick: () => void,
): void {
  const onTickRef = useRef(onTick)
  useEffect(() => {
    onTickRef.current = onTick
  })

  useEffect(() => {
    if (isPaused) {
      let lastKnownTopNavId = readLiveBrowserRouteTraces()[0]?.navId ?? ''
      let lastKnownCount = readLiveBrowserRouteTraces().length
      return subscribeLiveBrowserRouteTraces(() => {
        const cur = readLiveBrowserRouteTraces()
        const topId = cur[0]?.navId ?? ''
        if (cur.length !== lastKnownCount || topId !== lastKnownTopNavId) {
          lastKnownCount = cur.length
          lastKnownTopNavId = topId
          onTickRef.current()
        }
      })
    }
    return subscribeLiveBrowserRouteTraces(() => {
      onTickRef.current()
    })
  }, [isPaused])
}

export function useLeftPaneSplitter() {
  const [leftPaneWidth, setLeftPaneWidth] = useState(DEFAULT_LEFT_PANE_WIDTH)
  const [isDraggingSplitter, setIsDraggingSplitter] = useState(false)
  const splitterDragRef = useRef<{ startX: number; startWidth: number } | null>(null)

  useEffect(() => {
    if (!isDraggingSplitter) return
    const onMove = (ev: PointerEvent) => {
      const drag = splitterDragRef.current
      if (!drag) return
      const next = Math.round(
        clampNumber(drag.startWidth + (ev.clientX - drag.startX), MIN_LEFT_PANE_WIDTH, MAX_LEFT_PANE_WIDTH),
      )
      setLeftPaneWidth(next)
    }
    const onUp = () => {
      splitterDragRef.current = null
      setIsDraggingSplitter(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [isDraggingSplitter])

  const handleSplitterPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    safeSetPointerCapture(e.currentTarget, e.pointerId)
    splitterDragRef.current = { startX: e.clientX, startWidth: leftPaneWidth }
    setIsDraggingSplitter(true)
  }

  const handleSplitterPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = splitterDragRef.current
    if (!drag) return
    const next = Math.round(
      clampNumber(drag.startWidth + (e.clientX - drag.startX), MIN_LEFT_PANE_WIDTH, MAX_LEFT_PANE_WIDTH),
    )
    setLeftPaneWidth(next)
  }

  const handleSplitterPointerUp = () => {
    if (!splitterDragRef.current) return
    splitterDragRef.current = null
    setIsDraggingSplitter(false)
  }

  return {
    leftPaneWidth,
    isDraggingSplitter,
    handleSplitterPointerDown,
    handleSplitterPointerMove,
    handleSplitterPointerUp,
  }
}

export function useE2eDeepLink({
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
}: {
  initialNavId?: string
  initialTraceId?: string
  entries: readonly E2eTimelineEntry[]
  onInitialTargetConsumed?: () => void
  setFilterMode: (mode: E2eFilterMode) => void
  setRouteFilter: (route: string) => void
  setSearchText: (text: string) => void
  setActiveSqlFilter: (sql: string) => void
  setInspectorOpen: (open: boolean) => void
  setSelectedEntryId: (id: string) => void
  setInspectedNode: (node: InspectedNode) => void
  setRemoteLookupBusy: (busy: boolean) => void
  setExtraTraces: React.Dispatch<React.SetStateAction<DiagnosticsTraceItem[]>>
  setExtraRouteTraces: React.Dispatch<React.SetStateAction<ClientRouteTraceSample[]>>
}): void {
  const entriesRef = useRef(entries)
  const onConsumedRef = useRef(onInitialTargetConsumed)
  useEffect(() => {
    entriesRef.current = entries
    onConsumedRef.current = onInitialTargetConsumed
  })

  useEffect(() => {
    const targetNav = initialNavId?.trim() ?? ''
    const targetTrace = initialTraceId?.trim() ?? ''
    if (!targetNav && !targetTrace) return

    let cancelled = false
    setFilterMode('all')
    setRouteFilter('')
    setSearchText('')
    setActiveSqlFilter('')
    setInspectorOpen(true)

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
  }, [
    initialNavId,
    initialTraceId,
    setActiveSqlFilter,
    setExtraRouteTraces,
    setExtraTraces,
    setFilterMode,
    setInspectedNode,
    setInspectorOpen,
    setRemoteLookupBusy,
    setRouteFilter,
    setSearchText,
    setSelectedEntryId,
  ])
}

export function createClearSessionState(
  rawLiveEntries: readonly E2eTimelineEntry[],
  isPaused: boolean,
  callbacks: {
    setClearWatermark: (w: ClearSessionWatermark | null) => void
    setFrozenSnapshot: (s: E2eDatasetSnapshot | null) => void
    setSelectedEntryId: (id: string) => void
    setInspectedNode: (n: InspectedNode) => void
    setZoomState: (z: WaterfallZoomState | null) => void
    bumpTick: () => void
  },
): void {
  const nowTs = Date.now()
  const maxTs = rawLiveEntries.reduce((m, item) => Math.max(m, item.startedAt), 0)
  const clearedIds = new Set(rawLiveEntries.map((item) => item.id))
  clearLiveBrowserRouteTraces()
  callbacks.setClearWatermark({
    clearedAfterTs: nowTs,
    maxEntryTsAtClear: maxTs,
    clearedIds,
  })
  if (isPaused) {
    callbacks.setFrozenSnapshot({ entries: [], linkedBackendTraceCount: 0, totalBackendCount: 0 })
  }
  callbacks.setSelectedEntryId('')
  callbacks.setInspectedNode({ kind: 'entry' })
  callbacks.setZoomState(null)
  callbacks.bumpTick()
}
