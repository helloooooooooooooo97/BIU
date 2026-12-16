import {
  assetNameFromUrl,
  assetNamesFromBlock,
  assetNamesFromHtml,
  assetNamesFromMarkdown,
  isAssetFileName,
} from '../asset-ref.ts'
import {
  ASSET_PTR_KEYS,
  HTML_KINDS,
  IMMEDIATE_OUTER_RE,
  SANDBOX_KIND,
  VIDEO_KINDS,
  type EditorBlockFence,
  type EditorDoc,
  type EditorNode,
  type ExtractedEditorBlock,
  type ParsedFenceOpen,
} from './types.ts'
import { editorNodeBlockId, isEditorBlockId } from './block-ids.ts'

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
