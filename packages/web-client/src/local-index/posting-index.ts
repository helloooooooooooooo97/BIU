import {
  MAX_ASCII_TRIGRAMS_PER_TOKEN,
  MAX_COLLECTION_CHARS,
  MAX_ENTRIES_PER_WORKSPACE,
  MAX_ICON_CHARS,
  MAX_ID_CHARS,
  MAX_SUBTITLE_CHARS,
  MAX_TAGS,
  MAX_TAG_CHARS,
  MAX_TITLE_CHARS,
  POSTING_SET_THRESHOLD,
  VALID_KINDS,
  type IndexedDoc,
  type LocalIndexEntry,
  type LocalIndexEntryInput,
  type LocalIndexKind,
  type LocalIndexStats,
  type PostingList,
  type WorkspaceIndexState,
} from './types.ts'

export function normalizeWorkspaceId(workspaceId: string): string {
  const clean = String(workspaceId ?? '').trim()
  return clean || 'default'
}

export function truncateString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') {
    if (value == null) return ''
    const coerced = String(value).trim()
    return coerced.length > maxLen ? coerced.slice(0, maxLen) : coerced
  }
  const trimmed = value.trim()
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed
}

export function sanitizeTags(tags: unknown): string[] | undefined {
  if (!Array.isArray(tags) || tags.length === 0) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < tags.length && out.length < MAX_TAGS; i++) {
    const clean = truncateString(tags[i], MAX_TAG_CHARS)
    if (!clean) continue
    const lower = clean.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(clean)
  }
  return out.length > 0 ? out : undefined
}

export function sanitizeEntry(workspaceId: string, raw: LocalIndexEntryInput): LocalIndexEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const id = truncateString(raw.id, MAX_ID_CHARS)
  if (!id) return null
  const kind: LocalIndexKind = VALID_KINDS.has(raw.kind) ? raw.kind : 'record'
  const collection = truncateString(raw.collection, MAX_COLLECTION_CHARS) || `/${kind}s`
  const title = truncateString(raw.title, MAX_TITLE_CHARS) || id
  const subtitle = truncateString(raw.subtitle, MAX_SUBTITLE_CHARS)
  const tags = sanitizeTags(raw.tags)
  const icon = truncateString(raw.icon, MAX_ICON_CHARS)
  const updatedNum = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  const wsId = normalizeWorkspaceId(raw.workspaceId || workspaceId)

  const entry: LocalIndexEntry = {
    id,
    kind,
    collection,
    title,
    updatedAt: updatedNum,
    workspaceId: wsId,
  }
  if (subtitle) entry.subtitle = subtitle
  if (tags) entry.tags = tags
  if (icon) entry.icon = icon
  return entry
}

export function makeCompositeKey(collection: string, id: string): string {
  return `${collection}\0${id}`
}

export function sameStringArray(a?: string[], b?: string[]): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122)
}

export function isCjkCode(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af)
  )
}

export function addPosting(index: Map<string, PostingList>, key: string, docId: number): void {
  const existing = index.get(key)
  if (existing === undefined) {
    index.set(key, docId)
    return
  }
  if (typeof existing === 'number') {
    if (existing === docId) return
    index.set(key, [existing, docId])
    return
  }
  if (Array.isArray(existing)) {
    if (existing.includes(docId)) return
    if (existing.length + 1 > POSTING_SET_THRESHOLD) {
      const set = new Set<number>(existing)
      set.add(docId)
      index.set(key, set)
    } else {
      existing.push(docId)
    }
    return
  }
  existing.add(docId)
}

export function removePosting(index: Map<string, PostingList>, key: string, docId: number): void {
  const existing = index.get(key)
  if (existing === undefined) return
  if (typeof existing === 'number') {
    if (existing === docId) index.delete(key)
    return
  }
  if (Array.isArray(existing)) {
    const idx = existing.indexOf(docId)
    if (idx === -1) return
    const last = existing.pop()!
    if (idx < existing.length) existing[idx] = last
    if (existing.length === 0) index.delete(key)
    else if (existing.length === 1) index.set(key, existing[0]!)
    return
  }
  existing.delete(docId)
  if (existing.size === 0) {
    index.delete(key)
  }
}

export function postingSize(list: PostingList): number {
  if (typeof list === 'number') return 1
  return Array.isArray(list) ? list.length : list.size
}

export function postingHas(list: PostingList, docId: number): boolean {
  if (typeof list === 'number') return list === docId
  if (Array.isArray(list)) return list.includes(docId)
  return list.has(docId)
}

function collectTextKeys(text: string, tokenKeys: Set<string>, trigramKeys: Set<string>): void {
  const len = text.length
  let i = 0
  while (i < len) {
    const code = text.charCodeAt(i)
    if (isAsciiAlnum(code)) {
      const start = i
      i += 1
      while (i < len && isAsciiAlnum(text.charCodeAt(i))) i += 1
      const runLen = i - start
      if (runLen >= 2) {
        tokenKeys.add(text.slice(start, start + 2))
        if (runLen >= 3) {
          const maxTri = Math.min(runLen - 2, MAX_ASCII_TRIGRAMS_PER_TOKEN)
          for (let j = 0; j < maxTri; j++) {
            trigramKeys.add(text.slice(start + j, start + j + 3))
          }
        }
      }
      continue
    }
    if (isCjkCode(code)) {
      const start = i
      i += 1
      while (i < len && isCjkCode(text.charCodeAt(i))) i += 1
      const end = i
      for (let pos = start; pos < end; pos++) {
        tokenKeys.add(text.charAt(pos))
        if (pos + 2 <= end) {
          trigramKeys.add(text.slice(pos, pos + 2))
        }
        if (pos + 3 <= end) {
          trigramKeys.add(text.slice(pos, pos + 3))
        }
      }
      continue
    }
    i += 1
  }
}

