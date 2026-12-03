/** 多租户开心农场编排器：基于 /tags 跨表收集 + 安全阀（冷却/并发/熔断）+ 真实 agentLoop 驱动。 */
import {
  FARMER_ROLE_META,
  type FarmActiveTask,
  type FarmActivityLog,
  type FarmAgentSummary,
  type FarmBatchDispatchItemResult,
  type FarmCollectionOption,
  type FarmConfig,
  type FarmDispatchRequest,
  type FarmDispatchResponse,
  type FarmItem,
  type FarmItemKind,
  type FarmPerfSnapshot,
  type FarmPlanetProgress,
  type FarmPluginSummary,
  type FarmStatePayload,
  type FarmerRole,
} from '../shared/types.ts'
import { loadFarmConfig, normalizeFarmConfig, saveFarmConfig } from './config.ts'
import type { DatabaseLike, DbRecordLike, FarmHostContext } from './db-types.ts'
import { appendPerfHistory, computePerfTrend, runPerfCommand, type PerfRunResult } from './perf-runner.ts'
import { ensureBuiltinFarmTags, listWorkspaceTags, mergeRecordTag, normalizeRecordTag } from './tags-bootstrap.ts'

export const AUTO_SCOUT_TICK_MS = 60_000
const LOCK_START_GRACE_MS = 5_000
const LOCK_MAX_DURATION_MS = 15 * 60_000
const PROGRESS_PROBE_TIMEOUT_MS = 400

const EXCLUDED_PLANT_COLLECTIONS = new Set([
  '/tags',
  '/plugins',
  '/agents',
  '/trash',
  '/data',
  '/views',
  '/notices',
  '/comments',
  '/editor-blocks',
  '/mcp',
  '/skills',
  '/channels',
])

const INTERNAL_FARMER_PRESET: Record<FarmerRole, { title: string; emoji: string }> = {
  scout: { title: '乐高小人·巡检', emoji: '🔭' },
  fixer: { title: '乐高小人·除虫', emoji: '🪓' },
  verifier: { title: '乐高小人·验收', emoji: '💧' },
  harvester: { title: '乐高小人·收获', emoji: '🌾' },
}

type ActiveLockEntry = {
  role: FarmerRole
  agentId: string
  startedAt: number
  seenBusy: boolean
}

type WorkspaceRuntime = {
  activeLocks: Map<string, ActiveLockEntry>
  cooldowns: Map<string, number>
  harvested: Set<string>
  perfHistory: Map<string, number[]>
  logs: FarmActivityLog[]
  nextScoutAt: number | null
  lastAutoScanAt: number
}

function asNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const num = Number(raw)
  return Number.isFinite(num) ? num : null
}

function asBoolean(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw
  if (raw === 'true') return true
  if (raw === 'false') return false
  return null
}

function asString(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : raw == null ? '' : String(raw).trim()
}

function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? '')
}

function extractTagValues(row: DbRecordLike, tagId: string): Record<string, unknown> {
  const tagPayload = normalizeRecordTag(row.tag)
  const fromTag = tagPayload.values[tagId] ?? {}
  const merged: Record<string, unknown> = { ...fromTag }
  // 兼容 /tags 收集行把标签属性拍平到顶层字段
  const skip = new Set(['id', 'title', 'table', 'tablePath', 'sourceId', 'tagId', 'tag', 'createdAt', 'updatedAt', 'emoji'])
  for (const [k, v] of Object.entries(row)) {
    if (skip.has(k) || v === undefined) continue
    if (!(k in merged)) merged[k] = v
  }
  return merged
}

function readBugStage(status: string, cfg: FarmConfig['tags']['bugStates']): { stage: FarmItem['stage']; progress: number } {
  if (!status || status === cfg.todo) return { stage: 'todo', progress: 0.15 }
  if (status === cfg.fixing) return { stage: 'active', progress: 0.55 }
  if (status === cfg.verifying) return { stage: 'verifying', progress: 0.85 }
  if (status === cfg.done) return { stage: 'done', progress: 1 }
  return { stage: 'active', progress: 0.4 }
}

function readIssueStage(
  status: string,
  progressRaw: number | null,
  cfg: FarmConfig['tags']['issueStates'],
): { stage: FarmItem['stage']; progress: number } {
  const clampPct = (v: number | null, fallback: number) =>
    v === null ? fallback : Math.max(0, Math.min(1, v > 1 ? v / 100 : v))
  if (!status || status === cfg.seed) return { stage: 'todo', progress: clampPct(progressRaw, 0.15) }
  if (status === cfg.growing) return { stage: 'active', progress: clampPct(progressRaw, 0.5) }
  if (status === cfg.verifying) return { stage: 'verifying', progress: clampPct(progressRaw, 0.85) }
  if (status === cfg.ripe) return { stage: 'done', progress: 1 }
  return { stage: 'active', progress: clampPct(progressRaw, 0.4) }
}

function readPerfSnapshot(values: Record<string, unknown>, history?: number[]): FarmPerfSnapshot {
  const baseline = asNumber(values['基线值'])
  const latest = asNumber(values['最新值'])
  const threshold = asNumber(values['阈值'])
  const explicitPassed = asBoolean(values['是否达标'])
  const passed =
    explicitPassed !== null
      ? explicitPassed
      : latest !== null && threshold !== null && threshold > 0
        ? latest <= threshold
        : null
  const readings = Array.isArray(history) ? [...history] : latest !== null ? [latest] : []
  return {
    metric: asString(values['指标名']) || '耗时(ms)',
    command: asString(values['命令或目标']),
    baseline,
    latest,
    threshold,
    passed,
    lastRunAt: asNumber(values['上次运行']),
    history: readings,
    trend: computePerfTrend(readings),
  }
}

export function computePlanetProgress(
  bugs: readonly FarmItem[],
  issues: readonly FarmItem[],
  perfs: readonly FarmItem[],
): FarmPlanetProgress {
  const resolvedBugs = bugs.filter((item) => item.stage === 'done').length
  const resolvedIssues = issues.filter((item) => item.stage === 'done').length
  const passingWells = perfs.filter((item) => item.perf?.passed === true).length
  const resolvedTotal = resolvedBugs + resolvedIssues + passingWells
  const xp = resolvedBugs * 30 + resolvedIssues * 25 + passingWells * 20

  let level = 1
  let step = 50
  let nextLevelXp = step
  while (xp >= nextLevelXp) {
    level += 1
    step += 30
    nextLevelXp += step
  }

  return {
    level,
    xp,
    nextLevelXp,
    resolvedTotal,
    milestoneCount: Math.max(0, level - 1),
  }
}

export class HappyFarmOrchestrator {
  private readonly workspaces = new Map<string, WorkspaceRuntime>()
  private readonly mutatingKeys = new Set<string>()
  private autoScoutTickRunning = false
  private logSeq = 0

  private workspaceIdOf(wsId?: string): string {
    const clean = typeof wsId === 'string' ? wsId.trim() : ''
    return clean || 'local'
  }

  private runtimeOf(wsId: string): WorkspaceRuntime {
    let rt = this.workspaces.get(wsId)
    if (!rt) {
      rt = {
        activeLocks: new Map(),
        cooldowns: new Map(),
        harvested: new Set(),
        perfHistory: new Map(),
        logs: [],
        nextScoutAt: null,
        lastAutoScanAt: 0,
      }
      this.workspaces.set(wsId, rt)
    }
    return rt
  }

