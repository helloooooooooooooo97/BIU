import * as z from 'zod/mini'
import { defineApiContract } from './common.ts'

// ---------------------------------------------------------------------------
// Plugin Store & Public Plugin Admin Contracts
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
