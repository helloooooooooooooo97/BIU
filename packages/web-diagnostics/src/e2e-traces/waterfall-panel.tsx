import { useEffect, useRef, useState } from 'react'
import { ChevronDownIcon, ChevronRightIcon } from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import { DIAGNOSTICS_I18N_NS } from '../locales/index.ts'
import {
  clampZoomWindow,
  computeCriticalPath,
  computeZoomedBarStyle,
  resolveHorizontalTrackBounds,
  resolveTraceSpans,
  safeSetPointerCapture,
  spanKindClass,
} from '../span-utils.ts'
import { formatMs } from '../types.ts'
import { clampNumber, computeGroupBarLayout, formatSharePct } from './helpers.ts'
import type {
  E2eTimelineEntry,
  InspectedNode,
  JoinedFetchRow,
  WaterfallHoverBarInfo,
  WaterfallZoomState,
} from './types.ts'

export function E2eWaterfallPanel({
  activeEntry,
  timelineMs,
  slowestFetchIdx,
  inspectedNode,
  inspectorOpen,
  showCriticalPath,
  activeZoom,
  onSetZoomState,
  onOpenInspector,
  onInspectNode,
}: {
  activeEntry: E2eTimelineEntry
  timelineMs: number
  slowestFetchIdx: number
  inspectedNode: InspectedNode
  inspectorOpen: boolean
  showCriticalPath: boolean
  activeZoom: WaterfallZoomState | null
  onSetZoomState: (next: WaterfallZoomState | null) => void
  onOpenInspector: () => void
  onInspectNode: (node: InspectedNode) => void
}) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const [expandedFetchMap, setExpandedFetchMap] = useState<Record<string, boolean>>({})
  const [brushDraft, setBrushDraft] = useState<{
    startPct: number
    endPct: number
    startMs: number
    endMs: number
  } | null>(null)
  const [crosshairState, setCrosshairState] = useState<{ pct: number; ms: number } | null>(null)
  const [hoveredBar, setHoveredBar] = useState<WaterfallHoverBarInfo | null>(null)

  const rulerElRef = useRef<HTMLDivElement | null>(null)
  const ganttElRef = useRef<HTMLDivElement | null>(null)
  const brushDragRef = useRef<{
    entryId: string
    timelineMs: number
    winStart: number
    winEnd: number
    startClientX: number
    anchorMs: number
    trackLeft: number
    trackWidth: number
  } | null>(null)

  useEffect(() => {
    setCrosshairState(null)
    setHoveredBar(null)
  }, [activeEntry.id])

  const viewStartMs = activeZoom ? activeZoom.startMs : 0
  const viewEndMs = activeZoom ? activeZoom.endMs : timelineMs
  const viewSpanMs = Math.max(0.1, viewEndMs - viewStartMs)

  const criticalPath = computeCriticalPath(
    activeEntry.fetchRows.map((row) => ({
      key: row.key,
      startOffsetMs: row.fetch.startOffsetMs,
      durationMs: Math.max(row.fetch.durationMs, row.trace?.totalMs ?? 0),
      spans: row.spans,
    })),
  )

  const isFetchExpanded = (row: JoinedFetchRow, idx: number, totalFetches: number): boolean => {
    const explicit = expandedFetchMap[row.key]
    if (typeof explicit === 'boolean') return explicit
    if (row.spans.length === 0) return false
    if (totalFetches <= 5) return true
    const hasErr = Boolean(
      row.fetch.error || (row.fetch.status ?? 200) >= 400 || row.spans.some((s) => s.status === 'error'),
    )
    return hasErr || idx === slowestFetchIdx
  }

  const toggleFetchExpanded = (row: JoinedFetchRow, currentOpen: boolean) => {
    setExpandedFetchMap((prev) => ({ ...prev, [row.key]: !currentOpen }))
  }

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return
    safeSetPointerCapture(e.currentTarget, e.pointerId)
    const bounds = resolveHorizontalTrackBounds(e.currentTarget, '.biu-diag-gantt-ticks', 400)
    const ratio = clampNumber((e.clientX - bounds.left) / bounds.width, 0, 1)
    const anchorMs = viewStartMs + ratio * viewSpanMs
    brushDragRef.current = {
      entryId: activeEntry.id,
      timelineMs,
      winStart: viewStartMs,
      winEnd: viewEndMs,
      startClientX: e.clientX,
      anchorMs,
      trackLeft: bounds.left,
      trackWidth: bounds.width,
    }
    setBrushDraft({
      startPct: ratio * 100,
      endPct: ratio * 100,
      startMs: anchorMs,
      endMs: anchorMs,
    })
  }

  const handleRulerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = brushDragRef.current
    if (!drag) return
    const ratio = clampNumber((e.clientX - drag.trackLeft) / drag.trackWidth, 0, 1)
    const curMs = drag.winStart + ratio * Math.max(0.1, drag.winEnd - drag.winStart)
    const anchorPct =
      ((drag.anchorMs - drag.winStart) / Math.max(0.1, drag.winEnd - drag.winStart)) * 100
    const curPct = ratio * 100
    setBrushDraft({
      startPct: Math.min(anchorPct, curPct),
      endPct: Math.max(anchorPct, curPct),
      startMs: Math.min(drag.anchorMs, curMs),
      endMs: Math.max(drag.anchorMs, curMs),
    })
  }

  const finishRulerBrush = (clientX: number, cancelled = false) => {
    const drag = brushDragRef.current
    if (!drag) return
    brushDragRef.current = null
    setBrushDraft(null)
    if (cancelled || Math.abs(clientX - drag.startClientX) < 5) return

    const ratio = clampNumber((clientX - drag.trackLeft) / drag.trackWidth, 0, 1)
    const endMs = drag.winStart + ratio * Math.max(0.1, drag.winEnd - drag.winStart)
    const clamped = clampZoomWindow(drag.anchorMs, endMs, drag.timelineMs, 5)
    onSetZoomState({
      entryId: drag.entryId,
      startMs: clamped.startMs,
      endMs: clamped.endMs,
    })
  }

  const handleGanttMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const container = ganttElRef.current ?? e.currentTarget
    const bounds = resolveHorizontalTrackBounds(container, '.biu-diag-gantt-ticks', 400)
    const relX = e.clientX - bounds.left
    if (relX < 0 || relX > bounds.width) {
      setCrosshairState(null)
      return
    }
    const pct = clampNumber((relX / bounds.width) * 100, 0, 100)
    const ms = viewStartMs + (pct / 100) * viewSpanMs
    setCrosshairState({ pct, ms })
  }

  const handleGanttMouseLeave = () => {
    setCrosshairState(null)
    setHoveredBar(null)
  }

  return (
    <div className="biu-diag-e2e-pane biu-e2e-center-pane" data-testid="diag-e2e-waterfall">
      <div className="biu-diag-section-head">
        <div>
          <h4 className="biu-diag-section-title">{t('e2e.waterfallTitle')}</h4>
          <span className="biu-diag-muted">{t('e2ePro.rulerZoomHint')}</span>
        </div>
        <div className="biu-diag-trace-meta">
          {activeZoom ? (
            <>
              <span className="biu-diag-tag is-accent" data-testid="diag-e2e-zoom-pill">
                {t('e2ePro.zoomRange', {
                  start: formatMs(activeZoom.startMs),
                  end: formatMs(activeZoom.endMs),
                })}
              </span>
              <button
                type="button"
                className="biu-diag-btn"
                data-testid="diag-e2e-zoom-reset"
                onClick={() => onSetZoomState(null)}
              >
                {t('e2ePro.resetZoom')}
              </button>
            </>
          ) : null}
          {activeEntry.navId ? <span className="biu-diag-chip">nav:{activeEntry.navId}</span> : null}
          <span className="biu-diag-tag is-accent">{formatMs(timelineMs)}</span>
          {!inspectorOpen ? (
            <button
              type="button"
              className="biu-diag-btn"
              data-testid="diag-e2e-inspector-open"
              onClick={onOpenInspector}
            >
              {t('e2ePro.showInspector')}
            </button>
          ) : null}
        </div>
      </div>

      {hoveredBar ? (
        <div className="biu-e2e-hover-tooltip" data-testid="diag-e2e-hover-tooltip">
          <div className="biu-diag-trace-meta">
            <span className="biu-diag-tag is-accent">{hoveredBar.badge}</span>
            {hoveredBar.isCritical ? (
              <span className="biu-diag-tag is-warn">{t('e2ePro.criticalBadge')}</span>
            ) : null}
            <span className="biu-diag-code">{hoveredBar.title}</span>
          </div>
          <div className="biu-diag-controls">
            <span className="biu-diag-muted">+{formatMs(hoveredBar.startMs)}</span>
            <strong>{formatMs(hoveredBar.durationMs)}</strong>
            <span className="biu-diag-chip">{hoveredBar.sharePct.toFixed(1)}%</span>
          </div>
        </div>
      ) : null}

      <div
        ref={ganttElRef}
        className="biu-diag-gantt biu-e2e-gantt-scroll"
        onMouseMove={handleGanttMouseMove}
        onMouseLeave={handleGanttMouseLeave}
      >
        {/* Full-Height Vertical Hover Crosshair Overlay */}
        {crosshairState ? (
          <div className="biu-e2e-crosshair-overlay" aria-hidden>
            <div />
            <div className="biu-e2e-crosshair-track">
              <div
                className="biu-e2e-crosshair-line"
                data-testid="diag-e2e-crosshair"
                style={{ left: `${crosshairState.pct.toFixed(2)}%` }}
              />
              <span
                className="biu-e2e-crosshair-pill"
                data-testid="diag-e2e-crosshair-pill"
                style={{ left: `${clampNumber(crosshairState.pct, 6, 94).toFixed(2)}%` }}
              >
                +{formatMs(crosshairState.ms)}
              </span>
            </div>
          </div>
        ) : null}

        {/* Unified sticky millisecond ruler with Brush Zoom */}
        <div
          ref={rulerElRef}
          className="biu-diag-gantt-ruler is-interactive"
          data-testid="diag-e2e-ruler"
          title={t('e2ePro.rulerZoomHint')}
          onPointerDown={handleRulerPointerDown}
          onPointerMove={handleRulerPointerMove}
          onPointerUp={(e) => finishRulerBrush(e.clientX, false)}
          onPointerCancel={(e) => finishRulerBrush(e.clientX, true)}
          onDoubleClick={() => onSetZoomState(null)}
        >
          <span>{activeEntry.route}</span>
          <div className="biu-diag-gantt-ticks biu-e2e-ruler-track">
            <span>{formatMs(viewStartMs)}</span>
            <span>{formatMs(viewStartMs + viewSpanMs * 0.25)}</span>
            <span>{formatMs(viewStartMs + viewSpanMs * 0.5)}</span>
            <span>{formatMs(viewStartMs + viewSpanMs * 0.75)}</span>
            <span>{formatMs(viewEndMs)}</span>
            {brushDraft ? (
              <div
                className="biu-e2e-brush-overlay"
                data-testid="diag-e2e-brush-overlay"
                style={{
                  left: `${brushDraft.startPct.toFixed(2)}%`,
                  width: `${Math.max(0.5, brushDraft.endPct - brushDraft.startPct).toFixed(2)}%`,
                }}
              />
            ) : null}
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
              onClick={() => onInspectNode({ kind: 'entry' })}
              onMouseEnter={() =>
                setHoveredBar({
                  title: activeEntry.rawPath || activeEntry.route,
                  badge: t(`e2e.trigger.${activeEntry.trigger}`),
                  startMs: 0,
                  durationMs: activeEntry.durationMs,
                  sharePct: formatSharePct(activeEntry.durationMs, timelineMs),
                  isCritical: showCriticalPath,
                })
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onInspectNode({ kind: 'entry' })
                }
              }}
            >
              <div className="biu-diag-gantt-label">
                <span className="biu-diag-tag is-accent">
                  {t(`e2e.trigger.${activeEntry.trigger}`)}
                </span>
                <span className="biu-diag-gantt-name">{activeEntry.route}</span>
              </div>
              <div className="biu-diag-gantt-track">
                <div
                  className={`biu-diag-gantt-bar is-route${
                    activeEntry.errorCount > 0 ? ' is-error' : ''
                  }${showCriticalPath ? ' is-critical' : ''}`}
                  style={computeZoomedBarStyle(0, activeEntry.durationMs, viewStartMs, viewEndMs)}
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
            const dur = row.effectiveDurationMs
            const rowLayout = computeGroupBarLayout(row.fetch.startOffsetMs, dur, timelineMs)
            const isFetchCritical = showCriticalPath && criticalPath.criticalFetchKeys.has(row.key)
            const isFetchDimmed = showCriticalPath && !isFetchCritical

            return (
              <div key={row.key} className="biu-diag-section" style={{ gap: 2 }}>
                <div
                  role="button"
                  tabIndex={0}
                  data-testid={`diag-e2e-fetch-row-${idx}`}
                  data-trace-id={row.fetch.traceId || row.trace?.traceId || undefined}
                  data-critical={isFetchCritical ? 'true' : undefined}
                  className={`biu-diag-gantt-row${isFetchSelected ? ' is-selected' : ''}${
                    isFetchDimmed ? ' is-dimmed' : ''
                  }`}
                  onClick={() => onInspectNode({ kind: 'fetch', fetchKey: row.key })}
                  onMouseEnter={() =>
                    setHoveredBar({
                      title: `${row.fetch.method} ${row.fetch.path}`,
                      badge: status !== undefined ? `HTTP ${status}` : row.fetch.method,
                      startMs: row.fetch.startOffsetMs,
                      durationMs: dur,
                      sharePct: formatSharePct(dur, timelineMs),
                      isCritical: isFetchCritical,
                    })
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      onInspectNode({ kind: 'fetch', fetchKey: row.key })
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
                      className={`biu-diag-gantt-bar is-fetch${isErr ? ' is-error' : ''}${
                        isFetchCritical ? ' is-critical' : ''
                      }`}
                      style={
                        !activeZoom && rowLayout.overflowed
                          ? rowLayout.parentStyle
                          : computeZoomedBarStyle(
                              row.fetch.startOffsetMs,
                              dur,
                              viewStartMs,
                              viewEndMs,
                            )
                      }
                    />
                    <span className="biu-diag-gantt-dur">
                      {rowLayout.overflowed
                        ? `+${formatMs(row.fetch.startOffsetMs)} · ${formatMs(dur)}`
                        : formatMs(dur)}
                    </span>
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
                      const isSpanCritical =
                        showCriticalPath && criticalPath.criticalSpanIds.has(span.spanId)
                      const isSpanDimmed = showCriticalPath && !isSpanCritical

                      return (
                        <div
                          key={span.spanId}
                          role="button"
                          tabIndex={0}
                          data-testid={`diag-e2e-span-${span.spanId}`}
                          data-span-kind={span.kind}
                          data-critical={isSpanCritical ? 'true' : undefined}
                          className={`biu-diag-gantt-row is-span${isSpanSelected ? ' is-selected' : ''}${
                            isSpanDimmed ? ' is-dimmed' : ''
                          }`}
                          onClick={() =>
                            onInspectNode({
                              kind: 'span',
                              fetchKey: row.key,
                              spanId: span.spanId,
                              traceId: row.trace?.traceId,
                            })
                          }
                          onMouseEnter={() =>
                            setHoveredBar({
                              title: span.name,
                              badge: t(`e2e.spanKind.${span.kind}`),
                              startMs: absStart,
                              durationMs: span.durationMs,
                              sharePct: formatSharePct(span.durationMs, timelineMs),
                              isCritical: isSpanCritical,
                            })
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              onInspectNode({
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
                              }${isSpanCritical ? ' is-critical' : ''}`}
                              style={
                                !activeZoom && rowLayout.overflowed
                                  ? rowLayout.childStyle(span.startOffsetMs, span.durationMs)
                                  : computeZoomedBarStyle(
                                      absStart,
                                      span.durationMs,
                                      viewStartMs,
                                      viewEndMs,
                                    )
                              }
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
              let agDur = Math.max(0, ag.totalMs)
              for (const sp of agSpans) {
                agDur = Math.max(agDur, Math.max(0, sp.startOffsetMs) + Math.max(0, sp.durationMs))
              }
              const agLayout = computeGroupBarLayout(agOffset, agDur, timelineMs)
              const isAgSelected = inspectedNode.kind === 'agent' && inspectedNode.traceId === ag.traceId
              return (
                <div key={ag.traceId} className="biu-diag-section" style={{ gap: 2 }}>
                  <div
                    role="button"
                    tabIndex={0}
                    data-testid={`diag-e2e-agent-${ag.traceId}`}
                    className={`biu-diag-gantt-row${isAgSelected ? ' is-selected' : ''}${
                      showCriticalPath ? ' is-dimmed' : ''
                    }`}
                    onClick={() => onInspectNode({ kind: 'agent', traceId: ag.traceId })}
                    onMouseEnter={() =>
                      setHoveredBar({
                        title: ag.pattern,
                        badge: 'AGENT',
                        startMs: agOffset,
                        durationMs: ag.totalMs,
                        sharePct: formatSharePct(ag.totalMs, timelineMs),
                      })
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onInspectNode({ kind: 'agent', traceId: ag.traceId })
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
                        style={
                          !activeZoom && agLayout.overflowed
                            ? agLayout.parentStyle
                            : computeZoomedBarStyle(agOffset, agDur, viewStartMs, viewEndMs)
                        }
                      />
                      <span className="biu-diag-gantt-dur">
                        {agLayout.overflowed ? `+${formatMs(agOffset)} · ${formatMs(agDur)}` : formatMs(agDur)}
                      </span>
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
                        className={`biu-diag-gantt-row is-span${isSelected ? ' is-selected' : ''}${
                          showCriticalPath ? ' is-dimmed' : ''
                        }`}
                        onClick={() =>
                          onInspectNode({
                            kind: 'span',
                            fetchKey: `agent:${ag.traceId}`,
                            spanId: sp.spanId,
                            traceId: ag.traceId,
                            isAgentSpan: true,
                          })
                        }
                        onMouseEnter={() =>
                          setHoveredBar({
                            title: sp.name,
                            badge: t(`e2e.spanKind.${sp.kind}`),
                            startMs: agOffset + sp.startOffsetMs,
                            durationMs: sp.durationMs,
                            sharePct: formatSharePct(sp.durationMs, timelineMs),
                          })
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            onInspectNode({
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
                            style={
                              !activeZoom && agLayout.overflowed
                                ? agLayout.childStyle(sp.startOffsetMs, sp.durationMs)
                                : computeZoomedBarStyle(
                                    agOffset + sp.startOffsetMs,
                                    sp.durationMs,
                                    viewStartMs,
                                    viewEndMs,
                                  )
                            }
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
                onClick={() => onInspectNode({ kind: 'server-log', index: idx })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onInspectNode({ kind: 'server-log', index: idx })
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
                onClick={() => onInspectNode({ kind: 'client-error', index: idx })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onInspectNode({ kind: 'client-error', index: idx })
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
    </div>
  )
}
