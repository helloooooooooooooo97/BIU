import type { ReactNode } from 'react'
import { createExternalStore } from '@biu/web-client/external-store'

const menus = new Map<string, ReactNode>()
const paneMenuTick = createExternalStore(0)
let dismiss: (() => void) | undefined

function emit() {
  paneMenuTick.set((v) => v + 1)
}

export function subscribeInspectorPaneMenu(fn: () => void) {
  return paneMenuTick.subscribe(fn)
}

export function getInspectorPaneMenuVersion() {
  return paneMenuTick.getSnapshot()
}

export function getInspectorPaneMenu(id: string) {
  return menus.get(id) ?? null
}

export function reportInspectorPaneMenu(id: string, node: ReactNode | null) {
  const key = String(id ?? '').trim()
  if (!key) return
  if (node == null) {
    if (!menus.has(key)) return
    menus.delete(key)
  } else {
    menus.set(key, node)
  }
  emit()
}

export function bindInspectorPaneMenuDismiss(fn: () => void) {
  dismiss = fn
  return () => {
    if (dismiss === fn) dismiss = undefined
  }
}

export function dismissInspectorPaneMenu() {
  dismiss?.()
}
