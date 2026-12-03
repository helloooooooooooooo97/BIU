/** 研发知识图谱引擎：解析 5 张 BIU 原生超标签（#产品 / #设计 / #开发 / #测试 / #项目，兼容旧版标签），归一化 ref / multi-ref 关系边、传播阻塞状态并聚合父子容器子 Page。 */
import {
  BUILDING_STYLE_BY_LABEL,
  DEFAULT_INCIDENT_STATES,
  DEFAULT_MILESTONE_STATES,
  DEFAULT_WORK_STATES,
  DISTRICT_COLOR_BY_LABEL,
  TILE_COLOR_BY_LABEL,
  WONDER_STYLE_BY_LABEL,
  type BuildingStyleKey,
  type CivConfig,
  type DistrictColorKey,
  type GateTrend,
  type QualityGateTelemetry,
  type RdChildPage,
  type RdEdge,
  type RdEdgeKind,
  type RdNode,
  type RdNodeKind,
  type RdPriority,
  type RdStage,
  type TileColorKey,
  type WonderStyleKey,
} from '../shared/types.ts'
import type { DbRecordLike } from './db-types.ts'

export const MAX_GATE_HISTORY = 8

const FALLBACK_DISTRICT_COLORS: readonly DistrictColorKey[] = ['cobalt', 'emerald', 'ochre', 'plum']

const KIND_PRIORITY: Record<RdNodeKind, number> = {
  incident: 5,
  work_item: 4,
  quality_gate: 3,
  milestone: 2,
  domain: 1,
}

export type RecordTagPayload = {
  tags: string[]
  values: Record<string, Record<string, unknown>>
}

export type RawTaggedRecord = {
  collection: string
  recordId: string
  id: string
  title: string
  tagId: string
  kind: RdNodeKind
  values: Record<string, unknown>
}

export type CompileGraphOptions = {
  config: CivConfig
  busyNodePaths?: ReadonlySet<string>
  busyAgentIds?: ReadonlySet<string>
  gateHistory?: ReadonlyMap<string, number[]>
}

export type CompiledRdGraph = {
  nodes: RdNode[]
  edges: RdEdge[]
}

export function asString(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim()
  if (raw === null || raw === undefined) return ''
  return String(raw).trim()
}

export function asNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const num = Number(raw)
  return Number.isFinite(num) ? num : null
}

export function asBoolean(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw
  if (raw === 'true' || raw === '1' || raw === 1) return true
  if (raw === 'false' || raw === '0' || raw === 0) return false
  return null
}

function parseTimestamp(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric)) return numeric
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function formatDateField(raw: unknown): string | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined
  if (typeof raw === 'string') return raw.trim() || undefined
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return new Date(raw).toISOString().slice(0, 10)
  }
  return undefined
}

export function normalizeRecordTag(raw: unknown): RecordTagPayload {
  if (!raw || typeof raw !== 'object') return { tags: [], values: {} }
  const rec = raw as { tags?: unknown; values?: unknown }
  const tags = Array.isArray(rec.tags)
    ? [...new Set(rec.tags.map((item) => String(item ?? '').trim()).filter(Boolean))]
    : []
  const values: Record<string, Record<string, unknown>> = {}
  if (rec.values && typeof rec.values === 'object') {
    for (const [tagId, map] of Object.entries(rec.values as Record<string, unknown>)) {
      if (map && typeof map === 'object') {
        values[tagId] = { ...(map as Record<string, unknown>) }
      }
    }
  }
  return { tags, values }
}

export function extractTagValues(row: DbRecordLike, tagId: string): Record<string, unknown> {
  const tagPayload = normalizeRecordTag(row.tag)
  const fromTag = tagPayload.values[tagId] ?? {}
  const merged: Record<string, unknown> = { ...fromTag }
  const skip = new Set([
    'id',
    'title',
    'table',
    'tablePath',
    'sourceId',
    'tagId',
    'tag',
    'createdAt',
    'updatedAt',
    'emoji',
    'icon',
  ])
  const tagColPrefix = `tag::${tagId}::`
  for (const [key, val] of Object.entries(row)) {
    if (skip.has(key) || val === undefined) continue
    if (key.startsWith(tagColPrefix)) {
      const stripped = key.slice(tagColPrefix.length)
      if (stripped && !(stripped in merged)) merged[stripped] = val
      continue
    }
    if (!key.startsWith('tag::') && !(key in merged)) {
      merged[key] = val
    }
  }
  return merged
}

