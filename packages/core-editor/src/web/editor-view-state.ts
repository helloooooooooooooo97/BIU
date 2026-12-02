import { emitAppEvent } from '@biu/biu-ui/app-events'
import { registerWorkspaceCache } from '@biu/biu-ui/cache'
import { createExternalStore } from '@biu/biu-ui/external-store'
import type { RecordLayoutSort } from '@biu/type-file-system/record-views'
import type { CommentAnchor } from './comment-anchor.ts'

export type PageSort = RecordLayoutSort

export const PAGE_FIND_OPEN_EVENT = 'biu:page-find-open' as const
export const PAGE_OUTLINE_EVENT = 'biu:page-outline' as const
export const PAGE_VIEW_EVENT = 'biu:page-view' as const
export const PAGE_FIND_EVENT = 'biu:page-find' as const

export type PageFindState = {
  open: boolean
  query: string
  index: number
  total: number
}

const emptyFind: PageFindState = { open: false, query: '', index: 0, total: 0 }
const MAX_STORED_RECORDS = 128

const findStore = createExternalStore<ReadonlyMap<string, PageFindState>>(new Map())

function withBoundedEntry<T>(
  prev: ReadonlyMap<string, T>,
  key: string,
  value: T,
): Map<string, T> {
  const next = new Map(prev)
  next.delete(key)
  next.set(key, value)
  while (next.size > MAX_STORED_RECORDS) {
    const oldest = next.keys().next().value
    if (oldest === undefined) break
    next.delete(oldest)
  }
  return next
}

export function getPageFind(recordId: string): PageFindState {
  return findStore.getSnapshot().get(String(recordId ?? '')) ?? emptyFind
}

export function patchPageFind(recordId: string, patch: Partial<PageFindState>) {
  const id = String(recordId ?? '').trim()
  if (!id) return
  const prev = getPageFind(id)
  const next: PageFindState = {
    open: patch.open ?? prev.open,
    query: patch.query ?? prev.query,
    index: patch.index ?? prev.index,
    total: patch.total ?? prev.total,
  }
  if (
    next.open === prev.open &&
    next.query === prev.query &&
    next.index === prev.index &&
    next.total === prev.total
  ) {
    return
  }
  findStore.set((cur) => withBoundedEntry(cur, id, next))
  emitAppEvent(PAGE_FIND_EVENT)
}

export function usePageFind(recordId: string): PageFindState {
  const key = String(recordId ?? '')
  return findStore.useSnapshot((map) => map.get(key) ?? emptyFind)
}

export type CommentFilter = 'open' | 'resolved' | 'all'

export type EditorCommentsUiState = {
  open: boolean
  filter: CommentFilter
  activeId: string
  openCount: number
  resolvedCount: number
  draftAnchor: CommentAnchor | null
}

const emptyCommentsUi: EditorCommentsUiState = {
  open: false,
  filter: 'open',
  activeId: '',
  openCount: 0,
  resolvedCount: 0,
  draftAnchor: null,
}

const commentsUiStore = createExternalStore<ReadonlyMap<string, EditorCommentsUiState>>(new Map())

registerWorkspaceCache('editor-view-state', () => {
  findStore.set(new Map())
  emitAppEvent(PAGE_FIND_EVENT)
  commentsUiStore.set(new Map())
})

export function getEditorCommentsUi(recordId: string): EditorCommentsUiState {
  return commentsUiStore.getSnapshot().get(String(recordId ?? '')) ?? emptyCommentsUi
}

export function patchEditorCommentsUi(recordId: string, patch: Partial<EditorCommentsUiState>) {
  const id = String(recordId ?? '').trim()
  if (!id) return
  const prev = getEditorCommentsUi(id)
  const next: EditorCommentsUiState = {
    open: patch.open ?? prev.open,
    filter: patch.filter ?? prev.filter,
    activeId: patch.activeId ?? prev.activeId,
    openCount: patch.openCount ?? prev.openCount,
    resolvedCount: patch.resolvedCount ?? prev.resolvedCount,
    draftAnchor: patch.draftAnchor !== undefined ? patch.draftAnchor : prev.draftAnchor,
  }
  if (
    next.open === prev.open &&
    next.filter === prev.filter &&
    next.activeId === prev.activeId &&
    next.openCount === prev.openCount &&
    next.resolvedCount === prev.resolvedCount &&
    next.draftAnchor === prev.draftAnchor
  ) {
    return
  }
  commentsUiStore.set((cur) => withBoundedEntry(cur, id, next))
}

export function useEditorCommentsUi(recordId: string): EditorCommentsUiState {
  const key = String(recordId ?? '')
  return commentsUiStore.useSnapshot((map) => map.get(key) ?? emptyCommentsUi)
}
