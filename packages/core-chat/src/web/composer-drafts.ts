import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'

/** 草稿持久化：跟随 session 存客户端持久化存储，停止输入该时长后写入。草稿内容完整保存、完整恢复，不限制长度。 */
const DRAFT_KEY = 'chat.draft'
const NATIVE_MODEL_PREVIEW_KEY = 'biu:composer-native-model-preview:v1'
const MAX_DRAFT_ENTRIES = 30
let pendingModelMenuOpen = false

export function requestComposerModelMenuOpen() {
  pendingModelMenuOpen = true
}

export function consumeComposerModelMenuOpen(): boolean {
  if (!pendingModelMenuOpen) return false
  pendingModelMenuOpen = false
  return true
}

export function readNativeModelPreview(): string {
  try {
    return readStorageString(NATIVE_MODEL_PREVIEW_KEY)?.trim() ?? ''
  } catch {
    return ''
  }
}

export function writeNativeModelPreview(label: string) {
  const trimmed = label.trim()
  if (!trimmed) return
  try {
    writeStorageString(NATIVE_MODEL_PREVIEW_KEY, trimmed)
  } catch {
    /* ignore */
  }
}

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

export function writeDraft(agentId: string, text: string) {
  try {
    const map = readDraftMap()
    delete map[agentId]
    map[agentId] = text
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

export function clearDraft(agentId: string) {
  try {
    const map = readDraftMap()
    if (!(agentId in map)) return
    delete map[agentId]
    writeStorageString(DRAFT_KEY, JSON.stringify(map))
  } catch {
    /* ignore */
  }
}
