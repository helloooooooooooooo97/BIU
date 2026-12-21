import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import {
  asNonNegNumber,
  asRecord,
  asString,
  blocksToText,
  buildUsage,
  capDetail,
  createParseContext,
  cwdCandidates,
  isBiuHandoffText,
  listJsonlFiles,
  parseJsonLine,
  sha,
  stringifyArgs,
  type CliSyncDriver,
  type CliSyncSessionEventInput,
  type DriverDiscoverContext,
  type DriverScanContext,
  type TranscriptParseContext,
} from '../types.ts'

const CODEX_NOISE_PREFIXES = ['<environment_context>', '<user_instructions>', '<INSTRUCTIONS>', '# AGENTS.md', '<user_action>']
const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i

function isCodexNoiseText(text: string): boolean {
  const t = text.trimStart()
  return CODEX_NOISE_PREFIXES.some((p) => t.startsWith(p))
}

function isCodexTurnAbortedText(text: string): boolean {
  return text.trimStart().startsWith('<turn_aborted>')
}

function codexOutputText(output: unknown, max: number): { detail: string; ok: boolean } {
  let ok = true
  let text = ''
  if (typeof output === 'string') {
    text = output
    const t = output.trim()
    if (t.startsWith('{')) {
      try {
        const obj = asRecord(JSON.parse(t))
        if (obj && typeof obj.output === 'string') {
          text = obj.output
          const meta = asRecord(obj.metadata)
          if (typeof meta?.exit_code === 'number') ok = meta.exit_code === 0
        }
      } catch {
        /* keep raw */
      }
    }
  } else if (output != null) {
    const r = asRecord(output)
    text = typeof r?.content === 'string' ? r.content : stringifyArgs(output)
    if (r?.success === false) ok = false
  }
  return { detail: capDetail(text, max), ok }
}

/** 解析一行 Codex CLI rollout（.jsonl）。 */
export function parseCodexTranscriptLine(line: unknown, ctx?: TranscriptParseContext): CliSyncSessionEventInput[] {
  const rec = parseJsonLine(line)
  const c = ctx ?? createParseContext()
  const out: CliSyncSessionEventInput[] = []
  if (!rec) return out
  const type = asString(rec.type)
  const payload = asRecord(rec.payload)
  const ts = asString(rec.timestamp) ?? ''
  if (!payload) return out

  const pushMessage = (role: 'user' | 'assistant', text: string) => {
    if (!text.trim()) return
    if (role === 'user' && isCodexTurnAbortedText(text)) {
      if (c.suppressHandoffTurn) {
        c.suppressHandoffTurn = false
        c.codexPendingUsage = undefined
        return
      }
      c.codexPendingUsage = undefined
      out.push({ type: 'turn/end', reason: 'cancelled', externalId: `codex:aborted:${ts}:${sha(text)}` })
      return
    }
    if (role === 'user' && isCodexNoiseText(text)) return
    if (role === 'user') {
      if (isBiuHandoffText(text)) {
        c.suppressHandoffTurn = true
        return
      }
      c.suppressHandoffTurn = false
    } else if (c.suppressHandoffTurn) {
      c.codexPendingUsage = undefined
      return
    }
    const key = `${role}:${text}`
    if (c.lastMessageKey === key) return
    c.lastMessageKey = key
    const usage = role === 'assistant' ? c.codexPendingUsage : undefined
    if (role === 'assistant') c.codexPendingUsage = undefined
    out.push({
      type: role === 'user' ? 'user/message' : 'assistant/message',
      text,
      ...(usage ? { usage } : {}),
      externalId: `codex:${role}:${ts}:${sha(text)}`,
    })
  }

  if (type === 'session_meta') {
    const id = asString(payload.id)
    if (id && !c.sessionId) c.sessionId = id
    return out
  }

  if (type === 'response_item') {
    const itemType = asString(payload.type)
    if (itemType === 'message') {
      const role = asString(payload.role)
      if (role === 'user' || role === 'assistant') pushMessage(role, blocksToText(payload.content))
    } else if (c.suppressHandoffTurn) {
      return out
    } else if (itemType === 'reasoning') {
      const summary = Array.isArray(payload.summary) ? (payload.summary as unknown[]) : []
      const text = summary
        .map((s) => asString(asRecord(s)?.text) ?? '')
        .filter(Boolean)
        .join('\n')
        .trim()
      if (text) out.push({ type: 'assistant/chunk', channel: 'reasoning', text, externalId: `codex:think:${ts}:${sha(text)}` })
    } else if (itemType === 'function_call' || itemType === 'custom_tool_call') {
      const id = asString(payload.call_id) ?? asString(payload.id) ?? `${ts}:${sha(stringifyArgs(payload))}`
      const name = asString(payload.name) ?? 'tool'
      const args = stringifyArgs(payload.arguments ?? payload.input)
      c.toolNames.set(id, name)
      const usage = c.codexPendingUsage
      c.codexPendingUsage = undefined
      out.push({
        type: 'assistant/message',
        text: '',
        tool_calls: [{ id, name, arguments: args }],
        ...(usage ? { usage } : {}),
        externalId: `codex:callmsg:${id}`,
      })
      out.push({
        type: 'tool/call',
        id,
        name,
        arguments: args,
        externalId: `codex:call:${id}`,
      })
    } else if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
      const id = asString(payload.call_id) ?? asString(payload.id) ?? `${ts}:${sha(stringifyArgs(payload))}`
      const { detail, ok } = codexOutputText(payload.output, c.maxToolDetailChars)
      out.push({ type: 'tool/result', id, name: c.toolNames.get(id) ?? 'tool', ok, detail, externalId: `codex:out:${id}` })
    }
    return out
  }

  if (type === 'event_msg') {
    const evType = asString(payload.type)
    if (evType === 'user_message') pushMessage('user', asString(payload.message) ?? '')
    else if (evType === 'agent_message') pushMessage('assistant', asString(payload.message) ?? '')
    else if (evType === 'token_count') {
      const info = asRecord(payload.info)
      const u = asRecord(info?.last_token_usage)
      if (u) {
        const input = asNonNegNumber(u.input_tokens) ?? 0
        const cacheRead = asNonNegNumber(u.cached_input_tokens) ?? 0
        const output = asNonNegNumber(u.output_tokens) ?? 0
        const total = asNonNegNumber(u.total_tokens)
        c.codexPendingUsage = buildUsage(input, output, cacheRead, total)
      }
    } else if (evType === 'task_complete') {
      if (c.suppressHandoffTurn) {
        c.suppressHandoffTurn = false
        c.codexPendingUsage = undefined
        return out
      }
      const turnId = asString(payload.turn_id) ?? ts
      out.push({ type: 'turn/end', reason: 'end_turn', externalId: `codex:turnend:${turnId}` })
    } else if (evType === 'turn_aborted') {
      if (c.suppressHandoffTurn) {
        c.suppressHandoffTurn = false
        c.codexPendingUsage = undefined
        return out
      }
      c.codexPendingUsage = undefined
      const turnId = asString(payload.turn_id) ?? ts
      out.push({ type: 'turn/end', reason: 'cancelled', externalId: `codex:turnaborted:${turnId}` })
    }
  }
  return out
}

