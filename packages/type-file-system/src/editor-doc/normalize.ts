import {
  ADDRESSABLE_BLOCK_TYPES,
  BLOCK_CONTAINER_NODE_TYPES,
  BLOCK_NODE_TYPES,
  INLINE_NODE_TYPES,
  NON_EMPTY_BLOCK_CONTAINERS,
  TEXTBLOCK_NODE_TYPES,
  type EditorBlockRow,
  type EditorDoc,
  type EditorNode,
} from './types.ts'
import {
  createEditorBlockId,
  editorNodeBlockId,
  isEditorDoc,
  setEditorNodeBlockId,
  stripTrailingStamp,
} from './block-ids.ts'
import { extractNodePlainText } from './fences.ts'
import { parseGfmTableToNode, parseInlineMarkdownToNodes } from './markdown-inline.ts'
import { parseMarkdownBlocksRaw } from './markdown-blocks.ts'

function parseNormalizedMarkdownBlocks(rawMarkdown: string): { doc: EditorDoc; rawBlocks: Map<string, string> } {
  const parsed = parseMarkdownBlocksRaw(rawMarkdown)
  if (parsed.doc.content.length === 0) return parsed
  return { doc: normalizeEditorDoc(parsed.doc).doc, rawBlocks: parsed.rawBlocks }
}

function stripRawMarkdownAttr(attrs: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!attrs) return undefined
  if (!('rawMarkdown' in attrs)) return attrs
  const next = { ...attrs }
  delete next.rawMarkdown
  return Object.keys(next).length ? next : undefined
}

function extractRawTextFromUnmarkedInline(nodes: readonly EditorNode[]): string | null {
  if (nodes.length === 0) return null
  let out = ''
  for (const child of nodes) {
    if (!child || typeof child !== 'object') return null
    if (child.type === 'hardBreak') {
      out += '\n'
      continue
    }
    if (child.type === 'text' && (!Array.isArray(child.marks) || child.marks.length === 0)) {
      out += String(child.text ?? '')
      continue
    }
    return null
  }
  return out
}

function stripOuterBlockStamps(lines: string[]): string[] {
  if (lines.length === 0) return lines
  const next = lines.slice()
  next[0] = stripTrailingStamp(next[0]!).line
  if (next.length > 1) {
    next[next.length - 1] = stripTrailingStamp(next[next.length - 1]!).line
  }
  return next
}

function parseLegacyListTextToItems(
  listType: 'bulletList' | 'orderedList' | 'taskList',
  rawText: string,
): { items: EditorNode[]; start?: number } {
  const rawLines = rawText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0)
  const lines = stripOuterBlockStamps(rawLines).filter((l) => l.trim().length > 0)
  if (lines.length === 0) {
    return {
      items: [
        listType === 'taskList'
          ? { type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph' }] }
          : { type: 'listItem', attrs: {}, content: [{ type: 'paragraph' }] },
      ],
    }
  }

  if (listType === 'taskList') {
    const taskRe = /^\s*[-*+]\s+\[([ xX])\]\s*(.*)$/
    const items: Array<{ checked: boolean; text: string }> = []
    let sawMarker = false
    for (const line of lines) {
      const m = taskRe.exec(line)
      if (m) {
        sawMarker = true
        items.push({ checked: m[1]!.toLowerCase() === 'x', text: m[2]!.trim() })
      } else if (sawMarker && items.length > 0) {
        items[items.length - 1]!.text += `\n${line.trim()}`
      } else {
        items.push({ checked: false, text: line.trim() })
      }
    }
    return {
      items: items.map((item) => ({
        type: 'taskItem',
        attrs: { checked: item.checked },
        content: [{ type: 'paragraph', content: parseInlineMarkdownToNodes(item.text) }],
      })),
    }
  }

  if (listType === 'orderedList') {
    const orderedRe = /^\s*(\d+)[.)]\s+(.*)$/
    const firstMatch = orderedRe.exec(lines[0]!)
    const start = firstMatch ? Number(firstMatch[1]) || 1 : undefined
    const items: string[] = []
    let sawMarker = false
    for (const line of lines) {
      const m = orderedRe.exec(line)
      if (m) {
        sawMarker = true
        items.push(m[2]!.trim())
      } else if (sawMarker && items.length > 0) {
        items[items.length - 1] += `\n${line.trim()}`
      } else {
        items.push(line.trim())
      }
    }
    return {
      start,
      items: items.map((text) => ({
        type: 'listItem',
        attrs: {},
        content: [{ type: 'paragraph', content: parseInlineMarkdownToNodes(text) }],
      })),
    }
  }

  const bulletRe = /^\s*[-*+]\s+(.*)$/
  const items: string[] = []
  let sawMarker = false
  for (const line of lines) {
    const m = bulletRe.exec(line)
    if (m) {
      sawMarker = true
      items.push(m[1]!.trim())
    } else if (sawMarker && items.length > 0) {
      items[items.length - 1] += `\n${line.trim()}`
    } else {
      items.push(line.trim())
    }
  }
  return {
    items: items.map((text) => ({
      type: 'listItem',
      attrs: {},
      content: [{ type: 'paragraph', content: parseInlineMarkdownToNodes(text) }],
    })),
  }
}

