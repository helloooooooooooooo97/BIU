import {
  ADDRESSABLE_BLOCK_TYPES,
  NON_EMPTY_BLOCK_CONTAINERS,
  type BlockTreeLocation,
  type EditorDoc,
  type EditorNode,
  type ExtractedEditorBlock,
  type StructuredTableCellInput,
} from './types.ts'
import {
  cloneEditorNode,
  createEditorBlockId,
  editorNodeBlockId,
  ensureNonEmptyContainer,
  normalizeColumnRatiosInternal,
  setEditorNodeBlockId,
} from './block-ids.ts'
import { collectBlockDataAssetNames, extractNodePlainText } from './fences.ts'
import { normalizeEditorDoc } from './normalize.ts'
import { parseMarkdownBlocks } from './markdown-parse.ts'

/**
 * Patch a single `editorBlock` node in-place inside an `EditorDoc` (including nested blocks in tables/slides).
 * Pure AST mutation — zero regex fragility!
 */
export function patchEditorBlockInDoc(
  doc: EditorDoc,
  blockId: string,
  patch: { plugin?: string; data?: Record<string, unknown>; replace?: boolean },
): { doc: EditorDoc; found: boolean; updatedBlock?: ExtractedEditorBlock } {
  const needle = String(blockId ?? '').trim()
  if (!needle) throw new Error('editorBlock id is required')
  let matches = 0
  let updatedBlock: ExtractedEditorBlock | undefined

  const walk = (node: EditorNode): EditorNode => {
    if (node.type === 'editorBlock' && editorNodeBlockId(node) === needle) {
      matches += 1
      const currentAttrs = node.attrs ?? {}
      const currentData =
        currentAttrs.data && typeof currentAttrs.data === 'object' && !Array.isArray(currentAttrs.data)
          ? (currentAttrs.data as Record<string, unknown>)
          : {}
      const nextData = patch.replace
        ? { ...(patch.data ?? {}) }
        : { ...currentData, ...(patch.data ?? {}) }
      const kind = String(currentAttrs.kind ?? 'card')
      const plugin = patch.plugin !== undefined ? String(patch.plugin) : String(currentAttrs.plugin ?? '')
      updatedBlock = {
        blockId: needle,
        kind,
        plugin,
        data: nextData,
        assets: [...collectBlockDataAssetNames(kind, plugin, nextData)].sort(),
      }
      return {
        ...node,
        attrs: {
          ...currentAttrs,
          id: needle,
          blockId: needle,
          plugin,
          data: nextData,
        },
      }
    }
    if (Array.isArray(node.content)) {
      let changed = false
      const nextContent = node.content.map((child) => {
        const res = walk(child)
        if (res !== child) changed = true
        return res
      })
      if (changed) return { ...node, content: nextContent }
    }
    return node
  }

  const nextContent = doc.content.map((child) => walk(child))
  if (matches === 0) return { doc, found: false }
  if (matches > 1) throw new Error(`editorBlock id is not unique: ${needle}`)
  return { doc: { type: 'doc', content: nextContent }, found: true, updatedBlock }
}

/**
 * Recursively locate any addressable block in an `EditorDoc` by its `blockId`.
 */
export function findBlockLocation(doc: EditorDoc, blockId: string): BlockTreeLocation | null {
  const needle = String(blockId ?? '').trim()
  if (!needle) return null
  const search = (nodes: readonly EditorNode[], parentId: string, depth: number, path: string[]): BlockTreeLocation | null => {
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index]!
      const id = editorNodeBlockId(node)
      if (id === needle) {
        return { node, parentId, index, depth, path }
      }
      if (Array.isArray(node.content) && node.content.length > 0) {
        const nextPath = id ? [...path, id] : path
        const hit = search(node.content, id || parentId, depth + 1, nextPath)
        if (hit) return hit
      }
    }
    return null
  }
  return search(doc.content, '', 0, [])
}

