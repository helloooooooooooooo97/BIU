import { basename, isAbsolute, resolve } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { platform } from 'node:os'
import { applyGitWorktreeInfo, resolveGitWorktreeInfo } from '../git-worktree.ts'
import { getSessionsEnvConfig } from '@biu/host-runtime'
import { isVitestRuntime } from '@biu/host-runtime/env'
import { cloudUserWorkRoot, resolveCloudFolderPhysical } from '@biu/host-runtime/cloud-folders'
import type {
  SessionAcpConfigPatch,
  SessionAcpRemoteSessionState,
  SessionConfig,
  SessionEvent,
  SessionProject,
  SessionRecord,
  SessionRuntime,
  SessionSummary,
} from '@biu/types/session'

export const DEFAULT_MAX_SESSION_CACHE = 256
export const DEFAULT_MAX_SESSION_CACHE_BYTES = 64 * 1024 * 1024
export const DEFAULT_MAX_SUMMARY_CACHE = 2048
export const STREAM_PERSIST_MS = isVitestRuntime() ? 80 : 400
export const WINDOW_MAX_EVENTS = 120
export const RAM_TOOL_RESULT_TRUNCATE_BYTES = 4096
export const DEFAULT_SESSION_CACHE_IDLE_TTL_MS = 5 * 60 * 1000
export const SESSION_DIRTY_SEQS = Symbol.for('biu.session.dirtySeqs')
export const SESSION_FORCE_REPLACE = Symbol.for('biu.session.forceReplace')
export const SESSION_WORKSPACE_ID = Symbol.for('biu.session.workspaceId')
export const SESSION_SUMMARY_SCOPE = Symbol.for('biu.session.summaryScope')
export const SESSION_WINDOW_STATE = Symbol.for('biu.session.windowState')

export interface TruncatedToolDetailPlaceholder {
  _truncated: true
  bytes: number
  seq: number
}

export function isTruncatedToolDetail(detail: unknown): detail is TruncatedToolDetailPlaceholder {
  return (
    typeof detail === 'object' &&
    detail !== null &&
    (detail as { _truncated?: unknown })._truncated === true &&
    typeof (detail as { bytes?: unknown }).bytes === 'number' &&
    typeof (detail as { seq?: unknown }).seq === 'number'
  )
}

export interface SessionWindowState {
  /** Number of persisted historical events trimmed from the head of `record.events`. */
  trimmedHeadCount: number
  /** Lowest persisted seq currently retained in `record.events` (-1 when empty). */
  windowStartSeq: number
  /** Set of persisted event seqs whose `tool/result.detail` is currently a RAM placeholder. */
  truncatedDetailSeqs: Set<number>
  /** Preserved timestamp of event[0] before head trimming. */
  firstEventAt: number
  /** Preserved max user/message timestamp from trimmed head. */
  lastMessageAt: number
}

export interface SessionMeta extends Omit<SessionRecord, 'events'> {
  eventCount: number
  updatedAt: number
  lastMessageAt?: number
  title?: string
}

export interface SessionTailResult {
  meta: SessionMeta
  events: SessionEvent[]
  totalEvents: number
  latestSeq: number
  hasMore: boolean
}

export type SessionViewAccessFn = (id: string, record?: { id?: unknown }) => boolean
export const DEFAULT_VIEW_ACCESS: SessionViewAccessFn = (_id, _record) => false

export interface SessionAgentsHandle {
  isBusy(id: string): boolean
  inboxPending(id: string): number
  get?(id: string): { cancel(): void } | undefined
}

export type SessionConfigPatch = Omit<
  SessionConfig,
  | 'title'
  | 'runtime'
  | 'acp'
  | 'acpRemoteSessions'
  | 'systemPrompt'
  | 'inspector'
  | 'goal'
  | 'maxSteps'
  | 'dependsOn'
  | 'pipelineTitle'
  | 'pipelinePrompt'
  | 'handoffMode'
  | 'handoffTriggeredFrom'
  | 'loopRunId'
  | 'loopIteration'
> & {
  title?: string | null
  runtime?: SessionRuntime | null
  acp?: SessionAcpConfigPatch | null
  acpRemoteSessions?: Record<string, SessionAcpRemoteSessionState> | null
  systemPrompt?: string | null
  inspector?: SessionConfig['inspector'] | null
  goal?: SessionConfig['goal'] | null
  maxSteps?: number | null
  dependsOn?: string[] | null
  pipelineTitle?: string | null
  pipelinePrompt?: string | null
  handoffMode?: SessionConfig['handoffMode'] | null
  handoffTriggeredFrom?: Record<string, number> | null
  loopRunId?: string | null
  loopIteration?: number | null
}

