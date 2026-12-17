import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  DEFAULT_AGENT_IDLE_TTL_MS,
  DEFAULT_AGENT_MAX_HOPS,
  DEFAULT_AGENT_MAX_INBOX,
  DEFAULT_AGENT_MAX_LIVES,
  DEFAULT_AGENT_MAX_REPEAT_FAILURES,
  DEFAULT_AGENT_SEND_TIMEOUT_MS,
  DEFAULT_EXEC_JOBS_HISTORY_TTL_MS,
  DEFAULT_EXEC_JOBS_MAX_GLOBAL_RETAINED,
  DEFAULT_EXEC_JOBS_MAX_GLOBAL_RUNNING,
  DEFAULT_EXEC_JOBS_MAX_TENANT_RETAINED,
  DEFAULT_EXEC_JOBS_MAX_TENANT_RUNNING,
  DEFAULT_EXEC_JOBS_PRUNE_INTERVAL_MS,
  DEFAULT_EXEC_SANDBOX_MAX_CPU_SEC,
  DEFAULT_EXEC_SANDBOX_MAX_MEM_MB,
  DEFAULT_EXEC_SANDBOX_MAX_NOFILE,
  DEFAULT_EXEC_SANDBOX_MAX_PROCS,
  DEFAULT_EXEC_SANDBOX_MAX_QUEUE,
  DEFAULT_EXEC_SANDBOX_QUEUE_TIMEOUT_MS,
  DEFAULT_EXEC_SANDBOX_TMPFS_SIZE_BYTES,
  DEFAULT_EXEC_SHELL_MAX_TIMEOUT_MS,
  DEFAULT_HTTP_HEADERS_TIMEOUT_MS,
  DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_HTTP_REQUEST_TIMEOUT_MS,
  DEFAULT_HTTP_SHUTDOWN_GRACE_MS,
  DEFAULT_HTTP_SHUTDOWN_GRACE_TEST_MS,
  DEFAULT_LSP_RPC_TIMEOUT_MS,
  DEFAULT_MCP_IDLE_SWEEP_MS,
  DEFAULT_MCP_IDLE_TIMEOUT_MS,
  DEFAULT_MCP_MAX_GLOBAL_CONNECTIONS,
  DEFAULT_MCP_MAX_TENANT_CONNECTIONS,
  DEFAULT_MCP_TIMEOUT_MS,
  DEFAULT_OBS_N_PLUS_ONE_SQL,
  DEFAULT_OBS_SLOW_REQ_MS,
  DEFAULT_OBS_SLOW_SQL_MS,
  DEFAULT_OBS_STALL_MS,
  DEFAULT_PLUGIN_WORKER_BOOT_TIMEOUT_MS,
  DEFAULT_PLUGIN_WORKER_MAX_OLD_GEN_MB,
  DEFAULT_PLUGIN_WORKER_RPC_TIMEOUT_MS,
  DEFAULT_SESSION_CACHE_MAX,
  DEFAULT_SESSION_CACHE_MAX_BYTES,
  DEFAULT_SESSION_SUMMARY_CACHE_MAX,
  DEFAULT_STORAGE_DATA_DIR_REVALIDATE_MS,
  DEFAULT_SUBAGENT_MAX_DEPTH,
  DEFAULT_SUBAGENT_MAX_GLOBAL,
  DEFAULT_SUBAGENT_MAX_PER_PARENT,
  DEFAULT_TOOL_CONCURRENCY,
  DEFAULT_WEB_IMAGE_MAX_BYTES,
  DEFAULT_WEB_IMAGE_TTL_MS,
  DEFAULT_WEB_MAX_CONCURRENCY,
  DEFAULT_WEB_MAX_QUEUE,
  DEFAULT_WEB_MAX_RESPONSE_BYTES,
  DEFAULT_WEB_QUEUE_TIMEOUT_MS,
  DEFAULT_WORKER_METRICS_HOST,
  DEFAULT_WS_MAX_PER_ACCOUNT,
  MAX_AGENT_HOPS,
  MAX_TOOL_CONCURRENCY,
  MIN_EXEC_SANDBOX_TMPFS_SIZE_BYTES,
  getExecEnvConfig,
  getHttpEnvConfig,
  getLspEnvConfig,
  getMcpEnvConfig,
  getObservabilityEnvConfig,
  getPluginEnvConfig,
  getSessionsEnvConfig,
  getSkillsEnvConfig,
  getStorageEnvConfig,
  getWebEnvConfig,
  parseCorsOrigins,
  parseHttpLogLevel,
  parsePluginIsolationMode,
  parseSandboxDriver,
  parseSandboxTmpfsSizeBytes,
  parseWorkerMetricsPortValue,
  syncMcpTokenEnvIfSet,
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
      keepAliveTimeoutMs: DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS,
      headersTimeoutMs: DEFAULT_HTTP_HEADERS_TIMEOUT_MS,
      requestTimeoutMs: DEFAULT_HTTP_REQUEST_TIMEOUT_MS,
      shutdownGraceMs: DEFAULT_HTTP_SHUTDOWN_GRACE_MS,
      assetSignSecret: '',
    })
    assert.equal(getHttpEnvConfig({ VITEST: 'true' }).shutdownGraceMs, DEFAULT_HTTP_SHUTDOWN_GRACE_TEST_MS)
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
      BIU_HTTP_KEEP_ALIVE_TIMEOUT_MS: '80000',
      BIU_HTTP_HEADERS_TIMEOUT_MS: '90000',
      BIU_HTTP_REQUEST_TIMEOUT_MS: '180000',
      BIU_HTTP_SHUTDOWN_GRACE_MS: '0',
      BIU_ASSET_SIGN_SECRET: '  asset-secret-xyz  ',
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
      keepAliveTimeoutMs: 80000,
      headersTimeoutMs: 90000,
      requestTimeoutMs: 180000,
      shutdownGraceMs: 0,
      assetSignSecret: 'asset-secret-xyz',
    })
  })

  test('rejects invalid numeric, boolean, and log level values', () => {
    const cfg = getHttpEnvConfig({
      BIU_PORT_FALLBACK: 'true',
      BIU_S3_PRESIGN_REDIRECT: 'yes',
      BIU_WS_MAX_PER_ACCOUNT: '-5',
      BIU_HTTP_MAX_BODY_BYTES: '12.5',
      BIU_LOG_LEVEL: 'verbose',
      BIU_HTTP_KEEP_ALIVE_TIMEOUT_MS: '0',
      BIU_HTTP_HEADERS_TIMEOUT_MS: '-1',
      BIU_HTTP_REQUEST_TIMEOUT_MS: '12.5',
      BIU_HTTP_SHUTDOWN_GRACE_MS: '-10',
    })
    assert.equal(cfg.portFallback, false)
    assert.equal(cfg.s3PresignRedirect, false)
    assert.equal(cfg.wsMaxPerAccount, DEFAULT_WS_MAX_PER_ACCOUNT)
    assert.equal(cfg.httpMaxBodyBytes, null)
    assert.equal(cfg.logLevel, 'info')
    assert.equal(cfg.keepAliveTimeoutMs, DEFAULT_HTTP_KEEP_ALIVE_TIMEOUT_MS)
    assert.equal(cfg.headersTimeoutMs, DEFAULT_HTTP_HEADERS_TIMEOUT_MS)
    assert.equal(cfg.requestTimeoutMs, DEFAULT_HTTP_REQUEST_TIMEOUT_MS)
    assert.equal(cfg.shutdownGraceMs, DEFAULT_HTTP_SHUTDOWN_GRACE_MS)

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
      fetchInstrumentation: null,
    })
  })

  test('parses valid values including 0ms thresholds, floored nPlusOneSql, and BIU_OBS_FETCH tri-state', () => {
    const cfg = getObservabilityEnvConfig({
      BIU_WORKER_METRICS_HOST: ' 0.0.0.0 ',
      BIU_WORKER_METRICS_PORT: ' 9100 ',
      BIU_METRICS_TOKEN: ' prom-secret ',
      BIU_OBS_SLOW_REQ_MS: '0',
      BIU_OBS_N_PLUS_ONE_SQL: '12.9',
      BIU_OBS_STALL_MS: '45.5',
      BIU_OBS_SLOW_SQL_MS: '0',
      BIU_OBS_FETCH: ' TRUE ',
    })
    assert.deepEqual(cfg, {
      workerMetricsHost: '0.0.0.0',
      workerMetricsPort: 9100,
      metricsToken: 'prom-secret',
      slowReqMs: 0,
      nPlusOneSql: 12,
      stallMs: 45.5,
      slowSqlMs: 0,
      fetchInstrumentation: true,
    })
    assert.equal(getObservabilityEnvConfig({ BIU_OBS_FETCH: '0' }).fetchInstrumentation, false)
    assert.equal(getObservabilityEnvConfig({ BIU_OBS_FETCH: 'off' }).fetchInstrumentation, false)
    assert.equal(getObservabilityEnvConfig({ BIU_OBS_FETCH: 'on' }).fetchInstrumentation, true)
    assert.equal(getObservabilityEnvConfig({ BIU_OBS_FETCH: 'maybe' }).fetchInstrumentation, null)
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
      sandboxLimitsEnabled: true,
      sandboxMaxMemMb: DEFAULT_EXEC_SANDBOX_MAX_MEM_MB,
      sandboxMaxProcs: DEFAULT_EXEC_SANDBOX_MAX_PROCS,
      sandboxMaxNofile: DEFAULT_EXEC_SANDBOX_MAX_NOFILE,
      sandboxMaxCpuSec: DEFAULT_EXEC_SANDBOX_MAX_CPU_SEC,
      shellMaxTimeoutMs: DEFAULT_EXEC_SHELL_MAX_TIMEOUT_MS,
      shellBin: '',
      jobsHistoryTtlMs: DEFAULT_EXEC_JOBS_HISTORY_TTL_MS,
      jobsPruneIntervalMs: DEFAULT_EXEC_JOBS_PRUNE_INTERVAL_MS,
      jobsMaxTenantRunning: DEFAULT_EXEC_JOBS_MAX_TENANT_RUNNING,
      jobsMaxGlobalRunning: DEFAULT_EXEC_JOBS_MAX_GLOBAL_RUNNING,
      jobsMaxTenantRetained: DEFAULT_EXEC_JOBS_MAX_TENANT_RETAINED,
      jobsMaxGlobalRetained: DEFAULT_EXEC_JOBS_MAX_GLOBAL_RETAINED,
    })
  })

  test('parses valid overrides, tmpfs units, sandbox limits, shell bin, and jobs limits', () => {
    const cfg = getExecEnvConfig({
      BIU_SANDBOX_MAX_CONCURRENCY: '12',
      BIU_SANDBOX_TENANT_CONCURRENCY: '4',
      BIU_SANDBOX_MAX_QUEUE: '128',
      BIU_SANDBOX_QUEUE_TIMEOUT_MS: '45000',
      BIU_SANDBOX_TMPFS_SIZE: '512MiB',
      BIU_SANDBOX_NET: '1',
      BIU_SANDBOX_DRIVER: ' BWRAP ',
      BIU_SANDBOX_LIMITS: 'off',
      BIU_SANDBOX_MAX_MEM_MB: '2048.9',
      BIU_SANDBOX_MAX_PROCS: '0',
      BIU_SANDBOX_MAX_NOFILE: '512',
      BIU_SANDBOX_MAX_CPU_SEC: '60',
      BIU_SHELL_MAX_TIMEOUT_MS: '120000',
      BIU_SHELL: ' /custom/bash ',
      BIU_JOBS_HISTORY_TTL_MS: '300000',
      BIU_JOBS_PRUNE_INTERVAL_MS: '15000',
      BIU_JOBS_MAX_TENANT_RUNNING: '8',
      BIU_JOBS_MAX_GLOBAL_RUNNING: '64',
      BIU_JOBS_MAX_TENANT_RETAINED: '40',
      BIU_JOBS_MAX_GLOBAL_RETAINED: '400',
    })
    assert.deepEqual(cfg, {
      sandboxMaxConcurrency: 12,
      sandboxTenantConcurrency: 4,
      sandboxMaxQueue: 128,
      sandboxQueueTimeoutMs: 45000,
      sandboxTmpfsSizeBytes: 512 * 1024 * 1024,
      sandboxAllowNetwork: true,
      sandboxDriver: 'bwrap',
      sandboxLimitsEnabled: false,
      sandboxMaxMemMb: 2048,
      sandboxMaxProcs: 0,
      sandboxMaxNofile: 512,
      sandboxMaxCpuSec: 60,
      shellMaxTimeoutMs: 120000,
      shellBin: '/custom/bash',
      jobsHistoryTtlMs: 300000,
      jobsPruneIntervalMs: 15000,
      jobsMaxTenantRunning: 8,
      jobsMaxGlobalRunning: 64,
      jobsMaxTenantRetained: 40,
      jobsMaxGlobalRetained: 400,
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
      BIU_SANDBOX_MAX_MEM_MB: '-5',
      BIU_SANDBOX_MAX_PROCS: 'abc',
      BIU_SANDBOX_MAX_NOFILE: '   ',
      BIU_SANDBOX_MAX_CPU_SEC: '-1',
      BIU_SHELL_MAX_TIMEOUT_MS: '0',
      BIU_JOBS_MAX_GLOBAL_RUNNING: '0',
    })
    assert.equal(invalid.sandboxMaxConcurrency, null)
    assert.equal(invalid.sandboxTenantConcurrency, null)
    assert.equal(invalid.sandboxMaxQueue, DEFAULT_EXEC_SANDBOX_MAX_QUEUE)
    assert.equal(invalid.sandboxQueueTimeoutMs, DEFAULT_EXEC_SANDBOX_QUEUE_TIMEOUT_MS)
    assert.equal(invalid.sandboxAllowNetwork, false)
    assert.equal(invalid.sandboxDriver, null)
    assert.equal(invalid.sandboxLimitsEnabled, true)
    assert.equal(invalid.sandboxMaxMemMb, DEFAULT_EXEC_SANDBOX_MAX_MEM_MB)
    assert.equal(invalid.sandboxMaxProcs, DEFAULT_EXEC_SANDBOX_MAX_PROCS)
    assert.equal(invalid.sandboxMaxNofile, DEFAULT_EXEC_SANDBOX_MAX_NOFILE)
    assert.equal(invalid.sandboxMaxCpuSec, DEFAULT_EXEC_SANDBOX_MAX_CPU_SEC)
    assert.equal(invalid.shellMaxTimeoutMs, DEFAULT_EXEC_SHELL_MAX_TIMEOUT_MS)
    assert.equal(invalid.jobsMaxGlobalRunning, DEFAULT_EXEC_JOBS_MAX_GLOBAL_RUNNING)
  })
})

