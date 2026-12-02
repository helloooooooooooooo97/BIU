import { emitAppEvent, onAppEvent } from '@biu/biu-ui/app-events'
import { createExternalStore } from '@biu/biu-ui/external-store'

export type InspectorCaption = {
  label: string
  kind?: string
  mode?: string
  icon?: string
  emoji?: string
}

const captionsStore = createExternalStore<ReadonlyMap<string, InspectorCaption>>(new Map())

function applyCaptionDetail(detail: Record<string, unknown> | undefined) {
  const id = typeof detail?.id === 'string' ? detail.id : ''
  if (!id) return
  const label = typeof detail?.label === 'string' ? detail.label.trim() : ''
  const prevMap = captionsStore.getSnapshot()
  if (!label) {
    if (!prevMap.has(id)) return
    const nextMap = new Map(prevMap)
    nextMap.delete(id)
    captionsStore.set(nextMap)
    return
  }
  const next: InspectorCaption = {
    label,
    kind: typeof detail?.kind === 'string' ? detail.kind : undefined,
    mode: typeof detail?.mode === 'string' ? detail.mode : undefined,
    icon: typeof detail?.icon === 'string' ? detail.icon : undefined,
    emoji: typeof detail?.emoji === 'string' ? detail.emoji : undefined,
  }
  const prev = prevMap.get(id)
  if (
    prev &&
    prev.label === next.label &&
    prev.kind === next.kind &&
    prev.mode === next.mode &&
    prev.icon === next.icon &&
    prev.emoji === next.emoji
  ) {
    return
  }
  const nextMap = new Map(prevMap)
  nextMap.set(id, next)
  captionsStore.set(nextMap)
}

if (typeof window !== 'undefined') {
  onAppEvent('biu:inspector-caption', (detail) => applyCaptionDetail(detail))
}

export function subscribeInspectorCaptions(fn: () => void) {
  return captionsStore.subscribe(fn)
}

export function getInspectorCaptionVersion() {
  return captionsStore.getVersion()
}

export function getInspectorCaptionSnapshot(): ReadonlyMap<string, InspectorCaption> {
  return captionsStore.getSnapshot()
}

export function useInspectorCaptions(): ReadonlyMap<string, InspectorCaption> {
  return captionsStore.useSnapshot()
}

export function getInspectorCaption(id: string) {
  return captionsStore.getSnapshot().get(id)
}

export function reportInspectorCaption(id: string, caption: InspectorCaption | null) {
  emitAppEvent('biu:inspector-caption', caption ? { id, ...caption } : { id, label: '' })
}
