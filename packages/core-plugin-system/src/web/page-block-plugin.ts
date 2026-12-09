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
    run(plugin)
  })
  // 页面块的 layout effect 往往比插件系统的 effect 更早，事件已经丢了。
  for (const plugin of pendingPageBlockEnableIds()) run(plugin)
  return off
}

const PAGE_BLOCK_LIST_COLUMNS = 'id,title,blurb,tags,installed,hasWeb,headless'

/** 只刷新斜杠安装态，不 start / 不预热窗口插件。 */
export async function refreshInstalledPageBlocks() {
  try {
    const rows: Record<string, unknown>[] = []
    let offset = 0
    const limit = 200
    for (;;) {
      const params = new URLSearchParams({
        path: '/plugins',
        limit: String(limit),
        offset: String(offset),
        columns: PAGE_BLOCK_LIST_COLUMNS,
      })
      const res = await apiFetch(`/api/db/list?${params}`)
      const body = (await res.json().catch(() => ({}))) as {
        items?: Record<string, unknown>[]
        total?: number
        error?: string
      }
      if (!res.ok) throw new Error(body.error || res.statusText)
      const items = Array.isArray(body.items) ? body.items : []
      rows.push(...items)
      setListedPluginIds(rows.map((row) => String(row.id ?? '')))
      const total = typeof body.total === 'number' ? body.total : rows.length
      offset += items.length
      if (!items.length || offset >= total) break
    }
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

const WINDOW_PLUGIN_LIST_COLUMNS = 'id,running,hasWeb,headless,tags'

/** 运行中的非页面块插件由 ui-hub 加载 web.js；新启动的标签页插件自动在当前工作台打开，停止时关闭对应标签页。 */
export function watchRunningWindowPlugins() {
  const requested = new Set<string>()
  const runningTabPlugins = new Set<string>()
  let initialized = false
  let cancelled = false
  const tick = async () => {
    try {
      const params = new URLSearchParams({
        path: '/plugins',
        limit: '200',
        columns: WINDOW_PLUGIN_LIST_COLUMNS,
      })
      const res = await apiFetch(`/api/db/list?${params}`)
      const body = (await res.json().catch(() => ({}))) as { items?: Record<string, unknown>[] }
      if (cancelled) return
      const live = new Set<string>()
      const nextRunningTabs = new Set<string>()
      for (const item of Array.isArray(body.items) ? body.items : []) {
        if (!runningWindowPluginNeedsWeb(item)) continue
        const id = String(item.id ?? '').trim()
        if (!id) continue
        live.add(id)
        if (isTabPluginRow(item)) nextRunningTabs.add(id)
        if (requested.has(id)) continue
        requested.add(id)
        emitAppEvent(ENABLE_PAGE_BLOCK_PLUGIN, { plugin: id })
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
  return () => {
    cancelled = true
    offChange()
  }
}

export function watchInstalledPageBlocks() {
  void refreshInstalledPageBlocks()
  const offChange = onAppEvent('fsdb:change', (detail) => {
    if (!isPluginsFsdbChange(detail)) return
    void refreshInstalledPageBlocks()
  })
  const offOpen = onSlashCatalogOpen(() => {
    void refreshInstalledPageBlocks()
  })
  return () => {
    offChange()
    offOpen()
  }
}