export function appendGateHistory(
  existing: readonly number[] | undefined,
  value: number,
  limit = MAX_GATE_HISTORY,
): number[] {
  const base = Array.isArray(existing) ? existing.filter((n) => Number.isFinite(n)) : []
  if (!Number.isFinite(value)) return base.slice(-limit)
  return [...base, value].slice(-limit)
}

export function computeGateTrend(history: readonly number[] | undefined): GateTrend {
  if (!Array.isArray(history) || history.length < 2) return 'flat'
  const prev = history[history.length - 2]!
  const curr = history[history.length - 1]!
  if (!Number.isFinite(prev) || !Number.isFinite(curr)) return 'flat'
  const delta = curr - prev
  if (Math.abs(delta) <= 1e-6) return 'flat'
  return delta > 0 ? 'up' : 'down'
}

export function parseTaggedRows(
  rows: readonly DbRecordLike[],
  tagId: string,
  kind: RdNodeKind,
  fallbackCollection = '/pages',
): RawTaggedRecord[] {
  const out: RawTaggedRecord[] = []
  for (const row of rows) {
    let collection = asString(row.tablePath)
    let recordId = asString(row.sourceId)
    if (!collection || !recordId) {
      const rawId = asString(row.id)
      const sep = rawId.indexOf('::')
      if (sep > 0) {
        collection = collection || `/${rawId.slice(0, sep).replace(/^\/+/, '')}`
        recordId = recordId || rawId.slice(sep + 2).trim()
      } else if (rawId) {
        collection = collection || (fallbackCollection.startsWith('/') ? fallbackCollection : `/${fallbackCollection}`)
        recordId = recordId || rawId
      }
    }
    if (!collection || !recordId) continue
    const cleanCollection = collection.startsWith('/') ? collection : `/${collection}`
    const id = `${cleanCollection}/${recordId}`
    const title = asString(row.title) || recordId
    const values = extractTagValues(row, tagId)
    out.push({
      collection: cleanCollection,
      recordId,
      id,
      title,
      tagId,
      kind,
      values,
    })
  }
  return out
}

function parsePriority(raw: unknown, fallback: RdPriority): RdPriority {
  const s = asString(raw).toUpperCase()
  if (s === 'P0' || s === '高' || s === 'HIGH' || s === 'CRITICAL') return 'P0'
  if (s === 'P1' || s === '中' || s === 'MEDIUM') return 'P1'
  if (s === 'P2' || s === '低' || s === 'LOW') return 'P2'
  return fallback
}

function clampProgress(raw: number | null, fallback: number): number {
  if (raw === null) return fallback
  const normalized = raw > 1 ? raw / 100 : raw
  return Math.max(0, Math.min(1, normalized))
}

function parseWorkStage(status: string, progressRaw: number | null): { stage: RdStage; progress: number } {
  const s = status.trim()
  if (s === '阻塞' || s.toLowerCase() === 'blocked') {
    return { stage: 'blocked', progress: clampProgress(progressRaw, 0.35) }
  }
  if (s === DEFAULT_WORK_STATES.done || s.toLowerCase() === 'done' || s === '已完成' || s === '已解决') {
    return { stage: 'done', progress: 1 }
  }
  if (s === DEFAULT_WORK_STATES.verifying || s.toLowerCase() === 'verifying') {
    return { stage: 'verifying', progress: clampProgress(progressRaw, 0.85) }
  }
  if (s === DEFAULT_WORK_STATES.active || s.toLowerCase() === 'active' || s === '进行中' || s === '修复中') {
    return { stage: 'active', progress: clampProgress(progressRaw, 0.5) }
  }
  if (!s || s === DEFAULT_WORK_STATES.backlog || s === '待开始' || s.toLowerCase() === 'backlog') {
    return { stage: 'backlog', progress: clampProgress(progressRaw, 0.1) }
  }
  return { stage: 'active', progress: clampProgress(progressRaw, 0.4) }
}

