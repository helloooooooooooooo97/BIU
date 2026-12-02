/** Host 侧轻量服务类型声明（不引入 @biu 内部包，保证 plugin store 打包独立）。 */

export type DbRecordLike = Record<string, unknown> & { id: string }

export type DbListResult = {
  kind?: string
  items?: DbRecordLike[]
}

export type DbReadResult = {
  kind?: string
  value?: DbRecordLike
}

export type DbCreatedEntry = {
  path?: string
  value?: DbRecordLike
  id?: string
}

export type DatabaseLike = {
  list: (path: string, filter?: Record<string, unknown>, page?: { limit?: number; offset?: number; q?: string }) => Promise<DbListResult>
  read: (path: string) => Promise<DbReadResult>
  create: (
    path: string,
    records: Array<Record<string, unknown>>,
    options?: { scope?: 'personal' | 'workspace' | 'shared' | 'local' },
  ) => Promise<{ kind?: string; items?: DbCreatedEntry[]; created?: DbCreatedEntry[] }>
  update: (path: string, patch: Record<string, unknown>) => Promise<{ kind?: string; path?: string; value?: DbRecordLike }>
  content?: (path: string) => Promise<{ value?: unknown }>
  writeContent?: (path: string, content: string) => Promise<unknown>
  rememberScope?: (collection: string, recordId: string, scope: 'personal' | 'workspace' | 'shared') => void
  collectionsList?: () => Array<{ path: string; label?: string; id?: string; records?: { create?: boolean; update?: boolean }; schema?: { builtins?: string[] } }>
}

export type AgentHandleLike = {
  sessionId: string
  send: (text: string, opts?: { wait?: boolean; sender?: { name?: string } }) => Promise<{ text: string; steps?: unknown[] }>
}

export type AgentsLike = {
  create: (sessionId?: string) => Promise<AgentHandleLike>
  isBusy?: (sessionId: string) => boolean
}

export type HttpRouteLike = {
  query?: URLSearchParams
  url?: URL
  params: Record<string, string>
  json: <T = unknown>() => Promise<T>
  send: (status: number, body: unknown) => void
  req?: { headers?: Record<string, string | string[] | undefined> }
}

export type HttpLike = {
  route: (method: string, path: string, handler: (route: HttpRouteLike) => unknown | Promise<unknown>) => void
  broadcast?: (type: string, payload: unknown) => void
}

export type ToolsLike = {
  register?: (tool: {
    name: string
    description: string
    parameters: Record<string, unknown>
    execute: (args: Record<string, unknown>) => Promise<unknown>
  }) => unknown
}

export type AccountLike = {
  currentActor?: () => { workspaceId?: string; accountId?: string } | null
}

export type FarmHostContext = {
  http: HttpLike
  database: DatabaseLike
  tools?: ToolsLike
  agents?: AgentsLike
  account?: AccountLike
  get?: (name: string) => unknown
  on?: (event: string, listener: (...args: unknown[]) => void) => () => void
  effect?: (callback: () => (() => void) | void, label?: string) => void
}

/** 安全读取 Cordis 可选服务（优先走 ctx.get，避免未声明 inject 时触发 Cordis 抛错）。 */
export function getOptionalService<T>(ctx: FarmHostContext, key: 'agents' | 'account' | 'tools'): T | undefined {
  if (typeof ctx.get === 'function') {
    return ctx.get(key) as T | undefined
  }
  return ctx[key] as T | undefined
}
