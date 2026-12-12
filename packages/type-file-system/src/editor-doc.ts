import { assetNameFromUrl, assetNamesFromBlock, assetNamesFromHtml, assetNamesFromMarkdown, isAssetFileName } from './asset-ref.ts'

/**
 * Canonical structured document model (Route A: AST / Block Tree as Source of Truth).
 *
 * Pure isomorphic module shared by host (SQLite storage, indexer, revisions, GC, MCP)
 * and web (TipTap RecordEditor, SourceEditor, conflict merge). No DOM or Node imports.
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

const BLOCK_ID_RE = /^[a-z0-9]{6,32}$/i
const HTML_KINDS = new Set(['html', 'htmlframe'])
const SANDBOX_KIND = 'sandbox'
const VIDEO_KINDS = new Set(['video'])

export function isEditorBlockId(raw: unknown): raw is string {
  return typeof raw === 'string' && BLOCK_ID_RE.test(raw.trim())
}

export function createEditorBlockId(): string {
  const webCrypto = globalThis.crypto as Crypto | undefined
  if (webCrypto && typeof webCrypto.randomUUID === 'function') {
    return webCrypto.randomUUID().replace(/-/g, '').slice(0, 8)
  }
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    const bytes = webCrypto.getRandomValues(new Uint8Array(4))
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  }
  return Math.random().toString(16).slice(2, 10).padEnd(8, '0')
}

export function isEditorDoc(value: unknown): value is EditorDoc {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return rec.type === 'doc' && Array.isArray(rec.content)
}

export function isEditorContentPayload(value: unknown): value is EditorContentPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return rec.__biuEditorDoc === 1 && typeof rec.body === 'string' && isEditorDoc(rec.doc)
}

export function makeEditorContentPayload(
  body: string,
  doc: EditorDoc,
  opts?: { baseDoc?: EditorDoc | null; force?: boolean },
): EditorContentPayload {
  return {
    __biuEditorDoc: 1,
    body,
    doc,
    ...(opts?.baseDoc ? { baseDoc: opts.baseDoc } : {}),
    ...(opts?.force ? { force: true } : {}),
  }
}

export function unwrapEditorContentBody(value: unknown): string {
  if (isEditorContentPayload(value)) return value.body
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object' && !Array.isArray(value) && typeof (value as { body?: unknown }).body === 'string') {
    return String((value as { body: string }).body)
  }
  return String(value)
}

export function cloneEditorNode<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value)) as T
}

export function editorNodeBlockId(node: EditorNode | null | undefined): string {
  if (!node || typeof node !== 'object') return ''
  const attrs = node.attrs
  if (!attrs || typeof attrs !== 'object') return ''
  if (node.type === 'editorBlock' && isEditorBlockId(attrs.id)) return String(attrs.id).trim()
  if (isEditorBlockId(attrs.blockId)) return String(attrs.blockId).trim()
  if (isEditorBlockId(attrs.id)) return String(attrs.id).trim()
  return ''
}

export function setEditorNodeBlockId(node: EditorNode, id: string): EditorNode {
  const attrs: Record<string, unknown> = { ...(node.attrs ?? {}), blockId: id }
  if (node.type === 'editorBlock') attrs.id = id
  return { ...node, attrs }
}

const TEXTBLOCK_NODE_TYPES = new Set(['paragraph', 'heading'])

const BLOCK_NODE_TYPES = new Set([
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

export function isAddressableBlockType(type: string): boolean {
  return ADDRESSABLE_BLOCK_TYPES.has(type)
}

const BLOCK_CONTAINER_NODE_TYPES = new Set([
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

const INLINE_NODE_TYPES = new Set(['text', 'hardBreak', 'inlineMath', 'mention'])

const NON_EMPTY_BLOCK_CONTAINERS = new Set([
  'blockquote',
  'listItem',
  'taskItem',
  'tableCell',
  'tableHeader',
  'column',
  'slideCell',
])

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
function repairLegacyContainerNode(node: EditorNode, depth = 0): EditorNode {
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
      const kids = inner ? parseMarkdownBlocks(inner).doc.content : [{ type: 'paragraph' }]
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
          const parsed = parseMarkdownBlocks(sourceText).doc.content.find((n) => n.type === 'table')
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
      const parsed = parseMarkdownBlocks(rawMd).doc.content.find((n) => n.type === 'slide')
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
 * Quote-aware attribute scanner for `{key="val with \" and }" key2=bare}`.
 * Never breaks on escaped quotes or braces inside quoted strings.
 */
export function parseFenceAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  const src = String(raw ?? '')
  let i = 0
  const len = src.length
  while (i < len) {
    while (i < len && /\s/.test(src[i]!)) i += 1
    if (i >= len) break
    const keyStart = i
    while (i < len && /[A-Za-z0-9_-]/.test(src[i]!)) i += 1
    const key = src.slice(keyStart, i)
    if (!key) {
      i += 1
      continue
    }
    while (i < len && /\s/.test(src[i]!)) i += 1
    if (src[i] !== '=') {
      out[key] = 'true'
      continue
    }
    i += 1
    while (i < len && /\s/.test(src[i]!)) i += 1
    if (i >= len) {
      out[key] = ''
      break
    }
    const ch = src[i]!
    if (ch === '"' || ch === "'") {
      const quote = ch
      i += 1
      let val = ''
      while (i < len) {
        const c = src[i]!
        if (c === '\\' && i + 1 < len) {
          const next = src[i + 1]!
          if (next === 'n') val += '\n'
          else if (next === 'r') val += '\r'
          else if (next === 't') val += '\t'
          else val += next
          i += 2
          continue
        }
        if (c === quote) {
          i += 1
          break
        }
        val += c
        i += 1
      }
      out[key] = val
    } else {
      const valStart = i
      while (i < len && !/\s/.test(src[i]!)) i += 1
      out[key] = src.slice(valStart, i)
    }
  }
  return out
}

export type ParsedFenceOpen = {
  colons: number
  name: string
  header: string
  trailingStampId: string
}

/**
 * Parse a fence opener line such as `:::editorBlock {kind=sandbox title="a } b"}` or `::::code {lang=ts id=ab12cd34}`.
 * Uses a quote-aware brace scanner so `}` inside quoted attributes never truncates the header.
 */
export function parseFenceOpenLine(line: string): ParsedFenceOpen | null {
  const m = /^(:{3,})([a-zA-Z][\w-]*)(.*)$/.exec(line)
  if (!m) return null
  const colons = m[1]!.length
  const name = m[2]!
  let rest = (m[3] ?? '').trim()
  let header = ''
  if (rest.startsWith('{')) {
    let quote: string | null = null
    let closeAt = -1
    for (let i = 1; i < rest.length; i += 1) {
      const ch = rest[i]!
      if (quote) {
        if (ch === '\\') {
          i += 1
          continue
        }
        if (ch === quote) quote = null
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        continue
      }
      if (ch === '}') {
        closeAt = i
        break
      }
    }
    if (closeAt < 0) return null
    header = rest.slice(1, closeAt)
    rest = rest.slice(closeAt + 1).trim()
  }
  let trailingStampId = ''
  if (rest) {
    const comment = /^<!--(.*?)-->$/.exec(rest)
    if (!comment) return null
    const stamp = /^\s*biu:([a-z0-9]{6,32})\s*$/i.exec(comment[1] ?? '')
    if (stamp) trailingStampId = stamp[1]!
  }
  return { colons, name, header, trailingStampId }
}

export function matchFenceCloseLine(line: string, minColons = 3): number {
  const m = /^(:{3,})\s*(?:<!--.*?-->\s*)?$/.exec(line)
  if (!m) return 0
  return m[1]!.length >= minColons ? m[1]!.length : 0
}

/**
 * CommonMark / remark-directive standard: choose a colon fence strictly longer
 * than any leading colon run in `body`, minimum `minLen` (default 3).
 */
export function fenceMarkerForBody(body: string, minLen = 3): string {
  let maxRun = 0
  const lines = String(body ?? '').split('\n')
  for (const line of lines) {
    const m = /^(:+)/.exec(line.trimStart())
    if (m && m[1]!.length > maxRun) maxRun = m[1]!.length
  }
  return ':'.repeat(Math.max(minLen, maxRun >= minLen ? maxRun + 1 : minLen))
}

function parseFenceSize(raw: string): string | number | undefined {
  const value = raw.trim()
  if (!value) return undefined
  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(Number(value))
  if (/^\d+(\.\d+)?(px|%|vh|vw|em|rem)$/i.test(value)) return value
  return undefined
}

function formatFenceSize(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return String(Math.round(value))
  if (typeof value === 'string') {
    const parsed = parseFenceSize(value)
    return parsed == null ? undefined : String(parsed)
  }
  return undefined
}

export function parseEditorBlockMeta(raw: string): {
  kind: string
  plugin: string
  id: string
  extras: Record<string, unknown>
} {
  const attrs = parseFenceAttrs(raw)
  const kindRaw = attrs.kind ?? ''
  const kind = /^[a-z0-9-]+$/i.test(kindRaw) ? kindRaw : 'card'
  const pluginRaw = attrs.plugin ?? ''
  const plugin = /^[a-z][a-z0-9-]*$/i.test(pluginRaw) ? pluginRaw : ''
  const idRaw = attrs.id ?? ''
  const id = isEditorBlockId(idRaw) ? idRaw.trim() : ''
  const extras: Record<string, unknown> = {}
  if (attrs.title !== undefined && attrs.title.trim()) extras.title = attrs.title.trim()
  if (attrs.deck !== undefined && /^(true|false|1|0)$/i.test(attrs.deck.trim())) {
    extras.deck = /^(true|1)$/i.test(attrs.deck.trim())
  }
  if (attrs.width !== undefined) {
    const parsed = parseFenceSize(attrs.width)
    if (parsed != null) extras.width = parsed
  }
  if (attrs.height !== undefined) {
    const parsed = parseFenceSize(attrs.height)
    if (parsed != null) extras.height = parsed
  }
  return { kind, plugin, id, extras }
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const data = JSON.parse(trimmed) as unknown
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    return data as Record<string, unknown>
  } catch {
    return null
  }
}

export function parseEditorBlockData(kind: string, raw: string, extras: Record<string, unknown> = {}): Record<string, unknown> {
  const json = parseJsonObject(raw)
  if (VIDEO_KINDS.has(kind)) {
    if (json) {
      const script = typeof json.script === 'string' ? json.script : raw.trim()
      return { ...json, ...extras, script }
    }
    return { ...extras, script: raw.trim() }
  }
  if (kind === SANDBOX_KIND) {
    if (json) {
      const file = typeof json.file === 'string' ? json.file.trim() : ''
      if (file) {
        const rest = { ...json }
        delete rest.html
        delete rest.source
        return { ...rest, ...extras, file }
      }
      const source = typeof json.source === 'string' ? json.source : typeof json.html === 'string' ? json.html : ''
      const rest = { ...json }
      delete rest.html
      delete rest.file
      return { ...rest, ...extras, source }
    }
    return { ...extras, source: raw.trim() }
  }
  if (json) return { ...json, ...extras }
  if (HTML_KINDS.has(kind)) return { ...extras, html: raw.trim() }
  return { ...extras }
}

function formatMetaHeader(kind: string, plugin: string, extras: string[], id = '') {
  const parts = [`kind=${kind}`]
  if (plugin) parts.push(`plugin=${plugin}`)
  if (id) parts.push(`id=${id}`)
  parts.push(...extras)
  return `{${parts.join(' ')}}`
}

function fenceAttrExtras(data: Record<string, unknown>) {
  const extras: string[] = []
  const title = typeof data.title === 'string' ? data.title.trim() : ''
  if (title) extras.push(`title=${JSON.stringify(title)}`)
  if (typeof data.deck === 'boolean') extras.push(`deck=${data.deck}`)
  const width = formatFenceSize(data.width)
  if (width) extras.push(`width=${width}`)
  const height = formatFenceSize(data.height)
  if (height) extras.push(`height=${height}`)
  return extras
}

export function formatEditorBlockFence(kind: string, plugin: string, data: Record<string, unknown>, id = ''): string {
  const body = { ...data }
  delete body.cloneFrom
  delete body.cloneDataFrom
  if (kind === SANDBOX_KIND) {
    delete body.deck
    const extras = fenceAttrExtras(body)
    const file = typeof body.file === 'string' ? body.file.trim() : ''
    if (file) {
      const rest: Record<string, unknown> = { ...body, file }
      delete rest.title
      delete rest.width
      delete rest.height
      delete rest.html
      delete rest.source
      const dataFile = typeof rest.dataFile === 'string' ? rest.dataFile.trim() : ''
      if (dataFile) rest.dataFile = dataFile
      else delete rest.dataFile
      const inner = JSON.stringify(rest, null, 2)
      const marker = fenceMarkerForBody(inner, 3)
      return `${marker}editorBlock ${formatMetaHeader(kind, plugin, extras, id)}\n${inner}\n${marker}`
    }
    const source = typeof body.source === 'string' ? body.source : typeof body.html === 'string' ? body.html : ''
    const marker = fenceMarkerForBody(source, 3)
    return `${marker}editorBlock ${formatMetaHeader(kind, plugin, extras, id)}\n${source}\n${marker}`
  }
  if (HTML_KINDS.has(kind)) {
    const extras = fenceAttrExtras(body)
    const file = typeof body.file === 'string' ? body.file.trim() : ''
    if (file) {
      const rest: Record<string, unknown> = { ...body, file }
      delete rest.title
      delete rest.width
      delete rest.height
      delete rest.deck
      delete rest.html
      const inner = JSON.stringify(rest, null, 2)
      const marker = fenceMarkerForBody(inner, 3)
      return `${marker}editorBlock ${formatMetaHeader(kind, plugin, extras, id)}\n${inner}\n${marker}`
    }
    const html = typeof body.html === 'string' ? body.html : ''
    const marker = fenceMarkerForBody(html, 3)
    return `${marker}editorBlock ${formatMetaHeader(kind, plugin, extras, id)}\n${html}\n${marker}`
  }
  if (VIDEO_KINDS.has(kind)) {
    const extras = fenceAttrExtras(body)
    const script = typeof body.script === 'string' ? body.script.trim() : ''
    const marker = fenceMarkerForBody(script, 3)
    return `${marker}editorBlock ${formatMetaHeader(kind, plugin, extras, id)}\n${script}\n${marker}`
  }
  const inner = JSON.stringify(body, null, 2)
  const marker = fenceMarkerForBody(inner, 3)
  const meta = formatMetaHeader(kind, plugin, [], id)
  return `${marker}editorBlock ${meta}\n${inner}\n${marker}`
}

