import type { SqlDriverPort } from '@biu/host-runtime/ports'
import type { Context } from 'cordis'
import type { CatalogEntry, PluginContributes } from '@biu/host-hub'
import type { getAccountService } from '@biu/host-account'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { PluginCreateInput, StoreManifestFields } from './plugin-create.ts'
import type { PluginVersionStore, ReleaseSnapshotEntry, SourceSnapshotEntry, TakedownRecord } from './version-store.ts'
import type { WebContractReport } from './web-verify.ts'

export const rbacEnforced = () => getRuntimePolicy().authzMode === 'rbac'
export const hostPluginCodeAllowed = () => getRuntimePolicy().allowHostPluginCode

export const CLOUD_HOST_PLUGIN_ERROR =
  '云端空间禁止创建、打包或运行非内置的服务端 host.js 插件；请改为纯前端插件（webJs / web/index.tsx），后端能力请使用远程 MCP'

export const MAX_SANDBOX_FILE_BYTES = 512 * 1024
export const MAX_SANDBOX_BATCH_FILES = 32
export const FORBIDDEN_SANDBOX_DIRS = new Set(['node_modules', '.git'])

export const ALLOWED_FILES = new Set(['manifest.json', 'host.js', 'web.js'])
export const README_FILE = 'README.md'
/** pack 进 .plugin 的可执行代码；版本号按这两个文件一起算。 */
export const PLUGIN_CODE_FILES = ['host.js', 'web.js'] as const
export const PACKED_MEDIA = /\.(mp3|wav|ogg|m4a)$/i

export function isSafeId(id: string) {
  return /^[a-z][a-z0-9-]{1,40}$/.test(id)
}

export type StoreListing = {
  id: string
  name: string
  blurb: string
  tags: string[]
  author: string
  authorUrl: string
  enabled: boolean
  activationScope?: string
  running: boolean
  bytes: number
  createdAt: number
  updatedAt: number
  lastRunAt: number | null
  hasHost: boolean
  hasWeb: boolean
  builtin?: boolean
  /** 已安装 host.js + web.js 的内容短哈希，与加载 URL 的 v 参数一致。 */
  codeVersion?: string
  /** 当前运行/锁定版本的展示版本号（如 v1、v2）。 */
  versionLabel?: string
  /** 当前已发布的最新版本哈希（若用户锁定在旧版本，可与 codeVersion 不同）。 */
  latestVersion?: string
  /** 当前已发布的最新版本展示号（如 v3）。 */
  latestVersionLabel?: string
  /** 当前账号锁定的版本哈希。 */
  pinnedVersion?: string
  /** 已归档不可变发布版本总数。 */
  versionCount?: number
  /** 已归档不可变源码快照总数。 */
  sourceSnapshotCount?: number
  /** 原开发源已删除或权限已收回，当前运行在用户自己的独立锁定快照上。 */
  detached?: boolean
  /** 经超级管理员审核上架的全站公共插件（保留原作者署名，非官方内置）。 */
  publicPlugin?: boolean
  /** 已审核公开的版本数量。 */
  publicVersionCount?: number
  /** 超级管理员合规强制下架标记。 */
  takedown?: boolean
  takedownReason?: string
  headless?: boolean
}

export type StoreManifest = StoreManifestFields

export type StoreHub = {
  adopt(entry: CatalogEntry): Promise<unknown>
  drop(id: string): Promise<unknown>
  markPluginFailed?(id: string, reason: string): Promise<void> | void
  snapshot(): { plugins: Array<{ id: string; enabled?: boolean; state?: string; error?: string; web?: string }> }
}

export type StoreState = {
  enabled: string[]
  lastRunAt: Record<string, number>
  pinnedVersions: Record<string, string>
}

type BaseStoreAccountStore = NonNullable<ReturnType<typeof getAccountService>>['store']

