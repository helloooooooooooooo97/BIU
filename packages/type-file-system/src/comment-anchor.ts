import { assetNameFromUrl } from './asset-ref.ts'

export type UiCommentRect = {
  x: number
  y: number
  width: number
  height: number
  viewportW: number
  viewportH: number
}

export const UI_COMMENT_STYLE_KEYS = [
  'fontSize',
  'fontWeight',
  'lineHeight',
  'fontFamily',
  'color',
  'backgroundColor',
  'padding',
  'margin',
  'gap',
  'borderRadius',
  'border',
  'display',
  'width',
  'height',
  'opacity',
  'boxShadow',
] as const

export type UiCommentStyleKey = (typeof UI_COMMENT_STYLE_KEYS)[number]

export type UiCommentComputedStyles = Partial<Record<UiCommentStyleKey, string>>

export type UiElementCommentAnchor = {
  kind: 'ui-element'
  route: string
  selector: string
  testId?: string
  tagName: string
  textPreview?: string
  rect: UiCommentRect
  computedStyles: UiCommentComputedStyles
  offsetRatioX?: number
  offsetRatioY?: number
  screenshotUrl?: string
  screenshots?: string[]
}

const MAX_URL_LENGTH = 2048
const MAX_SCREENSHOTS = 8
const MAX_SELECTOR_LENGTH = 512
const MAX_TEXT_PREVIEW_LENGTH = 160
const MAX_STYLE_VALUE_LENGTH = 240

function clipString(raw: unknown, max: number): string {
  const clean = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > max ? `${clean.slice(0, Math.max(1, max - 1))}…` : clean
}

function roundFinite(raw: unknown, fallback = 0): number {
  const n = Number(raw)
  return Number.isFinite(n) ? Math.round(n) : fallback
}

function clampRatio(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const n = Number(raw)
  if (!Number.isFinite(n)) return undefined
  return Math.max(0, Math.min(1, Math.round(n * 1000) / 1000))
}

/**
 * Normalize a UI route string for display and storage.
 * Preserves search query when `keepSearch` is true; always starts with `/`.
 */
export function normalizeUiRoute(raw: string, keepSearch = true): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return '/'
  const noHash = trimmed.split('#')[0] ?? '/'
  const qIdx = noHash.indexOf('?')
  const rawPath = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash
  const rawSearch = qIdx >= 0 ? noHash.slice(qIdx) : ''
  const withSlash = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  const collapsed = withSlash.replace(/\/{2,}/g, '/')
  const cleanPath = collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed
  if (!keepSearch || !rawSearch || rawSearch === '?') return cleanPath
  return `${cleanPath}${rawSearch}`
}

/** Extract the normalized pathname (without search or hash) from a UI route. */
export function extractUiRoutePath(raw: string): string {
  return normalizeUiRoute(raw, false)
}

/** Reject oversized inline `data:` URLs so base64 blobs are never stuffed into `/comments` anchor JSON. */
export function sanitizeUiScreenshotUrl(raw: unknown): string | undefined {
  const value = String(raw ?? '').trim()
  if (!value || value.length > MAX_URL_LENGTH) return undefined
  if (/^data:/i.test(value)) return undefined
  if (value.startsWith('/') || /^https?:\/\//i.test(value)) {
    return value
  }
  return undefined
}

function normalizeRect(raw: unknown): UiCommentRect {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    x: roundFinite(obj.x, 0),
    y: roundFinite(obj.y, 0),
    width: Math.max(0, roundFinite(obj.width, 0)),
    height: Math.max(0, roundFinite(obj.height, 0)),
    viewportW: Math.max(0, roundFinite(obj.viewportW, 0)),
    viewportH: Math.max(0, roundFinite(obj.viewportH, 0)),
  }
}

function normalizeComputedStyles(raw: unknown): UiCommentComputedStyles {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const src = raw as Record<string, unknown>
  const out: UiCommentComputedStyles = {}
  for (const key of UI_COMMENT_STYLE_KEYS) {
    const val = src[key]
    if (typeof val !== 'string') continue
    const clean = val.trim()
    if (!clean) continue
    out[key] = clean.length > MAX_STYLE_VALUE_LENGTH ? clean.slice(0, MAX_STYLE_VALUE_LENGTH) : clean
  }
  return out
}

