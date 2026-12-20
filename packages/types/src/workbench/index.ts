import type { SessionInspectorBind } from '../session/index.ts'
import {
  computePositionHints,
  computeSplitLayout,
  createSingleLeaf,
  findLeaf,
  listLeaves,
  normalizeSplitTree,
  ROOT_LEAF_ID,
  type DeclarativeLayoutNode,
  type SplitNode,
  type SplitRect,
  type WorkbenchPlacement,
} from './split-tree.ts'

export * from './split-tree.ts'

export type SessionInspectorBindV2 = SessionInspectorBind

export type WorkbenchMode = 'follow' | 'independent'

export type WorkbenchWindowTarget =
  | { kind: 'record'; path: string }
  | { kind: 'collection'; path: string; viewId?: string }
  | {
      kind: 'terminal'
      terminalId?: string
      agentId?: string
      cwd?: string
      command?: string
      launcher?: string
    }
  | { kind: 'plugin'; pluginId: string; params?: Record<string, unknown> }
  | { kind: 'home' }
  | { kind: 'directory' }
  | { kind: 'observability'; traceId?: string; tab?: string }

export type WorkbenchWindowKind = WorkbenchWindowTarget['kind']
export type WorkbenchWindowTargetInput = string | WorkbenchWindowTarget

export interface WorkbenchWindowInfo {
  windowId: string
  paneId: string
  kind: WorkbenchWindowKind
  title: string
  target: WorkbenchWindowTarget
  active: boolean
  pinned: boolean
}

export interface WorkbenchPaneInfo {
  paneId: string
  focused: boolean
  /** 由 computeSplitLayout 推导的归一化位置 */
  rect: SplitRect
  /** 由 computePositionHints 推导的自然语言方位提示（如 'full' | 'left' | 'right' | 'top-right'） */
  positionHint: string
  activeWindowId: string
  windows: WorkbenchWindowInfo[]
}

export const WORKBENCH_KINDS = ['general', 'coding', 'writing', 'research', 'ops', 'custom'] as const
export type WorkbenchKind = (typeof WORKBENCH_KINDS)[number]

export function isWorkbenchKind(value: unknown): value is WorkbenchKind {
  return typeof value === 'string' && (WORKBENCH_KINDS as readonly string[]).includes(value)
}

export function normalizeWorkbenchKind(value: unknown, fallback: WorkbenchKind = 'custom'): WorkbenchKind {
  return isWorkbenchKind(value) ? value : fallback
}

export interface WorkbenchLayoutView {
  workbenchId: string
  mode: WorkbenchMode
  name: string
  kind: WorkbenchKind
  focusedPaneId: string
  panes: WorkbenchPaneInfo[]
  splitTree: SplitNode
}

export interface WorkbenchPreset {
  kind: WorkbenchKind
  label: string
  labelZh: string
  icon: string
  description: string
  descriptionZh: string
  preferredWindowKinds: WorkbenchWindowKind[]
  defaultLayout: DeclarativeLayoutNode<WorkbenchWindowTarget>
}

