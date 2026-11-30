import { lazy, Suspense, useEffect, useMemo } from 'react'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema, type DbRecord } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import type { ShellInspectorCatalogProps } from '@biu/web-app-shell/data-bridge'
import { ensureFsdbStyle } from './fsdb-style.ts'
import { TableGlyph } from './nav-glyphs.tsx'
import { normalizeSavedView, type SavedView } from './saved-view.ts'
import type { StaticCollectionSource } from './static-collection.ts'

const CollectionBrowser = lazy(() => import('./browser.tsx').then((m) => ({ default: m.CollectionBrowser })))

const INSPECTOR_CATALOG_PATH = '/_inspector-catalog'

const FALLBACK_ICON_BY_PATH: Record<string, string> = {
  '/data': 'circle-stack',
  '/pages': 'document',
  '/tags': 'tag',
  '/plugins': 'puzzle-piece',
  '/skills': 'academic-cap',
  '/mcp': 'link',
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

const CATALOG_VIEW: SavedView = normalizeSavedView({
  id: 'all',
  name: '数据目录',
  mode: 'table',
  filters: {},
  columns: ['title', 'group', 'summary'],
  wrap: true,
  sortField: 'order',
  sortDir: 'asc',
  sorts: [{ id: 'catalog-order', field: 'order', dir: 'asc' }],
  columnWidths: {
    title: 112,
    group: 88,
    summary: 300,
  },
})

const CATALOG_EXTERNAL_VIEWS = {
  views: [CATALOG_VIEW],
  activeViewId: CATALOG_VIEW.id,
}

export function InspectorFileCatalog({ items, onPick }: ShellInspectorCatalogProps) {
  useEffect(() => {
    ensureFsdbStyle()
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

  return (
    <div className="fsdb-inspector-file-catalog" data-testid="inspector-file-catalog">
      <Suspense fallback={null}>
        <CollectionBrowser
          embed
          sheet
          openOnRowClick
          collectionPath={INSPECTOR_CATALOG_PATH}
          title="数据目录"
          blurb=""
          chrome={chrome}
          staticSource={staticSource}
          externalViews={CATALOG_EXTERNAL_VIEWS}
          onOpenTable={(path) => {
            const hit = items.find((item) => item.path === path)
            onPick(hit?.id ?? `database:${path}`)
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
