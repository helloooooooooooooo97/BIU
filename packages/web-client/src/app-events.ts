/**
 * Unified typed frontend event bus singleton over `window` CustomEvents.
 * Preserves full wire-compatibility with `window.dispatchEvent` / `window.addEventListener`
 * while giving every `biu:*`, `fsdb:*`, and `ws/*` event a single typed registry.
 */
export interface WorkspaceProfileEventDetail {
  name?: string
  avatar?: string
  accountId?: string
  email?: string
  fallbackName?: string
  hydrated?: boolean
  [key: string]: unknown
}

export interface StarredChangeEventDetail {
  starredViews?: Array<{ path: string; viewId: string; name?: string }>
  starredRecords?: Array<{ path: string; recordId: string; label?: string; emoji?: string }>
  pinnedAgents?: string[]
  source?: string
}

export interface InspectorRevealEventDetail {
  collection?: string
  path?: string
  recordId?: string
  viewId?: string
  unique?: boolean
  split?: 'right' | 'left' | 'down' | 'up'
  sourcePaneId?: string
  [key: string]: unknown
}

export type WorkbenchTabEventDetail =
  | string
  | {
      tabId?: string
      split?: 'right' | 'left' | 'down' | 'up'
      sourcePaneId?: string
      [key: string]: unknown
    }

import type { AgentActivityState, AgentStatusMascot } from './agent-status.ts'

export type InspectorCaptionStatusDot = 'connected' | 'connecting' | 'reconnecting' | 'exited' | 'error'

export interface InspectorCaptionEventDetail {
  id?: string
  label?: string
  statusDot?: InspectorCaptionStatusDot
  subtitle?: string
  /** 绑定代理 ID；存在时标签名称与 5 态圆环与该代理完全同步一致。 */
  agentId?: string
  /** 代理 5 态状态（与侧栏轨道圆环完全一致）。 */
  agentStatus?: AgentActivityState
  /** 绑定代理的头像标识（用于标签栏与侧栏一致地展示外环 + 头像）。 */
  agentMascot?: AgentStatusMascot
  /** 状态摘要 tooltip（如「待确认」「运行中」「刚完成」）。 */
  statusSummary?: string
  [key: string]: unknown
}

export interface OpenTerminalTabEventDetail {
  /** 指定要运行的本地 CLI 预设 ID（如 'agy' | 'gemini' | 'claude-code' | 'codex' | 'cursor' | 'opencode'） */
  cliId?: string
  /** 'interactive' 启动交互式 CLI；'install' 运行安装命令；缺省为纯 Shell */
  mode?: 'shell' | 'interactive' | 'install'
  /** 启动目录（默认取当前代理绑定的项目目录，回退 $HOME） */
  cwd?: string
  /** 自定义初始标签标题 */
  title?: string
  /** 覆盖默认执行的初始命令 */
  initialCommand?: string
  /** 可选：关联来源代理 ID；从代理聊天框打开外部 CLI 终端时传入，用于原生 --resume 续聊或注入跨引擎交接摘要 */
  agentId?: string
  /** 可选：已由 `POST /api/agents/:id/engine` 预分配的终端会话 ID（前端直接打开并连接该 PTY，不再重复创建） */
  terminalSessionId?: string
  /** 是否在打开后分屏展示 */
  split?: 'right' | 'left' | 'down' | 'up'
}

export interface OpenPipelineTabEventDetail {
  rootAgentId: string
  pipelineKey?: string
  loopRunId?: string
  iteration?: number
  title?: string
  split?: 'right' | 'left' | 'down' | 'up'
}

export interface OpenViewTemplatesEventDetail {
  collectionPath: string
  viewId: string
  viewName?: string
  templateId?: string
  split?: 'right' | 'left' | 'down' | 'up'
}

export interface OpenHandoffDialogEventDetail {
  sourceAgentId: string
  replyText?: string
}

export interface WorkbenchRenameTabEventDetail {
  paneId: string
  label: string
}

export type LayoutPhase = 'idle' | 'dragging' | 'settled'

export interface LayoutPhaseEventDetail {
  phase: LayoutPhase
}

export const LAYOUT_PHASE_EVENT = 'biu:layout-phase' as const
export const SPLIT_RESIZE_END_EVENT = 'biu:split-resize-end' as const

export interface ShellLayoutEventDetail {
  left?: number
  inspector?: number
  [key: string]: unknown
}

export interface PickModeEventDetail {
  picking?: boolean
  [key: string]: unknown
}

export interface FsdbChangeEventDetail {
  scope?: string
  path?: string
  [key: string]: unknown
}

