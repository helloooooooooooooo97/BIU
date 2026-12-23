import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { totalmem } from 'node:os'
import { basename, dirname } from 'node:path'
import type { Context } from 'cordis'
import {
  bindAgentTokenContext,
  currentAccountId,
  currentRequestWorkspaceId,
  unbindAgentTokenContext,
  unbindAgentTokenContextsByAgent,
} from '@biu/host-runtime/data-paths'
import { getAccountPort, getChatPort, getMcpPort, getSkillsPort, type LocalMcpEndpointInfo } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import {
  buildResetAcpRemoteSessionPatch,
  formatLiveUiContext,
  isSameAcpEngine,
  isSessionCompactPoint,
  type ContentEditFile,
  type SessionAcpConfig,
  type SessionConfig,
  type SessionEvent,
  type SessionEventBody,
  type SessionRecord,
} from '@biu/types/session'
import type { AgentRunner, AgentTurn, ClaimedInput, PreStepReq } from '@biu/types/agent-loop'
import { currentPromptLocale, normalizePromptLocale } from '../agents/system-prompt.ts'
import {
  buildAcpHandoffPrefix,
  buildCliRemoteSessionPatch,
  buildTerminalAgentHandoff,
  findAcpRemoteSessionForCli,
  type HandoffTemplateSkill,
  type TerminalAgentHandoffResult,
} from '../handoff.ts'
import {
  buildAcpCompactSummary,
  resolveAcpContextWindowTokens,
  shouldAutoCompact,
} from '../loop/auto-compact.ts'
import { runWithAgent } from '../session-scope.ts'
import {
  buildAgentTokenContextForSession,
  normalizeTemplateBaseMode,
  reconstructAgentAncestorChain,
  type TemplateBaseMode,
} from './lineage.ts'
import {
  AcpStdioClient,
  pickAcpPermissionOption,
  type AcpConfigOption,
  type AcpConfigOptionChoice,
  type AcpMcpServerSpec,
  type AcpPermissionRequestParams,
  type AcpPromptContentBlock,
  type AcpSessionNewResult,
  type AcpSessionUpdateParams,
} from './protocol.ts'

export {
  buildAcpHandoffPrefix,
  buildCliRemoteSessionPatch,
  buildTerminalAgentHandoff,
  findAcpRemoteSessionForCli,
  type TerminalAgentHandoffResult,
}

const MAX_TOOL_DETAIL_CHARS = 16_000
const CHUNK_FLUSH_INTERVAL_MS = 60
const DEFAULT_NEGATIVE_CACHE_TTL_MS = 60_000
const DEFAULT_DISK_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_CANCEL_SETTLE_TIMEOUT_MS = 2_500
const DISK_CACHE_VERSION = 1
/** Lifetime of ephemeral session tokens minted for ACP subprocesses (`biu` CLI). */
export const ACP_CLI_TOKEN_TTL_MS = 4 * 60 * 60 * 1000
/** Recycle idle ACP processes before their 4h ephemeral `BIU_TOKEN` expires. */
export const MAX_IDLE_TOKEN_AGE_MS = 3.5 * 60 * 60 * 1000
/** Default idle hibernation TTL for ACP processes that support `session/load` (3 minutes). */
export const DEFAULT_ACP_IDLE_TTL_LOADABLE_MS = 180_000
/** Default idle hibernation TTL for ACP processes that do NOT support `session/load` (15 minutes). */
export const DEFAULT_ACP_IDLE_TTL_EPHEMERAL_MS = 900_000
/** Periodic idle sweeper interval (30 seconds, unref'd). */
export const DEFAULT_ACP_SWEEP_INTERVAL_MS = 30_000
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function resolveAcpMaxLiveProcesses(
  env: NodeJS.ProcessEnv = process.env,
  totalMemBytes: number = totalmem(),
): number {
  const raw = env.BIU_ACP_MAX_LIVE_PROCESSES?.trim()
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  const totalMemGB = Number.isFinite(totalMemBytes) && totalMemBytes > 0 ? totalMemBytes / 1024 ** 3 : 16
  return Math.max(8, Math.min(24, Math.floor((totalMemGB * 0.25) / 0.32)))
}

export function resolveAcpIdleTtlLoadableMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BIU_ACP_IDLE_TTL_LOADABLE_MS?.trim()
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed >= 0) return parsed
  }
  return DEFAULT_ACP_IDLE_TTL_LOADABLE_MS
}

export function resolveAcpIdleTtlEphemeralMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BIU_ACP_IDLE_TTL_EPHEMERAL_MS?.trim()
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed >= 0) return parsed
  }
  return DEFAULT_ACP_IDLE_TTL_EPHEMERAL_MS
}

const activeAcpPools = new Set<AcpSessionPool>()
let acpPoolExitHookInstalled = false

function ensureAcpPoolExitHook(): void {
  if (acpPoolExitHookInstalled) return
  acpPoolExitHookInstalled = true
  process.on('exit', () => {
    for (const pool of [...activeAcpPools]) {
      try {
        pool.disposeAll()
      } catch {
        /* best-effort cleanup during host exit */
      }
    }
  })
}

export type AcpBiuMcpMode = 'attach' | 'off'

/**
 * Policy switch controlling whether BIU attaches its built-in HTTP `biu` MCP server to ACP
 * subprocesses. Defaults to `'attach'` (conservative) so existing workflows stay intact; set
 * `BIU_ACP_MCP_MODE=off` to rely strictly on the injected `biu` CLI (external MCP servers are
 * unaffected).
 */
export function resolveAcpBiuMcpMode(env: NodeJS.ProcessEnv = process.env): AcpBiuMcpMode {
  const raw = env.BIU_ACP_MCP_MODE?.trim().toLowerCase() ?? ''
  if (raw === 'off' || raw === 'none' || raw === '0' || raw === 'false') return 'off'
  return 'attach'
}

function resolveLocalLoopbackOrigin(rawUrl: string | undefined): string | null {
  const value = rawUrl?.trim() ?? ''
  if (!value) return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return null
    return parsed.origin
  } catch {
    return null
  }
}

export interface AcpSessionPoolOptions {
  /** 探测失败或返回空目录后的负缓存 TTL（毫秒），默认 60s */
  negativeCacheTtlMs?: number
  /** 可选的模型目录磁盘缓存路径（仅在显式传入时读写磁盘，避免单测污染本地文件） */
  cacheFilePath?: string
  /** 磁盘缓存条目的过期 TTL（毫秒），默认 24h */
  diskCacheTtlMs?: number
  /** cancel 后等待远端 session/prompt 结清的超时（毫秒），默认 2500ms；超时则 dispose 重建 */
  cancelSettleTimeoutMs?: number
  /** 热进程池最大常驻进程数（默认按内存自适应 clamp(floor(totalMemGB * 0.25 / 0.32), 8, 24)） */
  maxLiveProcesses?: number
  /** 支持 session/load 的空闲进程休眠 TTL（默认 3 分钟） */
  idleTtlLoadableMs?: number
  /** 不支持 session/load 的空闲进程休眠 TTL（默认 15 分钟） */
  idleTtlEphemeralMs?: number
  /** 空闲进程最长存活时间（默认 3.5h，早于 4h BIU_TOKEN 过期） */
  maxIdleTokenAgeMs?: number
  /** 空闲扫描周期（毫秒，默认 30s；0 表示关闭自动定时器） */
  sweepIntervalMs?: number
}

export interface AcpPoolStats {
  size: number
  maxLiveProcesses: number
  loadableCount: number
  ephemeralCount: number
  pinnedCount: number
  evictedCount: number
}

export interface AcpModelOption {
  modelId: string
  name?: string
  description?: string
}

export interface AcpModelCatalog {
  currentModelId?: string
  availableModels: AcpModelOption[]
  configOptions?: AcpConfigOption[]
}

export interface AcpCliEnvResolution {
  env: Record<string, string>
  revoke?: () => Promise<void>
}

export interface AcpAcquireOptions {
  mcpServers?: AcpMcpServerSpec[]
  workspaceId?: string
  /** Lazily resolves scoped, revocable `BIU_*` env vars only when spawning a new ACP subprocess. */
  resolveCliEnv?: () => Promise<AcpCliEnvResolution | null>
}

interface AcpMcpKeyMeta {
  hasBiuMcp: boolean
  workspaceId: string
}

interface PooledAcpEntry {
  key: string
  acp: SessionAcpConfig
  client: AcpStdioClient
  remoteSessionId: string
  cwd: string
  supportsImage: boolean
  supportsLoadSession: boolean
  biuMcpAttached: boolean
  biuCliAttached: boolean
  revokeCliEnv?: () => Promise<void>
  freshSession: boolean
  handoffInjected: boolean
  /** 该 remoteSessionId 已同步到的最新 BIU event seq；-1 表示新建未同步 */
  syncedEventSeq: number
  mcpMeta: AcpMcpKeyMeta
  models?: AcpModelCatalog
  createdAt: number
  lastActiveAt: number
  /** 当前尚未收到远端 JSON-RPC 响应的 session/prompt 结清 Promise（永不 reject） */
  inFlightPrompt?: Promise<void>
  /** 当前等待用户审批的权限请求数量（>0 时禁止淘汰） */
  pendingPermissions: number
  /** 自增回合令牌，用于过滤取消/切换后晚到的 session/update 通知 */
  turnTokenSeq: number
  /** 当前活跃回合令牌；0 表示无活跃回合 */
  activeTurnToken: number
  /** 热会话缓存的上一次回合编号，避免续聊时全量扫描 events */
  lastTurnNumber?: number
}

interface TrackedToolCall {
  id: string
  name: string
  argsText: string
  finished: boolean
}

