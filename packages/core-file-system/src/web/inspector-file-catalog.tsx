import { lazy, Suspense, useCallback, useEffect, useMemo } from 'react'
import type { TranslateFn } from '@biu/public-i18n'
import { useLocale, useT } from '@biu/public-i18n/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema, type DbRecord } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import type { ShellInspectorCatalogProps } from '@biu/web-app-shell/data-bridge'
import { INSPECTOR_CATALOG_COLLECTION_PATH } from '../catalog-views.ts'
import { localizeSeededViewName } from '../shared/locales/index.ts'
import { ensureFsdbStyle } from './fsdb-style.ts'
import { INSPECTOR_CAPTION_EVENT } from './fsdb-events.ts'
import { FS_NAMESPACE } from './locales/index.ts'
import { TableGlyph } from './nav-glyphs.tsx'
import type { StaticCollectionSource } from './static-collection.ts'

const CollectionBrowser = lazy(() => import('./browser.tsx').then((m) => ({ default: m.CollectionBrowser })))

const CANONICAL_GROUP_BY_PATH: Record<string, string> = {
  '/data': '总览',
  '/channels': '核心数据',
  '/agents': '核心数据',
  '/pages': '核心数据',
  '/tags': '公共数据',
  '/plugins': '公共数据',
  '/skills': '公共数据',
  '/mcp': '公共数据',
  '/editor-blocks': '系统数据',
  '/workspace-members': '系统数据',
  '/views': '系统数据',
  '/notices': '系统数据',
  '/comments': '系统数据',
  '/trash': '系统数据',
}

const CANONICAL_GROUP_ALIASES: Record<string, string> = {
  总览: '总览',
  overview: '总览',
  核心数据: '核心数据',
  'core data': '核心数据',
  core: '核心数据',
  公共数据: '公共数据',
  'public data': '公共数据',
  public: '公共数据',
  shared: '公共数据',
  'shared data': '公共数据',
  系统数据: '系统数据',
  'system data': '系统数据',
  system: '系统数据',
  扩展数据: '扩展数据',
  'custom data': '扩展数据',
  'extension data': '扩展数据',
  extensions: '扩展数据',
  custom: '扩展数据',
}

function normalizeCatalogGroup(rawGroup: string | undefined, path: string): string {
  const trimmed = String(rawGroup ?? '').trim()
  if (trimmed) {
    const hit = CANONICAL_GROUP_ALIASES[trimmed] ?? CANONICAL_GROUP_ALIASES[trimmed.toLowerCase()]
    if (hit) return hit
  }
  return CANONICAL_GROUP_BY_PATH[path] ?? '扩展数据'
}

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

function buildCatalogSchema(t: TranslateFn): CollectionSchema {
  return {
    labelField: 'title',
    columns: ['title', 'group', 'summary'],
    records: { create: false, update: false, delete: false, share: false, batchPermissions: false },
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: { type: 'string', label: t('inspector.catalog.field.title'), sortable: true },
      group: {
        type: 'select',
        label: t('inspector.catalog.field.group'),
        enum: ['总览', '核心数据', '公共数据', '系统数据', '扩展数据'],
        enumLabels: {
          总览: t('inspector.catalog.group.overview'),
          核心数据: t('inspector.catalog.group.core'),
          公共数据: t('inspector.catalog.group.public'),
          系统数据: t('inspector.catalog.group.system'),
          扩展数据: t('inspector.catalog.group.extension'),
        },
        sortable: true,
      },
      path: { type: 'string', label: t('inspector.catalog.field.path'), sortable: true },
      summary: { type: 'string', label: t('inspector.catalog.field.summary') },
      order: { type: 'number', label: t('inspector.catalog.field.order'), sortable: true },
    },
  }
}

export function InspectorFileCatalog({ items, onPick }: ShellInspectorCatalogProps) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)
  useEffect(() => {
    ensureFsdbStyle()
    return () => {
      emitAppEvent(INSPECTOR_CAPTION_EVENT, { id: 'directory', label: '' })
    }
  }, [])

  const catalogSchema = useMemo(() => buildCatalogSchema(t), [t])

  const staticSource = useMemo<StaticCollectionSource>(() => {
    const rows: Array<DbRecord & { path?: string }> = items.map((item, index) => ({
      id: item.id,
      title: item.label,
      group: normalizeCatalogGroup(item.group, item.path),
      path: item.path,
      summary: item.description,
      tableIcon: item.icon || FALLBACK_ICON_BY_PATH[item.path] || 'table',
      order: index + 1,
    }))
    return {
      stat: { schema: catalogSchema },
      items: rows,
    }
  }, [catalogSchema, items])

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

  const handleViewCaptionChange = useCallback(
    (caption: { label: string; emoji?: string }) => {
      emitAppEvent(INSPECTOR_CAPTION_EVENT, {
        id: 'directory',
        label:
          localizeSeededViewName(caption.label, INSPECTOR_CATALOG_COLLECTION_PATH, 'all', locale) ||
          t('inspector.catalog.title'),
        emoji: caption.emoji || undefined,
      })
    },
    [locale, t],
  )

  const handleOpenTable = useCallback(
    (path: string, _viewId?: string, opts?: { newTab?: boolean; split?: 'right' }) => {
      const hit = items.find((item) => item.path === path)
      onPick(hit?.id ?? `database:${path}`, opts)
    },
    [items, onPick],
  )

  const handleOpenRow = useCallback(
    (row: DbRecord) => {
      const id = String(row.id ?? '').trim()
      if (!id) return false
      onPick(id)
      return true
    },
    [onPick],
  )

  const suspenseFallback = useMemo(
    () => (
      <div className="inspector-empty-table-wrap" data-testid="inspector-file-catalog-fallback">
        <table className="inspector-empty-table" aria-label={t('inspector.catalog.title')}>
          <thead>
            <tr>
              <th scope="col">{t('inspector.catalog.field.title')}</th>
              <th scope="col">{t('inspector.catalog.field.group')}</th>
              <th scope="col">{t('inspector.catalog.field.summary')}</th>
            </tr>
          </thead>
          <tbody>
            {staticSource.items.map((row) => (
              <tr
                key={String(row.id)}
                className="inspector-empty-row"
                onClick={(event) => {
                  const newTab = event.metaKey || event.ctrlKey
                  onPick(String(row.id), newTab ? { newTab: true } : undefined)
                }}
              >
                <td className="inspector-empty-name">
                  <span className="inspector-empty-name-in">
                    <TableGlyph icon={String(row.tableIcon ?? '')} className="size-4 shrink-0" />
                    <span>{String(row.title ?? '')}</span>
                  </span>
                </td>
                <td className="inspector-empty-group">
                  {catalogSchema.fields.group?.enumLabels?.[String(row.group ?? '')] ?? String(row.group ?? '')}
                </td>
                <td className="inspector-empty-desc">{String(row.summary ?? '')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    ),
    [catalogSchema, onPick, staticSource.items, t],
  )

  return (
    <div className="fsdb-inspector-file-catalog" data-testid="inspector-file-catalog">
      <Suspense fallback={suspenseFallback}>
        <CollectionBrowser
          embed
          collectionPath={INSPECTOR_CATALOG_COLLECTION_PATH}
          title={t('inspector.catalog.title')}
          blurb=""
          chrome={chrome}
          staticSource={staticSource}
          onViewCaptionChange={handleViewCaptionChange}
          onOpenTable={handleOpenTable}
          onOpenRow={handleOpenRow}
        />
      </Suspense>
    </div>
  )
}
