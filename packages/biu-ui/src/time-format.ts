import {
  formatDateTimeIntl,
  formatRelativeUnitIntl,
  getLocale,
  isNamespaceLoaded,
  t,
  type Locale,
} from '@biu/public-i18n'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const THIRTY_DAYS_MS = 30 * DAY_MS

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function compactTimeText(
  key: 'justNow' | 'minutes' | 'hours' | 'days',
  locale: Locale,
  count?: number,
): string {
  ensureBiuUiLocales()
  if (isNamespaceLoaded(BIU_UI_I18N_NS, locale)) {
    return t(
      `time.compact.${key}`,
      count === undefined ? undefined : { count },
      { ns: BIU_UI_I18N_NS, locale },
    )
  }
  const isEn = locale === 'en-US'
  if (key === 'justNow') return isEn ? 'now' : '刚刚'
  if (key === 'minutes') return isEn ? `${count}m` : `${count}分钟`
  if (key === 'hours') return isEn ? `${count}h` : `${count}小时`
  return isEn ? `${count}d` : `${count}天`
}

function capitalizeInitial(label: string): string {
  if (!label) return label
  const first = label.charAt(0)
  return first >= 'a' && first <= 'z' ? first.toUpperCase() + label.slice(1) : label
}

/**
 * Compact relative timestamp for sidebar rows and notices:
 * - Today -> `HH:MM` (24-hour)
 * - Yesterday -> localized `Yesterday` / `昨天` via `Intl.RelativeTimeFormat`
 * - Same year -> localized month/day (`01/07` in `zh-CN`, `01/07` in `en-US`)
 * - Earlier years -> localized year/month/day (`2025/12/31` in `zh-CN`, `12/31/2025` in `en-US`)
 */
export function formatRelativeTime(
  ts?: number,
  now = Date.now(),
  locale: Locale = getLocale(),
): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const cur = new Date(now)
  if (
    d.getFullYear() === cur.getFullYear() &&
    d.getMonth() === cur.getMonth() &&
    d.getDate() === cur.getDate()
  ) {
    return formatDateTimeIntl(d, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, locale)
  }
  const yest = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() - 1)
  if (
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate()
  ) {
    return capitalizeInitial(formatRelativeUnitIntl(-1, 'day', { locale, numeric: 'auto' }))
  }
  if (d.getFullYear() === cur.getFullYear()) {
    return formatDateTimeIntl(d, { month: '2-digit', day: '2-digit' }, locale)
  }
  return formatDateTimeIntl(d, { year: 'numeric', month: '2-digit', day: '2-digit' }, locale)
}

/**
 * Short localized timestamp for channel messages and forum posts:
 * - Same day -> `HH:MM` (24-hour)
 * - Other days -> `<short date> HH:MM` formatted with active locale
 */
export function formatShortDateTime(
  ts?: number,
  now = Date.now(),
  locale: Locale = getLocale(),
): string {
  if (!ts) return ''
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const cur = new Date(now)
  const sameDay =
    date.getFullYear() === cur.getFullYear() &&
    date.getMonth() === cur.getMonth() &&
    date.getDate() === cur.getDate()
  const time = formatDateTimeIntl(
    date,
    { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
    locale,
  )
  if (sameDay) return time
  const day = formatDateTimeIntl(date, { month: 'numeric', day: 'numeric' }, locale)
  return `${day} ${time}`
}

/**
 * Compact elapsed relative timestamp for dense 240px sidebar rows:
 * - < 1 min -> `刚刚` / `now`
 * - 1–59 min -> `5分钟` / `5m`
 * - 1–23 hr -> `2小时` / `2h`
 * - 1–29 days -> `3天` / `3d`
 * - >= 30 days -> `MM-DD` (same year) or `YYYY-MM-DD` (cross-year)
 */
export function formatCompactRelativeTime(
  ts?: number,
  now = Date.now(),
  locale: Locale = getLocale(),
): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const cur = new Date(now)
  const diffMs = now - ts
  if (diffMs < MINUTE_MS) return compactTimeText('justNow', locale)
  if (diffMs < HOUR_MS) return compactTimeText('minutes', locale, Math.floor(diffMs / MINUTE_MS))
  if (diffMs < DAY_MS) return compactTimeText('hours', locale, Math.floor(diffMs / HOUR_MS))
  if (diffMs < THIRTY_DAYS_MS) return compactTimeText('days', locale, Math.floor(diffMs / DAY_MS))
  const mmdd = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  return d.getFullYear() === cur.getFullYear() ? mmdd : `${d.getFullYear()}-${mmdd}`
}

/**
 * Full localized date and time (24-hour) for hover tooltips on compact timestamps.
 */
export function formatFullDateTime(
  ts?: number,
  locale: Locale = getLocale(),
): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  return formatDateTimeIntl(
    d,
    {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    },
    locale,
  )
}