const IMMEDIATE_OUTER_RE = /^(?::{3,}(?:(?:editorBlock|pageBlock|cell|slide|table|row|th|td|code)\b|\s*(?:<!--.*?-->\s*)?$)|`{3,}|~{3,})/

/**
 * Determine whether a closing `:::` line at `afterClosePos` is a real outer close
 * for legacy 3-colon fences:
 * - Immediate EOF or blank line -> ALWAYS closes (never swallows following paragraphs!)
 * - Immediate outer fence (`:::`, ```` ``` ````, `~~~`) -> ALWAYS closes
 * - Otherwise (e.g., `<timeline>\n:::\n<track />\n</timeline>` where `<track />` sits
 *   directly on the next line with no blank line) -> treated as body content if a later close exists.
 */
function legacyCloseImmediateBoundary(src: string, afterClosePos: number): boolean {
  if (afterClosePos >= src.length) return true
  const nextNl = src.indexOf('\n', afterClosePos)
  const nextLine = nextNl < 0 ? src.slice(afterClosePos) : src.slice(afterClosePos, nextNl)
  if (!nextLine.trim()) return true
  return IMMEDIATE_OUTER_RE.test(nextLine)
}

/**
 * Single authoritative block-fence consumer shared by host and web.
 * O(block length) scan.
 * - Variable-length fences (4+ colons): strictly unambiguous CommonMark close (`^:{L,}\s*$`).
 * - Legacy 3-colon fences: closes immediately at EOF / blank line / outer fence, avoiding
 *   both paragraph-swallowing and premature close on inline `:::` inside `<timeline>` scripts.
 */
export function takeEditorBlockFence(src: string): { raw: string; header: string; body: string; colons: number } | null {
  const len = src.length
  const firstNl = src.indexOf('\n')
  const firstLine = firstNl < 0 ? src : src.slice(0, firstNl)
  const open = parseFenceOpenLine(firstLine)
  if (!open || (open.name !== 'editorBlock' && open.name !== 'pageBlock') || firstNl < 0) return null

  const bodyStart = firstNl + 1
  let pos = bodyStart
  let fallbackCloseStart = -1
  let fallbackCloseEnd = -1

  while (pos <= len) {
    const nl = src.indexOf('\n', pos)
    const lineEnd = nl < 0 ? len : nl
    const line = src.slice(pos, lineEnd)
    const closeColons = matchFenceCloseLine(line, open.colons)
    if (closeColons > 0) {
      const afterPos = nl < 0 ? len : nl + 1
      if (open.colons >= 4 || legacyCloseImmediateBoundary(src, afterPos)) {
        return {
          raw: src.slice(0, lineEnd),
          header: open.header,
          body: pos > bodyStart ? src.slice(bodyStart, pos - 1) : '',
          colons: open.colons,
        }
      }
      fallbackCloseStart = pos
      fallbackCloseEnd = lineEnd
    }
    if (nl < 0) break
    pos = nl + 1
  }

  if (fallbackCloseStart < 0) return null
  return {
    raw: src.slice(0, fallbackCloseEnd),
    header: open.header,
    body: fallbackCloseStart > bodyStart ? src.slice(bodyStart, fallbackCloseStart - 1) : '',
    colons: open.colons,
  }
}

/**
 * Single authoritative scanner for all real `:::editorBlock` / `:::pageBlock` fences in a Markdown string.
 * Properly skips outer code fences (```` ``` ````, `~~~`, `:::+code`), handles variable-length fences,
 * and handles quote-escaped header attributes.
 */
export function scanEditorBlockFences(markdown: string): EditorBlockFence[] {
  const src = String(markdown ?? '')
  const out: EditorBlockFence[] = []
  const len = src.length
  let pos = 0
  let codeFence: { char: '`' | '~' | ':'; len: number } | null = null

  while (pos < len) {
    const nl = src.indexOf('\n', pos)
    const lineEnd = nl < 0 ? len : nl
    const line = src.slice(pos, lineEnd)
    const trimmed = line.trimStart()

    if (codeFence) {
      if (codeFence.char === ':') {
        const closeColons = matchFenceCloseLine(line, codeFence.len)
        const afterPos = nl < 0 ? len : nl + 1
        if (closeColons > 0 && (codeFence.len >= 4 || legacyCloseImmediateBoundary(src, afterPos))) {
          codeFence = null
        }
      } else {
        const re = codeFence.char === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/
        const close = re.exec(trimmed)
        if (close && close[1]!.length >= codeFence.len) {
          codeFence = null
        }
      }
      if (nl < 0) break
      pos = nl + 1
      continue
    }

    const tickOpen = /^(`{3,}|~{3,})/.exec(trimmed)
    if (tickOpen) {
      codeFence = { char: tickOpen[1]![0] as '`' | '~', len: tickOpen[1]!.length }
      if (nl < 0) break
      pos = nl + 1
      continue
    }

    const fenceOpen = parseFenceOpenLine(line)
    if (fenceOpen) {
      if (fenceOpen.name === 'code') {
        codeFence = { char: ':', len: fenceOpen.colons }
        if (nl < 0) break
        pos = nl + 1
        continue
      }
      if (fenceOpen.name === 'editorBlock' || fenceOpen.name === 'pageBlock') {
        const taken = takeEditorBlockFence(src.slice(pos))
        if (taken) {
          const meta = parseEditorBlockMeta(taken.header)
          out.push({
            id: meta.id,
            kind: meta.kind,
            plugin: meta.plugin,
            extras: meta.extras,
            body: taken.body,
            start: pos,
            end: pos + taken.raw.length,
            raw: taken.raw,
            colons: taken.colons,
          })
          pos += taken.raw.length
          if (pos < len && src[pos] === '\n') pos += 1
          continue
        }
      }
    }

    if (nl < 0) break
    pos = nl + 1
  }

  return out
}

const ASSET_PTR_KEYS = new Set(['file', 'dataFile', 'src', 'href', 'bgm', 'poster', 'cover', 'url', 'audio', 'video', 'image'])

/**
 * Recursively collect EVERY asset name referenced inside an arbitrary block data object.
 * Unlike the old hardcoded plugin registry, this automatically protects 3rd-party plugin blocks from GC!
 */
export function collectBlockDataAssetNames(kind: string, plugin: string, data: unknown): Set<string> {
  const out = new Set<string>(assetNamesFromBlock(kind, plugin, data))
  const walk = (value: unknown, keyHint = '') => {
    if (value == null) return
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed) return
      const direct = assetNameFromUrl(trimmed)
      if (direct) out.add(direct)
      else if (ASSET_PTR_KEYS.has(keyHint) && isAssetFileName(trimmed)) out.add(trimmed)
      for (const name of assetNamesFromMarkdown(trimmed)) out.add(name)
      for (const name of assetNamesFromHtml(trimmed)) out.add(name)
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          walk(JSON.parse(trimmed) as unknown)
        } catch {
          /* not JSON */
        }
      }
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, keyHint)
      return
    }
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        walk(v, k)
      }
    }
  }
  walk(data)
  return out
}

/**
 * Extract all asset references directly from a canonical EditorDoc AST (zero regex over full doc!).
 * Returns both document-level `contentAssets` and per-block `blockAssets`.
 */
export function extractDocAssets(doc: EditorDoc): {
  contentAssets: Set<string>
  blockAssets: Array<{ blockId: string; names: string[] }>
} {
  const contentAssets = new Set<string>()
  const blockAssets: Array<{ blockId: string; names: string[] }> = []

  const walk = (node: EditorNode) => {
    if (node.type === 'image') {
      const src = typeof node.attrs?.src === 'string' ? node.attrs.src : ''
      const name = assetNameFromUrl(src)
      if (name) contentAssets.add(name)
    }
    if (node.type === 'editorBlock') {
      const blockId = editorNodeBlockId(node)
      const kind = String(node.attrs?.kind ?? 'card')
      const plugin = String(node.attrs?.plugin ?? '')
      const data = node.attrs?.data && typeof node.attrs.data === 'object' ? node.attrs.data : {}
      const names = [...collectBlockDataAssetNames(kind, plugin, data)].sort()
      for (const n of names) contentAssets.add(n)
      if (blockId && names.length) blockAssets.push({ blockId, names })
    }
    if (Array.isArray(node.marks)) {
      for (const mark of node.marks) {
        if (mark.type === 'link' && typeof mark.attrs?.href === 'string') {
          const name = assetNameFromUrl(mark.attrs.href)
          if (name) contentAssets.add(name)
        }
      }
    }
    if (typeof node.text === 'string' && node.text.includes('/api/')) {
      for (const name of assetNamesFromMarkdown(node.text)) contentAssets.add(name)
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child)
    }
  }

  for (const child of doc.content) walk(child)
  return { contentAssets, blockAssets }
}

/**
 * Extract every `editorBlock` (including nested inside tables/slides) directly from an EditorDoc AST.
 */
export function extractDocEditorBlocks(doc: EditorDoc): ExtractedEditorBlock[] {
  const out: ExtractedEditorBlock[] = []
  const seen = new Set<string>()
  const walk = (node: EditorNode) => {
    if (node.type === 'editorBlock') {
      const blockId = editorNodeBlockId(node)
      if (blockId && !seen.has(blockId)) {
        seen.add(blockId)
        const kind = String(node.attrs?.kind ?? 'card')
        const plugin = String(node.attrs?.plugin ?? '')
        const data =
          node.attrs?.data && typeof node.attrs.data === 'object' && !Array.isArray(node.attrs.data)
            ? (node.attrs.data as Record<string, unknown>)
            : {}
        const assets = [...collectBlockDataAssetNames(kind, plugin, data)].sort()
        out.push({ blockId, kind, plugin, data, assets })
      }
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child)
    }
  }
  for (const child of doc.content) walk(child)
  return out
}

export function extractNodePlainText(node: EditorNode | null | undefined): string {
  if (!node || typeof node !== 'object') return ''
  if (typeof node.text === 'string') return node.text
  if (node.type === 'hardBreak') return '\n'
  if (node.type === 'inlineMath' || node.type === 'blockMath') return String(node.attrs?.latex ?? '')
  if (node.type === 'image') return String(node.attrs?.alt ?? '')
  if (node.type === 'mention') return String(node.attrs?.label ?? node.attrs?.id ?? '')
  if (node.type === 'editorBlock') {
    const data = node.attrs?.data as Record<string, unknown> | undefined
    return String(data?.title ?? node.attrs?.kind ?? '')
  }
  if (!Array.isArray(node.content)) return ''
  const sep =
    node.type === 'doc' ||
    node.type === 'blockquote' ||
    node.type === 'bulletList' ||
    node.type === 'orderedList' ||
    node.type === 'taskList' ||
    node.type === 'listItem' ||
    node.type === 'taskItem' ||
    node.type === 'table' ||
    node.type === 'tableCell' ||
    node.type === 'tableHeader' ||
    node.type === 'slide' ||
    node.type === 'slideCell' ||
    node.type === 'columns' ||
    node.type === 'column'
      ? '\n'
      : node.type === 'tableRow'
        ? '\t'
        : ''
  return node.content.map((child) => extractNodePlainText(child)).join(sep)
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

/**
 * Lightweight, deterministic host-side parser from Markdown into top-level `EditorDoc` blocks.
 * Used when Markdown arrives from external/Agent `db_content` writes or legacy migration where
 * TipTap's browser DOM isn't running. Preserves every `editorBlock`, `codeBlock`, `heading`,
 * `blockquote`, `bulletList`, `orderedList`, `horizontalRule`, `table`, `slide`, `blockMath`,
 * `image`, and `paragraph` with exact blockIds!
 */
const STAMP_TRAILING_RE = / <!-- biu:([a-z0-9]{6,32}) -->\s*$/i

function stripTrailingStamp(line: string): { line: string; id: string } {
  const m = STAMP_TRAILING_RE.exec(line)
  if (!m) return { line, id: '' }
  return { line: line.slice(0, m.index), id: m[1]! }
}

const INLINE_ESCAPE_RE = /^[\\`*_{}[\]()#+\-.!~$|<>]/
const MENTION_TOKEN_AT_RE = /^\[@((?:\s+\w+=(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))*)\s*\]/
const MENTION_ATTR_RE = /(\w+)=(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/g
const VALID_MENTION_ID_RE = /^(page|block|tag|session)\/\S+$/

function sameEditorMarks(a: readonly EditorMark[] | undefined, b: readonly EditorMark[] | undefined): boolean {
  const al = a?.length ?? 0
  const bl = b?.length ?? 0
  if (al !== bl) return false
  for (let i = 0; i < al; i += 1) {
    if (a![i]!.type !== b![i]!.type) return false
    if (stableNodeJson(a![i]!.attrs ?? null) !== stableNodeJson(b![i]!.attrs ?? null)) return false
  }
  return true
}

function appendInlineText(out: EditorNode[], text: string, marks?: EditorMark[]) {
  if (!text) return
  const cleanMarks = marks && marks.length > 0 ? marks : undefined
  const prev = out[out.length - 1]
  if (prev && prev.type === 'text' && sameEditorMarks(prev.marks, cleanMarks)) {
    prev.text = `${prev.text ?? ''}${text}`
    return
  }
  out.push(cleanMarks ? { type: 'text', text, marks: cleanMarks } : { type: 'text', text })
}

function applyMarkToInlineNodes(nodes: EditorNode[], mark: EditorMark): EditorNode[] {
  return nodes.map((node) => {
    if (node.type !== 'text') return node
    const existing = Array.isArray(node.marks) ? node.marks : []
    if (existing.some((m) => m.type === mark.type)) return node
    return { ...node, marks: [...existing, mark] }
  })
}

function findClosingBackticks(src: string, from: number, tickLen: number): number {
  const len = src.length
  let j = from
  while (j < len) {
    if (src[j] === '`') {
      const start = j
      while (j < len && src[j] === '`') j += 1
      if (j - start === tickLen) return start
    } else {
      j += 1
    }
  }
  return -1
}