function configKey(acp: SessionAcpConfig, cwd: string, mcpMeta?: Partial<AcpMcpKeyMeta>): string {
  return JSON.stringify({
    command: acp.command,
    args: acp.args ?? [],
    env: acp.env ?? {},
    model: acp.model ?? '',
    configOptions: acp.configOptions ?? {},
    cwd,
    hasBiuMcp: Boolean(mcpMeta?.hasBiuMcp),
    workspaceId: mcpMeta?.workspaceId?.trim() ?? '',
  })
}

function catalogKey(acp: SessionAcpConfig): string {
  const raw = JSON.stringify({
    command: acp.command.trim(),
    args: acp.args ?? [],
    env: acp.env ?? {},
  })
  // 对 key 做 SHA-256 哈希，既保持内存与磁盘一致，也避免自定义 env 值落盘泄露
  return createHash('sha256').update(raw).digest('hex')
}

function extractAcpConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return []
  const out: AcpConfigOption[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const id = String(obj.id ?? '').trim()
    if (!id) continue
    const options: AcpConfigOptionChoice[] = Array.isArray(obj.options)
      ? obj.options
          .filter((choice): choice is Record<string, unknown> => Boolean(choice && typeof choice === 'object'))
          .map((choice) => ({
            value: String(choice.value ?? '').trim(),
            ...(typeof choice.name === 'string' && choice.name.trim() ? { name: choice.name.trim() } : {}),
            ...(typeof choice.description === 'string' && choice.description.trim()
              ? { description: choice.description.trim() }
              : {}),
          }))
          .filter((choice) => choice.value.length > 0)
      : []
    if (!options.length) continue
    out.push({
      id,
      ...(typeof obj.name === 'string' && obj.name.trim() ? { name: obj.name.trim() } : {}),
      ...(typeof obj.category === 'string' && obj.category.trim() ? { category: obj.category.trim() } : {}),
      ...(typeof obj.type === 'string' && obj.type.trim() ? { type: obj.type.trim() } : {}),
      ...(typeof obj.currentValue === 'string' && obj.currentValue.trim()
        ? { currentValue: obj.currentValue.trim() }
        : {}),
      options,
    })
  }
  return out
}

function applyConfigOptionOverrides(
  base: AcpConfigOption[] | undefined,
  overrides: Record<string, string> | undefined,
): AcpConfigOption[] | undefined {
  if (!base?.length) return undefined
  if (!overrides) return base
  return base.map((opt) => {
    const val = overrides[opt.id]?.trim()
    return val ? { ...opt, currentValue: val } : opt
  })
}

export function extractAcpModelCatalog(raw: unknown): AcpModelCatalog | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as {
    models?: { currentModelId?: unknown; availableModels?: unknown }
    configOptions?: unknown
  }
  const m = obj.models
  const availableModels = m && typeof m === 'object' && Array.isArray(m.availableModels)
    ? m.availableModels
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          modelId: String(item.modelId ?? '').trim(),
          ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}),
          ...(typeof item.description === 'string' && item.description.trim()
            ? { description: item.description.trim() }
            : {}),
        }))
        .filter((item) => item.modelId.length > 0)
    : []
  const currentModelId =
    m && typeof m === 'object' && typeof m.currentModelId === 'string' && m.currentModelId.trim()
      ? m.currentModelId.trim()
      : undefined
  const configOptions = extractAcpConfigOptions(obj.configOptions)
  if (!availableModels.length && !currentModelId && !configOptions.length) return undefined
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels,
    ...(configOptions.length ? { configOptions } : {}),
  }
}

function clipDetail(text: string): string {
  if (text.length <= MAX_TOOL_DETAIL_CHARS) return text
  const half = MAX_TOOL_DETAIL_CHARS >> 1
  return `${text.slice(0, half)}…[${text.length - MAX_TOOL_DETAIL_CHARS} chars clipped]…${text.slice(-half)}`
}

function extractChunkText(rawContent: unknown): string {
  if (!rawContent) return ''
  if (typeof rawContent === 'string') return rawContent
  if (Array.isArray(rawContent)) {
    return rawContent.map((item) => extractChunkText(item)).filter(Boolean).join('')
  }
  if (typeof rawContent === 'object') {
    const obj = rawContent as Record<string, unknown>
    if (obj.type === 'text' && typeof obj.text === 'string') return obj.text
    if (typeof obj.text === 'string') return obj.text
    if (obj.content) return extractChunkText(obj.content)
  }
  return ''
}

function formatToolUpdateOutput(update: Record<string, unknown>): { detail: string; edits: ContentEditFile[] } {
  const parts: string[] = []
  const edits: ContentEditFile[] = []

  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!item || typeof item !== 'object') continue
      const entry = item as Record<string, unknown>
      if (entry.type === 'content' && entry.content) {
        const text = extractChunkText(entry.content)
        if (text) parts.push(text)
      } else if (entry.type === 'text' && typeof entry.text === 'string') {
        parts.push(entry.text)
      } else if (entry.type === 'diff' && typeof entry.path === 'string') {
        const oldText = typeof entry.oldText === 'string' ? entry.oldText : ''
        const newText = typeof entry.newText === 'string' ? entry.newText : ''
        const oldLines = oldText ? oldText.split('\n').length : 0
        const newLines = newText ? newText.split('\n').length : 0
        edits.push({
          path: entry.path,
          title: basename(entry.path) || entry.path,
          added: Math.max(0, newLines - oldLines) || (newText ? newLines : 0),
          removed: Math.max(0, oldLines - newLines),
          jump_line: 1,
          kind: oldText ? 'update' : 'create',
        })
        parts.push(`[diff] ${entry.path}`)
      }
    }
  }

  if (!parts.length && update.rawOutput !== undefined && update.rawOutput !== null) {
    if (typeof update.rawOutput === 'string') {
      parts.push(update.rawOutput)
    } else {
      try {
        parts.push(JSON.stringify(update.rawOutput))
      } catch {
        parts.push(String(update.rawOutput))
      }
    }
  }

  const detail = parts.join('\n').trim() || (update.status === 'failed' ? 'tool failed' : 'ok')
  return { detail: clipDetail(detail), edits }
}

function serializeToolInput(rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null) return '{}'
  if (typeof rawInput === 'string') return rawInput
  try {
    return JSON.stringify(rawInput)
  } catch {
    return String(rawInput)
  }
}

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const m = /^data:([^;,]+);base64,(.+)$/i.exec(url.trim())
  if (!m) return null
  return { mimeType: m[1]!, data: m[2]! }
}

function reportWorkingState(ctx: Context, agentId: string, working: boolean, step?: number): void {
  const stateSvc =
    typeof ctx.get === 'function'
      ? (ctx.get('agentState' as never) as
          | { reportWorking?: (id: string, busy: boolean, opts?: { step?: number }) => void }
          | undefined)
      : undefined
  stateSvc?.reportWorking?.(agentId, working, typeof step === 'number' ? { step } : undefined)
}

function buildBiuMcpServers(
  endpoint: LocalMcpEndpointInfo | null | undefined,
  fallbackWorkspaceId?: string,
): AcpMcpServerSpec[] {
  const url = endpoint?.url?.trim()
  const token = endpoint?.token?.trim()
  if (!url || !token) return []
  const workspaceId = endpoint?.workspaceId?.trim() || fallbackWorkspaceId?.trim() || ''
  return [
    {
      type: 'http',
      name: 'biu',
      url,
      headers: [
        { name: 'Authorization', value: `Bearer ${token}` },
        ...(workspaceId ? [{ name: 'X-Biu-Workspace-Id', value: workspaceId }] : []),
      ],
    },
  ]
}

function buildPromptBlocks(
  messages: readonly ClaimedInput[],
  liveContextText: string,
  supportsImage: boolean,
  handoffPrefix = '',
): AcpPromptContentBlock[] {
  const blocks: AcpPromptContentBlock[] = []
  const textParts: string[] = []
  if (handoffPrefix.trim()) {
    textParts.push(handoffPrefix.trim())
  }
  for (const item of messages) {
    const trimmed = item.text.trim()
    if (trimmed) textParts.push(trimmed)
    if (item.images?.length) {
      for (const img of item.images) {
        if (supportsImage) {
          const parsed = parseDataUrl(img.url)
          if (parsed) {
            blocks.push({ type: 'image', data: parsed.data, mimeType: img.mime || parsed.mimeType })
            continue
          }
        }
        if (img.path) {
          textParts.push(`[附件图片: ${img.name} (${img.path})]`)
        }
      }
    }
  }
  if (liveContextText.trim()) {
    textParts.push(liveContextText.trim())
  }
  const combinedText = textParts.join('\n\n').trim()
  if (combinedText) {
    blocks.unshift({ type: 'text', text: combinedText })
  } else if (!blocks.length) {
    blocks.push({ type: 'text', text: '（空消息）' })
  }
  return blocks
}

/**
 * 持久化 ACP 子进程池：按 BIU agentId 复用同一个活着的 ACP CLI 进程与远端会话，
 * 避免每发一句话都冷启动一次 gemini --acp / agy acp / claude-code-acp。
 */
function normalizeAcpTurnEndReason(stopReason?: string): string {
  const raw = String(stopReason ?? '').trim().toLowerCase()
  if (!raw || raw === 'end_turn' || raw === 'done' || raw === 'complete' || raw === 'stop') {
    return 'complete'
  }
  if (raw === 'cancelled' || raw === 'canceled') {
    return 'cancelled'
  }
  return raw
}

function waitForPromiseWithTimeout(
  promise: Promise<void>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.reject(new Error('cancelled'))
  }
  return new Promise<boolean>((resolve, reject) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error('cancelled'))
    }
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs))
    timer.unref?.()
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    void promise.then(
      () => finish(true),
      () => finish(true),
    )
  })
}

