import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ArgError, flagBool, flagString, parseArgs, type ParsedArgs } from './args.ts'
import { BiuConnectionError, BiuHttpError } from './client.ts'
import { authFailureHint, createContext } from './context.ts'
import { processIO, writeLine, type CliIO } from './io.ts'
import { cmdAcp } from './commands/acp.ts'
import { cmdAgents, cmdAttach, cmdPrompt, cmdResume } from './commands/agent.ts'
import { cmdAction, cmdContent, cmdCreate, cmdDelete, cmdList, cmdRead, cmdStat, cmdUpdate } from './commands/db.ts'
import { cmdHook } from './commands/hook.ts'
import { cmdLoop, cmdSend, cmdSpawn } from './commands/orchestrate.ts'
import { cmdDoctor, cmdLogin, cmdLogout, cmdNotify, cmdProfiles, cmdUse } from './commands/system.ts'

export function cliVersion(): string {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export const HELP = `biu — BIU CLI: your BIU workspace and agents from the terminal

Usage
  biu                              attach to the latest agent (TTY) or run piped stdin as a prompt
  biu -p "<prompt>" [options]      one-shot headless prompt (stdin is appended when piped)
  biu <command> [args] [options]

Agent plane
  agents                           list agents
  attach [agentId]                 interactive session over /ws (/help lists /status /compact /model /switch …)
  resume [query|agentId]           pick a recent agent with an interactive fuzzy picker and attach
                                   (aliases: r, --resume / -r; Esc cancels)
  send <agentId> [prompt]          send a message to an agent (async by default; --wait, --file, --stdin, --json)
  spawn <title> [options]          create and optionally dispatch a new agent
      --worktree <branch> [--base <ref>] | --race <topic>/<variant> | --cwd <path>
      -m, --model <preset[:submodel]|model>  --acp-option <k=v>...  --template <id>
      --depends-on <id>...             upstream agent id(s); inherits projectPath/pipelineTitle, must share worktree
      --handoff-mode manual|auto       wait for confirmation (default) or auto-trigger downstream on completion
      --pipeline-title <title>         shared name for the whole pipeline (put stage name in <title>)
      --prompt <text> | --file <file> | --stdin  --send-now  --wait
  loop <start|status|continue|stop>  manage bounded outer loops over a pipeline DAG
      loop start <agentId> [--max-iterations 3] [--mode manual|auto] [--prompt <text>] [--no-stop-on-no-change]
      loop status|continue|stop <loopRunId> [--json]
  -p, --print [prompt]             headless prompt
      -a, --agent <id>             target agent (default: create a new BIU agent)
      -c, --continue               reuse the most recently active agent
      -m, --model <model>          set the agent model before running
      -o, --output-format <fmt>    text | json | stream-json

Data plane
  ls [path]                        list collections (/) or records (/pages)
      -q, --query <text>  -n, --limit <n>  --offset <n>  -t, --tag <tagId>
      --filter <json>  --sort <field>  --dir asc|desc  --view <viewId>  --columns a,b
  stat <path>                      schema, caps and counts
  read <path>                      read one record (e.g. /pages/<id>)
  content <path>                   print the Markdown body
      --set <text> | --file <file> | --stdin    overwrite the body   --raw  print verbatim
  create <collection>              create a record: --title  --set k=v...  --tag <id>...  --data <json>
                                   body from --file <file> or --stdin
  update <path>                    patch fields: --set k=v...  --tag <id>...  --title  --data <json>
  delete|rm <path> [--purge]       move to trash (or purge)
  action <path> <action>           run a record action: --set k=v...  --data <json>
  notify <title>                   push a toast/inbox notice (--body --level --channel --kind --href --duration)

Protocol plane
  acp                              Agent Client Protocol server on stdio (for Zed, Neovim, JetBrains…)

Setup
  login [--host <url>] [--token <t> | --email <e> [--password <p>]] [--workspace <id>] [--profile <name>]
                                   save credentials into a profile (default: local | <hostname>) and activate it
  logout [--profile <name>]        forget the token of the active (or named) profile
  profiles                         list saved profiles (* = active) and the live desktop host
  use <profile> | use --auto       switch the active profile (--auto / auto: follow the running desktop app)
  doctor                           check config, profile, host, auth, agents API and /ws
  hook [event]                     CLI hook entry (Claude Code / Codex / Gemini): sync the CLI session into the BIU
                                   agent bound to this terminal ($BIU_AGENT_ID); silent no-op outside BIU, always exits 0
  hook snippet [claude|codex|gemini]   print the hook config to register \`biu hook\` (default: claude)

Global options
  -H, --host <url>       BIU host (env BIU_HOST_URL / BIU_URL, default http://127.0.0.1:3141)
      --token <token>    session token (env BIU_TOKEN)
  -w, --workspace <id>   workspace id (env BIU_WORKSPACE_ID)
      --profile <name>   use a saved profile for this command (env BIU_CLI_PROFILE)
      --json             machine-readable output
  -r, --resume           with no command: open the agent picker (same as \`biu resume\`)
  -h, --help             show help
  -v, --version          show version

Config is resolved as flags > env > saved profile in ~/.biu/cli.json (written by \`biu login\`, mode 0600)
> running BIU desktop app (~/.biu/desktop-runtime.json) > http://127.0.0.1:3141.
`

const COMMAND_ALIASES: Record<string, string> = {
  list: 'ls',
  cat: 'read',
  get: 'read',
  new: 'create',
  rm: 'delete',
  del: 'delete',
  remove: 'delete',
  sessions: 'agents',
  chat: 'attach',
  r: 'resume',
}

const KNOWN_COMMANDS = new Set([
  'ls',
  'stat',
  'read',
  'content',
  'create',
  'update',
  'delete',
  'action',
  'agents',
  'attach',
  'resume',
  'send',
  'spawn',
  'loop',
  'acp',
  'login',
  'logout',
  'profiles',
  'use',
  'doctor',
  'notify',
  'hook',
  'help',
  'version',
  'prompt',
])

/** Commands that make sense even when `--profile` names a profile that is not saved yet. */
const PROFILE_TOLERANT_COMMANDS = new Set(['login', 'logout', 'profiles', 'use', 'hook'])

export async function run(argv: string[], io: CliIO): Promise<number> {
  let args: ParsedArgs
  try {
    args = parseArgs(argv)
  } catch (error) {
    writeLine(io.stderr, `biu: ${(error as Error).message}`)
    return 2
  }
  const rawCommand = args.positionals[0]
  const command = rawCommand ? (COMMAND_ALIASES[rawCommand] ?? rawCommand) : ''
  const promptFlag = flagString(args, 'print')
  const resumeFlag = flagBool(args, 'resume')

  if (flagBool(args, 'version') || command === 'version') {
    writeLine(io.stdout, cliVersion())
    return 0
  }
  if (flagBool(args, 'help') || command === 'help') {
    io.stdout.write(HELP)
    return 0
  }
  // Hot path for external CLI hooks: outside a BIU terminal this must be an instant, config-free no-op.
  if (command === 'hook' && args.positionals[1] !== 'snippet' && !io.env.BIU_AGENT_ID?.trim()) {
    io.stdout.write('{}\n')
    return 0
  }

  if (args.unknown.length) {
    writeLine(io.stderr, `biu: unknown option ${args.unknown.join(', ')} (see \`biu --help\`)`)
    return 2
  }
  if (command && !KNOWN_COMMANDS.has(command) && promptFlag === undefined) {
    writeLine(io.stderr, `biu: unknown command "${rawCommand}" (see \`biu --help\`)`)
    return 2
  }

  const ctx = createContext(io, args)
  if (ctx.config.profileMissing && !PROFILE_TOLERANT_COMMANDS.has(command)) {
    const missing = flagString(args, 'profile') ?? io.env.BIU_CLI_PROFILE ?? ''
    writeLine(io.stderr, `biu: unknown profile "${missing.trim()}" (see \`biu profiles\`, or \`biu login --profile ${missing.trim()}\`)`)
    return 2
  }
  try {
    if (promptFlag !== undefined || command === 'prompt') {
      const positionals = command === 'prompt' ? args.positionals.slice(1) : args.positionals
      const inline = [promptFlag ?? '', ...positionals].filter(Boolean).join(' ')
      return await cmdPrompt(ctx, inline)
    }
    switch (command) {
      case '':
        if (resumeFlag) return await cmdResume(ctx, '', { version: cliVersion() })
        if (io.stdinIsPiped) return await cmdPrompt(ctx, '')
        if (io.stdinIsTTY) return await cmdAttach(ctx, undefined, { version: cliVersion() })
        io.stdout.write(HELP)
        return 0
      case 'ls':
        return await cmdList(ctx)
      case 'stat':
        return await cmdStat(ctx)
      case 'read':
        return await cmdRead(ctx)
      case 'content':
        return await cmdContent(ctx)
      case 'create':
        return await cmdCreate(ctx)
      case 'update':
        return await cmdUpdate(ctx)
      case 'delete':
        return await cmdDelete(ctx)
      case 'action':
        return await cmdAction(ctx)
      case 'agents':
        return await cmdAgents(ctx)
      case 'attach':
        if (resumeFlag) return await cmdResume(ctx, args.positionals[1] ?? '', { version: cliVersion() })
        return await cmdAttach(ctx, args.positionals[1], { version: cliVersion() })
      case 'resume':
        return await cmdResume(ctx, args.positionals.slice(1).join(' '), { version: cliVersion() })
      case 'send':
        return await cmdSend(ctx)
      case 'spawn':
        return await cmdSpawn(ctx)
      case 'loop':
        return await cmdLoop(ctx)
      case 'acp':
        return await cmdAcp(ctx, cliVersion())
      case 'login':
        return await cmdLogin(ctx)
      case 'logout':
        return await cmdLogout(ctx)
      case 'profiles':
        return await cmdProfiles(ctx)
      case 'use':
        return await cmdUse(ctx)
      case 'doctor':
        return await cmdDoctor(ctx)
      case 'notify':
        return await cmdNotify(ctx)
      case 'hook':
        return await cmdHook(ctx)
      default:
        io.stdout.write(HELP)
        return 2
    }
  } catch (error) {
    if (error instanceof ArgError) {
      writeLine(io.stderr, `biu: ${error.message}`)
      return 2
    }
    if (error instanceof BiuHttpError) {
      writeLine(io.stderr, `biu: ${error.message}`)
      if (error.status === 401) writeLine(io.stderr, `hint: ${authFailureHint(ctx.config)}`)
      return 1
    }
    if (error instanceof BiuConnectionError) {
      writeLine(io.stderr, `biu: ${error.message}`)
      return 1
    }
    writeLine(io.stderr, `biu: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

export function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  return run(argv, processIO())
}
