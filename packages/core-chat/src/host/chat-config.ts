import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { BoundedMap } from '@biu/web-client/cache'
import { dataDir, dataPath } from '@biu/host-storage/data-dir'
import {
  executeNativeOrFallback,
  insertOrIgnoreSql,
  placeholder,
  queryOneNativeOrFallback,
  upsertSql,
} from '@biu/host-storage/sql-portable'
import { getChatEnvConfig } from '@biu/host-runtime'
import { dataHome } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { isAgentToolMode, normalizeAgentMode, type AgentToolMode } from '@biu/host-tools'
import { normalizeSessionAcpConfig, type SessionAcpConfig, type SessionRecord, type SessionRuntime } from '@biu/types/session'
import {
  CHAT_PROVIDERS,
  LLM_ENDPOINT_PRESETS,
  LLM_MODEL_CATALOG,
  defaultModeValues,
  defaultModelFor,
  findEndpointPreset,
  hasKnob,
  inferModelCapabilities,
  normalizeBaseUrl,
  type ChatProvider,
  type ContextWindow,
  type LlmEndpointDef,
  type LlmModelDef,
  type ReasoningEffort,
  type SpeedMode,
  type ThinkingMode,
} from '../shared/model-catalog.ts'

const CLOUD_SESSION_SECRET_KEYS = new Set(['apikey', 'apikeys', 'authorization', 'xapikey'])

export function redactCloudSessionSecrets(record: SessionRecord): SessionRecord {
  const scrub = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(scrub)
    if (!value || typeof value !== 'object') return value
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replace(/[-_]/g, '')
      if (CLOUD_SESSION_SECRET_KEYS.has(normalized)) continue
      out[key] = scrub(child)
    }
    return out
  }
  return scrub(record) as SessionRecord
}

export const DEFAULT_PROVIDER: ChatProvider = 'deepseek'
export const DEFAULT_CHAT_SYSTEM_PROMPT_ZH =
  '你是控制台里的助手。需要时调用当前已注册的 tools；插件卸载后对应 tool 会消失。回答简洁。'
export const DEFAULT_CHAT_SYSTEM_PROMPT_EN =
  'You are an assistant in the BIU workspace. Call currently registered tools when needed; tools disappear when their plugins are unloaded. Keep answers concise.'
/** 当前选中入口 id；内置三家与 preset id 对齐，自定义入口为 custom-*。 */
export type EndpointId = string

export interface ChatConfig {
  /** 入口 id（官方 / 中转 / 自定义）；兼容旧值 deepseek|openai|anthropic。 */
  endpointId: EndpointId
  /**
   * 协议分流用的 provider（deepseek|openai|anthropic）。
   * 由入口决定；保留字段以兼容旧持久化与会话覆盖。
   */
  provider: ChatProvider
  /** 每个入口独立存一份 apiKey。 */
  apiKeys: Record<string, string>
  /** 用户覆盖的 baseUrl（未覆盖则用 preset / customEndpoints 默认）。 */
  baseUrls: Record<string, string>
  /** 用户自定义入口（中转站自建 URL 等）。 */
  customEndpoints: LlmEndpointDef[]
  /** 用户在某入口下追加的模型名。 */
  customModels: LlmModelDef[]
  /**
   * 探测失败 / 用户主动断开的入口：强制视为未配置，
   * 避免坏 Key（含环境变量）仍显示绿点并出现在模型下拉。
   */
  blockedEndpoints: string[]
  model: string
  systemPrompt: string
  agentMode: AgentToolMode
  /** 全局默认引用的代理模板 ID（归属于 /views/agents::<viewId> 或官方内置模板；未设时等价于 agentMode）。 */
  templateId?: string
  /** 极简模式下常驻额外工具（不含 minimal 底座与 live 调度工具） */
  extraTools: string[]
  /** 当前模型的思考开关；能思考的模型默认 enabled（对齐上游）。 */
  thinking: ThinkingMode
  reasoningEffort: ReasoningEffort
  contextWindow: ContextWindow
  speed: SpeedMode
  /** 按「入口::模型」记住档位，切模型时带回。 */
  modelPrefs: Record<
    string,
    { thinking?: ThinkingMode; reasoningEffort?: ReasoningEffort; contextWindow?: ContextWindow; speed?: SpeedMode }
  >
  /** 新建代理默认沿用的执行引擎（仅桌面端 ACP 生效）。 */
  defaultRuntime?: SessionRuntime
  /** 新建代理默认沿用的 ACP CLI 配置（不含 remoteSessionId）。 */
  defaultAcp?: SessionAcpConfig
}

export function stripAcpRemoteSessionId(raw: unknown): SessionAcpConfig | undefined {
  const normalized = normalizeSessionAcpConfig(raw)
  if (!normalized?.command) return undefined
  const { remoteSessionId: _drop, syncedEventSeq: _dropSeq, ...rest } = normalized
  return rest
}

