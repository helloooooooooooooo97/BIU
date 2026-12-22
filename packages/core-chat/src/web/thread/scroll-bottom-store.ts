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

let chatScrollAway = false
const chatScrollAwayListeners = new Set<() => void>()

let chatScrollUnread = false
const chatScrollUnreadListeners = new Set<() => void>()

export function getChatScrollUnread(): boolean {
  return chatScrollUnread
}

export function subscribeChatScrollUnread(listener: () => void): () => void {
  chatScrollUnreadListeners.add(listener)
  return () => {
    chatScrollUnreadListeners.delete(listener)
  }
}

export function setChatScrollUnread(next: boolean): void {
  if (chatScrollUnread === next) return
  chatScrollUnread = next
  for (const listener of chatScrollUnreadListeners) listener()
}

export function getChatScrollAway(): boolean {
  return chatScrollAway
}

export function subscribeChatScrollAway(listener: () => void): () => void {
  chatScrollAwayListeners.add(listener)
  return () => {
    chatScrollAwayListeners.delete(listener)
  }
}

export function setChatScrollAway(next: boolean): void {
  if (!next) setChatScrollUnread(false)
  if (chatScrollAway === next) return
  chatScrollAway = next
  for (const listener of chatScrollAwayListeners) listener()
}

type ScrollHandlerEntry = {
  token: symbol
  scrollToBottom: () => void
}

let activeScrollHandler: ScrollHandlerEntry | null = null

export function registerChatScrollToBottom(scrollToBottom: () => void): () => void {
  const token = Symbol('chat-scroll-to-bottom')
  activeScrollHandler = { token, scrollToBottom }
  return () => {
    if (activeScrollHandler?.token === token) {
      activeScrollHandler = null
      setChatScrollAway(false)
    }
  }
}

export function requestChatScrollToBottom(): boolean {
  if (!activeScrollHandler) return false
  activeScrollHandler.scrollToBottom()
  return true
}

export function resetChatScrollBottomForTests(): void {
  activeScrollHandler = null
  setChatScrollAway(false)
  setChatScrollUnread(false)
  chatScrollAwayListeners.clear()
  chatScrollUnreadListeners.clear()
}