describe('env-config: getWebEnvConfig', () => {
  test('returns defaults and parses overrides', () => {
    assert.deepEqual(getWebEnvConfig({}), {
      searchProvider: '',
      fetchProvider: '',
      tenantConcurrency: null,
      maxConcurrency: DEFAULT_WEB_MAX_CONCURRENCY,
      maxQueue: DEFAULT_WEB_MAX_QUEUE,
      queueTimeoutMs: DEFAULT_WEB_QUEUE_TIMEOUT_MS,
      maxResponseBytes: DEFAULT_WEB_MAX_RESPONSE_BYTES,
      imageTtlMs: DEFAULT_WEB_IMAGE_TTL_MS,
      imageMaxBytes: DEFAULT_WEB_IMAGE_MAX_BYTES,
    })

    assert.deepEqual(
      getWebEnvConfig({
        BIU_WEB_SEARCH_PROVIDER: ' tavily ',
        BIU_WEB_FETCH_PROVIDER: ' jina ',
        BIU_WEB_TENANT_CONCURRENCY: '8',
        BIU_WEB_MAX_CONCURRENCY: '32',
        BIU_WEB_MAX_QUEUE: '256',
        BIU_WEB_QUEUE_TIMEOUT_MS: '5000',
        BIU_WEB_MAX_RESPONSE_BYTES: '2097152',
        BIU_WEB_IMAGE_TTL_MS: '60000',
        BIU_WEB_IMAGE_MAX_BYTES: '4194304',
      }),
      {
        searchProvider: 'tavily',
        fetchProvider: 'jina',
        tenantConcurrency: 8,
        maxConcurrency: 32,
        maxQueue: 256,
        queueTimeoutMs: 5000,
        maxResponseBytes: 2097152,
        imageTtlMs: 60000,
        imageMaxBytes: 4194304,
      },
    )

    assert.equal(getWebEnvConfig({ BIU_WEB_TENANT_CONCURRENCY: '0' }).tenantConcurrency, null)
    assert.equal(getWebEnvConfig({ BIU_WEB_TENANT_CONCURRENCY: '2.5' }).tenantConcurrency, null)
    assert.equal(getWebEnvConfig({ BIU_WEB_IMAGE_TTL_MS: '-1' }).imageTtlMs, DEFAULT_WEB_IMAGE_TTL_MS)
    assert.equal(getWebEnvConfig({ BIU_WEB_IMAGE_MAX_BYTES: '0' }).imageMaxBytes, DEFAULT_WEB_IMAGE_MAX_BYTES)
  })
})