function isEmptySingleParagraphChildren(nodes: readonly EditorNode[] | undefined): boolean {
  if (!Array.isArray(nodes) || nodes.length !== 1) return false
  const only = nodes[0]!
  return only.type === 'paragraph' && (!Array.isArray(only.content) || only.content.length === 0)
}

function subtreeContainsType(nodes: readonly EditorNode[], typeName: string): boolean {
  for (const node of nodes) {
    if (node.type === typeName) return true
    if (Array.isArray(node.content) && subtreeContainsType(node.content, typeName)) return true
  }
  return false
}

function subtreeContainsBlockId(node: EditorNode, targetId: string): boolean {
  if (editorNodeBlockId(node) === targetId) return true
  if (!Array.isArray(node.content)) return false
  for (const child of node.content) {
    if (subtreeContainsBlockId(child, targetId)) return true
  }
  return false
}

function assertValidInsertionForAncestors(doc: EditorDoc, parentId: string, incoming: readonly EditorNode[]) {
  if (!parentId) return
  const loc = findBlockLocation(doc, parentId)
  if (!loc) throw new Error(`unknown parent_id: ${parentId}`)
  const ancestorTypes = new Set<string>([loc.node.type])
  for (const ancId of loc.path) {
    const anc = findBlockLocation(doc, ancId)
    if (anc) ancestorTypes.add(anc.node.type)
  }
  if ((ancestorTypes.has('columns') || ancestorTypes.has('column')) && subtreeContainsType(incoming, 'columns')) {
    throw new Error('cannot nest columns inside columns')
  }
  if (
    (ancestorTypes.has('table') || ancestorTypes.has('tableCell') || ancestorTypes.has('tableHeader')) &&
    subtreeContainsType(incoming, 'table')
  ) {
    throw new Error('cannot nest table inside table')
  }
}

/**
 * Recursively replace an existing block anywhere in an `EditorDoc` (top-level or nested inside
 * columns / tableCell / slide / blockquote / listItem).
 */
export function replaceBlockInDoc(
  docRaw: EditorDoc,
  blockId: string,
  incomingNodes: readonly EditorNode[],
): { doc: EditorDoc; blockId: string; rank: number; parentId: string } {
  const needle = String(blockId ?? '').trim()
  if (!needle) throw new Error('block_id is required for replace_block')
  const normalized = normalizeEditorDoc(docRaw).doc
  const loc = findBlockLocation(normalized, needle)
  if (!loc) throw new Error(`unknown block: ${needle}`)

  assertValidInsertionForAncestors(normalized, loc.parentId, incomingNodes)
  const cloned = incomingNodes.map((n) => cloneEditorNode(n))
  if (cloned.length === 1 && !editorNodeBlockId(cloned[0]!)) {
    cloned[0] = setEditorNodeBlockId(cloned[0]!, needle)
  }

  const updateList = (nodes: EditorNode[], parentId: string, parentNode?: EditorNode): { next: EditorNode[]; changed: boolean } => {
    if (parentId === loc.parentId) {
      const next = [...nodes]
      next.splice(loc.index, 1, ...cloned)
      return { next: parentNode ? ensureNonEmptyContainer(parentNode, next) : next, changed: true }
    }
    let changed = false
    const next = nodes.map((node) => {
      if (!Array.isArray(node.content)) return node
      const res = updateList(node.content, editorNodeBlockId(node), node)
      if (!res.changed) return node
      changed = true
      return { ...node, content: res.next }
    })
    return { next, changed }
  }

  const { next } = updateList(normalized.content, '')
  const finalDoc = normalizeEditorDoc({ type: 'doc', content: next }).doc
  const affectedId = cloned[0] ? editorNodeBlockId(cloned[0]) || needle : needle
  return { doc: finalDoc, blockId: affectedId, rank: loc.index, parentId: loc.parentId }
}

/**
 * Recursively insert one or more blocks into an `EditorDoc`.
 * - If `parentId` is provided, inserts inside that container (e.g. a `column`, `tableCell`, `slide`).
 * - If `parentId` is omitted and `afterBlockId` points to a nested block, automatically inserts right after
 *   that sibling inside its parent container.
 */
