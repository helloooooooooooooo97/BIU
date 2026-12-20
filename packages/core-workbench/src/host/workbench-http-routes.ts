import type { Context } from 'cordis'
import { WORKBENCH_CONTRACTS } from '@biu/types/api-contracts'
import type { RouteContext } from '@biu/types/http'
import { normalizeInspectorBind, type SessionInspectorBind } from '@biu/types/session'
import {
  isWorkbenchKind,
  WORKBENCH_PRESETS,
  type WorkbenchAckPayload,
  type WorkbenchLayoutView,
  type WorkbenchLiveStatePayload,
} from '@biu/types/workbench'
import { normalizeDeclarativeLayout } from './workbench-helpers.ts'
import type { WorkbenchService } from './workbench-service.ts'

function readOriginClientId(route: RouteContext, body?: Record<string, unknown> | null): string | undefined {
  const headers = route.req?.headers as Record<string, string | string[] | undefined> | undefined
  const rawHeader = headers?.['x-biu-client-id'] ?? headers?.['X-Biu-Client-Id']
  const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
  if (typeof headerVal === 'string' && headerVal.trim()) return headerVal.trim()
  if (body && typeof body.originClientId === 'string' && body.originClientId.trim()) {
    return body.originClientId.trim()
  }
  return undefined
}

async function readJsonObject(route: RouteContext): Promise<Record<string, unknown> | null> {
  let raw: unknown
  try {
    raw = await route.json()
  } catch {
    route.send(400, { error: 'invalid JSON body' })
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    route.send(400, { error: 'expected JSON object' })
    return null
  }
  return raw as Record<string, unknown>
}

