import { useCallback, useSyncExternalStore } from 'react'
import { SlotEvent, type SlotEntry } from '@biu/types/slots'
import type { SlotsService } from './service.ts'

export function useSlotEntries(slots: SlotsService, name: string): readonly SlotEntry[] {
  const subscribe = useCallback(
    (fn: () => void) => slots.subscribe(name, SlotEvent.Entries, fn),
    [slots, name],
  )
  const getVersion = useCallback(() => slots.getVersion(name), [slots, name])
  const version = useSyncExternalStore(subscribe, getVersion, getVersion)
  return version >= 0 ? (typeof slots.snapshot === 'function' ? slots.snapshot(name) : slots.list(name)) : []
}