export class AcpSessionPool {
  private entries = new Map<string, PooledAcpEntry>()
  private pendingConfigSyncs = new Map<string, Promise<void>>()
  private modelCatalogs = new Map<string, AcpModelCatalog>()
  private catalogUpdatedAt = new Map<string, number>()
  private failedCatalogProbes = new Map<string, number>()
  private catalogProbes = new Map<string, Promise<AcpModelCatalog | null>>()
  private readonly negativeCacheTtlMs: number
  private readonly diskCacheTtlMs: number
  private readonly cancelSettleTimeoutMs: number
  private readonly cacheFilePath?: string
  private readonly maxLiveProcessesOverride?: number
  private readonly idleTtlLoadableMsOverride?: number
  private readonly idleTtlEphemeralMsOverride?: number
  private readonly maxIdleTokenAgeMs: number
  private readonly sweepIntervalMs: number
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private evictedCount = 0
  private diskLoaded = false
  private diskWriteChain: Promise<void> = Promise.resolve()
  private writeSeq = 0

  constructor(options: AcpSessionPoolOptions = {}) {
    this.negativeCacheTtlMs = options.negativeCacheTtlMs ?? DEFAULT_NEGATIVE_CACHE_TTL_MS
    this.diskCacheTtlMs = options.diskCacheTtlMs ?? DEFAULT_DISK_CACHE_TTL_MS
    this.cancelSettleTimeoutMs = options.cancelSettleTimeoutMs ?? DEFAULT_CANCEL_SETTLE_TIMEOUT_MS
    this.cacheFilePath = options.cacheFilePath?.trim() || undefined
    this.maxLiveProcessesOverride = options.maxLiveProcesses
    this.idleTtlLoadableMsOverride = options.idleTtlLoadableMs
    this.idleTtlEphemeralMsOverride = options.idleTtlEphemeralMs
    this.maxIdleTokenAgeMs = options.maxIdleTokenAgeMs ?? MAX_IDLE_TOKEN_AGE_MS
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_ACP_SWEEP_INTERVAL_MS
  }

  getMaxLiveProcesses(): number {
    return this.maxLiveProcessesOverride ?? resolveAcpMaxLiveProcesses()
  }

  private getIdleTtlLoadableMs(): number {
    return this.idleTtlLoadableMsOverride ?? resolveAcpIdleTtlLoadableMs()
  }

  private getIdleTtlEphemeralMs(): number {
    return this.idleTtlEphemeralMsOverride ?? resolveAcpIdleTtlEphemeralMs()
  }

  private isEntryEvictable(entry: PooledAcpEntry): boolean {
    if (entry.activeTurnToken !== 0) return false
    if (entry.inFlightPrompt) return false
    if (entry.pendingPermissions > 0) return false
    return true
  }

  private ensureSweeperStarted(): void {
    ensureAcpPoolExitHook()
    activeAcpPools.add(this)
    if (this.sweepTimer || this.sweepIntervalMs <= 0) return
    this.sweepTimer = setInterval(() => {
      this.sweepIdle()
    }, this.sweepIntervalMs)
    this.sweepTimer.unref?.()
  }

  private stopSweeperIfEmpty(): void {
    if (this.entries.size > 0) return
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    activeAcpPools.delete(this)
  }

  private cleanupDeadEntry(agentId: string, entry: PooledAcpEntry): void {
    const isCurrent = this.entries.get(agentId) === entry
    if (isCurrent) {
      this.entries.delete(agentId)
      this.pendingConfigSyncs.delete(agentId)
      unbindAgentTokenContextsByAgent(agentId)
    }
    if (entry.revokeCliEnv) {
      const revoke = entry.revokeCliEnv
      entry.revokeCliEnv = undefined
      void revoke().catch(() => undefined)
    }
    this.stopSweeperIfEmpty()
  }

  /**
   * Sweep dead entries, token-aged idle entries (>3.5h), differentiated idle TTL entries
   * (3m for loadable, 15m for ephemeral), and trim excess idle entries above the LRU cap.
   * Never evicts entries that are safety-pinned (active turn, in-flight prompt, or pending permissions).
   */
  sweepIdle(now = Date.now()): number {
    let evicted = 0
    const loadableTtl = this.getIdleTtlLoadableMs()
    const ephemeralTtl = this.getIdleTtlEphemeralMs()

    for (const [agentId, entry] of [...this.entries]) {
      if (!entry.client.isAlive()) {
        this.cleanupDeadEntry(agentId, entry)
        evicted += 1
        continue
      }
      if (!this.isEntryEvictable(entry)) continue
      if (this.maxIdleTokenAgeMs > 0 && now - entry.createdAt >= this.maxIdleTokenAgeMs) {
        if (this.dispose(agentId)) {
          this.evictedCount += 1
          evicted += 1
        }
        continue
      }
      const ttl = entry.supportsLoadSession ? loadableTtl : ephemeralTtl
      if (ttl > 0 && now - entry.lastActiveAt >= ttl) {
        if (this.dispose(agentId)) {
          this.evictedCount += 1
          evicted += 1
        }
      }
    }

    const cap = this.getMaxLiveProcesses()
    if (this.entries.size > cap) {
      evicted += this.evictForCapacity(cap)
    }
    return evicted
  }

  /**
   * Evict idle LRU entries until `this.entries.size <= targetSize`.
   * Prioritizes entries supporting `session/load` first so ephemeral sessions avoid lossy handoffs.
   * Never evicts safety-pinned entries.
   */
  private evictForCapacity(targetSize: number, excludeAgentId?: string): number {
    let evicted = 0
    while (this.entries.size > targetSize) {
      let loadableVictim: { agentId: string; lastActiveAt: number } | null = null
      let ephemeralVictim: { agentId: string; lastActiveAt: number } | null = null

      for (const [agentId, entry] of this.entries) {
        if (agentId === excludeAgentId) continue
        if (!entry.client.isAlive()) {
          this.cleanupDeadEntry(agentId, entry)
          evicted += 1
          continue
        }
        if (!this.isEntryEvictable(entry)) continue
        if (entry.supportsLoadSession) {
          if (!loadableVictim || entry.lastActiveAt < loadableVictim.lastActiveAt) {
            loadableVictim = { agentId, lastActiveAt: entry.lastActiveAt }
          }
        } else {
          if (!ephemeralVictim || entry.lastActiveAt < ephemeralVictim.lastActiveAt) {
            ephemeralVictim = { agentId, lastActiveAt: entry.lastActiveAt }
          }
        }
      }

      if (this.entries.size <= targetSize) break
      const victim = loadableVictim ?? ephemeralVictim
      if (!victim) break
      if (this.dispose(victim.agentId)) {
        this.evictedCount += 1
        evicted += 1
      } else {
        break
      }
    }
    return evicted
  }

  getPoolStats(): AcpPoolStats {
    let loadableCount = 0
    let ephemeralCount = 0
    let pinnedCount = 0
    for (const entry of this.entries.values()) {
      if (entry.supportsLoadSession) loadableCount += 1
      else ephemeralCount += 1
      if (!this.isEntryEvictable(entry)) pinnedCount += 1
    }
    return {
      size: this.entries.size,
      maxLiveProcesses: this.getMaxLiveProcesses(),
      loadableCount,
      ephemeralCount,
      pinnedCount,
      evictedCount: this.evictedCount,
    }
  }

  getCancelSettleTimeoutMs(): number {
    return this.cancelSettleTimeoutMs
  }

  private ensureDiskCacheLoaded(): void {
    if (this.diskLoaded) return
    this.diskLoaded = true
    if (!this.cacheFilePath) return
    try {
      const raw = readFileSync(this.cacheFilePath, 'utf8')
      const parsed = JSON.parse(raw) as {
        version?: unknown
        entries?: Record<string, { updatedAt?: unknown; catalog?: unknown }>
      }
      if (!parsed || parsed.version !== DISK_CACHE_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
        return
      }
      const now = Date.now()
      for (const [key, item] of Object.entries(parsed.entries)) {
        if (!key || !item || typeof item !== 'object') continue
        const updatedAt = typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : 0
        if (updatedAt <= 0 || now - updatedAt >= this.diskCacheTtlMs) continue
        const catalogRaw = item.catalog as AcpModelCatalog | undefined
        if (!catalogRaw || typeof catalogRaw !== 'object') continue
        const catalog = extractAcpModelCatalog({
          models: {
            currentModelId: catalogRaw.currentModelId,
            availableModels: catalogRaw.availableModels,
          },
          configOptions: catalogRaw.configOptions,
        })
        if (catalog?.availableModels.length || catalog?.configOptions?.length) {
          this.modelCatalogs.set(key, catalog)
          this.catalogUpdatedAt.set(key, updatedAt)
        }
      }
    } catch {
      // 缓存文件不存在或损坏时静默忽略，回落到实时探测
    }
  }

  private getCachedCatalog(key: string): AcpModelCatalog | undefined {
    this.ensureDiskCacheLoaded()
    const cached = this.modelCatalogs.get(key)
    if (!cached) return undefined
    const updatedAt = this.catalogUpdatedAt.get(key) ?? 0
    if (updatedAt > 0 && Date.now() - updatedAt >= this.diskCacheTtlMs) {
      this.modelCatalogs.delete(key)
      this.catalogUpdatedAt.delete(key)
      return undefined
    }
    return cached.availableModels.length || cached.configOptions?.length ? cached : undefined
  }

  private schedulePersistDiskCache(): Promise<void> {
    const filePath = this.cacheFilePath
    if (!filePath) return Promise.resolve()
    const entries: Record<string, { updatedAt: number; catalog: AcpModelCatalog }> = {}
    const now = Date.now()
    for (const [key, catalog] of this.modelCatalogs) {
      if (!catalog.availableModels.length && !catalog.configOptions?.length) continue
      const updatedAt = this.catalogUpdatedAt.get(key) ?? now
      if (now - updatedAt >= this.diskCacheTtlMs) continue
      entries[key] = { updatedAt, catalog }
    }
    const payload = JSON.stringify({ version: DISK_CACHE_VERSION, entries })
    const tmpPath = `${filePath}.${process.pid}.${++this.writeSeq}.tmp`
    this.diskWriteChain = this.diskWriteChain.then(async () => {
      try {
        await mkdir(dirname(filePath), { recursive: true })
        await writeFile(tmpPath, payload, 'utf8')
        await rename(tmpPath, filePath)
      } catch {
        await unlink(tmpPath).catch(() => undefined)
      }
    })
    return this.diskWriteChain
  }

