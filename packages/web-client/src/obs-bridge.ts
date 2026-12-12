/**
 * Zero-dependency leaf bridge decoupling `api-client.ts`, `event-log.ts`, and `web/main.tsx`
 * from `route-trace.ts` and `perf-rum.ts` so full RUM + route tracing stays out of the
 * synchronous entry bundle while still tagging early boot `/api/*` requests with the exact
 * boot `navId` and `x-client-route`.
 */

export const OBS_SLOW_FETCH_MS = 300

const MAX_ROUTE_SEGMENTS = 6
const MAX_ROUTE_PATTERN_LEN = 128
const MAX_RAW_PATH_LEN = 160
const MAX_EARLY_BOOT_FETCHES = 24
const MAX_EARLY_SLOW_FETCHES = 16

const UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i
const NUMERIC_SEG_RE = /^\d+$/
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g

export interface EarlyBootFetchResult {
  navId: string
  traceId?: string
  method: string
  path: string
  status?: number
  startPerf: number
  endPerf: number
  error?: boolean
}

export interface EarlySlowFetchInput {
  url: string
  durationMs: number
  status?: number
  route?: string
  ts?: number
  traceId?: string
  navId?: string
}

export interface BridgeFetchTrackHandle {
  ctx: { navId: string; route: string } | null
  finish: (result: Omit<EarlyBootFetchResult, 'navId'>) => void
  cancel: () => void
}

export interface SeededBootRouteState {
  navId: string
  route: string
  rawPath: string
  startedAtPerf: number
  pendingCount: number
  finishedFetches: EarlyBootFetchResult[]
}

export interface RouteTraceBridgeHooks {
  getCurrentContext: () => { navId: string; route: string } | null
  notifyFetchStart: () => BridgeFetchTrackHandle
  recordBootFetchFinish: (result: EarlyBootFetchResult) => void
  cancelBootFetch: (navId: string) => void
}

let routeBridge: RouteTraceBridgeHooks | null = null
let slowFetchRecorder: ((input: EarlySlowFetchInput) => boolean) | null = null
let seededBoot: SeededBootRouteState | null = null
let earlySlowFetches: EarlySlowFetchInput[] = []

function nowPerf(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

export function generateTraceHex16(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(8)
    cryptoObj.getRandomValues(bytes)
    let out = ''
    for (let i = 0; i < bytes.length; i += 1) {
      out += bytes[i]!.toString(16).padStart(2, '0')
    }
    return out
  }
  const hi = Math.floor(Math.random() * 0x1_0000_0000)
    .toString(16)
    .padStart(8, '0')
  const lo = Math.floor(Math.random() * 0x1_0000_0000)
    .toString(16)
    .padStart(8, '0')
  return `${hi}${lo}`.slice(0, 16).toLowerCase()
}

export function extractCleanRawPathname(raw: string | undefined): string {
  const input = String(raw ?? '').replace(CONTROL_CHARS_RE, '').trim()
  if (!input) return '/'
  let pathname = input
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(input)) {
    try {
      pathname = new URL(input).pathname || '/'
    } catch {
      pathname = input
    }
  }
  const withoutQueryHash = pathname.split('?')[0]?.split('#')[0]?.trim() || '/'
  const withLeadingSlash = withoutQueryHash.startsWith('/') ? withoutQueryHash : `/${withoutQueryHash}`
  const collapsedSlashes = withLeadingSlash.replace(/\/{2,}/g, '/')
  if (collapsedSlashes.length > 1 && collapsedSlashes.endsWith('/')) {
    return collapsedSlashes.replace(/\/+$/, '') || '/'
  }
  return collapsedSlashes || '/'
}

export function sanitizeRawRoutePath(rawPath: string | undefined): string {
  const clean = extractCleanRawPathname(rawPath)
  return clean.length > MAX_RAW_PATH_LEN ? clean.slice(0, MAX_RAW_PATH_LEN) : clean
}

export function normalizeClientRoute(rawPath: string | undefined): string {
  const clean = extractCleanRawPathname(rawPath)
  if (!clean || clean === '/') return '/'
  const parts = clean.split('/').filter(Boolean).slice(0, MAX_ROUTE_SEGMENTS)
  if (parts.length === 0) return '/'
  const pattern =
    '/' +
    parts
      .map((seg) => (UUID_SEG_RE.test(seg) || NUMERIC_SEG_RE.test(seg) || seg.length > 24 ? ':id' : seg))
      .join('/')
  return pattern.length > MAX_ROUTE_PATTERN_LEN ? pattern.slice(0, MAX_ROUTE_PATTERN_LEN) : pattern
}

