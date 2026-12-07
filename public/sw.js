/* BIU Production Service Worker — immutable Vite hashed assets only (/assets/*). */
const CACHE_PREFIX = 'biu-assets-'
const CACHE_NAME = 'biu-assets-v1'
const MAX_CACHE_ENTRIES = 200

const IMMUTABLE_ASSET_RE =
  /^\/assets\/[^/]+-[A-Za-z0-9_-]{6,}\.(?:js|mjs|css|woff2?|ttf|otf|svg|png|jpe?g|gif|webp|avif|ico|wasm)$/i

function isImmutableAssetPath(pathname) {
  if (typeof pathname !== 'string') return false
  if (!pathname.startsWith('/assets/')) return false
  if (pathname.includes('..') || pathname.includes('//')) return false
  if (pathname.startsWith('/api/') || pathname === '/sw.js') return false
  return IMMUTABLE_ASSET_RE.test(pathname)
}

function shouldHandleRequest(request, selfOrigin) {
  if (!request || request.method !== 'GET') return false
  if (request.mode === 'navigate' || request.destination === 'document') return false
  const headers = request.headers
  if (headers && typeof headers.get === 'function') {
    const accept = headers.get('accept') || ''
    if (accept.includes('text/event-stream')) return false
    if (headers.get('upgrade')) return false
  }
  let url
  try {
    url = new URL(request.url)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
  if (selfOrigin && url.origin !== selfOrigin) return false
  if (url.pathname === '/sw.js' || url.pathname.startsWith('/api/') || url.pathname === '/ws' || url.pathname.startsWith('/ws/')) {
    return false
  }
  return isImmutableAssetPath(url.pathname)
}

function isCacheableAssetResponse(response) {
  if (!response || response.status !== 200) return false
  if (response.type && response.type !== 'basic' && response.type !== 'default') return false
  const headers = response.headers
  if (headers && typeof headers.get === 'function') {
    const contentType = (headers.get('content-type') || '').toLowerCase()
    if (contentType.includes('text/html')) return false
    const cacheControl = (headers.get('cache-control') || '').toLowerCase()
    if (cacheControl.includes('no-store')) return false
  }
  return true
}

async function pruneCache(cache, maxEntries) {
  try {
    const keys = await cache.keys()
    if (keys.length <= maxEntries) return
    const excess = keys.length - maxEntries
    for (let i = 0; i < excess; i++) {
      await cache.delete(keys[i])
    }
  } catch {
    /* ignore prune failures */
  }
}

async function handleImmutableAssetFetch(request) {
  let cache = null
  try {
    cache = await caches.open(CACHE_NAME)
    const cached = await cache.match(request)
    if (cached) return cached
  } catch {
    cache = null
    try {
      await caches.delete(CACHE_NAME)
    } catch {
      /* ignore cache cleanup errors */
    }
  }

  const response = await fetch(request)
  if (cache && isCacheableAssetResponse(response)) {
    try {
      await cache.put(request, response.clone())
      await pruneCache(cache, MAX_CACHE_ENTRIES)
    } catch {
      try {
        await caches.delete(CACHE_NAME)
      } catch {
        /* ignore quota / storage cleanup errors */
      }
    }
  }
  return response
}

async function pruneOldCaches() {
  try {
    const names = await caches.keys()
    await Promise.all(
      names
        .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
        .map((name) => caches.delete(name)),
    )
  } catch {
    /* ignore cache enumeration errors */
  }
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener('install', () => {
    if (typeof self.skipWaiting === 'function') {
      self.skipWaiting()
    }
  })

  self.addEventListener('activate', (event) => {
    event.waitUntil(
      pruneOldCaches().then(() => {
        if (self.clients && typeof self.clients.claim === 'function') {
          return self.clients.claim()
        }
        return undefined
      }),
    )
  })

  self.addEventListener('message', (event) => {
    const data = event && event.data
    if (!data || typeof data !== 'object') return
    if (data.type === 'SKIP_WAITING' && typeof self.skipWaiting === 'function') {
      self.skipWaiting()
    } else if (data.type === 'CLEAR_CACHE' && typeof event.waitUntil === 'function') {
      event.waitUntil(caches.delete(CACHE_NAME).catch(() => undefined))
    }
  })

  self.addEventListener('fetch', (event) => {
    const origin = self.location ? self.location.origin : ''
    if (!shouldHandleRequest(event.request, origin)) return
    event.respondWith(handleImmutableAssetFetch(event.request))
  })
}
