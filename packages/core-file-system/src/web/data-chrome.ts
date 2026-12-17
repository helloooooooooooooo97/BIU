import {
  isStorageAvailable,
  readStorageString,
  removeStorageKey,
  writeStorageString,
} from '@biu/web-client/client-storage'
import { createExternalStore } from '@biu/web-client/external-store'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { stampRowOpenTarget } from '../catalog-views.ts'

const VIA_DATA_KEY = 'biu.fsdb.via-data'

type ViaData = { viewId: string }

function readViaData(): ViaData | null {
  try {
    const raw = readStorageString(VIA_DATA_KEY, 'session')
    if (!raw) return null
    const parsed = JSON.parse(raw) as { viewId?: unknown }
    const viewId = String(parsed.viewId ?? '').trim()
    return viewId ? { viewId } : null
  } catch {
    return null
  }
}

const viaDataStore = createExternalStore<ViaData | null>(
  () => (isStorageAvailable('session') ? readViaData() : null),
  { equals: (a, b) => (a?.viewId ?? '') === (b?.viewId ?? '') },
)

function persistViaData(next: ViaData | null) {
  try {
    if (next) writeStorageString(VIA_DATA_KEY, JSON.stringify(next), { area: 'session' })
    else removeStorageKey(VIA_DATA_KEY, 'session')
  } catch {
    /* ignore */
  }
}

export function setViaDataCrumbs(on: boolean, viewId?: string) {
  const prev = viaDataStore.getSnapshot()
  const next = on
    ? { viewId: String(viewId || prev?.viewId || 'all').trim() }
    : null
  if ((prev?.viewId ?? '') === (next?.viewId ?? '')) return
  persistViaData(next)
  viaDataStore.set(next)
}

export function viaDataCrumbsOn() {
  return Boolean(viaDataStore.getSnapshot())
}

export function viaDataViewId() {
  return viaDataStore.getSnapshot()?.viewId || 'all'
}

export function subscribeViaDataCrumbs(fn: () => void) {
  return viaDataStore.subscribe(fn)
}

export const dataChrome: CollectionChrome = {
  openRow(row) {
    const stamp = stampRowOpenTarget(row)
    if (!stamp) return false
    return { kind: 'record', recordId: stamp.recordId, collection: stamp.collection }
  },
}
