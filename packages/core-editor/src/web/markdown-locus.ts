import type { Editor } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'

export type MarkdownLocus = {
  start_line: number
  end_line: number
  text: string
  selection?: string
  /** 0-based offset in this line's markdown source; caret sits between text[insert-1] and text[insert]. */
  insert?: number
  block_id?: string
  parent_block_id?: string
}

function readNodeBlockId(node: PmNode | null | undefined): string {
  if (!node) return ''
  const attrs = node.attrs as Record<string, unknown> | null | undefined
  if (!attrs) return ''
  if (node.type.name === 'editorBlock') {
    const id = typeof attrs.id === 'string' ? attrs.id.trim() : ''
    if (id) return id
  }
  const blockId = typeof attrs.blockId === 'string' ? attrs.blockId.trim() : ''
  return blockId
}

/**
 * Resolve the innermost addressable block's ID (`block_id`) and nearest enclosing
 * container block's ID (`parent_block_id`) at `pos`.
 */
export function resolveBlockIdsAtPos(
  doc: PmNode,
  pos: number,
): { block_id?: string; parent_block_id?: string } {
  const clamped = Math.max(0, Math.min(pos, doc.content.size))
  const $pos = doc.resolve(clamped)
  let block_id: string | undefined
  let parent_block_id: string | undefined

  const after = $pos.nodeAfter
  if (after && after.isBlock) {
    const afterId = readNodeBlockId(after)
    if (afterId) block_id = afterId
  }

  for (let d = $pos.depth; d >= 1; d -= 1) {
    const id = readNodeBlockId($pos.node(d))
    if (!id) continue
    if (!block_id) {
      block_id = id
    } else if (id !== block_id) {
      parent_block_id = id
      break
    }
  }

  return {
    ...(block_id ? { block_id } : {}),
    ...(parent_block_id ? { parent_block_id } : {}),
  }
}

const docMarkdownCache = new WeakMap<PmNode, string>()
const blockMarkdownCache = new WeakMap<PmNode, string>()

function serializeSingleBlock(editor: Editor, node: PmNode): string {
  const cached = blockMarkdownCache.get(node)
  if (cached !== undefined) return cached
  const manager = editor.storage.markdown?.manager as { serialize?: (json: unknown) => string } | undefined
  const out =
    typeof manager?.serialize === 'function'
      ? String(manager.serialize({ type: 'doc', content: [node.toJSON()] }) ?? '').trimEnd()
      : ''
  blockMarkdownCache.set(node, out)
  return out
}

function serialize(editor: Editor, doc: PmNode) {
  const cached = docMarkdownCache.get(doc)
  if (cached !== undefined) return cached
  const manager = editor.storage.markdown?.manager as { serialize?: (json: unknown) => string } | undefined
  const out = typeof manager?.serialize === 'function' ? manager.serialize(doc.toJSON()) : editor.getMarkdown()
  docMarkdownCache.set(doc, out)
  return out
}

/**
 * Serialize prefix `doc.cut(0, pos)` using cached top-level blocks so moving the caret
 * in a 1000-block doc only re-serializes the ONE block containing `pos` instead of all
 * preceding blocks!
 */
function serializePrefix(editor: Editor, doc: PmNode, pos: number): string {
  if (pos <= 0) return ''
  if (pos >= doc.content.size) return serialize(editor, doc)
  const parts: string[] = []
  let offset = 0
  for (let i = 0; i < doc.childCount; i += 1) {
    const child = doc.child(i)
    const end = offset + child.nodeSize
    if (end <= pos) {
      parts.push(serializeSingleBlock(editor, child))
      offset = end
      continue
    }
    if (offset < pos) {
      const partialDoc = doc.cut(offset, pos)
      const tail = serialize(editor, partialDoc).replace(/\n$/, '')
      parts.push(tail)
    }
    break
  }
  return parts.join('\n\n')
}

function lineAtEnd(md: string) {
  if (!md) return 1
  return md.split('\n').length
}

function linesOf(md: string, start: number, end: number) {
  const lines = md.split('\n')
  const from = Math.min(Math.max(1, start), Math.max(lines.length, 1))
  const to = Math.min(Math.max(from, end), Math.max(lines.length, 1))
  return lines.slice(from - 1, to).join('\n')
}

function clampLine(line: number, full: string) {
  const total = Math.max(full.split('\n').length, 1)
  return Math.min(Math.max(1, line), total)
}

function lineFromPrefix(prefix: string, full: string) {
  let start_line = lineAtEnd(prefix)
  if (prefix.endsWith('\n')) start_line = Math.max(1, lineAtEnd(prefix.slice(0, -1)) + 1)
  return clampLine(start_line, full)
}

function insertInLine(prefix: string, full: string, line: number) {
  const text = linesOf(full, line, line)
  const before = line <= 1 ? '' : `${linesOf(full, 1, line - 1)}\n`
  return Math.min(Math.max(0, prefix.length - before.length), text.length)
}

/** 选区对应 Markdown 源码行号（1-based）。text 是整行源码，selection 是高亮；无选区时 insert 是该行源码插入点。 */
export function markdownLocusFromRange(editor: Editor, from: number, to: number): MarkdownLocus | null {
  const doc = editor.state.doc
  const a = Math.max(0, Math.min(from, to))
  const b = Math.max(a, Math.max(from, to))
  const full = serialize(editor, doc)
  const blockIds = resolveBlockIdsAtPos(doc, a)
  if (a === b) {
    const prefix = serializePrefix(editor, doc, a)
    const start_line = lineFromPrefix(prefix, full)
    const end_line = start_line
    const text = linesOf(full, start_line, end_line)
    const insert = insertInLine(prefix, full, start_line)
    return { start_line, end_line, text, insert, ...blockIds }
  }
  let selection = doc.textBetween(a, b, '\n').trim()
  if (!selection) {
    try {
      selection = serialize(editor, doc.cut(a, b)).trim()
    } catch {
      selection = ''
    }
  }
  if (!selection) return null
  const prefix = serializePrefix(editor, doc, a)
  const through = serializePrefix(editor, doc, b)
  const start_line = lineFromPrefix(prefix, full)
  const end_line = clampLine(lineAtEnd(through.replace(/\n$/, '')), full)
  const text = linesOf(full, start_line, Math.max(start_line, end_line))
  if (!text.trim()) return null
  return { start_line, end_line: Math.max(start_line, end_line), text, selection, ...blockIds }
}

export function markdownLocusFromSelection(editor: Editor): MarkdownLocus | null {
  const { from, to } = editor.state.selection
  return markdownLocusFromRange(editor, from, to)
}

export function markdownLocusFromElement(editor: Editor, el: Element): MarkdownLocus | null {
  const view = editor.view
  if (!view.dom.contains(el)) return null
  try {
    const from = view.posAtDOM(el, 0)
    const to = view.posAtDOM(el, el.childNodes.length)
    const locus = markdownLocusFromRange(editor, from, to)
    if (!locus) return null
    if (el instanceof HTMLElement && (el.hasAttribute('data-page-block') || el.classList.contains('page-block'))) {
      return {
        start_line: locus.start_line,
        end_line: locus.end_line,
        text: locus.text,
        ...(locus.block_id ? { block_id: locus.block_id } : {}),
        ...(locus.parent_block_id ? { parent_block_id: locus.parent_block_id } : {}),
      }
    }
    return locus
  } catch {
    return null
  }
}
