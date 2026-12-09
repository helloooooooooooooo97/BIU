import { CodeBracketIcon, DocumentTextIcon, ListBulletIcon, TableCellsIcon } from '@heroicons/react/16/solid'
import type { FsContentProps, FsDetailTools, FsRecordContentView } from '@biu/type-file-system/ui'
import type { ComponentType } from 'react'
import { kindLabel } from './block-kind-label.ts'
import { EditorDetailSearch } from './editor-detail-search.tsx'
import { tEditor } from './locales/index.ts'

function contentView(id: string, key: string, Icon: FsRecordContentView['Icon']): FsRecordContentView {
  return {
    id,
    get label() {
      return tEditor(key)
    },
    Icon,
    plugin: 'core-editor',
  }
}

export const EDITOR_CONTENT_VIEWS: FsRecordContentView[] = [
  contentView('doc', 'view.doc', DocumentTextIcon),
  contentView('outline', 'view.outline', ListBulletIcon),
  contentView('table', 'view.table', TableCellsIcon),
  contentView('source', 'view.source', CodeBracketIcon),
]

export function editorContentViewsWithBody(Body: ComponentType<FsContentProps>): FsRecordContentView[] {
  return EDITOR_CONTENT_VIEWS.map((view) => ({
    id: view.id,
    get label() {
      return view.label
    },
    Icon: view.Icon,
    plugin: view.plugin,
    Body,
  }))
}

const FILTER_KINDS = [
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'blockquote',
  'codeBlock',
  'table',
  'editorBlock',
  'slide',
  'columns',
  'blockMath',
  'image',
]

function sortItem(id: string, key: string) {
  return {
    id,
    get label() {
      return tEditor(key)
    },
  }
}

export const EDITOR_DETAIL_TOOLS: FsDetailTools = {
  Search: EditorDetailSearch,
  sorts: [
    sortItem('doc', 'sort.doc'),
    sortItem('title-asc', 'sort.titleAsc'),
    sortItem('title-desc', 'sort.titleDesc'),
    sortItem('kind', 'sort.kind'),
  ],
  filters: FILTER_KINDS.map((id) => ({
    id,
    get label() {
      return kindLabel(id)
    },
  })),
  get filterAllLabel() {
    return tEditor('detailTools.filterAll')
  },
}
