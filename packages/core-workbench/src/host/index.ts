import type { Context } from 'cordis'
import { registerWorkbenchHttpRoutes } from './workbench-http-routes.ts'
import { WorkbenchService, type WorkbenchServiceOptions } from './workbench-service.ts'
import { registerWorkbenchTools } from './workbench-tools.ts'

export {
  applyOpToBind,
  buildBindFromDeclarativeLayout,
  ensureBindTree,
  findExistingWindowForTarget,
  materializeWindowTarget,
  normalizeDeclarativeLayout,
  resolvePaneId,
  type ApplyOpResult,
  type MaterializedWindow,
} from './workbench-helpers.ts'
export {
  buildDefaultWorkbench,
  DEFAULT_WORKBENCH_ID,
  WorkbenchesStore,
  type CreateWorkbenchInput,
  type UpdateWorkbenchInput,
  type WorkbenchScopeOverride,
} from './workbenches-store.ts'
export {
  WORKBENCHES_COLLECTION_PATH,
  workbenchesCollection,
  workbenchToRecord,
  type WorkbenchesCollectionHooks,
} from './workbenches-collection.ts'
export {
  DEFAULT_WORKBENCH_ACK_TIMEOUT_MS,
  WorkbenchService,
  type AgentClientContextInput,
  type StoredLiveState,
  type WorkbenchCatalogView,
  type WorkbenchCommandResult,
  type WorkbenchServiceOptions,
} from './workbench-service.ts'
export { registerWorkbenchHttpRoutes } from './workbench-http-routes.ts'
export { registerWorkbenchTools } from './workbench-tools.ts'

export const name = 'core-workbench'

export function apply(ctx: Context, options?: WorkbenchServiceOptions) {
  const service = new WorkbenchService(ctx, options)
  ctx.inject(['tools'], (toolsCtx) => {
    registerWorkbenchTools(toolsCtx, service)
  })
  ctx.inject(['http'], (httpCtx) => {
    registerWorkbenchHttpRoutes(httpCtx, service)
  })
}

declare module 'cordis' {
  interface Context {
    workbench: WorkbenchService
  }
}
