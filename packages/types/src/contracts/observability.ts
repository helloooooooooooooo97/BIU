import * as z from 'zod/mini'
import { defineApiContract } from './common.ts'

// ---------------------------------------------------------------------------
// Ops & Diagnostics Contracts
// ---------------------------------------------------------------------------

const diagnosticsWindowSchema = z.enum(['5m', '15m', '60m'])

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