export function isObservabilityRoutePath(rawPath: string | undefined): boolean {
  const clean = extractCleanRawPathname(rawPath).toLowerCase()
  return (
    clean === '/observability' ||
    clean.startsWith('/observability/') ||
    clean.endsWith('/observability') ||
    clean === '/diagnostics' ||
    clean.startsWith('/diagnostics/') ||
    clean.endsWith('/diagnostics') ||
    clean === '/metrics' ||
    clean === '/api/ops' ||
    clean.startsWith('/api/ops/')
  )
}

export function isObservabilitySelfApiPath(rawPath: string | undefined): boolean {
  const clean = extractCleanRawPathname(rawPath).toLowerCase()
  return clean === '/metrics' || clean === '/api/ops' || clean.startsWith('/api/ops/')
}

export function seedBootRouteContext(bootStartMs?: number): { navId: string; route: string } | null {
  if (routeBridge) {
    return routeBridge.getCurrentContext()
  }
  if (seededBoot) {
    return { navId: seededBoot.navId, route: seededBoot.route }
  }
  if (typeof window === 'undefined' || !window.location) return null
  const rawPath = sanitizeRawRoutePath(window.location.pathname || '/')
  if (isObservabilityRoutePath(rawPath)) return null
  const currentPerf = nowPerf()
  const startedAtPerf =
    typeof bootStartMs === 'number' && Number.isFinite(bootStartMs) && bootStartMs >= 0 && bootStartMs <= currentPerf
      ? bootStartMs
      : currentPerf
  seededBoot = {
    navId: generateTraceHex16(),
    route: normalizeClientRoute(rawPath),
    rawPath,
    startedAtPerf,
    pendingCount: 0,
    finishedFetches: [],
  }
  return { navId: seededBoot.navId, route: seededBoot.route }
}

export function consumeSeededBootRouteContext(): SeededBootRouteState | null {
  const cur = seededBoot
  seededBoot = null
  return cur
}

export function registerRouteTraceBridge(hooks: RouteTraceBridgeHooks): void {
  routeBridge = hooks
}

export function registerSlowFetchBridge(recorder: (input: EarlySlowFetchInput) => boolean): void {
  slowFetchRecorder = recorder
  if (earlySlowFetches.length > 0) {
    const queued = earlySlowFetches.splice(0, earlySlowFetches.length)
    for (const item of queued) {
      recorder(item)
    }
  }
}

export function resetObsBridgeSeed(): void {
  seededBoot = null
  earlySlowFetches = []
}

export function bridgeGetCurrentRouteTraceContext(): { navId: string; route: string } | null {
  if (routeBridge) return routeBridge.getCurrentContext()
  if (seededBoot) return { navId: seededBoot.navId, route: seededBoot.route }
  return null
}

export function bridgeNotifyRouteFetchStart(): BridgeFetchTrackHandle {
  if (routeBridge) {
    return routeBridge.notifyFetchStart()
  }
  const boot = seededBoot
  if (!boot) {
    return {
      ctx: null,
      finish: () => {},
      cancel: () => {},
    }
  }
  const navId = boot.navId
  const ctx = { navId, route: boot.route }
  boot.pendingCount += 1
  let settled = false
  return {
    ctx,
    finish(result) {
      if (settled) return
      settled = true
      if (seededBoot && seededBoot.navId === navId) {
        seededBoot.pendingCount = Math.max(0, seededBoot.pendingCount - 1)
        if (seededBoot.finishedFetches.length < MAX_EARLY_BOOT_FETCHES) {
          seededBoot.finishedFetches.push({ navId, ...result })
        }
        return
      }
      routeBridge?.recordBootFetchFinish({ navId, ...result })
    },
    cancel() {
      if (settled) return
      settled = true
      if (seededBoot && seededBoot.navId === navId) {
        seededBoot.pendingCount = Math.max(0, seededBoot.pendingCount - 1)
        return
      }
      routeBridge?.cancelBootFetch(navId)
    },
  }
}

export function bridgeRecordSlowFetch(input: EarlySlowFetchInput): boolean {
  if (slowFetchRecorder) {
    return slowFetchRecorder(input)
  }
  if (earlySlowFetches.length < MAX_EARLY_SLOW_FETCHES) {
    earlySlowFetches.push(input)
    return true
  }
  return false
}
