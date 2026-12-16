import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { runInlineEdit } from './inline-edit.ts'

const originalOnline = process.env.BIU_ONLINE

afterEach(() => {
  if (originalOnline === undefined) delete process.env.BIU_ONLINE
  else process.env.BIU_ONLINE = originalOnline
})

test('runInlineEdit enforces session ownership in cloud RBAC mode before calling LLM or appending messages', async () => {
  process.env.BIU_ONLINE = '1'
  let llmCalls = 0
  let appendedSessions: string[] = []

  const ctx = new Context()
  ctx.provide('account')
  ctx.set('account', {
    store: {
      canReadRecordAsync: async (_col: string, id: string) => id === 'sess-owned',
      tenantForRecordAsync: async (_col: string, id: string) =>
        id === 'sess-owned'
          ? { workspaceId: 'ws-a', accountId: 'acc-a' }
          : { workspaceId: 'ws-b', accountId: 'acc-b' },
    },
  } as never)
  ctx.provide('chat')
  ctx.set('chat', {
    resolveLlm: () => ({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-test' }),
  } as never)
  ctx.provide('llm')
  ctx.set('llm', {
    forConfig: () => ({
      chat: async () => {
        llmCalls += 1
        return { content: 'edited result' }
      },
    }),
  } as never)
  ctx.provide('sessions')
  ctx.set('sessions', {
    append: async (id: string) => {
      appendedSessions.push(id)
    },
  } as never)

  // Unauthenticated caller -> rejected
  await assert.rejects(
    () => runInlineEdit(ctx, { instruction: 'fix typo', selection: 'helo', sessionId: 'sess-owned' }),
    /需要登录/,
  )

  // Cross-tenant sessionId -> rejected before LLM or append
  await runWithAccount('acc-a', () =>
    runWithRequestWorkspace('ws-a', async () => {
      await assert.rejects(
        () => runInlineEdit(ctx, { instruction: 'inject', selection: 'hi', sessionId: 'sess-other' }),
        /无权访问目标会话/,
      )
    }),
  )
  assert.equal(llmCalls, 0)
  assert.deepEqual(appendedSessions, [])

  // Owned sessionId in matching workspace -> allowed
  const output = await runWithAccount('acc-a', () =>
    runWithRequestWorkspace('ws-a', () =>
      runInlineEdit(ctx, { instruction: 'fix typo', selection: 'helo', sessionId: 'sess-owned' }),
    ),
  )
  assert.equal(output, 'edited result')
  assert.equal(llmCalls, 1)
  assert.deepEqual(appendedSessions, ['sess-owned', 'sess-owned'])
})

test('runInlineEdit rejects read-only viewer with 403 and prevents appending to shared agent transcript', async () => {
  process.env.BIU_ONLINE = '1'
  let llmCalls = 0
  const appendedSessions: string[] = []

  const ctx = new Context()
  ctx.provide('account')
  ctx.set('account', {
    store: {
      canReadRecordAsync: async (_col: string, id: string) => id === 'sess-shared',
      tenantForRecordAsync: async (_col: string, id: string) =>
        id === 'sess-shared' ? { workspaceId: 'ws-a', accountId: 'acc-owner' } : null,
    },
    authorization: {
      authorizeAsync: async (
        actor: { accountId: string },
        action: string,
        target: { collection: string; recordId: string },
      ) => {
        if (target.collection !== '/agents' || target.recordId !== 'sess-shared') {
          return { allowed: false, reason: 'UNKNOWN_RESOURCE' }
        }
        if (actor.accountId === 'acc-viewer') {
          return action === 'resource:read'
            ? { allowed: true }
            : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
        }
        if (actor.accountId === 'acc-editor' || actor.accountId === 'acc-owner') {
          return { allowed: true }
        }
        return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
      },
    },
  } as never)
  ctx.provide('chat')
  ctx.set('chat', {
    resolveLlm: () => ({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-test' }),
  } as never)
  ctx.provide('llm')
  ctx.set('llm', {
    forConfig: () => ({
      chat: async () => {
        llmCalls += 1
        return { content: 'edited result' }
      },
    }),
  } as never)
  ctx.provide('sessions')
  ctx.set('sessions', {
    append: async (id: string) => {
      appendedSessions.push(id)
    },
  } as never)

  // Viewer has resource:read on sess-shared, NOT resource:update -> MUST get 403 & zero append/LLM calls
  await runWithAccount('acc-viewer', () =>
    runWithRequestWorkspace('ws-a', async () => {
      await assert.rejects(
        () => runInlineEdit(ctx, { instruction: 'inject', selection: 'hi', sessionId: 'sess-shared' }),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          assert.match(err.message, /无权访问目标会话/)
          assert.equal((err as Error & { status?: number }).status, 403)
          return true
        },
      )
    }),
  )
  assert.equal(llmCalls, 0)
  assert.deepEqual(appendedSessions, [])

  // Editor with resource:update on sess-shared -> allowed to run and append
  const editorOut = await runWithAccount('acc-editor', () =>
    runWithRequestWorkspace('ws-a', () =>
      runInlineEdit(ctx, { instruction: 'polish', selection: 'hi', sessionId: 'sess-shared' }),
    ),
  )
  assert.equal(editorOut, 'edited result')
  assert.equal(llmCalls, 1)
  assert.deepEqual(appendedSessions, ['sess-shared', 'sess-shared'])
})

test('runInlineEdit fallback store without authorization rejects non-owner viewer even when canReadRecord is true', async () => {
  process.env.BIU_ONLINE = '1'
  let appended = 0
  const ctx = new Context()
  ctx.provide('account')
  ctx.set('account', {
    store: {
      canReadRecord: () => true,
      tenantForRecord: () => ({ workspaceId: 'ws-a', accountId: 'acc-owner' }),
    },
  } as never)
  ctx.provide('chat')
  ctx.set('chat', {
    resolveLlm: () => ({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-test' }),
  } as never)
  ctx.provide('llm')
  ctx.set('llm', {
    forConfig: () => ({
      chat: async () => ({ content: 'should not run' }),
    }),
  } as never)
  ctx.provide('sessions')
  ctx.set('sessions', {
    append: async () => {
      appended += 1
    },
  } as never)

  await runWithAccount('acc-viewer', () =>
    runWithRequestWorkspace('ws-a', async () => {
      await assert.rejects(
        () => runInlineEdit(ctx, { instruction: 'inject', selection: 'hi', sessionId: 'sess-shared' }),
        (err: unknown) => (err as { status?: number })?.status === 403,
      )
    }),
  )
  assert.equal(appended, 0)
})
