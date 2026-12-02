/** 列表不再定时整表刷新。检查器里的表和主区表都是 0。 */
export function listReloadInterval(_nested = false) {
  return 0
}

/** 藏在检查器里的页不接键盘。主区表始终接。 */
export function inspectorPaneAcceptsKeys(embed: boolean, node: Node | null) {
  if (!embed) return true
  const stage = node instanceof Element ? node.closest('.inspector-stage-pane') : null
  return stage?.classList.contains('is-active') === true
}

const STAGE_PANE_SELECTOR = '.inspector-stage-pane, .app-stage-pane'

/** 元素位于非激活的保活面板（keep-alive tab / 后台模块）内部时返回 true。 */
export function isElementInInactivePane(node: Element | null | undefined): boolean {
  if (!node) return false
  const pane = node.closest(STAGE_PANE_SELECTOR)
  return Boolean(pane && !pane.classList.contains('is-active'))
}

/** 监听所属保活面板切回激活态（is-active），用于唤醒被冻结的刷新与几何测量。 */
export function observePaneActive(node: Element | null | undefined, onActive: () => void): () => void {
  if (!node || typeof MutationObserver === 'undefined') return () => {}
  const pane = node.closest(STAGE_PANE_SELECTOR)
  if (!pane) return () => {}
  let wasActive = pane.classList.contains('is-active')
  const observer = new MutationObserver(() => {
    const active = pane.classList.contains('is-active')
    if (active && !wasActive) onActive()
    wasActive = active
  })
  observer.observe(pane, { attributes: true, attributeFilter: ['class'] })
  return () => observer.disconnect()
}

export const SPLIT_RESIZE_END_EVENT = 'biu:split-resize-end'

const RESIZING_SPLIT_SELECTOR = '.is-resizing, .is-split-resizing'

/** 祖先壳层或工作台分栏正在拖拽调宽/调高时返回 true，期间跳过非关键几何回流测量。 */
export function isElementInResizingSplit(node: Element | null | undefined): boolean {
  if (!node) return false
  return Boolean(node.closest(RESIZING_SPLIT_SELECTOR))
}

/** 订阅分栏拖拽结束事件，松手后一次性校准被延后的工具栏/表格几何测量。 */
export function subscribeSplitResizeEnd(onEnd: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener(SPLIT_RESIZE_END_EVENT, onEnd)
  return () => window.removeEventListener(SPLIT_RESIZE_END_EVENT, onEnd)
}
