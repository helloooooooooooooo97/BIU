import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  asNonNegNumber,
  asRecord,
  asString,
  buildUsage,
  capDetail,
  createParseContext,
  cwdCandidates,
  listJsonlFiles,
  parseJsonLine,
  sha,
  stringifyArgs,
  type CliSyncDriver,
  type CliSyncSessionEventInput,
  type CliSyncUsage,
  type DriverDiscoverContext,
  type DriverScanContext,
  type TranscriptParseContext,
} from '../types.ts'

/** Claude Code 的项目目录编码：所有非字母数字字符替换为 `-`。 */
export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

const CLAUDE_NOISE_PREFIXES = ['<command-name>', '<command-message>', '<local-command-', '<system-reminder>', 'Caveat: The messages below']
const CLAUDE_INTERRUPT_RE = /^\[Request interrupted by user\b/i
const CLAUDE_TERMINAL_STOP_REASONS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal'])

function isClaudeNoiseText(text: string): boolean {
  const t = text.trimStart()
  return CLAUDE_NOISE_PREFIXES.some((p) => t.startsWith(p))
}

function isClaudeInterruptText(text: string): boolean {
  return CLAUDE_INTERRUPT_RE.test(text.trim())
}

function toolResultDetail(content: unknown, max: number): string {
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    text = content
      .map((b) => {
        const r = asRecord(b)
        if (r && typeof r.text === 'string') return r.text
        if (typeof b === 'string') return b
        return r ? stringifyArgs(r) : ''
      })
      .filter(Boolean)
      .join('\n')
  } else if (content != null) text = stringifyArgs(content)
  return capDetail(text, max)
}

/** 解析一行 Claude Code transcript（.jsonl）；无 ctx 时为无状态，turn/end 立即产出。 */
export function parseClaudeTranscriptLine(line: unknown, ctx?: TranscriptParseContext): CliSyncSessionEventInput[] {
  const rec = parseJsonLine(line)
  const stateful = Boolean(ctx)
  const c = ctx ?? createParseContext()
  const out: CliSyncSessionEventInput[] = []
  if (!rec) return out

  const type = asString(rec.type)
  const sid = asString(rec.sessionId)
  if (sid && !c.sessionId) c.sessionId = sid
  if (type !== 'user' && type !== 'assistant') return out
  if (rec.isSidechain === true) return out

  const message = asRecord(rec.message)
  const uuid = asString(rec.uuid) ?? `h${sha(typeof line === 'string' ? line : JSON.stringify(rec))}`
  const messageId = asString(message?.id)
  const content = message?.content

  // 先结算上一条待确认的 turn/end
  const continuesSameMessage =
    type === 'assistant' &&
    !!c.pendingTurnEnd?.messageId &&
    c.pendingTurnEnd.messageId === messageId &&
    Array.isArray(content) &&
    content.some((b) => asRecord(b)?.type === 'tool_use')
  if (c.pendingTurnEnd) {
    if (!continuesSameMessage) out.push({ type: 'turn/end', reason: 'end_turn', externalId: c.pendingTurnEnd.externalId })
    c.pendingTurnEnd = undefined
  }

  if (type === 'user') {
    if (rec.isMeta === true) return out
    if (typeof content === 'string') {
      if (isClaudeInterruptText(content)) {
        out.push({ type: 'turn/end', reason: 'cancelled', externalId: `claude:interrupted:${uuid}:0` })
        return out
      }
      if (content.trim() && !isClaudeNoiseText(content)) out.push({ type: 'user/message', text: content, externalId: `claude:${uuid}:0` })
      return out
    }
    if (!Array.isArray(content)) return out
    let sawInterrupt = false
    let sawUserText = false
    let interruptIdx = -1
    content.forEach((b, i) => {
      const block = asRecord(b)
      if (!block) return
      if (block.type === 'text') {
        const t = asString(block.text)
        if (t && isClaudeInterruptText(t)) {
          sawInterrupt = true
          if (interruptIdx < 0) interruptIdx = i
        } else if (t && t.trim() && !isClaudeNoiseText(t)) {
          sawUserText = true
          out.push({ type: 'user/message', text: t, externalId: `claude:${uuid}:${i}` })
        }
      } else if (block.type === 'tool_result') {
        const id = asString(block.tool_use_id) ?? `${uuid}:${i}`
        const detail = toolResultDetail(block.content, c.maxToolDetailChars)
        out.push({
          type: 'tool/result',
          id,
          name: c.toolNames.get(id) ?? 'tool',
          ok: block.is_error !== true,
          detail,
          externalId: `claude:tool_result:${id}`,
        })
        if (block.is_error === true && isClaudeInterruptText(detail)) {
          sawInterrupt = true
          if (interruptIdx < 0) interruptIdx = i
        }
      }
    })
    if (sawInterrupt && !sawUserText) {
      out.push({ type: 'turn/end', reason: 'cancelled', externalId: `claude:interrupted:${uuid}:${interruptIdx}` })
    }
    return out
  }

  // assistant
  const rawUsage = asRecord(message?.usage)
  const claudeUsage = rawUsage
    ? (() => {
        const rawInput = asNonNegNumber(rawUsage.input_tokens) ?? 0
        const cacheRead = asNonNegNumber(rawUsage.cache_read_input_tokens) ?? 0
        const cacheCreate = asNonNegNumber(rawUsage.cache_creation_input_tokens) ?? 0
        const output = asNonNegNumber(rawUsage.output_tokens) ?? 0
        return buildUsage(rawInput + cacheRead + cacheCreate, output, cacheRead)
      })()
    : undefined
  const takeClaudeUsage = (): CliSyncUsage | undefined => {
    if (!claudeUsage) return undefined
    if (messageId) {
      const counted = (c.countedUsageMessageIds ??= new Set())
      if (counted.has(messageId)) return undefined
      counted.add(messageId)
    }
    return claudeUsage
  }

  if (!Array.isArray(content)) {
    const t = asString(content)
    if (t && t.trim()) {
      const usage = takeClaudeUsage()
      out.push({ type: 'assistant/message', text: t, ...(usage ? { usage } : {}), externalId: `claude:${uuid}:0` })
    }
    return out
  }
  let lastAssistantIdx = -1
  let hasToolUse = false
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = []
  content.forEach((b, i) => {
    const block = asRecord(b)
    if (!block) return
    if (block.type === 'thinking') {
      const t = asString(block.thinking) ?? asString(block.text)
      if (t && t.trim()) {
        out.push({ type: 'assistant/chunk', channel: 'reasoning', text: t.trim(), externalId: `claude:${uuid}:${i}:think` })
      }
    } else if (block.type === 'text') {
      const t = asString(block.text)
      if (t && t.trim()) {
        lastAssistantIdx = out.length
        out.push({ type: 'assistant/message', text: t, externalId: `claude:${uuid}:${i}` })
      }
    } else if (block.type === 'tool_use') {
      hasToolUse = true
      const id = asString(block.id) ?? `${uuid}:${i}`
      const name = asString(block.name) ?? 'tool'
      const args = stringifyArgs(block.input)
      c.toolNames.set(id, name)
      toolCalls.push({ id, name, arguments: args })
      out.push({ type: 'tool/call', id, name, arguments: args, externalId: `claude:tool_use:${id}` })
    }
  })
  const hasText = lastAssistantIdx >= 0
  if (hasText) {
    const usage = takeClaudeUsage()
    if (usage) out[lastAssistantIdx] = { ...out[lastAssistantIdx]!, usage }
  } else if (hasToolUse) {
    const usage = takeClaudeUsage()
    if (usage) {
      out.push({ type: 'assistant/message', text: '', tool_calls: toolCalls, usage, externalId: `claude:${uuid}:usage` })
    }
  }
  const stopReason = asString(message?.stop_reason)
  if (hasText && !hasToolUse && stopReason !== 'tool_use') {
    const externalId = `claude:turnend:${uuid}`
    if (!stateful || (stopReason && CLAUDE_TERMINAL_STOP_REASONS.has(stopReason))) {
      out.push({ type: 'turn/end', reason: 'end_turn', externalId })
    } else {
      c.pendingTurnEnd = { externalId, ...(messageId ? { messageId } : {}) }
    }
  }
  return out
}

