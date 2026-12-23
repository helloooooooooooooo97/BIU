import { currentTenantScope } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import {
  normalizeHandoffMode,
  normalizeLoopIteration,
  normalizeLoopMaxIterations,
  normalizePipelineLoopMode,
  normalizePipelineWorktreeKey,
  normalizeSessionAcpConfig,
  type PipelineLoopBrief,
  type PipelineLoopIterationRecord,
  type PipelineLoopIterationStatus,
  type PipelineLoopRun,
  type PipelineLoopStatus,
  type PipelineLoopStopReason,
  type PipelineLoopTemplateNode,
} from '@biu/types/session'

const KEY_PREFIX = 'pipeline_loop:'

export interface PipelineLoopScopeOverride {
  workspaceId?: string
}

function normalizeWorkspaceKey(workspaceId: string | undefined): string {
  return String(workspaceId ?? '').trim() || 'default'
}

/** Authoritative storage key: 1 Loop state per `(workspaceId, worktreeKey)` in `collab_state`. */
export function pipelineLoopStorageKey(workspaceId: string, worktreeKey: string): string {
  return `${KEY_PREFIX}${normalizeWorkspaceKey(workspaceId)}:${normalizePipelineWorktreeKey(worktreeKey)}`
}

function storagePrefix(workspaceId: string): string {
  return `${KEY_PREFIX}${normalizeWorkspaceKey(workspaceId)}:`
}

function normalizeStatus(value: unknown): PipelineLoopStatus {
  if (value === 'running' || value === 'paused_manual' || value === 'completed' || value === 'stopped') {
    return value
  }
  return 'stopped'
}

function normalizeIterationStatus(value: unknown): PipelineLoopIterationStatus {
  if (
    value === 'running' ||
    value === 'completed' ||
    value === 'error' ||
    value === 'cancelled' ||
    value === 'stopped'
  ) {
    return value
  }
  return 'stopped'
}

function normalizeStopReason(value: unknown): PipelineLoopStopReason | undefined {
  if (
    value === 'max_iterations' ||
    value === 'converged' ||
    value === 'no_changes' ||
    value === 'node_error' ||
    value === 'node_cancelled' ||
    value === 'user_stopped'
  ) {
    return value
  }
  return undefined
}

function normalizeTemplateNode(raw: unknown): PipelineLoopTemplateNode | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const slotId = typeof rec.slotId === 'string' ? rec.slotId.trim().slice(0, 128) : ''
  if (!slotId) return null
  const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, 80) : slotId
  const dependsOnSlots = Array.isArray(rec.dependsOnSlots)
    ? [...new Set(rec.dependsOnSlots.map((x) => String(x ?? '').trim()).filter((x) => x && x !== slotId))]
    : []
  const out: PipelineLoopTemplateNode = {
    slotId,
    title: title || slotId,
    dependsOnSlots,
  }
  if (typeof rec.pipelinePrompt === 'string' && rec.pipelinePrompt.trim()) {
    out.pipelinePrompt = rec.pipelinePrompt.trim().slice(0, 16_000)
  }
  const handoffMode = normalizeHandoffMode(rec.handoffMode)
  if (handoffMode) out.handoffMode = handoffMode
  if (rec.runtime === 'native' || rec.runtime === 'acp') out.runtime = rec.runtime
  const acp = normalizeSessionAcpConfig(rec.acp)
  if (acp) {
    const { remoteSessionId: _r, syncedEventSeq: _s, ...cleanAcp } = acp
    out.acp = cleanAcp
  }
  if (rec.provider === 'deepseek' || rec.provider === 'openai' || rec.provider === 'anthropic') {
    out.provider = rec.provider
  }
  if (typeof rec.model === 'string' && rec.model.trim()) out.model = rec.model.trim()
  if (typeof rec.templateId === 'string' && rec.templateId.trim()) out.templateId = rec.templateId.trim().slice(0, 128)
  if (
    rec.agentMode === 'standard' ||
    rec.agentMode === 'minimal' ||
    rec.agentMode === 'file' ||
    rec.agentMode === 'plan'
  ) {
    out.agentMode = rec.agentMode
  }
  if (typeof rec.systemPrompt === 'string') out.systemPrompt = rec.systemPrompt
  if (Array.isArray(rec.skills)) {
    out.skills = [...new Set(rec.skills.map((s) => String(s ?? '').trim()).filter(Boolean))].slice(0, 64)
  }
  if (Array.isArray(rec.tools)) {
    out.tools = [...new Set(rec.tools.map((s) => String(s ?? '').trim()).filter(Boolean))].slice(0, 128)
  }
  if (Array.isArray(rec.extraTools)) {
    out.extraTools = [...new Set(rec.extraTools.map((s) => String(s ?? '').trim()).filter(Boolean))]
  }
  if (typeof rec.maxSteps === 'number' && Number.isFinite(rec.maxSteps) && rec.maxSteps > 0) {
    out.maxSteps = Math.floor(rec.maxSteps)
  }
  if (
    typeof rec.autoCompactInputTokens === 'number' &&
    Number.isFinite(rec.autoCompactInputTokens) &&
    rec.autoCompactInputTokens > 0
  ) {
    out.autoCompactInputTokens = Math.floor(rec.autoCompactInputTokens)
  }
  if (rec.locale === 'zh-CN' || rec.locale === 'en-US') out.locale = rec.locale
  return out
}

