import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import type { Context } from 'cordis'
import { RenderBoundary } from '@biu/biu-ui'
import { apiFetch } from '@biu/biu-ui/api-client'
import { useSlotEntries, type SlotsService } from '@biu/web-slots'
import type { SlotProps } from '@biu/types/slots'
import type { DatabaseUi } from '@biu/type-file-system/ui'
import { pluginsChrome } from './chrome.tsx'
import {
  ENABLE_PAGE_BLOCK_PLUGIN,
  listenEnablePageBlockPlugin,
  PLUGIN_TAB_OPEN_EVENT,
  pluginWorkbenchTabId,
  watchInstalledPageBlocks,
  watchRunningWindowPlugins,
} from './page-block-plugin.ts'
import { listingIsHeadless } from '../shell.ts'

export const name = 'core-plugin-system-ui'
export const inject = ['slots', 'databaseUi']

type StoreListing = { id: string; name: string; blurb?: string; headless?: boolean }

const PENDING_OPEN_TTL_MS = 15_000

async function readJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init)
  const body = (await res.json()) as T & { error?: string }
  if (!res.ok) throw new Error(body.error || res.statusText)
  return body
}

function resolveListing(extraId: string, items: StoreListing[]) {
  return (
    items.find((item) => item.id === extraId) ??
    items
      .filter((item) => extraId.startsWith(`${item.id}-`))
      .sort((a, b) => b.id.length - a.id.length)[0] ??
    null
  )
}

function dispatchOpenWorkbenchTab(tabId: string) {
  if (!tabId || typeof window === 'undefined') return
  window.dispatchEvent(new Event('biu:workbench-open'))
  window.dispatchEvent(new CustomEvent('biu:workbench-tab', { detail: tabId }))
}

function resolveWorkbenchTabIdForPlugin(
  pluginId: string,
  entries: ReturnType<typeof useSlotEntries>,
): string | null {
  const canonical = pluginWorkbenchTabId(pluginId)
  for (const entry of entries) {
    const extra = entry.props?.() ?? {}
    const tabId = String(extra.tabId ?? entry.id)
    if (tabId === canonical || tabId === pluginId || extra.pluginId === pluginId) {
      return tabId
    }
  }
  return null
}

/**
 * 统一工作台标签页插件协调器：
 * 1. 不再渲染任何悬浮窗或最小化托盘，所有带界面的插件统一进入工作台标签页（workbench-tabs）。
 * 2. 兼容历史仍写入 `plugin-store-extras` 的旧插件，自动将其桥接为 `workbench-tabs` 标签页。
 * 3. 监听 `biu:plugin-tab-open`，在插件完成加载并登记标签页后立即在当前工作台打开并聚焦。
 */
