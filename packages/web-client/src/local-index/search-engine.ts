import {
  DEFAULT_SEARCH_LIMIT,
  MAX_QUERY_POSTING_LISTS,
  type IndexedDoc,
  type LocalIndexEntry,
  type LocalIndexKind,
  type LocalIndexSearchOptions,
  type PostingList,
  type WorkspaceIndexState,
} from './types.ts'
import { ensureRecentDocIds, isAsciiAlnum, isCjkCode, postingHas, postingSize } from './posting-index.ts'

function extractQueryLookup(
  ws: WorkspaceIndexState,
  terms: string[],
): {
  lists: PostingList[]
  guaranteedEmpty: boolean
  needsFallbackScan: boolean
} {
  const lists: PostingList[] = []
  let needsFallbackScan = false

  for (let t = 0; t < terms.length; t++) {
    const term = terms[t]!
    const len = term.length
    let i = 0
    let termHadStrictList = false
    let termHadShortAscii = false

    while (i < len) {
      const code = term.charCodeAt(i)
      if (isAsciiAlnum(code)) {
        const start = i
        i += 1
        while (i < len && isAsciiAlnum(term.charCodeAt(i))) i += 1
        const runLen = i - start
        if (runLen >= 3) {
          termHadStrictList = true
          // Sample up to 6 trigrams spanning start, middle, end of the token
          const totalTri = runLen - 2
          const step = totalTri <= 6 ? 1 : Math.max(1, Math.floor((totalTri - 1) / 5))
          let lastSampled = -1
          for (let j = 0; j < totalTri; j += step) {
            const tri = term.slice(start + j, start + j + 3)
            const posting = ws.trigramIndex.get(tri)
            if (posting === undefined) {
              return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
            }
            lists.push(posting)
            lastSampled = j
          }
          // Always include last trigram for suffix selectivity if not already sampled
          if (lastSampled !== totalTri - 1) {
            const lastTri = term.slice(start + totalTri - 1, start + totalTri + 2)
            const posting = ws.trigramIndex.get(lastTri)
            if (posting === undefined) {
              return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
            }
            lists.push(posting)
          }
        } else if (runLen === 2) {
          termHadShortAscii = true
          const prefix2 = term.slice(start, start + 2)
          const posting = ws.tokenIndex.get(prefix2)
          if (posting !== undefined) {
            lists.push(posting)
          }
        } else {
          // Single-char ASCII: scan fallback if no stricter term narrows candidates
          termHadShortAscii = true
        }
        continue
      }
      if (isCjkCode(code)) {
        const start = i
        i += 1
        while (i < len && isCjkCode(term.charCodeAt(i))) i += 1
        const runLen = i - start
        termHadStrictList = true
        if (runLen >= 3) {
          const totalTri = runLen - 2
          const step = totalTri <= 6 ? 1 : Math.max(1, Math.floor((totalTri - 1) / 5))
          let lastSampled = -1
          for (let j = 0; j < totalTri; j += step) {
            const tri = term.slice(start + j, start + j + 3)
            const posting = ws.trigramIndex.get(tri)
            if (posting === undefined) {
              return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
            }
            lists.push(posting)
            lastSampled = j
          }
          if (lastSampled !== totalTri - 1) {
            const lastTri = term.slice(start + totalTri - 1, start + totalTri + 2)
            const posting = ws.trigramIndex.get(lastTri)
            if (posting === undefined) {
              return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
            }
            lists.push(posting)
          }
        } else if (runLen === 2) {
          const bi = term.slice(start, start + 2)
          const posting = ws.trigramIndex.get(bi)
          if (posting === undefined) {
            return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
          }
          lists.push(posting)
        } else {
          const uni = term.charAt(start)
          const posting = ws.tokenIndex.get(uni)
          if (posting === undefined) {
            return { lists: [], guaranteedEmpty: true, needsFallbackScan: false }
          }
          lists.push(posting)
        }
        continue
      }
      i += 1
    }

    if (!termHadStrictList && termHadShortAscii) {
      needsFallbackScan = true
    } else if (!termHadStrictList && !termHadShortAscii) {
      // Pure punctuation term
      needsFallbackScan = true
    }
  }

  return { lists, guaranteedEmpty: false, needsFallbackScan }
}