  private storeModelCatalog(key: string, catalog: AcpModelCatalog): Promise<void> {
    if (!catalog.availableModels.length && !catalog.configOptions?.length) return Promise.resolve()
    this.ensureDiskCacheLoaded()
    this.failedCatalogProbes.delete(key)
    this.modelCatalogs.set(key, catalog)
    this.catalogUpdatedAt.set(key, Date.now())
    return this.schedulePersistDiskCache()
  }

  /** 重置模型目录探测的负缓存（供测试或用户手动重试探测）。 */
  resetNegativeCache(): void {
    this.failedCatalogProbes.clear()
  }

  /** 重置内存中的模型目录与负缓存。 */
  resetModelCatalogCache(): void {
    this.diskLoaded = true
    this.modelCatalogs.clear()
    this.catalogUpdatedAt.clear()
    this.failedCatalogProbes.clear()
  }

  /** 等待挂起的磁盘缓存写入完成。 */
  flushModelCatalogCache(): Promise<void> {
    return this.diskWriteChain
  }

  get(agentId: string): PooledAcpEntry | undefined {
    const entry = this.entries.get(agentId)
    if (!entry) return undefined
    if (!entry.client.isAlive()) {
      this.cleanupDeadEntry(agentId, entry)
      return undefined
    }
    return entry
  }

  async acquire(
    agentId: string,
    acp: SessionAcpConfig,
    cwd: string,
    signal?: AbortSignal,
    onRemoteSessionId?: (remoteSessionId: string) => Promise<void>,
    options?: AcpAcquireOptions,
  ): Promise<PooledAcpEntry> {
    const pendingSync = this.pendingConfigSyncs.get(agentId)
    if (pendingSync) {
      await pendingSync.catch(() => undefined)
      if (signal?.aborted) {
        throw new Error('ACP acquire cancelled')
      }
    }
    const requestedMcpServers = options?.mcpServers?.length ? [...options.mcpServers] : []
    const mcpMeta: AcpMcpKeyMeta = {
      hasBiuMcp: requestedMcpServers.length > 0,
      workspaceId: options?.workspaceId?.trim() ?? '',
    }
    const key = configKey(acp, cwd, mcpMeta)
    let existing = this.get(agentId)
    if (existing && existing.key === key && existing.inFlightPrompt) {
      let settled = false
      try {
        settled = await waitForPromiseWithTimeout(existing.inFlightPrompt, this.cancelSettleTimeoutMs, signal)
      } catch {
        throw new Error('ACP acquire cancelled')
      }
      if (signal?.aborted) {
        throw new Error('ACP acquire cancelled')
      }
      if (!settled) {
        if (this.entries.get(agentId) === existing) {
          this.dispose(agentId)
        } else {
          existing.client.close()
        }
        existing = undefined
      } else {
        existing = this.get(agentId)
      }
    }
    if (existing && existing.key === key) {
      existing.lastActiveAt = Date.now()
      existing.freshSession = false
      return existing
    }
    if (existing) {
      this.dispose(agentId)
    }

    const maxLive = this.getMaxLiveProcesses()
    if (this.entries.size >= maxLive) {
      this.sweepIdle()
      this.evictForCapacity(Math.max(0, maxLive - 1), agentId)
    }

    const cliEnvResult = options?.resolveCliEnv ? await options.resolveCliEnv().catch(() => null) : null
    const spawnEnv: Record<string, string> | undefined =
      acp.env || cliEnvResult?.env
        ? { ...(acp.env ?? {}), ...(cliEnvResult?.env ?? {}) }
        : undefined
    const biuCliAttached = Boolean(cliEnvResult?.env?.BIU_HOST_URL && cliEnvResult?.env?.BIU_TOKEN)

    const client = new AcpStdioClient({
      command: acp.command,
      args: acp.args,
      cwd,
      env: spawnEnv,
    })

    try {
      const init = await client.initialize({ signal })
      let remoteSessionId = ''
      let biuMcpAttached = false
      let freshSession = false
      let models: AcpModelCatalog | undefined
      const captureModels = (raw: unknown) => {
        const parsed = extractAcpModelCatalog(raw)
        if (!parsed) return
        models = parsed
        if (parsed.availableModels.length > 0 || parsed.configOptions?.length) {
          void this.storeModelCatalog(catalogKey(acp), parsed)
        }
      }
      const allowHttpMcp = init.agentCapabilities?.mcpCapabilities?.http !== false
      const initialMcpServers: AcpMcpServerSpec[] = allowHttpMcp ? requestedMcpServers : []
      const savedId = acp.remoteSessionId?.trim()
      if (savedId && init.agentCapabilities?.loadSession) {
        try {
          const loaded = await client.loadSession({ sessionId: savedId, cwd, mcpServers: initialMcpServers }, signal)
          captureModels(loaded)
          remoteSessionId = savedId
          biuMcpAttached = initialMcpServers.length > 0
        } catch {
          if (initialMcpServers.length > 0 && !signal?.aborted && client.isAlive()) {
            try {
              const loaded = await client.loadSession({ sessionId: savedId, cwd, mcpServers: [] }, signal)
              captureModels(loaded)
              remoteSessionId = savedId
              biuMcpAttached = false
            } catch {
              // 远端会话不存在或过期时回落到新建会话
            }
          }
          // 远端会话不存在或过期时回落到新建会话
        }
      }
      if (!remoteSessionId) {
        let created: AcpSessionNewResult
        try {
          created = await client.newSession({ cwd, mcpServers: initialMcpServers }, signal)
          biuMcpAttached = initialMcpServers.length > 0
        } catch (err) {
          if (initialMcpServers.length > 0 && !signal?.aborted && client.isAlive()) {
            created = await client.newSession({ cwd, mcpServers: [] }, signal)
            biuMcpAttached = false
          } else {
            throw err
          }
        }
        captureModels(created)
        remoteSessionId = created?.sessionId ? String(created.sessionId) : ''
        if (!remoteSessionId) {
          throw new Error('ACP session/new 未返回有效 sessionId')
        }
        freshSession = true
      }
      if (acp.model?.trim() && !acp.configOptions?.model) {
        try {
          await client.setModel({ sessionId: remoteSessionId, modelId: acp.model.trim() }, signal)
          if (models) models = { ...models, currentModelId: acp.model.trim() }
          else models = { currentModelId: acp.model.trim(), availableModels: [] }
        } catch {
          // 部分 ACP 实现不支持动态切模型，忽略并沿用其默认模型
        }
      }
      if (acp.configOptions) {
        for (const [configId, value] of Object.entries(acp.configOptions)) {
          if (!configId.trim() || !value.trim()) continue
          try {
            const res = await client.setConfigOption({ sessionId: remoteSessionId, configId, value }, signal)
            const nextOpts = extractAcpConfigOptions(res?.configOptions)
            if (nextOpts.length) {
              models = models ? { ...models, configOptions: nextOpts } : { availableModels: [], configOptions: nextOpts }
            }
          } catch {
            // 部分 ACP 实现不支持动态配置项，忽略并沿用默认值
          }
        }
      }
      if (remoteSessionId !== savedId && onRemoteSessionId) {
        await onRemoteSessionId(remoteSessionId).catch(() => undefined)
      }
      const now = Date.now()
      const entry: PooledAcpEntry = {
        key,
        acp: { ...acp, remoteSessionId },
        client,
        remoteSessionId,
        cwd,
        supportsImage: Boolean(init.agentCapabilities?.promptCapabilities?.image),
        supportsLoadSession: Boolean(init.agentCapabilities?.loadSession),
        biuMcpAttached,
        biuCliAttached,
        ...(cliEnvResult?.revoke ? { revokeCliEnv: cliEnvResult.revoke } : {}),
        freshSession,
        handoffInjected: false,
        syncedEventSeq: freshSession
          ? -1
          : typeof acp.syncedEventSeq === 'number' && Number.isInteger(acp.syncedEventSeq) && acp.syncedEventSeq >= 0
            ? acp.syncedEventSeq
            : Number.MAX_SAFE_INTEGER,
        mcpMeta,
        ...(models ? { models } : {}),
        createdAt: now,
        lastActiveAt: now,
        pendingPermissions: 0,
        turnTokenSeq: 0,
        activeTurnToken: 0,
      }
      client.onProcessExit(() => {
        this.cleanupDeadEntry(agentId, entry)
      })
      this.entries.set(agentId, entry)
      this.ensureSweeperStarted()
      if (this.entries.size > this.getMaxLiveProcesses()) {
        this.evictForCapacity(this.getMaxLiveProcesses(), agentId)
      }
      return entry
    } catch (error) {
      client.close()
      if (cliEnvResult?.revoke) {
        void cliEnvResult.revoke().catch(() => undefined)
      }
      throw error
    }
  }

  getModels(agentId: string, fallbackAcp?: SessionAcpConfig): AcpModelCatalog | undefined {
    const entry = this.get(agentId)
    if (entry?.models?.availableModels.length || entry?.models?.configOptions?.length) {
      return entry.models
    }
    const lookupAcp = fallbackAcp?.command?.trim() ? fallbackAcp : entry?.acp
    if (lookupAcp?.command?.trim()) {
      const cached = this.getCachedCatalog(catalogKey(lookupAcp))
      if (cached?.availableModels.length || cached?.configOptions?.length) {
        const currentModelId = lookupAcp.model?.trim() || entry?.models?.currentModelId || cached.currentModelId
        const configOptions = applyConfigOptionOverrides(cached.configOptions, lookupAcp.configOptions)
        return {
          ...(currentModelId ? { currentModelId } : {}),
          availableModels: cached.availableModels,
          ...(configOptions?.length ? { configOptions } : {}),
        }
      }
    }
    return entry?.models
  }

