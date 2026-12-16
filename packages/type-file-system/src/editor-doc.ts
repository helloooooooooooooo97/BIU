/**
 * Canonical structured document model (Route A: AST / Block Tree as Source of Truth).
 *
 * Pure isomorphic barrel shared by host (SQLite/PG storage, indexer, revisions, GC, MCP)
 * and web (TipTap RecordEditor, SourceEditor, conflict merge). No DOM or Node imports.
 */

export type {
  BlockTreeLocation,
  EditorBlockFence,
  EditorBlockRow,
  EditorContentConflictState,
  EditorContentPayload,
  EditorDoc,
  EditorDocConflict,
  EditorDocMergeResult,
  EditorDocPatch,
  EditorMark,
  EditorNode,
  ExtractedEditorBlock,
  PageBlockFence,
  ParsedFenceOpen,
  StructuredTableCellInput,
} from './editor-doc/types.ts'

export { ADDRESSABLE_BLOCK_TYPES } from './editor-doc/types.ts'

export {
  blockContentHash,
  cloneEditorNode,
  createEditorBlockId,
  editorNodeBlockId,
  isAddressableBlockType,
  isEditorBlockId,
  isEditorContentPayload,
  isEditorDoc,
  makeEditorContentPayload,
  setEditorNodeBlockId,
  stableNodeJson,
  unwrapEditorContentBody,
} from './editor-doc/block-ids.ts'

export {
  collectBlockDataAssetNames,
  extractDocAssets,
  extractDocEditorBlocks,
  extractNodePlainText,
  fenceMarkerForBody,
  formatEditorBlockFence,
  matchFenceCloseLine,
  parseEditorBlockData,
  parseEditorBlockMeta,
  parseFenceAttrs,
  parseFenceOpenLine,
  scanEditorBlockFences,
  takeEditorBlockFence,
} from './editor-doc/fences.ts'

export {
  createPageBlockId,
  defaultPageBlockTitle,
  isPageBlockId,
  listPageBlockFences,
  pageBlockData,
  pageBlockRecordId,
  parsePageBlockRecordId,
  uniquifyPageBlockMarkdown,
} from './editor-doc/page-blocks.ts'

export {
  blockRowsToDoc,
  docToBlockRows,
  normalizeEditorDoc,
  sanitizeTextblockChildren,
} from './editor-doc/normalize.ts'

export { parseInlineMarkdownToNodes, parseMarkdownBlocks } from './editor-doc/markdown-parse.ts'

export {
  serializeDocCleanMarkdown,
  serializeDocFallbackMarkdown,
  serializeNodeCleanMarkdown,
  serializeNodeFallbackMarkdown,
} from './editor-doc/markdown-serialize.ts'

export {
  buildStructuredColumnsNode,
  buildStructuredTableNode,
  deleteBlockInDoc,
  findBlockLocation,
  formatBlockTreeOutline,
  insertBlockInDoc,
  moveBlockInDoc,
  patchBlockInDoc,
  patchEditorBlockInDoc,
  replaceBlockInDoc,
} from './editor-doc/tree-ops.ts'

export { mergeEditorDocs } from './editor-doc/merge.ts'

export {
  applyEditorDocPatch,
  computeEditorDocPatch,
  isEditorDocPatch,
} from './editor-doc/patch.ts'
