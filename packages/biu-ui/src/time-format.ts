import {
  formatDateTimeIntl,
  formatRelativeUnitIntl,
  getLocale,
  type Locale,
} from '@biu/public-i18n'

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
