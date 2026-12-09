import { emitAppEvent } from '@biu/web-client/app-events'
import type { MentionKind } from './mention-kind.tsx'
import { tEditor } from './locales/index.ts'

function mentionScope(kind: MentionKind, key: string, path: string) {
  return {
    kind,
    get label() {
      return tEditor(key)
    },
    path,
  }
}

export const MENTION_SCOPES: Array<{ kind: MentionKind; label: string; path: string }> = [
  mentionScope('page', 'mention.scopePage', '/pages'),
  mentionScope('block', 'mention.scopeBlock', '/editor-blocks'),
  mentionScope('tag', 'mention.scopeTag', '/tags'),
  mentionScope('session', 'mention.scopeSession', '/agents'),
]

const KIND_SET = new Set<string>(MENTION_SCOPES.map((item) => item.kind))
const INSPECTOR_REVEAL = 'biu:inspector-reveal'

export function encodeMentionId(kind: MentionKind, recordId: string) {
  return `${kind}/${recordId}`
}

export function decodeMentionId(id: string) {
  const text = String(id ?? '').trim()
  const slash = text.indexOf('/')
  if (slash <= 0) return null
  const rawKind = text.slice(0, slash)
  const kind = rawKind
  const recordId = text.slice(slash + 1).trim()
  if (!KIND_SET.has(kind) || !recordId) return null
  return { kind: kind as MentionKind, recordId }
}

export function mentionCollection(kind: MentionKind) {
  if (kind === 'block') return '/editor-blocks'
  if (kind === 'session') return '/agents'
  if (kind === 'tag') return '/tags'
  return '/pages'
}

export function mentionHref(id: string) {
  const parsed = decodeMentionId(id)
  if (!parsed) return ''
  if (parsed.kind === 'session') return `/agents/${encodeURIComponent(parsed.recordId)}`
  return `/database${mentionCollection(parsed.kind)}/record/${encodeURIComponent(parsed.recordId)}`
}

export function mentionReveal(id: string) {
  const parsed = decodeMentionId(id)
  if (!parsed) return null
  return { collection: mentionCollection(parsed.kind), recordId: parsed.recordId, unique: true }
}

export function openMention(id: string) {
  const detail = mentionReveal(id)
  if (!detail || typeof window === 'undefined') return false
  emitAppEvent(INSPECTOR_REVEAL, detail)
  return true
}

export function mentionPickFromAttrs(attrs: Record<string, unknown>) {
  const id = String(attrs.id ?? '')
  const parsed = decodeMentionId(id)
  const kind = parsed?.kind ?? 'page'
  const recordId = parsed?.recordId ?? id
  const label = String(attrs.label ?? recordId)
  const collection = mentionCollection(kind)
  return {
    kind,
    id: recordId,
    label,
    title: label,
    path: recordId ? `${collection}/${recordId}` : collection,
    route: mentionHref(id),
  }
}
