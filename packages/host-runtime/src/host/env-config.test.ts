import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  DEFAULT_EXEC_SANDBOX_MAX_QUEUE,
  DEFAULT_EXEC_SANDBOX_QUEUE_TIMEOUT_MS,
  DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES,
  DEFAULT_EXEC_SHELL_MAX_TIMEOUT_MS,
  DEFAULT_OBS_N_PLUS_ONE_SQL,
  DEFAULT_OBS_SLOW_REQ_MS,
  DEFAULT_OBS_SLOW_SQL_MS,
  DEFAULT_OBS_STALL_MS,
  DEFAULT_WORKER_METRICS_HOST,
  DEFAULT_WS_MAX_PER_ACCOUNT,
  MIN_EXEC_SANDBOX_TMPFS_SIZE_BYTES,
  getExecEnvConfig,
  getHttpEnvConfig,
  getObservabilityEnvConfig,
  getWebEnvConfig,
  parseCorsOrigins,
  parseHttpLogLevel,
  parseSandboxDriver,
  parseSandboxTmpfsSizeBytes,
  parseWorkerMetricsPortValue,
} from './index.ts'

describe('env-config: getHttpEnvConfig', () => {
  test('returns expected defaults when env is empty', () => {
    const cfg = getHttpEnvConfig({})
    assert.deepEqual(cfg, {
      publicDir: '',
      portFallback: false,
      metricsToken: '',
      corsOriginsRaw: '',
      corsOrigins: [],
      wsMaxPerAccount: DEFAULT_WS_MAX_PER_ACCOUNT,
      httpMaxBodyBytes: null,
      s3PresignRedirect: false,
      logLevel: 'info',
    })
  })

  test('parses valid values, trims strings, and normalizes booleans/log level/CORS origins', () => {
    const cfg = getHttpEnvConfig({
      BIU_PUBLIC_DIR: '  /srv/public  ',
      BIU_PORT_FALLBACK: '1',
      BIU_METRICS_TOKEN: '  secret-token-123  ',
      BIU_CORS_ORIGINS: ' https://app.biu.dev/ , http://localhost:5174/// , ',
      BIU_WS_MAX_PER_ACCOUNT: '42',
      BIU_HTTP_MAX_BODY_BYTES: '1048576',
      BIU_S3_PRESIGN_REDIRECT: '1',
      BIU_LOG_LEVEL: '  DEBUG ',
    })
    assert.deepEqual(cfg, {
      publicDir: '/srv/public',
      portFallback: true,
      metricsToken: 'secret-token-123',
      corsOriginsRaw: 'https://app.biu.dev/ , http://localhost:5174/// ,',
      corsOrigins: ['https://app.biu.dev', 'http://localhost:5174'],
      wsMaxPerAccount: 42,
      httpMaxBodyBytes: 1048576,
      s3PresignRedirect: true,
      logLevel: 'debug',
    })
  })

  test('rejects invalid numeric, boolean, and log level values', () => {
    const cfg = getHttpEnvConfig({
      BIU_PORT_FALLBACK: 'true',
      BIU_S3_PRESIGN_REDIRECT: 'yes',
      BIU_WS_MAX_PER_ACCOUNT: '-5',
      BIU_HTTP_MAX_BODY_BYTES: '12.5',
      BIU_LOG_LEVEL: 'verbose',
    })
    assert.equal(cfg.portFallback, false)
    assert.equal(cfg.s3PresignRedirect, false)
    assert.equal(cfg.wsMaxPerAccount, DEFAULT_WS_MAX_PER_ACCOUNT)
    assert.equal(cfg.httpMaxBodyBytes, null)
    assert.equal(cfg.logLevel, 'info')

    assert.equal(getHttpEnvConfig({ BIU_WS_MAX_PER_ACCOUNT: '0' }).wsMaxPerAccount, DEFAULT_WS_MAX_PER_ACCOUNT)
    assert.equal(getHttpEnvConfig({ BIU_WS_MAX_PER_ACCOUNT: '3.14' }).wsMaxPerAccount, DEFAULT_WS_MAX_PER_ACCOUNT)
    assert.equal(getHttpEnvConfig({ BIU_HTTP_MAX_BODY_BYTES: '0' }).httpMaxBodyBytes, null)
    assert.equal(getHttpEnvConfig({ BIU_HTTP_MAX_BODY_BYTES: 'abc' }).httpMaxBodyBytes, null)
    assert.equal(parseHttpLogLevel('warn'), 'warn')
    assert.equal(parseHttpLogLevel('ERROR'), 'error')
    assert.deepEqual(parseCorsOrigins('   '), [])
  })
})