export function registerWorkbenchHttpRoutes(ctx: Context, service: WorkbenchService) {
  ctx.http.route('POST', '/api/workbench/ack', async (route) => {
    const body = await readJsonObject(route)
    if (!body) return
    const commandId = typeof body.commandId === 'string' ? body.commandId.trim() : ''
    if (!commandId || typeof body.ok !== 'boolean') {
      route.send(400, { error: 'commandId (string) and ok (boolean) are required' })
      return
    }
    const payload: WorkbenchAckPayload = {
      commandId,
      ok: body.ok,
      ...(typeof body.clientId === 'string' && body.clientId.trim() ? { clientId: body.clientId.trim() } : {}),
      ...(typeof body.error === 'string' && body.error.trim() ? { error: body.error.trim() } : {}),
      ...(typeof body.windowId === 'string' && body.windowId.trim() ? { windowId: body.windowId.trim() } : {}),
      ...(typeof body.paneId === 'string' && body.paneId.trim() ? { paneId: body.paneId.trim() } : {}),
      ...(typeof body.workbenchId === 'string' && body.workbenchId.trim()
        ? { workbenchId: body.workbenchId.trim() }
        : {}),
      ...(body.mode === 'follow' || body.mode === 'independent' ? { mode: body.mode } : {}),
      ...(body.layout && typeof body.layout === 'object' && !Array.isArray(body.layout)
        ? { layout: body.layout as WorkbenchLayoutView }
        : {}),
      ...(body.bind && typeof body.bind === 'object' && !Array.isArray(body.bind)
        ? { bind: normalizeInspectorBind(body.bind) ?? (body.bind as SessionInspectorBind) }
        : {}),
    }
    const result = service.handleAck(payload)
    route.send(200, result)
  })

  ctx.http.route('PUT', '/api/workbench/live-state', async (route) => {
    const body = await readJsonObject(route)
    if (!body) return
    const parsed = WORKBENCH_CONTRACTS.reportLiveState.body?.safeParse(body)
    if (!parsed?.success) {
      route.send(400, { error: 'invalid live-state payload shape' })
      return
    }
    const clientId = parsed.data.clientId.trim()
    const workbenchId = parsed.data.workbenchId.trim()
    const layout = parsed.data.layout as unknown as WorkbenchLayoutView
    const splitKind =
      layout.splitTree && typeof layout.splitTree === 'object'
        ? (layout.splitTree as Record<string, unknown>).kind
        : undefined
    if (!clientId || !workbenchId || (splitKind !== 'leaf' && splitKind !== 'split')) {
      route.send(400, { error: 'clientId, workbenchId, and valid layout.splitTree are required' })
      return
    }
    const payload: WorkbenchLiveStatePayload = {
      clientId,
      mode: parsed.data.mode,
      workbenchId,
      layout,
      ...(typeof body.agentId === 'string' && body.agentId.trim() ? { agentId: body.agentId.trim() } : {}),
      ...(typeof body.workbenchOpen === 'boolean' ? { workbenchOpen: body.workbenchOpen } : {}),
      ...(body.bind && typeof body.bind === 'object' && !Array.isArray(body.bind)
        ? { bind: normalizeInspectorBind(body.bind) }
        : {}),
      ...(typeof body.updatedAt === 'number' && Number.isFinite(body.updatedAt)
        ? { updatedAt: body.updatedAt }
        : {}),
    }
    service.reportLiveState(payload)
    route.send(200, { ok: true })
  })

  ctx.http.route('GET', '/api/workbench/live-state', async (route) => {
    const agentId = String(route.query.get('agentId') ?? '').trim() || undefined
    const workbenchId = String(route.query.get('workbenchId') ?? '').trim() || undefined
    const clientId = String(route.query.get('clientId') ?? '').trim() || undefined
    const state = service.getLiveState({ agentId, workbenchId, clientId })
    route.send(200, {
      ok: true,
      state: state
        ? {
            clientId: state.clientId,
            ...(state.agentId ? { agentId: state.agentId } : {}),
            ...(state.workbenchOpen !== undefined ? { workbenchOpen: state.workbenchOpen } : {}),
            mode: state.mode,
            workbenchId: state.workbenchId,
            layout: state.layout,
            updatedAt: state.updatedAt,
          }
        : null,
    })
  })

  ctx.http.route('GET', '/api/workbench/catalog', async (route) => {
    const catalog = await service.getCatalog()
    route.send(200, catalog)
  })

  ctx.http.route('GET', '/api/workbenches', async (route) => {
    const workbenches = await service.listWorkbenches()
    route.send(200, {
      workbenches,
      presets: Object.values(WORKBENCH_PRESETS),
    })
  })

  ctx.http.route('GET', '/api/workbenches/:id', async (route) => {
    const wb = await service.store.getAsync(route.params.id)
    if (!wb) {
      route.send(404, { error: `unknown workbench: ${route.params.id}` })
      return
    }
    route.send(200, { workbench: wb })
  })

  ctx.http.route('POST', '/api/workbenches', async (route) => {
    const body = await readJsonObject(route)
    if (!body) return
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) {
      route.send(400, { error: 'name is required' })
      return
    }
    const kind = isWorkbenchKind(body.kind) ? body.kind : undefined
    const bind =
      body.bind && typeof body.bind === 'object' && !Array.isArray(body.bind)
        ? normalizeInspectorBind(body.bind)
        : undefined
    const layout = body.layout !== undefined ? normalizeDeclarativeLayout(body.layout) : null
    if (body.layout !== undefined && !layout) {
      route.send(400, { error: 'invalid layout payload' })
      return
    }
    if (layout) {
      const layoutAccess = await service.checkLayoutAccess(layout)
      if (!layoutAccess.ok) {
        route.send(403, { error: layoutAccess.error })
        return
      }
    }
    if (bind) {
      const bindAccess = await service.checkBindAccess(bind)
      if (!bindAccess.ok) {
        route.send(403, { error: bindAccess.error })
        return
      }
    }
    const originClientId = readOriginClientId(route, body)
    try {
      const workbench = await service.store.createAsync({
        ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
        name,
        ...(kind ? { kind } : {}),
        ...(typeof body.icon === 'string' ? { icon: body.icon } : {}),
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
        ...(Array.isArray(body.preferredWindowKinds)
          ? { preferredWindowKinds: body.preferredWindowKinds.map(String) }
          : {}),
        ...(bind ? { bind } : {}),
        ...(layout ? { layout } : {}),
      })
      service.notifyCommand(
        { action: 'create_workbench', workbench },
        { workbenchId: workbench.id, mode: 'independent', originClientId },
      )
      route.send(201, { workbench })
    } catch (error) {
      route.send(400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  ctx.http.route('PATCH', '/api/workbenches/:id', async (route) => {
    const body = await readJsonObject(route)
    if (!body) return
    const nextBind =
      body.bind && typeof body.bind === 'object' && !Array.isArray(body.bind)
        ? normalizeInspectorBind(body.bind) ?? (body.bind as SessionInspectorBind)
        : undefined
    if (nextBind) {
      const bindAccess = await service.checkBindAccess(nextBind)
      if (!bindAccess.ok) {
        route.send(403, { error: bindAccess.error })
        return
      }
    }
    const originClientId = readOriginClientId(route, body)
    try {
      const workbench = await service.store.updateAsync(route.params.id, {
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(isWorkbenchKind(body.kind) ? { kind: body.kind } : {}),
        ...(body.icon === null || typeof body.icon === 'string' ? { icon: body.icon as string | null } : {}),
        ...(body.description === null || typeof body.description === 'string'
          ? { description: body.description as string | null }
          : {}),
        ...(Array.isArray(body.preferredWindowKinds)
          ? { preferredWindowKinds: body.preferredWindowKinds.map(String) }
          : {}),
        ...(nextBind ? { bind: nextBind, replaceBind: true } : {}),
      })
      service.notifyCommand(
        { action: 'update_workbench', workbench },
        { workbenchId: workbench.id, mode: 'independent', originClientId },
      )
      route.send(200, { workbench })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      route.send(msg.startsWith('unknown workbench') ? 404 : 400, { error: msg })
    }
  })

  ctx.http.route('DELETE', '/api/workbenches/:id', async (route) => {
    const originClientId = readOriginClientId(route)
    try {
      await service.deleteWorkbench(route.params.id, { originClientId })
      route.send(200, { ok: true })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      route.send(msg.startsWith('unknown workbench') ? 404 : 400, { error: msg })
    }
  })
}
