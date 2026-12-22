import { sumTrajectoryRowUsage, type TrajectoryRow, type TrajectoryUsage } from '@biu/web-session-view'

export type WaterfallFilter = 'all' | 'tools' | 'llm' | 'errors'
export type WaterfallSpanKind = 'tool' | 'llm' | 'user' | 'system' | 'edits' | 'other'
export type WaterfallSpanStatus = 'ok' | 'error' | 'pending'

export interface WaterfallSpan {
  id: string
  kind: WaterfallSpanKind
  status: WaterfallSpanStatus
  turn: number | null
  step: number | null
  title: string
  subtitle: string
  primarySeq: number
  callSeq?: number
  resultSeq?: number
  callId?: string
  usage?: TrajectoryUsage
  startTs?: number
  endTs?: number
  offsetMs?: number
  durationMs?: number
  isPoint?: boolean
  rawType: TrajectoryRow['type']
}

export interface WaterfallStepEnvelope {
  key: string
  step: number
  turn: number | null
  startSeq?: number
  endSeq?: number
  startTs?: number
  endTs?: number
  offsetMs?: number
  durationMs?: number
  usage?: TrajectoryUsage
  spans: WaterfallSpan[]
  toolCount: number
  llmCount: number
  errorCount: number
}

export interface WaterfallTurnGroup {
  key: string
  turn: number | null
  rows: TrajectoryRow[]
  startTs?: number
  endTs?: number
  durationMs?: number
  reason?: string
  status: 'ok' | 'warn' | 'error'
  usage?: TrajectoryUsage
  steps: WaterfallStepEnvelope[]
  looseSpans: WaterfallSpan[]
  allSpans: WaterfallSpan[]
  toolCount: number
  llmCount: number
  errorCount: number
}

export interface WaterfallModel {
  turns: WaterfallTurnGroup[]
  scaleMs: number
  hasTiming: boolean
  totalSpans: number
  totalTools: number
  totalLlm: number
  totalErrors: number
}

export interface WaterfallBarGeometry {
  leftPct: number
  widthPct: number
}

