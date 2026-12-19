import { createInterface } from 'node:readline'
import { ArgError, flagString } from '../args.ts'
import { BiuClient, BiuHttpError, EventStream } from '../client.ts'
import { maskToken, normalizeHost, updateStoredConfig } from '../config.ts'
import { printJson, type CommandContext } from '../context.ts'
import { readAll, writeLine, type CliIO } from '../io.ts'

async function ask(io: CliIO, question: string, options: { secret?: boolean } = {}): Promise<string> {
  if (!io.stdinIsTTY) {
    io.stderr.write(question)
    const rl = createInterface({ input: io.stdin, terminal: false })
    return new Promise((resolve) => {
      let answered = false
      rl.once('line', (line) => {
        answered = true
        rl.close()
        resolve(line.trim())
      })
      rl.once('close', () => {
        if (!answered) resolve('')
      })
    })
  }
  const rl = createInterface({ input: io.stdin, output: io.stderr as NodeJS.WritableStream, terminal: true })
  if (options.secret) {
    const internals = rl as unknown as { _writeToOutput?: (text: string) => void }
    let prompted = false
    internals._writeToOutput = (text: string) => {
      if (!prompted) {
        prompted = true
        io.stderr.write(text)
      } else if (text.includes('\n') || text.includes('\r')) {
        io.stderr.write('\n')
      }
    }
  }
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close()
      resolve(answer.trim())
    })
  })
}

/** `biu login`: store host / token / workspace in `~/.biu/cli.json` (mode 0600). */
export async function cmdLogin(ctx: CommandContext): Promise<number> {
  const { io, pal } = ctx
  const host = normalizeHost(flagString(ctx.args, 'host') ?? ctx.config.host)
  let token = flagString(ctx.args, 'token') ?? ''
  let workspaceId = flagString(ctx.args, 'workspace') ?? ''
  let email = flagString(ctx.args, 'email') ?? ''
  let password = flagString(ctx.args, 'password') ?? ''
  let account: { id?: string; name?: string; email?: string } | undefined

  if (token === '-') token = (await readAll(io.stdin)).trim()
  if (!token && !email && io.stdinIsTTY) {
    email = await ask(io, `Email for ${host} (leave empty to save the host only): `)
  }
  if (!token && email) {
    if (!password) password = await ask(io, 'Password: ', { secret: true })
    if (!password) throw new ArgError('password is required for email login')
    const res = await new BiuClient({ host, workspaceId }).login(email, password)
    if (!res?.token) throw new Error('login succeeded but the host returned no session token')
    token = res.token
    workspaceId = workspaceId || String(res.workspaceId ?? '')
    account = { id: res.id, name: res.name, email }
  }

  if (token && !account) {
    try {
      const me = await new BiuClient({ host, token, workspaceId }).me()
      account = { id: me?.id, name: me?.name, email: typeof me?.email === 'string' ? me.email : undefined }
    } catch (error) {
      if (error instanceof BiuHttpError && error.status === 401) throw new Error(`token rejected by ${host} (401)`)
      if (!(error instanceof BiuHttpError)) throw error
      // Hosts without the account plugin have no /api/account/me; keep the token anyway.
    }
  }

  const saved = updateStoredConfig(
    ctx.config.configPath,
    { host, ...(token ? { token } : {}), ...(workspaceId ? { workspaceId } : {}), ...(account ? { account } : {}) },
  )
  writeLine(io.stdout, `${pal.green('✓')} saved ${ctx.config.configPath}`)
  writeLine(io.stdout, `  host       ${saved.host}`)
  if (saved.token) writeLine(io.stdout, `  token      ${maskToken(saved.token)}`)
  if (saved.workspaceId) writeLine(io.stdout, `  workspace  ${saved.workspaceId}`)
  if (account?.name || account?.id) writeLine(io.stdout, `  account    ${account.name ?? ''}${account.id ? ` (${account.id})` : ''}`)
  return 0
}