// ───────────────────────── File discovery & driver ─────────────────────────

function codexSessionsDir(homeDir: string): string {
  const envHome = process.env.CODEX_HOME?.trim()
  return join(homeDir === homedir() && envHome ? envHome : join(homeDir, '.codex'), 'sessions')
}

function codexDateDirs(homeDir: string, times: number[]): string[] {
  const set = new Set<string>()
  const base = codexSessionsDir(homeDir)
  for (const t of times) {
    const d = new Date(t)
    const yyyy = String(d.getFullYear())
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    set.add(join(base, yyyy, mm, dd))
  }
  return [...set]
}

function walkFind(dir: string, suffix: string, depth: number): string | undefined {
  if (depth > 4) return undefined
  let entries: string[]
  try {
    entries = readdirSync(dir).sort().reverse()
  } catch {
    return undefined
  }
  for (const e of entries) {
    const p = join(dir, e)
    if (e.endsWith(suffix)) return p
    if (!e.includes('.')) {
      const hit = walkFind(p, suffix, depth + 1)
      if (hit) return hit
    }
  }
  return undefined
}

function codexFileCwdMatches(cwd: string, file: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.alloc(64 * 1024)
    const n = readSync(fd, buf, 0, buf.length, 0)
    const nl = buf.subarray(0, n).indexOf(0x0a)
    if (nl < 0) return false // 首行还没写完，下次再判断
    const rec = parseJsonLine(buf.subarray(0, nl).toString('utf8'))
    const payload = asRecord(rec?.payload)
    const fileCwd = asString(payload?.cwd)
    if (!fileCwd) return true
    return cwdCandidates(cwd).some((c) => c === fileCwd) || cwdCandidates(fileCwd).some((c) => c === cwd)
  } catch {
    return false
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

export const codexDriver: CliSyncDriver = {
  provider: 'codex',
  allowUntouchedSeedFork: true,
  adoptParsedSessionId: true,

  snapshotBaseline(ctx: DriverScanContext, excludeNewerThanStart = false): Set<string> {
    const files = new Set<string>()
    const cutoff = ctx.startedAt - 2000
    for (const dir of codexDateDirs(ctx.homeDir, [ctx.startedAt])) {
      for (const f of listJsonlFiles(dir)) {
        if (excludeNewerThanStart) {
          try {
            if (statSync(f).mtimeMs >= cutoff) continue
          } catch {
            continue
          }
        }
        files.add(f)
      }
    }
    return files
  },

  locateSessionFile(ctx: DriverScanContext, sid: string): string | undefined {
    const suffix = `-${sid}.jsonl`
    for (const dir of codexDateDirs(ctx.homeDir, [Date.now(), ctx.startedAt])) {
      const hit = listJsonlFiles(dir).find((f) => f.endsWith(suffix))
      if (hit) return hit
    }
    return walkFind(codexSessionsDir(ctx.homeDir), suffix, 0)
  },

  discoverNewFile(ctx: DriverDiscoverContext): string | undefined {
    const now = Date.now()
    let best: { file: string; mtime: number } | undefined
    for (const dir of codexDateDirs(ctx.homeDir, [ctx.startedAt, now])) {
      for (const file of listJsonlFiles(dir)) {
        if (ctx.baseline.has(file) || file === ctx.filePath) continue
        const claimedBy = ctx.claimedFiles.get(file)
        if (claimedBy && claimedBy !== ctx.terminalSessionId) continue
        let mtime: number
        try {
          mtime = statSync(file).mtimeMs
        } catch {
          continue
        }
        if (mtime < ctx.startedAt - 2000) continue
        if (!codexFileCwdMatches(ctx.cwd, file)) continue
        if (!best || mtime < best.mtime) best = { file, mtime }
      }
    }
    return best?.file
  },

  sessionIdFromFile(file: string): string | undefined {
    return UUID_RE.exec(basename(file))?.[1]
  },

  parseLine(line: string, parse: TranscriptParseContext): CliSyncSessionEventInput[] {
    return parseCodexTranscriptLine(line, parse)
  },
}
