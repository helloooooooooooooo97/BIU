import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import { memo, useEffect, useState } from 'react'
import { ChevronDownIcon, ChevronRightIcon, CircleStackIcon } from '@heroicons/react/16/solid'
import { CONTENT_JUMP_EVENT, type ContentJumpHunk } from '@biu/type-file-system'
import { useT } from '@biu/public-i18n/react'
import { lineDiff, type DiffLine } from './tool-format.ts'
import { CHAT_I18N_NS } from './locales/index.ts'

export type ContentEditRow = {
  path: string
  title: string
  added: number
  removed: number
  jump_line: number
  reverted?: boolean
  kind?: 'content' | 'create' | 'update' | 'delete'
}

export const INSPECTOR_REVEAL_EVENT = 'biu:inspector-reveal'

export function recordParts(path: string) {
  const parts = path.split('/').filter(Boolean)
  if (parts.length < 2) return null
  return { collection: `/${parts[0]}`, recordId: parts.slice(1).join('/') }
}

export function contentEditLabel(file: ContentEditRow, files: ContentEditRow[]) {
  const title = file.title.trim() || file.path
  const dup = files.filter((row) => (row.title.trim() || row.path) === title).length > 1
  if (!dup) return title
  const id = recordParts(file.path)?.recordId
  return id ? `${title} · ${id}` : title
}

const HUNK_CONTEXT_LINES = 2
const MAX_BEFORE_TEXT_LEN = 2000

function contextAroundLines(lines: readonly string[], startLine: number, endLine: number) {
  const pre: string[] = []
  for (let i = startLine - 2; i >= 0 && pre.length < HUNK_CONTEXT_LINES; i -= 1) {
    if (lines[i]?.trim()) pre.unshift(lines[i]!)
  }
  const suf: string[] = []
  for (let i = endLine; i < lines.length && suf.length < HUNK_CONTEXT_LINES; i += 1) {
    if (lines[i]?.trim()) suf.push(lines[i]!)
  }
  return {
    prefix: pre.join('\n'),
    suffix: suf.join('\n'),
  }
}

export type SnapshotJumpPayload = {
  start_line: number
  end_line: number
  text?: string
  before_text?: string
  prefix?: string
  suffix?: string
  hunks?: ContentJumpHunk[]
}

/**
 * 基于行级 diff 将 (before, after) 拆成按改动块（hunk）组织的跳转锚点：
 * - 单处改动直接返回主区间 + 上下文（prefix/suffix）及可选 before_text；
 * - 多处离散改动通过 hunks 分别定位，避免把中间未改段落一起高亮。
 */
