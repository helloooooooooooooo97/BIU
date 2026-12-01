import {
  fenceMarkerForBody,
  matchFenceCloseLine,
  parseFenceAttrs,
  parseFenceOpenLine,
} from '@biu/type-file-system/editor-doc'

export type CodeFence = { raw: string; language: string; id: string; body: string }

const IMMEDIATE_OUTER_RE = /^(?::{3,}(?:(?:editorBlock|pageBlock|cell|slide|table|row|th|td|code)\b|\s*(?:<!--.*?-->\s*)?$)|`{3,}|~{3,})/

export function parseCodeFenceMeta(header: string) {
  const attrs = parseFenceAttrs(header)
  return {
    language: String(attrs.lang ?? attrs.language ?? '').trim(),
    id: String(attrs.id ?? '').trim(),
  }
}

function legacyImmediateBoundary(lines: string[], closeAt: number) {
  const next = lines[closeAt + 1]
  if (next === undefined || !next.trim()) return true
  return IMMEDIATE_OUTER_RE.test(next)
}

export function takeCodeFence(src: string): CodeFence | null {
  const lines = src.split('\n')
  const open = parseFenceOpenLine(lines[0] ?? '')
  if (!open || open.name !== 'code') return null

  let fallbackEnd = -1
  for (let i = 1; i < lines.length; i += 1) {
    const closeColons = matchFenceCloseLine(lines[i] ?? '', open.colons)
    if (closeColons > 0) {
      if (open.colons >= 4 || legacyImmediateBoundary(lines, i)) {
        const meta = parseCodeFenceMeta(open.header)
        return {
          raw: lines.slice(0, i + 1).join('\n'),
          language: meta.language,
          id: meta.id || open.trailingStampId,
          body: lines.slice(1, i).join('\n'),
        }
      }
      fallbackEnd = i
    }
  }
  if (fallbackEnd < 0) return null
  const meta = parseCodeFenceMeta(open.header)
  return {
    raw: lines.slice(0, fallbackEnd + 1).join('\n'),
    language: meta.language,
    id: meta.id || open.trailingStampId,
    body: lines.slice(1, fallbackEnd).join('\n'),
  }
}

export function formatCodeFence(language: string, id: string, body: string) {
  const bits: string[] = []
  const lang = language.trim()
  if (lang) bits.push(`lang=${lang}`)
  if (id.trim()) bits.push(`id=${id.trim()}`)
  const marker = fenceMarkerForBody(body, 3)
  const open = bits.length ? `${marker}code {${bits.join(' ')}}` : `${marker}code`
  return `${open}\n${body}\n${marker}`
}

export function withCodeFenceId(firstLine: string, id: string) {
  const open = parseFenceOpenLine(firstLine)
  if (!open || open.name !== 'code') return null
  const meta = open.header.trim()
  if (/\bid=/.test(meta)) return firstLine
  const next = meta ? `${meta} id=${id}` : `id=${id}`
  return `${':'.repeat(open.colons)}code {${next}}`
}
