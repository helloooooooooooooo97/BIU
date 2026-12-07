/** Host 侧轻量服务类型声明（仅使用 BIU 商店插件允许的白名单服务：http / database / tools）。 */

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
  list: (
    path: string,
    filter?: Record<string, unknown>,
    page?: { limit?: number; offset?: number; q?: string },
  ) => Promise<DbListResult>
  read: (path: string) => Promise<DbReadResult>
  create: (
    path: string,
    records: Array<Record<string, unknown>>,
    options?: { scope?: 'personal' | 'workspace' | 'shared' | 'local' },
  ) => Promise<{ kind?: string; items?: DbCreatedEntry[]; created?: DbCreatedEntry[] }>
  update: (path: string, patch: Record<string, unknown>) => Promise<{ kind?: string; path?: string; value?: DbRecordLike }>
  remove?: (path: string, query?: { ids?: string[]; purge?: boolean }) => Promise<unknown>
  action?: (path: string, actionId: string, args?: Record<string, unknown>) => Promise<unknown>
  content?: (path: string) => Promise<{ value?: unknown }>
  writeContent?: (path: string, content: string) => Promise<unknown>
  rememberScope?: (collection: string, recordId: string, scope: 'personal' | 'workspace' | 'shared') => void
  collectionsList?: () => Array<{
    path: string
    label?: string
    id?: string
    records?: { create?: boolean; update?: boolean }
    schema?: { builtins?: string[] }
  }>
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

export type PondHostContext = {
  http: HttpLike
  database: DatabaseLike
  tools?: ToolsLike
  logger?: { warn?: (msg: string) => void; info?: (msg: string) => void }
  on?: (event: string, listener: (...args: unknown[]) => void) => () => void
  effect?: (callback: () => (() => void) | void, label?: string) => void
}