export function addedJumpFromSnapshot(before: string, after: string): SnapshotJumpPayload {
  const normBefore = before.replace(/\r\n?/g, '\n')
  const normAfter = after.replace(/\r\n?/g, '\n')
  const afterLines = normAfter ? normAfter.split('\n') : []
  const diff = lineDiff(normBefore, normAfter)

  const hunks: ContentJumpHunk[] = []
  let firstRemoveAnchorLine: number | null = null
  let lastSeenNewLine = 1
  let i = 0

  while (i < diff.length) {
    const row = diff[i]!
    if (row.type === 'equal') {
      if (row.newLine != null) lastSeenNewLine = row.newLine
      i += 1
      continue
    }
    const added: Array<{ line: number; text: string }> = []
    const removed: string[] = []
    const anchorLine = Math.min(Math.max(1, lastSeenNewLine), Math.max(afterLines.length, 1))
    while (i < diff.length && diff[i]!.type !== 'equal') {
      const cur = diff[i]!
      if (cur.type === 'add' && cur.newLine != null) {
        added.push({ line: cur.newLine, text: cur.text })
        lastSeenNewLine = cur.newLine
      } else if (cur.type === 'remove') {
        removed.push(cur.text)
      }
      i += 1
    }

    let firstIdx = 0
    while (firstIdx < added.length && !added[firstIdx]!.text.trim()) firstIdx += 1
    let lastIdx = added.length - 1
    while (lastIdx >= firstIdx && !added[lastIdx]!.text.trim()) lastIdx -= 1

    if (firstIdx <= lastIdx) {
      const startLine = added[firstIdx]!.line
      const endLine = added[lastIdx]!.line
      const text = afterLines.slice(startLine - 1, endLine).join('\n')
      const { prefix, suffix } = contextAroundLines(afterLines, startLine, endLine)
      const beforeText = removed.join('\n').trim()
      hunks.push({
        start_line: startLine,
        end_line: endLine,
        ...(text.trim() ? { text } : {}),
        ...(beforeText && beforeText.length <= MAX_BEFORE_TEXT_LEN ? { before_text: beforeText } : {}),
        ...(prefix ? { prefix } : {}),
        ...(suffix ? { suffix } : {}),
      })
    } else if (removed.length && firstRemoveAnchorLine == null) {
      firstRemoveAnchorLine = anchorLine
    }
  }

  if (hunks.length === 1) {
    return hunks[0]!
  }
  if (hunks.length > 1) {
    const first = hunks[0]!
    const last = hunks[hunks.length - 1]!
    return {
      start_line: first.start_line,
      end_line: last.end_line,
      ...(first.text ? { text: first.text } : {}),
      hunks,
    }
  }
  const fallbackLine = firstRemoveAnchorLine ?? 1
  return { start_line: fallbackLine, end_line: fallbackLine }
}

/** 右侧检查器打开记录并跳到改动行；不改中间主界面、不关聊天。 */
export function revealContentEdit(
  path: string,
  jumpLine: number,
  scope?: { sessionId?: string; turn?: number },
) {
  const parts = recordParts(path)
  if (parts) {
    emitAppEvent(INSPECTOR_REVEAL_EVENT, {
      collection: parts.collection,
      recordId: parts.recordId,
      unique: true,
    })
  }
  const fire = (extra?: Partial<SnapshotJumpPayload>) => {
    emitAppEvent(CONTENT_JUMP_EVENT, {
      path,
      start_line: extra?.start_line ?? jumpLine,
      end_line: extra?.end_line ?? extra?.start_line ?? jumpLine,
      navigate: true,
      ...(extra?.text ? { text: extra.text } : {}),
      ...(extra?.before_text ? { before_text: extra.before_text } : {}),
      ...(extra?.prefix ? { prefix: extra.prefix } : {}),
      ...(extra?.suffix ? { suffix: extra.suffix } : {}),
      ...(extra?.hunks?.length ? { hunks: extra.hunks } : {}),
    })
  }
  const sessionId = scope?.sessionId?.trim()
  const turn = scope?.turn
  if (!sessionId || turn == null) {
    fire()
    return
  }
  const qs = new URLSearchParams({ session: sessionId, turn: String(turn), path })
  void apiFetch(`/api/content-turns/file?${qs}`)
    .then(async (res) => {
      if (!res.ok) {
        fire()
        return
      }
      const body = (await res.json()) as { before?: string; after?: string }
      fire(addedJumpFromSnapshot(body.before ?? '', body.after ?? ''))
    })
    .catch(() => fire())
}

export type NumberedDiffLine = DiffLine & { oldLine?: number; newLine?: number }
export type CompactDiffRow = NumberedDiffLine | { type: 'skip'; count: number; oldFrom?: number; oldTo?: number; newFrom?: number; newTo?: number }

export function numberDiffLines(lines: DiffLine[]): NumberedDiffLine[] {
  let oldLine = 1
  let newLine = 1
  return lines.map((line) => {
    if (line.type === 'equal') {
      const row = { ...line, oldLine, newLine }
      oldLine += 1
      newLine += 1
      return row
    }
    if (line.type === 'remove') {
      const row = { ...line, oldLine }
      oldLine += 1
      return row
    }
    const row = { ...line, newLine }
    newLine += 1
    return row
  })
}

