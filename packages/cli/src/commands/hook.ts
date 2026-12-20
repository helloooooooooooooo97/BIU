import type { CliSyncPayload } from '../client.ts'
import type { CommandContext } from '../context.ts'
import { readAll, writeLine } from '../io.ts'

const KNOWN_CLIS = ['claude', 'codex', 'gemini', 'agy'] as const
type KnownCli = (typeof KNOWN_CLIS)[number]

const STDIN_TIMEOUT_MS = 1500
const SYNC_TIMEOUT_MS = 3000

function str(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function isKnownCli(value: string | undefined): value is KnownCli {
  return value !== undefined && (KNOWN_CLIS as readonly string[]).includes(value)
}

export function inferCliFromArgOrPath(eventArg: string | undefined, transcriptPath: string | undefined): string | undefined {
  const arg = eventArg?.trim().toLowerCase()
  if (isKnownCli(arg)) return arg
  const path = (transcriptPath ?? '').replace(/\\/g, '/').toLowerCase()
  if (path.includes('/.claude/')) return 'claude'
  if (path.includes('/.codex/')) return 'codex'
  if (path.includes('/.gemini/antigravity')) return 'agy'
  if (path.includes('/.gemini/')) return 'gemini'
  return undefined
}

/** Read stdin without ever blocking the host CLI for long; resolves '' on timeout / error. */
async function readStdinBestEffort(ctx: CommandContext): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      readAll(ctx.io.stdin).catch(() => ''),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(''), STDIN_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
  } catch {
    return ''
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function parsePayload(text: string): Record<string, unknown> {
  const trimmed = text.trim()
  if (!trimmed) return {}
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export function hookSnippet(cli: KnownCli): Record<string, unknown> {
  const entry = (command: string) => [{ hooks: [{ type: 'command', command }] }]
  const command = `biu hook ${cli}`
  if (cli === 'gemini') {
    return {
      hooks: {
        SessionStart: entry(command),
        AfterAgent: entry(command),
      },
    }
  }
  return {
    hooks: {
      SessionStart: entry(command),
      Stop: entry(command),
    },
  }
}

const SNIPPET_TARGETS: Record<KnownCli, string> = {
  claude: '~/.claude/settings.json',
  codex: '~/.codex/hooks.json',
  gemini: '~/.gemini/settings.json',
  agy: '~/.gemini/antigravity/settings.json',
}

function cmdHookSnippet(ctx: CommandContext): number {
  const requested = (ctx.args.positionals[2] ?? 'claude').trim().toLowerCase()
  if (!isKnownCli(requested)) {
    writeLine(ctx.io.stderr, `biu: unknown hook target "${requested}" (expected claude, codex, gemini or agy)`)
    return 2
  }
  writeLine(ctx.io.stderr, `# merge into ${SNIPPET_TARGETS[requested]} — safe to register globally: \`biu hook\` is a silent no-op outside BIU terminals (no $BIU_AGENT_ID).`)
  writeLine(ctx.io.stdout, JSON.stringify(hookSnippet(requested), null, 2))
  return 0
}

/**
 * `biu hook [event]` — invoked by Claude Code / Codex / Gemini hooks. Outside a BIU terminal it is a no-op;
 * inside one it asks the host to sync the external CLI session into the bound agent. It must never fail:
 * always prints `{}` (the hook output contract) and exits 0.
 */
export async function cmdHook(ctx: CommandContext): Promise<number> {
  const sub = ctx.args.positionals[1]
  if (sub === 'snippet') return cmdHookSnippet(ctx)

  const agentId = ctx.io.env.BIU_AGENT_ID?.trim()
  if (!agentId) {
    ctx.io.stdout.write('{}\n')
    return 0
  }

  try {
    const eventArg = str(sub)
    const payload = ctx.io.stdinIsPiped ? parsePayload(await readStdinBestEffort(ctx)) : {}
    const transcriptPath = str(payload.transcript_path) ?? str(payload.transcriptPath)
    const body: CliSyncPayload = {
      agentId,
      terminalSessionId: str(ctx.io.env.BIU_TERMINAL_ID),
      cliId: str(ctx.io.env.BIU_CLI_ID) ?? inferCliFromArgOrPath(eventArg, transcriptPath),
      remoteSessionId: str(payload.session_id) ?? str(payload.sessionId) ?? str(payload.conversation_id),
      transcriptPath,
      cwd: str(payload.cwd),
      // A bare CLI name (`biu hook claude`) identifies the CLI, not the event.
      event: str(payload.hook_event_name) ?? str(payload.event) ?? (isKnownCli(eventArg?.toLowerCase()) ? undefined : eventArg),
    }
    await ctx.client.cliSync(body, AbortSignal.timeout(SYNC_TIMEOUT_MS))
  } catch {
    /* a hook must never break the host CLI session */
  }
  ctx.io.stdout.write('{}\n')
  return 0
}
