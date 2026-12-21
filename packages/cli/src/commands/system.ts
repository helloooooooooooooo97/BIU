import { createInterface } from 'node:readline'
import { ArgError, flagBool, flagInt, flagString } from '../args.ts'
import { BiuClient, BiuHttpError, EventStream } from '../client.ts'
import {
  AUTO_PROFILE,
  defaultProfileName,
  isValidProfileName,
  LOCAL_PROFILE,
  maskToken,
  normalizeHost,
  saveProfile,
  setActiveProfile,
  type ResolvedConfig,
} from '../config.ts'
import { authFailureHint, formatTable, printJson, requirePositional, type CommandContext } from '../context.ts'
import { isAgentStateActive } from '../events.ts'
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

/** Pick the profile `biu login` writes to: `--profile` > a saved profile for this host > `local` / hostname. */
function loginProfileName(ctx: CommandContext, host: string): string {
  const explicit = flagString(ctx.args, 'profile')?.trim()
  if (explicit) return explicit
  const { config } = ctx
  if (config.profile && sameHostLoose(config.profiles[config.profile]?.host, host)) return config.profile
  if (config.activeProfile && sameHostLoose(config.profiles[config.activeProfile]?.host, host)) return config.activeProfile
  const existing = Object.entries(config.profiles).find(([, profile]) => sameHostLoose(profile.host, host))
  return existing?.[0] ?? defaultProfileName(host)
}

function sameHostLoose(a: string | undefined, b: string): boolean {
  return Boolean(a) && normalizeHost(a!).toLowerCase() === normalizeHost(b).toLowerCase()
}

/** `biu login`: store host / token / workspace in a named profile of `~/.biu/cli.json` (mode 0600) and activate it. */
export async function cmdLogin(ctx: CommandContext): Promise<number> {
  const { io, pal } = ctx
  const host = normalizeHost(flagString(ctx.args, 'host') ?? ctx.config.host)
  const profileName = loginProfileName(ctx, host)
  if (!isValidProfileName(profileName)) throw new ArgError(`invalid profile name "${profileName}"`)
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

  // Credentials saved for a different host never carry over into the re-pointed profile.
  const previous = ctx.config.profiles[profileName]
  const hostChanged = Boolean(previous?.host) && !sameHostLoose(previous!.host, host)
  // (empty / undefined patch values are dropped by saveProfile)
  const patch = hostChanged
    ? { host, token, workspaceId, account }
    : { host, ...(token ? { token } : {}), ...(workspaceId ? { workspaceId } : {}), ...(account ? { account } : {}) }
  const { profile: saved } = saveProfile(ctx.config.configPath, profileName, patch, { activate: true })
  writeLine(io.stdout, `${pal.green('✓')} saved profile ${pal.bold(profileName)} (active) in ${ctx.config.configPath}`)
  writeLine(io.stdout, `  host       ${saved.host}`)
  if (saved.token) writeLine(io.stdout, `  token      ${maskToken(saved.token)}`)
  if (saved.workspaceId) writeLine(io.stdout, `  workspace  ${saved.workspaceId}`)
  if (account?.name || account?.id) writeLine(io.stdout, `  account    ${account.name ?? ''}${account.id ? ` (${account.id})` : ''}`)
  if (!saved.token) {
    if (ctx.config.runtime && sameHostLoose(ctx.config.runtime.host, host)) {
      writeLine(
        io.stdout,
        pal.yellow(
          `  note       no token saved (desktop runtime shares host URL only, no session token) — pass --email <you> or --token - to sign in, or run inside BIU's built-in terminal`,
        ),
      )
    } else {
      writeLine(
        io.stdout,
        pal.dim(`  note       no token saved (host only) — pass --email <you> or --token - if this host requires login`),
      )
    }
  }
  return 0
}

/** `biu logout [--profile <name>]`: revoke the profile's session (best effort) and drop its token, keeping other profiles. */
export async function cmdLogout(ctx: CommandContext): Promise<number> {
  const { config } = ctx
  const name = flagString(ctx.args, 'profile')?.trim() || config.profile || config.activeProfile || ''
  const target = name ? config.profiles[name] : undefined
  if (!name || !target) {
    writeLine(ctx.io.stdout, name ? `no saved profile "${name}" — nothing to log out` : 'no saved profile — nothing to log out')
    return 0
  }
  if (target.token) {
    try {
      await new BiuClient({ host: target.host ?? config.host, token: target.token }).logout()
    } catch {
      /* the host may be offline; still forget the token locally */
    }
  }
  saveProfile(config.configPath, name, {}, { remove: ['token', 'account'] })
  writeLine(ctx.io.stdout, `${ctx.pal.green('✓')} logged out of profile ${name} (token removed from ${config.configPath})`)
  return 0
}