function PluginWorkbenchTabsBridge(props: SlotProps) {
  const slots = props.slots as SlotsService
  const legacyExtras = useSlotEntries(slots, 'plugin-store-extras')
  const workbenchTabs = useSlotEntries(slots, 'workbench-tabs')
  const [listings, setListings] = useState<StoreListing[]>([])
  const pendingOpenRef = useRef<Map<string, number>>(new Map())

  const legacyExtraIds = legacyExtras.map((item) => item.id).join('|')

  useEffect(() => {
    if (legacyExtras.length === 0) return
    let cancelled = false
    const load = () => {
      void readJson<{ items: StoreListing[] }>('/api/db/list?path=/plugins')
        .then((data) => {
          if (!cancelled) setListings(data.items ?? [])
        })
        .catch(() => {
          if (!cancelled) setListings([])
        })
    }
    load()
    window.addEventListener('fsdb:change', load)
    return () => {
      cancelled = true
      window.removeEventListener('fsdb:change', load)
    }
  }, [legacyExtraIds])

  const bridgedExtras = useMemo(() => {
    return [...legacyExtras]
      .sort((a, b) => a.order - b.order)
      .flatMap((entry) => {
        const listing = resolveListing(entry.id, listings)
        const extraProps = entry.props?.() ?? {}
        if (listingIsHeadless(listing) || extraProps.headless === true) return []
        const pluginId = listing?.id ?? entry.id
        const tabId = pluginWorkbenchTabId(pluginId)
        const title = listing?.name ?? (typeof extraProps.title === 'string' ? extraProps.title : entry.id)
        const description = listing?.blurb ?? ''
        const Icon = typeof extraProps.Icon === 'function'
          ? (extraProps.Icon as ComponentType<{ className?: string }>)
          : undefined
        return [{ entry, pluginId, tabId, title, description, Icon }]
      })
  }, [legacyExtras, listings])

  const bridgedMapRef = useRef(
    new Map<
      string,
      {
        sig: string
        Component: ComponentType<any>
        Icon: ComponentType<{ className?: string }> | undefined
        dispose: () => void
      }
    >(),
  )

  useEffect(() => {
    const map = bridgedMapRef.current
    const liveKeys = new Set<string>()
    for (const item of bridgedExtras) {
      const key = `legacy-extra:${item.tabId}`
      liveKeys.add(key)
      const sig = `${item.tabId}\0${item.pluginId}\0${item.title}\0${item.description}\0${item.entry.order}`
      const prev = map.get(key)
      if (prev && prev.sig === sig && prev.Component === item.entry.Component && prev.Icon === item.Icon) {
        continue
      }
      prev?.dispose()
      const LegacyComp = item.entry.Component
      function BridgedPluginTab(tabProps: SlotProps & { paneId?: string; active?: boolean }) {
        return (
          <div
            className="plugin-workbench-tab-body relative flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden"
            data-testid={`plugin-workbench-tab-${item.pluginId}`}
            data-plugin-id={item.pluginId}
            data-biu-plugin={item.pluginId}
          >
            <RenderBoundary label={item.title || item.pluginId}>
              <LegacyComp
                paneId={tabProps.paneId}
                active={tabProps.active}
                renderSlot={tabProps.renderSlot ?? (() => null)}
              />
            </RenderBoundary>
          </div>
        )
      }
      const handle = slots.place('workbench-tabs', BridgedPluginTab, {
        key,
        order: 60 + item.entry.order,
        props: () => ({
          tabId: item.tabId,
          tabLabel: item.title,
          tabDescription: item.description,
          ...(item.Icon ? { tabIcon: item.Icon } : {}),
          pluginId: item.pluginId,
          requiresSession: false,
          placeholder: true,
        }),
      })
      map.set(key, {
        sig,
        Component: item.entry.Component,
        Icon: item.Icon,
        dispose: () => {
          void handle()
        },
      })
    }
    for (const [key, prev] of [...map.entries()]) {
      if (liveKeys.has(key)) continue
      prev.dispose()
      map.delete(key)
    }
  }, [bridgedExtras, slots])

  useEffect(() => {
    const map = bridgedMapRef.current
    return () => {
      for (const prev of map.values()) prev.dispose()
      map.clear()
    }
  }, [])

  useEffect(() => {
    const flushPending = () => {
      const now = Date.now()
      for (const [pluginId, expiresAt] of [...pendingOpenRef.current.entries()]) {
        if (expiresAt <= now) {
          pendingOpenRef.current.delete(pluginId)
          continue
        }
        const matchedTabId = resolveWorkbenchTabIdForPlugin(pluginId, workbenchTabs)
        if (!matchedTabId) continue
        pendingOpenRef.current.delete(pluginId)
        queueMicrotask(() => dispatchOpenWorkbenchTab(matchedTabId))
      }
    }
    flushPending()
  }, [workbenchTabs])

  useEffect(() => {
    const onOpenRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ plugin?: unknown }>).detail
      const pluginId = typeof detail?.plugin === 'string' ? detail.plugin.trim() : ''
      if (!pluginId) return
      const currentTabs = slots.list('workbench-tabs')
      const matchedTabId = resolveWorkbenchTabIdForPlugin(pluginId, currentTabs)
      if (matchedTabId) {
        pendingOpenRef.current.delete(pluginId)
        dispatchOpenWorkbenchTab(matchedTabId)
        return
      }
      pendingOpenRef.current.set(pluginId, Date.now() + PENDING_OPEN_TTL_MS)
      window.dispatchEvent(new CustomEvent(ENABLE_PAGE_BLOCK_PLUGIN, { detail: { plugin: pluginId } }))
    }
    window.addEventListener(PLUGIN_TAB_OPEN_EVENT, onOpenRequest)
    return () => window.removeEventListener(PLUGIN_TAB_OPEN_EVENT, onOpenRequest)
  }, [slots])

  return null
}

export function apply(ctx: Context) {
  const slots = ctx.get('slots') as SlotsService | undefined
  if (!slots) throw new Error('slots service required')
  const ui = ctx.databaseUi
  ctx.effect(() => ui.decorate('/plugins', pluginsChrome).dispose)
  ctx.effect(() => listenEnablePageBlockPlugin())
  ctx.effect(() => watchInstalledPageBlocks())
  ctx.effect(() => watchRunningWindowPlugins())
  slots.place('root-overlays', PluginWorkbenchTabsBridge, {
    key: 'plugin-workbench-tabs-bridge',
    order: 20,
    props: () => ({ slots }),
    children: {
      'plugin-store-extras': { kind: 'list' },
    },
  })
}

if (typeof document !== 'undefined') {
  const id = 'biu-plugin-workbench-tab-style'
  const style = document.getElementById(id) ?? document.createElement('style')
  style.id = id
  style.textContent = `
.plugin-workbench-tab-body > * { box-sizing:border-box; position:relative; width:100%; height:100%; min-width:0; min-height:0; }
.plugin-workbench-tab-body > .rui-card,
.plugin-workbench-tab-body > .rui-root > .rui-card { border:none !important; border-radius:0 !important; }
`
  document.documentElement.appendChild(style)
}
