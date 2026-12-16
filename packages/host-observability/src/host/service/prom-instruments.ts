import type { Counter, Histogram } from 'prom-client'
import type { MetricsRegistry } from '../metrics-registry.ts'
import {
  HTTP_BUCKETS_MS,
  LLM_TTFT_BUCKETS_MS,
  OUTBOUND_BUCKETS_MS,
  RUM_LATENCY_BUCKETS_MS,
  SQL_BUCKETS_MS,
  SUBPROCESS_WAIT_BUCKETS_MS,
} from './constants.ts'

export interface ObsPromInstruments {
  httpRequestsCounter: Counter<string>
  httpDurationHistogram: Histogram<string>
  outboundRequestsCounter: Counter<string>
  outboundDurationHistogram: Histogram<string>
  sqlQueriesCounter: Counter<string>
  sqlDurationHistogram: Histogram<string>
  sqlBusyCounter: Counter<string>
  wsEventsCounter: Counter<string>
  llmRequestsCounter: Counter<string>
  llmTokensCounter: Counter<string>
  llmTtftHistogram: Histogram<string>
  subprocessWaitHistogram: Histogram<string>
  webTimeoutsCounter: Counter<string>
  mcpCallsCounter: Counter<string>
  rumVitalsHistogram: Histogram<string>
  serverErrorLogsCounter: Counter<string>
  clientErrorsCounter: Counter<string>
  processUnhandledRejectionsCounter: Counter<string>
  processUncaughtExceptionsCounter: Counter<string>
  processWarningsCounter: Counter<string>
}

export function createObsPromInstruments(registry: MetricsRegistry): ObsPromInstruments {
  return {
    httpRequestsCounter: registry.counter('biu_http_requests_total', 'Total HTTP requests handled', [
      'method',
      'route',
      'status',
    ]),
    httpDurationHistogram: registry.histogram(
      'biu_http_request_duration_ms',
      'HTTP request duration in milliseconds',
      HTTP_BUCKETS_MS,
      ['method', 'route'],
    ),
    outboundRequestsCounter: registry.counter(
      'biu_outbound_requests_total',
      'Total outbound HTTP requests',
      ['method', 'status'],
    ),
    outboundDurationHistogram: registry.histogram(
      'biu_outbound_request_duration_ms',
      'Outbound HTTP request duration in milliseconds',
      OUTBOUND_BUCKETS_MS,
      ['method'],
    ),
    sqlQueriesCounter: registry.counter('biu_sqlite_queries_total', 'Total SQLite queries executed', ['op', 'status']),
    sqlDurationHistogram: registry.histogram(
      'biu_sqlite_query_duration_ms',
      'SQLite query duration in milliseconds',
      SQL_BUCKETS_MS,
      ['op'],
    ),
    sqlBusyCounter: registry.counter('biu_sqlite_busy_total', 'Total SQLITE_BUSY errors'),
    wsEventsCounter: registry.counter('biu_ws_events_total', 'Total WebSocket events', ['event']),
    llmRequestsCounter: registry.counter('biu_llm_requests_total', 'Total LLM requests', ['status']),
    llmTokensCounter: registry.counter('biu_llm_tokens_total', 'Total LLM tokens consumed', [
      'direction',
      'provider',
    ]),
    llmTtftHistogram: registry.histogram(
      'biu_llm_ttft_ms',
      'LLM time-to-first-token in milliseconds',
      LLM_TTFT_BUCKETS_MS,
    ),
    subprocessWaitHistogram: registry.histogram(
      'biu_subprocess_queue_wait_ms',
      'Subprocess queue wait duration in milliseconds',
      SUBPROCESS_WAIT_BUCKETS_MS,
    ),
    webTimeoutsCounter: registry.counter('biu_web_timeouts_total', 'Total web fetch/curl timeouts'),
    mcpCallsCounter: registry.counter('biu_mcp_calls_total', 'Total MCP tool calls', ['status']),
    rumVitalsHistogram: registry.histogram(
      'biu_rum_web_vital',
      'Frontend Real User Monitoring Web Vitals',
      RUM_LATENCY_BUCKETS_MS,
      ['metric'],
    ),
    serverErrorLogsCounter: registry.counter(
      'biu_server_error_logs_total',
      'Total warn/error server log events',
      ['level', 'scope'],
    ),
    clientErrorsCounter: registry.counter(
      'biu_client_errors_total',
      'Total frontend client error reports',
      ['source'],
    ),
    processUnhandledRejectionsCounter: registry.counter(
      'biu_process_unhandled_rejections_total',
      'Total unhandled promise rejections recorded by host process',
    ),
    processUncaughtExceptionsCounter: registry.counter(
      'biu_process_uncaught_exceptions_total',
      'Total uncaught exceptions observed by host process',
    ),
    processWarningsCounter: registry.counter(
      'biu_process_warnings_total',
      'Total Node.js process warnings',
      ['name'],
    ),
  }
}