function findClosingMathDollar(src: string, openIdx: number): number {
  const len = src.length
  if (openIdx + 1 >= len) return -1
  const first = src[openIdx + 1]!
  if (first === '$' || /\s/.test(first)) return -1
  let j = openIdx + 1
  while (j < len) {
    const ch = src[j]!
    if (ch === '\n') return -1
    if (ch === '\\') {
      j += 2
      continue
    }
    if (ch === '$') {
      if (j > openIdx + 1 && !/\s/.test(src[j - 1]!) && src[j + 1] !== '$' && !/[0-9]/.test(src[j + 1] ?? '')) {
        return j
      }
      return -1
    }
    j += 1
  }
  return -1
}

function findClosingBracket(src: string, openIdx: number): number {
  const len = src.length
  let depth = 1
  let j = openIdx + 1
  while (j < len) {
    const ch = src[j]!
    if (ch === '\\') {
      j += 2
      continue
    }
    if (ch === '`') {
      let end = j
      while (end < len && src[end] === '`') end += 1
      const tickLen = end - j
      const close = findClosingBackticks(src, end, tickLen)
      if (close >= 0) {
        j = close + tickLen
        continue
      }
      j = end
      continue
    }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return j
    }
    j += 1
  }
  return -1
}

function parseParenTarget(src: string, openParenIdx: number): { href: string; title?: string; endIdx: number } | null {
  const len = src.length
  if (src[openParenIdx] !== '(') return null
  let j = openParenIdx + 1
  while (j < len && (src[j] === ' ' || src[j] === '\t')) j += 1
  if (j >= len) return null

  let href = ''
  if (src[j] === '<') {
    j += 1
    const start = j
    while (j < len && src[j] !== '>' && src[j] !== '\n') {
      if (src[j] === '\\' && j + 1 < len) {
        j += 2
        continue
      }
      j += 1
    }
    if (j >= len || src[j] !== '>') return null
    href = src.slice(start, j).trim()
    j += 1
  } else {
    const start = j
    let parenDepth = 0
    while (j < len) {
      const ch = src[j]!
      if (ch === '\\' && j + 1 < len) {
        j += 2
        continue
      }
      if (ch === '(') {
        parenDepth += 1
        j += 1
        continue
      }
      if (ch === ')') {
        if (parenDepth === 0) break
        parenDepth -= 1
        j += 1
        continue
      }
      if (/\s/.test(ch)) break
      j += 1
    }
    href = src.slice(start, j).trim()
  }

  while (j < len && (src[j] === ' ' || src[j] === '\t')) j += 1
  let title: string | undefined
  if (j < len && (src[j] === '"' || src[j] === "'")) {
    const quote = src[j]!
    j += 1
    let buf = ''
    while (j < len && src[j] !== quote && src[j] !== '\n') {
      if (src[j] === '\\' && j + 1 < len) {
        buf += src[j + 1]!
        j += 2
        continue
      }
      buf += src[j]!
      j += 1
    }
    if (j >= len || src[j] !== quote) return null
    j += 1
    title = buf
    while (j < len && (src[j] === ' ' || src[j] === '\t')) j += 1
  }

  if (j >= len || src[j] !== ')') return null
  if (!href) return null
  return title !== undefined ? { href, title, endIdx: j + 1 } : { href, endIdx: j + 1 }
}

function findClosingInlineDelim(src: string, from: number, ch: '*' | '_' | '~', count: number): number {
  const len = src.length
  let j = from
  let innerSingleOpen = false
  let innerDoubleOpen = false

  while (j < len) {
    const c = src[j]!
    if (c === '\\') {
      j += 2
      continue
    }
    if (c === '`') {
      let end = j
      while (end < len && src[end] === '`') end += 1
      const tickLen = end - j
      const close = findClosingBackticks(src, end, tickLen)
      j = close >= 0 ? close + tickLen : end
      continue
    }
    if (c === '$' && src[j + 1] !== '$') {
      const close = findClosingMathDollar(src, j)
      if (close >= 0) {
        j = close + 1
        continue
      }
    }
    if (c === ch) {
      const runStart = j
      while (j < len && src[j] === ch) j += 1
      const runLen = j - runStart
      const prevChar = src[runStart - 1]
      const nextChar = src[j]
      const canCloseHere =
        runStart > from &&
        Boolean(prevChar) &&
        !/\s/.test(prevChar!) &&
        (ch !== '_' || !/[A-Za-z0-9]/.test(nextChar ?? ''))

      if (ch === '~') {
        if (runLen >= count && canCloseHere) return runStart
        continue
      }

      if (count === 3) {
        if (runLen >= 3 && canCloseHere) return runStart + (runLen - 3)
        continue
      }

      if (count === 2) {
        if (runLen === 1) {
          if (!innerSingleOpen) {
            if (
              Boolean(nextChar) &&
              !/\s/.test(nextChar!) &&
              (ch !== '_' || !/[A-Za-z0-9]/.test(prevChar ?? ''))
            ) {
              innerSingleOpen = true
            }
          } else if (canCloseHere) {
            innerSingleOpen = false
          }
          continue
        }
        if (runLen === 2) {
          if (canCloseHere && !innerSingleOpen) return runStart
          continue
        }
        if (runLen >= 3 && canCloseHere) {
          return innerSingleOpen ? runStart + (runLen - 2) : runStart
        }
        continue
      }

      // count === 1
      if (runLen === 2) {
        if (!innerDoubleOpen) {
          if (
            Boolean(nextChar) &&
            !/\s/.test(nextChar!) &&
            (ch !== '_' || !/[A-Za-z0-9]/.test(prevChar ?? ''))
          ) {
            innerDoubleOpen = true
          }
        } else if (canCloseHere) {
          innerDoubleOpen = false
        }
        continue
      }
      if (runLen === 1) {
        if (canCloseHere && !innerDoubleOpen) return runStart
        continue
      }
      if (runLen >= 3 && canCloseHere) {
        return innerDoubleOpen ? runStart + (runLen - 1) : runStart
      }
      continue
    }
    j += 1
  }
  return -1
}

