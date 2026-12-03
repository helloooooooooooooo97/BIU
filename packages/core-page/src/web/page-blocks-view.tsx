import { apiFetch } from '@biu/biu-ui/api-client'
import { emitAppEvent } from '@biu/biu-ui/app-events'
import { useEffect, useState } from 'react'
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
  window.dispatchEvent(
    new CustomEvent(PAGE_REVEAL_EVENT, {
      detail: { collection: '/pages', recordId: id, unique: true },
    }),
  )
}

export function openBlockInInspector(blockId: string) {
  const id = blockId.trim()
  if (!id) return
  window.dispatchEvent(
    new CustomEvent(PAGE_REVEAL_EVENT, {
      detail: { collection: '/editor-blocks', recordId: id, unique: true },
    }),
  )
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

async function readPageName(pageId: string) {
  const res = await apiFetch(`/api/db/read?path=${encodeURIComponent(`/pages/${pageId}`)}`)
  const body = (await res.json()) as { value?: DbRecord }
  return pageNameFromRecord(body.value, pageId)
}

function usePageNames(ids: string[]) {
  const key = [...new Set(ids.filter(Boolean))].sort().join('\0')
  const [names, setNames] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!key) {
      setNames({})
      return
    }
    let cancelled = false
    const unique = key.split('\0')
    void Promise.all(
      unique.map(async (id) => {
        try {
          return [id, await readPageName(id)] as const
        } catch {
          return [id, ''] as const
        }
      }),
    ).then((pairs) => {
      if (cancelled) return
      const next: Record<string, string> = {}
      for (const [id, name] of pairs) next[id] = name
      setNames(next)
    })
    return () => {
      cancelled = true
    }
  }, [key])
  return names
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

function BlockCard({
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
}

export function PageBlocksView({ rows, onOpen }: FsViewProps) {
  useBlockEditorVersion()
  const pageIds = rows.map((row) => String(row.pageId ?? '').trim())
  const pageNames = usePageNames(pageIds)
  if (!rows.length) return <p className="fsdb-empty">暂无组件</p>
  return (
    <div className="page-editor page-blocks-view" data-testid="page-blocks-view">
      {rows.map((row) => (
        <BlockCard
          key={row.id}
          row={row}
          pageName={pageNames[String(row.pageId ?? '').trim()] ?? ''}
          onOpen={onOpen}
        />
      ))}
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
