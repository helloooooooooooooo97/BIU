import { useSyncExternalStore } from 'react'
import { ApiHttpError } from '@biu/web-client/api-client'
import { callApi, callApiResult } from '@biu/web-client/typed-api'
import { FSDB_CONTRACTS } from '@biu/types/api-contracts'
import {
  asPerson,
  emitFsdbChange,
  extractUiRoutePath,
  parseUiElementCommentAnchor,
  serializeUiElementCommentAnchor,
  type DbRecord,
  type PersonValue,
  type UiElementCommentAnchor,
} from '@biu/type-file-system'

export type UiCommentRecord = {
  id: string
  title: string
  body: string
  targetPath: string
  threadId: string
  parentId: string
  status: 'open' | 'resolved'
  anchor: UiElementCommentAnchor
  author: string
  createdBy?: PersonValue | null
  createdAt: number
  updatedAt: number
}

export type UiCommentThread = {
  root: UiCommentRecord
  replies: UiCommentRecord[]
}

export type UiCommentStatusFilter = 'open' | 'resolved' | 'all'

export type UiAnnotatorStoreSnapshot = {
  active: boolean
  pinsVisible: boolean
  statusFilter: UiCommentStatusFilter
  routePath: string
  items: UiCommentRecord[]
  loading: boolean
  activePinId: string | null
}

const UI_COMMENT_COLUMNS = [
  'id',
  'title',
  'body',
  'targetPath',
  'threadId',
  'parentId',
  'status',
  'anchor',
  'author',
  'createdBy',
  'createdAt',
  'updatedAt',
] as const

const INITIAL_STATE: UiAnnotatorStoreSnapshot = {
  active: false,
  pinsVisible: false,
  statusFilter: 'open',
  routePath: '/',
  items: [],
  loading: false,
  activePinId: null,
}

let state: UiAnnotatorStoreSnapshot = { ...INITIAL_STATE }
const listeners = new Set<() => void>()
let loadSeq = 0

function emit() {
  for (const listener of listeners) listener()
}

function setState(updater: (prev: UiAnnotatorStoreSnapshot) => UiAnnotatorStoreSnapshot) {
  const next = updater(state)
  if (next === state) return
  state = next
  emit()
}

export function getUiAnnotatorState(): UiAnnotatorStoreSnapshot {
  return state
}

