function stickyToolbarOffset(el: HTMLElement) {
  const main = el.closest('.fsdb-detail-main, .fsdb-main')
  const bar = main?.querySelector(':scope > .tasks-toolbar')
  if (!(bar instanceof HTMLElement)) return 0
  return Math.ceil(bar.getBoundingClientRect().height) + 8
}

/** 详情正文滚动：停在置顶操作条下方，避免标题被挡住。 */
export function scrollOutlineTarget(el: HTMLElement | null) {
  if (!el || typeof el.scrollIntoView !== 'function') return
  const offset = stickyToolbarOffset(el)
  if (offset) el.style.scrollMarginTop = `${offset}px`
  el.scrollIntoView({ block: 'start', behavior: 'smooth' })
}
