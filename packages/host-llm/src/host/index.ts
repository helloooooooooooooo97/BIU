import { Service, type Context } from 'cordis'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createDeepSeek } from '@ai-sdk/deepseek'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  APICallError,
  InvalidResponseDataError,
  TypeValidationError,
  generateText,
  jsonSchema,
  streamText,
  tool,
  type FilePart,
  type JSONSchema7,
  type JSONValue,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type TextPart,
  type ToolCallPart,
  type ToolResultPart,
  type ToolSet,
} from 'ai'

type ToolResultOutput = ToolResultPart['output']
type JsonObject = { [key: string]: JSONValue | undefined }

export type ChatProvider = 'deepseek' | 'openai' | 'anthropic'

export interface LlmConfig {
  provider: ChatProvider
  apiKey: string
  model: string
  /**
   * 可选自定义 API 根地址（官方 / 中转站 / 本地）。
   * openai-compat：拼 `/chat/completions`；anthropic：拼 `/messages`。
   * 也可直接传入已含后缀的完整 URL。
   */
  baseUrl?: string
  /** DeepSeek V4 / Claude 扩展思考：显式开关，避免上游默认开思考把页面卡死。 */
  thinking?: 'enabled' | 'disabled'
  reasoningEffort?: 'high' | 'max'
}

export function attachProviderOptions(
  body: Record<string, unknown>,
  config: LlmConfig,
  protocol: 'openai-compat' | 'anthropic',
) {
  if (protocol === 'anthropic') {
    if (config.thinking === 'enabled') {
      body.thinking = { type: 'enabled', budget_tokens: 10_000 }
    } else if (config.thinking === 'disabled') {
      body.thinking = { type: 'disabled' }
    }
    return
  }
  if (config.thinking === 'disabled') {
    body.thinking = { type: 'disabled' }
    return
  }
  if (config.thinking === 'enabled') {
    body.thinking = { type: 'enabled' }
  }
  if (config.reasoningEffort === 'high' || config.reasoningEffort === 'max') {
    body.reasoning_effort = config.reasoningEffort
  }
}

/** 把用户配置的 baseUrl 解析成 chat.completions 完整地址。 */
export function resolveChatCompletionsUrl(baseUrl: string | undefined, provider: ChatProvider): string {
  if (baseUrl?.trim()) {
    const trimmed = baseUrl.trim().replace(/\/+$/, '')
    if (/\/chat\/completions$/i.test(trimmed)) return trimmed
    return `${trimmed}/chat/completions`
  }
  return provider === 'deepseek'
    ? 'https://api.deepseek.com/chat/completions'
    : 'https://api.openai.com/v1/chat/completions'
}

/** 把用户配置的 baseUrl 解析成 Anthropic messages 完整地址。 */
export function resolveAnthropicMessagesUrl(baseUrl: string | undefined): string {
  if (baseUrl?.trim()) {
    const trimmed = baseUrl.trim().replace(/\/+$/, '')
    if (/\/messages$/i.test(trimmed)) return trimmed
    return `${trimmed}/messages`
  }
  return 'https://api.anthropic.com/v1/messages'
}

/** OpenAI 兼容：列出模型的 GET 地址（…/models）。 */
export function resolveModelsListUrl(baseUrl: string | undefined, provider: ChatProvider): string {
  if (baseUrl?.trim()) {
    const trimmed = baseUrl.trim().replace(/\/+$/, '')
    if (/\/models$/i.test(trimmed)) return trimmed
    if (/\/chat\/completions$/i.test(trimmed)) return trimmed.replace(/\/chat\/completions$/i, '/models')
    return `${trimmed}/models`
  }
  return provider === 'deepseek' ? 'https://api.deepseek.com/models' : 'https://api.openai.com/v1/models'
}

function resolveSdkBaseUrl(config: LlmConfig): string {
  if (config.provider === 'anthropic') {
    return resolveAnthropicMessagesUrl(config.baseUrl).replace(/\/messages$/i, '')
  }
  return resolveChatCompletionsUrl(config.baseUrl, config.provider).replace(/\/chat\/completions$/i, '')
}

export const DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS = 120_000
export const DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS = 90_000
export const DEFAULT_LLM_PROBE_TIMEOUT_MS = 15_000

function resolveTimeoutMs(override: number | undefined, envKey: string, fallback: number): number {
  if (override !== undefined) {
    if (Number.isFinite(override) && override >= 0) return Math.floor(override)
    return fallback
  }
  const raw = process.env[envKey]
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed)
  }
  return fallback
}

