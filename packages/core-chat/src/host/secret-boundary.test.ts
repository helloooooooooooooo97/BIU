import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { Context } from 'cordis'
import type { SessionRecord } from '@biu/types/session'
import { runWithAccount } from '@biu/host-runtime/data-paths'
import type { SqlDialect, SqlDriverPort, SqlRow } from '@biu/host-runtime/ports'
import * as tools from '@biu/host-tools'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import * as llm from '@biu/host-llm'
import * as agentLoop from '@biu/host-sessions/loop'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as agents from '@biu/host-sessions/agents'
import {
  ChatService,
  assertChatSecretKeyConfigured,
  cloudSafePersistedConfig,
  decryptChatSecret,
  encryptChatSecret,
  persistedChatConfig,
  redactCloudSessionSecrets,
} from './index.ts'
import { ensureMasterSecretKey, readPersistedAsync, writePersistedAsync } from './chat-config.ts'

function createInMemoryChatSqlDriver(dialect: SqlDialect = 'postgres') {
  const rows = new Map<string, { account_id: string; config_json: string; updated_at: number }>()
  const seenSql: string[] = []

  const assertDialectSql = (sql: string) => {
    seenSql.push(sql)
    if (dialect === 'postgres') {
      assert.equal(sql.includes('?'), false, `PostgreSQL native SQL must not contain '?' placeholders: ${sql}`)
    }
    assert.equal(/INSERT\s+OR\s+REPLACE/i.test(sql), false, `Portable SQL must not use INSERT OR REPLACE: ${sql}`)
  }

  const runSelectOne = async <T = SqlRow>(sql: string, params: readonly unknown[] = []): Promise<T | null> => {
    assertDialectSql(sql)
    const key = String(params[0] ?? '')
    const row = rows.get(key)
    return (row ? { config_json: row.config_json } : null) as T | null
  }

  const runExec = async (sql: string, params: readonly unknown[] = []) => {
    assertDialectSql(sql)
    if (/INSERT\s+INTO\s+account_chat_configs/i.test(sql)) {
      const accountId = String(params[0] ?? '')
      const configJson = String(params[1] ?? '')
      const updatedAt = Number(params[2] ?? Date.now())
      if (/DO\s+NOTHING/i.test(sql) && rows.has(accountId)) {
        return { changes: 0 }
      }
      rows.set(accountId, { account_id: accountId, config_json: configJson, updated_at: updatedAt })
      return { changes: 1 }
    }
    return { changes: 0 }
  }

  const driver: SqlDriverPort = {
    driver: dialect === 'postgres' ? 'mock-pg' : 'mock-sqlite',
    dialect,
    isDistributed: dialect === 'postgres',
    query: async <T = SqlRow>(sql: string, params?: readonly unknown[]) => {
      const row = await runSelectOne<T>(sql, params)
      return row ? [row] : []
    },
    queryOne: runSelectOne,
    queryNative: async <T = SqlRow>(sql: string, params?: readonly unknown[]) => {
      const row = await runSelectOne<T>(sql, params)
      return row ? [row] : []
    },
    queryOneNative: runSelectOne,
    execute: runExec,
    executeNative: runExec,
    execRaw: async (sql: string) => {
      seenSql.push(sql)
    },
    transaction: async (fn) =>
      fn({
        dialect,
        query: driver.query,
        queryOne: driver.queryOne,
        execute: driver.execute,
        execRaw: driver.execRaw,
        queryNative: driver.queryNative,
        queryOneNative: driver.queryOneNative,
        executeNative: driver.executeNative,
      }),
    forWorkspace: () => driver,
    forEvents: () => driver,
    hasWorkspace: async () => true,
    dropWorkspace: async () => undefined,
    healthCheck: async () => ({ ok: true, dialect, latencyMs: 1 }),
    close: async () => undefined,
  }

  return { driver, rows, seenSql }
}