function wrapDirectInlineChildren(children: readonly EditorNode[]): { content: EditorNode[]; changed: boolean } {
  let hasInline = false
  for (const child of children) {
    if (child && typeof child === 'object' && INLINE_NODE_TYPES.has(child.type)) {
      hasInline = true
      break
    }
  }
  if (!hasInline) return { content: children as EditorNode[], changed: false }

  const out: EditorNode[] = []
  let inlineRun: EditorNode[] = []
  const flush = () => {
    if (!inlineRun.length) return
    if (!isWhitespaceOnlyInlineRun(inlineRun)) {
      out.push({ type: 'paragraph', content: inlineRun })
    }
    inlineRun = []
  }
  for (const child of children) {
    if (!child || typeof child !== 'object' || typeof child.type !== 'string') continue
    if (INLINE_NODE_TYPES.has(child.type)) {
      inlineRun.push(child)
    } else {
      flush()
      out.push(child)
    }
  }
  flush()
  return { content: out, changed: true }
}

/**
 * Repair legacy pre-AST-tree container nodes persisted with flat `text` children or
 * `attrs.rawMarkdown` (e.g. `orderedList`/`bulletList` without `listItem > paragraph`,
 * `blockquote` with raw text, or `table`/`slide` with `rawMarkdown` and empty/text content).
 *
 * Without this repair, ProseMirror either renders an unselectable container with no textblocks
 * (cursor jumps straight across headings) or `preparePmDoc` drops direct `text` nodes during
 * Yjs genesis.
 *
 * Returns the original node reference unchanged when the container is already valid.
 */
