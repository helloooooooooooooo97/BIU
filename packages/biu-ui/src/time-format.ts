function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/**
 * Compact relative timestamp for sidebar rows and notices:
 * - Today -> `HH:MM`
 * - Yesterday -> `昨天`
 * - Same year -> `MM/DD`
 * - Earlier years -> `YYYY/MM/DD`
 */
export function formatRelativeTime(ts?: number, now = Date.now()): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  const cur = new Date(now)
  if (
    d.getFullYear() === cur.getFullYear() &&
    d.getMonth() === cur.getMonth() &&
    d.getDate() === cur.getDate()
  ) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  }
  const yest = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() - 1)
  if (
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate()
  ) {
    return '昨天'
  }
  if (d.getFullYear() === cur.getFullYear()) return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`
}

/**
 * Short localized timestamp for channel messages and forum posts:
 * - Same day -> `HH:MM` (`zh-CN`, 24-hour)
 * - Other days -> `M/D HH:MM` (`zh-CN`)
 */
export function formatShortDateTime(ts?: number, now = Date.now()): string {
  if (!ts) return ''
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const cur = new Date(now)
  const sameDay =
    date.getFullYear() === cur.getFullYear() &&
    date.getMonth() === cur.getMonth() &&
    date.getDate() === cur.getDate()
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  if (sameDay) return time
  const day = date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
  return `${day} ${time}`
}
