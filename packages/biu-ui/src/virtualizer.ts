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

export type VirtualItemKey = string | number | bigint

export { defaultRangeExtractor, type Range, type ScrollToOptions, type VirtualItem }

export type CompilerSafeVirtualizerOptions<
  TScrollElement extends Element = HTMLElement,
  TItemElement extends Element = Element,
> = {
  count: number
  getScrollElement: () => TScrollElement | null
  estimateSize: (index: number) => number
  getItemKey?: (index: number) => VirtualItemKey
  overscan?: number
  enabled?: boolean
  scrollMargin?: number
  gap?: number
  paddingStart?: number
  paddingEnd?: number
  horizontal?: boolean
  measureElement?: (
    element: TItemElement,
    entry: ResizeObserverEntry | undefined,
    instance: Virtualizer<TScrollElement, TItemElement>,
  ) => number
  rangeExtractor?: (range: Range) => number[]
  shouldAdjustScrollPositionOnItemSizeChange?: (
    item: VirtualItem,
    delta: number,
    instance: Virtualizer<TScrollElement, TItemElement>,
  ) => boolean
  /** Trigger `instance.measure()` whenever this value changes (e.g. dynamic row expansion). */
  remeasureKey?: unknown
}

export type CompilerSafeVirtualizerResult<TItemElement extends Element = Element> = {
  items: VirtualItem[]
  totalSize: number
  scrollMargin: number
  measureElement: (el: TItemElement | null) => void
  scrollToIndex: (index: number, options?: ScrollToOptions) => void
  scrollToOffset: (toOffset: number, options?: ScrollToOptions) => void
  measure: () => void
}

type VirtualSnapshot = {
  items: VirtualItem[]
  totalSize: number
  scrollMargin: number
}

function sameVirtualSnapshot(prev: VirtualSnapshot, next: VirtualSnapshot): boolean {
  if (
    prev.totalSize !== next.totalSize ||
    prev.scrollMargin !== next.scrollMargin ||
    prev.items.length !== next.items.length
  ) {
    return false
  }
  for (let i = 0; i < prev.items.length; i += 1) {
    const a = prev.items[i]!
    const b = next.items[i]!
    if (
      a.key !== b.key ||
      a.index !== b.index ||
      a.start !== b.start ||
      a.size !== b.size ||
      a.end !== b.end ||
      a.lane !== b.lane
    ) {
      return false
    }
  }
  return true
}

function runWithFlag(flag: { current: boolean }, fn: () => void): void {
  flag.current = true
  try {
    fn()
  } finally {
    flag.current = false
  }
}

/**
 * React 19 Compiler-safe virtualizer hook wrapping `@tanstack/react-virtual`'s `Virtualizer` class.
 *
 * Unlike `useVirtualizer`, this hook never exposes the mutable `Virtualizer` instance during render;
 * it keeps the instance inside a ref, syncs immutable `(items, totalSize, scrollMargin)` snapshots
 * via `useState` / `flushSync`, and returns stable imperative callbacks.
 */
export function useCompilerSafeVirtualizer<
  TScrollElement extends Element = HTMLElement,
  TItemElement extends Element = Element,
>(
  options: CompilerSafeVirtualizerOptions<TScrollElement, TItemElement>,
): CompilerSafeVirtualizerResult<TItemElement> {
  const virtualizerRef = useRef<Virtualizer<TScrollElement, TItemElement> | null>(null)
  const inEffectOrMeasureRef = useRef(false)
  const lastRemeasureKeyRef = useRef<unknown>(options.remeasureKey)
  const [snapshot, setSnapshot] = useState<VirtualSnapshot>({
    items: [],
    totalSize: 0,
    scrollMargin: options.scrollMargin ?? 0,
  })

  const syncSnapshot = useCallback(
    (instance: Virtualizer<TScrollElement, TItemElement>, sync: boolean) => {
      const next: VirtualSnapshot = {
        items: instance.getVirtualItems(),
        totalSize: instance.getTotalSize(),
        scrollMargin: instance.options.scrollMargin,
      }
      const apply = () => setSnapshot((prev) => (sameVirtualSnapshot(prev, next) ? prev : next))
      if (sync && !inEffectOrMeasureRef.current) {
        flushSync(apply)
      } else {
        apply()
      }
    },
    [],
  )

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
    runWithFlag(inEffectOrMeasureRef, () => {
      instance.shouldAdjustScrollPositionOnItemSizeChange =
        options.shouldAdjustScrollPositionOnItemSizeChange
      instance.setOptions({
        ...instance.options,
        count: enabled ? options.count : 0,
        getScrollElement: options.getScrollElement,
        estimateSize: options.estimateSize,
        getItemKey: options.getItemKey ?? ((index) => index),
        overscan: options.overscan ?? 4,
        enabled,
        scrollMargin: options.scrollMargin ?? 0,
        gap: options.gap ?? 0,
        paddingStart: options.paddingStart ?? 0,
        paddingEnd: options.paddingEnd ?? 0,
        horizontal: options.horizontal ?? false,
        measureElement: options.measureElement,
        rangeExtractor: options.rangeExtractor ?? defaultRangeExtractor,
        observeElementRect,
        observeElementOffset,
        scrollToFn: elementScroll,
        onChange: (inst, sync) => syncSnapshot(inst, sync),
      })
      instance._willUpdate()
      if (
        options.remeasureKey !== undefined &&
        !Object.is(lastRemeasureKeyRef.current, options.remeasureKey)
      ) {
        lastRemeasureKeyRef.current = options.remeasureKey
        instance.measure()
      }
      syncSnapshot(instance, false)
    })
  })

  const measureElement = useCallback((el: TItemElement | null) => {
    const instance = virtualizerRef.current
    if (!instance) return
    runWithFlag(inEffectOrMeasureRef, () => {
      instance.measureElement(el)
    })
  }, [])

  const scrollToIndex = useCallback((index: number, scrollOpts?: ScrollToOptions) => {
    virtualizerRef.current?.scrollToIndex(index, scrollOpts)
  }, [])

  const scrollToOffset = useCallback((toOffset: number, scrollOpts?: ScrollToOptions) => {
    virtualizerRef.current?.scrollToOffset(toOffset, scrollOpts)
  }, [])

  const measure = useCallback(() => {
    const instance = virtualizerRef.current
    if (!instance) return
    runWithFlag(inEffectOrMeasureRef, () => {
      instance.measure()
      syncSnapshot(instance, false)
    })
  }, [syncSnapshot])

  return {
    items: snapshot.items,
    totalSize: snapshot.totalSize,
    scrollMargin: snapshot.scrollMargin,
    measureElement,
    scrollToIndex,
    scrollToOffset,
    measure,
  }
}