/** 强制结算 Claude 待确认的 turn/end（空闲 / Stop hook / 关闭终端时）。 */
export function flushPendingTurnEnd(ctx: TranscriptParseContext): CliSyncSessionEventInput[] {
  if (!ctx.pendingTurnEnd) return []
  const ev: CliSyncSessionEventInput = { type: 'turn/end', reason: 'end_turn', externalId: ctx.pendingTurnEnd.externalId }
  ctx.pendingTurnEnd = undefined
  return [ev]
}

// ───────────────────────── File discovery & driver ─────────────────────────

function claudeProjectsDir(homeDir: string): string {
  return join(homeDir, '.claude', 'projects')
}

function claudeDirs(ctx: DriverScanContext): string[] {
  return cwdCandidates(ctx.cwd).map((c) => join(claudeProjectsDir(ctx.homeDir), encodeClaudeProjectDir(c)))
}

export const claudeDriver: CliSyncDriver = {
  provider: 'claude',
  allowUntouchedSeedFork: true,

  snapshotBaseline(ctx: DriverScanContext, excludeNewerThanStart = false): Set<string> {
    const files = new Set<string>()
    const cutoff = ctx.startedAt - 2000
    for (const dir of claudeDirs(ctx)) {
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
    for (const dir of claudeDirs(ctx)) {
      const p = join(dir, `${sid}.jsonl`)
      if (existsSync(p)) return p
    }
    const projectsDir = claudeProjectsDir(ctx.homeDir)
    try {
      for (const d of readdirSync(projectsDir)) {
        const p = join(projectsDir, d, `${sid}.jsonl`)
        if (existsSync(p)) return p
      }
    } catch {
      /* ignore */
    }
    return undefined
  },

  discoverNewFile(ctx: DriverDiscoverContext): string | undefined {
    let best: { file: string; mtime: number } | undefined
    for (const dir of claudeDirs(ctx)) {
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
        if (!best || mtime < best.mtime) best = { file, mtime }
      }
    }
    return best?.file
  },

  sessionIdFromFile(file: string): string | undefined {
    return basename(file, '.jsonl')
  },

  parseLine(line: string, parse: TranscriptParseContext): CliSyncSessionEventInput[] {
    return parseClaudeTranscriptLine(line, parse)
  },

  flushPending(parse: TranscriptParseContext): CliSyncSessionEventInput[] {
    return flushPendingTurnEnd(parse)
  },
}