export function parseInlineMarkdownToNodes(raw: string): EditorNode[] {
  if (!raw) return []
  const src = String(raw)
  const len = src.length
  const out: EditorNode[] = []
  let i = 0

  while (i < len) {
    const ch = src[i]!

    // 1. Backslash escape or trailing backslash hard break
    if (ch === '\\' && i + 1 < len) {
      const next = src[i + 1]!
      if (next === '\n') {
        out.push({ type: 'hardBreak' })
        i += 2
        continue
      }
      if (INLINE_ESCAPE_RE.test(next)) {
        appendInlineText(out, next)
        i += 2
        continue
      }
    }

    // 2. Hard break (\n inside inline text)
    if (ch === '\n') {
      const prev = out[out.length - 1]
      if (prev && prev.type === 'text' && (!prev.marks || prev.marks.length === 0) && typeof prev.text === 'string') {
        if (/ {2,}$/.test(prev.text)) {
          prev.text = prev.text.replace(/ {2,}$/, '')
          if (!prev.text) out.pop()
        }
      }
      out.push({ type: 'hardBreak' })
      i += 1
      continue
    }

    // 3. Inline code (`...`, ``...``, etc.) — no inner formatting parsed
    if (ch === '`') {
      let end = i
      while (end < len && src[end] === '`') end += 1
      const tickLen = end - i
      const close = findClosingBackticks(src, end, tickLen)
      if (close >= 0) {
        let code = src.slice(end, close)
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) {
          code = code.slice(1, -1)
        }
        if (code.length > 0) {
          appendInlineText(out, code, [{ type: 'code' }])
        } else {
          appendInlineText(out, src.slice(i, close + tickLen))
        }
        i = close + tickLen
        continue
      }
      appendInlineText(out, src.slice(i, end))
      i = end
      continue
    }

    // 4. Inline math ($latex$) — skips $$ and currency like $100
    if (ch === '$' && src[i + 1] !== '$') {
      const close = findClosingMathDollar(src, i)
      if (close >= 0) {
        const latex = src.slice(i + 1, close)
        out.push({ type: 'inlineMath', attrs: { latex } })
        i = close + 1
        continue
      }
    }

    // 5. BIU mention token [@ id="page/..." label="..."]
    if (ch === '[' && src[i + 1] === '@') {
      const m = MENTION_TOKEN_AT_RE.exec(src.slice(i))
      if (m) {
        const attrs: Record<string, string> = {}
        MENTION_ATTR_RE.lastIndex = 0
        let am: RegExpExecArray | null
        while ((am = MENTION_ATTR_RE.exec(m[1] ?? ''))) {
          attrs[am[1]!] = (am[2] ?? am[3] ?? '').replace(/\\(["'\\])/g, '$1')
        }
        const mentionId = (attrs.id ?? '').trim()
        if (VALID_MENTION_ID_RE.test(mentionId)) {
          const label = (attrs.label ?? '').trim()
          out.push({
            type: 'mention',
            attrs: label ? { id: mentionId, label } : { id: mentionId },
          })
          i += m[0].length
          continue
        }
      }
    }

    // 6. Inline image ![alt](src)
    if (ch === '!' && src[i + 1] === '[') {
      const closeBracket = findClosingBracket(src, i + 1)
      if (closeBracket >= 0 && src[closeBracket + 1] === '(') {
        const target = parseParenTarget(src, closeBracket + 1)
        if (target) {
          const alt = src.slice(i + 2, closeBracket)
          out.push({
            type: 'image',
            attrs: target.title !== undefined
              ? { src: target.href, alt, title: target.title }
              : { src: target.href, alt },
          })
          i = target.endIdx
          continue
        }
      }
    }

    // 7. Inline link [text](href) (or serialized BIU mention [label](page|block|tag|session/...))
    if (ch === '[') {
      const closeBracket = findClosingBracket(src, i)
      if (closeBracket >= 0 && src[closeBracket + 1] === '(') {
        const target = parseParenTarget(src, closeBracket + 1)
        if (target) {
          const linkText = src.slice(i + 1, closeBracket)
          if (VALID_MENTION_ID_RE.test(target.href)) {
            out.push({
              type: 'mention',
              attrs: linkText ? { id: target.href, label: linkText } : { id: target.href },
            })
            i = target.endIdx
            continue
          }
          const inner = parseInlineMarkdownToNodes(linkText)
          const linkMark: EditorMark = { type: 'link', attrs: { href: target.href } }
          for (const node of applyMarkToInlineNodes(inner, linkMark)) {
            if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
            else out.push(node)
          }
          i = target.endIdx
          continue
        }
      }
    }

    // 8. Strikethrough ~~...~~
    if (ch === '~' && src[i + 1] === '~' && src[i + 2] !== '~' && src[i + 2] !== undefined && !/\s/.test(src[i + 2]!)) {
      const close = findClosingInlineDelim(src, i + 2, '~', 2)
      if (close >= 0) {
        const inner = parseInlineMarkdownToNodes(src.slice(i + 2, close))
        for (const node of applyMarkToInlineNodes(inner, { type: 'strike' })) {
          if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
          else out.push(node)
        }
        i = close + 2
        continue
      }
    }

    // 9. Emphasis & Strong (* / ** / *** and _ / __ / ___)
    if (ch === '*' || ch === '_') {
      let runEnd = i
      while (runEnd < len && src[runEnd] === ch) runEnd += 1
      const runLen = runEnd - i
      const prevChar = src[i - 1]
      const nextChar = src[runEnd]
      const canOpen =
        runLen <= 3 &&
        Boolean(nextChar) &&
        !/\s/.test(nextChar!) &&
        (ch !== '_' || !/[A-Za-z0-9]/.test(prevChar ?? ''))

      if (canOpen) {
        if (runLen === 3) {
          const close3 = findClosingInlineDelim(src, i + 3, ch, 3)
          if (close3 >= 0) {
            const inner = parseInlineMarkdownToNodes(src.slice(i + 3, close3))
            const marked = applyMarkToInlineNodes(applyMarkToInlineNodes(inner, { type: 'italic' }), { type: 'bold' })
            for (const node of marked) {
              if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
              else out.push(node)
            }
            i = close3 + 3
            continue
          }
          // Try outer ** (e.g. ***italic* bold**), then outer * (e.g. ***bold** italic*)
          const close2 = findClosingInlineDelim(src, i + 2, ch, 2)
          if (close2 >= 0) {
            const inner = parseInlineMarkdownToNodes(src.slice(i + 2, close2))
            for (const node of applyMarkToInlineNodes(inner, { type: 'bold' })) {
              if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
              else out.push(node)
            }
            i = close2 + 2
            continue
          }
          const close1 = findClosingInlineDelim(src, i + 1, ch, 1)
          if (close1 >= 0) {
            const inner = parseInlineMarkdownToNodes(src.slice(i + 1, close1))
            for (const node of applyMarkToInlineNodes(inner, { type: 'italic' })) {
              if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
              else out.push(node)
            }
            i = close1 + 1
            continue
          }
        } else if (runLen === 2) {
          const close2 = findClosingInlineDelim(src, i + 2, ch, 2)
          if (close2 >= 0) {
            const inner = parseInlineMarkdownToNodes(src.slice(i + 2, close2))
            for (const node of applyMarkToInlineNodes(inner, { type: 'bold' })) {
              if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
              else out.push(node)
            }
            i = close2 + 2
            continue
          }
        } else if (runLen === 1) {
          const close1 = findClosingInlineDelim(src, i + 1, ch, 1)
          if (close1 >= 0) {
            const inner = parseInlineMarkdownToNodes(src.slice(i + 1, close1))
            for (const node of applyMarkToInlineNodes(inner, { type: 'italic' })) {
              if (node.type === 'text') appendInlineText(out, node.text ?? '', node.marks)
              else out.push(node)
            }
            i = close1 + 1
            continue
          }
        }
      }

      appendInlineText(out, src.slice(i, runEnd))
      i = runEnd
      continue
    }

    // 10. Plain text run up to next special inline character
    const textStart = i
    i += 1
    while (i < len) {
      const next = src[i]!
      if (
        next === '\\' ||
        next === '\n' ||
        next === '`' ||
        next === '$' ||
        next === '!' ||
        next === '[' ||
        next === '~' ||
        next === '*' ||
        next === '_'
      ) {
        break
      }
      i += 1
    }
    appendInlineText(out, src.slice(textStart, i))
  }

  return out
}

function normalizeColumnRatiosInternal(raw: unknown, count?: number): number[] {
  const parsed: number[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const n = Number(item)
      if (Number.isFinite(n) && n > 0) parsed.push(n)
    }
  } else if (typeof raw === 'string' && raw.trim()) {
    for (const part of raw.split(',')) {
      const n = Number(part.trim())
      if (Number.isFinite(n) && n > 0) parsed.push(n)
    }
  }
  const targetCount = Math.max(2, Math.min(5, Math.round(Number(count ?? (parsed.length || 2)) || 2)))
  const base: number[] = []
  for (let i = 0; i < targetCount; i += 1) {
    base.push(parsed[i] && parsed[i]! > 0 ? parsed[i]! : 1)
  }
  const sum = base.reduce((acc, v) => acc + v, 0) || targetCount
  const clamped = base.map((v) => Math.max(0.2, (v / sum) * targetCount))
  const sum2 = clamped.reduce((acc, v) => acc + v, 0) || targetCount
  return clamped.map((v) => Math.round(((v / sum2) * targetCount) * 100) / 100)
}

function parseGfmRowCells(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed.split('|').map((cell) => cell.trim())
}

function parseGfmAlignments(line: string): Array<'left' | 'center' | 'right' | null> {
  return parseGfmRowCells(line).map((spec) => {
    const s = spec.trim()
    const left = s.startsWith(':')
    const right = s.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    if (left) return 'left'
    return null
  })
}

function parseGfmTableToNode(blockLines: string[]): EditorNode {
  const headerCells = parseGfmRowCells(blockLines[0] ?? '')
  const aligns = parseGfmAlignments(blockLines[1] ?? '')
  const colCount = Math.max(headerCells.length, aligns.length, 1)
  const rows: EditorNode[] = []

  const buildRow = (cells: string[], isHeader: boolean): EditorNode => {
    const rowCells: EditorNode[] = []
    for (let c = 0; c < colCount; c += 1) {
      const text = cells[c] ?? ''
      const align = aligns[c] ?? null
      const attrs: Record<string, unknown> = align ? { align } : {}
      rowCells.push({
        type: isHeader ? 'tableHeader' : 'tableCell',
        attrs,
        content: [{ type: 'paragraph', content: parseInlineMarkdownToNodes(text) }],
      })
    }
    return { type: 'tableRow', attrs: {}, content: rowCells }
  }

  rows.push(buildRow(headerCells, true))
  for (let r = 2; r < blockLines.length; r += 1) {
    rows.push(buildRow(parseGfmRowCells(blockLines[r] ?? ''), false))
  }
  return { type: 'table', attrs: {}, content: rows }
}

function parseCellFenceAttrsHost(raw?: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {}
  const parsed = parseFenceAttrs(raw)
  const out: Record<string, unknown> = {}
  if (parsed.bg) out.background = parsed.bg
  if (parsed.background) out.background = parsed.background
  const align = (parsed.align ?? '').toLowerCase()
  if (align === 'left' || align === 'center' || align === 'right') out.align = align
  const colspan = Number(parsed.colspan)
  if (Number.isFinite(colspan) && colspan > 1) out.colspan = Math.round(colspan)
  const rowspan = Number(parsed.rowspan)
  if (Number.isFinite(rowspan) && rowspan > 1) out.rowspan = Math.round(rowspan)
  return out
}

type ActiveCodeFence = {
  char: '`' | '~' | ':'
  len: number
}

function stepCodeFenceState(
  lines: readonly string[],
  idx: number,
  active: ActiveCodeFence | null,
): { next: ActiveCodeFence | null; consumed: boolean } {
  const line = lines[idx]!
  const trimmed = line.trimStart()

  if (active) {
    if (active.char === ':') {
      const closeColons = matchFenceCloseLine(line, active.len)
      if (closeColons > 0) {
        const afterLine = lines[idx + 1]
        const boundary =
          active.len >= 4 ||
          afterLine === undefined ||
          !afterLine.trim() ||
          IMMEDIATE_OUTER_RE.test(afterLine)
        if (boundary) return { next: null, consumed: true }
      }
      return { next: active, consumed: true }
    }
    const closeRe = active.char === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/
    const cm = closeRe.exec(trimmed)
    if (cm && cm[1]!.length >= active.len) {
      return { next: null, consumed: true }
    }
    return { next: active, consumed: true }
  }

  const tickOpen = /^(`{3,}|~{3,})(.*)$/.exec(trimmed)
  if (tickOpen) {
    const ch = tickOpen[1]![0] as '`' | '~'
    if (ch !== '`' || !(tickOpen[2] ?? '').includes('`')) {
      return { next: { char: ch, len: tickOpen[1]!.length }, consumed: true }
    }
  }

  const colonOpen = parseFenceOpenLine(line)
  if (colonOpen && colonOpen.name === 'code') {
    return { next: { char: ':', len: colonOpen.colons }, consumed: true }
  }

  return { next: null, consumed: false }
}

function parseContainerFenceToNode(
  rootName: 'columns' | 'table' | 'slide',
  header: string,
  innerLines: string[],
): EditorNode {
  const attrs = parseFenceAttrs(header)

  if (rootName === 'slide') {
    const cells: string[] = []
    let curCell: string[] | null = null
    let curCellColons = 3
    let subDepth = 0
    let activeCodeFence: ActiveCodeFence | null = null
    let sawCellFence = false
    for (let i = 0; i < innerLines.length; i += 1) {
      const line = innerLines[i]!
      const fenceStep = stepCodeFenceState(innerLines, i, activeCodeFence)
      if (fenceStep.consumed) {
        activeCodeFence = fenceStep.next
        curCell?.push(line)
        continue
      }
      const glued = /^(:{6,})(cell\b[^\n]*)$/.exec(line)
      if (glued && subDepth === 0) {
        sawCellFence = true
        if (curCell) cells.push(curCell.join('\n').replace(/^\n+|\n+$/g, ''))
        curCell = []
        curCellColons = 3
        continue
      }
      const open = parseFenceOpenLine(line)
      if (open) {
        if (!curCell && open.name === 'cell' && subDepth === 0) {
          sawCellFence = true
          curCell = []
          curCellColons = open.colons
          continue
        }
        if (open.name === 'editorBlock' || open.name === 'pageBlock') {
          const taken = takeEditorBlockFence(innerLines.slice(i).join('\n'))
          if (taken) {
            if (curCell) {
              for (const part of taken.raw.split('\n')) curCell.push(part)
            }
            i += taken.raw.split('\n').length - 1
            continue
          }
        }
        subDepth += 1
        curCell?.push(line)
        continue
      }
      if (matchFenceCloseLine(line, subDepth === 0 ? curCellColons : 3) > 0) {
        if (subDepth > 0) {
          subDepth -= 1
          curCell?.push(line)
          continue
        }
        if (curCell) {
          cells.push(curCell.join('\n').replace(/^\n+|\n+$/g, ''))
          curCell = null
          curCellColons = 3
        }
        continue
      }
      curCell?.push(line)
    }
    if (curCell) cells.push(curCell.join('\n').replace(/^\n+|\n+$/g, ''))

    let cellNodes: EditorNode[]
    if (sawCellFence) {
      cellNodes = (cells.length ? cells : ['']).map((cellMd) => {
        const kids = cellMd.trim() ? parseMarkdownBlocks(cellMd).doc.content : [{ type: 'paragraph' }]
        return { type: 'slideCell', content: kids.length ? kids : [{ type: 'paragraph' }] }
      })
    } else {
      const innerMd = innerLines.join('\n').trim()
      const children = innerMd ? parseMarkdownBlocks(innerMd).doc.content : [{ type: 'paragraph' }]
      cellNodes = [{ type: 'slideCell', content: children.length ? children : [{ type: 'paragraph' }] }]
    }
    return {
      type: 'slide',
      attrs: {
        ...(attrs.layout ? { layout: attrs.layout } : {}),
        ...(attrs.bg ? { bg: attrs.bg } : {}),
        ...(attrs.title ? { title: attrs.title } : {}),
      },
      content: cellNodes,
    }
  }

  if (rootName === 'columns') {
    const cols: string[] = []
    let curCol: string[] | null = null
    let curColColons = 3
    let subDepth = 0
    let activeCodeFence: ActiveCodeFence | null = null
    for (let i = 0; i < innerLines.length; i += 1) {
      const line = innerLines[i]!
      if (curCol) {
        const fenceStep = stepCodeFenceState(innerLines, i, activeCodeFence)
        if (fenceStep.consumed) {
          activeCodeFence = fenceStep.next
          curCol.push(line)
          continue
        }
      }
      const glued = /^(:{6,})(column\b[^\n]*)$/.exec(line)
      if (glued && subDepth === 0) {
        if (curCol) cols.push(curCol.join('\n').replace(/^\n+|\n+$/g, ''))
        curCol = []
        curColColons = 3
        continue
      }
      const open = parseFenceOpenLine(line)
      if (open) {
        if (!curCol && open.name === 'column' && subDepth === 0) {
          curCol = []
          curColColons = open.colons
          continue
        }
        if (curCol && (open.name === 'editorBlock' || open.name === 'pageBlock')) {
          const taken = takeEditorBlockFence(innerLines.slice(i).join('\n'))
          if (taken) {
            for (const part of taken.raw.split('\n')) curCol.push(part)
            i += taken.raw.split('\n').length - 1
            continue
          }
        }
        subDepth += 1
        curCol?.push(line)
        continue
      }
      if (matchFenceCloseLine(line, subDepth === 0 ? curColColons : 3) > 0) {
        if (subDepth > 0) {
          subDepth -= 1
          curCol?.push(line)
          continue
        }
        if (curCol) {
          cols.push(curCol.join('\n').replace(/^\n+|\n+$/g, ''))
          curCol = null
          curColColons = 3
        }
        continue
      }
      curCol?.push(line)
    }
    if (curCol) cols.push(curCol.join('\n').replace(/^\n+|\n+$/g, ''))
    while (cols.length < 2) cols.push('')
    const colNodes: EditorNode[] = cols.slice(0, 5).map((colMd) => {
      const kids = colMd.trim() ? parseMarkdownBlocks(colMd).doc.content : [{ type: 'paragraph' }]
      return { type: 'column', attrs: {}, content: kids.length ? kids : [{ type: 'paragraph' }] }
    })
    const ratios = normalizeColumnRatiosInternal(attrs.ratios, colNodes.length)
    return { type: 'columns', attrs: { ratios }, content: colNodes }
  }

  // rootName === 'table'
  const rows: Array<Array<{ kind: 'th' | 'td'; attrs: Record<string, unknown>; lines: string[] }>> = []
  let curRow: Array<{ kind: 'th' | 'td'; attrs: Record<string, unknown>; lines: string[] }> | null = null
  let curCell: { kind: 'th' | 'td'; attrs: Record<string, unknown>; lines: string[] } | null = null
  let curRowColons = 3
  let curCellColons = 3
  let subDepth = 0
  let activeCodeFence: ActiveCodeFence | null = null

  const ensureRow = () => {
    if (!curRow) {
      curRow = []
      rows.push(curRow)
    }
  }

  for (let i = 0; i < innerLines.length; i += 1) {
    const line = innerLines[i]!
    if (curCell) {
      const fenceStep = stepCodeFenceState(innerLines, i, activeCodeFence)
      if (fenceStep.consumed) {
        activeCodeFence = fenceStep.next
        curCell.lines.push(line)
        continue
      }
    }
    const open = parseFenceOpenLine(line)
    if (open) {
      if (subDepth === 0 && open.name === 'row') {
        curCell = null
        curRow = []
        curRowColons = open.colons
        curCellColons = 3
        rows.push(curRow)
        continue
      }
      if (subDepth === 0 && (open.name === 'th' || open.name === 'td' || open.name === 'cell')) {
        ensureRow()
        curCell = {
          kind: open.name === 'th' ? 'th' : 'td',
          attrs: parseCellFenceAttrsHost(open.header),
          lines: [],
        }
        curCellColons = open.colons
        curRow!.push(curCell)
        continue
      }
      if (curCell && (open.name === 'editorBlock' || open.name === 'pageBlock')) {
        const taken = takeEditorBlockFence(innerLines.slice(i).join('\n'))
        if (taken) {
          for (const part of taken.raw.split('\n')) curCell.lines.push(part)
          i += taken.raw.split('\n').length - 1
          continue
        }
      }
      subDepth += 1
      curCell?.lines.push(line)
      continue
    }
    const minCloseColons = subDepth > 0 ? 3 : curCell ? curCellColons : curRow ? curRowColons : 3
    if (matchFenceCloseLine(line, minCloseColons) > 0) {
      if (subDepth > 0) {
        subDepth -= 1
        curCell?.lines.push(line)
        continue
      }
      if (curCell) {
        curCell = null
        curCellColons = 3
      } else if (curRow) {
        curRow = null
        curRowColons = 3
      }
      continue
    }
    curCell?.lines.push(line)
  }

  const rowNodes: EditorNode[] = rows
    .filter((r) => r.length > 0)
    .map((cells) => ({
      type: 'tableRow',
      attrs: {},
      content: cells.map((cell) => {
        const md = cell.lines.join('\n').trim()
        const kids = md ? parseMarkdownBlocks(md).doc.content : [{ type: 'paragraph' }]
        return {
          type: cell.kind === 'th' ? 'tableHeader' : 'tableCell',
          attrs: cell.attrs,
          content: kids.length ? kids : [{ type: 'paragraph' }],
        }
      }),
    }))

  return {
    type: 'table',
    attrs: {},
    content: rowNodes.length
      ? rowNodes
      : [{ type: 'tableRow', attrs: {}, content: [{ type: 'tableCell', attrs: {}, content: [{ type: 'paragraph' }] }] }],
  }
}

export function parseMarkdownBlocks(rawMarkdown: string): { doc: EditorDoc; rawBlocks: Map<string, string> } {
  const src = String(rawMarkdown ?? '').replace(/\r\n/g, '\n')
  if (!src) return { doc: { type: 'doc', content: [] }, rawBlocks: new Map() }
  const content: EditorNode[] = []
  const rawBlocks = new Map<string, string>()
  const seen = new Set<string>()

  const claimId = (preferred?: string) => {
    const clean = isEditorBlockId(preferred) ? preferred.trim() : ''
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      return clean
    }
    let id = createEditorBlockId()
    while (seen.has(id)) id = createEditorBlockId()
    seen.add(id)
    return id
  }

  const pushNode = (node: EditorNode, raw: string, preferredId?: string) => {
    const id = claimId(preferredId || editorNodeBlockId(node))
    const stamped = setEditorNodeBlockId(node, id)
    content.push(stamped)
    rawBlocks.set(id, raw)
  }

  const lines = src.split('\n')
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      i += 1
      continue
    }

    // 1. Custom :::+ fences (editorBlock, pageBlock, code, table, slide)
    const fenceOpen = parseFenceOpenLine(line)
    if (fenceOpen) {
      if (fenceOpen.name === 'editorBlock' || fenceOpen.name === 'pageBlock') {
        const rest = lines.slice(i).join('\n')
        const taken = takeEditorBlockFence(rest)
        if (taken) {
          const meta = parseEditorBlockMeta(taken.header)
          const data = parseEditorBlockData(meta.kind, taken.body, meta.extras)
          const preferredId = meta.id || fenceOpen.trailingStampId
          pushNode(
            {
              type: 'editorBlock',
              attrs: { kind: meta.kind, plugin: meta.plugin, id: preferredId, blockId: preferredId, data },
            },
            taken.raw,
            preferredId,
          )
          i += taken.raw.split('\n').length
          continue
        }
      }
      if (fenceOpen.name === 'code') {
        const attrs = parseFenceAttrs(fenceOpen.header)
        const lang = (attrs.lang ?? attrs.language ?? '').trim()
        const id = (attrs.id ?? fenceOpen.trailingStampId ?? '').trim()
        let end = -1
        const bodyLines: string[] = []
        for (let j = i + 1; j < lines.length; j += 1) {
          const closeColons = matchFenceCloseLine(lines[j]!, fenceOpen.colons)
          if (closeColons > 0) {
            const afterLine = lines[j + 1]
            const boundary =
              fenceOpen.colons >= 4 ||
              afterLine === undefined ||
              !afterLine.trim() ||
              IMMEDIATE_OUTER_RE.test(afterLine)
            if (boundary) {
              end = j
              break
            }
          }
          bodyLines.push(lines[j]!)
        }
        if (end >= 0) {
          const body = bodyLines.join('\n')
          const raw = lines.slice(i, end + 1).join('\n')
          pushNode(
            {
              type: 'codeBlock',
              attrs: { language: lang || null },
              content: body ? [{ type: 'text', text: body }] : [],
            },
            raw,
            id,
          )
          i = end + 1
          continue
        }
      }
      if (fenceOpen.name === 'table' || fenceOpen.name === 'slide' || fenceOpen.name === 'columns') {
        const rootName = fenceOpen.name
        let depth = 1
        let end = -1
        let activeCodeFence: ActiveCodeFence | null = null
        for (let j = i + 1; j < lines.length; j += 1) {
          const fenceStep = stepCodeFenceState(lines, j, activeCodeFence)
          if (fenceStep.consumed) {
            activeCodeFence = fenceStep.next
            continue
          }
          const cur = lines[j]!
          const subOpen = parseFenceOpenLine(cur)
          if (subOpen) {
            if (subOpen.name === 'editorBlock' || subOpen.name === 'pageBlock') {
              const taken = takeEditorBlockFence(lines.slice(j).join('\n'))
              if (taken) {
                j += taken.raw.split('\n').length - 1
                continue
              }
            }
            depth += 1
            continue
          }
          if (matchFenceCloseLine(cur, depth === 1 ? fenceOpen.colons : 3) > 0) {
            depth -= 1
            if (depth <= 0) {
              end = j
              break
            }
          }
        }
        if (end >= 0) {
          const raw = lines.slice(i, end + 1).join('\n')
          const innerLines = lines.slice(i + 1, end)
          const parsedContainer = parseContainerFenceToNode(rootName, fenceOpen.header, innerLines)
          pushNode(parsedContainer, raw, fenceOpen.trailingStampId)
          i = end + 1
          continue
        }
      }
    }

    // 2. Standard backtick/tilde code fence
    const tickOpen = /^(`{3,}|~{3,})(.*)$/.exec(line)
    if (tickOpen) {
      const markerChar = tickOpen[1]![0]!
      const markerLen = tickOpen[1]!.length
      const { line: infoClean, id } = stripTrailingStamp(tickOpen[2] ?? '')
      const lang = infoClean.trim().split(/\s+/)[0] ?? ''
      let end = lines.length - 1
      const bodyLines: string[] = []
      for (let j = i + 1; j < lines.length; j += 1) {
        const closeRe = markerChar === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/
        const cm = closeRe.exec(lines[j]!.trimStart())
        if (cm && cm[1]!.length >= markerLen) {
          end = j
          break
        }
        bodyLines.push(lines[j]!)
      }
      const body = bodyLines.join('\n')
      const raw = lines.slice(i, end + 1).join('\n')
      pushNode(
        {
          type: 'codeBlock',
          attrs: { language: lang || null },
          content: body ? [{ type: 'text', text: body }] : [],
        },
        raw,
        id,
      )
      i = end + 1
      continue
    }

    // 3. Heading
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      const { line: text, id } = stripTrailingStamp(heading[2] ?? '')
      pushNode(
        {
          type: 'heading',
          attrs: { level: Math.min(3, heading[1]!.length) },
          content: parseInlineMarkdownToNodes(text.trim()),
        },
        line,
        id,
      )
      i += 1
      continue
    }

    // 4. Horizontal rule
    const hrClean = stripTrailingStamp(line)
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(hrClean.line.trim())) {
      pushNode({ type: 'horizontalRule', attrs: {} }, line, hrClean.id)
      i += 1
      continue
    }

    // 5. Block math ($$ ... $$)
    if (line.trimStart().startsWith('$$')) {
      const { line: firstClean, id } = stripTrailingStamp(line.trim())
      if (firstClean.length > 4 && firstClean.endsWith('$$')) {
        const latex = firstClean.slice(2, -2).trim()
        pushNode({ type: 'blockMath', attrs: { latex } }, line, id)
        i += 1
        continue
      }
      let end = i
      const mathLines: string[] = []
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j]!.trim() === '$$') {
          end = j
          break
        }
        mathLines.push(lines[j]!)
      }
      if (end > i) {
        pushNode({ type: 'blockMath', attrs: { latex: mathLines.join('\n').trim() } }, lines.slice(i, end + 1).join('\n'), id)
        i = end + 1
        continue
      }
    }

    // 6. Standalone image (Markdown or <img>)
    const imgClean = stripTrailingStamp(line)
    const mdImg = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)\s*$/.exec(imgClean.line.trim())
    if (mdImg) {
      pushNode(
        {
          type: 'image',
          attrs: { src: mdImg[2]!, alt: mdImg[1] ?? '', title: mdImg[3] ?? null, align: 'left' },
        },
        line,
        imgClean.id,
      )
      i += 1
      continue
    }
    if (/^<img\b[^>]*>\s*$/i.test(imgClean.line.trim())) {
      const src = /\bsrc="([^"]*)"/i.exec(imgClean.line)?.[1] ?? ''
      const alt = /\balt="([^"]*)"/i.exec(imgClean.line)?.[1] ?? ''
      const width = Number(/\bwidth="(\d+)"/i.exec(imgClean.line)?.[1] ?? '') || null
      const align = /\bdata-align="(left|center|right)"/i.exec(imgClean.line)?.[1] ?? 'left'
      pushNode({ type: 'image', attrs: { src, alt, width, align } }, line, imgClean.id)
      i += 1
      continue
    }

    // 7. Paragraph / list / blockquote / GFM table block (until next blank line or fence)
    const start = i
    const blockLines: string[] = []
    while (i < lines.length && lines[i]!.trim() !== '') {
      if (i > start && (parseFenceOpenLine(lines[i]!) || /^(`{3,}|~{3,})/.test(lines[i]!))) break
      blockLines.push(lines[i]!)
      i += 1
    }
    const raw = blockLines.join('\n')
    const first = stripTrailingStamp(blockLines[0] ?? '')
    const restLines = [first.line, ...blockLines.slice(1)]
    let blockStampId = first.id
    if (!blockStampId && restLines.length > 1) {
      const last = stripTrailingStamp(restLines[restLines.length - 1] ?? '')
      if (last.id) {
        blockStampId = last.id
        restLines[restLines.length - 1] = last.line
      }
    }
    const cleaned = restLines.join('\n')
    const firstTrim = first.line.trimStart()

    if (firstTrim.startsWith('> ') || firstTrim === '>') {
      const inner = restLines.map((l) => l.replace(/^\s*>\s?/, '')).join('\n').trim()
      const kids = inner ? parseMarkdownBlocks(inner).doc.content : [{ type: 'paragraph' }]
      pushNode({ type: 'blockquote', attrs: {}, content: kids.length ? kids : [{ type: 'paragraph' }] }, raw, blockStampId)
    } else if (/^[-*+]\s+\[([ xX])\]\s*/.test(firstTrim)) {
      const items: EditorNode[] = restLines
        .filter((l) => l.trim().length > 0)
        .map((l) => {
          const m = /^\s*[-*+]\s+\[([ xX])\]\s*(.*)$/.exec(l)
          const checked = m ? m[1]!.toLowerCase() === 'x' : false
          const itemText = m ? m[2]!.trim() : l.trim()
          return {
            type: 'taskItem',
            attrs: { checked },
            content: [{ type: 'paragraph', content: parseInlineMarkdownToNodes(itemText) }],
          }
        })
      pushNode({ type: 'taskList', attrs: {}, content: items }, raw, blockStampId)
    } else if (/^[-*+]\s/.test(firstTrim)) {
      const items: EditorNode[] = restLines
        .filter((l) => l.trim().length > 0)
        .map((l) => {
          const itemText = l.replace(/^\s*[-*+]\s+/, '').trim()
          return {
            type: 'listItem',
            attrs: {},
            content: [{ type: 'paragraph', content: parseInlineMarkdownToNodes(itemText) }],
          }
        })
      pushNode({ type: 'bulletList', attrs: {}, content: items }, raw, blockStampId)
    } else if (/^\d+[.)]\s/.test(firstTrim)) {
      const startNum = Number(/^\s*(\d+)[.)]\s/.exec(first.line)?.[1] ?? '1') || 1
      const items: EditorNode[] = restLines
        .filter((l) => l.trim().length > 0)
        .map((l) => {
          const itemText = l.replace(/^\s*\d+[.)]\s+/, '').trim()
          return {
            type: 'listItem',
            attrs: {},
            content: [{ type: 'paragraph', content: parseInlineMarkdownToNodes(itemText) }],
          }
        })
      pushNode({ type: 'orderedList', attrs: startNum > 1 ? { start: startNum } : {}, content: items }, raw, blockStampId)
    } else if (blockLines.length >= 2 && blockLines[0]!.includes('|') && /^\s*\|?[\s:-]+\|/.test(blockLines[1]!)) {
      pushNode(parseGfmTableToNode(restLines), raw, blockStampId)
    } else {
      pushNode(
        {
          type: 'paragraph',
          attrs: {},
          content: parseInlineMarkdownToNodes(cleaned),
        },
        raw,
        blockStampId,
      )
    }
  }

  return { doc: normalizeEditorDoc({ type: 'doc', content }).doc, rawBlocks }
}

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

