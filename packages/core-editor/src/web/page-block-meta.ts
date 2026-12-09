import { useSyncExternalStore } from 'react'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { registerWorkspaceCache } from '@biu/web-client/cache'
import { clientLog } from '@biu/web-client/event-log'
import {
  formatEditorBlockFence,
  parseEditorBlockData,
  parseEditorBlockMeta,
  takeEditorBlockFence,
} from '@biu/type-file-system/editor-doc'
import { tEditor } from './locales/index.ts'

/** 文档里的块只认自己写下的插件 id，编辑器不猜、不查插件表。 */
export const ENABLE_PAGE_BLOCK_PLUGIN = 'biu:enable-page-block-plugin'
export const PAGE_BLOCK_PLUGIN_PHASE = 'biu:page-block-plugin-phase'
/** 启用请求先记在这里。监听还没挂上时事件会丢，后挂上的监听靠这份名单补上。 */
const pendingEnables = new Map<string, string>()

function pendingPageBlockEnables() {
  return pendingEnables
}

export function pendingPageBlockEnableIds(): string[] {
  return [...pendingEnables.keys()]
}

export function pendingPageBlockEnableKind(plugin: string): string | undefined {
  return pendingEnables.get(plugin.trim())
}

export function clearPendingPageBlockEnable(plugin: string): void {
  pendingEnables.delete(plugin.trim())
}

export type PageBlockPluginPhase = 'idle' | 'loading' | 'failed' | 'missing' | 'ready' | 'deferred'

const phases = new Map<string, PageBlockPluginPhase>()
const phaseListeners = new Set<() => void>()
const phaseListenersByPlugin = new Map<string, Set<() => void>>()

registerWorkspaceCache('editor-page-block-meta', () => {
  pendingEnables.clear()
  if (phases.size === 0) return
  const touched = [...phases.keys()]
  phases.clear()
  for (const fn of phaseListeners) fn()
  for (const plugin of touched) {
    const scoped = phaseListenersByPlugin.get(plugin)
    if (scoped) for (const fn of scoped) fn()
  }
})

function emitPhase(plugin?: string) {
  for (const fn of phaseListeners) fn()
  if (plugin) {
    const scoped = phaseListenersByPlugin.get(plugin)
    if (scoped) for (const fn of scoped) fn()
  }
}

export function pageBlockPluginPhase(plugin: string): PageBlockPluginPhase {
  return phases.get(plugin.trim()) ?? 'idle'
}

export function setPageBlockPluginPhase(plugin: string, phase: PageBlockPluginPhase) {
  const id = plugin.trim()
  if (!id) return
  if (phase === 'ready' || phase === 'failed' || phase === 'missing') pendingPageBlockEnables().delete(id)
  const prev = phases.get(id) ?? 'idle'
  if (phase === 'idle') phases.delete(id)
  else phases.set(id, phase)
  if (prev !== phase) emitPhase(id)
}

export function subscribePageBlockPluginPhase(fn: () => void) {
  phaseListeners.add(fn)
  return () => phaseListeners.delete(fn)
}

export function usePageBlockPluginPhase(plugin: string) {
  const id = plugin.trim()
  return useSyncExternalStore(
    (fn) => {
      if (!id) return () => undefined
      let set = phaseListenersByPlugin.get(id)
      if (!set) {
        set = new Set()
        phaseListenersByPlugin.set(id, set)
      }
      set.add(fn)
      return () => {
        set!.delete(fn)
        if (!set!.size) phaseListenersByPlugin.delete(id)
      }
    },
    () => pageBlockPluginPhase(id),
    () => 'idle' as PageBlockPluginPhase,
  )
}

if (typeof window !== 'undefined') {
  onAppEvent(PAGE_BLOCK_PLUGIN_PHASE, (detail) => {
    const plugin = typeof detail?.plugin === 'string' ? detail.plugin.trim() : ''
    const phase = detail?.phase
    if (
      !plugin ||
      (phase !== 'ready' && phase !== 'failed' && phase !== 'missing' && phase !== 'loading' && phase !== 'idle' && phase !== 'deferred')
    ) return
    if (phase === 'ready' || phase === 'failed' || phase === 'missing') pendingPageBlockEnables().delete(plugin)
    setPageBlockPluginPhase(plugin, phase)
  })
}

export function parsePageBlockMeta(raw: string) {
  return parseEditorBlockMeta(raw)
}

/** HTML 块：新写只用附件 file；旧围栏体 HTML / JSON 仍能读。deck / height 写在头上。 */
export function parsePageBlockData(kind: string, raw: string, extras: Record<string, unknown> = {}) {
  return parseEditorBlockData(kind, raw, extras)
}

export function formatPageBlockFence(kind: string, plugin: string, data: Record<string, unknown>, id = '') {
  return formatEditorBlockFence(kind, plugin, data, id)
}

/** 内置块正文是不透明的：统一走 @biu/type-file-system/editor-doc 权威可变长度围栏扫描器。O(块长度)。 */
export function takePageBlockFence(src: string) {
  return takeEditorBlockFence(src)
}

/** 块 ↔ 源码的唯一读出口。id 在围栏头上，体再走 parsePageBlockData。 */
export function readPageBlockFence(raw: string) {
  const taken = takePageBlockFence(raw.trim())
  const header = taken?.header ?? ''
  const body = taken?.body ?? raw
  const meta = parsePageBlockMeta(header || raw)
  return {
    kind: meta.kind,
    plugin: meta.plugin,
    id: meta.id,
    extras: meta.extras,
    body,
    data: parsePageBlockData(meta.kind, body, meta.extras),
  }
}

export function blockDataUnchanged(current: Record<string, unknown>, next: Record<string, unknown>) {
  if (current === next) return true
  const left = Object.keys(current)
  const right = Object.keys(next)
  if (left.length !== right.length) return false
  for (const key of right) {
    if (Object.is(current[key], next[key])) continue
    if (JSON.stringify(current[key]) !== JSON.stringify(next[key])) return false
  }
  return true
}

export function requestEnablePageBlockPlugin(plugin: string, kind: string, opts?: { force?: boolean }) {
  const id = plugin.trim()
  if (!id || typeof window === 'undefined') return
  if (pageBlockPluginPhase(id) === 'loading') return
  if (!opts?.force && pageBlockPluginPhase(id) === 'deferred') return
  pendingPageBlockEnables().set(id, kind || '')
  clientLog('info', 'page-block', tEditor('plugin.requestEnableLog', { kind: kind || 'unknown', plugin: id }))
  emitAppEvent(ENABLE_PAGE_BLOCK_PLUGIN, { plugin: id, kind, force: Boolean(opts?.force) })
}