function createTimeoutGuard(signal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const onAbort = () => {
    if (!controller.signal.aborted) controller.abort(signal?.reason)
  }

  if (signal?.aborted) {
    controller.abort(signal.reason)
  } else {
    signal?.addEventListener('abort', onAbort, { once: true })
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timer = null
        timedOut = true
        if (!controller.signal.aborted) controller.abort(new Error(`llm timeout after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
    }
  }

  const cleanup = () => {
    if (timer != null) {
      clearTimeout(timer)
      timer = null
    }
    signal?.removeEventListener('abort', onAbort)
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup,
  }
}

function wrapStreamWithGuards(
  stream: ReadableStream<Uint8Array>,
  options: {
    signal?: AbortSignal
    idleTimeoutMs: number
    onIdleTimeout?: () => void
  },
): ReadableStream<Uint8Array> {
  const { signal, idleTimeoutMs, onIdleTimeout } = options
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let idleTimedOut = false
  let closed = false

  const clearIdleTimer = () => {
    if (idleTimer != null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  let onAbort: (() => void) | null = null
  const cleanup = () => {
    closed = true
    clearIdleTimer()
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort)
      onAbort = null
    }
    try {
      reader?.releaseLock()
    } catch {
      /* already released */
    }
    reader = null
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal?.aborted) {
        closed = true
        controller.error(new Error('cancelled'))
        return
      }
      reader = stream.getReader()
      onAbort = () => {
        if (closed) return
        const currentReader = reader
        cleanup()
        void currentReader?.cancel().catch(() => undefined)
        try {
          controller.error(new Error('cancelled'))
        } catch {
          /* already errored or closed */
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    },
    async pull(controller) {
      if (closed || !reader) return
      if (signal?.aborted) {
        const currentReader = reader
        cleanup()
        void currentReader.cancel().catch(() => undefined)
        controller.error(new Error('cancelled'))
        return
      }
      if (idleTimeoutMs > 0) {
        clearIdleTimer()
        idleTimer = setTimeout(() => {
          idleTimer = null
          if (closed) return
          idleTimedOut = true
          onIdleTimeout?.()
          const currentReader = reader
          cleanup()
          void currentReader?.cancel().catch(() => undefined)
          try {
            controller.error(new Error(`llm stream idle timeout after ${idleTimeoutMs}ms`))
          } catch {
            /* already errored or closed */
          }
        }, idleTimeoutMs)
        idleTimer.unref?.()
      }
      try {
        const { done, value } = await reader.read()
        clearIdleTimer()
        if (closed) return
        if (idleTimedOut) {
          cleanup()
          controller.error(new Error(`llm stream idle timeout after ${idleTimeoutMs}ms`))
          return
        }
        if (signal?.aborted) {
          cleanup()
          controller.error(new Error('cancelled'))
          return
        }
        if (done) {
          cleanup()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        clearIdleTimer()
        if (closed) return
        cleanup()
        if (idleTimedOut) {
          controller.error(new Error(`llm stream idle timeout after ${idleTimeoutMs}ms`))
          return
        }
        if (signal?.aborted) {
          controller.error(new Error('cancelled'))
          return
        }
        controller.error(error)
      }
    },
    cancel(reason) {
      const currentReader = reader
      cleanup()
      return currentReader?.cancel(reason).catch(() => undefined)
    },
  })
}

interface GuardedFetchState {
  firstByteTimedOut: boolean
  idleTimedOut: boolean
}

function normalizeAnthropicSseChunk(
  chunk: Uint8Array,
  decoder: TextDecoder,
  encoder: TextEncoder,
  startedBlocks: Set<number>,
): Uint8Array {
  const text = decoder.decode(chunk, { stream: true })
  if (!text.includes('content_block_')) return chunk
  const normalized = text.replace(/^data:\s*(\{[^\r\n]+\})/gm, (full, rawJson: string) => {
    try {
      const evt = JSON.parse(rawJson) as { type?: string; index?: number; delta?: { type?: string } }
      if (evt.type === 'content_block_start') {
        const index = typeof evt.index === 'number' ? evt.index : 0
        startedBlocks.add(index)
        return evt.index === undefined ? `data: ${JSON.stringify({ ...evt, index })}` : full
      }
      if (evt.type === 'content_block_stop') {
        const index = typeof evt.index === 'number' ? evt.index : 0
        return evt.index === undefined ? `data: ${JSON.stringify({ ...evt, index })}` : full
      }
      if (evt.type === 'content_block_delta') {
        const index = typeof evt.index === 'number' ? evt.index : 0
        const eventLine = evt.index === undefined ? `data: ${JSON.stringify({ ...evt, index })}` : full
        if (!startedBlocks.has(index)) {
          startedBlocks.add(index)
          const deltaType = evt.delta?.type
          if (deltaType === 'text_delta' || deltaType === 'thinking_delta') {
            const startBlock =
              deltaType === 'thinking_delta' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' }
            const startEvt = { type: 'content_block_start', index, content_block: startBlock }
            return `data: ${JSON.stringify(startEvt)}\n\n${eventLine}`
          }
        }
        return eventLine
      }
    } catch {
      /* pass through unchanged */
    }
    return full
  })
  return normalized === text ? chunk : encoder.encode(normalized)
}

function createGuardedFetch(options: {
  signal?: AbortSignal
  firstByteTimeoutMs: number
  idleTimeoutMs: number
  provider?: ChatProvider
}): { fetch: typeof fetch; state: GuardedFetchState } {
  const state: GuardedFetchState = { firstByteTimedOut: false, idleTimedOut: false }
  const guardedFetch: typeof fetch = async (input, init) => {
    const requestSignal = init?.signal ?? options.signal
    const guard = createTimeoutGuard(requestSignal, options.firstByteTimeoutMs)
    let res: Response
    try {
      res = await globalThis.fetch(input, { ...init, signal: guard.signal })
    } catch (error) {
      if (guard.isTimedOut()) {
        state.firstByteTimedOut = true
        throw new APICallError({
          message: `llm request timeout after ${options.firstByteTimeoutMs}ms`,
          url: typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          requestBodyValues: undefined,
          isRetryable: false,
          cause: error,
        })
      }
      if (options.signal?.aborted || requestSignal?.aborted) {
        throw new Error('cancelled')
      }
      throw error
    } finally {
      guard.cleanup()
    }

    if (res.ok && res.body) {
      let body: ReadableStream<Uint8Array> = res.body
      if (options.idleTimeoutMs > 0 || options.signal) {
        body = wrapStreamWithGuards(body, {
          signal: options.signal,
          idleTimeoutMs: options.idleTimeoutMs,
          onIdleTimeout: () => {
            state.idleTimedOut = true
          },
        })
      }
      if (options.provider === 'anthropic' && /text\/event-stream/i.test(res.headers.get('content-type') ?? '')) {
        const decoder = new TextDecoder()
        const encoder = new TextEncoder()
        const startedBlocks = new Set<number>()
        body = body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              controller.enqueue(normalizeAnthropicSseChunk(chunk, decoder, encoder, startedBlocks))
            },
          }),
        )
      }
      if (body !== res.body) {
        return new Response(body, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        })
      }
    }
    return res
  }
  return { fetch: guardedFetch, state }
}

function extractApiErrorDetail(error: unknown): string {
  if (APICallError.isInstance(error)) {
    if (error.responseBody) {
      try {
        const parsed = JSON.parse(error.responseBody) as { error?: { message?: string }; message?: string }
        if (parsed.error?.message) return parsed.error.message
        if (parsed.message) return parsed.message
      } catch {
        /* ignore non-JSON body */
      }
    }
    if (error.message && !/^Failed to process error response/i.test(error.message)) {
      return error.message
    }
    if (error.statusCode != null) return `HTTP ${error.statusCode}`
  }
  return error instanceof Error ? error.message : String(error)
}

export type LlmProbeResult =
  | { ok: true; latencyMs: number; detail: string }
  | { ok: false; latencyMs: number; detail: string }

/**
 * 轻量连通性探测：优先 GET /models；失败则通过 AI SDK 发一条极短非流式 chat。
 * Anthropic 走一条 maxOutputTokens=1 的 Messages 请求。
 */
export async function probeLlmConnection(
  config: LlmConfig,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<LlmProbeResult> {
  const started = Date.now()
  const apiKey = config.apiKey?.trim() || ''
  if (!apiKey) {
    return { ok: false, latencyMs: 0, detail: '未配置 API Key' }
  }

  const timeoutMs = resolveTimeoutMs(opts?.timeoutMs, 'BIU_LLM_PROBE_TIMEOUT_MS', DEFAULT_LLM_PROBE_TIMEOUT_MS)
  const guard = createTimeoutGuard(opts?.signal, timeoutMs)
  const dynamicFetch: typeof fetch = (input, init) => globalThis.fetch(input, init)

  try {
    if (config.provider === 'anthropic') {
      const modelId = config.model || 'claude-3-5-haiku-20241022'
      const model = createSdkModel({ ...config, apiKey, model: modelId }, modelId, dynamicFetch)
      await generateText({
        model,
        prompt: 'ping',
        maxOutputTokens: 1,
        maxRetries: 0,
        abortSignal: guard.signal,
      })
      const latencyMs = Date.now() - started
      return { ok: true, latencyMs, detail: `Anthropic Messages · ${latencyMs}ms` }
    }

    // OpenAI 兼容：先试 /models
    const modelsUrl = resolveModelsListUrl(config.baseUrl, config.provider)
    const listRes = await globalThis.fetch(modelsUrl, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: guard.signal,
    })
    if (listRes.ok) {
      const latencyMs = Date.now() - started
      let count = 0
      try {
        const body = (await listRes.json()) as { data?: unknown[] }
        if (Array.isArray(body.data)) count = body.data.length
      } catch {
        /* ignore */
      }
      return {
        ok: true,
        latencyMs,
        detail: count > 0 ? `GET /models · ${count} 个模型 · ${latencyMs}ms` : `GET /models · ${latencyMs}ms`,
      }
    }

    // /models 不可用时回退非流式 chat/completions（经 AI SDK generateText）
    const modelId = config.model || 'gpt-4o-mini'
    const model = createSdkModel({ ...config, apiKey, model: modelId }, modelId, dynamicFetch)
    try {
      await generateText({
        model,
        prompt: 'ping',
        maxOutputTokens: 1,
        maxRetries: 0,
        abortSignal: guard.signal,
      })
      const latencyMs = Date.now() - started
      return { ok: true, latencyMs, detail: `chat/completions · ${latencyMs}ms` }
    } catch (error) {
      if (guard.isTimedOut()) {
        return { ok: false, latencyMs: Date.now() - started, detail: `probe timeout after ${timeoutMs}ms` }
      }
      const latencyMs = Date.now() - started
      const detail = `${extractApiErrorDetail(error)}（/models → ${listRes.status}）`
      return { ok: false, latencyMs, detail }
    }
  } catch (error) {
    const latencyMs = Date.now() - started
    if (guard.isTimedOut()) {
      return {
        ok: false,
        latencyMs,
        detail: `probe timeout after ${timeoutMs}ms`,
      }
    }
    return {
      ok: false,
      latencyMs,
      detail: extractApiErrorDetail(error),
    }
  } finally {
    guard.cleanup()
  }
}

/** DeepSeek 视觉模型：检测到图片输入时自动路由到它。 */
export const DEEPSEEK_VISION_MODEL = 'deepseek-v4-flash-vision-exp'

/** 多模态内容块：文本 或 图片（data URL / http URL）。 */
export type LlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export type LlmMessageContent = string | LlmContentPart[] | null

export interface LlmMessage {
  role: string
  content?: LlmMessageContent
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

/** 视觉模型认 png/jpeg/gif/webp。svg+xml、bmp、裸 http 相对路径都会被 DeepSeek 打回 unsupported image。 */
const VISION_DATA_URL = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i
const IMAGE_DATA_URL_PARTS = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i

export function isVisionImageUrl(url: string): boolean {
  return VISION_DATA_URL.test(String(url ?? '').trim())
}

/** 若消息 content 含图片块则返回 true（用于触发视觉模型路由）。 */
export function hasImageContent(content: LlmMessageContent | undefined): boolean {
  if (typeof content !== 'object' || !Array.isArray(content)) return false
  return content.some((part) => part.type === 'image_url' && isVisionImageUrl(part.image_url.url))
}

function textFromContent(content: LlmMessageContent | undefined): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : String(content)
  return content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
}

function imagePartsFromContent(content: LlmMessageContent | undefined): LlmContentPart[] {
  if (!Array.isArray(content)) return []
  return content.filter(
    (part): part is { type: 'image_url'; image_url: { url: string } } =>
      part.type === 'image_url' && isVisionImageUrl(part.image_url.url),
  )
}

function dropUnsupportedImages(content: LlmMessageContent | undefined): LlmMessageContent | undefined {
  if (!Array.isArray(content)) return content
  return content.filter((part) => part.type !== 'image_url' || isVisionImageUrl(part.image_url.url))
}

export function messagesHaveImages(messages: LlmMessage[]): boolean {
  return messages.some(
    (message) =>
      hasImageContent(message.content) ||
      (Array.isArray(message.content) && message.content.some((part) => part.type === 'image_url')),
  )
}

const OMITTED_USER_IMAGE = '（图片已省略：模型拒收该格式）'
const OMITTED_TOOL_IMAGE = '（工具图像已省略：模型拒收该格式）'

/**
 * Pi 同款：发给模型的投影里把图换成说明文字，原始会话日志不动。
 * 拒图后用这个再打一轮 / 后续回合，而不是把会话封死。
 */
export function omitImageContent(messages: LlmMessage[]): LlmMessage[] {
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message
    if (!message.content.some((part) => part.type === 'image_url')) return message
    const text = textFromContent(message.content)
    const note = message.role === 'tool' ? OMITTED_TOOL_IMAGE : OMITTED_USER_IMAGE
    return { ...message, content: text ? `${text}\n${note}` : note }
  })
}

export type LlmErrorKind = 'cancel' | 'images' | 'orphan-tools' | 'fatal'

/** 区分可恢复拒图 / 缺 tool result / 取消 / 其它致命错误。 */
export function classifyLlmError(error: unknown): LlmErrorKind {
  const detail = String(error)
  if (/cancelled|AbortError|aborted/i.test(detail)) return 'cancel'
  if (
    /unsupported image|invalid image|image format|uploaded an unsupported|messages\[\d+\](?:\.image|\[.image)/i.test(
      detail,
    )
  ) {
    return 'images'
  }
  if (/tool_calls[\s\S]*followed by tool|tool message|tool_call_id/i.test(detail)) return 'orphan-tools'
  return 'fatal'
}

/** DeepSeek：`.messages[N].image[K]` 指向 flatten 之后那条请求，不是事件 seq。 */
function parseRejectedImageSlot(error: unknown): { messageIndex: number; imageIndex: number } | null {
  const match = String(error).match(/messages\[(\d+)\](?:\.image\[(\d+)\])?/i)
  if (!match) return null
  const messageIndex = Number(match[1])
  if (!Number.isInteger(messageIndex) || messageIndex < 0) return null
  const imageIndex = match[2] != null ? Number(match[2]) : 0
  return { messageIndex, imageIndex: Number.isInteger(imageIndex) ? imageIndex : 0 }
}

export function messageEventSeqs(message: LlmMessage): number[] {
  const seqs = (message as { biuSeqs?: number[] }).biuSeqs
  return Array.isArray(seqs) ? seqs.filter((seq) => Number.isInteger(seq) && seq >= 0) : []
}

export function stampMessageSeqs(message: LlmMessage, seqs: number[]): LlmMessage {
  const unique = [...new Set(seqs.filter((seq) => Number.isInteger(seq) && seq >= 0))]
  if (!unique.length) return message
  Object.defineProperty(message, 'biuSeqs', { value: unique, enumerable: false, configurable: true })
  return message
}

function copySeqs(from: LlmMessage, to: LlmMessage) {
  return stampMessageSeqs(to, messageEventSeqs(from))
}

function omitOneMessage(message: LlmMessage): LlmMessage {
  return copySeqs(message, omitImageContent([message])[0]!)
}

function messageHasImageUrl(message: LlmMessage | undefined) {
  return Array.isArray(message?.content) && message.content.some((part) => part.type === 'image_url')
}

function assistantText(message: LlmMessage) {
  return typeof message.content === 'string' ? message.content : textFromContent(message.content)
}

/**
 * Pi `_omitRecoveryAttempt`：只拿掉这次失败的 attempt，不翻旧历史。
 * 上一轮已经成功出过 assistant，那之前的请求都被接受过；这次被拒只可能是那之后新加的。
 */
function indicesAfterLastSuccessfulAssistant(messages: LlmMessage[]): number[] {
  let lastOk = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role !== 'assistant') continue
    if (assistantText(messages[index]!).startsWith('模型调用失败')) continue
    lastOk = index
    break
  }
  const out: number[] = []
  for (let index = lastOk + 1; index < messages.length; index += 1) {
    if (messageHasImageUrl(messages[index])) out.push(index)
  }
  return out
}

/**
 * 对齐 Pi：投影里省略这次失败 attempt，原始日志不动。
 * 图只从「上一轮成功 assistant 之后」拿掉；messages[N] 若落在这段增量里再收窄。
 */
export function omitRejectedImages(messages: LlmMessage[], error: unknown): { next: LlmMessage[]; seqs: number[] } {
  const delta = indicesAfterLastSuccessfulAssistant(messages)
  const slot = parseRejectedImageSlot(error)
  const { sources } = flattenToolImages(messages)
  const fromError = slot ? sources[slot.messageIndex] ?? [] : []
  const inDelta = new Set(delta)
  const narrowed = fromError.filter((index) => inDelta.has(index))
  const indices = narrowed.length ? narrowed : delta
  if (!indices.length) return { next: messages, seqs: [] }
  const hit = new Set(indices)
  const seqs = [...new Set(indices.flatMap((index) => messageEventSeqs(messages[index]!)))]
  const next = messages.map((message, index) => (hit.has(index) ? omitOneMessage(message) : message))
  return { next, seqs }
}

/**
 * Chat Completions 的 tool 角色只接受字符串。成熟做法：工具文本留在 tool，
 * 图像跟在该批 tool 消息之后的一条 user 多模态消息里（DeepSeek / GPT-4o 同款）。
 */
function flattenToolImages(messages: LlmMessage[]): { messages: LlmMessage[]; sources: number[][] } {
  const out: LlmMessage[] = []
  const sources: number[][] = []
  let pending: LlmContentPart[] = []
  let pendingFrom: number[] = []
  const flush = () => {
    if (!pending.length) return
    const imageUser: LlmMessage = {
      role: 'user',
      content: [{ type: 'text', text: '（工具返回的图像）' }, ...pending],
    }
    stampMessageSeqs(imageUser, pendingFrom.flatMap((index) => messageEventSeqs(messages[index]!)))
    out.push(imageUser)
    sources.push([...pendingFrom])
    pending = []
    pendingFrom = []
  }
  messages.forEach((message, index) => {
    if (message.role === 'tool') {
      const images = imagePartsFromContent(message.content)
      if (images.length || Array.isArray(message.content)) {
        const toolMsg = copySeqs(message, { ...message, content: textFromContent(message.content) })
        out.push(toolMsg)
        sources.push([index])
        if (images.length) pendingFrom.push(index)
        pending.push(...images)
        return
      }
      out.push(copySeqs(message, message))
      sources.push([index])
      return
    }
    flush()
    const next = copySeqs(message, { ...message, content: dropUnsupportedImages(message.content) })
    out.push(next)
    sources.push([index])
  })
  flush()
  return { messages: out, sources }
}

export function flattenToolImagesForChatCompletions(messages: LlmMessage[]): LlmMessage[] {
  return flattenToolImages(messages).messages
}

function parseImageUrl(url: string): { kind: 'base64'; mediaType: string; data: string } | { kind: 'url'; url: string } | null {
  const data = IMAGE_DATA_URL_PARTS.exec(url)
  if (data) {
    const mediaType = data[1]!.toLowerCase() === 'image/jpg' ? 'image/jpeg' : data[1]!.toLowerCase()
    return { kind: 'base64', mediaType, data: data[2]!.replace(/\s+/g, '') }
  }
  if (/^https?:\/\//i.test(url)) {
    return { kind: 'url', url }
  }
  return null
}

function anthropicImageBlock(url: string): Record<string, unknown> | null {
  const parsed = parseImageUrl(url)
  if (!parsed) return null
  if (parsed.kind === 'base64') {
    return {
      type: 'image',
      source: { type: 'base64', media_type: parsed.mediaType, data: parsed.data },
    }
  }
  return { type: 'image', source: { type: 'url', url: parsed.url } }
}

/** OpenAI image_url → Anthropic image / text 块；tool 角色包成 tool_result。 */
export function toAnthropicContent(
  content: LlmMessageContent | undefined,
  toolCallId?: string,
): unknown {
  let blocks: unknown
  if (typeof content === 'string' || content == null) {
    blocks = content ?? ''
  } else if (Array.isArray(content)) {
    const parts: Record<string, unknown>[] = []
    for (const part of content) {
      if (part.type === 'text') {
        if (part.text) parts.push({ type: 'text', text: part.text })
      } else if (part.type === 'image_url') {
        const image = anthropicImageBlock(part.image_url.url)
        if (image) parts.push(image)
      }
    }
    blocks = parts.length ? parts : ''
  } else {
    blocks = ''
  }
  if (!toolCallId) return blocks
  return [{ type: 'tool_result', tool_use_id: toolCallId, content: blocks }]
}

/** OpenAI/DeepSeek：带 tool_calls 时 content 宜为 null，空字符串可能导致后续回合拒答。 */
export function assistantContentForApi(text: string | undefined | null, hasToolCalls: boolean): string | null {
  if (hasToolCalls && !text) return null
  return text ?? null
}

export interface ToolCall {
  id: string
  name: string
  arguments: string
}

/** 对标 dsh：挂在 assistant/message 上的 provider usage（瘦字段）。 */
export interface LlmUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
}

export interface AssistantReply {
  content: string | null
  toolCalls: ToolCall[]
  usage?: LlmUsage
}

export interface ChatOptions {
  /** 文本 delta；agent-loop 用来即时 append `assistant/chunk`。 */
  onDelta?: (text: string) => void | Promise<void>
  /** 思考/reasoning delta（DeepSeek V4 `reasoning_content` 等）；不进最终 message。 */
  onReasoningDelta?: (text: string) => void | Promise<void>
  /** 工具调用增量（name 出现后就开始推，长参数不必等整段生成完）。 */
  onToolDelta?: (call: { id: string; name: string; arguments: string }) => void | Promise<void>
  /** 首包响应超时（ms，默认读 `BIU_LLM_FIRST_BYTE_TIMEOUT_MS` 或 120000；0 禁用）。 */
  firstByteTimeoutMs?: number
  /** 流式相邻分片空闲超时（ms，默认读 `BIU_LLM_STREAM_IDLE_TIMEOUT_MS` 或 90000；0 禁用）。 */
  idleTimeoutMs?: number
}

export interface LlmClient {
  chat(
    messages: LlmMessage[],
    tools?: unknown[],
    signal?: AbortSignal,
    options?: ChatOptions,
  ): Promise<AssistantReply>
}

export function parseProviderUsage(raw: unknown): LlmUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Record<string, unknown>
  const input = num(u.prompt_tokens ?? u.input_tokens ?? u.inputTokens)
  const output = num(u.completion_tokens ?? u.output_tokens ?? u.outputTokens)
  if (input == null && output == null) return undefined
  const total = num(u.total_tokens ?? u.totalTokens)
  const promptDetails =
    u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : undefined
  const inputDetails =
    u.inputTokenDetails && typeof u.inputTokenDetails === 'object'
      ? (u.inputTokenDetails as Record<string, unknown>)
      : undefined
  const cacheRead = num(
    u.prompt_cache_hit_tokens ??
      u.cache_read_input_tokens ??
      u.cacheReadTokens ??
      promptDetails?.cached_tokens ??
      inputDetails?.cacheReadTokens,
  )
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    ...(total != null ? { totalTokens: total } : {}),
    ...(cacheRead != null ? { cacheReadTokens: cacheRead } : {}),
  }
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function toLlmUsage(usage: LanguageModelUsage | undefined): LlmUsage | undefined {
  if (!usage) return undefined
  const input = num(usage.inputTokens)
  const output = num(usage.outputTokens)
  if (input == null && output == null) {
    return parseProviderUsage(usage.raw)
  }
  const total = num(usage.totalTokens)
  const raw = usage.raw && typeof usage.raw === 'object' ? (usage.raw as Record<string, unknown>) : undefined
  const rawDetails =
    raw?.prompt_tokens_details && typeof raw.prompt_tokens_details === 'object'
      ? (raw.prompt_tokens_details as Record<string, unknown>)
      : undefined
  const hasExplicitCache =
    raw != null &&
    ('prompt_cache_hit_tokens' in raw ||
      'cache_read_input_tokens' in raw ||
      'cacheReadTokens' in raw ||
      (rawDetails != null && 'cached_tokens' in rawDetails))
  const sdkCacheRead = num(usage.inputTokenDetails?.cacheReadTokens)
  const cacheRead = sdkCacheRead != null && (sdkCacheRead > 0 || hasExplicitCache) ? sdkCacheRead : undefined
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    ...(total != null ? { totalTokens: total } : {}),
    ...(cacheRead != null ? { cacheReadTokens: cacheRead } : {}),
  }
}

function convertOpenAiCompatUsage(
  usage:
    | {
        prompt_tokens?: number | null
        completion_tokens?: number | null
        total_tokens?: number | null
        prompt_tokens_details?: { cached_tokens?: number | null; cache_write_tokens?: number | null } | null
        completion_tokens_details?: { reasoning_tokens?: number | null } | null
        [key: string]: unknown
      }
    | null
    | undefined,
) {
  if (usage == null) {
    return {
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    }
  }
  const promptTokens = usage.prompt_tokens ?? 0
  const completionTokens = usage.completion_tokens ?? 0
  const rawCacheHit = usage.prompt_cache_hit_tokens
  const cacheReadTokens =
    usage.prompt_tokens_details?.cached_tokens ?? (typeof rawCacheHit === 'number' ? rawCacheHit : 0)
  const cacheWriteTokens = usage.prompt_tokens_details?.cache_write_tokens ?? undefined
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens ?? 0
  return {
    inputTokens: {
      total: promptTokens,
      noCache: Math.max(0, promptTokens - cacheReadTokens - (cacheWriteTokens ?? 0)),
      cacheRead: cacheReadTokens,
      cacheWrite: cacheWriteTokens,
    },
    outputTokens: {
      total: completionTokens,
      text: Math.max(0, completionTokens - reasoningTokens),
      reasoning: reasoningTokens,
    },
    raw: usage as JsonObject,
  }
}

function createSdkModel(config: LlmConfig, modelId: string, fetchFn: typeof fetch): LanguageModel {
  const baseURL = resolveSdkBaseUrl(config)
  if (config.provider === 'anthropic') {
    const anthropic = createAnthropic({
      apiKey: config.apiKey,
      baseURL,
      fetch: fetchFn,
    })
    return anthropic(modelId)
  }
  if (config.provider === 'deepseek') {
    const deepseek = createDeepSeek({
      apiKey: config.apiKey,
      baseURL,
      fetch: fetchFn,
    })
    return deepseek.chat(modelId)
  }
  const openaiCompat = createOpenAICompatible({
    name: 'openai',
    apiKey: config.apiKey,
    baseURL,
    includeUsage: true,
    fetch: fetchFn,
    supportedUrls: () => ({ 'image/*': [/^https?:\/\/.*/i] }),
    transformRequestBody: (args) => {
      attachProviderOptions(args, config, 'openai-compat')
      return args
    },
    convertUsage: convertOpenAiCompatUsage,
  })
  return openaiCompat.chatModel(modelId)
}

function buildSdkProviderOptions(
  config: LlmConfig,
): Parameters<typeof streamText>[0]['providerOptions'] {
  if (config.provider === 'anthropic') {
    if (config.thinking === 'enabled') {
      return { anthropic: { thinking: { type: 'enabled', budgetTokens: 10_000 } } }
    }
    if (config.thinking === 'disabled') {
      return { anthropic: { thinking: { type: 'disabled' } } }
    }
    return undefined
  }
  if (config.provider === 'deepseek') {
    if (config.thinking === 'disabled') {
      return { deepseek: { thinking: { type: 'disabled' } } }
    }
    const opts: JsonObject = {}
    if (config.thinking === 'enabled') {
      opts.thinking = { type: 'enabled' }
    }
    if (config.reasoningEffort === 'high' || config.reasoningEffort === 'max') {
      opts.reasoningEffort = config.reasoningEffort
    }
    return Object.keys(opts).length ? { deepseek: opts } : undefined
  }
  return undefined
}

function parseToolJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // 返回暂存原串，避免构造请求直接抛出
    return { _raw: text }
  }
}

function toSdkUserContent(content: LlmMessageContent | undefined): string | Array<TextPart | FilePart> {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : String(content)
  const parts: Array<TextPart | FilePart> = []
  for (const part of content) {
    if (part.type === 'text') {
      parts.push({ type: 'text', text: part.text })
    } else if (part.type === 'image_url') {
      const parsed = parseImageUrl(part.image_url.url)
      if (!parsed) continue
      if (parsed.kind === 'base64') {
        parts.push({ type: 'file', data: parsed.data, mediaType: parsed.mediaType })
      } else {
        parts.push({ type: 'file', data: new URL(parsed.url), mediaType: 'image/*' })
      }
    }
  }
  return parts.length ? parts : ''
}

function toSdkToolResultOutput(content: LlmMessageContent | undefined, protocol: 'openai-compat' | 'anthropic'): ToolResultOutput {
  if (protocol === 'anthropic' && Array.isArray(content)) {
    const items: Extract<ToolResultOutput, { type: 'content' }>['value'] = []
    for (const part of content) {
      if (part.type === 'text') {
        if (part.text) items.push({ type: 'text', text: part.text })
      } else if (part.type === 'image_url') {
        const parsed = parseImageUrl(part.image_url.url)
        if (!parsed) continue
        if (parsed.kind === 'base64') {
          items.push({
            type: 'file',
            data: { type: 'data', data: parsed.data },
            mediaType: parsed.mediaType,
          })
        } else {
          items.push({
            type: 'file',
            data: { type: 'url', url: new URL(parsed.url) },
            mediaType: 'image/*',
          })
        }
      }
    }
    if (items.length) return { type: 'content', value: items }
    return { type: 'text', value: '' }
  }
  return { type: 'text', value: textFromContent(content) }
}

function toSdkPrompt(
  messages: LlmMessage[],
  protocol: 'openai-compat' | 'anthropic',
): { instructions?: string; messages: ModelMessage[] } {
  const systemParts: string[] = []
  const out: ModelMessage[] = []
  const toolNameById = new Map<string, string>()
  let pendingToolResults: ToolResultPart[] = []

  const flushTools = () => {
    if (!pendingToolResults.length) return
    out.push({ role: 'tool', content: pendingToolResults })
    pendingToolResults = []
  }

  for (const m of messages) {
    if (m.role === 'system') {
      const text = textFromContent(m.content)
      if (text) systemParts.push(text)
      continue
    }
    if (m.role === 'tool') {
      const toolCallId = m.tool_call_id ?? ''
      const toolName = toolNameById.get(toolCallId) ?? 'unknown'
      pendingToolResults.push({
        type: 'tool-result',
        toolCallId,
        toolName,
        output: toSdkToolResultOutput(m.content, protocol),
      })
      continue
    }
    flushTools()
    if (m.role === 'assistant') {
      if (m.tool_calls?.length) {
        const parts: Array<TextPart | ToolCallPart> = []
        const text = textFromContent(m.content)
        if (text) parts.push({ type: 'text', text })
        for (const call of m.tool_calls) {
          toolNameById.set(call.id, call.function.name)
          parts.push({
            type: 'tool-call',
            toolCallId: call.id,
            toolName: call.function.name,
            input: parseToolJson(call.function.arguments),
          })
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
  return {
    ...(instructions ? { instructions } : {}),
    messages: out.length ? out : [{ role: 'user', content: '' }],
  }
}

function toSdkTools(tools: unknown[]): ToolSet | undefined {
  if (!tools.length) return undefined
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

interface StreamToolAcc {
  id: string
  name: string
  arguments: string
  emittedDelta: boolean
}

function isIgnorableStreamError(error: unknown): boolean {
  if (InvalidResponseDataError.isInstance(error) && /ended without a finish reason/i.test(error.message)) {
    return true
  }
  if (TypeValidationError.isInstance(error)) {
    return true
  }
  return false
}

async function consumeSdkStream(
  result: ReturnType<typeof streamText>,
  options: {
    onDelta?: (text: string) => void | Promise<void>
    onReasoningDelta?: (text: string) => void | Promise<void>
    onToolDelta?: (call: { id: string; name: string; arguments: string }) => void | Promise<void>
    signal?: AbortSignal
    fetchState?: GuardedFetchState
    firstByteTimeoutMs?: number
    idleTimeoutMs?: number
  },
): Promise<AssistantReply> {
  let content = ''
  let usage: LlmUsage | undefined
  const tools = new Map<string, StreamToolAcc>()
  let streamError: unknown

  try {
    for await (const part of result.fullStream) {
      if (options.signal?.aborted) throw new Error('cancelled')
      switch (part.type) {
        case 'reasoning-delta': {
          if (part.text) {
            await options.onReasoningDelta?.(part.text)
          }
          break
        }
        case 'text-delta': {
          if (part.text) {
            content += part.text
            await options.onDelta?.(part.text)
          }
          break
        }
        case 'tool-input-start': {
          const acc: StreamToolAcc = {
            id: part.id,
            name: part.toolName,
            arguments: '',
            emittedDelta: false,
          }
          tools.set(part.id, acc)
          break
        }
        case 'tool-input-delta': {
          const acc = tools.get(part.id)
          if (acc) {
            acc.arguments += part.delta
            acc.emittedDelta = true
            if (acc.id && acc.name) {
              await options.onToolDelta?.({ id: acc.id, name: acc.name, arguments: acc.arguments })
            }
          }
          break
        }
        case 'tool-input-end': {
          const acc = tools.get(part.id)
          if (acc && !acc.emittedDelta && acc.id && acc.name) {
            acc.emittedDelta = true
            await options.onToolDelta?.({ id: acc.id, name: acc.name, arguments: acc.arguments })
          }
          break
        }
        case 'tool-call': {
          const existing = tools.get(part.toolCallId)
          if (existing) {
            if (!existing.name) existing.name = part.toolName
            if (!existing.arguments && part.input !== undefined) {
              existing.arguments = typeof part.input === 'string' ? part.input : JSON.stringify(part.input)
            }
            if (!existing.emittedDelta && existing.id && existing.name) {
              existing.emittedDelta = true
              await options.onToolDelta?.({
                id: existing.id,
                name: existing.name,
                arguments: existing.arguments,
              })
            }
          } else {
            const args =
              part.input === undefined
                ? '{}'
                : typeof part.input === 'string'
                  ? part.input
                  : JSON.stringify(part.input)
            tools.set(part.toolCallId, {
              id: part.toolCallId,
              name: part.toolName,
              arguments: args,
              emittedDelta: true,
            })
            if (part.toolCallId && part.toolName) {
              await options.onToolDelta?.({ id: part.toolCallId, name: part.toolName, arguments: args })
            }
          }
          break
        }
        case 'finish-step': {
          const nextUsage = toLlmUsage(part.usage)
          if (nextUsage) usage = nextUsage
          break
        }
        case 'finish': {
          const nextUsage = toLlmUsage(part.totalUsage)
          if (nextUsage) usage = nextUsage
          break
        }
        case 'abort': {
          throw new Error('cancelled')
        }
        case 'error': {
          if (!isIgnorableStreamError(part.error)) {
            streamError = part.error
          }
          break
        }
      }
      if (streamError !== undefined) break
    }
  } catch (error) {
    if (options.fetchState?.idleTimedOut) {
      throw new Error(`llm stream idle timeout after ${options.idleTimeoutMs}ms`)
    }
    if (options.fetchState?.firstByteTimedOut) {
      throw new Error(`llm request timeout after ${options.firstByteTimeoutMs}ms`)
    }
    if (options.signal?.aborted) throw new Error('cancelled')
    throw new Error(extractApiErrorDetail(error))
  }

  if (options.fetchState?.idleTimedOut) {
    throw new Error(`llm stream idle timeout after ${options.idleTimeoutMs}ms`)
  }
  if (options.fetchState?.firstByteTimedOut) {
    throw new Error(`llm request timeout after ${options.firstByteTimeoutMs}ms`)
  }
  if (options.signal?.aborted) throw new Error('cancelled')
  if (streamError !== undefined) {
    const detail = extractApiErrorDetail(streamError)
    throw streamError instanceof Error && streamError.message === detail ? streamError : new Error(detail)
  }

  const toolCalls: ToolCall[] = [...tools.values()]
    .filter((call) => call.name)
    .map((call) => ({
      id: call.id || `call_${Math.random().toString(36).slice(2, 10)}`,
      name: call.name,
      arguments: call.arguments.trim() || '{}',
    }))

  return {
    content: content || null,
    toolCalls,
    ...(usage ? { usage } : {}),
  }
}

/** 解析 OpenAI/DeepSeek chat.completions SSE；经 Vercel AI SDK `@ai-sdk/openai-compatible` 解析流。 */
export async function consumeChatCompletionSse(
  stream: ReadableStream<Uint8Array>,
  options: {
    onDelta?: (text: string) => void | Promise<void>
    onReasoningDelta?: (text: string) => void | Promise<void>
    onToolDelta?: (call: { id: string; name: string; arguments: string }) => void | Promise<void>
    signal?: AbortSignal
    idleTimeoutMs?: number
  } = {},
): Promise<AssistantReply> {
  if (options.signal?.aborted) {
    void stream.cancel().catch(() => undefined)
    throw new Error('cancelled')
  }
  const idleTimeoutMs = resolveTimeoutMs(
    options.idleTimeoutMs,
    'BIU_LLM_STREAM_IDLE_TIMEOUT_MS',
    DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
  )
  const fetchState: GuardedFetchState = { firstByteTimedOut: false, idleTimedOut: false }
  const wrapped = wrapStreamWithGuards(stream, {
    signal: options.signal,
    idleTimeoutMs,
    onIdleTimeout: () => {
      fetchState.idleTimedOut = true
    },
  })
  const mockFetch: typeof fetch = async () =>
    new Response(wrapped, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })

  const compat = createOpenAICompatible({
    name: 'openai',
    baseURL: 'https://sse.local/v1',
    includeUsage: true,
    fetch: mockFetch,
    convertUsage: convertOpenAiCompatUsage,
  })
  const result = streamText({
    model: compat.chatModel('compat'),
    prompt: 'stream',
    maxRetries: 0,
    abortSignal: options.signal,
    onError: () => {},
  })

  return consumeSdkStream(result, {
    onDelta: options.onDelta,
    onReasoningDelta: options.onReasoningDelta,
    onToolDelta: options.onToolDelta,
    signal: options.signal,
    fetchState,
    idleTimeoutMs,
  })
}

class SdkLlmClient implements LlmClient {
  constructor(private config: LlmConfig) {}

  async chat(
    messages: LlmMessage[],
    tools: unknown[] = [],
    signal?: AbortSignal,
    options?: ChatOptions,
  ): Promise<AssistantReply> {
    if (signal?.aborted) throw new Error('cancelled')

    const protocol: 'openai-compat' | 'anthropic' =
      this.config.provider === 'anthropic' ? 'anthropic' : 'openai-compat'
    const normalizedMessages =
      protocol === 'openai-compat' ? flattenToolImagesForChatCompletions(messages) : messages
    // 仅 deepseek provider 支持自动路由到视觉模型；openai/anthropic 保持配置原状。
    const hasImage = protocol === 'openai-compat' && normalizedMessages.some((m) => hasImageContent(m.content))
    const modelId =
      this.config.provider === 'deepseek' && hasImage ? DEEPSEEK_VISION_MODEL : this.config.model

    const firstByteTimeoutMs = resolveTimeoutMs(
      options?.firstByteTimeoutMs,
      'BIU_LLM_FIRST_BYTE_TIMEOUT_MS',
      DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS,
    )
    const idleTimeoutMs = resolveTimeoutMs(
      options?.idleTimeoutMs,
      'BIU_LLM_STREAM_IDLE_TIMEOUT_MS',
      DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
    )

    const { fetch: guardedFetch, state: fetchState } = createGuardedFetch({
      signal,
      firstByteTimeoutMs,
      idleTimeoutMs,
      provider: this.config.provider,
    })

    const model = createSdkModel(this.config, modelId, guardedFetch)
    const prompt = toSdkPrompt(normalizedMessages, protocol)
    const toolSet = toSdkTools(tools)
    const providerOptions = buildSdkProviderOptions(this.config)

    const result = streamText({
      model,
      ...(prompt.instructions ? { instructions: prompt.instructions } : {}),
      messages: prompt.messages,
      ...(toolSet ? { tools: toolSet, toolChoice: 'auto' as const } : {}),
      ...(protocol === 'anthropic' ? { maxOutputTokens: 4096 } : {}),
      ...(providerOptions ? { providerOptions } : {}),
      abortSignal: signal,
      onError: () => {},
    })

    return consumeSdkStream(result, {
      onDelta: options?.onDelta,
      onReasoningDelta: options?.onReasoningDelta,
      onToolDelta: options?.onToolDelta,
      signal,
      fetchState,
      firstByteTimeoutMs,
      idleTimeoutMs,
    })
  }
}

interface LlmObservabilityPort {
  recordLlmMetric?(info: { ttftMs?: number; totalMs?: number; error?: boolean; timeout?: boolean }): void
}

function getLlmObservabilityPort(ctx: Context): LlmObservabilityPort | undefined {
  try {
    return ctx.get('observability' as never) as LlmObservabilityPort | undefined
  } catch {
    return undefined
  }
}

export class LlmService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  forConfig(config: LlmConfig): LlmClient {
    const ctx = this.ctx
    const client = new SdkLlmClient(config)
    return {
      chat: async (messages, tools = [], signal, options) => {
        const started = performance.now()
        let ttftMs: number | undefined
        const markFirstToken = () => {
          if (ttftMs === undefined) ttftMs = performance.now() - started
        }
        ctx.emit('llm/request', { model: config.model, provider: config.provider })
        try {
          const reply = await client.chat(messages, tools, signal, {
            onDelta: async (text) => {
              markFirstToken()
              ctx.emit('llm/stream', { text })
              await options?.onDelta?.(text)
            },
            onReasoningDelta: options?.onReasoningDelta
              ? async (text) => {
                  markFirstToken()
                  await options.onReasoningDelta?.(text)
                }
              : () => {
                  markFirstToken()
                },
            onToolDelta: options?.onToolDelta
              ? async (call) => {
                  markFirstToken()
                  await options.onToolDelta?.(call)
                }
              : () => {
                  markFirstToken()
                },
            ...(options?.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
            ...(options?.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
          })
          getLlmObservabilityPort(ctx)?.recordLlmMetric?.({
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            totalMs: performance.now() - started,
          })
          return reply
        } catch (error) {
          const msg = String(error instanceof Error ? error.message : error)
          const isTimeout = /timeout/i.test(msg)
          const isCancelled = !isTimeout && (/cancelled|AbortError|aborted/i.test(msg) || Boolean(signal?.aborted))
          getLlmObservabilityPort(ctx)?.recordLlmMetric?.({
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            totalMs: performance.now() - started,
            ...(isCancelled ? {} : { error: true }),
            ...(isTimeout ? { timeout: true } : {}),
          })
          throw error
        }
      },
    }
  }
}

export const name = 'llm'
export const inject = [] as const

export function apply(ctx: Context) {
  new LlmService(ctx)
}