export function repairLegacyContainerNode(node: EditorNode, depth = 0): EditorNode {
  if (!node || typeof node !== 'object' || depth > 8) return node
  const rawMd = typeof node.attrs?.rawMarkdown === 'string' ? node.attrs.rawMarkdown.trim() : ''
  const children = Array.isArray(node.content) ? node.content : []

  if (node.type === 'bulletList' || node.type === 'orderedList' || node.type === 'taskList') {
    const expectedItem = node.type === 'taskList' ? 'taskItem' : 'listItem'
    const isValidItem = (c: EditorNode | undefined) =>
      Boolean(c && (c.type === expectedItem || (node.type === 'taskList' && c.type === 'listItem')))
    const hasAnyValidItem = children.some(isValidItem)
    const allValidItems = children.length > 0 && children.every(isValidItem)
    if (allValidItems && !rawMd) return node

    const cleanAttrs = stripRawMarkdownAttr(node.attrs)
    if (allValidItems) {
      return cleanAttrs ? { ...node, attrs: cleanAttrs } : { type: node.type, content: children }
    }

    if (!hasAnyValidItem) {
      const unmarkedText = extractRawTextFromUnmarkedInline(children)
      const sourceText = unmarkedText ?? (children.length === 0 ? rawMd : null)
      if (sourceText !== null) {
        const parsed = parseLegacyListTextToItems(node.type, sourceText)
        let nextAttrs = cleanAttrs
        if (
          node.type === 'orderedList' &&
          parsed.start &&
          parsed.start > 1 &&
          !(nextAttrs && Number(nextAttrs.start) > 1)
        ) {
          nextAttrs = { ...(nextAttrs ?? {}), start: parsed.start }
        }
        return nextAttrs
          ? { type: node.type, attrs: nextAttrs, content: parsed.items }
          : { type: node.type, content: parsed.items }
      }
    }

    const items: EditorNode[] = []
    let inlineRun: EditorNode[] = []
    const flushInline = () => {
      if (!inlineRun.length) return
      if (!isWhitespaceOnlyInlineRun(inlineRun)) {
        items.push({
          type: expectedItem,
          attrs: expectedItem === 'taskItem' ? { checked: false } : {},
          content: [{ type: 'paragraph', content: inlineRun }],
        })
      }
      inlineRun = []
    }
    for (const child of children) {
      if (!child || typeof child !== 'object' || typeof child.type !== 'string') continue
      if (isValidItem(child)) {
        flushInline()
        items.push(child)
      } else if (INLINE_NODE_TYPES.has(child.type)) {
        inlineRun.push(child)
      } else if (BLOCK_NODE_TYPES.has(child.type)) {
        flushInline()
        items.push({
          type: expectedItem,
          attrs: expectedItem === 'taskItem' ? { checked: false } : {},
          content: child.type === 'paragraph' ? [child] : [{ type: 'paragraph' }, child],
        })
      }
    }
    flushInline()
    if (items.length === 0) {
      items.push({
        type: expectedItem,
        attrs: expectedItem === 'taskItem' ? { checked: false } : {},
        content: [{ type: 'paragraph' }],
      })
    }
    return cleanAttrs
      ? { type: node.type, attrs: cleanAttrs, content: items }
      : { type: node.type, content: items }
  }

  if (node.type === 'blockquote') {
    const hasInline = children.some((c) => c && INLINE_NODE_TYPES.has(c.type))
    if (!hasInline && children.length > 0 && !rawMd) return node
    const cleanAttrs = stripRawMarkdownAttr(node.attrs)
    if (!hasInline && children.length > 0) {
      return cleanAttrs ? { ...node, attrs: cleanAttrs } : { type: 'blockquote', content: children }
    }
    const unmarkedText = extractRawTextFromUnmarkedInline(children)
    const sourceText = unmarkedText ?? (children.length === 0 ? rawMd : null)
    if (sourceText !== null && sourceText.trim()) {
      const strippedLines = stripOuterBlockStamps(sourceText.replace(/\r\n/g, '\n').split('\n'))
      const inner = strippedLines.map((l) => l.replace(/^\s*>\s?/, '')).join('\n').trim()
      const kids = inner ? parseNormalizedMarkdownBlocks(inner).doc.content : [{ type: 'paragraph' }]
      const content = kids.length > 0 ? kids : [{ type: 'paragraph' }]
      return cleanAttrs
        ? { type: 'blockquote', attrs: cleanAttrs, content }
        : { type: 'blockquote', content }
    }
    const wrapped = wrapDirectInlineChildren(children)
    const content = wrapped.content.length > 0 ? wrapped.content : [{ type: 'paragraph' }]
    return cleanAttrs
      ? { type: 'blockquote', attrs: cleanAttrs, content }
      : { type: 'blockquote', content }
  }

  if (node.type === 'table') {
    const hasTableRow = children.some((c) => c && c.type === 'tableRow')
    const allTableRows = children.length > 0 && children.every((c) => c && c.type === 'tableRow')
    if (allTableRows && !rawMd) return node
    const cleanAttrs = stripRawMarkdownAttr(node.attrs)
    if (allTableRows) {
      return cleanAttrs ? { ...node, attrs: cleanAttrs } : { type: 'table', content: children }
    }
    if (!hasTableRow) {
      const unmarkedText = extractRawTextFromUnmarkedInline(children)
      const sourceText = rawMd || unmarkedText || ''
      if (sourceText.trim()) {
        if (/^:{3,}table\b/.test(sourceText.trimStart())) {
          const parsed = parseNormalizedMarkdownBlocks(sourceText).doc.content.find((n) => n.type === 'table')
          if (parsed && Array.isArray(parsed.content) && parsed.content.length > 0) {
            return cleanAttrs
              ? { type: 'table', attrs: cleanAttrs, content: parsed.content }
              : { type: 'table', content: parsed.content }
          }
        }
        const lines = stripOuterBlockStamps(
          sourceText
            .replace(/\r\n/g, '\n')
            .split('\n')
            .filter((l) => l.trim().length > 0),
        )
        if (lines.length >= 2 && lines[0]!.includes('|') && /^\s*\|?[\s:-]+\|/.test(lines[1]!)) {
          const gfm = parseGfmTableToNode(lines)
          return cleanAttrs
            ? { type: 'table', attrs: cleanAttrs, content: gfm.content }
            : { type: 'table', content: gfm.content }
        }
        const fallbackContent = parseInlineMarkdownToNodes(lines.join('\n'))
        const fallbackRows: EditorNode[] = [
          {
            type: 'tableRow',
            attrs: {},
            content: [
              {
                type: 'tableCell',
                attrs: {},
                content: [{ type: 'paragraph', ...(fallbackContent.length ? { content: fallbackContent } : {}) }],
              },
            ],
          },
        ]
        return cleanAttrs
          ? { type: 'table', attrs: cleanAttrs, content: fallbackRows }
          : { type: 'table', content: fallbackRows }
      }
      if (children.length > 0) {
        const wrapped = wrapDirectInlineChildren(children).content
        const cellContent = wrapped.length > 0 ? wrapped : [{ type: 'paragraph' }]
        const fallbackRows: EditorNode[] = [
          {
            type: 'tableRow',
            attrs: {},
            content: [{ type: 'tableCell', attrs: {}, content: cellContent }],
          },
        ]
        return cleanAttrs
          ? { type: 'table', attrs: cleanAttrs, content: fallbackRows }
          : { type: 'table', content: fallbackRows }
      }
    }
    return node
  }

  if (node.type === 'slide') {
    const allSlideCells = children.length > 0 && children.every((c) => Boolean(c && c.type === 'slideCell'))
    if (allSlideCells && !rawMd) return node
    const cleanAttrs = stripRawMarkdownAttr(node.attrs)
    if (allSlideCells) {
      return cleanAttrs ? { ...node, attrs: cleanAttrs } : { type: 'slide', content: children }
    }
    const hasBlockChildren =
      children.length > 0 && children.every((c) => Boolean(c && !INLINE_NODE_TYPES.has(c.type)))
    if (rawMd && !hasBlockChildren) {
      const parsed = parseNormalizedMarkdownBlocks(rawMd).doc.content.find((n) => n.type === 'slide')
      if (parsed && Array.isArray(parsed.content) && parsed.content.length > 0) {
        const mergedAttrs = { ...(parsed.attrs ?? {}), ...(cleanAttrs ?? {}) }
        return Object.keys(mergedAttrs).length > 0
          ? { type: 'slide', attrs: mergedAttrs, content: parsed.content }
          : { type: 'slide', content: parsed.content }
      }
    }
    const cells: EditorNode[] = []
    let looseBlocks: EditorNode[] = []
    const flushLoose = () => {
      if (looseBlocks.length === 0) return
      cells.push({ type: 'slideCell', content: looseBlocks })
      looseBlocks = []
    }
    const wrappedChildren = wrapDirectInlineChildren(children).content
    for (const child of wrappedChildren) {
      if (!child || typeof child !== 'object' || typeof child.type !== 'string') continue
      if (child.type === 'slideCell') {
        flushLoose()
        cells.push(child)
      } else if (BLOCK_NODE_TYPES.has(child.type)) {
        looseBlocks.push(child)
      }
    }
    flushLoose()
    if (cells.length === 0) {
      cells.push({ type: 'slideCell', content: [{ type: 'paragraph' }] })
    }
    return cleanAttrs ? { type: 'slide', attrs: cleanAttrs, content: cells } : { type: 'slide', content: cells }
  }

  return node
}

