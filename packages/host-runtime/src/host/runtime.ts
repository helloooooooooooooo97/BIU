import type { Context } from 'cordis'
import {
  CLOUD_POSTGRES_REQUIRED_ERROR,
  hasExplicitCloudTopologyEnv,
  isCloudDeploymentEnv,
  isPostgresUrl,
  resolveDatabaseUrl,
  resolveRedisUrl,
} from './env.ts'
import { currentRequestWorkspaceId, isOnlineRuntime } from './data-paths.ts'
import { getAccountPort, type AccountServicePort, type SqlDialect } from './ports.ts'

export { CLOUD_POSTGRES_REQUIRED_ERROR, hasExplicitCloudTopologyEnv, isCloudDeploymentEnv }

export type HostProfile = 'desktop' | 'cloud-api' | 'cloud-worker' | 'all'
export type ConcreteHostProfile = Exclude<HostProfile, 'all'>
export type DeploymentTopology = 'desktop' | 'cloud-monolith' | 'cloud-split'

const VALID_HOST_PROFILES = new Set<HostProfile>(['desktop', 'cloud-api', 'cloud-worker', 'all'])

export function resolveHostProfile(env: Record<string, string | undefined> = process.env): HostProfile {
  const raw = String(env.BIU_PROFILE ?? '').trim().toLowerCase() as HostProfile
  if (VALID_HOST_PROFILES.has(raw)) return raw
  if (env.BIU_ONLINE === '0') return 'desktop'
  if (env.BIU_ONLINE === '1') return 'cloud-api'
  return 'all'
}

export type HostMode = 'cloud' | 'desktop'
export type AuthzMode = 'rbac' | 'local-allow-all'
export type SandboxPolicy = 'required' | 'off'

export interface RuntimePolicy {
  /** Resolved deployment profile driving this policy matrix. */
  profile: HostProfile
  hostMode: HostMode
  /** Whether this host process accepts inbound HTTP/WS traffic (false for headless cloud-worker). */
  acceptsHttpTraffic: boolean
  /** Whether RBAC / workspace membership / builtin plugin guards are enforced. */
  authzMode: AuthzMode
  /** Whether users may submit/store their own LLM API keys on this host. */
  acceptsUserApiKeys: boolean
  /** Whether persisted user secrets (LLM API keys) must be encrypted at rest. */
  encryptSecretsAtRest: boolean
  /** Whether this host can link to an external cloud host. */
  allowCloudLinking: boolean
  /** Sandbox requirement for shell/subprocess execution. */
  sandboxPolicy: SandboxPolicy
  /** Whether background handlers may fall back to account activeWorkspaceId(). */
  allowImplicitActiveWorkspace: boolean
  /** Whether spawning arbitrary host processes outside sandbox (lsp_start, stdio MCP) is allowed. */
  allowHostProcess: boolean
  /** Whether user/store plugins may author, bundle, or load server-side host.js code in the main Node process. */
  allowHostPluginCode: boolean
  /** Whether binding arbitrary host filesystem paths or OS directory pickers is allowed. */
  allowHostPathBinding: boolean
  /** Whether workspaces are isolated into per-workspace directories under dataHome. */
  isolateWorkspaceDirs: boolean
  /** Whether multi-tenant quotas (sandbox concurrency, WS per-account cap, auth rate limit) are enforced. */
  enforceTenantQuotas: boolean
  /** Whether workspace member and guest invitations are supported on this host. */
  allowWorkspaceInvites: boolean
}

export interface RuntimePolicyOptions {
  profile?: HostProfile
  overrides?: Partial<RuntimePolicy>
}

/**
 * Unified runtime policy derived from the host deployment profile.
 * Business plugins should query capabilities here instead of branching on BIU_ONLINE / BIU_PROFILE directly.
 */