export function insertBlockInDoc(
  docRaw: EditorDoc,
  incomingNodes: readonly EditorNode[],
  opts?: { parentId?: string; afterBlockId?: string; replaceEmptyPlaceholder?: boolean },
): { doc: EditorDoc; blockId: string; rank: number; parentId: string } {
  if (!incomingNodes.length) throw new Error('insert_block requires non-empty markdown or node')
  const normalized = normalizeEditorDoc(docRaw).doc
  const after = String(opts?.afterBlockId ?? '').trim()
  let parentId = String(opts?.parentId ?? '').trim()

  if (!parentId && after && after !== '$end') {
    const afterLoc = findBlockLocation(normalized, after)
    if (!afterLoc) throw new Error(`unknown after_block_id: ${after}`)
    parentId = afterLoc.parentId
  }

  if (parentId) {
    const parentLoc = findBlockLocation(normalized, parentId)
    if (!parentLoc) throw new Error(`unknown parent_id: ${parentId}`)
    assertValidInsertionForAncestors(normalized, parentId, incomingNodes)
  }

  const cloned = incomingNodes.map((n) => {
    const copy = cloneEditorNode(n)
    return editorNodeBlockId(copy) ? copy : setEditorNodeBlockId(copy, createEditorBlockId())
  })
  let insertedRank = 0

  const insertIntoList = (nodes: EditorNode[], parentType?: string): EditorNode[] => {
    if (
      parentType &&
      NON_EMPTY_BLOCK_CONTAINERS.has(parentType) &&
      opts?.replaceEmptyPlaceholder !== false &&
      isEmptySingleParagraphChildren(nodes) &&
      (!after || after === '$end' || after === editorNodeBlockId(nodes[0]!))
    ) {
      insertedRank = 0
      return [...cloned]
    }
    const next = [...nodes]
    let insertAt = next.length
    if (opts?.afterBlockId === '' && !parentId) {
      insertAt = 0
    } else if (!after && opts?.afterBlockId === '') {
      insertAt = 0
    } else if (!after || after === '$end') {
      insertAt = next.length
    } else {
      const idx = next.findIndex((n) => editorNodeBlockId(n) === after)
      if (idx < 0) throw new Error(`unknown after_block_id: ${after}`)
      insertAt = idx + 1
    }
    next.splice(insertAt, 0, ...cloned)
    insertedRank = insertAt
    return next
  }

  const walk = (nodes: EditorNode[], curParentId: string, curParentType?: string): { next: EditorNode[]; changed: boolean } => {
    if (curParentId === parentId) {
      return { next: insertIntoList(nodes, curParentType), changed: true }
    }
    let changed = false
    const next = nodes.map((node) => {
      if (!Array.isArray(node.content) && editorNodeBlockId(node) !== parentId) return node
      const res = walk(Array.isArray(node.content) ? node.content : [], editorNodeBlockId(node), node.type)
      if (!res.changed) return node
      changed = true
      return { ...node, content: res.next }
    })
    return { next, changed }
  }

  const { next, changed } = walk(normalized.content, '')
  if (!changed) throw new Error(`unknown parent_id: ${parentId}`)
  const finalDoc = normalizeEditorDoc({ type: 'doc', content: next }).doc
  return { doc: finalDoc, blockId: editorNodeBlockId(cloned[0]!), rank: insertedRank, parentId }
}

/**
 * Recursively delete a block anywhere in an `EditorDoc`, preserving ProseMirror schema invariants
 * (e.g. non-empty containers keep an empty placeholder paragraph; `columns` retains >= 2 columns).
 */