export interface SessionCacheStats {
  size: number
  maxSize: number
  hits: number
  misses: number
}

export interface SessionEventsSlice {
  meta: Omit<SessionRecord, 'events'>
  events: SessionEvent[]
  totalEvents: number
  latestSeq: number
}

export function sessionCacheMaxEntries(): number {
  return getSessionsEnvConfig().sessionCacheMax
}

export function sessionCacheMaxBytes(): number {
  return getSessionsEnvConfig().sessionCacheMaxBytes
}

export function summaryCacheMaxEntries(): number {
  return getSessionsEnvConfig().sessionSummaryCacheMax
}

export function cloneSummary(summary: SessionSummary): SessionSummary {
  return {
    id: summary.id,
    version: summary.version,
    eventCount: summary.eventCount,
    title: summary.title,
    updatedAt: summary.updatedAt,
    ...(summary.lastMessageAt ? { lastMessageAt: summary.lastMessageAt } : {}),
    ...(summary.lastTurnEndedAt ? { lastTurnEndedAt: summary.lastTurnEndedAt } : {}),
    ...(summary.lastTurnEndReason ? { lastTurnEndReason: summary.lastTurnEndReason } : {}),
    ...(summary.project ? { project: { ...summary.project } } : {}),
    ...(summary.mascot ? { mascot: { ...summary.mascot } } : {}),
    ...(summary.config ? { config: { ...summary.config } } : {}),
  }
}

export function markDirtySeq(record: SessionRecord, seq: number) {
  if (seq < 0) return
  const carrier = record as SessionRecord & { [SESSION_DIRTY_SEQS]?: Set<number> }
  let set = carrier[SESSION_DIRTY_SEQS]
  if (!set) {
    set = new Set<number>()
    carrier[SESSION_DIRTY_SEQS] = set
  }
  set.add(seq)
}

export function markForceReplace(record: SessionRecord) {
  const carrier = record as SessionRecord & {
    [SESSION_DIRTY_SEQS]?: Set<number>
    [SESSION_FORCE_REPLACE]?: boolean
    [SESSION_WINDOW_STATE]?: SessionWindowState
  }
  Object.defineProperty(carrier, SESSION_FORCE_REPLACE, {
    value: true,
    configurable: true,
    enumerable: false,
    writable: true,
  })
  carrier[SESSION_DIRTY_SEQS]?.clear()
  delete carrier[SESSION_WINDOW_STATE]
}

export function setRecordWorkspaceCache(record: SessionRecord, workspaceId: string, summaryScope: string): void {
  Object.defineProperty(record, SESSION_WORKSPACE_ID, {
    value: workspaceId,
    configurable: true,
    enumerable: false,
    writable: true,
  })
  Object.defineProperty(record, SESSION_SUMMARY_SCOPE, {
    value: summaryScope,
    configurable: true,
    enumerable: false,
    writable: true,
  })
}

export function getRecordWorkspaceId(record: SessionRecord): string | undefined {
  const value = (record as SessionRecord & { [SESSION_WORKSPACE_ID]?: unknown })[SESSION_WORKSPACE_ID]
  return typeof value === 'string' ? value : undefined
}

export function getRecordSummaryScope(record: SessionRecord): string | undefined {
  const value = (record as SessionRecord & { [SESSION_SUMMARY_SCOPE]?: unknown })[SESSION_SUMMARY_SCOPE]
  return typeof value === 'string' ? value : undefined
}

export function getRecordWindowState(record: SessionRecord): SessionWindowState | undefined {
  return (record as SessionRecord & { [SESSION_WINDOW_STATE]?: SessionWindowState })[SESSION_WINDOW_STATE]
}

export function setRecordWindowState(record: SessionRecord, state: SessionWindowState | undefined): void {
  if (!state) {
    delete (record as SessionRecord & { [SESSION_WINDOW_STATE]?: SessionWindowState })[SESSION_WINDOW_STATE]
    return
  }
  Object.defineProperty(record, SESSION_WINDOW_STATE, {
    value: state,
    configurable: true,
    enumerable: false,
    writable: true,
  })
}

export function isRecordCompactedInRam(record: SessionRecord): boolean {
  const state = getRecordWindowState(record)
  return Boolean(state && (state.trimmedHeadCount > 0 || state.truncatedDetailSeqs.size > 0))
}

