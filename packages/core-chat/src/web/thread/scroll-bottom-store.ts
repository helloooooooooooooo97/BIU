export const CHAT_SCROLL_BOTTOM_SHOW_PX = 160
export const CHAT_SCROLL_BOTTOM_HIDE_PX = 96

export function nextAwayFromBottom(opts: {
  away: boolean
  distanceFromBottom: number
}): boolean {
  if (opts.distanceFromBottom <= CHAT_SCROLL_BOTTOM_HIDE_PX) return false
  if (opts.distanceFromBottom > CHAT_SCROLL_BOTTOM_SHOW_PX) return true
  return opts.away
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)')?.matches)
}

export function scrollElementToBottom(el: HTMLElement, behavior: ScrollBehavior): void {
  if (typeof el.scrollTo === 'function') {
    el.scrollTo({ top: el.scrollHeight, behavior })
  } else {
    el.scrollTop = el.scrollHeight
  }
}

type ScrollHandlerEntry = {
  token: symbol
  scrollToBottom: () => void
}

export interface ChatScrollBottomStore {
  getAway: () => boolean
  subscribeAway: (listener: () => void) => () => void
  setAway: (next: boolean) => void
  getUnread: () => boolean
  subscribeUnread: (listener: () => void) => () => void
  setUnread: (next: boolean) => void
  registerScrollToBottom: (scrollToBottom: () => void) => () => void
  requestScrollToBottom: () => boolean
  reset: () => void
}

export function createChatScrollBottomStore(): ChatScrollBottomStore {
  let away = false
  const awayListeners = new Set<() => void>()

  let unread = false
  const unreadListeners = new Set<() => void>()

  let activeHandler: ScrollHandlerEntry | null = null

  const setUnread = (next: boolean) => {
    if (unread === next) return
    unread = next
    for (const listener of unreadListeners) listener()
  }

  const setAway = (next: boolean) => {
    if (!next) setUnread(false)
    if (away === next) return
    away = next
    for (const listener of awayListeners) listener()
  }

  return {
    getAway: () => away,
    subscribeAway: (listener: () => void) => {
      awayListeners.add(listener)
      return () => {
        awayListeners.delete(listener)
      }
    },
    setAway,
    getUnread: () => unread,
    subscribeUnread: (listener: () => void) => {
      unreadListeners.add(listener)
      return () => {
        unreadListeners.delete(listener)
      }
    },
    setUnread,
    registerScrollToBottom: (scrollToBottom: () => void) => {
      const token = Symbol('chat-scroll-to-bottom')
      activeHandler = { token, scrollToBottom }
      return () => {
        if (activeHandler?.token === token) {
          activeHandler = null
          setAway(false)
        }
      }
    },
    requestScrollToBottom: () => {
      if (!activeHandler) return false
      activeHandler.scrollToBottom()
      return true
    },
    reset: () => {
      activeHandler = null
      setAway(false)
      setUnread(false)
      awayListeners.clear()
      unreadListeners.clear()
    },
  }
}

export const mainChatScrollBottomStore = createChatScrollBottomStore()

export function getChatScrollUnread(): boolean {
  return mainChatScrollBottomStore.getUnread()
}

export function subscribeChatScrollUnread(listener: () => void): () => void {
  return mainChatScrollBottomStore.subscribeUnread(listener)
}

export function setChatScrollUnread(next: boolean): void {
  mainChatScrollBottomStore.setUnread(next)
}

export function getChatScrollAway(): boolean {
  return mainChatScrollBottomStore.getAway()
}

export function subscribeChatScrollAway(listener: () => void): () => void {
  return mainChatScrollBottomStore.subscribeAway(listener)
}

export function setChatScrollAway(next: boolean): void {
  mainChatScrollBottomStore.setAway(next)
}

export function registerChatScrollToBottom(scrollToBottom: () => void): () => void {
  return mainChatScrollBottomStore.registerScrollToBottom(scrollToBottom)
}

export function requestChatScrollToBottom(): boolean {
  return mainChatScrollBottomStore.requestScrollToBottom()
}

export function resetChatScrollBottomForTests(): void {
  mainChatScrollBottomStore.reset()
}
