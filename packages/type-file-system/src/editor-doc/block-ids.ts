import {
  ADDRESSABLE_BLOCK_TYPES,
  BLOCK_ID_RE,
  NON_EMPTY_BLOCK_CONTAINERS,
  STAMP_TRAILING_RE,
  type EditorContentPayload,
  type EditorDoc,
  type EditorNode,
} from './types.ts'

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

export function isAddressableBlockType(type: string): boolean {
  return ADDRESSABLE_BLOCK_TYPES.has(type)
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

export function stripTrailingStamp(line: string): { line: string; id: string } {
  const m = STAMP_TRAILING_RE.exec(line)
  if (!m) return { line, id: '' }
  return { line: line.slice(0, m.index), id: m[1]! }
}

export function normalizeColumnRatiosInternal(raw: unknown, count?: number): number[] {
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

export function ensureNonEmptyContainer(node: EditorNode, children: EditorNode[]): EditorNode[] {
  if (NON_EMPTY_BLOCK_CONTAINERS.has(node.type) && children.length === 0) {
    return [{ type: 'paragraph', attrs: { blockId: createEditorBlockId() } }]
  }
  return children
}
