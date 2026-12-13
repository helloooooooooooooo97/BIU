import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { clientLog, clientLogErrorText } from '@biu/web-client/event-log'
import {
  installedPageBlocksFromRows,
  listedPluginKnown,
  onSlashCatalogOpen,
  setInstalledPageBlocks,
  setListedPluginIds,
} from '@biu/core-editor/slash-memory'
import {
  ENABLE_PAGE_BLOCK_PLUGIN,
  PAGE_BLOCK_PLUGIN_PHASE,
  pendingPageBlockEnableIds,
} from '@biu/core-editor/page-block-meta'
import { tPlugins } from './locales/index.ts'

export { ENABLE_PAGE_BLOCK_PLUGIN, PAGE_BLOCK_PLUGIN_PHASE }

type PluginFlags = { installed: boolean; running: boolean; sandbox: boolean }

const starting = new Map<string, Promise<void>>()

function flag(value: unknown) {
  return value === true || value === 'true'
}

async function readPluginFlags(id: string): Promise<PluginFlags | null> {
  const res = await apiFetch(`/api/db/read?path=${encodeURIComponent(`/plugins/${id}`)}`)
  if (res.status === 404) return null
  const body = (await res.json().catch(() => ({}))) as { error?: string; value?: Record<string, unknown> }
  if (!res.ok) throw new Error(body.error || res.statusText)
  const value = body.value ?? {}
  return { installed: flag(value.installed), running: flag(value.running), sandbox: flag(value.sandbox) }
}

async function postPluginAction(id: string, action: 'pack' | 'start') {
  const res = await apiFetch('/api/db/action', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: `/plugins/${id}`, action }),
  })
  const body = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new Error(body.error || res.statusText)
}

/**
 * 页面里把插件跑起来。start 的 when 是「已安装且未运行」：
 * 已经在跑再调会 400，纯沙箱要先 pack。先看记录，只发能成功的动作。
 */
export function startStorePlugin(id: string) {
  const pending = starting.get(id)
  if (pending) return pending
  const job = enableStorePlugin(id).finally(() => {
    if (starting.get(id) === job) starting.delete(id)
  })
  starting.set(id, job)
  return job
}

function missingPluginError(id: string) {
  const error = new Error(`unknown plugin: ${id}`)
  error.name = 'PageBlockPluginMissing'
  return error
}

function isMissingPlugin(error: unknown) {
  return error instanceof Error && (error.name === 'PageBlockPluginMissing' || error.message.startsWith('unknown plugin:'))
}

async function enableStorePlugin(id: string) {
  try {
    if (listedPluginKnown(id) === false) throw missingPluginError(id)
    const row = await readPluginFlags(id)
    if (!row) throw missingPluginError(id)
    reportPhase(id, 'loading')
    clientLog('info', 'page-block', `${id} installed=${row.installed} running=${row.running} sandbox=${row.sandbox}`)
    if (row.running) {
      clientLog('info', 'page-block', tPlugins('log.alreadyRunning', { id }))
      return
    }
    if (!row.installed) {
      if (!row.sandbox) throw new Error(`plugin not installed: ${id}`)
      clientLog('info', 'page-block', tPlugins('log.sandboxPackBeforeStart', { id }))
      await postPluginAction(id, 'pack')
    } else {
      clientLog('info', 'page-block', tPlugins('log.installedStarting', { id }))
    }
    await postPluginAction(id, 'start')
    clientLog('info', 'page-block', tPlugins('log.startDone', { id }))
  } catch (error) {
    if (!isMissingPlugin(error)) {
      clientLog('error', 'page-block', tPlugins('log.enableFailed', { id, error: clientLogErrorText(error) }))
    }
    throw error
  }
}

export function pageBlockPluginFromEvent(event: Event) {
  const detail = (event as CustomEvent<{ plugin?: unknown; kind?: unknown }>).detail
  const plugin = typeof detail?.plugin === 'string' ? detail.plugin.trim() : ''
  return plugin
}

