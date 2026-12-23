import * as z from 'zod/mini'
import { defineApiContract, queryInt } from './common.ts'

// ---------------------------------------------------------------------------
// Sessions / Agents & Approvals Contracts
// ---------------------------------------------------------------------------

const approvalModeSchema = z.enum(['auto', 'accept-edits', 'hold'])
const goalActionSchema = z.enum(['pause', 'resume', 'clear'])

const gitWorktreeStatusSchema = z.enum(['dirty', 'unmerged', 'merged', 'clean', 'removed'])

const sessionProjectSchema = z.looseObject({
  name: z.string(),
  path: z.optional(z.string()),
  boundAt: z.number(),
  repoRoot: z.optional(z.string()),
  isWorktree: z.optional(z.boolean()),
  worktreeName: z.optional(z.string()),
  branch: z.optional(z.string()),
  raceId: z.optional(z.string()),
  worktreeStatus: z.optional(gitWorktreeStatusSchema),
  targetBranch: z.optional(z.string()),
  aheadCount: z.optional(z.int().check(z.minimum(0))),
})

export const agentRuntimeKindSchema = z.enum(['native', 'acp', 'terminal-cli'])
export const hostAgentStateSchema = z.enum(['idle', 'working', 'waiting', 'error'])
export const agentWaitingSourceSchema = z.enum(['approval', 'terminal-prompt'])

export const agentTerminalEngineBindingSchema = z.looseObject({
  cliId: z.string(),
  terminalSessionId: z.string(),
  fallbackKind: z.enum(['native', 'acp']),
})

export const agentEngineSpecSchema = z.looseObject({
  kind: agentRuntimeKindSchema,
  provider: z.optional(z.enum(['deepseek', 'openai', 'anthropic'])),
  model: z.optional(z.string()),
  acp: z.optional(z.record(z.string(), z.unknown())),
  terminal: z.optional(agentTerminalEngineBindingSchema),
})

export const hostAgentStateSnapshotSchema = z.looseObject({
  agentId: z.string(),
  revision: z.int().check(z.minimum(0)),
  state: hostAgentStateSchema,
  step: z.optional(z.int().check(z.minimum(0))),
  waitingCount: z.optional(z.int().check(z.minimum(0))),
  waitingSource: z.optional(agentWaitingSourceSchema),
  errorReason: z.optional(z.string()),
  lastTurnEndedAt: z.optional(z.number()),
  lastTurnEndReason: z.optional(z.string()),
  lastCompletedRevision: z.optional(z.int().check(z.minimum(0))),
  engine: agentEngineSpecSchema,
  updatedAt: z.number(),
})

export const switchEngineRequestSchema = z.union([
  z.object({
    kind: z.literal('native'),
    provider: z.optional(z.enum(['deepseek', 'openai', 'anthropic'])),
    model: z.optional(z.string()),
    setAsDefault: z.optional(z.boolean()),
  }),
  z.object({
    kind: z.literal('acp'),
    acp: z.looseObject({
      command: z.string().check(z.minLength(1)),
      preset: z.optional(z.string()),
      args: z.optional(z.array(z.string())),
      env: z.optional(z.record(z.string(), z.string())),
      model: z.optional(z.string()),
      configOptions: z.optional(z.record(z.string(), z.string())),
    }),
    setAsDefault: z.optional(z.boolean()),
  }),
  z.object({
    kind: z.literal('terminal-cli'),
    cliId: z.string().check(z.minLength(1)),
    cwd: z.optional(z.string()),
    terminalSessionId: z.optional(z.string()),
    title: z.optional(z.string()),
    workspaceId: z.optional(z.string()),
  }),
  z.object({
    kind: z.literal('release-terminal'),
  }),
])

