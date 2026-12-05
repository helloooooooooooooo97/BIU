import { apiFetch } from '@biu/biu-ui/api-client'
import { emitAppEvent } from '@biu/biu-ui/app-events'
import { BoundedMap, registerWorkspaceCache } from '@biu/biu-ui/cache'
import {
  Virtualizer,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  type VirtualItem,
} from '@tanstack/react-virtual'
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import {
  ArrowsPointingOutIcon,
  ChatBubbleLeftEllipsisIcon,
  CheckIcon,
  LinkIcon,
  RectangleGroupIcon,
  ViewColumnsIcon,
} from '@heroicons/react/16/solid'
import type { DbRecord } from '@biu/type-file-system'
import type { CollectionViewType, FsContentProps, FsViewProps } from '@biu/type-file-system/ui'
import { PageBlockStage } from '@biu/core-editor/page-blocks-stage'
import { getBlockEditor, useBlockEditorVersion } from '@biu/core-editor/service'
import { getPick, rememberPickClipboard, type PickRef } from '@biu/core-pick/web'

export const PAGE_BLOCKS_VIEW_ID = 'blocks'
const PAGE_REVEAL_EVENT = 'biu:inspector-reveal'

export function buildBlockPickRef(row: DbRecord, title?: string): PickRef {
  const id = String(row.id ?? '').trim()
  const label = String(title ?? row.title ?? row.blockKind ?? row.kind ?? id).trim() || id
  const plugin = String(row.plugin ?? '').trim()
  return {
    kind: 'block',
    id,
    label,
    title: label,
    path: `/editor-blocks/${id}`,
    route: `/database/editor-blocks/record/${encodeURIComponent(id)}`,
    ...(plugin ? { plugin } : {}),
  }
}

async function writeBlockTitle(id: string, title: string) {
  const res = await apiFetch('/api/db/update', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: `/editor-blocks/${id}`, content: { title } }),
  })
  const body = (await res.json()) as { error?: string }
  if (!res.ok) throw new Error(body.error || res.statusText)
  emitAppEvent('fsdb:change')
}

export function openSourcePage(pageId: string) {
  const id = pageId.trim()
  if (!id) return
  emitAppEvent(PAGE_REVEAL_EVENT, { collection: '/pages', recordId: id, unique: true })
}

export function openBlockInInspector(blockId: string) {
  const id = blockId.trim()
  if (!id) return
  emitAppEvent(PAGE_REVEAL_EVENT, { collection: '/editor-blocks', recordId: id, unique: true })
}

export function pageNameFromRecord(row: DbRecord | undefined, pageId: string) {
  if (!row) return ''
  for (const key of ['title', 'name', 'label'] as const) {
    const value = row[key]
    if (value != null && String(value).trim() && String(value).trim() !== pageId) return String(value).trim()
  }
  return ''
}

export function pageLabelOf(row: DbRecord, resolved?: string) {
  const pageId = String(row.pageId ?? '').trim()
  const indexed = String(row.pageTitle ?? '').trim()
  if (indexed && indexed !== pageId) return indexed
  if (resolved && resolved !== pageId) return resolved
  return ''
}

const PAGE_NAME_CACHE_LIMIT = 500
const PAGE_NAME_BATCH_SIZE = 100
const pageNameCache = new BoundedMap<string, string>(PAGE_NAME_CACHE_LIMIT)

function getCachedPageName(pageId: string): string | undefined {
  return pageNameCache.get(pageId)
}

function setCachedPageName(pageId: string, name: string) {
  pageNameCache.set(pageId, name)
}

export function clearPageNameCache() {
  pageNameCache.clear()
}

registerWorkspaceCache('core-page-block-page-names', clearPageNameCache)

async function readPageName(pageId: string) {
  const res = await apiFetch(`/api/db/read?path=${encodeURIComponent(`/pages/${pageId}`)}`)
  const body = (await res.json()) as { value?: DbRecord }
  return pageNameFromRecord(body.value, pageId)
}

