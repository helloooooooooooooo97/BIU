import * as z from 'zod/mini'
import { defineApiContract, queryBool, queryInt } from './common.ts'

// ---------------------------------------------------------------------------
// FSDB Records & Notices Contracts
// ---------------------------------------------------------------------------

const sortDirSchema = z.enum(['asc', 'desc'])
const sortItemSchema = z.object({ field: z.string(), dir: sortDirSchema })
const recordScopeSchema = z.enum(['personal', 'workspace', 'shared', 'local'])
const duplicateScopeSchema = z.enum(['personal', 'workspace', 'local'])
const previewStatusSchema = z.enum(['accessible', 'forbidden', 'deleted'])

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

const noticeLevelSchema = z.enum(['info', 'success', 'warning', 'error'])
const noticeChannelSchema = z.enum(['toast', 'inbox', 'both'])
const noticeKindSchema = z.enum(['system', 'task', 'session', 'channel'])

export const NOTICE_CONTRACTS = {
  markAllRead: defineApiContract({
    method: 'POST',
    path: '/api/db/notices/read-all',
    response: z.record(z.string(), z.unknown()),
  }),
  /** Send a notice to the current user (toast and/or inbox). Mirrors the `notify` tool / `biu notify`. */
  notify: defineApiContract({
    method: 'POST',
    path: '/api/db/notices/notify',
    body: z.object({
      title: z.string(),
      body: z.optional(z.string()),
      level: z.optional(noticeLevelSchema),
      kind: z.optional(noticeKindSchema),
      channel: z.optional(noticeChannelSchema),
      href: z.optional(z.string()),
      durationMs: z.optional(z.number()),
    }),
    response: z.looseObject({
      ok: z.optional(z.boolean()),
      id: z.optional(z.string()),
      channel: z.optional(z.string()),
      level: z.optional(z.string()),
      noticeId: z.optional(z.string()),
    }),
  }),
} as const
