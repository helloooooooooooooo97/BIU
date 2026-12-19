import type { IncomingMessage } from 'node:http'
import type { Context } from 'cordis'
import type { WebSocket } from 'ws'
import '@biu/host-http'
import { getMcpPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import {
  type CreateTerminalSessionRequest,
  type RestartTerminalSessionRequest,
  type TerminalClientFrame,
  type TerminalServerFrame,
  type TerminalStatusResponse,
  type UpdateTerminalSessionRequest,
} from '../shared/index.ts'
import { TerminalPtyPool, type TerminalPtyPoolOptions } from './pty-pool.ts'
import { resolveDefaultShell, type TerminalMcpEndpoint } from './shell-env.ts'

export const name = 'core-terminal'
export const inject = ['http'] as const

export interface CoreTerminalHostConfig extends TerminalPtyPoolOptions {
  /** 测试可覆盖桌面端能力判断 */
  allowDesktopOverride?: () => boolean
  /** 可选：覆盖本地 BIU MCP endpoint 解析（默认读取 McpPort.getLocalEndpointAsync） */
  resolveMcpEndpoint?: (workspaceId?: string) => Promise<TerminalMcpEndpoint | null>
}

function sendWsFrame(socket: WebSocket, frame: TerminalServerFrame): void {
  if (socket.readyState !== socket.OPEN) return
  try {
    socket.send(JSON.stringify(frame))
  } catch {
    /* ignore broken socket */
  }
}

function parseQuerySessionId(request: IncomingMessage): string {
  try {
    const url = new URL(request.url ?? '', 'http://localhost')
    return url.searchParams.get('id')?.trim() ?? ''
  } catch {
    return ''
  }
}

function extractWorkspaceId(request: IncomingMessage, bodyWorkspaceId?: string): string | undefined {
  const fromBody = typeof bodyWorkspaceId === 'string' ? bodyWorkspaceId.trim() : ''
  if (fromBody) return fromBody
  const rawHeader = request.headers?.['x-biu-workspace-id']
  const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
  const trimmed = typeof headerValue === 'string' ? headerValue.trim() : ''
  return trimmed || undefined
}

export function apply(ctx: Context, config?: CoreTerminalHostConfig) {
  const isDesktopAllowed = () =>
    config?.allowDesktopOverride ? config.allowDesktopOverride() : getRuntimeCapabilities().allowLocalDiskState

  const resolveLocalMcpEndpoint = async (workspaceId?: string): Promise<TerminalMcpEndpoint | null> => {
    try {
      if (config?.resolveMcpEndpoint) {
        return (await config.resolveMcpEndpoint(workspaceId)) ?? null
      }
      const mcpPort = getMcpPort(ctx) as
        | {
            getLocalEndpointAsync?: (workspaceId?: string) => Promise<TerminalMcpEndpoint | null>
          }
        | undefined
      return (await mcpPort?.getLocalEndpointAsync?.(workspaceId)) ?? null
    } catch {
      return null
    }
  }

  const pool = new TerminalPtyPool(config)
  const routeOpts = { scope: 'host' as const }

  ctx.effect(() => {
    return () => {
      pool.destroyAll()
    }
  }, 'core-terminal.cleanup')

  ctx.http.route(
    'GET',
    '/api/terminal/status',
    (rc) => {
      const supported = isDesktopAllowed()
      const defaultShell = supported ? resolveDefaultShell().file : ''
      const payload: TerminalStatusResponse = {
        supported,
        platform: process.platform,
        defaultShell,
        activeCount: supported ? pool.activeCount : 0,
        maxSessions: pool.maxSessions,
      }
      rc.send(200, payload)
    },
    routeOpts,
  )

  ctx.http.route(
    'GET',
    '/api/terminal/sessions',
    (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      rc.send(200, { sessions: pool.list() })
    },
    routeOpts,
  )

  ctx.http.route(
    'POST',
    '/api/terminal/sessions',
    async (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      let body: CreateTerminalSessionRequest = {}
      try {
        body = (await rc.json<CreateTerminalSessionRequest>()) ?? {}
      } catch {
        body = {}
      }
      try {
        const workspaceId = extractWorkspaceId(rc.req, body.workspaceId)
        const mcpEndpoint = await resolveLocalMcpEndpoint(workspaceId)
        const session = pool.createOrGet(body, { mcpEndpoint })
        rc.send(200, { session })
      } catch (err) {
        rc.send(500, {
          error: 'terminal_spawn_failed',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    },
    routeOpts,
  )

  ctx.http.route(
    'PATCH',
    '/api/terminal/sessions/:id',
    async (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      const id = decodeURIComponent(rc.params.id ?? '').trim()
      if (!id) {
        rc.send(400, { error: 'missing_session_id' })
        return
      }
      let body: UpdateTerminalSessionRequest = {}
      try {
        body = (await rc.json<UpdateTerminalSessionRequest>()) ?? {}
      } catch {
        body = {}
      }
      if (typeof body.title !== 'string' || !body.title.trim()) {
        rc.send(400, { error: 'invalid_title' })
        return
      }
      const updated = pool.rename(id, body.title, body.titleLocked ?? true)
      if (!updated) {
        rc.send(404, { error: 'terminal_not_found' })
        return
      }
      rc.send(200, { session: updated })
    },
    routeOpts,
  )

  ctx.http.route(
    'POST',
    '/api/terminal/sessions/:id/restart',
    async (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      const id = decodeURIComponent(rc.params.id ?? '').trim()
      if (!id) {
        rc.send(400, { error: 'missing_session_id' })
        return
      }
      let body: RestartTerminalSessionRequest = {}
      try {
        body = (await rc.json<RestartTerminalSessionRequest>()) ?? {}
      } catch {
        body = {}
      }
      try {
        const workspaceId = extractWorkspaceId(rc.req, body.workspaceId)
        const mcpEndpoint = await resolveLocalMcpEndpoint(workspaceId)
        const restarted = pool.restart(id, body, { mcpEndpoint })
        if (!restarted) {
          rc.send(404, { error: 'terminal_not_found' })
          return
        }
        rc.send(200, { session: restarted })
      } catch (err) {
        rc.send(500, {
          error: 'terminal_restart_failed',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    },
    routeOpts,
  )

  ctx.http.route(
    'DELETE',
    '/api/terminal/sessions/:id',
    (rc) => {
      if (!isDesktopAllowed()) {
        rc.send(403, { error: 'terminal_desktop_only' })
        return
      }
      const id = decodeURIComponent(rc.params.id ?? '').trim()
      if (!id) {
        rc.send(400, { error: 'missing_session_id' })
        return
      }
      const removed = pool.destroy(id)
      rc.send(200, { ok: true, removed })
    },
    routeOpts,
  )

  ctx.http.ws('/ws/terminal', (socket, request) => {
    if (!isDesktopAllowed()) {
      socket.close(4403, 'terminal_desktop_only')
      return
    }
    const sessionId = parseQuerySessionId(request)
    if (!sessionId) {
      socket.close(4400, 'missing_session_id')
      return
    }
    const attached = pool.attach(sessionId, (event) => {
      if (event.type === 'output') {
        sendWsFrame(socket, { type: 'output', data: event.data })
      } else if (event.type === 'title') {
        sendWsFrame(socket, { type: 'title', title: event.title })
      } else if (event.type === 'exit') {
        sendWsFrame(socket, { type: 'exit', exitCode: event.exitCode, signal: event.signal })
      }
    })
    if (!attached) {
      socket.close(4404, 'terminal_not_found')
      return
    }

    sendWsFrame(socket, { type: 'ready', session: attached.session })
    if (attached.replay) {
      sendWsFrame(socket, { type: 'replay', data: attached.replay })
    }
    if (attached.session.exited) {
      sendWsFrame(socket, { type: 'exit', exitCode: attached.session.exitCode ?? 0 })
    }

    socket.on('message', (raw) => {
      let frame: TerminalClientFrame | null = null
      try {
        const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
        frame = JSON.parse(text) as TerminalClientFrame
      } catch {
        return
      }
      if (!frame || typeof frame !== 'object') return
      if (frame.type === 'input' && typeof frame.data === 'string') {
        pool.write(sessionId, frame.data)
      } else if (frame.type === 'resize') {
        pool.resize(sessionId, frame.cols, frame.rows)
      } else if (frame.type === 'ping') {
        sendWsFrame(socket, { type: 'pong', ts: frame.ts })
      }
    })

    socket.on('close', () => {
      attached.detach()
    })
  })
}

export {
  TerminalPtyPool,
  ensureSpawnHelperExecutable,
  type TerminalSessionSpawnExtras,
} from './pty-pool.ts'
export {
  buildBiuMcpEnv,
  buildTerminalEnv,
  resolveDefaultShell,
  resolveSafeCwd,
  type TerminalMcpEndpoint,
} from './shell-env.ts'