export function subscribeUiAnnotator(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useUiAnnotatorState(): UiAnnotatorStoreSnapshot {
  return useSyncExternalStore(subscribeUiAnnotator, getUiAnnotatorState, () => INITIAL_STATE)
}

export function setUiAnnotatorActive(active: boolean) {
  setState((prev) => {
    if (prev.active === active && prev.pinsVisible === active) return prev
    return {
      ...prev,
      active,
      pinsVisible: active,
      activePinId: active ? prev.activePinId : null,
    }
  })
}

export function toggleUiAnnotatorActive() {
  setUiAnnotatorActive(!state.active)
}

export function setUiAnnotatorPinsVisible(pinsVisible: boolean) {
  setState((prev) => {
    if (prev.pinsVisible === pinsVisible) return prev
    return {
      ...prev,
      pinsVisible,
      activePinId: pinsVisible ? prev.activePinId : null,
    }
  })
}

export function toggleUiAnnotatorPinsVisible() {
  setUiAnnotatorPinsVisible(!state.pinsVisible)
}

export function setUiAnnotatorStatusFilter(statusFilter: UiCommentStatusFilter) {
  setState((prev) => {
    if (prev.statusFilter === statusFilter) return prev
    const activeItem = prev.activePinId ? prev.items.find((item) => item.id === prev.activePinId) : null
    const keepActive =
      !activeItem || statusFilter === 'all' || activeItem.status === statusFilter
    return {
      ...prev,
      statusFilter,
      activePinId: keepActive ? prev.activePinId : null,
    }
  })
}

export function setUiAnnotatorActivePin(id: string | null) {
  setState((prev) => (prev.activePinId === id ? prev : { ...prev, activePinId: id }))
}

export function isUiCommentOnRoute(item: Pick<UiCommentRecord, 'targetPath' | 'anchor'>, rawRoute: string): boolean {
  const routePath = extractUiRoutePath(rawRoute)
  return item.targetPath === routePath || extractUiRoutePath(item.anchor.route) === routePath
}

export function uiCommentFromRecord(row: Record<string, unknown>): UiCommentRecord | null {
  const id = String(row.id ?? '').trim()
  if (!id) return null
  const anchor = parseUiElementCommentAnchor(row.anchor)
  if (!anchor) return null
  const parentId = String(row.parentId ?? '').trim()
  const threadId = String(row.threadId ?? '').trim() || parentId || id
  const createdBy = asPerson(row.createdBy)
  const rawAuthor = String(row.author ?? '').trim()
  const author = (createdBy?.name && createdBy.name.trim()) || rawAuthor || '用户'
  const body = String(row.body ?? row.title ?? '')
  const title = String(row.title ?? '').trim() || body.slice(0, 60)
  return {
    id,
    title,
    body,
    targetPath: extractUiRoutePath(String(row.targetPath ?? anchor.route ?? '/')),
    threadId,
    parentId,
    status: row.status === 'resolved' ? 'resolved' : 'open',
    anchor,
    author,
    ...(createdBy ? { createdBy } : {}),
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || 0,
  }
}

export function groupUiCommentThreads(items: UiCommentRecord[]): UiCommentThread[] {
  const roots = new Map<string, UiCommentRecord>()
  const repliesByThread = new Map<string, UiCommentRecord[]>()
  for (const item of items) {
    if (!item.parentId && item.threadId === item.id) {
      roots.set(item.id, item)
    } else {
      const list = repliesByThread.get(item.threadId) ?? []
      list.push(item)
      repliesByThread.set(item.threadId, list)
    }
  }
  const out: UiCommentThread[] = []
  for (const root of roots.values()) {
    const replies = (repliesByThread.get(root.id) ?? []).sort((a, b) => a.createdAt - b.createdAt)
    out.push({ root, replies })
  }
  out.sort((a, b) => a.root.createdAt - b.root.createdAt)
  return out
}

export async function loadUiCommentsForRoute(
  rawRoute: string,
  opts?: { fresh?: boolean; signal?: AbortSignal },
): Promise<UiCommentRecord[]> {
  const routePath = extractUiRoutePath(rawRoute)
  const seq = ++loadSeq
  setState((prev) => ({ ...prev, routePath, loading: true }))

  let data: { items?: DbRecord[] }
  try {
    data = (await callApi(FSDB_CONTRACTS.list, {
      query: {
        path: '/comments',
        limit: 500,
        includeSchema: '0',
        columns: UI_COMMENT_COLUMNS.join(','),
      },
      signal: opts?.signal,
      dedupe: opts?.fresh ? { fresh: true, shareInflightWhenFresh: true } : {},
    })) as { items?: DbRecord[] }
  } catch (error) {
    if (seq === loadSeq) setState((prev) => ({ ...prev, loading: false }))
    if (error instanceof ApiHttpError) return []
    return []
  }

  const rows = Array.isArray(data?.items) ? data.items : []
  const parsed = rows
    .map(uiCommentFromRecord)
    .filter((item): item is UiCommentRecord => item !== null)

  if (seq === loadSeq) {
    setState((prev) => ({ ...prev, routePath, items: parsed, loading: false }))
  }
  return parsed
}

function unwrapCreatedRecord(data: unknown): Record<string, unknown> | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const payload = data as { items?: unknown[]; records?: unknown[] }
  const first = payload.items?.[0] ?? payload.records?.[0]
  if (!first || typeof first !== 'object' || Array.isArray(first)) return null
  const entry = first as Record<string, unknown>
  if (entry.value && typeof entry.value === 'object' && !Array.isArray(entry.value)) {
    return entry.value as Record<string, unknown>
  }
  return entry
}

