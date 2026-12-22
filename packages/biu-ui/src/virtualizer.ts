import {
  Virtualizer,
  defaultRangeExtractor,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  type Range,
  type ScrollToOptions,
  type VirtualItem,
} from '@tanstack/react-virtual'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

export { defaultRangeExtractor, type Range, type ScrollToOptions, type VirtualItem }

export type CompilerSafeVirtualizerOptions<
  TScrollElement extends Element = HTMLElement,
  TItemElement extends Element = Element,
> = {
  count: number
  getScrollElement: () => TScrollElement | null
  estimateSize: (index: number) => number
  getItemKey?: (index: number) => string | number | bigint
  overscan?: number
  enabled?: boolean
  scrollMargin?: number
  measureElement?: (
    element: TItemElement,
    entry: ResizeObserverEntry | undefined,
    instance: Virtualizer<TScrollElement, TItemElement>,
  ) => number
  rangeExtractor?: (range: Range) => number[]
  remeasureKey?: unknown
  /**
   * Whether scroll-driven range changes flush synchronously via `flushSync`.
   * Defaults to `true`; pass `false` for sidebars/lists where batching avoids
   * blocking scroll events with synchronous React commits.
   */
  useFlushSync?: boolean
}

export type CompilerSafeVirtualizerResult<TItemElement extends Element = Element> = {
  items: VirtualItem[]
  totalSize: number
  scrollMargin: number
  measureElement: (el: TItemElement | null) => void
  scrollToIndex: (index: number, options?: ScrollToOptions) => void
}

type VirtualSnapshot = { items: VirtualItem[]; totalSize: number; scrollMargin: number }

function sameSnapshot(a: VirtualSnapshot, b: VirtualSnapshot): boolean {
  if (
    !Object.is(a.totalSize, b.totalSize) ||
    !Object.is(a.scrollMargin, b.scrollMargin) ||
    a.items.length !== b.items.length
  ) {
    return false
  }
  for (let i = 0; i < a.items.length; i++) {
    const x = a.items[i]!
    const y = b.items[i]!
    if (
      !Object.is(x.key, y.key) ||
      !Object.is(x.index, y.index) ||
      !Object.is(x.start, y.start) ||
      !Object.is(x.size, y.size) ||
      !Object.is(x.end, y.end) ||
      !Object.is(x.lane, y.lane)
    ) {
      return false
    }
  }
  return true
}

function withEffectFlag<T>(ref: { current: boolean }, fn: () => T): T {
  ref.current = true
  try {
    return fn()
  } finally {
    ref.current = false
  }
}

/** React 19 Compiler-safe virtualizer keeping `@tanstack/react-virtual`'s mutable instance in a ref. */
export function useCompilerSafeVirtualizer<
  TScrollElement extends Element = HTMLElement,
  TItemElement extends Element = Element,
>(options: CompilerSafeVirtualizerOptions<TScrollElement, TItemElement>): CompilerSafeVirtualizerResult<TItemElement> {
  const virtualizerRef = useRef<Virtualizer<TScrollElement, TItemElement> | null>(null)
  const inEffectRef = useRef(false)
  const lastKeyRef = useRef<unknown>(options.remeasureKey)
  const [snapshot, setSnapshot] = useState<VirtualSnapshot>({
    items: [],
    totalSize: 0,
    scrollMargin: options.scrollMargin ?? 0,
  })
  const snapshotRef = useRef<VirtualSnapshot>(snapshot)
  const useFlushSyncRef = useRef(options.useFlushSync ?? true)
  useFlushSyncRef.current = options.useFlushSync ?? true

  const syncSnapshot = useCallback((instance: Virtualizer<TScrollElement, TItemElement>, sync: boolean) => {
    const next: VirtualSnapshot = {
      items: instance.getVirtualItems(),
      totalSize: instance.getTotalSize(),
      scrollMargin: instance.options.scrollMargin,
    }
    if (sameSnapshot(snapshotRef.current, next)) return
    snapshotRef.current = next
    const apply = () => setSnapshot((prev) => (sameSnapshot(prev, next) ? prev : next))
    if (sync && useFlushSyncRef.current && !inEffectRef.current) flushSync(apply)
    else apply()
  }, [])

  useLayoutEffect(() => {
    const instance = new Virtualizer<TScrollElement, TItemElement>({
      count: 0,
      getScrollElement: () => null,
      estimateSize: () => 48,
      overscan: 4,
      enabled: false,
      scrollMargin: 0,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      onChange: (inst, sync) => syncSnapshot(inst, sync),
    })
    virtualizerRef.current = instance
    const unmount = instance._didMount()
    return () => {
      unmount()
      virtualizerRef.current = null
    }
  }, [syncSnapshot])

  useLayoutEffect(() => {
    const instance = virtualizerRef.current
    if (!instance) return
    const enabled = options.enabled ?? true
    withEffectFlag(inEffectRef, () => {
      instance.setOptions({
        ...instance.options,
        count: enabled ? options.count : 0,
        getScrollElement: options.getScrollElement,
        estimateSize: options.estimateSize,
        getItemKey: options.getItemKey ?? ((i) => i),
        overscan: options.overscan ?? 4,
        enabled,
        scrollMargin: options.scrollMargin ?? 0,
        measureElement: options.measureElement,
        rangeExtractor: options.rangeExtractor ?? defaultRangeExtractor,
        observeElementRect,
        observeElementOffset,
        scrollToFn: elementScroll,
        onChange: (inst, sync) => syncSnapshot(inst, sync),
      })
      instance._willUpdate()
      if (options.remeasureKey !== undefined && !Object.is(lastKeyRef.current, options.remeasureKey)) {
        lastKeyRef.current = options.remeasureKey
        instance.measure()
      }
      syncSnapshot(instance, false)
    })
  })

  const measureElement = useCallback((el: TItemElement | null) => {
    const instance = virtualizerRef.current
    if (!instance) return
    withEffectFlag(inEffectRef, () => {
      instance.measureElement(el)
    })
  }, [])

  const scrollToIndex = useCallback((index: number, scrollOpts?: ScrollToOptions) => {
    virtualizerRef.current?.scrollToIndex(index, scrollOpts)
  }, [])

  return { ...snapshot, measureElement, scrollToIndex }
}