/** 改动附近留两行上下文，中间未改的行收成「未改 N 行」。 */
export function compactEqualLines(lines: NumberedDiffLine[], context = 2, minSkip = 4): CompactDiffRow[] {
  const keep = new Array(lines.length).fill(false)
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]?.type !== 'equal') {
      for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true
    }
  }
  if (!keep.some(Boolean)) return lines
  const out: CompactDiffRow[] = []
  let i = 0
  while (i < lines.length) {
    if (keep[i]) {
      out.push(lines[i]!)
      i += 1
      continue
    }
    let n = 0
    const start = i
    while (i < lines.length && !keep[i]) {
      n += 1
      i += 1
    }
    if (n >= minSkip) {
      const first = lines[start]
      const last = lines[i - 1]
      out.push({
        type: 'skip',
        count: n,
        oldFrom: first?.oldLine,
        oldTo: last?.oldLine,
        newFrom: first?.newLine,
        newTo: last?.newLine,
      })
    } else {
      for (let k = start; k < i; k++) out.push(lines[k]!)
    }
  }
  return out
}

function FileDiffView({ sessionId, turn, path }: { sessionId: string; turn: number; path: string }) {
  const t = useT(CHAT_I18N_NS)
  const [state, setState] = useState<'load' | 'gone' | 'ok'>('load')
  const [rows, setRows] = useState<CompactDiffRow[]>([])

  useEffect(() => {
    const ac = new AbortController()
    setState('load')
    const qs = new URLSearchParams({ session: sessionId, turn: String(turn), path })
    void apiFetch(`/api/content-turns/file?${qs}`, { signal: ac.signal })
      .then(async (res) => {
        if (!res.ok) {
          setState('gone')
          return
        }
        const body = (await res.json()) as { before?: string; after?: string }
        setRows(compactEqualLines(numberDiffLines(lineDiff(body.before ?? '', body.after ?? ''))))
        setState('ok')
      })
      .catch((error: unknown) => {
        if ((error as { name?: string }).name === 'AbortError') return
        setState('gone')
      })
    return () => ac.abort()
  }, [sessionId, turn, path])

  if (state === 'load') {
    return <div className="px-3 py-2 text-[length:var(--biu-font-size-2)] text-(--biu-color-text-subtle)">{t('contentEdits.loadingDiff')}</div>
  }
  if (state === 'gone') {
    return <div className="px-3 py-2 text-[length:var(--biu-font-size-2)] text-(--biu-color-text-subtle)">{t('contentEdits.expiredDiff')}</div>
  }
  return (
    <pre
      className="max-h-80 overflow-auto border-t border-(--biu-color-border) py-1 font-mono text-[length:var(--biu-font-size-2)] leading-5"
      data-testid="content-edit-diff"
    >
      {rows.map((line, index) => {
        if (line.type === 'skip') {
          return (
            <div key={`skip-${index}`} className="flex px-3 py-0.5 text-(--biu-color-text-muted)">
              <span className="w-7 shrink-0" />
              <span className="min-w-0 flex-1 px-2 text-center">{t('contentEdits.unchangedLines', { count: line.count })}</span>
            </div>
          )
        }
        const lineNo = line.type === 'remove' ? line.oldLine : line.newLine
        const prefix = line.type === 'add' ? '+' : line.type === 'remove' ? '−' : ' '
        const rowClass =
          line.type === 'add'
            ? 'bg-[color-mix(in_srgb,var(--biu-color-ink-green)_22%,transparent)] text-[var(--biu-color-ink-green)]'
            : line.type === 'remove'
              ? 'bg-[color-mix(in_srgb,var(--biu-color-ink-red)_22%,transparent)] text-[var(--biu-color-ink-red)]'
              : 'text-(--biu-color-text)'
        return (
          <div
            key={`${index}-${line.type}`}
            className={`flex whitespace-pre-wrap break-all px-3 ${rowClass}`}
            data-old-line={line.oldLine ?? ''}
            data-new-line={line.newLine ?? ''}
          >
            <span className="w-7 shrink-0 select-none text-right tabular-nums text-(--biu-color-text-muted)">{lineNo ?? ''}</span>
            <span className="w-4 shrink-0 select-none px-1 opacity-70">{prefix}</span>
            <span className="min-w-0 flex-1">{line.text || ' '}</span>
          </div>
        )
      })}
    </pre>
  )
}