function isWhitespaceOnlyInlineRun(nodes: readonly EditorNode[]): boolean {
  for (const item of nodes) {
    if (item.type === 'hardBreak') continue
    if (item.type === 'text' && !String(item.text ?? '').trim()) continue
    return false
  }
  return true
}

function stripBlockIdAttr(attrs: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!attrs) return undefined
  if (!('blockId' in attrs)) return attrs
  const next = { ...attrs }
  delete next.blockId
  return Object.keys(next).length ? next : undefined
}

function stripInlineMarks(node: EditorNode): EditorNode {
  if (!('marks' in node) || !node.marks) return node
  const { marks: _dropped, ...rest } = node
  return rest
}

function splitTextblockWithBlocks(node: EditorNode): EditorNode[] | null {
  if (!TEXTBLOCK_NODE_TYPES.has(node.type) || !Array.isArray(node.content)) return null
  let hasBlockChild = false
  for (const child of node.content) {
    if (child && typeof child === 'object' && BLOCK_NODE_TYPES.has(child.type)) {
      hasBlockChild = true
      break
    }
  }
  if (!hasBlockChild) return null

  const emitted: EditorNode[] = []
  let inlineRun: EditorNode[] = []
  let usedOriginalAttrs = false
  let usedHeading = false

  const flushInline = () => {
    if (!inlineRun.length) return
    if (!isWhitespaceOnlyInlineRun(inlineRun)) {
      if (node.type === 'heading' && !usedHeading) {
        usedHeading = true
        const attrs = usedOriginalAttrs ? stripBlockIdAttr(node.attrs) : node.attrs
        usedOriginalAttrs = true
        emitted.push(attrs ? { type: 'heading', attrs, content: inlineRun } : { type: 'heading', content: inlineRun })
      } else {
        const attrs = node.type === 'paragraph'
          ? (usedOriginalAttrs ? stripBlockIdAttr(node.attrs) : node.attrs)
          : undefined
        usedOriginalAttrs = true
        emitted.push(attrs ? { type: 'paragraph', attrs, content: inlineRun } : { type: 'paragraph', content: inlineRun })
      }
    }
    inlineRun = []
  }

  for (const child of node.content) {
    if (!child || typeof child !== 'object' || typeof child.type !== 'string') continue
    if (BLOCK_NODE_TYPES.has(child.type)) {
      flushInline()
      emitted.push(sanitizeTextblockChildren(stripInlineMarks(child)))
    } else {
      inlineRun.push(child)
    }
  }
  flushInline()
  return emitted
}

