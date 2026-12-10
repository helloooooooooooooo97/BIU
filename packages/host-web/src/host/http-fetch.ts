import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { extractHtmlContentAndImages, extForImage, isImageContentType, looksLikeImageUrl } from './html.ts'
import { loadRaw, webImageDir, type ResolvedTarget } from './http.ts'
import { WebError, type WebFetchProvider, type WebFetchRequest, type WebFetchResult } from './types.ts'

export { webImageDir }

const PRIVATE_HOSTNAME = /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i
const MAX_CHARS = 16_000
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const FETCH_CACHE_TTL_MS = 60_000
const FETCH_CACHE_MAX_ENTRIES = 64

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>

const defaultDnsLookup: DnsLookupFn = (hostname) => lookup(hostname, { all: true })

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1))
  if (nums.some((n) => n < 0 || n > 255)) return null
  return nums as [number, number, number, number]
}

function isPrivateIpv4(ip: string): boolean {
  const octets = parseIpv4(ip)
  if (!octets) return false
  const [a, b] = octets
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 192 && b === 0 && octets[2] === 0) return true // 192.0.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15
  if (a >= 224) return true // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false
}

function expandIpv6Hextets(raw: string): number[] | null {
  let addr = raw.toLowerCase()
  const zoneIdx = addr.indexOf('%')
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx)

  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(':')
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(addr.slice(lastColon + 1))
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const halves = addr.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 && missing !== 0) return null
  if (halves.length === 2 && missing < 1) return null

  const full = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right]
  if (full.length !== 8) return null
  const hextets: number[] = []
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    hextets.push(Number.parseInt(part, 16))
  }
  return hextets
}

export function isPrivateIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '')
  const version = isIP(ip.split('%')[0] ?? ip)
  if (version === 4) return isPrivateIpv4(ip)
  if (version === 6) {
    const h = expandIpv6Hextets(ip)
    if (!h) return true
    const allZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
    // :: (unspecified) and ::1 (loopback)
    if (allZeroPrefix && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true
    // ::ffff:0:0/96 (IPv4-mapped IPv6, both dotted and hex forms)
    if (allZeroPrefix && h[5] === 0xffff) {
      const v4 = `${h[6]! >> 8}.${h[6]! & 0xff}.${h[7]! >> 8}.${h[7]! & 0xff}`
      return isPrivateIpv4(v4)
    }
    // 64:ff9b::/96 (NAT64 well-known prefix embedding IPv4)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      const v4 = `${h[6]! >> 8}.${h[6]! & 0xff}.${h[7]! >> 8}.${h[7]! & 0xff}`
      return isPrivateIpv4(v4)
    }
    // fc00::/7 (unique local)
    if ((h[0]! & 0xfe00) === 0xfc00) return true
    // fe80::/10 (link-local)
    if ((h[0]! & 0xffc0) === 0xfe80) return true
    // ff00::/8 (multicast)
    if ((h[0]! & 0xff00) === 0xff00) return true
    // 100::/64 (discard-only)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true
    return false
  }
  return false
}