function normalizeIterationRecord(raw: unknown): PipelineLoopIterationRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const iteration = normalizeLoopIteration(rec.iteration)
  if (iteration === undefined) return null
  const nodeIds = Array.isArray(rec.nodeIds)
    ? [...new Set(rec.nodeIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
    : []
  const rootAgentId =
    (typeof rec.rootAgentId === 'string' ? rec.rootAgentId.trim() : '') || nodeIds[0] || ''
  if (!rootAgentId) return null
  const slotToAgentId: Record<string, string> = {}
  if (rec.slotToAgentId && typeof rec.slotToAgentId === 'object' && !Array.isArray(rec.slotToAgentId)) {
    for (const [k, v] of Object.entries(rec.slotToAgentId as Record<string, unknown>)) {
      const slot = String(k).trim()
      const aid = String(v ?? '').trim()
      if (slot && aid) slotToAgentId[slot] = aid
    }
  }
  const startedAt =
    typeof rec.startedAt === 'number' && Number.isFinite(rec.startedAt) && rec.startedAt > 0
      ? Math.floor(rec.startedAt)
      : Date.now()
  const out: PipelineLoopIterationRecord = {
    iteration,
    status: normalizeIterationStatus(rec.status),
    rootAgentId,
    nodeIds: nodeIds.length ? nodeIds : [rootAgentId],
    slotToAgentId,
    startedAt,
  }
  if (typeof rec.endedAt === 'number' && Number.isFinite(rec.endedAt) && rec.endedAt > 0) {
    out.endedAt = Math.floor(rec.endedAt)
  }
  if (typeof rec.startGitFingerprint === 'string' && rec.startGitFingerprint.trim()) {
    out.startGitFingerprint = rec.startGitFingerprint.trim()
  }
  if (typeof rec.endGitFingerprint === 'string' && rec.endGitFingerprint.trim()) {
    out.endGitFingerprint = rec.endGitFingerprint.trim()
  }
  if (typeof rec.noCodeChange === 'boolean') out.noCodeChange = rec.noCodeChange
  if (typeof rec.convergedSignal === 'boolean') out.convergedSignal = rec.convergedSignal
  if (typeof rec.ledgerSummary === 'string' && rec.ledgerSummary.trim()) {
    out.ledgerSummary = rec.ledgerSummary.trim().slice(0, 1200)
  }
  const stopReason = normalizeStopReason(rec.stopReason)
  if (stopReason) out.stopReason = stopReason
  return out
}

export function normalizePipelineLoopRun(raw: unknown, fallbackWorkspaceId: string): PipelineLoopRun | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const loopRunId = typeof rec.loopRunId === 'string' ? rec.loopRunId.trim().slice(0, 128) : ''
  if (!loopRunId) return null
  const workspaceId = normalizeWorkspaceKey(
    typeof rec.workspaceId === 'string' ? rec.workspaceId : fallbackWorkspaceId,
  )
  const worktreeKey = normalizePipelineWorktreeKey(
    typeof rec.worktreeKey === 'string' ? rec.worktreeKey : undefined,
  )
  const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim().slice(0, 80) : loopRunId
  const templateNodes = Array.isArray(rec.templateNodes)
    ? rec.templateNodes.map(normalizeTemplateNode).filter((n): n is PipelineLoopTemplateNode => Boolean(n))
    : []
  const iterations = Array.isArray(rec.iterations)
    ? rec.iterations
        .map(normalizeIterationRecord)
        .filter((it): it is PipelineLoopIterationRecord => Boolean(it))
        .sort((a, b) => a.iteration - b.iteration)
    : []
  const maxIterations = normalizeLoopMaxIterations(rec.maxIterations)
  const currentIteration =
    normalizeLoopIteration(rec.currentIteration) ??
    (iterations.length ? iterations[iterations.length - 1]!.iteration : 1)
  const createdAt =
    typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) && rec.createdAt > 0
      ? Math.floor(rec.createdAt)
      : Date.now()
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
      ? Math.floor(rec.updatedAt)
      : createdAt
  const stopReason = normalizeStopReason(rec.stopReason)
  return {
    loopRunId,
    workspaceId,
    worktreeKey,
    ...(typeof rec.worktreePath === 'string' && rec.worktreePath.trim()
      ? { worktreePath: rec.worktreePath.trim() }
      : {}),
    title,
    status: normalizeStatus(rec.status),
    ...(stopReason ? { stopReason } : {}),
    loopMode: normalizePipelineLoopMode(rec.loopMode) ?? 'manual',
    maxIterations,
    stopOnNoChange: rec.stopOnNoChange !== false,
    currentIteration,
    seedPrompt: typeof rec.seedPrompt === 'string' ? rec.seedPrompt.trim().slice(0, 16_000) : '',
    templateNodes,
    iterations,
    ...(typeof rec.accountId === 'string' && rec.accountId.trim()
      ? { accountId: rec.accountId.trim() }
      : {}),
    createdAt,
    updatedAt,
  }
}