describe('env-config: getStorageEnvConfig', () => {
  test('returns expected defaults and parses overrides', () => {
    assert.deepEqual(getStorageEnvConfig({}), {
      dataDirRevalidateMs: DEFAULT_STORAGE_DATA_DIR_REVALIDATE_MS,
      workspaceSharding: true,
      userProfilePath: '',
      profile: '',
    })
    assert.equal(getStorageEnvConfig({ VITEST: '1' }).dataDirRevalidateMs, 0)
    assert.deepEqual(
      getStorageEnvConfig({
        VITEST: '1',
        BIU_DATA_DIR_REVALIDATE_MS: '2500',
        BIU_WORKSPACE_SHARDING: '0',
        BIU_USER_PROFILE_PATH: ' /tmp/user.json ',
        BIU_PROFILE: ' desktop ',
      }),
      {
        dataDirRevalidateMs: 2500,
        workspaceSharding: false,
        userProfilePath: '/tmp/user.json',
        profile: 'desktop',
      },
    )
    assert.equal(getStorageEnvConfig({ BIU_DATA_DIR_REVALIDATE_MS: '0' }).dataDirRevalidateMs, 0)
    assert.equal(
      getStorageEnvConfig({ BIU_DATA_DIR_REVALIDATE_MS: '-5' }).dataDirRevalidateMs,
      DEFAULT_STORAGE_DATA_DIR_REVALIDATE_MS,
    )
    assert.equal(getStorageEnvConfig({ BIU_WORKSPACE_SHARDING: '1' }).workspaceSharding, true)
  })
})

