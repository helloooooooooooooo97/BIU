import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Service, type Context } from 'cordis'
import { getLlmEnvConfig } from '@biu/host-runtime'
import { getObservabilityPort, type ObservabilityPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createDeepSeek } from '@ai-sdk/deepseek'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  APICallError, InvalidResponseDataError, TypeValidationError,
  generateText, jsonSchema, streamText, tool,
  type FilePart, type JSONSchema7, type JSONValue, type LanguageModel, type LanguageModelUsage,
  type ModelMessage, type SystemModelMessage, type TextPart, type ToolCallPart, type ToolResultPart, type ToolSet,
} from 'ai'

type Protocol = 'openai-compat' | 'anthropic'
type ToolResultOutput = ToolResultPart['output']
type JsonObject = { [key: string]: JSONValue | undefined }

export type ChatProvider = 'deepseek' | 'openai' | 'anthropic'
export type LlmErrorKind =
  | 'cancel'
  | 'images'
  | 'orphan-tools'
  | 'rate-limit'
  | 'overloaded'
  | 'transient'
  | 'context-overflow'
  | 'fatal'
export type LlmContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
export type LlmMessageContent = string | LlmContentPart[] | null
export type LlmProbeResult = { ok: boolean; latencyMs: number; detail: string }

export interface LlmConfig {
  provider: ChatProvider
  apiKey: string
  model: string
  baseUrl?: string
  thinking?: 'enabled' | 'disabled'
  reasoningEffort?: 'high' | 'max'
}

export interface LlmMessage {
  role: string
  content?: LlmMessageContent
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

export interface ToolCall { id: string; name: string; arguments: string }
export interface LlmUsage { inputTokens: number; outputTokens: number; totalTokens?: number; cacheReadTokens?: number }
export interface AssistantReply { content: string | null; toolCalls: ToolCall[]; usage?: LlmUsage }

export interface ChatOptions {
  onDelta?: (text: string) => void | Promise<void>
  onReasoningDelta?: (text: string) => void | Promise<void>
  onToolDelta?: (call: { id: string; name: string; arguments: string }) => void | Promise<void>
  firstByteTimeoutMs?: number
  idleTimeoutMs?: number
  /** 可重试错误（限流 / 过载 / 瞬时网络）最大重试次数；默认 `DEFAULT_LLM_MAX_RETRIES`，设 0 关闭。 */
  maxRetries?: number
  /** 指数退避基准延迟（ms），默认 `DEFAULT_LLM_RETRY_BASE_DELAY_MS`。 */
  retryBaseDelayMs?: number
  /** 单次退避上限（ms），默认 `DEFAULT_LLM_RETRY_MAX_DELAY_MS`。 */
  retryMaxDelayMs?: number
  /** 每次退避重试前回调（可用于 UI 提示「限流，N 秒后重试」）。 */
  onRetry?: (info: LlmRetryInfo) => void | Promise<void>
}

export interface LlmRetryInfo {
  /** 即将进行的第几次重试（从 1 开始）。 */
  attempt: number
  maxRetries: number
  kind: LlmErrorKind
  delayMs: number
  error: unknown
}

export interface LlmClient {
  chat(messages: LlmMessage[], tools?: unknown[], signal?: AbortSignal, options?: ChatOptions): Promise<AssistantReply>
}

/** DeepSeek 视觉模型：检测到图片输入时自动路由到它。 */
export const DEEPSEEK_VISION_MODEL = 'deepseek-v4-flash-vision-exp'
export const DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS = 120_000
export const DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS = 90_000
export const DEFAULT_LLM_PROBE_TIMEOUT_MS = 15_000
/** 限流 / 过载 / 瞬时网络错误的默认最大重试次数（不含首次请求）。 */
export const DEFAULT_LLM_MAX_RETRIES = 3
export const DEFAULT_LLM_RETRY_BASE_DELAY_MS = 1_000
export const DEFAULT_LLM_RETRY_MAX_DELAY_MS = 30_000
/** 服务端 Retry-After 的采纳上限，避免一个超长 Retry-After 把回合挂死。 */
export const LLM_MAX_RETRY_AFTER_MS = 60_000

const VISION_DATA_URL = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i
const IMAGE_DATA_URL_PARTS = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i
const LLM_PRIVATE_HOSTNAME = /^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata\.goog|metadata\.google\.internal)$/i
const LLM_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const LLM_MAX_REDIRECTS = 5

export type LlmDnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>
const defaultLlmDnsLookup: LlmDnsLookupFn = (hostname) => lookup(hostname, { all: true })

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1))
  if (nums.some((n) => n < 0 || n > 255)) return null
  return nums as [number, number, number, number]
}

function isPrivateIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip)
  if (!octets) return false
  const [a, b, c] = octets
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local / cloud IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15
  if (a >= 224) return true // multicast & reserved
  return false
}

function expandIpv6Hextets(raw: string): number[] | null {
  let addr = raw.toLowerCase()
  const zoneIdx = addr.indexOf('%')
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx)
  const lastColon = addr.lastIndexOf(':')
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(addr.slice(lastColon + 1))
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

export function isPrivateLlmIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '')
  const version = isIP(ip.split('%')[0] ?? ip)
  if (version === 4) return isPrivateIpv4(ip)
  if (version === 6) {
    const h = expandIpv6Hextets(ip)
    if (!h) return true
    const allZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
    if (allZeroPrefix && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true // :: and ::1
    if (allZeroPrefix && h[5] === 0xffff) {
      const v4 = `${h[6]! >> 8}.${h[6]! & 0xff}.${h[7]! >> 8}.${h[7]! & 0xff}`
      return isPrivateIpv4(v4)
    }
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      const v4 = `${h[6]! >> 8}.${h[6]! & 0xff}.${h[7]! >> 8}.${h[7]! & 0xff}`
      return isPrivateIpv4(v4)
    }
    if ((h[0]! & 0xfe00) === 0xfc00) return true // fc00::/7
    if ((h[0]! & 0xffc0) === 0xfe80) return true // fe80::/10
    if ((h[0]! & 0xff00) === 0xff00) return true // ff00::/8
    return false
  }
  return false
}

