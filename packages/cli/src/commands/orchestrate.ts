import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { ArgError, flagBool, flagInt, flagList, flagString } from '../args.ts'
import type { AcpPresetInfo, BiuClient, CreateAgentInput } from '../client.ts'
import { printJson, requirePositional, type CommandContext } from '../context.ts'
import { readAll, writeLine } from '../io.ts'

export interface GitRunResult {
  code: number
  stdout: string
  stderr: string
}

export type GitRunner = (args: string[], options?: { cwd?: string }) => Promise<GitRunResult>

export interface SpawnDeps {
  runGit?: GitRunner
  cwd?: string
}

export interface GitWorktreeEntry {
  path: string
  head?: string
  branch?: string
  bare?: boolean
  detached?: boolean
}

export interface ResolvedWorktree {
  projectPath: string
  branch: string
  repoRoot: string
  reused: boolean
  base?: string
}

export interface ResolvedModelSpec {
  runtime?: 'native' | 'acp'
  acp?: Record<string, unknown>
  provider?: 'deepseek' | 'openai' | 'anthropic'
  model?: string
  displayModel?: string
}

/** Built-in ACP preset fallback commands (used when GET /api/chat/acp/presets is unavailable or misses the preset). */
export const FALLBACK_ACP_PRESETS: Readonly<Record<string, { command: string; args: readonly string[] }>> = {
  agy: { command: 'agy', args: ['acp'] },
  gemini: { command: 'gemini', args: ['--acp'] },
  'claude-code': { command: 'npx', args: ['-y', '@zed-industries/claude-code-acp'] },
  codex: { command: 'npx', args: ['-y', '@zed-industries/codex-acp'] },
  cursor: { command: 'cursor-agent', args: ['acp'] },
  opencode: { command: 'opencode', args: ['acp'] },
}

const DYNAMIC_CONFIG_ACP_PRESETS = new Set(['agy'])
const VALID_NATIVE_PROVIDERS = new Set(['deepseek', 'openai', 'anthropic'])

export function defaultRunGit(args: string[], options: { cwd?: string } = {}): Promise<GitRunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      args,
      { cwd: options.cwd, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
          return
        }
        const errCode = (error as NodeJS.ErrnoException & { code?: number | string }).code
        const exitCode = typeof errCode === 'number' ? errCode : 1
        resolvePromise({
          code: exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || error.message,
        })
      },
    )
  })
}

/** Accept `<id>`, `/agents/<id>`, `agents/<id>`, or `biu://agents/<id>`. */
export function normalizeAgentId(raw: string): string {
  let value = raw.trim()
  if (value.startsWith('biu://')) value = value.slice('biu://'.length)
  value = value.replace(/^\/+/, '')
  if (value === 'agents' || value.startsWith('agents/')) {
    value = value.startsWith('agents/') ? value.slice('agents/'.length) : ''
  }
  value = value.replace(/\/+$/, '').trim()
  if (!value || value.includes('/')) {
    throw new ArgError(`invalid agentId "${raw}"`)
  }
  return value
}

/** Normalize `--race <topic>/<variant>` into `race/<topic>/<variant>` without doubling the prefix. */
export function normalizeRaceBranch(raw: string): string {
  let value = raw.trim().replace(/^\/+/, '')
  if (value === 'race' || value.startsWith('race/')) {
    value = value.startsWith('race/') ? value.slice('race/'.length) : ''
  }
  value = value.replace(/^\/+/, '').replace(/\/+$/, '').trim()
  if (!value) throw new ArgError('--race requires <topic>/<variant>')
  return `race/${value}`
}

/** Safe single-segment folder name under `<repoRoot>/.worktrees/`. */
export function slugifyBranch(branch: string): string {
  const slug = branch
    .trim()
    .replace(/\.{2,}/g, '-')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  return slug || 'worktree'
}