function parseIncidentStage(status: string): { stage: RdStage; progress: number } {
  const s = status.trim()
  if (s === '阻塞' || s.toLowerCase() === 'blocked') {
    return { stage: 'blocked', progress: 0.35 }
  }
  if (s === DEFAULT_INCIDENT_STATES.done || s.toLowerCase() === 'done' || s === '已完成' || s === '已关闭') {
    return { stage: 'done', progress: 1 }
  }
  if (s === DEFAULT_INCIDENT_STATES.verifying || s.toLowerCase() === 'verifying') {
    return { stage: 'verifying', progress: 0.85 }
  }
  if (s === DEFAULT_INCIDENT_STATES.active || s.toLowerCase() === 'active' || s === '进行中') {
    return { stage: 'active', progress: 0.5 }
  }
  if (!s || s === DEFAULT_INCIDENT_STATES.backlog || s === '待开始' || s.toLowerCase() === 'backlog') {
    return { stage: 'backlog', progress: 0.15 }
  }
  return { stage: 'active', progress: 0.4 }
}

function parseMilestoneStage(status: string, progressRaw: number | null): { stage: RdStage; progress: number } {
  const s = status.trim()
  if (s === '阻塞' || s.toLowerCase() === 'blocked') {
    return { stage: 'blocked', progress: clampProgress(progressRaw, 0.35) }
  }
  if (s === DEFAULT_MILESTONE_STATES.done || s.toLowerCase() === 'done' || s === '已完成' || s === '已落成') {
    return { stage: 'done', progress: 1 }
  }
  if (s === '待验收' || s.toLowerCase() === 'verifying') {
    return { stage: 'verifying', progress: clampProgress(progressRaw, 0.85) }
  }
  if (s === DEFAULT_MILESTONE_STATES.backlog || s === '待开始' || s.toLowerCase() === 'backlog') {
    return { stage: 'backlog', progress: clampProgress(progressRaw, 0) }
  }
  return { stage: 'active', progress: clampProgress(progressRaw, 0) }
}

function readGateTelemetry(values: Record<string, unknown>, history?: readonly number[]): QualityGateTelemetry {
  const baseline = asNumber(values['基线值'])
  const latestFromVal = asNumber(values['最新值'])
  const threshold = asNumber(values['指标阈值']) ?? asNumber(values['阈值'])
  const explicitPassed = asBoolean(values['是否达标'])
  const latestResult = asString(values['最新结果'])
  const readings =
    Array.isArray(history) && history.length > 0
      ? [...history]
      : latestFromVal !== null
        ? [latestFromVal]
        : []
  const latest = latestFromVal ?? (readings.length > 0 ? readings[readings.length - 1]! : null)
  const passed =
    explicitPassed !== null
      ? explicitPassed
      : latestResult === '通过'
        ? true
        : latestResult === '失败'
          ? false
          : latest !== null && threshold !== null && threshold > 0
            ? latest <= threshold
            : null
  return {
    metric: asString(values['指标名']) || '耗时(ms)',
    command: asString(values['校验命令']) || asString(values['执行命令']),
    baseline,
    latest,
    threshold,
    passed,
    lastRunAt: parseTimestamp(values['上次运行']),
    history: readings,
    trend: computeGateTrend(readings),
  }
}

function extractRawRefToken(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim()
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    return asString(obj.path) || asString(obj.id) || asString(obj.recordId) || asString(obj.value)
  }
  return ''
}

function extractRawRefTokens(raw: unknown): string[] {
  if (raw === null || raw === undefined || raw === '') return []
  if (Array.isArray(raw)) {
    const out: string[] = []
    for (const item of raw) {
      const token = extractRawRefToken(item)
      if (token) out.push(token)
    }
    return out
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return extractRawRefTokens(parsed)
      } catch {
        /* fall back to delimiter split */
      }
    }
    if (trimmed.includes(',') || trimmed.includes('\n')) {
      return trimmed
        .split(/[,\n]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    }
    return [trimmed]
  }
  const single = extractRawRefToken(raw)
  return single ? [single] : []
}

function extractPersonValue(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.trim() || undefined
  if (Array.isArray(raw)) {
    const first = raw.map((item) => extractPersonValue(item)).find(Boolean)
    return first
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    return asString(obj.name) || asString(obj.title) || asString(obj.id) || undefined
  }
  return undefined
}

