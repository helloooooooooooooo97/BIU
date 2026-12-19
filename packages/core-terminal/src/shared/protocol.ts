export const TERMINAL_TAB_ID = 'terminal' as const
export const TERMINAL_PANE_PREFIX = 'terminal::' as const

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

export interface TerminalSessionSummary {
  id: string
  title: string
  titleLocked: boolean
  cwd: string
  shell: string
  cliId?: string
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
  initialCommand?: string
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
}

export type TerminalClientFrame =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'ping'; ts?: number }

export type TerminalServerFrame =
  | { type: 'ready'; session: TerminalSessionSummary }
  | { type: 'replay'; data: string }
  | { type: 'output'; data: string }
  | { type: 'title'; title: string }
  | { type: 'exit'; exitCode: number; signal?: number }
  | { type: 'error'; message: string }
  | { type: 'pong'; ts?: number }