export function deleteBlockInDoc(
  docRaw: EditorDoc,
  blockId: string,
): { doc: EditorDoc; blockId: string; rank: number; parentId: string } {
  const needle = String(blockId ?? '').trim()
  if (!needle) throw new Error('block_id is required for delete_block')
  const normalized = normalizeEditorDoc(docRaw).doc
  const loc = findBlockLocation(normalized, needle)
  if (!loc) throw new Error(`unknown block: ${needle}`)

  if (loc.node.type === 'column' && loc.parentId) {
    const parentLoc = findBlockLocation(normalized, loc.parentId)
    if (parentLoc && parentLoc.node.type === 'columns' && (parentLoc.node.content?.length ?? 0) <= 2) {
      throw new Error('columns requires at least 2 columns; delete the columns block instead')
    }
  }

  const walk = (nodes: EditorNode[], curParentId: string, curParentNode?: EditorNode): { next: EditorNode[]; changed: boolean } => {
    if (curParentId === loc.parentId) {
      const next = nodes.filter((_, i) => i !== loc.index)
      return { next: curParentNode ? ensureNonEmptyContainer(curParentNode, next) : next, changed: true }
    }
    let changed = false
    const next = nodes.map((node) => {
      if (!Array.isArray(node.content)) return node
      const res = walk(node.content, editorNodeBlockId(node), node)
      if (!res.changed) return node
      changed = true
      return { ...node, content: res.next }
    })
    return { next, changed }
  }

  const { next } = walk(normalized.content, '')
  const finalDoc = normalizeEditorDoc({ type: 'doc', content: next }).doc
  return { doc: finalDoc, blockId: needle, rank: loc.index, parentId: loc.parentId }
}

/**
 * Move an existing block to a new parent/position while preserving its exact `blockId` (and all descendant IDs).
 */
export function moveBlockInDoc(
  docRaw: EditorDoc,
  blockId: string,
  opts: { targetParentId?: string; afterBlockId?: string },
): { doc: EditorDoc; blockId: string; rank: number; parentId: string } {
  const needle = String(blockId ?? '').trim()
  if (!needle) throw new Error('block_id is required for move_block')
  const normalized = normalizeEditorDoc(docRaw).doc
  const srcLoc = findBlockLocation(normalized, needle)
  if (!srcLoc) throw new Error(`unknown block: ${needle}`)

  const after = String(opts.afterBlockId ?? '').trim()
  let targetParentId = String(opts.targetParentId ?? '').trim()
  if (!targetParentId && after && after !== '$end') {
    const afterLoc = findBlockLocation(normalized, after)
    if (!afterLoc) throw new Error(`unknown after_block_id: ${after}`)
    targetParentId = afterLoc.parentId
  }
  if (after === needle) throw new Error('cannot move block after itself')
  if (targetParentId && subtreeContainsBlockId(srcLoc.node, targetParentId)) {
    throw new Error('cannot move block into itself or its descendant')
  }
  if (targetParentId) {
    assertValidInsertionForAncestors(normalized, targetParentId, [srcLoc.node])
  }

  const movingNode = cloneEditorNode(srcLoc.node)
  const afterDelete = deleteBlockInDoc(normalized, needle).doc
  const inserted = insertBlockInDoc(afterDelete, [movingNode], {
    parentId: targetParentId || undefined,
    afterBlockId: opts.afterBlockId,
    replaceEmptyPlaceholder: true,
  })
  return {
    doc: inserted.doc,
    blockId: needle,
    rank: inserted.rank,
    parentId: inserted.parentId,
  }
}

/**
 * Patch attributes or `editorBlock` data on ANY block at ANY depth in an `EditorDoc`.
 * Supports `editorBlock` (`data`/`plugin`/`replace`) as well as container/block `attrs`
 * (e.g. `columns.ratios`, `tableCell.background`/`align`/`colspan`/`rowspan`, `codeBlock.language`, `heading.level`).
 */
