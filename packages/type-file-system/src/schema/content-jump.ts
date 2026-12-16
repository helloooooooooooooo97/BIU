export const CONTENT_JUMP_EVENT = 'biu:content-jump' as const

export type ContentJumpHunk = {
  start_line: number
  end_line: number
  text?: string
  before_text?: string
  prefix?: string
  suffix?: string
}

export type ContentJump = {
  path: string
  start_line: number
  end_line: number
  text?: string
  before_text?: string
  prefix?: string
  suffix?: string
  hunks?: ContentJumpHunk[]
  navigate?: boolean
}

function parseJumpContext(raw: unknown, edge: 'prefix' | 'suffix'): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const max = 200
  if (raw.length <= max) return raw
  return edge === 'prefix' ? raw.slice(-max) : raw.slice(0, max)
}

function parseContentJumpHunk(raw: unknown): ContentJumpHunk | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as {
    start_line?: unknown
    end_line?: unknown
    text?: unknown
    before_text?: unknown
    prefix?: unknown
    suffix?: unknown
  }
  const start = Number(rec.start_line)
  if (!Number.isInteger(start) || start < 1) return null
  const endRaw = Number(rec.end_line)
  const end = Number.isInteger(endRaw) && endRaw >= start ? endRaw : start
  const text = typeof rec.text === 'string' ? rec.text.trim() : ''
  const beforeText = typeof rec.before_text === 'string' ? rec.before_text.trim() : ''
  const prefix = parseJumpContext(rec.prefix, 'prefix')
  const suffix = parseJumpContext(rec.suffix, 'suffix')
  return {
    start_line: start,
    end_line: end,
    ...(text ? { text } : {}),
    ...(beforeText ? { before_text: beforeText } : {}),
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
  }
}

export function parseContentJump(raw: unknown): ContentJump | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as {
    path?: unknown
    start_line?: unknown
    end_line?: unknown
    text?: unknown
    before_text?: unknown
    prefix?: unknown
    suffix?: unknown
    hunks?: unknown
    navigate?: unknown
  }
  const start = Number(rec.start_line)
  if (!Number.isInteger(start) || start < 1) return null
  const endRaw = Number(rec.end_line)
  const end = Number.isInteger(endRaw) && endRaw >= start ? endRaw : start
  const text = typeof rec.text === 'string' ? rec.text.trim() : ''
  const beforeText = typeof rec.before_text === 'string' ? rec.before_text.trim() : ''
  const prefix = parseJumpContext(rec.prefix, 'prefix')
  const suffix = parseJumpContext(rec.suffix, 'suffix')
  const hunks = Array.isArray(rec.hunks)
    ? rec.hunks.map((item) => parseContentJumpHunk(item)).filter((item): item is ContentJumpHunk => item !== null)
    : []
  return {
    path: String(rec.path ?? ''),
    start_line: start,
    end_line: end,
    ...(text ? { text } : {}),
    ...(beforeText ? { before_text: beforeText } : {}),
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    ...(hunks.length ? { hunks } : {}),
    ...(rec.navigate === true ? { navigate: true } : {}),
  }
}