test('online chat config encrypts API keys at rest and rejects legacy plaintext keys', () => {
  const prevHome = process.env.BIU_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'biu-chat-secret-'))
  process.env.BIU_HOME = tempHome
  try {
    // Legacy plaintext keys on cloud disk are still ignored
    const legacyLoaded = cloudSafePersistedConfig(
      {
        provider: 'openai',
        apiKeys: { openai: 'sk-cloud-must-not-read' },
        apiKey: 'legacy-cloud-must-not-read',
      } as never,
      true,
    ) as Record<string, unknown>
    assert.deepEqual(legacyLoaded.apiKeys, { deepseek: '', openai: '', anthropic: '' })
    assert.equal('apiKey' in legacyLoaded, false)

    // Persisting in online mode writes encryptedApiKeys (never plaintext apiKeys)
    const config = {
      endpointId: 'openai',
      provider: 'openai',
      model: 'gpt-test',
      systemPrompt: '',
      agentMode: 'standard',
      extraTools: [],
      thinking: 'enabled',
      reasoningEffort: 'high',
      contextWindow: '200k',
      speed: 'slow',
      modelPrefs: {},
      apiKeys: { openai: 'sk-cloud-secret-token-123456' },
      baseUrls: {},
      customEndpoints: [],
      customModels: [],
      blockedEndpoints: [],
    }
    const online = persistedChatConfig(config as never, true) as Record<string, unknown>
    assert.equal('apiKeys' in online, false)
    assert.equal(JSON.stringify(online).includes('sk-cloud-secret-token-123456'), false)
    assert.equal(typeof (online.encryptedApiKeys as Record<string, string>)?.openai, 'string')
    assert.match((online.encryptedApiKeys as Record<string, string>).openai, /^enc:v1:/)

    // Loading back decrypts the key into memory
    const decrypted = cloudSafePersistedConfig(online as never, true) as { apiKeys: Record<string, string> }
    assert.equal(decrypted.apiKeys.openai, 'sk-cloud-secret-token-123456')

    // Roundtrip encryption helper
    const enc = encryptChatSecret('sk-roundtrip-key', tempHome)
    assert.notEqual(enc, 'sk-roundtrip-key')
    assert.equal(decryptChatSecret(enc, tempHome), 'sk-roundtrip-key')

    // Desktop/local mode still stores plaintext apiKeys for compatibility
    assert.deepEqual((persistedChatConfig(config as never, false) as typeof config).apiKeys, config.apiKeys)
  } finally {
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('cloud session sync strips nested provider credentials and authorization headers', () => {
  const record = {
    id: 'session-secret-boundary',
    version: 1,
    title: 'Safe sync',
    updatedAt: 1,
    events: [
      {
        type: 'tool/result',
        apiKey: 'sk-top-level',
        detail: {
          api_keys: { openai: 'sk-nested' },
          headers: {
            Authorization: 'Bearer sk-header',
            'x-api-key': 'sk-anthropic',
            'content-type': 'application/json',
          },
        },
      },
    ],
  } as unknown as SessionRecord

  const safe = redactCloudSessionSecrets(record) as unknown as Record<string, unknown>
  const serialized = JSON.stringify(safe)
  assert.equal(serialized.includes('sk-top-level'), false)
  assert.equal(serialized.includes('sk-nested'), false)
  assert.equal(serialized.includes('sk-header'), false)
  assert.equal(serialized.includes('sk-anthropic'), false)
  assert.equal(serialized.includes('content-type'), true)
  assert.equal(serialized.includes('Safe sync'), true)
})

test('online ChatService isolates API keys per account via SqlDriverPort across pods with zero local disk files', async () => {
  const prevOnline = process.env.BIU_ONLINE
  const prevHome = process.env.BIU_HOME
  const prevSecret = process.env.BIU_CHAT_SECRET_KEY
  const tempHome = mkdtempSync(join(tmpdir(), 'biu-chat-multi-'))
  process.env.BIU_ONLINE = '1'
  process.env.BIU_HOME = tempHome
  process.env.BIU_CHAT_SECRET_KEY = 'shared-cloud-cluster-secret-key'
  try {
    const mockSql = createInMemoryChatSqlDriver('postgres')

    const createPod = async () => {
      const ctx = new Context()
      ctx.provide('sqlDriver')
      ctx.set('sqlDriver', mockSql.driver)
      await ctx.plugin(sessionStore, { driver: 'memory' })
      await ctx.plugin(sessions)
      await ctx.plugin(tools)
      await ctx.plugin(systemPrompt)
      await ctx.plugin(llm)
      await ctx.plugin(agentLoop)
      await ctx.plugin(agents)
      return new ChatService(ctx)
    }

    const podA = await createPod()
    const podB = await createPod()

    await runWithAccount('acct-alice', async () => {
      await podA.activateAccount()
      await podA.patch({ endpointId: 'openai', setApiKey: { openai: 'sk-alice-token-1111' } })
    })
    await runWithAccount('acct-bob', async () => {
      await podA.activateAccount()
      await podA.patch({ endpointId: 'openai', setApiKey: { openai: 'sk-bob-token-2222' } })
    })

    // Pod B reads fresh encrypted configs from shared SqlDriverPort (multi-node parity)
    await runWithAccount('acct-alice', async () => {
      await podB.activateAccount()
    })
    await runWithAccount('acct-bob', async () => {
      await podB.activateAccount()
    })

    // Concurrent reads under different account scopes must never cross-contaminate
    const aliceLlm = runWithAccount('acct-alice', () => podB.resolveLlm())
    const bobLlm = runWithAccount('acct-bob', () => podB.resolveLlm())
    assert.equal(aliceLlm.apiKey, 'sk-alice-token-1111')
    assert.equal(bobLlm.apiKey, 'sk-bob-token-2222')

    // Updates written on Pod A are immediately visible on Pod B after activateAccount()
    await runWithAccount('acct-alice', async () => {
      await podA.patch({ endpointId: 'openai', setApiKey: { openai: 'sk-alice-rotated-9999' } })
      await podB.activateAccount()
      assert.equal(podB.resolveLlm().apiKey, 'sk-alice-rotated-9999')
    })

    // Outside any account scope in cloud mode, must never fall back to last activeAccountId
    const unscopedLlm = podA.resolveLlm()
    assert.equal(unscopedLlm.apiKey, '')

    const aliceView = runWithAccount('acct-alice', () => podB.publicView())
    assert.equal(aliceView.acceptsApiKeys, true)
    assert.equal(aliceView.secretsLocalOnly, false)

    // Persisted SQL row for Alice must store encryptedApiKeys (never plaintext key)
    const aliceRow = mockSql.rows.get('acct-alice')
    assert.ok(aliceRow, 'expected acct-alice row in account_chat_configs')
    assert.equal(aliceRow.config_json.includes('sk-alice-rotated-9999'), false)
    assert.equal(aliceRow.config_json.includes('sk-alice-token-1111'), false)
    assert.match(aliceRow.config_json, /enc:v1:/)

    // ZERO local disk files created in cloud mode (.chat-secret-key or chat-config/*.json)
    assert.equal(existsSync(join(tempHome, '.biu', '.chat-secret-key')), false)
    assert.equal(existsSync(join(tempHome, '.biu', 'chat-config')), false)
    assert.equal(existsSync(join(tempHome, '.biu', 'chat-config.json')), false)
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    if (prevSecret === undefined) delete process.env.BIU_CHAT_SECRET_KEY
    else process.env.BIU_CHAT_SECRET_KEY = prevSecret
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('cloud chat secret key fails closed in non-test cloud mode and never writes .chat-secret-key in cloud test mode', async () => {
  assert.throws(
    () => assertChatSecretKeyConfigured({}, { hostMode: 'cloud' }),
    /BIU_CHAT_SECRET_KEY or BIU_SECRET_KEY is required in cloud mode/,
  )
  assert.equal(assertChatSecretKeyConfigured({ BIU_CHAT_SECRET_KEY: 'k1' }, { hostMode: 'cloud' }), 'k1')
  assert.equal(assertChatSecretKeyConfigured({ BIU_SECRET_KEY: 'k2' }, { hostMode: 'cloud' }), 'k2')
  assert.equal(assertChatSecretKeyConfigured({ VITEST: 'true' }, { hostMode: 'cloud' }), null)
  assert.equal(assertChatSecretKeyConfigured({ NODE_ENV: 'test' }, { hostMode: 'cloud' }), null)
  assert.equal(assertChatSecretKeyConfigured({}, { hostMode: 'desktop' }), null)

  const prevOnline = process.env.BIU_ONLINE
  const prevHome = process.env.BIU_HOME
  const prevChatSecret = process.env.BIU_CHAT_SECRET_KEY
  const prevSecret = process.env.BIU_SECRET_KEY
  const prevVitest = process.env.VITEST
  const prevNodeEnv = process.env.NODE_ENV
  const tempHome = mkdtempSync(join(tmpdir(), 'biu-chat-failclosed-'))
  process.env.BIU_ONLINE = '1'
  process.env.BIU_HOME = tempHome
  delete process.env.BIU_CHAT_SECRET_KEY
  delete process.env.BIU_SECRET_KEY
  try {
    // Cloud test mode: uses in-memory ephemeral key and writes ZERO local disk files
    const keyInTest = await ensureMasterSecretKey(tempHome)
    assert.equal(keyInTest.length, 32)
    assert.equal(existsSync(join(tempHome, '.biu', '.chat-secret-key')), false)

    // Non-test cloud mode without BIU_CHAT_SECRET_KEY/BIU_SECRET_KEY: fails closed
    delete process.env.VITEST
    process.env.NODE_ENV = 'production'
    await assert.rejects(
      () => ensureMasterSecretKey(tempHome),
      /BIU_CHAT_SECRET_KEY or BIU_SECRET_KEY is required in cloud mode/,
    )
    assert.throws(
      () => encryptChatSecret('sk-must-fail-closed', tempHome),
      /BIU_CHAT_SECRET_KEY or BIU_SECRET_KEY is required in cloud mode/,
    )
    assert.equal(existsSync(join(tempHome, '.biu', '.chat-secret-key')), false)
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    if (prevChatSecret === undefined) delete process.env.BIU_CHAT_SECRET_KEY
    else process.env.BIU_CHAT_SECRET_KEY = prevChatSecret
    if (prevSecret === undefined) delete process.env.BIU_SECRET_KEY
    else process.env.BIU_SECRET_KEY = prevSecret
    if (prevVitest === undefined) delete process.env.VITEST
    else process.env.VITEST = prevVitest
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevNodeEnv
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('cloud writePersistedAsync fails closed without SqlDriverPort; desktop mode stays backward-compatible with legacy JSON', async () => {
  const prevOnline = process.env.BIU_ONLINE
  const prevHome = process.env.BIU_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'biu-chat-compat-'))
  process.env.BIU_HOME = tempHome
  try {
    // Cloud mode without sqlDriver refuses to write local disk
    process.env.BIU_ONLINE = '1'
    await assert.rejects(
      () => writePersistedAsync({ endpointId: 'openai', provider: 'openai', apiKeys: {}, baseUrls: {}, customEndpoints: [], customModels: [], blockedEndpoints: [], model: 'gpt-4o', systemPrompt: '', agentMode: 'standard', extraTools: [], thinking: 'disabled', reasoningEffort: 'max', contextWindow: '200k', speed: 'slow', modelPrefs: {} }, 'acct-x'),
      /SqlDriverPort is required/,
    )
    assert.equal(existsSync(join(tempHome, '.biu', 'chat-config')), false)

    // Desktop mode reads legacy .biu/chat-config.json and auto-migrates it into SQL when sqlDriver is present
    delete process.env.BIU_ONLINE
    mkdirSync(join(tempHome, '.biu'), { recursive: true })
    writeFileSync(
      join(tempHome, '.biu', 'chat-config.json'),
      JSON.stringify({ endpointId: 'openai', provider: 'openai', model: 'gpt-4o-mini', apiKeys: { openai: 'sk-desktop-legacy' } }),
      'utf8',
    )
    const mockSqlite = createInMemoryChatSqlDriver('sqlite')
    const loaded = await readPersistedAsync('', mockSqlite.driver)
    assert.equal(loaded?.model, 'gpt-4o-mini')
    assert.equal(loaded?.apiKeys?.openai, 'sk-desktop-legacy')
    assert.ok(mockSqlite.rows.has(''), 'legacy desktop config should auto-migrate into account_chat_configs')
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevHome === undefined) delete process.env.BIU_HOME
    else process.env.BIU_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})
