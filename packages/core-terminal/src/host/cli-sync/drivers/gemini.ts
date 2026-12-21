import { readFile, stat } from 'node:fs/promises'
import {
  asNonNegNumber,
  asRecord,
  asString,
  blocksToText,
  buildUsage,
  capDetail,
  createParseContext,
  isBiuHandoffText,
  sha,
  stringifyArgs,
  type CliSyncDriver,
  type CliSyncSessionEventInput,
  type GeminiCursor,
  type JsonlCursor,
  type SnapshotReadResult,
  type TranscriptParseContext,
} from '../types.ts'

function geminiResultDetail(call: Record<string, unknown>, max: number): string {
  const pieces: string[] = []
  const results = Array.isArray(call.result) ? (call.result as unknown[]) : call.result != null ? [call.result] : []
  for (const r of results) {
    const fr = asRecord(asRecord(r)?.functionResponse)
    const resp = asRecord(fr?.response)
    if (resp) pieces.push(typeof resp.output === 'string' ? resp.output : stringifyArgs(resp))
    else if (typeof r === 'string') pieces.push(r)
  }
  if (pieces.length === 0 && typeof call.resultDisplay === 'string') pieces.push(call.resultDisplay)
  return capDetail(pieces.join('\n'), max)
}

/** 解析 Gemini CLI chat JSON（整份文件）中 messages[from..]。 */
export function parseGeminiTranscript(
  json: unknown,
  fromIndex: number,
  ctx?: TranscriptParseContext,
): { events: CliSyncSessionEventInput[]; messageCount: number; sessionId?: string } {
  const c = ctx ?? createParseContext()
  const root = asRecord(json)
  const messages = Array.isArray(root?.messages) ? (root!.messages as unknown[]) : []
  const sessionId = asString(root?.sessionId)
  const events: CliSyncSessionEventInput[] = []
  for (let i = Math.max(0, fromIndex); i < messages.length; i++) {
    const m = asRecord(messages[i])
    if (!m) continue
    const mid = asString(m.id) ?? `idx${i}:${sha(JSON.stringify(m))}`
    const kind = asString(m.type) ?? asString(m.role)
    const text = blocksToText(m.content) || (typeof m.displayContent === 'string' ? m.displayContent : '')
    if (kind === 'user') {
      if (text.trim()) {
        if (isBiuHandoffText(text)) {
          c.suppressHandoffTurn = true
        } else {
          c.suppressHandoffTurn = false
          events.push({ type: 'user/message', text, externalId: `gemini:${mid}` })
        }
      }
    } else if (kind === 'gemini' || kind === 'assistant' || kind === 'model') {
      const calls = Array.isArray(m.toolCalls) ? (m.toolCalls as unknown[]) : []
      if (c.suppressedHandoffMessageIds?.has(mid)) {
        continue
      }
      if (c.suppressHandoffTurn) {
        ;(c.suppressedHandoffMessageIds ??= new Set()).add(mid)
        if (text.trim() && calls.length === 0) c.suppressHandoffTurn = false
        continue
      }
      const thoughts = Array.isArray(m.thoughts) ? (m.thoughts as unknown[]) : []
      const thoughtText = thoughts
        .map((th) => {
          const r = asRecord(th)
          if (!r) return typeof th === 'string' ? th : ''
          const subj = asString(r.subject)?.trim()
          const desc = asString(r.description)?.trim()
          return subj && desc ? `${subj}\n${desc}` : (desc || subj || '')
        })
        .filter(Boolean)
        .join('\n\n')
      if (thoughtText) {
        events.push({ type: 'assistant/chunk', channel: 'reasoning', text: thoughtText, externalId: `gemini:${mid}:think` })
      }
      const rawTok = asRecord(m.tokens)
      const geminiUsage = rawTok
        ? buildUsage(
            asNonNegNumber(rawTok.input) ?? 0,
            asNonNegNumber(rawTok.output) ?? 0,
            asNonNegNumber(rawTok.cached) ?? 0,
            asNonNegNumber(rawTok.total),
          )
        : undefined
      const mappedCalls: Array<{ id: string; name: string; arguments: string }> = []
      const toolEvents: CliSyncSessionEventInput[] = []
      for (const call of calls) {
        const cr = asRecord(call)
        if (!cr) continue
        const id = asString(cr.id) ?? `${mid}:${sha(JSON.stringify(cr))}`
        const name = asString(cr.name) ?? 'tool'
        const args = stringifyArgs(cr.args)
        c.toolNames.set(id, name)
        mappedCalls.push({ id, name, arguments: args })
        toolEvents.push({ type: 'tool/call', id, name, arguments: args, externalId: `gemini:call:${id}` })
        if (cr.result !== undefined || cr.status !== undefined) {
          const status = asString(cr.status)
          if (cr.result !== undefined || status === 'error' || status === 'cancelled' || status === 'success') {
            toolEvents.push({
              type: 'tool/result',
              id,
              name,
              ok: status !== 'error' && status !== 'cancelled',
              detail: geminiResultDetail(cr, c.maxToolDetailChars),
              externalId: `gemini:out:${id}`,
            })
          }
        }
      }
      if (text.trim() || mappedCalls.length > 0) {
        events.push({
          type: 'assistant/message',
          text: text.trim() ? text : '',
          ...(mappedCalls.length > 0 ? { tool_calls: mappedCalls } : {}),
          ...(geminiUsage ? { usage: geminiUsage } : {}),
          externalId: text.trim() ? `gemini:${mid}` : `gemini:${mid}:tools`,
        })
      }
      events.push(...toolEvents)
      if (text.trim() && calls.length === 0) events.push({ type: 'turn/end', reason: 'end_turn', externalId: `gemini:turnend:${mid}` })
    }
  }
  return { events, messageCount: messages.length, ...(sessionId ? { sessionId } : {}) }
}

