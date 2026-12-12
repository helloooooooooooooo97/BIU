import { useId, useState } from 'react'
import { useT } from '@biu/public-i18n/react'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import { ensureProVizStyle } from './pro-viz-styles.ts'
import { formatClock } from './types.ts'

ensureDiagnosticsLocales()

export interface ChartSeries {
  id: string
  label: string
  color: string
  values: number[]
  unit?: string
  dashed?: boolean
  fill?: boolean
}

export type ChartAnomalyKind = 'stall' | 'error' | 'warn'

export interface ChartAnomalyMarker {
  ts: number
  kind: ChartAnomalyKind
  label: string
}

export interface TimeseriesChartProps {
  title: string
  subtitle?: string
  unit: string
  timestamps: number[]
  series: ChartSeries[]
  testId?: string
  syncedHoverIdx?: number | null
  onHoverIdxChange?: (idx: number | null) => void
  markers?: ChartAnomalyMarker[]
  onMarkerClick?: (marker: ChartAnomalyMarker) => void
  thresholdY?: number
}

const VIEW_WIDTH = 360
const VIEW_HEIGHT = 112
const PAD_TOP = 12
const PAD_BOTTOM = 8

interface ComputedSeriesPath {
  id: string
  label: string
  color: string
  unit: string
  dashed: boolean
  fill: boolean
  linePath: string
  areaPath: string
  peakVal: number
  lastX: number
  lastY: number
  hoverX: number | null
  hoverY: number | null
  hoverVal: number | null
  hoverDelta: number | null
}

interface BucketAnomalyPin {
  bucketIdx: number
  x: number
  leftPct: number
  dominantKind: ChartAnomalyKind
  primary: ChartAnomalyMarker
  items: ChartAnomalyMarker[]
}

function formatAxisVal(value: number, unit: string): string {
  if (!Number.isFinite(value)) return `0${unit}`
  if (Math.abs(value) >= 100) return `${Math.round(value)}${unit}`
  return `${value.toFixed(1)}${unit}`
}

function formatSignedDelta(delta: number, unit: string): string {
  if (!Number.isFinite(delta) || Math.abs(delta) < 0.05) return `±0${unit}`
  const sign = delta > 0 ? '+' : '-'
  const abs = Math.abs(delta)
  if (abs >= 100) return `${sign}${Math.round(abs)}${unit}`
  return `${sign}${abs.toFixed(1)}${unit}`
}

function anomalyPriority(kind: ChartAnomalyKind): number {
  if (kind === 'stall') return 3
  if (kind === 'error') return 2
  return 1
}

function computeBucketPins(timestamps: number[], markers: ChartAnomalyMarker[] | undefined): BucketAnomalyPin[] {
  const pointCount = timestamps.length
  if (pointCount < 2 || !markers || markers.length === 0) return []
  const byBucket = new Map<number, ChartAnomalyMarker[]>()
  for (const marker of markers) {
    if (!Number.isFinite(marker.ts)) continue
    let bestIdx = 0
    let bestDist = Math.abs((timestamps[0] ?? 0) - marker.ts)
    for (let i = 1; i < pointCount; i += 1) {
      const dist = Math.abs((timestamps[i] ?? 0) - marker.ts)
      if (dist < bestDist) {
        bestDist = dist
        bestIdx = i
      }
    }
    const bucket = byBucket.get(bestIdx)
    if (bucket) {
      bucket.push(marker)
    } else {
      byBucket.set(bestIdx, [marker])
    }
  }

  const denom = Math.max(1, pointCount - 1)
  const pins: BucketAnomalyPin[] = []
  const sortedIndices = [...byBucket.keys()].sort((a, b) => a - b)
  for (const bucketIdx of sortedIndices) {
    const items = byBucket.get(bucketIdx) ?? []
    if (items.length === 0) continue
    let primary = items[0]!
    for (const item of items) {
      if (anomalyPriority(item.kind) > anomalyPriority(primary.kind)) {
        primary = item
      }
    }
    const ratio = bucketIdx / denom
    pins.push({
      bucketIdx,
      x: ratio * VIEW_WIDTH,
      leftPct: ratio * 100,
      dominantKind: primary.kind,
      primary,
      items,
    })
  }
  return pins
}