async function batchReadPageNames(ids: string[]): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {}
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += PAGE_NAME_BATCH_SIZE) {
    chunks.push(ids.slice(i, i + PAGE_NAME_BATCH_SIZE))
  }
  await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const params = new URLSearchParams({
          path: '/pages',
          limit: String(chunk.length),
          offset: '0',
          sort: 'id',
          dir: 'asc',
          filter: JSON.stringify({ $ids: chunk }),
          columns: 'id,title,name,label',
          includeSchema: '0',
        })
        const res = await apiFetch(`/api/db/list?${params}`)
        const body = (await res.json()) as { items?: DbRecord[] }
        if (res.ok && Array.isArray(body?.items)) {
          for (const id of chunk) resolved[id] = ''
          for (const item of body.items) {
            const id = String(item?.id ?? '').trim()
            if (!id) continue
            resolved[id] = pageNameFromRecord(item, id)
          }
          return
        }
      } catch {
        /* fallback to individual reads below */
      }
      await Promise.all(
        chunk.map(async (id) => {
          try {
            resolved[id] = await readPageName(id)
          } catch {
            resolved[id] = ''
          }
        }),
      )
    }),
  )
  return resolved
}

function usePageNames(rows: DbRecord[]) {
  const missingIds: string[] = []
  const seenMissing = new Set<string>()
  const known: Record<string, string> = {}

  for (const row of rows) {
    const pageId = String(row.pageId ?? '').trim()
    if (!pageId) continue
    const indexed = pageLabelOf(row)
    if (indexed) {
      setCachedPageName(pageId, indexed)
      known[pageId] = indexed
      continue
    }
    const cached = getCachedPageName(pageId)
    if (cached !== undefined) {
      known[pageId] = cached
      continue
    }
    if (!seenMissing.has(pageId)) {
      seenMissing.add(pageId)
      missingIds.push(pageId)
    }
  }

  const missingKey = missingIds.sort().join('\0')
  const [fetched, setFetched] = useState<Record<string, string>>({})

  useEffect(() => {
    if (!missingKey) return
    let cancelled = false
    const unique = missingKey.split('\0')
    void batchReadPageNames(unique).then((pairs) => {
      if (cancelled) return
      for (const [id, name] of Object.entries(pairs)) {
        setCachedPageName(id, name)
      }
      setFetched((prev) => ({ ...prev, ...pairs }))
    })
    return () => {
      cancelled = true
    }
  }, [missingKey])

  return { ...fetched, ...known }
}

export function PageBlockContent({ record, value, writable, onChange }: FsContentProps) {
  return (
    <div className="page-editor page-blocks-view page-blocks-detail" data-testid="page-blocks-detail">
      <PageBlockStage
        row={record}
        raw={value ?? record.data}
        writable={writable}
        onChange={(next) => onChange?.(next)}
      />
    </div>
  )
}