export function shouldEnforceLlmSsrfGuard(env: Record<string, string | undefined> = process.env): boolean {
  if (getLlmEnvConfig(env).allowPrivateUrls) return false
  return getRuntimeCapabilities().isCloudMode
}

export function assertSafeLlmBaseUrl(rawUrl: string, env: Record<string, string | undefined> = process.env): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`invalid LLM baseUrl: ${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported LLM baseUrl protocol: ${parsed.protocol}`)
  }
  if (!shouldEnforceLlmSsrfGuard(env)) return parsed
  if (parsed.username || parsed.password) {
    throw new Error(`refusing LLM baseUrl with embedded credentials: ${parsed.origin}`)
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!host || LLM_PRIVATE_HOSTNAME.test(host) || isPrivateLlmIp(host)) {
    throw new Error(`refusing private/local LLM baseUrl in cloud mode: ${parsed.origin}`)
  }
  return parsed
}

export async function assertSafeLlmBaseUrlAsync(
  rawUrl: string,
  opts?: { lookup?: LlmDnsLookupFn; env?: Record<string, string | undefined> },
): Promise<URL> {
  const env = opts?.env ?? process.env
  const parsed = assertSafeLlmBaseUrl(rawUrl, env)
  if (!shouldEnforceLlmSsrfGuard(env)) return parsed
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (isIP(host) !== 0) return parsed
  if (!opts?.lookup && (env.VITEST === 'true' || env.VITEST === '1')) return parsed
  const resolveHost = opts?.lookup ?? defaultLlmDnsLookup
  const records = await resolveHost(host)
  if (!records.length) {
    throw new Error(`no DNS records for LLM baseUrl host: ${host}`)
  }
  for (const record of records) {
    if (isPrivateLlmIp(record.address)) {
      throw new Error(`refusing private/local resolved address (${record.address}) for LLM baseUrl: ${parsed.origin}`)
    }
  }
  return parsed
}

export function resolveSdkBaseUrl(config: Pick<LlmConfig, 'provider' | 'baseUrl'>): string {
  const trimmed = config.baseUrl?.trim().replace(/\/+$/, '')
  let resolved: string
  if (config.provider === 'anthropic') {
    resolved = trimmed ? trimmed.replace(/\/messages$/i, '') : 'https://api.anthropic.com/v1'
  } else if (trimmed) {
    resolved = trimmed.replace(/\/chat\/completions$/i, '')
  } else {
    resolved = config.provider === 'deepseek' ? 'https://api.deepseek.com' : 'https://api.openai.com/v1'
  }
  assertSafeLlmBaseUrl(resolved)
  return resolved
}

export function buildSdkProviderOptions(
  config: Pick<LlmConfig, 'provider' | 'thinking' | 'reasoningEffort'>,
): Parameters<typeof streamText>[0]['providerOptions'] {
  if (config.provider === 'anthropic') {
    if (config.thinking === 'enabled') return { anthropic: { thinking: { type: 'enabled', budgetTokens: 10_000 } } }
    if (config.thinking === 'disabled') return { anthropic: { thinking: { type: 'disabled' } } }
    return undefined
  }
  if (config.provider === 'deepseek') {
    if (config.thinking === 'disabled') return { deepseek: { thinking: { type: 'disabled' } } }
    const opts: JsonObject = {}
    if (config.thinking === 'enabled') opts.thinking = { type: 'enabled' }
    if (config.reasoningEffort === 'high' || config.reasoningEffort === 'max') opts.reasoningEffort = config.reasoningEffort
    return Object.keys(opts).length ? { deepseek: opts } : undefined
  }
  return undefined
}

function resolveTimeoutMs(override: number | undefined, envDefault: number): number {
  return override !== undefined && Number.isFinite(override) && override >= 0 ? Math.floor(override) : envDefault
}

export function resolveAnthropicMaxOutputTokens(
  config: Pick<LlmConfig, 'provider' | 'thinking'>,
): number | undefined {
  if (config.provider !== 'anthropic') return undefined
  return config.thinking === 'enabled' ? 16_384 : 8_192
}

export async function safeLlmFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  lookupFn?: LlmDnsLookupFn,
): Promise<Response> {
  let currentUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  const initialOrigin = new URL(currentUrl).origin
  const enforceSsrf = shouldEnforceLlmSsrfGuard()
  if (enforceSsrf) {
    await assertSafeLlmBaseUrlAsync(currentUrl, { lookup: lookupFn })
  }
  let currentInit: RequestInit | undefined = init
  for (let hop = 0; hop <= LLM_MAX_REDIRECTS; hop += 1) {
    const res = await globalThis.fetch(hop === 0 ? input : currentUrl, {
      ...currentInit,
      redirect: 'manual',
    })
    if (LLM_REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get('location')
      if (!location) return res
      void res.body?.cancel().catch(() => undefined)
      if (hop >= LLM_MAX_REDIRECTS) {
        throw new Error(`too many LLM redirects (max ${LLM_MAX_REDIRECTS})`)
      }
      const nextParsed = new URL(location, currentUrl)
      if (enforceSsrf) {
        await assertSafeLlmBaseUrlAsync(nextParsed.href, { lookup: lookupFn })
      }
      if (nextParsed.origin !== initialOrigin) {
        throw new Error(`refusing cross-origin LLM redirect from ${initialOrigin} to ${nextParsed.origin}`)
      }
      if (res.status === 303) {
        const nextHeaders = new Headers(currentInit?.headers)
        nextHeaders.delete('content-length')
        nextHeaders.delete('content-type')
        currentInit = {
          ...currentInit,
          method: 'GET',
          body: undefined,
          headers: nextHeaders,
        }
      }
      currentUrl = nextParsed.href
      continue
    }
    return res
  }
  throw new Error(`too many LLM redirects (max ${LLM_MAX_REDIRECTS})`)
}

