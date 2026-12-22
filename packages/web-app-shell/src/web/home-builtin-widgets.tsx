import { useEffect, useState } from 'react'
import { useI18n } from '@biu/public-i18n/react'
import {
  ArrowPathIcon,
  CalendarDaysIcon,
  ClockIcon,
  DocumentPlusIcon,
  FireIcon,
  PauseIcon,
  PencilSquareIcon,
  PlayIcon,
} from '@heroicons/react/16/solid'
import { callApiResult } from '@biu/web-client/typed-api'
import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { FSDB_CONTRACTS } from '@biu/types/api-contracts'
import type { HomeWidgetContext, HomeWidgetSpan } from './home-widgets.ts'

const QUICK_NOTE_STORAGE_KEY = 'biu:home-widget-quick-note:v1'
const POMODORO_DONE_STORAGE_KEY = 'biu:home-widget-pomodoro-done:v1'

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function parseTimestamp(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw)
    if (Number.isFinite(asNum) && asNum > 0) return asNum > 1e12 ? asNum : asNum * 1000
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function extractActivityTimestamps(items: unknown): number[] {
  if (!Array.isArray(items)) return []
  const out: number[] = []
  for (const row of items) {
    if (!row || typeof row !== 'object') continue
    const rec = row as Record<string, unknown>
    const updated = parseTimestamp(rec.updatedAt)
    const created = parseTimestamp(rec.createdAt)
    if (updated > 0) out.push(updated)
    if (created > 0 && Math.abs(created - updated) > 3_600_000) out.push(created)
  }
  return out
}

async function fetchCollectionActivityTimestamps(path: string, signal: AbortSignal): Promise<number[]> {
  try {
    const res = await callApiResult(FSDB_CONTRACTS.list, {
      query: {
        path,
        limit: 120,
        sort: 'updatedAt',
        dir: 'desc',
        columns: 'id,updatedAt,createdAt',
      },
      signal,
    })
    if (!res.ok) return []
    const data = res.data as { items?: unknown }
    return extractActivityTimestamps(data?.items)
  } catch {
    return []
  }
}

export interface HeatmapDayCell {
  key: string
  date: Date
  count: number
  level: 0 | 1 | 2 | 3 | 4
  isToday: boolean
}

