import { Context } from 'cordis'
import './types.ts'
import './style.css'
import { installGlobalWorkspaceTransport, syncWorkspaceEndpoint } from '@biu/biu-ui/workspace-transport'
import { isChunkLoadError, reloadForChunkError } from '@biu/biu-ui/render-boundary'
import { markPerfEnd, markPerfStart, startPerfRum } from '@biu/biu-ui/perf-rum'
import { readStorageString } from '@biu/biu-ui/client-storage'
import { applyStoredTheme } from '@biu/web-app-shell/theme'
import { parseSharePath } from '../packages/core-file-system/src/share-snapshot.ts'
import { DEFAULT_PAGE_PREFS, parsePagePrefs } from '../packages/core-file-system/src/shared/page-prefs.ts'
import { seedHomeSessionFetches } from '../packages/web-session-view/src/web/session-seed.ts'
import { seedChannelFetches } from '../packages/core-chat/src/web/channel-seed.ts'
import { webRuntimeLoaders } from 'virtual:cordis-web-runtime'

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
