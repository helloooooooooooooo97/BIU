/**
 * Shared end-to-end typed API Contract registry (`@biu/types/api-contracts`).
 *
 * Strictly leaf-level: imports only `./http.ts` and `./api-schema.ts`,
 * keeping `@biu/types` zero-cycle across Host and Web.
 */

import type { Method } from './http.ts'
import * as z from 'zod/mini'
import type { Infer, Schema } from './api-schema.ts'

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

const queryInt = (min: number) =>
  z.pipe(
    z.transform((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v)),
    z.int().check(z.minimum(min)),
  )
const queryBool = z.pipe(
  z.transform((v) => (v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : v)),
  z.boolean(),
)

const workspaceLocationSchema = z.enum(['device', 'cloud'])
const sortDirSchema = z.enum(['asc', 'desc'])
const sortItemSchema = z.object({ field: z.string(), dir: sortDirSchema })
const recordScopeSchema = z.enum(['personal', 'workspace', 'shared', 'local'])
const duplicateScopeSchema = z.enum(['personal', 'workspace', 'local'])
const groupChannelKindSchema = z.enum(['channel', 'announcement', 'forum'])
const channelKindSchema = z.enum(['channel', 'dm', 'announcement', 'forum'])
const channelShareScopeSchema = z.enum(['personal', 'shared', 'workspace'])
const channelAccessModeSchema = z.enum(['workspace', 'private'])
const channelAgentContextModeSchema = z.enum(['summary', 'isolated'])
const channelMemberTypeSchema = z.enum(['account', 'agent'])
const channelMemberRoleSchema = z.enum(['owner', 'admin', 'member'])
const channelSenderTypeSchema = z.enum(['account', 'agent', 'system', 'webhook'])
const channelRunStatusSchema = z.enum(['queued', 'running', 'waiting_approval', 'done', 'failed', 'cancelled'])
const channelRunEventKindSchema = z.enum([
  'status',
  'thinking',
  'delta',
  'tool_call',
  'tool_result',
  'approval',
  'done',
  'error',
  'cancelled',
])
const channelViewerRoleSchema = z.enum(['owner', 'invoker', 'member'])
const forumPostStatusSchema = z.enum(['open', 'resolved', 'closed'])
const approvalModeSchema = z.enum(['auto', 'hold'])
const goalActionSchema = z.enum(['pause', 'resume', 'clear'])
const previewStatusSchema = z.enum(['accessible', 'forbidden', 'deleted'])
const diagnosticsWindowSchema = z.enum(['5m', '15m', '60m'])
const accessRequestRoleSchema = z.enum(['viewer', 'commenter', 'editor', 'manager'])
const accessRequestStatusSchema = z.enum(['pending', 'approved', 'rejected', 'cancelled'])
const accessSubjectTypeSchema = z.enum(['account', 'member_view', 'channel'])
const collaboratorKindSchema = z.enum(['internal', 'external'])
const accessModeSchema = z.enum(['private', 'members'])
const memberDefaultRoleSchema = z.enum(['viewer', 'editor'])
const inheritanceModeSchema = z.enum(['inherit', 'custom'])
const memberViewReleaseActionSchema = z.enum(['unlock', 'delete'])
const accessRequestDecisionSchema = z.enum(['approve', 'reject'])

// ---------------------------------------------------------------------------
// 1. Account & Auth Contracts
// ---------------------------------------------------------------------------

const authSessionResponseSchema = z.looseObject({
    id: z.string(),
    name: z.string(),
    avatar: z.string(),
    createdAt: z.number(),
    token: z.string(),
    workspaceId: z.string(),
    mustChangePassword: z.optional(z.boolean()),
  })

const workspacePrefsResponseSchema = z.looseObject({
    workspaceId: z.string(),
    starredViews: z.array(z.string()),
    starredRecords: z.array(z.string()),
    pinnedAgents: z.array(z.string()),
    viewOrder: z.optional(z.record(z.string(), z.array(z.string()))),
  })