describe('env-config: getObservabilityEnvConfig', () => {
  test('returns expected defaults when env is empty', () => {
    const cfg = getObservabilityEnvConfig({})
    assert.deepEqual(cfg, {
      workerMetricsHost: DEFAULT_WORKER_METRICS_HOST,
      workerMetricsPort: null,
      metricsToken: '',
      slowReqMs: DEFAULT_OBS_SLOW_REQ_MS,
      nPlusOneSql: DEFAULT_OBS_N_PLUS_ONE_SQL,
      stallMs: DEFAULT_OBS_STALL_MS,
      slowSqlMs: DEFAULT_OBS_SLOW_SQL_MS,
    })
  })

  test('parses valid values including 0ms thresholds and floored nPlusOneSql', () => {
    const cfg = getObservabilityEnvConfig({
      BIU_WORKER_METRICS_HOST: ' 0.0.0.0 ',
      BIU_WORKER_METRICS_PORT: ' 9100 ',
      BIU_METRICS_TOKEN: ' prom-secret ',
      BIU_OBS_SLOW_REQ_MS: '0',
      BIU_OBS_N_PLUS_ONE_SQL: '12.9',
      BIU_OBS_STALL_MS: '45.5',
      BIU_OBS_SLOW_SQL_MS: '0',
    })
    assert.deepEqual(cfg, {
      workerMetricsHost: '0.0.0.0',
      workerMetricsPort: 9100,
      metricsToken: 'prom-secret',
      slowReqMs: 0,
      nPlusOneSql: 12,
      stallMs: 45.5,
      slowSqlMs: 0,
    })
  })

  test('falls back on blank, out-of-range, and non-numeric values', () => {
    const cfg = getObservabilityEnvConfig({
      BIU_WORKER_METRICS_HOST: '   ',
      BIU_WORKER_METRICS_PORT: '70000',
      BIU_OBS_SLOW_REQ_MS: '-1',
      BIU_OBS_N_PLUS_ONE_SQL: '0',
      BIU_OBS_STALL_MS: '0',
      BIU_OBS_SLOW_SQL_MS: '   ',
    })
    assert.equal(cfg.workerMetricsHost, DEFAULT_WORKER_METRICS_HOST)
    assert.equal(cfg.workerMetricsPort, null)
    assert.equal(cfg.slowReqMs, DEFAULT_OBS_SLOW_REQ_MS)
    assert.equal(cfg.nPlusOneSql, DEFAULT_OBS_N_PLUS_ONE_SQL)
    assert.equal(cfg.stallMs, DEFAULT_OBS_STALL_MS)
    assert.equal(cfg.slowSqlMs, DEFAULT_OBS_SLOW_SQL_MS)

    assert.equal(parseWorkerMetricsPortValue('0'), null)
    assert.equal(parseWorkerMetricsPortValue('1'), 1)
    assert.equal(parseWorkerMetricsPortValue('65535'), 65535)
    assert.equal(parseWorkerMetricsPortValue('65536'), null)
    assert.equal(parseWorkerMetricsPortValue('9100.5'), null)
    assert.equal(parseWorkerMetricsPortValue(''), null)
  })
})