export function getRuntimePolicy(input?: boolean | RuntimePolicyOptions): RuntimePolicy {
  let rawProfile: HostProfile
  let overrides: Partial<RuntimePolicy> | undefined

  if (typeof input === 'boolean') {
    rawProfile = input ? 'cloud-api' : 'desktop'
  } else {
    rawProfile = input?.profile ?? resolveHostProfile()
    overrides = input?.overrides
  }

  const effectiveProfile: ConcreteHostProfile =
    rawProfile === 'all' ? (isOnlineRuntime() ? 'cloud-api' : 'desktop') : rawProfile

  const base: RuntimePolicy =
    effectiveProfile === 'desktop'
      ? {
          profile: 'desktop',
          hostMode: 'desktop',
          acceptsHttpTraffic: true,
          authzMode: 'local-allow-all',
          acceptsUserApiKeys: true,
          encryptSecretsAtRest: false,
          allowCloudLinking: true,
          sandboxPolicy: 'off',
          allowImplicitActiveWorkspace: true,
          allowHostProcess: true,
          allowHostPluginCode: true,
          allowHostPathBinding: true,
          isolateWorkspaceDirs: false,
          enforceTenantQuotas: false,
          allowWorkspaceInvites: false,
        }
      : {
          profile: effectiveProfile,
          hostMode: 'cloud',
          acceptsHttpTraffic: effectiveProfile !== 'cloud-worker',
          authzMode: 'rbac',
          acceptsUserApiKeys: true,
          encryptSecretsAtRest: true,
          allowCloudLinking: false,
          sandboxPolicy: 'required',
          allowImplicitActiveWorkspace: false,
          allowHostProcess: false,
          allowHostPluginCode: false,
          allowHostPathBinding: false,
          isolateWorkspaceDirs: true,
          enforceTenantQuotas: true,
          allowWorkspaceInvites: true,
        }

  return overrides ? { ...base, ...overrides } : base
}

export interface RuntimeCapabilities {
  readonly isCloudMode: boolean
  readonly isDesktopMode: boolean
  readonly isMultiTenant: boolean
  readonly allowLocalDiskState: boolean
  readonly allowHostPluginCode: boolean
  readonly requireEncryptionKey: boolean
}

/**
 * Centralized high-level runtime capabilities derived from `getRuntimePolicy()`.
 * Prefer querying capabilities here instead of branching on `BIU_ONLINE` or `BIU_PROFILE` directly.
 */
export function getRuntimeCapabilities(env?: Record<string, string | undefined>): RuntimeCapabilities {
  let policy: RuntimePolicy
  if (env) {
    const rawProfile = resolveHostProfile(env)
    const effectiveProfile: ConcreteHostProfile =
      rawProfile === 'all' ? (env.BIU_ONLINE === '1' ? 'cloud-api' : 'desktop') : rawProfile
    policy = getRuntimePolicy({ profile: effectiveProfile })
  } else {
    policy = getRuntimePolicy()
  }
  const isCloudMode = policy.hostMode === 'cloud'
  const isDesktopMode = policy.hostMode === 'desktop'
  return Object.freeze({
    isCloudMode,
    isDesktopMode,
    isMultiTenant: policy.authzMode === 'rbac' && policy.enforceTenantQuotas,
    allowLocalDiskState: isDesktopMode,
    allowHostPluginCode: policy.allowHostPluginCode,
    requireEncryptionKey: policy.encryptSecretsAtRest,
  })
}

function accountServiceOf(ctx: Context): AccountServicePort | undefined {
  return getAccountPort(ctx)
}

/**
 * Resolve the effective workspaceId for the current execution scope.
 * In cloud mode, never falls back to peekActiveWorkspaceId() outside an explicit request scope.
 */
export function resolveScopedWorkspaceId(ctx: Context, explicitWorkspaceId = ''): string {
  const explicit = explicitWorkspaceId.trim()
  if (explicit) return explicit
  const fromRequest = currentRequestWorkspaceId().trim()
  if (fromRequest) return fromRequest
  if (!getRuntimePolicy().allowImplicitActiveWorkspace) return ''
  return String(accountServiceOf(ctx)?.store?.peekActiveWorkspaceId?.() ?? '').trim()
}

export type SandboxDriverKind = 'bwrap' | 'sandbox-exec' | 'container' | 'env-only' | 'none'

function isTruthyFlag(raw: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(String(raw ?? '').trim())
}

/**
 * True when running inside an isolated Docker/OCI container that opts into container-level
 * sandboxing (`BIU_CONTAINER_SANDBOX=1`) when nested `bwrap` user/PID namespaces are blocked
 * by unprivileged container seccomp profiles.
 */
export function isContainerSandboxEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return isTruthyFlag(env.BIU_CONTAINER_SANDBOX)
}

export interface ResolveDeploymentTopologyOptions {
  env?: Record<string, string | undefined>
  profile?: HostProfile
  sqlDialect?: SqlDialect
  sqlDistributed?: boolean
  realtimeDistributed?: boolean
  blobDriver?: string
  agentDispatchDistributed?: boolean
}

