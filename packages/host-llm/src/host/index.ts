import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Service, type Context } from 'cordis'
import { getObservabilityPort, type ObservabilityPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createDeepSeek } from '@ai-sdk/deepseek'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  APICallError, InvalidResponseDataError, TypeValidationError,
  generateText, jsonSchema, streamText, tool,
  type FilePart, type JSONSchema7, type JSONValue, type LanguageModel, type LanguageModelUsage,
  type ModelMessage, type TextPart, type ToolCallPart, type ToolResultPart, type ToolSet,
} from 'ai'

type Protocol = 'openai-compat' | 'anthropic'
type ToolResultOutput = ToolResultPart['output']
type JsonObject = { [key: string]: JSONValue | undefined }

export type ChatProvider = 'deepseek' | 'openai' | 'anthropic'
export type LlmErrorKind = 'cancel' | 'images' | 'orphan-tools' | 'fatal'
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
}

export interface LlmClient {
  chat(messages: LlmMessage[], tools?: unknown[], signal?: AbortSignal, options?: ChatOptions): Promise<AssistantReply>
}

/** DeepSeek 视觉模型：检测到图片输入时自动路由到它。 */
export const DEEPSEEK_VISION_MODEL = 'deepseek-v4-flash-vision-exp'
export const DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS = 120_000
export const DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS = 90_000
export const DEFAULT_LLM_PROBE_TIMEOUT_MS = 15_000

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
  if (env.BIU_LLM_ALLOW_PRIVATE_URLS === '1') return false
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

function resolveTimeoutMs(override: number | undefined, envKey: string, fallback: number): number {
  const v = override ?? (process.env[envKey]?.trim() ? Number(process.env[envKey]) : undefined)
  return v !== undefined && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback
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

  const timeoutMs = resolveTimeoutMs(opts?.timeoutMs, 'BIU_LLM_PROBE_TIMEOUT_MS', DEFAULT_LLM_PROBE_TIMEOUT_MS)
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

export function classifyLlmError(error: unknown): LlmErrorKind {
  const detail = String(error)
  if (/cancelled|AbortError|aborted/i.test(detail)) return 'cancel'
  if (/unsupported image|invalid image|image format|uploaded an unsupported|messages\[\d+\](?:\.image|\[.image)/i.test(detail)) return 'images'
  if (/tool_calls[\s\S]*followed by tool|tool message|tool_call_id/i.test(detail)) return 'orphan-tools'
  return 'fatal'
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
    return { kind: 'base64', mediaType, data: data[2]!.replace(/\s+/g, '') }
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

function toSdkPrompt(messages: LlmMessage[], protocol: Protocol): { instructions?: string; messages: ModelMessage[] } {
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
  const instructions = systemParts.join('\n\n')
  return { ...(instructions ? { instructions } : {}), messages: out.length ? out : [{ role: 'user', content: '' }] }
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
  } = {},
): Promise<AssistantReply> {
  const { signal, chatOptions } = opts
  if (signal?.aborted) throw new Error('cancelled')

  const protocol: Protocol = opts.protocol ?? 'openai-compat'
  const normalized = protocol === 'openai-compat' ? flattenToolImagesForChatCompletions(messages) : messages
  const idleTimeoutMs = resolveTimeoutMs(chatOptions?.idleTimeoutMs, 'BIU_LLM_STREAM_IDLE_TIMEOUT_MS', DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS)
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
      : new Error(extractApiErrorDetail(error))
  }

  if (signal?.aborted) throw new Error('cancelled')
  if (streamError !== undefined) throw new Error(extractApiErrorDetail(streamError))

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
        const markFirstToken = () => { if (ttftMs === undefined) ttftMs = performance.now() - started }
        const hasImage = protocol === 'openai-compat' && messages.some((m) => hasImageContent(m.content))
        const modelId = config.provider === 'deepseek' && hasImage ? DEEPSEEK_VISION_MODEL : config.model
        const firstByteTimeoutMs = resolveTimeoutMs(options?.firstByteTimeoutMs, 'BIU_LLM_FIRST_BYTE_TIMEOUT_MS', DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS)
        const model = createSdkModel(config, modelId, createFirstByteFetch(firstByteTimeoutMs))
        const maxOutputTokens = resolveAnthropicMaxOutputTokens(config)

        this.inFlight += 1
        try {
          const reply = await chatWithModel(model, messages, {
            protocol,
            tools,
            providerOptions: buildSdkProviderOptions(config),
            ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
            signal,
            chatOptions: {
              ...options,
              onDelta: async (text) => { markFirstToken(); await options?.onDelta?.(text) },
              onReasoningDelta: async (text) => { markFirstToken(); await options?.onReasoningDelta?.(text) },
              onToolDelta: async (call) => { markFirstToken(); await options?.onToolDelta?.(call) },
            },
          })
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