function intersectPostings(rawLists: PostingList[]): number[] {
  if (rawLists.length === 0) return []
  if (rawLists.length === 1) {
    const only = rawLists[0]!
    if (typeof only === 'number') return [only]
    return Array.isArray(only) ? only : Array.from(only)
  }

  // Sort smallest first and cap to most selective lists
  const lists = rawLists.slice().sort((a, b) => postingSize(a) - postingSize(b))
  const count = Math.min(lists.length, MAX_QUERY_POSTING_LISTS)
  const smallest = lists[0]!

  if (typeof smallest === 'number') {
    for (let i = 1; i < count; i++) {
      if (!postingHas(lists[i]!, smallest)) return []
    }
    return [smallest]
  }

  const out: number[] = []
  if (Array.isArray(smallest)) {
    for (let j = 0; j < smallest.length; j++) {
      const docId = smallest[j]!
      let ok = true
      for (let i = 1; i < count; i++) {
        if (!postingHas(lists[i]!, docId)) {
          ok = false
          break
        }
      }
      if (ok) out.push(docId)
    }
  } else {
    for (const docId of smallest) {
      let ok = true
      for (let i = 1; i < count; i++) {
        if (!postingHas(lists[i]!, docId)) {
          ok = false
          break
        }
      }
      if (ok) out.push(docId)
    }
  }
  return out
}

function isWordBoundaryMatch(text: string, needle: string): boolean {
  let idx = text.indexOf(needle)
  while (idx !== -1) {
    if (idx === 0) return true
    const prev = text.charCodeAt(idx - 1)
    if (!isAsciiAlnum(prev)) return true
    idx = text.indexOf(needle, idx + 1)
  }
  return false
}

function scoreDoc(doc: IndexedDoc, normalizedQuery: string, terms: string[]): number {
  const title = doc.titleLower

  // Fast verification: single-term vs multi-term
  if (terms.length === 1) {
    if (!doc.searchText.includes(normalizedQuery)) return 0
  } else {
    for (let i = 0; i < terms.length; i++) {
      if (!doc.searchText.includes(terms[i]!)) return 0
    }
  }

  let score = 0
  if (title === normalizedQuery) {
    score = 1000
  } else if (title.startsWith(normalizedQuery)) {
    score = 700
  } else if (isWordBoundaryMatch(title, normalizedQuery)) {
    score = 500
  } else if (title.includes(normalizedQuery)) {
    score = 350
  } else if (terms.length > 1) {
    let allInTitle = true
    let allWordBoundary = true
    for (let i = 0; i < terms.length; i++) {
      const term = terms[i]!
      if (!title.includes(term)) {
        allInTitle = false
        break
      }
      if (allWordBoundary && !isWordBoundaryMatch(title, term)) {
        allWordBoundary = false
      }
    }
    if (allInTitle) {
      score = allWordBoundary ? 420 : 280
    }
  }

  if (score === 0) {
    // Check tags, id, subtitle
    for (let i = 0; i < doc.tagsLower.length; i++) {
      const tag = doc.tagsLower[i]!
      if (tag === normalizedQuery) {
        score = Math.max(score, 240)
        break
      }
      if (tag.startsWith(normalizedQuery)) {
        score = Math.max(score, 180)
      } else if (tag.includes(normalizedQuery)) {
        score = Math.max(score, 130)
      }
    }
    if (doc.idLower === normalizedQuery) {
      score = Math.max(score, 220)
    } else if (doc.idLower.startsWith(normalizedQuery)) {
      score = Math.max(score, 150)
    }
    if (doc.subtitleLower && doc.subtitleLower.includes(normalizedQuery)) {
      score = Math.max(score, 120)
    }
    if (score === 0) {
      score = 60
    }
  }

  // Slight compactness tie-break (strictly bounded < 25 so tiers never invert)
  const compactness = Math.max(0, 24 - Math.min(24, Math.floor(title.length / 8)))
  return score + compactness
}

interface ScoredCandidate {
  doc: IndexedDoc
  score: number
}

function isBetterCandidate(a: ScoredCandidate, b: ScoredCandidate): boolean {
  if (a.score !== b.score) return a.score > b.score
  const ua = a.doc.entry.updatedAt
  const ub = b.doc.entry.updatedAt
  if (ua !== ub) return ua > ub
  return a.doc.entry.id < b.doc.entry.id
}

function insertTopK(top: ScoredCandidate[], item: ScoredCandidate, limit: number): void {
  const len = top.length
  if (len === limit && !isBetterCandidate(item, top[len - 1]!)) {
    return
  }
  let pos = len < limit ? len : len - 1
  if (len < limit) {
    top.push(item)
  } else {
    top[pos] = item
  }
  while (pos > 0 && isBetterCandidate(top[pos]!, top[pos - 1]!)) {
    const tmp = top[pos - 1]!
    top[pos - 1] = top[pos]!
    top[pos] = tmp
    pos -= 1
  }
}