/**
 * Classifies the active BIU runtime into one of the 3 supported deployment topologies:
 * - `desktop`: local desktop runtime (`BIU_ONLINE=0` / `BIU_PROFILE=desktop`), backed by SQLite.
 * - `cloud-monolith`: single cloud service backed by PostgreSQL 16 (+ optional Redis/S3) executing HTTP + agents together.
 * - `cloud-split`: horizontally scaled `cloud-api` web/API replicas + headless `cloud-worker` replicas sharing PostgreSQL 16 + Redis.
 *
 * Cloud topologies fail fast when PostgreSQL is not configured (SQLite is desktop-only).
 */
export function resolveDeploymentTopology(opts: ResolveDeploymentTopologyOptions = {}): DeploymentTopology {
  const env = opts.env ?? process.env
  const explicitMode = String(env.BIU_DEPLOYMENT_MODE ?? '').trim().toLowerCase()
  if (explicitMode === 'desktop') return 'desktop'
  if (explicitMode === 'standalone') {
    throw new Error(
      'Invalid BIU_DEPLOYMENT_MODE "standalone": standalone SQLite cloud mode has been removed. ' +
        'Cloud deployments require PostgreSQL 16 (use cloud-monolith or cloud-split; SQLite is desktop-only).',
    )
  }

  const hasPostgres =
    opts.sqlDialect !== undefined
      ? opts.sqlDialect === 'postgres'
      : Boolean(opts.sqlDistributed) || isPostgresUrl(resolveDatabaseUrl(env))

  if (explicitMode === 'monolith' || explicitMode === 'cloud-monolith') {
    if (!hasPostgres) throw new Error(CLOUD_POSTGRES_REQUIRED_ERROR)
    return 'cloud-monolith'
  }
  if (explicitMode === 'split' || explicitMode === 'cloud-split') {
    if (!hasPostgres) throw new Error(CLOUD_POSTGRES_REQUIRED_ERROR)
    return 'cloud-split'
  }

  const rawProfile = opts.profile ?? resolveHostProfile(env)
  const online = env.BIU_ONLINE !== undefined ? env.BIU_ONLINE === '1' : opts.env ? false : isOnlineRuntime()
  const effectiveProfile: ConcreteHostProfile =
    rawProfile === 'all' ? (online ? 'cloud-api' : 'desktop') : rawProfile

  if (effectiveProfile === 'desktop') return 'desktop'

  if (!hasPostgres) {
    throw new Error(CLOUD_POSTGRES_REQUIRED_ERROR)
  }

  if (effectiveProfile === 'cloud-worker') return 'cloud-split'

  const hasDistributedDispatch =
    opts.agentDispatchDistributed !== undefined ? opts.agentDispatchDistributed : Boolean(resolveRedisUrl(env))

  const runsAgentInProcess =
    !hasDistributedDispatch ||
    rawProfile === 'all' ||
    isTruthyFlag(env.BIU_AGENT_WORKER) ||
    isTruthyFlag(env.BIU_AGENT_LOCAL_FALLBACK)

  return runsAgentInProcess ? 'cloud-monolith' : 'cloud-split'
}

/**
 * Fail-closed guard for cloud multi-tenant sandbox execution.
 * In cloud mode (`sandboxPolicy === 'required'`), accepts OS-level sandboxes (`bwrap`, `sandbox-exec`),
 * explicit isolated container sandbox mode (`BIU_CONTAINER_SANDBOX=1` with `container` or `env-only`),
 * or local development opt-out (`BIU_ALLOW_UNSAFE_SANDBOX=1`).
 */
export function assertSandboxDriverAllowed(
  driver: SandboxDriverKind,
  policy: RuntimePolicy = getRuntimePolicy(),
  env: Record<string, string | undefined> = process.env,
): void {
  if (policy.sandboxPolicy !== 'required') return
  if (driver === 'bwrap' || driver === 'sandbox-exec') return
  if ((driver === 'container' || driver === 'env-only') && isContainerSandboxEnabled(env)) return
  if (env.BIU_ALLOW_UNSAFE_SANDBOX === '1') return
  throw new Error(
    `Cloud runtime requires an OS-level sandbox (bwrap on Linux or sandbox-exec on macOS), got "${driver}". ` +
      'Install bwrap, set BIU_CONTAINER_SANDBOX=1 inside isolated Docker/OCI containers where nested user namespaces are restricted by seccomp, ' +
      'or set BIU_ALLOW_UNSAFE_SANDBOX=1 for local development only.',
  )
}