export function parseUiElementCommentAnchor(value: unknown): UiElementCommentAnchor | null {
  let raw = value
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed || trimmed[0] !== '{') return null
    try {
      raw = JSON.parse(trimmed) as unknown
    } catch {
      return null
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.kind !== 'ui-element') return null

  const route = normalizeUiRoute(String(obj.route ?? '/'), true)
  const selector = clipString(obj.selector, MAX_SELECTOR_LENGTH)
  const tagName = String(obj.tagName ?? '').trim().toLowerCase().slice(0, 48) || 'div'
  const testId = clipString(obj.testId, 160) || undefined
  const textPreview = clipString(obj.textPreview, MAX_TEXT_PREVIEW_LENGTH) || undefined
  const rect = normalizeRect(obj.rect)
  const computedStyles = normalizeComputedStyles(obj.computedStyles)
  const offsetRatioX = clampRatio(obj.offsetRatioX)
  const offsetRatioY = clampRatio(obj.offsetRatioY)

  const screenshotUrl = sanitizeUiScreenshotUrl(obj.screenshotUrl)
  const extraRaw = Array.isArray(obj.screenshots) ? obj.screenshots : []
  const screenshots: string[] = []
  const seen = new Set<string>()
  if (screenshotUrl) {
    seen.add(screenshotUrl)
    screenshots.push(screenshotUrl)
  }
  for (const item of extraRaw) {
    if (screenshots.length >= MAX_SCREENSHOTS) break
    const url = sanitizeUiScreenshotUrl(item)
    if (!url || seen.has(url)) continue
    seen.add(url)
    screenshots.push(url)
  }
  const primaryScreenshot = screenshotUrl ?? screenshots[0]

  return {
    kind: 'ui-element',
    route,
    selector,
    ...(testId ? { testId } : {}),
    tagName,
    ...(textPreview ? { textPreview } : {}),
    rect,
    computedStyles,
    ...(offsetRatioX !== undefined ? { offsetRatioX } : {}),
    ...(offsetRatioY !== undefined ? { offsetRatioY } : {}),
    ...(primaryScreenshot ? { screenshotUrl: primaryScreenshot } : {}),
    ...(screenshots.length > 1 ? { screenshots } : {}),
  }
}

export function isUiElementCommentAnchor(value: unknown): boolean {
  return parseUiElementCommentAnchor(value) !== null
}

export function serializeUiElementCommentAnchor(anchor: UiElementCommentAnchor): string {
  const normalized = parseUiElementCommentAnchor(anchor)
  if (!normalized) {
    throw new Error('Invalid UI element comment anchor')
  }
  return JSON.stringify(normalized)
}

export function listUiAnchorScreenshots(anchor: UiElementCommentAnchor): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (url?: string) => {
    const clean = sanitizeUiScreenshotUrl(url)
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  push(anchor.screenshotUrl)
  if (Array.isArray(anchor.screenshots)) {
    for (const item of anchor.screenshots) push(item)
  }
  return out
}

export function extractUiAnchorAssetNames(value: unknown): string[] {
  const anchor = parseUiElementCommentAnchor(value)
  if (!anchor) return []
  const names: string[] = []
  const seen = new Set<string>()
  for (const url of listUiAnchorScreenshots(anchor)) {
    const name = assetNameFromUrl(url)
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

export function formatUiAnchorSummary(anchor: UiElementCommentAnchor): string {
  const target = anchor.testId
    ? `[data-testid="${anchor.testId}"]`
    : anchor.selector || `<${anchor.tagName}>`
  const size = anchor.rect.width > 0 && anchor.rect.height > 0 ? ` ${anchor.rect.width}×${anchor.rect.height}` : ''
  return `${target}${size}`
}

export function formatUiStylesPreview(styles: UiCommentComputedStyles): Array<{ key: UiCommentStyleKey; value: string }> {
  const out: Array<{ key: UiCommentStyleKey; value: string }> = []
  for (const key of UI_COMMENT_STYLE_KEYS) {
    const value = styles[key]
    if (value) out.push({ key, value })
  }
  return out
}
