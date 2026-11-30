import { searchCuratedPhotoPresets, type BannerPreset } from '../banner-presets.ts'

export type BannerSearchResult = {
  id: string
  title: string
  url: string
  thumbUrl: string
  credit?: string
  fallbackBg?: string
  source: 'unsplash' | 'wikimedia' | 'curated'
}

export type BannerSearchResponse = {
  items: BannerSearchResult[]
  source: 'unsplash' | 'wikimedia' | 'curated'
}

const ZH_QUERY_MAP: Array<[string, string]> = [
  ['极简', 'minimal architecture'],
  ['雪山', 'snow mountain landscape'],
  ['山脉', 'mountain landscape'],
  ['建筑', 'modern architecture'],
  ['星空', 'night sky stars'],
  ['银河', 'milky way night'],
  ['海洋', 'ocean coast landscape'],
  ['海浪', 'ocean waves'],
  ['森林', 'misty forest nature'],
  ['城市', 'city skyline dusk'],
  ['日落', 'sunset landscape'],
  ['日出', 'sunrise landscape'],
  ['抽象', 'abstract gradient light'],
  ['沙漠', 'sand dunes desert'],
  ['极光', 'aurora borealis night'],
  ['花', 'botanical flowers'],
  ['植物', 'green botanical leaves'],
  ['咖啡', 'coffee desk minimal'],
  ['办公', 'minimal workspace desk'],
  ['书房', 'library books minimal'],
  ['云', 'clouds sky aerial'],
  ['湖', 'mountain lake reflection'],
  ['秋', 'autumn forest landscape'],
  ['樱花', 'cherry blossom'],
]

const CACHE_TTL_MS = 5 * 60 * 1000
const MAX_CACHE_ENTRIES = 60
const searchCache = new Map<string, { expiresAt: number; value: BannerSearchResponse }>()

function translateQueryForPublicStock(raw: string): string {
  const q = raw.trim()
  if (!q) return ''
  for (const [zh, en] of ZH_QUERY_MAP) {
    if (q.includes(zh)) return en
  }
  return q
}

function stripHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function curatedToResult(preset: BannerPreset): BannerSearchResult {
  return {
    id: preset.id,
    title: preset.title,
    url: preset.url ?? '',
    thumbUrl: preset.thumbUrl ?? preset.url ?? '',
    credit: preset.credit,
    fallbackBg: preset.fallbackBg,
    source: 'curated',
  }
}

async function queryUnsplash(query: string, accessKey: string, fetchImpl: typeof fetch): Promise<BannerSearchResult[]> {
  const url = new URL('https://api.unsplash.com/search/photos')
  url.searchParams.set('query', query)
  url.searchParams.set('orientation', 'landscape')
  url.searchParams.set('per_page', '18')
  url.searchParams.set('content_filter', 'high')
  const res = await fetchImpl(url.toString(), {
    headers: {
      Authorization: `Client-ID ${accessKey}`,
      'Accept-Version': 'v1',
    },
    signal: AbortSignal.timeout(4500),
  })
  if (!res.ok) return []
  const body = (await res.json()) as {
    results?: Array<{
      id?: string
      alt_description?: string
      description?: string
      color?: string
      urls?: { regular?: string; small?: string; raw?: string }
      user?: { name?: string }
    }>
  }
  const results = Array.isArray(body.results) ? body.results : []
  const items: BannerSearchResult[] = []
  for (const item of results) {
    const rawUrl = item.urls?.regular || item.urls?.raw || ''
    const thumbUrl = item.urls?.small || rawUrl
    if (!rawUrl) continue
    const author = item.user?.name?.trim()
    items.push({
      id: `unsplash-${item.id ?? items.length}`,
      title: (item.alt_description || item.description || author || 'Unsplash').slice(0, 48),
      url: rawUrl,
      thumbUrl,
      credit: author ? `${author} · Unsplash` : 'Unsplash',
      fallbackBg: item.color ? `linear-gradient(135deg, ${item.color} 0%, #1e293b 100%)` : undefined,
      source: 'unsplash',
    })
  }
  return items
}