export const ACCOUNT_CONTRACTS = {
  login: defineApiContract({
    method: 'POST',
    path: '/api/account/login',
    body: z.object({
      email: z.optional(z.string()),
      password: z.optional(z.string()),
    }),
    response: authSessionResponseSchema,
  }),

  register: defineApiContract({
    method: 'POST',
    path: '/api/account/register',
    body: z.object({
      email: z.optional(z.string()),
      password: z.optional(z.string()),
      name: z.optional(z.string()),
    }),
    response: authSessionResponseSchema,
  }),

  logout: defineApiContract({
    method: 'POST',
    path: '/api/account/logout',
    response: z.object({ ok: z.boolean() }),
  }),

  me: defineApiContract({
    method: 'GET',
    path: '/api/account/me',
    response: z.looseObject({
        id: z.string(),
        name: z.string(),
        avatar: z.string(),
        online: z.boolean(),
        isSuperAdmin: z.boolean(),
        email: z.optional(z.string()),
        mustChangePassword: z.optional(z.boolean()),
      }),
  }),

  getActiveWorkspace: defineApiContract({
    method: 'GET',
    path: '/api/account/active',
    response: z.looseObject({
        workspaceId: z.string(),
        location: z.optional(workspaceLocationSchema),
      }),
  }),

  setActiveWorkspace: defineApiContract({
    method: 'POST',
    path: '/api/account/active',
    body: z.object({
      workspaceId: z.optional(z.string()),
    }),
    response: z.looseObject({
        workspaceId: z.string(),
        location: workspaceLocationSchema,
      }),
  }),

  listWorkspaces: defineApiContract({
    method: 'GET',
    path: '/api/account/workspaces',
    response: z.looseObject({
        workspaces: z.array(
          z.looseObject({
              id: z.string(),
              name: z.string(),
              location: workspaceLocationSchema,
            }),
        ),
        cloudConnected: z.boolean(),
        cloudUnavailable: z.boolean(),
      }),
  }),

  createWorkspace: defineApiContract({
    method: 'POST',
    path: '/api/account/workspaces',
    body: z.object({
      name: z.optional(z.string()),
      location: z.optional(workspaceLocationSchema),
    }),
    response: z.looseObject({
        id: z.string(),
        name: z.string(),
        location: workspaceLocationSchema,
      }),
  }),

  changePassword: defineApiContract({
    method: 'POST',
    path: '/api/account/password',
    body: z.object({
      currentPassword: z.optional(z.string()),
      nextPassword: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  updateProfile: defineApiContract({
    method: 'POST',
    path: '/api/account/profile',
    body: z.object({
      name: z.optional(z.string()),
      avatar: z.optional(z.string()),
    }),
    response: z.looseObject({
        id: z.string(),
        name: z.string(),
        online: z.boolean(),
        isSuperAdmin: z.boolean(),
      }),
  }),

  getWorkspaceProfile: defineApiContract({
    method: 'GET',
    path: '/api/account/workspace-profile',
    response: z.looseObject({
        workspaceId: z.optional(z.string()),
        accountId: z.optional(z.string()),
        name: z.optional(z.string()),
        fallbackName: z.optional(z.string()),
        avatar: z.optional(z.string()),
        email: z.optional(z.string()),
      }),
  }),

  updateWorkspaceProfile: defineApiContract({
    method: 'POST',
    path: '/api/account/workspace-profile',
    body: z.object({
      name: z.optional(z.string()),
      avatar: z.optional(z.string()),
    }),
    response: z.looseObject({
        workspaceId: z.string(),
        name: z.string(),
        avatar: z.string(),
      }),
  }),

  getStarred: defineApiContract({
    method: 'GET',
    path: '/api/account/starred',
    response: workspacePrefsResponseSchema,
  }),

  saveStarred: defineApiContract({
    method: 'POST',
    path: '/api/account/starred',
    body: z.object({
      starredViews: z.optional(z.array(z.string())),
      starredRecords: z.optional(z.array(z.string())),
      pinnedAgents: z.optional(z.array(z.string())),
      viewOrder: z.optional(z.unknown()),
    }),
    response: workspacePrefsResponseSchema,
  }),

  pinAgent: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/pin',
    body: z.object({
      pinned: z.optional(z.boolean()),
    }),
    response: z.object({
      id: z.string(),
      pinned: z.boolean(),
      pinnedAgents: z.array(z.string()),
    }),
  }),

  updateWorkspace: defineApiContract({
    method: 'PATCH',
    path: '/api/account/workspaces/:id',
    body: z.object({
      name: z.optional(z.string()),
      avatar: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  deleteWorkspace: defineApiContract({
    method: 'DELETE',
    path: '/api/account/workspaces/:id',
    response: z.record(z.string(), z.unknown()),
  }),

  listWorkspaceMembers: defineApiContract({
    method: 'GET',
    path: '/api/account/workspaces/:id/members',
    response: z.looseObject({
        members: z.array(z.record(z.string(), z.unknown())),
      }),
  }),

  addWorkspaceMember: defineApiContract({
    method: 'POST',
    path: '/api/account/workspaces/:id/members',
    body: z.object({
      email: z.optional(z.string()),
      accountId: z.optional(z.string()),
      role: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  updateWorkspaceMember: defineApiContract({
    method: 'PATCH',
    path: '/api/account/workspaces/:id/members/:accountId',
    body: z.object({
      role: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  removeWorkspaceMember: defineApiContract({
    method: 'DELETE',
    path: '/api/account/workspaces/:id/members/:accountId',
    response: z.record(z.string(), z.unknown()),
  }),

  createWorkspaceInvite: defineApiContract({
    method: 'POST',
    path: '/api/account/workspaces/:id/invites',
    body: z.object({
      role: z.optional(z.string()),
      expiresInHours: z.optional(z.number()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  acceptInvite: defineApiContract({
    method: 'POST',
    path: '/api/account/invites/:token/accept',
    response: z.record(z.string(), z.unknown()),
  }),

  acceptGuestInvite: defineApiContract({
    method: 'POST',
    path: '/api/account/guest-invites/:token/accept',
    body: z.object({
      name: z.optional(z.string()),
      email: z.optional(z.string()),
      password: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  getWorkspacePermissions: defineApiContract({
    method: 'GET',
    path: '/api/account/workspaces/:id/permissions',
    response: z.record(z.string(), z.unknown()),
  }),

  updateWorkspacePermissions: defineApiContract({
    method: 'PATCH',
    path: '/api/account/workspaces/:id/permissions',
    body: z.record(z.string(), z.unknown()),
    response: z.record(z.string(), z.unknown()),
  }),

  getCloudStatus: defineApiContract({
    method: 'GET',
    path: '/api/account/cloud',
    response: z.record(z.string(), z.unknown()),
  }),

  disconnectCloud: defineApiContract({
    method: 'DELETE',
    path: '/api/account/cloud',
    query: z.object({
      origin: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  updateCloudConfig: defineApiContract({
    method: 'POST',
    path: '/api/account/cloud/config',
    body: z.record(z.string(), z.unknown()),
    response: z.record(z.string(), z.unknown()),
  }),

  setActiveCloud: defineApiContract({
    method: 'POST',
    path: '/api/account/cloud/active',
    body: z.object({
      origin: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  cloudLogin: defineApiContract({
    method: 'POST',
    path: '/api/account/cloud/login',
    body: z.object({
      origin: z.optional(z.string()),
      email: z.optional(z.string()),
      password: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  cloudRegister: defineApiContract({
    method: 'POST',
    path: '/api/account/cloud/register',
    body: z.object({
      origin: z.optional(z.string()),
      email: z.optional(z.string()),
      password: z.optional(z.string()),
      name: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  cloudSyncCreate: defineApiContract({
    method: 'POST',
    path: '/api/account/cloud/sync-create',
    body: z.record(z.string(), z.unknown()),
    response: z.record(z.string(), z.unknown()),
  }),

  presence: defineApiContract({
    method: 'POST',
    path: '/api/account/presence',
    body: z.object({
      collection: z.optional(z.string()),
      recordId: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  listAccountAgents: defineApiContract({
    method: 'GET',
    path: '/api/account/agents',
    response: z.record(z.string(), z.unknown()),
  }),

  deleteAccountAgent: defineApiContract({
    method: 'DELETE',
    path: '/api/account/agents/:id',
    response: z.record(z.string(), z.unknown()),
  }),
} as const

// ---------------------------------------------------------------------------
// 2. FSDB Records Contracts
// ---------------------------------------------------------------------------

const groupedBucketQuerySchema = z.object({
  key: z.string(),
  filter: z.optional(z.record(z.string(), z.unknown())),
  limit: z.optional(z.number()),
  offset: z.optional(z.number()),
})

export const FSDB_CONTRACTS = {
  list: defineApiContract({
    method: 'GET',
    path: '/api/db/list',
    query: z.object({
      path: z.optional(z.string()),
      view_id: z.optional(z.string()),
      viewId: z.optional(z.string()),
      filter: z.optional(z.string()),
      treeRoot: z.optional(z.string()),
      q: z.optional(z.string()),
      sort: z.optional(z.string()),
      dir: z.optional(sortDirSchema),
      sorts: z.optional(z.string()),
      limit: z.optional(queryInt(0)),
      offset: z.optional(queryInt(0)),
      columns: z.optional(z.string()),
      includeSchema: z.optional(z.union([queryBool, z.enum(['0', '1'])])),
    }),
    response: z.looseObject({
        items: z.array(z.unknown()),
        total: z.optional(z.number()),
        schema: z.optional(z.unknown()),
      }),
  }),

  groupedList: defineApiContract({
    method: 'POST',
    path: '/api/db/grouped-list',
    body: z.object({
      path: z.optional(z.string()),
      q: z.optional(z.string()),
      sort: z.optional(z.string()),
      dir: z.optional(z.string()),
      sorts: z.optional(z.array(sortItemSchema)),
      columns: z.optional(z.array(z.string())),
      includeSchema: z.optional(z.boolean()),
      groups: z.optional(z.array(groupedBucketQuerySchema)),
    }),
    response: z.looseObject({
        kind: z.literal('grouped'),
        path: z.string(),
        schema: z.optional(z.unknown()),
        buckets: z.array(
          z.object({
            key: z.string(),
            items: z.array(z.unknown()),
            total: z.number(),
          }),
        ),
      }),
  }),

  read: defineApiContract({
    method: 'GET',
    path: '/api/db/read',
    query: z.object({
      path: z.string(),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  stat: defineApiContract({
    method: 'GET',
    path: '/api/db/stat',
    query: z.object({
      path: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  create: defineApiContract({
    method: 'POST',
    path: '/api/db/create',
    body: z.object({
      path: z.optional(z.string()),
      records: z.optional(z.unknown()),
      content: z.optional(z.unknown()),
      scope: z.optional(recordScopeSchema),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  update: defineApiContract({
    method: 'POST',
    path: '/api/db/update',
    body: z.object({
      path: z.optional(z.string()),
      content: z.optional(z.unknown()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  delete: defineApiContract({
    method: 'POST',
    path: '/api/db/delete',
    body: z.object({
      path: z.optional(z.string()),
      ids: z.optional(z.unknown()),
      q: z.optional(z.unknown()),
      filter: z.optional(z.unknown()),
      purge: z.optional(z.unknown()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  restore: defineApiContract({
    method: 'POST',
    path: '/api/db/restore',
    body: z.object({
      path: z.optional(z.string()),
      ids: z.optional(z.unknown()),
      q: z.optional(z.unknown()),
      filter: z.optional(z.unknown()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  duplicate: defineApiContract({
    method: 'POST',
    path: '/api/db/duplicate',
    body: z.object({
      path: z.optional(z.string()),
      scope: z.optional(duplicateScopeSchema),
      title: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  batchUpdate: defineApiContract({
    method: 'POST',
    path: '/api/db/batch-update',
    body: z.object({
      path: z.optional(z.string()),
      ids: z.optional(z.array(z.string())),
      viewId: z.optional(z.string()),
      view_id: z.optional(z.string()),
      filter: z.optional(z.record(z.string(), z.unknown())),
      q: z.optional(z.string()),
      fields: z.optional(z.record(z.string(), z.unknown())),
      updates: z.optional(
        z.array(
          z.object({
            id: z.string(),
            fields: z.record(z.string(), z.unknown()),
          }),
        ),
      ),
      dryRun: z.optional(z.boolean()),
      dry_run: z.optional(z.boolean()),
      maxRecords: z.optional(z.int().check(z.minimum(1))),
      max_records: z.optional(z.int().check(z.minimum(1))),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  readContent: defineApiContract({
    method: 'GET',
    path: '/api/db/content',
    query: z.object({
      path: z.string(),
      includeBody: z.optional(queryBool),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  writeContent: defineApiContract({
    method: 'POST',
    path: '/api/db/content',
    body: z.object({
      path: z.optional(z.string()),
      value: z.optional(z.unknown()),
      doc: z.optional(z.unknown()),
      baseDoc: z.optional(z.unknown()),
      patch: z.optional(z.unknown()),
      version: z.optional(z.nullable(z.number())),
      force: z.optional(z.boolean()),
      compact: z.optional(z.boolean()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  action: defineApiContract({
    method: 'POST',
    path: '/api/db/action',
    body: z.object({
      path: z.optional(z.string()),
      action: z.optional(z.string()),
      args: z.optional(z.unknown()),
    }),
    response: z.unknown(),
  }),

  viewBootstrap: defineApiContract({
    method: 'POST',
    path: '/api/db/view-bootstrap',
    body: z.object({
      path: z.string(),
      includeSavedViews: z.optional(z.boolean()),
      includeTags: z.optional(z.boolean()),
      list: z.optional(z.record(z.string(), z.unknown())),
      grouped: z.optional(z.record(z.string(), z.unknown())),
    }),
    response: z.looseObject({
        path: z.optional(z.string()),
        stat: z.optional(z.unknown()),
        savedViews: z.optional(z.array(z.unknown())),
        tags: z.optional(z.array(z.unknown())),
        list: z.optional(
          z.looseObject({
              items: z.optional(z.array(z.unknown())),
              total: z.optional(z.number()),
              schema: z.optional(z.unknown()),
            }),
        ),
        grouped: z.optional(
          z.looseObject({
              schema: z.optional(z.unknown()),
              buckets: z.optional(
                z.array(
                  z.looseObject({
                      key: z.string(),
                      items: z.optional(z.array(z.unknown())),
                      total: z.optional(z.number()),
                    }),
                ),
              ),
            }),
        ),
      }),
  }),

  previewStatus: defineApiContract({
    method: 'GET',
    path: '/api/db/preview-status',
    query: z.object({
      path: z.string(),
    }),
    response: z.looseObject({
        status: z.optional(previewStatusSchema),
        canRequest: z.optional(z.boolean()),
        sourcePageStatus: z.optional(previewStatusSchema),
      }),
  }),

  getTags: defineApiContract({
    method: 'GET',
    path: '/api/db/tags',
    response: z.looseObject({
        tags: z.optional(z.array(z.unknown())),
      }),
  }),

  saveTags: defineApiContract({
    method: 'POST',
    path: '/api/db/tags',
    body: z.object({
      tags: z.array(z.unknown()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),
} as const

// ---------------------------------------------------------------------------
// 3. Channels Contracts
// ---------------------------------------------------------------------------

const sessionMascotSchema = z.looseObject({
  shape: z.string(),
  color: z.string(),
  eye: z.optional(z.number()),
})

const channelMentionInputSchema = z.object({
  kind: z.enum(['account', 'agent', 'everyone']),
  id: z.string(),
  label: z.string(),
})

const channelAttachmentInputSchema = z.object({
  id: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
  url: z.string(),
  kind: z.enum(['image', 'file']),
})

const channelMentionSchema = z.looseObject({
  kind: z.enum(['account', 'agent', 'everyone']),
  id: z.string(),
  label: z.string(),
})

const channelAttachmentSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
  url: z.string(),
  kind: z.enum(['image', 'file']),
})

const channelSidebarThreadItemSchema = z.looseObject({
  rootId: z.string(),
  title: z.string(),
  replyCount: z.number(),
  lastReplyAt: z.number(),
})

const channelParticipantPreviewSchema = z.looseObject({
  memberType: channelMemberTypeSchema,
  memberId: z.string(),
  name: z.string(),
  avatar: z.optional(z.string()),
  mascot: z.optional(sessionMascotSchema),
})

const channelSummarySchema = z.looseObject({
  id: z.string(),
  workspaceId: z.string(),
  kind: channelKindSchema,
  dmKey: z.string(),
  peerAccountId: z.optional(z.string()),
  peerName: z.optional(z.string()),
  peerAvatar: z.optional(z.string()),
  name: z.string(),
  topic: z.string(),
  accessMode: channelAccessModeSchema,
  shareScope: z.optional(channelShareScopeSchema),
  createdBy: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  memberCount: z.number(),
  agentCount: z.number(),
  participants: z.optional(z.array(channelParticipantPreviewSchema)),
  lastMessageAt: z.number(),
  lastMessageText: z.string(),
  unreadCount: z.optional(z.number()),
  mentionCount: z.optional(z.number()),
  lastReadSeq: z.optional(z.number()),
  muted: z.optional(z.boolean()),
  pinned: z.optional(z.boolean()),
  hidden: z.optional(z.boolean()),
  canManage: z.optional(z.boolean()),
  isWorkspaceDefault: z.optional(z.boolean()),
  canChangeAccessMode: z.optional(z.boolean()),
  canPost: z.optional(z.boolean()),
  forumTags: z.optional(z.array(z.string())),
  threads: z.optional(z.array(channelSidebarThreadItemSchema)),
})

const channelMemberViewSchema = z.looseObject({
  channelId: z.string(),
  memberType: channelMemberTypeSchema,
  memberId: z.string(),
  role: channelMemberRoleSchema,
  addedBy: z.string(),
  addedAt: z.number(),
  name: z.string(),
  avatar: z.optional(z.string()),
  mascot: z.optional(sessionMascotSchema),
  ownerAccountId: z.optional(z.string()),
  ownerName: z.optional(z.string()),
  systemPrompt: z.optional(z.string()),
  model: z.optional(z.string()),
  contextMode: z.optional(channelAgentContextModeSchema),
  projectName: z.optional(z.string()),
  isOwn: z.optional(z.boolean()),
  lastReadSeq: z.optional(z.number()),
})

const channelWebhookViewSchema = z.looseObject({
  id: z.string(),
  channelId: z.string(),
  name: z.string(),
  token: z.string(),
  url: z.string(),
  enabled: z.boolean(),
  autoTriggerAgentId: z.optional(z.string()),
  autoTriggerAgentName: z.optional(z.string()),
  createdBy: z.string(),
  createdByName: z.optional(z.string()),
  canManage: z.boolean(),
  lastUsedAt: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

const channelMessageMetaSchema = z.looseObject({
  kind: z.optional(z.enum(['approval', 'denied', 'info'])),
  approvalId: z.optional(z.string()),
  toolName: z.optional(z.string()),
  args: z.optional(z.record(z.string(), z.unknown())),
  status: z.optional(z.enum(['pending', 'allowed', 'denied'])),
  runId: z.optional(z.string()),
  agentId: z.optional(z.string()),
  invokerId: z.optional(z.string()),
  invokerName: z.optional(z.string()),
  viaAgentId: z.optional(z.string()),
  viaAgentName: z.optional(z.string()),
  webhookId: z.optional(z.string()),
  webhookName: z.optional(z.string()),
  postTitle: z.optional(z.string()),
  postTags: z.optional(z.array(z.string())),
  postStatus: z.optional(forumPostStatusSchema),
})

const channelMessageReplyPreviewSchema = z.looseObject({
  id: z.string(),
  senderType: channelSenderTypeSchema,
  senderId: z.string(),
  senderName: z.string(),
  text: z.string(),
})

const channelReactionSummarySchema = z.looseObject({
  emoji: z.string(),
  count: z.number(),
  reactedByMe: z.boolean(),
  accountIds: z.array(z.string()),
  accountNames: z.array(z.string()),
})

const channelThreadSummarySchema = z.looseObject({
  replyCount: z.number(),
  lastReplyAt: z.number(),
  participantNames: z.array(z.string()),
  following: z.optional(z.boolean()),
})

const channelMessageViewSchema = z.looseObject({
  id: z.string(),
  channelId: z.string(),
  seq: z.number(),
  senderType: channelSenderTypeSchema,
  senderId: z.string(),
  senderName: z.string(),
  senderAvatar: z.optional(z.string()),
  senderMascot: z.optional(sessionMascotSchema),
  viaAgentId: z.optional(z.string()),
  viaAgentName: z.optional(z.string()),
  viaAgentMascot: z.optional(sessionMascotSchema),
  replyToId: z.string(),
  replyPreview: z.optional(z.nullable(channelMessageReplyPreviewSchema)),
  threadRootId: z.optional(z.string()),
  threadSummary: z.optional(channelThreadSummarySchema),
  text: z.string(),
  mentions: z.array(channelMentionSchema),
  attachments: z.optional(z.array(channelAttachmentSchema)),
  reactions: z.optional(z.array(channelReactionSummarySchema)),
  pinnedAt: z.optional(z.number()),
  pinnedBy: z.optional(z.string()),
  pinnedByName: z.optional(z.string()),
  savedByMe: z.optional(z.boolean()),
  traceId: z.string(),
  ephemeralTo: z.string(),
  meta: z.optional(channelMessageMetaSchema),
  editedAt: z.optional(z.number()),
  deletedAt: z.optional(z.number()),
  createdAt: z.number(),
})

const channelAgentActivitySchema = z.looseObject({
  runId: z.string(),
  channelId: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  agentMascot: z.optional(sessionMascotSchema),
  agentOwnerId: z.string(),
  agentOwnerName: z.string(),
  invokerId: z.string(),
  invokerName: z.string(),
  originMessageId: z.string(),
  status: channelRunStatusSchema,
  queueCount: z.number(),
  stepLabel: z.string(),
  canCancel: z.boolean(),
})

const channelRunEventSchema = z.looseObject({
  ts: z.number(),
  kind: channelRunEventKindSchema,
  text: z.optional(z.string()),
  step: z.optional(z.number()),
  callId: z.optional(z.string()),
  toolName: z.optional(z.string()),
  args: z.optional(z.record(z.string(), z.unknown())),
  ok: z.optional(z.boolean()),
  detail: z.optional(z.string()),
  approvalId: z.optional(z.string()),
})

const channelRunDetailSchema = z.looseObject({
  id: z.string(),
  channelId: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  agentMascot: z.optional(sessionMascotSchema),
  agentOwnerId: z.string(),
  agentOwnerName: z.string(),
  invokerId: z.string(),
  invokerName: z.string(),
  originMessageId: z.string(),
  replyMessageId: z.string(),
  status: channelRunStatusSchema,
  viewerRole: channelViewerRoleSchema,
  canCancel: z.boolean(),
  events: z.array(channelRunEventSchema),
  error: z.string(),
  createdAt: z.number(),
  finishedAt: z.number(),
})

const channelDetailPayloadSchema = z.looseObject({
  channel: channelSummarySchema,
  members: z.array(channelMemberViewSchema),
  messages: z.array(channelMessageViewSchema),
  hasMoreMessages: z.optional(z.boolean()),
  activities: z.array(channelAgentActivitySchema),
  myAccountId: z.string(),
  canManageMembers: z.boolean(),
})

const channelThreadPayloadSchema = z.looseObject({
  channelId: z.string(),
  root: channelMessageViewSchema,
  replies: z.array(channelMessageViewSchema),
  following: z.optional(z.boolean()),
})

const channelSavedMessageViewSchema = z.looseObject({
  channelId: z.string(),
  channelName: z.string(),
  savedAt: z.number(),
  message: channelMessageViewSchema,
})

const channelSearchHitSchema = z.looseObject({
  id: z.string(),
  channelId: z.string(),
  channelName: z.string(),
  channelKind: channelKindSchema,
  seq: z.number(),
  senderType: channelSenderTypeSchema,
  senderId: z.string(),
  senderName: z.string(),
  senderAvatar: z.optional(z.string()),
  senderMascot: z.optional(sessionMascotSchema),
  text: z.string(),
  createdAt: z.number(),
})

const channelAckResponseSchema = z.looseObject({
  ok: z.optional(z.boolean()),
  id: z.optional(z.string()),
})

export const CHANNEL_CONTRACTS = {
  list: defineApiContract({
    method: 'GET',
    path: '/api/channels',
    response: z.looseObject({
      channels: z.array(channelSummarySchema),
    }),
  }),

  create: defineApiContract({
    method: 'POST',
    path: '/api/channels',
    body: z.object({
      name: z.optional(z.string()),
      topic: z.optional(z.string()),
      kind: z.optional(groupChannelKindSchema),
      accessMode: z.optional(channelAccessModeSchema),
      forumTags: z.optional(z.array(z.string())),
      memberAccountIds: z.optional(z.array(z.string())),
      agentIds: z.optional(z.array(z.string())),
      agentContextMode: z.optional(channelAgentContextModeSchema),
    }),
    response: channelDetailPayloadSchema,
  }),

  openOrCreateDm: defineApiContract({
    method: 'POST',
    path: '/api/channels/dm',
    body: z.object({
      targetAccountId: z.string(),
    }),
    response: channelDetailPayloadSchema,
  }),

  detail: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id',
    query: z.object({
      limit: z.optional(queryInt(1)),
    }),
    response: channelDetailPayloadSchema,
  }),

  update: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id',
    body: z.object({
      name: z.optional(z.string()),
      topic: z.optional(z.string()),
      accessMode: z.optional(channelAccessModeSchema),
      kind: z.optional(groupChannelKindSchema),
      forumTags: z.optional(z.array(z.string())),
    }),
    response: z.looseObject({
      channel: z.optional(channelSummarySchema),
    }),
  }),

  autoName: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/auto-name',
    response: z.looseObject({
      channel: z.optional(channelSummarySchema),
    }),
  }),

  remove: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id',
    response: channelAckResponseSchema,
  }),

  addMembers: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/members',
    body: z.object({
      memberType: channelMemberTypeSchema,
      memberId: z.optional(z.string()),
      memberIds: z.optional(z.array(z.string())),
      contextMode: z.optional(channelAgentContextModeSchema),
    }),
    response: z.looseObject({
      members: z.optional(z.array(channelMemberViewSchema)),
      addedIds: z.optional(z.array(z.string())),
      skippedExistingIds: z.optional(z.array(z.string())),
      skippedForbiddenIds: z.optional(z.array(z.string())),
    }),
  }),

  updateAgentContextMode: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/members/agent/:agentId',
    body: z.object({
      contextMode: channelAgentContextModeSchema,
    }),
    response: z.looseObject({
      members: z.optional(z.array(channelMemberViewSchema)),
    }),
  }),

  removeMember: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id/members/:type/:memberId',
    response: z.looseObject({
      members: z.optional(z.array(channelMemberViewSchema)),
    }),
  }),

  syncToAgent: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/sync-to-agent',
    body: z.object({
      agentId: z.string(),
      messageId: z.optional(z.string()),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      agentId: z.optional(z.string()),
      syncedText: z.optional(z.string()),
    }),
  }),

  listMessages: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/messages',
    query: z.object({
      limit: z.optional(queryInt(1)),
      beforeSeq: z.optional(queryInt(0)),
      aroundMsgId: z.optional(z.string()),
    }),
    response: z.looseObject({
      messages: z.array(channelMessageViewSchema),
      hasMore: z.boolean(),
    }),
  }),

  sendMessage: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages',
    body: z.object({
      text: z.optional(z.string()),
      replyToId: z.optional(z.string()),
      threadRootId: z.optional(z.string()),
      mentions: z.optional(z.array(channelMentionInputSchema)),
      attachments: z.optional(z.array(channelAttachmentInputSchema)),
      postTitle: z.optional(z.string()),
      postTags: z.optional(z.array(z.string())),
      postStatus: z.optional(forumPostStatusSchema),
    }),
    response: z.looseObject({
      message: z.optional(channelMessageViewSchema),
      triggeredRunIds: z.optional(z.array(z.string())),
    }),
  }),

  updateMessage: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/messages/:msgId',
    body: z.record(z.string(), z.unknown()),
    response: z.looseObject({
      message: z.optional(channelMessageViewSchema),
    }),
  }),

  deleteMessage: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id/messages/:msgId',
    response: z.looseObject({
      message: z.optional(channelMessageViewSchema),
    }),
  }),

  toggleReaction: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages/:msgId/reactions',
    body: z.object({
      emoji: z.string(),
    }),
    response: z.looseObject({
      channelId: z.optional(z.string()),
      messageId: z.optional(z.string()),
      reactions: z.optional(z.array(channelReactionSummarySchema)),
    }),
  }),

  togglePin: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages/:msgId/pin',
    response: z.looseObject({
      message: z.optional(channelMessageViewSchema),
    }),
  }),

  listPins: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/pins',
    response: z.looseObject({
      messages: z.optional(z.array(channelMessageViewSchema)),
    }),
  }),

  toggleSave: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/messages/:msgId/save',
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      saved: z.optional(z.boolean()),
      messageId: z.optional(z.string()),
    }),
  }),

  listSaved: defineApiContract({
    method: 'GET',
    path: '/api/channels/saved',
    response: z.looseObject({
      items: z.optional(z.array(channelSavedMessageViewSchema)),
    }),
  }),

  getThread: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/threads/:rootMsgId',
    response: channelThreadPayloadSchema,
  }),

  followThread: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/threads/:rootMsgId/follow',
    body: z.object({
      follow: z.boolean(),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      channelId: z.optional(z.string()),
      rootId: z.optional(z.string()),
      following: z.optional(z.boolean()),
      channel: z.optional(channelSummarySchema),
    }),
  }),

  summarize: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/summarize',
    body: z.object({
      unreadOnly: z.optional(z.boolean()),
    }),
    response: z.looseObject({
      summary: z.optional(z.string()),
      messageCount: z.optional(z.number()),
      scopeLabel: z.optional(z.string()),
    }),
  }),

  uploadAttachment: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/uploads',
    query: z.object({
      name: z.string(),
    }),
    body: z.unknown(),
    response: z.looseObject({
      attachment: z.optional(channelAttachmentSchema),
    }),
  }),

  markRead: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/read',
    body: z.object({
      seq: z.optional(z.int().check(z.minimum(0))),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      lastReadSeq: z.optional(z.number()),
      channel: z.optional(channelSummarySchema),
    }),
  }),

  updatePreferences: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/preferences',
    body: z.object({
      muted: z.optional(z.boolean()),
      pinned: z.optional(z.boolean()),
      hidden: z.optional(z.boolean()),
    }),
    response: z.looseObject({
      channel: z.optional(channelSummarySchema),
    }),
  }),

  leave: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/leave',
    response: channelAckResponseSchema,
  }),

  typing: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/typing',
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      throttled: z.optional(z.boolean()),
    }),
  }),

  getRun: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/runs/:runId',
    response: z.looseObject({
      run: z.optional(channelRunDetailSchema),
    }),
  }),

  cancelRun: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/runs/:runId/cancel',
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      runId: z.optional(z.string()),
    }),
  }),

  listWebhooks: defineApiContract({
    method: 'GET',
    path: '/api/channels/:id/webhooks',
    response: z.looseObject({
      webhooks: z.optional(z.array(channelWebhookViewSchema)),
    }),
  }),

  createWebhook: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/webhooks',
    body: z.object({
      name: z.string(),
      autoTriggerAgentId: z.optional(z.string()),
    }),
    response: z.looseObject({
      webhook: z.optional(channelWebhookViewSchema),
    }),
  }),

  updateWebhook: defineApiContract({
    method: 'PATCH',
    path: '/api/channels/:id/webhooks/:webhookId',
    body: z.object({
      name: z.optional(z.string()),
      enabled: z.optional(z.boolean()),
      autoTriggerAgentId: z.optional(z.string()),
    }),
    response: z.looseObject({
      webhook: z.optional(channelWebhookViewSchema),
    }),
  }),

  rotateWebhook: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/webhooks/:webhookId/rotate',
    response: z.looseObject({
      webhook: z.optional(channelWebhookViewSchema),
    }),
  }),

  testWebhook: defineApiContract({
    method: 'POST',
    path: '/api/channels/:id/webhooks/:webhookId/test',
    response: z.looseObject({
      message: z.optional(channelMessageViewSchema),
      triggeredRunIds: z.optional(z.array(z.string())),
    }),
  }),

  deleteWebhook: defineApiContract({
    method: 'DELETE',
    path: '/api/channels/:id/webhooks/:webhookId',
    response: channelAckResponseSchema,
  }),

  search: defineApiContract({
    method: 'GET',
    path: '/api/channels/search',
    query: z.object({
      q: z.optional(z.string()),
      channelId: z.optional(z.string()),
      senderId: z.optional(z.string()),
      limit: z.optional(queryInt(1)),
    }),
    response: z.looseObject({
      hits: z.array(channelSearchHitSchema),
    }),
  }),
} as const

// ---------------------------------------------------------------------------
// 4. Sessions / Agents & Approvals Contracts
// ---------------------------------------------------------------------------

const sessionProjectSchema = z.looseObject({
    name: z.string(),
    path: z.optional(z.string()),
    boundAt: z.number(),
  })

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
      projectPath: z.optional(z.string()),
      createProject: z.optional(z.boolean()),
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
        busy: z.optional(z.boolean()),
        hasMore: z.optional(z.boolean()),
      }),
  }),

  inspector: defineApiContract({
    method: 'GET',
    path: '/api/agents/:id/inspector',
    response: z.looseObject({
        sessionId: z.string(),
        title: z.optional(z.nullable(z.string())),
        agentMode: z.string(),
        extraTools: z.array(z.string()),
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

  updateConfig: defineApiContract({
    method: 'PATCH',
    path: '/api/agents/:id/config',
    body: z.looseObject({
        title: z.optional(z.nullable(z.string())),
        inspector: z.optional(z.nullable(z.unknown())),
        provider: z.optional(z.string()),
        model: z.optional(z.string()),
        systemPrompt: z.optional(z.string()),
        agentMode: z.optional(z.string()),
        extraTools: z.optional(z.array(z.string())),
        tag: z.optional(z.unknown()),
        pinned: z.optional(z.boolean()),
        autoCompactInputTokens: z.optional(z.number()),
        maxSteps: z.optional(z.nullable(z.number())),
      }),
    response: z.record(z.string(), z.unknown()),
  }),

  sendMessage: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/messages',
    body: z.record(z.string(), z.unknown()),
    response: z.looseObject({
        error: z.optional(z.string()),
        sessionId: z.optional(z.string()),
        text: z.optional(z.string()),
        busy: z.optional(z.boolean()),
        queued: z.optional(z.boolean()),
        inbox: z.optional(z.array(z.unknown())),
      }),
  }),

  cancel: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/cancel',
    response: z.record(z.string(), z.unknown()),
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

  controlGoal: defineApiContract({
    method: 'POST',
    path: '/api/agents/:id/goal',
    body: z.object({
      action: goalActionSchema,
    }),
    response: z.looseObject({
        error: z.optional(z.string()),
        goal: z.optional(z.nullable(z.unknown())),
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
    }),
    response: z.record(z.string(), z.unknown()),
  }),
} as const

// ---------------------------------------------------------------------------
// 5. Chat / Model Config Contracts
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
} as const

// ---------------------------------------------------------------------------
// 6. Plugin Store & Public Plugin Admin Contracts
// ---------------------------------------------------------------------------

export const PLUGIN_CONTRACTS = {
  listMarketplace: defineApiContract({
    method: 'GET',
    path: '/api/plugin-store/marketplace',
    response: z.looseObject({
        items: z.optional(z.array(z.record(z.string(), z.unknown()))),
      }),
  }),

  installRegistry: defineApiContract({
    method: 'POST',
    path: '/api/plugin-store/install-registry',
    body: z.record(z.string(), z.unknown()),
    response: z.record(z.string(), z.unknown()),
  }),

  listVersions: defineApiContract({
    method: 'GET',
    path: '/api/plugin-store/:id/versions',
    response: z.looseObject({
        versions: z.optional(z.array(z.record(z.string(), z.unknown()))),
      }),
  }),

  installVersion: defineApiContract({
    method: 'POST',
    path: '/api/plugin-store/:id/install-version',
    body: z.looseObject({
        version: z.optional(z.string()),
        codeHash: z.optional(z.string()),
      }),
    response: z.record(z.string(), z.unknown()),
  }),

  uninstallMine: defineApiContract({
    method: 'POST',
    path: '/api/plugin-store/:id/uninstall-mine',
    response: z.record(z.string(), z.unknown()),
  }),

  rollbackSource: defineApiContract({
    method: 'POST',
    path: '/api/plugin-store/:id/rollback-source',
    body: z.record(z.string(), z.unknown()),
    response: z.record(z.string(), z.unknown()),
  }),

  takedown: defineApiContract({
    method: 'POST',
    path: '/api/plugin-store/:id/takedown',
    body: z.looseObject({
        active: z.optional(z.boolean()),
        reason: z.optional(z.string()),
      }),
    response: z.record(z.string(), z.unknown()),
  }),

  download: defineApiContract({
    method: 'GET',
    path: '/api/plugin-store/:id/download',
    query: z.object({
      v: z.optional(z.string()),
    }),
    response: z.unknown(),
  }),

  uploadZip: defineApiContract({
    method: 'POST',
    path: '/api/plugin-store/upload-zip',
    body: z.looseObject({
        base64: z.string(),
        submitPublic: z.optional(z.boolean()),
        note: z.optional(z.string()),
      }),
    response: z.looseObject({
        id: z.optional(z.string()),
        versionLabel: z.optional(z.string()),
        error: z.optional(z.string()),
      }),
  }),

  importGithub: defineApiContract({
    method: 'POST',
    path: '/api/plugin-store/import-github',
    body: z.looseObject({
        url: z.string(),
        sha256: z.optional(z.string()),
        submitPublic: z.optional(z.boolean()),
        note: z.optional(z.string()),
      }),
    response: z.looseObject({
        id: z.optional(z.string()),
        versionLabel: z.optional(z.string()),
        error: z.optional(z.string()),
      }),
  }),

  submitPublic: defineApiContract({
    method: 'POST',
    path: '/api/plugin-store/:id/submit-public',
    body: z.looseObject({
        version: z.optional(z.string()),
        note: z.optional(z.string()),
      }),
    response: z.record(z.string(), z.unknown()),
  }),

  listAdminPublicPlugins: defineApiContract({
    method: 'GET',
    path: '/api/plugin-store/admin/public-plugins',
    response: z.looseObject({
        submissions: z.optional(z.array(z.unknown())),
        publicPlugins: z.optional(z.array(z.unknown())),
      }),
  }),

  reviewPublicSubmission: defineApiContract({
    method: 'POST',
    path: '/api/plugin-store/admin/public-submissions/:submissionId/review',
    body: z.object({
      approve: z.boolean(),
      promoteBuiltin: z.optional(z.boolean()),
      reviewNote: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  revokePublicPlugin: defineApiContract({
    method: 'POST',
    path: '/api/plugin-store/admin/public-plugins/:id/revoke',
    body: z.object({
      version: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),
} as const

// ---------------------------------------------------------------------------
// 7. Ops & Diagnostics Contracts
// ---------------------------------------------------------------------------

export const DIAGNOSTICS_CONTRACTS = {
  getSnapshot: defineApiContract({
    method: 'GET',
    path: '/api/ops/diagnostics',
    query: z.object({
      window: z.optional(diagnosticsWindowSchema),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  getTrace: defineApiContract({
    method: 'GET',
    path: '/api/ops/traces/:traceId',
    response: z.looseObject({
        trace: z.optional(z.nullable(z.record(z.string(), z.unknown()))),
        relatedTraces: z.optional(z.array(z.record(z.string(), z.unknown()))),
        routeTrace: z.optional(z.record(z.string(), z.unknown())),
      }),
  }),

  exportBundle: defineApiContract({
    method: 'GET',
    path: '/api/ops/diagnostics/export',
    response: z.unknown(),
  }),

  captureCpuProfile: defineApiContract({
    method: 'POST',
    path: '/api/ops/profile/cpu',
    body: z.object({
      durationSec: z.optional(z.number().check(z.minimum(1))),
    }),
    response: z.unknown(),
  }),

  resetMetrics: defineApiContract({
    method: 'POST',
    path: '/api/ops/reset',
    response: z.looseObject({
        resetAt: z.optional(z.number()),
      }),
  }),

  explainSql: defineApiContract({
    method: 'POST',
    path: '/api/ops/sql/explain',
    body: z.object({
      sql: z.string(),
      workspaceId: z.optional(z.string()),
    }),
    response: z.looseObject({
      normalizedSql: z.string(),
      preparedSql: z.string(),
      steps: z.array(
        z.looseObject({
          id: z.number(),
          parent: z.number(),
          detail: z.string(),
          isFullScan: z.boolean(),
          usesIndex: z.boolean(),
          usesTempBTree: z.boolean(),
        }),
      ),
      summary: z.looseObject({
        hasFullScan: z.boolean(),
        hasTempBTree: z.boolean(),
        indexCount: z.number(),
      }),
    }),
  }),

  reportRum: defineApiContract({
    method: 'POST',
    path: '/api/ops/rum',
    body: z.looseObject({
      metrics: z.optional(z.array(z.record(z.string(), z.unknown()))),
      samples: z.optional(z.array(z.record(z.string(), z.unknown()))),
      vitals: z.optional(z.record(z.string(), z.unknown())),
      longTasks: z.optional(z.record(z.string(), z.unknown())),
      marks: z.optional(z.record(z.string(), z.unknown())),
      slowFetches: z.optional(z.array(z.record(z.string(), z.unknown()))),
      routeTraces: z.optional(z.array(z.record(z.string(), z.unknown()))),
      path: z.optional(z.string()),
      route: z.optional(z.string()),
      name: z.optional(z.string()),
      value: z.optional(z.number()),
      rating: z.optional(z.enum(['good', 'needs-improvement', 'poor'])),
      ts: z.optional(z.number()),
    }),
    response: z.looseObject({
      ok: z.boolean(),
      accepted: z.number(),
    }),
  }),

  reportClientErrors: defineApiContract({
    method: 'POST',
    path: '/api/ops/client-errors',
    body: z.looseObject({
      errors: z.optional(
        z.array(
          z.looseObject({
            ts: z.optional(z.number()),
            level: z.optional(z.enum(['warn', 'error'])),
            source: z.string(),
            message: z.string(),
            stack: z.optional(z.string()),
            route: z.optional(z.string()),
            traceId: z.optional(z.string()),
            navId: z.optional(z.string()),
          }),
        ),
      ),
      ts: z.optional(z.number()),
      level: z.optional(z.enum(['warn', 'error'])),
      source: z.optional(z.string()),
      message: z.optional(z.string()),
      stack: z.optional(z.string()),
      route: z.optional(z.string()),
      traceId: z.optional(z.string()),
      navId: z.optional(z.string()),
    }),
    response: z.looseObject({
      ok: z.boolean(),
      accepted: z.number(),
    }),
  }),
} as const

// ---------------------------------------------------------------------------
// 8. Authorization, Sharing & Access Request Contracts
// ---------------------------------------------------------------------------

export const AUTHZ_CONTRACTS = {
  getShare: defineApiContract({
    method: 'GET',
    path: '/api/db/shares',
    query: z.object({
      kind: z.string(),
      collection: z.string(),
      recordId: z.optional(z.string()),
      viewId: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  saveShare: defineApiContract({
    method: 'POST',
    path: '/api/db/shares',
    body: z.looseObject({
        kind: z.string(),
        collection: z.string(),
        recordId: z.optional(z.string()),
        viewId: z.optional(z.string()),
        password: z.optional(z.nullable(z.string())),
        enabled: z.optional(z.boolean()),
        sharePlugins: z.optional(z.boolean()),
        allowCopy: z.optional(z.boolean()),
      }),
    response: z.record(z.string(), z.unknown()),
  }),

  getRecordAccess: defineApiContract({
    method: 'GET',
    path: '/api/account/access',
    query: z.object({
      collection: z.string(),
      recordId: z.string(),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  grantRecordAccess: defineApiContract({
    method: 'POST',
    path: '/api/account/access',
    body: z.object({
      collection: z.string(),
      recordId: z.string(),
      role: z.string(),
      collaboratorKind: z.optional(collaboratorKindSchema),
      email: z.optional(z.string()),
      accountId: z.optional(z.string()),
      memberViewId: z.optional(z.string()),
      channelId: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  patchRecordAccess: defineApiContract({
    method: 'PATCH',
    path: '/api/account/access',
    body: z.object({
      collection: z.string(),
      recordId: z.string(),
      accessMode: z.optional(accessModeSchema),
      memberDefaultRole: z.optional(memberDefaultRoleSchema),
      inheritanceMode: z.optional(inheritanceModeSchema),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  revokeRecordAccess: defineApiContract({
    method: 'DELETE',
    path: '/api/account/access',
    body: z.object({
      collection: z.string(),
      recordId: z.string(),
      subjectType: accessSubjectTypeSchema,
      subjectId: z.string(),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  createGuestInvite: defineApiContract({
    method: 'POST',
    path: '/api/account/access/guest-invite',
    body: z.object({
      collection: z.string(),
      recordId: z.string(),
      role: memberDefaultRoleSchema,
      expiresInHours: z.number(),
    }),
    response: z.looseObject({
        path: z.string(),
        url: z.optional(z.string()),
      }),
  }),

  explainAccess: defineApiContract({
    method: 'GET',
    path: '/api/db/access-explain',
    query: z.object({
      collection: z.string(),
      recordId: z.string(),
      tableLabel: z.optional(z.string()),
      role: z.optional(z.string()),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  listMemberViews: defineApiContract({
    method: 'GET',
    path: '/api/db/member-views',
    response: z.looseObject({
        views: z.optional(z.array(z.unknown())),
        channels: z.optional(z.array(z.unknown())),
      }),
  }),

  resolveMemberView: defineApiContract({
    method: 'GET',
    path: '/api/db/member-views/:viewId/resolve',
    response: z.looseObject({
        members: z.optional(z.array(z.unknown())),
      }),
  }),

  releaseMemberView: defineApiContract({
    method: 'POST',
    path: '/api/db/member-views/:viewId/release',
    body: z.object({
      action: memberViewReleaseActionSchema,
      mode: z.string(),
    }),
    response: z.record(z.string(), z.unknown()),
  }),

  previewBatchPermissions: defineApiContract({
    method: 'POST',
    path: '/api/db/batch-permissions/preview',
    body: z.unknown(),
    response: z.looseObject({
        totalCount: z.optional(z.number()),
        manageableCount: z.optional(z.number()),
        skippedCount: z.optional(z.number()),
      }),
  }),

  applyBatchPermissions: defineApiContract({
    method: 'POST',
    path: '/api/db/batch-permissions/apply',
    body: z.record(z.string(), z.unknown()),
    response: z.looseObject({
        error: z.optional(z.string()),
        updatedCount: z.optional(z.number()),
        skippedCount: z.optional(z.number()),
      }),
  }),

  createAccessRequest: defineApiContract({
    method: 'POST',
    path: '/api/account/access-requests',
    body: z.object({
      collection: z.string(),
      recordId: z.string(),
      requestedRole: accessRequestRoleSchema,
      note: z.optional(z.string()),
    }),
    response: z.looseObject({
        submitted: z.optional(z.boolean()),
        updated: z.optional(z.boolean()),
        request: z.optional(z.nullable(z.unknown())),
      }),
  }),

  listAccessRequests: defineApiContract({
    method: 'GET',
    path: '/api/account/access-requests',
    query: z.object({
      scope: z.optional(z.enum(['inbox', 'mine'])),
      status: z.optional(z.union([accessRequestStatusSchema, z.literal('all')])),
      collection: z.optional(z.string()),
      recordId: z.optional(z.string()),
      limit: z.optional(queryInt(1)),
    }),
    response: z.looseObject({
        items: z.array(z.unknown()),
      }),
  }),

  decideAccessRequest: defineApiContract({
    method: 'POST',
    path: '/api/account/access-requests/:id/decide',
    body: z.object({
      decision: accessRequestDecisionSchema,
      grantedRole: z.optional(accessRequestRoleSchema),
      decisionNote: z.optional(z.string()),
    }),
    response: z.looseObject({
        request: z.unknown(),
      }),
  }),

  cancelAccessRequest: defineApiContract({
    method: 'POST',
    path: '/api/account/access-requests/:id/cancel',
    response: z.looseObject({
        request: z.unknown(),
      }),
  }),
} as const

// ---------------------------------------------------------------------------
// 9. Notices Contracts
// ---------------------------------------------------------------------------

export const NOTICE_CONTRACTS = {
  markAllRead: defineApiContract({
    method: 'POST',
    path: '/api/db/notices/read-all',
    response: z.record(z.string(), z.unknown()),
  }),
} as const

export const API_CONTRACTS = {
  account: ACCOUNT_CONTRACTS,
  fsdb: FSDB_CONTRACTS,
  channels: CHANNEL_CONTRACTS,
  sessions: SESSION_CONTRACTS,
  config: CONFIG_CONTRACTS,
  plugins: PLUGIN_CONTRACTS,
  diagnostics: DIAGNOSTICS_CONTRACTS,
  authz: AUTHZ_CONTRACTS,
  notices: NOTICE_CONTRACTS,
} as const