export type StoreAccountStore = BaseStoreAccountStore & {
  listPublicPluginReleasesAsync?: (
    pluginId?: string,
    opts?: { includeTakenDown?: boolean },
  ) => Promise<ReturnType<BaseStoreAccountStore['listPublicPluginReleases']>>
  isPublicPluginReleaseAsync?: (pluginId: string, versionHash: string) => Promise<boolean>
  getPluginTakedownAsync?: (pluginId: string) => Promise<ReturnType<BaseStoreAccountStore['getPluginTakedown']>>
  pinnedPluginVersionAsync?: (accountId: string, workspaceId: string, pluginId: string) => Promise<string | null>
  getUserPluginInstallAsync?: (
    accountId: string,
    workspaceId: string,
    pluginId: string,
  ) => Promise<ReturnType<BaseStoreAccountStore['getUserPluginInstall']>>
  setUserPluginInstallAsync?: (
    accountId: string,
    workspaceId: string,
    pluginId: string,
    input: Parameters<BaseStoreAccountStore['setUserPluginInstall']>[3],
  ) => Promise<void>
  setUserPluginInstallEnabledAsync?: (
    accountId: string,
    workspaceId: string,
    pluginId: string,
    enabled: boolean,
  ) => Promise<void>
  loadedPluginIdsAsync?: () => Promise<string[]>
  anyActiveUserPluginVersionAsync?: (pluginId: string) => Promise<string | null>
  hasAnyUserPluginInstallAsync?: (pluginId: string, enabledOnly?: boolean) => Promise<boolean>
  removePluginPackageAsync?: (actorId: string, pluginId: string) => Promise<void>
  forgetPluginLoadsAsync?: (pluginId: string) => Promise<void>
  pluginLoadsForAsync?: (accountId: string, workspaceId: string) => Promise<string[]>
  listUserPluginInstallsAsync?: (
    accountId: string,
    workspaceId: string,
  ) => Promise<ReturnType<BaseStoreAccountStore['listUserPluginInstalls']>>
  listPublicPluginSubmissionsAsync?: (
    filter?: Parameters<BaseStoreAccountStore['listPublicPluginSubmissions']>[0],
  ) => Promise<ReturnType<BaseStoreAccountStore['listPublicPluginSubmissions']>>
  setPluginTakedownAsync?: (
    pluginId: string,
    active: boolean,
    opts?: Parameters<BaseStoreAccountStore['setPluginTakedown']>[2],
  ) => Promise<void>
  submitPublicPluginAsync?: (
    input: Parameters<BaseStoreAccountStore['submitPublicPlugin']>[0],
  ) => Promise<ReturnType<BaseStoreAccountStore['submitPublicPlugin']>>
  reviewPublicPluginSubmissionAsync?: (
    submissionId: string,
    opts: Parameters<BaseStoreAccountStore['reviewPublicPluginSubmission']>[1],
  ) => Promise<ReturnType<BaseStoreAccountStore['reviewPublicPluginSubmission']>>
  revokePublicPluginAsync?: (pluginId: string, versionHash?: string, actorId?: string) => Promise<void>
}

export type SandboxSummary = {
  id: string
  name: string
  blurb: string
  tags: string[]
  author: string
  authorUrl: string
  builtin?: boolean
  hasHost: boolean
  hasWeb: boolean
  headless?: boolean
  createdAt: number
  updatedAt: number
}

export type PluginVersionReleaseView = {
  seq: number
  label: string
  codeHash: string
  sourceHash?: string
  createdAt: number
  actorId?: string
  hasWeb: boolean
  hasHost: boolean
  bytes: number
  name: string
  blurb: string
  isPublic: boolean
  submissionStatus?: 'pending' | 'approved' | 'rejected' | 'revoked'
  reviewNote?: string
}

export type PluginVersionsResult = {
  pluginId: string
  latestVersion: string | null
  latestLabel: string | null
  installedVersion: string | null
  installedLabel: string | null
  detached: boolean
  publicPlugin: boolean
  canManageSource: boolean
  isSuperAdmin: boolean
  takedown: TakedownRecord | null
  releases: PluginVersionReleaseView[]
  sources: SourceSnapshotEntry[]
}

export type MarketplacePluginItem = {
  id: string
  name: string
  blurb: string
  description?: string
  contributes?: PluginContributes
  version: string
  minAppVersion?: string
  author: string
  authorUrl: string
  repository?: string
  license?: string
  tags: string[]
  hasWeb: boolean
  hasHost: boolean
  headless?: boolean
  source: 'instance' | 'github'
  downloadKind: 'instance-release' | 'github-release-zip' | 'github-repo'
  sha256?: string
  installed: boolean
  running: boolean
  builtin: boolean
  installedVersion?: string
  compatible: boolean
  incompatibleReason?: string
}