export function parseWorktreeListPorcelain(output: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = []
  let current: GitWorktreeEntry | null = null
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      if (current) {
        entries.push(current)
        current = null
      }
      continue
    }
    const wtPrefix = 'worktree '
    const wtIdx = rawLine.indexOf(wtPrefix)
    if (wtIdx === 0 || (wtIdx > 0 && rawLine.slice(0, wtIdx).trim() === '')) {
      if (current) entries.push(current)
      current = { path: rawLine.slice(wtIdx + wtPrefix.length).trimEnd() }
      continue
    }
    if (!current) continue
    if (trimmed.startsWith('HEAD ')) {
      current.head = trimmed.slice('HEAD '.length).trim()
    } else if (trimmed.startsWith('branch ')) {
      const ref = trimmed.slice('branch '.length).trim()
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
    } else if (trimmed === 'bare') {
      current.bare = true
    } else if (trimmed === 'detached') {
      current.detached = true
    }
  }
  if (current) entries.push(current)
  return entries
}

function formatGitFailure(step: string, res: GitRunResult): Error {
  const detail = (res.stderr || res.stdout).trim()
  return new Error(detail ? `git ${step} failed: ${detail}` : `git ${step} failed (exit ${res.code})`)
}

/**
 * Resolve or create a Git worktree for `branch`.
 * - Resolves main `repoRoot` even when called from inside an existing linked worktree.
 * - Reuses an existing worktree idempotently if `branch` is already checked out.
 * - Never deletes any files or directories on failure; surfaces raw git stderr cleanly.
 */