export interface WsReconnectEventDetail {
  reason: 'reconnect' | 'sync-reset'
  workspaceId?: string
  afterSeq?: number
}

export interface TerminalSessionExitEventDetail {
  sessionId: string
  agentId?: string
  exitCode?: number
}

export interface UiToastEventDetail {
  id: string
  title: string
  body?: string
  level?: 'info' | 'success' | 'warning' | 'error'
  href?: string
  durationMs?: number
  createdAt?: number
  workspaceId?: string
  agentId?: string
  silentIfFocused?: boolean
}

export interface BiuEventMap {
  // Account & workspace
  'biu:account-token': { token?: string; action?: string } | undefined
  'biu:workspace-profile': WorkspaceProfileEventDetail | undefined
  'biu:workspace-meta': { workspaceId?: string; name?: string; avatar?: string } | undefined
  'biu:workspace-switch': { workspaceId?: string } | undefined
  'biu:notices-change': Record<string, unknown> | undefined
  'biu:toast': UiToastEventDetail
  'biu:starred-change': StarredChangeEventDetail | undefined

  // Agent, channel & chat
  'biu:open-agent': { agentId: string; keepUrl?: boolean }
  'biu:open-agent-config': { agentId: string }
  'biu:open-channel': { channelId: string; keepUrl?: boolean }
  'biu:agent-missing': { agentId: string }
  'biu:agent-reviewed': { agentId: string }
  'biu:expand-chat': undefined
  'biu:overlay-closed': undefined
  'biu:composer-focus': Record<string, unknown> | undefined
  'biu:composer-draft': Record<string, unknown> | undefined
  'biu:composer-paste': Record<string, unknown> | undefined
  'biu:chat-config-changed': Record<string, unknown> | undefined
  'biu:chat-outline-go': { nodeId?: string } | Record<string, unknown> | undefined
  'biu:open-model-config': Record<string, unknown> | undefined
  'biu:open-model-menu': Record<string, unknown> | undefined
  'biu:channel-read': { channelId?: string } | undefined

  // Workbench & inspector
  'biu:inspector-reveal': InspectorRevealEventDetail | undefined
  'biu:inspector-open': Record<string, unknown> | undefined
  'biu:inspector-close': Record<string, unknown> | undefined
  'biu:inspector-toggle': Record<string, unknown> | undefined
  'biu:inspector-tab': WorkbenchTabEventDetail | undefined
  'biu:inspector-action': string | Record<string, unknown> | undefined
  'biu:inspector-caption': InspectorCaptionEventDetail | undefined
  'biu:inspector-opened': string[] | Record<string, unknown> | undefined
  'biu:inspector-pane-closed': string | Record<string, unknown> | undefined
  'biu:inspector-width': number | Record<string, unknown> | undefined
  'biu:workbench-open': Record<string, unknown> | undefined
  'biu:workbench-close': Record<string, unknown> | undefined
  'biu:workbench-toggle': Record<string, unknown> | undefined
  'biu:workbench-tab': WorkbenchTabEventDetail | undefined
  'biu:workbench-width': number | Record<string, unknown> | undefined
  'biu:workbench-pane-closed': string | Record<string, unknown> | undefined
  'biu:workbench-rename-tab': WorkbenchRenameTabEventDetail | undefined
  'biu:open-terminal-tab': OpenTerminalTabEventDetail | undefined
  'biu:open-chat-terminal': OpenTerminalTabEventDetail | undefined
  'biu:focus-terminal-tab': { paneId: string }
  'biu:open-pipeline-tab': OpenPipelineTabEventDetail
  'biu:open-view-templates': OpenViewTemplatesEventDetail
  'biu:open-handoff-dialog': OpenHandoffDialogEventDetail
  'biu:terminal-session-exit': TerminalSessionExitEventDetail
  'biu:layout-phase': LayoutPhaseEventDetail
  'biu:split-resize-end': undefined

  // Shell & sidebar chrome
  'biu:shell-layout': ShellLayoutEventDetail | undefined
  'biu:shell-sidebar-width': number | Record<string, unknown> | undefined
  'biu:toggle-shell-sidebar': undefined
  'biu:collapse-shell-sidebar': undefined
  'biu:expand-shell-sidebar': undefined
  'biu:start-ui-annotator': undefined