export function toPipelineLoopBrief(run: PipelineLoopRun, iteration?: number): PipelineLoopBrief {
  return {
    loopRunId: run.loopRunId,
    iteration: iteration ?? run.currentIteration,
    maxIterations: run.maxIterations,
    loopMode: run.loopMode,
    status: run.status,
    currentIteration: run.currentIteration,
    ...(run.stopReason ? { stopReason: run.stopReason } : {}),
  }
}

/**
 * Authoritative Loop state store backed by `collab_state` (with in-memory fallback).
 * Strictly stores 1 authoritative Loop record per `(workspaceId, worktreeKey)` under
 * key `pipeline_loop:<workspaceId>:<worktreeKey>`, with an O(1) secondary `loopRunId` index.
 */
export class PipelineLoopStore {
  private sqlDriver: SqlDriverPort | null = null
  private ownsDriver = false
  private workspaceResolver: (() => string) | null = null
  private memory = new Map<string, PipelineLoopRun>()
  private cacheByWorktree = new Map<string, Map<string, PipelineLoopRun>>()
  private idToWorktree = new Map<string, Map<string, string>>()
  private hydratedWorkspaces = new Set<string>()

  constructor(driver?: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    if (driver) {
      this.attachSqlDriver(driver, opts)
    }
  }

  setWorkspaceResolver(resolver: (() => string) | null) {
    this.workspaceResolver = resolver
  }

  attachSqlDriver(driver: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    if (this.sqlDriver === driver) {
      if (opts?.ownsDriver !== undefined) this.ownsDriver = Boolean(driver && opts.ownsDriver)
      return this
    }
    const prev = this.sqlDriver
    const owned = this.ownsDriver
    this.sqlDriver = driver
    this.ownsDriver = Boolean(driver && opts?.ownsDriver)
    this.cacheByWorktree.clear()
    this.idToWorktree.clear()
    this.hydratedWorkspaces.clear()
    if (prev && owned) {
      void prev.close().catch(() => undefined)
    }
    return this
  }

