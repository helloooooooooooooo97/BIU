/** 灵池垂钓（agent-pond）核心编排引擎：浮标背压、挂机抛竿、四键收菜、判重合体增重与水质进化。 */
import {
  ANGLER_ROLE_PRESETS,
  createDefaultPondPluginConfig,
  createPondFromTemplate,
  deriveAgentMascot,
  FISH_STATE_FROM_LABEL,
  FISH_STATE_LABEL,
  formatDecorUnlockHint,
  getMaxAnglersForPond,
  getPondAnglers,
  ISLAND_DECOR_CATALOG,
  ISLAND_DECOR_SLOT_IDS,
  isDecorItemUnlocked,
  isPondSubjectConfigured,
  mascotColorHex,
  normalizeAgentMascot,
  POND_TEMPLATES,
  type AgentMascot,
  type AgentOption,
  type AnglerHatStyle,
  type AnglerLivePhase,
  type AnglerRuntimeView,
  type BaitRecord,
  type ClonePondPayload,
  type FeedbackAction,
  type FishEvidenceItem,
  type FishRarity,
  type FishRecordView,
  type FishState,
  type PondAnglerConfig,
  type PondConfig,
  type PondFeedbackRecord,
  type PondLogEntry,
  type PondPluginConfig,
  type PondProgression,
  type PondRuntimeStats,
  type PondStatePayload,
  type UpsertPondPayload,
} from '../shared/types.ts'
import {
  buildIslandInitialMarkdown,
  deletePondPage,
  invalidatePondConfigCache,
  loadPondConfig,
  normalizePond,
  normalizePondPluginConfig,
  parseFisheryKey,
  savePondConfig,
  savePondPage,
} from './config.ts'
import type { DatabaseLike, DbRecordLike, PondHostContext } from './db-types.ts'
import {
  buildFishMarkdown,
  computeMergeWeightDelta,
  computeUpgradedRarity,
  evaluateFishDedup,
  hashEvidence,
} from './dedup.ts'
import { ensureFishTag, ensureIslandTag, mergeRecordTag, normalizeRecordTag } from './tags-bootstrap.ts'

export const AUTO_CAST_TICK_MS = 15_000
const MAX_LOGS = 60
const AUTO_RECAST_COOLDOWN_MS = 10_000
const WHOLE_POND_CAST_DEDUP_MS = 2_000
const DEFERRED_SELF_CANCEL_MS = 80
const MAX_CONSECUTIVE_EMPTY_ROUNDS = 2
const MAX_ISLAND_BRIEFING_CHARS = 1_200
const MAX_PAGE_CONTENT_CACHE = 2_048
const FISH_CONTENT_CONCURRENCY = 8

type CachedPageContentEntry = {
  updatedAt: number
  inlineBody: string | undefined
  content: string
  parsedFish?: {
    sourceLabel: string
    sourceUrl: string | undefined
    evidences: FishEvidenceItem[]
    payload: Record<string, string>
  }
}

function inlineBodyOf(record?: DbRecordLike): string | undefined {
  if (!record) return undefined
  if (typeof record.body === 'string') return record.body
  if (typeof record.content === 'string') return record.content
  return undefined
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= items.length) break
      results[idx] = await worker(items[idx]!, idx)
    }
  })
  await Promise.all(runners)
  return results
}

