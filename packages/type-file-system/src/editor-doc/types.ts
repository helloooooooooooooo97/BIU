/**
 * Canonical structured document model (Route A: AST / Block Tree as Source of Truth).
 *
 * Pure isomorphic types and schema constants shared across all editor-doc submodules.
 */

export type EditorMark = {
  type: string
  attrs?: Record<string, unknown>
}

export type EditorNode = {
  type: string
  attrs?: Record<string, unknown>
  content?: EditorNode[]
  text?: string
  marks?: EditorMark[]
}

export type EditorDoc = {
  type: 'doc'
  content: EditorNode[]
}

export type EditorBlockRow = {
  blockId: string
  parentId: string
  rank: number
  type: string
  kind: string
  plugin: string
  attrs: Record<string, unknown>
  content: EditorNode[]
  textPlain: string
  markdown: string
}

export type ExtractedEditorBlock = {
  blockId: string
  kind: string
  plugin: string
  data: Record<string, unknown>
  assets: string[]
}

export type EditorBlockFence = {
  id: string
  kind: string
  plugin: string
  extras: Record<string, unknown>
  body: string
  start: number
  end: number
  raw: string
  colons: number
}

export type EditorContentPayload = {
  __biuEditorDoc: 1
  body: string
  doc: EditorDoc
  baseDoc?: EditorDoc | null
  force?: boolean
}

export type EditorDocConflict = {
  blockId: string
  reason: 'both-modified' | 'modified-deleted'
  base?: EditorNode | null
  local?: EditorNode | null
  remote?: EditorNode | null
}

export type EditorDocMergeResult =
  | { ok: true; doc: EditorDoc; merged: boolean; changedBlockIds: string[] }
  | { ok: false; conflicts: EditorDocConflict[]; mergedPreview: EditorDoc }

export type EditorContentConflictState = {
  path: string
  expectedVersion: number
  actualVersion: number
  localBody: string
  localDoc: EditorDoc | null
  remoteBody: string
  remoteDoc: EditorDoc | null
  conflicts: EditorDocConflict[]
  mergedPreview: EditorDoc | null
}

export type ParsedFenceOpen = {
  colons: number
  name: string
  header: string
  trailingStampId: string
}

export type BlockTreeLocation = {
  node: EditorNode
  parentId: string
  index: number
  depth: number
  path: string[]
}

export type StructuredTableCellInput =
  | string
  | {
      text?: string
      markdown?: string
      header?: boolean
      background?: string | null
      align?: 'left' | 'center' | 'right' | null
      colspan?: number
      rowspan?: number
    }

export type EditorDocPatch = {
  kind: 'editor-doc-patch-v1'
  /** Modified existing top-level blocks, keyed by blockId */
  update?: Record<string, EditorNode>
  /** Newly inserted top-level blocks in document order, anchored after preceding blockId (or '' for start) */
  insert?: Array<{ after: string; node: EditorNode }>
  /** Deleted top-level blockIds */
  remove?: string[]
  /** Full ordered blockIds ONLY when surviving blocks were reordered relative to each other */
  order?: string[]
  /** Base content hashes for updated/removed blocks so server can 3-way merge without receiving baseDoc */
  baseHashes?: Record<string, string>
  /** Base container snapshots ONLY for updated recursive container blocks so server can 3-way merge nested children */
  baseNodes?: Record<string, EditorNode>
}

export type PageBlockFence = {
  id: string
  kind: string
  plugin: string
  extras: Record<string, unknown>
  body: string
  start: number
  end: number
  raw: string
}

export const BLOCK_ID_RE = /^[a-z0-9]{6,32}$/i
export const HTML_KINDS = new Set(['html', 'htmlframe'])
export const SANDBOX_KIND = 'sandbox'
export const VIDEO_KINDS = new Set(['video'])

export const TEXTBLOCK_NODE_TYPES = new Set(['paragraph', 'heading'])

export const BLOCK_NODE_TYPES = new Set([
  'image',
  'blockMath',
  'codeBlock',
  'editorBlock',
  'horizontalRule',
  'blockquote',
  'bulletList',
  'orderedList',
  'taskList',
  'table',
  'heading',
  'slide',
  'columns',
  'paragraph',
])

export const ADDRESSABLE_BLOCK_TYPES = new Set([
  ...BLOCK_NODE_TYPES,
  'column',
  'tableRow',
  'tableCell',
  'tableHeader',
  'listItem',
  'taskItem',
])

export const BLOCK_CONTAINER_NODE_TYPES = new Set([
  'doc',
  'blockquote',
  'listItem',
  'taskItem',
  'tableCell',
  'tableHeader',
  'slideCell',
  'columns',
  'column',
])

export const INLINE_NODE_TYPES = new Set(['text', 'hardBreak', 'inlineMath', 'mention'])

export const NON_EMPTY_BLOCK_CONTAINERS = new Set([
  'blockquote',
  'listItem',
  'taskItem',
  'tableCell',
  'tableHeader',
  'column',
  'slideCell',
])

export const RECURSIVE_MERGE_CONTAINERS = new Set([
  'columns',
  'column',
  'table',
  'tableRow',
  'tableCell',
  'tableHeader',
  'slide',
  'blockquote',
  'bulletList',
  'orderedList',
  'taskList',
  'listItem',
  'taskItem',
])

export const ASSET_PTR_KEYS = new Set(['file', 'dataFile', 'src', 'href', 'bgm', 'poster', 'cover', 'url', 'audio', 'video', 'image'])

export const IMMEDIATE_OUTER_RE = /^(?::{3,}(?:(?:editorBlock|pageBlock|cell|slide|table|row|th|td|code)\b|\s*(?:<!--.*?-->\s*)?$)|`{3,}|~{3,})/

export const STAMP_TRAILING_RE = / <!-- biu:([a-z0-9]{6,32}) -->\s*$/i
