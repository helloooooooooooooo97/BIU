import { exportPrintDataRequestSchema, exportRecordRequestSchema } from '@biu/types/archive'
import { buildAttachmentContentDisposition } from '../../shared/export-sanitize.ts'
import { databaseHttpFailure, type DatabaseHttpRouteContext } from '../http-routes-shared.ts'
import { buildAgentPrintData, exportAgentRecord } from './agent-exporter.ts'
import { importBiuArchive } from './biu-importer.ts'
import { ExportError, buildPagePrintData, exportPageRecord } from './page-exporter.ts'

function sendExportFailure(
  route: { send: (status: number, body: unknown) => void },
  error: unknown,
) {
  if (error instanceof ExportError) {
    route.send(error.status, { error: error.message, code: error.code })
    return
  }
  const failure = databaseHttpFailure(error)
  route.send(failure.status, failure.body)
}

export function registerDatabaseExportImportRoutes(routeCtx: DatabaseHttpRouteContext) {
  const { ctx } = routeCtx

  ctx.http.route('POST', '/api/db/export', async (route) => {
    try {
      const raw = await route.json()
      const parsed = exportRecordRequestSchema.safeParse(raw)
      if (!parsed.success) {
        route.send(400, {
          error: parsed.error.issues[0]?.message ?? 'invalid export request',
          code: 'BAD_REQUEST',
        })
        return
      }
      const req = parsed.data
      const result =
        req.collection === '/pages'
          ? await exportPageRecord(routeCtx, req)
          : await exportAgentRecord(routeCtx, req)

      const encodedMeta = encodeURIComponent(JSON.stringify(result.meta))
      route.res.writeHead(200, {
        'content-type': result.contentType,
        'content-length': String(result.buffer.byteLength),
        'content-disposition': buildAttachmentContentDisposition(result.filename),
        'cache-control': 'no-store',
        'x-biu-export-meta': encodedMeta,
        'access-control-expose-headers': 'Content-Disposition, X-Biu-Export-Meta',
      })
      route.res.end(result.buffer)
    } catch (error) {
      sendExportFailure(route, error)
    }
  })

  ctx.http.route('POST', '/api/db/export/print-data', async (route) => {
    try {
      const raw = await route.json()
      const parsed = exportPrintDataRequestSchema.safeParse(raw)
      if (!parsed.success) {
        route.send(400, {
          error: parsed.error.issues[0]?.message ?? 'invalid print-data request',
          code: 'BAD_REQUEST',
        })
        return
      }
      const req = parsed.data
      const payload =
        req.collection === '/pages'
          ? await buildPagePrintData(routeCtx, req.recordId)
          : await buildAgentPrintData(routeCtx, req.recordId, req.includeRawToolOutput === true)
      route.send(200, payload)
    } catch (error) {
      sendExportFailure(route, error)
    }
  })

  ctx.http.route('POST', '/api/db/import/biu', async (route) => {
    try {
      const rawBuffer = await route.bytes()
      const result = await importBiuArchive(routeCtx, rawBuffer)
      route.send(200, result)
    } catch (error) {
      sendExportFailure(route, error)
    }
  })
}
