import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'

/** 草稿持久化：跟随 session 存客户端持久化存储，停止输入该时长后写入。草稿内容完整保存、完整恢复，不限制长度。 */
const DRAFT_KEY = 'chat.draft'
const MAX_DRAFT_ENTRIES = 30

export function readDraftMap(): Record<string, string> {
  try {
    const raw = readStorageString(DRAFT_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') out[k] = v
      }
      return out
    }
  } catch {
    /* 忽略：客户端存储不可用则静默降级，不影响输入 */
  }
  return {}
}

export function writeDraft(sessionId: string, text: string) {
  try {
    const map = readDraftMap()
    delete map[sessionId]
    map[sessionId] = text
    const keys = Object.keys(map)
    if (keys.length > MAX_DRAFT_ENTRIES) {
      for (const stale of keys.slice(0, keys.length - MAX_DRAFT_ENTRIES)) {
        delete map[stale]
      }
    }
    writeStorageString(DRAFT_KEY, JSON.stringify(map))
  } catch {
    /* 忽略：客户端存储不可用则静默降级，不影响输入 */
  }
}

export function clearDraft(sessionId: string) {
  try {
    const map = readDraftMap()
    if (!(sessionId in map)) return
    delete map[sessionId]
    writeStorageString(DRAFT_KEY, JSON.stringify(map))
  } catch {
    /* ignore */
  }
}
