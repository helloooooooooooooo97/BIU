import { lazy, Suspense, useCallback, useEffect, useMemo } from 'react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema, type DbRecord } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import type { ShellInspectorCatalogProps } from '@biu/web-app-shell/data-bridge'
import { INSPECTOR_CATALOG_COLLECTION_PATH } from '../catalog-views.ts'
import { ensureFsdbStyle } from './fsdb-style.ts'
import { INSPECTOR_CAPTION_EVENT } from './fsdb-events.ts'
import { TableGlyph } from './nav-glyphs.tsx'
import type { StaticCollectionSource } from './static-collection.ts'

const CollectionBrowser = lazy(() => import('./browser.tsx').then((m) => ({ default: m.CollectionBrowser })))

const FALLBACK_ICON_BY_PATH: Record<string, string> = {
  '/data': 'circle-stack',
  '/channels': 'chat-bubble-left-right',
  '/agents': 'sparkles',
  '/pages': 'document',
  '/editor-blocks': 'squares-2x2',
  '/tags': 'tag',
  '/plugins': 'puzzle-piece',
  '/skills': 'academic-cap',
  '/mcp': 'link',
  '/workspace-members': 'users',
  '/views': 'eye',
  '/notices': 'bell',
  '/comments': 'chat-bubble-bottom-center-text',
  '/trash': 'trash',
}

const CATALOG_SCHEMA: CollectionSchema = {
  labelField: 'title',
  columns: ['title', 'group', 'summary'],
  records: { create: false, update: false, delete: false, share: false, batchPermissions: false },
  fields: {
    ...REQUIRED_RECORD_FIELDS,
    title: { type: 'string', label: '数据项', sortable: true },
    group: {
      type: 'select',
      label: '分类',
      enum: ['总览', '核心数据', '公共数据', '系统数据', '扩展数据'],
      sortable: true,
    },
    path: { type: 'string', label: '路径', sortable: true },
    summary: { type: 'string', label: '作用与说明' },
    order: { type: 'number', label: '顺序', sortable: true },
  },
}

export function InspectorFileCatalog({ items, onPick }: ShellInspectorCatalogProps) {
  useEffect(() => {
    ensureFsdbStyle()
    return () => {
      emitAppEvent(INSPECTOR_CAPTION_EVENT, { id: 'directory', label: '' })
    }
  }, [])

  const staticSource = useMemo<StaticCollectionSource>(() => {
    const rows: Array<DbRecord & { path?: string }> = items.map((item, index) => ({
      id: item.id,
      title: item.label,
      group: item.group,
      path: item.path,
      summary: item.description,
      tableIcon: item.icon || FALLBACK_ICON_BY_PATH[item.path] || 'table',
      order: index + 1,
    }))
    return {
      stat: { schema: CATALOG_SCHEMA },
      items: rows,
    }
  }, [items])

  const chrome = useMemo<CollectionChrome>(
    () => ({
      Icon: ({ record }) => <TableGlyph icon={String(record?.tableIcon ?? '')} className="size-4 shrink-0" />,
      openRow: (row) => {
        const path = String(row.path ?? '').trim()
        return path ? { kind: 'table', path } : false
      },
    }),
    [],
  )

  const handleViewCaptionChange = useCallback((caption: { label: string; emoji?: string }) => {
    emitAppEvent(INSPECTOR_CAPTION_EVENT, {
      id: 'directory',
      label: caption.label || '数据目录',
      emoji: caption.emoji || undefined,
    })
  }, [])

  return (
    <div className="fsdb-inspector-file-catalog" data-testid="inspector-file-catalog">
      <Suspense fallback={null}>
        <CollectionBrowser
          embed
          collectionPath={INSPECTOR_CATALOG_COLLECTION_PATH}
          title="数据目录"
          blurb=""
          chrome={chrome}
          staticSource={staticSource}
          onViewCaptionChange={handleViewCaptionChange}
          onOpenTable={(path, _viewId, opts) => {
            const hit = items.find((item) => item.path === path)
            onPick(hit?.id ?? `database:${path}`, opts)
          }}
          onOpenRow={(row) => {
            const id = String(row.id ?? '').trim()
            if (!id) return false
            onPick(id)
            return true
          }}
        />
      </Suspense>
    </div>
  )
}