export function buildHeatmapGrid(
  timestamps: readonly number[],
  weeks: number,
  now: Date = new Date(),
): {
  columns: HeatmapDayCell[][]
  totalCount: number
  activeDays: number
  streak: number
} {
  const counts = new Map<string, number>()
  for (const ts of timestamps) {
    if (!Number.isFinite(ts) || ts <= 0) continue
    const key = localDateKey(new Date(ts))
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const todayKey = localDateKey(today)
  const totalDays = Math.max(7, weeks * 7)
  // Align last column so today lands in the final week (Sunday=0 .. Saturday=6)
  const endOffset = 6 - today.getDay()
  const endDate = new Date(today)
  endDate.setDate(today.getDate() + endOffset)
  const startDate = new Date(endDate)
  startDate.setDate(endDate.getDate() - (totalDays - 1))

  let maxCount = 0
  let totalCount = 0
  let activeDays = 0
  const rawDays: Array<{ key: string; date: Date; count: number; isToday: boolean; future: boolean }> = []

  for (let i = 0; i < totalDays; i += 1) {
    const d = new Date(startDate)
    d.setDate(startDate.getDate() + i)
    const future = d.getTime() > today.getTime()
    const key = localDateKey(d)
    const count = future ? 0 : (counts.get(key) ?? 0)
    if (!future && count > 0) {
      totalCount += count
      activeDays += 1
      if (count > maxCount) maxCount = count
    }
    rawDays.push({ key, date: d, count, isToday: key === todayKey, future })
  }

  const toLevel = (count: number): 0 | 1 | 2 | 3 | 4 => {
    if (count <= 0) return 0
    if (maxCount <= 1) return 3
    const ratio = count / maxCount
    if (ratio <= 0.25) return 1
    if (ratio <= 0.5) return 2
    if (ratio <= 0.78) return 3
    return 4
  }

  const columns: HeatmapDayCell[][] = []
  for (let w = 0; w < weeks; w += 1) {
    const col: HeatmapDayCell[] = []
    for (let r = 0; r < 7; r += 1) {
      const item = rawDays[w * 7 + r]
      if (!item) continue
      col.push({
        key: item.key,
        date: item.date,
        count: item.count,
        level: item.future ? 0 : toLevel(item.count),
        isToday: item.isToday,
      })
    }
    columns.push(col)
  }

  // Compute consecutive active-day streak ending today (or yesterday if today has 0 yet)
  let streak = 0
  const cursor = new Date(today)
  if ((counts.get(localDateKey(cursor)) ?? 0) === 0) {
    cursor.setDate(cursor.getDate() - 1)
  }
  while ((counts.get(localDateKey(cursor)) ?? 0) > 0) {
    streak += 1
    cursor.setDate(cursor.getDate() - 1)
  }

  return { columns, totalCount, activeDays, streak }
}

/** 1. Live Analog + Digital Clock Widget */
export function HomeClockWidget({ span }: { span: HomeWidgetSpan }) {
  const { t, locale } = useI18n('shell')
  const [now, setNow] = useState(() => new Date())

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(new Date())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [])

  const hours = now.getHours()
  const minutes = now.getMinutes()
  const seconds = now.getSeconds()
  const hourAngle = ((hours % 12) + minutes / 60) * 30
  const minuteAngle = (minutes + seconds / 60) * 6
  const secondAngle = seconds * 6

  const dateLocale = locale === 'en-US' ? 'en-US' : 'zh-CN'
  const dateText = new Intl.DateTimeFormat(dateLocale, {
    month: 'short',
    day: 'numeric',
    weekday: 'short',
  }).format(now)
  const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local'

  return (
    <div
      className={`workbench-home-widget workbench-home-clock-card is-span-${span}`}
      data-testid="workbench-home-clock-widget"
    >
      <div className="workbench-home-widget-head">
        <span className="workbench-home-section-label">
          <ClockIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.widgets.clockTitle')}</span>
        </span>
        <span className="workbench-home-clock-tz">{tzName}</span>
      </div>
      <div className="workbench-home-clock-body">
        <svg
          className="workbench-home-clock-dial"
          viewBox="0 0 80 80"
          aria-hidden
        >
          <circle className="workbench-home-clock-face" cx="40" cy="40" r="36" />
          {[0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330].map((deg) => (
            <line
              key={deg}
              className={deg % 90 === 0 ? 'workbench-home-clock-tick is-major' : 'workbench-home-clock-tick'}
              x1="40"
              y1="9"
              x2="40"
              y2={deg % 90 === 0 ? '14' : '12'}
              transform={`rotate(${deg} 40 40)`}
            />
          ))}
          <line
            className="workbench-home-clock-hand is-hour"
            x1="40"
            y1="40"
            x2="40"
            y2="21"
            transform={`rotate(${hourAngle} 40 40)`}
          />
          <line
            className="workbench-home-clock-hand is-minute"
            x1="40"
            y1="40"
            x2="40"
            y2="14"
            transform={`rotate(${minuteAngle} 40 40)`}
          />
          <line
            className="workbench-home-clock-hand is-second"
            x1="40"
            y1="46"
            x2="40"
            y2="12"
            transform={`rotate(${secondAngle} 40 40)`}
          />
          <circle className="workbench-home-clock-pin" cx="40" cy="40" r="2.5" />
        </svg>
        <div className="workbench-home-clock-readout">
          <div className="workbench-home-clock-time" data-testid="workbench-home-clock-time">
            <span>{pad2(hours)}</span>
            <span className="workbench-home-clock-sep">:</span>
            <span>{pad2(minutes)}</span>
            <span className="workbench-home-clock-sec">{pad2(seconds)}</span>
          </div>
          <div className="workbench-home-clock-date">{dateText}</div>
        </div>
      </div>
    </div>
  )
}