const BlockCard = memo(function BlockCard({
  row,
  pageName,
  onOpen,
}: {
  row: DbRecord
  pageName: string
  onOpen: (row: DbRecord) => void
}) {
  useBlockEditorVersion()
  const kind = String(row.blockKind ?? row.kind ?? '').trim()
  const spec = getBlockEditor()?.block(kind)
  const title = String(row.title ?? spec?.label ?? kind)
  const [draft, setDraft] = useState(title)
  const [copiedRef, setCopiedRef] = useState(false)
  useEffect(() => {
    setDraft(title)
  }, [title])
  const pageId = String(row.pageId ?? '').trim()
  const pageLabel = pageLabelOf(row, pageName)
  const kindLabel = spec?.label || kind

  const quoteToChat = () => {
    getPick()?.attach([buildBlockPickRef(row, draft || title)])
  }

  const copyRef = () => {
    const ref = buildBlockPickRef(row, draft || title)
    const url =
      typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        ? `${window.location.origin}${ref.route}`
        : ref.route
    rememberPickClipboard(url, [ref])
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(url).catch(() => undefined)
    }
    setCopiedRef(true)
    window.setTimeout(() => setCopiedRef(false), 1600)
  }

  const commitTitle = () => {
    const next = draft.trim()
    if (next === title) return
    setDraft(next || title)
    if (next && next !== title) {
      void writeBlockTitle(String(row.id), next).catch(() => setDraft(title))
    }
  }

  return (
    <article className="page-blocks-view-card" data-testid="page-blocks-view-card">
      <div className="page-blocks-view-head">
        <input
          className="page-blocks-view-title"
          data-testid="page-blocks-view-title"
          value={draft}
          aria-label="组件标题"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commitTitle}
          onKeyDown={(event) => {
            if (event.key === 'Enter') (event.target as HTMLInputElement).blur()
          }}
        />
        <div className="page-blocks-view-meta">
          {kindLabel && kindLabel !== title ? (
            <span className="page-blocks-view-kind">{kindLabel}</span>
          ) : null}
          {pageId ? (
            <button
              type="button"
              className="page-blocks-view-page"
              data-testid="page-blocks-view-page"
              title={pageLabel ? `打开来源页面 ${pageLabel}` : '打开来源页面'}
              onClick={() => openSourcePage(pageId)}
            >
              {pageLabel || '…'}
            </button>
          ) : null}
          <button
            type="button"
            className="page-blocks-view-open"
            data-testid="page-blocks-view-quote"
            aria-label="引用到对话"
            title="引用到对话"
            onClick={quoteToChat}
          >
            <ChatBubbleLeftEllipsisIcon />
          </button>
          <button
            type="button"
            className="page-blocks-view-open"
            data-testid="page-blocks-view-copy-ref"
            aria-label="复制组件引用"
            title={copiedRef ? '已复制引用' : '复制组件引用'}
            onClick={copyRef}
          >
            {copiedRef ? <CheckIcon /> : <LinkIcon />}
          </button>
          <button
            type="button"
            className="page-blocks-view-open"
            data-testid="page-blocks-view-inspector"
            aria-label="在右侧打开"
            title="在右侧打开"
            onClick={() => openBlockInInspector(String(row.id))}
          >
            <ViewColumnsIcon />
          </button>
          <button
            type="button"
            className="page-blocks-view-zoom"
            data-testid="page-blocks-view-zoom"
            aria-label="查看详情"
            title="查看详情"
            onClick={() => onOpen(row)}
          >
            <ArrowsPointingOutIcon />
          </button>
        </div>
      </div>
      <PageBlockStage row={row} />
    </article>
  )
})

export const PAGE_BLOCKS_VIRTUAL_THRESHOLD = 12

type BlockVirtualSnapshot = {
  items: VirtualItem[]
  totalSize: number
}

function sameBlockVirtualSnapshot(a: BlockVirtualSnapshot, b: BlockVirtualSnapshot): boolean {
  if (a.totalSize !== b.totalSize || a.items.length !== b.items.length) return false
  for (let i = 0; i < a.items.length; i += 1) {
    const x = a.items[i]!
    const y = b.items[i]!
    if (x.key !== y.key || x.index !== y.index || x.start !== y.start || x.size !== y.size) return false
  }
  return true
}

function runWithFlag(flagRef: { current: boolean }, fn: () => void) {
  flagRef.current = true
  try {
    fn()
  } finally {
    flagRef.current = false
  }
}