export type ChatConfigPatch = Partial<{
  endpointId: string
  provider: ChatProvider
  apiKey: string
  model: string
  baseUrl: string
  systemPrompt: string
  agentMode: AgentToolMode
  templateId: string | null
  extraTools: string[]
  thinking: ThinkingMode
  reasoningEffort: ReasoningEffort
  contextWindow: ContextWindow
  speed: SpeedMode
  /** 按入口更新 key；空串 / null 清除 */
  setApiKey: Partial<Record<string, string | null>>
  /** 按入口覆盖 baseUrl；空串清除覆盖、回到 preset 默认 */
  setBaseUrl: Partial<Record<string, string | null>>
  defaultRuntime: SessionRuntime
  defaultAcp: SessionAcpConfig | null
  /** 追加自定义入口 */
  addEndpoint: {
    id?: string
    label: string
    baseUrl: string
    protocol?: 'openai-compat' | 'anthropic'
    provider?: ChatProvider
    note?: string
  }
  /** 追加模型到某入口 */
  addModel: { endpointId: string; model: string; label?: string; note?: string }
  removeCustomEndpoint: string
  removeCustomModel: string
}>

const ENC_PREFIX = 'enc:v1:'
const MAX_CACHED_MASTER_KEYS = 256
const cachedMasterKeys = new BoundedMap<string, Buffer>(MAX_CACHED_MASTER_KEYS)
const pendingMasterKeys = new Map<string, Promise<Buffer>>()
let ephemeralCloudMasterKey: Buffer | null = null

function isTestRuntimeEnv(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.VITEST) || env.NODE_ENV === 'test'
}

/**
 * Validates that cloud-mode chat secret encryption has an explicit key configured via
 * `BIU_CHAT_SECRET_KEY` or `BIU_SECRET_KEY`. Fails closed in non-test cloud runtimes so
 * pods never silently generate divergent pod-local keys or touch local disk.
 */
export function assertChatSecretKeyConfigured(
  env: Record<string, string | undefined> = process.env,
  opts?: { hostMode?: 'cloud' | 'desktop' },
): string | null {
  const configured = getChatEnvConfig(env).secretKey
  if (configured) return configured
  const isCloud = opts?.hostMode ? opts.hostMode === 'cloud' : getRuntimeCapabilities().isCloudMode
  if (isCloud && !isTestRuntimeEnv(env)) {
    throw new Error('BIU_CHAT_SECRET_KEY or BIU_SECRET_KEY is required in cloud mode')
  }
  return null
}

