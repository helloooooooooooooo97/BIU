import { Context } from 'cordis'
import './types.ts'
import './style.css'
import { apiFetch } from '@biu/biu-ui/api-client'
import { registerWorkspaceCache } from '@biu/biu-ui/cache'
import { getWorkspaceEndpoint, installGlobalWorkspaceTransport, syncWorkspaceEndpoint } from '@biu/biu-ui/workspace-transport'
import { isChunkLoadError, reloadForChunkError } from '@biu/biu-ui/render-boundary'
import { markPerfEnd, markPerfStart, startPerfRum } from '@biu/biu-ui/perf-rum'
import { readStorageString } from '@biu/biu-ui/client-storage'
import { isStorageAvailable, readAccountToken, readActiveWorkspaceId } from '@biu/biu-ui/storage'
import { applyStoredTheme } from '@biu/web-app-shell/theme'
import { parseSharePath } from '../packages/core-file-system/src/share-snapshot.ts'
import { DEFAULT_PAGE_PREFS, parsePagePrefs } from '../packages/core-file-system/src/shared/page-prefs.ts'
import { seedHomeSessionFetches } from '../packages/web-session-view/src/web/session-seed.ts'
import { seedChannelFetches } from '../packages/core-chat/src/web/channel-seed.ts'
import { webRuntimeLoaders } from 'virtual:cordis-web-runtime'

const SNAPSHOT_SEED_KEY = Symbol.for('biu.snapshotSeed')
const SNAPSHOT_SEED_MAX_AGE_MS = 15_000

type SnapshotSeedEntry = {
  scopeKey: string
  createdAt: number
  promise: Promise<Response | null>
}

registerWorkspaceCache('web-snapshot-boot-seed', () => {
  delete (globalThis as Record<symbol, unknown>)[SNAPSHOT_SEED_KEY]
})

/** 入口在插件图加载前并行预取 /api/snapshot，由 @biu/web-snapshot 消费，省去冷启动一整轮 RTT。 */
export function seedSnapshotFetch() {
  if (typeof window === 'undefined') return
  const preview = new URLSearchParams(window.location?.search ?? '').get('landingPreview') === '1'
  const hasToken = !isStorageAvailable('local') || Boolean(readAccountToken())
  if (!hasToken && !preview) return
  const ep = getWorkspaceEndpoint()
  const ws = ep.workspaceId || readActiveWorkspaceId()
  const scopeKey = `${ep.mode}|${ep.origin}|${ws}`
  const bag = globalThis as Record<symbol, SnapshotSeedEntry | undefined>
  const existing = bag[SNAPSHOT_SEED_KEY]
  const now = Date.now()
  if (existing && existing.scopeKey === scopeKey && now - existing.createdAt <= SNAPSHOT_SEED_MAX_AGE_MS) {
    return
  }
  const headers: Record<string, string> = {}
  if (!preview) {
    try {
      if (ws) headers['x-biu-workspace-id'] = ws
      const token = readAccountToken()
      if (token) headers.authorization = `Bearer ${token}`
    } catch {
      /* ignore */
    }
  }
  const promise = apiFetch('/api/snapshot', { headers }).catch(() => null)
  bag[SNAPSHOT_SEED_KEY] = { scopeKey, createdAt: now, promise }
}

function isShareHref(pathname = window.location.pathname) {
  return Boolean(parseSharePath(pathname))
}

function applyCachedPagePrefs() {
  if (typeof document === 'undefined') return
  let next = { ...DEFAULT_PAGE_PREFS }
  try {
    const raw = readStorageString('fsdb.pagePrefs', { scope: 'workspace' }) ?? readStorageString('fsdb.pagePrefs')
    if (raw) {
      next = parsePagePrefs(JSON.parse(raw) as unknown)
    } else {
      const legacy = readStorageString('fsdb.pageWidth', { scope: 'workspace' }) ?? readStorageString('fsdb.pageWidth')
      next = { ...DEFAULT_PAGE_PREFS, wide: legacy === 'full' }
    }
  } catch {
    next = { ...DEFAULT_PAGE_PREFS }
  }
  const root = document.documentElement
  root.dataset.widePage = next.wide ? '1' : '0'
  root.dataset.outlineExpand = '1'
  root.dataset.outlinePin = next.outlinePin ? '1' : '0'
  root.dataset.navPin = next.navPin ? '1' : '0'
  root.dataset.bodySize = next.bodySize
  root.dataset.bodyGap = next.bodyGap
}

startPerfRum()
markPerfStart('cold-boot')
applyStoredTheme()
applyCachedPagePrefs()
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault()
    reloadForChunkError()
  })
}
if (!isShareHref()) {
  installGlobalWorkspaceTransport()
  void syncWorkspaceEndpoint()
  seedSnapshotFetch()
  seedHomeSessionFetches()
  seedChannelFetches()
}

const el = document.querySelector<HTMLElement>('#app')
if (!el) throw new Error('#app missing')

/** 不用 top-level await：入口 chunk 还 export 了 cordis Service，
 *  异步分包会再 import 入口；TLA 未结束时 Chrome/Edge 会死锁，Safari 较宽松。 */
export const webBoot = (async () => {
  if (isShareHref()) {
    const { mountShareApp } = await import('./share-mount.tsx')
    mountShareApp(el)
    return
  }
  const ctx = new Context()
  // 并行拉取所有运行时分包，仍按声明顺序注册到 cordis Context，消除冷启动串行瀑布。
  const pendingLoaders = webRuntimeLoaders.map((item) => {
    const loaded = item.load()
    loaded.catch(() => undefined)
    return { item, loaded }
  })
  for (const { item, loaded } of pendingLoaders) {
    try {
      const mod = await loaded
      const extra = item.id === 'react-host' ? { el } : item.config ?? undefined
      await ctx.plugin(mod, extra)
    } catch (error) {
      if (isChunkLoadError(error) && reloadForChunkError()) return
      throw error
    }
  }
  markPerfEnd('cold-boot')
})()