/**
 * Lift block-level nodes (such as block `image` with `inline: false`) out of
 * `paragraph` / `heading` textblocks (`content: 'inline*'`) so ProseMirror never
 * builds an invalid textblock that later throws `RangeError: Invalid content for node type paragraph`.
 * Returns the original reference unchanged when the tree is already valid.
 */
export function sanitizeTextblockChildren<T extends EditorNode>(node: T): T {
  if (!node || typeof node !== 'object') return node
  const repaired = repairLegacyContainerNode(node)
  let changed = repaired !== node
  const working = repaired
  if (!Array.isArray(working.content)) return working as T

  const isBlockContainer = BLOCK_CONTAINER_NODE_TYPES.has(working.type)
  const wrapped = isBlockContainer
    ? wrapDirectInlineChildren(working.content)
    : { content: working.content, changed: false }
  if (wrapped.changed) changed = true

  const nextContent: EditorNode[] = []

  for (const child of wrapped.content) {
    if (!child || typeof child !== 'object' || typeof child.type !== 'string') {
      changed = true
      continue
    }
    if (isBlockContainer) {
      const split = splitTextblockWithBlocks(child)
      if (split) {
        changed = true
        nextContent.push(...split)
        continue
      }
    }
    const sanitized = sanitizeTextblockChildren(child)
    if (sanitized !== child) changed = true
    nextContent.push(sanitized)
  }

  if ((working.type === 'listItem' || working.type === 'taskItem') && nextContent.length > 0 && nextContent[0]!.type !== 'paragraph') {
    nextContent.unshift({ type: 'paragraph' })
    changed = true
  }

  if (NON_EMPTY_BLOCK_CONTAINERS.has(working.type) && nextContent.length === 0) {
    nextContent.push({ type: 'paragraph' })
    changed = true
  }

  if (!changed) return node
  return { ...working, content: nextContent } as T
}

/**
 * Normalize an EditorDoc:
 * - Guarantees `{ type: 'doc', content: EditorNode[] }`
 * - Lifts block-level children out of `paragraph` / `heading` textblocks
 * - Guarantees EVERY addressable block (including nested blocks inside columns, tables, slides, lists, blockquotes)
 *   has a globally unique valid `blockId`
 * - Guarantees every `editorBlock` (at any depth) has `attrs.id === attrs.blockId`
 */