function computeChartGeometry(
  series: ChartSeries[],
  defaultUnit: string,
  pointCount: number,
  hoverIdx: number | null,
  thresholdY: number | undefined,
): { maxY: number; midY: number; thresholdCoordY: number | null; paths: ComputedSeriesPath[] } {
  let rawMax = 0
  for (const s of series) {
    for (const v of s.values) {
      if (Number.isFinite(v) && v > rawMax) rawMax = v
    }
  }
  const validThreshold =
    thresholdY != null && Number.isFinite(thresholdY) && thresholdY > 0 ? thresholdY : null
  const effectiveMax = validThreshold != null ? Math.max(rawMax, validThreshold) : rawMax
  const maxY = effectiveMax > 0 ? effectiveMax * 1.15 : 1
  const midY = maxY / 2
  const innerHeight = VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM
  const denom = Math.max(1, pointCount - 1)
  const thresholdCoordY =
    validThreshold != null
      ? PAD_TOP + (1 - Math.min(1, Math.max(0, validThreshold / maxY))) * innerHeight
      : null

  const paths: ComputedSeriesPath[] = series.map((s) => {
    const coords: Array<{ x: number; y: number; val: number }> = []
    let peakVal = 0
    for (let i = 0; i < pointCount; i += 1) {
      const val = Number.isFinite(s.values[i]) ? (s.values[i] as number) : 0
      if (val > peakVal) peakVal = val
      const x = (i / denom) * VIEW_WIDTH
      const ratio = Math.min(1, Math.max(0, val / maxY))
      const y = PAD_TOP + (1 - ratio) * innerHeight
      coords.push({ x, y, val })
    }
    const linePath = coords
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
      .join(' ')
    const baseY = (VIEW_HEIGHT - PAD_BOTTOM).toFixed(1)
    const areaPath =
      coords.length >= 2
        ? `${linePath} L${coords[coords.length - 1]!.x.toFixed(1)},${baseY} L${coords[0]!.x.toFixed(1)},${baseY} Z`
        : ''
    const last = coords[coords.length - 1] ?? { x: 0, y: VIEW_HEIGHT - PAD_BOTTOM, val: 0 }
    const hovered = hoverIdx != null && hoverIdx >= 0 && hoverIdx < coords.length ? coords[hoverIdx]! : null
    const prev = hoverIdx != null && hoverIdx > 0 && hoverIdx - 1 < coords.length ? coords[hoverIdx - 1]! : null
    return {
      id: s.id,
      label: s.label,
      color: s.color,
      unit: s.unit ?? defaultUnit,
      dashed: Boolean(s.dashed),
      fill: Boolean(s.fill),
      linePath,
      areaPath,
      peakVal,
      lastX: last.x,
      lastY: last.y,
      hoverX: hovered ? hovered.x : null,
      hoverY: hovered ? hovered.y : null,
      hoverVal: hovered ? hovered.val : null,
      hoverDelta: hovered && prev ? hovered.val - prev.val : null,
    }
  })

  return { maxY, midY, thresholdCoordY, paths }
}