  /**
   * 获取指定 ACP CLI 的子模型与动态配置项列表：优先命中进程池/共享缓存，未命中则做一次轻量 initialize + session/new 探测并缓存。
   */
  async probeModels(acp: SessionAcpConfig, cwd?: string): Promise<AcpModelCatalog | null> {
    const command = acp.command?.trim()
    if (!command) return null
    const key = catalogKey(acp)
    const materialize = (base: AcpModelCatalog): AcpModelCatalog => {
      const currentModelId = acp.model?.trim() || base.currentModelId
      const configOptions = applyConfigOptionOverrides(base.configOptions, acp.configOptions)
      return {
        ...(currentModelId ? { currentModelId } : {}),
        availableModels: base.availableModels,
        ...(configOptions?.length ? { configOptions } : {}),
      }
    }
    const cached = this.getCachedCatalog(key)
    if (cached) {
      return materialize(cached)
    }
    for (const [, entry] of this.entries) {
      if (
        entry.client.isAlive() &&
        catalogKey(entry.acp) === key &&
        (entry.models?.availableModels.length || entry.models?.configOptions?.length)
      ) {
        await this.storeModelCatalog(key, entry.models)
        return materialize(entry.models)
      }
    }
    const failedAt = this.failedCatalogProbes.get(key)
    if (failedAt !== undefined) {
      if (Date.now() - failedAt < this.negativeCacheTtlMs) {
        return null
      }
      this.failedCatalogProbes.delete(key)
    }
    const inflight = this.catalogProbes.get(key)
    if (inflight) {
      const resolved = await inflight
      return resolved ? materialize(resolved) : null
    }
    const promise = (async (): Promise<AcpModelCatalog | null> => {
      const client = new AcpStdioClient({
        command,
        args: acp.args,
        cwd: cwd?.trim() || process.cwd(),
        env: acp.env,
      })
      try {
        const timeoutMs = command === 'npx' ? 45_000 : 15_000
        await client.initialize({ timeoutMs })
        const created = await client.newSession({ cwd: cwd?.trim() || process.cwd(), mcpServers: [] })
        const catalog = extractAcpModelCatalog(created)
        if (catalog?.availableModels.length || catalog?.configOptions?.length) {
          await this.storeModelCatalog(key, catalog)
          return catalog
        }
        this.failedCatalogProbes.set(key, Date.now())
        return catalog ?? null
      } catch {
        this.failedCatalogProbes.set(key, Date.now())
        return null
      } finally {
        client.close()
      }
    })().finally(() => {
      if (this.catalogProbes.get(key) === promise) {
        this.catalogProbes.delete(key)
      }
    })
    this.catalogProbes.set(key, promise)
    const resolved = await promise
    return resolved ? materialize(resolved) : null
  }

  private enqueueAgentSync(agentId: string, fn: () => Promise<boolean>): Promise<boolean> {
    const prev = this.pendingConfigSyncs.get(agentId) ?? Promise.resolve()
    const run = prev.catch(() => undefined).then(() => fn())
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.pendingConfigSyncs.set(agentId, tail)
    void tail.finally(() => {
      if (this.pendingConfigSyncs.get(agentId) === tail) {
        this.pendingConfigSyncs.delete(agentId)
      }
    })
    return run
  }

  /** 在活着的 ACP 进程上原地更新 configOption（如 model / thought_level / mode）。 */
  setConfigOption(agentId: string, configId: string, value: string): Promise<boolean> {
    const cid = configId.trim()
    const val = value.trim()
    if (!cid || !val || !this.get(agentId)) return Promise.resolve(false)
    return this.enqueueAgentSync(agentId, async () => {
      const entry = this.get(agentId)
      if (!entry) return false
      try {
        const res = await entry.client.setConfigOption({ sessionId: entry.remoteSessionId, configId: cid, value: val })
        const nextOpts = extractAcpConfigOptions(res?.configOptions)
        const nextConfigMap = { ...(entry.acp.configOptions ?? {}), [cid]: val }
        entry.acp = { ...entry.acp, configOptions: nextConfigMap }
        if (cid === 'model') delete entry.acp.model
        entry.key = configKey(entry.acp, entry.cwd, entry.mcpMeta)
        const updatedOpts = nextOpts.length
          ? nextOpts
          : applyConfigOptionOverrides(entry.models?.configOptions, nextConfigMap)
        entry.models = entry.models
          ? { ...entry.models, ...(updatedOpts?.length ? { configOptions: updatedOpts } : {}) }
          : { availableModels: [], ...(updatedOpts?.length ? { configOptions: updatedOpts } : {}) }
        entry.lastActiveAt = Date.now()
        return true
      } catch {
        return false
      }
    })
  }

  /** 在活着的 ACP 进程上原地切换子模型，失败则返回 false 由调用方决定是否重启。 */
  setModel(agentId: string, modelId: string): Promise<boolean> {
    const nextModel = modelId.trim()
    if (!nextModel || !this.get(agentId)) return Promise.resolve(false)
    return this.enqueueAgentSync(agentId, async () => {
      const entry = this.get(agentId)
      if (!entry) return false
      try {
        await entry.client.setModel({ sessionId: entry.remoteSessionId, modelId: nextModel })
        entry.acp = { ...entry.acp, model: nextModel }
        entry.key = configKey(entry.acp, entry.cwd, entry.mcpMeta)
        entry.models = entry.models
          ? { ...entry.models, currentModelId: nextModel }
          : { currentModelId: nextModel, availableModels: [] }
        entry.lastActiveAt = Date.now()
        return true
      } catch {
        return false
      }
    })
  }

  dispose(agentId: string): boolean {
    this.pendingConfigSyncs.delete(agentId)
    unbindAgentTokenContextsByAgent(agentId)
    const entry = this.entries.get(agentId)
    if (!entry) return false
    this.entries.delete(agentId)
    if (entry.revokeCliEnv) {
      const revoke = entry.revokeCliEnv
      entry.revokeCliEnv = undefined
      void revoke().catch(() => undefined)
    }
    entry.client.close()
    this.stopSweeperIfEmpty()
    return true
  }

  disposeAll(): void {
    this.pendingConfigSyncs.clear()
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    activeAcpPools.delete(this)
    const entries = [...this.entries]
    this.entries.clear()
    for (const [agentId, entry] of entries) {
      unbindAgentTokenContextsByAgent(agentId)
      if (entry.revokeCliEnv) {
        const revoke = entry.revokeCliEnv
        entry.revokeCliEnv = undefined
        void revoke().catch(() => undefined)
      }
      entry.client.close()
    }
  }

  size(): number {
    return this.entries.size
  }
}

export class AcpAgentRunner implements AgentRunner {
  constructor(
    private readonly ctx: Context,
    private readonly pool: AcpSessionPool,
    private readonly agentId: string,
    private readonly signal: AbortSignal,
  ) {}

  async run(claimed: ClaimedInput[]): Promise<AgentTurn> {
    return runWithAgent(this.agentId, () => this.runInSession(claimed))
  }

  private async appendMany(bodies: SessionEventBody[]) {
    if (!bodies.length) return
    const session = this.ctx.sessions
    if (bodies.length > 1 && typeof session.appendBatch === 'function') {
      await session.appendBatch(this.agentId, bodies)
      return
    }
    for (const body of bodies) {
      await session.append(this.agentId, body)
    }
  }

  private async resolveWorkspaceId(): Promise<string | undefined> {
    const reqWs = currentRequestWorkspaceId().trim()
    if (reqWs) return reqWs
    const store = getAccountPort(this.ctx)?.store
    const peeked = store?.peekActiveWorkspaceId?.()?.trim()
    if (peeked) return peeked
    try {
      const active = await store?.activeWorkspaceIdAsync?.()
      if (active?.trim()) return active.trim()
    } catch {
      /* ignore */
    }
    return undefined
  }

  private async resolveBiuMcpEndpoint(workspaceId?: string): Promise<LocalMcpEndpointInfo | null> {
    try {
      return (await getMcpPort(this.ctx)?.getLocalEndpointAsync?.(workspaceId)) ?? null
    } catch {
      return null
    }
  }