export function patchBlockInDoc(
  docRaw: EditorDoc,
  blockId: string,
  patch: {
    attrs?: Record<string, unknown>
    data?: Record<string, unknown>
    plugin?: string
    replace?: boolean
  },
): { doc: EditorDoc; found: boolean; updatedNode?: EditorNode; updatedBlock?: ExtractedEditorBlock } {
  const needle = String(blockId ?? '').trim()
  if (!needle) throw new Error('block_id is required for patch_block')
  const normalized = normalizeEditorDoc(docRaw).doc
  const loc = findBlockLocation(normalized, needle)
  if (!loc) return { doc: normalized, found: false }

  if (loc.node.type === 'editorBlock' && (patch.data !== undefined || patch.plugin !== undefined)) {
    const res = patchEditorBlockInDoc(normalized, needle, {
      data: patch.data,
      plugin: patch.plugin,
      replace: patch.replace,
    })
    if (!patch.attrs) {
      const nextLoc = findBlockLocation(res.doc, needle)
      return { doc: res.doc, found: res.found, updatedNode: nextLoc?.node, updatedBlock: res.updatedBlock }
    }
    return patchBlockInDoc(res.doc, needle, { attrs: patch.attrs })
  }

  let updatedNode: EditorNode | undefined
  const walk = (node: EditorNode): EditorNode => {
    if (editorNodeBlockId(node) === needle) {
      const curAttrs = { ...(node.attrs ?? {}) }
      const incomingAttrs = patch.attrs ?? {}
      const nextAttrs: Record<string, unknown> = { ...curAttrs }
      for (const [k, v] of Object.entries(incomingAttrs)) {
        if (k === 'blockId' || k === 'id') continue
        if (v === undefined) continue
        nextAttrs[k] = v
      }
      if (node.type === 'columns' && 'ratios' in nextAttrs) {
        nextAttrs.ratios = normalizeColumnRatiosInternal(nextAttrs.ratios, node.content?.length || 2)
      }
      nextAttrs.blockId = needle
      if (node.type === 'editorBlock') nextAttrs.id = needle
      updatedNode = { ...node, attrs: nextAttrs }
      return updatedNode
    }
    if (Array.isArray(node.content)) {
      let changed = false
      const nextContent = node.content.map((child) => {
        const res = walk(child)
        if (res !== child) changed = true
        return res
      })
      if (changed) return { ...node, content: nextContent }
    }
    return node
  }

  const nextContent = normalized.content.map((child) => walk(child))
  return { doc: { type: 'doc', content: nextContent }, found: Boolean(updatedNode), updatedNode }
}

/**
 * Build a clean normalized `columns` AST node for Agent/structured creation without raw `:::columns` syntax.
 */
export function buildStructuredColumnsNode(input: {
  ratios?: number[]
  columns: Array<string | EditorNode[]>
}): EditorNode {
  const rawCols = Array.isArray(input.columns) ? input.columns.slice(0, 5) : []
  while (rawCols.length < 2) rawCols.push('')
  const colNodes: EditorNode[] = rawCols.map((col) => {
    let kids: EditorNode[]
    if (Array.isArray(col)) {
      kids = col.length ? col.map((n) => cloneEditorNode(n)) : [{ type: 'paragraph' }]
    } else {
      const md = String(col ?? '').trim()
      kids = md ? parseMarkdownBlocks(md).doc.content : [{ type: 'paragraph' }]
    }
    return {
      type: 'column',
      attrs: {},
      content: kids.length ? kids : [{ type: 'paragraph' }],
    }
  })
  const ratios = normalizeColumnRatiosInternal(input.ratios, colNodes.length)
  return normalizeEditorDoc({ type: 'doc', content: [{ type: 'columns', attrs: { ratios }, content: colNodes }] }).doc.content[0]!
}

/**
 * Build a clean normalized `table` AST node for Agent/structured creation without raw `:::table` syntax.
 */