export async function createUiComment(input: {
  title?: string
  body: string
  targetPath: string
  anchor: UiElementCommentAnchor
}): Promise<UiCommentRecord | null> {
  const body = input.body.trim()
  if (!body) return null
  const title = input.title?.trim() || undefined
  const targetPath = extractUiRoutePath(input.targetPath)
  const serializedAnchor = serializeUiElementCommentAnchor(input.anchor)

  const res = await callApiResult(FSDB_CONTRACTS.create, {
    body: {
      path: '/comments',
      records: [
        {
          ...(title ? { title } : {}),
          body,
          targetPath,
          status: 'open',
          anchor: serializedAnchor,
        },
      ],
    },
  })
  if (!res.ok) return null
  emitFsdbChange({ scope: 'records', path: '/comments' })
  const first = unwrapCreatedRecord(res.data)
  const created = first ? uiCommentFromRecord(first) : null
  if (created) {
    setState((prev) => ({
      ...prev,
      items: [...prev.items.filter((item) => item.id !== created.id), created],
      pinsVisible: true,
      statusFilter: prev.statusFilter === 'resolved' ? 'all' : prev.statusFilter,
      activePinId: created.id,
    }))
  }
  return created
}

export async function replyUiComment(parent: UiCommentRecord, rawBody: string): Promise<UiCommentRecord | null> {
  const body = rawBody.trim()
  if (!body) return null
  const replyAnchor: UiElementCommentAnchor = {
    kind: 'ui-element',
    route: parent.anchor.route,
    selector: parent.anchor.selector,
    ...(parent.anchor.testId ? { testId: parent.anchor.testId } : {}),
    tagName: parent.anchor.tagName,
    rect: parent.anchor.rect,
    computedStyles: {},
  }
  const res = await callApiResult(FSDB_CONTRACTS.create, {
    body: {
      path: '/comments',
      records: [
        {
          body,
          targetPath: parent.targetPath,
          threadId: parent.threadId || parent.id,
          parentId: parent.id,
          status: 'open',
          anchor: serializeUiElementCommentAnchor(replyAnchor),
        },
      ],
    },
  })
  if (!res.ok) return null
  emitFsdbChange({ scope: 'records', path: '/comments' })
  const first = unwrapCreatedRecord(res.data)
  const created = first ? uiCommentFromRecord(first) : null
  if (created) {
    setState((prev) => ({
      ...prev,
      items: [...prev.items.filter((item) => item.id !== created.id), created],
    }))
  }
  return created
}

export async function updateUiCommentStatus(id: string, status: 'open' | 'resolved'): Promise<boolean> {
  const res = await callApiResult(FSDB_CONTRACTS.update, {
    body: { path: `/comments/${id}`, content: { status } },
    allowEmptyResponse: true,
  })
  if (!res.ok) return false
  emitFsdbChange({ scope: 'records', path: '/comments' })
  setState((prev) => {
    const stillVisible = prev.statusFilter === 'all' || prev.statusFilter === status
    return {
      ...prev,
      items: prev.items.map((item) => (item.id === id ? { ...item, status } : item)),
      activePinId: !stillVisible && prev.activePinId === id ? null : prev.activePinId,
    }
  })
  return true
}

export async function deleteUiComment(id: string): Promise<boolean> {
  const res = await callApiResult(FSDB_CONTRACTS.delete, {
    body: { path: '/comments', ids: [id] },
    allowEmptyResponse: true,
  })
  if (!res.ok) return false
  emitFsdbChange({ scope: 'records', path: '/comments' })
  setState((prev) => ({
    ...prev,
    items: prev.items.filter((item) => item.id !== id && item.threadId !== id),
    activePinId: prev.activePinId === id ? null : prev.activePinId,
  }))
  return true
}

export function resetUiAnnotatorStoreForTests() {
  loadSeq += 1
  state = { ...INITIAL_STATE }
  emit()
}