export async function resolveWorktree(
  branch: string,
  options: { base?: string; cwd?: string; runGit?: GitRunner } = {},
): Promise<ResolvedWorktree> {
  const targetBranch = branch.trim()
  if (!targetBranch) throw new ArgError('worktree branch cannot be empty')
  const runGit = options.runGit ?? defaultRunGit
  const cwd = options.cwd ?? process.cwd()

  const topRes = await runGit(['rev-parse', '--show-toplevel'], { cwd })
  if (topRes.code !== 0 || !topRes.stdout.trim()) {
    throw formatGitFailure('rev-parse --show-toplevel', topRes)
  }
  const toplevel = topRes.stdout.trim()

  let repoRoot = toplevel
  const commonRes = await runGit(['rev-parse', '--git-common-dir'], { cwd: toplevel })
  if (commonRes.code === 0 && commonRes.stdout.trim()) {
    const commonDir = resolve(toplevel, commonRes.stdout.trim())
    if (basename(commonDir) === '.git') {
      repoRoot = dirname(commonDir)
    }
  }

  const persistBiuBase = async (base: string | undefined) => {
    const cleanBase = base?.trim()
    if (!cleanBase || cleanBase === 'HEAD') return
    await runGit(['config', `branch.${targetBranch}.biuBase`, cleanBase], { cwd: repoRoot }).catch(() => undefined)
  }

  const listRes = await runGit(['worktree', 'list', '--porcelain'], { cwd: repoRoot })
  if (listRes.code !== 0) {
    throw formatGitFailure('worktree list --porcelain', listRes)
  }
  const existing = parseWorktreeListPorcelain(listRes.stdout).find((entry) => entry.branch === targetBranch)
  if (existing) {
    if (options.base?.trim()) {
      await persistBiuBase(options.base)
    }
    return {
      projectPath: existing.path,
      branch: targetBranch,
      repoRoot,
      reused: true,
      ...(options.base?.trim() ? { base: options.base.trim() } : {}),
    }
  }

  const targetDir = join(repoRoot, '.worktrees', slugifyBranch(targetBranch))
  const refRes = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${targetBranch}`], { cwd: repoRoot })
  if (refRes.code === 0) {
    const addRes = await runGit(['worktree', 'add', targetDir, targetBranch], { cwd: repoRoot })
    if (addRes.code !== 0) {
      throw formatGitFailure(`worktree add ${targetDir} ${targetBranch}`, addRes)
    }
    if (options.base?.trim()) {
      await persistBiuBase(options.base)
    }
    return {
      projectPath: targetDir,
      branch: targetBranch,
      repoRoot,
      reused: false,
      ...(options.base?.trim() ? { base: options.base.trim() } : {}),
    }
  }

  let baseRef = options.base?.trim()
  if (!baseRef) {
    const originMainRes = await runGit(['rev-parse', '--verify', '--quiet', 'origin/main'], { cwd: repoRoot })
    baseRef = originMainRes.code === 0 ? 'origin/main' : 'HEAD'
  }

  const addRes = await runGit(['worktree', 'add', '-b', targetBranch, targetDir, baseRef], { cwd: repoRoot })
  if (addRes.code !== 0) {
    throw formatGitFailure(`worktree add -b ${targetBranch}`, addRes)
  }
  await persistBiuBase(baseRef)
  return {
    projectPath: targetDir,
    branch: targetBranch,
    repoRoot,
    reused: false,
    base: baseRef,
  }
}

export function parseAcpOptions(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const pair of pairs) {
    const eq = pair.indexOf('=')
    if (eq <= 0) throw new ArgError(`--acp-option expects key=value, got "${pair}"`)
    const key = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (!key) throw new ArgError(`--acp-option expects non-empty key, got "${pair}"`)
    if (!value) throw new ArgError(`--acp-option "${key}" requires a non-empty value`)
    out[key] = value
  }
  return out
}

export async function resolveModelSpec(
  client: BiuClient,
  rawModel: string | undefined,
  acpOptionPairs: string[],
): Promise<ResolvedModelSpec> {
  const parsedAcpOptions = parseAcpOptions(acpOptionPairs)
  const hasAcpOptions = Object.keys(parsedAcpOptions).length > 0

  if (rawModel === undefined) {
    if (hasAcpOptions) {
      throw new ArgError('--acp-option requires an ACP --model preset (e.g. --model agy)')
    }
    return {}
  }

  const spec = rawModel.trim()
  if (!spec) throw new ArgError('--model cannot be empty')

  const colonIdx = spec.indexOf(':')
  const head = (colonIdx >= 0 ? spec.slice(0, colonIdx) : spec).trim().toLowerCase()
  const submodel = colonIdx >= 0 ? spec.slice(colonIdx + 1).trim() : ''

  if (head in FALLBACK_ACP_PRESETS) {
    if (colonIdx >= 0 && !submodel) {
      throw new ArgError(`invalid --model "${spec}": missing submodel after ":"`)
    }
    let matchedPreset: AcpPresetInfo | undefined
    try {
      const presetList = await client.listAcpPresets()
      matchedPreset = presetList.presets.find((item) => item.id.trim().toLowerCase() === head)
    } catch {
      /* fall back to built-in command map */
    }
    const fallback = FALLBACK_ACP_PRESETS[head]!
    const command = matchedPreset?.command?.trim() || fallback.command
    const args = matchedPreset?.command?.trim()
      ? [...(matchedPreset.args ?? [])]
      : [...fallback.args]

    const acp: Record<string, unknown> = {
      preset: head,
      command,
      ...(args.length ? { args } : {}),
    }

    const configOptions: Record<string, string> = {}
    if (submodel) {
      acp.model = submodel
      if (DYNAMIC_CONFIG_ACP_PRESETS.has(head)) {
        configOptions.model = submodel
      }
    }
    Object.assign(configOptions, parsedAcpOptions)
    if (configOptions.model && !acp.model) {
      acp.model = configOptions.model
    }
    if (Object.keys(configOptions).length > 0) {
      acp.configOptions = configOptions
    }

    return {
      runtime: 'acp',
      acp,
      displayModel: submodel ? `${head}:${submodel}` : head,
    }
  }

  if (hasAcpOptions) {
    throw new ArgError(`--acp-option can only be used with an ACP --model preset, got "${spec}"`)
  }

  let provider: 'deepseek' | 'openai' | 'anthropic' | undefined
  try {
    const chatConfig = await client.getChatConfig()
    const catalog = Array.isArray(chatConfig?.modelCatalog) ? chatConfig.modelCatalog : []
    const exactMatches = catalog.filter((entry) => entry.model === spec)
    const matches = exactMatches.length > 0 ? exactMatches : catalog.filter((entry) => entry.id === spec)
    const uniqueProviders = (list: typeof matches) =>
      [...new Set(list.map((entry) => entry.provider).filter((p) => VALID_NATIVE_PROVIDERS.has(p)))]
    let candidates = uniqueProviders(matches)
    if (candidates.length > 1) {
      const configured = matches.filter((entry) => entry.endpointConfigured !== false)
      const configuredCandidates = uniqueProviders(configured)
      if (configuredCandidates.length === 1) candidates = configuredCandidates
    }
    if (candidates.length === 1) {
      provider = candidates[0] as 'deepseek' | 'openai' | 'anthropic'
    }
  } catch {
    /* optional provider enrichment */
  }

  return {
    runtime: 'native',
    model: spec,
    ...(provider ? { provider } : {}),
    displayModel: spec,
  }
}

async function resolvePromptInput(
  ctx: CommandContext,
  options: {
    inline?: string
    inlineProvided?: boolean
    required: boolean
    usageHint: string
  },
): Promise<string | undefined> {
  const fileFlag = flagString(ctx.args, 'file')
  const stdinFlag = flagBool(ctx.args, 'stdin')
  const inlineProvided = options.inlineProvided ?? (options.inline !== undefined && options.inline !== '')

  const explicitCount = (inlineProvided ? 1 : 0) + (fileFlag !== undefined ? 1 : 0) + (stdinFlag ? 1 : 0)
  if (explicitCount > 1) {
    throw new ArgError('conflicting prompt inputs: use only one of positional/--prompt, --file, or --stdin')
  }

  let raw: string | undefined
  if (inlineProvided) {
    raw = options.inline ?? ''
  } else if (fileFlag !== undefined) {
    if (fileFlag === '-') {
      raw = await readAll(ctx.io.stdin)
    } else {
      try {
        raw = readFileSync(fileFlag, 'utf8')
      } catch (error) {
        throw new ArgError(`cannot read --file "${fileFlag}": ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  } else if (stdinFlag) {
    raw = await readAll(ctx.io.stdin)
  } else if (ctx.io.stdinIsPiped) {
    raw = await readAll(ctx.io.stdin)
  }

  if (raw === undefined) {
    if (options.required) throw new ArgError(`empty prompt: ${options.usageHint}`)
    return undefined
  }

  const trimmed = raw.trim()
  if (!trimmed) {
    if (options.required || explicitCount > 0) {
      throw new ArgError(`empty prompt: ${options.usageHint}`)
    }
    return undefined
  }
  return trimmed
}

