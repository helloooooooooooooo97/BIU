import { matchesHotkey } from '@biu/biu-ui/hotkeys'

/** 独立数据页 (/database) 已下线：解析旧链接，用于重定向回会话页并在右侧检查器打开对应数据。 */
export function parseLegacyDatabaseReveal(pathname: string): {
  collection: string
  viewId?: string
  recordId?: string
  unique: true
} | null {
  const clean = pathname.replace(/\/+$/, '') || '/'
  if (clean === '/database') return { collection: '/data', unique: true }
  if (!clean.startsWith('/database/')) return null
  const parts = clean.slice('/database/'.length).split('/').filter(Boolean)
  if (!parts.length) return { collection: '/data', unique: true }
  const collection = `/${decodeURIComponent(parts[0]!)}`
  if (parts.length === 1) return { collection, unique: true }
  if (parts[1] === 'record' && parts[2]) {
    return { collection, recordId: decodeURIComponent(parts[2]), unique: true }
  }
  if (parts[1] === 'view' && parts[2]) {
    const viewId = decodeURIComponent(parts[2])
    if (parts[3] === 'record' && parts[4]) {
      return { collection, viewId, recordId: decodeURIComponent(parts[4]), unique: true }
    }
    return { collection, viewId, unique: true }
  }
  return { collection, recordId: decodeURIComponent(parts[1]!), unique: true }
}

type AgentSwitchHotkeyInput = {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  repeat?: boolean
  code?: string
  getModifierState?: (key: string) => boolean
}

export function isAgentSwitchHotkey(event: AgentSwitchHotkeyInput) {
  const ev: KeyboardEvent =
    typeof event.getModifierState === 'function'
      ? (event as unknown as KeyboardEvent)
      : ({
          ...event,
          code: event.code ?? '',
          repeat: Boolean(event.repeat),
          getModifierState: (mod: string) => {
            if (mod === 'Meta') return Boolean(event.metaKey)
            if (mod === 'Control') return Boolean(event.ctrlKey)
            if (mod === 'Alt') return Boolean(event.altKey)
            if (mod === 'Shift') return Boolean(event.shiftKey)
            return false
          },
        } as unknown as KeyboardEvent)
  return matchesHotkey(ev, 'Mod+l', { ignoreRepeat: false })
}