/** 2. Personal Activity Heatmap Widget */
export function HomeActivityHeatmapWidget({
  ctx,
  span,
}: {
  ctx: HomeWidgetContext
  span: HomeWidgetSpan
}) {
  const { t } = useI18n('shell')
  const [remoteTimestamps, setRemoteTimestamps] = useState<number[]>([])
  const [hoveredCell, setHoveredCell] = useState<HeatmapDayCell | null>(null)

  useEffect(() => {
    const ac = new AbortController()
    void Promise.all([
      fetchCollectionActivityTimestamps('/pages', ac.signal),
      fetchCollectionActivityTimestamps('/agents', ac.signal),
    ]).then(([pagesTs, agentsTs]) => {
      if (ac.signal.aborted) return
      setRemoteTimestamps([...pagesTs, ...agentsTs])
    })
    return () => ac.abort()
  }, [])

  const mergedTimestamps: number[] = [...remoteTimestamps]
  for (const item of ctx.recentPages) {
    if (item.updatedAt > 0) mergedTimestamps.push(item.updatedAt)
  }
  for (const item of ctx.recentViews) {
    if (item.updatedAt > 0) mergedTimestamps.push(item.updatedAt)
  }
  for (const item of ctx.recentNotices) {
    if (item.updatedAt > 0) mergedTimestamps.push(item.updatedAt)
  }
  for (const item of ctx.sessions) {
    if (item.updatedAt && item.updatedAt > 0) mergedTimestamps.push(item.updatedAt)
  }

  const weeks = span === 2 ? 26 : 14
  const { columns, totalCount, activeDays, streak } = buildHeatmapGrid(mergedTimestamps, weeks)

  return (
    <div
      className="workbench-home-widget workbench-home-heatmap-card"
      data-testid="workbench-home-heatmap-widget"
    >
      <div className="workbench-home-widget-head">
        <span className="workbench-home-section-label">
          <CalendarDaysIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.widgets.heatmapTitle')}</span>
        </span>
        <div className="workbench-home-heatmap-stats">
          <span className="workbench-home-heatmap-stat" data-testid="workbench-home-heatmap-streak">
            <FireIcon className="size-3 shrink-0" />
            <span>{t('workbench.home.widgets.heatmapStreak', { days: streak })}</span>
          </span>
          <span className="workbench-home-heatmap-stat">
            {t('workbench.home.widgets.heatmapActiveDays', { days: activeDays })}
          </span>
        </div>
      </div>
      <div className="workbench-home-heatmap-body">
        <div
          className="workbench-home-heatmap-grid"
          role="grid"
          aria-label={t('workbench.home.widgets.heatmapTitle')}
          onMouseLeave={() => setHoveredCell(null)}
        >
          {columns.map((col, colIdx) => (
            <div key={col[0]?.key ?? colIdx} className="workbench-home-heatmap-col">
              {col.map((cell) => (
                <span
                  key={cell.key}
                  className={`workbench-home-heatmap-cell is-lv-${cell.level}${cell.isToday ? ' is-today' : ''}`}
                  title={t('workbench.home.widgets.heatmapCellTip', {
                    date: cell.key,
                    count: cell.count,
                  })}
                  onMouseEnter={() => setHoveredCell(cell)}
                />
              ))}
            </div>
          ))}
        </div>
        <div className="workbench-home-heatmap-foot">
          <span className="workbench-home-heatmap-summary">
            {hoveredCell
              ? t('workbench.home.widgets.heatmapCellTip', {
                  date: hoveredCell.key,
                  count: hoveredCell.count,
                })
              : t('workbench.home.widgets.heatmapTotal', { count: totalCount, weeks })}
          </span>
          <span className="workbench-home-heatmap-legend" aria-hidden>
            <span>{t('workbench.home.widgets.heatmapLess')}</span>
            <span className="workbench-home-heatmap-cell is-lv-0" />
            <span className="workbench-home-heatmap-cell is-lv-1" />
            <span className="workbench-home-heatmap-cell is-lv-2" />
            <span className="workbench-home-heatmap-cell is-lv-3" />
            <span className="workbench-home-heatmap-cell is-lv-4" />
            <span>{t('workbench.home.widgets.heatmapMore')}</span>
          </span>
        </div>
      </div>
    </div>
  )
}

