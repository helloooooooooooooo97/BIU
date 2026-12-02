const pins: { el: HTMLElement; top: number }[] = []

function isYScroll(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false
  const overflow = getComputedStyle(el).overflowY
  return overflow === 'auto' || overflow === 'scroll'
}

export function nearestYScroll(el: Element | null) {
  for (let node: Element | null = el instanceof HTMLElement ? el : el?.parentElement ?? null; node; node = node.parentElement) {
    if (isYScroll(node)) return node
  }
  return null
}

export function capturePageScroll(from?: Element | null) {
  pins.length = 0
  const seen = new Set<HTMLElement>()
  // 单次捕获内缓存节点是否为纵向滚动容器，避免对公共祖先重复调用 getComputedStyle 触发布局计算。
  const scrollCache = new Map<Element, boolean>()
  const checkYScroll = (el: Element | null): el is HTMLElement => {
    if (!(el instanceof HTMLElement)) return false
    const cached = scrollCache.get(el)
    if (cached !== undefined) return cached
    const overflow = getComputedStyle(el).overflowY
    const ok = overflow === 'auto' || overflow === 'scroll'
    scrollCache.set(el, ok)
    return ok
  }
  const add = (el: Element | null) => {
    let box: HTMLElement | null = null
    for (let node: Element | null = el; node; node = node.parentElement) {
      if (checkYScroll(node)) {
        box = node
        break
      }
    }
    if (!box || seen.has(box)) return
    seen.add(box)
    pins.push({ el: box, top: box.scrollTop })
  }
  add(from ?? null)
  if (typeof document === 'undefined') return
  add(document.activeElement)
  add(document.querySelector('.fsdb-right-body'))
  add(document.querySelector('[data-testid="fsdb-detail-main"]'))
}

export function restorePageScroll() {
  for (const pin of pins) pin.el.scrollTop = pin.top
}