export const WORKBENCH_PRESETS: Record<WorkbenchKind, WorkbenchPreset> = {
  general: {
    kind: 'general',
    label: 'General',
    labelZh: '通用工作台',
    icon: '🏠',
    description: 'General-purpose home canvas for browsing records, views, and tools.',
    descriptionZh: '通用默认工作台，从主页画布快速进入页面、集合与工具。',
    preferredWindowKinds: ['home', 'record', 'collection', 'directory', 'terminal', 'plugin'],
    defaultLayout: {
      kind: 'leaf',
      focused: true,
      windows: [{ kind: 'home' }],
    },
  },
  coding: {
    kind: 'coding',
    label: 'Coding',
    labelZh: '研发工作台',
    icon: '💻',
    description: 'Docs and data on the left, live terminal on the right.',
    descriptionZh: '左侧浏览文档与数据，右侧常驻终端协作开发。',
    preferredWindowKinds: ['record', 'terminal', 'collection', 'observability', 'plugin'],
    defaultLayout: {
      kind: 'split',
      direction: 'row',
      ratio: 0.55,
      first: {
        kind: 'leaf',
        focused: true,
        windows: [{ kind: 'collection', path: '/pages' }],
      },
      second: {
        kind: 'leaf',
        windows: [{ kind: 'terminal' }],
      },
    },
  },
  writing: {
    kind: 'writing',
    label: 'Writing',
    labelZh: '写作工作台',
    icon: '✍️',
    description: 'Focused writing space on the left with reference directory on the right.',
    descriptionZh: '左侧专注写作与页面编辑，右侧保留目录与参考资料。',
    preferredWindowKinds: ['record', 'collection', 'directory', 'home'],
    defaultLayout: {
      kind: 'split',
      direction: 'row',
      ratio: 0.65,
      first: {
        kind: 'leaf',
        focused: true,
        windows: [{ kind: 'collection', path: '/pages' }],
      },
      second: {
        kind: 'leaf',
        windows: [{ kind: 'directory' }],
      },
    },
  },
  research: {
    kind: 'research',
    label: 'Research',
    labelZh: '调研工作台',
    icon: '🔬',
    description: 'Side-by-side collection browsing and reference directory for synthesis.',
    descriptionZh: '左右对照浏览资料集合与笔记目录，便于归档与综合研判。',
    preferredWindowKinds: ['collection', 'record', 'plugin', 'directory'],
    defaultLayout: {
      kind: 'split',
      direction: 'row',
      ratio: 0.45,
      first: {
        kind: 'leaf',
        focused: true,
        windows: [{ kind: 'collection', path: '/pages' }],
      },
      second: {
        kind: 'leaf',
        windows: [{ kind: 'directory' }],
      },
    },
  },
  ops: {
    kind: 'ops',
    label: 'Ops',
    labelZh: '运维观测台',
    icon: '📊',
    description: 'Observability traces and metrics alongside an operational terminal.',
    descriptionZh: '左侧实时可观测性追踪与指标，右侧联动运维终端。',
    preferredWindowKinds: ['observability', 'terminal', 'collection', 'plugin'],
    defaultLayout: {
      kind: 'split',
      direction: 'row',
      ratio: 0.6,
      first: {
        kind: 'leaf',
        focused: true,
        windows: [{ kind: 'observability' }],
      },
      second: {
        kind: 'leaf',
        windows: [{ kind: 'terminal' }],
      },
    },
  },
  custom: {
    kind: 'custom',
    label: 'Custom',
    labelZh: '自定义工作台',
    icon: '🧩',
    description: 'User or agent defined custom workbench layout.',
    descriptionZh: '用户或智能体自定义的工作台布局。',
    preferredWindowKinds: ['home', 'record', 'collection', 'terminal', 'plugin', 'directory', 'observability'],
    defaultLayout: {
      kind: 'leaf',
      focused: true,
      windows: [{ kind: 'home' }],
    },
  },
}

export interface WorkbenchDefinition {
  id: string
  workspaceId: string
  ownerAccountId?: string
  name: string
  kind: WorkbenchKind
  icon?: string
  description?: string
  preferredWindowKinds?: WorkbenchWindowKind[]
  bind: SessionInspectorBind
  revision?: number
  createdAt: number
  updatedAt: number
}

// ---------------------------------------------------------------------------
// Host -> Web Command Protocol & Live Sync Payloads
// ---------------------------------------------------------------------------

export type WorkbenchCommandOp =
  | {
      action: 'open'
      target: WorkbenchWindowTarget
      placement?: WorkbenchPlacement
      relativeTo?: string
      ratio?: number
      focus?: boolean
      reuseExisting?: boolean
      pin?: boolean
      windowId?: string
      dbPath?: string
    }
  | {
      action: 'focus'
      windowId?: string
      paneId?: string
    }
  | {
      action: 'close'
      windowId?: string
      paneId?: string
      closeOthers?: boolean
    }
  | {
      action: 'move'
      windowId: string
      placement: Exclude<WorkbenchPlacement, 'replace'>
      targetPaneId?: string
      ratio?: number
    }
  | {
      action: 'pin'
      windowId: string
    }
  | {
      action: 'unpin'
      windowId: string
    }
  | {
      action: 'resize'
      branchId?: string
      paneId?: string
      ratio: number
    }
  | {
      action: 'collapse_splits'
    }
  | {
      action: 'apply_layout'
      layout: DeclarativeLayoutNode<WorkbenchWindowTarget>
    }
  | {
      action: 'switch_workbench'
      workbenchId?: string
      mode?: WorkbenchMode
    }
  | {
      action: 'set_mode'
      mode: WorkbenchMode
      workbenchId?: string
    }
  | {
      action: 'create_workbench'
      workbench: WorkbenchDefinition
      switchTo?: boolean
    }
  | {
      action: 'update_workbench'
      workbench: WorkbenchDefinition
    }
  | {
      action: 'delete_workbench'
      workbenchId: string
      fallbackWorkbenchId?: string
    }
  | {
      action: 'sync_workbenches'
      activeWorkbenchId?: string
      mode?: WorkbenchMode
    }

