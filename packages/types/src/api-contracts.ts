/**
 * Shared end-to-end typed API Contract registry (`@biu/types/api-contracts`).
 *
 * Strictly leaf-level: imports only `./http.ts` and `./api-schema.ts`,
 * keeping `@biu/types` zero-cycle across Host and Web.
 */

import type { Method } from './http.ts'
import { s, type Infer, type Schema } from './api-schema.ts'

export type ExtractPathParams<Path extends string> =
  Path extends `${string}:${infer Param}/${infer Rest}`
    ? Param | ExtractPathParams<`/${Rest}`>
    : Path extends `${string}:${infer Param}`
      ? Param
      : never

export type PathParams<Path extends string> = [ExtractPathParams<Path>] extends [never]
  ? undefined
  : Record<ExtractPathParams<Path>, string>

export interface ApiContract<
  TMethod extends Method = Method,
  TPath extends string = string,
  TQuery extends Schema<unknown> | undefined = Schema<unknown> | undefined,
  TBody extends Schema<unknown> | undefined = Schema<unknown> | undefined,
  TResponse extends Schema<unknown> = Schema<unknown>,
> {
  readonly method: TMethod
  readonly path: TPath
  readonly query?: TQuery
  readonly body?: TBody
  readonly response: TResponse
}

export type ContractQuery<C> = C extends ApiContract<
  Method,
  string,
  infer Q,
  Schema<unknown> | undefined,
  Schema<unknown>
>
  ? Q extends Schema<unknown>
    ? Infer<Q>
    : undefined
  : never

export type ContractBody<C> = C extends ApiContract<
  Method,
  string,
  Schema<unknown> | undefined,
  infer B,
  Schema<unknown>
>
  ? B extends Schema<unknown>
    ? Infer<B>
    : undefined
  : never

export type ContractResponse<C> = C extends ApiContract<
  Method,
  string,
  Schema<unknown> | undefined,
  Schema<unknown> | undefined,
  infer R
>
  ? Infer<R>
  : never

export type ContractParams<C> = C extends ApiContract<
  Method,
  infer P,
  Schema<unknown> | undefined,
  Schema<unknown> | undefined,
  Schema<unknown>
>
  ? PathParams<P>
  : never

export function defineApiContract<
  const TMethod extends Method,
  const TPath extends string,
  TQuery extends Schema<unknown> | undefined = undefined,
  TBody extends Schema<unknown> | undefined = undefined,
  TResponse extends Schema<unknown> = Schema<unknown>,
>(spec: {
  readonly method: TMethod
  readonly path: TPath
  readonly query?: TQuery
  readonly body?: TBody
  readonly response: TResponse
}): ApiContract<TMethod, TPath, TQuery, TBody, TResponse> {
  return Object.freeze({ ...spec })
}

// ---------------------------------------------------------------------------
// Shared domain primitives
// ---------------------------------------------------------------------------

const workspaceLocationSchema = s.enum(['device', 'cloud'])
const sortDirSchema = s.enum(['asc', 'desc'])
const sortItemSchema = s.object({ field: s.string(), dir: sortDirSchema })
const recordScopeSchema = s.enum(['personal', 'workspace', 'shared', 'local'])
const duplicateScopeSchema = s.enum(['personal', 'workspace', 'local'])
const channelKindSchema = s.enum(['channel', 'announcement', 'forum'])
const channelAccessModeSchema = s.enum(['workspace', 'private'])
const channelAgentContextModeSchema = s.enum(['summary', 'isolated'])
const channelMemberTypeSchema = s.enum(['account', 'agent'])
const forumPostStatusSchema = s.enum(['open', 'resolved', 'closed'])
const approvalModeSchema = s.enum(['auto', 'hold'])
const goalActionSchema = s.enum(['pause', 'resume', 'clear'])

// ---------------------------------------------------------------------------
// 1. Account & Auth Contracts
// ---------------------------------------------------------------------------

const authSessionResponseSchema = s.object(
  {
    id: s.string(),
    name: s.string(),
    avatar: s.string(),
    createdAt: s.number(),
    token: s.string(),
    workspaceId: s.string(),
    mustChangePassword: s.optional(s.boolean()),
  },
  { passthrough: true },
)