  sqlDriverPort(): SqlDriverPort | null {
    return this.sqlDriver
  }

  resolveWorkspaceId(override?: PipelineLoopScopeOverride): string {
    const scope = currentTenantScope()
    const rawWs =
      (override?.workspaceId ?? '').trim() ||
      scope.workspaceId ||
      (this.workspaceResolver?.() ?? '').trim()
    return normalizeWorkspaceKey(rawWs)
  }

  private driverFor(workspaceId: string): SqlDriverPort | null {
    if (!this.sqlDriver) return null
    const rawWs = workspaceId === 'default' ? '' : workspaceId
    if (rawWs && typeof this.sqlDriver.forWorkspace === 'function') {
      return this.sqlDriver.forWorkspace(rawWs)
    }
    return this.sqlDriver
  }

  private workspaceMap(workspaceId: string): Map<string, PipelineLoopRun> {
    let map = this.cacheByWorktree.get(workspaceId)
    if (!map) {
      map = new Map<string, PipelineLoopRun>()
      this.cacheByWorktree.set(workspaceId, map)
    }
    return map
  }

  private idIndex(workspaceId: string): Map<string, string> {
    let idx = this.idToWorktree.get(workspaceId)
    if (!idx) {
      idx = new Map<string, string>()
      this.idToWorktree.set(workspaceId, idx)
    }
    return idx
  }

  private setCached(workspaceId: string, run: PipelineLoopRun) {
    const wtKey = normalizePipelineWorktreeKey(run.worktreeKey)
    const wsMap = this.workspaceMap(workspaceId)
    const idx = this.idIndex(workspaceId)
    const prev = wsMap.get(wtKey)
    if (prev && prev.loopRunId !== run.loopRunId) {
      idx.delete(prev.loopRunId)
    }
    wsMap.set(wtKey, structuredClone(run))
    idx.set(run.loopRunId, wtKey)
  }

  private deleteCachedByWorktree(workspaceId: string, worktreeKey: string) {
    const wtKey = normalizePipelineWorktreeKey(worktreeKey)
    const wsMap = this.cacheByWorktree.get(workspaceId)
    const prev = wsMap?.get(wtKey)
    if (prev) {
      this.idToWorktree.get(workspaceId)?.delete(prev.loopRunId)
      wsMap?.delete(wtKey)
    }
  }