function runtimeLabel(config: ResolvedConfig): string {
  return config.runtime ? `${config.runtime.host} (pid ${config.runtime.pid})` : '(not running)'
}

/** `biu profiles [--json]`: list saved profiles and the live desktop runtime discovery. */
export async function cmdProfiles(ctx: CommandContext): Promise<number> {
  const { config, io, pal } = ctx
  const names = Object.keys(config.profiles).sort()
  if (ctx.args.flags.json === true) {
    printJson(io, {
      configPath: config.configPath,
      activeProfile: config.activeProfile ?? null,
      effective: {
        profile: config.profile || null,
        host: config.host,
        source: config.sources.host,
        hasToken: Boolean(config.token),
      },
      profiles: names.map((name) => {
        const profile = config.profiles[name]!
        return {
          name,
          active: name === config.activeProfile,
          host: profile.host ?? null,
          workspaceId: profile.workspaceId ?? null,
          token: profile.token ? maskToken(profile.token) : null,
          account: profile.account ?? null,
        }
      }),
      desktopRuntime: config.runtime ? { host: config.runtime.host, pid: config.runtime.pid, port: config.runtime.port ?? null } : null,
    })
    return 0
  }
  if (!names.length) {
    writeLine(
      io.stdout,
      pal.dim(
        config.sources.host === 'desktop-runtime' && !config.token
          ? `no saved profiles — desktop runtime only provides host URL; run \`biu login --host ${config.host} --email <you>\` to add one`
          : 'no saved profiles — run `biu login` to add one',
      ),
    )
  } else {
    const rows = names.map((name) => {
      const profile = config.profiles[name]!
      const account = profile.account?.name ?? profile.account?.email ?? profile.account?.id ?? ''
      return [
        name === config.activeProfile ? '*' : ' ',
        name,
        profile.host ?? (name === LOCAL_PROFILE ? '(auto: desktop runtime)' : '(default)'),
        profile.workspaceId ?? '',
        profile.token ? maskToken(profile.token) : '(none)',
        account,
      ]
    })
    for (const line of formatTable(rows, [' ', 'PROFILE', 'HOST', 'WORKSPACE', 'TOKEN', 'ACCOUNT'], pal)) writeLine(io.stdout, line)
  }
  writeLine(io.stdout, '')
  writeLine(io.stdout, `${pal.dim('desktop runtime')}  ${runtimeLabel(config)}`)
  writeLine(io.stdout, `${pal.dim('in effect      ')}  ${config.host} ${pal.dim(`[${config.profile ? `profile ${config.profile}` : config.sources.host}]`)}`)
  if (!config.token && config.sources.host === 'desktop-runtime') {
    writeLine(
      io.stdout,
      `${pal.dim('auth           ')}  ${pal.yellow('(none)')} ${pal.dim(`desktop runtime shares host only — run \`biu login --host ${config.host} --email <you>\` or pass --token, or use BIU's built-in terminal`)}`,
    )
  }
  return 0
}

/** `biu use <profile> | biu use --auto`: switch the active profile in `~/.biu/cli.json`. */
export async function cmdUse(ctx: CommandContext): Promise<number> {
  const { config, io, pal } = ctx
  const requested = ctx.args.positionals[1]?.trim() || (flagBool(ctx.args, 'auto') ? AUTO_PROFILE : '')
  if (!requested) {
    writeLine(io.stdout, `active profile: ${config.activeProfile ?? `${AUTO_PROFILE} (desktop runtime ${runtimeLabel(config)})`}`)
    writeLine(io.stdout, pal.dim('usage: biu use <profile> | biu use --auto   (see `biu profiles`)'))
    return 0
  }
  if (requested === AUTO_PROFILE) {
    setActiveProfile(config.configPath, undefined)
    writeLine(
      io.stdout,
      `${pal.green('✓')} using auto-discovery: ${config.runtime ? `desktop runtime ${runtimeLabel(config)}` : `no desktop runtime, falling back to default host`}`,
    )
    return 0
  }
  if (!config.profiles[requested]) {
    if (requested !== LOCAL_PROFILE) {
      const names = Object.keys(config.profiles).sort()
      throw new ArgError(`unknown profile "${requested}"${names.length ? ` (saved: ${names.join(', ')})` : ''} — run \`biu login --profile ${requested}\``)
    }
    // `biu use local` without a saved local profile: an empty profile that follows desktop discovery.
    saveProfile(config.configPath, LOCAL_PROFILE, {}, { activate: true })
  } else {
    setActiveProfile(config.configPath, requested)
  }
  const profile = config.profiles[requested]
  const host = profile?.host ?? (config.runtime ? config.runtime.host : '(default host)')
  writeLine(io.stdout, `${pal.green('✓')} active profile ${pal.bold(requested)} → ${host}`)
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
            ? { ok: false, detail: authFailureHint(config) }
            : { ok: true, warn: true, detail: `not signed in — ${authFailureHint(config)}${config.sources.host === 'desktop-runtime' ? '' : ' if the host requires login'}` }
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
      const activeCount = agents.filter((agent) => isAgentStateActive(agent.agentState?.state)).length
      return { ok: true, detail: `${agents.length} agent(s) visible, ${activeCount} running` }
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
      config: {
        host: config.host,
        token: maskToken(config.token),
        workspaceId: config.workspaceId,
        sources: config.sources,
        path: config.configPath,
        profile: config.profile || null,
        profileSource: config.profileSource,
        desktopRuntime: config.runtime ? { host: config.runtime.host, pid: config.runtime.pid, path: config.runtime.path } : null,
      },
      checks,
    })
    return failed ? 1 : 0
  }
  writeLine(io.stdout, pal.bold('BIU CLI doctor'))
  writeLine(io.stdout, `${pal.dim('config     ')} ${config.configPath}`)
  writeLine(
    io.stdout,
    `${pal.dim('profile    ')} ${config.profile || (config.activeProfile ? config.activeProfile : `(none — ${AUTO_PROFILE})`)} ${pal.dim(`[${config.profileSource}]`)}`,
  )
  writeLine(io.stdout, `${pal.dim('host       ')} ${config.host} ${pal.dim(`[${config.sources.host}]`)}`)
  writeLine(
    io.stdout,
    `${pal.dim('desktop    ')} ${config.runtime ? `${config.runtime.host} (pid ${config.runtime.pid}, ${config.runtime.path})` : `(not running) ${pal.dim(config.runtimePath)}`}`,
  )
  writeLine(io.stdout, `${pal.dim('token      ')} ${config.token ? maskToken(config.token) : '(none)'} ${pal.dim(`[${config.sources.token}]`)}`)
  writeLine(io.stdout, `${pal.dim('workspace  ')} ${config.workspaceId || '(host default)'} ${pal.dim(`[${config.sources.workspaceId}]`)}`)
  writeLine(io.stdout, '')
  for (const check of checks) {
    const mark = !check.ok ? pal.red('✗') : check.warn ? pal.yellow('!') : pal.green('✓')
    writeLine(io.stdout, `${mark} ${check.name.padEnd(10)} ${check.detail}`)
  }
  return failed ? 1 : 0
}