describe('env-config: getSessionsEnvConfig', () => {
  test('returns expected defaults and parses overrides with clamping', () => {
    assert.deepEqual(getSessionsEnvConfig({}), {
      agentIdleTtlMs: DEFAULT_AGENT_IDLE_TTL_MS,
      agentMaxInbox: DEFAULT_AGENT_MAX_INBOX,
      agentMaxLives: DEFAULT_AGENT_MAX_LIVES,
      agentMaxRepeatFailures: DEFAULT_AGENT_MAX_REPEAT_FAILURES,
      toolConcurrency: DEFAULT_TOOL_CONCURRENCY,
      agentMaxSteps: null,
      sessionCacheMax: DEFAULT_SESSION_CACHE_MAX,
      sessionCacheMaxBytes: DEFAULT_SESSION_CACHE_MAX_BYTES,
      sessionSummaryCacheMax: DEFAULT_SESSION_SUMMARY_CACHE_MAX,
      agentMaxHops: DEFAULT_AGENT_MAX_HOPS,
      agentSendTimeoutMs: DEFAULT_AGENT_SEND_TIMEOUT_MS,
      subagentMaxDepth: DEFAULT_SUBAGENT_MAX_DEPTH,
      subagentMaxPerParent: DEFAULT_SUBAGENT_MAX_PER_PARENT,
      subagentMaxGlobal: DEFAULT_SUBAGENT_MAX_GLOBAL,
    })

    assert.deepEqual(
      getSessionsEnvConfig({
        BIU_AGENT_IDLE_TTL_MS: '60000',
        BIU_AGENT_MAX_INBOX: '16',
        BIU_AGENT_MAX_LIVES: '64',
        BIU_AGENT_MAX_REPEAT_FAILURES: '0',
        BIU_TOOL_CONCURRENCY: '99',
        BIU_AGENT_MAX_STEPS: '50.8',
        BIU_SESSION_CACHE_MAX: '128',
        BIU_SESSION_CACHE_MAX_BYTES: '1048576.9',
        BIU_SESSION_SUMMARY_CACHE_MAX: '512',
        BIU_AGENT_MAX_HOPS: '99',
        BIU_AGENT_SEND_TIMEOUT_MS: '0',
        BIU_SUBAGENT_MAX_DEPTH: '5',
        BIU_SUBAGENT_MAX_PER_PARENT: '6',
        BIU_SUBAGENT_MAX_GLOBAL: '24',
      }),
      {
        agentIdleTtlMs: 60000,
        agentMaxInbox: 16,
        agentMaxLives: 64,
        agentMaxRepeatFailures: 0,
        toolConcurrency: MAX_TOOL_CONCURRENCY,
        agentMaxSteps: 50,
        sessionCacheMax: 128,
        sessionCacheMaxBytes: 1048576,
        sessionSummaryCacheMax: 512,
        agentMaxHops: MAX_AGENT_HOPS,
        agentSendTimeoutMs: 0,
        subagentMaxDepth: 5,
        subagentMaxPerParent: 6,
        subagentMaxGlobal: 24,
      },
    )

    assert.equal(getSessionsEnvConfig({ BIU_AGENT_MAX_STEPS: 'infinity' }).agentMaxSteps, Number.POSITIVE_INFINITY)
    assert.equal(getSessionsEnvConfig({ BIU_AGENT_MAX_STEPS: 'UNLIMITED' }).agentMaxSteps, Number.POSITIVE_INFINITY)
    assert.equal(getSessionsEnvConfig({ BIU_AGENT_MAX_STEPS: '-1' }).agentMaxSteps, null)
    assert.equal(
      getSessionsEnvConfig({ BIU_AGENT_MAX_REPEAT_FAILURES: '-1' }).agentMaxRepeatFailures,
      DEFAULT_AGENT_MAX_REPEAT_FAILURES,
    )
    assert.equal(
      getSessionsEnvConfig({ BIU_AGENT_SEND_TIMEOUT_MS: '-1' }).agentSendTimeoutMs,
      DEFAULT_AGENT_SEND_TIMEOUT_MS,
    )
  })
})

