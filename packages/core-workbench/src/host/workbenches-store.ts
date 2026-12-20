import { allocateRecordId } from '@biu/type-file-system'
import { currentTenantScope } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { mergeInspectorBind, normalizeInspectorBind, type SessionInspectorBind } from '@biu/types/session'
import {
  normalizeWorkbenchKind,
  WORKBENCH_PRESETS,
  type DeclarativeLayoutNode,
  type WorkbenchDefinition,
  type WorkbenchKind,
  type WorkbenchWindowKind,
  type WorkbenchWindowTarget,
} from '@biu/types/workbench'
import { buildBindFromDeclarativeLayout } from './workbench-helpers.ts'

export const DEFAULT_WORKBENCH_ID = 'default'
const KEY_PREFIX = 'workbench:'
const ALLOWED_WINDOW_KINDS = new Set<WorkbenchWindowKind>([
  'record',
  'collection',
  'terminal',
  'plugin',
  'home',
  'directory',
  'observability',
])

export interface WorkbenchScopeOverride {
  workspaceId?: string
  accountId?: string
}

export interface CreateWorkbenchInput {
  id?: string
  name: string
  kind?: WorkbenchKind
  icon?: string
  description?: string
  preferredWindowKinds?: readonly string[]
  bind?: SessionInspectorBind
  layout?: DeclarativeLayoutNode<WorkbenchWindowTarget>
  ownerAccountId?: string
}

export interface UpdateWorkbenchInput {
  name?: string
  kind?: WorkbenchKind
  icon?: string | null
  description?: string | null
  preferredWindowKinds?: readonly string[]
  bind?: SessionInspectorBind
  /** When true, replaces `bind` wholesale instead of merging with previous `bind`. */
  replaceBind?: boolean
}

function normalizeWorkspaceKey(workspaceId: string | undefined): string {
  return String(workspaceId ?? '').trim() || 'default'
}

function storageKey(workspaceId: string, id: string): string {
  return `${KEY_PREFIX}${normalizeWorkspaceKey(workspaceId)}:${id}`
}

function storagePrefix(workspaceId: string): string {
  return `${KEY_PREFIX}${normalizeWorkspaceKey(workspaceId)}:`
}

function cleanId(raw: unknown): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  return /^[a-zA-Z0-9_-]{1,64}$/.test(trimmed) ? trimmed : ''
}

function normalizePreferredKinds(raw: unknown): WorkbenchWindowKind[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: WorkbenchWindowKind[] = []
  for (const item of raw) {
    const k = String(item ?? '').trim() as WorkbenchWindowKind
    if (ALLOWED_WINDOW_KINDS.has(k) && !out.includes(k)) {
      out.push(k)
    }
  }
  return out
}

const MAX_WORKBENCH_ICON_LEN = 256 * 1024

function normalizeWorkbenchIcon(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, MAX_WORKBENCH_ICON_LEN)
}

function normalizeDefinition(raw: unknown, fallbackWorkspaceId: string): WorkbenchDefinition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = cleanId(rec.id)
  const name = typeof rec.name === 'string' ? rec.name.trim().slice(0, 80) : ''
  if (!id || !name) return null
  const kind = normalizeWorkbenchKind(rec.kind, 'custom')
  const preset = WORKBENCH_PRESETS[kind]
  const workspaceId = normalizeWorkspaceKey(
    typeof rec.workspaceId === 'string' ? rec.workspaceId : fallbackWorkspaceId,
  )
  const ownerAccountId =
    typeof rec.ownerAccountId === 'string' && rec.ownerAccountId.trim()
      ? rec.ownerAccountId.trim()
      : undefined
  const icon = normalizeWorkbenchIcon(rec.icon)
  const description =
    typeof rec.description === 'string' && rec.description.trim()
      ? rec.description.trim().slice(0, 500)
      : undefined
  const preferredWindowKinds = normalizePreferredKinds(rec.preferredWindowKinds)
  const bind =
    normalizeInspectorBind(rec.bind) ?? buildBindFromDeclarativeLayout(preset.defaultLayout)
  const revision =
    typeof rec.revision === 'number' && Number.isInteger(rec.revision) && rec.revision >= 1
      ? rec.revision
      : 1
  const createdAt =
    typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) && rec.createdAt > 0
      ? rec.createdAt
      : Date.now()
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
      ? rec.updatedAt
      : createdAt

  return {
    id,
    workspaceId,
    ...(ownerAccountId ? { ownerAccountId } : {}),
    name,
    kind,
    ...(icon ? { icon } : {}),
    ...(description ? { description } : {}),
    ...(preferredWindowKinds ? { preferredWindowKinds } : {}),
    bind,
    revision,
    createdAt,
    updatedAt,
  }
}