export interface WorkbenchCommand {
  commandId: string
  workspaceId: string
  accountId?: string
  agentId?: string
  targetClientId?: string
  originClientId?: string
  requiresAck?: boolean
  workbenchId?: string
  mode?: WorkbenchMode
  op: WorkbenchCommandOp
  issuedAt: number
}

export interface WorkbenchAckPayload {
  commandId: string
  clientId?: string
  ok: boolean
  error?: string
  windowId?: string
  paneId?: string
  workbenchId?: string
  mode?: WorkbenchMode
  layout?: WorkbenchLayoutView
  bind?: SessionInspectorBind
}

export interface WorkbenchLiveStatePayload {
  clientId: string
  agentId?: string
  workbenchOpen?: boolean
  mode: WorkbenchMode
  workbenchId: string
  layout: WorkbenchLayoutView
  bind?: SessionInspectorBind
  updatedAt?: number
}

// ---------------------------------------------------------------------------
// Target Parsing, Normalization & Projection Helpers
// ---------------------------------------------------------------------------

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function cleanOptionalString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed
}

function splitPathAndQuery(raw: string): { pathname: string; query: URLSearchParams | null } {
  const qIdx = raw.indexOf('?')
  if (qIdx < 0) return { pathname: raw, query: null }
  return {
    pathname: raw.slice(0, qIdx),
    query: new URLSearchParams(raw.slice(qIdx + 1)),
  }
}

function parseDatabaseRoutePath(pathname: string, query: URLSearchParams | null): WorkbenchWindowTarget | null {
  const trimmed = pathname.replace(/\/+$/, '')
  if (trimmed === '/database' || trimmed === '') {
    return { kind: 'directory' }
  }
  const rest = trimmed.startsWith('/database/') ? trimmed.slice('/database/'.length) : trimmed.replace(/^\/+/, '')
  const parts = rest.split('/').filter(Boolean).map(safeDecode)
  if (!parts.length) return { kind: 'directory' }

  const col = `/${parts[0]!}`
  if (parts.length === 1) {
    const viewId = cleanOptionalString(query?.get('view') ?? query?.get('viewId'), 120)
    return viewId ? { kind: 'collection', path: col, viewId } : { kind: 'collection', path: col }
  }
  if (parts[1] === 'record' && parts[2]) {
    return { kind: 'record', path: `${col}/${parts.slice(2).join('/')}` }
  }
  if (parts[1] === 'view' && parts[2]) {
    if (parts[3] === 'record' && parts[4]) {
      return { kind: 'record', path: `${col}/${parts.slice(4).join('/')}` }
    }
    return { kind: 'collection', path: col, viewId: parts[2]! }
  }
  // Legacy shorthand `/database/<collection>/<recordId>`
  return { kind: 'record', path: `${col}/${parts.slice(1).join('/')}` }
}

function parseSlashPath(raw: string): WorkbenchWindowTarget | null {
  const { pathname, query } = splitPathAndQuery(raw)
  const cleanPath = pathname.replace(/\/+$/, '') || '/'
  if (cleanPath === '/database' || cleanPath.startsWith('/database/')) {
    return parseDatabaseRoutePath(cleanPath, query)
  }
  const segments = cleanPath.split('/').filter(Boolean).map(safeDecode)
  if (segments.length === 0) return { kind: 'home' }
  if (segments.length === 1) {
    const viewId = cleanOptionalString(query?.get('view') ?? query?.get('viewId'), 120)
    const path = `/${segments[0]!}`
    return viewId ? { kind: 'collection', path, viewId } : { kind: 'collection', path }
  }
  if (segments.length === 2 && segments[1]!.startsWith('view:')) {
    const viewId = cleanOptionalString(segments[1]!.slice('view:'.length), 120)
    const path = `/${segments[0]!}`
    return viewId ? { kind: 'collection', path, viewId } : { kind: 'collection', path }
  }
  return { kind: 'record', path: `/${segments.join('/')}` }
}