const VALID_NOTIFY_LEVELS = new Set(['info', 'success', 'warning', 'error'])
const VALID_NOTIFY_CHANNELS = new Set(['both', 'toast', 'inbox'])
const VALID_NOTIFY_KINDS = new Set(['system', 'task', 'session', 'channel'])

/** `biu notify <title>`: push a toast and/or inbox notice through `POST /api/db/notices/notify`. */
export async function cmdNotify(ctx: CommandContext): Promise<number> {
  const title = requirePositional(ctx.args, 1, 'title').trim()
  if (!title) throw new ArgError('title must not be empty')
  const level = flagString(ctx.args, 'level')?.trim()
  if (level && !VALID_NOTIFY_LEVELS.has(level)) {
    throw new ArgError(`--level must be one of ${[...VALID_NOTIFY_LEVELS].join(', ')}`)
  }
  const channel = flagString(ctx.args, 'channel')?.trim()
  if (channel && !VALID_NOTIFY_CHANNELS.has(channel)) {
    throw new ArgError(`--channel must be one of ${[...VALID_NOTIFY_CHANNELS].join(', ')}`)
  }
  const kind = flagString(ctx.args, 'kind')?.trim()
  if (kind && !VALID_NOTIFY_KINDS.has(kind)) {
    throw new ArgError(`--kind must be one of ${[...VALID_NOTIFY_KINDS].join(', ')}`)
  }
  const body = flagString(ctx.args, 'body')
  const href = flagString(ctx.args, 'href')
  const durationMs = flagInt(ctx.args, 'duration')
  const res = await ctx.client.notify({
    title,
    ...(body !== undefined ? { body } : {}),
    ...(level ? { level: level as 'info' | 'success' | 'warning' | 'error' } : {}),
    ...(channel ? { channel: channel as 'both' | 'toast' | 'inbox' } : {}),
    ...(kind ? { kind: kind as 'system' | 'task' | 'session' | 'channel' } : {}),
    ...(href !== undefined ? { href } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  })
  if (flagBool(ctx.args, 'json')) {
    printJson(ctx.io, res)
    return 0
  }
  writeLine(ctx.io.stdout, `${ctx.pal.green('✓')} notified: ${title}${res?.noticeId ? ` (${res.noticeId})` : ''}`)
  return 0
}
