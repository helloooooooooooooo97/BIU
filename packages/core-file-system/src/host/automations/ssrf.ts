import { createHmac } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { isVitestRuntime } from '@biu/host-runtime/env'

const MAX_REDIRECTS = 3
const MAX_RESPONSE_BYTES = 16 * 1024
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_CONCURRENT_PER_WORKSPACE = 4
const MAX_CONCURRENT_GLOBAL = 32

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>

const defaultDnsLookup: DnsLookupFn = (hostname) => dnsLookup(hostname, { all: true })

export class WebhookBlockedUrlError extends Error {
  readonly code = 'WEB_BLOCKED_URL'
  constructor(message: string) {
    super(message)
    this.name = 'WebhookBlockedUrlError'
  }
}

class OutboundConcurrencyPool {
  private globalActive = 0
  private readonly perWorkspace = new Map<string, number>()
  private readonly waiters: Array<{ wsKey: string; resolve: () => void }> = []

  async acquire(workspaceId: string): Promise<() => void> {
    const wsKey = workspaceId || '__default__'
    const canAcquire = () =>
      this.globalActive < MAX_CONCURRENT_GLOBAL &&
      (this.perWorkspace.get(wsKey) ?? 0) < MAX_CONCURRENT_PER_WORKSPACE

    if (!canAcquire()) {
      await new Promise<void>((resolve) => {
        this.waiters.push({ wsKey, resolve })
      })
    }
    this.globalActive += 1
    this.perWorkspace.set(wsKey, (this.perWorkspace.get(wsKey) ?? 0) + 1)

    let released = false
    return () => {
      if (released) return
      released = true
      this.globalActive = Math.max(0, this.globalActive - 1)
      const prev = this.perWorkspace.get(wsKey) ?? 1
      if (prev <= 1) this.perWorkspace.delete(wsKey)
      else this.perWorkspace.set(wsKey, prev - 1)
      this.wakeNext()
    }
  }

  private wakeNext() {
    for (let i = 0; i < this.waiters.length; i += 1) {
      const waiter = this.waiters[i]!
      if (
        this.globalActive < MAX_CONCURRENT_GLOBAL &&
        (this.perWorkspace.get(waiter.wsKey) ?? 0) < MAX_CONCURRENT_PER_WORKSPACE
      ) {
        this.waiters.splice(i, 1)
        waiter.resolve()
        return
      }
    }
  }
}

const outboundPool = new OutboundConcurrencyPool()

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b, c] = parts as [number, number, number, number]
  if (a === 0) return true
  if (a === 10) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  if (a >= 224) return true
  return false
}

function expandIpv6(ip: string): number[] | null {
  const clean = ip.split('%')[0]?.toLowerCase() ?? ''
  if (!clean) return null
  const ipv4Suffix = clean.match(/:(\d+\.\d+\.\d+\.\d+)$/)
  let normalized = clean
  if (ipv4Suffix) {
    const octets = ipv4Suffix[1]!.split('.').map(Number)
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16)
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16)
    normalized = `${clean.slice(0, clean.length - ipv4Suffix[1]!.length)}${hi}:${lo}`
  }
  const halves = normalized.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 && missing !== 0) return null
  if (halves.length === 2 && missing < 1) return null
  const full = [...left, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...right]
  if (full.length !== 8) return null
  const out: number[] = []
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    out.push(Number.parseInt(part, 16))
  }
  return out
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const bare = ip.split('%')[0] ?? ip
  const version = isIP(bare)
  if (version === 4) return isPrivateIpv4(bare)
  if (version === 6) {
    const g = expandIpv6(bare)
    if (!g) return true
    const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number]
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      const v4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`
      return isPrivateIpv4(v4)
    }
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      const v4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`
      return isPrivateIpv4(v4)
    }
    if ((g0 & 0xfe00) === 0xfc00) return true
    if ((g0 & 0xffc0) === 0xfe80) return true
    if ((g0 & 0xff00) === 0xff00) return true
    return false
  }
  return true
}

export type ResolvedSafeWebhookUrl = {
  url: URL
  pinnedAddress?: string
  pinnedFamily?: 4 | 6
}