type PomodoroPreset = 'focus' | 'short' | 'long'

const POMODORO_SECONDS: Record<PomodoroPreset, number> = {
  focus: 25 * 60,
  short: 5 * 60,
  long: 15 * 60,
}

function readTodayPomodoroCount(): number {
  const today = localDateKey(new Date())
  try {
    const raw = readStorageString(POMODORO_DONE_STORAGE_KEY, { area: 'local', scope: 'workspace' })
    if (!raw) return 0
    const parsed = JSON.parse(raw) as { date?: string; count?: number }
    return parsed.date === today && typeof parsed.count === 'number' ? parsed.count : 0
  } catch {
    return 0
  }
}

function writeTodayPomodoroCount(count: number): void {
  const today = localDateKey(new Date())
  try {
    writeStorageString(POMODORO_DONE_STORAGE_KEY, JSON.stringify({ date: today, count }), {
      area: 'local',
      scope: 'workspace',
    })
  } catch {
    /* ignore */
  }
}

/** 3. Focus Pomodoro Timer Widget */
export function HomePomodoroWidget() {
  const { t } = useI18n('shell')
  const [preset, setPreset] = useState<PomodoroPreset>('focus')
  const [remaining, setRemaining] = useState(POMODORO_SECONDS.focus)
  const [running, setRunning] = useState(false)
  const [doneToday, setDoneToday] = useState(() => readTodayPomodoroCount())

  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => {
      setRemaining((prev) => {
        if (prev <= 1) {
          setRunning(false)
          if (preset === 'focus') {
            setDoneToday((count) => {
              const next = count + 1
              writeTodayPomodoroCount(next)
              return next
            })
          }
          return 0
        }
        return prev - 1
      })
    }, 1000)
    return () => window.clearInterval(timer)
  }, [preset, running])

  const total = POMODORO_SECONDS[preset]
  const progress = total > 0 ? Math.min(1, Math.max(0, (total - remaining) / total)) : 0
  const progressPct = Math.round(progress * 100)

  const selectPreset = (next: PomodoroPreset) => {
    setPreset(next)
    setRunning(false)
    setRemaining(POMODORO_SECONDS[next])
  }

  return (
    <div
      className={`workbench-home-widget workbench-home-pomo-card${running ? ' is-running' : ''}`}
      data-testid="workbench-home-pomodoro-widget"
    >
      <div className="workbench-home-widget-head">
        <span className="workbench-home-section-label">
          <FireIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.widgets.pomodoroTitle')}</span>
        </span>
        <div className="workbench-home-pomo-seg" role="tablist" aria-label={t('workbench.home.widgets.pomodoroTitle')}>
          {(['focus', 'short', 'long'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={preset === id}
              className={`workbench-home-pomo-seg-btn${preset === id ? ' is-active' : ''}`}
              onClick={() => selectPreset(id)}
            >
              {t(`workbench.home.widgets.pomo_${id}`)}
            </button>
          ))}
        </div>
      </div>
      <div className="workbench-home-pomo-body">
        <div className="workbench-home-pomo-display">
          <span className="workbench-home-pomo-time" data-testid="workbench-home-pomodoro-time">
            {pad2(Math.floor(remaining / 60))}:{pad2(remaining % 60)}
          </span>
          <div
            className="workbench-home-pomo-progress"
            role="progressbar"
            aria-label={t('workbench.home.widgets.pomodoroTitle')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progressPct}
          >
            <div
              className="workbench-home-pomo-progress-fill"
              style={{ width: `${progress * 100}%` }}
            />
          </div>
        </div>
        <span className="workbench-home-pomo-divider" aria-hidden />
        <div className="workbench-home-pomo-controls">
          <div className="workbench-home-pomo-btns">
            <button
              type="button"
              className={`workbench-home-pomo-primary${running ? ' is-running' : ''}`}
              data-testid="workbench-home-pomodoro-toggle"
              onClick={() => {
                if (remaining === 0) setRemaining(total)
                setRunning((prev) => !prev)
              }}
            >
              {running ? <PauseIcon className="size-3.5 shrink-0" /> : <PlayIcon className="size-3.5 shrink-0" />}
              <span>{running ? t('workbench.home.widgets.pomoPause') : t('workbench.home.widgets.pomoStart')}</span>
            </button>
            <button
              type="button"
              className="workbench-home-pomo-reset"
              title={t('workbench.home.widgets.reset')}
              aria-label={t('workbench.home.widgets.reset')}
              onClick={() => {
                setRunning(false)
                setRemaining(total)
              }}
            >
              <ArrowPathIcon className="size-3.5 shrink-0" />
            </button>
          </div>
          <span
            className={`workbench-home-pomo-meta${doneToday > 0 || running ? ' has-activity' : ''}`}
            data-testid="workbench-home-pomodoro-meta"
          >
            <span className="workbench-home-pomo-meta-dot" aria-hidden />
            <span>{t('workbench.home.widgets.pomoDoneToday', { count: doneToday })}</span>
          </span>
        </div>
      </div>
    </div>
  )
}

