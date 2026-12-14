import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  ensureLocalDevPostgres,
  isDesktopEnv,
  parseDotEnv,
  resolveDevPgConfig,
  resolveExistingPostgresUrl,
  withPreserveSymlinks,
} from './run-cloud-host.mjs'

test('parseDotEnv parses quoted and unquoted entries and ignores comments', () => {
  const parsed = parseDotEnv(`
    # comment
    BIU_ONLINE=1
    BIU_DATABASE_URL="postgresql://u:p@127.0.0.1:5432/biu"
    QUOTED_SINGLE='hello'
    INVALID-KEY=1
  `)
  assert.deepEqual(parsed, {
    BIU_ONLINE: '1',
    BIU_DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/biu',
    QUOTED_SINGLE: 'hello',
  })
})

test('ensureLocalDevPostgres passes through existing BIU_DATABASE_URL or DATABASE_URL without invoking Docker', () => {
  let dockerCalled = false
  const res = ensureLocalDevPostgres(
    { BIU_DATABASE_URL: 'postgresql://custom:pw@10.0.0.5:5432/prod' },
    {
      resolveDocker: () => {
        dockerCalled = true
        return '/usr/local/bin/docker'
      },
    },
  )
  assert.equal(dockerCalled, false)
  assert.equal(res.url, 'postgresql://custom:pw@10.0.0.5:5432/prod')
  assert.equal(res.autoStarted, false)

  assert.equal(resolveExistingPostgresUrl({ DATABASE_URL: 'postgres://a:b@localhost/c' }), 'postgres://a:b@localhost/c')
  assert.equal(isDesktopEnv({ BIU_ONLINE: '0' }), true)
  assert.equal(isDesktopEnv({ BIU_PROFILE: 'desktop' }), true)
  assert.equal(isDesktopEnv({ BIU_ONLINE: '1' }), false)
})

test('ensureLocalDevPostgres reuses an already-running dev container', () => {
  const calls = []
  const res = ensureLocalDevPostgres(
    { BIU_ONLINE: '1' },
    {
      resolveDocker: () => '/usr/local/bin/docker',
      execSyncFn: (bin, args) => {
        calls.push([bin, ...args])
        if (args[0] === 'inspect') return 'true\n'
        if (args[0] === 'exec') return 'accepting connections\n'
        return ''
      },
      sleepFn: () => {},
      log: () => {},
    },
  )
  assert.equal(res.autoStarted, true)
  assert.equal(res.url, resolveDevPgConfig({}).url)
  assert.deepEqual(
    calls.map((c) => c[1]),
    ['inspect', 'exec'],
  )
})

test('ensureLocalDevPostgres starts a stopped container and creates a missing container', () => {
  const stoppedCalls = []
  ensureLocalDevPostgres(
    {},
    {
      resolveDocker: () => '/usr/local/bin/docker',
      execSyncFn: (_bin, args) => {
        stoppedCalls.push(args[0])
        if (args[0] === 'inspect') return 'false\n'
        return ''
      },
      sleepFn: () => {},
      log: () => {},
    },
  )
  assert.deepEqual(stoppedCalls, ['inspect', 'start', 'exec'])

  const missingCalls = []
  ensureLocalDevPostgres(
    {},
    {
      resolveDocker: () => '/usr/local/bin/docker',
      execSyncFn: (_bin, args) => {
        missingCalls.push(args[0])
        if (args[0] === 'inspect') throw new Error('No such object')
        return ''
      },
      sleepFn: () => {},
      log: () => {},
    },
  )
  assert.deepEqual(missingCalls, ['inspect', 'run', 'exec'])
})

test('ensureLocalDevPostgres throws an actionable message when Docker is unavailable', () => {
  assert.throws(
    () =>
      ensureLocalDevPostgres(
        { BIU_ONLINE: '1' },
        {
          resolveDocker: () => '',
        },
      ),
    /OrbStack \/ Docker Desktop.*BIU_DATABASE_URL/s,
  )
})

test('withPreserveSymlinks appends --preserve-symlinks without duplicating it', () => {
  assert.equal(withPreserveSymlinks(''), '--preserve-symlinks')
  assert.equal(withPreserveSymlinks('--max-old-space-size=4096'), '--max-old-space-size=4096 --preserve-symlinks')
  assert.equal(withPreserveSymlinks('--preserve-symlinks'), '--preserve-symlinks')
})