function validTs(ts: unknown): number | undefined {
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : undefined
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

function parseToolCallSummary(summary: string): { name: string; detail: string } {
  const openIdx = summary.indexOf('(')
  if (openIdx > 0) {
    const name = summary.slice(0, openIdx).trim()
    let args = summary.slice(openIdx + 1)
    if (args.endsWith(')')) args = args.slice(0, -1)
    return { name: name || 'tool', detail: args.trim() }
  }
  return { name: summary.trim() || 'tool', detail: '' }
}

function parseToolResultSummary(summary: string): { name: string; okFromText?: boolean; detail: string } {
  const arrowIdx = summary.indexOf(' → ')
  if (arrowIdx > 0) {
    const name = summary.slice(0, arrowIdx).trim()
    const rest = summary.slice(arrowIdx + 3)
    const okFromText = rest.startsWith('fail') ? false : rest.startsWith('ok') ? true : undefined
    const colonIdx = rest.indexOf(':')
    const detail = colonIdx >= 0 ? rest.slice(colonIdx + 1).trim() : rest.trim()
    return { name: name || 'tool', okFromText, detail }
  }
  return { name: 'tool', detail: summary.trim() }
}

function parseTurnEndReason(summary: string): string | undefined {
  const sep = summary.indexOf('·')
  if (sep >= 0) {
    const reason = summary.slice(sep + 1).trim()
    return reason || undefined
  }
  return undefined
}

function turnStatusFromReason(reason: string | undefined, errorCount: number): 'ok' | 'warn' | 'error' {
  if (errorCount > 0) return 'error'
  if (!reason) return 'ok'
  const lower = reason.toLowerCase()
  if (lower.includes('error') || lower.includes('fail')) return 'error'
  if (lower.includes('cancel') || lower.includes('abort') || lower.includes('limit') || lower.includes('timeout')) {
    return 'warn'
  }
  return 'ok'
}

export function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms === 0) return '0ms'
  if (ms < 1) return '<1ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) {
    const sec = ms / 1000
    const formatted = sec < 10 ? sec.toFixed(2) : sec.toFixed(1)
    return `${formatted.replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1')}s`
  }
  const mins = Math.floor(ms / 60_000)
  const remSec = Math.round((ms % 60_000) / 1000)
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`
}

export function buildRulerTicks(scaleMs: number): Array<{ pct: number; label: string }> {
  if (!Number.isFinite(scaleMs) || scaleMs <= 0) {
    return [
      { pct: 0, label: '0s' },
      { pct: 100, label: '—' },
    ]
  }
  return [0, 25, 50, 75, 100].map((pct) => ({
    pct,
    label: pct === 0 ? '0s' : formatDurationMs((scaleMs * pct) / 100),
  }))
}

export function computeBarGeometry(
  offsetMs: number | undefined,
  durationMs: number | undefined,
  scaleMs: number,
): WaterfallBarGeometry | null {
  if (offsetMs === undefined || !Number.isFinite(offsetMs)) return null
  if (!Number.isFinite(scaleMs) || scaleMs <= 0) {
    return { leftPct: 0, widthPct: 0 }
  }
  const safeOffset = Math.max(0, offsetMs)
  const leftPct = clamp((safeOffset / scaleMs) * 100, 0, 100)
  const safeDur = durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0
  const widthPct = clamp((safeDur / scaleMs) * 100, 0, Math.max(0, 100 - leftPct))
  return { leftPct, widthPct }
}

export function groupRowsByTurn(rows: TrajectoryRow[]) {
  const groups: Array<{ key: string; turn: number | null; rows: TrajectoryRow[] }> = []
  for (const row of rows) {
    const turn = row.turn ?? null
    const last = groups.at(-1)
    if (last && last.turn === turn) {
      last.rows.push(row)
      continue
    }
    groups.push({
      key: `${turn ?? 'meta'}-${row.seq}`,
      turn,
      rows: [row],
    })
  }
  return groups
}

export function buildTrajectoryWaterfall(rows: TrajectoryRow[]): WaterfallModel {
  const rawGroups = groupRowsByTurn(rows)
  const turns: WaterfallTurnGroup[] = []
  let maxTurnDurationMs = 0
  let hasTiming = false
  let totalSpans = 0
  let totalTools = 0
  let totalLlm = 0
  let totalErrors = 0

  for (const group of rawGroups) {
    let explicitStartTs: number | undefined
    let explicitEndTs: number | undefined
    let minTs: number | undefined
    let maxTs: number | undefined
    let reason: string | undefined

    for (const row of group.rows) {
      const ts = validTs(row.ts)
      if (ts !== undefined) {
        if (minTs === undefined || ts < minTs) minTs = ts
        if (maxTs === undefined || ts > maxTs) maxTs = ts
      }
      if (row.type === 'turn/start' && ts !== undefined && explicitStartTs === undefined) {
        explicitStartTs = ts
      }
      if (row.type === 'turn/end') {
        if (ts !== undefined) explicitEndTs = ts
        reason = parseTurnEndReason(row.summary) ?? reason
      }
    }

    const turnStartTs = explicitStartTs ?? minTs
    const turnEndTs = explicitEndTs ?? maxTs
    const turnDurationMs =
      turnStartTs !== undefined && turnEndTs !== undefined ? Math.max(0, turnEndTs - turnStartTs) : undefined

    if (turnStartTs !== undefined) hasTiming = true
    if (turnDurationMs !== undefined && turnDurationMs > maxTurnDurationMs) {
      maxTurnDurationMs = turnDurationMs
    }

    const stepMap = new Map<number, WaterfallStepEnvelope>()
    const stepOrder: number[] = []
    const ensureStep = (stepNum: number): WaterfallStepEnvelope => {
      let existing = stepMap.get(stepNum)
      if (!existing) {
        existing = {
          key: `${group.key}:step:${stepNum}`,
          step: stepNum,
          turn: group.turn,
          spans: [],
          toolCount: 0,
          llmCount: 0,
          errorCount: 0,
        }
        stepMap.set(stepNum, existing)
        stepOrder.push(stepNum)
      }
      return existing
    }

    const looseSpans: WaterfallSpan[] = []
    const allSpans: WaterfallSpan[] = []
    const openToolByCallId = new Map<string, WaterfallSpan>()
    const openToolsByName = new Map<string, WaterfallSpan[]>()
    let lastBoundaryTs: number | undefined = turnStartTs

    const pushSpan = (span: WaterfallSpan) => {
      allSpans.push(span)
      if (span.step != null) {
        ensureStep(span.step).spans.push(span)
      } else {
        looseSpans.push(span)
      }
    }

    for (const row of group.rows) {
      const ts = validTs(row.ts)
      const stepNum = row.step ?? null

      if (row.type === 'turn/start') {
        if (ts !== undefined) lastBoundaryTs = ts
        continue
      }
      if (row.type === 'turn/end') {
        continue
      }
      if (row.type === 'step/start') {
        if (stepNum != null) {
          const env = ensureStep(stepNum)
          if (env.startSeq === undefined) env.startSeq = row.seq
          if (ts !== undefined && (env.startTs === undefined || ts < env.startTs)) env.startTs = ts
        }
        if (ts !== undefined) lastBoundaryTs = ts
        continue
      }
      if (row.type === 'step/end') {
        if (stepNum != null) {
          const env = ensureStep(stepNum)
          env.endSeq = row.seq
          if (ts !== undefined && (env.endTs === undefined || ts > env.endTs)) env.endTs = ts
        }
        if (ts !== undefined) lastBoundaryTs = Math.max(lastBoundaryTs ?? ts, ts)
        continue
      }

      if (row.type === 'tool/call') {
        const parsed = parseToolCallSummary(row.summary)
        const existing = row.callId ? openToolByCallId.get(row.callId) : undefined
        if (existing) {
          existing.callSeq = row.seq
          existing.primarySeq = row.seq
          existing.title = parsed.name
          existing.subtitle = parsed.detail
          if (existing.startTs === undefined && ts !== undefined) existing.startTs = ts
          continue
        }
        const span: WaterfallSpan = {
          id: `span-tool-${row.callId ?? row.seq}`,
          kind: 'tool',
          status: 'pending',
          turn: group.turn,
          step: stepNum,
          title: parsed.name,
          subtitle: parsed.detail,
          primarySeq: row.seq,
          callSeq: row.seq,
          callId: row.callId,
          startTs: ts,
          endTs: ts,
          rawType: row.type,
        }
        pushSpan(span)
        if (row.callId) openToolByCallId.set(row.callId, span)
        const queue = openToolsByName.get(parsed.name) ?? []
        queue.push(span)
        openToolsByName.set(parsed.name, queue)
        continue
      }

      if (row.type === 'tool/result') {
        const parsed = parseToolResultSummary(row.summary)
        const isError = row.ok === false || (row.ok === undefined && parsed.okFromText === false)
        const status: WaterfallSpanStatus = isError ? 'error' : 'ok'

        let matched: WaterfallSpan | undefined
        if (row.callId) {
          matched = openToolByCallId.get(row.callId)
          if (matched) openToolByCallId.delete(row.callId)
        }
        if (!matched) {
          const queue = openToolsByName.get(parsed.name)
          while (queue && queue.length > 0) {
            const candidate = queue.shift()!
            if (candidate.resultSeq === undefined && (stepNum == null || candidate.step === stepNum)) {
              matched = candidate
              break
            }
          }
        } else {
          const queue = openToolsByName.get(matched.title)
          if (queue) {
            const idx = queue.indexOf(matched)
            if (idx >= 0) queue.splice(idx, 1)
          }
        }

        if (matched) {
          matched.resultSeq = row.seq
          matched.status = status
          if (!matched.subtitle && parsed.detail) matched.subtitle = parsed.detail
          if (isError && parsed.detail) {
            matched.subtitle = matched.subtitle ? `${matched.subtitle} · ${parsed.detail}` : parsed.detail
          }
          if (ts !== undefined) {
            matched.endTs = ts
            if (matched.startTs !== undefined) {
              matched.durationMs = Math.max(0, ts - matched.startTs)
            } else {
              matched.startTs = ts
            }
          }
        } else {
          const span: WaterfallSpan = {
            id: `span-tool-${row.callId ?? row.seq}`,
            kind: 'tool',
            status,
            turn: group.turn,
            step: stepNum,
            title: parsed.name,
            subtitle: parsed.detail,
            primarySeq: row.seq,
            resultSeq: row.seq,
            callId: row.callId,
            startTs: ts,
            endTs: ts,
            rawType: row.type,
          }
          pushSpan(span)
        }
        if (ts !== undefined) {
          lastBoundaryTs = lastBoundaryTs !== undefined ? Math.max(lastBoundaryTs, ts) : ts
        }
        continue
      }

      if (row.type === 'assistant/message') {
        const endTs = ts
        let startTs = ts
        let durationMs: number | undefined
        if (endTs !== undefined) {
          if (lastBoundaryTs !== undefined && lastBoundaryTs <= endTs) {
            startTs = lastBoundaryTs
            durationMs = Math.max(0, endTs - startTs)
          } else {
            startTs = endTs
            durationMs = 0
          }
          lastBoundaryTs = Math.max(lastBoundaryTs ?? endTs, endTs)
        }
        pushSpan({
          id: `span-llm-${row.seq}`,
          kind: 'llm',
          status: 'ok',
          turn: group.turn,
          step: stepNum,
          title: 'LLM',
          subtitle: row.summary,
          primarySeq: row.seq,
          usage: row.usage,
          startTs,
          endTs,
          durationMs,
          rawType: row.type,
        })
        continue
      }

      const kind: WaterfallSpanKind =
        row.type === 'user/message'
          ? 'user'
          : row.type === 'system/prompt'
            ? 'system'
            : row.type === 'content/edits'
              ? 'edits'
              : 'other'
      const title =
        kind === 'user'
          ? 'user'
          : kind === 'system'
            ? 'system'
            : kind === 'edits'
              ? 'edits'
              : row.type
      if (ts !== undefined) {
        lastBoundaryTs = lastBoundaryTs !== undefined ? Math.max(lastBoundaryTs, ts) : ts
      }
      pushSpan({
        id: `span-${row.seq}`,
        kind,
        status: 'ok',
        turn: group.turn,
        step: stepNum,
        title,
        subtitle: row.summary,
        primarySeq: row.seq,
        usage: row.usage,
        startTs: ts,
        endTs: ts,
        isPoint: true,
        rawType: row.type,
      })
    }

    // Finalize relative offsets & counts for spans and step envelopes
    let turnTools = 0
    let turnLlm = 0
    let turnErrors = 0

    for (const span of allSpans) {
      if (span.kind === 'tool') turnTools += 1
      if (span.kind === 'llm') turnLlm += 1
      if (span.status === 'error') turnErrors += 1
      if (turnStartTs !== undefined && span.startTs !== undefined) {
        span.offsetMs = Math.max(0, span.startTs - turnStartTs)
        if (span.durationMs === undefined && span.endTs !== undefined && !span.isPoint) {
          span.durationMs = Math.max(0, span.endTs - span.startTs)
        }
      }
    }

    const steps: WaterfallStepEnvelope[] = []
    for (const stepNum of stepOrder) {
      const env = stepMap.get(stepNum)!
      let stepMinTs = env.startTs
      let stepMaxTs = env.endTs
      for (const span of env.spans) {
        if (span.kind === 'tool') env.toolCount += 1
        if (span.kind === 'llm') env.llmCount += 1
        if (span.status === 'error') env.errorCount += 1
        if (span.startTs !== undefined && (stepMinTs === undefined || span.startTs < stepMinTs)) {
          stepMinTs = span.startTs
        }
        if (span.endTs !== undefined && (stepMaxTs === undefined || span.endTs > stepMaxTs)) {
          stepMaxTs = span.endTs
        }
      }
      env.startTs = stepMinTs
      env.endTs = stepMaxTs
      if (turnStartTs !== undefined && stepMinTs !== undefined) {
        env.offsetMs = Math.max(0, stepMinTs - turnStartTs)
        if (stepMaxTs !== undefined) {
          env.durationMs = Math.max(0, stepMaxTs - stepMinTs)
        }
      }
      env.usage = sumTrajectoryRowUsage(env.spans)
      steps.push(env)
    }

    const status = turnStatusFromReason(reason, turnErrors)
    turns.push({
      key: group.key,
      turn: group.turn,
      rows: group.rows,
      startTs: turnStartTs,
      endTs: turnEndTs,
      durationMs: turnDurationMs,
      reason,
      status,
      usage: sumTrajectoryRowUsage(group.rows),
      steps,
      looseSpans,
      allSpans,
      toolCount: turnTools,
      llmCount: turnLlm,
      errorCount: turnErrors,
    })

    totalSpans += allSpans.length
    totalTools += turnTools
    totalLlm += turnLlm
    totalErrors += turnErrors
  }

  return {
    turns,
    scaleMs: maxTurnDurationMs,
    hasTiming,
    totalSpans,
    totalTools,
    totalLlm,
    totalErrors,
  }
}

export function matchesWaterfallFilter(span: WaterfallSpan, filter: WaterfallFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'tools') return span.kind === 'tool'
  if (filter === 'llm') return span.kind === 'llm'
  if (filter === 'errors') return span.status === 'error'
  return true
}

export function filterWaterfallTurns(
  turns: WaterfallTurnGroup[],
  filter: WaterfallFilter,
): WaterfallTurnGroup[] {
  if (filter === 'all') return turns
  const out: WaterfallTurnGroup[] = []
  for (const turn of turns) {
    const looseSpans = turn.looseSpans.filter((span) => matchesWaterfallFilter(span, filter))
    const steps: WaterfallStepEnvelope[] = []
    for (const step of turn.steps) {
      const spans = step.spans.filter((span) => matchesWaterfallFilter(span, filter))
      if (spans.length > 0) {
        steps.push({ ...step, spans })
      }
    }
    const allSpans = [...looseSpans, ...steps.flatMap((step) => step.spans)]
    if (allSpans.length > 0 || (filter === 'errors' && turn.status === 'error')) {
      out.push({
        ...turn,
        looseSpans,
        steps,
        allSpans,
      })
    }
  }
  return out
}