function readQuickNote(): string {
  try {
    return readStorageString(QUICK_NOTE_STORAGE_KEY, { area: 'local', scope: 'workspace' }) ?? ''
  } catch {
    return ''
  }
}

/** 4. Quick Scratchpad Note Widget */
export function HomeQuickNoteWidget({ ctx }: { ctx: HomeWidgetContext }) {
  const { t } = useI18n('shell')
  const [note, setNote] = useState(() => readQuickNote())

  const updateNote = (next: string) => {
    setNote(next)
    try {
      writeStorageString(QUICK_NOTE_STORAGE_KEY, next, { area: 'local', scope: 'workspace' })
    } catch {
      /* ignore */
    }
  }

  const trimmedFirstLine = note
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)

  return (
    <div className="workbench-home-widget workbench-home-note-card" data-testid="workbench-home-quick-note-widget">
      <div className="workbench-home-widget-head">
        <span className="workbench-home-section-label">
          <PencilSquareIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.widgets.quickNoteTitle')}</span>
        </span>
        <button
          type="button"
          className="workbench-home-subtle-btn"
          disabled={!trimmedFirstLine || ctx.creatingPage}
          data-testid="workbench-home-quick-note-promote"
          onClick={() => {
            if (!trimmedFirstLine) return
            void ctx.createPage(trimmedFirstLine.slice(0, 60))
          }}
        >
          <DocumentPlusIcon className="size-3.5 shrink-0" />
          <span>{t('workbench.home.widgets.quickNoteToPage')}</span>
        </button>
      </div>
      <div className="workbench-home-note-body">
        <textarea
          className="workbench-home-note-input"
          value={note}
          placeholder={t('workbench.home.widgets.quickNotePlaceholder')}
          aria-label={t('workbench.home.widgets.quickNoteTitle')}
          data-testid="workbench-home-quick-note-input"
          rows={4}
          onChange={(event) => updateNote(event.target.value)}
        />
      </div>
    </div>
  )
}