/** 异步预热/生成主密钥；请求路径先调此函数，避免后续加解密触发任何同步磁盘 I/O。 */
export async function ensureMasterSecretKey(home = dataHome()): Promise<Buffer> {
  const fromEnv = assertChatSecretKeyConfigured(process.env)
  if (fromEnv) return createHash('sha256').update(fromEnv).digest()
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    return (ephemeralCloudMasterKey ??= randomBytes(32))
  }
  const keyFile = dataPath(home, '.chat-secret-key')
  const cached = cachedMasterKeys.get(keyFile)
  if (cached) return cached
  const inflight = pendingMasterKeys.get(keyFile)
  if (inflight) return inflight
  const promise = (async () => {
    try {
      const hex = (await readFile(keyFile, 'utf8')).trim()
      if (hex.length >= 64) {
        const buf = Buffer.from(hex.slice(0, 64), 'hex')
        cachedMasterKeys.set(keyFile, buf)
        return buf
      }
    } catch {
      /* 密钥文件尚不存在，下面生成 */
    }
    await mkdir(dirname(keyFile), { recursive: true })
    const buf = randomBytes(32)
    await writeFile(keyFile, `${buf.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600 })
    cachedMasterKeys.set(keyFile, buf)
    return buf
  })().finally(() => {
    pendingMasterKeys.delete(keyFile)
  })
  pendingMasterKeys.set(keyFile, promise)
  return promise
}

/** 启动期与同步公开 API（encryptChatSecret/decryptChatSecret）兜底；缓存命中时零磁盘 I/O。 */
function masterSecretKey(home = dataHome()): Buffer {
  const fromEnv = assertChatSecretKeyConfigured(process.env)
  if (fromEnv) return createHash('sha256').update(fromEnv).digest()
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    return (ephemeralCloudMasterKey ??= randomBytes(32))
  }
  const keyFile = dataPath(home, '.chat-secret-key')
  const cached = cachedMasterKeys.get(keyFile)
  if (cached) return cached
  try {
    const hex = readFileSync(keyFile, 'utf8').trim()
    if (hex.length >= 64) {
      const buf = Buffer.from(hex.slice(0, 64), 'hex')
      cachedMasterKeys.set(keyFile, buf)
      return buf
    }
  } catch {
    /* 密钥文件尚不存在，下面生成 */
  }
  mkdirSync(dirname(keyFile), { recursive: true })
  const buf = randomBytes(32)
  writeFileSync(keyFile, `${buf.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600 })
  cachedMasterKeys.set(keyFile, buf)
  return buf
}

export function encryptChatSecret(plain: string, home = dataHome()): string {
  const trimmed = plain.trim()
  if (!trimmed) return ''
  const key = masterSecretKey(home)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${ENC_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`
}

export function decryptChatSecret(value: string, home = dataHome()): string {
  if (!value || !value.startsWith(ENC_PREFIX)) return ''
  const parts = value.slice(ENC_PREFIX.length).split(':')
  if (parts.length !== 3) return ''
  const key = masterSecretKey(home)
  try {
    const iv = Buffer.from(parts[0]!, 'hex')
    const tag = Buffer.from(parts[1]!, 'hex')
    const data = Buffer.from(parts[2]!, 'hex')
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    return ''
  }
}

export function normalizeChatAccountId(accountId = ''): string {
  return accountId.trim().replace(/[^a-zA-Z0-9_-]/g, '')
}

export function configPath(accountId = '') {
  const safeAccount = normalizeChatAccountId(accountId)
  return safeAccount
    ? dataPath(dataHome(), 'chat-config', `${safeAccount}.json`)
    : dataPath(dataHome(), 'chat-config.json')
}

function emptyKeys(): Record<string, string> {
  return { deepseek: '', openai: '', anthropic: '' }
}

export function defaults(): ChatConfig {
  const envKeys = emptyKeys()
  if (process.env.DEEPSEEK_API_KEY) envKeys.deepseek = process.env.DEEPSEEK_API_KEY
  if (process.env.OPENAI_API_KEY) envKeys.openai = process.env.OPENAI_API_KEY
  if (process.env.ANTHROPIC_API_KEY) envKeys.anthropic = process.env.ANTHROPIC_API_KEY
  const deepseek = Boolean(envKeys.deepseek)
  const openai = Boolean(envKeys.openai)
  const anthropic = Boolean(envKeys.anthropic)
  const provider: ChatProvider = deepseek ? 'deepseek' : openai ? 'openai' : anthropic ? 'anthropic' : 'deepseek'
  return {
    endpointId: provider,
    provider,
    apiKeys: envKeys,
    baseUrls: {},
    customEndpoints: [],
    customModels: [],
    blockedEndpoints: [],
    model:
      process.env.CHAT_MODEL ||
      (provider === 'openai' ? 'gpt-4o-mini' : provider === 'anthropic' ? 'claude-3-5-sonnet-20241022' : 'deepseek-v4-flash'),
    systemPrompt: DEFAULT_CHAT_SYSTEM_PROMPT_ZH,
    agentMode: 'standard',
    extraTools: [],
    thinking: 'disabled',
    reasoningEffort: 'max',
    contextWindow: '200k',
    speed: 'slow',
    modelPrefs: {},
  }
}

export function hint(key: string) {
  if (!key) return ''
  if (key.length <= 8) return '已配置'
  return `${key.slice(0, 3)}…${key.slice(-4)}`
}

export async function readPersistedFromSqlAsync(
  sql: SqlDriverPort,
  accountId = '',
): Promise<Partial<ChatConfig> | null> {
  const encryptAtRest = getRuntimeCapabilities().requireEncryptionKey
  if (encryptAtRest) await ensureMasterSecretKey()
  const p1 = placeholder(sql.dialect, 1)
  const key = normalizeChatAccountId(accountId)
  const row = await queryOneNativeOrFallback<{ config_json?: string }>(
    sql,
    `SELECT config_json FROM account_chat_configs WHERE account_id = ${p1}`,
    [key],
  )
  if (!row?.config_json) return null
  try {
    return cloudSafePersistedConfig(JSON.parse(row.config_json) as Partial<ChatConfig>, encryptAtRest)
  } catch {
    return null
  }
}

export async function writePersistedToSqlAsync(
  sql: SqlDriverPort,
  config: ChatConfig,
  accountId = '',
): Promise<void> {
  const encryptAtRest = getRuntimeCapabilities().requireEncryptionKey
  if (encryptAtRest) await ensureMasterSecretKey()
  const key = normalizeChatAccountId(accountId)
  const payload = JSON.stringify(persistedChatConfig(config, encryptAtRest))
  await executeNativeOrFallback(
    sql,
    upsertSql({
      table: 'account_chat_configs',
      columns: ['account_id', 'config_json', 'updated_at'],
      dialect: sql.dialect,
      conflictColumns: ['account_id'],
    }),
    [key, payload, Date.now()],
  )
}

/** 仅用于桌面端启动初始化及外部同步 ChatServicePort 首次冷读兜底；云端模式绝不读本地磁盘。 */
export function readPersistedSync(accountId = ''): Partial<ChatConfig> | null {
  if (!getRuntimeCapabilities().allowLocalDiskState) return null
  try {
    return cloudSafePersistedConfig(
      JSON.parse(readFileSync(configPath(accountId), 'utf8')) as Partial<ChatConfig>,
    )
  } catch {
    return null
  }
}

export async function readPersistedAsync(
  accountId = '',
  sqlDriver?: SqlDriverPort | null,
): Promise<Partial<ChatConfig> | null> {
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    if (!sqlDriver) return null
    return readPersistedFromSqlAsync(sqlDriver, accountId)
  }
  if (sqlDriver) {
    try {
      const fromSql = await readPersistedFromSqlAsync(sqlDriver, accountId)
      if (fromSql) return fromSql
    } catch {
      /* fall back to legacy desktop JSON file */
    }
  }
  try {
    const encryptAtRest = getRuntimeCapabilities().requireEncryptionKey
    if (encryptAtRest) await ensureMasterSecretKey()
    const raw = await readFile(configPath(accountId), 'utf8')
    const parsed = cloudSafePersistedConfig(JSON.parse(raw) as Partial<ChatConfig>, encryptAtRest)
    if (parsed && sqlDriver) {
      try {
        const key = normalizeChatAccountId(accountId)
        await executeNativeOrFallback(
          sqlDriver,
          insertOrIgnoreSql({
            table: 'account_chat_configs',
            columns: ['account_id', 'config_json', 'updated_at'],
            dialect: sqlDriver.dialect,
            conflictColumns: ['account_id'],
          }),
          [key, raw, Date.now()],
        )
      } catch {
        /* non-fatal: legacy desktop JSON file remains intact */
      }
    }
    return parsed
  } catch {
    return null
  }
}

export function cloudSafePersistedConfig(
  saved: (Partial<ChatConfig> & { encryptedApiKeys?: Record<string, string>; apiKey?: unknown }) | null,
  encryptAtRest = getRuntimeCapabilities().requireEncryptionKey,
): Partial<ChatConfig> | null {
  if (!saved || !encryptAtRest) return saved
  const decrypted: Record<string, string> = { ...emptyKeys() }
  if (saved.encryptedApiKeys && typeof saved.encryptedApiKeys === 'object') {
    for (const [id, raw] of Object.entries(saved.encryptedApiKeys)) {
      if (typeof raw !== 'string') continue
      const plain = decryptChatSecret(raw)
      if (plain) decrypted[id] = plain
    }
  }
  const safe = { ...saved, apiKeys: decrypted } as Partial<ChatConfig> & { apiKey?: unknown; encryptedApiKeys?: unknown }
  delete safe.apiKey
  delete safe.encryptedApiKeys
  return safe
}

export function persistedChatConfig(config: ChatConfig, encryptAtRest = getRuntimeCapabilities().requireEncryptionKey) {
  const encryptedApiKeys: Record<string, string> = {}
  if (encryptAtRest) {
    for (const [id, raw] of Object.entries(config.apiKeys)) {
      if (typeof raw === 'string' && raw.trim()) {
        encryptedApiKeys[id] = encryptChatSecret(raw.trim())
      }
    }
  }
  return {
    endpointId: config.endpointId,
    provider: config.provider,
    model: config.model,
    systemPrompt: config.systemPrompt,
    agentMode: config.agentMode,
    ...(config.templateId ? { templateId: config.templateId } : {}),
    extraTools: config.extraTools,
    thinking: config.thinking,
    reasoningEffort: config.reasoningEffort,
    contextWindow: config.contextWindow,
    speed: config.speed,
    modelPrefs: config.modelPrefs,
    ...(!encryptAtRest ? { apiKeys: config.apiKeys } : { encryptedApiKeys }),
    baseUrls: config.baseUrls,
    customEndpoints: config.customEndpoints,
    customModels: config.customModels,
    blockedEndpoints: config.blockedEndpoints,
    ...(config.defaultRuntime ? { defaultRuntime: config.defaultRuntime } : {}),
    ...(config.defaultAcp ? { defaultAcp: stripAcpRemoteSessionId(config.defaultAcp) } : {}),
  }
}

export async function writePersistedAsync(
  config: ChatConfig,
  accountId = '',
  sqlDriver?: SqlDriverPort | null,
): Promise<void> {
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    if (!sqlDriver) {
      throw new Error('SqlDriverPort is required to persist chat config in cloud mode')
    }
    await writePersistedToSqlAsync(sqlDriver, config, accountId)
    return
  }
  if (sqlDriver) {
    await writePersistedToSqlAsync(sqlDriver, config, accountId)
    return
  }
  const encryptAtRest = getRuntimeCapabilities().requireEncryptionKey
  if (encryptAtRest) await ensureMasterSecretKey()
  const path = configPath(accountId)
  const dir = dataDir(dataHome())
  await mkdir(dir, { recursive: true })
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(persistedChatConfig(config, encryptAtRest), null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
}

function parseAgentMode(value: unknown, fallback: AgentToolMode): AgentToolMode {
  return normalizeAgentMode(value, fallback)
}

function parseProvider(value: unknown): ChatProvider | null {
  return CHAT_PROVIDERS.includes(value as ChatProvider) ? (value as ChatProvider) : null
}

export function prefKey(endpointId: string, model: string) {
  return `${endpointId}::${model}`
}

function parseThinking(value: unknown): ThinkingMode | undefined {
  return value === 'enabled' || value === 'disabled' ? value : undefined
}

function parseEffort(value: unknown): ReasoningEffort | undefined {
  return value === 'high' || value === 'max' ? value : undefined
}

function parseContext(value: unknown): ContextWindow | undefined {
  return value === '200k' || value === '1m' ? value : undefined
}

function parseSpeed(value: unknown): SpeedMode | undefined {
  return value === 'fast' || value === 'slow' ? value : undefined
}

function mergeModelPrefs(saved: Partial<ChatConfig> | null): ChatConfig['modelPrefs'] {
  const out: ChatConfig['modelPrefs'] = {}
  if (!saved?.modelPrefs || typeof saved.modelPrefs !== 'object') return out
  for (const [key, raw] of Object.entries(saved.modelPrefs)) {
    if (!raw || typeof raw !== 'object') continue
    const thinking = parseThinking(raw.thinking)
    const reasoningEffort = parseEffort(raw.reasoningEffort)
    const contextWindow = parseContext((raw as { contextWindow?: unknown }).contextWindow)
    const speed = parseSpeed((raw as { speed?: unknown }).speed)
    if (thinking || reasoningEffort || contextWindow || speed) {
      out[key] = {
        ...(thinking ? { thinking } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(speed ? { speed } : {}),
      }
    }
  }
  return out
}

export function hydrateModelMode(config: ChatConfig) {
  const caps = inferModelCapabilities(config.model, config.provider)
  const saved = config.modelPrefs[prefKey(config.endpointId, config.model)]
  const defs = defaultModeValues(caps)
  config.thinking = saved?.thinking ?? defs.thinking
  config.reasoningEffort = saved?.reasoningEffort ?? defs.effort
  config.contextWindow = saved?.contextWindow ?? defs.context
  config.speed =
    saved?.speed ??
    (hasKnob(caps, 'speed') && config.thinking === 'disabled' ? 'fast' : defs.speed)
}

export function rememberModelPrefs(config: ChatConfig) {
  config.modelPrefs[prefKey(config.endpointId, config.model)] = {
    thinking: config.thinking,
    reasoningEffort: config.reasoningEffort,
    contextWindow: config.contextWindow,
    speed: config.speed,
  }
}

export function isLocalEndpoint(endpoint: LlmEndpointDef): boolean {
  return endpoint.group === 'local'
}

/** 取某个入口的持久化 key；环境变量始终优先（不会被磁盘文件覆盖 UI 清空）。 */
function keyFor(endpointId: string, saved: Partial<ChatConfig> | null): string {
  const envMap: Record<string, string | undefined> = {
    deepseek: process.env.DEEPSEEK_API_KEY,
    openai: process.env.OPENAI_API_KEY,
    anthropic: process.env.ANTHROPIC_API_KEY,
  }
  if (envMap[endpointId]) return envMap[endpointId]!
  const savedKeys = saved?.apiKeys
  if (savedKeys && typeof savedKeys === 'object' && typeof savedKeys[endpointId] === 'string') {
    const key = savedKeys[endpointId] || ''
    if (key.trim()) return key.trim()
  }
  // 老格式：单一 apiKey 迁移到 deepseek（或默认 provider 所在）
  const legacy = saved as unknown as { apiKey?: unknown; provider?: unknown } | null
  if (legacy && typeof legacy.apiKey === 'string' && legacy.apiKey.trim()) {
    const owner =
      legacy.provider && CHAT_PROVIDERS.includes(legacy.provider as ChatProvider)
        ? (legacy.provider as ChatProvider)
        : DEFAULT_PROVIDER
    if (endpointId === owner) return legacy.apiKey.trim()
  }
  return ''
}

function mergeCustomEndpoints(saved: Partial<ChatConfig> | null): LlmEndpointDef[] {
  if (!Array.isArray(saved?.customEndpoints)) return []
  const out: LlmEndpointDef[] = []
  for (const raw of saved.customEndpoints) {
    if (!raw || typeof raw !== 'object') continue
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const label = typeof raw.label === 'string' ? raw.label.trim() : ''
    const baseUrl = typeof raw.baseUrl === 'string' ? normalizeBaseUrl(raw.baseUrl) : ''
    if (!id || !label || !baseUrl) continue
    const protocol = raw.protocol === 'anthropic' ? 'anthropic' : 'openai-compat'
    const provider: ChatProvider =
      raw.provider === 'deepseek' || raw.provider === 'anthropic' || raw.provider === 'openai'
        ? raw.provider
        : protocol === 'anthropic'
          ? 'anthropic'
          : 'openai'
    out.push({
      id,
      label,
      group: 'custom',
      protocol,
      baseUrl,
      provider,
      note: typeof raw.note === 'string' ? raw.note : undefined,
      placeholder: typeof raw.placeholder === 'string' ? raw.placeholder : 'sk-…',
      builtin: false,
    })
  }
  return out
}

function mergeCustomModels(saved: Partial<ChatConfig> | null): LlmModelDef[] {
  if (!Array.isArray(saved?.customModels)) return []
  const out: LlmModelDef[] = []
  for (const raw of saved.customModels) {
    if (!raw || typeof raw !== 'object') continue
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const model = typeof raw.model === 'string' ? raw.model.trim() : ''
    const endpointId = typeof raw.endpointId === 'string' ? raw.endpointId.trim() : ''
    if (!id || !model || !endpointId) continue
    const provider: ChatProvider =
      raw.provider === 'deepseek' || raw.provider === 'openai' || raw.provider === 'anthropic'
        ? raw.provider
        : 'openai'
    out.push({
      id,
      label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : model,
      endpointId,
      provider,
      model,
      category: typeof raw.category === 'string' ? raw.category : 'custom',
      note: typeof raw.note === 'string' ? raw.note : undefined,
      builtin: false,
    })
  }
  return out
}

export function mergePersisted(base: ChatConfig, saved: Partial<ChatConfig> | null): ChatConfig {
  if (!saved) return base
  const customEndpoints = mergeCustomEndpoints(saved)
  const customModels = mergeCustomModels(saved)
  const apiKeys: Record<string, string> = { ...emptyKeys() }
  // 合并所有已知入口的 key
  const allEndpointIds = new Set<string>([
    ...CHAT_PROVIDERS,
    ...LLM_ENDPOINT_PRESETS.map((e) => e.id),
    ...customEndpoints.map((e) => e.id),
    ...(saved.apiKeys && typeof saved.apiKeys === 'object' ? Object.keys(saved.apiKeys) : []),
  ])
  for (const id of allEndpointIds) apiKeys[id] = keyFor(id, saved)

  const baseUrls: Record<string, string> = {}
  if (saved.baseUrls && typeof saved.baseUrls === 'object') {
    for (const [id, url] of Object.entries(saved.baseUrls)) {
      if (typeof url === 'string' && url.trim()) baseUrls[id] = normalizeBaseUrl(url)
    }
  }

  const endpointId =
    typeof saved.endpointId === 'string' && saved.endpointId.trim()
      ? saved.endpointId.trim()
      : parseProvider(saved.provider) ?? base.endpointId

  const endpoint =
    findEndpointPreset(endpointId) ??
    customEndpoints.find((e) => e.id === endpointId) ??
    findEndpointPreset(base.endpointId)

  const defaultRuntime: SessionRuntime | undefined =
    saved.defaultRuntime === 'acp' || saved.defaultRuntime === 'native' ? saved.defaultRuntime : undefined
  const defaultAcp = stripAcpRemoteSessionId(saved.defaultAcp)
  const templateId =
    typeof saved.templateId === 'string' && saved.templateId.trim()
      ? saved.templateId.trim().slice(0, 128)
      : undefined

  const next: ChatConfig = {
    endpointId,
    provider: endpoint?.provider ?? parseProvider(saved.provider) ?? base.provider,
    apiKeys,
    baseUrls,
    customEndpoints,
    customModels,
    blockedEndpoints: Array.isArray(saved.blockedEndpoints)
      ? [...new Set(saved.blockedEndpoints.map((id) => String(id).trim()).filter(Boolean))]
      : [],
    model: !process.env.CHAT_MODEL && typeof saved.model === 'string' && saved.model.trim() ? saved.model.trim() : base.model,
    systemPrompt: typeof saved.systemPrompt === 'string' ? saved.systemPrompt : base.systemPrompt,
    agentMode: parseAgentMode(saved.agentMode, base.agentMode),
    ...(templateId ? { templateId } : {}),
    extraTools: Array.isArray(saved.extraTools)
      ? [...new Set(saved.extraTools.map((name) => String(name).trim()).filter(Boolean))]
      : base.extraTools,
    thinking: parseThinking(saved.thinking) ?? base.thinking,
    reasoningEffort: parseEffort(saved.reasoningEffort) ?? base.reasoningEffort,
    contextWindow: parseContext(saved.contextWindow) ?? base.contextWindow,
    speed: parseSpeed(saved.speed) ?? base.speed,
    modelPrefs: mergeModelPrefs(saved),
    ...(defaultRuntime ? { defaultRuntime } : {}),
    ...(defaultAcp ? { defaultAcp } : {}),
  }
  hydrateModelMode(next)
  return next
}

export function allEndpoints(config: ChatConfig): LlmEndpointDef[] {
  const customIds = new Set(config.customEndpoints.map((e) => e.id))
  return [
    ...LLM_ENDPOINT_PRESETS.filter((e) => !customIds.has(e.id)),
    ...config.customEndpoints,
  ]
}

export function allModels(config: ChatConfig): LlmModelDef[] {
  const customIds = new Set(config.customModels.map((m) => m.id))
  return [
    ...LLM_MODEL_CATALOG.filter((m) => !customIds.has(m.id)),
    ...config.customModels,
  ]
}

export function resolveEndpoint(config: ChatConfig, endpointId: string): LlmEndpointDef | undefined {
  return allEndpoints(config).find((e) => e.id === endpointId)
}

export function effectiveBaseUrl(config: ChatConfig, endpoint: LlmEndpointDef): string {
  const override = config.baseUrls[endpoint.id]
  return override?.trim() ? normalizeBaseUrl(override) : endpoint.baseUrl
}

/** 入口是否已配置：有 Key，且未被探测失败拉黑。本地入口不自动算已接入。 */
export function endpointConfigured(config: ChatConfig, endpoint: LlmEndpointDef): boolean {
  if (config.blockedEndpoints.includes(endpoint.id)) return false
  return Boolean((config.apiKeys[endpoint.id] ?? '').trim())
}

export function unblockEndpoint(config: ChatConfig, id: string) {
  config.blockedEndpoints = config.blockedEndpoints.filter((x) => x !== id)
}

export function blockEndpoint(config: ChatConfig, id: string) {
  if (!config.blockedEndpoints.includes(id)) config.blockedEndpoints.push(id)
}

export function invalidateConfigEndpoint(config: ChatConfig, endpointId: string): boolean {
  const id = endpointId.trim()
  if (!id) return false
  blockEndpoint(config, id)
  if (config.endpointId === id) {
    const fallback =
      allEndpoints(config).find((ep) => ep.id !== id && endpointConfigured(config, ep)) ??
      findEndpointPreset(DEFAULT_PROVIDER)
    if (fallback) {
      config.endpointId = fallback.id
      config.provider = fallback.provider
      config.model =
        allModels(config).find((m) => m.endpointId === fallback.id)?.model ??
        defaultModelFor(fallback.provider)
    }
  }
  return true
}

export function markConfigEndpointReachable(
  config: ChatConfig,
  endpointId: string,
  opts?: { apiKey?: string; baseUrl?: string },
): boolean {
  const id = endpointId.trim()
  if (!id) return false
  unblockEndpoint(config, id)
  if (typeof opts?.apiKey === 'string' && opts.apiKey.trim()) {
    config.apiKeys[id] = opts.apiKey.trim()
  }
  if (typeof opts?.baseUrl === 'string' && opts.baseUrl.trim()) {
    config.baseUrls[id] = normalizeBaseUrl(opts.baseUrl)
  }
  return true
}

export function applyChatConfigPatch(config: ChatConfig, next: ChatConfigPatch): void {
  const beforeKey = prefKey(config.endpointId, config.model)
  rememberModelPrefs(config)
  if (typeof next.endpointId === 'string' && next.endpointId.trim()) {
    const id = next.endpointId.trim()
    const ep = resolveEndpoint(config, id)
    config.endpointId = id
    if (ep) config.provider = ep.provider
    // 未指定 model 时，切到该入口第一个模型
    if (typeof next.model !== 'string' || !next.model.trim()) {
      const first = allModels(config).find((m) => m.endpointId === id)
      if (first) config.model = first.model
      else if (ep) config.model = defaultModelFor(ep.provider)
    }
  } else if (next.provider) {
    config.provider = next.provider
    config.endpointId = next.provider
    if (typeof next.model !== 'string' || !next.model.trim()) {
      config.model = defaultModelFor(next.provider)
    }
  }
  if (typeof next.model === 'string' && next.model.trim()) config.model = next.model.trim()
  if (typeof next.systemPrompt === 'string') config.systemPrompt = next.systemPrompt
  if (typeof next.baseUrl === 'string' && next.baseUrl.trim()) {
    config.baseUrls[config.endpointId] = normalizeBaseUrl(next.baseUrl)
  }
  if (next.setApiKey && typeof next.setApiKey === 'object') {
    for (const [id, key] of Object.entries(next.setApiKey)) {
      // 空串 / null：清除 Key（测试失败或断开时用）
      if (key === null || key === '') {
        delete config.apiKeys[id]
        blockEndpoint(config, id)
      } else if (typeof key === 'string' && key.trim()) {
        config.apiKeys[id] = key.trim()
        unblockEndpoint(config, id)
      }
    }
  }
  if (next.setBaseUrl && typeof next.setBaseUrl === 'object') {
    for (const [id, url] of Object.entries(next.setBaseUrl)) {
      if (url === null || url === '') {
        delete config.baseUrls[id]
      } else if (typeof url === 'string' && url.trim()) {
        config.baseUrls[id] = normalizeBaseUrl(url)
      }
    }
  }
  // 兼容旧调用：单一 apiKey 写入当前入口
  if (typeof next.apiKey === 'string' && next.apiKey.trim()) {
    config.apiKeys[config.endpointId] = next.apiKey.trim()
    unblockEndpoint(config, config.endpointId)
  }
  if (next.addEndpoint && typeof next.addEndpoint === 'object') {
    const label = String(next.addEndpoint.label ?? '').trim()
    const baseUrl = normalizeBaseUrl(String(next.addEndpoint.baseUrl ?? ''))
    if (label && baseUrl) {
      const protocol = next.addEndpoint.protocol === 'anthropic' ? 'anthropic' : 'openai-compat'
      const provider: ChatProvider =
        next.addEndpoint.provider === 'deepseek' ||
        next.addEndpoint.provider === 'anthropic' ||
        next.addEndpoint.provider === 'openai'
          ? next.addEndpoint.provider
          : protocol === 'anthropic'
            ? 'anthropic'
            : 'openai'
      const id =
        (typeof next.addEndpoint.id === 'string' && next.addEndpoint.id.trim()) ||
        `custom-${Date.now().toString(36)}`
      const existing = config.customEndpoints.findIndex((e) => e.id === id)
      const def: LlmEndpointDef = {
        id,
        label,
        group: 'custom',
        protocol,
        baseUrl,
        provider,
        note: next.addEndpoint.note,
        placeholder: 'sk-…',
        builtin: false,
      }
      if (existing >= 0) config.customEndpoints[existing] = def
      else config.customEndpoints.push(def)
      config.endpointId = id
      config.provider = provider
      // 自定义入口默认挂一批常用模型名，避免下拉空空如也
      const hasModels = allModels(config).some((m) => m.endpointId === id)
      if (!hasModels) {
        const seeds = [
          'gpt-4o',
          'gpt-4o-mini',
          'gpt-4.1',
          'o3-mini',
          'claude-sonnet-4-20250514',
          'claude-opus-4-20250514',
          'gemini-2.5-pro',
          'deepseek-chat',
          'deepseek-reasoner',
        ]
        for (const modelName of seeds) {
          config.customModels.push({
            id: `custom-model-${id}-${modelName}`.replace(/[^a-zA-Z0-9._:-]+/g, '-'),
            label: modelName,
            endpointId: id,
            provider,
            model: modelName,
            category: 'custom',
            builtin: false,
          })
        }
        config.model = seeds[0]!
      }
    }
  }
  if (next.addModel && typeof next.addModel === 'object') {
    const endpointId = String(next.addModel.endpointId ?? '').trim()
    const model = String(next.addModel.model ?? '').trim()
    if (endpointId && model) {
      const ep = resolveEndpoint(config, endpointId)
      const provider = ep?.provider ?? 'openai'
      const id = `custom-model-${endpointId}-${model}`.replace(/[^a-zA-Z0-9._:-]+/g, '-')
      const def: LlmModelDef = {
        id,
        label: (next.addModel.label ?? model).trim() || model,
        endpointId,
        provider,
        model,
        category: 'custom',
        note: next.addModel.note,
        builtin: false,
      }
      const existing = config.customModels.findIndex(
        (m) => m.id === id || (m.endpointId === endpointId && m.model === model),
      )
      if (existing >= 0) config.customModels[existing] = def
      else config.customModels.push(def)
      config.endpointId = endpointId
      config.provider = provider
      config.model = model
    }
  }
  if (typeof next.removeCustomEndpoint === 'string' && next.removeCustomEndpoint.trim()) {
    const id = next.removeCustomEndpoint.trim()
    config.customEndpoints = config.customEndpoints.filter((e) => e.id !== id)
    config.customModels = config.customModels.filter((m) => m.endpointId !== id)
    delete config.apiKeys[id]
    delete config.baseUrls[id]
    unblockEndpoint(config, id)
    if (config.endpointId === id) {
      config.endpointId = DEFAULT_PROVIDER
      config.provider = DEFAULT_PROVIDER
      config.model = defaultModelFor(DEFAULT_PROVIDER)
    }
  }
  if (typeof next.removeCustomModel === 'string' && next.removeCustomModel.trim()) {
    const id = next.removeCustomModel.trim()
    config.customModels = config.customModels.filter((m) => m.id !== id)
  }
  if ('templateId' in next) {
    if (next.templateId === null || !String(next.templateId ?? '').trim()) {
      delete config.templateId
    } else {
      const tid = String(next.templateId).trim().slice(0, 128)
      config.templateId = tid
      if (isAgentToolMode(tid) && !isAgentToolMode(next.agentMode)) {
        config.agentMode = tid
      }
    }
  } else if (isAgentToolMode(next.agentMode)) {
    config.agentMode = next.agentMode
    config.templateId = next.agentMode
  }
  if (isAgentToolMode(next.agentMode)) config.agentMode = next.agentMode
  if (Array.isArray(next.extraTools)) {
    config.extraTools = [...new Set(next.extraTools.map((name) => String(name).trim()).filter(Boolean))]
  }
  if (next.defaultRuntime === 'acp' || next.defaultRuntime === 'native') {
    config.defaultRuntime = next.defaultRuntime
  }
  if (next.defaultAcp === null) {
    delete config.defaultAcp
  } else if (next.defaultAcp !== undefined) {
    const cleaned = stripAcpRemoteSessionId(next.defaultAcp)
    if (cleaned) config.defaultAcp = cleaned
  }
  const afterKey = prefKey(config.endpointId, config.model)
  const thinkingPatch = parseThinking(next.thinking)
  const effortPatch = parseEffort(next.reasoningEffort)
  const contextPatch = parseContext(next.contextWindow)
  const speedPatch = parseSpeed(next.speed)
  if (
    afterKey !== beforeKey &&
    thinkingPatch == null &&
    effortPatch == null &&
    contextPatch == null &&
    speedPatch == null
  ) {
    hydrateModelMode(config)
  }
  if (thinkingPatch) config.thinking = thinkingPatch
  if (effortPatch) config.reasoningEffort = effortPatch
  if (contextPatch) config.contextWindow = contextPatch
  if (speedPatch) config.speed = speedPatch
  rememberModelPrefs(config)
}
