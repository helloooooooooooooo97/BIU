import { createServer, type Server } from 'node:http'
import type { Context } from 'cordis'
import { getObservabilityEnvConfig } from '@biu/host-runtime'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { authorizeMetricsTokenOrLoopback } from '../http-routes.ts'

export interface WorkerMetricsServerHandle {
  server: Server
  port(): number | null
  close(): Promise<void>
}

export function startWorkerMetricsServer(
  ctx: Context,
  obs: { renderPrometheusMetrics(): Promise<string> },
  opts: { port: number; host?: string },
): WorkerMetricsServerHandle {
  const host = opts.host?.trim() || getObservabilityEnvConfig().workerMetricsHost
  let listeningPort: number | null = null
  let closed = false

  const server = createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase()
      let url: URL
      try {
        url = new URL(req.url ?? '/', 'http://localhost')
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: 'bad request' }))
        return
      }

      if (method === 'GET' && url.pathname === '/healthz') {
        const payload = Buffer.from(JSON.stringify({ ok: true, profile: getRuntimePolicy().profile }), 'utf8')
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(payload.length),
          'cache-control': 'no-store',
        })
        res.end(payload)
        return
      }

      if (method === 'GET' && url.pathname === '/metrics') {
        const queryToken = String(url.searchParams.get('token') ?? '').trim()
        const { allowed, configuredToken } = authorizeMetricsTokenOrLoopback(req, queryToken)

        if (!allowed) {
          const errPayload = Buffer.from(
            JSON.stringify({ error: configuredToken ? 'Unauthorized: invalid or missing metrics token' : 'Unauthorized' }),
            'utf8',
          )
          res.writeHead(401, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(errPayload.length),
            'cache-control': 'no-store',
          })
          res.end(errPayload)
          return
        }

        const promPayload = Buffer.from(await obs.renderPrometheusMetrics(), 'utf8')
        res.writeHead(200, {
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          'content-length': String(promPayload.length),
          'cache-control': 'no-store',
        })
        res.end(promPayload)
        return
      }

      const notFound = Buffer.from(JSON.stringify({ error: 'not found' }), 'utf8')
      res.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(notFound.length),
        'cache-control': 'no-store',
      })
      res.end(notFound)
    })().catch((error) => {
      ctx.logger?.('observability')?.warn(`worker metrics request error: ${String(error)}`)
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'internal error' }))
      }
    })
  })

  server.on('error', (err) => {
    ctx.logger?.('observability')?.warn(`worker metrics server error on ${host}:${opts.port}: ${String(err)}`)
  })

  server.listen(opts.port, host, () => {
    const addr = server.address()
    listeningPort = addr && typeof addr !== 'string' ? addr.port : opts.port
    ctx.logger?.('observability')?.info(`worker metrics listening on http://${host}:${listeningPort}/metrics`)
  })
  server.unref?.()

  const close = (): Promise<void> => {
    if (closed) return Promise.resolve()
    closed = true
    listeningPort = null
    return new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
    })
  }

  return {
    server,
    port: () => listeningPort,
    close,
  }
}