export function buildStructuredTableNode(input: {
  rows: Array<Array<StructuredTableCellInput>>
}): EditorNode {
  const rawRows = Array.isArray(input.rows) && input.rows.length > 0 ? input.rows : [['']]
  const rowNodes: EditorNode[] = rawRows.map((cells, rowIdx) => ({
    type: 'tableRow',
    attrs: {},
    content: (Array.isArray(cells) && cells.length > 0 ? cells : ['']).map((cell) => {
      if (typeof cell === 'string') {
        const md = cell.trim()
        const kids = md ? parseMarkdownBlocks(md).doc.content : [{ type: 'paragraph' }]
        return {
          type: rowIdx === 0 ? 'tableHeader' : 'tableCell',
          attrs: {},
          content: kids.length ? kids : [{ type: 'paragraph' }],
        }
      }
      const md = String(cell.markdown ?? cell.text ?? '').trim()
      const kids = md ? parseMarkdownBlocks(md).doc.content : [{ type: 'paragraph' }]
      const attrs: Record<string, unknown> = {}
      if (cell.background) attrs.background = cell.background
      if (cell.align) attrs.align = cell.align
      if (Number(cell.colspan) > 1) attrs.colspan = Math.round(Number(cell.colspan))
      if (Number(cell.rowspan) > 1) attrs.rowspan = Math.round(Number(cell.rowspan))
      return {
        type: cell.header === true || (cell.header === undefined && rowIdx === 0) ? 'tableHeader' : 'tableCell',
        attrs,
        content: kids.length ? kids : [{ type: 'paragraph' }],
      }
    }),
  }))
  return normalizeEditorDoc({ type: 'doc', content: [{ type: 'table', attrs: {}, content: rowNodes }] }).doc.content[0]!
}

/**
 * Format an EditorDoc into a compact, indented block tree outline for Agents.
 * Zero ProseMirror JSON boilerplate, zero `<!-- biu:... -->` comments.
 */
export function formatBlockTreeOutline(docRaw: EditorDoc, opts?: { maxPreviewChars?: number }): string {
  const maxPreview = opts?.maxPreviewChars ?? 80
  const normalized = normalizeEditorDoc(docRaw).doc
  const lines: string[] = []

  const describeAttrs = (node: EditorNode): string => {
    const a = node.attrs ?? {}
    if (node.type === 'columns' && Array.isArray(a.ratios)) return ` (ratios=${(a.ratios as number[]).join(',')})`
    if (node.type === 'heading' && a.level) return ` (h${a.level})`
    if (node.type === 'codeBlock' && a.language) return ` (${a.language})`
    if (node.type === 'editorBlock') {
      const bits = [a.kind, a.plugin].filter(Boolean)
      return bits.length ? ` (${bits.join('/')})` : ''
    }
    if (node.type === 'tableCell' || node.type === 'tableHeader') {
      const bits: string[] = []
      if (a.background) bits.push(`bg=${a.background}`)
      if (a.align) bits.push(`align=${a.align}`)
      if (Number(a.colspan) > 1) bits.push(`colspan=${a.colspan}`)
      if (Number(a.rowspan) > 1) bits.push(`rowspan=${a.rowspan}`)
      return bits.length ? ` (${bits.join(' ')})` : ''
    }
    if (node.type === 'slide') {
      const bits: string[] = []
      if (a.layout) bits.push(`layout=${a.layout}`)
      if (a.bg) bits.push(`bg=${a.bg}`)
      return bits.length ? ` (${bits.join(' ')})` : ''
    }
    if (node.type === 'taskItem') return a.checked ? ' [x]' : ' [ ]'
    return ''
  }

  const walk = (nodes: readonly EditorNode[], depth: number) => {
    const indent = '  '.repeat(depth)
    for (const node of nodes) {
      const id = editorNodeBlockId(node)
      const meta = describeAttrs(node)
      const children = Array.isArray(node.content) ? node.content : []
      const hasAddressableKids = children.some((c) => ADDRESSABLE_BLOCK_TYPES.has(c.type))
      if (hasAddressableKids) {
        lines.push(`${indent}[${id}] ${node.type}${meta}`)
        walk(children.filter((c) => ADDRESSABLE_BLOCK_TYPES.has(c.type)), depth + 1)
      } else {
        const rawText = extractNodePlainText(node).replace(/\s+/g, ' ').trim()
        const preview = rawText
          ? rawText.length > maxPreview
            ? `${rawText.slice(0, maxPreview)}…`
            : rawText
          : '(empty)'
        lines.push(`${indent}[${id}] ${node.type}${meta}: ${preview}`)
      }
    }
  }

  walk(normalized.content, 0)
  return lines.join('\n')
}
