import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'

export const SUPPORTED_LOCALES = ['zh-CN', 'en-US'] as const
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]
export const DEFAULT_LOCALE: SupportedLocale = 'zh-CN'
export const LOCALE_HEADER = 'x-biu-locale'

function firstHeaderString(value: string | string[] | null | undefined): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.join(',')
  return ''
}

/**
 * Normalize a single BCP-47 / shorthand locale tag to one of Biu's supported locales.
 * Returns `null` for unknown, wildcard (`*`), `'system'`, or empty inputs.
 */
export function normalizeLocaleTag(raw: string | string[] | null | undefined): SupportedLocale | null {
  const cleaned = firstHeaderString(raw).trim().replace(/_/g, '-').toLowerCase()
  if (!cleaned || cleaned === '*' || cleaned === 'system') return null
  if (cleaned === 'zh' || cleaned.startsWith('zh-')) return 'zh-CN'
  if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en-US'
  return null
}

/**
 * Parse an RFC 7231 `Accept-Language` header respecting `q` weights (and original order on ties).
 */
export function parseAcceptLanguage(header: string | string[] | null | undefined): SupportedLocale | null {
  const raw = firstHeaderString(header).trim()
  if (!raw) return null
  const entries: Array<{ locale: SupportedLocale; q: number; index: number }> = []
  const parts = raw.split(',')
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]?.trim()
    if (!token) continue
    const [tagPart, ...params] = token.split(';')
    const locale = normalizeLocaleTag(tagPart)
    if (!locale) continue
    let q = 1
    let validQ = true
    for (const param of params) {
      const [key, val] = param.split('=').map((s) => s.trim())
      if (key?.toLowerCase() === 'q') {
        const parsed = Number(val)
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          validQ = false
          break
        }
        q = parsed
      }
    }
    if (!validQ || q <= 0) continue
    entries.push({ locale, q, index: i })
  }
  if (!entries.length) return null
  entries.sort((a, b) => b.q - a.q || a.index - b.index)
  return entries[0]!.locale
}

type HeadersCarrier = Pick<IncomingMessage, 'headers'> | IncomingHttpHeaders | Record<string, string | string[] | undefined>

function extractHeaders(input: HeadersCarrier | null | undefined): Record<string, string | string[] | undefined> {
  if (!input || typeof input !== 'object') return {}
  if ('headers' in input && input.headers && typeof input.headers === 'object') {
    return input.headers as Record<string, string | string[] | undefined>
  }
  return input as Record<string, string | string[] | undefined>
}

function readHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | string[] | undefined {
  if (name in headers) return headers[name]
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v
  }
  return undefined
}

/**
 * Parse the effective request locale from HTTP headers without falling back to a default.
 * Priority: `X-Biu-Locale` (explicit UI locale) -> `Accept-Language` -> `null`.
 */
export function parseOptionalRequestLocale(
  reqOrHeaders: HeadersCarrier | null | undefined,
): SupportedLocale | null {
  const headers = extractHeaders(reqOrHeaders)
  const explicit = readHeaderCaseInsensitive(headers, LOCALE_HEADER)
  const fromExplicit = normalizeLocaleTag(explicit) ?? parseAcceptLanguage(explicit)
  if (fromExplicit) return fromExplicit
  return parseAcceptLanguage(readHeaderCaseInsensitive(headers, 'accept-language'))
}

/**
 * Parse the effective request locale from HTTP headers.
 * Priority: `X-Biu-Locale` (explicit UI locale) -> `Accept-Language` -> `fallback` (`'zh-CN'`).
 */
export function parseRequestLocale(
  reqOrHeaders: HeadersCarrier | null | undefined,
  fallback: SupportedLocale = DEFAULT_LOCALE,
): SupportedLocale {
  return parseOptionalRequestLocale(reqOrHeaders) ?? fallback
}
