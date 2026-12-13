import { resolve } from 'node:path'
import type { Context } from 'cordis'
import { getSqlDriverPort } from '@biu/host-runtime/ports'
import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import { compileSandboxSource, formatCompileReport } from '@biu/web-sandbox/compile'
import {
  compileHtmlSource,
  formatCompileReport as formatHtmlCompileReport,
} from '@biu/web-sandbox/html-compile'
import { CommentsStore } from './comments-store.ts'
import { commentsCollection } from './comments-collection.ts'
import { runInlineEdit } from './inline-edit.ts'

export const name = 'core-editor'
export const inject = ['tools']

export {
  CommentsStore,
  DEFAULT_COMMENTS_LIMIT,
  MAX_COMMENTS_LIMIT,
  commentToRecord,
  normalizeCommentAnchor,
  normalizeCommentStatus,
} from './comments-store.ts'
export type { CommentAnchor, CommentInput, CommentListOptions, CommentRow, CommentStatus } from './comments-store.ts'
export { COMMENTS_COLLECTION_PATH, commentsCollection, queryCommentsListPageAsync } from './comments-collection.ts'
export {
  INLINE_EDIT_SYSTEM_PROMPT,
  buildInlineEditUserMessage,
  runInlineEdit,
  sanitizeInlineEditOutput,
} from './inline-edit.ts'
export type { InlineEditInput } from './inline-edit.ts'

export {
  createPageBlockId,
  isPageBlockId,
  listPageBlockFences,
  pageBlockData,
  pageBlockRecordId,
  parsePageBlockRecordId,
  uniquifyPageBlockMarkdown,
  defaultPageBlockTitle,
} from '../page-block-fence.ts'
export type { PageBlockFence } from '../page-block-fence.ts'

const SANDBOX_FENCE_HINT =
  '沙箱是内置块：围栏 :::editorBlock {kind=sandbox plugin=page-sandbox}，体只写 {"file":"assets/sandbox-….jsx","dataFile":"assets/sandbox-data-….json"}，不要把 React 源码或运行时数据写进围栏。'

const SANDBOX_DOC_HINT =
  '沙箱源码用 db_file 写 file 指向的 .jsx 附件（可覆盖）。运行时数据由组件里的 biu.write 写入 dataFile 指向的 .json 附件，不要写进 .jsx，不要写进围栏，不要用 db_media。'

const HTML_FENCE_HINT =
  'HTML 是内置块：围栏 :::editorBlock {kind=html plugin=page-html-blocks} 或 {kind=htmlframe plugin=page-html-blocks}，体只写 {"file":"assets/html-….html"}，不要把 HTML 源码写进围栏。'

const HTML_DOC_HINT =
  'HTML 块源码用 db_file 写 file 指向的 .html 附件（可覆盖），不要写进页面围栏。'

