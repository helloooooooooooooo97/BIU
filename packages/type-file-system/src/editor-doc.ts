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

const BLOCK_CONTAINER_NODE_TYPES = new Set([
  'doc',
  'blockquote',
  'listItem',
  'taskItem',
  'tableCell',
  'tableHeader',
  'slide',
  'columns',
  'column',
])

const NON_EMPTY_BLOCK_CONTAINERS = new Set([
  'blockquote',
  'listItem',
  'taskItem',
  'tableCell',
  'tableHeader',
])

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
  if (!node || typeof node !== 'object' || !Array.isArray(node.content)) return node
  const isBlockContainer = BLOCK_CONTAINER_NODE_TYPES.has(node.type)
  let changed = false
  const nextContent: EditorNode[] = []

  for (const child of node.content) {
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

  if ((node.type === 'listItem' || node.type === 'taskItem') && nextContent.length > 0 && nextContent[0]!.type !== 'paragraph') {
    nextContent.unshift({ type: 'paragraph' })
    changed = true
  }

  if (NON_EMPTY_BLOCK_CONTAINERS.has(node.type) && nextContent.length === 0) {
    nextContent.push({ type: 'paragraph' })
    changed = true
  }

  if (!changed) return node
  return { ...node, content: nextContent } as T
}

/**
 * Normalize an EditorDoc:
 * - Guarantees `{ type: 'doc', content: EditorNode[] }`
 * - Lifts block-level children out of `paragraph` / `heading` textblocks
 * - Guarantees every top-level block has a valid unique `blockId`
 * - Guarantees every `editorBlock` (including nested inside tables/slides) has a unique `id`
 */