function parseDependsOn(rawList: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of rawList) {
    for (const part of item.split(',')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const id = normalizeAgentId(trimmed)
      if (!seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
  }
  return out
}

const UNGROUPED_WORKTREE_KEY = '__ungrouped__'

/** Matches `normalizePipelineWorktreeKey` in `@biu/types/session` (`pipeline-dag.ts`). */
export function normalizePipelineWorktreeKey(projectPath?: string | null): string {
  const raw = typeof projectPath === 'string' ? projectPath.trim() : ''
  if (!raw) return UNGROUPED_WORKTREE_KEY
  if (/^[\\/]+$/.test(raw)) return raw[0]!
  if (/^[A-Za-z]:[\\/]+$/.test(raw)) return `${raw.slice(0, 2)}${raw[2]!}`
  return raw.replace(/[\\/]+$/, '') || UNGROUPED_WORKTREE_KEY
}

interface UpstreamAgentInfo {
  id: string
  projectPath?: string
  pipelineTitle?: string
}

async function fetchUpstreamAgents(
  client: BiuClient,
  dependsOn: readonly string[],
): Promise<UpstreamAgentInfo[]> {
  const results = await Promise.all(
    dependsOn.map(async (id): Promise<UpstreamAgentInfo | null> => {
      try {
        const agent = await client.getAgent(id)
        const rawPath = typeof agent?.project?.path === 'string' ? agent.project.path.trim() : ''
        const cfgTitle =
          agent?.config && typeof agent.config.pipelineTitle === 'string'
            ? agent.config.pipelineTitle.trim()
            : ''
        const topTitle = typeof agent?.pipelineTitle === 'string' ? agent.pipelineTitle.trim() : ''
        return {
          id,
          ...(rawPath ? { projectPath: rawPath } : {}),
          ...(cfgTitle || topTitle ? { pipelineTitle: cfgTitle || topTitle } : {}),
        }
      } catch {
        return null
      }
    }),
  )
  return results.filter((item): item is UpstreamAgentInfo => item !== null)
}

function assertSameUpstreamWorktree(upstreams: readonly UpstreamAgentInfo[]): UpstreamAgentInfo | undefined {
  const withPath = upstreams.filter((u) => Boolean(u.projectPath))
  if (withPath.length === 0) return undefined
  const byKey = new Map<string, UpstreamAgentInfo[]>()
  for (const u of withPath) {
    const key = normalizePipelineWorktreeKey(u.projectPath)
    const group = byKey.get(key)
    if (group) group.push(u)
    else byKey.set(key, [u])
  }
  if (byKey.size > 1) {
    const details = [...byKey.entries()]
      .map(([key, items]) => `${items.map((i) => i.id).join(', ')} -> "${key}"`)
      .join('; ')
    throw new ArgError(
      `--depends-on 上游代理处于不同 worktree/projectPath（${details}）。流水线上下游必须在同一 worktree/projectPath 下，否则不会触发 DAG 连线与自动交接。请确保所有上游节点都在同一 worktree/projectPath 下。`,
    )
  }
  return withPath[0]
}

/** `biu send <agentId> [prompt]` → `POST /api/db/action` `{ path: '/agents/<id>', action: 'send', args: { text, wait } }`. */
export async function cmdSend(ctx: CommandContext): Promise<number> {
  const rawAgentId = requirePositional(ctx.args, 1, 'agentId')
  const agentId = normalizeAgentId(rawAgentId)
  const positionalParts = ctx.args.positionals.slice(2)
  const inline = positionalParts.join(' ')
  const prompt = await resolvePromptInput(ctx, {
    inline,
    inlineProvided: positionalParts.length > 0,
    required: true,
    usageHint: 'pass `biu send <agentId> "<prompt>"`, --file <path>, --stdin, or pipe text on stdin',
  })

  const wait = flagBool(ctx.args, 'wait')
  const asJson = flagBool(ctx.args, 'json')
  const raw = await ctx.client.dbAction(`/agents/${agentId}`, 'send', { text: prompt!, wait })
  const result = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}

  if (asJson) {
    const payload: Record<string, unknown> = {
      ...result,
      ok: typeof result.ok === 'boolean' ? result.ok : true,
      agentId: typeof result.agentId === 'string' && result.agentId ? result.agentId : agentId,
      queued: typeof result.queued === 'boolean' ? result.queued : !wait,
      wait,
    }
    printJson(ctx.io, payload)
    return 0
  }

  if (wait) {
    const reply = typeof result.text === 'string' ? result.text : typeof raw === 'string' ? raw : ''
    if (reply) {
      ctx.io.stdout.write(reply.endsWith('\n') ? reply : `${reply}\n`)
    } else {
      writeLine(ctx.io.stdout, `${ctx.pal.green('✓')} Sent message to ${agentId}`)
    }
    return 0
  }

  writeLine(ctx.io.stdout, `${ctx.pal.green('✓')} Queued message to ${agentId}`)
  return 0
}

