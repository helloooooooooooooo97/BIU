/** 侧栏展开/收起与数据路由切换的纯逻辑，UI 和压测共用。 */
import { parseAppPath } from '@biu/web-session-view'
import { type DataScope } from '../catalog-views.ts'
import {
  localizeDefaultRecordTitle,
  localizeSeededViewName,
  localizeSystemCollectionName,
} from '../shared/locales/index.ts'
import { DATA_COLLECTION_PATH, DATA_MODULE, databaseAllViewPath, databaseRecordPath, databaseViewPath } from './database-path.ts'
import { defaultViewId } from './view-storage.ts'
import type { ViewMode } from './fields.ts'

const DATABASE = [DATA_MODULE]

export type DataCenter = {
  collection: string
  viewId?: string
  recordId?: string
  lastViewId?: string
}

export type SidebarChrome = {
  viewsOpen: boolean
  expandedViewKey: string | null
  openTables: Record<string, boolean>
}

export type SidebarNavState = DataCenter & SidebarChrome

export type SidebarNavAction =
  | { type: 'toggle-preview'; key: string }
  | { type: 'toggle-sidebar' }
  | { type: 'toggle-table'; path: string }
  | { type: 'open-view'; path: string; viewId: string }
  | { type: 'open-record'; path: string; viewId: string; recordId: string }
  | { type: 'close-record' }
  | { type: 'open-table'; path: string; viewId?: string }

export function previewKey(path: string, viewId: string) {
  return `${path}:${viewId}`
}

export function starPreviewKey(path: string, viewId: string) {
  return `star:${path}:${viewId}`
}

/** 点箭头：只切这一个 key。点记录不得走这里。 */
export function toggleExpandedViewKey(current: string | null, key: string) {
  return current === key ? null : key
}

export const DATABASE_ROOT_PATH = databaseAllViewPath(DATA_COLLECTION_PATH)

export type CrumbKind = 'root' | 'collection' | 'scope' | 'view' | 'record'

export type CrumbTarget =
  | { kind: 'root' }
  | { kind: 'collection'; collection: string }
  | { kind: 'view'; collection: string; viewId: string }
  | { kind: 'record'; collection: string; recordId: string; viewId?: string }

export type CrumbChoice = {
  id: string
  label: string
  target: CrumbTarget
  icon?: string
  avatar?: string
  avatarSeed?: string
  mode?: ViewMode
  emoji?: string
  mascot?: unknown
}

export type Crumb = {
  kind: CrumbKind
  id: string
  label: string
  target: CrumbTarget
  choices: CrumbChoice[]
  icon?: string
  avatar?: string
  avatarSeed?: string
  emoji?: string
  mascot?: unknown
}

export function pathForCenter(center: Pick<DataCenter, 'collection' | 'viewId' | 'recordId'>) {
  if (center.recordId) return databaseRecordPath(center.collection, center.recordId, center.viewId)
  return databaseViewPath(center.collection, center.viewId)
}

export function pathForCrumbTarget(target: CrumbTarget) {
  if (target.kind === 'root') return DATABASE_ROOT_PATH
  if (target.kind === 'collection') {
    return pathForCenter({ collection: target.collection, viewId: defaultViewId(target.collection) })
  }
  if (target.kind === 'view') return pathForCenter({ collection: target.collection, viewId: target.viewId })
  return pathForCenter({ collection: target.collection, viewId: target.viewId, recordId: target.recordId })
}

/** 面包屑上一级：最后一级的父级。 */
export function parentCrumbTarget(crumbs: Crumb[]): CrumbTarget | null {
  if (crumbs.length < 2) return null
  return crumbLabelAction(crumbs[crumbs.length - 1]!, crumbs[crumbs.length - 2])
}

/** ⌘← 回到面包屑上一级。 */
export function crumbParentHotkey(event: {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  defaultPrevented?: boolean
}) {
  if (event.defaultPrevented || event.isComposing) return false
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false
  return event.key === 'ArrowLeft'
}

export function crumbHotkeyPane(target: EventTarget | null): 'inspector' | 'main' | null {
  const el = target instanceof Element ? target : null
  if (el?.closest('dialog, [role="dialog"], [role="menu"]')) return null
  return el?.closest('.session-inspector') ? 'inspector' : 'main'
}