export function normalizeEditorDoc(raw: unknown): { doc: EditorDoc; changed: boolean } {
  const base = isEditorDoc(raw) ? raw : { type: 'doc' as const, content: [] }
  const source = sanitizeTextblockChildren(base)
  const seenTop = new Set<string>()
  const seenEditorBlocks = new Set<string>()
  let changed = !isEditorDoc(raw) || source !== base

  const alloc = (set: Set<string>) => {
    let id = createEditorBlockId()
    while (set.has(id) || seenTop.has(id) || seenEditorBlocks.has(id)) id = createEditorBlockId()
    return id
  }

  const normalizeNested = (node: EditorNode, isTop: boolean): EditorNode => {
    let next = node
    if (isTop) {
      const current = editorNodeBlockId(next)
      if (!current || seenTop.has(current) || (next.type === 'editorBlock' && seenEditorBlocks.has(current))) {
        const id = alloc(seenTop)
        seenTop.add(id)
        if (next.type === 'editorBlock') seenEditorBlocks.add(id)
        next = setEditorNodeBlockId(next, id)
        changed = true
      } else {
        seenTop.add(current)
        if (next.type === 'editorBlock') {
          seenEditorBlocks.add(current)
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
    } else if (next.type === 'editorBlock') {
      const current = isEditorBlockId(next.attrs?.id) ? String(next.attrs!.id).trim() : ''
      if (!current || seenEditorBlocks.has(current)) {
        const id = alloc(seenEditorBlocks)
        seenEditorBlocks.add(id)
        next = { ...next, attrs: { ...(next.attrs ?? {}), id } }
        changed = true
      } else {
        seenEditorBlocks.add(current)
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
    node.type === 'table' ||
    node.type === 'slide' ||
    node.type === 'columns' ||
    node.type === 'column'
      ? '\n'
      : ''
  return node.content.map((child) => extractNodePlainText(child)).join(sep)
}

/**
 * Convert a normalized EditorDoc into normalized top-level `editor_blocks` rows.
 */
export function docToBlockRows(doc: EditorDoc, blockMarkdown?: (node: EditorNode) => string): EditorBlockRow[] {
  const { doc: normalized } = normalizeEditorDoc(doc)
  return normalized.content.map((node, rank) => {
    const blockId = editorNodeBlockId(node)
    const attrs = { ...(node.attrs ?? {}) }
    const kind = node.type === 'editorBlock' ? String(attrs.kind ?? 'card') : ''
    const plugin = node.type === 'editorBlock' ? String(attrs.plugin ?? '') : ''
    return {
      blockId,
      parentId: '',
      rank,
      type: node.type,
      kind,
      plugin,
      attrs,
      content: Array.isArray(node.content) ? node.content : [],
      textPlain: extractNodePlainText(node),
      markdown: blockMarkdown ? blockMarkdown(node) : '',
    }
  })
}

export function blockRowsToDoc(rows: readonly EditorBlockRow[]): EditorDoc {
  const sorted = [...rows].sort((a, b) => a.rank - b.rank)
  const content: EditorNode[] = sorted.map((row) => {
    const attrs: Record<string, unknown> = { ...row.attrs, blockId: row.blockId }
    if (row.type === 'editorBlock') {
      attrs.id = row.blockId
      if (row.kind && !attrs.kind) attrs.kind = row.kind
      if (row.plugin && !attrs.plugin) attrs.plugin = row.plugin
    }
    const node: EditorNode = { type: row.type, attrs }
    if (row.content.length) node.content = row.content
    return node
  })
  return { type: 'doc', content }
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

function parseInlineMarkdownToNodes(raw: string): EditorNode[] {
  if (!raw) return []
  return [{ type: 'text', text: raw }]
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
        for (let j = i + 1; j < lines.length; j += 1) {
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
          if (matchFenceCloseLine(cur, 3) > 0) {
            depth -= 1
            if (depth <= 0) {
              end = j
              break
            }
          }
        }
        if (end >= 0) {
          const raw = lines.slice(i, end + 1).join('\n')
          pushNode(
            {
              type: rootName === 'table' ? 'table' : rootName === 'columns' ? 'columns' : 'slide',
              attrs: { rawMarkdown: raw },
              content: [],
            },
            raw,
            fenceOpen.trailingStampId,
          )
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
    const cleaned = restLines.join('\n')
    const firstTrim = first.line.trimStart()
    const nodeType =
      firstTrim.startsWith('> ') || firstTrim === '>'
        ? 'blockquote'
        : /^[-*+]\s/.test(firstTrim)
          ? 'bulletList'
          : /^\d+[.)]\s/.test(firstTrim)
            ? 'orderedList'
            : blockLines.length >= 2 && blockLines[0]!.includes('|') && /^\s*\|?[\s:-]+\|/.test(blockLines[1]!)
              ? 'table'
              : 'paragraph'
    pushNode(
      {
        type: nodeType,
        attrs: nodeType === 'paragraph' ? {} : { rawMarkdown: raw },
        content: parseInlineMarkdownToNodes(cleaned),
      },
      raw,
      first.id,
    )
  }

  return { doc: { type: 'doc', content }, rawBlocks }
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

/**
 * Industry-standard Block-Level 3-Way Merge (`mergeEditorDocs(base, local, remote)`).
 *
 * - Non-overlapping block edits (e.g., User edits block A while Agent edits block B)
 *   merge automatically with ZERO data loss and ZERO false conflicts.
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

  const mapById = (doc: EditorDoc) => {
    const map = new Map<string, { node: EditorNode; index: number; hash: string }>()
    doc.content.forEach((node, index) => {
      const id = editorNodeBlockId(node)
      if (id) map.set(id, { node, index, hash: stableNodeJson(node) })
    })
    return map
  }

  const baseMap = mapById(base)
  const localMap = mapById(local)
  const remoteMap = mapById(remote)

  const conflicts: EditorDocConflict[] = []
  const changedBlockIds: string[] = []

  // Collect insertions anchored after the nearest surviving preceding base block id (or '' for doc start)
  const collectInsertions = (doc: EditorDoc) => {
    const buckets = new Map<string, EditorNode[]>()
    let anchor = ''
    for (const node of doc.content) {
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

  const localIns = collectInsertions(local)
  const remoteIns = collectInsertions(remote)

  const mergedContent: EditorNode[] = []
  const emittedIds = new Set<string>()

  const emitBucket = (anchor: string) => {
    const rList = remoteIns.get(anchor) ?? []
    const lList = localIns.get(anchor) ?? []
    for (const node of rList) {
      const id = editorNodeBlockId(node)
      if (emittedIds.has(id)) continue
      emittedIds.add(id)
      mergedContent.push(cloneEditorNode(node))
      changedBlockIds.push(id)
    }
    for (const node of lList) {
      const id = editorNodeBlockId(node)
      if (emittedIds.has(id)) continue
      emittedIds.add(id)
      mergedContent.push(cloneEditorNode(node))
      changedBlockIds.push(id)
    }
  }

  emitBucket('')

  for (const baseNode of base.content) {
    const id = editorNodeBlockId(baseNode)
    const bHash = baseMap.get(id)!.hash
    const l = localMap.get(id)
    const r = remoteMap.get(id)

    if (l && r) {
      if (l.hash === r.hash) {
        mergedContent.push(cloneEditorNode(l.node))
        emittedIds.add(id)
      } else if (l.hash === bHash) {
        // Only remote changed
        mergedContent.push(cloneEditorNode(r.node))
        emittedIds.add(id)
        changedBlockIds.push(id)
      } else if (r.hash === bHash) {
        // Only local changed
        mergedContent.push(cloneEditorNode(l.node))
        emittedIds.add(id)
        changedBlockIds.push(id)
      } else {
        // Both sides modified the same block differently -> true conflict
        conflicts.push({ blockId: id, reason: 'both-modified', base: baseNode, local: l.node, remote: r.node })
        mergedContent.push(cloneEditorNode(l.node))
        emittedIds.add(id)
      }
    } else if (!l && !r) {
      // Both deleted -> drop
    } else if (!l && r) {
      if (r.hash === bHash) {
        // Local deleted, remote unchanged -> honor delete
        changedBlockIds.push(id)
      } else {
        // Local deleted, remote modified -> conflict (keep remote in preview so data isn't lost)
        conflicts.push({ blockId: id, reason: 'modified-deleted', base: baseNode, local: null, remote: r.node })
        mergedContent.push(cloneEditorNode(r.node))
        emittedIds.add(id)
      }
    } else if (l && !r) {
      if (l.hash === bHash) {
        // Remote deleted, local unchanged -> honor delete
        changedBlockIds.push(id)
      } else {
        // Remote deleted, local modified -> conflict (keep local in preview so user work isn't lost)
        conflicts.push({ blockId: id, reason: 'modified-deleted', base: baseNode, local: l.node, remote: null })
        mergedContent.push(cloneEditorNode(l.node))
        emittedIds.add(id)
      }
    }

    emitBucket(id)
  }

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
  return patch
}

/**
 * Apply an `EditorDocPatch` onto `remoteRaw`.
 * - When `strictMerge` is `false` (version matches), applies deterministically in O(blocks).
 * - When `strictMerge` is `true` (concurrent edit bumped version), performs block-level 3-way merge
 *   using `patch.baseHashes` without needing the client to upload `baseDoc`.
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
          conflicts.push({ blockId: id, reason: 'both-modified', base: null, local: localNode, remote: remoteNode })
          nextNodes.push(localNode)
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
      conflicts.push({ blockId: id, reason: 'modified-deleted', base: null, local: localNode, remote: null })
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
      if (id && existingIds.has(id)) continue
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

/**
 * Fallback deterministic Markdown projection for host-side operations when a doc is mutated
 * structurally on the host (e.g., `patchEditorBlock` / block-level `db_content` / `EditorDocPatch`).
 */
export function serializeNodeFallbackMarkdown(node: EditorNode): string {
  const id = editorNodeBlockId(node)
  if (node.type === 'editorBlock') {
    const kind = String(node.attrs?.kind ?? 'card')
    const plugin = String(node.attrs?.plugin ?? '')
    const data =
      node.attrs?.data && typeof node.attrs.data === 'object' && !Array.isArray(node.attrs.data)
        ? (node.attrs.data as Record<string, unknown>)
        : {}
    return formatEditorBlockFence(kind, plugin, data, id)
  }
  if (node.type === 'codeBlock') {
    const lang = String(node.attrs?.language ?? '').trim()
    const body = extractNodePlainText(node)
    const bits: string[] = []
    if (lang) bits.push(`lang=${lang}`)
    if (id) bits.push(`id=${id}`)
    const marker = fenceMarkerForBody(body, 3)
    const open = bits.length ? `${marker}code {${bits.join(' ')}}` : `${marker}code`
    return `${open}\n${body}\n${marker}`
  }
  if (typeof node.attrs?.rawMarkdown === 'string' && node.attrs.rawMarkdown.trim()) {
    return node.attrs.rawMarkdown
  }
  if (node.type === 'heading') {
    const level = Math.max(1, Math.min(6, Number(node.attrs?.level) || 1))
    const text = serializeInlineNodeMarkdown(node)
    return `${'#'.repeat(level)} ${text}${id ? ` <!-- biu:${id} -->` : ''}`
  }
  if (node.type === 'horizontalRule') {
    return `---${id ? ` <!-- biu:${id} -->` : ''}`
  }
  if (node.type === 'blockMath') {
    const latex = String(node.attrs?.latex ?? '').trim()
    return `$$\n${latex}\n$$${id ? ` <!-- biu:${id} -->` : ''}`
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
    return `${base}${id ? ` <!-- biu:${id} -->` : ''}`
  }
  if (node.type === 'blockquote' && Array.isArray(node.content)) {
    const lines = node.content
      .map((child) => serializeNodeFallbackMarkdown(child))
      .join('\n\n')
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
    return `${lines}${id ? ` <!-- biu:${id} -->` : ''}`
  }
  if (node.type === 'bulletList' && Array.isArray(node.content)) {
    const lines = node.content.map((item) => `- ${serializeInlineNodeMarkdown(item)}`).join('\n')
    return `${lines}${id ? ` <!-- biu:${id} -->` : ''}`
  }
  if (node.type === 'orderedList' && Array.isArray(node.content)) {
    const start = Math.max(1, Number(node.attrs?.start) || 1)
    const lines = node.content.map((item, idx) => `${start + idx}. ${serializeInlineNodeMarkdown(item)}`).join('\n')
    return `${lines}${id ? ` <!-- biu:${id} -->` : ''}`
  }
  if (node.type === 'taskList' && Array.isArray(node.content)) {
    const lines = node.content
      .map((item) => `- [${item.attrs?.checked ? 'x' : ' '}] ${serializeInlineNodeMarkdown(item)}`)
      .join('\n')
    return `${lines}${id ? ` <!-- biu:${id} -->` : ''}`
  }
  const text = serializeInlineNodeMarkdown(node) || extractNodePlainText(node)
  if (!text) return ''
  return `${text}${id ? ` <!-- biu:${id} -->` : ''}`
}

export function serializeDocFallbackMarkdown(doc: EditorDoc): string {
  return doc.content.map((node) => serializeNodeFallbackMarkdown(node)).join('\n\n')
}
