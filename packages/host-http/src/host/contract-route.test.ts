import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { ACCOUNT_CONTRACTS, CHANNEL_CONTRACTS, defineApiContract, FSDB_CONTRACTS } from '@biu/types/api-contracts'
import { z } from '@biu/types/api-schema'
import { parseContractBody, parseContractQuery, sendValidationError } from './contract-route.ts'

describe('@biu/host-http/contract-route', () => {
  it('parseContractBody validates valid and invalid JSON request bodies', () => {
    const okLogin = parseContractBody(ACCOUNT_CONTRACTS.login, {
      email: 'ada@biu.dev',
      password: 'secret',
    })
    assert.equal(okLogin.ok, true)
    if (okLogin.ok) {
      assert.deepEqual(okLogin.data, { email: 'ada@biu.dev', password: 'secret' })
    }

    const badLogin = parseContractBody(ACCOUNT_CONTRACTS.login, {
      email: 12345,
      password: true,
    })
    assert.equal(badLogin.ok, false)
    if (!badLogin.ok) {
      assert.deepEqual(
        badLogin.issues.map((i) => i.path),
        ['email', 'password'],
      )
    }

    const badNull = parseContractBody(FSDB_CONTRACTS.create, null)
    assert.equal(badNull.ok, false)

    const badScope = parseContractBody(FSDB_CONTRACTS.create, {
      path: '/pages',
      scope: 'invalid-scope',
    })
    assert.equal(badScope.ok, false)
    if (!badScope.ok) {
      assert.equal(badScope.issues[0]?.path, 'scope')
    }

    // Contract with no body schema always succeeds with undefined
    const noBody = parseContractBody(ACCOUNT_CONTRACTS.me, undefined)
    assert.deepEqual(noBody, { ok: true, data: undefined })
  })

  it('parseContractQuery parses URLSearchParams with coercion and reports invalid params', () => {
    const params = new URLSearchParams({
      path: '/pages',
      limit: '25',
      offset: '50',
      includeSchema: '0',
      dir: 'desc',
    })
    const okQuery = parseContractQuery(FSDB_CONTRACTS.list, params)
    assert.equal(okQuery.ok, true)
    if (okQuery.ok) {
      assert.equal(okQuery.data.path, '/pages')
      assert.equal(okQuery.data.limit, 25)
      assert.equal(okQuery.data.offset, 50)
      assert.equal(okQuery.data.includeSchema, false)
      assert.equal(okQuery.data.dir, 'desc')
    }

    const badQuery = parseContractQuery(
      CHANNEL_CONTRACTS.listMessages,
      new URLSearchParams({ limit: 'not-a-number', beforeSeq: '-5' }),
    )
    assert.equal(badQuery.ok, false)
    if (!badQuery.ok) {
      assert.deepEqual(
        badQuery.issues.map((i) => i.path),
        ['limit', 'beforeSeq'],
      )
    }

    const plainQuery = parseContractQuery(FSDB_CONTRACTS.read, { path: '/pages/p1' })
    assert.deepEqual(plainQuery, { ok: true, data: { path: '/pages/p1' } })

    const noQuery = parseContractQuery(ACCOUNT_CONTRACTS.me, new URLSearchParams())
    assert.deepEqual(noQuery, { ok: true, data: undefined })
  })

  it('sendValidationError sends 400 INVALID_REQUEST with structured issues via RouteContext.send', () => {
    const calls: Array<{ status: number; body: unknown }> = []
    const mockRoute = {
      send(status: number, body: unknown) {
        calls.push({ status, body })
      },
    }

    sendValidationError(mockRoute, [
      { path: 'email', message: 'expected string' },
      { path: 'password', message: 'must not be empty' },
    ])

    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.status, 400)
    assert.deepEqual(calls[0]?.body, {
      error: 'email: expected string; password: must not be empty',
      code: 'INVALID_REQUEST',
      issues: [
        { path: 'email', message: 'expected string' },
        { path: 'password', message: 'must not be empty' },
      ],
    })
  })

  it('sendValidationError also works directly with raw Node ServerResponse', () => {
    let writtenStatus = 0
    let writtenHeaders: Record<string, string> = {}
    let endedBody = ''
    const mockRes = {
      writableEnded: false,
      destroyed: false,
      writeHead(status: number, headers: Record<string, string>) {
        writtenStatus = status
        writtenHeaders = headers
        return this
      },
      end(chunk?: Buffer | string) {
        endedBody = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '')
        this.writableEnded = true
        return this
      },
    }

    const contract = defineApiContract({
      method: 'POST',
      path: '/api/test',
      body: z.object({ name: z.string().check(z.minLength(1)) }),
      response: z.object({ ok: z.boolean() }),
    })
    const parsed = parseContractBody(contract, { name: '' })
    assert.equal(parsed.ok, false)
    if (!parsed.ok) {
      sendValidationError(mockRes as never, parsed.issues)
    }

    assert.equal(writtenStatus, 400)
    assert.equal(writtenHeaders['content-type'], 'application/json; charset=utf-8')
    const decoded = JSON.parse(endedBody) as { error: string; code: string; issues: Array<{ path: string; message: string }> }
    assert.equal(decoded.code, 'INVALID_REQUEST')
    assert.equal(decoded.issues.length, 1)
    assert.equal(decoded.issues[0]?.path, 'name')
  })
})
