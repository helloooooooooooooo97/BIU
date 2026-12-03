import { useVirtualizer } from '@tanstack/react-virtual'
import type { RefObject } from 'react'
import type { DbRecord } from '@biu/type-file-system'

export function useRowsVirtualizer(params: {
  rows: DbRecord[]
  virtualize: boolean
  scrollEl: HTMLElement | null
  hostRef: RefObject<HTMLDivElement | null>
}) {
  const { rows, virtualize, scrollEl, hostRef } = params
  return useVirtualizer({
    count: virtualize ? rows.length : 0,
    getScrollElement: () => scrollEl ?? hostRef.current,
    getItemKey: (index) => rows[index]?.id ?? index,
    estimateSize: () => 72,
    overscan: 8,
    enabled: virtualize,
  })
}
