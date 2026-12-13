import type { Context } from 'cordis'
import { bindObservability } from '@biu/host-runtime/ports'
import { duckDuckGoSearchProvider } from './ddg.ts'
import { getWebHttpGaugeStats, onWebTimeout, removeWorkspaceWebImageDir } from './http.ts'
import { httpFetchProvider } from './http-fetch.ts'
import { WebService } from './service.ts'
import { registerWebTools } from './tools.ts'
import type { WebConfig } from './types.ts'

export { WebError } from './types.ts'
export {
  parseBingHtml,
  parseDuckDuckGoHtml,
  parseWikiOpenSearch,
  stripTags,
  extractPageImages,
  unwrapBingHref,
  unwrapDuckHref,
} from './html.ts'
export { WebService } from './service.ts'

export const name = 'web'
export const inject = ['tools', 'systemPrompt']

export function apply(ctx: Context, config?: WebConfig) {
  const web = new WebService(ctx, config ?? {})
  const fetchProvider = httpFetchProvider()
  web.registerSearchProvider(duckDuckGoSearchProvider())
  web.registerFetchProvider(fetchProvider)
  registerWebTools(ctx)

  ctx.effect(() => {
    const offDeleted = ctx.on('workspace/deleted', ({ workspaceId }) => {
      void removeWorkspaceWebImageDir(workspaceId).catch(() => undefined)
    })
    return () => {
      offDeleted()
    }
  }, 'web.workspace-cleanup')

  bindObservability(ctx, 'web.observability', (obs) => [
    obs.registerGauge('web', () => ({
      ...getWebHttpGaugeStats(),
      inFlightSingleflight: fetchProvider.getInFlightCount(),
    })),
    obs.registerCacheStat('web.fetchCache', () => fetchProvider.getCacheStats()),
    onWebTimeout(() => obs.recordWebEvent('timeout')),
  ])
}
