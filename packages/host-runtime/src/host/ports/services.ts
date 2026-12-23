export interface ChatEffectivePort {
  effective: {
    agentMode?: string
    extraTools?: string[]
    templateId?: string
    skills?: string[]
    tools?: string[]
    systemPrompt?: string
  }
}

export interface ChatServicePort {
  resolveLlm?<T = unknown>(agentId?: string | null): T
  resolveEffective?(agentId?: string | null): ChatEffectivePort
  resolveEffectiveAsync?(agentId?: string | null): Promise<ChatEffectivePort>
  contextWindowFor?(agentId: string): string
}

export interface NoticesServicePort {
  markSourceRead?(key: string): unknown
  push?(input: {
    title: string
    body?: string
    kind: 'approval' | 'task' | 'session' | 'channel' | 'system' | 'access_request' | string
    href?: string
    sourceKey?: string
    accountId?: string
    workspaceId?: string
    content?: unknown
  }): unknown
  updateBySource?(
    sourceKey: string,
    workspaceId: string,
    updater: (prev: { title: string; body: string; content?: unknown; read: boolean }) => {
      title?: string
      body?: string
      content?: unknown
      read?: boolean
    },
  ): number
}

export interface PluginStorePort {
  list?(): Promise<Array<{ id: string; name: string; enabled: boolean; builtin?: boolean }>>
  syncActivationMount?(id: string): Promise<void>
  openPlugin?(id: string): Promise<unknown>
  close?(id: string): Promise<void>
  isBuiltin?(id: string): boolean
  isTakenDown?(pluginId: string): boolean
}

export interface LocalMcpEndpointInfo {
  url: string
  token: string
  workspaceId?: string
}

export interface McpPort {
  listServers?(): Array<{
    id: string
    status: string
    enabled: boolean
    builtin: boolean
    toolCount: number
    totalToolCount: number
    error?: string
  }>
  listServersAsync?(): Promise<
    Array<{
      id: string
      status: string
      enabled: boolean
      builtin: boolean
      toolCount: number
      totalToolCount: number
      error?: string
    }>
  >
  configOf?(id: string): { enabled: boolean }
  syncActivationConnection?(id: string): Promise<void>
  getLocalEndpointAsync?(workspaceId?: string): Promise<LocalMcpEndpointInfo | null>
}

export interface SkillsPort {
  list?(): Array<{ id: string; name: string; description: string; source: string; enabled: boolean; builtin?: boolean }>
  listAsync?(): Promise<Array<{ id: string; name: string; description: string; source: string; enabled: boolean; builtin?: boolean }>>
}

export interface HttpBroadcastPort {
  broadcast?(type: string, payload: unknown, workspaceId?: string, accountId?: string): void
  broadcastAccount?(accountId: string, type: string, payload: unknown): void
}

export interface SessionsPort {
  peek?(id: string): {
    events?: Array<{ type?: string; turn?: number; [key: string]: unknown }>
    project?: { path?: string; [key: string]: unknown }
    [key: string]: unknown
  } | undefined
  get?(id: string): Promise<{
    events?: Array<{ type?: string; turn?: number; [key: string]: unknown }>
    project?: { path?: string; [key: string]: unknown }
    [key: string]: unknown
  } | undefined>
  append?(id: string, body: unknown): Promise<unknown>
}

export interface DatabasePort {
  touchActor?(collection: string, recordId: string): Promise<void>
  notifyShareChange?(): void
  bump?(path?: string): void
  collectionsList?(): Array<{ id: string; path: string; label?: string; view?: unknown }>
  purgeWorkspaceCaches?(path?: string): void
  list?(
    path: string,
    filter?: Record<string, unknown>,
    page?: { columns?: string[]; limit?: number; offset?: number },
  ): Promise<{ items?: Array<Record<string, unknown>> }>
  read?(path: string): Promise<{ value?: Record<string, unknown> }>
  action?(
    path: string,
    actionId: string,
    args?: Record<string, unknown>,
  ): Promise<{ result?: Record<string, unknown> }>
  collection?(path: string):
    | {
        label?: string
        schema?: { labelField?: string }
        get?: (id: string) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null
      }
    | undefined
  viewCatalog?: { viewsFor(path: string): Array<{ id?: unknown; name?: unknown }> }
}

export interface FsPort {
  workspace: { resolve: (p: string) => string }
  effectiveRoot?(): string
  resolveIn: (r: string, p: string) => string
  readIn: (r: string, p: string) => Promise<string>
  writeIn: (r: string, p: string, c: string) => Promise<unknown>
  listIn: (r: string, p: string) => Promise<string[]>
}

export interface LlmPort {
  forConfig?<TConfig = unknown, TClient = unknown>(config: TConfig): TClient
}

export interface ToolsInvokePort {
  invoke?(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
}

export interface AgentsPort {
  create?(agentId?: string): Promise<{
    agentId: string
    send: (text: string, opts?: unknown) => Promise<{ text: string; steps?: unknown[] }>
    cancel?: () => void
    dispose?: () => void
  }>
  get?(id: string): {
    agentId?: string
    send?: (text: string, opts?: unknown) => Promise<{ text: string; steps?: unknown[] }>
    cancel?: () => void
    dispose?: () => void
  } | undefined
}