export function buildDefaultWorkbench(workspaceId: string, now = Date.now()): WorkbenchDefinition {
  const preset = WORKBENCH_PRESETS.general
  return {
    id: DEFAULT_WORKBENCH_ID,
    workspaceId: normalizeWorkspaceKey(workspaceId),
    name: preset.labelZh,
    kind: 'general',
    icon: preset.icon,
    description: preset.descriptionZh,
    preferredWindowKinds: [...preset.preferredWindowKinds],
    bind: buildBindFromDeclarativeLayout(preset.defaultLayout),
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }
}

function isVisibleToAccount(wb: WorkbenchDefinition, accountId: string): boolean {
  if (!wb.ownerAccountId) return true
  return wb.ownerAccountId === accountId
}

export class WorkbenchesStore {
  private sqlDriver: SqlDriverPort | null = null
  private ownsDriver = false
  private workspaceResolver: (() => string) | null = null
  /** In-memory store used when no SqlDriverPort is attached (or collab_state is absent in minimal tests). */
  private memory = new Map<string, WorkbenchDefinition>()
  private lastTs = 0

  constructor(driver?: SqlDriverPort | null, opts?: { ownsDriver?: boolean }) {
    if (driver) {
      this.attachSqlDriver(driver, opts)
    }
  }

  private nextTs(): number {
    const now = Date.now()
    this.lastTs = now > this.lastTs ? now : this.lastTs + 1
    return this.lastTs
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
    if (prev && owned) {
      void prev.close().catch(() => undefined)
    }
    return this
  }

  sqlDriverPort(): SqlDriverPort | null {
    return this.sqlDriver
  }

  private resolveScope(override?: WorkbenchScopeOverride): { workspaceId: string; accountId: string } {
    const scope = currentTenantScope()
    const rawWs =
      (override?.workspaceId ?? '').trim() ||
      scope.workspaceId ||
      (this.workspaceResolver?.() ?? '').trim()
    const accountId = (override?.accountId ?? scope.accountId).trim()
    return {
      workspaceId: normalizeWorkspaceKey(rawWs),
      accountId,
    }
  }

  private driverFor(workspaceId: string): SqlDriverPort | null {
    if (!this.sqlDriver) return null
    const rawWs = workspaceId === 'default' ? '' : workspaceId
    if (rawWs && typeof this.sqlDriver.forWorkspace === 'function') {
      return this.sqlDriver.forWorkspace(rawWs)
    }
    return this.sqlDriver
  }

