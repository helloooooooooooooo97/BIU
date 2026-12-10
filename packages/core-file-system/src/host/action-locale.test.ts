import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import { currentPromptLocale } from '@biu/host-runtime/data-paths'
import { TITLE_FROM_USER_PROMPT_EN, sessionsCollection, titlePromptForLocale } from '@biu/host-sessions'
import { registerDatabaseRecordRoutes } from './http-routes-records.ts'
import type { DatabaseHttpRouteContext } from './http-routes-shared.ts'

type MockRoute = {
  params: Record<string, string>
  query: URLSearchParams
  req: { headers: Record<string, string> }
  res: { writeHead: () => void; end: () => void }
  json: () => Promise<unknown>
  send: (status: number, body: unknown) => void
}

test('POST /api/db/action forwards X-Biu-Locale and Accept-Language into prompt locale for manual rename', async () => {
  const ctx = new Context()
  const routes = new Map<string, (route: MockRoute) => Promise<void> | void>()
  ctx.provide('http' as never)
  ctx.set('http' as never, {
    route(method: string, path: string, handler: (route: MockRoute) => Promise<void> | void) {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)

  const seen: Array<{ locale: string | null | undefined; als: string | undefined; prompt: string }> = []
  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async () => undefined,
    patchConfig: async () => undefined,
    delete: async () => true,
    require: async (id) => ({
      id,
      events: [{ type: 'user/message', text: '???', seq: 1, ts: 1000, kind: 'wake' }],
    }),
    suggestTitle: async (_id, _messages, locale) => {
      seen.push({
        locale,
        als: currentPromptLocale(),
        prompt: titlePromptForLocale(locale ?? currentPromptLocale()),
      })
      return 'Title: "Quick Helper"'
    },
  })
  const renameAction = spec.actions?.find((item) => item.id === 'rename')
  assert.ok(renameAction?.run)

  const db = {
    async action(path: string, action: string, args?: Record<string, unknown>) {
      if (path.startsWith('/agents/') && action === 'rename') {
        const id = path.slice('/agents/'.length)
        return { ok: true, result: await renameAction.run!(id, { id }, args ?? {}) }
      }
      throw new Error(`unexpected action: ${path} ${action}`)
    },
  }

  registerDatabaseRecordRoutes({
    ctx,
    db,
  } as unknown as DatabaseHttpRouteContext)

  const handler = routes.get('POST /api/db/action')
  assert.ok(handler, 'POST /api/db/action should be registered')

  const invoke = async (headers: Record<string, string>, body: unknown) => {
    let status = 0
    let payload: unknown
    await handler({
      params: {},
      query: new URLSearchParams(),
      req: { headers },
      res: { writeHead() {}, end() {} },
      json: async () => body,
      send: (s, b) => {
        status = s
        payload = b
      },
    })
    return { status, payload }
  }

  const res1 = await invoke(
    { 'x-biu-locale': 'en-US' },
    { path: '/agents/ag-1', action: 'rename', args: {} },
  )
  assert.equal(res1.status, 200)
  assert.deepEqual(res1.payload, {
    ok: true,
    result: { ok: true, sessionId: 'ag-1', title: 'Quick Helper' },
  })

  const res2 = await invoke(
    { 'accept-language': 'en-GB,en;q=0.9' },
    { path: '/agents/ag-2', action: 'rename' },
  )
  assert.equal(res2.status, 200)

  assert.deepEqual(seen, [
    { locale: 'en-US', als: 'en-US', prompt: TITLE_FROM_USER_PROMPT_EN },
    { locale: 'en-US', als: 'en-US', prompt: TITLE_FROM_USER_PROMPT_EN },
  ])
})