export function assertHttpUrl(raw: string) {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new WebError('WEB_INVALID_URL', `invalid url: ${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError('WEB_INVALID_URL', `only http/https urls are allowed: ${raw}`)
  }
  if (url.username || url.password) {
    throw new WebError('WEB_BLOCKED_URL', `refusing urls with credentials: ${url.origin}`)
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (PRIVATE_HOSTNAME.test(host) || isPrivateIp(host)) {
    throw new WebError('WEB_BLOCKED_URL', `refusing private/local url: ${raw}`)
  }
  return url
}

export interface ResolvedSafeHttpUrl extends ResolvedTarget {
  url: URL
}

export async function resolveSafeHttpUrl(raw: string, lookupFn?: DnsLookupFn): Promise<ResolvedSafeHttpUrl> {
  const url = assertHttpUrl(raw)
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
  const ipVersion = isIP(host)
  if (ipVersion !== 0) {
    return { url, hostname: host, port, address: host, family: ipVersion === 6 ? 6 : 4 }
  }
  // In Vitest without an explicit lookup mock, skip live DNS so mocked-fetch tests remain offline.
  if (!lookupFn && process.env.VITEST === 'true') {
    return { url, hostname: host, port }
  }
  const resolveHost = lookupFn ?? defaultDnsLookup
  let records: Array<{ address: string; family: number }>
  try {
    records = await resolveHost(host)
  } catch (error) {
    throw new WebError('WEB_PROVIDER_ERROR', `dns lookup failed for ${host}: ${String(error)}`)
  }
  if (!records.length) {
    throw new WebError('WEB_BLOCKED_URL', `no dns records for host: ${host}`)
  }
  for (const record of records) {
    if (isPrivateIp(record.address)) {
      throw new WebError('WEB_BLOCKED_URL', `refusing private/local resolved address (${record.address}) for: ${raw}`)
    }
  }
  const chosen = records.find((r) => r.family === 4) ?? records[0]!
  return {
    url,
    hostname: host,
    port,
    address: chosen.address,
    family: chosen.family === 6 ? 6 : 4,
  }
}

export async function assertSafeHttpUrl(raw: string, lookupFn?: DnsLookupFn): Promise<URL> {
  return (await resolveSafeHttpUrl(raw, lookupFn)).url
}

async function saveImageFile(url: string, mime: string, bytes: Buffer) {
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new WebError('WEB_PROVIDER_ERROR', `image too large: ${bytes.length} bytes`)
  }
  const dir = webImageDir()
  await mkdir(dir, { recursive: true })
  const hash = createHash('sha1').update(bytes).digest('hex').slice(0, 12)
  const dest = join(dir, `${hash}${extForImage(mime, url)}`)
  await writeFile(dest, bytes)
  return dest
}

function sniffImageMime(bytes: Buffer): string | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return 'image/gif'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp'
  }
  const head = bytes.toString('utf8', 0, Math.min(256, bytes.length)).trimStart()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml'
  return null
}

function sniffOrFallback(bytes: Buffer, url: string) {
  const sniffed = sniffImageMime(bytes)
  if (sniffed) return sniffed
  try {
    const path = new URL(url).pathname.toLowerCase()
    if (path.endsWith('.svg')) return 'image/svg+xml'
  } catch {
    if (/\.svg(\?|#|$)/i.test(url)) return 'image/svg+xml'
  }
  return looksLikeImageUrl(url) ? 'image/jpeg' : 'application/octet-stream'
}

export type HttpFetchProviderOptions = {
  lookup?: DnsLookupFn
  now?: () => number
  cacheTtlMs?: number
  cacheMaxEntries?: number
  loadRaw?: typeof loadRaw
}

type FetchCacheEntry = {
  value: WebFetchResult
  expiresAt: number
}

type SharedFetchOutcome =
  | {
      kind: 'text'
      result: WebFetchResult
    }
  | {
      kind: 'image'
      url: string
      status: number
      mime: string
      bytes: Buffer
    }

type InFlightEntry = {
  controller: AbortController
  waiters: number
  promise: Promise<SharedFetchOutcome>
}

function normalizeCacheKey(url: URL): string {
  const normalized = new URL(url.href)
  normalized.hash = ''
  return normalized.href
}

function cloneWebFetchResult(result: WebFetchResult): WebFetchResult {
  return {
    ...result,
    body: { ...result.body },
    ...(result.images ? { images: [...result.images] } : {}),
  }
}

async function awaitSharedFetch(
  inFlight: Map<string, InFlightEntry>,
  cacheKey: string,
  entry: InFlightEntry,
  signal?: AbortSignal,
): Promise<SharedFetchOutcome> {
  if (signal?.aborted) {
    entry.waiters -= 1
    if (entry.waiters <= 0) {
      if (inFlight.get(cacheKey) === entry) inFlight.delete(cacheKey)
      entry.controller.abort()
    }
    throw new WebError('WEB_ABORTED', 'web fetch aborted')
  }
  if (!signal) return entry.promise
  return new Promise<SharedFetchOutcome>((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      entry.waiters -= 1
      if (entry.waiters <= 0) {
        if (inFlight.get(cacheKey) === entry) inFlight.delete(cacheKey)
        entry.controller.abort()
      }
      reject(new WebError('WEB_ABORTED', 'web fetch aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    entry.promise.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export interface HttpFetchProviderWithStats extends WebFetchProvider {
  getCacheStats(): { size: number; maxSize: number; hits: number; misses: number }
  getInFlightCount(): number
}

export function httpFetchProvider(options?: HttpFetchProviderOptions): HttpFetchProviderWithStats {
  const now = options?.now ?? Date.now
  const cacheTtlMs = options?.cacheTtlMs ?? FETCH_CACHE_TTL_MS
  const cacheMaxEntries = options?.cacheMaxEntries ?? FETCH_CACHE_MAX_ENTRIES
  const loadRawFn = options?.loadRaw ?? loadRaw
  const cache = new Map<string, FetchCacheEntry>()
  const inFlight = new Map<string, InFlightEntry>()
  let cacheHits = 0
  let cacheMisses = 0

  const getCached = (key: string): WebFetchResult | undefined => {
    const entry = cache.get(key)
    if (!entry) {
      cacheMisses += 1
      return undefined
    }
    if (now() >= entry.expiresAt) {
      cache.delete(key)
      cacheMisses += 1
      return undefined
    }
    cacheHits += 1
    // Refresh LRU order on hit.
    cache.delete(key)
    cache.set(key, entry)
    return entry.value
  }

  const setCached = (key: string, value: WebFetchResult) => {
    if (cacheMaxEntries <= 0 || cacheTtlMs <= 0) return
    const ts = now()
    if (cache.has(key)) cache.delete(key)
    cache.set(key, { value, expiresAt: ts + cacheTtlMs })
    if (cache.size > cacheMaxEntries) {
      for (const [k, v] of cache) {
        if (ts >= v.expiresAt) cache.delete(k)
      }
      while (cache.size > cacheMaxEntries) {
        const oldestKey = cache.keys().next().value
        if (oldestKey === undefined) break
        cache.delete(oldestKey)
      }
    }
  }

  const executeNetworkFetch = async (
    resolved: ResolvedSafeHttpUrl,
    fetchSignal?: AbortSignal,
  ): Promise<SharedFetchOutcome> => {
    const target = resolved.url
    let raw
    try {
      raw = await loadRawFn(target.href, {
        signal: fetchSignal,
        resolvedTarget: resolved,
        headers: looksLikeImageUrl(target.href)
          ? { Accept: 'image/*,*/*;q=0.8' }
          : { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' },
        validateUrl: async (nextUrl) => resolveSafeHttpUrl(nextUrl, options?.lookup),
      })
    } catch (error) {
      if (error instanceof WebError) throw error
      throw new WebError('WEB_PROVIDER_ERROR', `fetch failed: ${String(error)}`)
    }
    const type = raw.type.toLowerCase()
    const asImage = isImageContentType(type) || (looksLikeImageUrl(target.href) && !type.includes('html'))
    if (asImage) {
      const mime =
        sniffImageMime(raw.bytes) ??
        (isImageContentType(type) ? type.split(';')[0]!.trim() : sniffOrFallback(raw.bytes, target.href))
      return {
        kind: 'image',
        url: raw.url || target.href,
        status: raw.status,
        mime,
        bytes: raw.bytes,
      }
    }
    const text = raw.bytes.toString('utf8')
    const html = type.includes('html') || /<html[\s>]/i.test(text)
    let content: string
    let images: string[] | undefined
    if (html) {
      const extracted = extractHtmlContentAndImages(text, raw.url || target.href, { maxChars: MAX_CHARS + 1 })
      content = extracted.content
      images = extracted.images
    } else {
      content = text.replace(/\s+/g, ' ').trim()
    }
    const contentTruncated = content.length > MAX_CHARS
    const truncated = Boolean(raw.truncated) || contentTruncated
    return {
      kind: 'text',
      result: {
        url: raw.url || target.href,
        statusCode: raw.status,
        body: { kind: html ? 'html' : 'text', content: contentTruncated ? content.slice(0, MAX_CHARS) : content },
        truncated,
        ...(images?.length ? { images } : {}),
      },
    }
  }

  const finalizeOutcome = async (outcome: SharedFetchOutcome): Promise<WebFetchResult> => {
    if (outcome.kind === 'image') {
      const path = await saveImageFile(outcome.url, outcome.mime, outcome.bytes)
      return {
        url: outcome.url,
        statusCode: outcome.status,
        body: {
          kind: 'file',
          content: `saved image ${outcome.mime} ${outcome.bytes.length} bytes → ${path}`,
          path,
          mime: outcome.mime,
          bytes: outcome.bytes.length,
        },
        truncated: false,
      }
    }
    return cloneWebFetchResult(outcome.result)
  }

  return {
    id: 'http',
    available: () => true,
    getCacheStats: () => ({
      size: cache.size,
      maxSize: cacheMaxEntries,
      hits: cacheHits,
      misses: cacheMisses,
    }),
    getInFlightCount: () => inFlight.size,
    async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
      // ALWAYS run URL + SSRF validation before touching cache or in-flight state.
      const resolved = await resolveSafeHttpUrl(request.url, options?.lookup)
      if (signal?.aborted) {
        throw new WebError('WEB_ABORTED', 'web fetch aborted')
      }
      const target = resolved.url

      // Never cache or singleflight image URLs (images write to workspace-isolated disk).
      if (looksLikeImageUrl(target.href)) {
        const outcome = await executeNetworkFetch(resolved, signal)
        return finalizeOutcome(outcome)
      }

      const cacheKey = normalizeCacheKey(target)
      const cached = getCached(cacheKey)
      if (cached) {
        if (cached.url && cached.url !== target.href) {
          await resolveSafeHttpUrl(cached.url, options?.lookup)
          if (signal?.aborted) {
            throw new WebError('WEB_ABORTED', 'web fetch aborted')
          }
        }
        return cloneWebFetchResult(cached)
      }

      let entry = inFlight.get(cacheKey)
      if (entry) {
        entry.waiters += 1
      } else {
        const controller = new AbortController()
        let createdEntry!: InFlightEntry
        const sharedPromise = executeNetworkFetch(resolved, controller.signal)
          .then((outcome) => {
            if (
              !controller.signal.aborted &&
              outcome.kind === 'text' &&
              outcome.result.statusCode === 200 &&
              outcome.result.body.kind !== 'file'
            ) {
              setCached(cacheKey, outcome.result)
            }
            return outcome
          })
          .finally(() => {
            if (inFlight.get(cacheKey) === createdEntry) {
              inFlight.delete(cacheKey)
            }
          })
        void sharedPromise.catch(() => undefined)
        createdEntry = {
          controller,
          waiters: 1,
          promise: sharedPromise,
        }
        inFlight.set(cacheKey, createdEntry)
        entry = createdEntry
      }

      const outcome = await awaitSharedFetch(inFlight, cacheKey, entry, signal)
      return finalizeOutcome(outcome)
    },
  }
}
