import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  asNonNegNumber,
  asRecord,
  asString,
  buildUsage,
  capDetail,
  createParseContext,
  isBiuHandoffText,
  parseJsonLine,
  type CliSyncDriver,
  type CliSyncSessionEventInput,
  type DriverDiscoverContext,
  type DriverScanContext,
  type TranscriptParseContext,
} from '../types.ts'

// ───────────────────────── Antigravity CLI (agy) ─────────────────────────

const AGY_USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/
const AGY_BIU_HEADER_RE = /^\[BIU Workbench\][\s\S]*?\n[ \t]*\n/
const AGY_LIVE_CONTEXT_MARKERS = ['\n\n当前界面（发送时的动态画面', '\n\nCurrent UI']
const AGY_META_LINE_RE = /^(?:[ \t]*(?:Created At|Completed At):[^\n]*(?:\n|$))+/

const AGY_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AGY_TRANSCRIPT_REL = ['.system_generated', 'logs', 'transcript.jsonl']

const AGY_IN_FLIGHT_STATUSES = new Set(['RUNNING', 'PENDING', 'GENERATING', 'IN_PROGRESS', 'STARTED'])
const AGY_CANCELLED_STATUSES = new Set(['CANCELED', 'CANCELLED', 'INTERRUPTED', 'ABORTED'])
const AGY_ERROR_STATUSES = new Set(['ERROR', 'FAILED'])
const AGY_LOCAL_SLASH_COMMANDS = new Set([
  '/config',
  '/help',
  '/clear',
  '/model',
  '/exit',
  '/permissions',
  '/status',
  '/settings',
])

/** 清理 BIU 自己的包装（头部 `[BIU Workbench] …` 段 + 尾部实时界面上下文），还原用户真实 prompt。 */
export function cleanAgyUserText(raw: string): string {
  let text = raw
  const m = AGY_USER_REQUEST_RE.exec(text)
  text = m ? m[1]! : text
  text = text.trim()
  if (text.startsWith('[BIU Workbench]')) {
    const stripped = text.replace(AGY_BIU_HEADER_RE, '')
    // 整段都是头部（没有空行分隔）时保持原样，避免吞掉用户文本
    if (stripped !== text) text = stripped
  }
  let cut = -1
  for (const marker of AGY_LIVE_CONTEXT_MARKERS) {
    const idx = text.indexOf(marker)
    if (idx >= 0 && (cut < 0 || idx < cut)) cut = idx
  }
  if (cut >= 0) text = text.slice(0, cut)
  return text.trim()
}

export function isAgyLocalSlashCommand(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return false
  const cmd = trimmed.split(/\s+/)[0]?.toLowerCase() ?? ''
  return AGY_LOCAL_SLASH_COMMANDS.has(cmd)
}

function agyTerminalCloseReason(status?: string): 'cancelled' | 'error' | null {
  if (!status) return null
  const upper = status.trim().toUpperCase()
  if (AGY_CANCELLED_STATUSES.has(upper)) return 'cancelled'
  if (AGY_ERROR_STATUSES.has(upper)) return 'error'
  return null
}

