import { stringify as stringifyYaml } from 'yaml'
import type { BiuAgentArchiveRecord, BiuPageArchiveRecord } from '@biu/types/archive'

function hasValue(value: unknown): boolean {
  if (value == null || value === '') return false
  if (typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.values(value as Record<string, unknown>).some(hasValue)
  return String(value).trim() !== ''
}

function asIso(value: unknown): string | undefined {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return undefined
  const date = new Date(n)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

export function renderPageMarkdown(record: BiuPageArchiveRecord, exportedAt: string): string {
  const matter: Record<string, unknown> = {
    title: record.meta.title || 'Untitled',
  }
  if (record.meta.emoji) matter.emoji = record.meta.emoji
  if (Array.isArray(record.meta.tags) && record.meta.tags.length) matter.tags = record.meta.tags
  if (record.meta.tag && Array.isArray(record.meta.tag.tags) && record.meta.tag.tags.length) {
    const cleanValues: Record<string, Record<string, unknown>> = {}
    for (const id of record.meta.tag.tags) {
      const bag = record.meta.tag.values?.[id]
      if (!bag) continue
      const filtered: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(bag)) {
        if (hasValue(v)) filtered[k] = v
      }
      if (Object.keys(filtered).length) cleanValues[id] = filtered
    }
    matter.tag = Object.keys(cleanValues).length
      ? { tags: record.meta.tag.tags, values: cleanValues }
      : { tags: record.meta.tag.tags }
  }
  const createdAt = asIso(record.meta.createdAt)
  if (createdAt) matter.createdAt = createdAt
  const updatedAt = asIso(record.meta.updatedAt)
  if (updatedAt) matter.updatedAt = updatedAt
  matter.exportedAt = exportedAt

  const yaml = stringifyYaml(matter, { lineWidth: 0 }).trimEnd()
  const body = String(record.content.body ?? '').replace(/^\n/, '')
  return `---\n${yaml}\n---\n${body}${body && !body.endsWith('\n') ? '\n' : ''}`
}

function escapeSummaryText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function fencedBlock(content: string, lang = ''): string {
  const text = String(content ?? '')
  const fence = text.includes('```') ? '~~~~' : '```'
  return `${fence}${lang}\n${text}\n${fence}`
}

export function renderAgentMarkdown(
  record: BiuAgentArchiveRecord,
  opts: { exportedAt: string; redacted: boolean; includeRawToolOutput: boolean },
): string {
  const cfg = (record.meta.config ?? {}) as Record<string, unknown>
  const events = record.events ?? []

  let turnCount = 0
  for (const ev of events) {
    if (ev.type === 'user/message') turnCount += 1
  }

  const matter: Record<string, unknown> = {
    title: record.meta.title || 'Untitled Agent',
    kind: 'agent',
    exportedAt: opts.exportedAt,
    turns: turnCount,
    redacted: opts.redacted,
  }
  if (typeof cfg.runtime === 'string' && cfg.runtime) matter.runtime = cfg.runtime
  if (typeof cfg.provider === 'string' && cfg.provider) matter.provider = cfg.provider
  if (typeof cfg.model === 'string' && cfg.model) matter.model = cfg.model
  if (record.meta.projectHint?.name) {
    matter.project = record.meta.projectHint.branch
      ? `${record.meta.projectHint.name} (${record.meta.projectHint.branch})`
      : record.meta.projectHint.name
  }

  const lines: string[] = [
    '---',
    stringifyYaml(matter, { lineWidth: 0 }).trimEnd(),
    '---',
    '',
    `# ${record.meta.title || 'Untitled Agent'}`,
    '',
  ]

  const toolCallsById = new Map<string, { name: string; arguments: string }>()

  for (const ev of events) {
    const type = String(ev.type ?? '')
    if (type === 'user/message') {
      const text = String(ev.text ?? '').trim()
      const images = Array.isArray(ev.images)
        ? (ev.images as Array<{ name?: string; url?: string }>)
        : []
      lines.push('## User', '')
      if (text) lines.push(text, '')
      for (const img of images) {
        if (img?.url) {
          lines.push(`![${img.name || 'image'}](${img.url})`, '')
        }
      }
      continue
    }

    if (type === 'assistant/message') {
      const text = String(ev.text ?? '').trim()
      if (text) {
        lines.push('## Assistant', '', text, '')
      }
      continue
    }

    if (type === 'tool/call') {
      const id = String(ev.id ?? '')
      const name = String(ev.name ?? 'tool')
      const args = String(ev.arguments ?? '')
      if (id) toolCallsById.set(id, { name, arguments: args })
      continue
    }

    if (type === 'tool/result') {
      const id = String(ev.id ?? '')
      const name = String(ev.name ?? toolCallsById.get(id)?.name ?? 'tool')
      const ok = ev.ok !== false
      const detail = String(ev.detail ?? '').trim()
      const callArgs = id ? toolCallsById.get(id)?.arguments : undefined
      const status = ok ? 'ok' : 'error'
      lines.push(
        `<details>`,
        `<summary>Tool: ${escapeSummaryText(name)} (${status})</summary>`,
        '',
      )
      if (callArgs) {
        lines.push('**Arguments**', '', fencedBlock(callArgs, 'json'), '')
      }
      if (detail) {
        lines.push('**Output**', '', fencedBlock(detail), '')
      }
      lines.push('</details>', '')
      continue
    }

    if (type === 'system/compact') {
      const text = String(ev.text ?? '').trim()
      if (text) {
        lines.push('> **Context Summary**', '>', ...text.split('\n').map((l) => `> ${l}`), '')
      }
    }
  }

  return `${lines.join('\n').trimEnd()}\n`
}
