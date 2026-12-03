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
const channelKindSchema = s.enum(['chat', 'forum'])
const channelAccessModeSchema = s.enum(['workspace', 'private'])
const channelAgentContextModeSchema = s.enum(['channel', 'isolated'])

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
      name: s.string({ nonEmpty: true }),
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

  remove: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id',
    response: s.record(s.unknown()),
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
      postStatus: s.optional(s.string()),
    }),
    response: s.record(s.unknown()),
  }),

  markRead: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/read',
    body: s.object({
      seq: s.optional(s.number({ int: true, min: 0 })),
    }),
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

export const API_CONTRACTS = {
  account: ACCOUNT_CONTRACTS,
  fsdb: FSDB_CONTRACTS,
  channels: CHANNEL_CONTRACTS,
} as const