/**
 * 解析简写字符串或结构化对象为标准 `WorkbenchWindowTarget`：
 * - `"/pages/abc"` -> `{ kind: 'record', path: '/pages/abc' }`
 * - `"/pages"` / `"/pages?view=all"` / `"/pages/view:all"` -> `{ kind: 'collection', path: '/pages', viewId? }`
 * - `"terminal"` / `"terminal:<id>"` -> `{ kind: 'terminal', terminalId? }`
 * - `"plugin:<pluginId>"` -> `{ kind: 'plugin', pluginId }`
 * - `"home"` / `"catalog"` / `"directory"` / `"observability"` -> 对应内置窗口
 */
export function parseWorkbenchWindowTarget(input: unknown): WorkbenchWindowTarget | null {
  if (input == null) return null
  if (typeof input !== 'string') {
    return normalizeWorkbenchWindowTarget(input)
  }
  const raw = input.trim()
  if (!raw) return null

  const lower = raw.toLowerCase()
  if (lower === 'home' || lower === 'catalog') return { kind: 'home' }
  if (lower === 'directory') return { kind: 'directory' }
  if (lower === 'observability' || lower === 'ops') return { kind: 'observability' }
  if (lower.startsWith('observability?')) {
    const { query } = splitPathAndQuery(raw)
    const traceId = cleanOptionalString(query?.get('traceId') ?? query?.get('trace'), 160)
    const tab = cleanOptionalString(query?.get('tab'), 80)
    return {
      kind: 'observability',
      ...(traceId ? { traceId } : {}),
      ...(tab ? { tab } : {}),
    }
  }
  if (lower.startsWith('observability:')) {
    const rest = raw.slice('observability:'.length).trim()
    if (!rest) return { kind: 'observability' }
    if (rest.startsWith('trace:')) {
      const traceId = cleanOptionalString(rest.slice('trace:'.length), 160)
      return traceId ? { kind: 'observability', traceId } : { kind: 'observability' }
    }
    return { kind: 'observability', tab: rest.slice(0, 80) }
  }

  if (lower === 'terminal') return { kind: 'terminal' }
  if (lower.startsWith('terminal::')) {
    const terminalId = cleanOptionalString(raw.slice('terminal::'.length), 160)
    return terminalId ? { kind: 'terminal', terminalId } : { kind: 'terminal' }
  }
  if (lower.startsWith('terminal:')) {
    const terminalId = cleanOptionalString(raw.slice('terminal:'.length), 160)
    return terminalId ? { kind: 'terminal', terminalId } : { kind: 'terminal' }
  }

  if (lower.startsWith('plugin:')) {
    const rest = raw.slice('plugin:'.length)
    const { pathname, query } = splitPathAndQuery(rest)
    const pluginId = cleanOptionalString(pathname.split('::')[0], 120)
    if (!pluginId) return null
    let params: Record<string, unknown> | undefined
    if (query) {
      const entries = [...query.entries()]
      if (entries.length > 0) {
        params = {}
        for (const [k, v] of entries) {
          if (k) params[k] = v
        }
      }
    }
    return params ? { kind: 'plugin', pluginId, params } : { kind: 'plugin', pluginId }
  }

  if (raw.startsWith('database:')) {
    const withoutPrefix = raw.slice('database:'.length)
    const basePart = withoutPrefix.split('::')[0] ?? ''
    if (!basePart) return { kind: 'directory' }
    return parseSlashPath(basePart.startsWith('/') ? basePart : `/${basePart}`)
  }

  if (raw.startsWith('/')) {
    return parseSlashPath(raw)
  }

  return null
}