const workspacePrefsResponseSchema = s.object(
  {
    workspaceId: s.string(),
    starredViews: s.array(s.string()),
    starredRecords: s.array(s.string()),
    pinnedAgents: s.array(s.string()),
    viewOrder: s.optional(s.record(s.array(s.string()))),
  },
  { passthrough: true },
)

export const ACCOUNT_CONTRACTS = {
  login: defineApiContract({
    method: 'POST',
    path: '/api/account/login',
    body: s.object({
      email: s.optional(s.string()),
      password: s.optional(s.string()),
    }),
    response: authSessionResponseSchema,
  }),

  register: defineApiContract({
    method: 'POST',
    path: '/api/account/register',
    body: s.object({
      email: s.optional(s.string()),
      password: s.optional(s.string()),
      name: s.optional(s.string()),
    }),
    response: authSessionResponseSchema,
  }),

  logout: defineApiContract({
    method: 'POST',
    path: '/api/account/logout',
    response: s.object({ ok: s.boolean() }),
  }),

  me: defineApiContract({
    method: 'GET',
    path: '/api/account/me',
    response: s.object(
      {
        id: s.string(),
        name: s.string(),
        avatar: s.string(),
        online: s.boolean(),
        isSuperAdmin: s.boolean(),
        email: s.optional(s.string()),
        mustChangePassword: s.optional(s.boolean()),
      },
      { passthrough: true },
    ),
  }),

  getActiveWorkspace: defineApiContract({
    method: 'GET',
    path: '/api/account/active',
    response: s.object(
      {
        workspaceId: s.string(),
        location: s.optional(workspaceLocationSchema),
      },
      { passthrough: true },
    ),
  }),

  setActiveWorkspace: defineApiContract({
    method: 'POST',
    path: '/api/account/active',
    body: s.object({
      workspaceId: s.optional(s.string()),
    }),
    response: s.object(
      {
        workspaceId: s.string(),
        location: workspaceLocationSchema,
      },
      { passthrough: true },
    ),
  }),

  listWorkspaces: defineApiContract({
    method: 'GET',
    path: '/api/account/workspaces',
    response: s.object(
      {
        workspaces: s.array(
          s.object(
            {
              id: s.string(),
              name: s.string(),
              location: workspaceLocationSchema,
            },
            { passthrough: true },
          ),
        ),
        cloudConnected: s.boolean(),
        cloudUnavailable: s.boolean(),
      },
      { passthrough: true },
    ),
  }),

  createWorkspace: defineApiContract({
    method: 'POST',
    path: '/api/account/workspaces',
    body: s.object({
      name: s.optional(s.string()),
      location: s.optional(workspaceLocationSchema),
    }),
    response: s.object(
      {
        id: s.string(),
        name: s.string(),
        location: workspaceLocationSchema,
      },
      { passthrough: true },
    ),
  }),

  changePassword: defineApiContract({
    method: 'POST',
    path: '/api/account/password',
    body: s.object({
      currentPassword: s.optional(s.string()),
      nextPassword: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  updateProfile: defineApiContract({
    method: 'POST',
    path: '/api/account/profile',
    body: s.object({
      name: s.optional(s.string()),
      avatar: s.optional(s.string()),
    }),
    response: s.object(
      {
        id: s.string(),
        name: s.string(),
        online: s.boolean(),
        isSuperAdmin: s.boolean(),
      },
      { passthrough: true },
    ),
  }),

  updateWorkspaceProfile: defineApiContract({
    method: 'POST',
    path: '/api/account/workspace-profile',
    body: s.object({
      name: s.optional(s.string()),
      avatar: s.optional(s.string()),
    }),
    response: s.object(
      {
        workspaceId: s.string(),
        name: s.string(),
        avatar: s.string(),
      },
      { passthrough: true },
    ),
  }),

  getStarred: defineApiContract({
    method: 'GET',
    path: '/api/account/starred',
    response: workspacePrefsResponseSchema,
  }),

  saveStarred: defineApiContract({
    method: 'POST',
    path: '/api/account/starred',
    body: s.object({
      starredViews: s.optional(s.array(s.string())),
      starredRecords: s.optional(s.array(s.string())),
      pinnedAgents: s.optional(s.array(s.string())),
      viewOrder: s.optional(s.unknown()),
    }),
    response: workspacePrefsResponseSchema,
  }),

  pinAgent: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/pin',
    body: s.object({
      pinned: s.optional(s.boolean()),
    }),
    response: s.object({
      id: s.string(),
      pinned: s.boolean(),
      pinnedAgents: s.array(s.string()),
    }),
  }),

  updateWorkspace: defineApiContract({
    method: 'PATCH',
    path: '/api/account/workspaces/:id',
    body: s.object({
      name: s.optional(s.string()),
      avatar: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  deleteWorkspace: defineApiContract({
    method: 'DELETE',
    path: '/api/account/workspaces/:id',
    response: s.record(s.unknown()),
  }),

  listWorkspaceMembers: defineApiContract({
    method: 'GET',
    path: '/api/account/workspaces/:id/members',
    response: s.object(
      {
        members: s.array(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  addWorkspaceMember: defineApiContract({
    method: 'POST',
    path: '/api/account/workspaces/:id/members',
    body: s.object({
      email: s.optional(s.string()),
      accountId: s.optional(s.string()),
      role: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  updateWorkspaceMember: defineApiContract({
    method: 'PATCH',
    path: '/api/account/workspaces/:id/members/:accountId',
    body: s.object({
      role: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  removeWorkspaceMember: defineApiContract({
    method: 'DELETE',
    path: '/api/account/workspaces/:id/members/:accountId',
    response: s.record(s.unknown()),
  }),

  createWorkspaceInvite: defineApiContract({
    method: 'POST',
    path: '/api/account/workspaces/:id/invites',
    body: s.object({
      role: s.optional(s.string()),
      expiresInHours: s.optional(s.number()),
    }),
    response: s.record(s.unknown()),
  }),

  acceptInvite: defineApiContract({
    method: 'POST',
    path: '/api/account/invites/:token/accept',
    response: s.record(s.unknown()),
  }),

  acceptGuestInvite: defineApiContract({
    method: 'POST',
    path: '/api/account/guest-invites/:token/accept',
    body: s.object({
      name: s.optional(s.string()),
      email: s.optional(s.string()),
      password: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  getWorkspacePermissions: defineApiContract({
    method: 'GET',
    path: '/api/account/workspaces/:id/permissions',
    response: s.record(s.unknown()),
  }),

  updateWorkspacePermissions: defineApiContract({
    method: 'PATCH',
    path: '/api/account/workspaces/:id/permissions',
    body: s.record(s.unknown()),
    response: s.record(s.unknown()),
  }),

  getCloudStatus: defineApiContract({
    method: 'GET',
    path: '/api/account/cloud',
    response: s.record(s.unknown()),
  }),

  disconnectCloud: defineApiContract({
    method: 'DELETE',
    path: '/api/account/cloud',
    query: s.object({
      origin: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  updateCloudConfig: defineApiContract({
    method: 'POST',
    path: '/api/account/cloud/config',
    body: s.record(s.unknown()),
    response: s.record(s.unknown()),
  }),

  setActiveCloud: defineApiContract({
    method: 'POST',
    path: '/api/account/cloud/active',
    body: s.object({
      origin: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  cloudLogin: defineApiContract({
    method: 'POST',
    path: '/api/account/cloud/login',
    body: s.object({
      origin: s.optional(s.string()),
      email: s.optional(s.string()),
      password: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  cloudRegister: defineApiContract({
    method: 'POST',
    path: '/api/account/cloud/register',
    body: s.object({
      origin: s.optional(s.string()),
      email: s.optional(s.string()),
      password: s.optional(s.string()),
      name: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  cloudSyncCreate: defineApiContract({
    method: 'POST',
    path: '/api/account/cloud/sync-create',
    body: s.record(s.unknown()),
    response: s.record(s.unknown()),
  }),

  presence: defineApiContract({
    method: 'POST',
    path: '/api/account/presence',
    body: s.object({
      collection: s.optional(s.string()),
      recordId: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  listAccountAgents: defineApiContract({
    method: 'GET',
    path: '/api/account/agents',
    response: s.record(s.unknown()),
  }),

  deleteAccountAgent: defineApiContract({
    method: 'DELETE',
    path: '/api/account/agents/:id',
    response: s.record(s.unknown()),
  }),
} as const

// ---------------------------------------------------------------------------
// 2. FSDB Records Contracts
// ---------------------------------------------------------------------------

const groupedBucketQuerySchema = s.object({
  key: s.string(),
  filter: s.optional(s.record(s.unknown())),
  limit: s.optional(s.number()),
  offset: s.optional(s.number()),
})

export const FSDB_CONTRACTS = {
  list: defineApiContract({
    method: 'GET',
    path: '/api/db/list',
    query: s.object({
      path: s.optional(s.string()),
      view_id: s.optional(s.string()),
      viewId: s.optional(s.string()),
      filter: s.optional(s.string()),
      treeRoot: s.optional(s.string()),
      q: s.optional(s.string()),
      sort: s.optional(s.string()),
      dir: s.optional(sortDirSchema),
      sorts: s.optional(s.string()),
      limit: s.optional(s.number({ coerce: true, int: true, min: 0 })),
      offset: s.optional(s.number({ coerce: true, int: true, min: 0 })),
      columns: s.optional(s.string()),
      includeSchema: s.optional(s.boolean({ coerce: true })),
    }),
    response: s.object(
      {
        items: s.array(s.unknown()),
        total: s.optional(s.number()),
        schema: s.optional(s.unknown()),
      },
      { passthrough: true },
    ),
  }),

  groupedList: defineApiContract({
    method: 'POST',
    path: '/api/db/grouped-list',
    body: s.object({
      path: s.optional(s.string()),
      q: s.optional(s.string()),
      sort: s.optional(s.string()),
      dir: s.optional(s.string()),
      sorts: s.optional(s.array(sortItemSchema)),
      columns: s.optional(s.array(s.string())),
      includeSchema: s.optional(s.boolean()),
      groups: s.optional(s.array(groupedBucketQuerySchema)),
    }),
    response: s.object(
      {
        kind: s.literal('grouped'),
        path: s.string(),
        schema: s.optional(s.unknown()),
        buckets: s.array(
          s.object({
            key: s.string(),
            items: s.array(s.unknown()),
            total: s.number(),
          }),
        ),
      },
      { passthrough: true },
    ),
  }),

  read: defineApiContract({
    method: 'GET',
    path: '/api/db/read',
    query: s.object({
      path: s.string(),
    }),
    response: s.record(s.unknown()),
  }),

  stat: defineApiContract({
    method: 'GET',
    path: '/api/db/stat',
    query: s.object({
      path: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  create: defineApiContract({
    method: 'POST',
    path: '/api/db/create',
    body: s.object({
      path: s.optional(s.string()),
      records: s.optional(s.unknown()),
      content: s.optional(s.unknown()),
      scope: s.optional(recordScopeSchema),
    }),
    response: s.record(s.unknown()),
  }),

  update: defineApiContract({
    method: 'POST',
    path: '/api/db/update',
    body: s.object({
      path: s.optional(s.string()),
      content: s.optional(s.unknown()),
    }),
    response: s.record(s.unknown()),
  }),

  delete: defineApiContract({
    method: 'POST',
    path: '/api/db/delete',
    body: s.object({
      path: s.optional(s.string()),
      ids: s.optional(s.unknown()),
      q: s.optional(s.unknown()),
      filter: s.optional(s.unknown()),
      purge: s.optional(s.unknown()),
    }),
    response: s.record(s.unknown()),
  }),

  restore: defineApiContract({
    method: 'POST',
    path: '/api/db/restore',
    body: s.object({
      path: s.optional(s.string()),
      ids: s.optional(s.unknown()),
      q: s.optional(s.unknown()),
      filter: s.optional(s.unknown()),
    }),
    response: s.record(s.unknown()),
  }),

  duplicate: defineApiContract({
    method: 'POST',
    path: '/api/db/duplicate',
    body: s.object({
      path: s.optional(s.string()),
      scope: s.optional(duplicateScopeSchema),
      title: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  batchUpdate: defineApiContract({
    method: 'POST',
    path: '/api/db/batch-update',
    body: s.object({
      path: s.optional(s.string()),
      ids: s.optional(s.array(s.string())),
      viewId: s.optional(s.string()),
      view_id: s.optional(s.string()),
      filter: s.optional(s.record(s.unknown())),
      q: s.optional(s.string()),
      fields: s.optional(s.record(s.unknown())),
      updates: s.optional(
        s.array(
          s.object({
            id: s.string(),
            fields: s.record(s.unknown()),
          }),
        ),
      ),
      dryRun: s.optional(s.boolean()),
      dry_run: s.optional(s.boolean()),
      maxRecords: s.optional(s.number({ int: true, min: 1 })),
      max_records: s.optional(s.number({ int: true, min: 1 })),
    }),
    response: s.record(s.unknown()),
  }),

  readContent: defineApiContract({
    method: 'GET',
    path: '/api/db/content',
    query: s.object({
      path: s.string(),
      includeBody: s.optional(s.boolean({ coerce: true })),
    }),
    response: s.record(s.unknown()),
  }),

  writeContent: defineApiContract({
    method: 'POST',
    path: '/api/db/content',
    body: s.object({
      path: s.optional(s.string()),
      value: s.optional(s.unknown()),
      doc: s.optional(s.unknown()),
      baseDoc: s.optional(s.unknown()),
      patch: s.optional(s.unknown()),
      version: s.optional(s.nullable(s.number())),
      force: s.optional(s.boolean()),
      compact: s.optional(s.boolean()),
    }),
    response: s.record(s.unknown()),
  }),

  action: defineApiContract({
    method: 'POST',
    path: '/api/db/action',
    body: s.object({
      path: s.optional(s.string()),
      action: s.optional(s.string()),
      args: s.optional(s.unknown()),
    }),
    response: s.unknown(),
  }),

  viewBootstrap: defineApiContract({
    method: 'POST',
    path: '/api/db/view-bootstrap',
    body: s.object({
      path: s.string(),
      includeSavedViews: s.optional(s.boolean()),
      includeTags: s.optional(s.boolean()),
      list: s.optional(s.record(s.unknown())),
      grouped: s.optional(s.record(s.unknown())),
    }),
    response: s.object(
      {
        path: s.optional(s.string()),
        stat: s.optional(s.unknown()),
        savedViews: s.optional(s.array(s.unknown())),
        tags: s.optional(s.array(s.unknown())),
        list: s.optional(
          s.object(
            {
              items: s.optional(s.array(s.unknown())),
              total: s.optional(s.number()),
              schema: s.optional(s.unknown()),
            },
            { passthrough: true },
          ),
        ),
        grouped: s.optional(
          s.object(
            {
              schema: s.optional(s.unknown()),
              buckets: s.optional(
                s.array(
                  s.object(
                    {
                      key: s.string(),
                      items: s.optional(s.array(s.unknown())),
                      total: s.optional(s.number()),
                    },
                    { passthrough: true },
                  ),
                ),
              ),
            },
            { passthrough: true },
          ),
        ),
      },
      { passthrough: true },
    ),
  }),
} as const

// ---------------------------------------------------------------------------
// 3. Channels Contracts
// ---------------------------------------------------------------------------

export const CHANNEL_CONTRACTS = {
  list: defineApiContract({
    method: 'GET',
    path: '/api/channels',
    response: s.object(
      {
        channels: s.array(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  create: defineApiContract({
    method: 'POST',
    path: '/api/channels',
    body: s.object({
      name: s.optional(s.string()),
      topic: s.optional(s.string()),
      kind: s.optional(channelKindSchema),
      accessMode: s.optional(channelAccessModeSchema),
      forumTags: s.optional(s.array(s.string())),
      memberAccountIds: s.optional(s.array(s.string())),
      agentIds: s.optional(s.array(s.string())),
      agentContextMode: s.optional(channelAgentContextModeSchema),
    }),
    response: s.record(s.unknown()),
  }),

  openOrCreateDm: defineApiContract({
    method: 'POST',
    path: '/api/channels/dm',
    body: s.object({
      targetAccountId: s.string(),
    }),
    response: s.record(s.unknown()),
  }),

  detail: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id',
    query: s.object({
      limit: s.optional(s.number({ coerce: true, int: true, min: 1 })),
    }),
    response: s.record(s.unknown()),
  }),

  update: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id',
    body: s.object({
      name: s.optional(s.string()),
      topic: s.optional(s.string()),
      accessMode: s.optional(channelAccessModeSchema),
      kind: s.optional(channelKindSchema),
      forumTags: s.optional(s.array(s.string())),
    }),
    response: s.object({
      channel: s.record(s.unknown()),
    }),
  }),

  autoName: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/auto-name',
    response: s.object(
      {
        channel: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  remove: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id',
    response: s.record(s.unknown()),
  }),

  addMembers: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/members',
    body: s.object({
      memberType: channelMemberTypeSchema,
      memberId: s.optional(s.string()),
      memberIds: s.optional(s.array(s.string())),
      contextMode: s.optional(channelAgentContextModeSchema),
    }),
    response: s.object(
      {
        members: s.optional(s.array(s.record(s.unknown()))),
        addedIds: s.optional(s.array(s.string())),
        skippedExistingIds: s.optional(s.array(s.string())),
        skippedForbiddenIds: s.optional(s.array(s.string())),
      },
      { passthrough: true },
    ),
  }),

  updateAgentContextMode: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/members/agent/:agentId',
    body: s.object({
      contextMode: channelAgentContextModeSchema,
    }),
    response: s.object(
      {
        members: s.optional(s.array(s.record(s.unknown()))),
      },
      { passthrough: true },
    ),
  }),

  removeMember: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id/members/:type/:memberId',
    response: s.object(
      {
        members: s.optional(s.array(s.record(s.unknown()))),
      },
      { passthrough: true },
    ),
  }),

  syncToAgent: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/sync-to-agent',
    body: s.object({
      agentId: s.string(),
      messageId: s.optional(s.string()),
    }),
    response: s.object(
      {
        ok: s.optional(s.boolean()),
        agentId: s.optional(s.string()),
        syncedText: s.optional(s.string()),
      },
      { passthrough: true },
    ),
  }),

  listMessages: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/messages',
    query: s.object({
      limit: s.optional(s.number({ coerce: true, int: true, min: 1 })),
      beforeSeq: s.optional(s.number({ coerce: true, int: true, min: 0 })),
      aroundMsgId: s.optional(s.string()),
    }),
    response: s.object(
      {
        messages: s.array(s.record(s.unknown())),
        hasMore: s.boolean(),
      },
      { passthrough: true },
    ),
  }),

  sendMessage: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages',
    body: s.object({
      text: s.optional(s.string()),
      replyToId: s.optional(s.string()),
      threadRootId: s.optional(s.string()),
      mentions: s.optional(s.array(s.unknown())),
      attachments: s.optional(s.array(s.unknown())),
      postTitle: s.optional(s.string()),
      postTags: s.optional(s.array(s.string())),
      postStatus: s.optional(forumPostStatusSchema),
    }),
    response: s.object(
      {
        message: s.optional(s.record(s.unknown())),
        triggeredRunIds: s.optional(s.array(s.string())),
      },
      { passthrough: true },
    ),
  }),

  updateMessage: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/messages/:msgId',
    body: s.record(s.unknown()),
    response: s.object(
      {
        message: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  deleteMessage: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id/messages/:msgId',
    response: s.object(
      {
        message: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  toggleReaction: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages/:msgId/reactions',
    body: s.object({
      emoji: s.string(),
    }),
    response: s.object(
      {
        reactions: s.optional(s.array(s.record(s.unknown()))),
      },
      { passthrough: true },
    ),
  }),

  togglePin: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages/:msgId/pin',
    response: s.object(
      {
        message: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  listPins: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/pins',
    response: s.object(
      {
        messages: s.optional(s.array(s.record(s.unknown()))),
      },
      { passthrough: true },
    ),
  }),

  toggleSave: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages/:msgId/save',
    response: s.object(
      {
        saved: s.optional(s.boolean()),
        messageId: s.optional(s.string()),
      },
      { passthrough: true },
    ),
  }),

  listSaved: defineApiContract({
    method: 'GET',
    path: '/api/channels/saved',
    response: s.object(
      {
        items: s.optional(s.array(s.record(s.unknown()))),
      },
      { passthrough: true },
    ),
  }),

  getThread: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/threads/:rootMsgId',
    response: s.record(s.unknown()),
  }),

  followThread: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/threads/:rootMsgId/follow',
    body: s.object({
      follow: s.boolean(),
    }),
    response: s.object(
      {
        ok: s.optional(s.boolean()),
        channelId: s.optional(s.string()),
        rootId: s.optional(s.string()),
        following: s.optional(s.boolean()),
        channel: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  summarize: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/summarize',
    body: s.object({
      unreadOnly: s.optional(s.boolean()),
    }),
    response: s.object(
      {
        summary: s.optional(s.string()),
        messageCount: s.optional(s.number()),
        scopeLabel: s.optional(s.string()),
      },
      { passthrough: true },
    ),
  }),

  uploadAttachment: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/uploads',
    query: s.object({
      name: s.string(),
    }),
    body: s.unknown(),
    response: s.object(
      {
        attachment: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  markRead: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/read',
    body: s.object({
      seq: s.optional(s.number({ int: true, min: 0 })),
    }),
    response: s.record(s.unknown()),
  }),

  updatePreferences: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/preferences',
    body: s.object({
      muted: s.optional(s.boolean()),
      pinned: s.optional(s.boolean()),
      hidden: s.optional(s.boolean()),
    }),
    response: s.object(
      {
        channel: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  leave: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/leave',
    response: s.record(s.unknown()),
  }),

  typing: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/typing',
    response: s.record(s.unknown()),
  }),

  getRun: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/runs/:runId',
    response: s.object(
      {
        run: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  cancelRun: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/runs/:runId/cancel',
    response: s.record(s.unknown()),
  }),

  listWebhooks: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/webhooks',
    response: s.object(
      {
        webhooks: s.optional(s.array(s.record(s.unknown()))),
      },
      { passthrough: true },
    ),
  }),

  createWebhook: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/webhooks',
    body: s.object({
      name: s.string(),
      autoTriggerAgentId: s.optional(s.string()),
    }),
    response: s.object(
      {
        webhook: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  updateWebhook: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/webhooks/:webhookId',
    body: s.object({
      name: s.optional(s.string()),
      enabled: s.optional(s.boolean()),
      autoTriggerAgentId: s.optional(s.string()),
    }),
    response: s.object(
      {
        webhook: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  rotateWebhook: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/webhooks/:webhookId/rotate',
    response: s.object(
      {
        webhook: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  testWebhook: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/webhooks/:webhookId/test',
    response: s.object(
      {
        message: s.optional(s.record(s.unknown())),
        triggeredRunIds: s.optional(s.array(s.string())),
      },
      { passthrough: true },
    ),
  }),

  deleteWebhook: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id/webhooks/:webhookId',
    response: s.record(s.unknown()),
  }),

  search: defineApiContract({
    method: 'GET',
    path: '/api/channels/search',
    query: s.object({
      q: s.optional(s.string()),
      channelId: s.optional(s.string()),
      senderId: s.optional(s.string()),
      limit: s.optional(s.number({ coerce: true, int: true, min: 1 })),
    }),
    response: s.object(
      {
        hits: s.array(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),
} as const

// ---------------------------------------------------------------------------
// 4. Sessions / Agents & Approvals Contracts
// ---------------------------------------------------------------------------

const sessionProjectSchema = s.object(
  {
    name: s.string(),
    path: s.optional(s.string()),
    boundAt: s.number(),
  },
  { passthrough: true },
)

export const SESSION_CONTRACTS = {
  list: defineApiContract({
    method: 'GET',
    path: '/api/agents',
    response: s.object(
      {
        sessions: s.optional(s.array(s.record(s.unknown()))),
      },
      { passthrough: true },
    ),
  }),

  create: defineApiContract({
    method: 'POST',
    path: '/api/agents',
    body: s.object({
      projectPath: s.optional(s.string()),
      createProject: s.optional(s.boolean()),
    }),
    response: s.object(
      {
        id: s.string(),
        project: s.optional(sessionProjectSchema),
      },
      { passthrough: true },
    ),
  }),

  bindProject: defineApiContract({
    method: 'PUT',
    path: '/api/agents/:id/project',
    body: s.object({
      path: s.string(),
      create: s.optional(s.boolean()),
    }),
    response: s.object(
      {
        project: s.optional(sessionProjectSchema),
      },
      { passthrough: true },
    ),
  }),

  remove: defineApiContract({
    method: 'DELETE',
    path: '/api/agents/:id',
    response: s.object(
      {
        ok: s.optional(s.boolean()),
      },
      { passthrough: true },
    ),
  }),

  events: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/events',
    query: s.object({
      beforeSeq: s.optional(s.number({ coerce: true, int: true, min: 0 })),
      turns: s.optional(s.number({ coerce: true, int: true, min: 1 })),
    }),
    response: s.record(s.unknown()),
  }),

  trajectory: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/trajectory',
    query: s.object({
      beforeSeq: s.optional(s.number({ coerce: true, int: true, min: 0 })),
      turns: s.optional(s.number({ coerce: true, int: true, min: 1 })),
    }),
    response: s.record(s.unknown()),
  }),

  eventDetail: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/events/:seq',
    response: s.object(
      {
        event: s.optional(s.record(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  eventRequest: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/events/:seq/request',
    response: s.object(
      {
        messages: s.optional(s.array(s.unknown())),
        toolsTokens: s.optional(s.number()),
      },
      { passthrough: true },
    ),
  }),

  usageTrend: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/usage-trend',
    response: s.object(
      {
        points: s.optional(s.array(s.unknown())),
        compactions: s.optional(s.array(s.number())),
      },
      { passthrough: true },
    ),
  }),

  fork: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/fork',
    body: s.object({
      upToSeq: s.optional(s.number({ int: true, min: 0 })),
    }),
    response: s.object(
      {
        id: s.string(),
        title: s.optional(s.string()),
        mascot: s.optional(s.unknown()),
      },
      { passthrough: true },
    ),
  }),

  pin: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/pin',
    body: s.object({
      pinned: s.optional(s.boolean()),
    }),
    response: s.object(
      {
        id: s.optional(s.string()),
        pinned: s.optional(s.boolean()),
        pinnedAgents: s.optional(s.array(s.string())),
      },
      { passthrough: true },
    ),
  }),

  updateConfig: defineApiContract({
    method: 'PATCH',
    path: '/api/agents/:id/config',
    body: s.object({
      title: s.optional(s.nullable(s.string())),
      inspector: s.optional(s.nullable(s.unknown())),
    }),
    response: s.record(s.unknown()),
  }),

  sendMessage: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/messages',
    body: s.record(s.unknown()),
    response: s.object(
      {
        error: s.optional(s.string()),
        sessionId: s.optional(s.string()),
        text: s.optional(s.string()),
        busy: s.optional(s.boolean()),
        queued: s.optional(s.boolean()),
        inbox: s.optional(s.array(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  cancel: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/cancel',
    response: s.record(s.unknown()),
  }),

  getInbox: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/inbox',
    response: s.object(
      {
        inbox: s.optional(s.array(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  dropInboxItem: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/inbox/drop',
    body: s.object({
      id: s.string(),
    }),
    response: s.object(
      {
        error: s.optional(s.string()),
        inbox: s.optional(s.array(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  patchInboxItem: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/inbox/patch',
    body: s.object({
      id: s.string(),
      text: s.string(),
    }),
    response: s.object(
      {
        error: s.optional(s.string()),
        inbox: s.optional(s.array(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  flushInbox: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/inbox/flush',
    response: s.object(
      {
        error: s.optional(s.string()),
        flushed: s.optional(s.boolean()),
        inbox: s.optional(s.array(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  controlGoal: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/goal',
    body: s.object({
      action: goalActionSchema,
    }),
    response: s.object(
      {
        error: s.optional(s.string()),
        goal: s.optional(s.nullable(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  listApprovals: defineApiContract({
    method: 'GET',
    path: '/api/approvals',
    response: s.object(
      {
        mode: s.optional(approvalModeSchema),
        pending: s.optional(s.array(s.unknown())),
      },
      { passthrough: true },
    ),
  }),

  setApprovalMode: defineApiContract({
    method: 'POST',
    path: '/api/approvals/mode',
    body: s.object({
      mode: approvalModeSchema,
    }),
    response: s.object(
      {
        mode: s.optional(approvalModeSchema),
      },
      { passthrough: true },
    ),
  }),

  decideApproval: defineApiContract({
    method: 'POST',
    path: '/api/approvals/:id',
    body: s.object({
      allow: s.boolean(),
    }),
    response: s.record(s.unknown()),
  }),
} as const

export const API_CONTRACTS = {
  account: ACCOUNT_CONTRACTS,
  fsdb: FSDB_CONTRACTS,
  channels: CHANNEL_CONTRACTS,
  sessions: SESSION_CONTRACTS,
} as const
