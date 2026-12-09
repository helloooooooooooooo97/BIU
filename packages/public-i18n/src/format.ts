import {
  DEFAULT_LOCALE,
  type FlatMessages,
  type Locale,
  type MessageDictionary,
  type RelativeTimeFormatOptions,
  type TranslateParams,
} from './types.ts'

export function flattenMessages(
  dict: MessageDictionary,
  prefix = '',
  out: FlatMessages = {},
): FlatMessages {
  for (const [k, v] of Object.entries(dict)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (typeof v === 'string') out[key] = v
    else if (v && typeof v === 'object') flattenMessages(v, key, out)
  }
  return out
}

const pluralCache = new Map<string, Intl.PluralRules>()

function selectPlural(n: number, locale: Locale): string {
  try {
    let pr = pluralCache.get(locale)
    if (!pr) {
      pr = new Intl.PluralRules(locale)
      pluralCache.set(locale, pr)
    }
    return pr.select(n)
  } catch {
    return n === 1 ? 'one' : 'other'
  }
}

function matchBrace(s: string, start: number): number {
  let depth = 0
  for (let i = start; i < s.length; i += 1) {
    if (s[i] === '{') depth += 1
    else if (s[i] === '}' && --depth === 0) return i
  }
  return -1
}

function parseBranches(body: string): Map<string, string> {
  const map = new Map<string, string>()
  let i = 0
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i])) i += 1
    const kStart = i
    while (i < body.length && body[i] !== '{' && !/\s/.test(body[i])) i += 1
    const key = body.slice(kStart, i)
    while (i < body.length && /\s/.test(body[i])) i += 1
    if (body[i] !== '{') break
    const end = matchBrace(body, i)
    if (end === -1) break
    if (key) map.set(key, body.slice(i + 1, end))
    i = end + 1
  }
  return map
}

export function interpolate(
  template: string,
  params?: TranslateParams,
  locale: Locale = DEFAULT_LOCALE,
): string {
  if (!params || !template.includes('{')) return template
  let out = ''
  let i = 0
  while (i < template.length) {
    const open = template.indexOf('{', i)
    if (open === -1) return out + template.slice(i)
    out += template.slice(i, open)
    const close = matchBrace(template, open)
    if (close === -1) return out + template.slice(open)
    const raw = template.slice(open, close + 1)
    const expr = template.slice(open + 1, close)
    const c1 = expr.indexOf(',')
    if (c1 === -1) {
      const val = params[expr.trim()]
      out += val !== undefined && val !== null ? String(val) : raw
    } else {
      const rest = expr.slice(c1 + 1)
      const c2 = rest.indexOf(',')
      const kind = c2 === -1 ? '' : rest.slice(0, c2).trim()
      const val = params[expr.slice(0, c1).trim()]
      if (kind === 'plural') {
        const num = typeof val === 'number' ? val : Number(val)
        const branches = Number.isFinite(num) ? parseBranches(rest.slice(c2 + 1)) : null
        const chosen = branches?.get(`=${num}`) ?? branches?.get(selectPlural(num, locale)) ?? branches?.get('other')
        out +=
          chosen !== undefined
            ? interpolate(chosen.replace(/#/g, formatNumberWithLocale(num, undefined, locale)), params, locale)
            : raw
      } else if (kind === 'select') {
        const branches = parseBranches(rest.slice(c2 + 1))
        const chosen = branches.get(val == null ? '' : String(val)) ?? branches.get('other')
        out += chosen !== undefined ? interpolate(chosen, params, locale) : raw
      } else {
        out += raw
      }
    }
    i = close + 1
  }
  return out
}

function toDate(value: Date | number | string | null | undefined): Date | null {
  if (value == null || value === '' || (typeof value === 'number' && !Number.isFinite(value))) return null
  const d = value instanceof Date ? value : new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

export function formatDateTimeWithLocale(
  value: Date | number | string | null | undefined,
  options?: Intl.DateTimeFormatOptions,
  locale: Locale = DEFAULT_LOCALE,
): string {
  const date = toDate(value)
  if (!date) return ''
  try {
    return new Intl.DateTimeFormat(locale, options).format(date)
  } catch {
    return date.toISOString()
  }
}

export function formatNumberWithLocale(
  value: number,
  options?: Intl.NumberFormatOptions,
  locale: Locale = DEFAULT_LOCALE,
): string {
  if (!Number.isFinite(value)) return ''
  try {
    return new Intl.NumberFormat(locale, options).format(value)
  } catch {
    return String(value)
  }
}

const REL_STEPS: ReadonlyArray<readonly [number, Intl.RelativeTimeFormatUnit, number]> = [
  [60, 'second', 1],
  [3600, 'minute', 60],
  [86400, 'hour', 3600],
  [86400 * 30, 'day', 86400],
  [86400 * 365, 'month', 86400 * 30],
]

export function formatRelativeUnitWithLocale(
  amount: number,
  unit: Intl.RelativeTimeFormatUnit,
  options?: {
    locale?: Locale
    style?: Intl.RelativeTimeFormatStyle
    numeric?: Intl.RelativeTimeFormatNumeric
  },
): string {
  try {
    return new Intl.RelativeTimeFormat(options?.locale ?? DEFAULT_LOCALE, {
      style: options?.style ?? 'long',
      numeric: options?.numeric ?? 'auto',
    }).format(amount, unit)
  } catch {
    return `${amount} ${unit}`
  }
}

export function formatRelativeTimeWithLocale(
  value: Date | number | string | null | undefined,
  options?: RelativeTimeFormatOptions,
): string {
  const date = toDate(value)
  if (!date) return ''
  const diff = Math.round((date.getTime() - (options?.now ?? Date.now())) / 1000)
  const abs = Math.abs(diff)
  for (const [limit, unit, div] of REL_STEPS) {
    if (abs < limit) return formatRelativeUnitWithLocale(Math.round(diff / div), unit, options)
  }
  return formatRelativeUnitWithLocale(Math.round(diff / (86400 * 365)), 'year', options)
}