/** 标题还没到（空/未提供）时不闪原始 id；已解析出的标题（含与 id 同名如 /mcp，或空标题回落到 id）正常显示。 */
export function recordCrumbLabel(label: string | undefined, _id: string) {
  const text = String(label ?? '').trim()
  if (!text) return ''
  return localizeDefaultRecordTitle(text)
}

export function buildCrumbs(input: {
  collection: string
  collectionLabel: string
  tables: Array<{ path: string; label: string; icon?: string }>
  viewId?: string
  viewName?: string
  viewScope?: DataScope
  workspaceAvatar?: string
  personalOwner?: { accountId: string; name: string; avatar?: string }
  sharedOwner?: { accountId: string; name: string; avatar?: string }
  scopeChoices?: Array<{
    id: string
    label: string
    icon?: string
    avatar?: string
    avatarSeed?: string
    viewId: string
  }>
  views?: Array<{ id: string; name: string; mode?: ViewMode; emoji?: string }>
  recordId?: string
  recordLabel?: string
  records?: Array<{ id: string; label: string; emoji?: string; mascot?: unknown }>
}): Crumb[] {
  const crumbs: Crumb[] = []
  if (!input.collection) return crumbs
  const table = input.tables.find((item) => item.path === input.collection)
  const collectionIcon =
    table?.icon ?? (input.collection === DATA_COLLECTION_PATH ? 'circle-stack' : undefined)
  crumbs.push({
    kind: 'collection',
    id: input.collection,
    label: localizeSystemCollectionName(input.collection, input.collectionLabel),
    icon: collectionIcon,
    target: { kind: 'collection', collection: input.collection },
    choices: input.tables
      .filter((item) => item.path && item.path !== '/')
      .map((item) => ({
        id: item.path,
        label: localizeSystemCollectionName(item.path, item.label),
        icon: item.icon ?? (item.path === DATA_COLLECTION_PATH ? 'circle-stack' : undefined),
        target: { kind: 'collection', collection: item.path },
      })),
  })
  if (input.viewId) {
    const activeView = input.views?.find((view) => view.id === input.viewId)
    const storedName = input.viewName || activeView?.name
    const viewName = localizeSeededViewName(storedName, input.collection, input.viewId)
    crumbs.push({
      kind: 'view',
      id: input.viewId,
      label: viewName,
      emoji: activeView?.emoji,
      target: { kind: 'view', collection: input.collection, viewId: input.viewId },
      choices: (input.views ?? [{ id: input.viewId, name: viewName }]).map((view) => ({
        id: view.id,
        label: localizeSeededViewName(view.name, input.collection, view.id),
        mode: view.mode,
        emoji: view.emoji,
        target: { kind: 'view', collection: input.collection, viewId: view.id },
      })),
    })
  }
  if (input.recordId) {
    const tableIcon = collectionIcon
    const current = (input.records ?? []).find((row) => row.id === input.recordId)
    const label = recordCrumbLabel(input.recordLabel, input.recordId)
    crumbs.push({
      kind: 'record',
      id: input.recordId,
      label,
      icon: tableIcon,
      emoji: current?.emoji,
      mascot: current?.mascot,
      target: { kind: 'record', collection: input.collection, recordId: input.recordId, viewId: input.viewId },
      choices: (input.records ?? [{ id: input.recordId, label }]).map((row) => ({
        id: row.id,
        label: recordCrumbLabel(row.label, row.id),
        icon: tableIcon,
        emoji: row.emoji,
        mascot: row.mascot,
        target: { kind: 'record', collection: input.collection, recordId: row.id, viewId: input.viewId },
      })),
    })
  }
  return crumbs
}

/** 点标题：回到上一级。多项选择改走右侧展开按钮，避免和标题点击抢手。 */
export function crumbLabelAction(crumb: Crumb, parent?: Crumb): CrumbTarget {
  if (parent) return parent.target
  return { kind: 'root' }
}