export function buildIndexedDoc(docId: number, key: string, entry: LocalIndexEntry): IndexedDoc {
  const titleLower = entry.title.toLowerCase()
  const subtitleLower = entry.subtitle ? entry.subtitle.toLowerCase() : ''
  const tagsLower = entry.tags ? entry.tags.map((t) => t.toLowerCase()) : []
  const idLower = entry.id.toLowerCase()
  let searchText = titleLower
  if (subtitleLower) searchText += `\n${subtitleLower}`
  if (tagsLower.length > 0) searchText += `\n${tagsLower.join(' ')}`
  if (idLower !== titleLower) searchText += `\n${idLower}`
  return {
    docId,
    key,
    entry,
    titleLower,
    subtitleLower,
    tagsLower,
    idLower,
    searchText,
  }
}

function collectDocKeys(doc: IndexedDoc): { tokenKeys: Set<string>; trigramKeys: Set<string> } {
  const tokenKeys = new Set<string>()
  const trigramKeys = new Set<string>()
  collectTextKeys(doc.titleLower, tokenKeys, trigramKeys)
  if (doc.subtitleLower) collectTextKeys(doc.subtitleLower, tokenKeys, trigramKeys)
  for (let i = 0; i < doc.tagsLower.length; i++) {
    collectTextKeys(doc.tagsLower[i]!, tokenKeys, trigramKeys)
  }
  if (doc.idLower !== doc.titleLower) {
    collectTextKeys(doc.idLower, tokenKeys, trigramKeys)
  }
  return { tokenKeys, trigramKeys }
}

export function indexDoc(ws: WorkspaceIndexState, doc: IndexedDoc): void {
  const { tokenKeys, trigramKeys } = collectDocKeys(doc)
  for (const k of tokenKeys) addPosting(ws.tokenIndex, k, doc.docId)
  for (const k of trigramKeys) addPosting(ws.trigramIndex, k, doc.docId)
}

export function unindexDoc(ws: WorkspaceIndexState, doc: IndexedDoc): void {
  const { tokenKeys, trigramKeys } = collectDocKeys(doc)
  for (const k of tokenKeys) removePosting(ws.tokenIndex, k, doc.docId)
  for (const k of trigramKeys) removePosting(ws.trigramIndex, k, doc.docId)
}

export function evictExcessEntries(ws: WorkspaceIndexState): number {
  const overflow = ws.byKey.size - MAX_ENTRIES_PER_WORKSPACE
  if (overflow <= 0) return 0
  const all = Array.from(ws.byKey.values())
  all.sort((a, b) => a.entry.updatedAt - b.entry.updatedAt || a.docId - b.docId)
  for (let i = 0; i < overflow; i++) {
    const victim = all[i]!
    unindexDoc(ws, victim)
    ws.byKey.delete(victim.key)
    ws.byDocId.delete(victim.docId)
  }
  ws.recentDocIds = null
  return overflow
}

export function ensureRecentDocIds(ws: WorkspaceIndexState): number[] {
  if (ws.recentDocIds) return ws.recentDocIds
  const docs = Array.from(ws.byKey.values())
  docs.sort((a, b) => b.entry.updatedAt - a.entry.updatedAt || a.entry.id.localeCompare(b.entry.id))
  const ids = new Array<number>(docs.length)
  for (let i = 0; i < docs.length; i++) {
    ids[i] = docs[i]!.docId
  }
  ws.recentDocIds = ids
  return ids
}

export function computeWorkspaceStats(wsId: string, ws: WorkspaceIndexState | undefined): LocalIndexStats {
  if (!ws) {
    return {
      workspaceId: wsId,
      entryCount: 0,
      maxEntries: MAX_ENTRIES_PER_WORKSPACE,
      tokenCount: 0,
      trigramCount: 0,
      estimatedBytes: 0,
      seq: 0,
      hydrated: false,
    }
  }

  let estimatedBytes = 0
  for (const doc of ws.byKey.values()) {
    // Object overhead + strings (UTF-16 2 bytes/char)
    estimatedBytes += 128 + doc.searchText.length * 2 + doc.entry.collection.length * 2
    if (doc.entry.icon) estimatedBytes += doc.entry.icon.length * 2
  }
  for (const [k, list] of ws.tokenIndex) {
    estimatedBytes += 32 + k.length * 2 + postingSize(list) * 8
  }
  for (const [k, list] of ws.trigramIndex) {
    estimatedBytes += 32 + k.length * 2 + postingSize(list) * 8
  }

  return {
    workspaceId: wsId,
    entryCount: ws.byKey.size,
    maxEntries: MAX_ENTRIES_PER_WORKSPACE,
    tokenCount: ws.tokenIndex.size,
    trigramCount: ws.trigramIndex.size,
    estimatedBytes,
    seq: ws.seq,
    hydrated: ws.hydrated,
  }
}
