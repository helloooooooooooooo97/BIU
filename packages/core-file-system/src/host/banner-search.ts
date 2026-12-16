import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isVitestRuntime } from '@biu/host-runtime/env'
import type { RealtimeBusPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { BoundedMap } from '@biu/web-client/cache'
import { dataHome } from '@biu/host-runtime/data-paths'
import { searchCuratedPhotoPresets, type BannerPreset } from '../banner-presets.ts'

export type BannerSearchSource = 'unsplash' | 'wikimedia' | 'openverse' | 'curated'

export type BannerSearchResult = {
  id: string
  title: string
  url: string
  thumbUrl: string
  credit?: string
  fallbackBg?: string
  source: BannerSearchSource
}

export type BannerSearchResponse = {
  items: BannerSearchResult[]
  source: BannerSearchSource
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

const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_CACHE_ENTRIES = 120
const REMOTE_TIMEOUT_MS = 8000

type CacheEntry = { expiresAt: number; value: BannerSearchResponse }

/**
 * 跨账号/跨工作区共享的公开图库搜索缓存（L1 内存 + L2 全局文件缓存）：
 * 公开摄影搜索结果与具体账号无关，命中一次即可供所有账号复用，并避免重复请求外网。
 */
const searchCache = new BoundedMap<string, CacheEntry>(MAX_CACHE_ENTRIES)
let diskCacheLoadedPath = ''

function isCloudHostMode(): boolean {
  return getRuntimeCapabilities().isCloudMode
}

function defaultCacheFilePath(): string | null {
  if (isVitestRuntime() || isCloudHostMode()) return null
  try {
    return join(dataHome(), 'banner-search-cache.json')
  } catch {
    return null
  }
}

async function hydrateDiskCache(filePath: string | null, now: number) {
  if (!filePath || isCloudHostMode() || diskCacheLoadedPath === filePath) return
  diskCacheLoadedPath = filePath
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, CacheEntry>
    if (!parsed || typeof parsed !== 'object') return
    for (const [key, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry.expiresAt !== 'number' || entry.expiresAt <= now) continue
      if (!entry.value || !Array.isArray(entry.value.items) || entry.value.source === 'curated') continue
      searchCache.set(key, entry)
    }
  } catch {
    /* ignore missing or malformed cache file */
  }
}

async function persistDiskCache(filePath: string | null, now: number) {
  if (!filePath || isCloudHostMode()) return
  try {
    const out: Record<string, CacheEntry> = {}
    for (const [key, entry] of searchCache.entries()) {
      if (entry.expiresAt > now && entry.value.source !== 'curated') {
        out[key] = entry
      }
    }
    await mkdir(dirname(filePath), { recursive: true })
    const tmp = `${filePath}.${process.pid}.${now}.tmp`
    await writeFile(tmp, JSON.stringify(out), 'utf8')
    await rename(tmp, filePath)
  } catch {
    /* ignore disk cache persistence failure */
  }
}

const EPHEMERAL_CACHE_PREFIX = 'banner-search:'

async function readEphemeralCache(
  realtime: RealtimeBusPort | undefined,
  cacheKey: string,
): Promise<BannerSearchResponse | null> {
  if (!realtime?.getEphemeral) return null
  try {
    const raw = await realtime.getEphemeral(`${EPHEMERAL_CACHE_PREFIX}${cacheKey}`)
    if (!raw) return null
    const parsed = JSON.parse(raw) as BannerSearchResponse
    if (!parsed || !Array.isArray(parsed.items) || parsed.source === 'curated') return null
    return parsed
  } catch {
    return null
  }
}

async function writeEphemeralCache(
  realtime: RealtimeBusPort | undefined,
  cacheKey: string,
  response: BannerSearchResponse,
): Promise<void> {
  if (!realtime?.setEphemeral) return
  try {
    await realtime.setEphemeral(`${EPHEMERAL_CACHE_PREFIX}${cacheKey}`, JSON.stringify(response), CACHE_TTL_MS)
  } catch {
    /* ignore distributed ephemeral cache failure */
  }
}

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

function matchesNoProxy(hostname: string, noProxyRaw: string): boolean {
  const host = hostname.toLowerCase()
  const entries = noProxyRaw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
  for (const entry of entries) {
    if (entry === '*') return true
    const clean = entry.replace(/:\d+$/, '')
    if (!clean) continue
    if (host === clean) return true
    const suffix = clean.startsWith('.') ? clean : `.${clean}`
    if (host.endsWith(suffix)) return true
  }
  return false
}

export function resolveProxyUrlForTarget(
  targetUrl: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return null
  }
  const noProxy = env.NO_PROXY || env.no_proxy || ''
  if (noProxy && matchesNoProxy(parsed.hostname, noProxy)) return null

  const candidate =
    parsed.protocol === 'https:'
      ? env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || ''
      : env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || ''
  const raw = candidate.trim()
  if (!raw) return null
  try {
    const proxyUrl = new URL(raw)
    if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') return null
    return proxyUrl.toString()
  } catch {
    return null
  }
}

type UndiciLike = {
  ProxyAgent: new (uri: string) => unknown
  fetch: (input: RequestInfo | URL, init?: RequestInit & { dispatcher?: unknown }) => Promise<Response>
}

const proxyAgents = new Map<string, unknown>()
let undiciPromise: Promise<UndiciLike | null> | null = null