function createFirstByteFetch(timeoutMs: number, lookupFn?: LlmDnsLookupFn): typeof fetch {
  if (timeoutMs <= 0) return (input, init) => safeLlmFetch(input, init, lookupFn)
  return async (input, init) => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`llm request timeout after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()
    const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
    try {
      return await safeLlmFetch(input, { ...init, signal }, lookupFn)
    } catch (cause) {
      if (timedOut) {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        throw new APICallError({ message: `llm request timeout after ${timeoutMs}ms`, url, requestBodyValues: undefined, isRetryable: false, cause })
      }
      throw cause
    } finally {
      clearTimeout(timer)
    }
  }
}

function extractApiErrorDetail(error: unknown): string {
  if (APICallError.isInstance(error)) {
    if (error.responseBody) {
      try {
        const parsed = JSON.parse(error.responseBody) as { error?: { message?: string }; message?: string }
        if (parsed.error?.message || parsed.message) return (parsed.error?.message ?? parsed.message)!
      } catch { /* non-JSON */ }
    }
    if (error.message && !/^Failed to process error response/i.test(error.message)) return error.message
    if (error.statusCode != null) return `HTTP ${error.statusCode}`
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * chatWithModel 抛出的结构化错误：message 与旧版 `new Error(detail)` 保持一致（`String(err)` 仍是 `Error: ...`），
 * 额外保留 HTTP 状态码 / Retry-After / 底层网络错误码，供 classifyLlmError 与退避重试精确判断。
 */
export class LlmCallError extends Error {
  readonly statusCode?: number
  readonly retryAfterMs?: number
  readonly code?: string

  constructor(message: string, opts: { statusCode?: number; retryAfterMs?: number; code?: string; cause?: unknown } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined)
    if (opts.statusCode !== undefined) this.statusCode = opts.statusCode
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs
    if (opts.code !== undefined) this.code = opts.code
  }
}

function headerValue(headers: Record<string, string | undefined> | undefined, name: string): string | undefined {
  if (!headers) return undefined
  const direct = headers[name]
  if (direct !== undefined) return direct
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

/** 解析 `retry-after-ms` / `retry-after`（秒数或 HTTP 日期）。无效或缺失返回 undefined。 */
export function parseRetryAfterMs(
  headers: Record<string, string | undefined> | undefined,
  now: number = Date.now(),
): number | undefined {
  const ms = headerValue(headers, 'retry-after-ms')?.trim()
  if (ms && /^\d+(?:\.\d+)?$/.test(ms)) return Math.max(0, Math.round(Number(ms)))
  const raw = headerValue(headers, 'retry-after')?.trim()
  if (!raw) return undefined
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.max(0, Math.round(Number(raw) * 1000))
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return undefined
  return Math.max(0, at - now)
}

function numericStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined
}

/** 沿 error → cause 链找第一个满足条件的字段（最多 5 层，防环）。 */
function findInCauseChain<T>(error: unknown, pick: (e: Record<string, unknown>) => T | undefined): T | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const hit = pick(current as Record<string, unknown>)
    if (hit !== undefined) return hit
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

function llmErrorStatus(error: unknown): number | undefined {
  return findInCauseChain(error, (e) => numericStatus(e.statusCode) ?? numericStatus(e.status))
}

function llmErrorCode(error: unknown): string | undefined {
  return findInCauseChain(error, (e) => (typeof e.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(e.code) ? e.code : undefined))
}

/** 把 SDK / fetch 原始错误规整成 LlmCallError（保留 statusCode / Retry-After / 网络错误码）。 */
export function toLlmCallError(error: unknown): LlmCallError {
  if (error instanceof LlmCallError) return error
  const inner = (error as { lastError?: unknown } | null)?.lastError ?? error // AI SDK RetryError
  let message = extractApiErrorDetail(inner)
  const statusCode = llmErrorStatus(inner)
  const code = llmErrorCode(inner)
  if (code && !message.includes(code)) message = `${message} (${code})`
  const retryAfterMs = APICallError.isInstance(inner)
    ? parseRetryAfterMs(inner.responseHeaders as Record<string, string | undefined> | undefined)
    : undefined
  return new LlmCallError(message, {
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(code !== undefined ? { code } : {}),
    cause: error,
  })
}

function createSdkModel(config: LlmConfig, modelId: string, fetchFn: typeof fetch): LanguageModel {
  const baseURL = resolveSdkBaseUrl(config)
  if (config.provider === 'anthropic') return createAnthropic({ apiKey: config.apiKey, baseURL, fetch: fetchFn })(modelId)
  if (config.provider === 'deepseek') return createDeepSeek({ apiKey: config.apiKey, baseURL, fetch: fetchFn }).chat(modelId)
  return createOpenAICompatible({
    name: 'openai',
    apiKey: config.apiKey,
    baseURL,
    includeUsage: true,
    fetch: fetchFn,
    supportedUrls: () => ({ 'image/*': [/^https?:\/\/.*/i] }),
    transformRequestBody: (body) => {
      if (config.thinking === 'disabled') body.thinking = { type: 'disabled' }
      else {
        if (config.thinking === 'enabled') body.thinking = { type: 'enabled' }
        if (config.reasoningEffort === 'high' || config.reasoningEffort === 'max') body.reasoning_effort = config.reasoningEffort
      }
      return body
    },
  }).chatModel(modelId)
}

/** 轻量连通性探测：OpenAI 兼容优先 GET /models，失败回退 AI SDK generateText；Anthropic 直走 generateText。 */
export async function probeLlmConnection(
  config: LlmConfig,
  opts?: { signal?: AbortSignal; timeoutMs?: number; lookup?: LlmDnsLookupFn },
): Promise<LlmProbeResult> {
  const started = Date.now()
  const apiKey = config.apiKey?.trim() || ''
  if (!apiKey) return { ok: false, latencyMs: 0, detail: '未配置 API Key' }

  const timeoutMs = resolveTimeoutMs(opts?.timeoutMs, getLlmEnvConfig().probeTimeoutMs)
  const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
  const abortSignal =
    opts?.signal && timeoutSignal ? AbortSignal.any([opts.signal, timeoutSignal]) : (opts?.signal ?? timeoutSignal)
  const dynamicFetch: typeof fetch = (input, init) => safeLlmFetch(input, init, opts?.lookup)
  const fail = (error: unknown, suffix = ''): LlmProbeResult => ({
    ok: false,
    latencyMs: Date.now() - started,
    detail: timeoutSignal?.aborted && !opts?.signal?.aborted
      ? `probe timeout after ${timeoutMs}ms`
      : `${extractApiErrorDetail(error)}${suffix}`,
  })
  const probeGenerate = async (modelId: string, label: string): Promise<LlmProbeResult> => {
    const model = createSdkModel({ ...config, apiKey, model: modelId }, modelId, dynamicFetch)
    await generateText({ model, prompt: 'ping', maxOutputTokens: 1, maxRetries: 0, abortSignal })
    const latencyMs = Date.now() - started
    return { ok: true, latencyMs, detail: `${label} · ${latencyMs}ms` }
  }

  try {
    const baseUrl = resolveSdkBaseUrl(config)
    await assertSafeLlmBaseUrlAsync(baseUrl, { lookup: opts?.lookup })
    if (config.provider === 'anthropic') return await probeGenerate(config.model || 'claude-3-5-haiku-20241022', 'Anthropic Messages')
    const modelsUrl = `${baseUrl.replace(/\/models$/i, '')}/models`
    const listRes = await dynamicFetch(modelsUrl, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: abortSignal,
    })
    if (listRes.ok) {
      const latencyMs = Date.now() - started
      const body = (await listRes.json().catch(() => ({}))) as { data?: unknown[] }
      const count = Array.isArray(body.data) ? body.data.length : 0
      return { ok: true, latencyMs, detail: count > 0 ? `GET /models · ${count} 个模型 · ${latencyMs}ms` : `GET /models · ${latencyMs}ms` }
    }
    void listRes.body?.cancel().catch(() => undefined)
    try {
      return await probeGenerate(config.model || 'gpt-4o-mini', 'chat/completions')
    } catch (error) {
      return fail(error, `（/models → ${listRes.status}）`)
    }
  } catch (error) {
    return fail(error)
  }
}

export const isVisionImageUrl = (url: string): boolean => VISION_DATA_URL.test(String(url ?? '').trim())

export const hasImageContent = (content: LlmMessageContent | undefined): boolean =>
  Array.isArray(content) && content.some((p) => p.type === 'image_url' && isVisionImageUrl(p.image_url.url))

function textFromContent(content: LlmMessageContent | undefined): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : String(content)
  return content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join('\n')
}

export const messagesHaveImages = (messages: LlmMessage[]): boolean =>
  messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'))

export function omitImageContent(messages: LlmMessage[]): LlmMessage[] {
  return messages.map((m) => {
    if (!Array.isArray(m.content) || !m.content.some((p) => p.type === 'image_url')) return m
    const text = textFromContent(m.content)
    const note = m.role === 'tool' ? '（工具图像已省略：模型拒收该格式）' : '（图片已省略：模型拒收该格式）'
    return { ...m, content: text ? `${text}\n${note}` : note }
  })
}

const LLM_QUOTA_EXHAUSTED = /insufficient_quota|exceeded your current quota|insufficient[ _]balance|billing (?:hard )?limit|余额不足/i
const LLM_RATE_LIMIT = /rate[ _-]?limit|too many requests|tokens per min|requests per min|\b(?:TPM|RPM)\b|\b(?:HTTP|status|code)\s*:?\s*429\b|请求过于频繁|限流/i
const LLM_CONTEXT_OVERFLOW =
  /context[_ ]length[_ ]exceeded|maximum context length|context (?:window|length) (?:is )?(?:exceeded|too long|limit)|exceeds? (?:the )?(?:model'?s? )?(?:maximum )?context|prompt is too long|input (?:is )?too long|too many input tokens|(?:input|prompt) token count .*exceeds|exceeds? the (?:maximum|max)(?: number of)? (?:allowed )?(?:input )?tokens|reduce the length of the (?:messages|prompt|input)|上下文(?:长度)?超(?:出|过)/i
const LLM_OVERLOADED =
  /overloaded|server is busy|service unavailable|bad gateway|temporarily unavailable|(?:over|at) capacity|\b(?:HTTP|status|code)\s*:?\s*(?:502|503|529)\b|服务器繁忙/i
const LLM_TRANSIENT =
  /ECONNRESET|ETIMEDOUT|ECONNABORTED|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|socket hang up|fetch failed|network (?:error|connection was lost)|\bterminated\b|other side closed|premature close|stream (?:was )?(?:closed|ended|disconnected|interrupted) unexpectedly|internal server error|gateway time-?out|\b(?:HTTP|status|code)\s*:?\s*(?:500|504)\b/i

export function classifyLlmError(error: unknown): LlmErrorKind {
  const detail = String(error)
  if (/cancelled|AbortError|aborted/i.test(detail)) return 'cancel'
  if (/unsupported image|invalid image|image format|uploaded an unsupported|messages\[\d+\](?:\.image|\[.image)/i.test(detail)) return 'images'
  if (/tool_calls[\s\S]*followed by tool|tool message|tool_call_id/i.test(detail)) return 'orphan-tools'
  const status = llmErrorStatus(error)
  // 余额 / 配额耗尽（OpenAI 429 insufficient_quota、DeepSeek 402）重试无意义。
  if (LLM_QUOTA_EXHAUSTED.test(detail) || status === 402) return 'fatal'
  if (status === 429) return 'rate-limit'
  if (status === 413 || LLM_CONTEXT_OVERFLOW.test(detail)) return 'context-overflow'
  if (LLM_RATE_LIMIT.test(detail)) return 'rate-limit'
  if (status === 502 || status === 503 || status === 529 || LLM_OVERLOADED.test(detail)) return 'overloaded'
  if (status === 500 || status === 504 || status === 408 || LLM_TRANSIENT.test(detail)) return 'transient'
  return 'fatal'
}

const RETRYABLE_LLM_ERROR_KINDS: ReadonlySet<LlmErrorKind> = new Set(['rate-limit', 'overloaded', 'transient'])

export const isRetryableLlmErrorKind = (kind: LlmErrorKind): boolean => RETRYABLE_LLM_ERROR_KINDS.has(kind)

/** 从错误（含 cause 链）里取服务端建议的 Retry-After（ms）。 */
export function llmRetryAfterMs(error: unknown): number | undefined {
  return findInCauseChain(error, (e) => {
    if (typeof e.retryAfterMs === 'number' && Number.isFinite(e.retryAfterMs) && e.retryAfterMs >= 0) return e.retryAfterMs
    if (APICallError.isInstance(e)) return parseRetryAfterMs(e.responseHeaders as Record<string, string | undefined> | undefined)
    return undefined
  })
}

/**
 * 第 `attempt`（0 起）次重试前的等待时长：
 * - 服务端给了 Retry-After：直接采纳（夹到 `LLM_MAX_RETRY_AFTER_MS`）；
 * - 否则指数退避 `base * 2^attempt`（夹到 maxDelay）+ equal jitter（[50%, 100%]），打散并发客户端的重试风暴。
 */
export function computeLlmRetryDelayMs(
  attempt: number,
  opts: { baseDelayMs?: number; maxDelayMs?: number; retryAfterMs?: number; random?: () => number } = {},
): number {
  if (opts.retryAfterMs !== undefined && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs >= 0) {
    return Math.min(Math.round(opts.retryAfterMs), LLM_MAX_RETRY_AFTER_MS)
  }
  const base = Math.max(0, opts.baseDelayMs ?? DEFAULT_LLM_RETRY_BASE_DELAY_MS)
  const cap = Math.max(0, opts.maxDelayMs ?? DEFAULT_LLM_RETRY_MAX_DELAY_MS)
  const exp = Math.min(cap, base * 2 ** Math.max(0, attempt))
  const random = opts.random ?? Math.random
  return Math.round(exp / 2 + (exp / 2) * Math.min(1, Math.max(0, random())))
}

/** 可被 AbortSignal 打断的 sleep；打断时抛 `cancelled`（classifyLlmError → 'cancel'）。 */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('cancelled'))
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('cancelled'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface LlmRetryOptions {
  signal?: AbortSignal
  maxRetries?: number
  baseDelayMs?: number
  maxDelayMs?: number
  /** 返回 false 时不再重试（例如本次尝试已经向调用方推送过增量输出）。 */
  canRetry?: (error: unknown, kind: LlmErrorKind) => boolean
  onRetry?: (info: LlmRetryInfo) => void | Promise<void>
  /** 测试注入。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  random?: () => number
}

export function resolveLlmMaxRetries(override?: number): number {
  return override !== undefined && Number.isFinite(override) && override >= 0
    ? Math.min(Math.floor(override), 10)
    : DEFAULT_LLM_MAX_RETRIES
}

/** 对限流 / 过载 / 瞬时网络错误做有界指数退避重试；取消、致命错误、上下文溢出等直接抛出。 */
export async function withLlmRetry<T>(run: (attempt: number) => Promise<T>, opts: LlmRetryOptions = {}): Promise<T> {
  const maxRetries = resolveLlmMaxRetries(opts.maxRetries)
  const sleep = opts.sleep ?? sleepWithAbort
  for (let attempt = 0; ; attempt += 1) {
    if (opts.signal?.aborted) throw new Error('cancelled')
    try {
      return await run(attempt)
    } catch (error) {
      if (opts.signal?.aborted) throw new Error('cancelled')
      const kind = classifyLlmError(error)
      if (attempt >= maxRetries || !isRetryableLlmErrorKind(kind) || opts.canRetry?.(error, kind) === false) throw error
      const delayMs = computeLlmRetryDelayMs(attempt, {
        ...(opts.baseDelayMs !== undefined ? { baseDelayMs: opts.baseDelayMs } : {}),
        ...(opts.maxDelayMs !== undefined ? { maxDelayMs: opts.maxDelayMs } : {}),
        ...(opts.random ? { random: opts.random } : {}),
        retryAfterMs: llmRetryAfterMs(error),
      })
      try {
        await opts.onRetry?.({ attempt: attempt + 1, maxRetries, kind, delayMs, error })
      } catch { /* 提示回调失败不影响重试 */ }
      await sleep(delayMs, opts.signal)
    }
  }
}

export function messageEventSeqs(message: LlmMessage): number[] {
  const seqs = (message as { biuSeqs?: number[] }).biuSeqs
  return Array.isArray(seqs) ? seqs.filter((s) => Number.isInteger(s) && s >= 0) : []
}

export function stampMessageSeqs(message: LlmMessage, seqs: number[]): LlmMessage {
  const unique = [...new Set(seqs.filter((s) => Number.isInteger(s) && s >= 0))]
  if (unique.length) Object.defineProperty(message, 'biuSeqs', { value: unique, enumerable: false, configurable: true })
  return message
}

function flattenToolImages(messages: LlmMessage[]): { messages: LlmMessage[]; sources: number[][] } {
  const out: LlmMessage[] = []
  const sources: number[][] = []
  let pending: LlmContentPart[] = []
  let pendingFrom: number[] = []
  const flush = () => {
    if (!pending.length) return
    const imageUser: LlmMessage = { role: 'user', content: [{ type: 'text', text: '（工具返回的图像）' }, ...pending] }
    out.push(stampMessageSeqs(imageUser, pendingFrom.flatMap((i) => messageEventSeqs(messages[i]!))))
    sources.push([...pendingFrom])
    pending = []
    pendingFrom = []
  }
  messages.forEach((m, index) => {
    if (m.role === 'tool') {
      const images = Array.isArray(m.content)
        ? m.content.filter((p): p is { type: 'image_url'; image_url: { url: string } } => p.type === 'image_url' && isVisionImageUrl(p.image_url.url))
        : []
      const next = images.length || Array.isArray(m.content) ? { ...m, content: textFromContent(m.content) } : m
      out.push(stampMessageSeqs(next, messageEventSeqs(m)))
      sources.push([index])
      if (images.length) { pendingFrom.push(index); pending.push(...images) }
      return
    }
    flush()
    const content = Array.isArray(m.content)
      ? m.content.filter((p) => p.type !== 'image_url' || isVisionImageUrl(p.image_url.url))
      : m.content
    out.push(stampMessageSeqs({ ...m, content }, messageEventSeqs(m)))
    sources.push([index])
  })
  flush()
  return { messages: out, sources }
}

export const flattenToolImagesForChatCompletions = (messages: LlmMessage[]): LlmMessage[] =>
  flattenToolImages(messages).messages

export function omitRejectedImages(messages: LlmMessage[], error: unknown): { next: LlmMessage[]; seqs: number[] } {
  let lastOk = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'assistant' && !textFromContent(messages[i]!.content).startsWith('模型调用失败')) { lastOk = i; break }
  }
  const delta = messages
    .map((m, i) => (i > lastOk && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url') ? i : -1))
    .filter((i) => i >= 0)
  const slotMatch = String(error).match(/messages\[(\d+)\](?:\.image\[(\d+)\])?/i)
  const fromError = slotMatch ? (flattenToolImages(messages).sources[Number(slotMatch[1])] ?? []) : []
  const narrowed = fromError.filter((i) => delta.includes(i))
  const indices = narrowed.length ? narrowed : delta
  if (!indices.length) return { next: messages, seqs: [] }
  const hit = new Set(indices)
  return {
    next: messages.map((m, i) => (hit.has(i) ? stampMessageSeqs(omitImageContent([m])[0]!, messageEventSeqs(m)) : m)),
    seqs: [...new Set(indices.flatMap((i) => messageEventSeqs(messages[i]!)))],
  }
}

export const assistantContentForApi = (text: string | undefined | null, hasToolCalls: boolean): string | null =>
  hasToolCalls && !text ? null : (text ?? null)

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

export function parseProviderUsage(raw: unknown): LlmUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Record<string, unknown>
  const input = num(u.prompt_tokens ?? u.input_tokens ?? u.inputTokens)
  const output = num(u.completion_tokens ?? u.output_tokens ?? u.outputTokens)
  if (input == null && output == null) return undefined
  const total = num(u.total_tokens ?? u.totalTokens)
  const cacheRead = num(
    u.prompt_cache_hit_tokens ?? u.cache_read_input_tokens ?? u.cacheReadTokens ??
      (u.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens ??
      (u.inputTokenDetails as Record<string, unknown> | undefined)?.cacheReadTokens,
  )
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    ...(total != null ? { totalTokens: total } : {}),
    ...(cacheRead != null ? { cacheReadTokens: cacheRead } : {}),
  }
}

function toLlmUsage(usage: LanguageModelUsage | undefined): LlmUsage | undefined {
  if (!usage) return undefined
  const parsed = parseProviderUsage(usage) ?? parseProviderUsage(usage.raw)
  if (!parsed) return undefined
  const rawCache = parseProviderUsage(usage.raw)?.cacheReadTokens
  const cacheRead = rawCache ?? (parsed.cacheReadTokens && parsed.cacheReadTokens > 0 ? parsed.cacheReadTokens : undefined)
  return {
    inputTokens: parsed.inputTokens,
    outputTokens: parsed.outputTokens,
    ...(parsed.totalTokens != null ? { totalTokens: parsed.totalTokens } : {}),
    ...(cacheRead != null ? { cacheReadTokens: cacheRead } : {}),
  }
}

function parseImageUrl(url: string): { kind: 'base64'; mediaType: string; data: string } | { kind: 'url'; url: URL } | null {
  const data = IMAGE_DATA_URL_PARTS.exec(url)
  if (data) {
    const mediaType = data[1]!.toLowerCase() === 'image/jpg' ? 'image/jpeg' : data[1]!.toLowerCase()
    const raw = data[2]!
    const cleaned = /\s/.test(raw) ? raw.replace(/\s+/g, '') : raw
    return { kind: 'base64', mediaType, data: cleaned }
  }
  if (!/^https?:\/\//i.test(url)) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? { kind: 'url', url: parsed } : null
  } catch {
    return null
  }
}

function toSdkUserContent(content: LlmMessageContent | undefined): string | Array<TextPart | FilePart> {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : (content ?? '')
  const parts = content.flatMap((part): Array<TextPart | FilePart> => {
    if (part.type === 'text') return [{ type: 'text', text: part.text }]
    const p = parseImageUrl(part.image_url.url)
    return p?.kind === 'base64' ? [{ type: 'file', data: p.data, mediaType: p.mediaType }]
      : p?.kind === 'url' ? [{ type: 'file', data: p.url, mediaType: 'image/*' }] : []
  })
  return parts.length ? parts : ''
}

function toSdkToolResultOutput(content: LlmMessageContent | undefined, protocol: Protocol): ToolResultOutput {
  if (protocol !== 'anthropic' || !Array.isArray(content)) return { type: 'text', value: textFromContent(content) }
  type Item = Extract<ToolResultOutput, { type: 'content' }>['value'][number]
  const items = content.flatMap((part): Item[] => {
    if (part.type === 'text') return part.text ? [{ type: 'text', text: part.text }] : []
    const p = parseImageUrl(part.image_url.url)
    return p?.kind === 'base64' ? [{ type: 'file', data: { type: 'data', data: p.data }, mediaType: p.mediaType }]
      : p?.kind === 'url' ? [{ type: 'file', data: { type: 'url', url: p.url }, mediaType: 'image/*' }] : []
  })
  return items.length ? { type: 'content', value: items } : { type: 'text', value: '' }
}

/** Anthropic 显式 prompt cache 断点（ephemeral，5 分钟 TTL）。 */
export const ANTHROPIC_CACHE_BREAKPOINT = { anthropic: { cacheControl: { type: 'ephemeral' } } } as const

type SdkInstructions = string | SystemModelMessage | SystemModelMessage[]

function modelMessageHasContent(message: ModelMessage): boolean {
  const content = (message as { content: unknown }).content
  if (typeof content === 'string') return content.trim().length > 0
  return Array.isArray(content) && content.some((part) => {
    const p = part as { type?: string; text?: string }
    return p.type !== 'text' || Boolean(p.text?.trim())
  })
}

/**
 * Anthropic 前缀缓存：系统提示（末尾一条 system）+ 对话尾部检查点各打一个 ephemeral 断点（共 2 个，低于上限 4）。
 * 下一步请求的前缀与本步尾部断点重合，Anthropic 会在新断点向前回溯命中上一步写入的缓存。
 * 空文本块不能挂 cache_control，跳过。OpenAI 兼容 / DeepSeek 走服务端自动前缀缓存，不动。
 */
function applyAnthropicCacheBreakpoints(systemParts: string[], out: ModelMessage[]): SdkInstructions | undefined {
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const message = out[i]!
    if (!modelMessageHasContent(message)) continue
    out[i] = { ...message, providerOptions: { ...(message.providerOptions ?? {}), ...ANTHROPIC_CACHE_BREAKPOINT } } as ModelMessage
    break
  }
  if (!systemParts.length) return undefined
  return systemParts.map((content, index): SystemModelMessage => (
    index === systemParts.length - 1
      ? { role: 'system', content, providerOptions: { ...ANTHROPIC_CACHE_BREAKPOINT } }
      : { role: 'system', content }
  ))
}

function toSdkPrompt(messages: LlmMessage[], protocol: Protocol): { instructions?: SdkInstructions; messages: ModelMessage[] } {
  const systemParts: string[] = []
  const out: ModelMessage[] = []
  const toolNameById = new Map<string, string>()
  let pendingTools: ToolResultPart[] = []
  const flushTools = () => { if (pendingTools.length) { out.push({ role: 'tool', content: pendingTools }); pendingTools = [] } }
  for (const m of messages) {
    if (m.role === 'system') {
      const text = textFromContent(m.content)
      if (text) systemParts.push(text)
      continue
    }
    if (m.role === 'tool') {
      const toolCallId = m.tool_call_id ?? ''
      pendingTools.push({
        type: 'tool-result',
        toolCallId,
        toolName: toolNameById.get(toolCallId) ?? 'unknown',
        output: toSdkToolResultOutput(m.content, protocol),
      })
      continue
    }
    flushTools()
    if (m.role === 'assistant') {
      if (m.tool_calls?.length) {
        const text = textFromContent(m.content)
        const parts: Array<TextPart | ToolCallPart> = text ? [{ type: 'text', text }] : []
        for (const call of m.tool_calls) {
          toolNameById.set(call.id, call.function.name)
          let input: unknown
          try { input = JSON.parse(call.function.arguments) } catch { input = { _raw: call.function.arguments } }
          parts.push({ type: 'tool-call', toolCallId: call.id, toolName: call.function.name, input })
        }
        out.push({ role: 'assistant', content: parts })
      } else {
        out.push({ role: 'assistant', content: textFromContent(m.content) })
      }
      continue
    }
    out.push({ role: 'user', content: toSdkUserContent(m.content) })
  }
  flushTools()
  if (!out.length) out.push({ role: 'user', content: '' })
  if (protocol === 'anthropic') {
    const instructions = applyAnthropicCacheBreakpoints(systemParts, out)
    return { ...(instructions ? { instructions } : {}), messages: out }
  }
  const instructions = systemParts.join('\n\n')
  return { ...(instructions ? { instructions } : {}), messages: out }
}

function toSdkTools(tools: unknown[]): ToolSet | undefined {
  const toolSet: ToolSet = {}
  for (const item of tools) {
    const fn = (item as { function?: { name?: string; description?: string; parameters?: unknown } })?.function
    const toolName = fn?.name?.trim()
    if (!toolName) continue
    toolSet[toolName] = tool({
      ...(fn?.description ? { description: fn.description } : {}),
      inputSchema: jsonSchema((fn?.parameters as JSONSchema7) ?? { type: 'object', properties: {} }),
    })
  }
  return Object.keys(toolSet).length ? toolSet : undefined
}

export async function chatWithModel(
  model: LanguageModel,
  messages: LlmMessage[],
  opts: {
    protocol?: Protocol
    tools?: unknown[]
    providerOptions?: Parameters<typeof streamText>[0]['providerOptions']
    maxOutputTokens?: number
    signal?: AbortSignal
    chatOptions?: ChatOptions
    /** AI SDK 内置重试次数，默认 0：退避重试统一由 `withLlmRetry` 接管（可感知 Retry-After / 增量是否已推送）。 */
    sdkMaxRetries?: number
  } = {},
): Promise<AssistantReply> {
  const { signal, chatOptions } = opts
  if (signal?.aborted) throw new Error('cancelled')

  const protocol: Protocol = opts.protocol ?? 'openai-compat'
  const normalized = protocol === 'openai-compat' ? flattenToolImagesForChatCompletions(messages) : messages
  const idleTimeoutMs = resolveTimeoutMs(chatOptions?.idleTimeoutMs, getLlmEnvConfig().streamIdleTimeoutMs)
  const prompt = toSdkPrompt(normalized, protocol)
  const toolSet = toSdkTools(opts.tools ?? [])

  const result = streamText({
    model,
    ...(prompt.instructions ? { instructions: prompt.instructions } : {}),
    messages: prompt.messages,
    ...(toolSet ? { tools: toolSet, toolChoice: 'auto' as const } : {}),
    ...(opts.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens } : {}),
    ...(opts.providerOptions ? { providerOptions: opts.providerOptions } : {}),
    ...(idleTimeoutMs > 0 ? { timeout: { chunkMs: idleTimeoutMs } } : {}),
    maxRetries: opts.sdkMaxRetries ?? 0,
    abortSignal: signal,
    onError: () => {},
  })

  let content = ''
  let usage: LlmUsage | undefined
  const tools = new Map<string, { id: string; name: string; arguments: string; emitted: boolean }>()
  let streamError: unknown
  const emitTool = async (acc: { id: string; name: string; arguments: string; emitted: boolean }, force = false) => {
    if ((force || !acc.emitted) && acc.id && acc.name) {
      acc.emitted = true
      await chatOptions?.onToolDelta?.({ id: acc.id, name: acc.name, arguments: acc.arguments })
    }
  }

  try {
    for await (const part of result.fullStream) {
      if (signal?.aborted) throw new Error('cancelled')
      switch (part.type) {
        case 'reasoning-delta':
          if (part.text) await chatOptions?.onReasoningDelta?.(part.text)
          break
        case 'text-delta':
          if (part.text) { content += part.text; await chatOptions?.onDelta?.(part.text) }
          break
        case 'tool-input-start':
          tools.set(part.id, { id: part.id, name: part.toolName, arguments: '', emitted: false })
          break
        case 'tool-input-delta': {
          const acc = tools.get(part.id)
          if (acc) { acc.arguments += part.delta; await emitTool(acc, true) }
          break
        }
        case 'tool-input-end': {
          const acc = tools.get(part.id)
          if (acc) await emitTool(acc)
          break
        }
        case 'tool-call': {
          const args = part.input === undefined ? '{}' : typeof part.input === 'string' ? part.input : JSON.stringify(part.input)
          const acc = tools.get(part.toolCallId) ?? { id: part.toolCallId, name: part.toolName, arguments: args, emitted: false }
          acc.name ||= part.toolName
          acc.arguments ||= args
          tools.set(part.toolCallId, acc)
          await emitTool(acc)
          break
        }
        case 'finish-step':
          usage = toLlmUsage(part.usage) ?? usage
          break
        case 'finish':
          usage = toLlmUsage(part.totalUsage) ?? usage
          break
        case 'abort':
          throw new Error(!signal?.aborted && idleTimeoutMs > 0 ? `llm stream idle timeout after ${idleTimeoutMs}ms` : 'cancelled')
        case 'error':
          if (!(InvalidResponseDataError.isInstance(part.error) && /ended without a finish reason/i.test(part.error.message)) &&
            !TypeValidationError.isInstance(part.error)) {
            streamError = part.error
          }
          break
      }
      if (streamError !== undefined) break
    }
  } catch (error) {
    if (signal?.aborted) throw new Error('cancelled')
    throw error instanceof Error && /llm (?:request|stream idle) timeout/i.test(error.message)
      ? error
      : toLlmCallError(error)
  }

  if (signal?.aborted) throw new Error('cancelled')
  if (streamError !== undefined) throw toLlmCallError(streamError)

  const toolCalls: ToolCall[] = [...tools.values()]
    .filter((c) => c.name)
    .map((c) => ({ id: c.id || `call_${Math.random().toString(36).slice(2, 10)}`, name: c.name, arguments: c.arguments.trim() || '{}' }))
  return { content: content || null, toolCalls, ...(usage ? { usage } : {}) }
}

export class LlmService extends Service {
  private inFlight = 0

  constructor(ctx: Context) {
    super(ctx, 'llm')
    let attachedObs: ObservabilityPort | undefined
    let detachObs: (() => void) | undefined
    const bindObs = (obs: ObservabilityPort | undefined) => {
      if (!obs || obs === attachedObs) return
      detachObs?.()
      attachedObs = obs
      detachObs = obs.registerGauge('llm', () => ({ inFlight: this.inFlight }))
    }
    ctx.effect(() => {
      bindObs(getObservabilityPort(ctx))
      return () => {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }, 'llm.observability')
    ctx.inject(['observability'], (obsCtx) => {
      const obs = getObservabilityPort(obsCtx)
      bindObs(obs)
      return () => {
        if (attachedObs === obs) {
          detachObs?.()
          detachObs = undefined
          attachedObs = undefined
        }
      }
    })
  }

  get inFlightCount(): number {
    return this.inFlight
  }

  forConfig(config: LlmConfig): LlmClient {
    const ctx = this.ctx
    const protocol: Protocol = config.provider === 'anthropic' ? 'anthropic' : 'openai-compat'
    const recordMetric = (info: {
      ttftMs?: number
      totalMs?: number
      error?: boolean
      timeout?: boolean
      provider?: string
      model?: string
      inputTokens?: number
      outputTokens?: number
    }) => {
      try {
        getObservabilityPort(ctx)?.recordLlmMetric?.(info)
      } catch { /* observability optional */ }
    }
    return {
      chat: async (messages, tools = [], signal, options) => {
        const started = performance.now()
        let ttftMs: number | undefined
        // 本次 chat 是否已向调用方推送过增量（正文 / 推理 / 工具参数）。推送过就不能再静默重试，否则 UI 会重复渲染。
        let committed = false
        const markFirstToken = () => {
          committed = true
          if (ttftMs === undefined) ttftMs = performance.now() - started
        }
        const hasImage = protocol === 'openai-compat' && messages.some((m) => hasImageContent(m.content))
        const modelId = config.provider === 'deepseek' && hasImage ? DEEPSEEK_VISION_MODEL : config.model
        const firstByteTimeoutMs = resolveTimeoutMs(options?.firstByteTimeoutMs, getLlmEnvConfig().firstByteTimeoutMs)
        const model = createSdkModel(config, modelId, createFirstByteFetch(firstByteTimeoutMs))
        const maxOutputTokens = resolveAnthropicMaxOutputTokens(config)
        const providerOptions = buildSdkProviderOptions(config)
        const chatOptions: ChatOptions = {
          ...options,
          onDelta: async (text) => { markFirstToken(); await options?.onDelta?.(text) },
          onReasoningDelta: async (text) => { markFirstToken(); await options?.onReasoningDelta?.(text) },
          onToolDelta: async (call) => { markFirstToken(); await options?.onToolDelta?.(call) },
        }

        this.inFlight += 1
        try {
          const reply = await withLlmRetry(
            () => chatWithModel(model, messages, {
              protocol,
              tools,
              providerOptions,
              ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
              signal,
              chatOptions,
            }),
            {
              signal,
              maxRetries: options?.maxRetries,
              ...(options?.retryBaseDelayMs !== undefined ? { baseDelayMs: options.retryBaseDelayMs } : {}),
              ...(options?.retryMaxDelayMs !== undefined ? { maxDelayMs: options.retryMaxDelayMs } : {}),
              canRetry: () => !committed,
              ...(options?.onRetry ? { onRetry: options.onRetry } : {}),
            },
          )
          recordMetric({
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            totalMs: performance.now() - started,
            provider: config.provider,
            model: modelId,
            ...(reply.usage?.inputTokens !== undefined ? { inputTokens: reply.usage.inputTokens } : {}),
            ...(reply.usage?.outputTokens !== undefined ? { outputTokens: reply.usage.outputTokens } : {}),
          })
          return reply
        } catch (error) {
          const msg = String(error instanceof Error ? error.message : error)
          const isTimeout = /timeout/i.test(msg)
          const isCancelled = !isTimeout && (/cancelled|AbortError|aborted/i.test(msg) || Boolean(signal?.aborted))
          recordMetric({
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            totalMs: performance.now() - started,
            provider: config.provider,
            model: modelId,
            ...(isCancelled ? {} : { error: true }),
            ...(isTimeout ? { timeout: true } : {}),
          })
          throw error
        } finally {
          this.inFlight = Math.max(0, this.inFlight - 1)
        }
      },
    }
  }
}

export const name = 'llm'
export const inject = [] as const
export function apply(ctx: Context) { new LlmService(ctx) }
