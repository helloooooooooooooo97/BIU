import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import type { RouteContext } from '@biu/types/http'
import { ACCOUNT_ERROR_CODES, inferCollabErrorCode } from './error-codes.ts'
import { CollabError } from './store-types.ts'
import { fail } from './route-helpers.ts'
import { purgeSessionEventsAsync } from './route-kit.ts'

test('CollabError attaches explicit or inferred stable machine-readable error codes', () => {
  assert.equal(new CollabError('需要登录', 401).code, ACCOUNT_ERROR_CODES.UNAUTHORIZED)
  assert.equal(new CollabError('密码不正确', 401).code, ACCOUNT_ERROR_CODES.INVALID_CREDENTIALS)
  assert.equal(new CollabError('这个邮箱已经注册过', 409).code, ACCOUNT_ERROR_CODES.ACCOUNT_EXISTS)
  assert.equal(new CollabError('空间不存在', 404).code, ACCOUNT_ERROR_CODES.WORKSPACE_NOT_FOUND)
  assert.equal(new CollabError('不在这个空间', 403).code, ACCOUNT_ERROR_CODES.WORKSPACE_ACCESS_DENIED)
  assert.equal(new CollabError('没有权限', 403).code, ACCOUNT_ERROR_CODES.PERMISSION_DENIED)
  assert.equal(new CollabError('邀请链接已过期或已使用', 410).code, ACCOUNT_ERROR_CODES.INVITE_EXPIRED)
  assert.equal(new CollabError('仅管理员可配置代理作用域', 403).code, ACCOUNT_ERROR_CODES.PERMISSION_DENIED)
  assert.equal(new CollabError('自定义错误', 429).code, ACCOUNT_ERROR_CODES.RATE_LIMITED)
  assert.equal(new CollabError('自定义错误', 400, 'CUSTOM_CODE').code, 'CUSTOM_CODE')
})

test('fail helper emits both error and code fields for CollabError and generic Error', () => {
  const sent: Array<{ status: number; payload: unknown }> = []
  const fakeRoute = {
    send: (status: number, payload: unknown) => {
      sent.push({ status, payload })
    },
  } as unknown as RouteContext

  fail(fakeRoute, new CollabError('密码至少 6 位', 400))
  fail(fakeRoute, new Error('unexpected crash'))

  assert.deepEqual(sent[0], {
    status: 400,
    payload: { error: '密码至少 6 位', code: ACCOUNT_ERROR_CODES.PASSWORD_TOO_SHORT },
  })
  assert.deepEqual(sent[1], {
    status: 500,
    payload: { error: 'unexpected crash', code: ACCOUNT_ERROR_CODES.INTERNAL_ERROR },
  })
  assert.equal(inferCollabErrorCode('未知错误', 503), ACCOUNT_ERROR_CODES.SERVICE_UNAVAILABLE)
})

test('purgeSessionEventsAsync is a safe no-op when no SqlDriverPort is mounted', async () => {
  const ctx = new Context()
  await purgeSessionEventsAsync(ctx, 'ws_missing', ['sess-1'])
  await ctx.fiber.dispose()
})