export function normalizeEditorDoc(raw: unknown): { doc: EditorDoc; changed: boolean } {
  const base = isEditorDoc(raw) ? raw : { type: 'doc' as const, content: [] }
  const source = sanitizeTextblockChildren(base)
  const seen = new Set<string>()
  let changed = !isEditorDoc(raw) || source !== base

  const alloc = () => {
    let id = createEditorBlockId()
    while (seen.has(id)) id = createEditorBlockId()
    seen.add(id)
    return id
  }

  const normalizeNested = (node: EditorNode, isTop: boolean): EditorNode => {
    let next = node
    const shouldHaveId = isTop || ADDRESSABLE_BLOCK_TYPES.has(next.type)
    if (shouldHaveId) {
      const current = editorNodeBlockId(next)
      if (!current || seen.has(current)) {
        const id = alloc()
        next = setEditorNodeBlockId(next, id)
        changed = true
      } else {
        seen.add(current)
        if (next.type === 'editorBlock') {
          const attrs = next.attrs ?? {}
          if (attrs.id !== current || attrs.blockId !== current) {
            next = setEditorNodeBlockId(next, current)
            changed = true
          }
        } else if (next.attrs?.blockId !== current) {
          next = setEditorNodeBlockId(next, current)
          changed = true
        }
      }
    }
    if (Array.isArray(next.content)) {
      let childChanged = false
      const mapped = next.content.map((child) => {
        const res = normalizeNested(child, false)
        if (res !== child) childChanged = true
        return res
      })
      if (childChanged) {
        next = { ...next, content: mapped }
        changed = true
      }
    }
    return next
  }

  const content = source.content
    .filter((item): item is EditorNode => Boolean(item && typeof item === 'object' && typeof item.type === 'string'))
    .map((node) => normalizeNested(node, true))

  return { doc: { type: 'doc', content }, changed }
}

/**
 * Convert a normalized EditorDoc into recursive `editor_blocks` rows with true `parentId` and local `rank`.
 * Container rows keep only non-addressable direct children (usually `[]`) while their addressable child blocks
 * are emitted as child rows linked by `parentId = container.blockId`.
 */
export function docToBlockRows(doc: EditorDoc, blockMarkdown?: (node: EditorNode) => string): EditorBlockRow[] {
  const { doc: normalized } = normalizeEditorDoc(doc)
  const rows: EditorBlockRow[] = []

  const emitNode = (node: EditorNode, parentId: string, rank: number) => {
    const blockId = editorNodeBlockId(node)
    const attrs = { ...(node.attrs ?? {}) }
    const kind = node.type === 'editorBlock' ? String(attrs.kind ?? 'card') : ''
    const plugin = node.type === 'editorBlock' ? String(attrs.plugin ?? '') : ''
    const children = Array.isArray(node.content) ? node.content : []
    const addressableChildren = children.filter((child) => ADDRESSABLE_BLOCK_TYPES.has(child.type))
    const inlineOrDirectContent = addressableChildren.length > 0 ? [] : children

    rows.push({
      blockId,
      parentId,
      rank,
      type: node.type,
      kind,
      plugin,
      attrs,
      content: inlineOrDirectContent,
      textPlain: extractNodePlainText(node),
      markdown: blockMarkdown ? blockMarkdown(node) : '',
    })

    if (addressableChildren.length > 0) {
      for (let i = 0; i < addressableChildren.length; i += 1) {
        emitNode(addressableChildren[i]!, blockId, i)
      }
    }
  }

  for (let i = 0; i < normalized.content.length; i += 1) {
    emitNode(normalized.content[i]!, '', i)
  }
  return rows
}

/**
 * Reconstruct an EditorDoc from recursive (or legacy flat) `editor_blocks` rows.
 */
export function blockRowsToDoc(rows: readonly EditorBlockRow[]): EditorDoc {
  const byParent = new Map<string, EditorBlockRow[]>()
  for (const row of rows) {
    const parent = row.parentId || ''
    let list = byParent.get(parent)
    if (!list) {
      list = []
      byParent.set(parent, list)
    }
    list.push(row)
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => a.rank - b.rank || a.blockId.localeCompare(b.blockId))
  }

  const visited = new Set<string>()
  const buildNode = (row: EditorBlockRow): EditorNode => {
    const attrs: Record<string, unknown> = { ...row.attrs, blockId: row.blockId }
    if (row.type === 'editorBlock') {
      attrs.id = row.blockId
      if (row.kind && !attrs.kind) attrs.kind = row.kind
      if (row.plugin && !attrs.plugin) attrs.plugin = row.plugin
    }
    const node: EditorNode = { type: row.type, attrs }
    if (row.blockId && !visited.has(row.blockId)) {
      visited.add(row.blockId)
      const childRows = byParent.get(row.blockId)
      if (childRows && childRows.length > 0) {
        node.content = childRows.map(buildNode)
        return node
      }
    }
    if (row.content.length) node.content = row.content
    return node
  }

  const roots = byParent.get('') ?? []
  return { type: 'doc', content: roots.map(buildNode) }
}