/** `biu spawn <title>` → create (optional worktree/model/template/DAG) + optional initial dispatch. */
export async function cmdSpawn(ctx: CommandContext, deps: SpawnDeps = {}): Promise<number> {
  const titlePositionals = ctx.args.positionals.slice(1).join(' ').trim()
  const titleFlag = flagString(ctx.args, 'title')?.trim()
  const title = titlePositionals || titleFlag || ''
  if (!title) throw new ArgError('missing <title>')

  const rawWorktree = flagString(ctx.args, 'worktree')?.trim()
  const rawRace = flagString(ctx.args, 'race')?.trim()
  const rawCwd = flagString(ctx.args, 'cwd')?.trim()
  const rawBase = flagString(ctx.args, 'base')?.trim()

  if (rawWorktree && rawRace) throw new ArgError('--worktree and --race are mutually exclusive')
  if (rawWorktree && rawCwd) throw new ArgError('--worktree and --cwd are mutually exclusive')
  if (rawRace && rawCwd) throw new ArgError('--race and --cwd are mutually exclusive')
  if (rawBase && !rawWorktree && !rawRace) {
    throw new ArgError('--base can only be used with --worktree or --race')
  }

  const rawHandoffMode = flagString(ctx.args, 'handoff-mode')?.trim()
  if (rawHandoffMode !== undefined && rawHandoffMode !== 'manual' && rawHandoffMode !== 'auto') {
    throw new ArgError('--handoff-mode must be manual or auto')
  }
  const handoffMode = rawHandoffMode as 'manual' | 'auto' | undefined

  const templateId = flagString(ctx.args, 'template')?.trim() || undefined
  const explicitPipelineTitle = flagString(ctx.args, 'pipeline-title')?.trim() || undefined
  const dependsOn = parseDependsOn(flagList(ctx.args, 'depends-on'))
  const sendNow = flagBool(ctx.args, 'send-now')
  const wait = flagBool(ctx.args, 'wait')
  const asJson = flagBool(ctx.args, 'json')

  const promptFlag = flagString(ctx.args, 'prompt')
  const prompt = await resolvePromptInput(ctx, {
    inline: promptFlag,
    inlineProvided: promptFlag !== undefined,
    required: false,
    usageHint: 'pass --prompt "<text>", --file <path>, or --stdin',
  })

  // Validate --model / --acp-option before mutating git worktrees on disk.
  const modelResolution = await resolveModelSpec(
    ctx.client,
    flagString(ctx.args, 'model'),
    flagList(ctx.args, 'acp-option'),
  )

  const upstreamAgents = dependsOn.length > 0 ? await fetchUpstreamAgents(ctx.client, dependsOn) : []
  const upstreamWithPath = assertSameUpstreamWorktree(upstreamAgents)
  const pipelineTitle =
    explicitPipelineTitle ?? upstreamAgents.find((u) => Boolean(u.pipelineTitle))?.pipelineTitle

  let projectPath: string | undefined
  let branch: string | undefined
  let worktreeReused: boolean | undefined

  const targetBranch = rawRace ? normalizeRaceBranch(rawRace) : rawWorktree
  if (targetBranch) {
    const wt = await resolveWorktree(targetBranch, {
      base: rawBase,
      cwd: deps.cwd,
      runGit: deps.runGit,
    })
    projectPath = wt.projectPath
    branch = wt.branch
    worktreeReused = wt.reused
  } else if (rawCwd) {
    projectPath = resolve(deps.cwd ?? process.cwd(), rawCwd)
  } else if (upstreamWithPath?.projectPath) {
    projectPath = upstreamWithPath.projectPath
  }

  if (
    upstreamWithPath?.projectPath &&
    projectPath &&
    (targetBranch || rawCwd) &&
    normalizePipelineWorktreeKey(projectPath) !== normalizePipelineWorktreeKey(upstreamWithPath.projectPath)
  ) {
    throw new ArgError(
      `跨 worktree 依赖被拒绝：目标路径 "${projectPath}" 与上游代理 ${upstreamWithPath.id} 的 projectPath "${upstreamWithPath.projectPath}" 不一致。流水线上下游必须在同一 worktree/projectPath 下，否则不会触发 DAG 连线与自动交接。修正示例：去掉 --worktree/--race/--cwd 以自动继承上游路径，或改为 --cwd "${upstreamWithPath.projectPath}"`,
    )
  }

  const deferAsPipelinePrompt = Boolean(prompt && dependsOn.length > 0 && !sendNow)
  const pipelinePrompt = deferAsPipelinePrompt ? prompt : undefined
  const shouldSendNow = Boolean(prompt && !deferAsPipelinePrompt)

  const createInput: CreateAgentInput = {
    title,
    ...(projectPath ? { projectPath } : {}),
    ...(modelResolution.runtime ? { runtime: modelResolution.runtime } : {}),
    ...(modelResolution.acp ? { acp: modelResolution.acp } : {}),
    ...(modelResolution.provider ? { provider: modelResolution.provider } : {}),
    ...(modelResolution.model ? { model: modelResolution.model } : {}),
    ...(templateId ? { templateId } : {}),
    ...(dependsOn.length ? { dependsOn } : {}),
    ...(handoffMode ? { handoffMode } : {}),
    ...(pipelineTitle ? { pipelineTitle } : {}),
    ...(pipelinePrompt ? { pipelinePrompt } : {}),
  }

  const created = await ctx.client.createAgent(createInput)
  const agentId = created.id

  let sent = false
  let queued = false
  let reply: string | undefined

  if (shouldSendNow && prompt) {
    const raw = await ctx.client.dbAction(`/agents/${agentId}`, 'send', { text: prompt, wait })
    const sendResult = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
    sent = true
    queued = typeof sendResult.queued === 'boolean' ? sendResult.queued : !wait
    if (wait) {
      const text = typeof sendResult.text === 'string' ? sendResult.text : typeof raw === 'string' ? raw : ''
      reply = text
    }
  }

  const effectiveProjectPath = projectPath ?? created.project?.path
  const effectiveBranch = branch ?? created.project?.branch
  const effectiveRuntime =
    modelResolution.runtime ??
    (typeof created.config?.runtime === 'string' ? created.config.runtime : undefined)
  const effectiveModel =
    modelResolution.displayModel ??
    (typeof created.config?.model === 'string' ? created.config.model : undefined)

  const effectiveSpawnedBy =
    (typeof created.spawnedBy === 'string' && created.spawnedBy.trim()) ||
    (typeof created.config?.spawnedBy === 'string' && created.config.spawnedBy.trim()) ||
    undefined

  if (asJson) {
    const output: Record<string, unknown> = {
      agentId,
      title: created.title ?? title,
      ...(effectiveSpawnedBy ? { spawnedBy: effectiveSpawnedBy } : {}),
      ...(created.createdByAgent ? { createdByAgent: created.createdByAgent } : {}),
      ...(effectiveProjectPath ? { projectPath: effectiveProjectPath } : {}),
      ...(effectiveBranch ? { branch: effectiveBranch } : {}),
      ...(worktreeReused !== undefined ? { worktreeReused } : {}),
      ...(effectiveRuntime ? { runtime: effectiveRuntime } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(templateId ? { templateId } : {}),
      ...(dependsOn.length ? { dependsOn } : {}),
      ...(handoffMode ? { handoffMode } : {}),
      ...(pipelineTitle ? { pipelineTitle } : {}),
      ...(pipelinePrompt ? { pipelinePrompt } : {}),
      sent,
      queued,
      ...(reply !== undefined ? { reply } : {}),
    }
    printJson(ctx.io, output)
    return 0
  }

  writeLine(ctx.io.stdout, `${ctx.pal.green('✓')} Spawned ${ctx.pal.bold(agentId)} (${created.title ?? title})`)
  if (effectiveBranch || effectiveProjectPath) {
    const parts = [
      effectiveBranch ? `branch=${effectiveBranch}` : '',
      effectiveProjectPath ? `path=${effectiveProjectPath}` : '',
      worktreeReused ? '(reused)' : '',
    ].filter(Boolean)
    writeLine(ctx.io.stdout, `  ${ctx.pal.dim(parts.join('  '))}`)
  }
  if (effectiveRuntime || effectiveModel || templateId) {
    const parts = [
      effectiveRuntime ? `runtime=${effectiveRuntime}` : '',
      effectiveModel ? `model=${effectiveModel}` : '',
      templateId ? `template=${templateId}` : '',
    ].filter(Boolean)
    writeLine(ctx.io.stdout, `  ${ctx.pal.dim(parts.join('  '))}`)
  }
  if (dependsOn.length || handoffMode) {
    const parts = [
      dependsOn.length ? `dependsOn=${dependsOn.join(',')}` : '',
      handoffMode ? `handoff=${handoffMode}` : '',
    ].filter(Boolean)
    writeLine(ctx.io.stdout, `  ${ctx.pal.dim(parts.join('  '))}`)
  }
  if (pipelinePrompt) {
    writeLine(ctx.io.stdout, `  ${ctx.pal.dim('prompt saved as pipelinePrompt (waiting for upstream dependencies)')}`)
  } else if (sent && wait) {
    if (reply) ctx.io.stdout.write(reply.endsWith('\n') ? reply : `${reply}\n`)
  } else if (sent) {
    writeLine(ctx.io.stdout, `  ${ctx.pal.dim(`queued initial prompt to ${agentId}`)}`)
  }
  return 0
}

/**
 * `biu loop <start|status|continue|stop> ...`
 * Manages bounded outer loops over acyclic same-worktree pipeline DAGs.
 */
export async function cmdLoop(ctx: CommandContext): Promise<number> {
  const sub = requirePositional(ctx.args, 1, 'loop subcommand (start|status|continue|stop)')
  const asJson = flagBool(ctx.args, 'json')

  if (sub === 'start') {
    const rawAgentId = requirePositional(ctx.args, 2, 'agentId')
    const agentId = normalizeAgentId(rawAgentId)
    const maxIterations = flagInt(ctx.args, 'max-iterations')
    if (maxIterations !== undefined && (maxIterations < 1 || maxIterations > 20)) {
      throw new ArgError('--max-iterations must be between 1 and 20')
    }
    const rawMode = flagString(ctx.args, 'mode')?.trim()
    if (rawMode && rawMode !== 'manual' && rawMode !== 'auto') {
      throw new ArgError(`--mode must be "manual" or "auto", got "${rawMode}"`)
    }
    const loopMode = rawMode === 'manual' || rawMode === 'auto' ? rawMode : undefined
    const stopOnNoChange =
      ctx.args.flags['stop-on-no-change'] === false ? false : undefined
    const title = flagString(ctx.args, 'title')?.trim() || undefined
    const promptFlag = flagString(ctx.args, 'prompt')
    const fileFlag = flagString(ctx.args, 'file')
    const useStdin = flagBool(ctx.args, 'stdin')
    let seedPrompt: string | undefined
    if (fileFlag) {
      seedPrompt = readFileSync(fileFlag, 'utf8').trim()
    } else if (useStdin) {
      seedPrompt = (await readAll(ctx.io.stdin)).trim()
    } else if (promptFlag !== undefined) {
      seedPrompt = promptFlag.trim()
    }

    const res = await ctx.client.createPipelineLoop(agentId, {
      ...(maxIterations !== undefined ? { maxIterations } : {}),
      ...(loopMode ? { loopMode } : {}),
      ...(stopOnNoChange !== undefined ? { stopOnNoChange } : {}),
      ...(seedPrompt ? { seedPrompt } : {}),
      ...(title ? { title } : {}),
    })
    const loop = res.loop
    if (asJson) {
      printJson(ctx.io, loop)
      return 0
    }
    writeLine(
      ctx.io.stdout,
      `${ctx.pal.green('✓')} Loop ${ctx.pal.bold(String(loop.loopRunId ?? ''))} started (${String(loop.currentIteration ?? 1)}/${String(loop.maxIterations ?? 3)} · ${String(loop.status ?? 'running')})`,
    )
    return 0
  }

  if (sub === 'status') {
    const loopRunId = requirePositional(ctx.args, 2, 'loopRunId').trim()
    const res = await ctx.client.getPipelineLoop(loopRunId)
    const loop = res.loop
    if (asJson) {
      printJson(ctx.io, loop)
      return 0
    }
    const reason = loop.stopReason ? ` (${String(loop.stopReason)})` : ''
    writeLine(
      ctx.io.stdout,
      `${ctx.pal.bold(String(loop.title ?? loopRunId))} [${String(loop.loopRunId ?? loopRunId)}]  round ${String(loop.currentIteration ?? 1)}/${String(loop.maxIterations ?? 3)}  mode=${String(loop.loopMode ?? 'manual')}  status=${String(loop.status ?? '')}${reason}`,
    )
    return 0
  }

  if (sub === 'continue') {
    const loopRunId = requirePositional(ctx.args, 2, 'loopRunId').trim()
    const promptFlag = flagString(ctx.args, 'prompt')?.trim()
    const res = await ctx.client.continuePipelineLoop(loopRunId, {
      ...(promptFlag ? { seedPrompt: promptFlag } : {}),
    })
    const loop = res.loop
    if (asJson) {
      printJson(ctx.io, loop)
      return 0
    }
    writeLine(
      ctx.io.stdout,
      `${ctx.pal.green('✓')} Continued loop ${ctx.pal.bold(loopRunId)} -> round ${String(loop.currentIteration ?? '')}/${String(loop.maxIterations ?? '')}`,
    )
    return 0
  }

  if (sub === 'stop') {
    const loopRunId = requirePositional(ctx.args, 2, 'loopRunId').trim()
    const res = await ctx.client.stopPipelineLoop(loopRunId)
    const loop = res.loop
    if (asJson) {
      printJson(ctx.io, loop)
      return 0
    }
    writeLine(
      ctx.io.stdout,
      `${ctx.pal.green('✓')} Stopped loop ${ctx.pal.bold(loopRunId)} (${String(loop.stopReason ?? 'user_stopped')})`,
    )
    return 0
  }

  throw new ArgError(`unknown loop subcommand "${sub}" (expected start, status, continue, or stop)`)
}
