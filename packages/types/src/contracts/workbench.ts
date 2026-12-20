import * as z from 'zod/mini'
import { defineApiContract } from './common.ts'

// ---------------------------------------------------------------------------
// Workbench Live Sync, Command ACK & Multi-Workbench Contracts
// ---------------------------------------------------------------------------

const workbenchModeSchema = z.enum(['follow', 'independent'])
const workbenchKindSchema = z.enum(['general', 'coding', 'writing', 'research', 'ops', 'custom'])

const workbenchWindowTargetSchema = z.looseObject({
  kind: z.enum(['record', 'collection', 'terminal', 'plugin', 'home', 'directory', 'observability']),
})

const workbenchWindowInfoSchema = z.looseObject({
  windowId: z.string(),
  paneId: z.string(),
  kind: z.enum(['record', 'collection', 'terminal', 'plugin', 'home', 'directory', 'observability']),
  title: z.string(),
  target: workbenchWindowTargetSchema,
  active: z.boolean(),
  pinned: z.boolean(),
})

const workbenchPaneInfoSchema = z.looseObject({
  paneId: z.string(),
  focused: z.boolean(),
  rect: z.object({
    left: z.number(),
    top: z.number(),
    width: z.number(),
    height: z.number(),
  }),
  positionHint: z.string(),
  activeWindowId: z.string(),
  windows: z.array(workbenchWindowInfoSchema),
})

const workbenchLayoutViewSchema = z.looseObject({
  workbenchId: z.string(),
  mode: workbenchModeSchema,
  name: z.string(),
  kind: workbenchKindSchema,
  focusedPaneId: z.string(),
  panes: z.array(workbenchPaneInfoSchema),
  splitTree: z.record(z.string(), z.unknown()),
})

const workbenchBindSchema = z.looseObject({
  tab: z.optional(z.string()),
  opened: z.optional(z.array(z.string())),
  pinned: z.optional(z.array(z.string())),
  dbPaths: z.optional(z.record(z.string(), z.string())),
  splitTree: z.optional(z.record(z.string(), z.unknown())),
  focusedLeafId: z.optional(z.string()),
  windowMeta: z.optional(z.record(z.string(), z.record(z.string(), z.unknown()))),
})

const workbenchDefinitionSchema = z.looseObject({
  id: z.string(),
  workspaceId: z.optional(z.string()),
  ownerAccountId: z.optional(z.string()),
  name: z.string(),
  kind: workbenchKindSchema,
  icon: z.optional(z.string()),
  description: z.optional(z.string()),
  preferredWindowKinds: z.optional(z.array(z.string())),
  bind: z.optional(workbenchBindSchema),
  revision: z.optional(z.number()),
  createdAt: z.optional(z.number()),
  updatedAt: z.optional(z.number()),
})

export const WORKBENCH_CONTRACTS = {
  ack: defineApiContract({
    method: 'POST',
    path: '/api/workbench/ack',
    body: z.looseObject({
      commandId: z.string().check(z.minLength(1)),
      clientId: z.optional(z.string()),
      ok: z.boolean(),
      error: z.optional(z.string()),
      windowId: z.optional(z.string()),
      paneId: z.optional(z.string()),
      workbenchId: z.optional(z.string()),
      mode: z.optional(workbenchModeSchema),
      layout: z.optional(workbenchLayoutViewSchema),
      bind: z.optional(workbenchBindSchema),
    }),
    response: z.looseObject({
      ok: z.boolean(),
      matched: z.optional(z.boolean()),
    }),
  }),

  reportLiveState: defineApiContract({
    method: 'PUT',
    path: '/api/workbench/live-state',
    body: z.looseObject({
      clientId: z.string().check(z.minLength(1)),
      agentId: z.optional(z.string()),
      workbenchOpen: z.optional(z.boolean()),
      mode: workbenchModeSchema,
      workbenchId: z.string().check(z.minLength(1)),
      layout: workbenchLayoutViewSchema,
      bind: z.optional(workbenchBindSchema),
      updatedAt: z.optional(z.number()),
    }),
    response: z.looseObject({
      ok: z.boolean(),
    }),
  }),

  getLiveState: defineApiContract({
    method: 'GET',
    path: '/api/workbench/live-state',
    query: z.object({
      agentId: z.optional(z.string()),
      workbenchId: z.optional(z.string()),
      clientId: z.optional(z.string()),
    }),
    response: z.looseObject({
      ok: z.boolean(),
      state: z.optional(
        z.nullable(
          z.looseObject({
            clientId: z.optional(z.string()),
            agentId: z.optional(z.string()),
            workbenchOpen: z.optional(z.boolean()),
            mode: workbenchModeSchema,
            workbenchId: z.string(),
            layout: workbenchLayoutViewSchema,
            updatedAt: z.optional(z.number()),
          }),
        ),
      ),
    }),
  }),

  catalog: defineApiContract({
    method: 'GET',
    path: '/api/workbench/catalog',
    response: z.looseObject({
      collections: z.array(
        z.looseObject({
          path: z.string(),
          title: z.optional(z.string()),
          icon: z.optional(z.string()),
        }),
      ),
      plugins: z.array(
        z.looseObject({
          pluginId: z.string(),
          title: z.optional(z.string()),
          enabled: z.optional(z.boolean()),
        }),
      ),
      presets: z.array(z.record(z.string(), z.unknown())),
    }),
  }),

  list: defineApiContract({
    method: 'GET',
    path: '/api/workbenches',
    response: z.looseObject({
      workbenches: z.array(workbenchDefinitionSchema),
      presets: z.optional(z.array(z.record(z.string(), z.unknown()))),
    }),
  }),

  get: defineApiContract({
    method: 'GET',
    path: '/api/workbenches/:id',
    response: z.looseObject({
      workbench: workbenchDefinitionSchema,
    }),
  }),

  create: defineApiContract({
    method: 'POST',
    path: '/api/workbenches',
    body: z.looseObject({
      id: z.optional(z.string()),
      name: z.string().check(z.minLength(1)),
      kind: z.optional(workbenchKindSchema),
      icon: z.optional(z.string()),
      description: z.optional(z.string()),
      preferredWindowKinds: z.optional(z.array(z.string())),
      bind: z.optional(workbenchBindSchema),
      layout: z.optional(z.record(z.string(), z.unknown())),
      originClientId: z.optional(z.string()),
    }),
    response: z.looseObject({
      workbench: workbenchDefinitionSchema,
    }),
  }),

  update: defineApiContract({
    method: 'PATCH',
    path: '/api/workbenches/:id',
    body: z.looseObject({
      name: z.optional(z.string()),
      kind: z.optional(workbenchKindSchema),
      icon: z.optional(z.nullable(z.string())),
      description: z.optional(z.nullable(z.string())),
      preferredWindowKinds: z.optional(z.array(z.string())),
      bind: z.optional(workbenchBindSchema),
      originClientId: z.optional(z.string()),
    }),
    response: z.looseObject({
      workbench: workbenchDefinitionSchema,
    }),
  }),

  remove: defineApiContract({
    method: 'DELETE',
    path: '/api/workbenches/:id',
    response: z.looseObject({
      ok: z.boolean(),
    }),
  }),
} as const