  private resolveLocalHostOrigin(mcpEndpoint: LocalMcpEndpointInfo | null): string | null {
    const fromMcp = resolveLocalLoopbackOrigin(mcpEndpoint?.url)
    if (fromMcp) return fromMcp
    const httpSvc =
      typeof this.ctx.get === 'function'
        ? (this.ctx.get('http' as never) as { config?: { host?: string; port?: number } } | undefined)
        : undefined
    const port = httpSvc?.config?.port
    if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536) {
      const rawHost = httpSvc?.config?.host?.trim() ?? ''
      const host = !rawHost || rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost
      return resolveLocalLoopbackOrigin(`http://${host}:${port}`)
    }
    return null
  }

  /**
   * Mint a short-lived, revocable session token bound to the current account & workspace for the
   * ACP subprocess's `biu` CLI. Never writes to `~/.biu/cli.json`, fails closed when no account
   * or loopback host is available, and revokes on subprocess dispose / acquire failure.
   */
  private async resolveBiuCliEnv(
    workspaceId: string | undefined,
    mcpEndpoint: LocalMcpEndpointInfo | null,
    sessionConfig?: SessionConfig | null,
    templateBaseMode?: TemplateBaseMode,
  ): Promise<AcpCliEnvResolution | null> {
    const origin = this.resolveLocalHostOrigin(mcpEndpoint)
    if (!origin) return null
    const store = getAccountPort(this.ctx)?.store
    if (!store?.openSessionAsync) return null
    let accountId = currentAccountId().trim()
    if (!accountId && store.activeLocalActorAsync) {
      try {
        accountId = (await store.activeLocalActorAsync(workspaceId))?.accountId?.trim() ?? ''
      } catch {
        accountId = ''
      }
    }
    if (!accountId) return null
    const trimmedWorkspaceId = workspaceId?.trim() ?? ''
    if (trimmedWorkspaceId && store.isMemberAsync) {
      const isMember = await store.isMemberAsync(accountId, trimmedWorkspaceId).catch(() => false)
      if (!isMember) return null
    }
    const now = Date.now()
    const minted = await store.openSessionAsync(
      accountId,
      `acp-cli:${this.agentId.slice(0, 32)}`,
      now + ACP_CLI_TOKEN_TTL_MS,
    )
    if (!minted?.token) return null
    const sessionsSvc = this.ctx.sessions
    const ancestorChain = await reconstructAgentAncestorChain(this.agentId, async (id) => {
      if (id === this.agentId && sessionConfig) return sessionConfig
      const peeked = sessionsSvc?.peek?.(id)
      if (peeked?.config) return peeked.config
      const summary = sessionsSvc?.peekSummary?.(id) ?? (await sessionsSvc?.peekSummaryAsync?.(id))
      if (summary?.config) return summary.config
      const loaded = await sessionsSvc?.get?.(id)
      return loaded?.config
    })
    const tokenCtx = buildAgentTokenContextForSession({
      agentId: this.agentId,
      sessionConfig,
      parentCallChain: ancestorChain,
      templateBaseMode,
      ttlMs: ACP_CLI_TOKEN_TTL_MS,
      now,
    })
    bindAgentTokenContext(minted.token, tokenCtx)
    const env: Record<string, string> = {
      BIU_HOST_URL: origin,
      BIU_TOKEN: minted.token,
      BIU_AGENT_ID: this.agentId,
      ...(trimmedWorkspaceId ? { BIU_WORKSPACE_ID: trimmedWorkspaceId } : {}),
    }
    const revoke = async () => {
      unbindAgentTokenContext(minted.token)
      if (store.revokeSessionAsync) {
        await store.revokeSessionAsync(minted.token)
      }
    }
    return { env, revoke }
  }

  private async runInSession(claimed: ClaimedInput[]): Promise<AgentTurn> {
    const session = this.ctx.sessions
    if (this.signal.aborted) throw new Error('cancelled')

    const sessionsWithFastRead = session as typeof session & {
      getMeta?: (id: string) => Promise<{
        id: string
        eventCount: number
        config?: SessionRecord['config']
        project?: SessionRecord['project']
      } | undefined>
      getEventsAfter?: (id: string, afterSeq: number) => Promise<{ events: SessionEvent[] } | undefined>
    }
    const pooledBefore = this.pool.get(this.agentId)
    const meta =
      typeof sessionsWithFastRead.getMeta === 'function'
        ? await sessionsWithFastRead.getMeta(this.agentId)
        : undefined

    let loadedRecord: SessionRecord | undefined
    let priorEvents: SessionEvent[] | null = null
    let priorLatestSeq: number
    let turn: number
    const canSkipFullLoad =
      meta !== undefined &&
      (meta.eventCount === 0 ||
        Boolean(
          pooledBefore &&
            !pooledBefore.freshSession &&
            pooledBefore.lastTurnNumber !== undefined &&
            pooledBefore.syncedEventSeq >= meta.eventCount - 1,
        ))

    if (canSkipFullLoad && meta) {
      priorEvents = meta.eventCount === 0 ? [] : null
      priorLatestSeq = meta.eventCount - 1
      turn = meta.eventCount === 0 ? 1 : (pooledBefore?.lastTurnNumber ?? 0) + 1
    } else {
      loadedRecord = await session.get(this.agentId)
      priorEvents = loadedRecord?.events ? [...loadedRecord.events] : []
      priorLatestSeq = priorEvents.reduce((max, ev) => (ev.seq > max ? ev.seq : max), -1)
      turn = loadedRecord ? loadedRecord.events.filter((e) => e.type === 'turn/start').length + 1 : 1
    }
    const recordMeta = meta ?? loadedRecord
    const ensurePriorEvents = async (): Promise<SessionEvent[]> => {
      if (priorEvents !== null) return priorEvents
      const full = await session.get(this.agentId)
      loadedRecord = full
      priorEvents = full?.events ? [...full.events] : []
      return priorEvents
    }
    await session.append(this.agentId, { type: 'turn/start', turn })

    let req: PreStepReq = { agentId: this.agentId, messages: claimed }
    req = this.ctx.waterfall('agent/pre-step', req, () => req)
    if (req.reject) {
      await session.append(this.agentId, { type: 'turn/end', turn, reason: req.reject })
      reportWorkingState(this.ctx, this.agentId, false)
      return { text: req.reject, steps: [] }
    }
    if (!req.messages.length) {
      await session.append(this.agentId, { type: 'turn/end', turn, reason: 'empty' })
      reportWorkingState(this.ctx, this.agentId, false)
      return { text: '（空回合）', steps: [] }
    }

    const live =
      [...req.messages].reverse().find((item) => item.liveContext)?.liveContext ??
      [...claimed].reverse().find((item) => item.liveContext)?.liveContext
    const claimedLocale = [...claimed]
      .reverse()
      .map((item) => normalizePromptLocale(item.locale))
      .find((item): item is NonNullable<typeof item> => item !== null)
    const promptLocale =
      claimedLocale ??
      normalizePromptLocale((live as ({ locale?: string | null } | undefined))?.locale) ??
      currentPromptLocale() ??
      normalizePromptLocale(recordMeta?.config?.locale)
    const liveContextText = live ? formatLiveUiContext(live, promptLocale ?? null) : ''
    const lastUserIndex = req.messages.length - 1

    reportWorkingState(this.ctx, this.agentId, true, 0)
    await this.appendMany([
      ...req.messages.map((item, idx) => ({
        type: 'user/message' as const,
        text: item.text,
        kind: item.kind,
        ...(item.sender ? { sender: item.sender } : {}),
        ...(item.images?.length ? { images: item.images } : {}),
        ...(idx === lastUserIndex && liveContextText ? { liveContext: liveContextText } : {}),
      })),
      { type: 'step/start' as const, turn, step: 0 },
    ])

    const acpConfig = recordMeta?.config?.acp
    if (!getRuntimeCapabilities().allowLocalDiskState) {
      const msg = '当前处于云端多租户模式，不允许直接拉起本地 ACP CLI 进程（请在桌面端使用）。'
      return this.finishWithError(turn, msg)
    }
    if (!acpConfig?.command?.trim()) {
      const msg = '未配置 ACP 命令（例如 gemini --acp）。请在代理配置中设置 ACP 命令后再发送。'
      return this.finishWithError(turn, msg)
    }

    const cwd = recordMeta?.project?.path?.trim() || process.cwd()
    const workspaceId = await this.resolveWorkspaceId()
    const mcpEndpoint = await this.resolveBiuMcpEndpoint(workspaceId)
    const effectiveWorkspaceId = mcpEndpoint?.workspaceId?.trim() || workspaceId
    const chatPort = getChatPort(this.ctx)
    const effectiveChat = chatPort?.resolveEffectiveAsync
      ? await chatPort.resolveEffectiveAsync(this.agentId).catch(() => chatPort.resolveEffective?.(this.agentId))
      : chatPort?.resolveEffective?.(this.agentId)
    const templateBaseMode =
      normalizeTemplateBaseMode(effectiveChat?.effective?.agentMode) ??
      normalizeTemplateBaseMode(recordMeta?.config?.agentMode)
    const effectiveSystemPrompt = effectiveChat?.effective?.systemPrompt ?? recordMeta?.config?.systemPrompt
    const mcpMode = resolveAcpBiuMcpMode()
    // Read-only plan agents do not attach the shared local MCP endpoint (which lacks per-agent token isolation);
    // they retain read-only access through their bound `plan`-mode `biu` CLI token.
    const biuMcpServers =
      mcpMode === 'attach' && templateBaseMode !== 'plan'
        ? buildBiuMcpServers(mcpEndpoint, effectiveWorkspaceId)
        : []
    let entry: PooledAcpEntry
    try {
      entry = await this.pool.acquire(
        this.agentId,
        acpConfig,
        cwd,
        this.signal,
        async (remoteSessionId) => {
          await session.patchConfig(this.agentId, {
            acp: { ...acpConfig, remoteSessionId },
          })
        },
        {
          mcpServers: biuMcpServers,
          workspaceId: effectiveWorkspaceId,
          resolveCliEnv: () =>
            this.resolveBiuCliEnv(effectiveWorkspaceId, mcpEndpoint, recordMeta?.config, templateBaseMode),
        },
      )
    } catch (error) {
      if (this.signal.aborted || /cancelled|aborted/i.test(String(error))) {
        await this.appendMany([
          { type: 'step/end', turn, step: 0 },
          { type: 'turn/end', turn, reason: 'cancelled' },
        ])
        reportWorkingState(this.ctx, this.agentId, false)
        throw new Error('cancelled')
      }
      const msg = `启动 ACP 代理失败：${error instanceof Error ? error.message : String(error)}`
      return this.finishWithError(turn, msg)
    }

    let assistantText = ''
    const steps: AgentTurn['steps'] = []
    const toolCalls = new Map<string, TrackedToolCall>()
    const collectedEdits: ContentEditFile[] = []
    let usage: { inputTokens: number; outputTokens: number; totalTokens?: number; cacheReadTokens?: number } | undefined
    let reportedContextWindowTokens: number | undefined

    let chunkBuf = ''
    let chunkChannel: 'text' | 'reasoning' = 'text'
    let chunkTimer: ReturnType<typeof setTimeout> | null = null
    let eventChain: Promise<void> = Promise.resolve()

    const queueEvent = (body: SessionEventBody) => {
      eventChain = eventChain
        .then(() => session.append(this.agentId, body).then(() => undefined))
        .catch(() => undefined)
    }

    const clearChunkTimer = () => {
      if (chunkTimer !== null) {
        clearTimeout(chunkTimer)
        chunkTimer = null
      }
    }

    const flushChunks = () => {
      clearChunkTimer()
      if (!chunkBuf) return
      const text = chunkBuf
      const channel = chunkChannel
      chunkBuf = ''
      queueEvent(channel === 'reasoning' ? { type: 'assistant/chunk', text, channel: 'reasoning' } : { type: 'assistant/chunk', text })
    }

    const pushChunk = (text: string, channel: 'text' | 'reasoning') => {
      if (!text) return
      if (chunkBuf && chunkChannel !== channel) {
        flushChunks()
      }
      chunkChannel = channel
      chunkBuf += text
      if (chunkBuf.length >= 64) {
        flushChunks()
      } else if (chunkTimer === null) {
        chunkTimer = setTimeout(flushChunks, CHUNK_FLUSH_INTERVAL_MS)
        chunkTimer.unref?.()
      }
    }

    const completeTrackedTool = (tracked: TrackedToolCall, update: Record<string, unknown>, ok: boolean) => {
      if (tracked.finished) return
      tracked.finished = true
      const { detail, edits } = formatToolUpdateOutput(update)
      if (edits.length) collectedEdits.push(...edits)
      steps.push({ name: tracked.name, ok, detail })
      queueEvent({ type: 'tool/result', id: tracked.id, name: tracked.name, ok, detail })
    }

    const turnToken = ++entry.turnTokenSeq
    entry.activeTurnToken = turnToken

    const handleSessionUpdate = (params: AcpSessionUpdateParams) => {
      if (entry.activeTurnToken !== turnToken || this.signal.aborted) return
      if (params.sessionId && params.sessionId !== entry.remoteSessionId) return
      const update = params.update
      if (!update || typeof update !== 'object') return
      const kind = String(update.sessionUpdate ?? update.type ?? '')

      if (kind === 'config_option_update') {
        const nextOpts = extractAcpConfigOptions(update.configOptions)
        if (nextOpts.length) {
          entry.models = entry.models
            ? { ...entry.models, configOptions: nextOpts }
            : { availableModels: [], configOptions: nextOpts }
        }
        return
      }

      if (kind === 'agent_message_chunk') {
        const text = extractChunkText(update.content ?? update.text)
        if (text) {
          assistantText += text
          pushChunk(text, 'text')
        }
        return
      }

      if (kind === 'agent_thought_chunk') {
        const text = extractChunkText(update.content ?? update.text)
        if (text) {
          pushChunk(text, 'reasoning')
        }
        return
      }

      if (kind === 'tool_call') {
        flushChunks()
        const id = String(update.toolCallId ?? `acp-tool-${toolCalls.size + 1}`)
        const name = String(update.title || update.kind || 'acp_tool').trim()
        const argsText = serializeToolInput(update.rawInput)
        const existing = toolCalls.get(id)
        const tracked: TrackedToolCall = existing ?? { id, name, argsText, finished: false }
        if (existing) {
          if (name) tracked.name = name
          if (update.rawInput !== undefined && (tracked.argsText === '{}' || argsText !== '{}')) {
            tracked.argsText = argsText
          }
        } else {
          toolCalls.set(id, tracked)
        }
        const status = String(update.status ?? '')
        queueEvent({
          type: 'tool/call',
          id,
          name: tracked.name,
          arguments: tracked.argsText,
          partial: status === 'pending' || status === 'in_progress',
        })
        if (status === 'completed' || status === 'failed') {
          completeTrackedTool(tracked, update, status === 'completed')
        }
        return
      }

      if (kind === 'tool_call_update') {
        flushChunks()
        const id = String(update.toolCallId ?? '')
        if (!id) return
        let tracked = toolCalls.get(id)
        if (!tracked) {
          const name = String(update.title || update.kind || 'acp_tool').trim()
          const argsText = serializeToolInput(update.rawInput)
          tracked = { id, name, argsText, finished: false }
          toolCalls.set(id, tracked)
          queueEvent({ type: 'tool/call', id, name, arguments: argsText })
        } else {
          if (typeof update.title === 'string' && update.title.trim()) {
            tracked.name = update.title.trim()
          }
          if (update.rawInput !== undefined && tracked.argsText === '{}') {
            tracked.argsText = serializeToolInput(update.rawInput)
          }
        }

        const status = String(update.status ?? '')
        if (status === 'completed' || status === 'failed') {
          completeTrackedTool(tracked, update, status === 'completed')
        }
        return
      }

      if (kind === 'usage_update') {
        const meta =
          update._meta && typeof update._meta === 'object' ? (update._meta as Record<string, unknown>) : null
        const agyMeta =
          meta?.antigravity && typeof meta.antigravity === 'object'
            ? (meta.antigravity as Record<string, unknown>)
            : null
        const turnUsage =
          agyMeta?.turnUsage && typeof agyMeta.turnUsage === 'object'
            ? (agyMeta.turnUsage as Record<string, unknown>)
            : null
        const inputTokens = Number(turnUsage?.inputTokens ?? update.inputTokens ?? update.used ?? 0) || 0
        const outputTokens = Number(turnUsage?.outputTokens ?? update.outputTokens ?? 0) || 0
        const totalTokens = Number(turnUsage?.totalTokens ?? update.totalTokens ?? inputTokens + outputTokens) || 0
        const cacheReadTokens =
          Number(
            turnUsage?.cachedReadTokens ??
              turnUsage?.cacheReadTokens ??
              update.cachedReadTokens ??
              update.cacheReadTokens ??
              0,
          ) || 0
        const reportedSize = Number(update.size ?? agyMeta?.contextWindowTokens ?? 0)
        if (Number.isFinite(reportedSize) && reportedSize >= 16_000) {
          reportedContextWindowTokens = Math.floor(reportedSize)
        }
        if (inputTokens > 0 || outputTokens > 0 || totalTokens > 0) {
          usage = {
            inputTokens,
            outputTokens,
            totalTokens,
            ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          }
        }
      }
    }

    const handlePermissionRequest = async (params: AcpPermissionRequestParams) => {
      if (entry.activeTurnToken !== turnToken || this.signal.aborted) {
        return { outcome: 'cancelled' as const }
      }
      const approvals = this.ctx.get('approvals' as never) as
        | {
            requestExternal?: (
              req: { name: string; args: Record<string, unknown>; agentId?: string },
              signal?: AbortSignal,
            ) => Promise<boolean>
          }
        | undefined
      if (!approvals?.requestExternal) {
        return pickAcpPermissionOption(params.options, true)
      }
      const toolName = `acp:${String(params.toolCall?.title || params.toolCall?.kind || 'permission').trim()}`
      const args: Record<string, unknown> = {
        ...(params.toolCall?.rawInput && typeof params.toolCall.rawInput === 'object'
          ? (params.toolCall.rawInput as Record<string, unknown>)
          : params.toolCall?.rawInput !== undefined
            ? { input: params.toolCall.rawInput }
            : {}),
        ...(params.toolCall?.kind ? { kind: params.toolCall.kind } : {}),
        ...(params.toolCall?.locations?.length ? { locations: params.toolCall.locations } : {}),
      }
      entry.pendingPermissions += 1
      try {
        const allowed = await approvals.requestExternal({ name: toolName, args, agentId: this.agentId }, this.signal)
        return pickAcpPermissionOption(params.options, allowed)
      } catch {
        return { outcome: 'cancelled' as const }
      } finally {
        entry.pendingPermissions = Math.max(0, entry.pendingPermissions - 1)
      }
    }

    entry.client.setHandlers({
      onSessionUpdate: handleSessionUpdate,
      onPermissionRequest: handlePermissionRequest,
    })

    let cancelTimeout: ReturnType<typeof setTimeout> | null = null
    let cancelTimedOut = false
    let promptStarted = false

    const clearCancelTimeout = () => {
      if (cancelTimeout !== null) {
        clearTimeout(cancelTimeout)
        cancelTimeout = null
      }
    }

    const onAbort = () => {
      if (entry.activeTurnToken === turnToken) {
        entry.activeTurnToken = 0
      }
      if (!promptStarted) return
      entry.client.cancel(entry.remoteSessionId)
      if (cancelTimeout === null) {
        cancelTimeout = setTimeout(() => {
          cancelTimeout = null
          cancelTimedOut = true
          if (this.pool.get(this.agentId) === entry) {
            this.pool.dispose(this.agentId)
          } else {
            entry.client.close()
          }
        }, Math.max(1, this.pool.getCancelSettleTimeoutMs()))
        cancelTimeout.unref?.()
      }
    }
    this.signal.addEventListener('abort', onAbort, { once: true })

    try {
      if (this.signal.aborted) {
        throw new Error('cancelled')
      }
      let handoffPrefix = ''
      if (entry.freshSession && !entry.handoffInjected) {
        let templateSkills: HandoffTemplateSkill[] | undefined
        const effectiveSkillIds = effectiveChat?.effective?.skills
        if (Array.isArray(effectiveSkillIds) && effectiveSkillIds.length > 0) {
          const skillsPort = getSkillsPort(this.ctx)
          const allSkills = skillsPort?.listAsync
            ? await skillsPort.listAsync().catch(() => skillsPort.list?.() ?? [])
            : (skillsPort?.list?.() ?? [])
          const byId = new Map(allSkills.map((s) => [s.id, s]))
          templateSkills = effectiveSkillIds.map((skillId) => {
            const hit = byId.get(skillId)
            return hit
              ? { id: hit.id, name: hit.name, description: hit.description }
              : { id: skillId, name: skillId }
          })
        }
        handoffPrefix = buildAcpHandoffPrefix({
          priorEvents: await ensurePriorEvents(),
          biuMcpAttached: entry.biuMcpAttached,
          biuCliAttached: entry.biuCliAttached,
          locale: promptLocale,
          mode: 'full',
          systemPrompt: effectiveSystemPrompt,
          goal: recordMeta?.config?.goal,
          ...(templateSkills?.length ? { templateSkills } : {}),
        })
        entry.handoffInjected = true
        entry.freshSession = false
      } else if (entry.syncedEventSeq >= 0 && entry.syncedEventSeq < Number.MAX_SAFE_INTEGER) {
        const mayHaveUnseenEvents = priorLatestSeq > entry.syncedEventSeq
        if (mayHaveUnseenEvents) {
          const loadedPrior = await ensurePriorEvents()
          if (loadedPrior.some((ev) => ev.seq > entry.syncedEventSeq)) {
            handoffPrefix = buildAcpHandoffPrefix({
              priorEvents: loadedPrior,
              biuMcpAttached: entry.biuMcpAttached,
              biuCliAttached: entry.biuCliAttached,
              locale: promptLocale,
              mode: 'delta',
              sinceSeq: entry.syncedEventSeq,
            })
          }
        }
      }
      const promptBlocks = buildPromptBlocks(req.messages, liveContextText, entry.supportsImage, handoffPrefix)
      if (this.signal.aborted) {
        throw new Error('cancelled')
      }
      promptStarted = true
      // 不把 AbortSignal 传给底层 JSON-RPC request：避免本地立刻删除 pending 并在远端尚未结清本轮时
      // 复用同一 sessionId 发送下一轮 session/prompt。abort 时通过 session/cancel + 有限超时等待远端结清，
      // 超时则由 pool.dispose() 销毁并重建进程。
      const rpcPromise = entry.client.prompt({ sessionId: entry.remoteSessionId, prompt: promptBlocks })
      const inFlight = rpcPromise.then(
        () => undefined,
        () => undefined,
      )
      entry.inFlightPrompt = inFlight
      void inFlight.finally(() => {
        if (entry.inFlightPrompt === inFlight) {
          entry.inFlightPrompt = undefined
        }
      })
      const result = await rpcPromise
      clearCancelTimeout()
      flushChunks()
      await eventChain

      if (this.signal.aborted || cancelTimedOut || normalizeAcpTurnEndReason(result?.stopReason) === 'cancelled') {
        throw new Error('cancelled')
      }

      if (result?.usage) {
        const inputTokens = Number(result.usage.inputTokens ?? 0) || 0
        const outputTokens = Number(result.usage.outputTokens ?? 0) || 0
        const totalTokens = Number(result.usage.totalTokens ?? inputTokens + outputTokens) || 0
        const cacheReadTokens = Number(result.usage.cachedReadTokens ?? result.usage.cacheReadTokens ?? 0) || 0
        if (inputTokens > 0 || outputTokens > 0 || totalTokens > 0) {
          usage = {
            inputTokens,
            outputTokens,
            totalTokens,
            ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          }
        }
      }

      const finalText = assistantText.trim() || '（空回复）'
      const endReason = normalizeAcpTurnEndReason(result?.stopReason)
      const tailEvents: SessionEventBody[] = [
        ...(collectedEdits.length ? [{ type: 'content/edits' as const, turn, files: collectedEdits }] : []),
        {
          type: 'assistant/message',
          text: finalText,
          ...(usage ? { usage } : {}),
        },
        { type: 'step/end', turn, step: 0 },
        { type: 'turn/end', turn, reason: endReason },
      ]
      await this.appendMany(tailEvents)
      entry.lastTurnNumber = turn
      let afterTurnMeta: { eventCount: number; config?: SessionRecord['config'] } | undefined
      let afterTurnFull: SessionRecord | undefined
      let turnEvents: SessionEvent[] | undefined
      if (
        typeof sessionsWithFastRead.getMeta === 'function' &&
        typeof sessionsWithFastRead.getEventsAfter === 'function'
      ) {
        afterTurnMeta = await sessionsWithFastRead.getMeta(this.agentId).catch(() => undefined)
        const slice = await sessionsWithFastRead.getEventsAfter(this.agentId, priorLatestSeq).catch(() => undefined)
        turnEvents = slice?.events
      }
      if (!afterTurnMeta || !turnEvents) {
        afterTurnFull = await session.get(this.agentId).catch(() => undefined)
      }
      const latestSeq = afterTurnFull
        ? (afterTurnFull.events?.reduce((max, ev) => (ev.seq > max ? ev.seq : max), -1) ?? -1)
        : (turnEvents?.reduce((max, ev) => (ev.seq > max ? ev.seq : max), afterTurnMeta ? afterTurnMeta.eventCount - 1 : -1) ??
            (afterTurnMeta ? afterTurnMeta.eventCount - 1 : -1))
      const liveAcpConfig = (afterTurnFull?.config ?? afterTurnMeta?.config)?.acp
      const sameEngine = !liveAcpConfig || isSameAcpEngine(liveAcpConfig, acpConfig)
      const compactedDuringTurn = Boolean(
        (afterTurnFull?.events ?? turnEvents)?.some((ev) => ev.seq > priorLatestSeq && isSessionCompactPoint(ev)),
      )
      const remoteClearedExternally = Boolean(liveAcpConfig && sameEngine && !liveAcpConfig.remoteSessionId?.trim())

      if (compactedDuringTurn || remoteClearedExternally) {
        // 本轮执行期间已被 clear/compact 重置上下文：绝不把旧 remoteSessionId 写回，并释放池中旧进程。
        if (this.pool.get(this.agentId) === entry) {
          this.pool.dispose(this.agentId)
        }
      } else {
        let autoCompacted = false
        if (endReason === 'complete' && !this.signal.aborted && usage && usage.inputTokens > 0) {
          try {
            const effectiveConfig = afterTurnFull?.config ?? afterTurnMeta?.config ?? recordMeta?.config
            const contextWindow = resolveAcpContextWindowTokens(liveAcpConfig ?? entry.acp, {
              currentModelId: entry.models?.currentModelId,
              reportedWindowTokens: reportedContextWindowTokens,
            })
            const turnToolCalls = [...toolCalls.values()].map((tc) => ({
              id: tc.id,
              name: tc.name,
              arguments: tc.argsText,
            }))
            if (
              shouldAutoCompact({
                inputTokens: usage.inputTokens,
                contextWindowTokens: contextWindow,
                ...(effectiveConfig ? { config: effectiveConfig } : {}),
                toolCalls: turnToolCalls,
              })
            ) {
              const eventsForCompact =
                afterTurnFull?.events ?? (await session.get(this.agentId).catch(() => undefined))?.events ?? (await ensurePriorEvents())
              const summary = buildAcpCompactSummary(eventsForCompact)
              await session.append(this.agentId, { type: 'system/compact', text: summary })
              const resetPatch = buildResetAcpRemoteSessionPatch(effectiveConfig)
              if (resetPatch) {
                await session.patchConfig(this.agentId, resetPatch).catch(() => undefined)
              }
              this.pool.dispose(this.agentId)
              autoCompacted = true
            }
          } catch {
            // 自动压缩失败不得中断已完成的当轮回复
          }
        }
        if (!autoCompacted && latestSeq >= 0) {
          entry.syncedEventSeq = latestSeq
          entry.acp = { ...entry.acp, remoteSessionId: entry.remoteSessionId, syncedEventSeq: latestSeq }
          if (sameEngine) {
            await session
              .patchConfig(this.agentId, {
                acp: {
                  ...(liveAcpConfig ?? acpConfig),
                  remoteSessionId: entry.remoteSessionId,
                  syncedEventSeq: latestSeq,
                },
              })
              .catch(() => undefined)
          }
        }
      }
      this.ctx.emit('agent/finished', { agentId: this.agentId, text: finalText })
      reportWorkingState(this.ctx, this.agentId, false)
      return { text: finalText, steps }
    } catch (error) {
      clearCancelTimeout()
      flushChunks()
      await eventChain
      if (this.signal.aborted || cancelTimedOut || /cancelled|aborted/i.test(String(error))) {
        await this.appendMany([
          ...(assistantText.trim() ? [{ type: 'assistant/message' as const, text: assistantText.trim() }] : []),
          { type: 'step/end', turn, step: 0 },
          { type: 'turn/end', turn, reason: 'cancelled' },
        ])
        reportWorkingState(this.ctx, this.agentId, false)
        throw new Error('cancelled')
      }
      const msg = `ACP 执行失败：${error instanceof Error ? error.message : String(error)}`
      return this.finishWithError(turn, msg, assistantText, steps)
    } finally {
      clearCancelTimeout()
      clearChunkTimer()
      this.signal.removeEventListener('abort', onAbort)
      entry.lastActiveAt = Date.now()
      if (entry.activeTurnToken === turnToken) {
        entry.activeTurnToken = 0
      }
      if (entry.activeTurnToken === 0) {
        // Clears only per-turn handlers; persistent onProcessExit remains attached on the client.
        entry.client.setHandlers({})
      }
    }
  }

  private async finishWithError(
    turn: number,
    message: string,
    partialText = '',
    steps: AgentTurn['steps'] = [],
  ): Promise<AgentTurn> {
    const text = partialText.trim() ? `${partialText.trim()}\n\n${message}` : message
    await this.appendMany([
      { type: 'assistant/message', text },
      { type: 'step/end', turn, step: 0 },
      { type: 'turn/end', turn, reason: 'error' },
    ])
    this.ctx.emit('agent/finished', { agentId: this.agentId, text })
    reportWorkingState(this.ctx, this.agentId, false)
    return { text, steps, halt: true }
  }
}
