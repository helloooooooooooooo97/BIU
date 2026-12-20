import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { Service, type Context } from 'cordis'
import {
  currentAccountId,
  currentAgentId,
  currentRequestWorkspaceId,
  currentWorkspace,
  dataHome,
} from '@biu/host-runtime/data-paths'
import {
  getDatabasePort,
  getHttpPort,
  getPluginStorePort,
  getRealtimePort,
  getSqlDriverPort,
} from '@biu/host-runtime/ports'
import { resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import { normalizeInspectorBind, type SessionConfig, type SessionInspectorBind, type SessionRecord } from '@biu/types/session'
import {
  allOpenedTabs,
  buildWorkbenchLayoutView,
  normalizeWorkbenchKind,
  WORKBENCH_PRESETS,
  workbenchTargetCollectionPath,
  workbenchTargetFromTabAndDbPath,
  workbenchTargetToDbPath,
  type DeclarativeLayoutNode,
  type WorkbenchAckPayload,
  type WorkbenchCommand,
  type WorkbenchCommandOp,
  type WorkbenchDefinition,
  type WorkbenchKind,
  type WorkbenchLayoutView,
  type WorkbenchLiveStatePayload,
  type WorkbenchMode,
  type WorkbenchWindowTarget,
} from '@biu/types/workbench'
import { applyOpToBind, buildBindFromDeclarativeLayout } from './workbench-helpers.ts'
import {
  DEFAULT_WORKBENCH_ID,
  WorkbenchesStore,
  type CreateWorkbenchInput,
  type UpdateWorkbenchInput,
} from './workbenches-store.ts'
import { workbenchesCollection } from './workbenches-collection.ts'

export const DEFAULT_WORKBENCH_ACK_TIMEOUT_MS = 1500
const LIVE_STATE_TTL_MS = 10 * 60 * 1000
const MAX_LIVE_STATES = 512

export interface WorkbenchServiceOptions {
  ackTimeoutMs?: number
}

export interface AgentClientContextInput {
  agentId: string
  clientId?: string
  workspaceId?: string
  accountId?: string
  workbenchMode?: WorkbenchMode
  workbenchId?: string
  workbenchOpen?: boolean
}

export interface StoredLiveState {
  clientId: string
  workspaceId: string
  accountId: string
  agentId?: string
  workbenchOpen?: boolean
  mode: WorkbenchMode
  workbenchId: string
  layout: WorkbenchLayoutView
  bind?: SessionInspectorBind
  updatedAt: number
}

interface StoredAgentClientContext {
  agentId: string
  clientId?: string
  workspaceId: string
  accountId: string
  workbenchMode?: WorkbenchMode
  workbenchId?: string
  workbenchOpen?: boolean
  updatedAt: number
}

interface PendingAck {
  commandId: string
  workspaceId: string
  accountId: string
  targetClientId?: string
  resolve: (ack: WorkbenchAckPayload | null) => void
  timer: ReturnType<typeof setTimeout>
}

export interface WorkbenchCommandResult {
  ok: boolean
  applied: 'live' | 'persisted_only'
  error?: string
  note?: string
  windowId?: string
  paneId?: string
  workbenchId?: string
  mode?: WorkbenchMode
  layout?: WorkbenchLayoutView
  workbench?: WorkbenchDefinition
  workbenches?: WorkbenchDefinition[]
}

export interface WorkbenchCatalogView {
  collections: Array<{ path: string; title?: string; icon?: string }>
  plugins: Array<{ pluginId: string; title?: string; enabled?: boolean }>
  presets: Array<Record<string, unknown>>
}

type SessionsLike = {
  get?(id: string): Promise<SessionRecord | undefined>
  peek?(id: string): SessionRecord | undefined
  patchConfig?(id: string, patch: Partial<SessionConfig> & { inspector?: SessionInspectorBind | null }): Promise<SessionRecord>
}

function normalizeWs(workspaceId: string | undefined): string {
  return String(workspaceId ?? '').trim() || 'default'
}

function liveKey(workspaceId: string, accountId: string, clientId: string): string {
  return `${normalizeWs(workspaceId)}\0${accountId.trim()}\0${clientId.trim()}`
}

function agentKey(workspaceId: string, accountId: string, agentId: string): string {
  return `${normalizeWs(workspaceId)}\0${accountId.trim()}\0${agentId.trim()}`
}

function bindFromLayoutView(layout: WorkbenchLayoutView): SessionInspectorBind {
  const opened = allOpenedTabs(layout.splitTree)
  const pinned: string[] = []
  const dbPaths: Record<string, string> = {}
  const windowMeta: Record<string, Record<string, unknown>> = {}
  for (const pane of layout.panes) {
    for (const win of pane.windows) {
      if (win.pinned && !pinned.includes(win.windowId)) pinned.push(win.windowId)
      const dbPath = workbenchTargetToDbPath(win.target)
      if (dbPath) dbPaths[win.windowId] = dbPath
      if (win.target.kind === 'terminal') {
        const meta: Record<string, unknown> = {}
        if (win.target.terminalId) meta.terminalId = win.target.terminalId
        if (win.target.agentId) meta.agentId = win.target.agentId
        if (win.target.cwd) meta.cwd = win.target.cwd
        if (win.target.launcher) meta.launcher = win.target.launcher
        if (Object.keys(meta).length) windowMeta[win.windowId] = meta
      } else if (win.target.kind === 'plugin' && win.target.params && Object.keys(win.target.params).length) {
        windowMeta[win.windowId] = { params: { ...win.target.params } }
      } else if (win.target.kind === 'observability') {
        const meta: Record<string, unknown> = {}
        if (win.target.traceId) meta.traceId = win.target.traceId
        if (win.target.tab) meta.tab = win.target.tab
        if (Object.keys(meta).length) windowMeta[win.windowId] = meta
      }
    }
  }
  const focusedPane = layout.panes.find((p) => p.paneId === layout.focusedPaneId) ?? layout.panes[0]
  const tab = focusedPane?.activeWindowId || opened[0] || ''
  const raw: SessionInspectorBind = {
    ...(tab ? { tab } : {}),
    opened,
    pinned,
    splitTree: layout.splitTree,
    focusedLeafId: layout.focusedPaneId,
    ...(Object.keys(dbPaths).length ? { dbPaths } : {}),
    ...(Object.keys(windowMeta).length ? { windowMeta } : {}),
  }
  return normalizeInspectorBind(raw) ?? raw
}

function resolveRealPathBestEffort(targetPath: string): string {
  const abs = path.resolve(targetPath)
  const tail: string[] = []
  let cur = abs
  while (true) {
    try {
      const real = realpathSync(cur)
      return tail.length ? path.join(real, ...tail.reverse()) : real
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return abs
      tail.push(path.basename(cur))
      cur = parent
    }
  }
}

export class WorkbenchService extends Service {
  readonly store = new WorkbenchesStore()
  private ackTimeoutMs: number
  private liveStates = new Map<string, StoredLiveState>()
  private latestClientByAgent = new Map<string, StoredAgentClientContext>()
  private pendingAcks = new Map<string, PendingAck>()
  private lastLiveTs = 0

  constructor(ctx: Context, options: WorkbenchServiceOptions = {}) {
    super(ctx, 'workbench')
    this.ackTimeoutMs =
      typeof options.ackTimeoutMs === 'number' && Number.isFinite(options.ackTimeoutMs) && options.ackTimeoutMs > 0
        ? Math.floor(options.ackTimeoutMs)
        : DEFAULT_WORKBENCH_ACK_TIMEOUT_MS

    this.store.setWorkspaceResolver(() => resolveScopedWorkspaceId(ctx))
    const initialDriver = getSqlDriverPort(ctx)
    if (initialDriver) {
      this.store.attachSqlDriver(initialDriver)
    }
    ctx.inject(['sqlDriver'], (inner) => {
      const driver = getSqlDriverPort(inner)
      if (!driver) return
      this.store.attachSqlDriver(driver)
      return () => {
        if (this.store.sqlDriverPort() === driver) {
          this.store.attachSqlDriver(null)
        }
      }
    })
    ctx.inject(['database'], (inner) => {
      inner.database.register(
        workbenchesCollection(this.store, {
          checkBindAccess: (bind) => this.checkBindAccess(bind),
          onCreate: (wb) => {
            this.notifyCommand({ action: 'create_workbench', workbench: wb }, { workbenchId: wb.id, mode: 'independent' })
          },
          onUpdate: (wb) => {
            this.notifyCommand({ action: 'update_workbench', workbench: wb }, { workbenchId: wb.id, mode: 'independent' })
          },
          onRemove: (id, fallbackWorkbenchId) => {
            this.notifyCommand(
              { action: 'delete_workbench', workbenchId: id, fallbackWorkbenchId },
              { workbenchId: fallbackWorkbenchId, mode: 'independent' },
            )
          },
        }),
      )
    })

    ctx.on('tenant/revoked', (payload) => {
      this.pruneTenant(payload.workspaceId, payload.accountId)
    })
    ctx.on('workspace/deleted', (payload) => {
      this.pruneTenant(payload.workspaceId)
      void this.store.purgeWorkspaceAsync(payload.workspaceId).catch(() => undefined)
    })

    ctx.effect(() => () => {
      for (const pending of this.pendingAcks.values()) {
        clearTimeout(pending.timer)
        pending.resolve(null)
      }
      this.pendingAcks.clear()
      this.liveStates.clear()
      this.latestClientByAgent.clear()
      this.store.dispose()
    }, 'workbench.dispose')
  }

  setAckTimeoutMs(ms: number) {
    if (Number.isFinite(ms) && ms > 0) this.ackTimeoutMs = Math.floor(ms)
  }

  private resolveScope(override?: { workspaceId?: string; accountId?: string }): {
    workspaceId: string
    rawWorkspaceId: string
    accountId: string
  } {
    const rawWorkspaceId = (
      (override?.workspaceId ?? '').trim() ||
      currentRequestWorkspaceId().trim() ||
      resolveScopedWorkspaceId(this.ctx).trim()
    )
    const accountId = override?.accountId !== undefined ? override.accountId.trim() : currentAccountId().trim()
    return {
      workspaceId: normalizeWs(rawWorkspaceId),
      rawWorkspaceId,
      accountId,
    }
  }

  private sessionsPort(): SessionsLike | undefined {
    try {
      return this.ctx.get('sessions' as never) as SessionsLike | undefined
    } catch {
      return undefined
    }
  }

  private activeToolMode(): string | undefined {
    try {
      const tools = this.ctx.get('tools' as never) as { activeMode?: () => string } | undefined
      return tools?.activeMode?.()
    } catch {
      return undefined
    }
  }

  private nextLiveTs(): number {
    const now = Date.now()
    this.lastLiveTs = now > this.lastLiveTs ? now : this.lastLiveTs + 1
    return this.lastLiveTs
  }

  private pruneTenant(workspaceId?: string, accountId?: string) {
    const ws = workspaceId ? normalizeWs(workspaceId) : ''
    const acct = String(accountId ?? '').trim()
    for (const [k, state] of [...this.liveStates.entries()]) {
      if ((ws && state.workspaceId !== ws) || (acct && state.accountId !== acct)) continue
      this.liveStates.delete(k)
    }
    for (const [k, item] of [...this.latestClientByAgent.entries()]) {
      if ((ws && item.workspaceId !== ws) || (acct && item.accountId !== acct)) continue
      this.latestClientByAgent.delete(k)
    }
    for (const [commandId, pending] of [...this.pendingAcks.entries()]) {
      if ((ws && pending.workspaceId !== ws) || (acct && pending.accountId !== acct)) continue
      clearTimeout(pending.timer)
      this.pendingAcks.delete(commandId)
      pending.resolve(null)
    }
  }

  private evictStaleLiveStates(now = Date.now()) {
    for (const [k, state] of this.liveStates.entries()) {
      if (now - state.updatedAt > LIVE_STATE_TTL_MS) {
        this.liveStates.delete(k)
      }
    }
    while (this.liveStates.size > MAX_LIVE_STATES) {
      const oldestKey = this.liveStates.keys().next().value
      if (oldestKey === undefined) break
      this.liveStates.delete(oldestKey)
    }
  }

  /**
   * Called by `core-chat` when a user message arrives with `liveContext`, recording which browser
   * tab (`clientId`) and workbench mode/id sent the message so tool calls route accurately.
   */
  recordAgentClientContext(input: AgentClientContextInput): void {
    const agentId = String(input.agentId ?? '').trim()
    if (!agentId) return
    const scope = this.resolveScope({
      workspaceId: input.workspaceId,
      accountId: input.accountId,
    })
    const key = agentKey(scope.workspaceId, scope.accountId, agentId)
    const prev = this.latestClientByAgent.get(key)
    const clientId = typeof input.clientId === 'string' && input.clientId.trim() ? input.clientId.trim() : prev?.clientId
    const workbenchMode = input.workbenchMode ?? prev?.workbenchMode
    const workbenchId =
      typeof input.workbenchId === 'string' && input.workbenchId.trim()
        ? input.workbenchId.trim()
        : prev?.workbenchId
    const workbenchOpen = input.workbenchOpen !== undefined ? input.workbenchOpen : prev?.workbenchOpen
    this.latestClientByAgent.set(key, {
      agentId,
      ...(clientId ? { clientId } : {}),
      workspaceId: scope.workspaceId,
      accountId: scope.accountId,
      ...(workbenchMode ? { workbenchMode } : {}),
      ...(workbenchId ? { workbenchId } : {}),
      ...(workbenchOpen !== undefined ? { workbenchOpen } : {}),
      updatedAt: Date.now(),
    })
  }

  /** Report debounced live layout snapshot from a browser tab (`PUT /api/workbench/live-state`). */
  reportLiveState(
    payload: WorkbenchLiveStatePayload,
    override?: { workspaceId?: string; accountId?: string },
  ): StoredLiveState {
    const clientId = String(payload.clientId ?? '').trim()
    if (!clientId) throw new Error('clientId is required')
    const scope = this.resolveScope(override)
    const now = this.nextLiveTs()
    this.evictStaleLiveStates(now)
    const bind = payload.bind ? normalizeInspectorBind(payload.bind) : bindFromLayoutView(payload.layout)
    const entry: StoredLiveState = {
      clientId,
      workspaceId: scope.workspaceId,
      accountId: scope.accountId,
      ...(payload.agentId ? { agentId: payload.agentId.trim() } : {}),
      ...(payload.workbenchOpen !== undefined ? { workbenchOpen: Boolean(payload.workbenchOpen) } : {}),
      mode: payload.mode === 'independent' ? 'independent' : 'follow',
      workbenchId: String(payload.workbenchId ?? '').trim() || DEFAULT_WORKBENCH_ID,
      layout: payload.layout,
      ...(bind ? { bind } : {}),
      // Always use server monotonic clock so client clock skew cannot poison recency or TTL
      updatedAt: now,
    }
    const key = liveKey(scope.workspaceId, scope.accountId, clientId)
    this.liveStates.delete(key)
    this.liveStates.set(key, entry)

    if (entry.agentId) {
      this.recordAgentClientContext({
        agentId: entry.agentId,
        clientId: entry.clientId,
        workspaceId: scope.rawWorkspaceId || scope.workspaceId,
        accountId: scope.accountId,
        workbenchMode: entry.mode,
        workbenchId: entry.workbenchId,
        workbenchOpen: entry.workbenchOpen,
      })
    }
    return entry
  }

  /** Query the best matching live browser snapshot for the current tenant (`GET /api/workbench/live-state`). */
  getLiveState(
    query: { clientId?: string; agentId?: string; workbenchId?: string } = {},
    override?: { workspaceId?: string; accountId?: string },
  ): StoredLiveState | null {
    const scope = this.resolveScope(override)
    const now = Date.now()
    this.evictStaleLiveStates(now)

    const clientId = String(query.clientId ?? '').trim()
    if (clientId) {
      return this.liveStates.get(liveKey(scope.workspaceId, scope.accountId, clientId)) ?? null
    }

    const agentId = String(query.agentId ?? '').trim()
    const workbenchId = String(query.workbenchId ?? '').trim()
    if (agentId) {
      const mapping = this.latestClientByAgent.get(agentKey(scope.workspaceId, scope.accountId, agentId))
      if (mapping?.clientId) {
        const mapped = this.liveStates.get(liveKey(scope.workspaceId, scope.accountId, mapping.clientId))
        if (mapped && (!workbenchId || mapped.workbenchId === workbenchId)) {
          return mapped
        }
      }
    }

    let best: StoredLiveState | null = null
    for (const entry of this.liveStates.values()) {
      if (entry.workspaceId !== scope.workspaceId) continue
      if (entry.accountId !== scope.accountId) continue
      if (workbenchId && entry.workbenchId !== workbenchId) continue
      if (agentId && !workbenchId && entry.agentId && entry.agentId !== agentId) continue
      if (!best || entry.updatedAt > best.updatedAt) {
        best = entry
      }
    }
    return best
  }

  /** Receive browser execution receipt (`POST /api/workbench/ack`). */
  handleAck(
    payload: WorkbenchAckPayload,
    override?: { workspaceId?: string; accountId?: string },
  ): { ok: true; matched: boolean } {
    const commandId = String(payload.commandId ?? '').trim()
    if (!commandId) return { ok: true, matched: false }
    const pending = this.pendingAcks.get(commandId)
    if (!pending) return { ok: true, matched: false }

    const scope = this.resolveScope(override)
    if (pending.workspaceId !== scope.workspaceId) {
      return { ok: true, matched: false }
    }
    if (pending.accountId !== scope.accountId) {
      return { ok: true, matched: false }
    }

    clearTimeout(pending.timer)
    this.pendingAcks.delete(commandId)
    pending.resolve(payload)
    return { ok: true, matched: true }
  }

  /** Return available collections, enabled plugins, and workbench presets (`GET /api/workbench/catalog`). */
  async getCatalog(): Promise<WorkbenchCatalogView> {
    const db = getDatabasePort(this.ctx)
    const collections = (db?.collectionsList?.() ?? []).map((item) => {
      const view = item.view as { title?: string; icon?: string } | undefined
      return {
        path: item.path,
        title: view?.title || item.label || item.id,
        ...(view?.icon ? { icon: view.icon } : {}),
      }
    })

    const pluginStore = getPluginStorePort(this.ctx)
    let plugins: Array<{ pluginId: string; title?: string; enabled?: boolean }> = []
    if (pluginStore?.list) {
      try {
        const listed = await pluginStore.list()
        plugins = listed
          .filter((p) => p.enabled !== false)
          .map((p) => ({
            pluginId: p.id,
            title: p.name || p.id,
            enabled: Boolean(p.enabled),
          }))
      } catch {
        plugins = []
      }
    }

    return {
      collections,
      plugins,
      presets: Object.values(WORKBENCH_PRESETS).map((preset) => ({ ...preset })),
    }
  }

  /**
   * Permission & existence guard executed BEFORE opening `record` / `collection` / `plugin` / `terminal` targets.
   * Uses `DatabaseService.read` / `DatabaseService.list` so full RBAC + workspace isolation applies,
   * and blocks arbitrary terminal command injection, out-of-workspace cwd escape, and file-mode terminal bypass.
   */
  async checkTargetAccess(target: WorkbenchWindowTarget): Promise<{ ok: true } | { ok: false; error: string }> {
    if (target.kind === 'terminal') {
      if (this.activeToolMode() === 'file') {
        return { ok: false, error: '文件模式下禁止打开终端窗口' }
      }
      if (typeof target.command === 'string' && target.command.trim().length > 0) {
        return {
          ok: false,
          error: '禁止通过 workbench 注入或执行任意终端命令，请使用受审批的命令行工具',
        }
      }
      if (typeof target.cwd === 'string' && target.cwd.trim().length > 0) {
        const rawCwd = target.cwd.trim()
        if (rawCwd.includes('\0')) {
          return { ok: false, error: '终端工作目录包含非法字符' }
        }
        const rootRaw = currentWorkspace()?.root || dataHome()
        const realRoot = resolveRealPathBestEffort(rootRaw)
        const resolvedCandidate = path.isAbsolute(rawCwd) ? path.resolve(rawCwd) : path.resolve(realRoot, rawCwd)
        const realCandidate = resolveRealPathBestEffort(resolvedCandidate)
        const rel = path.relative(realRoot, realCandidate)
        if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          return { ok: false, error: `终端工作目录必须在工作区根目录内: ${rawCwd}` }
        }
      }
      return { ok: true }
    }

    if (target.kind === 'record') {
      const db = getDatabasePort(this.ctx)
      if (!db) return { ok: true }
      const colPath = workbenchTargetCollectionPath(target)
      if (colPath && db.collection && !db.collection(colPath)) {
        return { ok: false, error: `集合不存在: ${colPath}` }
      }
      if (db.read) {
        try {
          const result = await db.read(target.path)
          if (!result || !result.value) {
            return { ok: false, error: `记录不存在或无权访问: ${target.path}` }
          }
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }
        }
      }
      return { ok: true }
    }

    if (target.kind === 'collection') {
      const db = getDatabasePort(this.ctx)
      if (!db) return { ok: true }
      if (db.collection && !db.collection(target.path)) {
        return { ok: false, error: `集合不存在: ${target.path}` }
      }
      if (db.list) {
        try {
          await db.list(target.path, undefined, { limit: 1, offset: 0 })
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }
        }
      }
      return { ok: true }
    }

    if (target.kind === 'plugin') {
      const pluginStore = getPluginStorePort(this.ctx)
      if (pluginStore?.list) {
        try {
          const listed = await pluginStore.list()
          const hit = listed.find((p) => p.id === target.pluginId)
          if (hit && hit.enabled === false) {
            return { ok: false, error: `插件未启用: ${target.pluginId}` }
          }
        } catch {
          /* ignore */
        }
      }
    }

    return { ok: true }
  }

  /** Validate every window target embedded in a declarative layout tree. */
  async checkLayoutAccess(
    layout: DeclarativeLayoutNode<WorkbenchWindowTarget> | undefined,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!layout) return { ok: true }
    const targets: WorkbenchWindowTarget[] = []
    const collect = (node: DeclarativeLayoutNode<WorkbenchWindowTarget>) => {
      if (node.kind === 'leaf') {
        for (const w of node.windows) targets.push(w)
      } else {
        collect(node.first)
        collect(node.second)
      }
    }
    collect(layout)
    for (const target of targets) {
      const access = await this.checkTargetAccess(target)
      if (!access.ok) return access
    }
    return { ok: true }
  }

  /** Validate every window target embedded in a persisted `SessionInspectorBind`. */
  async checkBindAccess(
    bind: SessionInspectorBind | undefined,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!bind) return { ok: true }
    const windowIds = new Set<string>()
    if (bind.splitTree) {
      for (const id of allOpenedTabs(bind.splitTree)) {
        if (id) windowIds.add(id)
      }
    }
    if (Array.isArray(bind.opened)) {
      for (const id of bind.opened) {
        if (typeof id === 'string' && id.trim()) windowIds.add(id.trim())
      }
    }
    if (typeof bind.tab === 'string' && bind.tab.trim()) {
      windowIds.add(bind.tab.trim())
    }
    if (bind.dbPaths) {
      for (const id of Object.keys(bind.dbPaths)) {
        if (id.trim()) windowIds.add(id.trim())
      }
    }
    if (bind.windowMeta) {
      for (const id of Object.keys(bind.windowMeta)) {
        if (id.trim()) windowIds.add(id.trim())
      }
    }

    for (const windowId of windowIds) {
      const meta = bind.windowMeta?.[windowId]
      if (meta && typeof meta.command === 'string' && meta.command.trim().length > 0) {
        return {
          ok: false,
          error: '禁止通过 workbench 注入或执行任意终端命令，请使用受审批的命令行工具',
        }
      }
      const target = workbenchTargetFromTabAndDbPath(windowId, bind.dbPaths?.[windowId], meta)
      const access = await this.checkTargetAccess(target)
      if (!access.ok) return access
    }
    return { ok: true }
  }

  private resolveTargetContext(opts: {
    workbenchId?: string
    mode?: WorkbenchMode
    agentId?: string
    clientId?: string
  }): {
    workspaceId: string
    rawWorkspaceId: string
    accountId: string
    agentId?: string
    targetClientId?: string
    mode: WorkbenchMode
    workbenchId: string
    liveState: StoredLiveState | null
    explicitOrKnownTarget: boolean
  } {
    const scope = this.resolveScope()
    const activeAgentId = String(opts.agentId ?? currentAgentId() ?? '').trim() || undefined
    const agentMapping = activeAgentId
      ? this.latestClientByAgent.get(agentKey(scope.workspaceId, scope.accountId, activeAgentId))
      : undefined

    const explicitClientId = String(opts.clientId ?? '').trim() || undefined
    const preferredClientId = explicitClientId || agentMapping?.clientId
    const explicitWb = String(opts.workbenchId ?? '').trim()

    let live: StoredLiveState | null = null
    if (explicitWb) {
      live =
        this.getLiveState({
          clientId: preferredClientId,
          agentId: activeAgentId,
          workbenchId: explicitWb,
        }) ??
        this.getLiveState({ workbenchId: explicitWb }) ??
        (preferredClientId ? this.getLiveState({ clientId: preferredClientId }) : null) ??
        this.getLiveState({})
    } else {
      // When workbenchId is omitted, prefer the user's active live browser state (even if a
      // different agent or subagent invoked the tool) so we never hijack an active independent workbench.
      live =
        (preferredClientId ? this.getLiveState({ clientId: preferredClientId }) : null) ??
        (activeAgentId ? this.getLiveState({ agentId: activeAgentId }) : null) ??
        this.getLiveState({})
    }

    let mode: WorkbenchMode
    let workbenchId: string
    let resolvedAgentId = activeAgentId
    let explicitOrKnownTarget = true

    if (explicitWb) {
      if (explicitWb.startsWith('agent:')) {
        mode = 'follow'
        resolvedAgentId = explicitWb.slice('agent:'.length).trim() || activeAgentId
        workbenchId = explicitWb
      } else {
        mode = opts.mode ?? 'independent'
        workbenchId = explicitWb
      }
    } else if (opts.mode) {
      mode = opts.mode
      if (mode === 'follow') {
        resolvedAgentId = activeAgentId ?? live?.agentId
        workbenchId = resolvedAgentId ? `agent:${resolvedAgentId}` : DEFAULT_WORKBENCH_ID
      } else {
        workbenchId =
          live?.mode === 'independent' && live.workbenchId && !live.workbenchId.startsWith('agent:')
            ? live.workbenchId
            : agentMapping?.workbenchMode === 'independent' && agentMapping.workbenchId
              ? agentMapping.workbenchId
              : DEFAULT_WORKBENCH_ID
      }
    } else if (live) {
      mode = live.mode
      workbenchId = live.workbenchId
      if (mode === 'follow' && !resolvedAgentId && live.workbenchId.startsWith('agent:')) {
        resolvedAgentId = live.workbenchId.slice('agent:'.length).trim() || undefined
      }
    } else if (agentMapping?.workbenchMode) {
      mode = agentMapping.workbenchMode
      workbenchId =
        agentMapping.workbenchId ||
        (mode === 'follow' && activeAgentId ? `agent:${activeAgentId}` : DEFAULT_WORKBENCH_ID)
    } else if (activeAgentId) {
      mode = 'follow'
      workbenchId = `agent:${activeAgentId}`
      explicitOrKnownTarget = false
    } else {
      mode = 'independent'
      workbenchId = DEFAULT_WORKBENCH_ID
      explicitOrKnownTarget = false
    }

    const resolvedTargetClientId = explicitClientId || live?.clientId || agentMapping?.clientId

    return {
      workspaceId: scope.workspaceId,
      rawWorkspaceId: scope.rawWorkspaceId,
      accountId: scope.accountId,
      ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
      ...(resolvedTargetClientId ? { targetClientId: resolvedTargetClientId } : {}),
      mode,
      workbenchId,
      liveState: live,
      explicitOrKnownTarget,
    }
  }

  private async loadPersistedBindAsync(target: {
    mode: WorkbenchMode
    workbenchId: string
    agentId?: string
    workspaceId: string
    accountId: string
    liveState: StoredLiveState | null
  }): Promise<{ bind?: SessionInspectorBind; name: string; kind: WorkbenchKind }> {
    if (target.mode === 'follow' && target.agentId) {
      const sessions = this.sessionsPort()
      const record = (await sessions?.get?.(target.agentId)) ?? sessions?.peek?.(target.agentId)
      const name = record?.config?.title?.trim() || `Agent ${target.agentId}`
      const bind = record?.config?.inspector ?? target.liveState?.bind
      return { bind, name, kind: 'general' }
    }
    const wbId = target.workbenchId.startsWith('agent:') ? DEFAULT_WORKBENCH_ID : target.workbenchId
    const wb =
      (await this.store.getAsync(wbId, { workspaceId: target.workspaceId, accountId: target.accountId })) ??
      (await this.store.ensureDefaultAsync({ workspaceId: target.workspaceId, accountId: target.accountId }))
    return {
      bind: wb.bind ?? target.liveState?.bind,
      name: wb.name,
      kind: wb.kind,
    }
  }

  private async persistBindAsync(
    target: { mode: WorkbenchMode; workbenchId: string; agentId?: string; workspaceId: string; accountId: string },
    bind: SessionInspectorBind,
  ): Promise<void> {
    if (target.mode === 'follow' && target.agentId) {
      const sessions = this.sessionsPort()
      if (sessions?.patchConfig) {
        await sessions.patchConfig(target.agentId, { inspector: bind })
      }
      return
    }
    const wbId = target.workbenchId.startsWith('agent:') ? DEFAULT_WORKBENCH_ID : target.workbenchId
    const existing = await this.store.getAsync(wbId, {
      workspaceId: target.workspaceId,
      accountId: target.accountId,
    })
    if (existing) {
      await this.store.updateAsync(
        wbId,
        { bind, replaceBind: true },
        { workspaceId: target.workspaceId, accountId: target.accountId },
      )
    } else if (wbId === DEFAULT_WORKBENCH_ID) {
      await this.store.ensureDefaultAsync({
        workspaceId: target.workspaceId,
        accountId: target.accountId,
      })
      await this.store.updateAsync(
        DEFAULT_WORKBENCH_ID,
        { bind, replaceBind: true },
        { workspaceId: target.workspaceId, accountId: target.accountId },
      )
    }
  }

  private broadcastCommand(cmd: WorkbenchCommand, rawWorkspaceId: string, accountId: string): boolean {
    const http = getHttpPort(this.ctx)
    if (http?.broadcast) {
      http.broadcast('workbench', cmd, rawWorkspaceId || undefined, accountId || undefined)
      return true
    }
    const realtime = getRealtimePort(this.ctx)
    if (realtime?.publish) {
      void Promise.resolve(
        realtime.publish('biu:ws:broadcast', {
          type: 'workbench',
          payload: cmd,
          ...(rawWorkspaceId ? { workspaceId: rawWorkspaceId } : {}),
          ...(accountId ? { accountId } : {}),
        }),
      ).catch(() => undefined)
      return true
    }
    return false
  }

  /**
   * Broadcast a non-blocking notification command (used by HTTP CRUD routes & FSDB so other tabs stay synced).
   * Always sets `requiresAck: false` to prevent N-tab ACK storms.
   */
  notifyCommand(
    op: WorkbenchCommandOp,
    opts?: { workbenchId?: string; mode?: WorkbenchMode; originClientId?: string },
  ): void {
    const scope = this.resolveScope()
    const originClientId = opts?.originClientId?.trim() || undefined
    const cmd: WorkbenchCommand = {
      commandId: randomUUID(),
      workspaceId: scope.workspaceId,
      ...(scope.accountId ? { accountId: scope.accountId } : {}),
      ...(originClientId ? { originClientId } : {}),
      requiresAck: false,
      ...(opts?.workbenchId ? { workbenchId: opts.workbenchId } : {}),
      ...(opts?.mode ? { mode: opts.mode } : {}),
      op,
      issuedAt: Date.now(),
    }
    this.broadcastCommand(cmd, scope.rawWorkspaceId, scope.accountId)
  }

  private waitForAck(cmd: WorkbenchCommand, rawWorkspaceId: string, accountId: string): Promise<WorkbenchAckPayload | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(cmd.commandId)
        resolve(null)
      }, this.ackTimeoutMs)
      if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
        timer.unref()
      }
      this.pendingAcks.set(cmd.commandId, {
        commandId: cmd.commandId,
        workspaceId: cmd.workspaceId,
        accountId: accountId.trim(),
        ...(cmd.targetClientId ? { targetClientId: cmd.targetClientId } : {}),
        resolve,
        timer,
      })
      const dispatched = this.broadcastCommand(cmd, rawWorkspaceId, accountId)
      if (!dispatched) {
        clearTimeout(timer)
        this.pendingAcks.delete(cmd.commandId)
        resolve(null)
      }
    })
  }

  /** Read the current workbench layout (live snapshot preferred, persisted fallback), plus optional catalog/list. */
  async getWorkbenchView(opts: {
    workbenchId?: string
    includeCatalog?: boolean
    includeAllWorkbenches?: boolean
  } = {}): Promise<{
    layout: WorkbenchLayoutView
    source: 'live' | 'persisted'
    workbenchOpen?: boolean
    catalog?: WorkbenchCatalogView
    workbenches?: WorkbenchDefinition[]
  }> {
    const target = this.resolveTargetContext({ workbenchId: opts.workbenchId })
    let layout: WorkbenchLayoutView
    let source: 'live' | 'persisted' = 'persisted'

    const liveMatches =
      target.liveState &&
      (!opts.workbenchId || target.liveState.workbenchId === target.workbenchId)

    if (liveMatches && target.liveState?.layout) {
      layout = target.liveState.layout
      source = 'live'
    } else {
      const persisted = await this.loadPersistedBindAsync(target)
      layout = buildWorkbenchLayoutView({
        workbenchId: target.workbenchId,
        mode: target.mode,
        name: persisted.name,
        kind: persisted.kind,
        bind: persisted.bind,
      })
      source = 'persisted'
    }

    const result: {
      layout: WorkbenchLayoutView
      source: 'live' | 'persisted'
      workbenchOpen?: boolean
      catalog?: WorkbenchCatalogView
      workbenches?: WorkbenchDefinition[]
    } = {
      layout,
      source,
      ...(target.liveState?.workbenchOpen !== undefined ? { workbenchOpen: target.liveState.workbenchOpen } : {}),
    }

    if (opts.includeCatalog) {
      result.catalog = await this.getCatalog()
    }
    if (opts.includeAllWorkbenches) {
      result.workbenches = await this.store.listAsync({
        workspaceId: target.workspaceId,
        accountId: target.accountId,
      })
    }
    return result
  }

  /** Dispatch a window/layout orchestration command with Live ACK + Headless Fallback persistence. */
  async dispatchCommand(
    op: WorkbenchCommandOp,
    opts: { workbenchId?: string; mode?: WorkbenchMode; agentId?: string; clientId?: string } = {},
  ): Promise<WorkbenchCommandResult> {
    if (op.action === 'open') {
      const access = await this.checkTargetAccess(op.target)
      if (!access.ok) {
        return { ok: false, applied: 'persisted_only', error: access.error }
      }
    } else if (op.action === 'apply_layout') {
      const access = await this.checkLayoutAccess(op.layout)
      if (!access.ok) {
        return { ok: false, applied: 'persisted_only', error: access.error }
      }
    }

    const target = this.resolveTargetContext(opts)
    if (op.action === 'switch_workbench' && op.workbenchId && !op.workbenchId.startsWith('agent:')) {
      const exists = await this.store.getAsync(op.workbenchId, {
        workspaceId: target.workspaceId,
        accountId: target.accountId,
      })
      if (!exists) {
        return { ok: false, applied: 'persisted_only', error: `unknown workbench: ${op.workbenchId}` }
      }
    }
    const cmd: WorkbenchCommand = {
      commandId: randomUUID(),
      workspaceId: target.workspaceId,
      ...(target.accountId ? { accountId: target.accountId } : {}),
      ...(target.agentId ? { agentId: target.agentId } : {}),
      ...(target.targetClientId ? { targetClientId: target.targetClientId } : {}),
      requiresAck: true,
      ...(target.explicitOrKnownTarget ? { workbenchId: target.workbenchId, mode: target.mode } : {}),
      op,
      issuedAt: Date.now(),
    }

    const ack = await this.waitForAck(cmd, target.rawWorkspaceId, target.accountId)
    if (ack) {
      if (!ack.ok) {
        return {
          ok: false,
          applied: 'live',
          error: ack.error || 'workbench command failed',
          workbenchId: ack.workbenchId ?? target.workbenchId,
          mode: ack.mode ?? target.mode,
        }
      }

      const finalMode = ack.mode ?? target.mode
      const finalWbId = ack.workbenchId ?? target.workbenchId
      const isSwitchOnly = op.action === 'switch_workbench' || op.action === 'set_mode'
      const persistedBind = isSwitchOnly
        ? undefined
        : ack.bind
          ? normalizeInspectorBind(ack.bind)
          : ack.layout
            ? bindFromLayoutView(ack.layout)
            : undefined

      if (persistedBind) {
        await this.persistBindAsync(
          {
            mode: finalMode,
            workbenchId: finalWbId,
            agentId: target.agentId,
            workspaceId: target.workspaceId,
            accountId: target.accountId,
          },
          persistedBind,
        ).catch(() => undefined)
      }

      const ackClientId = ack.clientId || target.targetClientId
      if (isSwitchOnly && target.agentId) {
        this.recordAgentClientContext({
          agentId: target.agentId,
          clientId: ackClientId,
          workspaceId: target.rawWorkspaceId || target.workspaceId,
          accountId: target.accountId,
          workbenchMode: finalMode,
          workbenchId: finalWbId,
        })
      }
      if (ackClientId && ack.layout) {
        this.reportLiveState(
          {
            clientId: ackClientId,
            ...(target.agentId ? { agentId: target.agentId } : {}),
            workbenchOpen: true,
            mode: finalMode,
            workbenchId: finalWbId,
            layout: ack.layout,
            ...(persistedBind ? { bind: persistedBind } : {}),
            updatedAt: Date.now(),
          },
          { workspaceId: target.rawWorkspaceId || target.workspaceId, accountId: target.accountId },
        )
      }

      return {
        ok: true,
        applied: 'live',
        ...(ack.windowId ? { windowId: ack.windowId } : {}),
        ...(ack.paneId ? { paneId: ack.paneId } : {}),
        workbenchId: finalWbId,
        mode: finalMode,
        ...(ack.layout ? { layout: ack.layout } : {}),
      }
    }

    // Headless fallback: compute layout transition server-side & persist!
    if (op.action === 'switch_workbench' || op.action === 'set_mode') {
      const nextMode: WorkbenchMode =
        op.action === 'set_mode'
          ? op.mode
          : op.mode ?? (op.workbenchId?.startsWith('agent:') ? 'follow' : op.workbenchId ? 'independent' : target.mode)
      const nextWbId =
        nextMode === 'follow'
          ? (op.workbenchId?.startsWith('agent:')
              ? op.workbenchId
              : target.agentId
                ? `agent:${target.agentId}`
                : DEFAULT_WORKBENCH_ID)
          : (op.workbenchId && !op.workbenchId.startsWith('agent:') ? op.workbenchId : DEFAULT_WORKBENCH_ID)

      if (nextMode === 'independent') {
        const exists = await this.store.getAsync(nextWbId, {
          workspaceId: target.workspaceId,
          accountId: target.accountId,
        })
        if (!exists) {
          return { ok: false, applied: 'persisted_only', error: `unknown workbench: ${nextWbId}` }
        }
      }
      if (target.agentId) {
        this.recordAgentClientContext({
          agentId: target.agentId,
          clientId: target.targetClientId,
          workspaceId: target.rawWorkspaceId || target.workspaceId,
          accountId: target.accountId,
          workbenchMode: nextMode,
          workbenchId: nextWbId,
        })
      }
      const persisted = await this.loadPersistedBindAsync({
        mode: nextMode,
        workbenchId: nextWbId,
        agentId: target.agentId,
        workspaceId: target.workspaceId,
        accountId: target.accountId,
        liveState: null,
      })
      const layout = buildWorkbenchLayoutView({
        workbenchId: nextWbId,
        mode: nextMode,
        name: persisted.name,
        kind: persisted.kind,
        bind: persisted.bind,
      })
      return {
        ok: true,
        applied: 'persisted_only',
        note: '当前无活跃浏览器窗口，工作台切换状态已保存，下次打开工作台将自动生效。',
        workbenchId: nextWbId,
        mode: nextMode,
        layout,
      }
    }

    const persisted = await this.loadPersistedBindAsync(target)
    const computed = applyOpToBind(persisted.bind, op)
    if (!computed.ok) {
      return { ok: false, applied: 'persisted_only', error: computed.error }
    }

    await this.persistBindAsync(target, computed.bind)
    const layout = buildWorkbenchLayoutView({
      workbenchId: target.workbenchId,
      mode: target.mode,
      name: persisted.name,
      kind: persisted.kind,
      bind: computed.bind,
    })
    return {
      ok: true,
      applied: 'persisted_only',
      note: '当前无活跃浏览器窗口，布局已保存，下次打开工作台将自动生效。',
      ...(computed.windowId ? { windowId: computed.windowId } : {}),
      ...(computed.paneId ? { paneId: computed.paneId } : {}),
      workbenchId: target.workbenchId,
      mode: target.mode,
      layout,
    }
  }

  /** Create a new workbench (from preset, explicit layout/bind, or `fromCurrent`), persist, and notify clients. */
  async createWorkbench(
    input: CreateWorkbenchInput & { fromCurrent?: boolean; switchTo?: boolean },
  ): Promise<WorkbenchCommandResult> {
    if (input.layout) {
      const layoutAccess = await this.checkLayoutAccess(input.layout)
      if (!layoutAccess.ok) {
        return { ok: false, applied: 'persisted_only', error: layoutAccess.error }
      }
    }
    if (input.bind) {
      const bindAccess = await this.checkBindAccess(input.bind)
      if (!bindAccess.ok) {
        return { ok: false, applied: 'persisted_only', error: bindAccess.error }
      }
    }

    const target = this.resolveTargetContext({})
    let bind = input.bind
    if (!bind && input.fromCurrent) {
      if (target.liveState?.bind) {
        bind = target.liveState.bind
      } else if (target.liveState?.layout) {
        bind = bindFromLayoutView(target.liveState.layout)
      } else {
        const persisted = await this.loadPersistedBindAsync(target)
        bind = persisted.bind
      }
    } else if (!bind && input.layout) {
      bind = buildBindFromDeclarativeLayout(input.layout)
    }

    const created = await this.store.createAsync(
      {
        ...input,
        kind: normalizeWorkbenchKind(input.kind, input.fromCurrent ? 'custom' : 'general'),
        ...(bind ? { bind } : {}),
      },
      { workspaceId: target.workspaceId, accountId: target.accountId },
    )

    const cmd: WorkbenchCommand = {
      commandId: randomUUID(),
      workspaceId: target.workspaceId,
      ...(target.accountId ? { accountId: target.accountId } : {}),
      ...(target.agentId ? { agentId: target.agentId } : {}),
      ...(target.targetClientId ? { targetClientId: target.targetClientId } : {}),
      requiresAck: true,
      workbenchId: created.id,
      mode: input.switchTo ? 'independent' : target.mode,
      op: {
        action: 'create_workbench',
        workbench: created,
        ...(input.switchTo !== undefined ? { switchTo: input.switchTo } : {}),
      },
      issuedAt: Date.now(),
    }

    const ack = await this.waitForAck(cmd, target.rawWorkspaceId, target.accountId)
    if (input.switchTo && target.agentId) {
      this.recordAgentClientContext({
        agentId: target.agentId,
        clientId: target.targetClientId,
        workspaceId: target.rawWorkspaceId || target.workspaceId,
        accountId: target.accountId,
        workbenchMode: 'independent',
        workbenchId: created.id,
      })
    }

    const layout =
      ack?.ok && ack.layout
        ? ack.layout
        : buildWorkbenchLayoutView({
            workbenchId: created.id,
            mode: 'independent',
            name: created.name,
            kind: created.kind,
            bind: created.bind,
          })

    return {
      ok: true,
      applied: ack?.ok ? 'live' : 'persisted_only',
      workbenchId: created.id,
      mode: input.switchTo ? 'independent' : target.mode,
      workbench: created,
      layout,
      ...(ack?.ok ? {} : { note: '已保存新工作台，下次打开浏览器将自动同步。' }),
    }
  }

  /** Update workbench metadata or bind, persist, and notify connected clients. */
  async updateWorkbench(
    id: string,
    patch: UpdateWorkbenchInput,
    opts?: { originClientId?: string },
  ): Promise<WorkbenchCommandResult> {
    if (patch.bind) {
      const bindAccess = await this.checkBindAccess(patch.bind)
      if (!bindAccess.ok) {
        return { ok: false, applied: 'persisted_only', error: bindAccess.error }
      }
    }
    const scope = this.resolveScope()
    const updated = await this.store.updateAsync(id, patch, {
      workspaceId: scope.workspaceId,
      accountId: scope.accountId,
    })
    this.notifyCommand(
      { action: 'update_workbench', workbench: updated },
      { workbenchId: updated.id, mode: 'independent', originClientId: opts?.originClientId },
    )
    const layout = buildWorkbenchLayoutView({
      workbenchId: updated.id,
      mode: 'independent',
      name: updated.name,
      kind: updated.kind,
      bind: updated.bind,
    })
    const hasLive = Boolean(this.getLiveState({}, { workspaceId: scope.rawWorkspaceId || scope.workspaceId, accountId: scope.accountId }))
    return {
      ok: true,
      applied: hasLive ? 'live' : 'persisted_only',
      workbenchId: updated.id,
      mode: 'independent',
      workbench: updated,
      layout,
    }
  }

  /** Delete a custom workbench, persist removal, and notify connected clients. */
  async deleteWorkbench(id: string, opts?: { originClientId?: string }): Promise<WorkbenchCommandResult> {
    const scope = this.resolveScope()
    await this.store.removeAsync(id, {
      workspaceId: scope.workspaceId,
      accountId: scope.accountId,
    })
    const remaining = await this.store.listAsync({
      workspaceId: scope.workspaceId,
      accountId: scope.accountId,
    })
    const fallbackId = remaining[0]?.id ?? DEFAULT_WORKBENCH_ID
    this.notifyCommand(
      { action: 'delete_workbench', workbenchId: id, fallbackWorkbenchId: fallbackId },
      { workbenchId: fallbackId, mode: 'independent', originClientId: opts?.originClientId },
    )
    const hasLive = Boolean(this.getLiveState({}, { workspaceId: scope.rawWorkspaceId || scope.workspaceId, accountId: scope.accountId }))
    return {
      ok: true,
      applied: hasLive ? 'live' : 'persisted_only',
      workbenchId: fallbackId,
      workbenches: remaining,
    }
  }

  async listWorkbenches(): Promise<WorkbenchDefinition[]> {
    const scope = this.resolveScope()
    return this.store.listAsync({
      workspaceId: scope.workspaceId,
      accountId: scope.accountId,
    })
  }
}