type AgentLiveProgress = {
  running: boolean
  inboxPending: number
  lastToolName?: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

function formatToolActionLabel(toolName?: string): string {
  const name = (toolName ?? '').trim().toLowerCase()
  if (!name) return '垂钓探索中'
  if (name.includes('pond_catch_fish')) return '提竿落鱼'
  if (name.includes('search') || name.includes('web') || name.includes('fetch') || name.includes('http')) return '检索网页'
  if (name.includes('read') || name.includes('grep') || name.includes('glob') || name.includes('fs_')) return '查阅代码'
  if (name.includes('db_')) return '查阅文档'
  if (name.includes('bash') || name.includes('exec')) return '验证排查'
  return '检索思考中'
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim()
}

function asNumber(v: unknown, fallback = 0): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function asRarity(v: unknown): FishRarity {
  const s = asString(v).toLowerCase()
  if (s === 'rare' || s === 'epic' || s === 'legendary') return s
  return 'common'
}

function parseFishState(v: unknown): FishState {
  const raw = asString(v)
  return FISH_STATE_FROM_LABEL[raw] ?? 'hooked'
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

type ActiveCastLock = {
  pondId: string
  anglerId: string
  agentId: string
  mode: 'cast' | 'deep_dive'
  targetFishPath?: string
  note: string
  startedAt: number
  fishCountAtStart: number
}

type AutoCastSummary = {
  /** 是否有活跃池塘开启了 autoContinue 持续续钓 */
  hasAutoContinue: boolean
  /** 是否有活跃池塘启用了 interval 定时巡钓 */
  hasIntervalMode: boolean
  /** 最近一次观测是否有活跃池塘存在运行中/深潜中的忙碌钓手 */
  hasBusyAnglers: boolean
}

type WorkspaceRuntime = {
  logs: PondLogEntry[]
  recentFeedback: PondFeedbackRecord[]
  nextCastAt: Map<string, number>
  activeCasts: Map<string, ActiveCastLock>
  prevStateBeforeDive: Map<string, FishState>
  lastCastFinishedAt: Map<string, number>
  emptyRounds: Map<string, number>
  /** 每个钓手最近一次停竿原因（满标停竿 / 手动暂停 / 连续未发现新鱼） */
  stopReasons: Map<string, string>
  /** 被用户单独手动暂停的钓手（key = `${pondId}:${anglerId}`），自动续钓跳过直到用户重新开竿 */
  manuallyPausedAnglers: Set<string>
  /** 正在派发抛竿请求的并发锁（key = pondId 或 `${pondId}:${anglerId}`） */
  castDispatchInFlight: Set<string>
  /** 整岛抛竿短窗口去重时间戳（key = pondId），防止连点/重复请求在 2s 内重复派单 */
  lastWholePondCastAt: Map<string, number>
  /** 自动巡钓缓存版本号：任何相关 DB 变更或配置/池塘/抛竿变更均递增 */
  autoCastVersion: number
  /** 最近一次写入 autoCastSummary 时的版本号（与 autoCastVersion 一致则缓存有效） */
  autoCastCachedVersion: number
  /** 最近一次观测到的轻量自动巡钓摘要，用于空转 tick 零 SQL 短路 */
  autoCastSummary: AutoCastSummary | null
}

export type CatchFishInput = {
  pondId?: string
  title: string
  summary: string
  species?: string
  rarity?: FishRarity
  sourceTitle?: string
  sourceUrl?: string
  excerpt?: string
  payload?: Record<string, string>
  anglerId?: string
  anglerName?: string
  agentId?: string
  parentFishPath?: string
  targetFishPath?: string
  userHint?: string
  bypassCap?: boolean
}

export type CatchFishResult = {
  ok: boolean
  outcome: 'spawned' | 'merged' | 'evolved' | 'blocked_released' | 'blocked_cap' | 'error'
  path?: string
  message: string
  weight?: number
  rarity?: FishRarity
  version?: number
}

export type FishActionInput = {
  fishPath: string
  action: FeedbackAction
  reasonTag?: string
  note?: string
  targetPondId?: string
  autoCastDownstream?: boolean
}

export type CastLineInput = {
  pondId: string
  anglerId?: string
  baitId?: string | null
  customPrompt?: string
  manual?: boolean
}

export type ManageAnglerInput = {
  action: 'add' | 'remove' | 'update'
  anglerId?: string
  name?: string
  persona?: string
  agentId?: string
  hatStyle?: AnglerHatStyle
  outfitColor?: string
  rodDepth?: 'shallow' | 'standard' | 'deep'
}

export type UpdateDecorationInput = {
  action: 'place' | 'rotate' | 'remove' | 'clear_all'
  slotId?: string
  itemId?: string
  rotation?: number
}

export class AgentPondOrchestrator {
  private readonly workspaces = new Map<string, WorkspaceRuntime>()
  private readonly deferredCancelTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly pageContentCaches = new WeakMap<DatabaseLike, Map<string, CachedPageContentEntry>>()
  private readonly knownPageContentCaches = new Set<Map<string, CachedPageContentEntry>>()
  private autoTickRunning = false
  private logSeq = 0
  private lastDbBroadcastAt = 0

  private getPageContentCache(db: DatabaseLike): Map<string, CachedPageContentEntry> {
    let cache = this.pageContentCaches.get(db)
    if (!cache) {
      cache = new Map()
      this.pageContentCaches.set(db, cache)
      this.knownPageContentCaches.add(cache)
    }
    return cache
  }

  private invalidatePageContentCache(db?: DatabaseLike, targetPath?: string) {
    const targets = db
      ? this.pageContentCaches.has(db)
        ? [this.pageContentCaches.get(db)!]
        : []
      : [...this.knownPageContentCaches]
    if (!targetPath || targetPath === '/pages') {
      for (const cache of targets) cache.clear()
      return
    }
    const suffix = `\0${targetPath}`
    for (const cache of targets) {
      for (const key of cache.keys()) {
        if (key.endsWith(suffix)) cache.delete(key)
      }
    }
  }

  private safeBroadcast(ctx: PondHostContext, payload: unknown) {
    try {
      ctx.http.broadcast?.('agent-pond:update', payload)
    } catch {
      /* 商店插件沙箱存在 http.broadcast 速率限制（60/10s），超限时静默跳过避免中断主业务流程 */
    }
  }

  private wsKey(wsId?: string): string {
    const clean = typeof wsId === 'string' ? wsId.trim() : ''
    return clean || 'local'
  }

  private runtimeOf(wsId: string): WorkspaceRuntime {
    let rt = this.workspaces.get(wsId)
    if (!rt) {
      rt = {
        logs: [],
        recentFeedback: [],
        nextCastAt: new Map(),
        activeCasts: new Map(),
        prevStateBeforeDive: new Map(),
        lastCastFinishedAt: new Map(),
        emptyRounds: new Map(),
        stopReasons: new Map(),
        manuallyPausedAnglers: new Set(),
        castDispatchInFlight: new Set(),
        lastWholePondCastAt: new Map(),
        autoCastVersion: 1,
        autoCastCachedVersion: 0,
        autoCastSummary: null,
      }
      this.workspaces.set(wsId, rt)
    }
    return rt
  }

  private invalidateAutoCastCache() {
    for (const rt of this.workspaces.values()) {
      rt.autoCastVersion += 1
    }
  }

  private buildAutoCastSummary(
    config: PondPluginConfig,
    pondStats: Record<string, PondRuntimeStats>,
  ): AutoCastSummary {
    let hasAutoContinue = false
    let hasIntervalMode = false
    let hasBusyAnglers = false
    for (const pond of config.ponds) {
      if (pond.status !== 'active') continue
      if (pond.autoContinue === true) {
        hasAutoContinue = true
      }
      if (
        (pond.angler.enabled && pond.angler.autoMode === 'interval') ||
        getPondAnglers(pond).some((a) => a.enabled && a.autoMode === 'interval')
      ) {
        hasIntervalMode = true
      }
      const stats = pondStats[pond.id]
      if (stats && (stats.anglerBusy || stats.anglers.some((a) => a.busy))) {
        hasBusyAnglers = true
      }
    }
    return { hasAutoContinue, hasIntervalMode, hasBusyAnglers }
  }

  private canSkipAutoCastTick(rt: WorkspaceRuntime): boolean {
    if (rt.activeCasts.size > 0) return false
    if (!rt.autoCastSummary) return false
    if (rt.autoCastCachedVersion !== rt.autoCastVersion) return false
    return (
      !rt.autoCastSummary.hasAutoContinue &&
      !rt.autoCastSummary.hasIntervalMode &&
      !rt.autoCastSummary.hasBusyAnglers
    )
  }

  private pushLog(wsId: string, entry: Omit<PondLogEntry, 'id' | 'at'>) {
    const rt = this.runtimeOf(wsId)
    rt.logs.unshift({
      ...entry,
      id: `log-${++this.logSeq}`,
      at: Date.now(),
    })
    if (rt.logs.length > MAX_LOGS) rt.logs.length = MAX_LOGS
  }

  private pruneExpiredCasts(
    rt: WorkspaceRuntime,
    busyAgents: Set<string>,
    hookedCountByPond: Map<string, number>,
    now = Date.now(),
  ) {
    for (const [key, lock] of rt.activeCasts.entries()) {
      const elapsed = now - lock.startedAt
      const timedOut = elapsed > 10 * 60_000
      const finished = !busyAgents.has(lock.agentId) && elapsed > 12_000
      if (timedOut || finished) {
        rt.activeCasts.delete(key)
        rt.lastCastFinishedAt.set(key, now)
        if (lock.mode === 'cast') {
          const curCount = hookedCountByPond.get(lock.pondId) ?? 0
          if (curCount > lock.fishCountAtStart) {
            rt.emptyRounds.set(key, 0)
          } else {
            rt.emptyRounds.set(key, (rt.emptyRounds.get(key) ?? 0) + 1)
          }
        }
      }
    }
  }

  private async persistSinglePond(
    db: DatabaseLike,
    config: PondPluginConfig,
    pond: PondConfig,
  ): Promise<PondConfig> {
    const collection = config.defaultCollection || '/pages'
    const originalId = pond.id
    const pondBaits = config.baits.filter((b) => b.pondId === originalId)
    const saved = await savePondPage(db, config.islandTagId, pond, pondBaits, collection)
    if (saved.id !== originalId) {
      for (const b of config.baits) {
        if (b.pondId === originalId) b.pondId = saved.id
      }
      this.invalidatePageContentCache(db, `${collection}/${originalId}`)
    }
    this.invalidatePageContentCache(db, saved.pagePath || `${collection}/${saved.id}`)
    const idx = config.ponds.findIndex((p) => p.id === originalId || p.id === saved.id)
    if (idx >= 0) config.ponds[idx] = saved
    this.invalidateAutoCastCache()
    return saved
  }

  async bootstrap(
    ctx: PondHostContext,
    wsId = 'local',
  ): Promise<{ islandTagId: string; fishTagId: string; created: boolean; updated: boolean; config: PondPluginConfig }> {
    const ensuredIsland = await ensureIslandTag(ctx.database)
    const ensuredFish = await ensureFishTag(ctx.database)
    const loaded = await loadPondConfig(ctx.database)

    let config: PondPluginConfig = {
      ...loaded.config,
      islandTagId: ensuredIsland.islandTagId,
      fishTagId: ensuredFish.fishTagId,
    }
    let islandsCreated = false
    if (!loaded.hasIslands) {
      const starter = createDefaultPondPluginConfig()
      config = await savePondConfig(ctx.database, {
        ...starter,
        islandTagId: ensuredIsland.islandTagId,
        fishTagId: ensuredFish.fishTagId,
      })
      islandsCreated = true
    }

    const created = ensuredIsland.created || ensuredFish.created || islandsCreated
    const updated = ensuredIsland.updated || ensuredFish.updated
    if (created || updated) {
      this.invalidateAutoCastCache()
    }
    if (created) {
      this.pushLog(this.wsKey(wsId), {
        action: 'bootstrap',
        tone: 'good',
        text: `🏝️ 已自动初始化 #小岛（${ensuredIsland.islandTagId}）、#鱼获（${ensuredFish.fishTagId}）超标签与默认三连小岛页面`,
      })
    }
    return {
      islandTagId: ensuredIsland.islandTagId,
      fishTagId: ensuredFish.fishTagId,
      created,
      updated,
      config,
    }
  }

  private async probeBoundAgentsProgress(
    db: DatabaseLike,
    agentIds: readonly string[],
  ): Promise<Map<string, AgentLiveProgress>> {
    const map = new Map<string, AgentLiveProgress>()
    if (!db.action || agentIds.length === 0) return map
    const uniqueIds = [...new Set(agentIds.filter(Boolean))]
    await Promise.all(
      uniqueIds.map(async (id) => {
        try {
          const raw = (await db.action!(`/agents/${id}`, 'progress', { textLimit: 120 })) as
            | {
                result?: unknown
                status?: unknown
                inboxPending?: unknown
                lastTool?: { name?: unknown } | null
                usage?: { inputTokens?: unknown; outputTokens?: unknown; totalTokens?: unknown } | null
              }
            | undefined
          const res = (
            raw && typeof raw === 'object' && 'result' in raw && raw.result && typeof raw.result === 'object'
              ? raw.result
              : raw
          ) as
            | {
                status?: unknown
                inboxPending?: unknown
                lastTool?: { name?: unknown } | null
                usage?: { inputTokens?: unknown; outputTokens?: unknown; totalTokens?: unknown } | null
              }
            | undefined
          if (!res || typeof res !== 'object') return
          const inboxPending = Number(res.inboxPending) || 0
          const running = res.status === 'running' || inboxPending > 0
          const lastToolName =
            res.lastTool && typeof res.lastTool === 'object' && typeof res.lastTool.name === 'string'
              ? res.lastTool.name
              : undefined
          const inputTokens = Number(res.usage?.inputTokens) || 0
          const outputTokens = Number(res.usage?.outputTokens) || 0
          const totalTokens = Number(res.usage?.totalTokens) || inputTokens + outputTokens
          map.set(id, { running, inboxPending, lastToolName, inputTokens, outputTokens, totalTokens })
        } catch {
          /* 部分测试桩未实现 progress action，静默回退 */
        }
      }),
    )
    return map
  }

  private async listAgents(
    db: DatabaseLike,
    progressMap?: Map<string, AgentLiveProgress>,
  ): Promise<AgentOption[]> {
    try {
      const res = await db.list('/agents', undefined, { limit: 100, offset: 0 })
      const rows = Array.isArray(res.items) ? res.items : []
      return rows
        .map((row): AgentOption | null => {
          const id = asString(row.id)
          if (!id) return null
          const rawMascot =
            row.mascot && typeof row.mascot === 'object'
              ? row.mascot
              : row.mascotShape && row.mascotColor
                ? { shape: row.mascotShape, color: row.mascotColor, eye: row.mascotEye }
                : undefined
          const mascot: AgentMascot = normalizeAgentMascot(rawMascot, id)
          const prog = progressMap?.get(id)
          const busy = Boolean(
            prog?.running || row.busy || row.running || row.status === 'running',
          )
          return {
            id,
            title: asString(row.title) || asString(row.name) || id,
            emoji: typeof row.emoji === 'string' ? row.emoji : undefined,
            mascot,
            busy,
          }
        })
        .filter((a): a is AgentOption => a !== null)
    } catch {
      return []
    }
  }

  private async readPageContent(db: DatabaseLike, path: string, fallbackRecord?: DbRecordLike): Promise<string> {
    if (db.content) {
      try {
        const res = await db.content(path)
        if (typeof res?.value === 'string') return res.value
      } catch {
        /* fallback */
      }
    }
    if (fallbackRecord && typeof fallbackRecord.body === 'string') return fallbackRecord.body
    if (fallbackRecord && typeof fallbackRecord.content === 'string') return fallbackRecord.content
    return ''
  }

  private async readCachedPageContent(
    db: DatabaseLike,
    path: string,
    fallbackRecord: DbRecordLike | undefined,
    wsKey: string,
  ): Promise<{ content: string; entry: CachedPageContentEntry | null; hit: boolean }> {
    const rawUpdatedAt = Number(fallbackRecord?.updatedAt)
    const hasValidUpdatedAt = Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0
    if (!hasValidUpdatedAt) {
      const content = await this.readPageContent(db, path, fallbackRecord)
      return { content, entry: null, hit: false }
    }
    const inlineBody = inlineBodyOf(fallbackRecord)
    const cache = this.getPageContentCache(db)
    const cacheKey = `${wsKey}\0${path}`
    const cached = cache.get(cacheKey)
    if (cached && cached.updatedAt === rawUpdatedAt && cached.inlineBody === inlineBody) {
      cache.delete(cacheKey)
      cache.set(cacheKey, cached)
      return { content: cached.content, entry: cached, hit: true }
    }
    const content = await this.readPageContent(db, path, fallbackRecord)
    const entry: CachedPageContentEntry = {
      updatedAt: rawUpdatedAt,
      inlineBody,
      content,
    }
    cache.delete(cacheKey)
    cache.set(cacheKey, entry)
    if (cache.size > MAX_PAGE_CONTENT_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    return { content, entry, hit: false }
  }

  private async writePageContent(db: DatabaseLike, path: string, content: string): Promise<void> {
    this.invalidatePageContentCache(db, path)
    if (db.writeContent) {
      try {
        await db.writeContent(path, content)
        this.invalidatePageContentCache(db, path)
        return
      } catch {
        /* fallback */
      }
    }
    try {
      await db.update(path, { body: content })
    } catch {
      /* 部分集合仅支持 writeContent 写入正文 */
    }
    this.invalidatePageContentCache(db, path)
  }

  /** 扫描集合中所有贴有 #鱼获 超标签的原生页面记录，实时投影为鱼获视图。 */
  async scanFishRecords(
    db: DatabaseLike,
    config: PondPluginConfig,
    opts?: { rows?: readonly DbRecordLike[]; includeContent?: boolean; wsId?: string },
  ): Promise<FishRecordView[]> {
    const collection = config.defaultCollection || '/pages'
    const tagId = config.fishTagId
    const includeContent = opts?.includeContent !== false
    const wsKey = this.wsKey(opts?.wsId)
    let rows: readonly DbRecordLike[] = []
    if (opts?.rows) {
      rows = opts.rows
    } else {
      try {
        const res = await db.list(collection, undefined, { limit: 300, offset: 0 })
        rows = Array.isArray(res.items) ? res.items : []
      } catch {
        return []
      }
    }

    const defaultPondId = config.ponds[0]?.id ?? 'pond-req'
    const pondIdSet = new Set(config.ponds.map((p) => p.id))
    const pondById = new Map(config.ponds.map((p) => [p.id, p]))
    const candidates: Array<{ row: DbRecordLike; recordId: string; vals: Record<string, unknown> }> = []

    for (const row of rows) {
      const recordId = asString(row.id)
      if (!recordId) continue
      const tagPayload = normalizeRecordTag(row.tag)
      if (!tagPayload.tags.includes(tagId)) continue
      candidates.push({ row, recordId, vals: tagPayload.values[tagId] ?? {} })
    }

    const results = await mapWithConcurrency(
      candidates,
      FISH_CONTENT_CONCURRENCY,
      async ({ row, recordId, vals }): Promise<FishRecordView> => {
        const path = `${collection}/${recordId}`
        let content = ''
        let cachedEntry: CachedPageContentEntry | null = null
        if (includeContent) {
          const read = await this.readCachedPageContent(db, path, row, wsKey)
          content = read.content
          cachedEntry = read.entry
        }

        const parentId = asString(row.parentId)
        const refIslandId = asString(vals['所属小岛'])
        const pondId =
          (parentId && pondIdSet.has(parentId) ? parentId : '') ||
          (refIslandId && pondIdSet.has(refIslandId) ? refIslandId : '') ||
          defaultPondId
        const pond = pondById.get(pondId)
        const pondAnglers = pond ? getPondAnglers(pond) : []
        const title = asString(row.title) || '未命名鱼获'
        const summary =
          asString(vals['摘要']) ||
          (includeContent
            ? content.split('\n').find((l) => l.trim() && !l.startsWith('#') && !l.startsWith('>'))?.trim() || ''
            : '')
        const sourceLabel = asString(vals['来源']) || '手动/代理探索'
        const sourceUrl = asString(vals['来源链接']) || undefined
        const state = parseFishState(vals['状态'])
        const rarity = asRarity(vals['稀有度'])
        const weight = Math.max(0.5, Number(asNumber(vals['斤两'], 1).toFixed(2)))
        const version = Math.max(1, Math.round(asNumber(vals['版本'], 1)))
        const corroborationCount = Math.max(1, Math.round(asNumber(vals['佐证数'], 1)))
        const species = asString(vals['鱼种']) || '痛点鱼'
        const parentFishPath = asString(vals['父鱼']) || undefined
        const releaseReason = asString(vals['放生原因']) || undefined
        const fedDownstreamCount = Math.max(0, Math.round(asNumber(vals['投喂次数'], 0)))
        const exportedCount = Math.max(0, Math.round(asNumber(vals['导出次数'], 0)))
        const hasUnreadUpdate = Boolean(vals['未读更新'])

        // 解析归属钓手：优先读取 #鱼获 标签字段，其次自动回退到 BIU 原生 createdBy.sessionId（兼容已钓上来的历史鱼获！）
        const createdBy =
          row.createdBy && typeof row.createdBy === 'object'
            ? (row.createdBy as { kind?: unknown; sessionId?: unknown; name?: unknown })
            : null
        const creatorSessionId = createdBy?.kind === 'agent' ? asString(createdBy.sessionId) : ''
        const creatorName = createdBy?.kind === 'agent' ? asString(createdBy.name) : ''

        let anglerId = asString(vals['钓手ID']) || undefined
        let agentId = asString(vals['Agent']) || creatorSessionId || undefined
        let anglerName = asString(vals['钓手']) || undefined

        const matchedAngler =
          (anglerId ? pondAnglers.find((a) => a.id === anglerId) : undefined) ??
          (agentId ? pondAnglers.find((a) => a.agentId && a.agentId === agentId) : undefined) ??
          (anglerName ? pondAnglers.find((a) => a.name === anglerName) : undefined)
        if (matchedAngler) {
          anglerId = matchedAngler.id
          anglerName = matchedAngler.name
          if (!agentId && matchedAngler.agentId) agentId = matchedAngler.agentId
        } else if (!anglerName && creatorName) {
          anglerName = creatorName
        }

        let evidences: FishEvidenceItem[] = []
        let payload: Record<string, string> = {}
        if (includeContent) {
          const reusable =
            cachedEntry?.parsedFish &&
            cachedEntry.parsedFish.sourceLabel === sourceLabel &&
            cachedEntry.parsedFish.sourceUrl === sourceUrl
              ? cachedEntry.parsedFish
              : null
          if (reusable) {
            evidences = reusable.evidences.map((ev) => ({ ...ev }))
            payload = { ...reusable.payload }
          } else {
            evidences = this.extractEvidencesFromMarkdown(content, sourceLabel, sourceUrl)
            payload = this.extractPayloadFromMarkdown(content)
            if (cachedEntry) {
              cachedEntry.parsedFish = {
                sourceLabel,
                sourceUrl,
                evidences: evidences.map((ev) => ({ ...ev })),
                payload: { ...payload },
              }
            }
          }
        }

        const caughtAt = asNumber(row.createdAt, Date.now())
        const updatedAt = asNumber(row.updatedAt, caughtAt)

        return {
          id: recordId,
          path,
          collection,
          recordId,
          pondId,
          title,
          summary,
          content,
          species,
          rarity,
          weight,
          state,
          version,
          corroborationCount,
          sourceLabel,
          sourceUrl,
          anglerId,
          anglerName,
          agentId,
          parentFishPath,
          releaseReason,
          hasUnreadUpdate,
          fedDownstreamCount,
          exportedCount,
          evidences,
          payload,
          caughtAt,
          updatedAt,
        }
      },
    )

    results.sort((a, b) => b.updatedAt - a.updatedAt)
    return results
  }

  private extractEvidencesFromMarkdown(content: string, fallbackSource: string, fallbackUrl?: string): FishEvidenceItem[] {
    const out: FishEvidenceItem[] = []
    const sectionIdx = content.indexOf('## 来源证据')
    if (sectionIdx !== -1) {
      const rest = content.slice(sectionIdx)
      const nextHeading = rest.indexOf('\n## ', 4)
      const block = nextHeading === -1 ? rest : rest.slice(0, nextHeading)
      for (const line of block.split('\n')) {
        const m = line.match(/^- \*\*(.+?)\*\*(?:（\[来源\]\((.+?)\)）)?：(.+)$/)
        if (m) {
          const sourceTitle = m[1].trim()
          const sourceUrl = m[2]?.trim()
          const excerpt = m[3].trim()
          out.push({
            sourceTitle,
            sourceUrl,
            excerpt,
            contentHash: hashEvidence(sourceTitle, sourceUrl, excerpt),
            addedAt: Date.now(),
          })
        }
      }
    }
    if (out.length === 0 && fallbackSource) {
      out.push({
        sourceTitle: fallbackSource,
        sourceUrl: fallbackUrl,
        excerpt: content.slice(0, 120).replace(/\s+/g, ' ').trim() || '来源记录',
        contentHash: hashEvidence(fallbackSource, fallbackUrl, content.slice(0, 120)),
        addedAt: Date.now(),
      })
    }
    return out
  }

  private extractPayloadFromMarkdown(content: string): Record<string, string> {
    const payload: Record<string, string> = {}
    const sectionIdx = content.indexOf('## 结构化洞察')
    if (sectionIdx === -1) return payload
    const rest = content.slice(sectionIdx)
    const nextHeading = rest.indexOf('\n## ', 4)
    const block = nextHeading === -1 ? rest : rest.slice(0, nextHeading)
    for (const line of block.split('\n')) {
      const m = line.match(/^- \*\*(.+?)\*\*：(.+)$/)
      if (m) {
        payload[m[1].trim()] = m[2].trim()
      }
    }
    return payload
  }

  private computePondStats(
    pond: PondConfig,
    pondFish: FishRecordView[],
    agents: AgentOption[],
    baits: BaitRecord[],
    rt: WorkspaceRuntime,
    progressMap: Map<string, AgentLiveProgress>,
    now: number,
  ): PondRuntimeStats {
    let hookedCount = 0
    let divingCount = 0
    let keptCount = 0
    let releasedCount = 0
    let archivedCount = 0
    let kingFishPath: string | null = null
    let kingFishWeight = 0

    for (const f of pondFish) {
      if (f.state === 'hooked') hookedCount += 1
      else if (f.state === 'diving') divingCount += 1
      else if (f.state === 'kept') keptCount += 1
      else if (f.state === 'released') releasedCount += 1
      else if (f.state === 'archived') archivedCount += 1

      if (f.state !== 'released' && f.weight > kingFishWeight) {
        kingFishWeight = f.weight
        kingFishPath = f.path
      }
    }

    const judged = keptCount + releasedCount
    const keepRate = judged > 0 ? Number((keptCount / judged).toFixed(2)) : 0
    const highRarityCount = pondFish.filter(
      (f) => f.state !== 'released' && (f.rarity === 'epic' || f.rarity === 'legendary'),
    ).length
    const activeCount = hookedCount + keptCount + divingCount
    const rarityRatio = activeCount > 0 ? highRarityCount / activeCount : 0
    const fertilityScore = judged === 0 && activeCount === 0
      ? 50
      : Math.min(100, Math.round(keepRate * 70 + rarityRatio * 30 + (judged === 0 ? 45 : 0)))

    const isFull = hookedCount >= pond.maxPendingHooks
    const activeBait = pond.angler.activeBaitId ? baits.find((b) => b.id === pond.angler.activeBaitId) ?? null : null
    const needsSetup = !isPondSubjectConfigured(pond, activeBait)
    const roster = getPondAnglers(pond)
    const hookedFishSorted = pondFish
      .filter((f) => f.state === 'hooked' || f.state === 'diving')
      .sort((a, b) => (b.rarity === 'legendary' ? 1 : 0) - (a.rarity === 'legendary' ? 1 : 0) || b.weight - a.weight)

    const anglerViews: AnglerRuntimeView[] = roster.map((entry, idx) => {
      const bound = entry.agentId ? agents.find((a) => a.id === entry.agentId) : undefined
      const liveProg = entry.agentId ? progressMap.get(entry.agentId) : undefined
      const lockKey = `${pond.id}:${entry.id}`
      const castLock = rt.activeCasts.get(lockKey) ?? (idx === 0 ? rt.activeCasts.get(pond.id) : undefined)
      const myHookedFish = hookedFishSorted.filter(
        (f) =>
          f.anglerId === entry.id ||
          (Boolean(entry.agentId) && f.agentId === entry.agentId),
      )
      const myDiving = myHookedFish.some((f) => f.state === 'diving')
      const busy = Boolean(liveProg?.running || bound?.busy || castLock || myDiving || (idx === 0 && divingCount > 0))
      const assignedHook = myHookedFish.find((f) => f.state === 'hooked')

      const preset = ANGLER_ROLE_PRESETS[idx % ANGLER_ROLE_PRESETS.length]
      // 严格同步创建出来的 /agents 真实吉祥物（shape + color + eye），游戏里外完全一致！
      const mascot = bound?.mascot ?? deriveAgentMascot(entry.agentId || entry.id)
      const outfitColor = mascotColorHex(mascot.color, entry.outfitColor ?? preset.outfitColor)

      let phase: AnglerLivePhase = 'idle'
      let actionLabel = '待命中'
      if (needsSetup) {
        phase = 'needs_setup'
        actionLabel = '待立题'
      } else if (castLock && now - castLock.startedAt < 4_500) {
        phase = 'casting'
        actionLabel = '抛竿中'
      } else if (busy) {
        phase = 'searching'
        actionLabel = liveProg?.running
          ? formatToolActionLabel(liveProg.lastToolName)
          : castLock?.mode === 'deep_dive'
            ? '深挖升级'
            : '垂钓探索'
      } else if (isFull) {
        phase = 'resting'
        actionLabel = '满标歇息'
      } else if (!entry.enabled || pond.status === 'paused') {
        phase = 'resting'
        actionLabel = '停竿歇息'
      } else if (assignedHook) {
        phase = 'biting'
        actionLabel = assignedHook.rarity === 'legendary' ? '鱼王咬钩!' : '溜鱼中'
      } else if (pond.autoContinue) {
        phase = 'idle'
        actionLabel = '准备续竿'
      }

      const stopReason = !busy ? rt.stopReasons.get(lockKey) : undefined

      const note =
        castLock?.note ??
        (liveProg?.running
          ? `执行中：${formatToolActionLabel(liveProg.lastToolName)}`
          : stopReason
            ? stopReason
            : assignedHook
              ? myHookedFish.length > 1
                ? `已钓 ${myHookedFish.length} 条 · ${assignedHook.title.slice(0, 14)}`
                : `拉线中：${assignedHook.title.slice(0, 14)}`
              : isFull
                ? '已满标自动停竿，等待处理鱼获'
                : pond.autoContinue
                  ? '未钓满，即将自动续竿'
                  : undefined)

      return {
        id: entry.id,
        name: entry.name,
        persona: entry.persona,
        agentId: entry.agentId,
        hatStyle: entry.hatStyle ?? preset.hatStyle,
        outfitColor,
        mascot,
        phase,
        busy,
        actionLabel,
        note,
        seatIndex: idx,
        startedAt: castLock?.startedAt,
        targetFishRarity: assignedHook?.rarity,
        hookedCount: myHookedFish.filter((f) => f.state === 'hooked').length,
        ...(liveProg && liveProg.totalTokens > 0
          ? {
              tokensUsed: liveProg.totalTokens,
              inputTokens: liveProg.inputTokens,
              outputTokens: liveProg.outputTokens,
            }
          : {}),
        ...(stopReason ? { stopReason } : {}),
      }
    })

    const anyBusy = anglerViews.some((a) => a.busy)
    const firstActiveCast =
      [...rt.activeCasts.values()].find((c) => c.pondId === pond.id) ?? rt.activeCasts.get(pond.id)

    let anglerState: PondRuntimeStats['anglerState'] = 'idle'
    if (!pond.angler.enabled || pond.status === 'paused' || needsSetup) anglerState = 'paused_manual'
    else if (anyBusy) anglerState = 'casting'
    else if (isFull) anglerState = 'paused_full'

    const hasLegendary = pondFish.some((f) => f.state !== 'released' && f.rarity === 'legendary')
    const islandLevel: 1 | 2 | 3 =
      hasLegendary || keptCount >= 5 ? 3 : keptCount >= 2 || (pond.decorations?.length ?? 0) >= 3 ? 2 : 1

    // 同步挂机下一次抛竿计划时间（未立题池塘不自动挂机）
    if (pond.angler.autoMode === 'interval' && pond.angler.enabled && pond.status === 'active' && !isFull && !needsSetup) {
      if (!rt.nextCastAt.has(pond.id)) {
        rt.nextCastAt.set(pond.id, now + pond.angler.intervalMinutes * 60_000)
      }
    } else {
      rt.nextCastAt.delete(pond.id)
    }

    return {
      pondId: pond.id,
      hookedCount,
      divingCount,
      keptCount,
      releasedCount,
      archivedCount,
      maxPendingHooks: pond.maxPendingHooks,
      isFull,
      needsSetup,
      autoFishing: Boolean(pond.autoContinue && !isFull && !needsSetup && pond.status === 'active'),
      fertilityScore,
      keepRate,
      kingFishPath,
      kingFishWeight,
      anglerState,
      anglerBusy: anyBusy,
      nextCastAt: rt.nextCastAt.get(pond.id) ?? null,
      activeCastNote: firstActiveCast?.note,
      anglers: anglerViews,
      islandLevel,
    }
  }

  async readState(
    ctx: PondHostContext,
    opts?: { autoBootstrap?: boolean; wsId?: string; includeFishContent?: boolean },
  ): Promise<PondStatePayload> {
    const wsId = this.wsKey(opts?.wsId)
    const rt = this.runtimeOf(wsId)
    let snapshotVersion = rt.autoCastVersion
    const now = Date.now()

    let loaded = await loadPondConfig(ctx.database, '/pages', { wsId })
    if ((!loaded.islandTagId || !loaded.fishTagId || !loaded.hasIslands) && opts?.autoBootstrap !== false) {
      const booted = await this.bootstrap(ctx, wsId)
      snapshotVersion = rt.autoCastVersion
      loaded = {
        config: booted.config,
        islandTagId: booted.islandTagId,
        fishTagId: booted.fishTagId,
        hasIslands: booted.config.ponds.length > 0,
      }
    }

    const config: PondPluginConfig = {
      ...loaded.config,
      recentFeedback: [...rt.recentFeedback],
    }
    const boundAgentIds: string[] = []
    for (const pond of config.ponds) {
      for (const ag of getPondAnglers(pond)) {
        if (ag.agentId) boundAgentIds.push(ag.agentId)
      }
    }

    const [fish, progressMap] = await Promise.all([
      this.scanFishRecords(ctx.database, config, {
        rows: loaded.pageRows,
        includeContent: opts?.includeFishContent !== false,
        wsId,
      }),
      boundAgentIds.length > 0
        ? this.probeBoundAgentsProgress(ctx.database, boundAgentIds)
        : Promise.resolve(new Map<string, AgentLiveProgress>()),
    ])
    const agents = await this.listAgents(ctx.database, progressMap)

    const hookedCountByPond = new Map<string, number>()
    for (const f of fish) {
      if (f.state === 'hooked') {
        hookedCountByPond.set(f.pondId, (hookedCountByPond.get(f.pondId) ?? 0) + 1)
      }
    }

    const busyAgents = new Set(agents.filter((a) => a.busy).map((a) => a.id))
    this.pruneExpiredCasts(rt, busyAgents, hookedCountByPond, now)

    const pondStats: Record<string, PondRuntimeStats> = {}
    for (const pond of config.ponds) {
      const pondFish = fish.filter((f) => f.pondId === pond.id)
      pondStats[pond.id] = this.computePondStats(pond, pondFish, agents, config.baits, rt, progressMap, now)
    }

    if (rt.autoCastVersion === snapshotVersion) {
      rt.autoCastSummary = this.buildAutoCastSummary(config, pondStats)
      rt.autoCastCachedVersion = snapshotVersion
    }

    const totalKept = fish.filter((f) => f.state === 'kept').length
    const totalLegendary = fish.filter((f) => f.state !== 'released' && f.rarity === 'legendary').length
    const progression: PondProgression = {
      totalKept,
      totalLegendary,
      unlockedItemIds: ISLAND_DECOR_CATALOG.filter((item) =>
        isDecorItemUnlocked(item, { totalKept, totalLegendary }),
      ).map((item) => item.id),
    }

    return {
      config,
      islandTagId: config.islandTagId,
      fishTagId: config.fishTagId,
      fish,
      pondStats,
      agents,
      logs: [...rt.logs],
      progression,
      now,
    }
  }

  async updateConfig(ctx: PondHostContext, patch: Partial<PondPluginConfig>, wsId = 'local'): Promise<PondPluginConfig> {
    let loaded = await loadPondConfig(ctx.database)
    if (!loaded.islandTagId || !loaded.fishTagId) {
      const booted = await this.bootstrap(ctx, wsId)
      loaded = {
        config: booted.config,
        islandTagId: booted.islandTagId,
        fishTagId: booted.fishTagId,
        hasIslands: booted.config.ponds.length > 0,
      }
    }
    const merged = normalizePondPluginConfig({
      ...loaded.config,
      ...patch,
      islandTagId: loaded.config.islandTagId || patch.islandTagId,
      fishTagId: loaded.config.fishTagId || patch.fishTagId,
    })
    const saved = await savePondConfig(ctx.database, merged)
    this.invalidateAutoCastCache()
    this.pushLog(this.wsKey(wsId), {
      action: 'config',
      tone: 'info',
      text: `⚙️ 已更新灵池配置（当前共 ${saved.ponds.length} 个池塘）`,
    })
    this.safeBroadcast(ctx, { reason: 'config' })
    return saved
  }

  async upsertPond(
    ctx: PondHostContext,
    input: UpsertPondPayload,
    wsId = 'local',
  ): Promise<{ pond: PondConfig; config: PondPluginConfig }> {
    let loaded = await loadPondConfig(ctx.database)
    if (!loaded.islandTagId || !loaded.fishTagId) {
      const booted = await this.bootstrap(ctx, wsId)
      loaded = {
        config: booted.config,
        islandTagId: booted.islandTagId,
        fishTagId: booted.fishTagId,
        hasIslands: booted.config.ponds.length > 0,
      }
    }
    const config = loaded.config
    const existingIdx = input.id ? config.ponds.findIndex((p) => p.id === input.id) : -1

    let nextPond: PondConfig
    if (existingIdx >= 0) {
      const existing = config.ponds[existingIdx]
      const nextFisheryKey =
        input.fisheryKey !== undefined
          ? parseFisheryKey(input.fisheryKey)
          : parseFisheryKey(existing.fisheryKey)
      nextPond = normalizePond(
        { ...existing, ...input, fisheryKey: nextFisheryKey },
        existingIdx,
        config.defaultCollection,
      )
      config.ponds[existingIdx] = nextPond
    } else {
      const newId = input.id?.trim() || uid('pond')
      const fisheryKey = parseFisheryKey(input.fisheryKey)
      const base = createPondFromTemplate(
        newId,
        input.name || POND_TEMPLATES[input.templateKey ?? 'requirement'].label,
        input.templateKey ?? 'requirement',
        { fisheryKey },
      )
      nextPond = normalizePond(
        { ...base, ...input, id: newId, fisheryKey },
        config.ponds.length,
        config.defaultCollection,
      )
      config.ponds.push(nextPond)
    }

    nextPond = await this.persistSinglePond(ctx.database, config, nextPond)
    // 新建池塘时同步为所有未绑定 Agent 的驻岛钓手创建专属 /agents 代理（绝不误绑已有闲聊会话）；
    // 更新已有池塘时同步将最新的主题/名称/水质记忆与 projectPath 刷新到所有已绑定钓手 Agent。
    if (existingIdx < 0) {
      let boundAny = false
      for (const slot of getPondAnglers(nextPond)) {
        if (!slot.agentId) {
          await this.ensurePondAnglerAgent(ctx, config, nextPond, this.wsKey(wsId), slot, { allowFallback: false })
          boundAny = true
        }
      }
      if (boundAny) {
        nextPond = await this.persistSinglePond(ctx.database, config, nextPond)
      }
    } else {
      await Promise.all(
        getPondAnglers(nextPond).map((slot) => this.syncAnglerAgentProfile(ctx, nextPond, slot)),
      )
    }
    this.pushLog(this.wsKey(wsId), {
      pondId: nextPond.id,
      action: existingIdx >= 0 ? 'update-pond' : 'create-pond',
      tone: 'good',
      text: `${existingIdx >= 0 ? '🛠️ 更新' : '🏞️ 新建'}池塘「${nextPond.name}」（浮标上限 ${nextPond.maxPendingHooks} 条）`,
    })
    this.safeBroadcast(ctx, { reason: 'pond', pondId: nextPond.id })
    return { pond: nextPond, config }
  }

  async deletePond(ctx: PondHostContext, pondId: string, wsId = 'local'): Promise<PondPluginConfig> {
    const loaded = await loadPondConfig(ctx.database)
    const config = loaded.config
    if (config.ponds.length <= 1) {
      throw new Error('至少保留一个池塘，不能全部删除')
    }
    const target = config.ponds.find((p) => p.id === pondId)
    await deletePondPage(ctx.database, config.islandTagId, pondId, config.defaultCollection || '/pages')
    this.invalidateAutoCastCache()
    const nextPonds = config.ponds.filter((p) => p.id !== pondId)
    config.ponds = nextPonds
    config.baits = config.baits.filter((b) => b.pondId !== pondId)
    for (const p of nextPonds) {
      if (p.downstreamPondId === pondId) {
        p.downstreamPondId = null
        await this.persistSinglePond(ctx.database, config, p)
      }
    }
    if (target) {
      this.pushLog(this.wsKey(wsId), {
        action: 'delete-pond',
        tone: 'warn',
        text: `🗑️ 已移除池塘「${target.name}」`,
      })
    }
    this.safeBroadcast(ctx, { reason: 'delete-pond', pondId })
    return config
  }

  /** 按已有池塘一键拷贝新池塘（完整复用项目锚点、数据源、水质记忆、浮标上限与钓手编队设定，并为新岛独立创建专属 /agents）。 */
  async clonePond(
    ctx: PondHostContext,
    sourcePondId: string,
    opts?: ClonePondPayload,
    wsId = 'local',
  ): Promise<{ pond: PondConfig; config: PondPluginConfig }> {
    const key = this.wsKey(wsId)
    const loaded = await loadPondConfig(ctx.database)
    const config = loaded.config
    const source = config.ponds.find((p) => p.id === sourcePondId)
    if (!source) throw new Error(`找不到待拷贝池塘：${sourcePondId}`)

    const newId = uid('pond')
    const baseName = (opts?.name?.trim() || `${source.name} (副本)`).slice(0, 32)
    const existingNames = new Set(config.ponds.map((p) => p.name))
    let finalName = baseName
    let suffix = 2
    while (existingNames.has(finalName)) {
      finalName = `${source.name} (副本${suffix})`
      suffix += 1
    }

    const srcAnglers = getPondAnglers(source)
    const clonedAnglers: PondAnglerConfig[] = srcAnglers.map((a, idx) => ({
      ...a,
      id: idx === 0 ? `angler-${newId}` : uid(`angler-${newId}`),
      agentId: '',
      activeBaitId: null,
    }))

    const clonedSources = source.sources.map((s, idx) => ({
      ...s,
      id: `src-${newId}-${idx + 1}`,
    }))

    const targetFisheryKey =
      opts?.fisheryKey !== undefined && String(opts.fisheryKey).trim() !== ''
        ? parseFisheryKey(opts.fisheryKey)
        : parseFisheryKey(source.fisheryKey)

    let clonedPond = normalizePond(
      {
        ...source,
        id: newId,
        name: finalName,
        fisheryKey: targetFisheryKey,
        mapPos: opts?.mapPos ?? undefined,
        subject: { ...source.subject },
        fishSpeciesOptions: [...source.fishSpeciesOptions],
        schemaFields: source.schemaFields.map((f) => ({ ...f })),
        sources: clonedSources,
        waterMemory: {
          ...source.waterMemory,
          constraints: [...source.waterMemory.constraints],
          antiPatterns: source.waterMemory.antiPatterns.map((a) => ({ ...a })),
        },
        angler: clonedAnglers[0],
        anglers: clonedAnglers,
        decorations: [],
        autoContinue: false,
        status: 'active',
        noiseBlockedCount: 0,
        createdAt: Date.now(),
      },
      config.ponds.length,
      config.defaultCollection,
    )

    config.ponds.push(clonedPond)
    clonedPond = await this.persistSinglePond(ctx.database, config, clonedPond)

    // 为新拷贝岛屿上的每位驻岛钓手自动孵化独立专属 /agents（不与原池塘共用会话）
    for (const slot of getPondAnglers(clonedPond)) {
      await this.ensurePondAnglerAgent(ctx, config, clonedPond, key, slot, { allowFallback: false })
    }
    clonedPond = await this.persistSinglePond(ctx.database, config, clonedPond)

    this.pushLog(key, {
      pondId: clonedPond.id,
      action: 'clone-pond',
      tone: 'good',
      text: `📋 已按「${source.name}」拷贝新建池塘「${clonedPond.name}」（保留全部配置与 ${getPondAnglers(clonedPond).length} 名钓手编队）`,
    })
    this.safeBroadcast(ctx, { reason: 'pond', pondId: clonedPond.id })
    return { pond: clonedPond, config }
  }

  async addBait(
    ctx: PondHostContext,
    input: { pondId: string; name: string; kind?: BaitRecord['kind']; prompt: string; equipNow?: boolean },
    wsId = 'local',
  ): Promise<{ bait: BaitRecord; config: PondPluginConfig }> {
    const loaded = await loadPondConfig(ctx.database)
    const config = loaded.config
    const pond = config.ponds.find((p) => p.id === input.pondId)
    if (!pond) throw new Error(`找不到池塘：${input.pondId}`)
    const bait: BaitRecord = {
      id: uid('bait'),
      pondId: pond.id,
      name: input.name.trim() || '自定义鱼饵',
      kind: input.kind ?? 'instruction',
      prompt: input.prompt.trim(),
      timesUsed: 0,
      fishKept: 0,
      createdAt: Date.now(),
    }
    config.baits.unshift(bait)
    if (input.equipNow !== false) {
      pond.angler.activeBaitId = bait.id
    }
    await this.persistSinglePond(ctx.database, config, pond)
    this.pushLog(this.wsKey(wsId), {
      pondId: pond.id,
      action: 'add-bait',
      tone: 'info',
      text: `🪱 已调制鱼饵「${bait.name}」${input.equipNow !== false ? '并挂上钓钩' : ''}`,
    })
    return { bait, config }
  }

  /** 构造驻岛钓手专属 /agents 的系统提示词（同步池塘立题、名称、水质记忆与钓手人设）。 */
  private buildAnglerSystemPrompt(pond: PondConfig, slot: PondAnglerConfig, agentId: string): string {
    const baseName = (slot.name || `${pond.name}钓手`).trim()
    return [
      `你是「BIU 小岛 · 灵池垂钓湾」池塘「${pond.name}」的驻岛钓手「${baseName}」。`,
      pond.subject.projectName ? `你服务的目标项目是「${pond.subject.projectName}」。` : '',
      pond.subject.topic ? `本池塘聚焦主题：${pond.subject.topic}。` : '',
      pond.subject.targetUsers ? `目标用户群体：${pond.subject.targetUsers}。` : '',
      pond.waterMemory.goal ? `水域目标：${pond.waterMemory.goal}` : '',
      pond.waterMemory.tasteProfile ? `池主偏好：${pond.waterMemory.tasteProfile}` : '',
      pond.waterMemory.constraints.length > 0
        ? `核心约束：${pond.waterMemory.constraints.slice(0, 6).join('；')}`
        : '',
      slot.persona,
      `每次钓鱼后，务必调用 pond_catch_fish 工具将紧扣目标项目与主题的发现上报到池塘（pondId="${pond.id}", anglerId="${slot.id}", agentId="${agentId}"），并附带真实来源证据；严禁脱离目标项目捞无关泛资讯。`,
    ]
      .filter(Boolean)
      .join('\n')
  }

  /** 将最新的池塘主题、钓手人设与项目路径同步到已绑定的 /agents 记录。 */
  private async syncAnglerAgentProfile(
    ctx: PondHostContext,
    pond: PondConfig,
    slot: PondAnglerConfig,
  ): Promise<void> {
    const agentId = slot.agentId?.trim()
    if (!agentId) return
    const patch: Record<string, unknown> = {
      systemPrompt: this.buildAnglerSystemPrompt(pond, slot, agentId),
    }
    if (pond.subject.projectPath) {
      patch.projectPath = pond.subject.projectPath
    }
    await ctx.database.update(`/agents/${agentId}`, patch).catch(() => undefined)
  }

  /** 从小岛自身 Markdown 页面中提取用户手写的公共简报（自动跳过空内容或未修改/过期的自动生成模板，上限 1200 字）。 */
  private extractIslandBriefing(rawBody: string, pond: PondConfig): string | null {
    const cleaned = rawBody.replace(/\r\n/g, '\n').trim()
    if (!cleaned) return null

    const autoFull = buildIslandInitialMarkdown(pond).replace(/\r\n/g, '\n').trim()
    if (cleaned === autoFull) return null

    const autoMinimal = buildIslandInitialMarkdown({
      ...pond,
      subject: { projectName: '', projectPath: '', topic: '', targetUsers: '' },
    })
      .replace(/\r\n/g, '\n')
      .trim()
    if (cleaned === autoMinimal) return null

    const templateDescriptions = new Set(
      Object.values(POND_TEMPLATES).map((t) => `> ${t.description.trim()}`),
    )
    const templateGoals = new Set(
      Object.values(POND_TEMPLATES).map((t) => t.defaultGoal.trim()),
    )
    const boilerplateExact = new Set<string>([
      '> BIU 小岛原生页面：本岛钓到的所有鱼获将自动作为子页面沉淀在本页面下方。',
      ...(pond.description ? [`> ${pond.description.trim()}`] : []),
      ...(pond.waterMemory.goal ? [pond.waterMemory.goal.trim()] : []),
      ...templateDescriptions,
      ...templateGoals,
    ])
    const anchorFieldRe = /^- \*\*(?:目标项目|项目目录|聚焦主题|目标用户)\*\*：/

    const lines = cleaned.split('\n')
    const customLines: string[] = []
    let inGoalSection = false
    let inAnchorSection = false

    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      if (/^#{1,6}\s+/.test(line)) {
        inGoalSection = line === '## 水域目标'
        inAnchorSection = line === '## 目标锚点'
        continue
      }
      if (boilerplateExact.has(line)) continue
      if (inAnchorSection && anchorFieldRe.test(line)) continue
      if (inGoalSection && line === pond.waterMemory.goal.trim()) continue
      customLines.push(line)
    }

    if (customLines.length === 0) return null

    return cleaned.length > MAX_ISLAND_BRIEFING_CHARS
      ? `${cleaned.slice(0, MAX_ISLAND_BRIEFING_CHARS - 1)}…`
      : cleaned
  }

  private async readIslandBriefing(
    db: DatabaseLike,
    pond: PondConfig,
    collection = '/pages',
    wsId = 'local',
  ): Promise<string | null> {
    const pagePath = pond.pagePath || `${collection}/${pond.id}`
    try {
      let record: DbRecordLike | undefined
      try {
        const res = await db.read(pagePath)
        record = res?.value
      } catch {
        record = undefined
      }
      const { content: raw } = await this.readCachedPageContent(db, pagePath, record, this.wsKey(wsId))
      return this.extractIslandBriefing(raw, pond)
    } catch {
      return null
    }
  }

  /** 自动解析或孵化池塘专属钓手 Agent（支持同岛多钓手各自独立会话）。 */
  private async ensurePondAnglerAgent(
    ctx: PondHostContext,
    config: PondPluginConfig,
    pond: PondConfig,
    wsId: string,
    targetAngler?: PondAnglerConfig,
    opts?: { allowFallback?: boolean },
  ): Promise<{ id: string; title: string; anglerId: string } | null> {
    const roster = getPondAnglers(pond)
    const slot = targetAngler ?? roster[0] ?? pond.angler
    const agents = await this.listAgents(ctx.database)
    const usedAgentIds = new Set<string>()
    for (const p of config.ponds) {
      for (const a of getPondAnglers(p)) {
        if (a.id !== slot.id && a.agentId) usedAgentIds.add(a.agentId)
      }
    }
    const syncSlot = (agentId: string) => {
      slot.agentId = agentId
      if (roster[0]?.id === slot.id) pond.angler.agentId = agentId
    }

    if (slot.agentId) {
      const found = agents.find((a) => a.id === slot.agentId)
      if (found) return { id: found.id, title: found.title, anglerId: slot.id }
    }

    const baseName = (slot.name || `${pond.name}钓手`).trim()
    const qualifiedTitle = baseName.includes(pond.name) ? baseName : `${baseName} · ${pond.name}`
    const byName = agents.find(
      (a) => !usedAgentIds.has(a.id) && (a.title === qualifiedTitle || a.title === baseName),
    )
    if (byName) {
      syncSlot(byName.id)
      await this.persistSinglePond(ctx.database, config, pond).catch(() => undefined)
      return { id: byName.id, title: byName.title, anglerId: slot.id }
    }

    // 尝试在 /agents 自动孵化独立专属钓手代理（两步法：先用 title 建会话，再补写 emoji / systemPrompt / projectPath）
    try {
      const created = await ctx.database.create('/agents', [{ title: qualifiedTitle }])
      const entry = created.items?.[0] ?? created.created?.[0]
      const newId = asString(entry?.value?.id ?? entry?.id)
      if (newId) {
        const patch: Record<string, unknown> = {
          emoji: '🫧',
          systemPrompt: this.buildAnglerSystemPrompt(pond, slot, newId),
        }
        if (pond.subject.projectPath) {
          patch.projectPath = pond.subject.projectPath
        }
        await ctx.database.update(`/agents/${newId}`, patch).catch(() => undefined)
        syncSlot(newId)
        await this.persistSinglePond(ctx.database, config, pond).catch(() => undefined)
        this.pushLog(wsId, {
          pondId: pond.id,
          action: 'spawn-angler',
          sessionId: newId,
          tone: 'good',
          text: `🫧 自动创建专属钓手 Agent「${qualifiedTitle}」并登岛就位`,
        })
        return { id: newId, title: qualifiedTitle, anglerId: slot.id }
      }
    } catch (err) {
      ctx.logger?.warn?.(`[agent-pond] failed to create /agents for angler "${qualifiedTitle}": ${String(err)}`)
    }

    if (opts?.allowFallback === false) {
      return null
    }
    const fallback = agents.find((a) => !usedAgentIds.has(a.id)) ?? agents[0]
    if (fallback) {
      syncSlot(fallback.id)
      await this.persistSinglePond(ctx.database, config, pond).catch(() => undefined)
      return { id: fallback.id, title: fallback.title, anglerId: slot.id }
    }
    return null
  }

  private buildCastPrompt(
    pond: PondConfig,
    slot: PondAnglerConfig,
    agentId: string,
    bait: BaitRecord | null,
    remainingSlots: number,
    quotaHint: number,
    currentHooked: number,
    customPrompt?: string,
    extra?: {
      islandBriefing?: string | null
      existingFish?: readonly FishRecordView[]
    },
  ): string {
    const enabledSources = pond.sources.filter((s) => s.enabled && s.target.trim())
    const sourceLines =
      enabledSources.length > 0
        ? enabledSources.map((s) => `- [${s.kind}] ${s.name}：${s.target}（权重 ${s.weight}）`).join('\n')
        : '- 自由检索与结合工作区上下文探索'

    const antiLines =
      pond.waterMemory.antiPatterns.length > 0
        ? pond.waterMemory.antiPatterns
            .slice(0, 8)
            .map((a) => `- 避免「${a.reasonTag}」类杂鱼（已放生 ${a.hitCount} 次）${a.summary ? `：${a.summary}` : ''}`)
            .join('\n')
        : '- 暂无历史放生反模式'

    const schemaHint = pond.schemaFields.map((f) => `${f.key}（${f.label}: ${f.hint}）`).join('、')

    const subjectLines: string[] = []
    if (pond.subject.projectName) subjectLines.push(`- 目标项目 / 产品：${pond.subject.projectName}`)
    if (pond.subject.projectPath) {
      subjectLines.push(
        `- 本地项目目录：${pond.subject.projectPath}（请优先查看该项目 README/文档/代码现状，确保所有发现都紧扣该项目且不重复已实现功能）`,
      )
    }
    if (pond.subject.topic) subjectLines.push(`- 本池塘聚焦主题：${pond.subject.topic}`)
    if (pond.subject.targetUsers) subjectLines.push(`- 目标用户群体：${pond.subject.targetUsers}`)

    const rhythmRule =
      slot.rodDepth === 'shallow'
        ? 'shallow（浅水速扫）：每条鱼 1 次 web_search + 1~2 次 web_fetch'
        : slot.rodDepth === 'deep'
          ? 'deep（深水精挖）：每条鱼 2 次 web_search + 3~4 次 web_fetch'
          : 'standard（标准探测）：每条鱼 1~2 次 web_search + 2~3 次 web_fetch'

    const parts = [
      `【灵池垂钓 · 抛竿任务】`,
      `池塘：${pond.name}（pondId="${pond.id}" · 当前浮标 ${currentHooked}/${pond.maxPendingHooks}，还剩 ${remainingSlots} 个空位）`,
      `你的身份：驻岛钓手「${slot.name}」（anglerId="${slot.id}", agentId="${agentId}"）`,
      '',
      `【目标项目与水域主题（硬锚点，严禁偏题）】`,
      ...(subjectLines.length > 0 ? subjectLines : ['- 基于下方指定的鱼饵与指令聚焦探索']),
      `水域目标：${pond.waterMemory.goal}`,
      `钓手视角：${slot.persona}`,
      `探测深度：${slot.rodDepth} · 建议本轮产出 ${quotaHint} 条（最多不超过剩余 ${remainingSlots} 席）不重复的高质量鱼获`,
    ]

    if (extra?.islandBriefing?.trim()) {
      parts.push('', `【本岛公共简报】`, extra.islandBriefing.trim())
    }

    const activePeers = getPondAnglers(pond).filter((a) => a.enabled && a.id !== slot.id)
    if (activePeers.length > 0) {
      const peerDesc = activePeers
        .map((p) => `${p.name}（${p.persona.length > 60 ? `${p.persona.slice(0, 60)}…` : p.persona}）`)
        .join('；')
      parts.push(
        '',
        `【同岛队友分工】`,
        `同岛在岗队友：${peerDesc}。请严格聚焦你自己的「${slot.name}」独特切入视角，避免与队友重复检索同一议题或重复上报同类观点。`,
      )
    }

    const recentFish = (extra?.existingFish ?? [])
      .filter((f) => f.state !== 'released' && f.state !== 'archived')
      .slice(0, 15)
    if (recentFish.length > 0) {
      parts.push(
        '',
        `【本岛已有鱼获（严禁重复上报同类观点）】`,
        ...recentFish.map((f, idx) => `${idx + 1}. [${f.species} · ${f.rarity}] ${f.title}`),
      )
    }

    parts.push(
      '',
      `【双水源输入】`,
      sourceLines,
      '',
      `【当前鱼饵】`,
      bait
        ? `- ${bait.name}（${bait.kind}）：${bait.prompt}${bait.sourceFishPath ? `（上游鱼页：${bait.sourceFishPath}）` : ''}`
        : '- 无特定鱼饵，围绕上方目标项目与聚焦主题展开探索',
    )

    if (customPrompt?.trim()) {
      parts.push('', `【池主本次特别叮嘱】`, customPrompt.trim())
    }

    const samplePayloadEntries = pond.schemaFields.slice(0, 3).map((f) => [f.key, `简明填写${f.label}`])
    const samplePayloadJson = JSON.stringify(Object.fromEntries(samplePayloadEntries))
    const sampleSpecies = pond.fishSpeciesOptions[0] || '痛点鱼'

    parts.push(
      '',
      `【水质记忆与避坑规则】`,
      pond.waterMemory.tasteProfile ? `池主偏好：${pond.waterMemory.tasteProfile}` : '池主偏好：注重高信息密度、真实场景与可验证证据。',
      ...pond.waterMemory.constraints.map((c) => `- 约束：${c}`),
      antiLines,
      '',
      `【执行纪律与节奏】`,
      `- 严禁凭记忆猜造文档/社区 URL：仅对 \`web_search\` 返回的真实链接或上方配置数据源 URL 调用 \`web_fetch\`。`,
      `- 短循环快落鱼（${rhythmRule}）：证据扎实后立即调用 \`pond_catch_fish\` 上报，不要先囤积 10+ 次抓取再统一整理。`,
      '',
      `【上报方式（务必执行）】`,
      `每发现一条高价值线索，请调用工具 \`pond_catch_fish\`（结构化字段必须放进 \`payload\` 对象，切勿平铺到顶层；\`excerpt\` 精炼 <= 250 字）：`,
      `- 可选鱼种：${pond.fishSpeciesOptions.join(' / ')}`,
      `- payload 建议字段：${schemaHint}`,
      '```json',
      `{`,
      `  "pondId": "${pond.id}", "anglerId": "${slot.id}", "agentId": "${agentId}",`,
      `  "title": "一句话具体标题", "summary": "高密度核心结论", "species": "${sampleSpecies}",`,
      `  "sourceTitle": "来源名称", "sourceUrl": "https://...", "excerpt": "<=250字关键原文引用",`,
      `  "payload": ${samplePayloadJson}`,
      `}`,
      '```',
      `不要凑数；如果本轮没有新发现，直接说明“本轮空军”即可。`,
    )

    return parts.join('\n')
  }

  /** 向池塘（或指定单名钓手）所有绑定的运行中 Agent 下发真正的中断停止指令，并清理抛竿锁与记录停竿原因。 */
  private async stopPondAgents(
    ctx: PondHostContext,
    pond: PondConfig,
    reason: string,
    opts?: { anglerId?: string; excludeAgentId?: string },
  ): Promise<number> {
    const excludeAgentId = opts?.excludeAgentId?.trim() || ''
    const roster = getPondAnglers(pond)
    const targetSlots = opts?.anglerId
      ? roster.filter((a) => a.id === opts.anglerId)
      : roster
    const targetAgentIds = new Set<string>()
    for (const slot of targetSlots) {
      if (slot.agentId && slot.agentId !== excludeAgentId) {
        targetAgentIds.add(slot.agentId)
      }
    }

    for (const wsRt of this.workspaces.values()) {
      for (const [ck, cv] of wsRt.activeCasts.entries()) {
        if (cv.pondId !== pond.id) continue
        if (opts?.anglerId && cv.anglerId !== opts.anglerId) continue
        if (cv.mode !== 'cast') continue
        if (excludeAgentId && cv.agentId === excludeAgentId) continue
        if (cv.agentId) targetAgentIds.add(cv.agentId)
        wsRt.activeCasts.delete(ck)
      }
      for (const slot of targetSlots) {
        if (excludeAgentId && slot.agentId === excludeAgentId) continue
        wsRt.stopReasons.set(`${pond.id}:${slot.id}`, reason)
      }
    }

    let cancelledCount = 0
    if (ctx.database.action && targetAgentIds.size > 0) {
      const results = await Promise.allSettled(
        [...targetAgentIds].map(async (agentId) => {
          await ctx.database.action!(`/agents/${agentId}`, 'cancel', { reason })
          return agentId
        }),
      )
      for (const r of results) {
        if (r.status === 'fulfilled') cancelledCount += 1
      }
    }
    this.invalidateAutoCastCache()
    return cancelledCount
  }

  /** 两阶段满标停机第二阶段：立即清理当前落鱼钓手的抛竿锁并写入停竿原因，延迟 80ms 下发真实 cancel，既避免 mid-tool-call 报错又阻断后续多余 LLM 回合。 */
  private scheduleDeferredAgentCancel(
    ctx: PondHostContext,
    pond: PondConfig,
    agentId: string,
    reason: string,
  ): void {
    const cleanAgentId = agentId.trim()
    if (!cleanAgentId) return

    const roster = getPondAnglers(pond)
    for (const wsRt of this.workspaces.values()) {
      for (const [ck, cv] of wsRt.activeCasts.entries()) {
        if (cv.pondId === pond.id && cv.mode === 'cast' && cv.agentId === cleanAgentId) {
          wsRt.activeCasts.delete(ck)
        }
      }
      for (const slot of roster) {
        if (slot.agentId === cleanAgentId) {
          wsRt.stopReasons.set(`${pond.id}:${slot.id}`, reason)
        }
      }
    }
    this.invalidateAutoCastCache()

    if (!ctx.database.action) return
    const timer = setTimeout(() => {
      this.deferredCancelTimers.delete(timer)
      void ctx.database.action?.(`/agents/${cleanAgentId}`, 'cancel', { reason }).catch(() => undefined)
    }, DEFERRED_SELF_CANCEL_MS)
    timer.unref?.()
    this.deferredCancelTimers.add(timer)
  }

  /** 抛竿：先过立题闸门与浮标上限背压闸门，再调度钓手 Agent 执行（严禁向运行中钓手重复派单）。 */
  async castLine(ctx: PondHostContext, input: CastLineInput, wsId = 'local'): Promise<{
    ok: boolean
    blockedByCap?: boolean
    needsSetup?: boolean
    alreadyRunning?: boolean
    sessionId?: string
    dispatchedCount?: number
    message: string
  }> {
    const key = this.wsKey(wsId)
    const rt = this.runtimeOf(key)
    const isWholePondCast = !input.anglerId
    const inflightKey = isWholePondCast ? input.pondId : `${input.pondId}:${input.anglerId}`

    // 短窗口幂等与并发派单守卫：拦截双击/0.3s 重复整岛抛竿请求
    if (rt.castDispatchInFlight.has(inflightKey) || (isWholePondCast && rt.castDispatchInFlight.has(input.pondId))) {
      return { ok: false, alreadyRunning: true, message: '正在派发抛竿指令，请勿重复操作' }
    }
    if (isWholePondCast) {
      const lastCastAt = rt.lastWholePondCastAt.get(input.pondId) ?? 0
      if (lastCastAt > 0 && Date.now() - lastCastAt < WHOLE_POND_CAST_DEDUP_MS) {
        return { ok: false, alreadyRunning: true, message: '刚刚已派发整岛抛竿，请稍候片刻再试' }
      }
    }

    rt.castDispatchInFlight.add(inflightKey)
    try {
      const state = await this.readState(ctx, { autoBootstrap: true, wsId: key, includeFishContent: false })
      const pond = state.config.ponds.find((p) => p.id === input.pondId)
      if (!pond) throw new Error(`找不到池塘：${input.pondId}`)

      const baitId = input.baitId !== undefined ? input.baitId : pond.angler.activeBaitId
      const bait = baitId ? state.config.baits.find((b) => b.id === baitId) ?? null : null

      if (!isPondSubjectConfigured(pond, bait) && !input.customPrompt?.trim()) {
        const msg = `池塘「${pond.name}」尚未设定目标项目或聚焦主题，请先立题再抛竿（避免钓手无方向瞎捞）`
        this.pushLog(key, { pondId: pond.id, action: 'cast-needs-setup', tone: 'warn', text: `🧭 ${msg}` })
        return { ok: false, needsSetup: true, message: msg }
      }

      const stats = state.pondStats[pond.id]
      const currentHooked = stats?.hookedCount ?? 0
      if (stats && currentHooked >= pond.maxPendingHooks) {
        if (pond.autoContinue) {
          pond.autoContinue = false
          await this.persistSinglePond(ctx.database, state.config, pond).catch(() => undefined)
        }
        const msg = `浮标已满（${currentHooked}/${pond.maxPendingHooks} 条待提竿），已自动停竿，请先收菜或放生`
        this.pushLog(key, { pondId: pond.id, action: 'cast-blocked', tone: 'warn', text: `🛟 「${pond.name}」${msg}` })
        return { ok: false, blockedByCap: true, message: msg }
      }

      if (!ctx.database.action) {
        const msg = '未找到可调度的 Agent（请先在 /agents 创建或绑定钓手代理）'
        this.pushLog(key, { pondId: pond.id, action: 'cast-error', tone: 'error', text: `⚠️ 「${pond.name}」${msg}` })
        return { ok: false, message: msg }
      }

      const roster = getPondAnglers(pond)
      const inFlightAnglerIds = new Set(
        (stats?.anglers ?? []).filter((a) => a.busy).map((a) => a.id),
      )
      for (const slot of roster) {
        if (rt.activeCasts.has(`${pond.id}:${slot.id}`)) {
          inFlightAnglerIds.add(slot.id)
        }
      }
      const inFlightCount = inFlightAnglerIds.size
      const remainingSlots = Math.max(1, pond.maxPendingHooks - currentHooked)
      const effectiveRemaining = Math.max(0, remainingSlots - inFlightCount)

      let targetSlots: PondAnglerConfig[]
      if (input.anglerId) {
        const found = roster.find((a) => a.id === input.anglerId) ?? roster[0] ?? pond.angler
        if (inFlightAnglerIds.has(found.id)) {
          const msg = `钓手「${found.name}」已在垂钓运行中，请勿重复派单（如需中断请点停止）`
          return { ok: false, alreadyRunning: true, message: msg }
        }
        if (input.manual === false && effectiveRemaining <= 0) {
          const msg = `当前已有 ${inFlightCount} 名钓手在岗，已覆盖剩余 ${remainingSlots} 个浮标空位，无需再自动续竿`
          return { ok: false, alreadyRunning: true, message: msg }
        }
        targetSlots = [found]
      } else if (input.manual !== false) {
        // 用户点击整岛「抛竿」：仅派出当前真正空闲的钓手，并按剩余空位扣除在岗人数封顶
        const idleSlots = roster.filter((a) => a.enabled && !inFlightAnglerIds.has(a.id))
        if (idleSlots.length === 0) {
          const msg = `「${pond.name}」全岛钓手均已在垂钓中，无需重复派单（如需中断请点停止）`
          return { ok: false, alreadyRunning: true, message: msg }
        }
        if (effectiveRemaining <= 0) {
          const msg = `当前已有 ${inFlightCount} 名钓手在岗，已覆盖剩余 ${remainingSlots} 个浮标空位，无需再派空闲钓手`
          return { ok: false, alreadyRunning: true, message: msg }
        }
        targetSlots = idleSlots.slice(0, effectiveRemaining)
      } else {
        if (effectiveRemaining <= 0) {
          const msg = `当前已有 ${inFlightCount} 名钓手在岗，已覆盖剩余 ${remainingSlots} 个浮标空位，跳过自动续竿`
          return { ok: false, alreadyRunning: true, message: msg }
        }
        const firstIdle = roster.find(
          (a) =>
            a.enabled &&
            !inFlightAnglerIds.has(a.id) &&
            !rt.manuallyPausedAnglers.has(`${pond.id}:${a.id}`),
        )
        if (!firstIdle) {
          return { ok: false, alreadyRunning: true, message: '暂无可续竿的空闲钓手' }
        }
        targetSlots = [firstIdle]
      }

      const islandBriefing = await this.readIslandBriefing(
        ctx.database,
        pond,
        state.config.defaultCollection || '/pages',
        key,
      )
      const existingPondFish = state.fish.filter(
        (f) => f.pondId === pond.id && f.state !== 'released' && f.state !== 'archived',
      )

      const dispatched: Array<{ id: string; title: string; anglerId: string; anglerName: string }> = []
      const effectivePool = Math.max(1, effectiveRemaining)
      const perAnglerQuota = Math.max(
        1,
        Math.min(remainingSlots, Math.ceil(effectivePool / Math.max(1, targetSlots.length))),
      )
      const now = Date.now()

      for (const slot of targetSlots) {
        const angler = await this.ensurePondAnglerAgent(ctx, state.config, pond, key, slot)
        if (!angler) continue

        const prompt = this.buildCastPrompt(
          pond,
          slot,
          angler.id,
          bait,
          remainingSlots,
          perAnglerQuota,
          currentHooked,
          input.customPrompt,
          { islandBriefing, existingFish: existingPondFish },
        )
        await ctx.database.action(`/agents/${angler.id}`, 'send', { text: prompt, wait: false })

        const castKey = `${pond.id}:${angler.anglerId}`
        if (input.manual !== false) {
          rt.emptyRounds.set(castKey, 0)
          for (const wsRt of this.workspaces.values()) {
            wsRt.manuallyPausedAnglers.delete(castKey)
            wsRt.stopReasons.delete(castKey)
          }
        } else {
          rt.stopReasons.delete(castKey)
        }
        rt.activeCasts.set(castKey, {
          pondId: pond.id,
          anglerId: angler.anglerId,
          agentId: angler.id,
          mode: 'cast',
          note: bait ? `挂饵「${bait.name}」垂钓中` : '持续垂钓探索中',
          startedAt: now,
          fishCountAtStart: currentHooked,
        })
        dispatched.push({ ...angler, anglerName: slot.name })
      }

      if (dispatched.length === 0) {
        const msg = '未找到可调度的 Agent（请先在 /agents 创建或绑定钓手代理）'
        this.pushLog(key, { pondId: pond.id, action: 'cast-error', tone: 'error', text: `⚠️ 「${pond.name}」${msg}` })
        return { ok: false, message: msg }
      }

      if (isWholePondCast) {
        rt.lastWholePondCastAt.set(pond.id, Date.now())
      }

      // 手动开竿时自动开启「未钓满持续续钓」，直到钓满 maxPendingHooks 才自动歇息
      let configDirty = false
      if (input.manual !== false && !pond.autoContinue) {
        pond.autoContinue = true
        configDirty = true
      }
      if (bait) {
        bait.timesUsed += 1
        configDirty = true
      }
      if (configDirty) {
        await this.persistSinglePond(ctx.database, state.config, pond).catch(() => undefined)
      }

      if (pond.angler.autoMode === 'interval') {
        rt.nextCastAt.set(pond.id, now + pond.angler.intervalMinutes * 60_000)
      }
      this.invalidateAutoCastCache()

      const namesText =
        dispatched.length === 1
          ? `「${dispatched[0].title}」`
          : `${dispatched.length} 名钓手（${dispatched.map((d) => d.anglerName).join('、')}）`
      const msg = `已派${namesText}向「${pond.name}」抛竿${bait ? `（鱼饵：${bait.name}）` : ''}，剩余浮标 ${remainingSlots} 席（未满将自动续钓）`
      this.pushLog(key, {
        pondId: pond.id,
        action: input.manual ? 'manual-cast' : 'auto-cast',
        sessionId: dispatched[0].id,
        tone: 'good',
        text: `🎣 ${msg}`,
      })
      this.safeBroadcast(ctx, { reason: 'cast', pondId: pond.id })
      return {
        ok: true,
        sessionId: dispatched[0].id,
        dispatchedCount: dispatched.length,
        message: msg,
      }
    } finally {
      rt.castDispatchInFlight.delete(inflightKey)
    }
  }

  /** 手动停止池塘（或单名钓手）的垂钓作业：关闭续钓并向运行中的 /agents 下发真实 cancel 中断指令。 */
  async stopFishing(
    ctx: PondHostContext,
    pondId: string,
    wsId = 'local',
    anglerId?: string,
  ): Promise<{ ok: boolean; cancelledCount: number; message: string }> {
    const key = this.wsKey(wsId)
    const loaded = await loadPondConfig(ctx.database)
    const pond = loaded.config.ponds.find((p) => p.id === pondId)
    if (!pond) throw new Error(`找不到池塘：${pondId}`)

    const cleanAnglerId = anglerId?.trim() || ''
    if (cleanAnglerId) {
      const slot = getPondAnglers(pond).find((a) => a.id === cleanAnglerId)
      const label = slot?.name ?? cleanAnglerId
      for (const wsRt of this.workspaces.values()) {
        wsRt.manuallyPausedAnglers.add(`${pond.id}:${cleanAnglerId}`)
      }
      const cancelledCount = await this.stopPondAgents(ctx, pond, '已手动暂停', { anglerId: cleanAnglerId })
      const msg = `已向钓手「${label}」发送停止指令`
      this.pushLog(key, { pondId, action: 'stop-fishing', sessionId: slot?.agentId || undefined, tone: 'info', text: `⏹ ${msg}` })
      this.safeBroadcast(ctx, { reason: 'stop-fishing', pondId, anglerId: cleanAnglerId })
      return { ok: true, cancelledCount, message: msg }
    }

    pond.autoContinue = false
    await this.persistSinglePond(ctx.database, loaded.config, pond)
    for (const wsRt of this.workspaces.values()) {
      wsRt.lastWholePondCastAt.delete(pondId)
    }
    const cancelledCount = await this.stopPondAgents(ctx, pond, '已手动暂停')
    const msg =
      cancelledCount > 0
        ? `已暂停「${pond.name}」并向 ${cancelledCount} 名钓手发送停止指令`
        : `已暂停「${pond.name}」自动续钓`
    this.pushLog(key, { pondId, action: 'stop-fishing', tone: 'info', text: `⏹ ${msg}` })
    this.safeBroadcast(ctx, { reason: 'stop-fishing', pondId })
    return { ok: true, cancelledCount, message: msg }
  }

  /** 落鱼核心入口：支持新建鱼获、浮标背压拦截、判重拦截已放生杂鱼、老鱼合体增重、以及深挖原地进化。 */
  async catchFish(ctx: PondHostContext, input: CatchFishInput, wsId = 'local'): Promise<CatchFishResult> {
    const key = this.wsKey(wsId)
    const rt = this.runtimeOf(key)
    const booted = await this.bootstrap(ctx, key)
    const config = booted.config

    const rawPondId = asString(input.pondId)
    let pond: PondConfig | undefined = rawPondId ? config.ponds.find((p) => p.id === rawPondId) : undefined
    let allFishCache: FishRecordView[] | null = null

    if (!pond) {
      const hintAnglerId = asString(input.anglerId)
      const hintAgentId = asString(input.agentId)
      const hintAnglerName = asString(input.anglerName)

      if (hintAnglerId) {
        pond = config.ponds.find((p) => getPondAnglers(p).some((a) => a.id === hintAnglerId))
      }
      if (!pond && hintAgentId) {
        pond = config.ponds.find((p) => getPondAnglers(p).some((a) => a.agentId && a.agentId === hintAgentId))
      }
      if (!pond && hintAnglerName) {
        pond = config.ponds.find((p) => getPondAnglers(p).some((a) => a.name === hintAnglerName))
      }
      if (!pond) {
        const allLocks: ActiveCastLock[] = []
        for (const wsRt of this.workspaces.values()) {
          for (const lock of wsRt.activeCasts.values()) {
            allLocks.push(lock)
          }
        }
        const uniqueLockPondIds = [...new Set(allLocks.map((l) => l.pondId))]
        const matchedLock =
          (hintAnglerId ? allLocks.find((l) => l.anglerId === hintAnglerId) : undefined) ??
          (hintAgentId ? allLocks.find((l) => l.agentId === hintAgentId) : undefined) ??
          (uniqueLockPondIds.length === 1 ? allLocks[0] : undefined)
        if (matchedLock) {
          pond = config.ponds.find((p) => p.id === matchedLock.pondId)
        }
      }
      if (!pond && input.targetFishPath) {
        allFishCache = await this.scanFishRecords(ctx.database, config, { wsId: key })
        const tf = allFishCache.find((f) => f.path === input.targetFishPath)
        if (tf) pond = config.ponds.find((p) => p.id === tf.pondId)
      }
      if (!pond) {
        if (!rawPondId && config.ponds.length > 1) {
          return {
            ok: false,
            outcome: 'error',
            message: '缺少 pondId 且无法从 anglerId / agentId / 活跃抛竿锁自动推断目标池塘，请补充 pondId',
          }
        }
        pond = config.ponds[0]
      }
    }
    if (!pond) return { ok: false, outcome: 'error', message: '池塘不存在' }

    const title = input.title.trim()
    const summary = input.summary.trim()
    if (!title) return { ok: false, outcome: 'error', message: '鱼获标题不能为空' }

    const allFish = allFishCache ?? (await this.scanFishRecords(ctx.database, config, { wsId: key }))
    const pondFish = allFish.filter((f) => f.pondId === pond.id)
    const sourceTitle = (input.sourceTitle ?? '').trim() || '钓手探索'
    const sourceUrl = (input.sourceUrl ?? '').trim() || undefined
    const excerpt = (input.excerpt ?? '').trim() || summary || title
    const evidence: FishEvidenceItem = {
      sourceTitle,
      sourceUrl,
      excerpt,
      contentHash: hashEvidence(sourceTitle, sourceUrl, excerpt),
      addedAt: Date.now(),
    }

    // === 路径 A：放回深挖原地进化（version + 1） ===
    if (input.targetFishPath) {
      const target = allFish.find((f) => f.path === input.targetFishPath)
      if (!target) return { ok: false, outcome: 'error', message: `找不到待升级的原鱼：${input.targetFishPath}` }

      const isDupEvidence = target.evidences.some((ev) => ev.contentHash === evidence.contentHash)
      const nextEvidences = isDupEvidence ? target.evidences : [...target.evidences, evidence]
      const nextCorr = target.corroborationCount + (isDupEvidence ? 0 : 1)
      const nextWeight = Number((target.weight + (isDupEvidence ? 0.5 : 1.5)).toFixed(2))
      const nextRarity = computeUpgradedRarity(target.rarity, nextWeight, nextCorr)
      const nextVersion = target.version + 1
      const restoreState = rt.prevStateBeforeDive.get(target.path) ?? 'hooked'
      rt.prevStateBeforeDive.delete(target.path)

      const mergedPayload = { ...target.payload, ...(input.payload ?? {}) }
      const versionNote = `v${nextVersion}（${new Date().toLocaleTimeString('zh-CN', { hour12: false })}）${input.userHint ? `围绕「${input.userHint}」` : ''}深挖升级：${summary}`
      const nextMarkdown = buildFishMarkdown({
        title: target.title,
        summary: summary || target.summary,
        species: target.species,
        pondName: pond.name,
        payload: mergedPayload,
        schemaFields: pond.schemaFields,
        evidences: nextEvidences,
        parentFishPath: target.parentFishPath,
        versionNote,
      })

      await this.writePageContent(ctx.database, target.path, nextMarkdown)
      await mergeRecordTag(ctx.database, target.path, config.fishTagId, {
        状态: FISH_STATE_LABEL[restoreState],
        斤两: nextWeight,
        佐证数: nextCorr,
        版本: nextVersion,
        稀有度: nextRarity,
        摘要: summary || target.summary,
        未读更新: true,
      })
      for (const wsRt of this.workspaces.values()) {
        for (const [ck, cv] of wsRt.activeCasts.entries()) {
          if (cv.pondId === pond.id && cv.mode === 'deep_dive' && (!cv.targetFishPath || cv.targetFishPath === target.path)) {
            wsRt.activeCasts.delete(ck)
          }
        }
      }

      const msg = `深挖升级完成：「${target.title}」升至 v${nextVersion}（${nextWeight} 斤 / ${nextRarity}）`
      this.invalidateAutoCastCache()
      this.pushLog(key, { pondId: pond.id, action: 'deep-dive-done', tone: 'good', text: `✨ ${msg}` })
      this.safeBroadcast(ctx, { reason: 'evolved', pondId: pond.id, path: target.path })
      return {
        ok: true,
        outcome: 'evolved',
        path: target.path,
        message: msg,
        weight: nextWeight,
        rarity: nextRarity,
        version: nextVersion,
      }
    }

    // === 路径 B：双阶段轻量判重（拦截已放生 / 合体增重） ===
    const dedup = evaluateFishDedup(`${title} ${summary}`, pondFish, { sourceUrl })
    if (dedup.kind === 'blocked_released') {
      pond.noiseBlockedCount += 1
      await this.persistSinglePond(ctx.database, config, pond).catch(() => undefined)
      const msg = `已自动拦截与曾放生鱼「${dedup.matched.title}」高度相似的杂鱼（相似度 ${Math.round(dedup.score * 100)}%）`
      this.pushLog(key, { pondId: pond.id, action: 'noise-blocked', tone: 'info', text: `🛡️ ${msg}` })
      return { ok: true, outcome: 'blocked_released', message: msg }
    }

    if (dedup.kind === 'merge_existing') {
      const target = dedup.matched
      const isDupEvidence = target.evidences.some((ev) => ev.contentHash === evidence.contentHash)
      if (isDupEvidence) {
        return {
          ok: true,
          outcome: 'merged',
          path: target.path,
          message: `命中同源重复证据，保持「${target.title}」当前斤两（${target.weight} 斤）`,
          weight: target.weight,
          rarity: target.rarity,
        }
      }
      const delta = computeMergeWeightDelta(target.sourceLabel, sourceTitle)
      const nextWeight = Number((target.weight + delta).toFixed(2))
      const nextCorr = target.corroborationCount + 1
      const nextRarity = computeUpgradedRarity(target.rarity, nextWeight, nextCorr)
      const nextEvidences = [...target.evidences, evidence]
      const nextMarkdown = buildFishMarkdown({
        title: target.title,
        summary: target.summary,
        species: target.species,
        pondName: pond.name,
        payload: { ...target.payload, ...(input.payload ?? {}) },
        schemaFields: pond.schemaFields,
        evidences: nextEvidences,
        parentFishPath: target.parentFishPath,
      })

      await this.writePageContent(ctx.database, target.path, nextMarkdown)
      await mergeRecordTag(ctx.database, target.path, config.fishTagId, {
        斤两: nextWeight,
        佐证数: nextCorr,
        稀有度: nextRarity,
        未读更新: true,
      })
      const msg = `合体增重：「${target.title}」+${delta} 斤 → ${nextWeight} 斤（${nextCorr} 份独立佐证，${nextRarity}）`
      this.invalidateAutoCastCache()
      this.pushLog(key, { pondId: pond.id, action: 'fish-merged', tone: 'good', text: `🐋 ${msg}` })
      this.safeBroadcast(ctx, { reason: 'merged', pondId: pond.id, path: target.path })
      return { ok: true, outcome: 'merged', path: target.path, message: msg, weight: nextWeight, rarity: nextRarity }
    }

    // === 路径 C：浮标上限背压检查 ===
    const hookedCount = pondFish.filter((f) => f.state === 'hooked').length
    if (!input.bypassCap && hookedCount >= pond.maxPendingHooks) {
      if (pond.autoContinue) {
        pond.autoContinue = false
        await this.persistSinglePond(ctx.database, config, pond).catch(() => undefined)
      }
      const callerAgentId =
        asString(input.agentId) ||
        (input.anglerId ? getPondAnglers(pond).find((a) => a.id === input.anglerId)?.agentId : '') ||
        ''
      await this.stopPondAgents(ctx, pond, '已满标自动停竿', {
        excludeAgentId: callerAgentId || undefined,
      })
      if (callerAgentId) {
        this.scheduleDeferredAgentCancel(ctx, pond, callerAgentId, '已满标自动停竿')
      }
      const msg = `池塘「${pond.name}」浮标已满（${hookedCount}/${pond.maxPendingHooks}），已自动下发全岛停竿停止指令，请立即停止本轮探索`
      this.pushLog(key, { pondId: pond.id, action: 'cap-blocked', tone: 'warn', text: `🛟 ${msg}` })
      return { ok: false, outcome: 'blocked_cap', message: msg }
    }

    // === 路径 D：新鱼入池（真实落盘为对应小岛页面下的 /pages 子页面 + #鱼获 超标签） ===
    const species = (input.species ?? '').trim() || pond.fishSpeciesOptions[0] || '痛点鱼'
    const rarity: FishRarity = input.rarity ?? 'common'
    const payload = input.payload ?? {}
    const markdown = buildFishMarkdown({
      title,
      summary,
      species,
      pondName: pond.name,
      payload,
      schemaFields: pond.schemaFields,
      evidences: [evidence],
      parentFishPath: input.parentFishPath,
    })

    const collection = config.defaultCollection || '/pages'
    const created = await ctx.database.create(
      collection,
      [{ title, parentId: pond.id }],
      { scope: 'workspace' },
    )
    const entry = created.items?.[0] ?? created.created?.[0]
    const recordId = asString(entry?.value?.id ?? entry?.id)
    if (!recordId) return { ok: false, outcome: 'error', message: '创建 /pages 鱼获页面失败' }

    const fishPath = `${collection}/${recordId}`
    await this.writePageContent(ctx.database, fishPath, markdown)

    // 精确解析这条鱼归属哪名驻岛钓手 / Agent：显式入参 > /pages 原生 createdBy.sessionId > 当前唯一活跃抛竿锁
    const pondAnglers = getPondAnglers(pond)
    const createdBy =
      entry?.value?.createdBy && typeof entry.value.createdBy === 'object'
        ? (entry.value.createdBy as { kind?: unknown; sessionId?: unknown; name?: unknown })
        : null
    const creatorAgentId = createdBy?.kind === 'agent' ? asString(createdBy.sessionId) : ''
    const creatorAgentName = createdBy?.kind === 'agent' ? asString(createdBy.name) : ''

    let resolvedAnglerId = asString(input.anglerId)
    let resolvedAgentId = asString(input.agentId) || creatorAgentId
    let resolvedAnglerName = asString(input.anglerName)

    const activePondCasts = [...rt.activeCasts.values()].filter((c) => c.pondId === pond.id && c.mode === 'cast')
    if (!resolvedAnglerId && !resolvedAgentId && activePondCasts.length === 1) {
      resolvedAnglerId = activePondCasts[0].anglerId
      resolvedAgentId = activePondCasts[0].agentId
    }

    const matchedSlot =
      (resolvedAnglerId ? pondAnglers.find((a) => a.id === resolvedAnglerId) : undefined) ??
      (resolvedAgentId ? pondAnglers.find((a) => a.agentId && a.agentId === resolvedAgentId) : undefined) ??
      (resolvedAnglerName ? pondAnglers.find((a) => a.name === resolvedAnglerName) : undefined)
    if (matchedSlot) {
      resolvedAnglerId = matchedSlot.id
      resolvedAnglerName = matchedSlot.name
      if (!resolvedAgentId && matchedSlot.agentId) resolvedAgentId = matchedSlot.agentId
    } else if (!resolvedAnglerName && creatorAgentName) {
      resolvedAnglerName = creatorAgentName
    }

    await mergeRecordTag(ctx.database, fishPath, config.fishTagId, {
      状态: FISH_STATE_LABEL.hooked,
      所属小岛: pond.id,
      鱼种: species,
      稀有度: rarity,
      斤两: 1,
      佐证数: 1,
      版本: 1,
      摘要: summary,
      来源: sourceTitle,
      来源链接: sourceUrl ?? '',
      钓手: resolvedAnglerName,
      钓手ID: resolvedAnglerId,
      Agent: resolvedAgentId,
      父鱼: input.parentFishPath ?? '',
      放生原因: '',
      投喂次数: 0,
      导出次数: 0,
      未读更新: false,
    })
    ctx.database.rememberScope?.(collection, recordId, 'workspace')

    const nextHookedCount = hookedCount + 1
    if (resolvedAnglerId) {
      for (const wsRt of this.workspaces.values()) {
        wsRt.emptyRounds.set(`${pond.id}:${resolvedAnglerId}`, 0)
      }
    }
    // 只有钓满浮标时才立刻向同岛其他钓手下发真实 cancel 停止指令并关闭续钓；
    // 排除正在执行本工具调用的钓手自身，确保它干净收到 { ok: true, outcome: 'spawned' } 停竿提示而非 mid-tool-call 自杀。
    let fullStopSent = false
    if (nextHookedCount >= pond.maxPendingHooks) {
      if (pond.autoContinue) {
        pond.autoContinue = false
        await this.persistSinglePond(ctx.database, config, pond).catch(() => undefined)
      }
      await this.stopPondAgents(ctx, pond, '已满标自动停竿', {
        excludeAgentId: resolvedAgentId || undefined,
      })
      if (resolvedAgentId) {
        this.scheduleDeferredAgentCancel(ctx, pond, resolvedAgentId, '已满标自动停竿')
      }
      fullStopSent = true
    }

    const anglerSuffix = resolvedAnglerName ? ` · 钓手：${resolvedAnglerName}` : ''
    const fullSuffix = fullStopSent
      ? `；🎉 池塘浮标已满（${nextHookedCount}/${pond.maxPendingHooks}），已向全岛钓手自动发送停止指令，请立即收竿`
      : ''
    const msg = `新鱼咬钩：「${title}」（${species}${anglerSuffix} · 落盘 ${fishPath}）${fullSuffix}`
    this.invalidateAutoCastCache()
    this.pushLog(key, { pondId: pond.id, action: 'fish-caught', sessionId: resolvedAgentId || undefined, tone: 'good', text: `🐟 ${msg}` })
    this.safeBroadcast(ctx, { reason: fullStopSent ? 'full-stop' : 'caught', pondId: pond.id, path: fishPath })
    return { ok: true, outcome: 'spawned', path: fishPath, message: msg, weight: 1, rarity, version: 1 }
  }

  /** 增量进化池塘水质（将玩家放生原因与留存偏好自动沉淀到 waterMemory）。 */
  private evolvePondWaterMemory(pond: PondConfig, fish: FishRecordView, action: FeedbackAction, reasonTag?: string, note?: string) {
    if (action === 'release') {
      const tag = (reasonTag ?? '').trim() || '低价值杂鱼'
      const existing = pond.waterMemory.antiPatterns.find((a) => a.reasonTag === tag)
      if (existing) {
        existing.hitCount += 1
        if (note?.trim()) existing.summary = note.trim()
      } else {
        pond.waterMemory.antiPatterns.unshift({
          reasonTag: tag,
          summary: note?.trim() || `如：${fish.title.slice(0, 28)}`,
          hitCount: 1,
        })
      }
      pond.waterMemory.antiPatterns.sort((a, b) => b.hitCount - a.hitCount)
      pond.waterMemory.antiPatterns = pond.waterMemory.antiPatterns.slice(0, 12)
    }

    const topAnti = pond.waterMemory.antiPatterns
      .slice(0, 3)
      .map((a) => `${a.reasonTag}(${a.hitCount}次)`)
      .join('、')

    if (action === 'keep') {
      const keepSnippet = `偏爱「${fish.species}」类带实证的发现`
      pond.waterMemory.tasteProfile = topAnti
        ? `${keepSnippet}；明确排斥 ${topAnti}。`
        : `${keepSnippet}；注重高信息密度与可落地性。`
    } else if (action === 'release' && topAnti) {
      pond.waterMemory.tasteProfile = `近期重点过滤：${topAnti}；仅保留带明确痛点或来源证据的线索。`
    }
    pond.waterMemory.lastEvolvedAt = Date.now()
  }

  /** 极简四键微操 + 外部导出统一执行器。 */
  async actOnFish(ctx: PondHostContext, input: FishActionInput, wsId = 'local'): Promise<{
    ok: boolean
    action: FeedbackAction
    message: string
    markdown?: string
    createdBait?: BaitRecord
    sessionId?: string
  }> {
    const key = this.wsKey(wsId)
    const rt = this.runtimeOf(key)
    const state = await this.readState(ctx, { autoBootstrap: true, wsId: key })
    const config = state.config
    const fish = state.fish.find((f) => f.path === input.fishPath)
    if (!fish) throw new Error(`找不到目标鱼获：${input.fishPath}`)

    const pond = config.ponds.find((p) => p.id === fish.pondId) ?? config.ponds[0]

    const recordFeedback = (extra?: { targetPondId?: string }) => {
      rt.recentFeedback.unshift({
        id: uid('fb'),
        pondId: fish.pondId,
        fishPath: fish.path,
        fishTitle: fish.title,
        action: input.action,
        reasonTag: input.reasonTag,
        note: input.note,
        targetPondId: extra?.targetPondId,
        createdAt: Date.now(),
      })
      if (rt.recentFeedback.length > 60) rt.recentFeedback.length = 60
    }

    if (input.action === 'keep') {
      await mergeRecordTag(ctx.database, fish.path, config.fishTagId, {
        状态: FISH_STATE_LABEL.kept,
        未读更新: false,
      })
      if (pond) {
        this.evolvePondWaterMemory(pond, fish, 'keep', input.reasonTag, input.note)
        const activeBait = pond.angler.activeBaitId
          ? config.baits.find((b) => b.id === pond.angler.activeBaitId)
          : null
        if (activeBait) activeBait.fishKept += 1
        await this.persistSinglePond(ctx.database, config, pond)
      }
      recordFeedback()
      this.invalidateAutoCastCache()
      const msg = `已将「${fish.title}」收入鱼篓`
      this.pushLog(key, { pondId: fish.pondId, action: 'keep', tone: 'good', text: `🧺 ${msg}` })
      this.safeBroadcast(ctx, { reason: 'keep', path: fish.path })
      return { ok: true, action: 'keep', message: msg }
    }

    if (input.action === 'release') {
      const reason = (input.reasonTag ?? '').trim() || '低价值杂鱼'
      await mergeRecordTag(ctx.database, fish.path, config.fishTagId, {
        状态: FISH_STATE_LABEL.released,
        放生原因: input.note?.trim() ? `${reason}：${input.note.trim()}` : reason,
        未读更新: false,
      })
      if (pond) {
        this.evolvePondWaterMemory(pond, fish, 'release', reason, input.note)
        await this.persistSinglePond(ctx.database, config, pond)
      }
      recordFeedback()
      this.invalidateAutoCastCache()
      const msg = `已放生「${fish.title}」（原因：${reason}），水质偏好已同步进化`
      this.pushLog(key, { pondId: fish.pondId, action: 'release', tone: 'info', text: `🌊 ${msg}` })
      this.safeBroadcast(ctx, { reason: 'release', path: fish.path })
      return { ok: true, action: 'release', message: msg }
    }

    if (input.action === 'dig_deeper') {
      const prevState: FishState = fish.state === 'diving' ? 'hooked' : fish.state
      rt.prevStateBeforeDive.set(fish.path, prevState)
      await mergeRecordTag(ctx.database, fish.path, config.fishTagId, {
        状态: FISH_STATE_LABEL.diving,
        未读更新: false,
      })

      let sessionId: string | undefined
      if (pond && ctx.database.action) {
        const pondRoster = getPondAnglers(pond)
        const ownerSlot =
          (fish.anglerId ? pondRoster.find((a) => a.id === fish.anglerId) : undefined) ??
          (fish.agentId ? pondRoster.find((a) => a.agentId === fish.agentId) : undefined)
        const angler = await this.ensurePondAnglerAgent(ctx, config, pond, key, ownerSlot)
        if (angler) {
          sessionId = angler.id
          const hint = input.note?.trim() || '补充更多独立来源证据、具体细节与落地风险评估'
          const divePrompt = [
            `【灵池垂钓 · 放回深挖（原地升级）】`,
            `原鱼路径：${fish.path}`,
            `原鱼标题：${fish.title}`,
            `当前版本：v${fish.version} · 当前斤两：${fish.weight} 斤`,
            `当前摘要：${fish.summary}`,
            `池主追问方向：${hint}`,
            '',
            `请围绕上述追问做深度检索或分析，完成后务必调用 \`pond_catch_fish\` 并传入：`,
            `- pondId: "${pond.id}"`,
            `- anglerId: "${angler.anglerId}"`,
            `- agentId: "${angler.id}"`,
            `- targetFishPath: "${fish.path}"`,
            `- userHint: ${JSON.stringify(hint)}`,
            `- title: ${JSON.stringify(fish.title)}`,
            `- summary / sourceTitle / sourceUrl / excerpt / payload（给出增量升级后的更丰富结论与新证据）`,
          ].join('\n')

          await ctx.database.action(`/agents/${angler.id}`, 'send', { text: divePrompt, wait: false })
          const diveCastKey = `${pond.id}:${angler.anglerId}`
          rt.activeCasts.set(diveCastKey, {
            pondId: pond.id,
            anglerId: angler.anglerId,
            agentId: angler.id,
            mode: 'deep_dive',
            targetFishPath: fish.path,
            note: `深潜升级「${fish.title.slice(0, 14)}」`,
            startedAt: Date.now(),
            fishCountAtStart: state.pondStats[pond.id]?.hookedCount ?? 0,
          })
        }
      }

      recordFeedback()
      this.invalidateAutoCastCache()
      const msg = sessionId
        ? `已将「${fish.title}」放回深水区，钓手正在专项深挖升级`
        : `已将「${fish.title}」标记为深潜挖掘中（绑定 Agent 后将自动派单深挖）`
      this.pushLog(key, { pondId: fish.pondId, action: 'dig_deeper', sessionId, tone: 'good', text: `🤿 ${msg}` })
      this.safeBroadcast(ctx, { reason: 'dig_deeper', path: fish.path })
      return { ok: true, action: 'dig_deeper', message: msg, sessionId }
    }

    if (input.action === 'feed_to_pond') {
      const targetPondId = input.targetPondId?.trim() || pond?.downstreamPondId || ''
      const targetPond = config.ponds.find((p) => p.id === targetPondId)
      if (!targetPond) {
        throw new Error('请先选择有效的下游目标池塘')
      }

      // 若原鱼仍在咬钩状态，顺带收入鱼篓（非破坏性流转）
      const nextFishState = fish.state === 'hooked' ? FISH_STATE_LABEL.kept : FISH_STATE_LABEL[fish.state]
      await mergeRecordTag(ctx.database, fish.path, config.fishTagId, {
        状态: nextFishState,
        投喂次数: fish.fedDownstreamCount + 1,
        未读更新: false,
      })

      const bait: BaitRecord = {
        id: uid('bait'),
        pondId: targetPond.id,
        name: `上游鱼饵：${fish.title.slice(0, 18)}`,
        kind: 'fish_ref',
        prompt: `基于上游鱼「${fish.title}」（${fish.path}）展开推进：${fish.summary}${input.note?.trim() ? `\n补充方向：${input.note.trim()}` : ''}`,
        sourceFishPath: fish.path,
        sourceFishTitle: fish.title,
        sourcePondId: fish.pondId,
        timesUsed: 0,
        fishKept: 0,
        createdAt: Date.now(),
      }
      config.baits.unshift(bait)
      targetPond.angler.activeBaitId = bait.id
      recordFeedback({ targetPondId: targetPond.id })
      await this.persistSinglePond(ctx.database, config, targetPond)

      let sessionId: string | undefined
      if (input.autoCastDownstream) {
        const castRes = await this.castLine(
          ctx,
          { pondId: targetPond.id, baitId: bait.id, manual: true, customPrompt: input.note },
          key,
        )
        sessionId = castRes.sessionId
      }

      const msg = `已将「${fish.title}」做成鱼饵投喂给「${targetPond.name}」${sessionId ? '并立刻抛竿' : ''}`
      this.pushLog(key, { pondId: targetPond.id, action: 'feed_to_pond', sessionId, tone: 'good', text: `🪱 ${msg}` })
      this.safeBroadcast(ctx, { reason: 'feed_to_pond', path: fish.path, targetPondId: targetPond.id })
      return { ok: true, action: 'feed_to_pond', message: msg, createdBait: bait, sessionId }
    }

    // === export：生成结构化 Markdown 导出文本并递增导出计数 ===
    await mergeRecordTag(ctx.database, fish.path, config.fishTagId, {
      导出次数: fish.exportedCount + 1,
    })
    recordFeedback()
    const markdown =
      fish.content ||
      buildFishMarkdown({
        title: fish.title,
        summary: fish.summary,
        species: fish.species,
        pondName: pond?.name ?? '灵池',
        payload: fish.payload,
        schemaFields: pond?.schemaFields ?? [],
        evidences: fish.evidences,
        parentFishPath: fish.parentFishPath,
      })
    this.pushLog(key, { pondId: fish.pondId, action: 'export', tone: 'info', text: `📤 已导出「${fish.title}」为 Markdown` })
    return { ok: true, action: 'export', message: `已生成「${fish.title}」Markdown 导出内容`, markdown }
  }

  /** 批量鱼获操作（批量留进鱼篓 / 批量放生并同步进化水质记忆），单次持久化和广播，适配 50 条鱼高频筛选。 */
  async batchActOnFish(
    ctx: PondHostContext,
    input: { fishPaths: string[]; action: 'keep' | 'release'; reasonTag?: string; note?: string },
    wsId = 'local',
  ): Promise<{ ok: boolean; action: 'keep' | 'release'; processed: number; message: string }> {
    const key = this.wsKey(wsId)
    const rt = this.runtimeOf(key)
    const state = await this.readState(ctx, { autoBootstrap: true, wsId: key, includeFishContent: false })
    const config = state.config
    const uniquePaths = [...new Set(input.fishPaths.map((p) => p.trim()).filter(Boolean))]
    const fishByPath = new Map(state.fish.map((f) => [f.path, f]))
    const dirtyPonds = new Map<string, PondConfig>()
    const reason = (input.reasonTag ?? '').trim() || '低价值杂鱼'
    let processed = 0

    for (const path of uniquePaths) {
      const fish = fishByPath.get(path)
      if (!fish) continue
      const pond = config.ponds.find((p) => p.id === fish.pondId) ?? config.ponds[0]
      if (input.action === 'keep') {
        await mergeRecordTag(ctx.database, fish.path, config.fishTagId, {
          状态: FISH_STATE_LABEL.kept,
          未读更新: false,
        })
        if (pond) {
          this.evolvePondWaterMemory(pond, fish, 'keep', input.reasonTag, input.note)
          dirtyPonds.set(pond.id, pond)
        }
      } else {
        await mergeRecordTag(ctx.database, fish.path, config.fishTagId, {
          状态: FISH_STATE_LABEL.released,
          放生原因: input.note?.trim() ? `${reason}：${input.note.trim()}` : reason,
          未读更新: false,
        })
        if (pond) {
          this.evolvePondWaterMemory(pond, fish, 'release', reason, input.note)
          dirtyPonds.set(pond.id, pond)
        }
      }
      rt.recentFeedback.unshift({
        id: uid('fb'),
        pondId: fish.pondId,
        fishPath: fish.path,
        fishTitle: fish.title,
        action: input.action,
        reasonTag: input.action === 'release' ? reason : input.reasonTag,
        note: input.note,
        createdAt: Date.now(),
      })
      processed += 1
    }

    if (rt.recentFeedback.length > 60) rt.recentFeedback.length = 60
    for (const pond of dirtyPonds.values()) {
      await this.persistSinglePond(ctx.database, config, pond)
    }

    const msg =
      input.action === 'keep'
        ? `已批量将 ${processed} 条鱼留进鱼篓`
        : `已批量放生 ${processed} 条鱼（原因：${reason}），水质偏好已同步进化`
    if (processed > 0) {
      this.invalidateAutoCastCache()
      this.pushLog(key, {
        pondId: [...dirtyPonds.keys()][0],
        action: `batch-${input.action}`,
        tone: input.action === 'keep' ? 'good' : 'info',
        text: `${input.action === 'keep' ? '🧺' : '🌊'} ${msg}`,
      })
      this.safeBroadcast(ctx, { reason: `batch-${input.action}`, count: processed })
    }
    return { ok: true, action: input.action, processed, message: msg }
  }

  /** 管理池塘岛上的多钓手编队（增派 / 更新 / 撤回，1~4 名）。 */
  async managePondAngler(
    ctx: PondHostContext,
    pondId: string,
    input: ManageAnglerInput,
    wsId = 'local',
  ): Promise<{ ok: boolean; anglers: PondAnglerConfig[]; message: string }> {
    const key = this.wsKey(wsId)
    const loaded = await loadPondConfig(ctx.database)
    const config = loaded.config
    const pondIdx = config.ponds.findIndex((p) => p.id === pondId)
    if (pondIdx < 0) throw new Error(`找不到池塘：${pondId}`)
    const pond = config.ponds[pondIdx]
    const roster = [...getPondAnglers(pond)]
    const maxCap = getMaxAnglersForPond(pond)

    if (input.action === 'add') {
      if (roster.length >= maxCap) {
        return {
          ok: false,
          anglers: roster,
          message: `该岛钓手席位已满（${roster.length}/${maxCap}）`,
        }
      }
      const preset = ANGLER_ROLE_PRESETS[roster.length % ANGLER_ROLE_PRESETS.length]
      const nextAngler: PondAnglerConfig = {
        id: uid(`angler-${pond.id}`),
        name: input.name?.trim() || preset.name,
        persona: input.persona?.trim() || preset.persona,
        agentId: input.agentId?.trim() || '',
        rodDepth: input.rodDepth ?? preset.rodDepth,
        autoMode: 'manual',
        intervalMinutes: 60,
        enabled: true,
        activeBaitId: null,
        hatStyle: input.hatStyle ?? preset.hatStyle,
        outfitColor: input.outfitColor ?? preset.outfitColor,
      }
      roster.push(nextAngler)
      pond.anglers = roster
      pond.angler = roster[0]
      await this.persistSinglePond(ctx.database, config, pond)

      // 同步在 /agents 创建并绑定对应的专属 Agent（allowFallback: false 确保绝不偷偷抢占用户已有闲聊 Agent）
      const syncedAgent = nextAngler.agentId
        ? null
        : await this.ensurePondAnglerAgent(ctx, config, pond, key, nextAngler, { allowFallback: false })
      await this.persistSinglePond(ctx.database, config, pond)

      this.pushLog(key, {
        pondId: pond.id,
        action: 'add-angler',
        sessionId: nextAngler.agentId || undefined,
        tone: 'good',
        text: syncedAgent
          ? `🫧 「${nextAngler.name}」登岛就位并同步创建专属 Agent「${syncedAgent.title}」（${pond.name} 现有 ${roster.length} 名钓手）`
          : `🧑‍🌾 「${nextAngler.name}」登岛就位（${pond.name} 现有 ${roster.length} 名钓手）`,
      })
      this.safeBroadcast(ctx, { reason: 'anglers', pondId: pond.id })
      return {
        ok: true,
        anglers: roster,
        message: syncedAgent
          ? `已增派钓手「${nextAngler.name}」并同步创建专属 Agent「${syncedAgent.title}」！`
          : `已增派钓手「${nextAngler.name}」登岛！`,
      }
    }

    if (input.action === 'remove') {
      if (roster.length <= 1) {
        return { ok: false, anglers: roster, message: '每座池塘至少保留 1 名主钓手' }
      }
      const targetId = input.anglerId || roster[roster.length - 1].id
      const removed = roster.find((a) => a.id === targetId)
      const nextRoster = roster.filter((a) => a.id !== targetId)
      pond.anglers = nextRoster
      pond.angler = nextRoster[0]
      await this.persistSinglePond(ctx.database, config, pond)
      this.pushLog(key, {
        pondId: pond.id,
        action: 'remove-angler',
        tone: 'info',
        text: `👋 钓手「${removed?.name ?? targetId}」已收竿离岛`,
      })
      this.safeBroadcast(ctx, { reason: 'anglers', pondId: pond.id })
      return { ok: true, anglers: nextRoster, message: `已撤回钓手「${removed?.name ?? ''}」` }
    }

    // update
    const idx = input.anglerId ? roster.findIndex((a) => a.id === input.anglerId) : 0
    if (idx < 0) throw new Error(`找不到钓手：${input.anglerId}`)
    const cur = roster[idx]
    const updatedSlot: PondAnglerConfig = {
      ...cur,
      name: input.name?.trim() || cur.name,
      persona: input.persona?.trim() || cur.persona,
      agentId: input.agentId !== undefined ? input.agentId.trim() : cur.agentId,
      hatStyle: input.hatStyle ?? cur.hatStyle,
      outfitColor: input.outfitColor ?? cur.outfitColor,
      rodDepth: input.rodDepth ?? cur.rodDepth,
    }
    roster[idx] = updatedSlot
    pond.anglers = roster
    pond.angler = roster[0]
    await this.persistSinglePond(ctx.database, config, pond)
    if (updatedSlot.agentId && (input.name !== undefined || input.persona !== undefined || input.agentId !== undefined)) {
      await this.syncAnglerAgentProfile(ctx, pond, updatedSlot)
    }
    this.safeBroadcast(ctx, { reason: 'anglers', pondId: pond.id })
    return { ok: true, anglers: roster, message: `已更新钓手「${updatedSlot.name}」设定` }
  }

  /** 管理海岛 8 格装饰插槽（摆放 / 旋转 90° / 拆除，校验成就解锁条件）。 */
  async updatePondDecoration(
    ctx: PondHostContext,
    pondId: string,
    input: UpdateDecorationInput,
    wsId = 'local',
  ): Promise<{ ok: boolean; decorations: NonNullable<PondConfig['decorations']>; message: string }> {
    const key = this.wsKey(wsId)
    const state = await this.readState(ctx, { autoBootstrap: true, wsId: key, includeFishContent: false })
    const config = state.config
    const pond = config.ponds.find((p) => p.id === pondId)
    if (!pond) throw new Error(`找不到池塘：${pondId}`)

    if (input.action === 'clear_all') {
      const prevCount = pond.decorations?.length ?? 0
      pond.decorations = []
      await this.persistSinglePond(ctx.database, config, pond)
      if (prevCount > 0) {
        this.pushLog(key, {
          pondId: pond.id,
          action: 'decor-clear-all',
          tone: 'info',
          text: `🧹 已清空「${pond.name}」全部 ${prevCount} 件海岛装饰，恢复清爽荒岛沙滩`,
        })
        this.safeBroadcast(ctx, { reason: 'decorations', pondId: pond.id })
      }
      return { ok: true, decorations: [], message: prevCount > 0 ? `已清空本岛 ${prevCount} 件装饰` : '本岛已经是空沙滩啦' }
    }

    const slotId = input.slotId?.trim() || ''
    if (!(ISLAND_DECOR_SLOT_IDS as readonly string[]).includes(slotId)) {
      throw new Error(`无效装饰插槽：${slotId}`)
    }

    const current = [...(pond.decorations ?? [])]
    const existingIdx = current.findIndex((d) => d.slotId === slotId)

    if (input.action === 'remove') {
      if (existingIdx < 0) return { ok: true, decorations: current, message: '该插槽本就为空' }
      const [removed] = current.splice(existingIdx, 1)
      pond.decorations = current
      await this.persistSinglePond(ctx.database, config, pond)
      const spec = ISLAND_DECOR_CATALOG.find((x) => x.id === removed.itemId)
      this.pushLog(key, {
        pondId: pond.id,
        action: 'decor-remove',
        tone: 'info',
        text: `🧹 已收起「${pond.name}」上的 ${spec?.name ?? removed.itemId}`,
      })
      this.safeBroadcast(ctx, { reason: 'decorations', pondId: pond.id })
      return { ok: true, decorations: current, message: `已收起 ${spec?.name ?? '装饰'}` }
    }

    if (input.action === 'rotate') {
      if (existingIdx < 0) return { ok: false, decorations: current, message: '该插槽尚未摆放道具' }
      current[existingIdx] = {
        ...current[existingIdx],
        rotation: (current[existingIdx].rotation + 1) % 4,
      }
      pond.decorations = current
      await this.persistSinglePond(ctx.database, config, pond)
      this.safeBroadcast(ctx, { reason: 'decorations', pondId: pond.id })
      return { ok: true, decorations: current, message: '已旋转朝向 90°' }
    }

    // place
    const itemId = input.itemId?.trim() || ''
    const spec = ISLAND_DECOR_CATALOG.find((x) => x.id === itemId)
    if (!spec) throw new Error(`未知海岛装饰道具：${itemId}`)
    if (!isDecorItemUnlocked(spec, state.progression)) {
      const hint = formatDecorUnlockHint(spec, state.progression)
      return { ok: false, decorations: current, message: `「${spec.name}」尚未解锁（${hint}）` }
    }

    const rotation = ((Math.round(Number(input.rotation ?? 0)) % 4) + 4) % 4
    if (existingIdx >= 0) {
      current[existingIdx] = { slotId, itemId, rotation }
    } else {
      current.push({ slotId, itemId, rotation })
    }
    pond.decorations = current
    await this.persistSinglePond(ctx.database, config, pond)
    this.pushLog(key, {
      pondId: pond.id,
      action: 'decor-place',
      tone: 'good',
      text: `🎨 已在「${pond.name}」摆上 ${spec.emoji} ${spec.name}`,
    })
    this.safeBroadcast(ctx, { reason: 'decorations', pondId: pond.id })
    return { ok: true, decorations: current, message: `已摆上 ${spec.emoji} ${spec.name}！` }
  }

  /** 一键清空指定池塘的当前待提竿鱼（归档处理，不污染水质负样本，便于改主题重开）。 */
  async clearHookedFish(ctx: PondHostContext, pondId: string, wsId = 'local'): Promise<{ cleared: number }> {
    const key = this.wsKey(wsId)
    const state = await this.readState(ctx, { autoBootstrap: true, wsId: key, includeFishContent: false })
    const targets = state.fish.filter((f) => f.pondId === pondId && (f.state === 'hooked' || f.state === 'diving'))
    for (const f of targets) {
      await mergeRecordTag(ctx.database, f.path, state.config.fishTagId, {
        状态: FISH_STATE_LABEL.archived,
        未读更新: false,
      })
    }
    if (targets.length > 0) {
      this.invalidateAutoCastCache()
      this.pushLog(key, {
        pondId,
        action: 'clear-hooked',
        tone: 'info',
        text: `🧹 已清理本池 ${targets.length} 条待提竿鱼，水面已清空`,
      })
      this.safeBroadcast(ctx, { reason: 'clear-hooked', pondId })
    }
    return { cleared: targets.length }
  }

  /** 一键体验预设：在需求池与方案池生成栩栩如生的示例鱼，打开即玩全套四键闭环。 */
  async applyStarterPreset(ctx: PondHostContext, wsId = 'local'): Promise<{ created: string[] }> {
    const key = this.wsKey(wsId)
    const booted = await this.bootstrap(ctx, key)
    const config = booted.config
    const reqPond = config.ponds.find((p) => p.id === 'pond-req' || p.templateKey === 'requirement') ?? config.ponds[0]
    const solPond = config.ponds.find((p) => p.id === 'pond-sol' || p.templateKey === 'solution') ?? config.ponds[1] ?? reqPond
    if (reqPond && !reqPond.subject.projectName && !reqPond.subject.topic) {
      reqPond.subject = {
        projectName: 'BIU 协作工作台（示例）',
        projectPath: '',
        topic: '多 Agent 协作中的人类审查与资产沉淀痛点',
        targetUsers: '同时调度多个 AI Agent 的个人开发者与产品团队',
      }
      await this.persistSinglePond(ctx.database, config, reqPond)
    }
    const created: string[] = []
    if (!reqPond) return { created }

    // 1. 需求池：两条咬钩待提的新鱼
    const hook1 = await this.catchFish(
      ctx,
      {
        pondId: reqPond.id,
        title: '多 Agent 并行干活时人类频繁被打断，缺乏统一的异步收菜队列',
        summary: '多名重度开发者反馈同时开 4 个 Agent 窗口时，审批弹窗和提问散落各处，希望像策略游戏回合一样集中处理。',
        species: '痛点鱼',
        rarity: 'rare',
        sourceTitle: 'GitHub Discussions #412',
        sourceUrl: 'https://github.com/example/agent-workflow/discussions/412',
        excerpt: '每次切回来都要在 5 个聊天框里翻找哪个 Agent 卡住了，极度消耗注意力。',
        payload: {
          targetUser: '同时调度 3+ Coding/Research Agent 的重度个人开发者',
          painPoint: '多窗口上下文切换频繁，人工审批与纠偏碎片化严重',
          workaround: '自己开便签记录每个窗口进度，靠浏览器红点来回切换',
        },
        bypassCap: true,
      },
      key,
    )
    if (hook1.path) created.push(hook1.path)

    const hook2 = await this.catchFish(
      ctx,
      {
        pondId: reqPond.id,
        title: 'Agent 探索外部信息时总是吐出换汤不换药的重复观点',
        summary: '定时运行调研 Agent 时，每天都会把之前已经看过甚至否决过的旧需求换个说法再汇报一遍。',
        species: '机会鱼',
        rarity: 'common',
        sourceTitle: 'V2EX 社区讨论',
        excerpt: '我已经把“做个 AI 摘要插件”删掉三次了，第二天定时任务又给我推一遍。',
        payload: {
          targetUser: '使用定时自动化 Agent 做竞品/需求监控的产品经理',
          painPoint: '缺少已否决样本的负反馈记忆，重复噪声消耗审查耐心',
          workaround: '手动把历史列表复制进 System Prompt，很快撑爆上下文',
        },
        bypassCap: true,
      },
      key,
    )
    if (hook2.path) created.push(hook2.path)

    // 2. 需求池：一条经多次跨源佐证长成的“鱼王”并收入鱼篓
    const king = await this.catchFish(
      ctx,
      {
        pondId: reqPond.id,
        title: '需要让 Agent 产出的半成品直接落在真实文档与任务表，而不是死在聊天记录里',
        summary: '聊天框里的好方案一旦关闭会话就难找回，用户强烈希望产出物原生就是可编辑、可追踪、可流转的结构化页面。',
        species: '痛点鱼',
        rarity: 'epic',
        sourceTitle: '用户深度访谈 #07',
        excerpt: '我每天都在把 AI 聊天里的方案手动复制到文档库和看板，人完全成了复制粘贴胶水。',
        payload: {
          targetUser: '用 AI 辅助产品设计、研发规划的知识工作者',
          painPoint: '对话流与持久化工作资产割裂，人被迫手工搬运',
          workaround: '手动复制 Markdown 粘进 Notion / Jira',
        },
        bypassCap: true,
      },
      key,
    )
    if (king.path) {
      created.push(king.path)
      await mergeRecordTag(ctx.database, king.path, config.fishTagId, {
        状态: FISH_STATE_LABEL.kept,
        斤两: 8.5,
        佐证数: 6,
        稀有度: 'legendary',
        投喂次数: 1,
      })

      // 3. 方案池：一条由上面“鱼王”派生出来的方案鱼
      const sol1 = await this.catchFish(
        ctx,
        {
          pondId: solPond.id,
          title: '以原生 /pages + 超标签作为唯一真相源，游戏画布仅作实时投影层',
          summary: '彻底放弃插件私有数据库：每座小岛与每条鱼都是真实 /pages 页面，鱼获直接作为子页面沉淀在对应小岛下。',
          species: '架构鱼',
          rarity: 'rare',
          sourceTitle: '架构推演（上游鱼王派生）',
          excerpt: '直接复用 BIU 原生 /tags 与 /pages 页面树，点击鱼卡右侧分屏直接编辑原文，零同步成本。',
          parentFishPath: king.path,
          payload: {
            approach: '小岛 = /pages + #小岛超标签；鱼获 = 小岛子页面 + #鱼获超标签',
            tradeoff: '优势是零私有表、零隐藏注释且天然多租户共享；取舍是复杂向量检索需增量引入',
            effort: 'M（2~3 天完成 Phase 1 闭环）',
          },
          bypassCap: true,
        },
        key,
      )
      if (sol1.path) created.push(sol1.path)
    }

    this.pushLog(key, {
      action: 'preset',
      tone: 'good',
      text: `✨ 已投放灵池体验预设（共 ${created.length} 条活鱼，含 1 条传说鱼王与跨池血缘示例）`,
    })
    this.safeBroadcast(ctx, { reason: 'preset' })
    return { created }
  }

  /** 挂机自动巡钓 + 未满持续续钓定时器：未触碰浮标上限时，自动把空闲钓手重新派出直到钓满！ */
  async tickAutoCast(ctx: PondHostContext): Promise<void> {
    if (this.autoTickRunning) return
    const rt = this.runtimeOf('local')
    if (this.canSkipAutoCastTick(rt)) return

    this.autoTickRunning = true
    try {
      const state = await this.readState(ctx, {
        autoBootstrap: false,
        wsId: 'local',
        includeFishContent: false,
      })
      const now = Date.now()
      for (const pond of state.config.ponds) {
        if (pond.status !== 'active') continue
        const stats = state.pondStats[pond.id]
        if (!stats || stats.needsSetup) continue

        // 若已钓满浮标，自动关闭持续续钓并向全岛仍在运行的钓手下发停止指令
        if (stats.isFull) {
          const hasBusy = stats.anglers.some((a) => a.busy)
          if (pond.autoContinue || hasBusy) {
            if (pond.autoContinue) {
              pond.autoContinue = false
              await this.persistSinglePond(ctx.database, state.config, pond).catch(() => undefined)
            }
            const cancelledCount = await this.stopPondAgents(ctx, pond, '已满标自动停竿')
            this.pushLog('local', {
              pondId: pond.id,
              action: 'auto-full-stop',
              tone: 'good',
              text: `🎉 「${pond.name}」已钓满（${stats.hookedCount}/${pond.maxPendingHooks}），已自动停竿${cancelledCount > 0 ? `并中断 ${cancelledCount} 名运行中钓手` : ''}`,
            })
            this.safeBroadcast(ctx, { reason: 'full-stop', pondId: pond.id })
          }
          continue
        }

        // 1. 持续续钓模式（用户开竿后只要还没钓满，且当前在岗人数不足以覆盖剩余浮标空位时，才唤醒空闲钓手接力）
        if (pond.autoContinue) {
          const remaining = Math.max(0, pond.maxPendingHooks - stats.hookedCount)
          const inFlightCount = stats.anglers.filter((a) => a.busy || rt.activeCasts.has(`${pond.id}:${a.id}`)).length
          const effectiveRemaining = Math.max(0, remaining - inFlightCount)
          if (effectiveRemaining <= 0) continue
          const roster = getPondAnglers(pond)
          let dispatchedHere = 0
          for (const ag of stats.anglers) {
            if (dispatchedHere >= effectiveRemaining) break
            const slotCfg = roster.find((r) => r.id === ag.id)
            if (!slotCfg?.enabled || ag.busy) continue
            const aKey = `${pond.id}:${ag.id}`
            if (rt.activeCasts.has(aKey)) continue
            if (rt.manuallyPausedAnglers.has(aKey)) continue
            if ((rt.emptyRounds.get(aKey) ?? 0) >= MAX_CONSECUTIVE_EMPTY_ROUNDS) {
              rt.stopReasons.set(aKey, '连续未发现新鱼，已自动歇息')
              continue
            }
            const lastFin = rt.lastCastFinishedAt.get(aKey) ?? 0
            if (lastFin > 0 && now - lastFin < AUTO_RECAST_COOLDOWN_MS) continue

            const res = await this.castLine(
              ctx,
              { pondId: pond.id, anglerId: ag.id, manual: false },
              'local',
            ).catch(() => null)
            if (res?.ok) dispatchedHere += 1
          }
          continue
        }

        // 2. 传统定时巡钓模式（interval）
        if (!pond.angler.enabled || pond.angler.autoMode !== 'interval') continue
        if (stats.anglerBusy) continue
        if (stats.nextCastAt && now >= stats.nextCastAt) {
          await this.castLine(ctx, { pondId: pond.id, manual: false }, 'local').catch(() => undefined)
        }
      }
    } finally {
      this.autoTickRunning = false
    }
  }

  onDatabaseChange(ctx: PondHostContext, changedPath?: string) {
    if (!changedPath || changedPath.startsWith('/pages') || changedPath.startsWith('/tags') || changedPath.startsWith('/agents')) {
      if (!changedPath || changedPath.startsWith('/pages')) {
        this.invalidatePageContentCache(ctx.database, changedPath)
      }
      if (!changedPath || changedPath.startsWith('/pages') || changedPath.startsWith('/tags')) {
        invalidatePondConfigCache(ctx.database, changedPath)
      }
      this.invalidateAutoCastCache()
      const now = Date.now()
      if (now - this.lastDbBroadcastAt < 280) return
      this.lastDbBroadcastAt = now
      this.safeBroadcast(ctx, { reason: 'db-change', path: changedPath })
    }
  }

  dispose() {
    for (const timer of this.deferredCancelTimers) {
      clearTimeout(timer)
    }
    this.deferredCancelTimers.clear()
    this.invalidatePageContentCache()
    invalidatePondConfigCache()
    this.workspaces.clear()
  }
}

export { createDefaultPondPluginConfig }