export function TimeseriesChart({
  title,
  subtitle,
  unit,
  timestamps,
  series,
  testId,
  syncedHoverIdx,
  onHoverIdxChange,
  markers,
  onMarkerClick,
  thresholdY,
}: TimeseriesChartProps) {
  ensureProVizStyle()
  const t = useT(DIAGNOSTICS_I18N_NS)
  const gradBaseId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const [localHoverIdx, setLocalHoverIdx] = useState<number | null>(null)
  const pointCount = timestamps.length
  const rawHoverIdx = syncedHoverIdx !== undefined ? syncedHoverIdx : localHoverIdx
  const effectiveHoverIdx =
    rawHoverIdx != null && rawHoverIdx >= 0 && rawHoverIdx < pointCount ? rawHoverIdx : null
  const activeIdx = effectiveHoverIdx != null ? effectiveHoverIdx : pointCount > 0 ? pointCount - 1 : null

  const { maxY, midY, thresholdCoordY, paths } = computeChartGeometry(
    series,
    unit,
    pointCount,
    effectiveHoverIdx,
    thresholdY,
  )
  const pins = computeBucketPins(timestamps, markers)
  const hoveredPin =
    effectiveHoverIdx != null ? pins.find((p) => p.bucketIdx === effectiveHoverIdx) ?? null : null

  const updateHover = (nextIdx: number | null) => {
    setLocalHoverIdx(nextIdx)
    onHoverIdxChange?.(nextIdx)
  }

  const handleMouseMove = (event: React.MouseEvent<HTMLDivElement>) => {
    if (pointCount < 2) return
    const rect = event.currentTarget.getBoundingClientRect()
    const width = rect.width > 0 ? rect.width : VIEW_WIDTH
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / width))
    const nextIdx = Math.round(ratio * (pointCount - 1))
    updateHover(nextIdx)
  }

  const startLabel = pointCount > 0 ? formatClock(timestamps[0]) : '—'
  const midLabel = pointCount >= 3 ? formatClock(timestamps[Math.floor(pointCount / 2)]) : ''
  const endLabel = pointCount > 0 ? formatClock(timestamps[pointCount - 1]) : '—'
  const hoveredTime =
    effectiveHoverIdx != null && timestamps[effectiveHoverIdx]
      ? formatClock(timestamps[effectiveHoverIdx])
      : null
  const tooltipSideClass =
    effectiveHoverIdx != null && pointCount > 1 && effectiveHoverIdx / (pointCount - 1) > 0.52
      ? 'is-left'
      : 'is-right'

  return (
    <div
      className={`biu-diag-card biu-diag-chart-box${effectiveHoverIdx != null ? ' is-synced-hover' : ''}`}
      data-testid={testId}
      data-hover-idx={effectiveHoverIdx != null ? String(effectiveHoverIdx) : undefined}
    >
      <div className="biu-diag-chart-head">
        <div>
          <div className="biu-diag-card-label">{title}</div>
          {subtitle ? (
            <div className="biu-diag-muted">
              {hoveredTime ? t('chart.sampleAt', { time: hoveredTime }) : subtitle}
            </div>
          ) : null}
        </div>
        <div className="biu-diag-chart-legend">
          {series.map((s) => {
            const val = activeIdx != null ? s.values[activeIdx] : null
            const sUnit = s.unit ?? unit
            return (
              <span key={s.id} className="biu-diag-chart-legend-item">
                <span className="biu-diag-swatch" style={{ background: s.color }} />
                <span>{s.label}</span>
                <strong>{val != null && Number.isFinite(val) ? formatAxisVal(val, sUnit) : '—'}</strong>
              </span>
            )
          })}
        </div>
      </div>

      <div
        className="biu-diag-chart-stage"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => updateHover(null)}
      >
        {pointCount < 2 ? (
          <div className="biu-diag-chart-empty">{t('chart.collecting')}</div>
        ) : (
          <>
            <svg
              className="biu-diag-chart-svg"
              viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
              preserveAspectRatio="none"
              role="img"
              aria-label={title}
            >
              <defs>
                {paths.map((p) =>
                  p.fill ? (
                    <linearGradient key={p.id} id={`${gradBaseId}-${p.id}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={p.color} stopOpacity="0.24" />
                      <stop offset="100%" stopColor={p.color} stopOpacity="0.02" />
                    </linearGradient>
                  ) : null,
                )}
              </defs>
              <line
                x1="0"
                y1={PAD_TOP}
                x2={VIEW_WIDTH}
                y2={PAD_TOP}
                stroke="var(--biu-color-border)"
                strokeWidth="1"
                strokeDasharray="3 3"
                vectorEffect="non-scaling-stroke"
              />
              <line
                x1="0"
                y1={PAD_TOP + (VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM) / 2}
                x2={VIEW_WIDTH}
                y2={PAD_TOP + (VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM) / 2}
                stroke="var(--biu-color-border)"
                strokeWidth="1"
                strokeDasharray="3 3"
                vectorEffect="non-scaling-stroke"
              />
              {thresholdCoordY != null ? (
                <line
                  data-testid="diag-chart-threshold"
                  x1="0"
                  y1={thresholdCoordY}
                  x2={VIEW_WIDTH}
                  y2={thresholdCoordY}
                  stroke="var(--biu-color-warning)"
                  strokeOpacity="0.72"
                  strokeWidth="1.15"
                  strokeDasharray="5 3"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
              {pins.map((pin) => {
                const pinStroke =
                  pin.dominantKind === 'warn' ? 'var(--biu-color-warning)' : 'var(--biu-color-danger)'
                return (
                  <g key={`pin-svg-${pin.bucketIdx}`} data-pin-bucket={pin.bucketIdx}>
                    <line
                      x1={pin.x}
                      y1={PAD_TOP - 2}
                      x2={pin.x}
                      y2={VIEW_HEIGHT - PAD_BOTTOM}
                      stroke={pinStroke}
                      strokeOpacity="0.34"
                      strokeWidth="1"
                      strokeDasharray="2 2"
                      vectorEffect="non-scaling-stroke"
                    />
                    <polygon
                      points={`${(pin.x - 3.6).toFixed(1)},1.5 ${(pin.x + 3.6).toFixed(1)},1.5 ${pin.x.toFixed(1)},8.5`}
                      fill={pinStroke}
                    />
                    <circle
                      cx={pin.x}
                      cy={VIEW_HEIGHT - 3}
                      r="2"
                      fill={pinStroke}
                    />
                  </g>
                )
              })}
              {paths.map((p) =>
                p.fill && p.areaPath ? (
                  <path key={`${p.id}-area`} d={p.areaPath} fill={`url(#${gradBaseId}-${p.id})`} />
                ) : null,
              )}
              {paths.map((p) => (
                <path
                  key={`${p.id}-line`}
                  d={p.linePath}
                  fill="none"
                  stroke={p.color}
                  strokeWidth="1.75"
                  strokeDasharray={p.dashed ? '4 3' : undefined}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {effectiveHoverIdx != null && paths[0]?.hoverX != null ? (
                <line
                  data-testid="diag-chart-crosshair"
                  x1={paths[0].hoverX}
                  y1={PAD_TOP - 2}
                  x2={paths[0].hoverX}
                  y2={VIEW_HEIGHT - PAD_BOTTOM}
                  stroke="var(--biu-color-emphasis)"
                  strokeWidth="1.25"
                  strokeDasharray="2 2"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
              {effectiveHoverIdx != null
                ? paths.map((p) =>
                    p.hoverX != null && p.hoverY != null ? (
                      <g key={`${p.id}-dot`}>
                        <circle cx={p.hoverX} cy={p.hoverY} r="5.5" fill={p.color} fillOpacity="0.22" />
                        <circle
                          data-testid={`diag-chart-dot-${p.id}`}
                          cx={p.hoverX}
                          cy={p.hoverY}
                          r="3"
                          fill={p.color}
                          stroke="var(--biu-color-bg)"
                          strokeWidth="1.5"
                          vectorEffect="non-scaling-stroke"
                        />
                      </g>
                    ) : null,
                  )
                : null}
            </svg>

            {pins.length > 0 ? (
              <div className="biu-viz-pin-overlay">
                {pins.map((pin) => {
                  const summary = pin.items.map((m) => m.label).join(' · ')
                  return (
                    <button
                      key={`pin-btn-${pin.bucketIdx}`}
                      type="button"
                      className={`biu-viz-pin-btn is-${pin.dominantKind}`}
                      data-testid="diag-chart-pin"
                      data-pin-kind={pin.dominantKind}
                      data-bucket-idx={pin.bucketIdx}
                      style={{ left: `${pin.leftPct}%` }}
                      title={summary}
                      aria-label={summary}
                      onMouseEnter={() => updateHover(pin.bucketIdx)}
                      onClick={(event) => {
                        event.stopPropagation()
                        updateHover(pin.bucketIdx)
                        onMarkerClick?.(pin.primary)
                      }}
                    />
                  )
                })}
              </div>
            ) : null}

            {effectiveHoverIdx != null && hoveredTime ? (
              <div
                className={`biu-viz-chart-tooltip ${tooltipSideClass}`}
                data-testid="diag-chart-tooltip"
              >
                <div className="biu-viz-tooltip-head">
                  <span>{hoveredTime}</span>
                  <span className="biu-viz-tooltip-idx">
                    #{effectiveHoverIdx + 1}/{pointCount}
                  </span>
                </div>
                {paths.map((p) => {
                  const deltaClass =
                    p.hoverDelta != null && Math.abs(p.hoverDelta) >= 0.05
                      ? p.hoverDelta > 0
                        ? ' is-up'
                        : ' is-down'
                      : ''
                  return (
                    <div key={`${p.id}-tip`} className="biu-viz-tooltip-row">
                      <span className="biu-viz-tooltip-series">
                        <span className="biu-diag-swatch" style={{ background: p.color }} />
                        <span>{p.label}</span>
                      </span>
                      <span className="biu-viz-tooltip-vals">
                        <strong>
                          {p.hoverVal != null ? formatAxisVal(p.hoverVal, p.unit) : '—'}
                        </strong>
                        {p.hoverDelta != null ? (
                          <span className={`biu-viz-tooltip-delta${deltaClass}`}>
                            {formatSignedDelta(p.hoverDelta, p.unit)}
                          </span>
                        ) : null}
                        <span className="biu-viz-tooltip-delta">
                          {t('chart.peakLabel', { val: formatAxisVal(p.peakVal, p.unit) })}
                        </span>
                      </span>
                    </div>
                  )
                })}
                {hoveredPin ? (
                  <div className="biu-viz-tooltip-pins" data-testid="diag-chart-tooltip-anomalies">
                    {hoveredPin.items.map((item, idx) => {
                      const badge =
                        item.kind === 'stall'
                          ? t('chart.anomalyStall')
                          : item.kind === 'error'
                            ? t('chart.anomalyError')
                            : t('chart.anomalyWarn')
                      return (
                        <div key={`${item.ts}-${idx}`} className={`biu-viz-tooltip-pin is-${item.kind}`}>
                          <span>[{badge}]</span>
                          <span>{item.label}</span>
                        </div>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="biu-diag-chart-yaxis" aria-hidden="true">
              <span>{formatAxisVal(maxY, unit)}</span>
              {thresholdY != null && Number.isFinite(thresholdY) && thresholdY > 0 ? (
                <span>{t('chart.thresholdLabel', { val: formatAxisVal(thresholdY, unit) })}</span>
              ) : (
                <span>{formatAxisVal(midY, unit)}</span>
              )}
              <span>0</span>
            </div>
          </>
        )}
      </div>

      <div className="biu-diag-chart-xaxis">
        <span>{startLabel}</span>
        {midLabel ? <span>{midLabel}</span> : null}
        <span>{endLabel}</span>
      </div>
    </div>
  )
}
