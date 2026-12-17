import type { ChatNode } from '@biu/web-session-view'
import {
  chatVisibleRoom,
  followChatOutput,
  pinChatToLatest,
  reserveLiveTurnRoom,
  type FollowDomHints,
} from '../thread-reveal.ts'

/** 超过该回合数且滚动容器有真实视口高度时，启用 @tanstack/react-virtual 回合级虚拟化 */
export const CHAT_VIRTUAL_THRESHOLD = 16

/** 提早预取更早消息，避免滑到顶才开始请求 */
export const PREFETCH_OLDER_PX = 720

export type FollowHintsCache = {
  anchor: string
  turnEl: HTMLElement | null
  userEl: HTMLElement | null
  replyEl: HTMLElement | null
}

export function resolveFollowHints(
  parent: HTMLElement,
  anchor: string,
  cacheRef: { current: FollowHintsCache | null },
  paddingBottom: number | undefined,
): FollowDomHints {
  const prev = cacheRef.current
  let turnEl = prev && prev.anchor === anchor && prev.turnEl?.isConnected ? prev.turnEl : null
  let userEl = prev && prev.anchor === anchor && prev.userEl?.isConnected ? prev.userEl : null
  let replyEl = prev && prev.anchor === anchor && prev.replyEl?.isConnected ? prev.replyEl : null
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(anchor) : anchor
  if (!turnEl) {
    turnEl = parent.querySelector<HTMLElement>(`[data-turn-anchor="${escaped}"]`)
  }
  if (!userEl) {
    userEl = (turnEl ?? parent).querySelector<HTMLElement>(`[data-chat-kind="user"][data-node-id="${escaped}"]`)
  }
  if (!replyEl) {
    replyEl = turnEl
      ? turnEl.querySelector<HTMLElement>(':scope > [data-chat-kind="reply"]')
      : parent.querySelector<HTMLElement>('[data-chat-kind="reply"]')
  }
  cacheRef.current = { anchor, turnEl, userEl, replyEl }
  return { paddingBottom, turnEl, userEl, replyEl }
}

export function runFollowWithScrollLock(
  adjustingScrollRef: { current: boolean },
  parent: HTMLElement,
  anchor: string | null,
  cacheRef: { current: FollowHintsCache | null },
  paddingBottom?: number,
) {
  adjustingScrollRef.current = true
  try {
    if (anchor) {
      const hints = resolveFollowHints(parent, anchor, cacheRef, paddingBottom)
      const expectedHeight = parent.clientHeight > 0 ? `${chatVisibleRoom(parent, paddingBottom)}px` : ''
      if (!hints.turnEl || hints.turnEl.style.minHeight !== expectedHeight) {
        reserveLiveTurnRoom(parent, anchor, hints)
      }
      followChatOutput(parent, anchor, hints)
    } else {
      pinChatToLatest(parent)
    }
  } finally {
    adjustingScrollRef.current = false
  }
}

export function findLatestUserId(turns: readonly ChatNode[][]): string {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!
    for (let j = turn.length - 1; j >= 0; j -= 1) {
      const node = turn[j]!
      if (node.kind === 'user') return node.id
    }
  }
  return ''
}

export function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null
  while (node) {
    const { overflowY } = getComputedStyle(node)
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return node
    node = node.parentElement
  }
  return null
}

export function streamingTailLength(node: ChatNode | undefined): number {
  if (!node || node.kind !== 'reply') return 0
  const lastPart = node.parts.at(-1)
  if (lastPart && (lastPart.kind === 'assistant' || lastPart.kind === 'think')) {
    return lastPart.text.length
  }
  return node.copyText.length
}
