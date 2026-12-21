export const TERMINAL_TAB_ID = 'terminal' as const
export const TERMINAL_PANE_PREFIX = 'terminal::' as const
export const AGENT_TERMINAL_SESSION_PREFIX = 'agent-' as const

export function isTerminalPaneId(paneId: string): boolean {
  return paneId === TERMINAL_TAB_ID || paneId.startsWith(TERMINAL_PANE_PREFIX)
}

export function buildTerminalPaneId(sessionId: string): string {
  const clean = sessionId.trim()
  return clean ? `${TERMINAL_PANE_PREFIX}${clean}` : TERMINAL_TAB_ID
}

export function extractTerminalSessionId(paneId: string): string {
  if (paneId.startsWith(TERMINAL_PANE_PREFIX)) {
    const rest = paneId.slice(TERMINAL_PANE_PREFIX.length).trim()
    if (rest) return rest
  }
  return paneId.trim() || 'default'
}

export function buildAgentTerminalSessionId(agentId: string): string {
  const trimmed = String(agentId ?? '').trim()
  if (!trimmed) return ''
  const sanitized = trimmed.replace(/[^a-zA-Z0-9._-]/g, '_')
  return `${AGENT_TERMINAL_SESSION_PREFIX}${sanitized}`.slice(0, 96)
}

export function buildAgentTerminalPaneId(agentId: string): string {
  return buildTerminalPaneId(buildAgentTerminalSessionId(agentId))
}

export function extractAgentIdFromTerminalPaneId(paneId?: string | null): string | undefined {
  const raw = String(paneId ?? '').trim()
  if (!raw) return undefined
  const sessionId = raw.startsWith(TERMINAL_PANE_PREFIX)
    ? raw.slice(TERMINAL_PANE_PREFIX.length).trim()
    : raw
  if (!sessionId.startsWith(AGENT_TERMINAL_SESSION_PREFIX)) return undefined
  const agentId = sessionId.slice(AGENT_TERMINAL_SESSION_PREFIX.length).trim()
  return agentId || undefined
}

export interface TerminalSessionSummary {
  id: string
  title: string
  titleLocked: boolean
  cwd: string
  shell: string
  cliId?: string
  agentId?: string
  pid: number
  cols: number
  rows: number
  createdAt: number
  lastActiveAt: number
  exited: boolean
  exitCode?: number
}

export interface TerminalStatusResponse {
  supported: boolean
  platform: string
  defaultShell: string
  activeCount: number
  maxSessions: number
}

export interface CreateTerminalSessionRequest {
  id?: string
  cwd?: string
  cols?: number
  rows?: number
  title?: string
  titleLocked?: boolean
  cliId?: string
  agentId?: string
  initialCommand?: string
  workspaceId?: string
  theme?: 'light' | 'dark'
}

export interface UpdateTerminalSessionRequest {
  title?: string
  titleLocked?: boolean
}

export interface RestartTerminalSessionRequest {
  cwd?: string
  cols?: number
  rows?: number
  initialCommand?: string
  cliId?: string
  agentId?: string
  workspaceId?: string
  theme?: 'light' | 'dark'
}

export interface BiuRouteContext {
  route: string
  /**
   * Workbench ID from a `/w/<workbenchId>` route. This is NOT a workspace ID.
   */
  workbenchId?: string
  /**
   * Real workspace ID. Never derived from the URL path: `/w/<id>` is a workbench route,
   * so this is always undefined for parsed routes.
   */
  workspaceId?: string
  recordPath?: string
}

export interface BiuContextSnippetInput {
  route?: string
  title?: string
  workspaceId?: string
  recordPath?: string
  text?: string
}

export function parseBiuRouteContext(pathname: string): BiuRouteContext {
  const cleanRoute = (pathname || '/').split('?')[0]?.split('#')[0]?.trim() || '/'
  let rest = cleanRoute
  let workbenchId: string | undefined

  const wsMatch = /^\/w\/([^/]+)(\/.*)?$/.exec(rest)
  if (wsMatch) {
    try {
      workbenchId = decodeURIComponent(wsMatch[1] ?? '').trim() || undefined
    } catch {
      workbenchId = (wsMatch[1] ?? '').trim() || undefined
    }
    rest = wsMatch[2] || '/'
  }

  let recordPath: string | undefined
  const recordMatch = /^\/([^/]+)\/record\/([^/]+)(?:\/|$)/.exec(rest)
  if (recordMatch) {
    try {
      const col = decodeURIComponent(recordMatch[1] ?? '').trim()
      const recId = decodeURIComponent(recordMatch[2] ?? '').trim()
      if (col && recId) recordPath = `/${col}/${recId}`
    } catch {
      const col = (recordMatch[1] ?? '').trim()
      const recId = (recordMatch[2] ?? '').trim()
      if (col && recId) recordPath = `/${col}/${recId}`
    }
  }

  // `/w/<id>` carries the workbench ID; the workspace ID must come from the workspace endpoint.
  return { route: cleanRoute, workbenchId, workspaceId: undefined, recordPath }
}

export function formatBiuContextSnippet(input: BiuContextSnippetInput): string {
  const direct = input.text?.trim()
  if (direct) return direct

  const parsed = parseBiuRouteContext(input.route || '/')
  const workspaceId = input.workspaceId?.trim() || parsed.workspaceId
  const recordPath = input.recordPath?.trim() || parsed.recordPath
  const title = input.title?.trim()

  const parts: string[] = [`route: ${parsed.route}`]
  if (workspaceId) parts.push(`workspace: ${workspaceId}`)
  if (recordPath) parts.push(`record: ${recordPath}`)
  if (title) parts.push(`title: ${title}`)

  return `[BIU Context] ${parts.join(' | ')} `
}

/**
 * Binary WebSocket frame tags used when connecting with `?bin=1`.
 * Frame wire format: `[1-byte tag][UTF-8 payload bytes]`.
 *
 * - `0x01` (`output`): live incremental PTY output chunk
 * - `0x02` (`replay`): initial compacted replay buffer on WS attach
 * - `0x03` (`snapshot`): compacted terminal snapshot sent on hidden->visible reveal
 *   after missed output; client should replace stale buffer content with this snapshot
 */
export const TERMINAL_WS_BIN_TAG_OUTPUT = 0x01 as const
export const TERMINAL_WS_BIN_TAG_REPLAY = 0x02 as const
export const TERMINAL_WS_BIN_TAG_SNAPSHOT = 0x03 as const

export type TerminalClientFrame =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'visibility'; visible: boolean }
  | { type: 'ping'; ts?: number }

export type TerminalServerFrame =
  | { type: 'ready'; session: TerminalSessionSummary }
  | { type: 'replay'; data: string }
  | { type: 'snapshot'; data: string }
  | { type: 'output'; data: string }
  | { type: 'title'; title: string }
  | { type: 'exit'; exitCode: number; signal?: number }
  | { type: 'error'; message: string }
  | { type: 'pong'; ts?: number }