/** 校验并规范化任意 `WorkbenchWindowTarget`（兼容字符串简写或完整对象）。 */
export function normalizeWorkbenchWindowTarget(input: unknown): WorkbenchWindowTarget | null {
  if (input == null) return null
  if (typeof input === 'string') return parseWorkbenchWindowTarget(input)
  if (typeof input !== 'object' || Array.isArray(input)) return null

  const rec = input as Record<string, unknown>
  switch (rec.kind) {
    case 'home':
      return { kind: 'home' }
    case 'directory':
      return { kind: 'directory' }
    case 'observability': {
      const traceId = cleanOptionalString(rec.traceId, 160)
      const tab = cleanOptionalString(rec.tab, 80)
      return {
        kind: 'observability',
        ...(traceId ? { traceId } : {}),
        ...(tab ? { tab } : {}),
      }
    }
    case 'terminal': {
      const terminalId = cleanOptionalString(rec.terminalId, 160)
      const agentId = cleanOptionalString(rec.agentId, 80)
      const cwd = cleanOptionalString(rec.cwd, 512)
      const command = cleanOptionalString(rec.command, 2000)
      const launcher = cleanOptionalString(rec.launcher, 64)
      return {
        kind: 'terminal',
        ...(terminalId ? { terminalId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(cwd ? { cwd } : {}),
        ...(command ? { command } : {}),
        ...(launcher ? { launcher } : {}),
      }
    }
    case 'plugin': {
      const rawId = cleanOptionalString(rec.pluginId, 120)
      if (!rawId) return null
      const pluginId = rawId.startsWith('plugin:') ? rawId.slice('plugin:'.length).trim() : rawId
      if (!pluginId) return null
      const params =
        rec.params && typeof rec.params === 'object' && !Array.isArray(rec.params)
          ? { ...(rec.params as Record<string, unknown>) }
          : undefined
      return params && Object.keys(params).length > 0 ? { kind: 'plugin', pluginId, params } : { kind: 'plugin', pluginId }
    }
    case 'record': {
      const rawPath = cleanOptionalString(rec.path, 512)
      if (!rawPath) return null
      const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
      const parsed = parseSlashPath(normalized)
      if (parsed && parsed.kind === 'record') return parsed
      return null
    }
    case 'collection': {
      const rawPath = cleanOptionalString(rec.path, 256)
      if (!rawPath) return null
      const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
      const parsed = parseSlashPath(normalized)
      const explicitView = cleanOptionalString(rec.viewId, 120)
      if (parsed && parsed.kind === 'collection') {
        const viewId = explicitView ?? parsed.viewId
        return viewId ? { kind: 'collection', path: parsed.path, viewId } : { kind: 'collection', path: parsed.path }
      }
      return null
    }
    default:
      return null
  }
}

/** 将规范化目标转回简写可读字符串（供摘要与日志使用）。 */
export function formatWorkbenchWindowTarget(target: WorkbenchWindowTarget): string {
  switch (target.kind) {
    case 'home':
      return 'home'
    case 'directory':
      return 'directory'
    case 'observability':
      if (target.traceId) return `observability?traceId=${encodeURIComponent(target.traceId)}`
      if (target.tab) return `observability:${target.tab}`
      return 'observability'
    case 'terminal':
      return target.terminalId ? `terminal:${target.terminalId}` : 'terminal'
    case 'plugin':
      return `plugin:${target.pluginId}`
    case 'record':
      return target.path
    case 'collection':
      return target.viewId ? `${target.path}?view=${encodeURIComponent(target.viewId)}` : target.path
  }
}

/** 将 record / collection 目标转换为工作台内部 `dbPaths` 格式（`/database/<col>[/view/<v>|/record/<id>]`）。 */
export function workbenchTargetToDbPath(target: WorkbenchWindowTarget): string | null {
  if (target.kind === 'collection') {
    const col = target.path.replace(/^\/+/, '').replace(/\/+$/, '')
    if (!col) return null
    return target.viewId
      ? `/database/${col}/view/${encodeURIComponent(target.viewId)}`
      : `/database/${col}`
  }
  if (target.kind === 'record') {
    const segments = target.path.split('/').filter(Boolean)
    if (segments.length < 2) return null
    const col = segments.slice(0, -1).join('/')
    const recordId = segments[segments.length - 1]!
    return `/database/${col}/record/${encodeURIComponent(recordId)}`
  }
  return null
}

/** 提取 record / collection 目标所属的集合路径（如 `'/pages'`）。 */
export function workbenchTargetCollectionPath(target: WorkbenchWindowTarget): string | null {
  if (target.kind === 'collection') return target.path
  if (target.kind === 'record') {
    const segments = target.path.split('/').filter(Boolean)
    if (segments.length < 2) return null
    return `/${segments.slice(0, -1).join('/')}`
  }
  return null
}

/** 从底层 `tabId` + 可选 `dbPath` + 可选 `windowMeta` 反推出语义化 `WorkbenchWindowTarget`。 */
export function workbenchTargetFromTabAndDbPath(
  tabId: string,
  dbPath?: string,
  windowMeta?: Record<string, unknown>,
): WorkbenchWindowTarget {
  const cleanTab = String(tabId ?? '').trim()
  const baseId = cleanTab.split('::')[0] ?? cleanTab

  if (dbPath && (dbPath === '/database' || dbPath.startsWith('/database/'))) {
    const parsedDb = parseWorkbenchWindowTarget(dbPath)
    if (parsedDb) return parsedDb
  }

  if (!baseId || baseId === 'catalog' || baseId === 'home') {
    return { kind: 'home' }
  }
  if (baseId === 'directory') {
    return { kind: 'directory' }
  }
  if (baseId === 'observability' || baseId.startsWith('observability:')) {
    const parsed = parseWorkbenchWindowTarget(baseId)
    const traceId = cleanOptionalString(windowMeta?.traceId, 160)
    const tab = cleanOptionalString(windowMeta?.tab, 80)
    if (parsed && parsed.kind === 'observability') {
      return {
        ...parsed,
        ...(traceId ? { traceId } : {}),
        ...(tab ? { tab } : {}),
      }
    }
    return {
      kind: 'observability',
      ...(traceId ? { traceId } : {}),
      ...(tab ? { tab } : {}),
    }
  }
  if (baseId === 'terminal' || baseId.startsWith('terminal:')) {
    const fromTab = baseId.startsWith('terminal:') ? cleanOptionalString(baseId.slice('terminal:'.length), 160) : undefined
    const terminalId = cleanOptionalString(windowMeta?.terminalId, 160) ?? fromTab
    const agentId = cleanOptionalString(windowMeta?.agentId, 80)
    const cwd = cleanOptionalString(windowMeta?.cwd, 512)
    const launcher = cleanOptionalString(windowMeta?.launcher, 64)
    return {
      kind: 'terminal',
      ...(terminalId ? { terminalId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(launcher ? { launcher } : {}),
    }
  }
  if (baseId.startsWith('plugin:')) {
    const pluginId = cleanOptionalString(baseId.slice('plugin:'.length), 120)
    const params =
      windowMeta?.params && typeof windowMeta.params === 'object' && !Array.isArray(windowMeta.params)
        ? { ...(windowMeta.params as Record<string, unknown>) }
        : undefined
    if (pluginId) {
      return params && Object.keys(params).length > 0 ? { kind: 'plugin', pluginId, params } : { kind: 'plugin', pluginId }
    }
  }
  if (baseId.startsWith('database:')) {
    const parsed = parseWorkbenchWindowTarget(baseId)
    if (parsed) return parsed
  }

  return { kind: 'plugin', pluginId: baseId }
}

/** 判断两个规范化目标是否指向同一个工作台窗口语义目标（用于 `reuseExisting`）。 */
export function areWorkbenchTargetsEquivalent(a: WorkbenchWindowTarget, b: WorkbenchWindowTarget): boolean {
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'home':
    case 'directory':
      return true
    case 'record':
      return a.path === (b as Extract<WorkbenchWindowTarget, { kind: 'record' }>).path
    case 'collection': {
      const other = b as Extract<WorkbenchWindowTarget, { kind: 'collection' }>
      return a.path === other.path && (a.viewId ?? '') === (other.viewId ?? '')
    }
    case 'plugin':
      return a.pluginId === (b as Extract<WorkbenchWindowTarget, { kind: 'plugin' }>).pluginId
    case 'observability': {
      const other = b as Extract<WorkbenchWindowTarget, { kind: 'observability' }>
      return (a.traceId ?? '') === (other.traceId ?? '') && (a.tab ?? '') === (other.tab ?? '')
    }
    case 'terminal': {
      const other = b as Extract<WorkbenchWindowTarget, { kind: 'terminal' }>
      if (a.terminalId || other.terminalId) return a.terminalId === other.terminalId
      if (a.agentId || other.agentId) return a.agentId === other.agentId
      return true
    }
  }
}

/**
 * 将 `SessionInspectorBind`（含可选 `splitTree` / `dbPaths` / `windowMeta`）投影为供 Agent 消费的 `WorkbenchLayoutView`。
 * 前后端共用，确保在线快照与服务端离线降级返回结构完全一致。
 */
export function buildWorkbenchLayoutView(input: {
  workbenchId: string
  mode: WorkbenchMode
  name: string
  kind?: WorkbenchKind
  bind?: SessionInspectorBind
  titles?: Record<string, string>
}): WorkbenchLayoutView {
  const bind = input.bind ?? {}
  const opened = Array.isArray(bind.opened) ? bind.opened : []
  const fallbackTab = bind.tab ?? opened[0] ?? ''
  const splitTree = bind.splitTree
    ? normalizeSplitTree(bind.splitTree, opened.length ? opened : fallbackTab ? [fallbackTab] : [], fallbackTab)
    : createSingleLeaf(opened.length ? opened : fallbackTab ? [fallbackTab] : [], fallbackTab, ROOT_LEAF_ID)
  const leaves = listLeaves(splitTree)
  const focusedPaneId =
    (bind.focusedLeafId && findLeaf(splitTree, bind.focusedLeafId)?.id) || leaves[0]?.id || ROOT_LEAF_ID
  const pinnedSet = new Set(bind.pinned ?? [])
  const dbPaths = bind.dbPaths ?? {}
  const windowMeta = bind.windowMeta ?? {}
  const titles = input.titles ?? {}

  const { leaves: leafLayouts } = computeSplitLayout(splitTree)
  const hints = computePositionHints(splitTree)

  const panes: WorkbenchPaneInfo[] = leafLayouts.map(({ leaf, rect }) => {
    const windowIds = leaf.opened.length > 0 ? leaf.opened : leaf.activeTab ? [leaf.activeTab] : []
    const windows: WorkbenchWindowInfo[] = windowIds.map((windowId) => {
      const target = workbenchTargetFromTabAndDbPath(windowId, dbPaths[windowId], windowMeta[windowId])
      const title = titles[windowId] || formatWorkbenchWindowTarget(target)
      return {
        windowId,
        paneId: leaf.id,
        kind: target.kind,
        title,
        target,
        active: leaf.activeTab === windowId,
        pinned: pinnedSet.has(windowId),
      }
    })
    return {
      paneId: leaf.id,
      focused: leaf.id === focusedPaneId,
      rect,
      positionHint: hints[leaf.id] ?? 'full',
      activeWindowId: leaf.activeTab,
      windows,
    }
  })

  return {
    workbenchId: input.workbenchId,
    mode: input.mode,
    name: input.name,
    kind: input.kind ?? 'general',
    focusedPaneId,
    panes,
    splitTree,
  }
}

/**
 * 生成极简文本摘要，注入到 `LiveUiContext.workbenchSummary`：
 * 例：`2 panes: [left* active="/pages/p1"] | [right active="terminal"]`
 */
export function formatWorkbenchSummary(layout: WorkbenchLayoutView | null | undefined): string {
  if (!layout || !Array.isArray(layout.panes) || layout.panes.length === 0) return ''
  const parts = layout.panes.map((pane) => {
    const active = pane.windows.find((w) => w.active) ?? pane.windows[0]
    const targetStr = active ? formatWorkbenchWindowTarget(active.target) : 'empty'
    const star = pane.focused ? '*' : ''
    const extraCount = pane.windows.length > 1 ? ` +${pane.windows.length - 1}` : ''
    return `[${pane.positionHint}${star} active="${targetStr}"${extraCount}]`
  })
  const countLabel = layout.panes.length === 1 ? '1 pane' : `${layout.panes.length} panes`
  return `${countLabel}: ${parts.join(' | ')}`.slice(0, 400)
}