describe('env-config: getLspEnvConfig', () => {
  test('returns default and parses positive floored timeout', () => {
    assert.deepEqual(getLspEnvConfig({}), { rpcTimeoutMs: DEFAULT_LSP_RPC_TIMEOUT_MS })
    assert.deepEqual(getLspEnvConfig({ BIU_LSP_RPC_TIMEOUT_MS: '2500.9' }), { rpcTimeoutMs: 2500 })
    assert.equal(getLspEnvConfig({ BIU_LSP_RPC_TIMEOUT_MS: '0' }).rpcTimeoutMs, DEFAULT_LSP_RPC_TIMEOUT_MS)
  })
})

describe('env-config: getMcpEnvConfig and syncMcpTokenEnvIfSet', () => {
  test('returns defaults, parses overrides, and only syncs token when already set', () => {
    assert.deepEqual(getMcpEnvConfig({}), {
      hostConfigPath: '',
      token: '',
      configPath: '',
      timeoutMs: DEFAULT_MCP_TIMEOUT_MS,
      maxTenantConnections: DEFAULT_MCP_MAX_TENANT_CONNECTIONS,
      maxGlobalConnections: DEFAULT_MCP_MAX_GLOBAL_CONNECTIONS,
      idleTimeoutMs: DEFAULT_MCP_IDLE_TIMEOUT_MS,
      idleSweepMs: DEFAULT_MCP_IDLE_SWEEP_MS,
    })

    assert.deepEqual(
      getMcpEnvConfig({
        BIU_MCP_HOST: ' /tmp/mcp-host.json ',
        BIU_MCP_TOKEN: ' biu_mcp_abc ',
        BIU_MCP_CONFIG: ' /tmp/mcp.json ',
        BIU_MCP_TIMEOUT: '45000.7',
        BIU_MCP_MAX_TENANT_CONNECTIONS: '5',
        BIU_MCP_MAX_GLOBAL_CONNECTIONS: '50',
        BIU_MCP_IDLE_TIMEOUT_MS: '60000',
        BIU_MCP_IDLE_SWEEP_MS: '10000',
      }),
      {
        hostConfigPath: '/tmp/mcp-host.json',
        token: 'biu_mcp_abc',
        configPath: '/tmp/mcp.json',
        timeoutMs: 45000,
        maxTenantConnections: 5,
        maxGlobalConnections: 50,
        idleTimeoutMs: 60000,
        idleSweepMs: 10000,
      },
    )

    const unsetEnv: Record<string, string | undefined> = {}
    assert.equal(syncMcpTokenEnvIfSet('new_tok', unsetEnv), false)
    assert.equal(unsetEnv.BIU_MCP_TOKEN, undefined)

    const setEnv: Record<string, string | undefined> = { BIU_MCP_TOKEN: 'old_tok' }
    assert.equal(syncMcpTokenEnvIfSet('new_tok', setEnv), true)
    assert.equal(setEnv.BIU_MCP_TOKEN, 'new_tok')
  })
})