function reportPhase(plugin: string, phase: 'ready' | 'failed' | 'missing' | 'loading') {
  emitAppEvent(PAGE_BLOCK_PLUGIN_PHASE, { plugin, phase })
}

export function listenEnablePageBlockPlugin() {
  const run = (plugin: string) => {
    void startStorePlugin(plugin)
      .then(() => reportPhase(plugin, 'ready'))
      .catch((error) => reportPhase(plugin, isMissingPlugin(error) ? 'missing' : 'failed'))
  }
  const off = onAppEvent(ENABLE_PAGE_BLOCK_PLUGIN, (_detail, event) => {
    const plugin = pageBlockPluginFromEvent(event)
    if (!plugin) return
    const alreadyRunning = (event as CustomEvent<{ alreadyRunning?: unknown }>).detail?.alreadyRunning === true
    if (alreadyRunning) {
      reportPhase(plugin, 'ready')
      return
    }
    run(plugin)
  })
  // 页面块的 layout effect 往往比插件系统的 effect 更早，事件已经丢了。
  for (const plugin of pendingPageBlockEnableIds()) run(plugin)
  return off
}

const PLUGIN_WATCH_COLUMNS = 'id,title,blurb,tags,installed,running,hasWeb,headless'

async function fetchPluginCatalogRows(columns = PLUGIN_WATCH_COLUMNS): Promise<Record<string, unknown>[] | null> {
  const rows: Record<string, unknown>[] = []
  let offset = 0
  const limit = 200
  for (;;) {
    const params = new URLSearchParams({
      path: '/plugins',
      limit: String(limit),
      offset: String(offset),
      columns,
    })
    const res = await apiFetch(`/api/db/list?${params}`)
    if (!res.ok) return null
    const body = (await res.json().catch(() => ({}))) as {
      items?: Record<string, unknown>[]
      total?: number
    }
    const items = Array.isArray(body.items) ? body.items : []
    rows.push(...items)
    const total = typeof body.total === 'number' ? body.total : rows.length
    offset += items.length
    if (!items.length || offset >= total) break
  }
  return rows
}

/** 只刷新斜杠安装态，不 start / 不预热窗口插件。 */
export async function refreshInstalledPageBlocks() {
  try {
    const rows = await fetchPluginCatalogRows(PLUGIN_WATCH_COLUMNS)
    if (!rows) return
    setListedPluginIds(rows.map((row) => String(row.id ?? '')))
    setInstalledPageBlocks(installedPageBlocksFromRows(rows))
  } catch (error) {
    clientLog('error', 'page-block', tPlugins('log.refreshBlocksFailed', { error: clientLogErrorText(error) }))
  }
}

function pluginTags(row: Record<string, unknown>) {
  return Array.isArray(row.tags) ? row.tags.map(String) : []
}

export const PLUGIN_TAB_OPEN_EVENT = 'biu:plugin-tab-open'

export function pluginWorkbenchTabId(pluginId: string) {
  const clean = String(pluginId ?? '').trim()
  if (!clean) return ''
  return clean.startsWith('plugin:') ? clean : `plugin:${clean}`
}

export function requestOpenPluginTab(pluginId: string) {
  const id = String(pluginId ?? '').trim()
  if (!id) return
  emitAppEvent(PLUGIN_TAB_OPEN_EVENT, { plugin: id })
}

export function isTabPluginRow(row: Record<string, unknown>) {
  if (!flag(row.hasWeb) || flag(row.headless)) return false
  return !pluginTags(row).includes('page')
}

/** 非 page 按需块的运行中 Web 插件（含工作台标签页插件与无头 databaseUi 视图插件）：运行中自动请求 ui-hub 加载 web.js。 */
export function runningWindowPluginNeedsWeb(row: Record<string, unknown>) {
  if (!flag(row.running) || !flag(row.hasWeb)) return false
  return !pluginTags(row).includes('page')
}