export function PageBlocksView({
  rows,
  onOpen,
  forceVirtualize = false,
}: FsViewProps & { forceVirtualize?: boolean }) {
  useBlockEditorVersion()
  const pageNames = usePageNames(rows)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [hasMeasuredViewport, setHasMeasuredViewport] = useState(forceVirtualize)

  useLayoutEffect(() => {
    if (forceVirtualize) {
      setHasMeasuredViewport(true)
      return
    }
    const el = scrollRef.current
    const check = () => setHasMeasuredViewport(Boolean(el && el.clientHeight > 0))
    check()
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [forceVirtualize, rows.length])

  const virtualize = (forceVirtualize || hasMeasuredViewport) && rows.length >= PAGE_BLOCKS_VIRTUAL_THRESHOLD

  const virtualizerRef = useRef<Virtualizer<HTMLDivElement, Element> | null>(null)
  const inEffectOrMeasureRef = useRef(false)
  const [virtualSnapshot, setVirtualSnapshot] = useState<BlockVirtualSnapshot>({ items: [], totalSize: 0 })

  const syncSnapshot = useCallback((instance: Virtualizer<HTMLDivElement, Element>, sync: boolean) => {
    const next: BlockVirtualSnapshot = {
      items: instance.getVirtualItems(),
      totalSize: instance.getTotalSize(),
    }
    const apply = () => setVirtualSnapshot((prev) => (sameBlockVirtualSnapshot(prev, next) ? prev : next))
    if (sync && !inEffectOrMeasureRef.current) {
      flushSync(apply)
    } else {
      apply()
    }
  }, [])

  useLayoutEffect(() => {
    const instance = new Virtualizer<HTMLDivElement, Element>({
      count: 0,
      getScrollElement: () => null,
      estimateSize: () => 280,
      overscan: 3,
      enabled: false,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      onChange: (inst, sync) => syncSnapshot(inst, sync),
    })
    virtualizerRef.current = instance
    const unmount = instance._didMount()
    return () => {
      unmount()
      virtualizerRef.current = null
    }
  }, [syncSnapshot])

  useLayoutEffect(() => {
    const instance = virtualizerRef.current
    if (!instance) return
    runWithFlag(inEffectOrMeasureRef, () => {
      instance.setOptions({
        ...instance.options,
        count: virtualize ? rows.length : 0,
        getScrollElement: () => scrollRef.current,
        getItemKey: (index) => String(rows[index]?.id ?? index),
        estimateSize: () => 280,
        overscan: 3,
        enabled: virtualize,
        measureElement: (el) => {
          const h = Math.round(el.getBoundingClientRect().height) || (el as HTMLElement).offsetHeight
          return h > 0 ? h : 280
        },
        observeElementRect,
        observeElementOffset,
        scrollToFn: elementScroll,
        onChange: (inst, sync) => syncSnapshot(inst, sync),
      })
      instance._willUpdate()
      syncSnapshot(instance, false)
    })
  }, [rows, virtualize, syncSnapshot])

  const measureElement = useCallback((el: Element | null) => {
    const instance = virtualizerRef.current
    if (!instance) return
    runWithFlag(inEffectOrMeasureRef, () => {
      instance.measureElement(el)
    })
  }, [])

  if (!rows.length) return <p className="fsdb-empty">暂无组件</p>

  return (
    <div
      ref={scrollRef}
      className="page-editor page-blocks-view"
      data-testid="page-blocks-view"
      data-blocks-virtual={virtualize ? '1' : '0'}
    >
      {virtualize ? (
        <div
          data-testid="page-blocks-virtual-list"
          style={{
            position: 'relative',
            width: '100%',
            height: `${virtualSnapshot.totalSize}px`,
          }}
        >
          {virtualSnapshot.items.map((virtualRow) => {
            const row = rows[virtualRow.index]
            if (!row) return null
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                ref={measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start}px)`,
                  paddingBottom: virtualRow.index < rows.length - 1 ? '20px' : undefined,
                }}
              >
                <BlockCard
                  row={row}
                  pageName={pageNames[String(row.pageId ?? '').trim()] ?? ''}
                  onOpen={onOpen}
                />
              </div>
            )
          })}
        </div>
      ) : (
        rows.map((row) => (
          <BlockCard
            key={row.id}
            row={row}
            pageName={pageNames[String(row.pageId ?? '').trim()] ?? ''}
            onOpen={onOpen}
          />
        ))
      )}
    </div>
  )
}

export const pageBlocksCollectionView: CollectionViewType = {
  id: PAGE_BLOCKS_VIEW_ID,
  label: '组件',
  plugin: 'page-ui',
  Icon: RectangleGroupIcon,
  View: PageBlocksView,
}
