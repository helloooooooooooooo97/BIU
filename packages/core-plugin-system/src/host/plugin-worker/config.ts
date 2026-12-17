import type { ResourceLimits } from 'node:worker_threads'
import { getPluginEnvConfig, parsePluginIsolationMode } from '@biu/host-runtime'
import { getRuntimeCapabilities, getRuntimePolicy } from '@biu/host-runtime/runtime'

export type PluginIsolationMode = 'worker' | 'in-process' | 'auto'
export type ResolvedPluginIsolationMode = 'worker' | 'in-process'
export type PluginWorkerStatus = 'idle' | 'booting' | 'active' | 'failed' | 'disposed'

export const DEFAULT_WORKER_MAX_OLD_GEN_MB = 128
export const DEFAULT_WORKER_MAX_YOUNG_GEN_MB = 32
export const DEFAULT_WORKER_BOOT_TIMEOUT_MS = 10_000
export const DEFAULT_WORKER_RPC_TIMEOUT_MS = 15_000
export const DEFAULT_SHUTDOWN_GRACE_MS = 400
export const DEFAULT_LIVENESS_PING_MS = 250
export const MAX_TRACKED_HANDLERS = 1024
export const MAX_PENDING_INVOCATIONS = 2048
export const MAX_PENDING_PINGS = 256

/**
 * Minimal allowlist of non-secret environment variables forwarded into plugin workers.
 * Host secrets (OPENAI_API_KEY, ANTHROPIC_API_KEY, DEEPSEEK_API_KEY,
 * BIU_SUPER_ADMIN_PASSWORD, BIU_METRICS_TOKEN, BIU_REDIS_URL, BIU_DATABASE_URL,
 * BIU_S3_SECRET_ACCESS_KEY, etc.) are NEVER forwarded.
 */
export const SAFE_WORKER_ENV_KEYS = [
  'NODE_ENV',
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TERM',
  'COLORTERM',
  'FORCE_COLOR',
  'NO_COLOR',
] as const

/** Headers stripped before passing incoming HTTP requests into isolated plugin workers. */
export const STRIPPED_REQUEST_HEADERS = new Set([
  'cookie',
  'authorization',
  'proxy-authorization',
  'x-api-key',
])

/** Explicit per-service RPC method whitelist (strictly scoped to STORE_ALLOWED_SERVICES). */
export const PLUGIN_WORKER_SERVICE_METHODS: Readonly<Record<string, ReadonlySet<string>>> = {
  http: new Set(['route', 'unroute', 'broadcast', 'broadcastWorkspace']),
  tools: new Set(['register', 'unregister', 'annotate', 'unannotate', 'schemas', 'list', 'originOf']),
  database: new Set([
    'collectionsList',
    'stat',
    'attributeGroups',
    'list',
    'collectTag',
    'read',
    'previewStatus',
    'resolveViewFilter',
    'batchUpdate',
    'update',
    'patchTagSandbox',
    'create',
    'duplicate',
    'remove',
    'restore',
    'listTrash',
    'action',
    'content',
    'writeContent',
    'listContentBlocks',
    'mutateContentBlock',
    'listPageRevisions',
    'getPageRevision',
    'restorePageRevision',
    'contentTitle',
    'editContent',
    'editAsset',
    'editDoc',
  ]),
  notices: new Set(['push', 'markSourceRead', 'markAllRead', 'clear']),
  // Safe read-only chat methods only (never expose resolveLlm / API keys).
  chat: new Set(['publicView', 'resolveEffective', 'contextWindowFor']),
  sandbox: new Set(['wrap']),
  contentTurns: new Set([
    'recordEdit',
    'recordCreate',
    'recordUpdate',
    'recordDelete',
    'summaries',
    'snapshot',
  ]),
}

export class PluginWorkerBootTimeoutError extends Error {
  readonly pluginId: string
  readonly timeoutMs: number

  constructor(pluginId: string, timeoutMs: number) {
    super(`plugin "${pluginId}" worker boot timed out after ${timeoutMs}ms`)
    this.name = 'PluginWorkerBootTimeoutError'
    this.pluginId = pluginId
    this.timeoutMs = timeoutMs
  }
}

export class PluginWorkerRpcTimeoutError extends Error {
  readonly pluginId: string
  readonly operation: string
  readonly timeoutMs: number

  constructor(pluginId: string, operation: string, timeoutMs: number) {
    super(`plugin "${pluginId}" worker RPC "${operation}" timed out after ${timeoutMs}ms`)
    this.name = 'PluginWorkerRpcTimeoutError'
    this.pluginId = pluginId
    this.operation = operation
    this.timeoutMs = timeoutMs
  }
}

export interface PluginWorkerHostOptions {
  pluginId: string
  hostFile: string
  installDir?: string
  config?: unknown
  bootTimeoutMs?: number
  rpcTimeoutMs?: number
  shutdownGraceMs?: number
  livenessPingMs?: number
  maxTrackedHandlers?: number
  maxPendingInvocations?: number
  resourceLimits?: Partial<ResourceLimits>
  onFault?: (reason: string, error?: Error) => void | Promise<void>
}

export interface PendingInvocation {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  operation: string
}

export interface PendingPing {
  resolve: (alive: boolean) => void
  timer: ReturnType<typeof setTimeout>
}

export type DisposerFn = () => void | Promise<void>

export type InvocationScopeRunner = <T>(fn: () => T) => T

export function parsePluginIsolationSetting(raw?: string): PluginIsolationMode {
  if (raw === undefined) return getPluginEnvConfig().isolation
  return parsePluginIsolationMode(raw)
}

export function resolvePluginIsolationMode(opts?: {
  isBuiltin?: boolean
  env?: NodeJS.ProcessEnv
}): ResolvedPluginIsolationMode {
  if (opts?.isBuiltin) return 'in-process'
  const env = opts?.env ?? process.env
  const setting = getPluginEnvConfig(env).isolation
  if (setting === 'worker') return 'worker'
  if (setting === 'in-process') return 'in-process'
  if (env.VITEST) return 'in-process'
  const policy = getRuntimePolicy()
  if (policy.authzMode === 'rbac' || getRuntimeCapabilities().isCloudMode) {
    return 'worker'
  }
  return 'in-process'
}

export function resolveWorkerResourceLimits(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: Partial<ResourceLimits>,
): ResourceLimits {
  const maxOldGenerationSizeMb =
    overrides?.maxOldGenerationSizeMb ?? getPluginEnvConfig(env).workerMaxHeapMb
  const maxYoungGenerationSizeMb =
    overrides?.maxYoungGenerationSizeMb ?? DEFAULT_WORKER_MAX_YOUNG_GEN_MB
  return {
    ...overrides,
    maxOldGenerationSizeMb,
    maxYoungGenerationSizeMb,
  }
}

export function resolveWorkerBootTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  override?: number,
): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override)
  }
  return getPluginEnvConfig(env).workerBootTimeoutMs
}

export function resolveWorkerRpcTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  override?: number,
): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override)
  }
  return getPluginEnvConfig(env).workerRpcTimeoutMs
}

export function buildScrubbedWorkerEnv(
  pluginId: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const key of SAFE_WORKER_ENV_KEYS) {
    const val = sourceEnv[key]
    if (typeof val === 'string') clean[key] = val
  }
  clean.BIU_PLUGIN_ID = pluginId
  clean.BIU_PLUGIN_ISOLATED = '1'
  return clean
}
