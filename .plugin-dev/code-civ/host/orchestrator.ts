/** 《文明：代码》多租户编排器：5 张原生超标签初始化、持久化配置、门禁命令执行、内部 Agent 自动孵化与回合调度。 */
import { exec } from 'node:child_process'
import {
  BUILDING_STYLE_META,
  CIV_DEFAULT_BUILDING_STYLE_BY_KIND,
  CIV_ROLES,
  CIV_TAG_TEMPLATES,
  CIV_UNIT_ROLE_META,
  createDefaultCivConfig,
  DEFAULT_INCIDENT_STATES,
  DEFAULT_MILESTONE_STATES,
  DEFAULT_WORK_STATES,
  HEX_DIRECTIONS,
  type AutomationMode,
  type CivAgentSummary,
  type CivArchiveSnapshotRequest,
  type CivAttachPageRequest,
  type CivConfig,
  type CivCreateChildPageRequest,
  type CivCreateNodeRequest,
  type CivCreateUnitRequest,
  type CivDeleteUnitRequest,
  type CivDispatchRequest,
  type CivLogEntry,
  type CivMoveUnitRequest,
  type CivPickablePage,
  type CivPlacedUnit,
  type CivSnapshotEntry,
  type CivTagFieldSpec,
  type CivTagTemplate,
  type CivTurnAction,
  type CivUnit,
  type CivUnitRole,
  type CivUnpinNodeRequest,
  type CivUpdateNodeRequest,
  type CivWorldSnapshot,
  type HexCoord,
  type RdNode,
  type RdNodeKind,
} from '../shared/types.ts'
import { GREAT_PERSON_BY_ID, getGreatPeopleByRole, resolveGreatPerson, type GreatPersonSpec } from '../shared/great-people.ts'
import type { CivHostContext, DatabaseLike, DbCreatedEntry, DbRecordLike } from './db-types.ts'
import {
  aggregateContainerChildren,
  appendGateHistory,
  asNumber,
  asString,
  compileRdGraph,
  normalizeRecordTag,
  parseTaggedRows,
  type RawTaggedRecord,
  type RecordTagPayload,
} from './graph.ts'
import { buildCivHexLayout, findHexPath } from './hex-layout.ts'
import { computeMetricsAndTurnQueue } from './turn-advisor.ts'

const LOCK_START_GRACE_MS = 5_000
const LOCK_MAX_DURATION_MS = 15 * 60_000
const PROGRESS_PROBE_TIMEOUT_MS = 350
const DEFAULT_GATE_TIMEOUT_MS = 45_000
const MAX_OUTPUT_CHARS = 8_000

const EXCLUDED_COLLECTIONS = new Set([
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
  '/settings',
])

const INTERNAL_UNIT_PRESET: Record<CivUnitRole, { title: string; emoji: string }> = {
  scout: { title: '研发 Agent·巡检', emoji: '🔭' },
  builder: { title: '研发 Agent·开发', emoji: '🏗️' },
  fixer: { title: '研发 Agent·修复', emoji: '⚔️' },
  qa: { title: '研发 Agent·QA', emoji: '🛡️' },
  chronicler: { title: '研发 Agent·复盘', emoji: '📜' },
}

const ROLE_HOME_COORD: Record<CivUnitRole, HexCoord> = {
  scout: HEX_DIRECTIONS[0]!,
  builder: HEX_DIRECTIONS[1]!,
  fixer: HEX_DIRECTIONS[2]!,
  qa: HEX_DIRECTIONS[3]!,
  chronicler: HEX_DIRECTIONS[4]!,
}

type PersistedWorkspaceState = {
  v: 1
  config: CivConfig
  turn: number
  gateHistory: Record<string, number[]>
  snapshotHistory?: CivSnapshotEntry[]
}

type ActiveLockEntry = {
  role: CivUnitRole
  agentId: string
  startedAt: number
  seenBusy: boolean
}

type UnitMotionState = {
  coord: HexCoord
  path: HexCoord[]
  targetNodeId?: string
  updatedAt: number
}

type WorkspaceRuntime = {
  configCache: CivConfig | null
  turn: number
  gateHistory: Map<string, number[]>
  snapshotHistory: CivSnapshotEntry[]
  activeLocks: Map<string, ActiveLockEntry>
  unitMotion: Map<CivUnitRole, UnitMotionState>
  cooldowns: Map<string, number>
  chronicledIds: Set<string>
  logs: CivLogEntry[]
  lastAutoScanAt: number
  hydrated: boolean
}

export type GateRunResult = {
  ok: boolean
  passed: boolean
  nodeId: string
  exitCode: number | null
  durationMs: number
  metricValue: number
  stdout: string
  stderr: string
  timedOut: boolean
  spawnedIncidentId?: string
}

export type CivDispatchResult = {
  ok: boolean
  message: string
  sessionId?: string
  turn?: number
  selectedAction?: CivTurnAction
  spawnedIncidentId?: string
  gateResult?: GateRunResult
}

type ExistingTagRow = {
  id: string
  title: string
  stampCount: number
  fields: CivTagFieldSpec[]
  notes: string
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

function asMode(value: unknown, fallback: AutomationMode): AutomationMode {
  return value === 'manual' || value === 'semi-auto' || value === 'auto' ? value : fallback
}

function nonEmpty(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  return text || fallback
}

function normalizeCollectionPath(raw: string | undefined, fallback = '/pages'): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return fallback
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? '')
}

function extractCreatedId(res: { items?: DbCreatedEntry[]; created?: DbCreatedEntry[] }): string {
  const first =
    (Array.isArray(res.items) && res.items[0]) ||
    (Array.isArray(res.created) && res.created[0]) ||
    undefined
  const id = first?.value?.id ?? first?.id
  return id ? String(id).trim() : ''
}

function clipOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n…(truncated)`
}

export function parseCivMetric(stdout: string, stderr: string, durationMs: number): number {
  const combined = `${stdout}\n${stderr}`
  const match = combined.match(/CIV_METRIC\s*=\s*(-?\d+(?:\.\d+)?)/i)
  if (match) {
    const parsed = Number(match[1])
    if (Number.isFinite(parsed)) return parsed
  }
  return durationMs
}

export function normalizeCivConfig(raw: unknown): CivConfig {
  const base = createDefaultCivConfig()
  if (!raw || typeof raw !== 'object') return base
  const input = raw as Partial<CivConfig>

  const projectIn = (input.project ?? {}) as Partial<CivConfig['project']>
  const tagsIn = (input.tags ?? {}) as Partial<CivConfig['tags']>
  const unitsIn = (input.units ?? {}) as Partial<Record<CivUnitRole, Partial<CivConfig['units'][CivUnitRole]>>>
  const safetyIn = (input.safety ?? {}) as Partial<CivConfig['safety']>

  const units = { ...base.units }
  for (const role of CIV_ROLES) {
    const u = unitsIn[role]
    units[role] = {
      role,
      agentId: typeof u?.agentId === 'string' ? u.agentId.trim() : base.units[role].agentId,
      enabled: typeof u?.enabled === 'boolean' ? u.enabled : base.units[role].enabled,
      prompt: nonEmpty(u?.prompt, CIV_UNIT_ROLE_META[role].defaultPrompt),
    }
  }

  const pinnedCoords: Record<string, HexCoord> = {}
  if (input.pinnedCoords && typeof input.pinnedCoords === 'object') {
    for (const [nodeId, coord] of Object.entries(input.pinnedCoords)) {
      if (
        coord &&
        typeof coord === 'object' &&
        typeof coord.q === 'number' &&
        typeof coord.r === 'number' &&
        Number.isFinite(coord.q) &&
        Number.isFinite(coord.r)
      ) {
        pinnedCoords[nodeId] = { q: Math.round(coord.q), r: Math.round(coord.r) }
      }
    }
  }

  const placedUnits: CivPlacedUnit[] = []
  const seenAgentIds = new Set<string>()
  if (Array.isArray(input.placedUnits)) {
    for (const entry of input.placedUnits) {
      if (!entry || typeof entry !== 'object') continue
      const agentId = typeof entry.agentId === 'string' ? entry.agentId.trim() : ''
      const role = entry.role
      const coord = entry.coord
      if (
        !agentId ||
        seenAgentIds.has(agentId) ||
        !CIV_ROLES.includes(role) ||
        !coord ||
        typeof coord.q !== 'number' ||
        typeof coord.r !== 'number' ||
        !Number.isFinite(coord.q) ||
        !Number.isFinite(coord.r)
      ) {
        continue
      }
      seenAgentIds.add(agentId)
      const personaId =
        typeof entry.personaId === 'string' && GREAT_PERSON_BY_ID[entry.personaId.trim()]
          ? entry.personaId.trim()
          : undefined
      placedUnits.push({
        agentId,
        role,
        coord: { q: Math.round(coord.q), r: Math.round(coord.r) },
        ...(personaId ? { personaId } : {}),
      })
    }
  }

  const hiddenNodeIds: string[] = []
  if (Array.isArray(input.hiddenNodeIds)) {
    const seenHidden = new Set<string>()
    for (const rawId of input.hiddenNodeIds) {
      const text = typeof rawId === 'string' ? rawId.trim() : ''
      if (!text) continue
      const clean = text.startsWith('/') ? text : `/${text}`
      if (!seenHidden.has(clean)) {
        seenHidden.add(clean)
        hiddenNodeIds.push(clean)
      }
    }
  }

  return {
    v: 1,
    mode: asMode(input.mode, base.mode),
    project: {
      name: typeof projectIn.name === 'string' ? projectIn.name.trim() : base.project.name,
      cwd: typeof projectIn.cwd === 'string' ? projectIn.cwd.trim() : base.project.cwd,
      defaultCollection: normalizeCollectionPath(projectIn.defaultCollection, base.project.defaultCollection),
    },
    tags: {
      domainTagId: nonEmpty(tagsIn.domainTagId, base.tags.domainTagId),
      milestoneTagId: nonEmpty(tagsIn.milestoneTagId, base.tags.milestoneTagId),
      workTagId: nonEmpty(tagsIn.workTagId, base.tags.workTagId),
      incidentTagId: nonEmpty(tagsIn.incidentTagId, base.tags.incidentTagId),
      gateTagId: nonEmpty(tagsIn.gateTagId, base.tags.gateTagId),
    },
    units,
    safety: {
      maxRetries: clampInt(safetyIn.maxRetries, base.safety.maxRetries, 1, 20),
      recordCooldownSec: clampInt(safetyIn.recordCooldownSec, base.safety.recordCooldownSec, 5, 86_400),
      maxConcurrent: clampInt(safetyIn.maxConcurrent, base.safety.maxConcurrent, 1, 8),
    },
    pinnedCoords,
    hiddenNodeIds,
    placedUnits,
  }
}

function parseFieldsJson(raw: unknown): CivTagFieldSpec[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is CivTagFieldSpec => Boolean(item && typeof item === 'object' && 'key' in item))
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is CivTagFieldSpec => Boolean(item && typeof item === 'object' && 'key' in item))
      }
    } catch {
      return []
    }
  }
  return []
}

function sameStringArray(a?: readonly string[], b?: readonly string[]): boolean {
  if (!a && !b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function mergeTagFields(
  existing: CivTagFieldSpec[],
  required: CivTagFieldSpec[],
): { fields: CivTagFieldSpec[]; changed: boolean } {
  const indexByKey = new Map<string, number>()
  const next = existing.map((field, idx) => {
    const key = String(field.key ?? '').trim()
    if (key) indexByKey.set(key, idx)
    return { ...field }
  })
  let changed = false
  for (const req of required) {
    const existingIdx = indexByKey.get(req.key)
    if (existingIdx === undefined) {
      indexByKey.set(req.key, next.length)
      next.push(req)
      changed = true
    } else {
      const cur = next[existingIdx]!
      let fieldChanged = false
      const patched: CivTagFieldSpec = { ...cur }
      if (req.label && cur.label !== req.label) {
        patched.label = req.label
        fieldChanged = true
      }
      if (req.enum && !sameStringArray(cur.enum, req.enum)) {
        patched.enum = [...req.enum]
        fieldChanged = true
      }
      if (req.description && cur.description !== req.description) {
        patched.description = req.description
        fieldChanged = true
      }
      if (fieldChanged) {
        next[existingIdx] = patched
        changed = true
      }
    }
  }
  return { fields: next, changed }
}

async function listWorkspaceTags(db: DatabaseLike): Promise<ExistingTagRow[]> {
  try {
    const res = await db.list('/tags', undefined, { limit: 200, offset: 0 })
    const items = Array.isArray(res.items) ? res.items : []
    return items
      .filter((row) => !row.sourceId && !row.tablePath)
      .map((row) => ({
        id: String(row.id ?? '').trim(),
        title: String(row.title ?? row.id ?? '').trim(),
        stampCount: Number(row.stampCount ?? 0) || 0,
        fields: parseFieldsJson(row.fields),
        notes: typeof row.notes === 'string' ? row.notes : '',
      }))
      .filter((row) => row.id)
  } catch {
    return []
  }
}

const LEGACY_STATUS_MAP: Record<string, string> = {
  待规划: '待开始',
  待排查: '待开始',
  规划中: '待开始',
  开发中: '进行中',
  修复中: '进行中',
  已交付: '已完成',
  已解决: '已完成',
  已落成: '已完成',
  已关闭: '已完成',
}

const LEGACY_TILE_COLOR_MAP: Record<string, string> = {
  石青: '岩灰',
  赭岩: '陶红',
  雪原: '雪白',
  熔岩: '黑曜',
}

const CIV_TEMPLATE_BY_ID = new Map<string, CivTagTemplate>(CIV_TAG_TEMPLATES.map((t) => [t.id, t]))

function sanitizeTagPatchForTemplate(
  tagId: string,
  fieldPatch: Record<string, unknown>,
): Record<string, unknown> {
  const tpl = CIV_TEMPLATE_BY_ID.get(tagId)
  if (!tpl) return fieldPatch
  const fieldByKey = new Map(tpl.fields.map((f) => [f.key, f]))
  const remapped: Record<string, unknown> = { ...fieldPatch }

  // Map common legacy field names onto new 5-tag schema fields when target key is missing
  const remapKey = (legacyKey: string, nextKey: string, wrapArray = false) => {
    if (legacyKey in remapped && !(nextKey in remapped) && fieldByKey.has(nextKey)) {
      const val = remapped[legacyKey]
      if (val !== undefined) {
        remapped[nextKey] = wrapArray && !Array.isArray(val) ? [val] : val
      }
    }
  }
  remapKey('执行命令', '校验命令')
  remapKey('阈值', '指标阈值')
  remapKey('严重度', '优先级')
  remapKey('负责单位', '负责小人')
  remapKey('负责人', '负责小人')
  remapKey('进度', '完成进度')
  remapKey('前置阻塞', '前置依赖', true)
  remapKey('触发来源', '前置依赖', true)
  remapKey('所属模块', '关联产品')
  remapKey('所属模块', '关联上游', true)
  remapKey('关联里程碑', '所属项目')

  if ('是否达标' in remapped && !('最新结果' in remapped) && fieldByKey.has('最新结果')) {
    remapped['最新结果'] = remapped['是否达标'] ? '通过' : '失败'
  }

  const out: Record<string, unknown> = {}
  for (const [key, rawVal] of Object.entries(remapped)) {
    if (rawVal === undefined) continue
    const spec = fieldByKey.get(key)
    if (!spec) continue
    let val = rawVal
    if (key === '状态' && typeof val === 'string' && LEGACY_STATUS_MAP[val]) {
      val = LEGACY_STATUS_MAP[val]
    }
    if (key === '地块颜色' && typeof val === 'string' && LEGACY_TILE_COLOR_MAP[val]) {
      val = LEGACY_TILE_COLOR_MAP[val]
    }
    if (spec.type === 'select' && spec.enum && typeof val === 'string' && !spec.enum.includes(val)) {
      continue
    }
    out[key] = val
  }
  return out
}

async function mergeRecordTag(
  db: DatabaseLike,
  recordPath: string,
  tagId: string,
  fieldPatch: Record<string, unknown>,
): Promise<DbRecordLike | undefined> {
  const cleanPath = recordPath.startsWith('/') ? recordPath : `/${recordPath}`
  let current: RecordTagPayload = { tags: [], values: {} }
  try {
    const read = await db.read(cleanPath)
    current = normalizeRecordTag(read.value?.tag)
  } catch {
    /* newly created record without tag yet */
  }
  const tags = current.tags.includes(tagId) ? current.tags : [...current.tags, tagId]
  const safePatch = sanitizeTagPatchForTemplate(tagId, fieldPatch)
  const nextTagValues: Record<string, unknown> = { ...(current.values[tagId] ?? {}) }
  for (const [key, val] of Object.entries(safePatch)) {
    if (val !== undefined) nextTagValues[key] = val
  }
  const nextPayload: RecordTagPayload = {
    tags,
    values: {
      ...current.values,
      [tagId]: nextTagValues,
    },
  }
  const updated = await db.update(cleanPath, { tag: nextPayload })
  return updated.value
}

function stateMarkerOpen(wsId: string): string {
  return `<!-- code-civ:state:${wsId}`
}

function stateMarkerClose(wsId: string): string {
  return `code-civ:state:${wsId} -->`
}

function extractPersistedFromNotes(notes: string, wsId: string): PersistedWorkspaceState | null {
  const open = stateMarkerOpen(wsId)
  const close = stateMarkerClose(wsId)
  const start = notes.indexOf(open)
  if (start === -1) return null
  const end = notes.indexOf(close, start + open.length)
  if (end === -1) return null
  const jsonText = notes.slice(start + open.length, end).trim()
  if (!jsonText) return null
  try {
    const parsed = JSON.parse(jsonText) as Partial<PersistedWorkspaceState>
    return normalizePersistedState(parsed)
  } catch {
    return null
  }
}

function embedPersistedInNotes(existingNotes: string, wsId: string, state: PersistedWorkspaceState): string {
  const open = stateMarkerOpen(wsId)
  const close = stateMarkerClose(wsId)
  const block = `${open}\n${JSON.stringify(state)}\n${close}`
  const start = existingNotes.indexOf(open)
  if (start !== -1) {
    const end = existingNotes.indexOf(close, start + open.length)
    if (end !== -1) {
      return `${existingNotes.slice(0, start)}${block}${existingNotes.slice(end + close.length)}`
    }
  }
  const trimmed = existingNotes.trim()
  return trimmed ? `${trimmed}\n\n${block}` : block
}

function normalizeSnapshotHistory(raw: unknown): CivSnapshotEntry[] {
  if (!Array.isArray(raw)) return []
  const out: CivSnapshotEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const e = item as Partial<CivSnapshotEntry>
    const id = typeof e.id === 'string' ? e.id.trim() : ''
    const nodeId = typeof e.nodeId === 'string' ? e.nodeId.trim() : ''
    const title = typeof e.title === 'string' ? e.title.trim() : ''
    if (!id || !nodeId || !title) continue
    out.push({
      id,
      nodeId,
      title,
      at: Number.isFinite(Number(e.at)) ? Number(e.at) : Date.now(),
      totalNodes: Math.max(0, Math.round(Number(e.totalNodes) || 0)),
      doneNodes: Math.max(0, Math.round(Number(e.doneNodes) || 0)),
      activeNodes: Math.max(0, Math.round(Number(e.activeNodes) || 0)),
      blockedNodes: Math.max(0, Math.round(Number(e.blockedNodes) || 0)),
      gatePassRate: Math.max(0, Math.min(1, Number(e.gatePassRate) || 0)),
      activeAgents: Math.max(0, Math.round(Number(e.activeAgents) || 0)),
    })
  }
  return out.slice(0, 50)
}

function normalizePersistedState(raw: unknown): PersistedWorkspaceState {
  if (!raw || typeof raw !== 'object') {
    return { v: 1, config: createDefaultCivConfig(), turn: 1, gateHistory: {}, snapshotHistory: [] }
  }
  const obj = raw as Partial<PersistedWorkspaceState>
  const gateHistory: Record<string, number[]> = {}
  if (obj.gateHistory && typeof obj.gateHistory === 'object') {
    for (const [k, arr] of Object.entries(obj.gateHistory)) {
      if (Array.isArray(arr)) {
        const clean = arr.map((n) => Number(n)).filter((n) => Number.isFinite(n)).slice(-8)
        if (clean.length > 0) gateHistory[k] = clean
      }
    }
  }
  return {
    v: 1,
    config: normalizeCivConfig(obj.config),
    turn: Math.max(1, Math.round(Number(obj.turn) || 1)),
    gateHistory,
    snapshotHistory: normalizeSnapshotHistory(obj.snapshotHistory),
  }
}

function runShellGateCommand(
  command: string,
  options?: { cwd?: string; timeoutMs?: number },
): Promise<{ ok: boolean; exitCode: number | null; durationMs: number; metricValue: number; stdout: string; stderr: string; timedOut: boolean }> {
  const trimmed = command.trim()
  if (!trimmed) {
    return Promise.resolve({
      ok: false,
      exitCode: -1,
      durationMs: 0,
      metricValue: 0,
      stdout: '',
      stderr: '未配置门禁执行命令（请填写标签属性「执行命令」）',
      timedOut: false,
    })
  }
  const timeoutMs = Math.max(1000, Math.min(options?.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS, 180_000))
  const startedAt = Date.now()

  return new Promise((resolve) => {
    exec(
      trimmed,
      {
        cwd: options?.cwd || process.cwd(),
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        env: process.env,
      },
      (error, stdoutRaw, stderrRaw) => {
        const durationMs = Math.max(1, Date.now() - startedAt)
        const stdout = clipOutput(String(stdoutRaw ?? '').trim())
        const stderr = clipOutput(String(stderrRaw ?? '').trim())
        const errObj = error as (Error & { code?: number | string; killed?: boolean; signal?: string }) | null
        const timedOut = Boolean(errObj?.killed && errObj?.signal === 'SIGTERM')
        const exitCode =
          errObj === null
            ? 0
            : typeof errObj.code === 'number'
              ? errObj.code
              : -1
        const finalStderr =
          stderr || (errObj && exitCode !== 0 ? clipOutput(errObj.message) : '')
        const metricValue = parseCivMetric(stdout, finalStderr, durationMs)
        resolve({
          ok: !timedOut && exitCode === 0,
          exitCode,
          durationMs,
          metricValue,
          stdout,
          stderr: finalStderr,
          timedOut,
        })
      },
    )
  })
}

export class CodeCivOrchestrator {
  private readonly workspaces = new Map<string, WorkspaceRuntime>()
  private readonly mutatingKeys = new Set<string>()
  private logSeq = 0

  private workspaceIdOf(wsId?: string): string {
    const clean = typeof wsId === 'string' ? wsId.trim() : ''
    return clean || 'local'
  }

  private runtimeOf(wsId: string): WorkspaceRuntime {
    let rt = this.workspaces.get(wsId)
    if (!rt) {
      rt = {
        configCache: null,
        turn: 1,
        gateHistory: new Map(),
        snapshotHistory: [],
        activeLocks: new Map(),
        unitMotion: new Map(),
        cooldowns: new Map(),
        chronicledIds: new Set(),
        logs: [],
        lastAutoScanAt: 0,
        hydrated: false,
      }
      this.workspaces.set(wsId, rt)
    }
    return rt
  }

  private pushLog(wsId: string, entry: Omit<CivLogEntry, 'id' | 'at'>): CivLogEntry {
    const rt = this.runtimeOf(wsId)
    const full: CivLogEntry = {
      id: `civ-${Date.now()}-${++this.logSeq}`,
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

  private settingsStateKey(wsId: string): string {
    return `code-civ:state:${wsId}`
  }

  /** 生成严格符合 BIU isAssignableRecordId (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`) 的记录 ID。 */
  private settingsRecordId(wsId: string): string {
    const safe = wsId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'local'
    return `code-civ.state.${safe}`.slice(0, 64)
  }

  private hasSettingsCollection(db: DatabaseLike): boolean {
    const cols = db.collectionsList?.()
    if (!cols) return false
    return cols.some((c) => c.path === '/settings')
  }

  private async findSettingsRow(
    db: DatabaseLike,
    wsId: string,
  ): Promise<{ id: string; row: DbRecordLike } | null> {
    const recordId = this.settingsRecordId(wsId)
    const logicalKey = this.settingsStateKey(wsId)
    try {
      const res = await db.read(`/settings/${recordId}`)
      if (res?.value) return { id: String(res.value.id ?? recordId), row: res.value }
    } catch {
      /* fall back to list lookup */
    }
    try {
      const listed = await db.list('/settings', undefined, { limit: 200, offset: 0 })
      const items = Array.isArray(listed.items) ? listed.items : []
      const hit = items.find(
        (r) =>
          String(r.id ?? '') === recordId ||
          String(r.key ?? '') === logicalKey ||
          String(r.title ?? '') === logicalKey,
      )
      if (hit && hit.id) return { id: String(hit.id), row: hit }
    } catch {
      /* ignore */
    }
    return null
  }

  private async readTagNotes(db: DatabaseLike, tagId: string, inlineNotes: string): Promise<string> {
    if (db.content) {
      try {
        const res = await db.content(`/tags/${tagId}`)
        if (typeof res?.value === 'string') return res.value
      } catch {
        /* fallback */
      }
    }
    return inlineNotes
  }

  private async writeTagNotes(db: DatabaseLike, tagId: string, notes: string): Promise<void> {
    if (db.writeContent) {
      try {
        await db.writeContent(`/tags/${tagId}`, notes)
        return
      } catch {
        /* fallback */
      }
    }
    await db.update(`/tags/${tagId}`, { notes })
  }

  private async loadWorkspaceState(db: DatabaseLike, wsId: string): Promise<PersistedWorkspaceState> {
    const rt = this.runtimeOf(wsId)

    // 1. Prefer /settings collection when registered (e.g. StoreCapability sandbox / workspace settings)
    if (this.hasSettingsCollection(db)) {
      try {
        const found = await this.findSettingsRow(db, wsId)
        if (found?.row) {
          const rawVal = found.row.value ?? found.row.json ?? found.row
          const parsed = typeof rawVal === 'string' ? JSON.parse(rawVal) : rawVal
          const normalized = normalizePersistedState(parsed)
          this.hydrateRuntime(rt, normalized)
          return normalized
        }
      } catch {
        /* try /tags fallback */
      }
    }

    // 2. Fall back to carrier tag notes in /tags (guaranteed built-in BIU collection)
    const tags = await listWorkspaceTags(db)
    const ordered = [
      ...tags.filter((t) => t.id.startsWith('civ-')),
      ...tags.filter((t) => !t.id.startsWith('civ-')),
    ]
    for (const tag of ordered) {
      const notes = await this.readTagNotes(db, tag.id, tag.notes)
      const parsed = extractPersistedFromNotes(notes, wsId)
      if (parsed) {
        this.hydrateRuntime(rt, parsed)
        return parsed
      }
    }

    // 3. Fall back to in-memory cache or default
    const fallback: PersistedWorkspaceState = {
      v: 1,
      config: rt.configCache ? normalizeCivConfig(rt.configCache) : createDefaultCivConfig(),
      turn: rt.turn,
      gateHistory: Object.fromEntries(rt.gateHistory.entries()),
      snapshotHistory: [...rt.snapshotHistory],
    }
    this.hydrateRuntime(rt, fallback)
    return fallback
  }

  private hydrateRuntime(rt: WorkspaceRuntime, state: PersistedWorkspaceState) {
    rt.configCache = state.config
    rt.turn = Math.max(rt.turn, state.turn)
    for (const [k, hist] of Object.entries(state.gateHistory)) {
      if (!rt.gateHistory.has(k) || rt.gateHistory.get(k)!.length < hist.length) {
        rt.gateHistory.set(k, [...hist])
      }
    }
    if (Array.isArray(state.snapshotHistory) && state.snapshotHistory.length >= rt.snapshotHistory.length) {
      rt.snapshotHistory = [...state.snapshotHistory]
    }
    rt.hydrated = true
  }

  private async saveWorkspaceState(db: DatabaseLike, wsId: string, config: CivConfig): Promise<CivConfig> {
    const rt = this.runtimeOf(wsId)
    const normalizedConfig = normalizeCivConfig(config)
    rt.configCache = normalizedConfig
    const payload: PersistedWorkspaceState = {
      v: 1,
      config: normalizedConfig,
      turn: rt.turn,
      gateHistory: Object.fromEntries(rt.gateHistory.entries()),
      snapshotHistory: rt.snapshotHistory.slice(0, 50),
    }

    if (this.hasSettingsCollection(db)) {
      const recordId = this.settingsRecordId(wsId)
      const logicalKey = this.settingsStateKey(wsId)
      const serialized = JSON.stringify(payload)
      try {
        const existing = await this.findSettingsRow(db, wsId)
        if (existing) {
          await db.update(`/settings/${existing.id}`, {
            key: logicalKey,
            title: logicalKey,
            value: serialized,
          })
          return normalizedConfig
        }
        await db.create('/settings', [
          {
            id: recordId,
            key: logicalKey,
            title: logicalKey,
            value: serialized,
          },
        ])
        return normalizedConfig
      } catch {
        /* fall back to /tags carrier notes */
      }
    }

    try {
      const tags = await listWorkspaceTags(db)
      const carrier =
        tags.find((t) => t.id === normalizedConfig.tags.domainTagId) ??
        tags.find((t) => t.id.startsWith('civ-')) ??
        tags[0]
      if (carrier) {
        const notes = await this.readTagNotes(db, carrier.id, carrier.notes)
        const nextNotes = embedPersistedInNotes(notes, wsId, payload)
        await this.writeTagNotes(db, carrier.id, nextNotes)
      }
    } catch {
      /* read-only fallback: keep in-memory */
    }
    return normalizedConfig
  }

  private matchTagTemplate(
    existing: readonly ExistingTagRow[],
    configuredId: string,
    tpl: CivTagTemplate,
  ): ExistingTagRow | undefined {
    if (configuredId) {
      const byConfigured = existing.find((t) => t.id === configuredId)
      if (byConfigured) return byConfigured
    }
    const byPreferred = existing.find((t) => t.id === tpl.id)
    if (byPreferred) return byPreferred
    const lowerTitle = tpl.title.trim().toLowerCase()
    return existing.find((t) => t.title.trim().toLowerCase() === lowerTitle)
  }

  private tagIdForSlot(tags: CivConfig['tags'], slot: RdNodeKind): string {
    switch (slot) {
      case 'domain':
        return tags.domainTagId
      case 'milestone':
        return tags.milestoneTagId
      case 'work_item':
        return tags.workTagId
      case 'incident':
        return tags.incidentTagId
      case 'quality_gate':
        return tags.gateTagId
    }
  }

  async bootstrap(
    ctx: CivHostContext,
    wsIdArg?: string,
  ): Promise<{ config: CivConfig; created: string[]; updated: string[] }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const persisted = await this.loadWorkspaceState(ctx.database, wsId)
    const existing = await listWorkspaceTags(ctx.database)
    const resolved: Record<RdNodeKind, string> = {
      domain: persisted.config.tags.domainTagId,
      milestone: persisted.config.tags.milestoneTagId,
      work_item: persisted.config.tags.workTagId,
      incident: persisted.config.tags.incidentTagId,
      quality_gate: persisted.config.tags.gateTagId,
    }
    const created: string[] = []
    const updated: string[] = []

    for (const tpl of CIV_TAG_TEMPLATES) {
      const configuredId = this.tagIdForSlot(persisted.config.tags, tpl.slot)
      const found = this.matchTagTemplate(existing, configuredId, tpl)
      if (!found) {
        // 先以英文稳定 ID 创建，确保 tagsCollection 的 slugTagId 生成精确 ID（civ-domain 等），再更新中文展示标题
        const res = await ctx.database.create(
          '/tags',
          [
            {
              title: tpl.id,
              fields: tpl.fields,
              notes: tpl.description,
            },
          ],
          { scope: 'workspace' },
        )
        const id = extractCreatedId(res) || tpl.id
        await ctx.database.update(`/tags/${id}`, {
          title: tpl.title,
          fields: tpl.fields,
        })
        ctx.database.rememberScope?.('/tags', id, 'workspace')
        resolved[tpl.slot] = id
        created.push(id)
        existing.push({
          id,
          title: tpl.title,
          stampCount: 0,
          fields: tpl.fields,
          notes: tpl.description,
        })
      } else {
        resolved[tpl.slot] = found.id
        const merged = mergeTagFields(found.fields, tpl.fields)
        const existingNotes = await this.readTagNotes(ctx.database, found.id, found.notes)
        const hasLegacyCivNotes = existingNotes.includes('文明：代码空间超标签')
        const LEGACY_TAG_TITLES = new Set(['模块', '里程碑', '需求', '缺陷', '门禁'])
        const needsTitleUpgrade = found.id === tpl.id && LEGACY_TAG_TITLES.has(found.title) && found.title !== tpl.title
        if (merged.changed || needsTitleUpgrade) {
          const patch: Record<string, unknown> = {}
          if (merged.changed) patch.fields = merged.fields
          if (needsTitleUpgrade) patch.title = tpl.title
          await ctx.database.update(`/tags/${found.id}`, patch)
        }
        if (hasLegacyCivNotes) {
          const markerIdx = existingNotes.indexOf('<!-- code-civ:state:')
          const preservedTail = markerIdx >= 0 ? `\n\n${existingNotes.slice(markerIdx).trim()}` : ''
          await this.writeTagNotes(ctx.database, found.id, `${tpl.description}${preservedTail}`)
        }
        if (merged.changed || hasLegacyCivNotes || needsTitleUpgrade) {
          updated.push(found.id)
        }
        ctx.database.rememberScope?.('/tags', found.id, 'workspace')
      }
    }

    const nextConfig = normalizeCivConfig({
      ...persisted.config,
      tags: {
        domainTagId: resolved.domain,
        milestoneTagId: resolved.milestone,
        workTagId: resolved.work_item,
        incidentTagId: resolved.incident,
        gateTagId: resolved.quality_gate,
      },
    })
    await this.saveWorkspaceState(ctx.database, wsId, nextConfig)

    if (created.length > 0 || updated.length > 0) {
      this.pushLog(wsId, {
        tone: 'good',
        text: `🏛️ 已初始化 5 张研发超标签（新建 ${created.length} 张，补全 ${updated.length} 张）`,
      })
    }

    return { config: nextConfig, created, updated }
  }

  private async listAgents(ctx: CivHostContext): Promise<CivAgentSummary[]> {
    try {
      const res = await ctx.database.list('/agents', undefined, { limit: 100, offset: 0 })
      const rows = Array.isArray(res.items) ? res.items : []
      return rows
        .map((row) => {
          const id = String(row.id ?? '').trim()
          return {
            id,
            title: asString(row.title) || asString(row.name) || id,
            busy: Boolean(row.busy || row.running || row.status === 'running'),
          }
        })
        .filter((item) => Boolean(item.id))
    } catch {
      return []
    }
  }

  private listPlantableCollections(db: DatabaseLike): string[] {
    const raw = db.collectionsList?.() ?? []
    const cols: string[] = []
    for (const col of raw) {
      if (!col.path || EXCLUDED_COLLECTIONS.has(col.path)) continue
      const supportsTag = !col.schema?.builtins || col.schema.builtins.includes('tag')
      if (!supportsTag) continue
      if (col.records?.update === false && col.records?.create === false) continue
      cols.push(col.path)
    }
    if (!cols.includes('/pages')) {
      cols.unshift('/pages')
    }
    return cols
  }

  private pruneActiveLocks(rt: WorkspaceRuntime, busyAgents: Set<string>, now = Date.now()) {
    for (const [nodeId, lock] of rt.activeLocks.entries()) {
      const elapsed = now - lock.startedAt
      if (elapsed >= LOCK_MAX_DURATION_MS) {
        rt.activeLocks.delete(nodeId)
        continue
      }
      if (lock.agentId === 'gate-runner') continue
      if (busyAgents.has(lock.agentId)) {
        lock.seenBusy = true
        continue
      }
      if (lock.seenBusy || elapsed >= LOCK_START_GRACE_MS) {
        rt.activeLocks.delete(nodeId)
      }
    }
  }

  private async probeAgentProgress(
    ctx: CivHostContext,
    agentId: string,
  ): Promise<{ toolName?: string; stepSummary?: string } | null> {
    if (!ctx.database.action || !agentId || agentId === 'gate-runner') return null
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
        toolName = asString((lastTool as Record<string, unknown>).name) || undefined
      }
      if (!toolName) {
        toolName = asString(payload.toolName) || undefined
      }

      let stepSummary = asString(payload.stepSummary) || undefined
      if (!stepSummary) {
        const assistantText = asString(payload.assistantText)
        if (assistantText) {
          const clean = assistantText.replace(/\s+/g, ' ').trim()
          stepSummary = clean.length > 56 ? `${clean.slice(0, 56)}…` : clean
        }
      }
      if (!stepSummary && toolName) {
        stepSummary = `正在调用 ${toolName}`
      }
      return toolName || stepSummary ? { toolName, stepSummary } : null
    } catch {
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async filterLiveRecords(
    db: DatabaseLike,
    rows: RawTaggedRecord[],
  ): Promise<{ liveRows: RawTaggedRecord[]; liveRecordById: Map<string, DbRecordLike> }> {
    const liveRecordById = new Map<string, DbRecordLike>()
    if (rows.length === 0) return { liveRows: rows, liveRecordById }

    const uniqueIds = [...new Set(rows.map((row) => row.id))]
    await Promise.all(
      uniqueIds.map(async (id) => {
        try {
          const res = await db.read(id)
          if (res?.value) {
            liveRecordById.set(id, res.value)
          }
        } catch {
          /* soft-deleted / trashed / inaccessible record */
        }
      }),
    )

    const liveRows = rows.filter((row) => liveRecordById.has(row.id))
    return { liveRows, liveRecordById }
  }

  private async aggregateChildPages(
    db: DatabaseLike,
    nodes: readonly RdNode[],
    liveRecordById: ReadonlyMap<string, DbRecordLike>,
  ): Promise<void> {
    if (nodes.length === 0) return

    for (const node of nodes) {
      const rec = liveRecordById.get(node.id)
      const ownParent = asString(rec?.parentId)
      if (ownParent) node.parentId = ownParent
    }

    const childRowsByCollection = new Map<string, Map<string, DbRecordLike>>()
    await Promise.all(
      nodes.map(async (node) => {
        try {
          const res = await db.list(node.collection, { parentId: node.recordId }, { limit: 50, offset: 0 })
          const items = Array.isArray(res.items) ? res.items : []
          if (items.length === 0) return
          let colMap = childRowsByCollection.get(node.collection)
          if (!colMap) {
            colMap = new Map<string, DbRecordLike>()
            childRowsByCollection.set(node.collection, colMap)
          }
          for (const item of items) {
            const id = asString(item.id)
            if (id) colMap.set(id, item)
          }
        } catch {
          /* ignore collections that cannot filter by parentId */
        }
      }),
    )

    const nodesByCollection = new Map<string, RdNode[]>()
    for (const node of nodes) {
      const list = nodesByCollection.get(node.collection) ?? []
      list.push(node)
      nodesByCollection.set(node.collection, list)
    }

    for (const [collection, colNodes] of nodesByCollection.entries()) {
      const childMap = childRowsByCollection.get(collection)
      if (!childMap || childMap.size === 0) continue
      aggregateContainerChildren(colNodes, [...childMap.values()], collection)
    }
  }

  private async collectTagRecords(
    db: DatabaseLike,
    tagId: string,
    kind: RdNodeKind,
  ): Promise<RawTaggedRecord[]> {
    if (!tagId) return []
    const pageSize = 200
    const maxPages = 5
    const allItems: DbRecordLike[] = []
    try {
      for (let page = 0; page < maxPages; page++) {
        const res = await db.list('/tags', { tagId }, { limit: pageSize, offset: page * pageSize })
        const items = Array.isArray(res.items) ? res.items : []
        if (items.length === 0) break
        allItems.push(...items)
        if (items.length < pageSize) break
      }
      return parseTaggedRows(allItems, tagId, kind)
    } catch {
      return allItems.length > 0 ? parseTaggedRows(allItems, tagId, kind) : []
    }
  }

  private async buildUnits(
    ctx: CivHostContext,
    config: CivConfig,
    rt: WorkspaceRuntime,
    agents: readonly CivAgentSummary[],
    busyAgents: ReadonlySet<string>,
    tiles: ReturnType<typeof buildCivHexLayout>['tiles'],
    nodeCoords: Map<string, HexCoord>,
    now = Date.now(),
  ): Promise<CivUnit[]> {
    const lockByAgent = new Map<string, { nodeId: string; lock: ActiveLockEntry }>()
    const lockByRole = new Map<CivUnitRole, { nodeId: string; lock: ActiveLockEntry }>()
    for (const [nodeId, lock] of rt.activeLocks.entries()) {
      if (lock.agentId && !lockByAgent.has(lock.agentId)) {
        lockByAgent.set(lock.agentId, { nodeId, lock })
      }
      if (!lockByRole.has(lock.role)) {
        lockByRole.set(lock.role, { nodeId, lock })
      }
    }

    const agentById = new Map(agents.map((a) => [a.id, a]))
    const placedList: CivPlacedUnit[] = [...(config.placedUnits ?? [])]
    const seenIds = new Set(placedList.map((p) => p.agentId))

    // Also surface any actively locked real agent (e.g. auto-spawned by dispatch/next-turn)
    for (const { nodeId, lock } of lockByRole.values()) {
      if (!lock.agentId || lock.agentId === 'gate-runner' || seenIds.has(lock.agentId)) continue
      seenIds.add(lock.agentId)
      placedList.push({
        agentId: lock.agentId,
        role: lock.role,
        coord: nodeCoords.get(nodeId) ?? ROLE_HOME_COORD[lock.role],
      })
    }

    // Verify placed agents not present in the first page of /agents via direct db.read
    // so newly created native Agents never disappear when /agents has > 100 entries.
    const missingAgentIds = [
      ...new Set(placedList.map((p) => p.agentId).filter((id) => Boolean(id) && !agentById.has(id))),
    ]
    if (missingAgentIds.length > 0) {
      await Promise.all(
        missingAgentIds.map(async (agentId) => {
          try {
            const res = await ctx.database.read(`/agents/${agentId}`)
            if (res?.value) {
              const row = res.value
              const id = String(row.id ?? agentId).trim() || agentId
              agentById.set(agentId, {
                id,
                title: asString(row.title) || asString(row.name) || id,
                busy: Boolean(row.busy || row.running || row.status === 'running'),
              })
            }
          } catch {
            /* deleted or inaccessible agent */
          }
        }),
      )
    }

    const probeIds = [
      ...new Set(
        [...lockByAgent.values()]
          .map((e) => e.lock.agentId)
          .filter(
            (id) => Boolean(id) && id !== 'gate-runner' && (busyAgents.has(id) || Boolean(agentById.get(id)?.busy)),
          ),
      ),
    ]
    const telemetryByAgent = new Map<string, { toolName?: string; stepSummary?: string }>()
    if (probeIds.length > 0 && ctx.database.action) {
      const probed = await Promise.all(
        probeIds.map(async (id) => [id, await this.probeAgentProgress(ctx, id)] as const),
      )
      for (const [id, data] of probed) {
        if (data) telemetryByAgent.set(id, data)
      }
    }

    const out: CivUnit[] = []
    for (const placed of placedList) {
      const agentRow = agentById.get(placed.agentId)
      // If /agents returned records and this agent was deleted from BIU, omit it from the board
      if (agents.length > 0 && !agentRow) continue

      const role = placed.role
      const meta = CIV_UNIT_ROLE_META[role]
      const active = lockByAgent.get(placed.agentId)
      const motion = rt.unitMotion.get(role)

      let coord = placed.coord
      let path: HexCoord[] = [coord]
      let targetNodeId = active?.nodeId
      let state: CivUnit['state'] = 'idle'
      let telemetry: CivUnit['telemetry']

      if (active) {
        const targetCoord = nodeCoords.get(active.nodeId) ?? placed.coord
        const elapsedMs = Math.max(0, now - active.lock.startedAt)
        const elapsedSec = Math.floor(elapsedMs / 1000)
        coord = targetCoord
        path =
          motion?.targetNodeId === active.nodeId && motion.path.length > 0
            ? motion.path
            : findHexPath(placed.coord, targetCoord, tiles)
        state = elapsedMs < 2000 && path.length > 1 ? 'moving' : 'working'
        const probed = telemetryByAgent.get(active.lock.agentId)
        telemetry = {
          startedAt: active.lock.startedAt,
          elapsedSec,
          ...(probed?.toolName ? { toolName: probed.toolName } : {}),
          ...(probed?.stepSummary ? { stepSummary: probed.stepSummary } : {}),
        }
      } else if (agentRow?.busy) {
        state = 'working'
      } else if (motion && motion.targetNodeId === `unit:${placed.agentId}` && now - motion.updatedAt < 2500 && motion.path.length > 1) {
        path = motion.path
        state = 'moving'
      }

      out.push({
        unitId: `unit:${placed.agentId}`,
        role,
        agentId: placed.agentId,
        ...(placed.personaId ? { personaId: placed.personaId } : {}),
        title: agentRow?.title || meta.label,
        coord,
        path,
        ...(targetNodeId ? { targetNodeId } : {}),
        state,
        ...(telemetry ? { telemetry } : {}),
      })
    }

    return out
  }

  async readState(
    ctx: CivHostContext,
    options?: { autoBootstrap?: boolean; wsId?: string },
  ): Promise<CivWorldSnapshot> {
    const wsId = this.workspaceIdOf(options?.wsId)
    const rt = this.runtimeOf(wsId)

    let persisted = await this.loadWorkspaceState(ctx.database, wsId)
    let config = persisted.config
    let existingTags = await listWorkspaceTags(ctx.database)

    const needsTagSync = CIV_TAG_TEMPLATES.some((tpl) => {
      const configuredId = this.tagIdForSlot(config.tags, tpl.slot)
      const found = this.matchTagTemplate(existingTags, configuredId, tpl)
      if (!found) return true
      return mergeTagFields(found.fields, tpl.fields).changed
    })

    if (needsTagSync && options?.autoBootstrap !== false) {
      try {
        const boot = await this.bootstrap(ctx, wsId)
        config = boot.config
        existingTags = await listWorkspaceTags(ctx.database)
      } catch {
        /* read-only sandbox fallback */
      }
    }

    const now = Date.now()
    const agents = await this.listAgents(ctx)
    const busyAgents = new Set(agents.filter((a) => a.busy).map((a) => a.id))
    this.pruneActiveLocks(rt, busyAgents, now)

    const [domainRows, milestoneRows, workRows, incidentRows, gateRows] = await Promise.all([
      this.collectTagRecords(ctx.database, config.tags.domainTagId, 'domain'),
      this.collectTagRecords(ctx.database, config.tags.milestoneTagId, 'milestone'),
      this.collectTagRecords(ctx.database, config.tags.workTagId, 'work_item'),
      this.collectTagRecords(ctx.database, config.tags.incidentTagId, 'incident'),
      this.collectTagRecords(ctx.database, config.tags.gateTagId, 'quality_gate'),
    ])

    const { liveRows, liveRecordById } = await this.filterLiveRecords(ctx.database, [
      ...domainRows,
      ...milestoneRows,
      ...workRows,
      ...incidentRows,
      ...gateRows,
    ])
    const hiddenSet = new Set(config.hiddenNodeIds ?? [])
    const visibleRaw = hiddenSet.size > 0 ? liveRows.filter((r) => !hiddenSet.has(r.id)) : liveRows
    const busyNodePaths = new Set(rt.activeLocks.keys())
    const graph = compileRdGraph(visibleRaw, {
      config,
      busyNodePaths,
      busyAgentIds: busyAgents,
      gateHistory: rt.gateHistory,
    })

    // Aggregate parent-child container Pages per live container node (immune to >200 page truncation)
    await this.aggregateChildPages(ctx.database, graph.nodes, liveRecordById)

    const { tiles, districts, nodeCoords } = buildCivHexLayout(graph, config)
    const units = await this.buildUnits(ctx, config, rt, agents, busyAgents, tiles, nodeCoords, now)
    const { metrics, turnQueue } = computeMetricsAndTurnQueue(
      graph,
      tiles,
      units,
      config,
      rt.turn,
      { chronicledIds: rt.chronicledIds },
    )

    return {
      config,
      graph,
      districts,
      tiles,
      units,
      metrics,
      turnQueue,
      agents,
      collections: this.listPlantableCollections(ctx.database),
      logs: rt.logs,
      snapshotHistory: [...rt.snapshotHistory],
    }
  }

  async updateConfig(
    ctx: CivHostContext,
    patch: Partial<CivConfig>,
    wsIdArg?: string,
  ): Promise<CivConfig> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const persisted = await this.loadWorkspaceState(ctx.database, wsId)
    const current = persisted.config
    const mergedUnits = { ...current.units }
    if (patch.units) {
      for (const role of CIV_ROLES) {
        if (patch.units[role]) {
          mergedUnits[role] = { ...current.units[role], ...patch.units[role], role }
        }
      }
    }
    const merged = normalizeCivConfig({
      ...current,
      ...patch,
      project: { ...current.project, ...(patch.project ?? {}) },
      tags: { ...current.tags, ...(patch.tags ?? {}) },
      units: mergedUnits,
      safety: { ...current.safety, ...(patch.safety ?? {}) },
      pinnedCoords: patch.pinnedCoords !== undefined ? patch.pinnedCoords : current.pinnedCoords,
      hiddenNodeIds: patch.hiddenNodeIds !== undefined ? patch.hiddenNodeIds : current.hiddenNodeIds,
    })
    const saved = await this.saveWorkspaceState(ctx.database, wsId, merged)
    this.pushLog(wsId, {
      tone: 'info',
      text: `⚙️ 已更新帝国规则（自动化：${saved.mode}，最大并发：${saved.safety.maxConcurrent}）`,
    })
    return saved
  }

  async pinCoord(
    ctx: CivHostContext,
    nodeId: string,
    coord: HexCoord | null | undefined,
    wsIdArg?: string,
  ): Promise<CivConfig> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const cleanId = nodeId.startsWith('/') ? nodeId : `/${nodeId}`
    const persisted = await this.loadWorkspaceState(ctx.database, wsId)
    const nextPinned: Record<string, HexCoord> = { ...(persisted.config.pinnedCoords ?? {}) }
    let nextHidden = persisted.config.hiddenNodeIds ?? []
    if (coord && Number.isFinite(coord.q) && Number.isFinite(coord.r)) {
      nextPinned[cleanId] = { q: Math.round(coord.q), r: Math.round(coord.r) }
      nextHidden = nextHidden.filter((id) => id !== cleanId)
    } else {
      delete nextPinned[cleanId]
    }
    return this.updateConfig(ctx, { pinnedCoords: nextPinned, hiddenNodeIds: nextHidden }, wsId)
  }

  async createNode(
    ctx: CivHostContext,
    req: CivCreateNodeRequest,
    wsIdArg?: string,
  ): Promise<{ id: string; nodeId: string; recordId: string; collection: string; tagId: string; title: string }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const snapshot = await this.readState(ctx, { autoBootstrap: true, wsId })
    const { config } = snapshot
    const tagId = this.tagIdForSlot(config.tags, req.kind)
    const collection = normalizeCollectionPath(req.collection || config.project.defaultCollection, '/pages')

    const defaultTitleByKind: Record<RdNodeKind, string> = {
      domain: '未命名产品',
      milestone: '未命名项目',
      work_item: '未命名开发任务',
      incident: '未命名设计',
      quality_gate: '未命名测试',
    }
    const title = asString(req.title) || defaultTitleByKind[req.kind]
    const defaultStyleLabel = BUILDING_STYLE_META[CIV_DEFAULT_BUILDING_STYLE_BY_KIND[req.kind]].label

    const hasLegacyThreshold = req.values && req.values['阈值'] !== undefined
    const defaults: Record<string, unknown> =
      req.kind === 'domain'
        ? { 状态: '进行中', 优先级: 'P1', 交付类型: 'PRD', 建筑样式: defaultStyleLabel }
        : req.kind === 'milestone'
          ? { 状态: '进行中', 优先级: 'P0', 记录类型: '版本里程碑', 完成进度: 0, 建筑样式: defaultStyleLabel }
          : req.kind === 'work_item'
            ? { 状态: '待开始', 优先级: 'P1', 任务类型: '功能开发', 建筑样式: defaultStyleLabel }
            : req.kind === 'incident'
              ? { 状态: '待开始', 优先级: 'P1', 设计类型: '交互方案', 评审状态: '待评审', 建筑样式: defaultStyleLabel }
              : {
                  状态: '待开始',
                  优先级: 'P1',
                  校验命令: '',
                  ...(hasLegacyThreshold ? {} : { 指标阈值: 1000 }),
                  最新结果: '未运行',
                  建筑样式: defaultStyleLabel,
                }

    const mergedValues = { ...defaults, ...(req.values ?? {}) }

    const created = await ctx.database.create(collection, [{ title }])
    const recordId = extractCreatedId(created)
    if (!recordId) {
      throw new Error(`在 ${collection} 创建记录失败`)
    }
    const nodeId = `${collection}/${recordId}`
    if (req.content && ctx.database.writeContent) {
      await ctx.database.writeContent(nodeId, req.content).catch(() => undefined)
    }

    this.mutatingKeys.add(nodeId)
    try {
      await mergeRecordTag(ctx.database, nodeId, tagId, mergedValues)
    } finally {
      setTimeout(() => this.mutatingKeys.delete(nodeId), 300)
    }

    // 若用户指定了落地地块（含 (0,0) 任意自由坐标），则持久化固定坐标并自动开拓为陆地
    if (
      req.coord &&
      typeof req.coord.q === 'number' &&
      typeof req.coord.r === 'number' &&
      Number.isFinite(req.coord.q) &&
      Number.isFinite(req.coord.r)
    ) {
      const cq = Math.round(req.coord.q)
      const cr = Math.round(req.coord.r)
      await this.pinCoord(ctx, nodeId, { q: cq, r: cr }, wsId)
    }

    const kindEmoji: Record<RdNodeKind, string> = {
      domain: '🗺️',
      milestone: '🏛️',
      work_item: '🏗️',
      incident: '⚔️',
      quality_gate: '🛡️',
    }
    this.pushLog(wsId, {
      tone: req.kind === 'incident' ? 'warn' : 'good',
      text: `${kindEmoji[req.kind]} 已创建「${title}」（#${tagId}）`,
    })

    return { id: nodeId, nodeId, recordId, collection, tagId, title }
  }

  async updateNode(
    ctx: CivHostContext,
    req: CivUpdateNodeRequest & { tagId?: string },
    wsIdArg?: string,
  ): Promise<{ ok: true; nodeId: string; tagId: string; record?: DbRecordLike }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const cleanNodeId = req.nodeId.startsWith('/') ? req.nodeId : `/${req.nodeId}`
    const persisted = await this.loadWorkspaceState(ctx.database, wsId)
    const civTagIds = new Set(Object.values(persisted.config.tags))

    let tagId = asString(req.tagId)
    if (!tagId) {
      try {
        const read = await ctx.database.read(cleanNodeId)
        const payload = normalizeRecordTag(read.value?.tag)
        tagId = payload.tags.find((t) => civTagIds.has(t)) ?? payload.tags[0] ?? ''
      } catch {
        /* fallback */
      }
    }
    if (!tagId) {
      throw new Error(`无法确定记录 ${cleanNodeId} 所属的文明超标签`)
    }

    this.mutatingKeys.add(cleanNodeId)
    try {
      const updated = await mergeRecordTag(ctx.database, cleanNodeId, tagId, req.values)
      const manualMetric = asNumber(req.values['最新值'])
      if (manualMetric !== null) {
        const rt = this.runtimeOf(wsId)
        rt.gateHistory.set(cleanNodeId, appendGateHistory(rt.gateHistory.get(cleanNodeId), manualMetric))
        await this.saveWorkspaceState(ctx.database, wsId, persisted.config).catch(() => undefined)
      }
      this.pushLog(wsId, {
        tone: 'info',
        text: `📝 已更新「${asString(updated?.title) || cleanNodeId}」的 #${tagId} 属性`,
      })
      return { ok: true, nodeId: cleanNodeId, tagId, record: updated }
    } finally {
      setTimeout(() => this.mutatingKeys.delete(cleanNodeId), 300)
    }
  }

  /** 删除节点，等价于将对应的 BIU 源 Page 移入回收站，并清理棋盘固定坐标与活动锁。 */
  async deleteNode(
    ctx: CivHostContext,
    nodeIdArg: string,
    wsIdArg?: string,
  ): Promise<{ ok: true; deletedId: string; title: string }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const raw = asString(nodeIdArg)
    if (!raw) throw new Error('缺少节点 ID')
    const cleanNodeId = raw.startsWith('/') ? raw : `/${raw}`
    const segments = cleanNodeId.split('/').filter(Boolean)
    if (segments.length < 2) {
      throw new Error(`无效的节点路径：${cleanNodeId}`)
    }
    const collection = `/${segments[0]}`
    const recordId = segments.slice(1).join('/')

    if (typeof ctx.database.remove !== 'function') {
      throw new Error('当前环境不支持删除页面记录')
    }

    let title = cleanNodeId
    try {
      const read = await ctx.database.read(cleanNodeId)
      const recTitle = asString(read.value?.title)
      if (recTitle) title = recTitle
    } catch {
      /* ignore read failure before delete */
    }

    this.mutatingKeys.add(cleanNodeId)
    try {
      await ctx.database.remove(collection, { ids: [recordId] })

      const rt = this.runtimeOf(wsId)
      rt.activeLocks.delete(cleanNodeId)
      rt.cooldowns.delete(cleanNodeId)
      rt.chronicledIds.delete(cleanNodeId)
      rt.gateHistory.delete(cleanNodeId)
      for (const [role, motion] of rt.unitMotion.entries()) {
        if (motion.targetNodeId === cleanNodeId) {
          rt.unitMotion.set(role, {
            coord: ROLE_HOME_COORD[role],
            path: [ROLE_HOME_COORD[role]],
            updatedAt: Date.now(),
          })
        }
      }

      const persisted = await this.loadWorkspaceState(ctx.database, wsId)
      const hadPinned = Boolean(persisted.config.pinnedCoords?.[cleanNodeId])
      const hadHidden = Boolean(persisted.config.hiddenNodeIds?.includes(cleanNodeId))
      if (hadPinned || hadHidden) {
        const nextPinned = { ...(persisted.config.pinnedCoords ?? {}) }
        delete nextPinned[cleanNodeId]
        const nextHidden = (persisted.config.hiddenNodeIds ?? []).filter((id) => id !== cleanNodeId)
        await this.saveWorkspaceState(ctx.database, wsId, {
          ...persisted.config,
          pinnedCoords: nextPinned,
          hiddenNodeIds: nextHidden,
        }).catch(() => undefined)
      }

      this.pushLog(wsId, {
        tone: 'warn',
        text: `🗑️ 已删除「${title}」（源 Page 已移入回收站）`,
      })
      ctx.http.broadcast?.('code-civ:state-changed', { wsId, reason: 'delete-node', nodeId: cleanNodeId })
      return { ok: true, deletedId: cleanNodeId, title }
    } finally {
      setTimeout(() => this.mutatingKeys.delete(cleanNodeId), 300)
    }
  }

  /** 将已有 BIU Page 贴上文明标签并放置到目标 (q, r) 地块。 */
  async attachPage(
    ctx: CivHostContext,
    req: CivAttachPageRequest,
    wsIdArg?: string,
  ): Promise<{ ok: true; nodeId: string; title: string }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const persisted = await this.loadWorkspaceState(ctx.database, wsId)
    const collection = normalizeCollectionPath(req.collection, persisted.config.project.defaultCollection || '/pages')
    const recordId = asString(req.recordId)
    if (!recordId) throw new Error('缺少 recordId')
    const nodeId = `${collection}/${recordId}`
    const kind: RdNodeKind = req.kind ?? 'work_item'
    const tagId =
      kind === 'domain'
        ? persisted.config.tags.domainTagId
        : kind === 'milestone'
          ? persisted.config.tags.milestoneTagId
          : kind === 'incident'
            ? persisted.config.tags.incidentTagId
            : kind === 'quality_gate'
              ? persisted.config.tags.gateTagId
              : persisted.config.tags.workTagId

    const values: Record<string, unknown> = { 状态: '待开始', 优先级: 'P1' }
    if (req.buildingStyle && BUILDING_STYLE_META[req.buildingStyle]) {
      values['建筑样式'] = BUILDING_STYLE_META[req.buildingStyle].label
    }

    this.mutatingKeys.add(nodeId)
    let title = recordId
    try {
      const updated = await mergeRecordTag(ctx.database, nodeId, tagId, values)
      title = asString(updated?.title) || recordId
    } finally {
      setTimeout(() => this.mutatingKeys.delete(nodeId), 300)
    }

    await this.pinCoord(ctx, nodeId, { q: Math.round(req.coord.q), r: Math.round(req.coord.r) }, wsId)
    this.pushLog(wsId, {
      tone: 'good',
      text: `📄 已将现有 Page「${title}」放置到 (${Math.round(req.coord.q)}, ${Math.round(req.coord.r)})`,
    })
    ctx.http.broadcast?.('code-civ:state-changed', { wsId, reason: 'attach-page', nodeId })
    return { ok: true, nodeId, title }
  }

  /** 在指定父级容器建筑下创建原生子 BIU Page（写入 parentId）。 */
  async createChildPage(
    ctx: CivHostContext,
    req: CivCreateChildPageRequest,
    wsIdArg?: string,
  ): Promise<{ ok: true; id: string; recordId: string; title: string }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const rawParent = asString(req.parentNodeId)
    if (!rawParent) throw new Error('缺少 parentNodeId')
    const title = asString(req.title)
    if (!title) throw new Error('缺少子 Page 标题 title')

    const cleanParentPath = rawParent.startsWith('/') ? rawParent : `/${rawParent}`
    const segments = cleanParentPath.split('/').filter(Boolean)
    const collection = segments.length >= 2 ? `/${segments[0]}` : '/pages'
    const parentRecordId = segments.length >= 2 ? segments.slice(1).join('/') : rawParent

    const created = await ctx.database.create(collection, [
      {
        title,
        parentId: parentRecordId,
      },
    ])
    const recordId = extractCreatedId(created)
    if (!recordId) {
      throw new Error(`在 ${collection} 创建子 Page 失败`)
    }
    const id = `${collection}/${recordId}`
    if (req.content && ctx.database.writeContent) {
      await ctx.database.writeContent(id, req.content).catch(() => undefined)
    }

    this.pushLog(wsId, {
      tone: 'good',
      text: `📎 已在容器下新增子 Page「${title}」`,
    })
    ctx.http.broadcast?.('code-civ:state-changed', { wsId, reason: 'create-child-page', parentNodeId: cleanParentPath, id })
    return { ok: true, id, recordId, title }
  }

  /** 将建筑移出 3D 沙盘（从 pinnedCoords 移除并加入 hiddenNodeIds），但保留源 BIU Page 完好无损。 */
  async unpinNode(
    ctx: CivHostContext,
    req: CivUnpinNodeRequest,
    wsIdArg?: string,
  ): Promise<{ ok: true; nodeId: string }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const raw = asString(req.nodeId)
    if (!raw) throw new Error('缺少 nodeId')
    const cleanNodeId = raw.startsWith('/') ? raw : `/${raw}`

    const persisted = await this.loadWorkspaceState(ctx.database, wsId)
    const nextPinned = { ...(persisted.config.pinnedCoords ?? {}) }
    delete nextPinned[cleanNodeId]
    const prevHidden = persisted.config.hiddenNodeIds ?? []
    const nextHidden = prevHidden.includes(cleanNodeId) ? prevHidden : [...prevHidden, cleanNodeId]

    const rt = this.runtimeOf(wsId)
    rt.activeLocks.delete(cleanNodeId)
    for (const [role, motion] of rt.unitMotion.entries()) {
      if (motion.targetNodeId === cleanNodeId) {
        rt.unitMotion.set(role, {
          coord: ROLE_HOME_COORD[role],
          path: [ROLE_HOME_COORD[role]],
          updatedAt: Date.now(),
        })
      }
    }

    await this.saveWorkspaceState(ctx.database, wsId, {
      ...persisted.config,
      pinnedCoords: nextPinned,
      hiddenNodeIds: nextHidden,
    })

    this.pushLog(wsId, {
      tone: 'info',
      text: `📤 已将建筑「${cleanNodeId}」移出沙盘（源 BIU Page 已保留）`,
    })
    ctx.http.broadcast?.('code-civ:state-changed', { wsId, reason: 'unpin-node', nodeId: cleanNodeId })
    return { ok: true, nodeId: cleanNodeId }
  }

  /** 归档本轮阶段快照：冻结此刻核心指标，生成一篇 `#项目`（记录类型=阶段快照）BIU Page 并记录到 snapshotHistory。 */
  async archiveSnapshot(
    ctx: CivHostContext,
    req?: CivArchiveSnapshotRequest,
    wsIdArg?: string,
  ): Promise<{ ok: true; nodeId: string; title: string; entry: CivSnapshotEntry }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const rt = this.runtimeOf(wsId)
    const snapshot = await this.readState(ctx, { autoBootstrap: true, wsId })
    const { config, graph, units } = snapshot

    const nodes = graph.nodes
    const totalNodes = nodes.length
    const doneNodes = nodes.filter((n) => n.stage === 'done').length
    const blockedNodes = nodes.filter((n) => n.stage === 'blocked' || (n.kind === 'quality_gate' && n.gate?.passed === false)).length
    const activeNodes = nodes.filter((n) => n.stage === 'active' || n.stage === 'verifying').length
    const gates = nodes.filter((n) => n.kind === 'quality_gate')
    const passedGates = gates.filter((g) => g.gate?.passed === true).length
    const gatePassRate = gates.length > 0 ? Number((passedGates / gates.length).toFixed(4)) : 1
    const activeAgents = units.filter((u) => u.state === 'working' || u.state === 'moving').length

    const at = Date.now()
    const isoDate = new Date(at).toISOString().slice(0, 16).replace('T', ' ')
    const title = asString(req?.title) || `阶段快照 #${rt.turn}（${isoDate}）`
    const progressPct = totalNodes > 0 ? Math.round((doneNodes / totalNodes) * 100) : 0

    const collection = normalizeCollectionPath(config.project.defaultCollection, '/pages')
    const created = await ctx.database.create(collection, [{ title }])
    const recordId = extractCreatedId(created)
    if (!recordId) {
      throw new Error(`在 ${collection} 创建阶段快照 Page 失败`)
    }
    const nodeId = `${collection}/${recordId}`

    const markdown = [
      `# ${title}`,
      '',
      `- 归档时间：${new Date(at).toISOString()}`,
      `- 所属项目：${config.project.name || '当前工作区'}`,
      `- 节点总计：${totalNodes}（已完成 ${doneNodes} / 进行中 ${activeNodes} / 阻塞告警 ${blockedNodes}）`,
      `- 整体完成度：${progressPct}%`,
      `- 测试通过率：${Math.round(gatePassRate * 100)}%（${passedGates}/${gates.length}）`,
      `- 在场并发 Agent：${activeAgents}/${units.length}`,
      '',
      '## 沙盘节点清单',
      ...(nodes.length > 0
        ? nodes.map(
            (n) =>
              `- [${n.stage === 'done' ? 'x' : ' '}] **${n.title}**（${n.statusText}，${Math.round(n.progress * 100)}%${
                n.childCount ? `，子页 ${n.doneChildCount ?? 0}/${n.childCount}` : ''
              }）`,
          )
        : ['- （当前沙盘暂无节点）']),
    ].join('\n')

    if (ctx.database.writeContent) {
      await ctx.database.writeContent(nodeId, markdown).catch(() => undefined)
    }

    this.mutatingKeys.add(nodeId)
    try {
      await mergeRecordTag(ctx.database, nodeId, config.tags.milestoneTagId, {
        状态: '已完成',
        优先级: 'P1',
        记录类型: '阶段快照',
        完成进度: progressPct,
        建筑样式: BUILDING_STYLE_META[CIV_DEFAULT_BUILDING_STYLE_BY_KIND.milestone].label,
      })
    } finally {
      setTimeout(() => this.mutatingKeys.delete(nodeId), 300)
    }

    const entry: CivSnapshotEntry = {
      id: `snap-${at}-${recordId}`,
      nodeId,
      title,
      at,
      totalNodes,
      doneNodes,
      activeNodes,
      blockedNodes,
      gatePassRate,
      activeAgents,
    }

    rt.turn += 1
    rt.snapshotHistory = [entry, ...rt.snapshotHistory].slice(0, 50)
    const prevHidden = config.hiddenNodeIds ?? []
    const nextHidden = prevHidden.includes(nodeId) ? prevHidden : [...prevHidden, nodeId]
    await this.saveWorkspaceState(ctx.database, wsId, {
      ...config,
      hiddenNodeIds: nextHidden,
    })

    this.pushLog(wsId, {
      tone: 'good',
      text: `📸 已归档「${title}」（已完成 ${doneNodes}/${totalNodes}，测试通过率 ${Math.round(gatePassRate * 100)}%）`,
    })
    ctx.http.broadcast?.('code-civ:state-changed', { wsId, reason: 'archive-snapshot', nodeId })
    return { ok: true, nodeId, title, entry }
  }

  /** 创建或放置原生 BIU Agent 小人到任意 (q, r) 地块（自动升格为陆地并持久化；未指定 personaId 时触发职业盲盒摇人）。 */
  async createUnit(
    ctx: CivHostContext,
    req: CivCreateUnitRequest,
    wsIdArg?: string,
  ): Promise<{
    ok: true
    unitId: string
    agentId: string
    title: string
    role: CivUnitRole
    personaId: string
    propLabel: string
    tagline: string
  }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    if (!CIV_ROLES.includes(req.role)) throw new Error('无效的角色类型 role')
    const coord: HexCoord = {
      q: Math.round(Number(req.coord?.q ?? 0)),
      r: Math.round(Number(req.coord?.r ?? 0)),
    }

    const persisted = await this.loadWorkspaceState(ctx.database, wsId)
    const config = persisted.config
    const explicitPersonaId = asString(req.personaId)
    let rolled: GreatPersonSpec
    if (explicitPersonaId) {
      rolled = resolveGreatPerson(explicitPersonaId, req.role)
    } else {
      const rolePool = getGreatPeopleByRole(req.role)
      const placedPersonaIds = new Set(
        (config.placedUnits ?? [])
          .map((u) => u.personaId)
          .filter((id): id is string => Boolean(id)),
      )
      const unplaced = rolePool.filter((p) => !placedPersonaIds.has(p.id))
      const pool = unplaced.length > 0 ? unplaced : rolePool
      rolled = pool[Math.floor(Math.random() * pool.length)] ?? resolveGreatPerson(undefined, req.role)
    }
    const personaId = rolled.id
    let agentId = asString(req.agentId)
    let title = asString(req.title) || rolled.name

    if (agentId) {
      // 复用已有原生 BIU Agent
      try {
        const read = await ctx.database.read(`/agents/${agentId}`)
        const existingTitle = asString(read.value?.title) || asString(read.value?.name)
        if (existingTitle) title = existingTitle
      } catch {
        /* use fallback title */
      }
    } else {
      // 直接调用原生 /agents 创建真实 BIU Agent（严格匹配 /agents schema 字段 + 注入伟人专属 systemPrompt）
      const preset = INTERNAL_UNIT_PRESET[req.role]
      const record: Record<string, unknown> = {
        title,
        emoji: preset.emoji,
        systemPrompt: rolled.systemPrompt,
      }
      if (config.project.cwd) {
        record.projectPath = config.project.cwd
      }
      const created = await ctx.database.create('/agents', [record])
      agentId = extractCreatedId(created)
      if (!agentId) {
        throw new Error('创建原生 BIU Agent 失败')
      }
    }

    const prevPlaced = config.placedUnits ?? []
    const nextPlaced: CivPlacedUnit[] = [
      ...prevPlaced.filter((p) => p.agentId !== agentId),
      { agentId, role: req.role, coord, personaId },
    ]
    const nextUnits = { ...config.units }
    if (!nextUnits[req.role].agentId) {
      nextUnits[req.role] = { ...nextUnits[req.role], agentId }
    }
    const nextConfig: CivConfig = {
      ...config,
      units: nextUnits,
      placedUnits: nextPlaced,
    }
    await this.saveWorkspaceState(ctx.database, wsId, nextConfig)

    this.pushLog(wsId, {
      tone: 'good',
      text: `${INTERNAL_UNIT_PRESET[req.role].emoji} 已在 (${coord.q}, ${coord.r}) 放置 Agent「${title}」`,
    })
    ctx.http.broadcast?.('code-civ:state-changed', { wsId, reason: 'create-unit', agentId })
    return {
      ok: true,
      unitId: `unit:${agentId}`,
      agentId,
      title,
      role: req.role,
      personaId: rolled.id,
      propLabel: rolled.propLabel,
      tagline: rolled.tagline,
    }
  }

  /** 将已放置的小人自由搬家到任意 (q, r) 地块（自动升格陆地）。 */
  async moveUnit(
    ctx: CivHostContext,
    req: CivMoveUnitRequest,
    wsIdArg?: string,
  ): Promise<{ ok: true; agentId: string; coord: HexCoord }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const rawId = asString(req.agentId) || asString(req.unitId).replace(/^unit:/, '')
    if (!rawId) throw new Error('缺少 agentId 或 unitId')
    const coord: HexCoord = {
      q: Math.round(Number(req.coord?.q ?? 0)),
      r: Math.round(Number(req.coord?.r ?? 0)),
    }

    const persisted = await this.loadWorkspaceState(ctx.database, wsId)
    const prevPlaced = persisted.config.placedUnits ?? []
    const existing = prevPlaced.find((p) => p.agentId === rawId)
    if (!existing) {
      throw new Error(`未找到已放置的 Agent：${rawId}`)
    }

    const rt = this.runtimeOf(wsId)
    const snapshot = await this.readState(ctx, { autoBootstrap: false, wsId })
    const path = findHexPath(existing.coord, coord, snapshot.tiles)
    rt.unitMotion.set(existing.role, {
      coord,
      path,
      targetNodeId: `unit:${rawId}`,
      updatedAt: Date.now(),
    })

    const nextPlaced = prevPlaced.map((p) => (p.agentId === rawId ? { ...p, coord } : p))
    await this.saveWorkspaceState(ctx.database, wsId, {
      ...persisted.config,
      placedUnits: nextPlaced,
    })

    this.pushLog(wsId, {
      tone: 'info',
      text: `📍 已迁移 Agent 至 (${coord.q}, ${coord.r})`,
    })
    ctx.http.broadcast?.('code-civ:state-changed', { wsId, reason: 'move-unit', agentId: rawId })
    return { ok: true, agentId: rawId, coord }
  }

  /** 删除小人（默认同步删除原生 BIU Agent，与删除建筑等价删源 Page 保持一致）。 */
  async deleteUnit(
    ctx: CivHostContext,
    req: CivDeleteUnitRequest,
    wsIdArg?: string,
  ): Promise<{ ok: true; deletedAgentId: string }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const agentId = asString(req.agentId) || asString(req.unitId).replace(/^unit:/, '')
    if (!agentId) throw new Error('缺少 agentId 或 unitId')

    const persisted = await this.loadWorkspaceState(ctx.database, wsId)
    const prevPlaced = persisted.config.placedUnits ?? []
    const nextPlaced = prevPlaced.filter((p) => p.agentId !== agentId)
    const nextUnits = { ...persisted.config.units }
    for (const role of CIV_ROLES) {
      if (nextUnits[role].agentId === agentId) {
        nextUnits[role] = { ...nextUnits[role], agentId: '' }
      }
    }

    const rt = this.runtimeOf(wsId)
    for (const [nodeId, lock] of rt.activeLocks.entries()) {
      if (lock.agentId === agentId) rt.activeLocks.delete(nodeId)
    }

    await this.saveWorkspaceState(ctx.database, wsId, {
      ...persisted.config,
      units: nextUnits,
      placedUnits: nextPlaced,
    })

    if (req.deleteAgent !== false && typeof ctx.database.remove === 'function') {
      await ctx.database.remove('/agents', { ids: [agentId] }).catch(() => undefined)
    }

    this.pushLog(wsId, {
      tone: 'warn',
      text: `🗑️ 已删除 Agent（${agentId}）`,
    })
    ctx.http.broadcast?.('code-civ:state-changed', { wsId, reason: 'delete-unit', agentId })
    return { ok: true, deletedAgentId: agentId }
  }

  /** 列出尚未放置在沙盘上的已有 BIU Pages 与已有 BIU Agents，供底部 Dock 快速放置。 */
  async listPickables(
    ctx: CivHostContext,
    wsIdArg?: string,
  ): Promise<{ pages: CivPickablePage[]; agents: CivAgentSummary[] }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const snapshot = await this.readState(ctx, { autoBootstrap: false, wsId })
    const onMapNodeIds = new Set(snapshot.graph.nodes.map((n) => n.id))
    const onMapAgentIds = new Set((snapshot.config.placedUnits ?? []).map((u) => u.agentId))

    const collection = snapshot.config.project.defaultCollection || '/pages'
    let pages: CivPickablePage[] = []
    try {
      const res = await ctx.database.list(collection, undefined, { limit: 60, offset: 0 })
      const items = Array.isArray(res.items) ? res.items : []
      pages = items
        .map((row) => {
          const recordId = String(row.id ?? '').trim()
          const id = `${collection}/${recordId}`
          return {
            id,
            recordId,
            collection,
            title: asString(row.title) || asString(row.name) || recordId,
          }
        })
        .filter((p) => Boolean(p.recordId) && !onMapNodeIds.has(p.id))
        .slice(0, 30)
    } catch {
      pages = []
    }

    const agents = snapshot.agents.filter((a) => !onMapAgentIds.has(a.id))
    return { pages, agents }
  }

  async runGate(
    ctx: CivHostContext,
    nodeIdArg: string,
    options?: { spawnIncidentOnFail?: boolean; wsId?: string },
  ): Promise<GateRunResult> {
    const wsId = this.workspaceIdOf(options?.wsId)
    const rt = this.runtimeOf(wsId)
    const cleanId = nodeIdArg.startsWith('/') ? nodeIdArg : `/${nodeIdArg}`
    const snapshot = await this.readState(ctx, { autoBootstrap: false, wsId })
    const gateNode = snapshot.graph.nodes.find(
      (n) => n.kind === 'quality_gate' && (n.id === cleanId || n.recordId === nodeIdArg),
    )
    if (!gateNode) {
      throw new Error(`未找到门禁记录：${nodeIdArg}`)
    }

    const command = gateNode.gate?.command ?? ''
    const cwd = snapshot.config.project.cwd || undefined
    const gateCoord = snapshot.tiles.find((t) => t.nodeId === gateNode.id)?.coord ?? { q: 0, r: 0 }
    const prevQaCoord = rt.unitMotion.get('qa')?.coord ?? ROLE_HOME_COORD.qa
    rt.unitMotion.set('qa', {
      coord: gateCoord,
      path: findHexPath(prevQaCoord, gateCoord, snapshot.tiles),
      targetNodeId: gateNode.id,
      updatedAt: Date.now(),
    })
    rt.activeLocks.set(gateNode.id, {
      role: 'qa',
      agentId: 'gate-runner',
      startedAt: Date.now(),
      seenBusy: true,
    })

    try {
      const run = await runShellGateCommand(command, { cwd })
      const threshold = gateNode.gate?.threshold ?? null
      const passed = run.ok && (threshold === null || threshold <= 0 || run.metricValue <= threshold)

      let prevHist = rt.gateHistory.get(gateNode.id)
      if ((!prevHist || prevHist.length === 0) && gateNode.gate?.latest !== null && gateNode.gate?.latest !== undefined) {
        prevHist = appendGateHistory(undefined, gateNode.gate.latest)
      }
      rt.gateHistory.set(gateNode.id, appendGateHistory(prevHist, run.metricValue))

      this.mutatingKeys.add(gateNode.id)
      await mergeRecordTag(ctx.database, gateNode.id, gateNode.tagId, {
        状态: passed ? '已完成' : '阻塞',
        最新结果: passed ? '通过' : '失败',
      })
      await this.saveWorkspaceState(ctx.database, wsId, snapshot.config).catch(() => undefined)

      let spawnedIncidentId: string | undefined
      if (!passed && options?.spawnIncidentOnFail !== false) {
        const domainNode = gateNode.domainId
          ? snapshot.graph.nodes.find((n) => n.id === gateNode.domainId)
          : undefined
        const incidentValues: Record<string, unknown> = {
          状态: '待开始',
          优先级: !run.ok || run.timedOut ? 'P0' : 'P1',
          评审状态: '需调整',
          前置依赖: [gateNode.recordId],
        }
        if (domainNode) {
          incidentValues['关联产品'] = domainNode.recordId
        }
        const createdInc = await this.createNode(
          ctx,
          {
            kind: 'incident',
            collection: snapshot.config.project.defaultCollection || '/pages',
            title: `门禁告警：${gateNode.title}`,
            content: [
              `# 门禁告警：${gateNode.title}`,
              '',
              `- 触发门禁：\`${gateNode.id}\``,
              `- 执行命令：\`${command}\``,
              `- 最新读数：\`${run.metricValue}\`（阈值：\`${threshold ?? '无'}\`）`,
              `- 退出码：\`${run.exitCode}\``,
              '',
              '## 输出摘要',
              '```',
              run.stderr || run.stdout || '(无输出)',
              '```',
            ].join('\n'),
            values: incidentValues,
          },
          wsId,
        )
        spawnedIncidentId = createdInc.nodeId
      }

      this.pushLog(wsId, {
        tone: passed ? 'good' : 'bad',
        text: passed
          ? `🛡️ 门禁通过「${gateNode.title}」：${gateNode.gate?.metric ?? '指标'} = ${run.metricValue}`
          : `🔥 门禁告警「${gateNode.title}」：${run.metricValue}（exit=${run.exitCode}）${spawnedIncidentId ? '，已自动生成关联缺陷' : ''}`,
      })

      return {
        ok: passed,
        passed,
        nodeId: gateNode.id,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        metricValue: run.metricValue,
        stdout: run.stdout,
        stderr: run.stderr,
        timedOut: run.timedOut,
        ...(spawnedIncidentId ? { spawnedIncidentId } : {}),
      }
    } finally {
      rt.activeLocks.delete(gateNode.id)
      setTimeout(() => this.mutatingKeys.delete(gateNode.id), 300)
    }
  }

  private async spawnInternalAgent(
    ctx: CivHostContext,
    config: CivConfig,
    role: CivUnitRole,
    wsId: string,
    opts?: { bindToRole?: boolean; suffix?: string },
  ): Promise<{ id: string; title: string } | null> {
    const preset = INTERNAL_UNIT_PRESET[role]
    const title = opts?.suffix ? `${preset.title} ${opts.suffix}` : preset.title
    const record: Record<string, unknown> = {
      title,
      emoji: preset.emoji,
      systemPrompt: config.units[role]?.prompt || CIV_UNIT_ROLE_META[role].defaultPrompt,
    }
    if (config.project.cwd) {
      record.projectPath = config.project.cwd
    }
    try {
      const created = await ctx.database.create('/agents', [record])
      const id = extractCreatedId(created)
      if (!id) return null
      if (opts?.bindToRole !== false) {
        config.units[role] = {
          ...config.units[role],
          agentId: id,
          enabled: true,
        }
        await this.saveWorkspaceState(ctx.database, wsId, config).catch(() => undefined)
      }
      this.pushLog(wsId, {
        tone: 'good',
        sessionId: id,
        text: `${preset.emoji} 已自动招募内部单位「${title}」并编入序列`,
      })
      return { id, title }
    } catch {
      return null
    }
  }

  private async ensureRoleAgent(
    ctx: CivHostContext,
    config: CivConfig,
    role: CivUnitRole,
    agents: readonly CivAgentSummary[],
    wsId: string,
    overrideAgentId?: string,
  ): Promise<{ id: string; title: string; busy: boolean } | null> {
    const directId = (overrideAgentId || config.units[role]?.agentId || '').trim()
    if (directId) {
      const existing = agents.find((a) => a.id === directId)
      if (existing) return existing
      if (overrideAgentId) return { id: directId, title: directId, busy: false }
    }

    const preset = INTERNAL_UNIT_PRESET[role]
    const reusable =
      agents.find((a) => a.title.startsWith(preset.title) && !a.busy) ??
      agents.find((a) => a.title.startsWith(preset.title))
    if (reusable) {
      config.units[role] = { ...config.units[role], agentId: reusable.id, enabled: true }
      await this.saveWorkspaceState(ctx.database, wsId, config).catch(() => undefined)
      return reusable
    }

    const spawned = await this.spawnInternalAgent(ctx, config, role, wsId, { bindToRole: true })
    if (spawned) {
      return { id: spawned.id, title: spawned.title, busy: false }
    }

    // Read-only /agents fallback: reuse first idle workspace agent if available
    const fallbackIdle = agents.find((a) => !a.busy) ?? agents[0]
    return fallbackIdle ?? null
  }

  private async sendToAgent(ctx: CivHostContext, agentId: string, prompt: string): Promise<void> {
    if (!ctx.database.action) {
      throw new Error('当前数据库服务不支持向代理发消息（action=send）')
    }
    await ctx.database.action(`/agents/${agentId}`, 'send', {
      text: prompt,
      wait: false,
    })
  }

  private buildNodeContextText(node: RdNode, allNodes: readonly RdNode[]): string {
    const byId = new Map(allNodes.map((n) => [n.id, n]))
    const parts: string[] = []
    if (node.domainId) {
      const dom = byId.get(node.domainId)
      if (dom) {
        parts.push(`所属模块：${dom.title}${dom.codeDir ? `（目录：${dom.codeDir}）` : ''}`)
      }
    }
    if (node.milestoneId) {
      const ms = byId.get(node.milestoneId)
      if (ms) {
        parts.push(`关联里程碑：${ms.title}（当前进度 ${Math.round(ms.progress * 100)}%）`)
      }
    }
    if (node.triggeredById) {
      const src = byId.get(node.triggeredById)
      if (src) parts.push(`触发来源：${src.title}（${src.id}）`)
    }
    if (node.blockedByIds.length > 0) {
      const names = node.blockedByIds.map((id) => byId.get(id)?.title ?? id).join('、')
      parts.push(`前置阻塞：${names}`)
    }
    if (node.blockingIds.length > 0) {
      const names = node.blockingIds.map((id) => byId.get(id)?.title ?? id).join('、')
      parts.push(`正阻塞下游：${names}`)
    }
    if (node.gateIds.length > 0) {
      const gates = node.gateIds
        .map((id) => {
          const g = byId.get(id)
          if (!g) return id
          const status = g.gate?.passed === true ? '达标' : g.gate?.passed === false ? '告警' : '未测'
          return `${g.title}（${g.id}，${status}${g.gate?.command ? `，命令：${g.gate.command}` : ''}）`
        })
        .join('；')
      parts.push(`关联验收门禁：${gates}`)
    }
    if (node.failureSummary) {
      parts.push(`失败摘要：${node.failureSummary}`)
    }
    return parts.length > 0 ? parts.join(' | ') : '无额外关联上下文'
  }

  private buildRolePrompt(
    config: CivConfig,
    role: CivUnitRole,
    target: RdNode,
    allNodes: readonly RdNode[],
  ): string {
    const byId = new Map(allNodes.map((n) => [n.id, n]))
    const domainNode = target.domainId ? byId.get(target.domainId) : undefined
    const milestoneNode = target.milestoneId ? byId.get(target.milestoneId) : undefined

    const nextStatus = target.kind === 'milestone' ? '已完成' : '待验收'
    const passStatus = '已完成'
    const failStatus = target.kind === 'milestone' ? '进行中' : '待开始'

    return renderTemplate(config.units[role].prompt, {
      projectName: config.project.name || '当前工作区',
      projectPath: config.project.cwd || '(工作区根目录)',
      defaultCollection: config.project.defaultCollection || '/pages',
      path: target.id,
      title: target.title,
      tagId: target.tagId,
      priority: target.priority,
      retry: String(target.retries),
      domainTitle: domainNode
        ? `${domainNode.title}${domainNode.codeDir ? ` (${domainNode.codeDir})` : ''}`
        : '首都直辖',
      milestoneTitle: milestoneNode?.title ?? '无',
      context: this.buildNodeContextText(target, allNodes),
      nextStatus,
      passStatus,
      failStatus,
      incidentTagId: config.tags.incidentTagId,
      incidentBacklog: '待开始',
    })
  }

  async dispatch(
    ctx: CivHostContext,
    req: CivDispatchRequest,
    options?: { automatic?: boolean; wsId?: string; skipTurnIncrement?: boolean },
  ): Promise<CivDispatchResult> {
    const wsId = this.workspaceIdOf(options?.wsId)
    const rt = this.runtimeOf(wsId)
    const snapshot = await this.readState(ctx, { autoBootstrap: true, wsId })
    const { config } = snapshot

    // 1. Next Turn engine: advance turn counter and execute highest-urgency action
    if (req.action === 'next-turn') {
      if (!options?.skipTurnIncrement) {
        rt.turn += 1
        await this.saveWorkspaceState(ctx.database, wsId, config).catch(() => undefined)
      }
      const topAction = snapshot.turnQueue[0]
      if (!topAction) {
        this.pushLog(wsId, {
          tone: 'info',
          text: `⏭️ 进入第 ${rt.turn} 轮，当前无待处理事项`,
        })
        return { ok: true, message: `已进入第 ${rt.turn} 轮`, turn: rt.turn }
      }
      const inner = await this.dispatch(ctx, topAction.dispatch, {
        wsId,
        automatic: options?.automatic,
        skipTurnIncrement: true,
      })
      return {
        ...inner,
        turn: rt.turn,
        selectedAction: topAction,
      }
    }

    // 2. Run Quality Gate
    if (req.action === 'run-gate') {
      if (!req.targetNodeId) throw new Error('缺少 targetNodeId')
      const gateResult = await this.runGate(ctx, req.targetNodeId, {
        spawnIncidentOnFail: req.spawnIncidentOnFail,
        wsId,
      })
      return {
        ok: gateResult.passed,
        message: gateResult.passed
          ? `门禁通过（${gateResult.metricValue}）`
          : `门禁告警（${gateResult.metricValue}）`,
        spawnedIncidentId: gateResult.spawnedIncidentId,
        gateResult,
      }
    }

    // 3. Reset Fuse
    if (req.action === 'reset-fuse') {
      if (!req.targetNodeId) throw new Error('缺少 targetNodeId')
      const cleanId = req.targetNodeId.startsWith('/') ? req.targetNodeId : `/${req.targetNodeId}`
      const target = snapshot.graph.nodes.find((n) => n.id === cleanId || n.recordId === req.targetNodeId)
      if (!target) throw new Error(`未找到目标节点：${req.targetNodeId}`)
      await this.updateNode(
        ctx,
        {
          nodeId: target.id,
          tagId: target.tagId,
          values: { 状态: '待开始' },
        },
        wsId,
      )
      rt.cooldowns.delete(target.id)
      rt.activeLocks.delete(target.id)
      this.pushLog(wsId, {
        tone: 'good',
        text: `🔓 已解除「${target.title}」熔断，重试次数已归零`,
      })
      return { ok: true, message: `已解除「${target.title}」熔断` }
    }

    // 4. Scout Patrol
    if (req.action === 'scout') {
      const role: CivUnitRole = req.role ?? 'scout'
      const ensured = ctx.database.action
        ? await this.ensureRoleAgent(ctx, config, role, snapshot.agents, wsId, req.agentId)
        : null
      if (ensured && ctx.database.action) {
        if (ensured.busy) {
          return { ok: false, message: '巡检 Agent 正忙，请稍后再试', sessionId: ensured.id }
        }
        const domainSummary = snapshot.districts
          .map((d) => `${d.title}(${d.nodeCount}项/${d.activeIncidents}缺陷)`)
          .join('、')
        const gateSummary = snapshot.graph.nodes
          .filter((n) => n.kind === 'quality_gate')
          .map((g) => `${g.title}[${g.statusText}]`)
          .join('、')
        const summary = [
          `当前第 ${rt.turn} 轮（${snapshot.metrics.eraLabel}），健康度 ${snapshot.metrics.stability}，已交付 ${snapshot.metrics.science}。`,
          domainSummary ? `模块分布：${domainSummary}。` : '当前尚无模块节点。',
          gateSummary ? `门禁状态：${gateSummary}。` : '',
        ]
          .filter(Boolean)
          .join('\n')

        const prompt =
          renderTemplate(config.units.scout.prompt, {
            projectName: config.project.name || '当前工作区',
            projectPath: config.project.cwd || '(工作区根目录)',
            defaultCollection: config.project.defaultCollection || '/pages',
            incidentTagId: config.tags.incidentTagId,
            incidentBacklog: DEFAULT_INCIDENT_STATES.backlog,
          }) + `\n\n${summary}`

        const targetCoord = snapshot.districts[0]?.center ?? { q: 0, r: 0 }
        const prevCoord = rt.unitMotion.get('scout')?.coord ?? ROLE_HOME_COORD.scout
        rt.unitMotion.set('scout', {
          coord: targetCoord,
          path: findHexPath(prevCoord, targetCoord, snapshot.tiles),
          updatedAt: Date.now(),
        })

        await this.sendToAgent(ctx, ensured.id, prompt)
        this.pushLog(wsId, {
          tone: 'info',
          sessionId: ensured.id,
          text: `🔭 已派发「${ensured.title}」巡检代码库与门禁基线`,
        })
        return { ok: true, message: `已派发「${ensured.title}」执行巡检`, sessionId: ensured.id }
      }

      // Fallback: run configured gates when no agent action is available
      const runnableGates = snapshot.graph.nodes.filter(
        (n) => n.kind === 'quality_gate' && Boolean(n.gate?.command),
      )
      if (runnableGates.length > 0) {
        let passed = 0
        let failed = 0
        for (const gate of runnableGates) {
          const res = await this.runGate(ctx, gate.id, { spawnIncidentOnFail: true, wsId })
          if (res.passed) passed += 1
          else failed += 1
        }
        return {
          ok: failed === 0,
          message: `已代跑门禁巡检：通过 ${passed} 项，告警 ${failed} 项`,
        }
      }
      return { ok: false, message: '暂无可用巡检 Agent 或可执行门禁' }
    }

    // 5. Targeted actions: build / fix / verify / chronicle
    if (!req.targetNodeId) throw new Error('缺少 targetNodeId')
    const cleanId = req.targetNodeId.startsWith('/') ? req.targetNodeId : `/${req.targetNodeId}`
    const target = snapshot.graph.nodes.find((n) => n.id === cleanId || n.recordId === req.targetNodeId)
    if (!target) throw new Error(`未找到目标节点：${req.targetNodeId}`)

    const defaultRole: CivUnitRole =
      req.action === 'build'
        ? 'builder'
        : req.action === 'fix'
          ? 'fixer'
          : req.action === 'verify'
            ? 'qa'
            : 'chronicler'
    const role: CivUnitRole = req.role ?? defaultRole

    if ((role === 'fixer' || role === 'builder') && target.fused) {
      return {
        ok: false,
        message: `「${target.title}」已触发熔断（重试 ${target.retries}/${config.safety.maxRetries}），请先解除熔断`,
      }
    }
    if (rt.activeLocks.has(target.id)) {
      return { ok: false, message: `「${target.title}」已有 Agent 正在处理中` }
    }
    if (options?.automatic && rt.activeLocks.size >= config.safety.maxConcurrent) {
      return { ok: false, message: `已达并发上限（${config.safety.maxConcurrent}），等待空闲槽位` }
    }

    const lastAt = rt.cooldowns.get(target.id) ?? 0
    if (options?.automatic && Date.now() - lastAt < config.safety.recordCooldownSec * 1000) {
      return { ok: false, message: '该节点仍在冷却期内，跳过自动调度' }
    }

    const ensured = ctx.database.action
      ? await this.ensureRoleAgent(ctx, config, role, snapshot.agents, wsId, req.agentId)
      : null

    if (!ensured || !ctx.database.action) {
      if (role === 'chronicler') {
        const report = await ctx.database.create(config.project.defaultCollection || '/pages', [
          { title: `研发复盘：${target.title}` },
        ])
        const reportId = extractCreatedId(report)
        if (reportId && ctx.database.writeContent) {
          await ctx.database
            .writeContent(
              `${config.project.defaultCollection || '/pages'}/${reportId}`,
              [
                `# 研发复盘：${target.title}`,
                '',
                `- 源节点：\`${target.id}\``,
                `- 状态：\`${target.statusText}\``,
                `- 关联上下文：${this.buildNodeContextText(target, snapshot.graph.nodes)}`,
                `- 生成时间：${new Date().toISOString()}`,
              ].join('\n'),
            )
            .catch(() => undefined)
        }
        rt.chronicledIds.add(target.id)
        this.pushLog(wsId, {
          tone: 'good',
          text: `📜 已为「${target.title}」生成研发复盘页面`,
        })
        return { ok: true, message: `已生成「${target.title}」研发复盘页面` }
      }
      return {
        ok: false,
        message: `当前环境无法自动创建「${CIV_UNIT_ROLE_META[role].label}」，请在配置抽屉中手动绑定 Agent`,
      }
    }

    if (ensured.busy) {
      return {
        ok: false,
        message: `${CIV_UNIT_ROLE_META[role].label}「${ensured.title}」正忙`,
        sessionId: ensured.id,
      }
    }

    const prompt = this.buildRolePrompt(config, role, target, snapshot.graph.nodes)
    const startedAt = Date.now()
    const targetCoord = snapshot.tiles.find((t) => t.nodeId === target.id)?.coord ?? { q: 0, r: 0 }
    const prevCoord = rt.unitMotion.get(role)?.coord ?? ROLE_HOME_COORD[role]

    rt.activeLocks.set(target.id, { role, agentId: ensured.id, startedAt, seenBusy: false })
    rt.cooldowns.set(target.id, startedAt)
    rt.unitMotion.set(role, {
      coord: targetCoord,
      path: findHexPath(prevCoord, targetCoord, snapshot.tiles),
      targetNodeId: target.id,
      updatedAt: startedAt,
    })

    try {
      if (role === 'builder' || role === 'fixer') {
        this.mutatingKeys.add(target.id)
        await mergeRecordTag(ctx.database, target.id, target.tagId, {
          状态: '进行中',
          负责小人: ensured.title,
          关联会话: ensured.id,
        })
        setTimeout(() => this.mutatingKeys.delete(target.id), 300)
      } else if (role === 'qa') {
        this.mutatingKeys.add(target.id)
        await mergeRecordTag(ctx.database, target.id, target.tagId, {
          关联会话: ensured.id,
        })
        setTimeout(() => this.mutatingKeys.delete(target.id), 300)
      } else if (role === 'chronicler') {
        rt.chronicledIds.add(target.id)
      }

      await this.sendToAgent(ctx, ensured.id, prompt)

      this.pushLog(wsId, {
        tone: 'info',
        sessionId: ensured.id,
        text: `${CIV_UNIT_ROLE_META[role].emoji} 已派遣「${ensured.title}」前往处理「${target.title}」`,
      })
      return {
        ok: true,
        message: `已派遣「${ensured.title}」执行${CIV_UNIT_ROLE_META[role].label}任务`,
        sessionId: ensured.id,
      }
    } catch (error) {
      const cur = rt.activeLocks.get(target.id)
      if (cur?.agentId === ensured.id) rt.activeLocks.delete(target.id)
      throw error
    }
  }

  /** 一键导入体验文明：3 #模块 + 1 #里程碑 + 4 #需求 + 2 #缺陷 + 2 #门禁（全量原生 BIU ref/multi-ref 联结）。 */
  async applyStarterPreset(
    ctx: CivHostContext,
    wsIdArg?: string,
  ): Promise<{ created: string[]; count: number }> {
    const wsId = this.workspaceIdOf(wsIdArg)
    const snapshot = await this.readState(ctx, { autoBootstrap: true, wsId })
    const existingByTitle = new Map(snapshot.graph.nodes.map((n) => [n.title, n]))
    const created: string[] = []

    const ensureNode = async (req: CivCreateNodeRequest): Promise<{ nodeId: string; recordId: string }> => {
      const existing = existingByTitle.get(req.title)
      if (existing) {
        return { nodeId: existing.id, recordId: existing.recordId }
      }
      const res = await this.createNode(ctx, req, wsId)
      created.push(res.nodeId)
      return { nodeId: res.nodeId, recordId: res.recordId }
    }

    // 1. 1 Project Milestone (#项目)
    const milestone = await ensureNode({
      kind: 'milestone',
      title: 'v1.0 文明沙盘发布',
      content: '# v1.0 文明沙盘发布\n\n完成《文明：代码》硅谷研发沙盘核心闭环！',
      values: { 状态: '进行中', 优先级: 'P0', 记录类型: '版本里程碑', 完成进度: 25 },
    })

    // 2. 3 Products (#产品)
    const domRender = await ensureNode({
      kind: 'domain',
      title: '渲染引擎',
      content: '# 渲染引擎\n\n负责六边形沙盘 WebGL2 实例化渲染、夜间微缩硅谷景观与建筑辉光。',
      values: { 状态: '进行中', 优先级: 'P0', 交付类型: 'PRD', 所属项目: milestone.recordId },
    })
    const domHost = await ensureNode({
      kind: 'domain',
      title: '插件宿主',
      content: '# 插件宿主\n\n负责 StoreCapability 沙箱隔离、五维超标签引导与原生 Agent 编排。',
      values: { 状态: '进行中', 优先级: 'P0', 交付类型: '场景方案', 所属项目: milestone.recordId },
    })
    const domStorage = await ensureNode({
      kind: 'domain',
      title: '数据存储',
      content: '# 数据存储\n\n负责跨表 ref / multi-ref 知识图谱索引、父子容器聚合与阶段快照持久化。',
      values: { 状态: '进行中', 优先级: 'P1', 交付类型: '原型思路', 所属项目: milestone.recordId },
    })

    // 3. 2 Designs (#设计: 1 P0 阻塞 workHost + 1 P1)
    const designLock = await ensureNode({
      kind: 'incident',
      title: '沙箱事件循环并发锁竞争',
      content: '# 沙箱事件循环并发锁竞争\n\n高频 `database/change` 通知下出现短时并发调度竞争，正阻塞回合调度主线。',
      values: {
        状态: '待开始',
        优先级: 'P0',
        设计类型: '交互方案',
        评审状态: '需调整',
        关联产品: domHost.recordId,
      },
    })
    await ensureNode({
      kind: 'incident',
      title: '高分屏下海岸线锯齿抖动',
      content: '# 高分屏下海岸线锯齿抖动\n\n2x 缩放比下低模海岸边缘偶发轻微深度抖动，需微调近裁剪面与坡度。',
      values: {
        状态: '待开始',
        优先级: 'P1',
        设计类型: '3D动效',
        评审状态: '待评审',
        关联产品: domStorage.recordId,
      },
    })

    // 4. 4 Dev Tasks (#开发: 已完成 / 待验收 / 进行中(被阻塞) / 待开始)
    const work1 = await ensureNode({
      kind: 'work_item',
      title: '六边形轴坐标拾取与低模渲染',
      content: '# 六边形轴坐标拾取与低模渲染\n\n已完成 $O(1)$ 轴坐标拾取与夜间硅谷低模建筑渲染管线。',
      values: {
        状态: '已完成',
        优先级: 'P0',
        任务类型: '功能开发',
        代码目录: 'packages/core-renderer',
        关联上游: [domRender.recordId],
      },
    })
    const work2 = await ensureNode({
      kind: 'work_item',
      title: '双色国界线与战争迷雾边缘着色',
      content: '# 双色国界线与战争迷雾边缘着色\n\n已完成夜间五标签发光边框与视图滤镜，待验收。',
      values: {
        状态: '待验收',
        优先级: 'P1',
        任务类型: '性能优化',
        代码目录: 'packages/core-renderer',
        关联上游: [domRender.recordId],
      },
    })
    const workHost = await ensureNode({
      kind: 'work_item',
      title: '回合调度引擎与 Agent 自动孵化',
      content: '# 回合调度引擎与 Agent 自动孵化\n\n实现阶段快照归档与原生 Agent 专家调度。',
      values: {
        状态: '进行中',
        优先级: 'P0',
        任务类型: '架构重构',
        代码目录: 'packages/core-plugin-system',
        关联上游: [domHost.recordId],
        前置依赖: [designLock.recordId],
      },
    })
    const work4 = await ensureNode({
      kind: 'work_item',
      title: '跨表 ref 知识图谱增量索引',
      content: '# 跨表 ref 知识图谱增量索引\n\n计划支持大规模工作区下的增量图谱编译与坐标持久化。',
      values: {
        状态: '待开始',
        优先级: 'P1',
        任务类型: '功能开发',
        代码目录: 'packages/core-file-system',
        关联上游: [domStorage.recordId],
      },
    })

    // 5. 2 Tests (#测试)
    await ensureNode({
      kind: 'quality_gate',
      title: '沙盘帧率与实例化门禁',
      content: '# 沙盘帧率与实例化门禁\n\n确保静态与动态场景总实例数轻量化、帧耗时低于阈值。',
      values: {
        状态: '已完成',
        优先级: 'P1',
        校验命令: `node -e "console.log('CIV_METRIC=38')"`,
        指标阈值: 60,
        最新结果: '通过',
        验证对象: [work1.recordId, work2.recordId],
      },
    })
    await ensureNode({
      kind: 'quality_gate',
      title: '沙箱权限与类型安全门禁',
      content: '# 沙箱权限与类型安全门禁\n\n确保商店插件严格遵守白名单能力并通过类型校验。',
      values: {
        状态: '已完成',
        优先级: 'P1',
        校验命令: `node -e "console.log('CIV_METRIC=38')"`,
        指标阈值: 80,
        最新结果: '通过',
        验证对象: [workHost.recordId],
      },
    })

    // Link all 4 dev tasks into #项目 统筹范围
    await this.updateNode(
      ctx,
      {
        nodeId: milestone.nodeId,
        values: {
          统筹范围: [work1.recordId, work2.recordId, workHost.recordId, work4.recordId],
        },
      },
      wsId,
    ).catch(() => undefined)

    this.pushLog(wsId, {
      tone: 'good',
      text: `✨ 已生成示例研发项目（新增 ${created.length} 个原生 Page 节点，3 个模块 + 1 个里程碑 + 2 道门禁）`,
    })

    return { created, count: created.length }
  }

  /** 响应原生 database/change 事件：在 auto 模式下自动驱动解阻、验收与门禁防线。 */
  async onDatabaseChange(ctx: CivHostContext, changedPath?: string, wsIdArg?: string): Promise<void> {
    if (changedPath && this.mutatingKeys.has(changedPath)) return
    const wsId = this.workspaceIdOf(wsIdArg)
    const rt = this.runtimeOf(wsId)
    const now = Date.now()
    if (now - rt.lastAutoScanAt < 800) return
    rt.lastAutoScanAt = now

    let snapshot: CivWorldSnapshot
    try {
      snapshot = await this.readState(ctx, { autoBootstrap: false, wsId })
    } catch {
      return
    }

    if (snapshot.config.mode !== 'auto') return

    // In auto mode, pick top actionable item respecting concurrency & cooldown guardrails
    for (const action of snapshot.turnQueue) {
      if (action.category === 'scout' || action.category === 'reset_fuse') continue
      if (rt.activeLocks.size >= snapshot.config.safety.maxConcurrent) break
      const role = action.dispatch.role
      if (role && !snapshot.config.units[role]?.enabled) continue
      await this.dispatch(ctx, action.dispatch, { automatic: true, wsId }).catch(() => undefined)
    }
  }
}