export const SESSION_CONTRACTS = {
  list: defineApiContract({
    method: 'GET',
    path: '/api/agents',
    response: z.looseObject({
      sessions: z.optional(z.array(z.record(z.string(), z.unknown()))),
    }),
  }),

  create: defineApiContract({
    method: 'POST',
    path: '/api/agents',
    body: z.object({
      title: z.optional(z.string()),
      projectPath: z.optional(z.string()),
      createProject: z.optional(z.boolean()),
      runtime: z.optional(z.enum(['native', 'acp'])),
      acp: z.optional(z.nullable(z.record(z.string(), z.unknown()))),
      provider: z.optional(z.enum(['deepseek', 'openai', 'anthropic'])),
      model: z.optional(z.string()),
      templateId: z.optional(z.string()),
      agentMode: z.optional(z.string()),
      systemPrompt: z.optional(z.string()),
      extraTools: z.optional(z.array(z.string())),
      skills: z.optional(z.array(z.string())),
      tools: z.optional(z.array(z.string())),
      dependsOn: z.optional(z.array(z.string())),
      pipelineTitle: z.optional(z.string()),
      pipelinePrompt: z.optional(z.string()),
      handoffMode: z.optional(z.enum(['manual', 'auto'])),
    }),
    response: z.looseObject({
      id: z.string(),
      project: z.optional(sessionProjectSchema),
    }),
  }),

  bindProject: defineApiContract({
    method: 'PUT',
    path: '/api/agents/:id/project',
    body: z.object({
      path: z.string(),
      create: z.optional(z.boolean()),
    }),
    response: z.looseObject({
      project: z.optional(sessionProjectSchema),
    }),
  }),

  remove: defineApiContract({
    method: 'DELETE',
    path: '/api/agents/:id',
    response: z.looseObject({
      ok: z.optional(z.boolean()),
    }),
  }),

  detail: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id',
    query: z.object({
      turns: z.optional(queryInt(1)),
      beforeSeq: z.optional(queryInt(0)),
    }),
    response: z.looseObject({
      events: z.optional(z.array(z.unknown())),
      agentState: z.optional(hostAgentStateSnapshotSchema),
      hasMore: z.optional(z.boolean()),
    }),
  }),

  switchEngine: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/engine',
    body: switchEngineRequestSchema,
    response: z.looseObject({
      ok: z.literal(true),
      agentId: z.string(),
      agentState: hostAgentStateSnapshotSchema,
      config: z.nullable(z.record(z.string(), z.unknown())),
      terminalSessionId: z.optional(z.string()),
      terminalSession: z.optional(
        z.looseObject({
          id: z.string(),
          cliId: z.optional(z.string()),
          agentId: z.optional(z.string()),
          title: z.optional(z.string()),
          cwd: z.optional(z.string()),
          exited: z.optional(z.boolean()),
        }),
      ),
    }),
  }),

  inspector: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/inspector',
    response: z.looseObject({
      agentId: z.string(),
      title: z.optional(z.nullable(z.string())),
      agentMode: z.string(),
      templateId: z.optional(z.nullable(z.string())),
      templateMissing: z.optional(z.boolean()),
      extraTools: z.array(z.string()),
      skills: z.optional(z.array(z.string())),
      toolsWhitelist: z.optional(z.array(z.string())),
      defaults: z.optional(z.unknown()),
      config: z.optional(z.nullable(z.unknown())),
      effective: z.optional(z.unknown()),
      sources: z.array(z.unknown()),
      tools: z.array(z.unknown()),
      contextWindow: z.optional(z.string()),
      contextWindowTokens: z.optional(z.number()),
    }),
  }),

  events: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/events',
    query: z.object({
      beforeSeq: z.optional(queryInt(0)),
      turns: z.optional(queryInt(1)),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  trajectory: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/trajectory',
    query: z.object({
      beforeSeq: z.optional(queryInt(0)),
      turns: z.optional(queryInt(1)),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  eventDetail: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/events/:seq',
    response: z.looseObject({
      event: z.optional(z.record(z.string(), z.unknown())),
    }),
  }),

  eventRequest: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/events/:seq/request',
    response: z.looseObject({
      messages: z.optional(z.array(z.unknown())),
      toolsTokens: z.optional(z.number()),
    }),
  }),

  usageTrend: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/usage-trend',
    response: z.looseObject({
      points: z.optional(z.array(z.unknown())),
      compactions: z.optional(z.array(z.number())),
    }),
  }),

  fork: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/fork',
    body: z.object({
      upToSeq: z.optional(z.int().check(z.minimum(0))),
    }),
    response: z.looseObject({
      id: z.string(),
      title: z.optional(z.string()),
      mascot: z.optional(z.unknown()),
    }),
  }),

  pin: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/pin',
    body: z.object({
      pinned: z.optional(z.boolean()),
    }),
    response: z.looseObject({
      id: z.optional(z.string()),
      pinned: z.optional(z.boolean()),
      pinnedAgents: z.optional(z.array(z.string())),
    }),
  }),

  markReviewed: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/review',
    body: z.object({
      reviewedAt: z.optional(z.number()),
    }),
    response: z.looseObject({
      ok: z.literal(true),
      agentId: z.string(),
      reviewedAt: z.number(),
      agentState: z.optional(hostAgentStateSnapshotSchema),
    }),
  }),

  updateConfig: defineApiContract({
    method: 'PATCH',
    path: '/api/agents/:id/config',
    body: z.looseObject({
      title: z.optional(z.nullable(z.string())),
      runtime: z.optional(z.nullable(z.enum(['native', 'acp']))),
      acp: z.optional(z.nullable(z.record(z.string(), z.unknown()))),
      acpCommand: z.optional(z.nullable(z.string())),
      inspector: z.optional(z.nullable(z.unknown())),
      provider: z.optional(z.string()),
      model: z.optional(z.string()),
      systemPrompt: z.optional(z.string()),
      agentMode: z.optional(z.string()),
      templateId: z.optional(z.nullable(z.string())),
      skills: z.optional(z.nullable(z.array(z.string()))),
      tools: z.optional(z.nullable(z.array(z.string()))),
      applyTemplateDefaults: z.optional(z.boolean()),
      extraTools: z.optional(z.array(z.string())),
      tag: z.optional(z.unknown()),
      pinned: z.optional(z.boolean()),
      autoCompactInputTokens: z.optional(z.number()),
      maxSteps: z.optional(z.nullable(z.number())),
      dependsOn: z.optional(z.nullable(z.array(z.string()))),
      pipelineTitle: z.optional(z.nullable(z.string())),
      pipelinePrompt: z.optional(z.nullable(z.string())),
      handoffMode: z.optional(z.nullable(z.enum(['manual', 'auto']))),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  pipeline: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/pipeline',
    query: z.object({
      iteration: z.optional(z.string()),
    }),
    response: z.looseObject({
      pipelineKey: z.string(),
      worktreeKey: z.string(),
      worktreePath: z.optional(z.string()),
      rootAgentId: z.string(),
      title: z.string(),
      completedCount: z.number(),
      totalCount: z.number(),
      hadCycle: z.optional(z.boolean()),
      gitSummary: z.optional(z.string()),
      nodes: z.array(z.record(z.string(), z.unknown())),
      edges: z.array(z.object({ from: z.string(), to: z.string() })),
      loop: z.optional(z.record(z.string(), z.unknown())),
    }),
  }),

  createPipelineLoop: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/pipeline/loop',
    body: z.optional(
      z.object({
        maxIterations: z.optional(z.number()),
        loopMode: z.optional(z.enum(['manual', 'auto'])),
        stopOnNoChange: z.optional(z.boolean()),
        seedPrompt: z.optional(z.string()),
        title: z.optional(z.string()),
      }),
    ),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      loop: z.optional(z.record(z.string(), z.unknown())),
      error: z.optional(z.string()),
    }),
  }),

  getPipelineLoop: defineApiContract({
    method: 'GET',
    path: '/api/pipeline-loops/:loopRunId',
    response: z.looseObject({
      loop: z.optional(z.record(z.string(), z.unknown())),
      error: z.optional(z.string()),
    }),
  }),

  patchPipelineLoop: defineApiContract({
    method: 'PATCH',
    path: '/api/pipeline-loops/:loopRunId',
    body: z.object({
      loopMode: z.optional(z.enum(['manual', 'auto'])),
      maxIterations: z.optional(z.number()),
      stopOnNoChange: z.optional(z.boolean()),
      seedPrompt: z.optional(z.string()),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      loop: z.optional(z.record(z.string(), z.unknown())),
      error: z.optional(z.string()),
    }),
  }),

  continuePipelineLoop: defineApiContract({
    method: 'POST',
    path: '/api/pipeline-loops/:loopRunId/continue',
    body: z.optional(
      z.object({
        seedPrompt: z.optional(z.string()),
      }),
    ),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      loop: z.optional(z.record(z.string(), z.unknown())),
      error: z.optional(z.string()),
    }),
  }),

  stopPipelineLoop: defineApiContract({
    method: 'POST',
    path: '/api/pipeline-loops/:loopRunId/stop',
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      loop: z.optional(z.record(z.string(), z.unknown())),
      error: z.optional(z.string()),
    }),
  }),

  handoff: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/handoff',
    body: z.optional(
      z.object({
        prompt: z.optional(z.string()),
        force: z.optional(z.boolean()),
      }),
    ),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      agentId: z.optional(z.string()),
      packet: z.optional(z.string()),
      triggeredFrom: z.optional(z.record(z.string(), z.number())),
      agentState: z.optional(hostAgentStateSnapshotSchema),
      error: z.optional(z.string()),
    }),
  }),

  sendMessage: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/messages',
    body: z.record(z.string(), z.unknown()),
    response: z.looseObject({
      error: z.optional(z.string()),
      agentId: z.optional(z.string()),
      text: z.optional(z.string()),
      agentState: z.optional(hostAgentStateSnapshotSchema),
      queued: z.optional(z.boolean()),
      inbox: z.optional(z.array(z.unknown())),
    }),
  }),

  cancel: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/cancel',
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      cancelled: z.optional(z.boolean()),
      agentState: z.optional(hostAgentStateSnapshotSchema),
    }),
  }),

  getInbox: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/inbox',
    response: z.looseObject({
      inbox: z.optional(z.array(z.unknown())),
    }),
  }),

  dropInboxItem: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/inbox/drop',
    body: z.object({
      id: z.string(),
    }),
    response: z.looseObject({
      error: z.optional(z.string()),
      inbox: z.optional(z.array(z.unknown())),
    }),
  }),

  patchInboxItem: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/inbox/patch',
    body: z.object({
      id: z.string(),
      text: z.string(),
    }),
    response: z.looseObject({
      error: z.optional(z.string()),
      inbox: z.optional(z.array(z.unknown())),
    }),
  }),

  flushInbox: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/inbox/flush',
    response: z.looseObject({
      error: z.optional(z.string()),
      flushed: z.optional(z.boolean()),
      inbox: z.optional(z.array(z.unknown())),
    }),
  }),

  steerInbox: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/inbox/steer',
    body: z.optional(
      z.object({
        id: z.optional(z.string()),
      }),
    ),
    response: z.looseObject({
      error: z.optional(z.string()),
      ok: z.optional(z.boolean()),
      steered: z.optional(z.boolean()),
      inbox: z.optional(z.array(z.unknown())),
    }),
  }),

  controlGoal: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/goal',
    body: z.object({
      action: goalActionSchema,
    }),
    response: z.looseObject({
      error: z.optional(z.string()),
      goal: z.optional(z.nullable(z.unknown())),
      agentState: z.optional(hostAgentStateSnapshotSchema),
    }),
  }),

  listApprovals: defineApiContract({
    method: 'GET',
    path: '/api/approvals',
    response: z.looseObject({
      mode: z.optional(approvalModeSchema),
      pending: z.optional(z.array(z.unknown())),
    }),
  }),

  setApprovalMode: defineApiContract({
    method: 'POST',
    path: '/api/approvals/mode',
    body: z.object({
      mode: approvalModeSchema,
    }),
    response: z.looseObject({
      mode: z.optional(approvalModeSchema),
    }),
  }),

  decideApproval: defineApiContract({
    method: 'POST',
    path: '/api/approvals/:id',
    body: z.object({
      allow: z.boolean(),
      scope: z.optional(z.enum(['once', 'session', 'always'])),
      pattern: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  worktreeBranches: defineApiContract({
    method: 'GET',
    path: '/api/worktrees/branches',
    query: z.object({
      worktreePath: z.string(),
      repoRoot: z.optional(z.string()),
      branch: z.optional(z.string()),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      branches: z.array(z.string()),
      currentTarget: z.optional(z.string()),
      configuredBase: z.optional(z.string()),
      error: z.optional(z.string()),
    }),
  }),

  setWorktreeBase: defineApiContract({
    method: 'POST',
    path: '/api/worktrees/base',
    body: z.object({
      worktreePath: z.string(),
      repoRoot: z.optional(z.string()),
      branch: z.optional(z.string()),
      targetBranch: z.nullable(z.string()),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      worktreePath: z.optional(z.string()),
      branch: z.optional(z.string()),
      targetBranch: z.optional(z.string()),
      worktreeStatus: z.optional(gitWorktreeStatusSchema),
      aheadCount: z.optional(z.int().check(z.minimum(0))),
      error: z.optional(z.string()),
    }),
  }),

  refreshWorktreeStatus: defineApiContract({
    method: 'POST',
    path: '/api/worktrees/refresh',
    body: z.object({
      worktreePath: z.string(),
      repoRoot: z.optional(z.string()),
      branch: z.optional(z.string()),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      worktreePath: z.optional(z.string()),
      branch: z.optional(z.string()),
      targetBranch: z.optional(z.string()),
      worktreeStatus: z.optional(gitWorktreeStatusSchema),
      aheadCount: z.optional(z.int().check(z.minimum(0))),
      error: z.optional(z.string()),
    }),
  }),
} as const

// ---------------------------------------------------------------------------
// Chat / Model Config Contracts
// ---------------------------------------------------------------------------

const chatProviderSchema = z.enum(['deepseek', 'openai', 'anthropic'])

const chatProviderViewSchema = z.looseObject({
  label: z.string(),
  configured: z.boolean(),
  hint: z.string(),
  baseUrl: z.optional(z.string()),
  group: z.optional(z.string()),
  protocol: z.optional(z.string()),
})

const chatEndpointViewSchema = z.looseObject({
  id: z.string(),
  label: z.string(),
  group: z.string(),
  protocol: z.string(),
  provider: chatProviderSchema,
  baseUrl: z.string(),
  defaultBaseUrl: z.string(),
  configured: z.boolean(),
  hint: z.string(),
  placeholder: z.string(),
  note: z.optional(z.string()),
  builtin: z.boolean(),
})

const chatModelCatalogItemSchema = z.looseObject({
  id: z.string(),
  label: z.string(),
  provider: chatProviderSchema,
  endpointId: z.string(),
  model: z.string(),
  note: z.optional(z.string()),
  builtin: z.optional(z.boolean()),
  endpointConfigured: z.optional(z.boolean()),
  capabilities: z.optional(z.record(z.string(), z.unknown())),
})

const chatPublicConfigResponseSchema = z.looseObject({
  endpointId: z.optional(z.string()),
  provider: z.optional(chatProviderSchema),
  model: z.optional(z.string()),
  templateId: z.optional(z.nullable(z.string())),
  agentMode: z.optional(z.string()),
  configured: z.optional(z.boolean()),
  hint: z.optional(z.string()),
  baseUrl: z.optional(z.string()),
  providers: z.optional(z.record(z.string(), chatProviderViewSchema)),
  endpoints: z.optional(z.array(chatEndpointViewSchema)),
  modelCatalog: z.optional(z.array(chatModelCatalogItemSchema)),
  acceptsApiKeys: z.optional(z.boolean()),
  secretsLocalOnly: z.optional(z.boolean()),
})

export const CONFIG_CONTRACTS = {
  getChatConfig: defineApiContract({
    method: 'GET',
    path: '/api/chat/config',
    response: chatPublicConfigResponseSchema,
  }),

  updateChatConfig: defineApiContract({
    method: 'POST',
    path: '/api/chat/config',
    body: z.looseObject({
      endpointId: z.optional(z.string()),
      model: z.optional(z.string()),
      templateId: z.optional(z.nullable(z.string())),
      agentMode: z.optional(z.string()),
      setApiKey: z.optional(z.record(z.string(), z.nullable(z.string()))),
      setBaseUrl: z.optional(z.record(z.string(), z.nullable(z.string()))),
      addModel: z.optional(
        z.object({
          endpointId: z.string(),
          model: z.string(),
          label: z.optional(z.string()),
        }),
      ),
      removeCustomModel: z.optional(z.string()),
      addEndpoint: z.optional(
        z.object({
          label: z.string(),
          baseUrl: z.string(),
          protocol: z.optional(z.string()),
        }),
      ),
      removeCustomEndpoint: z.optional(z.string()),
    }),
    response: chatPublicConfigResponseSchema,
  }),

  testChatConfig: defineApiContract({
    method: 'POST',
    path: '/api/chat/config/test',
    body: z.looseObject({
      endpointId: z.optional(z.string()),
      apiKey: z.optional(z.string()),
      baseUrl: z.optional(z.string()),
      model: z.optional(z.string()),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      detail: z.optional(z.string()),
      latencyMs: z.optional(z.number()),
      config: z.optional(chatPublicConfigResponseSchema),
    }),
  }),

  getAcpPresets: defineApiContract({
    method: 'GET',
    path: '/api/chat/acp/presets',
    response: z.looseObject({
      supported: z.boolean(),
      presets: z.array(
        z.looseObject({
          id: z.string(),
          label: z.string(),
          shortLabel: z.optional(z.string()),
          command: z.string(),
          args: z.array(z.string()),
          commandLine: z.string(),
          note: z.string(),
          available: z.boolean(),
          installed: z.optional(z.boolean()),
          authenticated: z.optional(z.boolean()),
          status: z.optional(z.enum(['ready', 'unauthenticated', 'not_installed'])),
          authStatus: z.optional(z.enum(['ready', 'unauthenticated', 'not_installed'])),
          installedNative: z.optional(z.boolean()),
          viaNpx: z.optional(z.boolean()),
          installCommand: z.optional(z.string()),
          resolvedPath: z.optional(z.string()),
        }),
      ),
    }),
  }),

  getAcpModels: defineApiContract({
    method: 'POST',
    path: '/api/chat/acp/models',
    body: z.looseObject({
      preset: z.optional(z.string()),
      command: z.optional(z.string()),
      args: z.optional(z.array(z.string())),
      commandLine: z.optional(z.string()),
      model: z.optional(z.string()),
      cwd: z.optional(z.string()),
    }),
    response: z.looseObject({
      ok: z.boolean(),
      models: z.optional(
        z.nullable(
          z.looseObject({
            currentModelId: z.optional(z.string()),
            availableModels: z.array(
              z.looseObject({
                modelId: z.string(),
                name: z.optional(z.string()),
                description: z.optional(z.string()),
              }),
            ),
          }),
        ),
      ),
      detail: z.optional(z.string()),
    }),
  }),

  testAcp: defineApiContract({
    method: 'POST',
    path: '/api/chat/acp/test',
    body: z.looseObject({
      command: z.optional(z.string()),
      args: z.optional(z.array(z.string())),
      commandLine: z.optional(z.string()),
      cwd: z.optional(z.string()),
    }),
    response: z.looseObject({
      ok: z.boolean(),
      detail: z.string(),
      latencyMs: z.optional(z.number()),
      protocolVersion: z.optional(z.number()),
      agentInfo: z.optional(z.record(z.string(), z.unknown())),
      resolvedPath: z.optional(z.string()),
    }),
  }),
} as const
