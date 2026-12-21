/**
 * Sidecar 增量转录同步：把 BIU 内置终端里运行的外部 CLI（Claude Code / Codex CLI / Gemini CLI / Antigravity CLI `agy`）
 * 产生的本机 transcript（.jsonl / .json）增量回写到绑定的 BIU Agent 时间线，
 * 并同步 `acpRemoteSessions[key] = { sessionId, syncedEventSeq }`。
 * 这样关闭终端标签不会丢任何 turn，重新打开 CLI 只需纯 `--resume <remoteSessionId>`。
 *
 * Thin barrel re-exporting all public contracts, parsers, reader, and sync manager from `./cli-sync/`.
 */
export {
  DEFAULT_STALE_TURN_TIMEOUT_MS,
  SILENCE_FALLBACK_MS,
  createParseContext,
  normalizeSyncCliId,
  type CliSyncContext,
  type CliSyncDriver,
  type CliSyncProvider,
  type CliSyncSessionEventInput,
  type CliSyncUsage,
  type CliTranscriptSyncSink,
  type CommittedCursorInfo,
  type DriverDiscoverContext,
  type DriverScanContext,
  type GeminiCursor,
  type IncrementalJsonlResult,
  type IngestCliHookInput,
  type IngestCliHookResult,
  type JsonlCursor,
  type RegisterTerminalSyncInput,
  type SnapshotReadResult,
  type TerminalCliSyncManagerOptions,
  type TranscriptParseContext,
} from './cli-sync/types.ts'
export { readIncrementalJsonl } from './cli-sync/jsonl-reader.ts'
export {
  claudeDriver,
  encodeClaudeProjectDir,
  flushPendingTurnEnd,
  parseClaudeTranscriptLine,
} from './cli-sync/drivers/claude.ts'
export { codexDriver, parseCodexTranscriptLine } from './cli-sync/drivers/codex.ts'
export { geminiDriver, parseGeminiTranscript } from './cli-sync/drivers/gemini.ts'
export {
  agyDriver,
  cleanAgyUserText,
  isAgyLocalSlashCommand,
  parseAgyTranscriptLine,
} from './cli-sync/drivers/agy.ts'
export { TerminalCliSyncManager } from './cli-sync/sync-manager.ts'
