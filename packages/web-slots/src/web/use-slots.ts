import { useCallback, useSyncExternalStore } from 'react'
import { SlotEvent, type SlotEntry } from '@biu/types/slots'
import type { SlotsService } from './service.ts'

export function useSlotEntries(slots: SlotsService, name: string): SlotEntry[] {
  const subscribe = useCallback(
    (fn: () => void) => slots.subscribe(name, SlotEvent.Entries, fn),
    [slots, name],
  )
  const getSnapshot = useCallback(() => slots.getVersion(name), [slots, name])
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return slots.list(name)
}
