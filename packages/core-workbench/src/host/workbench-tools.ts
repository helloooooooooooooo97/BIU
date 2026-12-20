import type { Context } from 'cordis'
import {
  isWorkbenchKind,
  normalizeWorkbenchWindowTarget,
  WORKBENCH_KINDS,
  workbenchTargetToDbPath,
  type WorkbenchMode,
  type WorkbenchPlacement,
} from '@biu/types/workbench'
import { normalizeDeclarativeLayout } from './workbench-helpers.ts'
import type { WorkbenchService } from './workbench-service.ts'

const OPEN_PLACEMENTS = ['tab', 'right', 'left', 'top', 'bottom', 'replace'] as const
const MOVE_PLACEMENTS = ['tab', 'right', 'left', 'top', 'bottom'] as const

const MANAGE_ACTIONS = [
  'focus',
  'close',
  'move',
  'pin',
  'unpin',
  'resize',
  'collapse_splits',
  'apply_layout',
  'list_workbenches',
  'create_workbench',
  'switch_workbench',
  'update_workbench',
  'delete_workbench',
  'set_mode',
] as const

function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function registerWorkbenchTools(ctx: Context, service: WorkbenchService) {
  ctx.tools.register({
    name: 'workbench_get',
    description:
      '查看当前（或指定）工作台的分屏布局、各窗格方位提示（positionHint 如 left/right/top-right）与已打开窗口列表。可选 includeCatalog=true 获取可打开的集合/插件/预设模板，includeAllWorkbenches=true 获取全部工作台列表。',
    execution: 'parallel',
    annotations: { readOnly: true, idempotent: true },
    parameters: {
      type: 'object',
      properties: {
        workbenchId: {
          type: 'string',
          description: '可选；缺省返回当前活跃工作台。',
        },
        includeCatalog: {
          type: 'boolean',
          description: '可选，默认 false；为 true 时返回可打开的集合、已启用插件与工作台预设模板。',
        },
        includeAllWorkbenches: {
          type: 'boolean',
          description: '可选，默认 false；为 true 时返回当前空间全部工作台列表。',
        },
      },
    },
    execute: async (args) => {
      return service.getWorkbenchView({
        workbenchId: asOptionalString(args.workbenchId),
        includeCatalog: args.includeCatalog === true,
        includeAllWorkbenches: args.includeAllWorkbenches === true,
      })
    },
  })

  ctx.tools.register({
    name: 'workbench_open',
    description:
      '在当前（或指定）工作台中打开或分屏添加一个窗口。target 支持简写字符串（如 "/pages/<id>"、"/pages"、"/pages?view=all"、"terminal"、"plugin:<id>"、"home"、"directory"、"observability"）或完整 WorkbenchWindowTarget 对象。placement 支持 tab/right/left/top/bottom/replace（默认 tab）。',
    execution: 'exclusive',
    annotations: { readOnly: false, destructive: false },
    parameters: {
      type: 'object',
      required: ['target'],
      properties: {
        target: {
          type: ['string', 'object'],
          description:
            '要打开的目标窗口：简写如 "/pages/abc"、"/pages"、"terminal"、"plugin:agent-pond"、"home"、"directory"、"observability"，或结构化对象 { kind, ... }。',
        },
        placement: {
          type: 'string',
          enum: [...OPEN_PLACEMENTS],
          description: '放置方位：tab（当前窗格标签，默认）、right/left/top/bottom（四方向分屏）、replace（替换当前标签）。',
        },
        relativeTo: {
          type: 'string',
          description: '可选；参考的 paneId、windowId 或方位提示（如 "left"），默认当前聚焦窗格。',
        },
        ratio: {
          type: 'number',
          description: '可选；分屏时新窗格占比（0.15~0.85，默认 0.5）。',
        },
        focus: {
          type: 'boolean',
          description: '可选；是否聚焦新打开的窗口，默认 true。',
        },
        reuseExisting: {
          type: 'boolean',
          description: '可选；默认 true（复用已打开的同目标窗口），设为 false 强制新开副本。',
        },
        pin: {
          type: 'boolean',
          description: '可选；是否固定该窗口，默认 false。',
        },
        workbenchId: {
          type: 'string',
          description: '可选；目标工作台 ID，默认当前活跃工作台。',
        },
      },
    },
    execute: async (args) => {
      const target = normalizeWorkbenchWindowTarget(args.target)
      if (!target) {
        throw new Error(`invalid workbench target: ${JSON.stringify(args.target)}`)
      }
      const placement: WorkbenchPlacement =
        typeof args.placement === 'string' && (OPEN_PLACEMENTS as readonly string[]).includes(args.placement)
          ? (args.placement as WorkbenchPlacement)
          : 'tab'
      const dbPath = workbenchTargetToDbPath(target)
      const result = await service.dispatchCommand(
        {
          action: 'open',
          target,
          placement,
          ...(dbPath ? { dbPath } : {}),
          ...(asOptionalString(args.relativeTo) ? { relativeTo: asOptionalString(args.relativeTo) } : {}),
          ...(asOptionalNumber(args.ratio) !== undefined ? { ratio: asOptionalNumber(args.ratio) } : {}),
          ...(typeof args.focus === 'boolean' ? { focus: args.focus } : {}),
          ...(typeof args.reuseExisting === 'boolean' ? { reuseExisting: args.reuseExisting } : {}),
          ...(typeof args.pin === 'boolean' ? { pin: args.pin } : {}),
        },
        { workbenchId: asOptionalString(args.workbenchId) },
      )
      if (!result.ok) {
        throw new Error(result.error || 'failed to open workbench window')
      }
      return result
    },
  })

  ctx.tools.register({
    name: 'workbench_manage',
    description:
      '编排工作台窗口与多工作台。窗口动作：focus、close、move、pin、unpin、resize、collapse_splits、apply_layout；多工作台动作：list_workbenches、create_workbench（支持 kind 预设或 fromCurrent=true 保存当前布局）、switch_workbench、update_workbench、delete_workbench、set_mode。',
    execution: 'exclusive',
    annotations: (args) => ({
      readOnly: false,
      destructive: args.action === 'delete_workbench',
      idempotent:
        args.action === 'focus' ||
        args.action === 'pin' ||
        args.action === 'unpin' ||
        args.action === 'collapse_splits' ||
        args.action === 'list_workbenches',
    }),
    parameters: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [...MANAGE_ACTIONS],
          description: '操作类型。',
        },
        windowId: { type: 'string', description: '目标窗口 ID（focus/close/move/pin/unpin）。' },
        paneId: { type: 'string', description: '目标窗格 ID 或 positionHint（focus/close/resize）。' },
        targetPaneId: { type: 'string', description: 'move 动作的目标窗格 ID 或 positionHint。' },
        branchId: { type: 'string', description: 'resize 动作的目标分屏节点 ID。' },
        placement: {
          type: 'string',
          enum: [...MOVE_PLACEMENTS],
          description: 'move 动作的目标方位（tab/right/left/top/bottom）。',
        },
        ratio: { type: 'number', description: 'resize 或 move 时的分屏比例（0.15~0.85）。' },
        closeOthers: { type: 'boolean', description: 'close 动作：是否关闭除目标窗口（及固定窗口）外的其它窗口。' },
        layout: {
          type: 'object',
          description: 'apply_layout 或 create_workbench 的声明式分屏树（split/leaf，windows 可为简写字符串或目标对象）。',
        },
        workbenchId: { type: 'string', description: '目标工作台 ID。' },
        mode: {
          type: 'string',
          enum: ['follow', 'independent'],
          description: 'switch_workbench 或 set_mode 的工作台模式（follow=跟随代理，independent=独立工作台）。',
        },
        name: { type: 'string', description: 'create_workbench / update_workbench 的工作台名称。' },
        kind: {
          type: 'string',
          enum: [...WORKBENCH_KINDS],
          description: 'create_workbench / update_workbench 的工作台类型预设。',
        },
        icon: { type: 'string', description: '工作台图标（emoji 或图标名）。' },
        description: { type: 'string', description: '工作台简介。' },
        fromCurrent: { type: 'boolean', description: 'create_workbench：将当前工作台布局另存为新工作台。' },
        switchTo: { type: 'boolean', description: 'create_workbench：创建后是否立即切换到该工作台。' },
      },
    },
    execute: async (args) => {
      const action = String(args.action ?? '').trim()
      const workbenchId = asOptionalString(args.workbenchId)

      switch (action) {
        case 'focus': {
          const windowId = asOptionalString(args.windowId)
          const paneId = asOptionalString(args.paneId)
          if (!windowId && !paneId) throw new Error('focus requires windowId or paneId')
          const res = await service.dispatchCommand(
            { action: 'focus', ...(windowId ? { windowId } : {}), ...(paneId ? { paneId } : {}) },
            { workbenchId },
          )
          if (!res.ok) throw new Error(res.error || 'focus failed')
          return res
        }

        case 'close': {
          const windowId = asOptionalString(args.windowId)
          const paneId = asOptionalString(args.paneId)
          const res = await service.dispatchCommand(
            {
              action: 'close',
              ...(windowId ? { windowId } : {}),
              ...(paneId ? { paneId } : {}),
              ...(args.closeOthers === true ? { closeOthers: true } : {}),
            },
            { workbenchId },
          )
          if (!res.ok) throw new Error(res.error || 'close failed')
          return res
        }

        case 'move': {
          const windowId = asOptionalString(args.windowId)
          if (!windowId) throw new Error('move requires windowId')
          const placement =
            typeof args.placement === 'string' && (MOVE_PLACEMENTS as readonly string[]).includes(args.placement)
              ? (args.placement as Exclude<WorkbenchPlacement, 'replace'>)
              : 'tab'
          const targetPaneId = asOptionalString(args.targetPaneId) ?? asOptionalString(args.paneId)
          const ratio = asOptionalNumber(args.ratio)
          const res = await service.dispatchCommand(
            {
              action: 'move',
              windowId,
              placement,
              ...(targetPaneId ? { targetPaneId } : {}),
              ...(ratio !== undefined ? { ratio } : {}),
            },
            { workbenchId },
          )
          if (!res.ok) throw new Error(res.error || 'move failed')
          return res
        }

        case 'pin':
        case 'unpin': {
          const windowId = asOptionalString(args.windowId)
          if (!windowId) throw new Error(`${action} requires windowId`)
          const res = await service.dispatchCommand({ action, windowId }, { workbenchId })
          if (!res.ok) throw new Error(res.error || `${action} failed`)
          return res
        }

        case 'resize': {
          const ratio = asOptionalNumber(args.ratio)
          if (ratio === undefined) throw new Error('resize requires numeric ratio (0.15~0.85)')
          const branchId = asOptionalString(args.branchId)
          const paneId = asOptionalString(args.paneId)
          const res = await service.dispatchCommand(
            {
              action: 'resize',
              ratio,
              ...(branchId ? { branchId } : {}),
              ...(paneId ? { paneId } : {}),
            },
            { workbenchId },
          )
          if (!res.ok) throw new Error(res.error || 'resize failed')
          return res
        }

        case 'collapse_splits': {
          const res = await service.dispatchCommand({ action: 'collapse_splits' }, { workbenchId })
          if (!res.ok) throw new Error(res.error || 'collapse_splits failed')
          return res
        }

        case 'apply_layout': {
          const layout = normalizeDeclarativeLayout(args.layout)
          if (!layout) throw new Error('apply_layout requires a valid declarative layout tree')
          const res = await service.dispatchCommand({ action: 'apply_layout', layout }, { workbenchId })
          if (!res.ok) throw new Error(res.error || 'apply_layout failed')
          return res
        }

        case 'list_workbenches': {
          const workbenches = await service.listWorkbenches()
          return { ok: true, workbenches }
        }

        case 'create_workbench': {
          const name = asOptionalString(args.name)
          if (!name) throw new Error('create_workbench requires name')
          const layout = args.layout !== undefined ? normalizeDeclarativeLayout(args.layout) : null
          if (args.layout !== undefined && !layout) {
            throw new Error('create_workbench layout is invalid')
          }
          const res = await service.createWorkbench({
            name,
            ...(isWorkbenchKind(args.kind) ? { kind: args.kind } : {}),
            ...(asOptionalString(args.icon) ? { icon: asOptionalString(args.icon) } : {}),
            ...(asOptionalString(args.description) ? { description: asOptionalString(args.description) } : {}),
            ...(args.fromCurrent === true ? { fromCurrent: true } : {}),
            ...(layout ? { layout } : {}),
            ...(typeof args.switchTo === 'boolean' ? { switchTo: args.switchTo } : {}),
          })
          if (!res.ok) throw new Error(res.error || 'create_workbench failed')
          return res
        }

        case 'switch_workbench': {
          const mode = args.mode === 'follow' || args.mode === 'independent' ? (args.mode as WorkbenchMode) : undefined
          if (!workbenchId && !mode) {
            throw new Error('switch_workbench requires workbenchId or mode')
          }
          const res = await service.dispatchCommand(
            {
              action: 'switch_workbench',
              ...(workbenchId ? { workbenchId } : {}),
              ...(mode ? { mode } : {}),
            },
            { ...(workbenchId ? { workbenchId } : {}), ...(mode ? { mode } : {}) },
          )
          if (!res.ok) throw new Error(res.error || 'switch_workbench failed')
          return res
        }

        case 'set_mode': {
          const mode = args.mode === 'follow' || args.mode === 'independent' ? (args.mode as WorkbenchMode) : null
          if (!mode) throw new Error('set_mode requires mode ("follow" | "independent")')
          const res = await service.dispatchCommand(
            {
              action: 'set_mode',
              mode,
              ...(workbenchId ? { workbenchId } : {}),
            },
            { mode, ...(workbenchId ? { workbenchId } : {}) },
          )
          if (!res.ok) throw new Error(res.error || 'set_mode failed')
          return res
        }

        case 'update_workbench': {
          if (!workbenchId) throw new Error('update_workbench requires workbenchId')
          const res = await service.updateWorkbench(workbenchId, {
            ...(asOptionalString(args.name) ? { name: asOptionalString(args.name) } : {}),
            ...(isWorkbenchKind(args.kind) ? { kind: args.kind } : {}),
            ...(args.icon === null || typeof args.icon === 'string' ? { icon: args.icon as string | null } : {}),
            ...(args.description === null || typeof args.description === 'string'
              ? { description: args.description as string | null }
              : {}),
          })
          if (!res.ok) throw new Error(res.error || 'update_workbench failed')
          return res
        }

        case 'delete_workbench': {
          if (!workbenchId) throw new Error('delete_workbench requires workbenchId')
          return service.deleteWorkbench(workbenchId)
        }

        default:
          throw new Error(`unknown workbench_manage action: ${action}`)
      }
    },
  })
}