/** 编辑器在 Web；Host 提供沙箱与 HTML 编译闸门。 */
export function apply(ctx: Context) {
  ctx.tools.annotate('db_content', SANDBOX_FENCE_HINT)
  ctx.tools.annotate('db_file', SANDBOX_DOC_HINT)
  ctx.tools.annotate('db_content', HTML_FENCE_HINT)
  ctx.tools.annotate('db_file', HTML_DOC_HINT)
  ctx.inject(['database'], (inner) => {
    const fsSvc = inner.get('fs') as { workspace?: { resolve?: (rel: string) => string } } | undefined
    const legacyFile =
      fsSvc?.workspace?.resolve?.('.biu/editor-comments.json') ?? resolve(process.cwd(), '.biu/editor-comments.json')
    const sqlitePath = fsSvc?.workspace?.resolve?.('.biu/biu.sqlite') ?? biuSqlitePath()
    const store = new CommentsStore()
    const sqlDriver = getSqlDriverPort(inner) ?? getSqlDriverPort(ctx)
    if (sqlDriver) {
      store.openSqlDriver(sqlDriver)
    } else {
      let openedDb: import('node:sqlite').DatabaseSync | null = null
      try {
        openedDb = openAndMigrateBiu(sqlitePath)
        store.openSqlite(openedDb, legacyFile)
      } catch {
        try {
          openedDb?.close()
        } catch {
          /* ignore */
        }
        store.open(legacyFile)
      }
    }
    inner.database.register(commentsCollection(store))
    return () => {
      store.dispose()
    }
  })
  const MAX_SANDBOX_SOURCE_BYTES = 512 * 1024

  ctx.tools.register({
    name: 'sandbox_compile',
    description:
      '只校验沙箱的 React/JSX，不落盘。源码在 db_file 的 .jsx 附件里，围栏只留 file/dataFile。不要 import/require。运行时数据用 biu.write 写到 dataFile 的 .json，不要写进源码。返回 ok + mode，或 error。',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'React function / JSX source for the sandbox block.' },
      },
    },
    execute: (args) => {
      const source = String(args.source ?? '')
      if (Buffer.byteLength(source, 'utf8') > MAX_SANDBOX_SOURCE_BYTES) {
        return { ok: false, error: `sandbox source too large (max ${MAX_SANDBOX_SOURCE_BYTES} bytes)` }
      }
      const result = compileSandboxSource(source)
      if (!result.ok) return { ok: false, error: result.error, mode: result.mode, report: formatCompileReport(result) }
      return { ok: true, mode: result.mode, report: formatCompileReport(result) }
    },
  })

  ctx.tools.register({
    name: 'html_block_compile',
    description:
      '校验内置 HTML 块源码（静态 HTML/CSS 或动态 HTML/JS/JSX）。源码用 db_file 写到 .html 附件，围栏只留 file。本工具只编译、不落盘。外链 script、import/require 会失败。返回 ok + mode，或 error。',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Full HTML document, fragment, or React function/JSX source.' },
        html: { type: 'string', description: 'Alias of source.' },
      },
    },
    execute: (args) => {
      const source = String(args.source ?? args.html ?? '')
      if (Buffer.byteLength(source, 'utf8') > MAX_SANDBOX_SOURCE_BYTES) {
        return { ok: false, error: `html source too large (max ${MAX_SANDBOX_SOURCE_BYTES} bytes)` }
      }
      const result = compileHtmlSource(source)
      if (!result.ok) return { ok: false, error: result.error, mode: result.mode, report: formatHtmlCompileReport(result) }
      return { ok: true, mode: result.mode, report: formatHtmlCompileReport(result) }
    },
  })

  ctx.inject(['http'], (httpCtx) => {
    httpCtx.http.route('POST', '/api/page-sandbox/compile', async (route) => {
      const body = await route.json<{ source?: string }>()
      const source = typeof body.source === 'string' ? body.source : ''
      if (Buffer.byteLength(source, 'utf8') > MAX_SANDBOX_SOURCE_BYTES) {
        route.send(413, { ok: false, error: `sandbox source too large (max ${MAX_SANDBOX_SOURCE_BYTES} bytes)` })
        return
      }
      const result = compileSandboxSource(source)
      if (!result.ok) {
        route.send(400, { ok: false, error: result.error, mode: result.mode, report: formatCompileReport(result) })
        return
      }
      route.send(200, { ok: true, mode: result.mode, report: formatCompileReport(result) })
    })

    httpCtx.http.route('POST', '/api/page-html-blocks/compile', async (route) => {
      const body = await route.json<{ source?: string; html?: string }>()
      const source = typeof body.source === 'string' ? body.source : typeof body.html === 'string' ? body.html : ''
      if (Buffer.byteLength(source, 'utf8') > MAX_SANDBOX_SOURCE_BYTES) {
        route.send(413, { ok: false, error: `html source too large (max ${MAX_SANDBOX_SOURCE_BYTES} bytes)` })
        return
      }
      const result = compileHtmlSource(source)
      if (!result.ok) {
        route.send(400, { ok: false, error: result.error, mode: result.mode, report: formatHtmlCompileReport(result) })
        return
      }
      route.send(200, { ok: true, mode: result.mode, report: formatHtmlCompileReport(result) })
    })

    httpCtx.http.route('POST', '/api/editor/inline-edit', async (route) => {
      try {
        const body = await route.json<{
          instruction?: string
          selection?: string
          before?: string
          after?: string
          title?: string
          sessionId?: string
          previousDraft?: string
          previousInstruction?: string
          stream?: boolean
        }>()
        const input = {
          instruction: String(body.instruction ?? ''),
          selection: typeof body.selection === 'string' ? body.selection : '',
          before: typeof body.before === 'string' ? body.before : '',
          after: typeof body.after === 'string' ? body.after : '',
          title: typeof body.title === 'string' ? body.title : '',
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          ...(typeof body.previousDraft === 'string' && body.previousDraft.trim()
            ? { previousDraft: body.previousDraft }
            : {}),
          ...(typeof body.previousInstruction === 'string' && body.previousInstruction.trim()
            ? { previousInstruction: body.previousInstruction }
            : {}),
        }
        const wantsStream =
          body.stream === true || String(route.req?.headers?.accept ?? '').includes('text/event-stream')
        if (!wantsStream || typeof route.res?.writeHead !== 'function' || typeof route.res?.write !== 'function') {
          const text = await runInlineEdit(httpCtx, input)
          route.send(200, { ok: true, text })
          return
        }

        const ac = new AbortController()
        const writeEvent = (payload: Record<string, unknown>) => {
          if (route.res.writableEnded || route.res.destroyed) return
          route.res.write(`data: ${JSON.stringify(payload)}\n\n`)
        }
        route.res.on?.('close', () => {
          if (!route.res.writableFinished) ac.abort()
        })
        route.res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'x-accel-buffering': 'no',
        })
        route.res.flushHeaders?.()
        if (!route.res.writableEnded && !route.res.destroyed) {
          route.res.write(': ok\n\n')
        }
        try {
          const text = await runInlineEdit(httpCtx, input, {
            signal: ac.signal,
            onDelta: (delta) => {
              if (delta) writeEvent({ type: 'delta', text: delta })
            },
          })
          if (!ac.signal.aborted) writeEvent({ type: 'done', text })
        } catch (error) {
          if (!ac.signal.aborted) {
            writeEvent({ type: 'error', error: error instanceof Error ? error.message : String(error) })
          }
        } finally {
          if (!route.res.writableEnded) route.res.end()
        }
      } catch (error) {
        if (!route.res?.headersSent) {
          const rawStatus = (error as { status?: unknown } | null)?.status
          const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 400
          route.send(status, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      }
    })
  })
}