  private async readAllFromStorageAsync(workspaceId: string): Promise<PipelineLoopRun[]> {
    const prefix = storagePrefix(workspaceId)
    const driver = this.driverFor(workspaceId)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        const pattern = `${prefix.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
        const rows = await queryNativeOrFallback<{ key: string; value: string }>(
          driver,
          `SELECT key, value FROM collab_state WHERE key LIKE ${p.add(pattern)} ESCAPE '\\'`,
          p.params,
        )
        const out: PipelineLoopRun[] = []
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.value) as unknown
            const run = normalizePipelineLoopRun(parsed, workspaceId)
            if (run && run.workspaceId === workspaceId) out.push(run)
          } catch {
            /* skip corrupt row */
          }
        }
        return out
      } catch {
        // Fall through to memory map in minimal test drivers without collab_state
      }
    }
    const out: PipelineLoopRun[] = []
    for (const [k, run] of this.memory.entries()) {
      if (k.startsWith(prefix)) out.push(structuredClone(run))
    }
    return out
  }

  private async readOneByWorktreeFromStorageAsync(
    workspaceId: string,
    worktreeKey: string,
  ): Promise<PipelineLoopRun | null> {
    const key = pipelineLoopStorageKey(workspaceId, worktreeKey)
    const driver = this.driverFor(workspaceId)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        const row = await queryOneNativeOrFallback<{ value: string }>(
          driver,
          `SELECT value FROM collab_state WHERE key = ${p.add(key)}`,
          p.params,
        )
        if (!row) return null
        return normalizePipelineLoopRun(JSON.parse(row.value) as unknown, workspaceId)
      } catch {
        // Fall through to memory map
      }
    }
    const hit = this.memory.get(key)
    return hit ? structuredClone(hit) : null
  }

  isHydrated(override?: PipelineLoopScopeOverride): boolean {
    const ws = this.resolveWorkspaceId(override)
    return this.hydratedWorkspaces.has(ws)
  }

  async hydrateAsync(override?: PipelineLoopScopeOverride): Promise<PipelineLoopRun[]> {
    const ws = this.resolveWorkspaceId(override)
    const rows = await this.readAllFromStorageAsync(ws)
    const wsMap = this.workspaceMap(ws)
    const idx = this.idIndex(ws)
    wsMap.clear()
    idx.clear()
    for (const run of rows) {
      const wtKey = normalizePipelineWorktreeKey(run.worktreeKey)
      wsMap.set(wtKey, structuredClone(run))
      idx.set(run.loopRunId, wtKey)
    }
    this.hydratedWorkspaces.add(ws)
    return rows.sort((a, b) => b.updatedAt - a.updatedAt || a.loopRunId.localeCompare(b.loopRunId))
  }

  peekByWorktree(worktreeKey: string, override?: PipelineLoopScopeOverride): PipelineLoopRun | null {
    const wtKey = normalizePipelineWorktreeKey(worktreeKey)
    const ws = this.resolveWorkspaceId(override)
    const hit = this.cacheByWorktree.get(ws)?.get(wtKey)
    return hit ? structuredClone(hit) : null
  }

  peek(loopRunId: string, override?: PipelineLoopScopeOverride): PipelineLoopRun | null {
    const id = loopRunId.trim()
    if (!id) return null
    const ws = this.resolveWorkspaceId(override)
    const wtKey = this.idToWorktree.get(ws)?.get(id)
    if (!wtKey) return null
    const hit = this.cacheByWorktree.get(ws)?.get(wtKey)
    return hit && hit.loopRunId === id ? structuredClone(hit) : null
  }

  peekBriefByWorktree(
    worktreeKey: string,
    iteration?: number,
    override?: PipelineLoopScopeOverride,
  ): PipelineLoopBrief | null {
    const wtKey = normalizePipelineWorktreeKey(worktreeKey)
    const ws = this.resolveWorkspaceId(override)
    const hit = this.cacheByWorktree.get(ws)?.get(wtKey)
    return hit ? toPipelineLoopBrief(hit, iteration) : null
  }

  peekBrief(
    loopRunId: string,
    iteration?: number,
    override?: PipelineLoopScopeOverride,
  ): PipelineLoopBrief | null {
    const id = loopRunId.trim()
    if (!id) return null
    const ws = this.resolveWorkspaceId(override)
    const wtKey = this.idToWorktree.get(ws)?.get(id)
    if (!wtKey) return null
    const hit = this.cacheByWorktree.get(ws)?.get(wtKey)
    return hit && hit.loopRunId === id ? toPipelineLoopBrief(hit, iteration) : null
  }

  async getByWorktreeAsync(
    worktreeKey: string,
    override?: PipelineLoopScopeOverride,
  ): Promise<PipelineLoopRun | null> {
    const wtKey = normalizePipelineWorktreeKey(worktreeKey)
    const ws = this.resolveWorkspaceId(override)
    const cached = this.cacheByWorktree.get(ws)?.get(wtKey)
    if (cached && this.hydratedWorkspaces.has(ws)) {
      return structuredClone(cached)
    }
    const fromStorage = await this.readOneByWorktreeFromStorageAsync(ws, wtKey)
    if (fromStorage) {
      this.setCached(ws, fromStorage)
      return structuredClone(fromStorage)
    }
    return cached ? structuredClone(cached) : null
  }

  async getAsync(loopRunId: string, override?: PipelineLoopScopeOverride): Promise<PipelineLoopRun | null> {
    const id = loopRunId.trim()
    if (!id) return null
    const ws = this.resolveWorkspaceId(override)
    const wtKey = this.idToWorktree.get(ws)?.get(id)
    if (wtKey) {
      const hit = await this.getByWorktreeAsync(wtKey, { workspaceId: ws })
      if (hit && hit.loopRunId === id) return hit
    }
    if (!this.hydratedWorkspaces.has(ws)) {
      await this.hydrateAsync({ workspaceId: ws })
      const hydratedKey = this.idToWorktree.get(ws)?.get(id)
      if (hydratedKey) {
        const hit = this.cacheByWorktree.get(ws)?.get(hydratedKey)
        if (hit && hit.loopRunId === id) return structuredClone(hit)
      }
    }
    return null
  }

  async listAsync(override?: PipelineLoopScopeOverride): Promise<PipelineLoopRun[]> {
    const ws = this.resolveWorkspaceId(override)
    if (!this.hydratedWorkspaces.has(ws)) {
      return this.hydrateAsync({ workspaceId: ws })
    }
    const rows = [...(this.cacheByWorktree.get(ws)?.values() ?? [])].map((run) => structuredClone(run))
    rows.sort((a, b) => b.updatedAt - a.updatedAt || a.loopRunId.localeCompare(b.loopRunId))
    return rows
  }

  async saveAsync(run: PipelineLoopRun, override?: PipelineLoopScopeOverride): Promise<PipelineLoopRun> {
    const ws = normalizeWorkspaceKey(override?.workspaceId ?? run.workspaceId ?? this.resolveWorkspaceId())
    const normalized = normalizePipelineLoopRun({ ...run, workspaceId: ws }, ws)
    if (!normalized) {
      throw new Error(`invalid pipeline loop run: ${run.loopRunId}`)
    }
    const key = pipelineLoopStorageKey(ws, normalized.worktreeKey)
    const driver = this.driverFor(ws)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `INSERT INTO collab_state (key, value) VALUES (${p.add(key)}, ${p.add(JSON.stringify(normalized))})
           ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`,
          p.params,
        )
        this.setCached(ws, normalized)
        return structuredClone(normalized)
      } catch {
        // Fall through to memory map
      }
    }
    this.memory.set(key, structuredClone(normalized))
    this.setCached(ws, normalized)
    return structuredClone(normalized)
  }

  async deleteByWorktreeAsync(
    worktreeKey: string,
    override?: PipelineLoopScopeOverride,
  ): Promise<boolean> {
    const wtKey = normalizePipelineWorktreeKey(worktreeKey)
    const ws = this.resolveWorkspaceId(override)
    const key = pipelineLoopStorageKey(ws, wtKey)
    this.deleteCachedByWorktree(ws, wtKey)
    const existedMem = this.memory.delete(key)
    const driver = this.driverFor(ws)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `DELETE FROM collab_state WHERE key = ${p.add(key)}`,
          p.params,
        )
        return true
      } catch {
        /* ignore */
      }
    }
    return existedMem
  }

  async deleteAsync(loopRunId: string, override?: PipelineLoopScopeOverride): Promise<boolean> {
    const id = loopRunId.trim()
    if (!id) return false
    const ws = this.resolveWorkspaceId(override)
    const existing = await this.getAsync(id, { workspaceId: ws })
    if (!existing) return false
    return this.deleteByWorktreeAsync(existing.worktreeKey, { workspaceId: ws })
  }

  async purgeWorkspaceAsync(workspaceId: string): Promise<void> {
    const ws = normalizeWorkspaceKey(workspaceId)
    const prefix = storagePrefix(ws)
    this.cacheByWorktree.delete(ws)
    this.idToWorktree.delete(ws)
    this.hydratedWorkspaces.delete(ws)
    for (const key of [...this.memory.keys()]) {
      if (key.startsWith(prefix)) this.memory.delete(key)
    }
    const driver = this.driverFor(ws)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        const pattern = `${prefix.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
        await executeNativeOrFallback(
          driver,
          `DELETE FROM collab_state WHERE key LIKE ${p.add(pattern)} ESCAPE '\\'`,
          p.params,
        )
      } catch {
        /* ignore */
      }
    }
  }

  dispose() {
    const prev = this.sqlDriver
    const owned = this.ownsDriver
    this.sqlDriver = null
    this.ownsDriver = false
    this.memory.clear()
    this.cacheByWorktree.clear()
    this.idToWorktree.clear()
    this.hydratedWorkspaces.clear()
    if (prev && owned) {
      void prev.close().catch(() => undefined)
    }
  }
}