export async function resolveSafeWebhookUrl(
  raw: string,
  opts?: {
    allowPrivate?: boolean
    requireHttps?: boolean
    lookupFn?: DnsLookupFn
  },
): Promise<ResolvedSafeWebhookUrl> {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new WebhookBlockedUrlError(`invalid webhook url: ${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebhookBlockedUrlError(`unsupported webhook protocol (${parsed.protocol}): ${raw}`)
  }
  if (opts?.requireHttps && parsed.protocol !== 'https:') {
    throw new WebhookBlockedUrlError(`cloud webhooks require https: ${raw}`)
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) throw new WebhookBlockedUrlError(`empty webhook hostname: ${raw}`)

  if (!opts?.allowPrivate) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      throw new WebhookBlockedUrlError(`refusing private/local url: ${raw}`)
    }
    const ipVersion = isIP(host)
    if (ipVersion !== 0) {
      if (isPrivateOrReservedIp(host)) {
        throw new WebhookBlockedUrlError(`refusing private/local url: ${raw}`)
      }
      return { url: parsed, pinnedAddress: host, pinnedFamily: ipVersion as 4 | 6 }
    }
    if (!opts?.lookupFn && isVitestRuntime()) {
      return { url: parsed }
    }
    const resolveHost = opts?.lookupFn ?? defaultDnsLookup
    let records: Array<{ address: string; family: number }>
    try {
      records = await resolveHost(host)
    } catch (err) {
      throw new WebhookBlockedUrlError(`dns lookup failed for ${host}: ${String(err)}`)
    }
    if (!records.length) {
      throw new WebhookBlockedUrlError(`dns lookup returned no addresses for ${host}`)
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new WebhookBlockedUrlError(`refusing private/local resolved address (${rec.address}) for: ${raw}`)
      }
    }
    const first = records[0]!
    return {
      url: parsed,
      pinnedAddress: first.address,
      pinnedFamily: (first.family === 6 ? 6 : 4) as 4 | 6,
    }
  }
  return { url: parsed }
}

function createPinnedLookup(expectedHost: string, pinnedAddress: string, pinnedFamily: 4 | 6): LookupFunction {
  const normExpected = expectedHost.toLowerCase()
  return ((hostname: string, options: unknown, callback?: unknown) => {
    const cb = typeof options === 'function' ? options : callback
    if (typeof cb !== 'function') return
    if (hostname.toLowerCase() !== normExpected) {
      ;(cb as (err: Error | null) => void)(new WebhookBlockedUrlError(`refusing unpinned DNS lookup for ${hostname}`))
      return
    }
    const wantsAll = typeof options === 'object' && options !== null && Boolean((options as { all?: boolean }).all)
    if (wantsAll) {
      ;(cb as (err: null, addresses: Array<{ address: string; family: number }>) => void)(null, [
        { address: pinnedAddress, family: pinnedFamily },
      ])
    } else {
      ;(cb as (err: null, address: string, family: number) => void)(null, pinnedAddress, pinnedFamily)
    }
  }) as LookupFunction
}

export function signWebhookPayload(secret: string, timestampSec: number, rawBody: string): string {
  const digest = createHmac('sha256', secret).update(`${timestampSec}.${rawBody}`).digest('hex')
  return `sha256=${digest}`
}

export type OutboundWebhookDeliveryInput = {
  url: string
  method: 'POST' | 'PUT'
  headers?: Record<string, string>
  body: string
  event: string
  deliveryId: string
  workspaceId?: string
  signingSecret?: string
  timeoutMs?: number
  allowPrivate?: boolean
  requireHttps?: boolean
  lookupFn?: DnsLookupFn
  transport?: (req: {
    url: string
    method: 'POST' | 'PUT'
    headers: Record<string, string>
    body: string
    timeoutMs: number
  }) => Promise<{ status: number; responsePreview: string; location?: string; retryAfterSec?: number }>
}

export type OutboundWebhookDeliveryResult = {
  ok: boolean
  status: number
  responsePreview: string
  attempts: number
  error?: string
}

function parseRetryAfterSec(raw: string | string[] | undefined): number | undefined {
  const str = Array.isArray(raw) ? raw[0] : raw
  if (!str) return undefined
  const num = Number(str.trim())
  if (Number.isFinite(num) && num > 0) return Math.min(120, Math.ceil(num))
  const dateMs = Date.parse(str)
  if (Number.isFinite(dateMs)) {
    const diff = Math.ceil((dateMs - Date.now()) / 1000)
    if (diff > 0) return Math.min(120, diff)
  }
  return undefined
}

async function sendSingleHttpRequest(
  resolved: ResolvedSafeWebhookUrl,
  method: 'POST' | 'PUT',
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; location?: string; retryAfterSec?: number; responsePreview: string }> {
  return new Promise((resolve, reject) => {
    const isHttps = resolved.url.protocol === 'https:'
    const reqFn = isHttps ? httpsRequest : httpRequest
    const host = resolved.url.hostname.replace(/^\[|\]$/g, '')
    const lookup =
      resolved.pinnedAddress && isIP(host) === 0
        ? createPinnedLookup(host, resolved.pinnedAddress, resolved.pinnedFamily ?? 4)
        : undefined
    const req = reqFn(
      resolved.url,
      {
        method,
        headers,
        timeout: timeoutMs,
        ...(lookup ? { lookup } : {}),
      },
      (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          if (total >= MAX_RESPONSE_BYTES) return
          const slice = chunk.subarray(0, MAX_RESPONSE_BYTES - total)
          chunks.push(slice)
          total += slice.length
        })
        res.on('end', () => {
          const status = res.statusCode ?? 0
          const loc = typeof res.headers.location === 'string' ? res.headers.location : undefined
          resolve({
            status,
            location: loc,
            retryAfterSec: parseRetryAfterSec(res.headers['retry-after']),
            responsePreview: Buffer.concat(chunks).toString('utf8'),
          })
        })
        res.on('error', (err) => reject(err))
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error(`webhook timeout after ${timeoutMs}ms`))
    })
    req.on('error', (err) => reject(err))
    req.end(body)
  })
}

async function sendWithRedirectValidation(
  input: OutboundWebhookDeliveryInput,
  headers: Record<string, string>,
): Promise<{ status: number; responsePreview: string; retryAfterSec?: number }> {
  let currentUrl = input.url
  const timeoutMs = Math.max(1000, Math.min(30_000, input.timeoutMs ?? 10_000))
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const resolved = await resolveSafeWebhookUrl(currentUrl, {
      allowPrivate: input.allowPrivate,
      requireHttps: input.requireHttps,
      lookupFn: input.lookupFn,
    })
    const res = input.transport
      ? await input.transport({
          url: resolved.url.toString(),
          method: input.method,
          headers,
          body: input.body,
          timeoutMs,
        })
      : await sendSingleHttpRequest(resolved, input.method, headers, input.body, timeoutMs)
    if (REDIRECT_STATUSES.has(res.status) && res.location) {
      if (hop >= MAX_REDIRECTS) {
        throw new Error(`too many redirects (max ${MAX_REDIRECTS})`)
      }
      currentUrl = new URL(res.location, resolved.url).toString()
      continue
    }
    return { status: res.status, responsePreview: res.responsePreview, retryAfterSec: res.retryAfterSec }
  }
  throw new Error('webhook redirect limit exceeded')
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

export async function deliverOutboundWebhook(
  input: OutboundWebhookDeliveryInput,
  opts?: { maxAttempts?: number; retryDelaysMs?: readonly number[] },
): Promise<OutboundWebhookDeliveryResult> {
  const maxAttempts = Math.max(1, Math.min(4, opts?.maxAttempts ?? 3))
  const delays = opts?.retryDelaysMs ?? (isVitestRuntime() ? [10, 20, 40] : [5_000, 30_000, 120_000])
  const timestampSec = Math.floor(Date.now() / 1000)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': 'BIU-Automation-Webhook/1.0',
    'X-BIU-Event': input.event,
    'X-BIU-Delivery-Id': input.deliveryId,
    'X-BIU-Timestamp': String(timestampSec),
    ...(input.headers ?? {}),
  }
  if (input.signingSecret) {
    headers['X-BIU-Signature-256'] = signWebhookPayload(input.signingSecret, timestampSec, input.body)
  }

  const release = await outboundPool.acquire(input.workspaceId ?? '')
  try {
    let lastStatus = 0
    let lastPreview = ''
    let lastError = ''
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let retryAfterMs: number | undefined
      try {
        const res = await sendWithRedirectValidation(input, headers)
        lastStatus = res.status
        lastPreview = res.responsePreview.slice(0, MAX_RESPONSE_BYTES)
        if (res.status >= 200 && res.status < 300) {
          return { ok: true, status: res.status, responsePreview: lastPreview, attempts: attempt }
        }
        lastError = `HTTP ${res.status}`
        if (res.status === 429 && res.retryAfterSec && !isVitestRuntime()) {
          retryAfterMs = res.retryAfterSec * 1000
        }
        if (!isRetryableStatus(res.status) || attempt >= maxAttempts) {
          return { ok: false, status: res.status, responsePreview: lastPreview, attempts: attempt, error: lastError }
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
        if (err instanceof WebhookBlockedUrlError || attempt >= maxAttempts) {
          return { ok: false, status: lastStatus, responsePreview: lastPreview, attempts: attempt, error: lastError }
        }
      }
      const waitMs = retryAfterMs ?? delays[attempt - 1] ?? delays[delays.length - 1] ?? 1000
      await new Promise((r) => setTimeout(r, waitMs))
    }
    return {
      ok: false,
      status: lastStatus,
      responsePreview: lastPreview,
      attempts: maxAttempts,
      error: lastError || 'delivery failed',
    }
  } finally {
    release()
  }
}