  /** 按真实代理繁忙状态与 15 分钟安全超时动态维护任务锁（不再 2s 硬清）。 */
  private pruneActiveLocks(rt: WorkspaceRuntime, busyAgents: Set<string>, now = Date.now()) {
    for (const [path, lock] of rt.activeLocks.entries()) {
      const elapsed = now - lock.startedAt
      if (elapsed >= LOCK_MAX_DURATION_MS) {
        rt.activeLocks.delete(path)
        continue
      }
      if (lock.agentId === 'perf-runner') continue
      if (busyAgents.has(lock.agentId)) {
        lock.seenBusy = true
        continue
      }
      if (lock.seenBusy || elapsed >= LOCK_START_GRACE_MS) {
        rt.activeLocks.delete(path)
      }
    }
  }

  private syncNextScoutSchedule(rt: WorkspaceRuntime, config: FarmConfig, now = Date.now()) {
    const autoScoutEnabled =
      config.mode === 'auto' && config.farmers.scout.enabled && config.safety.scoutIntervalMin > 0
    if (!autoScoutEnabled) {
      rt.nextScoutAt = null
      return
    }
    if (rt.nextScoutAt === null) {
      rt.nextScoutAt = now + config.safety.scoutIntervalMin * 60_000
    }
  }

  /** 非阻塞短超时探测运行中代理的实时工具与步骤摘要。 */
  private async probeAgentProgress(
    ctx: FarmHostContext,
    agentId: string,
  ): Promise<{ toolName?: string; stepSummary?: string } | null> {
    if (!ctx.database.action || !agentId || agentId === 'perf-runner') return null
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PROGRESS_PROBE_TIMEOUT_MS)
        timer.unref?.()
      })
      const raw = await Promise.race([
        ctx.database.action(`/agents/${agentId}`, 'progress', {}).catch(() => null),
        timeoutPromise,
      ])
      if (!raw || typeof raw !== 'object') return null
      const obj = raw as Record<string, unknown>
      const payload =
        obj.result && typeof obj.result === 'object' ? (obj.result as Record<string, unknown>) : obj

      let toolName: string | undefined
      const lastTool = payload.lastTool
      if (lastTool && typeof lastTool === 'object') {
        const name = asString((lastTool as Record<string, unknown>).name)
        if (name) toolName = name
      }
      if (!toolName) {
        const directTool = asString(payload.toolName)
        if (directTool) toolName = directTool
      }

      let stepSummary = asString(payload.stepSummary) || undefined
      if (!stepSummary) {
        const assistantText = asString(payload.assistantText)
        if (assistantText) {
          const singleLine = assistantText.replace(/\s+/g, ' ').trim()
          stepSummary = singleLine.length > 60 ? `${singleLine.slice(0, 60)}…` : singleLine
        }
      }
      if (!stepSummary) {
        const turn = asNumber(payload.turn)
        const step = asNumber(payload.step)
        if (turn !== null || step !== null) {
          const parts: string[] = []
          if (turn !== null) parts.push(`Turn ${turn}`)
          if (step !== null) parts.push(`Step ${step}`)
          stepSummary = parts.join(' · ')
        } else if (toolName) {
          stepSummary = `正在调用 ${toolName}`
        }
      }

      return toolName || stepSummary ? { toolName, stepSummary } : null
    } catch {
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async buildActiveTasks(
    ctx: FarmHostContext,
    rt: WorkspaceRuntime,
    busyAgents: Set<string>,
    now = Date.now(),
  ): Promise<FarmActiveTask[]> {
    const entries = [...rt.activeLocks.entries()]
    if (entries.length === 0) return []

    const probeIds = [
      ...new Set(
        entries
          .map(([, info]) => info.agentId)
          .filter((id) => Boolean(id) && id !== 'perf-runner' && busyAgents.has(id)),
      ),
    ]
    const telemetryByAgent = new Map<string, { toolName?: string; stepSummary?: string }>()
    if (probeIds.length > 0 && ctx.database.action) {
      const probed = await Promise.all(
        probeIds.map(async (agentId) => [agentId, await this.probeAgentProgress(ctx, agentId)] as const),
      )
      for (const [agentId, data] of probed) {
        if (data) telemetryByAgent.set(agentId, data)
      }
    }

    return entries.map(([path, info]) => {
      const elapsedSec = Math.max(0, Math.floor((now - info.startedAt) / 1000))
      if (info.agentId === 'perf-runner') {
        return {
          path,
          role: info.role,
          agentId: info.agentId,
          startedAt: info.startedAt,
          toolName: 'farm_run_perf',
          stepSummary: '性能水井检测中',
          elapsedSec,
        }
      }
      const tel = telemetryByAgent.get(info.agentId)
      return {
        path,
        role: info.role,
        agentId: info.agentId,
        startedAt: info.startedAt,
        ...(tel?.toolName ? { toolName: tel.toolName } : {}),
        ...(tel?.stepSummary ? { stepSummary: tel.stepSummary } : {}),
        elapsedSec,
      }
    })
  }

  private pushLog(
    wsId: string,
    entry: Omit<FarmActivityLog, 'id' | 'at'>,
  ): FarmActivityLog {
    const rt = this.runtimeOf(wsId)
    const full: FarmActivityLog = {
      id: `hf-${Date.now()}-${++this.logSeq}`,
      at: Date.now(),
      ...entry,
    }
    rt.logs = [full, ...rt.logs].slice(0, 60)
    return full
  }

  dispose() {
    this.workspaces.clear()
    this.mutatingKeys.clear()
  }

  private async collectByTag(
    db: DatabaseLike,
    tagId: string,
    kind: FarmItemKind,
    config: FarmConfig,
    rt: WorkspaceRuntime,
    busyAgents: Set<string>,
  ): Promise<FarmItem[]> {
    if (!tagId) return []
    let items: DbRecordLike[] = []
    try {
      const res = await db.list('/tags', { tagId }, { limit: 200, offset: 0 })
      items = Array.isArray(res.items) ? res.items : []
    } catch {
      return []
    }

    const out: FarmItem[] = []
    for (const row of items) {
      let collection = asString(row.tablePath)
      let recordId = asString(row.sourceId)
      if (!collection || !recordId) {
        const rawId = String(row.id ?? '')
        const sep = rawId.indexOf('::')
        if (sep > 0) {
          collection = collection || `/${rawId.slice(0, sep).replace(/^\/+/, '')}`
          recordId = recordId || rawId.slice(sep + 2).trim()
        }
      }
      if (!collection || !recordId) continue
      const path = `${collection}/${recordId}`
      const values = extractTagValues(row, tagId)
      const retries = Math.max(0, Math.round(asNumber(values['重试次数']) ?? 0))
      const sessionId = asString(values['关联会话']) || undefined
      const assignee = asString(values['负责农夫']) || undefined
      const locked = rt.activeLocks.has(path)
      const busy = locked || Boolean(sessionId && busyAgents.has(sessionId))
      const fused = kind === 'bug' && retries >= config.safety.maxRetries

      if (kind === 'bug') {
        const status = asString(values['状态']) || config.tags.bugStates.todo
        const { stage, progress } = readBugStage(status, config.tags.bugStates)
        out.push({
          stampId: String(row.id),
          collection,
          recordId,
          path,
          table: asString(row.table) || collection,
          title: asString(row.title) || recordId,
          kind,
          tagId,
          values,
          status,
          stage,
          progress,
          severity: asString(values['严重度']) || 'P1',
          source: asString(values['来源']) || '人工',
          assignee,
          sessionId,
          retries,
          failureSummary: asString(values['失败摘要']) || undefined,
          fused,
          busy,
        })
      } else if (kind === 'issue') {
        const status = asString(values['状态']) || config.tags.issueStates.seed
        const { stage, progress } = readIssueStage(status, asNumber(values['进度']), config.tags.issueStates)
        out.push({
          stampId: String(row.id),
          collection,
          recordId,
          path,
          table: asString(row.table) || collection,
          title: asString(row.title) || recordId,
          kind,
          tagId,
          values,
          status,
          stage,
          progress,
          priority: asString(values['优先级']) || '中',
          assignee,
          sessionId,
          retries,
          fused: false,
          busy,
        })
      } else {
        const existingHist = rt.perfHistory.get(path)
        const latestVal = asNumber(values['最新值'])
        let perfHist = existingHist
        if ((!perfHist || perfHist.length === 0) && latestVal !== null) {
          perfHist = appendPerfHistory(undefined, latestVal)
          rt.perfHistory.set(path, perfHist)
        }
        const perf = readPerfSnapshot(values, perfHist)
        const stage: FarmItem['stage'] = perf.passed === true ? 'done' : perf.passed === false ? 'todo' : 'active'
        out.push({
          stampId: String(row.id),
          collection,
          recordId,
          path,
          table: asString(row.table) || collection,
          title: asString(row.title) || recordId,
          kind,
          tagId,
          values,
          status: perf.passed === true ? '达标' : perf.passed === false ? '告警' : '未测',
          stage,
          progress: perf.passed === true ? 1 : perf.passed === false ? 0.25 : 0.5,
          retries: 0,
          fused: false,
          busy,
          perf,
        })
      }
    }
    return out
  }

  private async listAgents(ctx: FarmHostContext): Promise<FarmAgentSummary[]> {
    try {
      const res = await ctx.database.list('/agents', undefined, { limit: 100, offset: 0 })
      const rows = Array.isArray(res.items) ? res.items : []
      return rows
        .map((row) => {
          const id = String(row.id ?? '')
          return {
            id,
            title: asString(row.title) || asString(row.name) || id,
            emoji: typeof row.emoji === 'string' ? row.emoji : undefined,
            busy: Boolean(row.busy || row.running || row.status === 'running'),
          }
        })
        .filter((item) => item.id)
    } catch {
      return []
    }
  }

  private async sendToAgent(ctx: FarmHostContext, agentId: string, prompt: string): Promise<void> {
    if (!ctx.database.action) {
      throw new Error('当前数据库服务不支持向代理发消息（action=send）')
    }
    await ctx.database.action(`/agents/${agentId}`, 'send', {
      text: prompt,
      wait: false,
    })
  }

  private async listPlugins(ctx: FarmHostContext): Promise<FarmPluginSummary[]> {
    try {
      const res = await ctx.database.list('/plugins', undefined, { limit: 100, offset: 0 })
      const rows = Array.isArray(res.items) ? res.items : []
      return rows
        .map((row) => {
          const id = String(row.id ?? '')
          const hasWeb = Boolean(row.hasWeb)
          const headless = Boolean(row.headless)
          return {
            id,
            name: asString(row.title) || asString(row.name) || id,
            running: Boolean(row.running),
            hasWeb,
            headless,
            tabId: hasWeb && !headless ? `plugin:${id}` : undefined,
          }
        })
        .filter((item) => item.id && item.id !== 'happy-farm')
    } catch {
      return []
    }
  }

  private listPlantableCollections(db: DatabaseLike): FarmCollectionOption[] {
    const raw = db.collectionsList?.() ?? []
    const options: FarmCollectionOption[] = []
    for (const col of raw) {
      if (!col.path || EXCLUDED_PLANT_COLLECTIONS.has(col.path)) continue
      const supportsTag = !col.schema?.builtins || col.schema.builtins.includes('tag')
      if (!supportsTag) continue
      if (col.records?.update === false && col.records?.create === false) continue
      options.push({ path: col.path, label: col.label || col.id || col.path })
    }
    if (!options.some((item) => item.path === '/pages')) {
      options.unshift({ path: '/pages', label: '页面' })
    }
    return options
  }

  /** 内部自动孵化一个乐高小人（直接通过 /agents 集合创建专属会话代理，免去用户手动配置）。 */
  private async spawnInternalAgent(
    ctx: FarmHostContext,
    config: FarmConfig,
    role: FarmerRole,
    wsId: string,
    opts?: { bindToRole?: boolean; suffix?: string },
  ): Promise<{ id: string; title: string } | null> {
    const preset = INTERNAL_FARMER_PRESET[role]
    const title = opts?.suffix ? `${preset.title} ${opts.suffix}` : preset.title
    const record: Record<string, unknown> = {
      title,
      emoji: preset.emoji,
      systemPrompt: config.farmers[role]?.prompt || FARMER_ROLE_META[role].defaultPrompt,
    }
    if (config.project.cwd) {
      record.projectPath = config.project.cwd
    }
    try {
      const created = await ctx.database.create('/agents', [record])
      const entry = created.items?.[0] ?? created.created?.[0]
      const id = String(entry?.value?.id ?? entry?.id ?? '').trim()
      if (!id) return null
      if (opts?.bindToRole !== false) {
        const nextConfig = normalizeFarmConfig({
          ...config,
          farmers: {
            ...config.farmers,
            [role]: {
              ...config.farmers[role],
              agentId: id,
              enabled: true,
            },
          },
        })
        await saveFarmConfig(ctx.database, nextConfig).catch(() => undefined)
        config.farmers[role].agentId = id
        config.farmers[role].enabled = true
      }
      this.pushLog(wsId, {
        role,
        action: 'spawn-agent',
        sessionId: id,
        tone: 'good',
        text: `🧱 自动孵化内部乐高小人「${title}」并就位`,
      })
      return { id, title }
    } catch {
      // /agents 集合在只读或测试沙箱中可能禁用 create，静默回退
      return null
    }
  }

  /** 确保某个工种已有可用小人：优先使用显式绑定 → 复用已有内部小人 → 自动新建内部小人。 */
  private async ensureRoleAgent(
    ctx: FarmHostContext,
    config: FarmConfig,
    role: FarmerRole,
    agents: FarmAgentSummary[],
    wsId: string,
    overrideAgentId?: string,
  ): Promise<{ id: string; title: string; busy: boolean } | null> {
    const directId = (overrideAgentId || config.farmers[role]?.agentId || '').trim()
    if (directId) {
      const existing = agents.find((a) => a.id === directId)
      if (existing) return { id: existing.id, title: existing.title, busy: existing.busy }
      if (overrideAgentId) return { id: directId, title: directId, busy: false }
    }

    // 复用同工种已存在的内部乐高小人
    const preset = INTERNAL_FARMER_PRESET[role]
    const reusable = agents.find((a) => a.title.startsWith(preset.title) && !a.busy)
      ?? agents.find((a) => a.title.startsWith(preset.title))
    if (reusable) {
      config.farmers[role].agentId = reusable.id
      await saveFarmConfig(ctx.database, config).catch(() => undefined)
      return { id: reusable.id, title: reusable.title, busy: reusable.busy }
    }

    // 自动孵化新的内部乐高小人
    const spawned = await this.spawnInternalAgent(ctx, config, role, wsId, { bindToRole: true })
    if (spawned) {
      return { id: spawned.id, title: spawned.title, busy: false }
    }
    return null
  }

  async bootstrap(ctx: FarmHostContext, wsIdArg?: string): Promise<{
    config: FarmConfig
    created: string[]
    updated: string[]
  }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const { config: current } = await loadFarmConfig(ctx.database)
    const result = await ensureBuiltinFarmTags(ctx.database, current)
    const nextConfig = normalizeFarmConfig({
      ...current,
      tags: {
        ...current.tags,
        bugTagId: result.bugTagId,
        issueTagId: result.issueTagId,
        perfTagId: result.perfTagId,
      },
    })
    await saveFarmConfig(ctx.database, nextConfig)

    // 零配置自动孵化核心乐高小人（若 /agents 支持创建）
    const existingAgents = await this.listAgents(ctx)
    for (const role of ['scout', 'fixer', 'verifier'] as FarmerRole[]) {
      if (!nextConfig.farmers[role].agentId) {
        const ensured = await this.ensureRoleAgent(ctx, nextConfig, role, existingAgents, wsId)
        if (ensured && !existingAgents.some((a) => a.id === ensured.id)) {
          existingAgents.push({ id: ensured.id, title: ensured.title, busy: false })
        }
      }
    }

    if (result.created.length || result.updated.length) {
      this.pushLog(wsId, {
        action: 'bootstrap',
        tone: 'good',
        text: `已初始化空间共享标签（新建 ${result.created.length} 个，补全 ${result.updated.length} 个）`,
      })
    }
    return { config: nextConfig, created: result.created, updated: result.updated }
  }

  async readState(ctx: FarmHostContext, options?: { autoBootstrap?: boolean; wsId?: string }): Promise<FarmStatePayload> {
    const wsId = this.workspaceIdOf(options?.wsId)
    const rt = this.runtimeOf(wsId)
    let { config } = await loadFarmConfig(ctx.database)
    let available = await listWorkspaceTags(ctx.database)

    const hasAll =
      available.some((t) => t.id === config.tags.bugTagId) &&
      available.some((t) => t.id === config.tags.issueTagId) &&
      available.some((t) => t.id === config.tags.perfTagId)

    if (!hasAll && options?.autoBootstrap !== false) {
      try {
        const boot = await this.bootstrap(ctx, wsId)
        config = boot.config
        available = await listWorkspaceTags(ctx.database)
      } catch {
        /* 权限不足（如只读成员）时退化为只读视图，不阻塞页面加载 */
      }
    }

    const now = Date.now()
    const agents = await this.listAgents(ctx)
    const busyAgents = new Set(agents.filter((a) => a.busy).map((a) => a.id))
    this.pruneActiveLocks(rt, busyAgents, now)
    this.syncNextScoutSchedule(rt, config, now)

    const [bugs, issues, perfs, plugins, activeTasks] = await Promise.all([
      this.collectByTag(ctx.database, config.tags.bugTagId, 'bug', config, rt, busyAgents),
      this.collectByTag(ctx.database, config.tags.issueTagId, 'issue', config, rt, busyAgents),
      this.collectByTag(ctx.database, config.tags.perfTagId, 'perf', config, rt, busyAgents),
      this.listPlugins(ctx),
      this.buildActiveTasks(ctx, rt, busyAgents, now),
    ])

    const tagsReady =
      available.some((t) => t.id === config.tags.bugTagId) &&
      available.some((t) => t.id === config.tags.issueTagId) &&
      available.some((t) => t.id === config.tags.perfTagId)

    const fusedCount = bugs.filter((item) => item.fused).length
    const planet = computePlanetProgress(bugs, issues, perfs)

    return {
      config,
      tagsReady,
      availableTags: available.map((t) => ({ id: t.id, title: t.title, stampCount: t.stampCount })),
      bugs,
      issues,
      perfs,
      agents,
      plugins,
      collections: this.listPlantableCollections(ctx.database),
      logs: rt.logs,
      runtime: {
        activeLocks: [...rt.activeLocks.keys()],
        activeTasks,
        mode: config.mode,
        nextScoutAt: rt.nextScoutAt,
        fusedCount,
        planet,
      },
    }
  }

  async updateConfig(ctx: FarmHostContext, patch: Partial<FarmConfig>, wsIdArg?: string): Promise<FarmConfig> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const { config: current } = await loadFarmConfig(ctx.database)
    const merged = normalizeFarmConfig({
      ...current,
      ...patch,
      project: {
        ...current.project,
        ...(patch.project ?? {}),
      },
      tags: {
        ...current.tags,
        ...(patch.tags ?? {}),
        bugStates: { ...current.tags.bugStates, ...(patch.tags?.bugStates ?? {}) },
        issueStates: { ...current.tags.issueStates, ...(patch.tags?.issueStates ?? {}) },
      },
      farmers: {
        ...current.farmers,
        ...(patch.farmers ?? {}),
      },
      safety: {
        ...current.safety,
        ...(patch.safety ?? {}),
      },
    })
    const saved = await saveFarmConfig(ctx.database, merged)
    this.syncNextScoutSchedule(this.runtimeOf(wsId), saved)
    this.pushLog(wsId, {
      action: 'config',
      tone: 'info',
      text: `更新农场配置（自动化档位：${saved.mode}，最大重试：${saved.safety.maxRetries}）`,
    })
    return saved
  }

  async plant(
    ctx: FarmHostContext,
    input: {
      kind: FarmItemKind
      collection?: string
      recordId?: string
      title?: string
      content?: string
      values?: Record<string, unknown>
    },
    wsIdArg?: string,
  ): Promise<{ path: string; tagId: string }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const state = await this.readState(ctx, { wsId })
    const tagId =
      input.kind === 'bug'
        ? state.config.tags.bugTagId
        : input.kind === 'issue'
          ? state.config.tags.issueTagId
          : state.config.tags.perfTagId
    const defaultCol = state.config.project.defaultCollection || '/pages'
    const rawCol = input.collection || defaultCol
    const collection = rawCol.startsWith('/') ? rawCol : `/${rawCol}`

    const defaultValues: Record<string, unknown> =
      input.kind === 'bug'
        ? {
            状态: state.config.tags.bugStates.todo,
            严重度: 'P1',
            来源: '人工',
            重试次数: 0,
          }
        : input.kind === 'issue'
          ? {
              状态: state.config.tags.issueStates.seed,
              优先级: '中',
              进度: 0,
            }
          : {
              指标名: '耗时(ms)',
              命令或目标: '',
              基线值: 0,
              阈值: 1000,
              是否达标: true,
            }
    const mergedValues = { ...defaultValues, ...(input.values ?? {}) }

    let targetPath = ''
    let title = asString(input.title)
    if (input.recordId) {
      targetPath = `${collection}/${input.recordId}`
      try {
        const existing = await ctx.database.read(targetPath)
        if (!title) title = asString(existing.value?.title) || input.recordId
      } catch {
        /* fallback */
      }
    } else {
      title =
        title ||
        (input.kind === 'bug' ? '未命名 Bug' : input.kind === 'issue' ? '未命名 Issue' : '未命名性能测试')
      const created = await ctx.database.create(collection, [{ title }])
      const entry = created.items?.[0] ?? created.created?.[0]
      const createdId = String(entry?.value?.id ?? entry?.id ?? '')
      if (!createdId) throw new Error(`在 ${collection} 创建记录失败`)
      targetPath = `${collection}/${createdId}`
      if (input.content && ctx.database.writeContent) {
        await ctx.database.writeContent(targetPath, input.content).catch(() => undefined)
      }
    }

    await mergeRecordTag(ctx.database, targetPath, tagId, mergedValues)
    const kindLabel = input.kind === 'bug' ? '报虫 🐛' : input.kind === 'issue' ? '播种 🌱' : '建水井 💧'
    this.pushLog(wsId, {
      action: 'plant',
      targetPath,
      targetTitle: title,
      tone: input.kind === 'bug' ? 'warn' : 'good',
      text: `${kindLabel}「${title}」（已贴标 #${tagId}）`,
    })
    return { path: targetPath, tagId }
  }

  async updateItem(
    ctx: FarmHostContext,
    input: { path: string; tagId: string; values: Record<string, unknown> },
    wsIdArg?: string,
  ) {
    const wsId = this.workspaceIdOf(wsIdArg)
    const cleanPath = input.path.startsWith('/') ? input.path : `/${input.path}`
    this.mutatingKeys.add(cleanPath)
    try {
      const updated = await mergeRecordTag(ctx.database, cleanPath, input.tagId, input.values)
      const manualMetric = asNumber(input.values['最新值'])
      if (manualMetric !== null) {
        const rt = this.runtimeOf(wsId)
        rt.perfHistory.set(cleanPath, appendPerfHistory(rt.perfHistory.get(cleanPath), manualMetric))
      }
      this.pushLog(wsId, {
        action: 'update',
        targetPath: cleanPath,
        targetTitle: asString(updated?.title) || cleanPath,
        tone: 'info',
        text: `更新 ${cleanPath} 的 #${input.tagId} 属性`,
      })
      return updated
    } finally {
      setTimeout(() => this.mutatingKeys.delete(cleanPath), 300)
    }
  }

  async runPerfItem(
    ctx: FarmHostContext,
    targetPath: string,
    options?: { spawnBugOnFail?: boolean; wsId?: string },
  ): Promise<{ run: PerfRunResult; passed: boolean; spawnedBugPath?: string }> {
    const wsId = this.workspaceIdOf(options?.wsId)
    const rt = this.runtimeOf(wsId)
    const state = await this.readState(ctx, { wsId })
    const item = state.perfs.find((p) => p.path === targetPath)
    if (!item) throw new Error(`未找到性能测试记录：${targetPath}`)

    const command = item.perf?.command ?? ''
    const cwd = state.config.project.cwd || undefined
    rt.activeLocks.set(targetPath, { role: 'verifier', agentId: 'perf-runner', startedAt: Date.now(), seenBusy: true })
    try {
      const run = await runPerfCommand(command, { cwd })
      const threshold = item.perf?.threshold ?? null
      const passed = run.ok && (threshold === null || threshold <= 0 || run.metricValue <= threshold)
      let prevHist = rt.perfHistory.get(targetPath)
      if ((!prevHist || prevHist.length === 0) && item.perf?.latest !== null && item.perf?.latest !== undefined) {
        prevHist = appendPerfHistory(undefined, item.perf.latest)
      }
      rt.perfHistory.set(targetPath, appendPerfHistory(prevHist, run.metricValue))
      this.mutatingKeys.add(targetPath)
      await mergeRecordTag(ctx.database, targetPath, item.tagId, {
        最新值: run.metricValue,
        是否达标: passed,
        上次运行: Date.now(),
      })

      let spawnedBugPath: string | undefined
      if (!passed && options?.spawnBugOnFail !== false) {
        const reason = run.timedOut
          ? `命令超时（${run.durationMs}ms）`
          : !run.ok
            ? `退出码 ${run.exitCode}：${(run.stderr || run.stdout || '执行失败').slice(0, 240)}`
            : `指标 ${run.metricValue} 超出阈值 ${threshold}`
        const planted = await this.plant(ctx, {
          kind: 'bug',
          collection: '/pages',
          title: `性能告警：${item.title}`,
          content: [
            `# 性能告警：${item.title}`,
            '',
            `- 关联水井：\`${targetPath}\``,
            `- 命令：\`${command}\``,
            `- 最新值：\`${run.metricValue}\`（阈值：\`${threshold ?? '无'}\`）`,
            `- 退出码：\`${run.exitCode}\``,
            '',
            '## 输出摘要',
            '```',
            run.stderr || run.stdout || '(无输出)',
            '```',
          ].join('\n'),
          values: {
            状态: state.config.tags.bugStates.todo,
            严重度: 'P1',
            来源: '性能测试',
            重试次数: 0,
            失败摘要: reason,
          },
        })
        spawnedBugPath = planted.path
      }

      this.pushLog(wsId, {
        role: 'verifier',
        action: 'run-perf',
        targetPath,
        targetTitle: item.title,
        tone: passed ? 'good' : 'bad',
        text: passed
          ? `💧 浇水通过「${item.title}」：${item.perf?.metric ?? '耗时'} = ${run.metricValue}`
          : `🐛 浇水告警「${item.title}」：${run.metricValue}（exit=${run.exitCode}）${spawnedBugPath ? '，已自动生虫' : ''}`,
      })
      return { run, passed, spawnedBugPath }
    } finally {
      rt.activeLocks.delete(targetPath)
      setTimeout(() => this.mutatingKeys.delete(targetPath), 300)
    }
  }

  private resolveAgentId(config: FarmConfig, role: FarmerRole, overrideAgentId?: string): string {
    return (overrideAgentId || config.farmers[role]?.agentId || '').trim()
  }

  private buildItemPrompt(config: FarmConfig, role: FarmerRole, target: FarmItem, note?: string): string {
    const nextStatus =
      target.kind === 'bug' ? config.tags.bugStates.verifying : config.tags.issueStates.verifying
    const passStatus =
      target.kind === 'bug' ? config.tags.bugStates.done : config.tags.issueStates.ripe
    const failStatus =
      target.kind === 'bug' ? config.tags.bugStates.todo : config.tags.issueStates.seed
    return renderTemplate(config.farmers[role].prompt, {
      projectName: config.project.name || '当前工作区',
      projectPath: config.project.cwd || '(工作区根目录)',
      defaultCollection: config.project.defaultCollection || '/pages',
      path: target.path,
      title: target.title,
      tagId: target.tagId,
      retry: String(target.retries),
      summary: [target.failureSummary || '', note || ''].filter(Boolean).join('；') || '无',
      nextStatus,
      passStatus,
      failStatus,
      bugTagId: config.tags.bugTagId,
      issueTagId: config.tags.issueTagId,
      perfTagId: config.tags.perfTagId,
    })
  }

  /** 框选并发派单（batch-fix）：遵守 maxConcurrent 上限，按需自动孵化内部乐高小人并并行派发。 */
  private async dispatchBatchFix(
    ctx: FarmHostContext,
    req: FarmDispatchRequest,
    state: FarmStatePayload,
    wsId: string,
  ): Promise<FarmDispatchResponse> {
    const rt = this.runtimeOf(wsId)
    const { config } = state
    const rawPaths = Array.isArray(req.targetPaths) && req.targetPaths.length > 0
      ? req.targetPaths
      : req.targetPath
        ? [req.targetPath]
        : []
    const uniquePaths = [
      ...new Set(
        rawPaths
          .map((p) => String(p ?? '').trim())
          .filter(Boolean)
          .map((p) => (p.startsWith('/') ? p : `/${p}`)),
      ),
    ]
    if (uniquePaths.length === 0) {
      return {
        ok: false,
        message: '缺少目标记录 targetPaths',
        results: [],
        dispatchedCount: 0,
        skippedCount: 0,
      }
    }

    const allItems = new Map<string, FarmItem>()
    for (const item of [...state.bugs, ...state.issues, ...state.perfs]) {
      allItems.set(item.path, item)
    }

    const maxConcurrent = Math.max(1, config.safety.maxConcurrent)
    const localAgents = state.agents.map((a) => ({ ...a }))
    const usedAgentIds = new Set<string>(localAgents.filter((a) => a.busy).map((a) => a.id))
    for (const lock of rt.activeLocks.values()) {
      if (lock.agentId && lock.agentId !== 'perf-runner') usedAgentIds.add(lock.agentId)
    }

    const preset = INTERNAL_FARMER_PRESET.fixer
    const pickAvailableFixer = async (): Promise<{ id: string; title: string } | null> => {
      if (!ctx.database.action) return null
      const preferredIds = [req.agentId, config.farmers.fixer.agentId]
        .map((id) => (id || '').trim())
        .filter(Boolean)
      for (const id of preferredIds) {
        if (usedAgentIds.has(id)) continue
        const found = localAgents.find((a) => a.id === id)
        if (found) return { id: found.id, title: found.title }
        if (id === req.agentId?.trim()) return { id, title: id }
      }
      const reusable = localAgents.find((a) => a.title.startsWith(preset.title) && !usedAgentIds.has(a.id))
      if (reusable) {
        if (!config.farmers.fixer.agentId) {
          config.farmers.fixer.agentId = reusable.id
          await saveFarmConfig(ctx.database, config).catch(() => undefined)
        }
        return { id: reusable.id, title: reusable.title }
      }
      const existingCount = localAgents.filter((a) => a.title.startsWith(preset.title)).length
      const spawned = await this.spawnInternalAgent(ctx, config, 'fixer', wsId, {
        bindToRole: !config.farmers.fixer.agentId,
        suffix: existingCount > 0 ? `#${existingCount + 1}` : undefined,
      })
      if (!spawned) return null
      localAgents.push({ id: spawned.id, title: spawned.title, busy: false })
      return spawned
    }

    type PreparedAssignment = {
      index: number
      target: FarmItem
      agentId: string
      farmerName: string
      startedAt: number
    }

    const results: Array<FarmBatchDispatchItemResult | undefined> = new Array(uniquePaths.length)
    const prepared: PreparedAssignment[] = []

    for (let i = 0; i < uniquePaths.length; i++) {
      const path = uniquePaths[i]!
      const target = allItems.get(path)
      if (!target) {
        results[i] = { path, ok: false, message: `未找到目标记录：${path}` }
        continue
      }
      if (target.kind === 'perf') {
        results[i] = { path, ok: false, message: `「${target.title}」是性能水井，请单独浇水检测` }
        continue
      }
      if (target.stage === 'done') {
        results[i] = { path, ok: false, message: `「${target.title}」已完成，无需重复派单` }
        continue
      }
      if (target.fused) {
        results[i] = {
          path,
          ok: false,
          message: `「${target.title}」已触发熔断（重试 ${target.retries}/${config.safety.maxRetries}）`,
        }
        continue
      }
      if (rt.activeLocks.has(target.path)) {
        results[i] = { path, ok: false, message: `「${target.title}」正在处理中` }
        continue
      }
      if (rt.activeLocks.size >= maxConcurrent) {
        results[i] = { path, ok: false, message: `已达到并发上限（${maxConcurrent}），跳过派发` }
        continue
      }

      const assigned = await pickAvailableFixer()
      if (!assigned) {
        results[i] = {
          path,
          ok: false,
          message: '暂无空闲除虫小人（当前环境不支持继续自动孵化）',
        }
        continue
      }

      const startedAt = Date.now()
      usedAgentIds.add(assigned.id)
      rt.activeLocks.set(target.path, { role: 'fixer', agentId: assigned.id, startedAt, seenBusy: false })
      rt.cooldowns.set(target.path, startedAt)
      prepared.push({
        index: i,
        target,
        agentId: assigned.id,
        farmerName: assigned.title,
        startedAt,
      })
    }

    await Promise.all(
      prepared.map(async ({ index, target, agentId, farmerName }) => {
        const prompt = this.buildItemPrompt(config, 'fixer', target, req.note)
        try {
          const activeStatus =
            target.kind === 'bug' ? config.tags.bugStates.fixing : config.tags.issueStates.growing
          this.mutatingKeys.add(target.path)
          await mergeRecordTag(ctx.database, target.path, target.tagId, {
            状态: activeStatus,
            负责农夫: farmerName,
            关联会话: agentId,
          })
          setTimeout(() => this.mutatingKeys.delete(target.path), 300)

          await this.sendToAgent(ctx, agentId, prompt)

          this.pushLog(wsId, {
            role: 'fixer',
            action: 'batch-fix',
            targetPath: target.path,
            targetTitle: target.title,
            sessionId: agentId,
            tone: 'info',
            text: `⚡ 并发指派「${farmerName}」处理「${target.title}」`,
          })
          results[index] = {
            path: target.path,
            ok: true,
            message: `已指派 ${farmerName} 执行除虫修复`,
            sessionId: agentId,
          }
        } catch (err) {
          const cur = rt.activeLocks.get(target.path)
          if (cur?.agentId === agentId) rt.activeLocks.delete(target.path)
          results[index] = {
            path: target.path,
            ok: false,
            message: err instanceof Error ? err.message : String(err),
            sessionId: agentId,
          }
        }
      }),
    )

    const finalResults = results.filter((r): r is FarmBatchDispatchItemResult => Boolean(r))
    const dispatchedCount = finalResults.filter((r) => r.ok).length
    const skippedCount = finalResults.length - dispatchedCount
    const firstSession = finalResults.find((r) => r.ok && r.sessionId)?.sessionId

    return {
      ok: dispatchedCount > 0,
      message:
        dispatchedCount > 0
          ? `已并发派发 ${dispatchedCount}/${finalResults.length} 项任务${skippedCount > 0 ? `（跳过 ${skippedCount} 项）` : ''}`
          : finalResults[0]?.message || '没有可并发派发的目标',
      sessionId: firstSession,
      results: finalResults,
      dispatchedCount,
      skippedCount,
    }
  }

  async dispatch(
    ctx: FarmHostContext,
    req: FarmDispatchRequest,
    options?: { automatic?: boolean; wsId?: string },
  ): Promise<FarmDispatchResponse> {
    const wsId = this.workspaceIdOf(options?.wsId)
    const rt = this.runtimeOf(wsId)
    const state = await this.readState(ctx, { wsId })
    const { config } = state

    if (req.action === 'batch-fix') {
      return this.dispatchBatchFix(ctx, req, state, wsId)
    }

    if (req.action === 'run-perf') {
      if (!req.targetPath) throw new Error('缺少 targetPath')
      const res = await this.runPerfItem(ctx, req.targetPath, { spawnBugOnFail: req.spawnBugOnFail, wsId })
      return {
        ok: res.passed,
        message: res.passed
          ? `性能测试通过（${res.run.metricValue}）`
          : `性能测试未达标（${res.run.metricValue}）`,
        spawnedBugPath: res.spawnedBugPath,
        detail: res.run,
      }
    }

    if (req.action === 'reset-fuse') {
      if (!req.targetPath) throw new Error('缺少 targetPath')
      const target = state.bugs.find((b) => b.path === req.targetPath)
      if (!target) throw new Error(`未找到 Bug 记录：${req.targetPath}`)
      await this.updateItem(
        ctx,
        {
          path: target.path,
          tagId: target.tagId,
          values: { 状态: config.tags.bugStates.todo, 重试次数: 0 },
        },
        wsId,
      )
      rt.cooldowns.delete(target.path)
      rt.activeLocks.delete(target.path)
      this.pushLog(wsId, {
        action: 'reset-fuse',
        targetPath: target.path,
        targetTitle: target.title,
        tone: 'good',
        text: `已解除「${target.title}」熔断，重试次数归零`,
      })
      return { ok: true, message: '已解除熔断' }
    }

    if (req.action === 'spawn-agent') {
      const role: FarmerRole = req.role ?? 'fixer'
      const forceFresh = req.note === 'new'
      if (!forceFresh) {
        const ensured = await this.ensureRoleAgent(ctx, config, role, state.agents, wsId)
        if (ensured) {
          return {
            ok: true,
            message: `乐高小人「${ensured.title}」已就位`,
            sessionId: ensured.id,
          }
        }
      }
      const count = state.agents.filter((a) => a.title.startsWith(INTERNAL_FARMER_PRESET[role].title)).length
      const spawned = await this.spawnInternalAgent(ctx, config, role, wsId, {
        bindToRole: true,
        suffix: count > 0 ? `#${count + 1}` : undefined,
      })
      if (!spawned) {
        return { ok: false, message: '当前环境不支持自动创建代理，请在工作区先创建或绑定已有 Agent' }
      }
      return {
        ok: true,
        message: `已孵化新乐高小人「${spawned.title}」`,
        sessionId: spawned.id,
      }
    }

    if (req.action === 'scout') {
      const ensured = ctx.database.action
        ? await this.ensureRoleAgent(ctx, config, 'scout', state.agents, wsId, req.agentId)
        : null
      const agentId = ensured?.id ?? this.resolveAgentId(config, 'scout', req.agentId)
      const agentRow = ensured ?? state.agents.find((a) => a.id === agentId)
      // 若已有或已自动孵化巡检 Agent 则通过原生 db.action('/agents/<id>', 'send') 拉起真实 Agent Loop
      if (agentId && ctx.database.action) {
        if (agentRow?.busy) {
          return { ok: false, message: '巡检农夫正忙，请稍后再试', sessionId: agentId }
        }
        const summary = [
          `当前已有 #${config.tags.bugTagId} ${state.bugs.length} 条，#${config.tags.issueTagId} ${state.issues.length} 条，#${config.tags.perfTagId} ${state.perfs.length} 条。`,
          req.note ? `农场主补充指令：${req.note}` : '',
        ]
          .filter(Boolean)
          .join('\n')
        const prompt =
          renderTemplate(config.farmers.scout.prompt, {
            projectName: config.project.name || '当前工作区',
            projectPath: config.project.cwd || '(工作区根目录)',
            defaultCollection: config.project.defaultCollection || '/pages',
            bugTagId: config.tags.bugTagId,
            issueTagId: config.tags.issueTagId,
            perfTagId: config.tags.perfTagId,
            bugTodo: config.tags.bugStates.todo,
            issueSeed: config.tags.issueStates.seed,
            summary,
          }) + `\n\n${summary}`
        await this.sendToAgent(ctx, agentId, prompt)
        rt.nextScoutAt = Date.now() + config.safety.scoutIntervalMin * 60_000
        this.pushLog(wsId, {
          role: 'scout',
          action: 'scout',
          sessionId: agentId,
          tone: 'info',
          text: options?.automatic ? '🔭 定时自动巡检：已唤醒巡检农夫开始巡田' : '🔭 已唤醒巡检农夫开始巡田',
        })
        return { ok: true, message: '已唤醒巡检农夫', sessionId: agentId }
      }
      if (state.perfs.length > 0) {
        let passed = 0
        let failed = 0
        for (const perf of state.perfs) {
          if (!perf.perf?.command) continue
          const res = await this.runPerfItem(ctx, perf.path, { spawnBugOnFail: true, wsId })
          if (res.passed) passed += 1
          else failed += 1
        }
        rt.nextScoutAt = Date.now() + config.safety.scoutIntervalMin * 60_000
        return {
          ok: failed === 0,
          message: `未绑定巡检 Agent，已代跑水井巡检：通过 ${passed} 项，告警 ${failed} 项`,
        }
      }
      return { ok: false, message: '请先在配置中为「巡检造虫」绑定一个 Agent，或新建一条 #性能测试 水井' }
    }

    // 针对具体记录的 fix / verify / harvest
    if (!req.targetPath) throw new Error('缺少目标记录 path')
    const allItems = [...state.bugs, ...state.issues, ...state.perfs]
    const target = allItems.find((item) => item.path === req.targetPath)
    if (!target) throw new Error(`未找到目标记录：${req.targetPath}`)

    const role: FarmerRole = req.action === 'fix' ? 'fixer' : req.action === 'verify' ? 'verifier' : 'harvester'
    if (role === 'fixer' && target.fused) {
      return { ok: false, message: `「${target.title}」已触发熔断（重试 ${target.retries}/${config.safety.maxRetries}），请人工检查后解除熔断` }
    }

    if (rt.activeLocks.has(target.path)) {
      return { ok: false, message: `「${target.title}」正在处理中` }
    }
    if (options?.automatic && rt.activeLocks.size >= config.safety.maxConcurrent) {
      return { ok: false, message: '达到自动并发上限，等待空闲槽位' }
    }

    const lastAt = rt.cooldowns.get(target.path) ?? 0
    if (options?.automatic && Date.now() - lastAt < config.safety.recordCooldownSec * 1000) {
      return { ok: false, message: '记录处于冷却期内，跳过自动触发' }
    }

    const ensuredAgent = ctx.database.action
      ? await this.ensureRoleAgent(ctx, config, role, state.agents, wsId, req.agentId)
      : null
    let agentId = ensuredAgent?.id ?? this.resolveAgentId(config, role, req.agentId)
    let agentRow: { id: string; title: string; busy: boolean } | undefined =
      ensuredAgent ?? state.agents.find((a) => a.id === agentId)

    // 若默认绑定的小人正忙且非自动模式，尝试动态孵化一位新小人并行干活
    if (agentRow?.busy && !options?.automatic && !req.agentId && ctx.database.action) {
      const extraCount = state.agents.filter((a) => a.title.startsWith(INTERNAL_FARMER_PRESET[role].title)).length
      const spawned = await this.spawnInternalAgent(ctx, config, role, wsId, {
        bindToRole: false,
        suffix: `#${extraCount + 1}`,
      })
      if (spawned) {
        agentId = spawned.id
        agentRow = { id: spawned.id, title: spawned.title, busy: false }
      }
    }

    if (!agentId || !ctx.database.action) {
      // 收获动作若未配收获 Agent，支持直接写入一份简洁的收获摘要页
      if (role === 'harvester') {
        const report = await ctx.database.create('/pages', [
          { title: `农场收获复盘：${target.title}` },
        ])
        const entry = report.items?.[0] ?? report.created?.[0]
        const reportId = String(entry?.value?.id ?? entry?.id ?? '')
        if (reportId && ctx.database.writeContent) {
          await ctx.database.writeContent(
            `/pages/${reportId}`,
            [
              `# 农场收获复盘：${target.title}`,
              '',
              `- 源记录：\`${target.path}\``,
              `- 标签：\`#${target.tagId}\``,
              `- 终态：\`${target.status}\``,
              `- 收获时间：${new Date().toLocaleString('zh-CN')}`,
            ].join('\n'),
          )
        }
        rt.harvested.add(target.path)
        this.pushLog(wsId, {
          role: 'harvester',
          action: 'harvest',
          targetPath: reportId ? `/pages/${reportId}` : target.path,
          targetTitle: target.title,
          tone: 'good',
          text: `🌾 已收获「${target.title}」并生成复盘页面`,
        })
        return { ok: true, message: '已生成收获复盘页面' }
      }
      return { ok: false, message: `当前环境无法自动孵化「${FARMER_ROLE_META[role].label}」小人，请在配置中手动绑定 Agent` }
    }

    if (agentRow?.busy) {
      return { ok: false, message: `${FARMER_ROLE_META[role].label}小人正忙`, sessionId: agentId }
    }

    const farmerName = agentRow?.title || agentId
    const prompt = this.buildItemPrompt(config, role, target, req.note)

    const startedAt = Date.now()
    rt.activeLocks.set(target.path, { role, agentId, startedAt, seenBusy: false })
    rt.cooldowns.set(target.path, startedAt)
    try {
      if (role === 'fixer') {
        const activeStatus =
          target.kind === 'bug' ? config.tags.bugStates.fixing : config.tags.issueStates.growing
        this.mutatingKeys.add(target.path)
        await mergeRecordTag(ctx.database, target.path, target.tagId, {
          状态: activeStatus,
          负责农夫: farmerName,
          关联会话: agentId,
        })
        setTimeout(() => this.mutatingKeys.delete(target.path), 300)
      } else if (role === 'verifier') {
        this.mutatingKeys.add(target.path)
        await mergeRecordTag(ctx.database, target.path, target.tagId, {
          关联会话: agentId,
        })
        setTimeout(() => this.mutatingKeys.delete(target.path), 300)
      } else if (role === 'harvester') {
        rt.harvested.add(target.path)
      }

      await this.sendToAgent(ctx, agentId, prompt)

      this.pushLog(wsId, {
        role,
        action: req.action,
        targetPath: target.path,
        targetTitle: target.title,
        sessionId: agentId,
        tone: 'info',
        text: `${FARMER_ROLE_META[role].emoji} 已指派「${farmerName}」处理「${target.title}」`,
      })
      return { ok: true, message: `已指派 ${farmerName} 执行${FARMER_ROLE_META[role].label}`, sessionId: agentId }
    } catch (error) {
      const cur = rt.activeLocks.get(target.path)
      if (cur?.agentId === agentId) rt.activeLocks.delete(target.path)
      throw error
    }
  }

  /** 一键导入「研发质检」体验预设：在 /pages 创建 1 条可立即执行的 #性能测试 水井与 1 条 #Issue 种子。 */
  async applyStarterPreset(ctx: FarmHostContext, wsIdArg?: string): Promise<{ created: string[] }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const state = await this.readState(ctx, { wsId })
    const created: string[] = []
    const perfTitle = '脚本耗时探针（性能水井示例）'
    if (!state.perfs.some((p) => p.title === perfTitle)) {
      const planted = await this.plant(
        ctx,
        {
          kind: 'perf',
          collection: '/pages',
          title: perfTitle,
          content: [
            `# ${perfTitle}`,
            '',
            '这是乐高研发星球内置的性能水井示例。点击星球里的「💧 浇水」即可真实运行下方命令，并将采集到的 `FARM_METRIC` 数值写回 `#性能测试` 标签属性。',
            '',
            '你可以把命令替换成任意项目压测脚本、单测命令（如 `npx vitest run ...`）或构建命令（如 `npm run build`），一旦超阈值或退出码非 0，农场会自动生成一条真实的 `#BUG` 虫子等待农夫修复。',
          ].join('\n'),
          values: {
            指标名: '计算耗时(ms)',
            命令或目标: `node -e "const t=Date.now();let s=0;for(let i=0;i<2e6;i++)s+=i;console.log('FARM_METRIC='+(Date.now()-t))"`,
            基线值: 30,
            阈值: 500,
            是否达标: true,
          },
        },
        wsId,
      )
      created.push(planted.path)
    }

    const issueTitle = '体验乐高研发星球 Agent Loop 自循环'
    if (!state.issues.some((i) => i.title === issueTitle)) {
      const planted = await this.plant(
        ctx,
        {
          kind: 'issue',
          collection: '/pages',
          title: issueTitle,
          content: [
            `# ${issueTitle}`,
            '',
            '- [ ] 在农场配置抽屉里为「巡检造虫 / 除虫修复 / 浇水验收」绑定工作区 Agent',
            '- [ ] 点击水井的「💧 浇水」执行一次真实性能检查',
            '- [ ] 给任意页面贴上 `#BUG` 或 `#Issue` 标签，观察农场自动收集并支持分屏直达',
          ].join('\n'),
          values: {
            状态: state.config.tags.issueStates.seed,
            优先级: '高',
            进度: 20,
          },
        },
        wsId,
      )
      created.push(planted.path)
    }

    return { created }
  }

  /** 响应 database/change 事件：在 auto 模式下自动驱动「待排查→除虫」「待验收→验收」「成熟→收获」。 */
  async onDatabaseChange(ctx: FarmHostContext, changedPath?: string, wsIdArg?: string): Promise<void> {
    if (changedPath && this.mutatingKeys.has(changedPath)) return
    const wsId = this.workspaceIdOf(wsIdArg)
    const rt = this.runtimeOf(wsId)
    const now = Date.now()
    if (now - rt.lastAutoScanAt < 800) return
    rt.lastAutoScanAt = now

    let state: FarmStatePayload
    try {
      state = await this.readState(ctx, { autoBootstrap: false, wsId })
    } catch {
      return
    }
    const { config } = state
    if (config.mode !== 'auto') return

    // 1. 待排查的未熔断 Bug -> 除虫修复（自动复用或孵化内部小人）
    if (config.farmers.fixer.enabled) {
      for (const bug of state.bugs) {
        if (bug.stage === 'todo' && !bug.fused && !bug.busy) {
          await this.dispatch(ctx, { action: 'fix', targetPath: bug.path }, { automatic: true, wsId }).catch(() => undefined)
        }
      }
    }

    // 2. 待验收的 Bug / Issue -> 浇水验收
    if (config.farmers.verifier.enabled) {
      for (const item of [...state.bugs, ...state.issues]) {
        if (item.stage === 'verifying' && !item.busy) {
          await this.dispatch(ctx, { action: 'verify', targetPath: item.path }, { automatic: true, wsId }).catch(() => undefined)
        }
      }
    }

    // 3. 已消灭 / 已成熟 -> 收获整理（每条记录仅自动收获一次）
    if (config.farmers.harvester.enabled) {
      for (const item of [...state.bugs, ...state.issues]) {
        if (item.stage === 'done' && !item.busy && !rt.harvested.has(item.path)) {
          await this.dispatch(ctx, { action: 'harvest', targetPath: item.path }, { automatic: true, wsId }).catch(() => undefined)
        }
      }
    }
  }

  /** 定时自动巡检心跳：检查 auto 模式且启用了巡检的工作区，到达 nextScoutAt 时自动拉起巡检。 */
  async tickAutoScout(ctx: FarmHostContext, now = Date.now()): Promise<{ triggered: string[] }> {
    if (this.autoScoutTickRunning) return { triggered: [] }
    this.autoScoutTickRunning = true
    const triggered: string[] = []
    try {
      const wsIds = this.workspaces.size > 0 ? [...this.workspaces.keys()] : ['local']
      for (const wsId of wsIds) {
        let config: FarmConfig
        try {
          const loaded = await loadFarmConfig(ctx.database)
          config = loaded.config
        } catch {
          continue
        }
        const enabled =
          config.mode === 'auto' && config.farmers.scout.enabled && config.safety.scoutIntervalMin > 0
        if (!enabled) {
          const existingRt = this.workspaces.get(wsId)
          if (existingRt) existingRt.nextScoutAt = null
          continue
        }
        const rt = this.runtimeOf(wsId)
        const intervalMs = config.safety.scoutIntervalMin * 60_000
        if (rt.nextScoutAt === null) {
          rt.nextScoutAt = now + intervalMs
          continue
        }
        if (now < rt.nextScoutAt) continue

        rt.nextScoutAt = now + intervalMs
        try {
          const res = await this.dispatch(ctx, { action: 'scout' }, { automatic: true, wsId })
          if (res.ok) triggered.push(wsId)
        } catch {
          /* 定时巡检异常隔离，等待下一个周期重试 */
        }
      }
      return { triggered }
    } finally {
      this.autoScoutTickRunning = false
    }
  }
}