export function estimateEventBytes(event: SessionEvent): number {
  let bytes = 64
  switch (event.type) {
    case 'system/prompt':
    case 'system/compact':
    case 'assistant/chunk':
      bytes += event.text.length * 2
      break
    case 'user/message':
      bytes += event.text.length * 2
      if (event.images?.length) {
        for (const img of event.images) {
          bytes += (img.url?.length ?? 0) * 2 + (img.path?.length ?? 0) * 2 + 64
        }
      }
      break
    case 'assistant/message':
      bytes += event.text.length * 2
      if (event.tool_calls?.length) {
        for (const call of event.tool_calls) {
          bytes += (call.name.length + call.arguments.length + call.id.length) * 2 + 48
        }
      }
      break
    case 'tool/call':
      bytes += (event.name.length + event.arguments.length + event.id.length) * 2
      break
    case 'tool/result': {
      const detailLen = isTruncatedToolDetail(event.detail) ? 32 : typeof event.detail === 'string' ? event.detail.length : 0
      bytes += (event.name.length + detailLen + event.id.length) * 2
      break
    }
    case 'content/edits':
      bytes += event.files.length * 160
      break
  }
  return bytes
}

export function estimateRecordBytes(record: SessionRecord): number {
  let bytes = 256
  for (let i = 0; i < record.events.length; i += 1) {
    bytes += estimateEventBytes(record.events[i]!)
  }
  return bytes
}

export function nextPersistedSeq(events: SessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const seq = events[i]!.seq
    if (seq >= 0) return seq + 1
  }
  return 0
}

export function dropTrailingTransientTextChunks(record: SessionRecord): number {
  let droppedBytes = 0
  while (record.events.length > 0) {
    const tail = record.events[record.events.length - 1]!
    if (tail.seq < 0 && tail.type === 'assistant/chunk' && tail.channel !== 'reasoning') {
      droppedBytes += estimateEventBytes(tail)
      record.events.pop()
      continue
    }
    break
  }
  return droppedBytes
}

export function promoteTrailingTransientChunks(record: SessionRecord) {
  let firstNeg = record.events.length
  while (firstNeg > 0 && record.events[firstNeg - 1]!.seq < 0) {
    firstNeg -= 1
  }
  if (firstNeg >= record.events.length) return
  let nextSeq = firstNeg > 0 ? Math.max(0, record.events[firstNeg - 1]!.seq + 1) : 0
  for (let i = firstNeg; i < record.events.length; i += 1) {
    record.events[i]!.seq = nextSeq
    nextSeq += 1
  }
}

export function findLastBeforeEnd<T>(items: T[], predicate: (item: T) => boolean): T | undefined {
  for (let i = items.length - 2; i >= 0; i -= 1) {
    const item = items[i]
    if (item !== undefined && predicate(item)) return item
  }
  return undefined
}

/**
 * 规范化磁盘路径字符串，使其能解析到实际存在的目录。
 *
 * macOS 的 APFS/HFS+ 以 NFD（Unicode 分解）形式存储文件名，而用户输入的
 * 中文等多字节路径往往是 NFC（预组合）形式。两者字节不同，`realpath`/`stat`
 * 对 NFC 字符串去解析 NFD 存储的目录会抛 ENOENT（即使目录确实存在），导致
 * “中文等目录无法绑定”。这里在 darwin 上把输入统一转成 NFD 再解析（NFD 与
 * NFC 对无分解字符的路径无差别，因此安全）。非 macOS 直接透传。
 */
function normalizePathForFs(input: string): string {
  return platform() === 'darwin' ? input.normalize('NFD') : input
}

export async function resolveCloudProject(
  input: string,
  opts: { create?: boolean } = {},
): Promise<SessionProject> {
  const userRoot = cloudUserWorkRoot()
  const resolved = await resolveCloudFolderPhysical(userRoot, input, { create: opts.create })
  return { name: resolved.name, path: resolved.logical, boundAt: Date.now() }
}

export async function resolveHostProject(input: string): Promise<SessionProject> {
  const raw = String(input || '').trim()
  if (!raw) throw new Error('project path is required')
  const abs = resolve(normalizePathForFs(raw))
  if (!isAbsolute(abs)) throw new Error('project path must be absolute')
  let real: string
  try {
    real = await realpath(abs)
  } catch {
    throw new Error(`project path does not exist: ${abs}`)
  }
  const info = await stat(real)
  if (!info.isDirectory()) throw new Error(`project path is not a directory: ${real}`)
  const base: SessionProject = { name: basename(real) || real, path: real, boundAt: Date.now() }
  const gitInfo = await resolveGitWorktreeInfo(real, { mode: 'fast', nonBlocking: true }).catch(() => null)
  return applyGitWorktreeInfo(base, gitInfo)
}