const RECURSIVE_MERGE_CONTAINERS = new Set([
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

export type BlockTreeLocation = {
  node: EditorNode
  parentId: string
  index: number
  depth: number
  path: string[]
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

function ensureNonEmptyContainer(node: EditorNode, children: EditorNode[]): EditorNode[] {
  if (NON_EMPTY_BLOCK_CONTAINERS.has(node.type) && children.length === 0) {
    return [{ type: 'paragraph', attrs: { blockId: createEditorBlockId() } }]
  }
  return children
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

/**
 * Stable structural equality for EditorNode (ignoring ephemeral key ordering).
 */
export function stableNodeJson(node: unknown): string {
  if (node === null || typeof node !== 'object') return JSON.stringify(node)
  if (Array.isArray(node)) return `[${node.map(stableNodeJson).join(',')}]`
  const keys = Object.keys(node as Record<string, unknown>).sort()
  const entries: string[] = []
  for (const key of keys) {
    const val = (node as Record<string, unknown>)[key]
    if (val === undefined) continue
    entries.push(`${JSON.stringify(key)}:${stableNodeJson(val)}`)
  }
  return `{${entries.join(',')}}`
}

type GlobalBlockEntry = {
  parentId: string
  node: EditorNode
  hash: string
}

type MovePlanKind =
  | 'single-moved'
  | 'same-dest-moved'
  | 'both-moved-conflict'
  | 'moved-deleted-local'
  | 'moved-deleted-remote'
  | 'duplicate-insert-conflict'

type CrossContainerMovePlan = {
  blockId: string
  kind: MovePlanKind
  winnerParentId: string
  winnerSide: 'local' | 'remote' | 'both'
  base: EditorNode | null
  local: EditorNode | null
  remote: EditorNode | null
  baseHash: string
  localHash: string
  remoteHash: string
}

type MergeMoveContext = {
  baseGlobal: Map<string, GlobalBlockEntry>
  localGlobal: Map<string, GlobalBlockEntry>
  remoteGlobal: Map<string, GlobalBlockEntry>
  movePlans: Map<string, CrossContainerMovePlan>
  forceRecurseContainerIds: Set<string>
  emittedGlobalIds: Set<string>
  reportedConflictIds: Set<string>
}

function indexGlobalBlocks(
  nodes: readonly EditorNode[],
  rootParentId = '',
): { entries: Map<string, GlobalBlockEntry>; ancestors: Map<string, string[]> } {
  const entries = new Map<string, GlobalBlockEntry>()
  const ancestors = new Map<string, string[]>()

  const walk = (list: readonly EditorNode[], parentId: string, path: string[]) => {
    for (const node of list) {
      const id = editorNodeBlockId(node)
      if (id && !entries.has(id)) {
        entries.set(id, { parentId, node, hash: stableNodeJson(node) })
        ancestors.set(id, path)
      }
      if (Array.isArray(node.content) && node.content.length > 0) {
        const nextParent = id || parentId
        const nextPath = id ? [...path, id] : path
        walk(node.content, nextParent, nextPath)
      }
    }
  }

  walk(nodes, rootParentId, rootParentId ? [rootParentId] : [])
  return { entries, ancestors }
}

function buildMergeMoveContext(
  baseNodes: readonly EditorNode[],
  localNodes: readonly EditorNode[],
  remoteNodes: readonly EditorNode[],
  rootParentId = '',
): MergeMoveContext {
  const bIdx = indexGlobalBlocks(baseNodes, rootParentId)
  const lIdx = indexGlobalBlocks(localNodes, rootParentId)
  const rIdx = indexGlobalBlocks(remoteNodes, rootParentId)
  const movePlans = new Map<string, CrossContainerMovePlan>()
  const forceRecurseContainerIds = new Set<string>()

  const markAncestors = (ancMap: Map<string, string[]>, id: string, parentId: string) => {
    if (parentId) forceRecurseContainerIds.add(parentId)
    const anc = ancMap.get(id)
    if (anc) {
      for (const a of anc) {
        if (a) forceRecurseContainerIds.add(a)
      }
    }
  }

  const allIds = new Set<string>([...bIdx.entries.keys(), ...lIdx.entries.keys(), ...rIdx.entries.keys()])
  for (const id of allIds) {
    const b = bIdx.entries.get(id)
    const l = lIdx.entries.get(id)
    const r = rIdx.entries.get(id)

    if (b && l && r) {
      const localMoved = l.parentId !== b.parentId
      const remoteMoved = r.parentId !== b.parentId
      if (!localMoved && !remoteMoved) continue

      if (localMoved && !remoteMoved) {
        movePlans.set(id, {
          blockId: id,
          kind: 'single-moved',
          winnerParentId: l.parentId,
          winnerSide: 'local',
          base: b.node,
          local: l.node,
          remote: r.node,
          baseHash: b.hash,
          localHash: l.hash,
          remoteHash: r.hash,
        })
      } else if (!localMoved && remoteMoved) {
        movePlans.set(id, {
          blockId: id,
          kind: 'single-moved',
          winnerParentId: r.parentId,
          winnerSide: 'remote',
          base: b.node,
          local: l.node,
          remote: r.node,
          baseHash: b.hash,
          localHash: l.hash,
          remoteHash: r.hash,
        })
      } else if (l.parentId === r.parentId) {
        movePlans.set(id, {
          blockId: id,
          kind: 'same-dest-moved',
          winnerParentId: l.parentId,
          winnerSide: 'both',
          base: b.node,
          local: l.node,
          remote: r.node,
          baseHash: b.hash,
          localHash: l.hash,
          remoteHash: r.hash,
        })
      } else {
        movePlans.set(id, {
          blockId: id,
          kind: 'both-moved-conflict',
          winnerParentId: l.parentId,
          winnerSide: 'local',
          base: b.node,
          local: l.node,
          remote: r.node,
          baseHash: b.hash,
          localHash: l.hash,
          remoteHash: r.hash,
        })
      }
      markAncestors(bIdx.ancestors, id, b.parentId)
      markAncestors(lIdx.ancestors, id, l.parentId)
      markAncestors(rIdx.ancestors, id, r.parentId)
    } else if (b && l && !r && l.parentId !== b.parentId) {
      movePlans.set(id, {
        blockId: id,
        kind: 'moved-deleted-local',
        winnerParentId: l.parentId,
        winnerSide: 'local',
        base: b.node,
        local: l.node,
        remote: null,
        baseHash: b.hash,
        localHash: l.hash,
        remoteHash: '',
      })
      markAncestors(bIdx.ancestors, id, b.parentId)
      markAncestors(lIdx.ancestors, id, l.parentId)
    } else if (b && !l && r && r.parentId !== b.parentId) {
      movePlans.set(id, {
        blockId: id,
        kind: 'moved-deleted-remote',
        winnerParentId: r.parentId,
        winnerSide: 'remote',
        base: b.node,
        local: null,
        remote: r.node,
        baseHash: b.hash,
        localHash: '',
        remoteHash: r.hash,
      })
      markAncestors(bIdx.ancestors, id, b.parentId)
      markAncestors(rIdx.ancestors, id, r.parentId)
    } else if (!b && l && r && l.parentId !== r.parentId) {
      movePlans.set(id, {
        blockId: id,
        kind: 'duplicate-insert-conflict',
        winnerParentId: l.parentId,
        winnerSide: 'local',
        base: null,
        local: l.node,
        remote: r.node,
        baseHash: '',
        localHash: l.hash,
        remoteHash: r.hash,
      })
      markAncestors(lIdx.ancestors, id, l.parentId)
      markAncestors(rIdx.ancestors, id, r.parentId)
    }
  }

  return {
    baseGlobal: bIdx.entries,
    localGlobal: lIdx.entries,
    remoteGlobal: rIdx.entries,
    movePlans,
    forceRecurseContainerIds,
    emittedGlobalIds: new Set<string>(),
    reportedConflictIds: new Set<string>(),
  }
}

function rewriteInsertedSubtree(
  node: EditorNode,
  side: 'local' | 'remote',
  conflicts: EditorDocConflict[],
  changedBlockIds: string[],
  moveCtx: MergeMoveContext,
): EditorNode | null {
  if (moveCtx.movePlans.size === 0) return cloneEditorNode(node)
  const clone = cloneEditorNode(node)
  if (!Array.isArray(clone.content) || clone.content.length === 0) return clone

  const parentId = editorNodeBlockId(clone)
  const nextKids: EditorNode[] = []
  let changed = false
  for (const child of clone.content) {
    const childId = editorNodeBlockId(child)
    if (childId) {
      const plan = moveCtx.movePlans.get(childId)
      if (plan) {
        changed = true
        if (
          plan.winnerParentId !== parentId ||
          (plan.winnerSide !== 'both' && plan.winnerSide !== side) ||
          moveCtx.emittedGlobalIds.has(childId)
        ) {
          continue
        }
        moveCtx.emittedGlobalIds.add(childId)
        nextKids.push(resolveMovedPlanNode(plan, conflicts, changedBlockIds, moveCtx))
        changedBlockIds.push(childId)
        continue
      }
      if (moveCtx.emittedGlobalIds.has(childId)) {
        changed = true
        continue
      }
      moveCtx.emittedGlobalIds.add(childId)
    }
    const rewrittenChild = rewriteInsertedSubtree(child, side, conflicts, changedBlockIds, moveCtx)
    if (rewrittenChild) {
      if (rewrittenChild !== child) changed = true
      nextKids.push(rewrittenChild)
    } else {
      changed = true
    }
  }

  if (!changed) return clone
  return { ...clone, content: ensureNonEmptyContainer(clone, nextKids) }
}

function resolveMovedPlanNode(
  plan: CrossContainerMovePlan,
  conflicts: EditorDocConflict[],
  changedBlockIds: string[],
  moveCtx: MergeMoveContext,
): EditorNode {
  if (plan.kind === 'both-moved-conflict') {
    if (!moveCtx.reportedConflictIds.has(plan.blockId)) {
      conflicts.push({
        blockId: plan.blockId,
        reason: 'both-modified',
        base: plan.base,
        local: plan.local,
        remote: plan.remote,
      })
      moveCtx.reportedConflictIds.add(plan.blockId)
    }
    return rewriteInsertedSubtree(plan.local!, 'local', conflicts, changedBlockIds, moveCtx) ?? cloneEditorNode(plan.local!)
  }
  if (plan.kind === 'moved-deleted-local') {
    if (!moveCtx.reportedConflictIds.has(plan.blockId)) {
      conflicts.push({
        blockId: plan.blockId,
        reason: 'modified-deleted',
        base: plan.base,
        local: plan.local,
        remote: null,
      })
      moveCtx.reportedConflictIds.add(plan.blockId)
    }
    return rewriteInsertedSubtree(plan.local!, 'local', conflicts, changedBlockIds, moveCtx) ?? cloneEditorNode(plan.local!)
  }
  if (plan.kind === 'moved-deleted-remote') {
    if (!moveCtx.reportedConflictIds.has(plan.blockId)) {
      conflicts.push({
        blockId: plan.blockId,
        reason: 'modified-deleted',
        base: plan.base,
        local: null,
        remote: plan.remote,
      })
      moveCtx.reportedConflictIds.add(plan.blockId)
    }
    return rewriteInsertedSubtree(plan.remote!, 'remote', conflicts, changedBlockIds, moveCtx) ?? cloneEditorNode(plan.remote!)
  }
  if (plan.kind === 'duplicate-insert-conflict') {
    if (!moveCtx.reportedConflictIds.has(plan.blockId)) {
      conflicts.push({
        blockId: plan.blockId,
        reason: 'both-modified',
        base: null,
        local: plan.local,
        remote: plan.remote,
      })
      moveCtx.reportedConflictIds.add(plan.blockId)
    }
    return rewriteInsertedSubtree(plan.local!, 'local', conflicts, changedBlockIds, moveCtx) ?? cloneEditorNode(plan.local!)
  }

  return mergeThreeWayNode(
    plan.blockId,
    plan.base!,
    plan.local!,
    plan.remote!,
    plan.baseHash,
    plan.localHash,
    plan.remoteHash,
    conflicts,
    changedBlockIds,
    moveCtx,
  )
}

function mergeThreeWayNode(
  id: string,
  baseNode: EditorNode,
  localNode: EditorNode,
  remoteNode: EditorNode,
  bHash: string,
  lHash: string,
  rHash: string,
  conflicts: EditorDocConflict[],
  changedBlockIds: string[],
  moveCtx: MergeMoveContext,
): EditorNode {
  const canRecurse =
    RECURSIVE_MERGE_CONTAINERS.has(baseNode.type) &&
    localNode.type === baseNode.type &&
    remoteNode.type === baseNode.type &&
    Array.isArray(baseNode.content) &&
    Array.isArray(localNode.content) &&
    Array.isArray(remoteNode.content)

  const mustRecurse = canRecurse && moveCtx.forceRecurseContainerIds.has(id)

  if (!mustRecurse) {
    if (lHash === rHash) {
      return cloneEditorNode(localNode)
    }
    if (lHash === bHash) {
      changedBlockIds.push(id)
      return cloneEditorNode(remoteNode)
    }
    if (rHash === bHash) {
      changedBlockIds.push(id)
      return cloneEditorNode(localNode)
    }
  }

  if (canRecurse) {
    const bAttrSig = stableNodeJson(baseNode.attrs ?? {})
    const lAttrSig = stableNodeJson(localNode.attrs ?? {})
    const rAttrSig = stableNodeJson(remoteNode.attrs ?? {})
    const attrsConflict = lAttrSig !== rAttrSig && lAttrSig !== bAttrSig && rAttrSig !== bAttrSig
    const mergedAttrs =
      lAttrSig === bAttrSig
        ? cloneEditorNode(remoteNode.attrs ?? {})
        : cloneEditorNode(localNode.attrs ?? {})
    const mergedKids = ensureNonEmptyContainer(
      baseNode,
      mergeNodeListsRecursive(
        baseNode.content!,
        localNode.content!,
        remoteNode.content!,
        conflicts,
        changedBlockIds,
        moveCtx,
        id,
      ),
    )
    if (attrsConflict) {
      conflicts.push({ blockId: id, reason: 'both-modified', base: baseNode, local: localNode, remote: remoteNode })
      moveCtx.reportedConflictIds.add(id)
    }
    return { ...cloneEditorNode(baseNode), attrs: mergedAttrs, content: mergedKids }
  }

  conflicts.push({ blockId: id, reason: 'both-modified', base: baseNode, local: localNode, remote: remoteNode })
  moveCtx.reportedConflictIds.add(id)
  return cloneEditorNode(localNode)
}

function deduplicateMergedTree(
  nodes: EditorNode[],
  conflicts: EditorDocConflict[],
  moveCtx: MergeMoveContext,
): EditorNode[] {
  const seen = new Set<string>()
  const walk = (list: EditorNode[], parentNode?: EditorNode): EditorNode[] => {
    const out: EditorNode[] = []
    for (const node of list) {
      const id = editorNodeBlockId(node)
      if (id) {
        if (seen.has(id)) {
          if (!moveCtx.reportedConflictIds.has(id)) {
            conflicts.push({
              blockId: id,
              reason: 'both-modified',
              base: moveCtx.baseGlobal.get(id)?.node ?? null,
              local: moveCtx.localGlobal.get(id)?.node ?? null,
              remote: moveCtx.remoteGlobal.get(id)?.node ?? null,
            })
            moveCtx.reportedConflictIds.add(id)
          }
          continue
        }
        seen.add(id)
      }
      if (Array.isArray(node.content)) {
        const nextKids = walk(node.content, node)
        out.push({ ...node, content: nextKids })
      } else {
        out.push(node)
      }
    }
    return parentNode ? ensureNonEmptyContainer(parentNode, out) : out
  }
  return walk(nodes)
}

function mergeNodeListsRecursive(
  baseList: readonly EditorNode[],
  localList: readonly EditorNode[],
  remoteList: readonly EditorNode[],
  conflicts: EditorDocConflict[],
  changedBlockIds: string[],
  moveCtx: MergeMoveContext,
  curParentId = '',
): EditorNode[] {
  const mapById = (nodes: readonly EditorNode[]) => {
    const map = new Map<string, { node: EditorNode; index: number; hash: string }>()
    nodes.forEach((node, index) => {
      const id = editorNodeBlockId(node)
      if (id) map.set(id, { node, index, hash: stableNodeJson(node) })
    })
    return map
  }

  const baseMap = mapById(baseList)
  const localMap = mapById(localList)
  const remoteMap = mapById(remoteList)

  const collectInsertions = (nodes: readonly EditorNode[]) => {
    const buckets = new Map<string, EditorNode[]>()
    let anchor = ''
    for (const node of nodes) {
      const id = editorNodeBlockId(node)
      if (baseMap.has(id)) {
        anchor = id
      } else {
        const list = buckets.get(anchor) ?? []
        list.push(node)
        buckets.set(anchor, list)
      }
    }
    return buckets
  }

  const localIns = collectInsertions(localList)
  const remoteIns = collectInsertions(remoteList)
  const mergedContent: EditorNode[] = []
  const emittedIds = new Set<string>()

  const emitInsertedNode = (node: EditorNode, side: 'local' | 'remote') => {
    const id = editorNodeBlockId(node)
    if (id && (emittedIds.has(id) || moveCtx.emittedGlobalIds.has(id))) return

    const plan = id ? moveCtx.movePlans.get(id) : undefined
    if (plan) {
      if (plan.winnerParentId !== curParentId) return
      if (plan.winnerSide !== 'both' && plan.winnerSide !== side) return
      const resolved = resolveMovedPlanNode(plan, conflicts, changedBlockIds, moveCtx)
      emittedIds.add(id)
      moveCtx.emittedGlobalIds.add(id)
      mergedContent.push(resolved)
      changedBlockIds.push(id)
      return
    }

    if (id && !moveCtx.baseGlobal.has(id) && moveCtx.localGlobal.has(id) && moveCtx.remoteGlobal.has(id)) {
      const lEntry = moveCtx.localGlobal.get(id)!
      const rEntry = moveCtx.remoteGlobal.get(id)!
      if (lEntry.hash !== rEntry.hash) {
        if (!moveCtx.reportedConflictIds.has(id)) {
          conflicts.push({ blockId: id, reason: 'both-modified', base: null, local: lEntry.node, remote: rEntry.node })
          moveCtx.reportedConflictIds.add(id)
        }
        emittedIds.add(id)
        moveCtx.emittedGlobalIds.add(id)
        const kept = rewriteInsertedSubtree(lEntry.node, 'local', conflicts, changedBlockIds, moveCtx)
        if (kept) mergedContent.push(kept)
        changedBlockIds.push(id)
        return
      }
    }

    const rewritten = rewriteInsertedSubtree(node, side, conflicts, changedBlockIds, moveCtx)
    if (!rewritten) return
    if (id) {
      emittedIds.add(id)
      moveCtx.emittedGlobalIds.add(id)
      changedBlockIds.push(id)
    }
    mergedContent.push(rewritten)
  }

  const emitBucket = (anchor: string) => {
    const rList = remoteIns.get(anchor) ?? []
    const lList = localIns.get(anchor) ?? []
    for (const node of rList) emitInsertedNode(node, 'remote')
    for (const node of lList) emitInsertedNode(node, 'local')
  }

  emitBucket('')

  for (const baseNode of baseList) {
    const id = editorNodeBlockId(baseNode)
    const bHash = baseMap.get(id)!.hash
    const l = localMap.get(id)
    const r = remoteMap.get(id)

    if (l && r) {
      const mergedNode = mergeThreeWayNode(
        id,
        baseNode,
        l.node,
        r.node,
        bHash,
        l.hash,
        r.hash,
        conflicts,
        changedBlockIds,
        moveCtx,
      )
      mergedContent.push(mergedNode)
      emittedIds.add(id)
      if (id) moveCtx.emittedGlobalIds.add(id)
    } else if (!l && !r) {
      // Both deleted or moved out -> drop from this parent
    } else if (!l && r) {
      const movePlan = moveCtx.movePlans.get(id)
      if (movePlan && movePlan.winnerParentId !== curParentId) {
        changedBlockIds.push(id)
      } else if (r.hash === bHash) {
        changedBlockIds.push(id)
      } else {
        conflicts.push({ blockId: id, reason: 'modified-deleted', base: baseNode, local: null, remote: r.node })
        moveCtx.reportedConflictIds.add(id)
        const kept = rewriteInsertedSubtree(r.node, 'remote', conflicts, changedBlockIds, moveCtx)
        if (kept) {
          mergedContent.push(kept)
          emittedIds.add(id)
          if (id) moveCtx.emittedGlobalIds.add(id)
        }
      }
    } else if (l && !r) {
      const movePlan = moveCtx.movePlans.get(id)
      if (movePlan && movePlan.winnerParentId !== curParentId) {
        changedBlockIds.push(id)
      } else if (l.hash === bHash) {
        changedBlockIds.push(id)
      } else {
        conflicts.push({ blockId: id, reason: 'modified-deleted', base: baseNode, local: l.node, remote: null })
        moveCtx.reportedConflictIds.add(id)
        const kept = rewriteInsertedSubtree(l.node, 'local', conflicts, changedBlockIds, moveCtx)
        if (kept) {
          mergedContent.push(kept)
          emittedIds.add(id)
          if (id) moveCtx.emittedGlobalIds.add(id)
        }
      }
    }

    emitBucket(id)
  }

  return mergedContent
}

/**
 * Industry-standard Recursive Block-Level 3-Way Merge (`mergeEditorDocs(base, local, remote)`).
 *
 * - Non-overlapping block edits (including concurrent edits inside different columns or table cells!)
 *   merge automatically with ZERO data loss and ZERO false conflicts.
 * - Cross-container block moves are tracked globally so moving a block while the other side edits it
 *   keeps the moved location with the content edit (zero duplication!), and conflicting cross-container
 *   moves emit a `both-modified` conflict with a deduplicated `mergedPreview`.
 * - Independent insertions at different positions are both preserved.
 * - Independent deletions are honored unless the other side modified the deleted block.
 * - True same-block concurrent edits return structured `conflicts` + a non-destructive
 *   `mergedPreview` (keeping local version on conflicted blocks by default so user input
 *   is never silently discarded).
 */
export function mergeEditorDocs(baseRaw: EditorDoc, localRaw: EditorDoc, remoteRaw: EditorDoc): EditorDocMergeResult {
  const base = normalizeEditorDoc(baseRaw).doc
  const local = normalizeEditorDoc(localRaw).doc
  const remote = normalizeEditorDoc(remoteRaw).doc

  const conflicts: EditorDocConflict[] = []
  const changedBlockIds: string[] = []
  const moveCtx = buildMergeMoveContext(base.content, local.content, remote.content, '')
  const rawMergedContent = mergeNodeListsRecursive(
    base.content,
    local.content,
    remote.content,
    conflicts,
    changedBlockIds,
    moveCtx,
    '',
  )
  const mergedContent = deduplicateMergedTree(rawMergedContent, conflicts, moveCtx)

  const mergedDoc: EditorDoc = { type: 'doc', content: mergedContent }
  if (conflicts.length > 0) {
    return { ok: false, conflicts, mergedPreview: mergedDoc }
  }
  const merged = stableNodeJson(mergedDoc) !== stableNodeJson(remote)
  return { ok: true, doc: mergedDoc, merged, changedBlockIds }
}

/**
 * Compact deterministic 64-bit FNV-1a hex hash of a canonical EditorNode.
 * Used by `EditorDocPatch` to verify base block identity during server-side 3-way merge
 * without transmitting the entire `baseDoc` over the wire.
 */
export function blockContentHash(node: unknown): string {
  const s = stableNodeJson(node)
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c + ((i & 0xff) << 1)
    h2 = Math.imul(h2, 0x01000193)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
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

export function isEditorDocPatch(value: unknown): value is EditorDocPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return rec.kind === 'editor-doc-patch-v1'
}

/**
 * Compute a minimal block-level delta patch between `baseRaw` and `nextRaw`.
 * For single-block edits in a large document, this shrinks the wire payload by >99%
 * compared to sending `{ value, doc, baseDoc }`.
 */
export function computeEditorDocPatch(baseRaw: EditorDoc, nextRaw: EditorDoc): EditorDocPatch {
  const baseNeedsNorm = baseRaw.content.some((node) => !editorNodeBlockId(node))
  const nextNeedsNorm = nextRaw.content.some((node) => !editorNodeBlockId(node))
  const base = baseNeedsNorm ? normalizeEditorDoc(baseRaw).doc : baseRaw
  const next = nextNeedsNorm ? normalizeEditorDoc(nextRaw).doc : nextRaw

  const baseById = new Map<string, { node: EditorNode; hash?: string }>()
  const baseOrder: string[] = []
  for (const node of base.content) {
    const id = editorNodeBlockId(node)
    if (!id) continue
    baseOrder.push(id)
    baseById.set(id, { node })
  }

  const nextIds = new Set<string>()
  const nextOrder: string[] = []
  const update: Record<string, EditorNode> = {}
  const insert: Array<{ after: string; node: EditorNode }> = []
  const baseHashes: Record<string, string> = {}
  const baseNodes: Record<string, EditorNode> = {}

  let prevId = ''
  for (const node of next.content) {
    const id = editorNodeBlockId(node)
    if (!id) continue
    nextIds.add(id)
    nextOrder.push(id)
    const prev = baseById.get(id)
    if (!prev) {
      insert.push({ after: prevId, node: cloneEditorNode(node) })
    } else if (prev.node !== node) {
      const prevHash = (prev.hash ??= blockContentHash(prev.node))
      const nextHash = blockContentHash(node)
      if (nextHash !== prevHash) {
        update[id] = cloneEditorNode(node)
        baseHashes[id] = prevHash
        if (RECURSIVE_MERGE_CONTAINERS.has(prev.node.type) && node.type === prev.node.type) {
          baseNodes[id] = cloneEditorNode(prev.node)
        }
      }
    }
    prevId = id
  }

  const remove: string[] = []
  for (const id of baseOrder) {
    if (!nextIds.has(id)) {
      remove.push(id)
      const prev = baseById.get(id)
      if (prev) baseHashes[id] = (prev.hash ??= blockContentHash(prev.node))
    }
  }

  const survivingBase = baseOrder.filter((id) => nextIds.has(id))
  const survivingNext = nextOrder.filter((id) => baseById.has(id))
  const reordered =
    survivingBase.length !== survivingNext.length ||
    survivingBase.some((id, index) => survivingNext[index] !== id)

  const patch: EditorDocPatch = { kind: 'editor-doc-patch-v1' }
  if (Object.keys(update).length > 0) patch.update = update
  if (insert.length > 0) patch.insert = insert
  if (remove.length > 0) patch.remove = remove
  if (reordered) patch.order = nextOrder
  if (Object.keys(baseHashes).length > 0) patch.baseHashes = baseHashes
  if (Object.keys(baseNodes).length > 0) patch.baseNodes = baseNodes
  return patch
}

/**
 * Apply an `EditorDocPatch` onto `remoteRaw`.
 * - When `strictMerge` is `false` (version matches), applies deterministically in O(blocks).
 * - When `strictMerge` is `true` (concurrent edit bumped version), performs block-level 3-way merge
 *   using `patch.baseHashes` (and recursive container 3-way merge using `patch.baseNodes` when present)
 *   without needing the client to upload `baseDoc`.
 */
export function applyEditorDocPatch(
  remoteRaw: EditorDoc,
  patch: EditorDocPatch,
  opts?: { strictMerge?: boolean },
): EditorDocMergeResult {
  const strict = opts?.strictMerge === true
  const remote = strict ? normalizeEditorDoc(remoteRaw).doc : remoteRaw
  const updateMap = patch.update ?? {}
  const removeSet = new Set(patch.remove ?? [])
  const inserts = patch.insert ?? []
  const baseHashes = patch.baseHashes ?? {}
  const baseNodes = patch.baseNodes ?? {}

  const conflicts: EditorDocConflict[] = []
  const changedBlockIds: string[] = []

  const nextNodes: EditorNode[] = []
  const handledUpdates = new Set<string>()

  for (const remoteNode of remote.content) {
    const id = editorNodeBlockId(remoteNode)

    if (removeSet.has(id)) {
      if (!strict || !baseHashes[id] || blockContentHash(remoteNode) === baseHashes[id]) {
        changedBlockIds.push(id)
        continue
      }
      conflicts.push({ blockId: id, reason: 'modified-deleted', base: null, local: null, remote: remoteNode })
      nextNodes.push(remoteNode)
      continue
    }

    if (Object.prototype.hasOwnProperty.call(updateMap, id)) {
      handledUpdates.add(id)
      const localNode = updateMap[id]!
      if (!strict) {
        nextNodes.push(localNode)
        changedBlockIds.push(id)
      } else {
        const remoteHash = blockContentHash(remoteNode)
        const localHash = blockContentHash(localNode)
        if (localHash === remoteHash || !baseHashes[id] || remoteHash === baseHashes[id]) {
          nextNodes.push(localNode)
          if (localHash !== remoteHash) changedBlockIds.push(id)
        } else {
          const baseNode = baseNodes[id]
          if (
            baseNode &&
            RECURSIVE_MERGE_CONTAINERS.has(remoteNode.type) &&
            baseNode.type === remoteNode.type &&
            localNode.type === remoteNode.type &&
            Array.isArray(baseNode.content) &&
            Array.isArray(localNode.content) &&
            Array.isArray(remoteNode.content)
          ) {
            const moveCtx = buildMergeMoveContext([baseNode], [localNode], [remoteNode], '')
            const mergedNode = mergeThreeWayNode(
              id,
              baseNode,
              localNode,
              remoteNode,
              stableNodeJson(baseNode),
              stableNodeJson(localNode),
              stableNodeJson(remoteNode),
              conflicts,
              changedBlockIds,
              moveCtx,
            )
            const deduped = deduplicateMergedTree([mergedNode], conflicts, moveCtx)[0] ?? mergedNode
            nextNodes.push(deduped)
            if (blockContentHash(deduped) !== remoteHash && !changedBlockIds.includes(id)) {
              changedBlockIds.push(id)
            }
          } else {
            conflicts.push({ blockId: id, reason: 'both-modified', base: baseNode ?? null, local: localNode, remote: remoteNode })
            nextNodes.push(localNode)
          }
        }
      }
      continue
    }

    nextNodes.push(remoteNode)
  }

  // Updates targeting blocks that remote deleted concurrently
  for (const [id, localNode] of Object.entries(updateMap)) {
    if (handledUpdates.has(id)) continue
    if (strict) {
      conflicts.push({ blockId: id, reason: 'modified-deleted', base: baseNodes[id] ?? null, local: localNode, remote: null })
    }
    nextNodes.push(localNode)
    changedBlockIds.push(id)
  }

  // Apply insertions anchored after their preceding blockId (preserving multi-insert chains)
  if (inserts.length > 0) {
    const existingIds = new Set(nextNodes.map(editorNodeBlockId))
    for (const item of inserts) {
      const node = item.node
      const id = editorNodeBlockId(node)
      if (id && existingIds.has(id)) {
        const existingIdx = nextNodes.findIndex((candidate) => editorNodeBlockId(candidate) === id)
        if (existingIdx >= 0) {
          const existing = nextNodes[existingIdx]!
          const existingHash = blockContentHash(existing)
          const incomingHash = blockContentHash(node)
          if (!strict) {
            nextNodes[existingIdx] = node
            if (existingHash !== incomingHash) changedBlockIds.push(id)
          } else if (existingHash !== incomingHash) {
            conflicts.push({ blockId: id, reason: 'both-modified', base: null, local: node, remote: existing })
            nextNodes[existingIdx] = node
          }
        }
        continue
      }
      if (id) {
        existingIds.add(id)
        changedBlockIds.push(id)
      }
      if (!item.after) {
        nextNodes.unshift(node)
      } else {
        const idx = nextNodes.findIndex((candidate) => editorNodeBlockId(candidate) === item.after)
        if (idx >= 0) nextNodes.splice(idx + 1, 0, node)
        else nextNodes.push(node)
      }
    }
  }

  // Apply explicit reorder if surviving blocks were reordered
  let orderedNodes = nextNodes
  if (Array.isArray(patch.order) && patch.order.length > 0) {
    const byId = new Map<string, EditorNode>()
    for (const node of nextNodes) {
      const id = editorNodeBlockId(node)
      if (id) byId.set(id, node)
    }
    const reorderedList: EditorNode[] = []
    const emitted = new Set<string>()
    for (const id of patch.order) {
      const node = byId.get(id)
      if (node && !emitted.has(id)) {
        emitted.add(id)
        reorderedList.push(node)
      }
    }
    for (const node of nextNodes) {
      const id = editorNodeBlockId(node)
      if (!id || !emitted.has(id)) reorderedList.push(node)
    }
    orderedNodes = reorderedList
  }

  const mergedDoc: EditorDoc = { type: 'doc', content: orderedNodes }
  if (conflicts.length > 0) {
    return { ok: false, conflicts, mergedPreview: mergedDoc }
  }
  const merged = changedBlockIds.length > 0 || Boolean(patch.order?.length)
  return { ok: true, doc: mergedDoc, merged, changedBlockIds }
}

function serializeInlineNodeMarkdown(node: EditorNode): string {
  if (node.type === 'hardBreak') return '  \n'
  if (node.type === 'image') {
    const src = String(node.attrs?.src ?? '')
    const alt = String(node.attrs?.alt ?? '')
    return `![${alt}](${src})`
  }
  if (node.type === 'mention') {
    const id = String(node.attrs?.id ?? '')
    const label = String(node.attrs?.label ?? id)
    return `[${label}](${id})`
  }
  if (node.type === 'inlineMath') {
    return `$${String(node.attrs?.latex ?? '')}$`
  }
  if (node.type === 'text') {
    let text = String(node.text ?? '')
    const marks = Array.isArray(node.marks) ? node.marks : []
    for (const mark of marks) {
      if (mark.type === 'code') text = `\`${text}\``
      else if (mark.type === 'bold') text = `**${text}**`
      else if (mark.type === 'italic') text = `*${text}*`
      else if (mark.type === 'strike') text = `~~${text}~~`
      else if (mark.type === 'link') {
        const href = String(mark.attrs?.href ?? '')
        text = `[${text}](${href})`
      }
    }
    return text
  }
  if (Array.isArray(node.content)) {
    return node.content.map(serializeInlineNodeMarkdown).join('')
  }
  return ''
}

function isSimpleGfmTableNode(node: EditorNode): boolean {
  const rows = Array.isArray(node.content) ? node.content : []
  if (rows.length === 0) return false
  for (const row of rows) {
    const cells = Array.isArray(row.content) ? row.content : []
    for (const cell of cells) {
      const a = cell.attrs ?? {}
      if (a.background || Number(a.colspan) > 1 || Number(a.rowspan) > 1) return false
      const kids = Array.isArray(cell.content) ? cell.content : []
      if (kids.length > 1) return false
      if (kids.length === 1 && kids[0]!.type !== 'paragraph') return false
    }
  }
  return true
}

function serializeGfmTableMarkdown(node: EditorNode): string {
  const rows = Array.isArray(node.content) ? node.content : []
  if (!rows.length) return ''
  const matrix: string[][] = []
  const aligns: Array<string | null> = []
  let maxCols = 0
  for (const row of rows) {
    const cells = Array.isArray(row.content) ? row.content : []
    maxCols = Math.max(maxCols, cells.length)
    const line: string[] = []
    cells.forEach((cell, idx) => {
      if (aligns[idx] === undefined && typeof cell.attrs?.align === 'string') {
        aligns[idx] = cell.attrs.align
      }
      const text = serializeInlineNodeMarkdown(cell).replace(/\|/g, '\\|').replace(/\n/g, ' ').trim()
      line.push(text)
    })
    matrix.push(line)
  }
  if (maxCols === 0) return ''
  const padRow = (r: string[]) => {
    const copy = r.slice()
    while (copy.length < maxCols) copy.push('')
    return `| ${copy.join(' | ')} |`
  }
  const sep = `| ${Array.from({ length: maxCols }, (_, i) => {
    const a = aligns[i]
    if (a === 'center') return ':---:'
    if (a === 'right') return '---:'
    if (a === 'left') return ':---'
    return '---'
  }).join(' | ')} |`
  const out = [padRow(matrix[0]!), sep]
  for (let i = 1; i < matrix.length; i += 1) out.push(padRow(matrix[i]!))
  return out.join('\n')
}

function formatCellFenceAttrsMd(attrs?: Record<string, unknown>): string {
  if (!attrs) return ''
  const parts: string[] = []
  if (typeof attrs.background === 'string' && attrs.background.trim()) parts.push(`bg=${JSON.stringify(attrs.background.trim())}`)
  if (attrs.align === 'left' || attrs.align === 'center' || attrs.align === 'right') parts.push(`align=${attrs.align}`)
  if (Number(attrs.colspan) > 1) parts.push(`colspan=${Math.round(Number(attrs.colspan))}`)
  if (Number(attrs.rowspan) > 1) parts.push(`rowspan=${Math.round(Number(attrs.rowspan))}`)
  return parts.length ? ` {${parts.join(' ')}}` : ''
}

function serializeNodeMarkdownInternal(node: EditorNode, opts: { includeIds: boolean }): string {
  const id = opts.includeIds ? editorNodeBlockId(node) : ''
  const stamp = id ? ` <!-- biu:${id} -->` : ''

  if (node.type === 'editorBlock') {
    const kind = String(node.attrs?.kind ?? 'card')
    const plugin = String(node.attrs?.plugin ?? '')
    const data =
      node.attrs?.data && typeof node.attrs.data === 'object' && !Array.isArray(node.attrs.data)
        ? (node.attrs.data as Record<string, unknown>)
        : {}
    return formatEditorBlockFence(kind, plugin, data, editorNodeBlockId(node))
  }
  if (node.type === 'codeBlock') {
    const lang = String(node.attrs?.language ?? '').trim()
    const body = extractNodePlainText(node)
    if (!opts.includeIds) {
      const tickLen = Math.max(3, ...Array.from(body.matchAll(/`{3,}/g), (m) => m[0].length + 1))
      const ticks = '`'.repeat(tickLen)
      return `${ticks}${lang}\n${body}\n${ticks}`
    }
    const bits: string[] = []
    if (lang) bits.push(`lang=${lang}`)
    if (id) bits.push(`id=${id}`)
    const marker = fenceMarkerForBody(body, 3)
    const open = bits.length ? `${marker}code {${bits.join(' ')}}` : `${marker}code`
    return `${open}\n${body}\n${marker}`
  }
  if (node.type === 'columns') {
    const cols = Array.isArray(node.content) ? node.content : []
    const ratios = normalizeColumnRatiosInternal(node.attrs?.ratios, cols.length || 2)
    const colChunks = cols.map((col) => {
      const kids = Array.isArray(col.content) ? col.content : []
      const inner = kids.map((child) => serializeNodeMarkdownInternal(child, { includeIds: false })).join('\n\n').trim()
      const colMarker = fenceMarkerForBody(inner, 3)
      return `${colMarker}column\n${inner}\n${colMarker}`
    })
    const body = colChunks.join('\n\n')
    const outerMarker = fenceMarkerForBody(body, opts.includeIds ? 3 : 4)
    return `${outerMarker}columns {ratios=${ratios.join(',')}}${stamp}\n${body}\n${outerMarker}`
  }
  if (node.type === 'column') {
    const kids = Array.isArray(node.content) ? node.content : []
    const inner = kids.map((child) => serializeNodeMarkdownInternal(child, { includeIds: false })).join('\n\n').trim()
    const marker = fenceMarkerForBody(inner, 3)
    return `${marker}column\n${inner}\n${marker}`
  }
  if (node.type === 'table') {
    const safeNode = repairLegacyContainerNode(node)
    if (isSimpleGfmTableNode(safeNode)) {
      const gfm = serializeGfmTableMarkdown(safeNode)
      if (!gfm) return ''
      if (!stamp) return gfm
      const nl = gfm.indexOf('\n')
      return nl < 0 ? `${gfm}${stamp}` : `${gfm.slice(0, nl)}${stamp}${gfm.slice(nl)}`
    }
    const rows = Array.isArray(safeNode.content) ? safeNode.content : []
    const rowChunks = rows.map((row) => {
      const cells = Array.isArray(row.content) ? row.content : []
      const cellChunks = cells.map((cell) => {
        const tag = cell.type === 'tableHeader' ? 'th' : 'td'
        const kids = Array.isArray(cell.content) ? cell.content : []
        const inner = kids.map((child) => serializeNodeMarkdownInternal(child, { includeIds: false })).join('\n\n').trim()
        const cellMarker = fenceMarkerForBody(inner, 3)
        return `${cellMarker}${tag}${formatCellFenceAttrsMd(cell.attrs)}\n${inner}\n${cellMarker}`
      })
      const rowBody = cellChunks.join('\n\n')
      const rowMarker = fenceMarkerForBody(rowBody, 4)
      return `${rowMarker}row\n${rowBody}\n${rowMarker}`
    })
    const tableBody = rowChunks.join('\n\n')
    const tableMarker = fenceMarkerForBody(tableBody, 5)
    return `${tableMarker}table${stamp}\n${tableBody}\n${tableMarker}`
  }
  if (node.type === 'slideCell') {
    const kids = Array.isArray(node.content) ? node.content : []
    const inner = kids.map((child) => serializeNodeMarkdownInternal(child, { includeIds: false })).join('\n\n').trim()
    const marker = fenceMarkerForBody(inner, 3)
    return `${marker}cell\n${inner}\n${marker}`
  }
  if (node.type === 'slide') {
    const safeNode = repairLegacyContainerNode(node)
    const kids = Array.isArray(safeNode.content) ? safeNode.content : []
    const bits: string[] = []
    if (typeof safeNode.attrs?.layout === 'string' && safeNode.attrs.layout) bits.push(`layout=${safeNode.attrs.layout}`)
    if (typeof safeNode.attrs?.bg === 'string' && safeNode.attrs.bg) bits.push(`bg=${safeNode.attrs.bg}`)
    if (typeof safeNode.attrs?.title === 'string' && safeNode.attrs.title) bits.push(`title=${JSON.stringify(safeNode.attrs.title)}`)
    const inner = kids.map((child) => serializeNodeMarkdownInternal(child, { includeIds: false })).join('\n\n').trim()
    const marker = fenceMarkerForBody(inner, opts.includeIds ? 3 : 4)
    const head = bits.length ? `${marker}slide {${bits.join(' ')}}` : `${marker}slide`
    return `${head}${stamp}\n${inner}\n${marker}`
  }
  if (typeof node.attrs?.rawMarkdown === 'string' && node.attrs.rawMarkdown.trim()) {
    return node.attrs.rawMarkdown
  }
  if (node.type === 'heading') {
    const level = Math.max(1, Math.min(6, Number(node.attrs?.level) || 1))
    const text = serializeInlineNodeMarkdown(node)
    return `${'#'.repeat(level)} ${text}${stamp}`
  }
  if (node.type === 'horizontalRule') {
    return `---${stamp}`
  }
  if (node.type === 'blockMath') {
    const latex = String(node.attrs?.latex ?? '').trim()
    return `$$\n${latex}\n$$${stamp}`
  }
  if (node.type === 'image') {
    const src = String(node.attrs?.src ?? '')
    const alt = String(node.attrs?.alt ?? '')
    const width = Number(node.attrs?.width) || 0
    const align = String(node.attrs?.align ?? 'left')
    const base =
      width || align !== 'left'
        ? `<img src="${src}" alt="${alt}"${width ? ` width="${width}"` : ''}${align !== 'left' ? ` data-align="${align}"` : ''}>`
        : `![${alt}](${src})`
    return `${base}${stamp}`
  }
  if (node.type === 'blockquote' && Array.isArray(node.content)) {
    const safeNode = repairLegacyContainerNode(node)
    const kids = Array.isArray(safeNode.content) ? safeNode.content : []
    const lines = kids
      .map((child) => serializeNodeMarkdownInternal(child, { includeIds: false }))
      .join('\n\n')
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
    return `${lines}${stamp}`
  }
  if (node.type === 'bulletList' && Array.isArray(node.content)) {
    const safeNode = repairLegacyContainerNode(node)
    const items = Array.isArray(safeNode.content) ? safeNode.content : []
    const lines = items.map((item) => `- ${serializeInlineNodeMarkdown(item)}`).join('\n')
    return `${lines}${stamp}`
  }
  if (node.type === 'orderedList' && Array.isArray(node.content)) {
    const safeNode = repairLegacyContainerNode(node)
    const items = Array.isArray(safeNode.content) ? safeNode.content : []
    const start = Math.max(1, Number(safeNode.attrs?.start) || 1)
    const lines = items.map((item, idx) => `${start + idx}. ${serializeInlineNodeMarkdown(item)}`).join('\n')
    return `${lines}${stamp}`
  }
  if (node.type === 'taskList' && Array.isArray(node.content)) {
    const safeNode = repairLegacyContainerNode(node)
    const items = Array.isArray(safeNode.content) ? safeNode.content : []
    const lines = items
      .map((item) => `- [${item.attrs?.checked ? 'x' : ' '}] ${serializeInlineNodeMarkdown(item)}`)
      .join('\n')
    return `${lines}${stamp}`
  }
  const text = serializeInlineNodeMarkdown(node) || extractNodePlainText(node)
  if (!text) return ''
  return `${text}${stamp}`
}

/**
 * Clean, human-readable Markdown projection with ZERO `<!-- biu:... -->` comment stamps.
 * Used for read-only Source view, Copy/Export Markdown, and clean display projections.
 */
export function serializeNodeCleanMarkdown(node: EditorNode): string {
  return serializeNodeMarkdownInternal(node, { includeIds: false })
}

export function serializeDocCleanMarkdown(doc: EditorDoc): string {
  return doc.content
    .map((node) => serializeNodeCleanMarkdown(node))
    .join('\n\n')
}

/**
 * Fallback deterministic Markdown projection for host-side operations when a doc is mutated
 * structurally on the host (e.g., `patchEditorBlock` / block-level `db_content` / `EditorDocPatch`).
 */
export function serializeNodeFallbackMarkdown(node: EditorNode): string {
  return serializeNodeMarkdownInternal(node, { includeIds: true })
}

export function serializeDocFallbackMarkdown(doc: EditorDoc): string {
  return doc.content.map((node) => serializeNodeFallbackMarkdown(node)).join('\n\n')
}