export function isPluginsFsdbChange(detail: Record<string, unknown> | undefined | null): boolean {
  if (!detail || typeof detail !== 'object') return true
  const scope = typeof detail.scope === 'string' ? detail.scope.trim() : ''
  if (scope && scope !== 'records') return false
  if (!scope && (detail.tags || detail.views || detail.content)) return false
  const rawPath = typeof detail.path === 'string' ? detail.path.trim() : ''
  if (!rawPath || rawPath === '*') return true
  return rawPath === '/plugins' || rawPath.startsWith('/plugins/')
}

/**
 * 单一插件目录监听器：合并斜杠页面块安装态同步与运行中非页面块 Web 插件生命周期同步，
 * 避免重复请求 `/api/db/list`，并在瞬时 HTTP 错误（500/401）时安全跳过、不误关打开中的插件标签页。
 */
export function watchPluginCatalog(opts?: { watchWindowPlugins?: boolean; watchSlashOpen?: boolean }) {
  const watchWindowPlugins = opts?.watchWindowPlugins !== false
  const watchSlashOpen = opts?.watchSlashOpen !== false
  const requested = new Set<string>()
  const runningTabPlugins = new Set<string>()
  let initialized = false
  let cancelled = false
  const tick = async () => {
    try {
      const rows = await fetchPluginCatalogRows(PLUGIN_WATCH_COLUMNS)
      if (!rows || cancelled) return
      setListedPluginIds(rows.map((row) => String(row.id ?? '')))
      setInstalledPageBlocks(installedPageBlocksFromRows(rows))
      if (!watchWindowPlugins) return
      const live = new Set<string>()
      const nextRunningTabs = new Set<string>()
      for (const item of rows) {
        if (!runningWindowPluginNeedsWeb(item)) continue
        const id = String(item.id ?? '').trim()
        if (!id) continue
        live.add(id)
        if (isTabPluginRow(item)) nextRunningTabs.add(id)
        if (requested.has(id)) continue
        requested.add(id)
        const enableDetail = { plugin: id, alreadyRunning: true }
        emitAppEvent(ENABLE_PAGE_BLOCK_PLUGIN, enableDetail)
      }
      if (initialized) {
        for (const id of nextRunningTabs) {
          if (!runningTabPlugins.has(id)) {
            requestOpenPluginTab(id)
          }
        }
        for (const id of runningTabPlugins) {
          if (!nextRunningTabs.has(id)) {
            const tabId = pluginWorkbenchTabId(id)
            emitAppEvent('biu:workbench-pane-closed', tabId)
            emitAppEvent('biu:inspector-pane-closed', tabId)
          }
        }
      }
      runningTabPlugins.clear()
      for (const id of nextRunningTabs) runningTabPlugins.add(id)
      initialized = true
      for (const id of [...requested]) {
        if (!live.has(id)) requested.delete(id)
      }
    } catch (error) {
      clientLog('error', 'page-block', tPlugins('log.refreshTabPluginsFailed', { error: clientLogErrorText(error) }))
    }
  }
  void tick()
  const offChange = onAppEvent('fsdb:change', (detail) => {
    if (!isPluginsFsdbChange(detail)) return
    void tick()
  })
  const offOpen = watchSlashOpen
    ? onSlashCatalogOpen(() => {
        void refreshInstalledPageBlocks()
      })
    : undefined
  return () => {
    cancelled = true
    offChange()
    offOpen?.()
  }
}

/** 运行中的非页面块插件由 ui-hub 加载 web.js；新启动的标签页插件自动在当前工作台打开，停止时关闭对应标签页。 */
export function watchRunningWindowPlugins() {
  return watchPluginCatalog({ watchWindowPlugins: true, watchSlashOpen: false })
}

export function watchInstalledPageBlocks() {
  return watchPluginCatalog({ watchWindowPlugins: false, watchSlashOpen: true })
}
