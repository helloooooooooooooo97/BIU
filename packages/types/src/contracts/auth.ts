import * as z from 'zod/mini'
import { defineApiContract, queryInt } from './common.ts'

// ---------------------------------------------------------------------------
// Account & Auth Contracts
// ---------------------------------------------------------------------------

const workspaceLocationSchema = z.enum(['device', 'cloud'])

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
// Authorization, Sharing & Access Request Contracts
// ---------------------------------------------------------------------------

const accessRequestRoleSchema = z.enum(['viewer', 'commenter', 'editor', 'manager'])
const accessRequestStatusSchema = z.enum(['pending', 'approved', 'rejected', 'cancelled'])
const accessSubjectTypeSchema = z.enum(['account', 'member_view', 'channel'])
const collaboratorKindSchema = z.enum(['internal', 'external'])
const accessModeSchema = z.enum(['private', 'members'])
const memberDefaultRoleSchema = z.enum(['viewer', 'editor'])
const inheritanceModeSchema = z.enum(['inherit', 'custom'])
const memberViewReleaseActionSchema = z.enum(['unlock', 'delete'])
const accessRequestDecisionSchema = z.enum(['approve', 'reject'])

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