// ───────────────────────── Snapshot reader & driver ─────────────────────────

export const geminiDriver: CliSyncDriver = {
  provider: 'gemini',
  isJsonSnapshot: true,
  allowUntouchedSeedFork: false,

  snapshotBaseline(): Set<string> {
    return new Set()
  },

  locateSessionFile(): string | undefined {
    return undefined
  },

  discoverNewFile(): string | undefined {
    return undefined
  },

  sessionIdFromFile(): string | undefined {
    return undefined
  },

  async readSnapshot(
    file: string,
    gemini: GeminiCursor,
    parse: TranscriptParseContext,
    applyCommit: (nextGemini: GeminiCursor, nextCursor: JsonlCursor) => void,
  ): Promise<SnapshotReadResult> {
    let st
    try {
      st = await stat(file)
    } catch {
      return { events: [], commit: () => undefined }
    }
    if (st.mtimeMs === gemini.mtimeMs && st.size === gemini.size) {
      return { events: [], fileSize: st.size, commit: () => undefined }
    }
    let json: unknown
    try {
      json = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      return { events: [], fileSize: st.size, commit: () => undefined } // 正在写入的半份 JSON：下次再读
    }
    const rescanFrom = Math.max(0, gemini.messageCount - 1)
    let parsed = parseGeminiTranscript(json, rescanFrom, parse)
    if (parsed.messageCount < gemini.messageCount) {
      parse.suppressHandoffTurn = undefined
      parse.suppressedHandoffMessageIds = undefined
      parsed = parseGeminiTranscript(json, 0, parse)
    }
    return {
      events: parsed.events,
      fileSize: st.size,
      ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
      commit: () => {
        applyCommit(
          { mtimeMs: st.mtimeMs, size: st.size, messageCount: parsed.messageCount },
          { byteOffset: st.size, ...(st.ino ? { ino: st.ino } : {}) },
        )
      },
    }
  },
}
