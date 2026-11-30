export type PageBannerKind = 'html' | 'htmlframe' | 'image'

export type HtmlPageBanner = {
  kind: 'html' | 'htmlframe'
  html: string
}

export type ImagePageBanner = {
  kind: 'image'
  url: string
  /** 纵向焦点位置（0–100，默认 50，对应 CSS object-position: 50% <y>%） */
  positionY?: number
  /** 可选来源/作者署名（如 Unsplash 摄影师或预设标题） */
  credit?: string
  /** 图片加载中或离线降级时的柔和背景 */
  fallbackBg?: string
}

export type PageBanner = HtmlPageBanner | ImagePageBanner

export type BannerGalleryItem = {
  id: string
  kind: PageBannerKind
  style: string
  title: string
  html?: string
  url?: string
  positionY?: number
  credit?: string
  fallbackBg?: string
}

export function serializeBannerStorage(banner: PageBanner): { kind: PageBannerKind; raw: string } {
  if (banner.kind === 'image') {
    const payload: Record<string, unknown> = {
      url: banner.url.trim(),
      positionY: clampBannerPositionY(banner.positionY, 50),
    }
    if (banner.credit?.trim()) payload.credit = banner.credit.trim()
    if (banner.fallbackBg?.trim()) payload.fallbackBg = banner.fallbackBg.trim()
    return { kind: 'image', raw: JSON.stringify(payload) }
  }
  return { kind: banner.kind, raw: banner.html }
}

export function parseStoredBanner(kind: string | undefined, raw: string | undefined): PageBanner | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  if (kind === 'image') {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsePageBanner({ ...(parsed as Record<string, unknown>), kind: 'image' })
      }
    } catch {
      // Fall back to treating raw as a bare image URL.
    }
    return parsePageBanner({ kind: 'image', url: raw.trim() })
  }
  return parsePageBanner({ kind, html: raw })
}

export function bannerToGalleryItem(id: string, style: string, title: string, banner: PageBanner): BannerGalleryItem {
  if (banner.kind === 'image') {
    return {
      id,
      kind: 'image',
      style,
      title,
      url: banner.url,
      positionY: banner.positionY ?? 50,
      ...(banner.credit ? { credit: banner.credit } : {}),
      ...(banner.fallbackBg ? { fallbackBg: banner.fallbackBg } : {}),
    }
  }
  return {
    id,
    kind: banner.kind,
    style,
    title,
    html: banner.html,
  }
}

export function clampBannerPositionY(value: unknown, fallback = 50): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10))
}

export function isSafeBannerImageUrl(raw: string): boolean {
  const url = raw.trim()
  if (!url) return false
  if (url.startsWith('/api/')) return true
  if (url.startsWith('data:image/')) return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export function parsePageBanner(raw: unknown): PageBanner | null {
  if (raw == null || raw === false || raw === '') return null
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return null
    if (isSafeBannerImageUrl(text) && !text.startsWith('<')) {
      return { kind: 'image', url: text, positionY: 50 }
    }
    return { kind: 'html', html: text }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (rec.kind === 'image' || (typeof rec.url === 'string' && !rec.html && !rec.source)) {
    const url = typeof rec.url === 'string' ? rec.url.trim() : ''
    if (!isSafeBannerImageUrl(url)) return null
    const positionY = clampBannerPositionY(rec.positionY, 50)
    const credit = typeof rec.credit === 'string' && rec.credit.trim() ? rec.credit.trim() : undefined
    const fallbackBg = typeof rec.fallbackBg === 'string' && rec.fallbackBg.trim() ? rec.fallbackBg.trim() : undefined
    return {
      kind: 'image',
      url,
      positionY,
      ...(credit ? { credit } : {}),
      ...(fallbackBg ? { fallbackBg } : {}),
    }
  }
  const kind: 'html' | 'htmlframe' = rec.kind === 'htmlframe' ? 'htmlframe' : 'html'
  const html = typeof rec.html === 'string' ? rec.html : typeof rec.source === 'string' ? rec.source : ''
  if (!html.trim()) return null
  return { kind, html }
}

export function bannerSrcDoc(html: string) {
  const trimmed = html.trim()
  if (/^\s*<(!doctype|html[\s>])/i.test(trimmed)) return trimmed
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;height:100%;max-height:100%;overflow:hidden;background:transparent}*{box-sizing:border-box}</style></head><body>${html}</body></html>`
}