function buildFilterSets(opts?: LocalIndexSearchOptions): {
  kindSet: Set<LocalIndexKind> | null
  singleKind: LocalIndexKind | null
  collectionSet: Set<string> | null
  singleCollection: string | null
} {
  let kindSet: Set<LocalIndexKind> | null = null
  let singleKind: LocalIndexKind | null = null
  if (opts?.kind !== undefined) {
    if (Array.isArray(opts.kind)) {
      if (opts.kind.length === 1) singleKind = opts.kind[0]!
      else if (opts.kind.length > 1) kindSet = new Set(opts.kind)
    } else {
      singleKind = opts.kind as LocalIndexKind
    }
  }
  let collectionSet: Set<string> | null = null
  let singleCollection: string | null = null
  if (opts?.collection !== undefined) {
    if (Array.isArray(opts.collection)) {
      if (opts.collection.length === 1) singleCollection = opts.collection[0]!
      else if (opts.collection.length > 1) collectionSet = new Set(opts.collection)
    } else {
      singleCollection = opts.collection as string
    }
  }
  return { kindSet, singleKind, collectionSet, singleCollection }
}

function matchesFilter(
  entry: LocalIndexEntry,
  singleKind: LocalIndexKind | null,
  kindSet: Set<LocalIndexKind> | null,
  singleCollection: string | null,
  collectionSet: Set<string> | null,
): boolean {
  if (singleKind !== null && entry.kind !== singleKind) return false
  if (kindSet !== null && !kindSet.has(entry.kind)) return false
  if (singleCollection !== null && entry.collection !== singleCollection) return false
  if (collectionSet !== null && !collectionSet.has(entry.collection)) return false
  return true
}

export function searchWorkspaceIndex(
  ws: WorkspaceIndexState,
  query: string,
  opts?: LocalIndexSearchOptions,
): LocalIndexEntry[] {
  const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? DEFAULT_SEARCH_LIMIT)))
  const { kindSet, singleKind, collectionSet, singleCollection } = buildFilterSets(opts)
  const normalizedQuery = String(query ?? '').trim().toLowerCase()

  // Empty query: return most recently updated matching entries in O(limit)
  if (!normalizedQuery) {
    const recent = ensureRecentDocIds(ws)
    const out: LocalIndexEntry[] = []
    for (let i = 0; i < recent.length && out.length < limit; i++) {
      const doc = ws.byDocId.get(recent[i]!)
      if (!doc) continue
      if (!matchesFilter(doc.entry, singleKind, kindSet, singleCollection, collectionSet)) continue
      out.push(doc.entry)
    }
    return out
  }

  const terms = normalizedQuery.split(/\s+/).filter(Boolean)
  const lookup = extractQueryLookup(ws, terms)
  if (lookup.guaranteedEmpty) return []

  const top: ScoredCandidate[] = []
  const seenDocIds = lookup.needsFallbackScan ? new Set<number>() : null

  const visitCandidate = (docId: number) => {
    const doc = ws.byDocId.get(docId)
    if (!doc) return
    if (!matchesFilter(doc.entry, singleKind, kindSet, singleCollection, collectionSet)) return
    const score = scoreDoc(doc, normalizedQuery, terms)
    if (score <= 0) return
    if (seenDocIds) seenDocIds.add(docId)
    insertTopK(top, { doc, score }, limit)
  }

  if (lookup.lists.length === 1) {
    const only = lookup.lists[0]!
    if (typeof only === 'number') {
      visitCandidate(only)
    } else if (Array.isArray(only)) {
      for (let i = 0; i < only.length; i++) visitCandidate(only[i]!)
    } else {
      for (const docId of only) visitCandidate(docId)
    }
  } else if (lookup.lists.length > 1) {
    const candidates = intersectPostings(lookup.lists)
    for (let i = 0; i < candidates.length; i++) {
      visitCandidate(candidates[i]!)
    }
  }

  // Fallback scan only for 1-2 char ASCII or pure-punctuation queries when index didn't fill top-K
  if (lookup.needsFallbackScan && top.length < limit) {
    const recent = ensureRecentDocIds(ws)
    for (let i = 0; i < recent.length; i++) {
      const docId = recent[i]!
      if (seenDocIds!.has(docId)) continue
      const doc = ws.byDocId.get(docId)
      if (!doc) continue
      if (!matchesFilter(doc.entry, singleKind, kindSet, singleCollection, collectionSet)) continue
      const score = scoreDoc(doc, normalizedQuery, terms)
      if (score <= 0) continue
      insertTopK(top, { doc, score }, limit)
    }
  }

  const results = new Array<LocalIndexEntry>(top.length)
  for (let i = 0; i < top.length; i++) {
    results[i] = top[i]!.doc.entry
  }
  return results
}
