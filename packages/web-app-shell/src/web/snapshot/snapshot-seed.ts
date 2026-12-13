import { apiFetch } from '@biu/web-client/api-client'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import { isStorageAvailable, readAccountToken, readActiveWorkspaceId } from '@biu/web-client/storage'
import { getWorkspaceEndpoint } from '@biu/web-client/workspace-transport'

const SNAPSHOT_SEED_KEY = Symbol.for('biu.snapshotSeed')
const SNAPSHOT_SEED_MAX_AGE_MS = 15_000

type SnapshotSeedEntry = {
  scopeKey: string
  createdAt: number
  promise: Promise<Response | null>
}

function getSnapshotSeedBag(): Record<symbol, SnapshotSeedEntry | undefined> {
  return globalThis as Record<symbol, SnapshotSeedEntry | undefined>
}

export function hasAccountToken(): boolean {
  if (!isStorageAvailable('local')) return true
  return Boolean(readAccountToken())
}

export function isLandingPreview(): boolean {
  if (typeof window === 'undefined') return false
  return new URLSearchParams(window.location?.search ?? '').get('landingPreview') === '1'
}

export function currentSnapshotScopeKey(): string {
  const ep = getWorkspaceEndpoint()
  const ws = ep.workspaceId || readActiveWorkspaceId()
  return `${ep.mode}|${ep.origin}|${ws}`
}

/** 快照比 shell 的 fetch 包装更早上；自己带上空间，避免本机第一次 /api/snapshot 没有 workspaceId。 */
export function snapshotRequestHeaders(): HeadersInit {
  const headers: Record<string, string> = {}
  if (typeof window === 'undefined' || isLandingPreview()) return headers
  try {
    const workspaceId = getWorkspaceEndpoint().workspaceId || readActiveWorkspaceId()
    if (workspaceId) headers['x-biu-workspace-id'] = workspaceId
    const token = readAccountToken()
    if (token) headers.authorization = `Bearer ${token}`
  } catch {
    /* ignore */
  }
  return headers
}

export function resetSnapshotSeed(): void {
  delete getSnapshotSeedBag()[SNAPSHOT_SEED_KEY]
}

registerWorkspaceCache('web-snapshot-seed', resetSnapshotSeed)

/** 入口在插件图加载前并行预取 /api/snapshot，由 @biu/web-app-shell/snapshot 消费，省去冷启动一整轮 RTT。 */
export function seedSnapshotFetch(): void {
  if (typeof window === 'undefined') return
  if (!hasAccountToken() && !isLandingPreview()) return
  const scopeKey = currentSnapshotScopeKey()
  const bag = getSnapshotSeedBag()
  const existing = bag[SNAPSHOT_SEED_KEY]
  const now = Date.now()
  if (existing && existing.scopeKey === scopeKey && now - existing.createdAt <= SNAPSHOT_SEED_MAX_AGE_MS) {
    return
  }
  const promise = apiFetch('/api/snapshot', { headers: snapshotRequestHeaders() }).catch(() => null)
  bag[SNAPSHOT_SEED_KEY] = { scopeKey, createdAt: now, promise }
}

export function consumeSeededSnapshot(scopeKey: string): Promise<Response | null> | null {
  const bag = getSnapshotSeedBag()
  const entry = bag[SNAPSHOT_SEED_KEY]
  delete bag[SNAPSHOT_SEED_KEY]
  if (!entry || entry.scopeKey !== scopeKey) return null
  if (Date.now() - entry.createdAt > SNAPSHOT_SEED_MAX_AGE_MS) return null
  return entry.promise
}