describe('env-config: getPluginEnvConfig and getSkillsEnvConfig', () => {
  test('returns defaults, clamps worker limits, and parses isolation modes', () => {
    assert.deepEqual(getPluginEnvConfig({}), {
      versionsDir: '',
      statePath: '',
      isolation: 'auto',
      workerMaxHeapMb: DEFAULT_PLUGIN_WORKER_MAX_OLD_GEN_MB,
      workerBootTimeoutMs: DEFAULT_PLUGIN_WORKER_BOOT_TIMEOUT_MS,
      workerRpcTimeoutMs: DEFAULT_PLUGIN_WORKER_RPC_TIMEOUT_MS,
    })

    assert.deepEqual(
      getPluginEnvConfig({
        BIU_PLUGIN_VERSIONS_DIR: ' /tmp/versions ',
        BIU_PLUGIN_STATE: ' /tmp/store.json ',
        BIU_PLUGIN_ISOLATION: ' WORKER ',
        BIU_PLUGIN_WORKER_MAX_HEAP_MB: '4',
        BIU_PLUGIN_BOOT_TIMEOUT_MS: '999999',
        BIU_PLUGIN_RPC_TIMEOUT_MS: '10',
      }),
      {
        versionsDir: '/tmp/versions',
        statePath: '/tmp/store.json',
        isolation: 'worker',
        workerMaxHeapMb: 16,
        workerBootTimeoutMs: 300_000,
        workerRpcTimeoutMs: 50,
      },
    )

    assert.equal(parsePluginIsolationMode('in-process'), 'in-process')
    assert.equal(parsePluginIsolationMode('inprocess'), 'in-process')
    assert.equal(parsePluginIsolationMode('unknown'), 'auto')

    assert.deepEqual(getSkillsEnvConfig({}), { skillRoot: '', skillsDir: '' })
    assert.deepEqual(
      getSkillsEnvConfig({
        BIU_SKILL_ROOT: ' /tmp/skill ',
        BIU_SKILLS_DIR: ' /tmp/skills ',
      }),
      { skillRoot: '/tmp/skill', skillsDir: '/tmp/skills' },
    )
  })
})