describe('env-config: getExecEnvConfig', () => {
  test('returns expected defaults when env is empty', () => {
    const cfg = getExecEnvConfig({})
    assert.deepEqual(cfg, {
      sandboxMaxConcurrency: null,
      sandboxTenantConcurrency: null,
      sandboxMaxQueue: DEFAULT_EXEC_SANDBOX_MAX_QUEUE,
      sandboxQueueTimeoutMs: DEFAULT_EXEC_SANDBOX_QUEUE_TIMEOUT_MS,
      sandboxTmpfsSizeBytes: DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES,
      sandboxAllowNetwork: false,
      sandboxDriver: null,
      shellMaxTimeoutMs: DEFAULT_EXEC_SHELL_MAX_TIMEOUT_MS,
    })
  })

  test('parses valid overrides, tmpfs units, and driver normalization', () => {
    const cfg = getExecEnvConfig({
      BIU_SANDBOX_MAX_CONCURRENCY: '12',
      BIU_SANDBOX_TENANT_CONCURRENCY: '4',
      BIU_SANDBOX_MAX_QUEUE: '128',
      BIU_SANDBOX_QUEUE_TIMEOUT_MS: '45000',
      BIU_SANDBOX_TMPFS_SIZE: '512MiB',
      BIU_SANDBOX_NET: '1',
      BIU_SANDBOX_DRIVER: ' BWRAP ',
      BIU_SHELL_MAX_TIMEOUT_MS: '120000',
    })
    assert.deepEqual(cfg, {
      sandboxMaxConcurrency: 12,
      sandboxTenantConcurrency: 4,
      sandboxMaxQueue: 128,
      sandboxQueueTimeoutMs: 45000,
      sandboxTmpfsSizeBytes: 512 * 1024 * 1024,
      sandboxAllowNetwork: true,
      sandboxDriver: 'bwrap',
      shellMaxTimeoutMs: 120000,
    })
  })

  test('clamps tmpfs size to minimum 1 MiB and rejects invalid values', () => {
    assert.equal(parseSandboxTmpfsSizeBytes(512), MIN_EXEC_SANDBOX_TMPFS_SIZE_BYTES)
    assert.equal(parseSandboxTmpfsSizeBytes('100k'), MIN_EXEC_SANDBOX_TMPFS_SIZE_BYTES)
    assert.equal(parseSandboxTmpfsSizeBytes('2gb'), 2 * 1024 * 1024 * 1024)
    assert.equal(parseSandboxTmpfsSizeBytes('4096kb'), 4096 * 1024)
    assert.equal(parseSandboxTmpfsSizeBytes('2097152'), 2 * 1024 * 1024)
    assert.equal(parseSandboxTmpfsSizeBytes('invalid'), DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES)
    assert.equal(parseSandboxTmpfsSizeBytes(0), DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES)
    assert.equal(parseSandboxTmpfsSizeBytes(-10), DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES)

    assert.equal(parseSandboxDriver('sandbox-exec'), 'sandbox-exec')
    assert.equal(parseSandboxDriver('CONTAINER'), 'container')
    assert.equal(parseSandboxDriver('env-only'), 'env-only')
    assert.equal(parseSandboxDriver('none'), 'none')
    assert.equal(parseSandboxDriver('docker'), null)

    const invalid = getExecEnvConfig({
      BIU_SANDBOX_MAX_CONCURRENCY: '0',
      BIU_SANDBOX_TENANT_CONCURRENCY: '1.5',
      BIU_SANDBOX_MAX_QUEUE: '-1',
      BIU_SANDBOX_QUEUE_TIMEOUT_MS: 'abc',
      BIU_SANDBOX_NET: 'true',
      BIU_SANDBOX_DRIVER: 'unknown',
      BIU_SHELL_MAX_TIMEOUT_MS: '0',
    })
    assert.equal(invalid.sandboxMaxConcurrency, null)
    assert.equal(invalid.sandboxTenantConcurrency, null)
    assert.equal(invalid.sandboxMaxQueue, DEFAULT_EXEC_SANDBOX_MAX_QUEUE)
    assert.equal(invalid.sandboxQueueTimeoutMs, DEFAULT_EXEC_SANDBOX_QUEUE_TIMEOUT_MS)
    assert.equal(invalid.sandboxAllowNetwork, false)
    assert.equal(invalid.sandboxDriver, null)
    assert.equal(invalid.shellMaxTimeoutMs, DEFAULT_EXEC_SHELL_MAX_TIMEOUT_MS)
  })
})

describe('env-config: getWebEnvConfig', () => {
  test('returns defaults and parses overrides', () => {
    assert.deepEqual(getWebEnvConfig({}), {
      searchProvider: '',
      fetchProvider: '',
      tenantConcurrency: null,
    })

    assert.deepEqual(
      getWebEnvConfig({
        BIU_WEB_SEARCH_PROVIDER: ' tavily ',
        BIU_WEB_FETCH_PROVIDER: ' jina ',
        BIU_WEB_TENANT_CONCURRENCY: '8',
      }),
      {
        searchProvider: 'tavily',
        fetchProvider: 'jina',
        tenantConcurrency: 8,
      },
    )

    assert.equal(getWebEnvConfig({ BIU_WEB_TENANT_CONCURRENCY: '0' }).tenantConcurrency, null)
    assert.equal(getWebEnvConfig({ BIU_WEB_TENANT_CONCURRENCY: '2.5' }).tenantConcurrency, null)
  })
})

describe('env-config: lazy process.env reads', () => {
  test('reads live process.env mutations dynamically on every call', () => {
    const keys = [
      'BIU_LOG_LEVEL',
      'BIU_OBS_SLOW_SQL_MS',
      'BIU_SANDBOX_NET',
      'BIU_WEB_SEARCH_PROVIDER',
    ] as const
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))

    try {
      delete process.env.BIU_LOG_LEVEL
      delete process.env.BIU_OBS_SLOW_SQL_MS
      delete process.env.BIU_SANDBOX_NET
      delete process.env.BIU_WEB_SEARCH_PROVIDER

      assert.equal(getHttpEnvConfig().logLevel, 'info')
      assert.equal(getObservabilityEnvConfig().slowSqlMs, DEFAULT_OBS_SLOW_SQL_MS)
      assert.equal(getExecEnvConfig().sandboxAllowNetwork, false)
      assert.equal(getWebEnvConfig().searchProvider, '')

      process.env.BIU_LOG_LEVEL = 'debug'
      process.env.BIU_OBS_SLOW_SQL_MS = '75'
      process.env.BIU_SANDBOX_NET = '1'
      process.env.BIU_WEB_SEARCH_PROVIDER = 'brave'

      assert.equal(getHttpEnvConfig().logLevel, 'debug')
      assert.equal(getObservabilityEnvConfig().slowSqlMs, 75)
      assert.equal(getExecEnvConfig().sandboxAllowNetwork, true)
      assert.equal(getWebEnvConfig().searchProvider, 'brave')
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  })
})