export type MarketplaceListResult = {
  registryUrl: string
  registrySource: 'remote' | 'local-fallback' | 'unavailable'
  registryError?: string
  hostVersion: string
  allowHostPluginCode: boolean
  items: MarketplacePluginItem[]
}

export type PackPluginResult = {
  id: string
  sandboxPath: string
  pluginPath: string
  codeVersion: string
  versionLabel: string
  versionCreated: boolean
  sourceHash?: string
  sourceLabel?: string
  verified?: WebContractReport
}

export type InstallVersionResult = {
  id: string
  codeVersion: string
  versionLabel: string
  listing: StoreListing | undefined
}

export type PluginBroadcastScope = {
  scope?: 'account' | 'workspace' | 'global'
  workspaceId?: string
  accountId?: string
}

/** Narrow internal facade passed from PluginStoreService to domain sub-modules. */
export interface PluginStoreInternals {
  readonly ctx: Context
  readonly pluginDir: string
  readonly sandboxDir: string
  readonly versionsDir: string
  readonly versionStore: PluginVersionStore
  getState(): StoreState
  updateState(updater: (prev: StoreState) => StoreState): Promise<void>
  getListCache(): StoreListing[] | null
  setListCache(items: StoreListing[] | null): void
  invalidateList(): void
  hub(): StoreHub
  accountStore(): StoreAccountStore | undefined
  contentSqlDriver(): SqlDriverPort | null
  isEnabled(id: string): boolean
  setEnabled(id: string, enabled: boolean): Promise<void>
  setLocalPinnedVersion(id: string, codeHash: string | null): Promise<void>
  touchLastRun(id: string): Promise<void>
  broadcastPluginUpdate(opts?: PluginBroadcastScope): void
  pluginPath(id: string): string
  sandboxPath(id: string): string
  isBuiltin(id: string): boolean
  isTakenDown(id: string): boolean
  isTakenDownAsync(id: string): Promise<boolean>
  approvedPublicHashesFor(id: string): Set<string>
  approvedPublicHashesForAsync(id: string): Promise<Set<string>>
  isPublicPlugin(id: string): boolean
  isPublicPluginAsync(id: string): Promise<boolean>
  takedownInfo(id: string): TakedownRecord | null
  takedownInfoAsync(id: string): Promise<TakedownRecord | null>
  assertNotTakenDown(id: string): void
  assertNotTakenDownAsync(id: string): Promise<void>
  viewerIsSuperAdmin(): boolean
  viewerIsSuperAdminAsync(): Promise<boolean>
  viewerHasOwnInstall(id: string): boolean
  viewerHasOwnInstallAsync(id: string): Promise<boolean>
  viewerCanReadSourceRecord(id: string): boolean
  viewerCanReadSourceRecordAsync(id: string): Promise<boolean>
  viewerCanManageSource(id: string): boolean
  viewerCanManageSourceAsync(id: string): Promise<boolean>
  requireBuiltinManager(id: string): void
  requireBuiltinManagerAsync(id: string): Promise<void>
  assertNotTakenByOtherWorkspace(id: string): void
  assertNotTakenByOtherWorkspaceAsync(id: string): Promise<void>
  requireWorkspaceMember(): void
  requireWorkspaceMemberAsync(): Promise<void>
  canSeeSandboxes(): boolean
  canSeeSandboxesAsync(): Promise<boolean>
  ensureLegacyReleaseCaptured(id: string): Promise<ReleaseSnapshotEntry | null>
  ensurePacked(id: string): Promise<string | null>
  findPluginDir(id: string): Promise<string | null>
  mountInstalled(id: string, releaseDir?: string): Promise<StoreManifest>
  mountFromDisk(manifest: StoreManifest, dir: string): Promise<void>
  withPluginOpLock<T>(id: string, fn: () => Promise<T>): Promise<T>
  warnReadme(error: unknown): void
  list(): Promise<StoreListing[]>
  pack(id: string): Promise<PackPluginResult>
  initSandbox(input: PluginCreateInput): Promise<{
    id: string
    sandboxPath: string
    sourceHash?: string
    sourceLabel?: string
  }>
  installVersion(id: string, versionOrHash?: string): Promise<InstallVersionResult>
  uninstall(id: string): Promise<void>
  readReadme(id: string): Promise<string>
  submitPublicPlugin(
    id: string,
    versionOrHash?: string,
    note?: string,
  ): Promise<ReturnType<NonNullable<StoreAccountStore['submitPublicPlugin']>>>
}