describe('env-config: lazy process.env reads', () => {
  test('reads live process.env mutations dynamically on every call', () => {
    const keys = [
      'BIU_LOG_LEVEL',
      'BIU_OBS_SLOW_SQL_MS',
      'BIU_SANDBOX_NET',
      'BIU_WEB_SEARCH_PROVIDER',
      'BIU_WORKSPACE_SHARDING',
      'BIU_AGENT_MAX_INBOX',
      'BIU_LSP_RPC_TIMEOUT_MS',
      'BIU_MCP_TOKEN',
      'BIU_PLUGIN_ISOLATION',
      'BIU_SKILL_ROOT',
    ] as const
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))

    try {
      for (const k of keys) delete process.env[k]

      assert.equal(getHttpEnvConfig().logLevel, 'info')
      assert.equal(getObservabilityEnvConfig().slowSqlMs, DEFAULT_OBS_SLOW_SQL_MS)
      assert.equal(getExecEnvConfig().sandboxAllowNetwork, false)
      assert.equal(getWebEnvConfig().searchProvider, '')
      assert.equal(getStorageEnvConfig().workspaceSharding, true)
      assert.equal(getSessionsEnvConfig().agentMaxInbox, DEFAULT_AGENT_MAX_INBOX)
      assert.equal(getLspEnvConfig().rpcTimeoutMs, DEFAULT_LSP_RPC_TIMEOUT_MS)
      assert.equal(getMcpEnvConfig().token, '')
      assert.equal(getPluginEnvConfig().isolation, 'auto')
      assert.equal(getSkillsEnvConfig().skillRoot, '')

      process.env.BIU_LOG_LEVEL = 'debug'
      process.env.BIU_OBS_SLOW_SQL_MS = '75'
      process.env.BIU_SANDBOX_NET = '1'
      process.env.BIU_WEB_SEARCH_PROVIDER = 'brave'
      process.env.BIU_WORKSPACE_SHARDING = '0'
      process.env.BIU_AGENT_MAX_INBOX = '99'
      process.env.BIU_LSP_RPC_TIMEOUT_MS = '4321'
      process.env.BIU_MCP_TOKEN = 'tok_123'
      process.env.BIU_PLUGIN_ISOLATION = 'worker'
      process.env.BIU_SKILL_ROOT = '/custom/skills'

      assert.equal(getHttpEnvConfig().logLevel, 'debug')
      assert.equal(getObservabilityEnvConfig().slowSqlMs, 75)
      assert.equal(getExecEnvConfig().sandboxAllowNetwork, true)
      assert.equal(getWebEnvConfig().searchProvider, 'brave')
      assert.equal(getStorageEnvConfig().workspaceSharding, false)
      assert.equal(getSessionsEnvConfig().agentMaxInbox, 99)
      assert.equal(getLspEnvConfig().rpcTimeoutMs, 4321)
      assert.equal(getMcpEnvConfig().token, 'tok_123')
      assert.equal(getPluginEnvConfig().isolation, 'worker')
      assert.equal(getSkillsEnvConfig().skillRoot, '/custom/skills')
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  })
})
