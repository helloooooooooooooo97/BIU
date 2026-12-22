import { registerWorkspaceCache } from '@biu/web-client/cache'
import {
  clearRecordTitleCache,
  invalidateRecordTitlesForChange,
  peekRecordTitle,
  rememberRecordTitle,
  requestRecordTitles,
  subscribeRecordTitles,
} from '@biu/web-client/record-title-cache'
import { MENTION_KIND_PATH, parseMentionId } from '@biu/type-file-system/mention-markup'

function mentionIdToRef(id: string): string | null {
  const parsed = parseMentionId(id)
  if (!parsed) return null
  return `${MENTION_KIND_PATH[parsed.kind]}/${parsed.recordId}`
}

export function clearMentionTitleCache() {
  clearRecordTitleCache()
}

registerWorkspaceCache('mention-title-cache', clearMentionTitleCache)

export function peekMentionTitle(id: string) {
  const ref = mentionIdToRef(id)
  return ref ? peekRecordTitle(ref) : undefined
}

export function rememberMentionTitle(id: string, title: string) {
  const ref = mentionIdToRef(id)
  if (!ref) return
  rememberRecordTitle(ref, title)
}

export function subscribeMentionTitles(listener: () => void) {
  return subscribeRecordTitles(listener)
}

export function requestMentionTitles(ids: Iterable<string>) {
  const refs: string[] = []
  for (const raw of ids) {
    const ref = mentionIdToRef(raw)
    if (ref) refs.push(ref)
  }
  if (refs.length > 0) requestRecordTitles(refs)
}

export function invalidateMentionTitlesForChange(detail?: Record<string, unknown>) {
  if (!detail) {
    invalidateRecordTitlesForChange(detail)
    return
  }
  const rawPath = typeof detail.path === 'string' ? detail.path.trim() : ''
  const rawId =
    typeof detail.id === 'string'
      ? detail.id.trim()
      : typeof detail.recordId === 'string'
        ? detail.recordId.trim()
        : ''
  if (!rawPath && rawId) {
    const ref = mentionIdToRef(rawId)
    if (ref) {
      invalidateRecordTitlesForChange({ path: ref })
      return
    }
  }
  invalidateRecordTitlesForChange(detail)
}
