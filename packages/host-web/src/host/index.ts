import type { Context } from 'cordis'
import { getObservabilityPort, type ObservabilityPort } from '@biu/host-runtime/ports'
import { duckDuckGoSearchProvider } from './ddg.ts'
import { getWebHttpGaugeStats, onWebTimeout } from './http.ts'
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

  let attachedObs: ObservabilityPort | undefined
  let detachObs: (() => void) | undefined
  const bindObs = (obs: ObservabilityPort | undefined) => {
    if (!obs || obs === attachedObs) return
    detachObs?.()
    attachedObs = obs
    const disposers = [
      obs.registerGauge('web', () => ({
        ...getWebHttpGaugeStats(),
        inFlightSingleflight: fetchProvider.getInFlightCount(),
      })),
      obs.registerCacheStat('web.fetchCache', () => fetchProvider.getCacheStats()),
      onWebTimeout(() => obs.recordWebEvent('timeout')),
    ]
    detachObs = () => {
      for (const dispose of disposers) dispose()
    }
  }
  ctx.effect(() => {
    bindObs(getObservabilityPort(ctx))
    return () => {
      detachObs?.()
      detachObs = undefined
      attachedObs = undefined
    }
  }, 'web.observability')
  ctx.inject(['observability'], (obsCtx) => {
    const obs = getObservabilityPort(obsCtx)
    bindObs(obs)
    return () => {
      if (attachedObs === obs) {
        detachObs?.()
        detachObs = undefined
        attachedObs = undefined
      }
    }
  })
}
