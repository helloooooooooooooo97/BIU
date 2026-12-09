import { t } from '@biu/public-i18n'
import { emitAppEvent } from '@biu/web-client/app-events'
import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { createExternalStore } from '@biu/web-client/external-store'
import { SESSION_VIEW_I18N_NS, ensureSessionViewLocales } from './locales/index.ts'
import type { ChatNode } from './session-project.ts'

ensureSessionViewLocales()

export type ChatOutlineFilter = 'user' | 'all'

export type ChatOutlineItem = {
  id: string
  text: string
  robot: boolean
  level: 2
}

const OPEN_KEY = 'cordis.chatOutline.open'
const FILTER_KEY = 'cordis.chatOutline.filter'

const outlineStore = createExternalStore<number>(0)

function emitOutlineChange() {
  outlineStore.set((n) => n + 1)
}

export function subscribeChatOutline(fn: () => void) {
  return outlineStore.subscribe(fn)
}

export function getChatOutlineOpen(): boolean {
  try {
    return readStorageString(OPEN_KEY) === '1'
  } catch {
    return false
  }
}

export function setChatOutlineOpen(open: boolean) {
  try {
    writeStorageString(OPEN_KEY, open ? '1' : '0')
  } catch {
    /* ignore */
  }
  emitOutlineChange()
}

export function getChatOutlineFilter(): ChatOutlineFilter {
  try {
    return readStorageString(FILTER_KEY) === 'all' ? 'all' : 'user'
  } catch {
    return 'user'
  }
}

export function setChatOutlineFilter(filter: ChatOutlineFilter) {
  try {
    writeStorageString(FILTER_KEY, filter)
  } catch {
    /* ignore */
  }
  emitOutlineChange()
}

export function outlinePreview(text: string, max = 48): string {
  const one = text.replace(/\s+/g, ' ').trim()
  if (!one) return t('outline.emptyMessage', undefined, { ns: SESSION_VIEW_I18N_NS })
  return one.length > max ? `${one.slice(0, max)}…` : one
}

export function isHumanUserNode(node: Extract<ChatNode, { kind: 'user' }>): boolean {
  return !node.sender || node.sender.type === 'user'
}

export function deriveChatOutline(nodes: ChatNode[], filter: ChatOutlineFilter): ChatOutlineItem[] {
  const items: ChatOutlineItem[] = []
  for (const node of nodes) {
    if (node.kind !== 'user') continue
    const robot = !isHumanUserNode(node)
    if (filter === 'user' && robot) continue
    items.push({ id: node.id, text: outlinePreview(node.text), robot, level: 2 })
  }
  return items
}

export function requestChatOutlineGo(nodeId: string) {
  emitAppEvent('biu:chat-outline-go', { nodeId })
}

export function nodeIdFromOutlineEvent(event: Event): string | undefined {
  const detail = (event as CustomEvent<{ nodeId?: unknown }>).detail
  return typeof detail?.nodeId === 'string' && detail.nodeId ? detail.nodeId : undefined
}
