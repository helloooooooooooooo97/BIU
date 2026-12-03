/**
 * Shared Cordis contract re-exports.
 *
 * Service-specific `declare module 'cordis'` augmentations live in each owning
 * `@biu/host-*` and `@biu/web-*` package (`cordis-types.ts` / service entry) so
 * `@biu/types` remains a pure leaf package with zero upward dependencies or cycles.
 */
export type { Method, RouteContext, RouteHandler } from './http.ts'
export type { PreStepReq, PostStepReq } from './agent-loop.ts'