export function compileRdGraph(
  records: readonly RawTaggedRecord[],
  options: CompileGraphOptions,
): CompiledRdGraph {
  const deduped = new Map<string, RawTaggedRecord>()
  for (const rec of records) {
    const existing = deduped.get(rec.id)
    if (!existing || KIND_PRIORITY[rec.kind] > KIND_PRIORITY[existing.kind]) {
      deduped.set(rec.id, rec)
    }
  }

  const orderedRecords = [...deduped.values()].sort((a, b) => a.id.localeCompare(b.id))
  const nodes: RdNode[] = []
  const nodeById = new Map<string, RdNode>()
  const nodeByRecordId = new Map<string, RdNode>()
  const nodeByStampId = new Map<string, RdNode>()
  const rawValuesById = new Map<string, Record<string, unknown>>()

  let domainIndex = 0
  const maxRetries = Math.max(1, options.config.safety.maxRetries)

  for (const rec of orderedRecords) {
    const { id, recordId, collection, tagId, kind, title, values } = rec
    rawValuesById.set(id, values)

    const sessionId = asString(values['关联会话']) || undefined
    const busy = Boolean(
      options.busyNodePaths?.has(id) || (sessionId && options.busyAgentIds?.has(sessionId)),
    )
    const rawBuildingStyle = asString(values['建筑样式'])
    const buildingStyle: BuildingStyleKey | undefined = rawBuildingStyle
      ? BUILDING_STYLE_BY_LABEL[rawBuildingStyle]
      : undefined
    const rawTileColor = asString(values['地块颜色'])
    const parsedTileColor: TileColorKey | undefined = rawTileColor
      ? TILE_COLOR_BY_LABEL[rawTileColor]
      : undefined
    const tileColor: TileColorKey | undefined =
      parsedTileColor && parsedTileColor !== 'default' ? parsedTileColor : undefined

    let node: RdNode
    if (kind === 'domain') {
      const colorLabel = asString(values['城区色系'])
      const districtColor: DistrictColorKey =
        DISTRICT_COLOR_BY_LABEL[colorLabel] ??
        FALLBACK_DISTRICT_COLORS[domainIndex % FALLBACK_DISTRICT_COLORS.length]!
      domainIndex += 1
      const rawStatus = asString(values['状态'])
      const parsedDomainStage = rawStatus
        ? parseWorkStage(rawStatus, asNumber(values['完成进度']) ?? asNumber(values['进度']))
        : { stage: 'active' as RdStage, progress: 1 }
      node = {
        id,
        recordId,
        collection,
        tagId,
        kind,
        title,
        stage: parsedDomainStage.stage,
        statusText: rawStatus || '活跃',
        priority: parsePriority(values['优先级'], 'P1'),
        progress: parsedDomainStage.progress,
        retries: 0,
        fused: false,
        busy,
        assignee: extractPersonValue(values['负责小人'] ?? values['负责人']),
        sessionId,
        codeDir: asString(values['代码目录']) || undefined,
        districtColor,
        blockedByIds: [],
        blockingIds: [],
        gateIds: [],
      }
    } else if (kind === 'milestone') {
      const statusText = asString(values['状态']) || DEFAULT_MILESTONE_STATES.active
      const { stage, progress } = parseMilestoneStage(
        statusText,
        asNumber(values['完成进度']) ?? asNumber(values['进度']),
      )
      const wonderLabel = asString(values['奇观形态'])
      const wonderStyle: WonderStyleKey = WONDER_STYLE_BY_LABEL[wonderLabel] ?? 'obelisk'
      node = {
        id,
        recordId,
        collection,
        tagId,
        kind,
        title,
        stage,
        statusText,
        priority: parsePriority(values['优先级'], 'P0'),
        progress,
        retries: 0,
        fused: false,
        busy,
        assignee: extractPersonValue(values['负责小人'] ?? values['负责人']),
        sessionId,
        wonderStyle,
        targetDate: formatDateField(values['目标日期']),
        blockedByIds: [],
        blockingIds: [],
        gateIds: [],
      }
    } else if (kind === 'work_item') {
      const statusText = asString(values['状态']) || DEFAULT_WORK_STATES.backlog
      const { stage, progress } = parseWorkStage(
        statusText,
        asNumber(values['完成进度']) ?? asNumber(values['进度']),
      )
      const retries = Math.max(0, Math.round(asNumber(values['重试次数']) ?? 0))
      node = {
        id,
        recordId,
        collection,
        tagId,
        kind,
        title,
        stage,
        statusText,
        priority: parsePriority(values['优先级'], 'P1'),
        progress,
        retries,
        fused: retries >= maxRetries,
        busy,
        assignee: extractPersonValue(values['负责小人'] ?? values['负责单位']),
        sessionId,
        codeDir: asString(values['代码目录']) || undefined,
        failureSummary: asString(values['失败摘要']) || undefined,
        blockedByIds: [],
        blockingIds: [],
        gateIds: [],
      }
    } else if (kind === 'incident') {
      const statusText = asString(values['状态']) || DEFAULT_INCIDENT_STATES.backlog
      const { stage, progress } = parseIncidentStage(statusText)
      const retries = Math.max(0, Math.round(asNumber(values['重试次数']) ?? 0))
      node = {
        id,
        recordId,
        collection,
        tagId,
        kind,
        title,
        stage,
        statusText,
        priority: parsePriority(values['优先级'] ?? values['严重度'], 'P1'),
        progress,
        retries,
        fused: retries >= maxRetries,
        busy,
        assignee: extractPersonValue(values['负责小人'] ?? values['负责单位']),
        sessionId,
        failureSummary: asString(values['失败摘要']) || undefined,
        blockedByIds: [],
        blockingIds: [],
        gateIds: [],
      }
    } else {
      const gate = readGateTelemetry(values, options.gateHistory?.get(id))
      const rawStatus = asString(values['状态'])
      const isBlockedStatus = rawStatus === '阻塞' || rawStatus.toLowerCase() === 'blocked'
      const stage: RdStage = isBlockedStatus
        ? 'blocked'
        : gate.passed === true
          ? 'done'
          : gate.passed === false
            ? 'backlog'
            : rawStatus
              ? parseWorkStage(rawStatus, null).stage
              : 'active'
      const statusText = isBlockedStatus
        ? '阻塞'
        : gate.passed === true
          ? '达标'
          : gate.passed === false
            ? '告警'
            : rawStatus || '未测'
      const progress = gate.passed === true ? 1 : gate.passed === false ? 0.25 : 0.5
      node = {
        id,
        recordId,
        collection,
        tagId,
        kind,
        title,
        stage,
        statusText,
        priority: gate.passed === false ? 'P0' : parsePriority(values['优先级'], 'P1'),
        progress,
        retries: 0,
        fused: false,
        busy,
        assignee: extractPersonValue(values['负责小人'] ?? values['负责单位']),
        sessionId,
        blockedByIds: [],
        blockingIds: [],
        gateIds: [],
        gate,
      }
    }

    if (buildingStyle) node.buildingStyle = buildingStyle
    if (tileColor) node.tileColor = tileColor

    nodes.push(node)
    nodeById.set(id, node)
    if (!nodeByRecordId.has(recordId)) {
      nodeByRecordId.set(recordId, node)
    }
    const stampKey = `${collection.replace(/^\/+/, '')}::${recordId}`
    nodeByStampId.set(stampKey, node)
  }

  const resolveRefToken = (token: string): RdNode | undefined => {
    const trimmed = token.trim()
    if (!trimmed) return undefined
    const direct = nodeById.get(trimmed)
    if (direct) return direct
    if (!trimmed.startsWith('/')) {
      const withSlash = nodeById.get(`/${trimmed}`)
      if (withSlash) return withSlash
    }
    const byStamp = nodeByStampId.get(trimmed)
    if (byStamp) return byStamp
    const byRec = nodeByRecordId.get(trimmed)
    if (byRec) return byRec
    const lastSlash = trimmed.lastIndexOf('/')
    if (lastSlash >= 0 && lastSlash < trimmed.length - 1) {
      const tail = trimmed.slice(lastSlash + 1)
      const byTail = nodeByRecordId.get(tail)
      if (byTail) return byTail
    }
    return undefined
  }

  const resolveSingleRef = (raw: unknown): RdNode | undefined => {
    const tokens = extractRawRefTokens(raw)
    for (const token of tokens) {
      const target = resolveRefToken(token)
      if (target) return target
    }
    return undefined
  }

  const resolveMultiRef = (raw: unknown): RdNode[] => {
    const tokens = extractRawRefTokens(raw)
    const seen = new Set<string>()
    const out: RdNode[] = []
    for (const token of tokens) {
      const target = resolveRefToken(token)
      if (target && !seen.has(target.id)) {
        seen.add(target.id)
        out.push(target)
      }
    }
    return out
  }

  const edges: RdEdge[] = []
  const edgeKeys = new Set<string>()

  const addEdge = (kind: RdEdgeKind, fromId: string, toId: string) => {
    if (!fromId || !toId || fromId === toId) return
    const edgeId = `${kind}:${fromId}->${toId}`
    if (edgeKeys.has(edgeId)) return
    edgeKeys.add(edgeId)
    edges.push({ id: edgeId, kind, fromId, toId })
  }

  for (const node of nodes) {
    const values = rawValuesById.get(node.id) ?? {}

    // 1. belongs_to (所属模块 / 关联产品 / 关联上游)
    const domainTarget = resolveSingleRef(values['所属模块']) ?? resolveSingleRef(values['关联产品'])
    if (domainTarget && domainTarget.id !== node.id) {
      node.domainId = domainTarget.id
      addEdge('belongs_to', node.id, domainTarget.id)
    }
    const upstreamTargets = resolveMultiRef(values['关联上游'])
    for (const upstream of upstreamTargets) {
      if (upstream.id === node.id) continue
      if (!node.domainId && upstream.kind === 'domain') {
        node.domainId = upstream.id
      }
      addEdge('belongs_to', node.id, upstream.id)
    }

    // 2. contributes_to (关联里程碑 / 所属项目 / 统筹范围)
    const milestoneTarget = resolveSingleRef(values['关联里程碑']) ?? resolveSingleRef(values['所属项目'])
    if (milestoneTarget && milestoneTarget.id !== node.id) {
      node.milestoneId = milestoneTarget.id
      addEdge('contributes_to', node.id, milestoneTarget.id)
    }
    const scopeTargets = resolveMultiRef(values['统筹范围'])
    for (const scoped of scopeTargets) {
      if (scoped.id === node.id) continue
      if (!scoped.milestoneId) scoped.milestoneId = node.id
      addEdge('contributes_to', scoped.id, node.id)
    }

    // 3. blocks (common 前置依赖 + legacy 前置阻塞 / 阻塞目标)
    const commonDeps = resolveMultiRef(values['前置依赖'])
    for (const dep of commonDeps) {
      addEdge('blocks', dep.id, node.id)
    }
    if (node.kind === 'work_item') {
      const blockers = resolveMultiRef(values['前置阻塞'])
      for (const blocker of blockers) {
        addEdge('blocks', blocker.id, node.id)
      }
    }
    if (node.kind === 'incident' || node.kind === 'work_item') {
      const blockedTargets = resolveMultiRef(values['阻塞目标'])
      for (const target of blockedTargets) {
        addEdge('blocks', node.id, target.id)
      }
    }

    // 4. triggered_by (触发来源 or #设计 前置依赖 pointing to a #测试 quality_gate)
    if (node.kind === 'incident') {
      const triggerTarget =
        resolveSingleRef(values['触发来源']) ??
        commonDeps.find((dep) => dep.kind === 'quality_gate')
      if (triggerTarget && triggerTarget.id !== node.id) {
        node.triggeredById = triggerTarget.id
        addEdge('triggered_by', node.id, triggerTarget.id)
        if (triggerTarget.kind === 'quality_gate' && !node.gateIds.includes(triggerTarget.id)) {
          node.gateIds.push(triggerTarget.id)
        }
      }
    }

    // 5. verified_by (验收门禁 + #测试 验证对象)
    if (node.kind === 'work_item' || node.kind === 'incident') {
      const gates = resolveMultiRef(values['验收门禁'])
      for (const gate of gates) {
        if (gate.id === node.id) continue
        if (!node.gateIds.includes(gate.id)) node.gateIds.push(gate.id)
        addEdge('verified_by', node.id, gate.id)
      }
    }
    if (node.kind === 'quality_gate') {
      const verifiedTargets = resolveMultiRef(values['验证对象'])
      for (const target of verifiedTargets) {
        if (target.id === node.id) continue
        if (!target.gateIds.includes(node.id)) target.gateIds.push(node.id)
        addEdge('verified_by', target.id, node.id)
      }
    }
  }

  // Propagate unresolved blocks edges -> blockedByIds / blockingIds and mark non-done targets blocked
  for (const edge of edges) {
    if (edge.kind !== 'blocks') continue
    const blocker = nodeById.get(edge.fromId)
    const target = nodeById.get(edge.toId)
    if (!blocker || !target) continue
    if (blocker.stage === 'done') continue

    if (!target.blockedByIds.includes(blocker.id)) {
      target.blockedByIds.push(blocker.id)
    }
    if (!blocker.blockingIds.includes(target.id)) {
      blocker.blockingIds.push(target.id)
    }
  }

  for (const node of nodes) {
    if (node.stage !== 'done' && node.blockedByIds.length > 0) {
      node.stage = 'blocked'
    }
  }

  // Compute milestone.progress from all nodes with contributes_to -> milestone (unless already 已落成)
  const contributorsByMilestone = new Map<string, RdNode[]>()
  for (const edge of edges) {
    if (edge.kind !== 'contributes_to') continue
    const contributor = nodeById.get(edge.fromId)
    if (!contributor) continue
    const list = contributorsByMilestone.get(edge.toId) ?? []
    list.push(contributor)
    contributorsByMilestone.set(edge.toId, list)
  }

  for (const node of nodes) {
    if (node.kind !== 'milestone') continue
    if (node.stage === 'done') {
      node.progress = 1
      continue
    }
    const contributors = contributorsByMilestone.get(node.id) ?? []
    if (contributors.length > 0) {
      const doneCount = contributors.filter((n) => n.stage === 'done').length
      node.progress = Number((doneCount / contributors.length).toFixed(4))
    }
  }

  return { nodes, edges }
}