  private async readAllFromStorageAsync(workspaceId: string): Promise<WorkbenchDefinition[]> {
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
        const out: WorkbenchDefinition[] = []
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.value) as unknown
            const wb = normalizeDefinition(parsed, workspaceId)
            if (wb && wb.workspaceId === workspaceId) out.push(wb)
          } catch {
            /* skip corrupt row */
          }
        }
        return out
      } catch {
        // Fall through to in-memory map if collab_state is unavailable in minimal test drivers
      }
    }
    const out: WorkbenchDefinition[] = []
    for (const [k, wb] of this.memory.entries()) {
      if (k.startsWith(prefix)) out.push(structuredClone(wb))
    }
    return out
  }

  private async readOneFromStorageAsync(workspaceId: string, id: string): Promise<WorkbenchDefinition | null> {
    const key = storageKey(workspaceId, id)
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
        return normalizeDefinition(JSON.parse(row.value) as unknown, workspaceId)
      } catch {
        // Fall through to in-memory map
      }
    }
    const hit = this.memory.get(key)
    return hit ? structuredClone(hit) : null
  }

  private async writeOneToStorageAsync(wb: WorkbenchDefinition): Promise<void> {
    const key = storageKey(wb.workspaceId, wb.id)
    const driver = this.driverFor(wb.workspaceId)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        await executeNativeOrFallback(
          driver,
          `INSERT INTO collab_state (key, value) VALUES (${p.add(key)}, ${p.add(JSON.stringify(wb))})
           ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`,
          p.params,
        )
        return
      } catch {
        // Fall through to in-memory map
      }
    }
    this.memory.set(key, structuredClone(wb))
  }

  private async deleteOneFromStorageAsync(workspaceId: string, id: string): Promise<boolean> {
    const key = storageKey(workspaceId, id)
    const driver = this.driverFor(workspaceId)
    if (driver) {
      try {
        const p = createSqlParams(driver.dialect)
        const res = await executeNativeOrFallback(
          driver,
          `DELETE FROM collab_state WHERE key = ${p.add(key)}`,
          p.params,
        )
        return Number(res.changes) > 0
      } catch {
        // Fall through to in-memory map
      }
    }
    return this.memory.delete(key)
  }

  async ensureDefaultAsync(override?: WorkbenchScopeOverride): Promise<WorkbenchDefinition> {
    const { workspaceId } = this.resolveScope(override)
    const existing = await this.readOneFromStorageAsync(workspaceId, DEFAULT_WORKBENCH_ID)
    if (existing) return existing
    const created = buildDefaultWorkbench(workspaceId, this.nextTs())
    await this.writeOneToStorageAsync(created)
    return created
  }

  async listAsync(override?: WorkbenchScopeOverride): Promise<WorkbenchDefinition[]> {
    const { workspaceId, accountId } = this.resolveScope(override)
    let items = (await this.readAllFromStorageAsync(workspaceId)).filter((wb) =>
      isVisibleToAccount(wb, accountId),
    )
    if (items.length === 0) {
      const seeded = await this.ensureDefaultAsync({ workspaceId, accountId })
      items = [seeded]
    }
    return items.sort((a, b) => {
      if (a.id === DEFAULT_WORKBENCH_ID && b.id !== DEFAULT_WORKBENCH_ID) return -1
      if (b.id === DEFAULT_WORKBENCH_ID && a.id !== DEFAULT_WORKBENCH_ID) return 1
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
      return a.id.localeCompare(b.id)
    })
  }

  async getAsync(id: string, override?: WorkbenchScopeOverride): Promise<WorkbenchDefinition | null> {
    const targetId = cleanId(id)
    if (!targetId) return null
    const { workspaceId, accountId } = this.resolveScope(override)
    let found = await this.readOneFromStorageAsync(workspaceId, targetId)
    if (!found && targetId === DEFAULT_WORKBENCH_ID) {
      found = await this.ensureDefaultAsync({ workspaceId, accountId })
    }
    if (!found || !isVisibleToAccount(found, accountId)) return null
    return found
  }

  async createAsync(
    input: CreateWorkbenchInput,
    override?: WorkbenchScopeOverride,
  ): Promise<WorkbenchDefinition> {
    const { workspaceId, accountId } = this.resolveScope(override)
    const name = String(input.name ?? '').trim().slice(0, 80)
    if (!name) throw new Error('workbench name is required')

    const kind = normalizeWorkbenchKind(input.kind, 'custom')
    const preset = WORKBENCH_PRESETS[kind]

    let id = cleanId(input.id)
    if (id) {
      const existing = await this.readOneFromStorageAsync(workspaceId, id)
      if (existing) throw new Error(`workbench already exists: ${id}`)
    } else {
      id = allocateRecordId()
      for (let tries = 0; tries < 8; tries += 1) {
        const exists = await this.readOneFromStorageAsync(workspaceId, id)
        if (!exists) break
        id = allocateRecordId()
      }
    }

    const bind = input.bind
      ? (normalizeInspectorBind(input.bind) ?? buildBindFromDeclarativeLayout(preset.defaultLayout))
      : input.layout
        ? buildBindFromDeclarativeLayout(input.layout)
        : buildBindFromDeclarativeLayout(preset.defaultLayout)

    const now = this.nextTs()
    const icon = normalizeWorkbenchIcon(input.icon) ?? preset.icon
    const description =
      typeof input.description === 'string' && input.description.trim()
        ? input.description.trim().slice(0, 500)
        : preset.descriptionZh
    const preferredWindowKinds =
      normalizePreferredKinds(input.preferredWindowKinds) ?? [...preset.preferredWindowKinds]
    const ownerAccountId = (input.ownerAccountId ?? accountId).trim() || undefined

    const wb: WorkbenchDefinition = {
      id,
      workspaceId,
      ...(ownerAccountId ? { ownerAccountId } : {}),
      name,
      kind,
      ...(icon ? { icon } : {}),
      ...(description ? { description } : {}),
      preferredWindowKinds,
      bind,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    }

    await this.writeOneToStorageAsync(wb)
    return wb
  }

  async updateAsync(
    id: string,
    patch: UpdateWorkbenchInput,
    override?: WorkbenchScopeOverride,
  ): Promise<WorkbenchDefinition> {
    const targetId = cleanId(id)
    if (!targetId) throw new Error(`unknown workbench: ${id}`)
    const { workspaceId, accountId } = this.resolveScope(override)
    const current = await this.getAsync(targetId, { workspaceId, accountId })
    if (!current) throw new Error(`unknown workbench: ${id}`)

    const next: WorkbenchDefinition = { ...current }
    if (patch.name !== undefined) {
      const trimmed = String(patch.name).trim().slice(0, 80)
      if (!trimmed) throw new Error('workbench name cannot be empty')
      next.name = trimmed
    }
    if (patch.kind !== undefined) {
      next.kind = normalizeWorkbenchKind(patch.kind, current.kind)
    }
    if (patch.icon !== undefined) {
      const normalizedIcon = patch.icon === null ? undefined : normalizeWorkbenchIcon(String(patch.icon))
      if (!normalizedIcon) delete next.icon
      else next.icon = normalizedIcon
    }
    if (patch.description !== undefined) {
      if (patch.description === null || !String(patch.description).trim()) delete next.description
      else next.description = String(patch.description).trim().slice(0, 500)
    }
    if (patch.preferredWindowKinds !== undefined) {
      const cleaned = normalizePreferredKinds(patch.preferredWindowKinds)
      if (cleaned) next.preferredWindowKinds = cleaned
    }
    if (patch.bind !== undefined) {
      if (patch.replaceBind) {
        next.bind = normalizeInspectorBind(patch.bind) ?? current.bind
      } else {
        next.bind = mergeInspectorBind(current.bind, patch.bind) ?? current.bind
      }
    }
    next.revision = (typeof current.revision === 'number' && Number.isInteger(current.revision) && current.revision >= 1 ? current.revision : 1) + 1
    next.updatedAt = this.nextTs()
    await this.writeOneToStorageAsync(next)
    return next
  }

  async removeAsync(id: string, override?: WorkbenchScopeOverride): Promise<boolean> {
    const targetId = cleanId(id)
    if (!targetId) throw new Error(`unknown workbench: ${id}`)
    if (targetId === DEFAULT_WORKBENCH_ID) {
      throw new Error('default workbench cannot be deleted')
    }
    const { workspaceId, accountId } = this.resolveScope(override)
    const current = await this.getAsync(targetId, { workspaceId, accountId })
    if (!current) throw new Error(`unknown workbench: ${id}`)
    const all = await this.listAsync({ workspaceId, accountId })
    if (all.length <= 1) {
      throw new Error('cannot delete the last remaining workbench')
    }
    return this.deleteOneFromStorageAsync(workspaceId, targetId)
  }

  async purgeWorkspaceAsync(workspaceId: string): Promise<void> {
    const ws = normalizeWorkspaceKey(workspaceId)
    const prefix = storagePrefix(ws)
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
    if (prev && owned) {
      void prev.close().catch(() => undefined)
    }
  }
}