export const ContentEditsTable = memo(function ContentEditsTable({
  files,
  sessionId,
  turn,
}: {
  files: ContentEditRow[]
  sessionId?: string
  turn?: number
}) {
  const t = useT(CHAT_I18N_NS)
  const visible = files.filter((file) => (file.kind === 'content' || !file.kind) && (file.added || file.removed))
  const [diffPath, setDiffPath] = useState<string | null>(null)
  if (!visible.length) return null
  const added = visible.reduce((n, file) => n + file.added, 0)
  const removed = visible.reduce((n, file) => n + file.removed, 0)

  return (
    <div
      className="overflow-hidden rounded-[10px] border border-(--biu-color-border) bg-(color-mix(in_srgb,var(--biu-color-bg-subtle)_65%,transparent))"
      data-testid="content-edits-table"
    >
      <div className="flex items-center justify-between gap-2 border-b border-(--biu-color-border) px-3 py-2">
        <div className="content-edits-ink flex min-w-0 items-center gap-1.5 text-[length:var(--biu-font-size-2)] font-semibold">
          <CircleStackIcon className="content-edits-icon size-3.5 shrink-0" aria-hidden />
          {t('contentEdits.title')}
        </div>
        <div className="flex items-center gap-2 text-[length:var(--biu-font-size-2)] font-semibold tabular-nums">
          <span className="text-[var(--biu-color-ink-green)]">+{added}</span>
          <span className="text-[var(--biu-color-ink-red)]">−{removed}</span>
        </div>
      </div>
      <ul className="m-0 list-none p-0">
        {visible.map((file) => {
          const shown = diffPath === file.path
          const label = contentEditLabel(file, visible)
          return (
            <li key={file.path} className="border-t border-(--biu-color-border) first:border-t-0">
              <div className="flex items-center gap-2 px-3 py-1.5">
                <button
                  type="button"
                  className="content-edits-icon shrink-0"
                  aria-expanded={shown}
                  aria-label={shown ? t('contentEdits.collapseDiff', { label }) : t('contentEdits.expandDiff', { label })}
                  onClick={() => setDiffPath(shown ? null : file.path)}
                >
                  {shown ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
                </button>
                <button
                  type="button"
                  className="content-edits-ink min-w-0 flex-1 truncate text-left text-[length:var(--biu-font-size-2)] font-semibold hover:underline"
                  title={file.path}
                  onClick={() => revealContentEdit(file.path, file.jump_line, { sessionId, turn })}
                >
                  {contentEditLabel(file, visible)}
                </button>
                <button
                  type="button"
                  className="text-[length:var(--biu-font-size-2)] font-semibold tabular-nums text-[var(--biu-color-ink-green)] hover:underline"
                  onClick={() => revealContentEdit(file.path, file.jump_line, { sessionId, turn })}
                >
                  +{file.added}
                </button>
                <button
                  type="button"
                  className="text-[length:var(--biu-font-size-2)] font-semibold tabular-nums text-[var(--biu-color-ink-red)] hover:underline"
                  onClick={() => revealContentEdit(file.path, file.jump_line, { sessionId, turn })}
                >
                  −{file.removed}
                </button>
              </div>
              {shown && sessionId && turn != null ? <FileDiffView sessionId={sessionId} turn={turn} path={file.path} /> : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
})
