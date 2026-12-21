import { useCallback, useRef, type RefObject } from 'react'
import {
  isElementInInactivePane,
  isElementInResizingSplit,
  observePaneActive,
  subscribeSplitResizeEnd,
} from './inspector-pane-cost.ts'

const TOOL = '.tasks-search-wrap, .tasks-sort-wrap, .tasks-filter-btn-wrap, .fsdb-refresh-wrap, .tasks-refresh'

/** Keep a prefix of tools, reserving the view name and the create action. */
export function fitToolbarTools(toolbar: HTMLElement) {
  if (isElementInInactivePane(toolbar)) return
  const left = toolbar.querySelector<HTMLElement>(':scope > .tasks-toolbar-left')
  const right = toolbar.querySelector<HTMLElement>(':scope > .tasks-toolbar-right')
  if (!left || !right) return
  const children = [...right.children].filter((node): node is HTMLElement => node instanceof HTMLElement)

  // Only clear data-toolbar-hidden on nodes that actually have it so the steady-state
  // case (no hidden tools) avoids mutating the DOM before measuring.
  for (const child of children) {
    if (child.hasAttribute('data-toolbar-hidden')) child.removeAttribute('data-toolbar-hidden')
  }

  const tools: HTMLElement[] = []
  const fixedWidths: number[] = []
  const toolWidths: number[] = []

  // Batch all initial geometry & style reads together before any layout write.
  const toolbarStyle = getComputedStyle(toolbar)
  const gap = parseFloat(getComputedStyle(right).columnGap) || 0
  const paddingLeft = parseFloat(toolbarStyle.paddingLeft) || 0
  const paddingRight = parseFloat(toolbarStyle.paddingRight) || 0
  const toolbarGap = parseFloat(toolbarStyle.columnGap) || 0
  const toolbarRect = toolbar.getBoundingClientRect()
  const leftRect = left.getBoundingClientRect()
  // Sticky toolbars keep a constant full-width layout box and inset left/right via GPU translate3d.
  const visualShift = Math.max(0, leftRect.left - toolbarRect.left - paddingLeft)
  const contentWidth = Math.max(0, toolbar.clientWidth - paddingLeft - paddingRight - visualShift * 2)

  for (const child of children) {
    const width = child.getBoundingClientRect().width
    if (child.matches(TOOL)) {
      tools.push(child)
      toolWidths.push(width)
    } else if (width > 0) {
      fixedWidths.push(width)
    }
  }

  let reserved = Math.max(0, fixedWidths.length - 1) * gap
  for (let i = 0; i < fixedWidths.length; i += 1) reserved += fixedWidths[i]!

  const nextMaxWidth = `${Math.max(0, contentWidth - reserved - toolbarGap)}px`
  let leftRight = leftRect.right
  if (left.style.maxWidth !== nextMaxWidth) {
    left.style.maxWidth = nextMaxWidth
    leftRight = left.getBoundingClientRect().right
  }

  const available = Math.max(
    0,
    toolbarRect.right - paddingRight - visualShift - leftRight - toolbarGap,
  )

  let used = reserved
  let count = fixedWidths.length
  let full = false
  const toHide: HTMLElement[] = []
  for (let i = 0; i < tools.length; i += 1) {
    const width = toolWidths[i]!
    const needed = width + (count ? gap : 0)
    if (full || used + needed > available) {
      full = true
      toHide.push(tools[i]!)
    } else {
      used += needed
      count += 1
    }
  }

  // Batch writes after all reads so hiding one tool never forces reflow for the next tool.
  for (let i = 0; i < toHide.length; i += 1) {
    toHide[i]!.setAttribute('data-toolbar-hidden', '')
  }
}

export function useToolbarOverflow(ref: RefObject<HTMLDivElement | null>) {
  const cleanup = useRef<(() => void) | null>(null)
  return useCallback((node: HTMLDivElement | null) => {
    cleanup.current?.()
    cleanup.current = null
    ref.current = node
    if (!node) return
    let raf = 0
    let deferredByResize = false
    let hasMeasured = false
    let dirtyWhileHidden = false
    const run = () => {
      raf = 0
      if (!node.isConnected) return
      if (isElementInInactivePane(node)) {
        dirtyWhileHidden = true
        return
      }
      if (isElementInResizingSplit(node)) {
        deferredByResize = true
        return
      }
      hasMeasured = true
      dirtyWhileHidden = false
      fitToolbarTools(node)
    }
    const schedule = () => {
      if (isElementInInactivePane(node)) {
        dirtyWhileHidden = true
        return
      }
      if (isElementInResizingSplit(node)) {
        deferredByResize = true
        return
      }
      if (typeof requestAnimationFrame !== 'function') {
        run()
        return
      }
      if (raf) return
      raf = requestAnimationFrame(run)
    }
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    resize?.observe(node)
    const left = node.querySelector<HTMLElement>(':scope > .tasks-toolbar-left')
    if (left) resize?.observe(left)
    const onTransformEnd = (event: TransitionEvent) => {
      if (event.target === left && event.propertyName === 'transform') schedule()
    }
    left?.addEventListener('transitionend', onTransformEnd)
    left?.addEventListener('transitioncancel', onTransformEnd)
    const mutation = new MutationObserver(schedule)
    mutation.observe(node, { childList: true, subtree: true, characterData: true })
    const stopPaneActive = observePaneActive(node, () => {
      if (!hasMeasured || dirtyWhileHidden) schedule()
    })
    const stopResizeEnd = subscribeSplitResizeEnd(() => {
      if (!deferredByResize) return
      deferredByResize = false
      schedule()
    })
    if (isElementInInactivePane(node)) {
      dirtyWhileHidden = true
    } else {
      hasMeasured = true
      fitToolbarTools(node)
    }
    cleanup.current = () => {
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      raf = 0
      left?.removeEventListener('transitionend', onTransformEnd)
      left?.removeEventListener('transitioncancel', onTransformEnd)
      resize?.disconnect()
      mutation.disconnect()
      stopPaneActive()
      stopResizeEnd()
    }
  }, [ref])
}
