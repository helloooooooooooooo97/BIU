import { useId, useState } from 'react'
import { useT } from '@biu/public-i18n/react'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import { formatClock } from './types.ts'

ensureDiagnosticsLocales()

export interface ChartSeries {
  id: string
  label: string
  color: string
  values: number[]
  dashed?: boolean
  fill?: boolean
}

export interface TimeseriesChartProps {
  title: string
  subtitle?: string
  unit: string
  timestamps: number[]
  series: ChartSeries[]
  testId?: string
}

const VIEW_WIDTH = 360
const VIEW_HEIGHT = 112
const PAD_TOP = 10
const PAD_BOTTOM = 8

interface ComputedSeriesPath {
  id: string
  color: string
  dashed: boolean
  fill: boolean
  linePath: string
  areaPath: string
  lastX: number
  lastY: number
  hoverX: number | null
  hoverY: number | null
}

function formatAxisVal(value: number, unit: string): string {
  if (!Number.isFinite(value)) return `0${unit}`
  if (value >= 100) return `${Math.round(value)}${unit}`
  if (value >= 10) return `${value.toFixed(1)}${unit}`
  return `${value.toFixed(1)}${unit}`
}

function computeChartGeometry(
  series: ChartSeries[],
  pointCount: number,
  hoverIdx: number | null,
): { maxY: number; midY: number; paths: ComputedSeriesPath[] } {
  let rawMax = 0
  for (const s of series) {
    for (const v of s.values) {
      if (Number.isFinite(v) && v > rawMax) rawMax = v
    }
  }
  const maxY = rawMax > 0 ? rawMax * 1.15 : 1
  const midY = maxY / 2
  const innerHeight = VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM
  const denom = Math.max(1, pointCount - 1)

  const paths: ComputedSeriesPath[] = series.map((s) => {
    const coords: Array<{ x: number; y: number }> = []
    for (let i = 0; i < pointCount; i += 1) {
      const val = Number.isFinite(s.values[i]) ? (s.values[i] as number) : 0
      const x = (i / denom) * VIEW_WIDTH
      const ratio = Math.min(1, Math.max(0, val / maxY))
      const y = PAD_TOP + (1 - ratio) * innerHeight
      coords.push({ x, y })
    }
    const linePath = coords
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
      .join(' ')
    const baseY = (VIEW_HEIGHT - PAD_BOTTOM).toFixed(1)
    const areaPath =
      coords.length >= 2
        ? `${linePath} L${coords[coords.length - 1]!.x.toFixed(1)},${baseY} L${coords[0]!.x.toFixed(1)},${baseY} Z`
        : ''
    const last = coords[coords.length - 1] ?? { x: 0, y: VIEW_HEIGHT - PAD_BOTTOM }
    const hovered = hoverIdx != null && hoverIdx >= 0 && hoverIdx < coords.length ? coords[hoverIdx]! : null
    return {
      id: s.id,
      color: s.color,
      dashed: Boolean(s.dashed),
      fill: Boolean(s.fill),
      linePath,
      areaPath,
      lastX: last.x,
      lastY: last.y,
      hoverX: hovered ? hovered.x : null,
      hoverY: hovered ? hovered.y : null,
    }
  })

  return { maxY, midY, paths }
}

export function TimeseriesChart({ title, subtitle, unit, timestamps, series, testId }: TimeseriesChartProps) {
  const t = useT(DIAGNOSTICS_I18N_NS)
  const gradBaseId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const pointCount = timestamps.length
  const activeIdx =
    hoverIdx != null && hoverIdx >= 0 && hoverIdx < pointCount
      ? hoverIdx
      : pointCount > 0
        ? pointCount - 1
        : null
  const { maxY, midY, paths } = computeChartGeometry(series, pointCount, hoverIdx)

  const handleMouseMove = (event: React.MouseEvent<HTMLDivElement>) => {
    if (pointCount < 2) return
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
    setHoverIdx(Math.round(ratio * (pointCount - 1)))
  }

  const startLabel = pointCount > 0 ? formatClock(timestamps[0]) : '—'
  const midLabel = pointCount >= 3 ? formatClock(timestamps[Math.floor(pointCount / 2)]) : ''
  const endLabel = pointCount > 0 ? formatClock(timestamps[pointCount - 1]) : '—'
  const hoveredTime = hoverIdx != null && timestamps[hoverIdx] ? formatClock(timestamps[hoverIdx]) : null

  return (
    <div className="biu-diag-card biu-diag-chart-box" data-testid={testId}>
      <div className="biu-diag-chart-head">
        <div>
          <div className="biu-diag-card-label">{title}</div>
          {subtitle ? <div className="biu-diag-muted">{hoveredTime ? t('chart.sampleAt', { time: hoveredTime }) : subtitle}</div> : null}
        </div>
        <div className="biu-diag-chart-legend">
          {series.map((s) => {
            const val = activeIdx != null ? s.values[activeIdx] : null
            return (
              <span key={s.id} className="biu-diag-chart-legend-item">
                <span className="biu-diag-swatch" style={{ background: s.color }} />
                <span>{s.label}</span>
                <strong>{val != null && Number.isFinite(val) ? formatAxisVal(val, unit) : '—'}</strong>
              </span>
            )
          })}
        </div>
      </div>

      <div
        className="biu-diag-chart-stage"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverIdx(null)}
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
              {hoverIdx != null && paths[0]?.hoverX != null ? (
                <line
                  x1={paths[0].hoverX}
                  y1={PAD_TOP}
                  x2={paths[0].hoverX}
                  y2={VIEW_HEIGHT - PAD_BOTTOM}
                  stroke="var(--biu-color-text-subtle)"
                  strokeWidth="1"
                  strokeDasharray="2 2"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
            </svg>
            <div className="biu-diag-chart-yaxis" aria-hidden="true">
              <span>{formatAxisVal(maxY, unit)}</span>
              <span>{formatAxisVal(midY, unit)}</span>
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