async function queryWikimediaCommons(query: string, fetchImpl: typeof fetch): Promise<BannerSearchResult[]> {
  const url = new URL('https://commons.wikimedia.org/w/api.php')
  url.searchParams.set('action', 'query')
  url.searchParams.set('generator', 'search')
  url.searchParams.set('gsrnamespace', '6')
  url.searchParams.set('gsrsearch', `${query} filetype:bitmap`)
  url.searchParams.set('gsrlimit', '24')
  url.searchParams.set('prop', 'imageinfo')
  url.searchParams.set('iiprop', 'url|mime|size|extmetadata')
  url.searchParams.set('iiurlwidth', '1600')
  url.searchParams.set('format', 'json')
  url.searchParams.set('origin', '*')

  const res = await fetchImpl(url.toString(), {
    headers: {
      'User-Agent': 'BIU-Workspace/1.0 (https://biu.dev; cover-gallery)',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(4500),
  })
  if (!res.ok) return []
  const body = (await res.json()) as {
    query?: {
      pages?: Record<
        string,
        {
          pageid?: number
          title?: string
          imageinfo?: Array<{
            url?: string
            thumburl?: string
            mime?: string
            width?: number
            height?: number
            extmetadata?: {
              Artist?: { value?: string }
              ObjectName?: { value?: string }
            }
          }>
        }
      >
    }
  }
  const pages = Object.values(body.query?.pages ?? {})
  const items: BannerSearchResult[] = []
  for (const page of pages) {
    const info = page.imageinfo?.[0]
    if (!info) continue
    const mime = String(info.mime ?? '').toLowerCase()
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) continue
    const width = Number(info.width ?? 0)
    const height = Number(info.height ?? 0)
    if (width < 640 || height < 240 || width <= height * 1.12) continue
    const imageUrl = info.thumburl || info.url || ''
    if (!imageUrl) continue
    const rawTitle =
      stripHtml(info.extmetadata?.ObjectName?.value) ||
      String(page.title ?? '')
        .replace(/^File:/i, '')
        .replace(/\.[a-z0-9]+$/i, '')
        .replace(/[_-]+/g, ' ')
        .trim()
    const artist = stripHtml(info.extmetadata?.Artist?.value).slice(0, 32)
    items.push({
      id: `wiki-${page.pageid ?? items.length}`,
      title: rawTitle.slice(0, 48) || 'Wikimedia',
      url: imageUrl,
      thumbUrl: imageUrl.replace(/\/1600px-/, '/480px-'),
      credit: artist ? `${artist} · Wikimedia` : 'Wikimedia Commons',
      fallbackBg: 'linear-gradient(135deg, #334155 0%, #0f172a 100%)',
      source: 'wikimedia',
    })
    if (items.length >= 16) break
  }
  return items
}

export async function searchPublicBannerPhotos(
  rawQuery: string,
  options: { fetchImpl?: typeof fetch; unsplashAccessKey?: string; skipCache?: boolean } = {},
): Promise<BannerSearchResponse> {
  const query = rawQuery.trim()
  const curated = searchCuratedPhotoPresets(query).map(curatedToResult)
  if (!query) {
    return { items: curated, source: 'curated' }
  }

  const cacheKey = query.toLowerCase()
  const now = Date.now()
  if (!options.skipCache) {
    const hit = searchCache.get(cacheKey)
    if (hit && hit.expiresAt > now) return hit.value
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const unsplashKey = (options.unsplashAccessKey ?? process.env.UNSPLASH_ACCESS_KEY ?? '').trim()
  const stockQuery = translateQueryForPublicStock(query)

  let remote: BannerSearchResult[] = []
  let source: BannerSearchResponse['source'] = 'curated'

  try {
    if (unsplashKey) {
      remote = await queryUnsplash(stockQuery, unsplashKey, fetchImpl)
      if (remote.length > 0) source = 'unsplash'
    }
    if (remote.length === 0) {
      remote = await queryWikimediaCommons(stockQuery, fetchImpl)
      if (remote.length > 0) source = 'wikimedia'
    }
  } catch {
    remote = []
  }

  const seen = new Set<string>()
  const merged: BannerSearchResult[] = []
  for (const item of [...curated, ...remote]) {
    if (!item.url || seen.has(item.url)) continue
    seen.add(item.url)
    merged.push(item)
  }

  const response: BannerSearchResponse = {
    items: merged.slice(0, 24),
    source: remote.length > 0 ? source : 'curated',
  }

  if (!options.skipCache) {
    if (searchCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = searchCache.keys().next().value
      if (oldest !== undefined) searchCache.delete(oldest)
    }
    searchCache.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, value: response })
  }
  return response
}

export function clearBannerSearchCache() {
  searchCache.clear()
}