  // Pick, editor & fsdb bridge
  'biu:pick-mode': PickModeEventDetail | undefined
  'biu:pick-attached': Record<string, unknown> | undefined
  'biu:sandbox-active': undefined
  'biu:sandbox-pick': { el?: HTMLElement; type?: string } | Record<string, unknown> | undefined
  'biu:page-prefs': Record<string, unknown> | undefined
  'biu:page-outline': Record<string, unknown> | undefined
  'biu:page-view': Record<string, unknown> | undefined
  'biu:page-find': Record<string, unknown> | undefined
  'biu:page-find-open': Record<string, unknown> | undefined
  'biu:content-jump':
    | {
        path?: string
        start_line?: number
        end_line?: number
        navigate?: boolean
        text?: string
        before_text?: string
        prefix?: string
        suffix?: string
        hunks?: unknown[]
        [key: string]: unknown
      }
    | Record<string, unknown>
    | undefined
  'biu:enable-page-block-plugin': { plugin: string; kind?: string; force?: boolean }
  'biu:page-block-plugin-phase': { plugin: string; phase: string }
  'biu:plugin-tab-open': { plugin: string } | Record<string, unknown> | undefined
  'biu:asset-changed': Record<string, unknown> | undefined
  'biu:focus-record-title':
    | { recordId?: string; appendText?: string; rejected?: boolean }
    | Record<string, unknown>
    | undefined
  'biu:focus-record-content':
    | { recordId?: string; mode?: 'move' | 'enter'; insertText?: string }
    | Record<string, unknown>
    | undefined
  'biu:focus-shell-table': { pane?: 'main' | 'inspector' } | Record<string, unknown> | undefined
  'biu:clear-shell-table-cell': { pane?: 'main' | 'inspector' } | Record<string, unknown> | undefined
  'biu:open-tag': Record<string, unknown> | undefined
  'fsdb:change': FsdbChangeEventDetail | undefined
  'fsdb:detail-refresh': { path?: string; id?: string; recordId?: string } | undefined
  'fsdb:saved-view': { collection?: string; view?: unknown } | Record<string, unknown> | undefined
  'fsdb:shares-change': undefined
  'fsdb:open-view-share': { recordId?: string } | undefined
  'fsdb:crumb-labels': undefined
  'fsdb:list-ready': { path?: string } | undefined
  'fsdb:list-mutation': { path: string; op: string; [key: string]: unknown } | Record<string, unknown> | undefined

  // Transport lifecycle
  'ws/reconnect': WsReconnectEventDetail
}

export type BiuEventName = keyof BiuEventMap
export type AppEventDetailMap = BiuEventMap
export type AppEventMap = BiuEventMap
export type AppEventName = BiuEventName

const coalescedFrames = new Map<string, number>()

export function emitAppEvent<K extends BiuEventName>(
  type: K,
  ...args: undefined extends BiuEventMap[K] ? [detail?: BiuEventMap[K]] : [detail: BiuEventMap[K]]
): boolean {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false
  const detail = args[0]
  return window.dispatchEvent(
    detail === undefined ? new CustomEvent(type) : new CustomEvent(type, { detail }),
  )
}

export const dispatchAppEvent = emitAppEvent

/** 将同一帧内重复触发的通知类事件合并为单次派发，避免多屏联动重渲染风暴。 */
export function emitAppEventCoalesced<K extends BiuEventName>(
  type: K,
  ...args: undefined extends BiuEventMap[K] ? [detail?: BiuEventMap[K]] : [detail: BiuEventMap[K]]
): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  if (coalescedFrames.has(type)) return
  const schedule =
    typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (cb: () => void) => setTimeout(cb, 0) as unknown as number
  const id = schedule(() => {
    coalescedFrames.delete(type)
    const detail = args[0]
    window.dispatchEvent(
      detail === undefined ? new CustomEvent(type) : new CustomEvent(type, { detail }),
    )
  })
  coalescedFrames.set(type, id)
}

export function onAppEvent<K extends BiuEventName>(
  type: K,
  handler: (detail: BiuEventMap[K], event: CustomEvent<BiuEventMap[K]>) => void,
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {}
  }
  const listener = (event: Event) => {
    const custom = event as CustomEvent<BiuEventMap[K]>
    handler(custom.detail, custom)
  }
  window.addEventListener(type, listener)
  return () => window.removeEventListener(type, listener)
}

export function onAppEvents<K extends BiuEventName>(
  types: readonly K[],
  handler: (type: K, detail: BiuEventMap[K], event: CustomEvent<BiuEventMap[K]>) => void,
): () => void {
  const offs = types.map((t) => onAppEvent(t, (detail, event) => handler(t, detail, event)))
  return () => {
    for (const off of offs) off()
  }
}