/** `biu logout`: revoke the stored session (best effort) and drop the token from `~/.biu/cli.json`. */
export async function cmdLogout(ctx: CommandContext): Promise<number> {
  if (ctx.config.stored.token) {
    try {
      await new BiuClient({ host: ctx.config.stored.host ?? ctx.config.host, token: ctx.config.stored.token }).logout()
    } catch {
      /* the host may be offline; still forget the token locally */
    }
  }
  updateStoredConfig(ctx.config.configPath, {}, ['token', 'account'])
  writeLine(ctx.io.stdout, `${ctx.pal.green('✓')} logged out (token removed from ${ctx.config.configPath})`)
  return 0
}

interface DoctorCheck {
  name: string
  ok: boolean
  warn?: boolean
  detail: string
}

/** `biu doctor`: diagnose config resolution, host reachability, auth, agents API and the `/ws` stream. */
export async function cmdDoctor(ctx: CommandContext): Promise<number> {
  const { config, client, pal, io } = ctx
  const checks: DoctorCheck[] = []
  const run = async (name: string, fn: () => Promise<Omit<DoctorCheck, 'name'>>) => {
    try {
      checks.push({ name, ...(await fn()) })
    } catch (error) {
      checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) })
    }
  }

  await run('host', async () => {
    const health = await client.healthz()
    const ok = (health as { ok?: unknown }).ok !== false
    return { ok: true, warn: !ok, detail: `${config.host} reachable${ok ? '' : ' (healthz reports degraded)'}` }
  })
  const reachable = checks[0]?.ok === true
  if (reachable) {
    await run('auth', async () => {
      try {
        const me = await client.me()
        return { ok: true, detail: `signed in as ${me?.name ?? me?.id ?? 'unknown'}${me?.id ? ` (${me.id})` : ''}` }
      } catch (error) {
        if (error instanceof BiuHttpError && error.status === 401) {
          return config.token
            ? { ok: false, detail: 'token rejected (401) — run `biu login`' }
            : { ok: true, warn: true, detail: `not signed in — run \`biu login --host ${config.host} --email <you>\` if the host requires login` }
        }
        if (error instanceof BiuHttpError && error.status === 404) return { ok: true, warn: true, detail: 'host has no account API' }
        throw error
      }
    })
    await run('workspace', async () => {
      if (config.workspaceId) return { ok: true, detail: `${config.workspaceId} (${config.sources.workspaceId})` }
      try {
        const active = await client.activeWorkspace()
        return { ok: true, detail: active?.workspaceId ? `${active.workspaceId} (host active)` : 'host default' }
      } catch {
        return { ok: true, warn: true, detail: 'host default' }
      }
    })
    await run('agents', async () => {
      const agents = await client.listAgents()
      return { ok: true, detail: `${agents.length} agent(s) visible, ${agents.filter((agent) => agent.busy).length} running` }
    })
    await run('stream', async () => {
      const stream = new EventStream(client)
      try {
        const hello = await stream.connect(5_000)
        return { ok: true, detail: `/ws connected${hello?.workspaceId ? ` (workspace ${hello.workspaceId})` : ''}` }
      } finally {
        stream.close()
      }
    })
  }

  const failed = checks.some((check) => !check.ok)
  if (ctx.args.flags.json === true) {
    printJson(io, {
      ok: !failed,
      config: { host: config.host, token: maskToken(config.token), workspaceId: config.workspaceId, sources: config.sources, path: config.configPath },
      checks,
    })
    return failed ? 1 : 0
  }
  writeLine(io.stdout, pal.bold('BIU CLI doctor'))
  writeLine(io.stdout, `${pal.dim('config     ')} ${config.configPath}`)
  writeLine(io.stdout, `${pal.dim('host       ')} ${config.host} ${pal.dim(`[${config.sources.host}]`)}`)
  writeLine(io.stdout, `${pal.dim('token      ')} ${config.token ? maskToken(config.token) : '(none)'} ${pal.dim(`[${config.sources.token}]`)}`)
  writeLine(io.stdout, `${pal.dim('workspace  ')} ${config.workspaceId || '(host default)'} ${pal.dim(`[${config.sources.workspaceId}]`)}`)
  writeLine(io.stdout, '')
  for (const check of checks) {
    const mark = !check.ok ? pal.red('✗') : check.warn ? pal.yellow('!') : pal.green('✓')
    writeLine(io.stdout, `${mark} ${check.name.padEnd(10)} ${check.detail}`)
  }
  return failed ? 1 : 0
}