function loadUndici(): Promise<UndiciLike | null> {
  if (!undiciPromise) {
    undiciPromise = import('undici')
      .then((mod) => (typeof mod.ProxyAgent === 'function' && typeof mod.fetch === 'function' ? (mod as unknown as UndiciLike) : null))
      .catch(() => null)
  }
  return undiciPromise
}

const fetchWithEnvProxy: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  const proxyUrl = resolveProxyUrlForTarget(targetUrl)
  if (!proxyUrl) return globalThis.fetch(input, init)

  const undici = await loadUndici()
  if (!undici) return globalThis.fetch(input, init)

  let dispatcher = proxyAgents.get(proxyUrl)
  if (!dispatcher) {
    dispatcher = new undici.ProxyAgent(proxyUrl)
    proxyAgents.set(proxyUrl, dispatcher)
  }
  return undici.fetch(input, { ...init, dispatcher })
}) as typeof fetch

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
    signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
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
    signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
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

async function queryOpenverse(query: string, fetchImpl: typeof fetch): Promise<BannerSearchResult[]> {
  const url = new URL('https://api.openverse.org/v1/images/')
  url.searchParams.set('q', query)
  url.searchParams.set('aspect_ratio', 'wide')
  url.searchParams.set('page_size', '20')
  const res = await fetchImpl(url.toString(), {
    headers: {
      'User-Agent': 'BIU-Workspace/1.0 (https://biu.dev; cover-gallery)',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
  })
  if (!res.ok) return []
  const body = (await res.json()) as {
    results?: Array<{
      id?: string
      title?: string
      url?: string
      thumbnail?: string
      creator?: string
      source?: string
      width?: number
      height?: number
    }>
  }
  const results = Array.isArray(body.results) ? body.results : []
  const items: BannerSearchResult[] = []
  for (const item of results) {
    const rawUrl = String(item.url ?? '').trim()
    if (!rawUrl.startsWith('https://')) continue
    const width = Number(item.width ?? 0)
    const height = Number(item.height ?? 0)
    if (width > 0 && height > 0 && (width < 640 || height < 240 || width <= height * 1.1)) continue
    const thumbUrl = String(item.thumbnail ?? '').trim() || rawUrl
    const creator = String(item.creator ?? '').trim().slice(0, 32)
    items.push({
      id: `openverse-${item.id ?? items.length}`,
      title: String(item.title ?? creator ?? 'Openverse').trim().slice(0, 48) || 'Openverse',
      url: rawUrl,
      thumbUrl,
      credit: creator ? `${creator} · Openverse` : 'Openverse',
      fallbackBg: 'linear-gradient(135deg, #334155 0%, #0f172a 100%)',
      source: 'openverse',
    })
    if (items.length >= 16) break
  }
  return items
}

export async function searchPublicBannerPhotos(
  rawQuery: string,
  options: {
    fetchImpl?: typeof fetch
    unsplashAccessKey?: string
    skipCache?: boolean
    cacheFilePath?: string | null
    realtime?: RealtimeBusPort
  } = {},
): Promise<BannerSearchResponse> {
  const query = rawQuery.trim()
  const curated = searchCuratedPhotoPresets(query).map(curatedToResult)
  if (!query) {
    return { items: curated, source: 'curated' }
  }

  const cloudMode = isCloudHostMode()
  const cacheFile = cloudMode ? null : options.cacheFilePath !== undefined ? options.cacheFilePath : defaultCacheFilePath()
  const cacheKey = query.toLowerCase()
  const now = Date.now()
  if (!options.skipCache) {
    if (!cloudMode) await hydrateDiskCache(cacheFile, now)
    const hit = searchCache.get(cacheKey)
    if (hit && hit.expiresAt > now) return hit.value
    const distributedHit = await readEphemeralCache(options.realtime, cacheKey)
    if (distributedHit) {
      searchCache.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, value: distributedHit })
      return distributedHit
    }
  }

  const fetchImpl = options.fetchImpl ?? fetchWithEnvProxy
  const unsplashKey = (options.unsplashAccessKey ?? process.env.UNSPLASH_ACCESS_KEY ?? '').trim()
  const stockQuery = translateQueryForPublicStock(query)

  let remote: BannerSearchResult[] = []
  let source: BannerSearchSource = 'curated'

  if (unsplashKey) {
    try {
      remote = await queryUnsplash(stockQuery, unsplashKey, fetchImpl)
      if (remote.length > 0) source = 'unsplash'
    } catch {
      remote = []
    }
  }
  if (remote.length === 0) {
    try {
      remote = await queryWikimediaCommons(stockQuery, fetchImpl)
      if (remote.length > 0) source = 'wikimedia'
    } catch {
      remote = []
    }
  }
  if (remote.length === 0) {
    try {
      remote = await queryOpenverse(stockQuery, fetchImpl)
      if (remote.length > 0) source = 'openverse'
    } catch {
      remote = []
    }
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

  // 仅缓存真正命中远端图库的成功结果；网络超时或失败降级为 curated 时不写入缓存，避免锁死重试
  if (!options.skipCache && remote.length > 0) {
    searchCache.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, value: response })
    await writeEphemeralCache(options.realtime, cacheKey, response)
    if (!cloudMode) await persistDiskCache(cacheFile, now)
  }
  return response
}

export function clearBannerSearchCache() {
  searchCache.clear()
  diskCacheLoadedPath = ''
}
