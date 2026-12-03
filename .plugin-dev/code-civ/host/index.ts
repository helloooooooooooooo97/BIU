/** 《文明：代码》Host 入口：严格遵守 StoreCapability 白名单（http / database / tools），挂载 /api/code-civ/* 路由与 civ_run_gate 工具。 */
import type {
  CivArchiveSnapshotRequest,
  CivAttachPageRequest,
  CivConfig,
  CivCreateChildPageRequest,
  CivCreateNodeRequest,
  CivCreateUnitRequest,
  CivDeleteNodeRequest,
  CivDeleteUnitRequest,
  CivDispatchRequest,
  CivMoveUnitRequest,
  CivUnpinNodeRequest,
  CivUpdateNodeRequest,
  HexCoord,
} from '../shared/types.ts'
import type { CivHostContext, HttpRouteLike } from './db-types.ts'
import { CodeCivOrchestrator } from './orchestrator.ts'

export const name = 'code-civ'
export const inject = ['http', 'database', 'tools']

function workspaceIdFromRoute(route: HttpRouteLike): string {
  const raw = route.req?.headers?.['x-biu-workspace']
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (Array.isArray(raw) && raw[0]?.trim()) return raw[0].trim()
  const q = route.query?.get('workspaceId')?.trim() ?? route.url?.searchParams?.get('workspaceId')?.trim()
  return q || 'local'
}

export function apply(ctx: CivHostContext) {
  const orchestrator = new CodeCivOrchestrator()

  ctx.http.route('GET', '/api/code-civ/state', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const bootFlag = route.query?.get('bootstrap') ?? route.url?.searchParams?.get('bootstrap')
      const autoBootstrap = bootFlag !== '0'
      const state = await orchestrator.readState(ctx, { autoBootstrap, wsId })
      route.send(200, state)
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/bootstrap', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const res = await orchestrator.bootstrap(ctx, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...res, state })
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  ctx.http.route('PUT', '/api/code-civ/config', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const patch = await route.json<Partial<CivConfig>>()
      const config = await orchestrator.updateConfig(ctx, patch, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { config, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/nodes', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CivCreateNodeRequest>()
      if (!body?.kind) {
        route.send(400, { error: '缺少节点类型 kind' })
        return
      }
      const created = await orchestrator.createNode(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...created, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/nodes/update', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CivUpdateNodeRequest & { tagId?: string }>()
      if (!body?.nodeId || !body?.values) {
        route.send(400, { error: '缺少 nodeId 或 values' })
        return
      }
      const updated = await orchestrator.updateNode(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...updated, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/nodes/delete', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CivDeleteNodeRequest>()
      if (!body?.nodeId) {
        route.send(400, { error: '缺少 nodeId' })
        return
      }
      const deleted = await orchestrator.deleteNode(ctx, body.nodeId, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...deleted, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/nodes/attach', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CivAttachPageRequest>()
      if (!body?.recordId || !body?.coord) {
        route.send(400, { error: '缺少 recordId 或 coord' })
        return
      }
      const attached = await orchestrator.attachPage(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...attached, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/nodes/child', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CivCreateChildPageRequest>()
      if (!body?.parentNodeId || !body?.title) {
        route.send(400, { error: '缺少 parentNodeId 或 title' })
        return
      }
      const created = await orchestrator.createChildPage(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...created, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/nodes/unpin', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CivUnpinNodeRequest>()
      if (!body?.nodeId) {
        route.send(400, { error: '缺少 nodeId' })
        return
      }
      const unpinned = await orchestrator.unpinNode(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...unpinned, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/snapshot', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CivArchiveSnapshotRequest>().catch(() => ({} as CivArchiveSnapshotRequest))
      const archived = await orchestrator.archiveSnapshot(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...archived, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/units', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CivCreateUnitRequest>()
      if (!body?.role || !body?.coord) {
        route.send(400, { error: '缺少 role 或 coord' })
        return
      }
      const created = await orchestrator.createUnit(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...created, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/units/move', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CivMoveUnitRequest>()
      if (!body?.coord || (!body?.agentId && !body?.unitId)) {
        route.send(400, { error: '缺少 unitId/agentId 或 coord' })
        return
      }
      const moved = await orchestrator.moveUnit(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...moved, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/units/delete', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CivDeleteUnitRequest>()
      if (!body?.agentId && !body?.unitId) {
        route.send(400, { error: '缺少 unitId 或 agentId' })
        return
      }
      const deleted = await orchestrator.deleteUnit(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...deleted, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('GET', '/api/code-civ/pickables', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const data = await orchestrator.listPickables(ctx, wsId)
      route.send(200, data)
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/dispatch', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CivDispatchRequest>()
      if (!body?.action) {
        route.send(400, { error: '缺少调度动作 action' })
        return
      }
      const result = await orchestrator.dispatch(ctx, body, { wsId })
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...result, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/preset', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const result = await orchestrator.applyStarterPreset(ctx, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...result, state })
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/code-civ/pin-coord', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<{ nodeId?: string; coord?: HexCoord | null }>()
      if (!body?.nodeId) {
        route.send(400, { error: '缺少 nodeId' })
        return
      }
      const config = await orchestrator.pinCoord(ctx, body.nodeId, body.coord, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ok: true, config, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  // 注册给 Agent 使用的门禁运行工具
  ctx.tools?.register?.({
    name: 'civ_run_gate',
    description:
      '执行《文明：代码》中某条 #门禁 记录配置的命令，采集 CIV_METRIC 或执行耗时并自动写回标签属性；若不达标可自动创建关联的 #缺陷 记录。',
    parameters: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: '目标门禁记录路径（例如 /pages/p-123）或 recordId' },
        spawnIncidentOnFail: { type: 'boolean', description: '门禁不达标时是否自动生成 #缺陷（默认 true）' },
      },
      required: ['nodeId'],
    },
    execute: async (args) => {
      const targetId = String(args.nodeId ?? args.path ?? '').trim()
      if (!targetId) return { ok: false, error: 'nodeId is required' }
      return orchestrator.runGate(ctx, targetId, {
        spawnIncidentOnFail: args.spawnIncidentOnFail !== false,
      })
    },
  })

  // 严格异步隔离 database/change 监听器，绝不向 Cordis 同步抛错
  const offDbChange = ctx.on?.('database/change', (changedPath: unknown) => {
    const pathStr = typeof changedPath === 'string' ? changedPath : undefined
    void Promise.resolve()
      .then(() => orchestrator.onDatabaseChange(ctx, pathStr))
      .catch(() => undefined)
  })

  ctx.effect?.(() => {
    return () => {
      offDbChange?.()
      orchestrator.dispose()
    }
  }, 'code-civ.cleanup')
}