/** 解析一行 Antigravity CLI（agy）`.system_generated/logs/transcript.jsonl`。sessionId 取自 ctx.sessionId。 */
export function parseAgyTranscriptLine(line: unknown, ctx?: TranscriptParseContext): CliSyncSessionEventInput[] {
  const rec = parseJsonLine(line)
  const c = ctx ?? createParseContext()
  const out: CliSyncSessionEventInput[] = []
  if (!rec) return out
  const type = asString(rec.type)
  const source = asString(rec.source)
  const status = asString(rec.status)
  const upperStatus = status?.toUpperCase()
  if (upperStatus && AGY_IN_FLIGHT_STATUSES.has(upperStatus)) return out
  const terminalCloseReason = agyTerminalCloseReason(status)
  const stepRaw = rec.step_index
  const step = typeof stepRaw === 'number' ? stepRaw : Number(stepRaw)
  if (!Number.isFinite(step)) return out
  const sid = c.sessionId ?? 'unknown'
  const occMap = (c.agyStepOccurrence ??= new Map<number, number>())
  const occ = (occMap.get(step) ?? 0) + 1
  occMap.set(step, occ)
  const prefix = occ > 1 ? `agy:${sid}:${step}:dup${occ}` : `agy:${sid}:${step}`

  if (type === 'ERROR_MESSAGE') {
    if (c.suppressHandoffTurn) {
      c.suppressHandoffTurn = false
      return out
    }
    out.push({ type: 'turn/end', reason: 'error', externalId: `${prefix}:err-end` })
    return out
  }
  if (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM') return out
  const content = asString(rec.content)
  const pending = (c.agyPendingTools ??= [])

  if (type === 'USER_INPUT') {
    if (terminalCloseReason) {
      if (c.suppressHandoffTurn) {
        c.suppressHandoffTurn = false
        return out
      }
      out.push({ type: 'turn/end', reason: terminalCloseReason, externalId: `${prefix}:end` })
      return out
    }
    if (content === undefined) return out
    const text = cleanAgyUserText(content)
    if (text) {
      if (isAgyLocalSlashCommand(text)) return out
      if (isBiuHandoffText(text)) {
        c.suppressHandoffTurn = true
      } else {
        c.suppressHandoffTurn = false
        out.push({ type: 'user/message', text, externalId: `${prefix}:user` })
      }
    }
    return out
  }

  if (type === 'PLANNER_RESPONSE') {
    const calls = Array.isArray(rec.tool_calls) ? (rec.tool_calls as unknown[]) : []
    const isCancelled = Boolean(upperStatus && AGY_CANCELLED_STATUSES.has(upperStatus))
    const isError = Boolean(upperStatus && AGY_ERROR_STATUSES.has(upperStatus))
    if (c.suppressHandoffTurn) {
      if (terminalCloseReason || (calls.length === 0 && content && content.trim())) {
        c.suppressHandoffTurn = false
      }
      return out
    }
    const thinking = asString(rec.thinking)?.trim()
    if (thinking) {
      out.push({ type: 'assistant/chunk', channel: 'reasoning', text: thinking, externalId: `${prefix}:think` })
    }
    if (isCancelled) {
      if (content && content.trim()) {
        out.push({ type: 'assistant/message', text: content, externalId: `${prefix}:assistant` })
      }
      out.push({ type: 'turn/end', reason: 'cancelled', externalId: `${prefix}:end` })
      return out
    }
    if (isError) {
      if (content && content.trim()) {
        out.push({ type: 'assistant/message', text: content, externalId: `${prefix}:assistant` })
      }
      out.push({ type: 'turn/end', reason: 'error', externalId: `${prefix}:end` })
      return out
    }
    const rawInput = asNonNegNumber(rec.input_tokens) ?? 0
    const cacheRead = asNonNegNumber(rec.cache_read_tokens) ?? 0
    const output = asNonNegNumber(rec.output_tokens) ?? 0
    const usage = buildUsage(rawInput + cacheRead, output, cacheRead)

    const mappedCalls: Array<{ id: string; name: string; arguments: string }> = []
    calls.forEach((call, i) => {
      const cr = asRecord(call)
      if (!cr) return
      const id = `agy-${step}-${i}`
      const name = asString(cr.name) ?? 'tool'
      const args = JSON.stringify(cr.args ?? {})
      pending.push({ id, name })
      mappedCalls.push({ id, name, arguments: args })
      out.push({ type: 'tool/call', id, name, arguments: args, externalId: `${prefix}:tc:${i}` })
    })
    if (content && content.trim()) {
      out.push({ type: 'assistant/message', text: content, ...(usage ? { usage } : {}), externalId: `${prefix}:assistant` })
    } else if (mappedCalls.length > 0 && usage) {
      out.push({ type: 'assistant/message', text: '', tool_calls: mappedCalls, usage, externalId: `${prefix}:usage` })
    }
    if (terminalCloseReason) {
      out.push({ type: 'turn/end', reason: terminalCloseReason, externalId: `${prefix}:end` })
    } else {
      const hasSwarmWait = mappedCalls.some((tc) => tc.name === 'swarm_wait')
      if (!hasSwarmWait && calls.length === 0) {
        out.push({ type: 'turn/end', reason: 'complete', externalId: `${prefix}:end` })
      }
    }
    return out
  }

  if (type === 'GENERIC' && source !== 'USER_EXPLICIT') {
    if (c.suppressHandoffTurn) {
      if (terminalCloseReason) c.suppressHandoffTurn = false
      return out
    }
    const body = (content ?? '').replace(AGY_META_LINE_RE, '').replace(/^\s*\n/, '')
    const next = pending.shift()
    const exit = rec.exit_code
    const statusFailed = Boolean(terminalCloseReason || upperStatus === 'INVALID')
    if (next || body.trim() || !terminalCloseReason) {
      out.push({
        type: 'tool/result',
        id: next?.id ?? `agy-res-${step}`,
        name: next?.name ?? 'tool',
        ok: !statusFailed && (exit === undefined || exit === null || exit === 0),
        detail: capDetail(body, c.maxToolDetailChars),
        externalId: `${prefix}:tr`,
      })
    }
    if (terminalCloseReason) {
      out.push({ type: 'turn/end', reason: terminalCloseReason, externalId: `${prefix}:end` })
    }
    return out
  }

  if (terminalCloseReason) {
    if (c.suppressHandoffTurn) {
      c.suppressHandoffTurn = false
      return out
    }
    out.push({ type: 'turn/end', reason: terminalCloseReason, externalId: `${prefix}:end` })
  }
  return out
}

// ───────────────────────── File discovery & driver ─────────────────────────

function agyBrainDirs(homeDir: string): string[] {
  return [join(homeDir, '.gemini', 'antigravity-cli', 'brain'), join(homeDir, '.gemini', 'antigravity', 'brain')]
}

function agyTranscriptCandidates(homeDir: string, sid: string): string[] {
  return agyBrainDirs(homeDir).map((d) => join(d, sid, ...AGY_TRANSCRIPT_REL))
}

const AGY_DISCOVERY_SUBMIT_WINDOW_MS = 60_000

/** Subagent / swarm worker agy sessions always begin with `SYSTEM_MESSAGE` (`source: 'SYSTEM'`), whereas interactive CLI terminals start with `USER_INPUT`. Skip system-originated transcripts so idle terminals never hijack background worker sessions. */
function inspectAgyTranscriptHead(file: string): { interactive: boolean; createdAtMs?: number } {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.alloc(64 * 1024)
    const n = readSync(fd, buf, 0, buf.length, 0)
    const nl = buf.subarray(0, n).indexOf(0x0a)
    if (nl < 0) return { interactive: false }
    const rec = parseJsonLine(buf.subarray(0, nl).toString('utf8'))
    if (!rec) return { interactive: false }
    const type = asString(rec.type)
    const source = asString(rec.source)
    if (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM') return { interactive: false }
    const createdAtRaw = asString(rec.created_at)
    const parsedCreatedAt = createdAtRaw ? Date.parse(createdAtRaw) : NaN
    return {
      interactive: true,
      ...(Number.isFinite(parsedCreatedAt) ? { createdAtMs: parsedCreatedAt } : {}),
    }
  } catch {
    return { interactive: false }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

export const agyDriver: CliSyncDriver = {
  provider: 'agy',
  allowUntouchedSeedFork: false,
  resetParseContextOnAdopt: true,
  supportsBackgroundWorkers: true,

  persistedCliKey(): string {
    return 'agy'
  },

  snapshotBaseline(ctx: DriverScanContext, excludeNewerThanStart = false): Set<string> {
    const files = new Set<string>()
    const cutoff = ctx.startedAt - 2000
    // agy：baseline 记录 brain 目录下已有的会话目录名
    for (const dir of agyBrainDirs(ctx.homeDir)) {
      try {
        for (const name of readdirSync(dir)) {
          if (excludeNewerThanStart) {
            try {
              const st = statSync(join(dir, name, ...AGY_TRANSCRIPT_REL))
              if (st.mtimeMs >= cutoff) continue
            } catch {
              continue
            }
          }
          files.add(name)
        }
      } catch {
        /* ignore */
      }
    }
    return files
  },

  locateSessionFile(ctx: DriverScanContext, sid: string): string | undefined {
    return agyTranscriptCandidates(ctx.homeDir, sid).find((p) => existsSync(p))
  },

  discoverNewFile(ctx: DriverDiscoverContext): string | undefined {
    const submitAt = ctx.lastUserSubmitAt ?? 0
    if (ctx.requireInputBeforeDiscovery) {
      if (submitAt <= 0) return undefined
      if (ctx.now - submitAt > AGY_DISCOVERY_SUBMIT_WINDOW_MS) return undefined
    }
    const minMtime = ctx.requireInputBeforeDiscovery
      ? Math.max(ctx.startedAt, submitAt) - 2000
      : ctx.startedAt - 2000
    const useWallCreatedWindow =
      ctx.requireInputBeforeDiscovery &&
      submitAt > 0 &&
      Math.abs(ctx.now - Date.now()) < 24 * 60 * 60 * 1000
    let best: { file: string; mtime: number } | undefined
    for (const brain of agyBrainDirs(ctx.homeDir)) {
      let names: string[]
      try {
        names = readdirSync(brain)
      } catch {
        continue
      }
      for (const name of names) {
        if (name === 'tempmediaStorage' || !AGY_DIR_RE.test(name) || ctx.baseline.has(name)) continue
        const file = join(brain, name, ...AGY_TRANSCRIPT_REL)
        if (file === ctx.filePath) continue
        const claimedBy = ctx.claimedFiles.get(file)
        if (claimedBy && claimedBy !== ctx.terminalSessionId) continue
        let mtime: number
        try {
          mtime = statSync(file).mtimeMs
        } catch {
          continue
        }
        if (mtime < minMtime) continue
        const head = inspectAgyTranscriptHead(file)
        if (!head.interactive) continue
        if (
          useWallCreatedWindow &&
          head.createdAtMs !== undefined &&
          (head.createdAtMs < submitAt - 2000 || head.createdAtMs > submitAt + AGY_DISCOVERY_SUBMIT_WINDOW_MS)
        ) {
          continue
        }
        if (!best || mtime < best.mtime) best = { file, mtime }
      }
    }
    return best?.file
  },

  sessionIdFromFile(file: string): string | undefined {
    const dir = dirname(dirname(dirname(file)))
    const name = basename(dir)
    return basename(file) === 'transcript.jsonl' && name ? name : undefined
  },

  parseLine(line: string, parse: TranscriptParseContext, remoteSessionId?: string): CliSyncSessionEventInput[] {
    if (remoteSessionId) parse.sessionId = remoteSessionId
    return parseAgyTranscriptLine(line, parse)
  },
}