/** 表 / 逻辑表 / 视图 / 记录点标题一律弹出同级选择菜单。其它级才回到上一级。 */
export function crumbButtonAction(crumb: Crumb, parent?: Crumb): 'menu' | CrumbTarget {
  if (crumb.kind === 'collection' || crumb.kind === 'scope' || crumb.kind === 'view' || crumb.kind === 'record') return 'menu'
  return crumbLabelAction(crumb, parent)
}

export function parseCenterPath(pathname: string): DataCenter | null {
  const parsed = parseAppPath(pathname, DATABASE)
  if (parsed.kind === 'record') {
    return { collection: parsed.collection, viewId: parsed.viewId, recordId: parsed.recordId }
  }
  if (parsed.kind === 'collection-view') {
    return { collection: parsed.collection, viewId: parsed.viewId }
  }
  return null
}

export function applySidebarAction(state: SidebarNavState, action: SidebarNavAction): SidebarNavState {
  if (action.type === 'toggle-preview') {
    return { ...state, expandedViewKey: toggleExpandedViewKey(state.expandedViewKey, action.key) }
  }
  if (action.type === 'toggle-sidebar') {
    return { ...state, viewsOpen: !state.viewsOpen }
  }
  if (action.type === 'toggle-table') {
    return {
      ...state,
      openTables: { ...state.openTables, [action.path]: !state.openTables[action.path] },
    }
  }
  if (action.type === 'open-table') {
    return {
      ...state,
      collection: action.path,
      viewId: action.viewId,
      recordId: undefined,
      lastViewId: action.viewId ?? state.lastViewId,
      openTables: { ...state.openTables, [action.path]: true },
    }
  }
  if (action.type === 'open-view') {
    return {
      ...state,
      collection: action.path,
      viewId: action.viewId,
      recordId: undefined,
      lastViewId: action.viewId,
      openTables: { ...state.openTables, [action.path]: true },
    }
  }
  if (action.type === 'open-record') {
    return {
      ...state,
      collection: action.path,
      recordId: action.recordId,
      viewId: action.viewId,
      lastViewId: action.viewId,
      openTables: { ...state.openTables, [action.path]: true },
    }
  }
  return {
    ...state,
    recordId: undefined,
    viewId: state.viewId ?? state.lastViewId,
  }
}

export function assertSidebarInvariants(before: SidebarNavState, action: SidebarNavAction, after: SidebarNavState) {
  const path = pathForCenter(after)
  const parsed = parseCenterPath(path)
  if (!parsed) throw new Error(`无法解析路径 ${path}`)
  if (after.recordId) {
    if (after.viewId && !path.includes('/view/')) throw new Error(`记录路径应带打开时的 view：${path}`)
    if (parsed.recordId !== after.recordId) throw new Error(`记录 id 与路径不一致：${path}`)
    if (parsed.collection !== after.collection) throw new Error(`记录集合与路径不一致：${path}`)
    if (after.viewId && parsed.viewId !== after.viewId) throw new Error(`记录视图与路径不一致：${path}`)
  } else if (after.viewId) {
    if (path.includes('/record/')) throw new Error(`视图路径不应带 record：${path}`)
    if (parsed.viewId !== after.viewId) throw new Error(`视图 id 与路径不一致：${path}`)
  }
  if (action.type === 'open-record' || action.type === 'close-record') {
    if (after.expandedViewKey !== before.expandedViewKey) {
      throw new Error('点记录或返回不得改展开状态')
    }
    if (after.viewsOpen !== before.viewsOpen) {
      throw new Error('点记录或返回不得改侧栏开关')
    }
  }
  if (action.type === 'toggle-preview') {
    if (after.expandedViewKey !== toggleExpandedViewKey(before.expandedViewKey, action.key)) {
      throw new Error('展开切换结果不对')
    }
    if (pathForCenter(after) !== pathForCenter(before)) {
      throw new Error('点展开箭头不得改路由')
    }
  }
  if (action.type === 'toggle-sidebar') {
    if (after.viewsOpen === before.viewsOpen) throw new Error('侧栏开关未翻转')
    if (pathForCenter(after) !== pathForCenter(before)) throw new Error('收起侧栏不得改路由')
    if (after.expandedViewKey !== before.expandedViewKey) throw new Error('收起整栏不得改视图展开')
  }
}