const CHILD_DONE_STATUSES = new Set(['已完成', '已交付', '已解决', '已落成', '已关闭', 'done', '通过'])

function extractChildStatus(row: DbRecordLike): { done: boolean; statusText?: string } {
  const payload = normalizeRecordTag(row.tag)
  for (const values of Object.values(payload.values)) {
    const raw = asString(values['状态'])
    if (raw) {
      return {
        done: CHILD_DONE_STATUSES.has(raw) || CHILD_DONE_STATUSES.has(raw.toLowerCase()),
        statusText: raw,
      }
    }
    const latestResult = asString(values['最新结果'])
    if (latestResult) {
      return { done: latestResult === '通过', statusText: latestResult }
    }
  }
  const directStatus = asString(row.status)
  if (directStatus) {
    return {
      done: CHILD_DONE_STATUSES.has(directStatus) || CHILD_DONE_STATUSES.has(directStatus.toLowerCase()),
      statusText: directStatus,
    }
  }
  return { done: Boolean(row.done) }
}

/** 按 BIU 原生 /pages `parentId` 聚合父子容器子 Page，并将子页完成率融合到未完工容器的进度中。 */
export function aggregateContainerChildren(
  nodes: readonly RdNode[],
  livePages: readonly DbRecordLike[],
  collection = '/pages',
): void {
  if (nodes.length === 0 || livePages.length === 0) return
  const cleanCollection = collection.startsWith('/') ? collection : `/${collection}`
  const parentByRecordId = new Map<string, string>()
  const childrenByParentKey = new Map<string, RdChildPage[]>()

  for (const row of livePages) {
    const recordId = asString(row.id)
    if (!recordId) continue
    const rawParent = asString(row.parentId)
    if (!rawParent) continue
    parentByRecordId.set(recordId, rawParent)
    const { done, statusText } = extractChildStatus(row)
    const child: RdChildPage = {
      id: `${cleanCollection}/${recordId}`,
      recordId,
      title: asString(row.title) || asString(row.name) || recordId,
      done,
      ...(statusText ? { statusText } : {}),
    }
    const list = childrenByParentKey.get(rawParent) ?? []
    list.push(child)
    childrenByParentKey.set(rawParent, list)
  }

  for (const node of nodes) {
    const ownParent = parentByRecordId.get(node.recordId)
    if (ownParent) {
      node.parentId = ownParent
    }
    const byRec = childrenByParentKey.get(node.recordId) ?? []
    const byPath = childrenByParentKey.get(node.id) ?? []
    const mergedMap = new Map<string, RdChildPage>()
    for (const c of [...byRec, ...byPath]) {
      mergedMap.set(c.recordId, c)
    }
    const children = [...mergedMap.values()]
    if (children.length === 0) continue
    const doneChildCount = children.filter((c) => c.done).length
    node.children = children
    node.childCount = children.length
    node.doneChildCount = doneChildCount
    if (node.stage !== 'done') {
      const childRatio = doneChildCount / children.length
      node.progress = Number(((node.progress + childRatio) / 2).toFixed(4))
    }
  }
}
