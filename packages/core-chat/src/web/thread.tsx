import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { flushSync } from 'react-dom'
import {
  Virtualizer,
  defaultRangeExtractor,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  type VirtualItem,
} from '@tanstack/react-virtual'
import { onAppEvent } from '@biu/biu-ui/app-events'
import './chat-thread.css'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { useNavigate } from 'react-router-dom'
import {
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ClockIcon,
  CircleStackIcon,
  Square2StackIcon,
  Square3Stack3DIcon,
  LanguageIcon,
  UserIcon,
  WrenchScrewdriverIcon,
  XCircleIcon,
} from '@heroicons/react/16/solid'
import { ImageThumbs } from './image-thumbs.tsx'
import { ForkGlyph } from './fork-glyph.tsx'
import { bindSessionView, useSessionViewValue, type SessionListItem, type SessionViewService } from '@biu/web-session-view'
import { nodeIdFromOutlineEvent } from '@biu/web-session-view'
import {
  formatTokens,
  type ChatNode,
  type ChatReplyPart,
  type ChatStepStat,
  type TrajectoryUsage,
} from '@biu/web-session-view'
import { StaticMascotMark } from '@biu/public-mascot'
import { resolveSessionMascot } from '@biu/public-mascot'
import type { SlotProps } from '@biu/types/slots'
import { parsePicks, pickDomAttrs, pickPreview } from '@biu/core-pick/web'
import { MarkdownBody } from './markdown.tsx'
import { UserBubbleEditor } from './user-bubble-editor.tsx'
import { ToolCard } from './tool-card.tsx'
import { ContentEditsTable } from './content-edits-table.tsx'
import { UsageInline } from './usage-inline.tsx'
import { formatDuration, turnBarHasMeta, turnBarStats } from './live-hud.ts'
import { MetaItem, TurnStatsMeta } from './live-hud.tsx'
import {
  bumpRevealStart,
  captureChatScroll,
  chatVisibleRoom,
  didRevealOlderTurns,
  firstPaintStartIndex,
  groupNodesIntoTurns,
  distanceFromChatBottom,
  followChatOutput,
  nextStickToLatest,
  pinChatToLatest,
  reserveLiveTurnRoom,
  PIN_TOP_SLACK_PX,
  recalledChatScroll,
  rememberChatScroll,
  restoreChatScroll,
  revealStartForMemory,
  shouldRevealFast,
  turnIndexContaining,
  type FollowDomHints,
} from './thread-reveal.ts'
import { splitReplyForDisplay } from './reply-display.ts'

export { groupNodesIntoTurns } from './thread-reveal.ts'
export { splitReplyForDisplay }

/** 超过该回合数且滚动容器有真实视口高度时，启用 @tanstack/react-virtual 回合级虚拟化 */
export const CHAT_VIRTUAL_THRESHOLD = 16

type TurnVirtualSnapshot = {
  items: VirtualItem[]
  totalSize: number
}

function sameTurnVirtualSnapshot(a: TurnVirtualSnapshot, b: TurnVirtualSnapshot): boolean {
  if (a.totalSize !== b.totalSize || a.items.length !== b.items.length) return false
  for (let i = 0; i < a.items.length; i += 1) {
    const x = a.items[i]!
    const y = b.items[i]!
    if (x.key !== y.key || x.index !== y.index || x.start !== y.start || x.size !== y.size) return false
  }
  return true
}

function runWithFlag(flagRef: { current: boolean }, fn: () => void) {
  flagRef.current = true
  try {
    fn()
  } finally {
    flagRef.current = false
  }
}

type FollowHintsCache = {
  anchor: string
  turnEl: HTMLElement | null
  userEl: HTMLElement | null
  replyEl: HTMLElement | null
}

function resolveFollowHints(
  parent: HTMLElement,
  anchor: string,
  cacheRef: { current: FollowHintsCache | null },
  paddingBottom: number | undefined,
): FollowDomHints {
  const prev = cacheRef.current
  let turnEl = prev && prev.anchor === anchor && prev.turnEl?.isConnected ? prev.turnEl : null
  let userEl = prev && prev.anchor === anchor && prev.userEl?.isConnected ? prev.userEl : null
  let replyEl = prev && prev.anchor === anchor && prev.replyEl?.isConnected ? prev.replyEl : null
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(anchor) : anchor
  if (!turnEl) {
    turnEl = parent.querySelector<HTMLElement>(`[data-turn-anchor="${escaped}"]`)
  }
  if (!userEl) {
    userEl = (turnEl ?? parent).querySelector<HTMLElement>(`[data-chat-kind="user"][data-node-id="${escaped}"]`)
  }
  if (!replyEl) {
    replyEl = turnEl
      ? turnEl.querySelector<HTMLElement>(':scope > [data-chat-kind="reply"]')
      : parent.querySelector<HTMLElement>('[data-chat-kind="reply"]')
  }
  cacheRef.current = { anchor, turnEl, userEl, replyEl }
  return { paddingBottom, turnEl, userEl, replyEl }
}

function runFollowWithScrollLock(
  adjustingScrollRef: { current: boolean },
  parent: HTMLElement,
  anchor: string | null,
  cacheRef: { current: FollowHintsCache | null },
  paddingBottom?: number,
) {
  adjustingScrollRef.current = true
  try {
    if (anchor) {
      const hints = resolveFollowHints(parent, anchor, cacheRef, paddingBottom)
      const expectedHeight = parent.clientHeight > 0 ? `${chatVisibleRoom(parent, paddingBottom)}px` : ''
      if (!hints.turnEl || hints.turnEl.style.minHeight !== expectedHeight) {
        reserveLiveTurnRoom(parent, anchor, hints)
      }
      followChatOutput(parent, anchor, hints)
    } else {
      pinChatToLatest(parent)
    }
  } finally {
    adjustingScrollRef.current = false
  }
}

function findLatestUserId(turns: readonly ChatNode[][]): string {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!
    for (let j = turn.length - 1; j >= 0; j -= 1) {
      const node = turn[j]!
      if (node.kind === 'user') return node.id
    }
  }
  return ''
}

/** 提早预取更早消息，避免滑到顶才开始请求 */
const PREFETCH_OLDER_PX = 720

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null
  while (node) {
    const { overflowY } = getComputedStyle(node)
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return node
    node = node.parentElement
  }
  return null
}

function stepLabel(step: number) {
  return `Step ${step + 1}`
}

const StepBar = memo(function StepBar({ stat, replyId }: { stat: ChatStepStat; replyId: string }) {
  const usage: TrajectoryUsage = {
    inputTokens: stat.inputTokens,
    outputTokens: stat.outputTokens,
    totalTokens: stat.inputTokens + stat.outputTokens,
    ...(stat.cacheReadTokens ? { cacheReadTokens: stat.cacheReadTokens } : {}),
    ...(stat.histPct !== undefined ? { histPct: stat.histPct } : {}),
  }
  return (
    <div
      className="chat-step-bar"
      role="group"
      aria-label={stepLabel(stat.step)}
      {...pickDomAttrs('step', `${replyId}:${stat.step}`, stepLabel(stat.step))}
    >
      <div className="chat-reply-meta">
        <MetaItem icon={<Square3Stack3DIcon className="size-3" />} value={stat.step + 1} title={stepLabel(stat.step)} />
        <MetaItem
          icon={<CircleStackIcon className="size-3" />}
          value={<UsageInline usage={usage} />}
          title="本步 Token 用量"
        />
        <MetaItem icon={<WrenchScrewdriverIcon className="size-3" />} value={stat.toolCount} title={`本步 ${stat.toolCount} 个工具`} />
        <MetaItem
          icon={<LanguageIcon className="size-3" />}
          value={formatTokens(stat.messageChars)}
          title={`本步 Message ${formatTokens(stat.messageChars)} 字`}
        />
        {stat.durationMs != null ? (
          <MetaItem
            icon={<ClockIcon className="size-3" />}
            value={formatDuration(stat.durationMs)}
            title="本步耗时"
          />
        ) : null}
      </div>
    </div>
  )
})

function renderReplyPartList({
  parts,
  stepMap,
  onInspect,
  showSteps,
  replyId,
  streaming,
}: {
  parts: ChatReplyPart[]
  stepMap: Map<number, ChatStepStat>
  onInspect: (callId: string) => void
  showSteps: boolean
  replyId: string
  streaming: boolean
}) {
  const elements: ReactNode[] = []
  let lastStep: number | undefined

  for (const part of parts) {
    const step = part.step
    if (showSteps && step != null && step !== lastStep) {
      const stat = stepMap.get(step) ?? {
        step,
        inputTokens: 0,
        outputTokens: 0,
        toolCount: 0,
        messageChars: 0,
      }
      elements.push(<StepBar key={`step-${step}`} stat={stat} replyId={replyId} />)
      lastStep = step
    }

    if (part.kind === 'think') {
      const partStreaming = Boolean(part.streaming)
      elements.push(
        <div
          key={part.id}
          className="chat-think-body text-[length:var(--biu-font-size-3)] leading-5 text-(--biu-color-text-subtle)"
          data-testid="chat-think"
          {...pickDomAttrs('message', part.id, pickPreview(part.text) || 'think')}
        >
          <div className="mb-1 text-[length:var(--biu-font-size-2)] font-medium tracking-wide">思考</div>
          {part.text ? (
            <div className="whitespace-pre-wrap">{part.text}</div>
          ) : partStreaming ? (
            '…'
          ) : null}
          {partStreaming ? (
            <span className="ml-1 inline-block animate-pulse">▍</span>
          ) : null}
        </div>,
      )
    } else if (part.kind === 'assistant') {
      const partStreaming = Boolean(part.streaming)
      elements.push(
        <div
          key={part.id}
          className="chat-assistant-body"
          {...pickDomAttrs('message', part.id, pickPreview(part.text) || 'assistant')}
        >
          {part.text ? (
            <MarkdownBody text={part.text} streaming={partStreaming} />
          ) : partStreaming ? (
            '…'
          ) : null}
          {partStreaming ? (
            <span className="ml-1 inline-block animate-pulse text-(--biu-color-text-subtle)">▍</span>
          ) : null}
        </div>,
      )
    } else {
      elements.push(<ToolCard key={part.id} node={part} onInspect={onInspect} live={streaming} />)
    }
  }

  return elements
}

const ReplyPartList = memo(function ReplyPartList({
  parts,
  stepMap,
  onInspect,
  showSteps,
  replyId,
  streaming,
}: {
  parts: ChatReplyPart[]
  stepMap: Map<number, ChatStepStat>
  onInspect: (callId: string) => void
  showSteps: boolean
  replyId: string
  streaming: boolean
}) {
  return <>{renderReplyPartList({ parts, stepMap, onInspect, showSteps, replyId, streaming })}</>
})

const ReplyParts = memo(function ReplyParts({
  node,
  onInspect,
  expanded,
}: {
  node: Extract<ChatNode, { kind: 'reply' }>
  onInspect: (callId: string) => void
  /** true：展开渲染 Details；false：条件卸载折叠中的思考/工具节点，避免挂载上千隐藏 DOM */
  expanded: boolean
}) {
  const stepMap = useMemo(() => new Map((node.steps ?? []).map((item) => [item.step, item])), [node.steps])
  const streaming = Boolean(node.streaming)
  const split = useMemo(() => (streaming ? null : splitReplyForDisplay(node)), [node, streaming])

  // 流式中结构还在变，整段展开渲染
  if (streaming || !split) {
    return <ReplyPartList parts={node.parts} stepMap={stepMap} onInspect={onInspect} showSteps replyId={node.id} streaming={streaming} />
  }

  const { detailParts, finalParts, hasDetails } = split

  return (
    <>
      {hasDetails && expanded ? (
        <div
          className="chat-reply-details"
          data-testid="reply-details"
        >
          <ReplyPartList
            parts={detailParts}
            stepMap={stepMap}
            onInspect={onInspect}
            showSteps
            replyId={node.id}
            streaming={streaming}
          />
        </div>
      ) : null}
      {/* 展开 Details 时也要带上最终 Message 所在 step 的统计条 */}
      <ReplyPartList
        parts={finalParts}
        stepMap={stepMap}
        onInspect={onInspect}
        showSteps={expanded}
        replyId={node.id}
        streaming={streaming}
      />
    </>
  )
})

function ReplyActions({
  text,
  onFork,
}: {
  text: string
  onFork: () => void | Promise<void>
}) {
  const [copied, setCopied] = useState(false)
  const [forkBusy, setForkBusy] = useState(false)

  async function copy() {
    if (!text.trim()) return
    const ok = await copyTextToClipboard(text)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    }
  }

  function fork() {
    if (forkBusy) return
    setForkBusy(true)
    void Promise.resolve(onFork()).finally(() => {
      setForkBusy(false)
    })
  }

  return (
    <>
      <div className="chat-reply-actions" role="group" aria-label="回合操作">
        {text.trim() ? (
          <>
            <button
              type="button"
              className={`chat-assistant-action${copied ? ' is-done' : ''}`}
              title={copied ? '已复制' : '复制'}
              aria-label={copied ? '已复制' : '复制本回合回复'}
              onClick={() => void copy()}
            >
              {copied ? <CheckIcon className="size-3.5" /> : <Square2StackIcon className="size-3.5" />}
            </button>
            <button
              type="button"
              className="chat-assistant-action"
              title="Fork 代理"
              aria-label="Fork 代理"
              disabled={forkBusy}
              onClick={() => void fork()}
            >
              <ForkGlyph className="size-3.5" />
            </button>
          </>
        ) : null}
      </div>
    </>
  )
}

function formatSentAt(ts: number) {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  if (sameDay) return time
  const day = date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
  return `${day} ${time}`
}

/** 挂在发起本回合的用户消息下：Details + 统计；右侧为发送时间 */
function UserTurnBar({
  user,
  reply,
  detailsOpen,
  onToggleDetails,
  canExpand,
  expanded,
  onToggleExpand,
  senderTitle,
  senderMascot,
}: {
  user: Extract<ChatNode, { kind: 'user' }>
  reply?: Extract<ChatNode, { kind: 'reply' }>
  detailsOpen: boolean
  onToggleDetails: (replyId: string) => void
  canExpand?: boolean
  expanded?: boolean
  onToggleExpand?: () => void
  senderTitle?: string
  senderMascot?: SessionListItem['mascot']
}) {
  const streaming = Boolean(reply?.streaming)
  const { hasDetails } = reply && !streaming ? splitReplyForDisplay(reply) : { hasDetails: false }
  const stats = reply ? turnBarStats(reply) : null
  const hasMeta = Boolean(stats && turnBarHasMeta(stats))
  const sentLabel = user.ts != null ? formatSentAt(user.ts) : ''

  return (
    <div
      className="user-turn-bar box-border flex min-h-[30px] w-full items-center justify-between gap-3 overflow-hidden border-0 border-t border-(--biu-color-bg-muted) bg-(--biu-color-bg-subtle) px-(--biu-chat-pad-x) text-(length:--biu-chat-ui-font-size) leading-none text-(--biu-color-text-muted)"
      aria-label="回合摘要"
      data-testid="user-turn-bar"
    >
      <div className="flex min-h-full min-w-0 flex-1 items-center gap-2.5">
        {hasDetails && reply ? (
          <button
            type="button"
            className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-transparent bg-transparent py-0.5 pr-2 pl-1 text-(length:--biu-chat-ui-font-size) leading-none text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text-muted)${detailsOpen ? ' bg-(--biu-color-bg-hover) text-(--biu-color-text-muted)' : ''}`}
            aria-expanded={detailsOpen}
            aria-controls={`reply-details-${reply.id}`}
            data-testid="details-toggle"
            onClick={() => onToggleDetails(reply.id)}
          >
            {detailsOpen ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
            <span>Details</span>
          </button>
        ) : null}
        {hasMeta && stats ? <TurnStatsMeta stats={stats} toolTestId="user-tool-count" /> : null}
      </div>
      <div className="inline-flex shrink-0 items-center gap-1.5" data-testid="user-turn-bar-end">
        {canExpand && onToggleExpand ? (
          <button
            type="button"
            className="inline-grid size-[22px] cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
            aria-expanded={Boolean(expanded)}
            aria-label={expanded ? '收起请求全文' : '展开请求全文'}
            data-testid="user-expand-toggle"
            onClick={onToggleExpand}
          >
            {expanded ? <ChevronUpIcon className="size-3.5" /> : <ChevronDownIcon className="size-3.5" />}
          </button>
        ) : null}
        <UserSenderAvatar sender={user.sender} senderTitle={senderTitle} senderMascot={senderMascot} />
        {sentLabel ? (
          <span
            className="inline-flex shrink-0 items-center gap-1 text-(length:--biu-chat-ui-font-size) leading-none text-(--biu-color-text-muted) tabular-nums"
            title="发送时间"
            data-testid="user-sent-at"
          >
            <ClockIcon className="size-3" aria-hidden />
            <span>{sentLabel}</span>
          </span>
        ) : null}
        {reply && !streaming ? (
          reply.endReason && reply.endReason !== 'complete' ? (
            <span
              className="chat-reply-end-status tool-call-status is-fail"
              title="回合已取消"
              aria-label="回合已取消"
              data-testid="user-turn-end-status"
            >
              <XCircleIcon className="size-3" aria-hidden />
            </span>
          ) : (
            <span
              className="chat-reply-end-status tool-call-status is-ok"
              title="回合完成"
              aria-label="回合完成"
              data-testid="user-turn-end-status"
            >
              <CheckCircleIcon className="size-3" aria-hidden />
            </span>
          )
        ) : null}
      </div>
    </div>
  )
}

function UserSenderAvatar({
  sender,
  senderTitle,
  senderMascot,
}: {
  sender?: Extract<ChatNode, { kind: 'user' }>['sender']
  senderTitle?: string
  senderMascot?: SessionListItem['mascot']
}) {
  if (sender?.type === 'session') {
    const identity = resolveSessionMascot(sender.sessionId, senderMascot)
    return (
      <span
        className="grid size-[18px] shrink-0 place-items-center text-(--biu-color-text-subtle)"
        title={senderTitle || '代理'}
        data-testid="user-sender-mascot"
      >
        <StaticMascotMark identity={identity} size={16} title={senderTitle || identity.shape} />
      </span>
    )
  }
  return (
    <span
      className="grid size-[18px] shrink-0 place-items-center rounded-[5px] bg-(color-mix(in_srgb,var(--biu-color-text-subtle)_14%,transparent)) text-(--biu-color-text-subtle)"
      title="你"
      data-testid="user-sender-human"
      aria-hidden
    >
      <UserIcon className="size-3" />
    </span>
  )
}

const noopToggleDetails = (_replyId: string) => undefined

/** 未展开时用户气泡限高；仅真实超出才显示展开/收起。 */
export const USER_BUBBLE_CLAMP_PX = 80

export function userBubbleClips(el: { scrollHeight: number; clientHeight: number }): boolean {
  return el.scrollHeight > el.clientHeight + 1
}

function NodeView({
  node,
  replyForUser,
  detailsOpen,
  onToggleDetails = noopToggleDetails,
  onInspect,
  onFork,
  senderTitle,
  senderMascot,
  sessionId,
}: {
  node: ChatNode
  /** 用户消息发起的本回合回复（统计挂在用户气泡下） */
  replyForUser?: Extract<ChatNode, { kind: 'reply' }>
  detailsOpen?: boolean
  onToggleDetails?: (replyId: string) => void
  onInspect: (callId: string) => void
  onFork: (upToSeq?: number) => void | Promise<void>
  senderTitle?: string
  senderMascot?: SessionListItem['mascot']
  sessionId?: string
}) {
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const bubbleRef = useRef<HTMLDivElement>(null)
  const userText = node.kind === 'user' ? node.text : ''

  useLayoutEffect(() => {
    if (node.kind !== 'user') return
    const el = bubbleRef.current
    if (!el) return
    let deferredByResize = false
    const measure = () => {
      if (expanded) return
      if (el.closest('.is-resizing, .is-split-resizing')) {
        deferredByResize = true
        return
      }
      setOverflows(userBubbleClips(el))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    const onResizeEnd = () => {
      if (!deferredByResize) return
      deferredByResize = false
      measure()
    }
    window.addEventListener('biu:split-resize-end', onResizeEnd)
    return () => {
      ro.disconnect()
      window.removeEventListener('biu:split-resize-end', onResizeEnd)
    }
  }, [expanded, node.kind, userText])

  if (node.kind === 'user') {
    const picked = parsePicks(node.text)
    const canExpand = overflows || expanded
    return (
      <div
        className="chat-user-card"
        {...pickDomAttrs('message', node.id, pickPreview(picked.rest || node.text) || 'user')}
      >
        <div className="chat-user-card-body text-(--biu-color-text)">
          <div
            ref={bubbleRef}
            className={`w-full max-w-full border-0 bg-transparent p-0 text-(--biu-color-text) outline-none${expanded ? ' overflow-visible' : ' overflow-hidden'}`}
            style={expanded ? undefined : { maxHeight: USER_BUBBLE_CLAMP_PX }}
            data-testid="user-bubble"
            {...pickDomAttrs('message', node.id, pickPreview(picked.rest || node.text) || 'user')}
          >
            {node.kindTag === 'inject' ? (
              <div className="mb-1 text-(length:--biu-chat-ui-font-size) text-(--biu-color-text-subtle)">inject</div>
            ) : null}
            <UserBubbleEditor text={node.text} />
          </div>
          {node.images?.length ? <ImageThumbs images={node.images} /> : null}
        </div>
        <UserTurnBar
          user={node}
          reply={replyForUser}
          detailsOpen={Boolean(detailsOpen)}
          onToggleDetails={onToggleDetails}
          canExpand={canExpand}
          expanded={expanded}
          onToggleExpand={() => setExpanded((value) => !value)}
          senderTitle={senderTitle}
          senderMascot={senderMascot}
        />
      </div>
    )
  }

  if (node.kind === 'reply') {
    const streaming = Boolean(node.streaming)
    const expanded = streaming || Boolean(detailsOpen)
    return (
      <div
        className={`chat-reply-block${streaming ? ' is-streaming' : ''}${expanded ? ' is-details-open' : ''}`}
        id={`reply-details-${node.id}`}
        {...pickDomAttrs('reply', node.id, pickPreview(node.copyText) || 'reply')}
      >
        <div className="chat-reply-body">
          <ReplyParts node={node} onInspect={onInspect} expanded={expanded} />
          {sessionId && node.turn != null && node.contentEdits?.length ? (
            <ContentEditsTable files={node.contentEdits} sessionId={sessionId} turn={node.turn} />
          ) : null}
        </div>
        {!streaming ? (
          <div className="chat-reply-actions-row">
            <ReplyActions text={node.copyText} onFork={() => onFork(node.lastSeq)} />
          </div>
        ) : null}
      </div>
    )
  }

  return <div className="self-center text-xs text-(--biu-color-text-subtle)">{node.text}</div>
}

const NodeViewMemo = memo(NodeView)

function streamingTailLength(node: ChatNode | undefined): number {
  if (!node || node.kind !== 'reply') return 0
  const lastPart = node.parts.at(-1)
  if (lastPart && (lastPart.kind === 'assistant' || lastPart.kind === 'think')) {
    return lastPart.text.length
  }
  return node.copyText.length
}

/**
 * 消息列表：
 * - 非虚拟化模式（独立调用或短对话）：全量挂载，屏外绘制交给 content-visibility。
 * - 虚拟化模式（ChatThread 回合数 >= CHAT_VIRTUAL_THRESHOLD 且具备视口）：使用 @tanstack/react-virtual
 *   按回合动态测高虚拟化，避免上百回合全量 DOM 驻留。
 */
export const ChatNodeList = memo(function ChatNodeList({
  nodes,
  turns: pregroupedTurns,
  onInspect,
  onFork,
  sessions = [],
  sessionId,
  newestFirst = false,
  virtualize = false,
  scrollRef,
  scrollEpoch = 0,
  stickToBottomRef,
  pending = false,
  virtualScrollToRef,
}: {
  nodes: ChatNode[]
  /** 调用方已按回合分好组时直接复用，避免每帧重复 groupNodesIntoTurns(nodes) */
  turns?: ChatNode[][]
  onInspect: (callId: string) => void
  onFork: (upToSeq?: number) => void | Promise<void>
  sessions?: SessionListItem[]
  sessionId?: string
  newestFirst?: boolean
  virtualize?: boolean
  scrollRef?: RefObject<HTMLElement | null>
  scrollEpoch?: number
  stickToBottomRef?: RefObject<boolean>
  pending?: boolean
  virtualScrollToRef?: { current: ((index: number, opts?: { align?: 'start' | 'center' | 'end' | 'auto' }) => void) | null }
}) {
  const [detailsOpenByReply, setDetailsOpenByReply] = useState<Record<string, boolean>>({})

  const onToggleDetails = useCallback((replyId: string) => {
    setDetailsOpenByReply((prev) => ({ ...prev, [replyId]: !prev[replyId] }))
  }, [])

  const grouped = useMemo(() => pregroupedTurns ?? groupNodesIntoTurns(nodes), [pregroupedTurns, nodes])
  const replyForUserById = useMemo(() => {
    const map = new Map<string, Extract<ChatNode, { kind: 'reply' }>>()
    for (let t = 0; t < grouped.length; t += 1) {
      const turn = grouped[t]!
      const first = turn[0]
      if (!first || first.kind !== 'user') continue
      for (let j = 1; j < turn.length; j += 1) {
        const next = turn[j]!
        if (next.kind === 'reply') {
          map.set(first.id, next)
          break
        }
      }
    }
    return map
  }, [grouped])
  const sessionById = useMemo(() => {
    const map = new Map<string, SessionListItem>()
    for (let i = 0; i < sessions.length; i += 1) map.set(sessions[i]!.id, sessions[i]!)
    return map
  }, [sessions])
  const liveTurnId = grouped.at(-1)?.[0]?.id
  const turns = useMemo(() => (newestFirst ? [...grouped].reverse() : grouped), [grouped, newestFirst])

  const virtualizerRef = useRef<Virtualizer<HTMLElement, Element> | null>(null)
  const inEffectOrMeasureRef = useRef(false)
  const [virtualSnapshot, setVirtualSnapshot] = useState<TurnVirtualSnapshot>({ items: [], totalSize: 0 })

  const syncSnapshot = useCallback((instance: Virtualizer<HTMLElement, Element>, sync: boolean) => {
    const next: TurnVirtualSnapshot = {
      items: instance.getVirtualItems(),
      totalSize: instance.getTotalSize(),
    }
    const apply = () => setVirtualSnapshot((prev) => (sameTurnVirtualSnapshot(prev, next) ? prev : next))
    if (sync && !inEffectOrMeasureRef.current) {
      flushSync(apply)
    } else {
      apply()
    }
  }, [])

  useLayoutEffect(() => {
    const instance = new Virtualizer<HTMLElement, Element>({
      count: 0,
      getScrollElement: () => null,
      estimateSize: () => 220,
      overscan: 4,
      enabled: false,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      onChange: (inst, sync) => syncSnapshot(inst, sync),
    })
    virtualizerRef.current = instance
    const unmount = instance._didMount()
    return () => {
      unmount()
      virtualizerRef.current = null
    }
  }, [syncSnapshot])

  useLayoutEffect(() => {
    const instance = virtualizerRef.current
    if (!instance) return
    const lastIdx = turns.length - 1
    runWithFlag(inEffectOrMeasureRef, () => {
      instance.setOptions({
        ...instance.options,
        count: virtualize ? turns.length : 0,
        getScrollElement: () => scrollRef?.current ?? null,
        getItemKey: (index) => turns[index]?.[0]?.id ?? index,
        estimateSize: () => 220,
        overscan: 4,
        enabled: virtualize,
        measureElement: (el) => {
          const h = Math.round(el.getBoundingClientRect().height) || (el as HTMLElement).offsetHeight
          return h > 0 ? h : 220
        },
        rangeExtractor: (range) => {
          const indices = defaultRangeExtractor(range)
          if (
            lastIdx >= 0 &&
            (pending || stickToBottomRef?.current) &&
            indices[indices.length - 1] !== lastIdx
          ) {
            indices.push(lastIdx)
          }
          return indices
        },
        observeElementRect,
        observeElementOffset,
        scrollToFn: elementScroll,
        onChange: (inst, sync) => syncSnapshot(inst, sync),
      })
      instance._willUpdate()
      syncSnapshot(instance, false)
    })
    if (virtualScrollToRef) {
      virtualScrollToRef.current = virtualize
        ? (index, opts) => {
            virtualizerRef.current?.scrollToIndex(index, opts)
          }
        : null
    }
    return () => {
      if (virtualScrollToRef) virtualScrollToRef.current = null
    }
  }, [turns, virtualize, scrollRef, scrollEpoch, stickToBottomRef, pending, syncSnapshot, virtualScrollToRef])

  const measureElement = useCallback((el: Element | null) => {
    const instance = virtualizerRef.current
    if (!instance) return
    runWithFlag(inEffectOrMeasureRef, () => {
      instance.measureElement(el)
    })
  }, [])

  const renderTurn = (turn: ChatNode[]) => {
    const anchor = turn[0]!
    return (
      <div
        key={anchor.id}
        className={`chat-turn${anchor.id === liveTurnId ? ' is-live' : ''}`}
        data-testid="chat-turn"
        data-turn-anchor={anchor.id}
        {...pickDomAttrs('turn', anchor.id, pickPreview(anchor.kind === 'user' ? anchor.text : anchor.id) || 'turn')}
      >
        {turn.map((node) => {
          const replyForUser = node.kind === 'user' ? replyForUserById.get(node.id) : undefined
          const replyIdForDetails = node.kind === 'reply' ? node.id : replyForUser?.id
          const detailsOpen = replyIdForDetails ? Boolean(detailsOpenByReply[replyIdForDetails]) : false
          const senderSession =
            node.kind === 'user' && node.sender?.type === 'session'
              ? sessionById.get(node.sender.sessionId)
              : undefined
          const stickyUser = node.kind === 'user' ? 'sticky top-0 z-1 bg-transparent' : ''
          const skipPaint =
            !virtualize && (node.kind === 'reply' || node.kind === 'turn') && anchor.id !== liveTurnId
              ? '[content-visibility:auto] [contain-intrinsic-size:auto_160px]'
              : ''
          return (
            <div
              key={node.id}
              className={[stickyUser, skipPaint].filter(Boolean).join(' ')}
              data-node-id={node.id}
              data-chat-kind={node.kind}
              {...(node.kind === 'user'
                ? pickDomAttrs('message', node.id, pickPreview(node.text) || 'user')
                : node.kind === 'reply'
                  ? pickDomAttrs('reply', node.id, pickPreview(node.copyText) || 'reply')
                  : pickDomAttrs('turn', node.id, node.text))}
            >
              <NodeViewMemo
                node={node}
                replyForUser={replyForUser}
                detailsOpen={detailsOpen}
                onToggleDetails={onToggleDetails}
                onInspect={onInspect}
                onFork={onFork}
                senderTitle={senderSession?.title}
                senderMascot={senderSession?.mascot}
                sessionId={sessionId}
              />
            </div>
          )
        })}
      </div>
    )
  }

  if (virtualize) {
    const vItems = virtualSnapshot.items
    return (
      <div
        className="chat-node-list chat-node-list-virtual"
        data-testid="chat-virtual-list"
        style={{
          position: 'relative',
          width: '100%',
          height: `${virtualSnapshot.totalSize}px`,
        }}
      >
        {vItems.map((virtualRow) => {
          const turn = turns[virtualRow.index]
          if (!turn) return null
          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              ref={measureElement}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualRow.start}px)`,
                paddingBottom: virtualRow.index < turns.length - 1 ? 'var(--biu-chat-gap)' : undefined,
              }}
            >
              {renderTurn(turn)}
            </div>
          )
        })}
      </div>
    )
  }

  return <div className="chat-node-list">{turns.map((turn) => renderTurn(turn))}</div>
})

export const ChatThread = memo(function ChatThread(props: SlotProps) {
  const useSessionView = props.useSessionView as ReturnType<typeof bindSessionView>
  const sessionView = props.sessionView as SessionViewService
  const forceVirtualize = Boolean((props as { forceVirtualize?: boolean }).forceVirtualize)
  const sessionSource = sessionView ?? useSessionView
  const navigate = useNavigate()
  const nodes = useSessionViewValue(sessionSource, (state) => state.nodes)
  const sessionId = useSessionViewValue(sessionSource, (state) => state.sessionId)
  const switchingSession = useSessionViewValue(sessionSource, (state) => state.switchingSession)
  const turns = useMemo(() => groupNodesIntoTurns(nodes), [nodes])
  const totalTurns = turns.length
  const [revealStart, setRevealStart] = useState(() => firstPaintStartIndex(totalTurns))
  const [trackedSessionId, setTrackedSessionId] = useState(sessionId)
  const [trackedTotal, setTrackedTotal] = useState(totalTurns)
  const [revealPending, setRevealPending] = useState(false)
  const [hasMeasuredViewport, setHasMeasuredViewport] = useState(forceVirtualize)
  let nextRevealPending = revealPending
  if (sessionId !== trackedSessionId) {
    setTrackedSessionId(sessionId)
    // 切会话时先留着上一段画面，回合数还是旧的，这时重算会把新会话切成空白。
    nextRevealPending = true
    setRevealPending(true)
  }
  const revealStale = totalTurns > 0 && revealStart >= totalTurns
  if (
    !switchingSession &&
    (nextRevealPending || (trackedTotal === 0 && totalTurns > 0) || revealStale)
  ) {
    if (nextRevealPending) setRevealPending(false)
    if (trackedTotal !== totalTurns) setTrackedTotal(totalTurns)
    const next = revealStartForMemory(nodes, recalledChatScroll(sessionId), totalTurns)
    if (next !== revealStart) setRevealStart(next)
  } else if (!switchingSession && trackedTotal !== totalTurns) {
    setTrackedTotal(totalTurns)
  }
  const virtualize = (forceVirtualize || hasMeasuredViewport) && totalTurns >= CHAT_VIRTUAL_THRESHOLD
  const mountedTurns = useMemo(() => {
    if (virtualize) return turns
    if (turns.length === 0) return turns
    const start = revealStart >= turns.length ? firstPaintStartIndex(turns.length) : revealStart
    return start <= 0 ? turns : turns.slice(start)
  }, [turns, revealStart, virtualize])
  const pending = useSessionViewValue(sessionSource, (state) => state.pending)
  const sessions = useSessionViewValue(sessionSource, (state) => state.sessions)
  const error = useSessionViewValue(sessionSource, (state) => state.error)
  const hasMoreOlder = useSessionViewValue(sessionSource, (state) => state.hasMoreOlder)
  const loadingOlder = useSessionViewValue(sessionSource, (state) => state.loadingOlder)
  const rootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLElement | null>(null)
  const virtualScrollToRef = useRef<((index: number, opts?: { align?: 'start' | 'center' | 'end' | 'auto' }) => void) | null>(null)
  const stickToBottomRef = useRef(true)
  const followedUserRef = useRef('')
  const followAnchorRef = useRef<string | null>(null)
  const followHintsCacheRef = useRef<FollowHintsCache | null>(null)
  const cachedPaddingBottomRef = useRef<number | undefined>(undefined)
  const ignoreNextScrollRef = useRef(false)
  const adjustingScrollRef = useRef(false)
  const sessionIdRef = useRef(sessionId)
  useLayoutEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])
  const restoredForRef = useRef<string | null>(null)
  const holdOlderRef = useRef(false)
  const maxScrollRef = useRef(0)
  const prependHeightRef = useRef(0)
  const previousRevealStartRef = useRef(revealStart)
  const prefetchingRef = useRef(false)
  const [scrollEpoch, setScrollEpoch] = useState(0)

  const onInspect = useCallback(
    (callId: string) => {
      sessionView.inspectCall(callId)
    },
    [sessionView],
  )

  const onFork = useCallback((upToSeq?: number) => {
    return sessionView.forkCurrent(upToSeq != null ? { upToSeq } : undefined).then((id) => {
      navigate(`/agents/${id}`)
    })
  }, [sessionView, navigate])

  const [outlineJump, setOutlineJump] = useState(0)
  const outlineTargetRef = useRef<string | null>(null)
  const nodesRef = useRef(nodes)
  const turnsRef = useRef(turns)
  useLayoutEffect(() => {
    nodesRef.current = nodes
    turnsRef.current = turns
  }, [nodes, turns])
  useEffect(() => {
    const onGo = (event: Event) => {
      const id = nodeIdFromOutlineEvent(event)
      if (!id) return
      const idx = turnIndexContaining(nodesRef.current, id, turnsRef.current)
      if (idx < 0) return
      outlineTargetRef.current = id
      if (virtualScrollToRef.current) {
        virtualScrollToRef.current(idx, { align: 'start' })
      } else {
        setRevealStart((start) => Math.min(start, idx))
      }
      setOutlineJump((value) => value + 1)
    }
    return onAppEvent('biu:chat-outline-go', (_detail, event) => onGo(event))
  }, [])

  useLayoutEffect(() => {
    const id = outlineTargetRef.current
    if (!id) return
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id
    const scrollTo = () => {
      const el = document.querySelector<HTMLElement>(`[data-node-id="${escaped}"]`)
      if (!el) return false
      outlineTargetRef.current = null
      el.scrollIntoView({ block: 'start', behavior: 'smooth' })
      return true
    }
    if (scrollTo()) return
    const frame = requestAnimationFrame(() => {
      scrollTo()
    })
    return () => cancelAnimationFrame(frame)
  }, [mountedTurns, revealStart, outlineJump])

  useLayoutEffect(() => {
    if (scrollRef.current && scrollRef.current.isConnected) return
    const parent = findScrollParent(rootRef.current)
    if (parent && parent !== scrollRef.current) {
      scrollRef.current = parent
      cachedPaddingBottomRef.current = Number.parseFloat(getComputedStyle(parent).paddingBottom) || 0
      setHasMeasuredViewport(forceVirtualize || parent.clientHeight > 0)
      setScrollEpoch((value) => value + 1)
    }
  }, [sessionId, nodes.length > 0, forceVirtualize])

  useLayoutEffect(() => {
    const parent = scrollRef.current
    if (!parent) return
    const syncViewport = () => {
      cachedPaddingBottomRef.current = Number.parseFloat(getComputedStyle(parent).paddingBottom) || 0
      setHasMeasuredViewport(forceVirtualize || parent.clientHeight > 0)
    }
    syncViewport()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncViewport)
    ro.observe(parent)
    return () => ro.disconnect()
  }, [scrollEpoch, forceVirtualize])

  useLayoutEffect(() => {
    const mem = recalledChatScroll(sessionId)
    stickToBottomRef.current = !mem || mem.kind === 'bottom'
    restoredForRef.current = null
    prependHeightRef.current = 0
    previousRevealStartRef.current = revealStart
    holdOlderRef.current = mem?.kind === 'pin'
    maxScrollRef.current = 0
    followedUserRef.current = ''
    followAnchorRef.current = null
    followHintsCacheRef.current = null
    ignoreNextScrollRef.current = false
  }, [sessionId])

  useEffect(() => {
    return () => {
      const parent = scrollRef.current
      const id = sessionIdRef.current
      if (id && parent) rememberChatScroll(id, captureChatScroll(parent))
    }
  }, [])

  const latestUserId = useMemo(() => findLatestUserId(mountedTurns), [mountedTurns])

  const applyFollow = useCallback((parent: HTMLElement) => {
    runFollowWithScrollLock(
      adjustingScrollRef,
      parent,
      followAnchorRef.current,
      followHintsCacheRef,
      cachedPaddingBottomRef.current,
    )
  }, [])

  useLayoutEffect(() => {
    if (!pending || !latestUserId) return
    if (followedUserRef.current === latestUserId && followAnchorRef.current === latestUserId) return
    const parent = scrollRef.current
    stickToBottomRef.current = true
    followAnchorRef.current = latestUserId
    followHintsCacheRef.current = null
    if (!parent) return
    followedUserRef.current = latestUserId
    applyFollow(parent)
  }, [pending, latestUserId, scrollEpoch, applyFollow])

  useEffect(() => {
    const parent = scrollRef.current
    if (!parent) return

    const maybePrefetchOlder = () => {
      if (!hasMoreOlder || loadingOlder || prefetchingRef.current) return
      if (parent.scrollTop > PREFETCH_OLDER_PX) return
      const beforeHeight = parent.scrollHeight
      const beforeTop = parent.scrollTop
      prefetchingRef.current = true
      void sessionView
        .loadOlder()
        .then((loaded) => {
          if (!loaded) return
          requestAnimationFrame(() => {
            if (beforeTop <= PIN_TOP_SLACK_PX) return
            parent.scrollTop = beforeTop + (parent.scrollHeight - beforeHeight)
          })
        })
        .finally(() => {
          prefetchingRef.current = false
        })
    }

    let lastTop = parent.scrollTop
    const releaseFollow = () => {
      stickToBottomRef.current = false
      followAnchorRef.current = null
    }
    const applyStick = (scrollingUp: boolean) => {
      const was = stickToBottomRef.current
      const next = nextStickToLatest({
        stuck: was,
        distanceFromBottom: distanceFromChatBottom(parent),
        scrollTop: parent.scrollTop,
        scrollingUp,
      })
      if (!next || (!was && next)) followAnchorRef.current = null
      stickToBottomRef.current = next
    }
    const onScroll = () => {
      if (adjustingScrollRef.current || ignoreNextScrollRef.current) {
        ignoreNextScrollRef.current = false
        lastTop = parent.scrollTop
        maybePrefetchOlder()
        return
      }
      applyStick(parent.scrollTop < lastTop - 0.5)
      lastTop = parent.scrollTop
      maybePrefetchOlder()
    }
    const onWheel = (event: WheelEvent) => {
      // 滚轮先于 scroll；必须立刻松钉，否则 ResizeObserver / 贴底 layout 会把位移拽回去。
      if (event.deltaY < 0) releaseFollow()
    }
    let lastTouchY = 0
    const onTouchStart = (event: TouchEvent) => {
      lastTouchY = event.touches[0]?.clientY ?? 0
    }
    const onTouchMove = (event: TouchEvent) => {
      const nextY = event.touches[0]?.clientY ?? lastTouchY
      if (nextY > lastTouchY + 0.5) releaseFollow()
      lastTouchY = nextY
    }
    let rememberTimer: number | null = null
    const flushRemember = () => {
      if (rememberTimer != null) {
        window.clearTimeout(rememberTimer)
        rememberTimer = null
      }
      const id = sessionIdRef.current
      if (id && restoredForRef.current === id) rememberChatScroll(id, captureChatScroll(parent))
    }
    const onUserScroll = () => {
      onScroll()
      maxScrollRef.current = Math.max(maxScrollRef.current, parent.scrollTop)
      if (holdOlderRef.current && maxScrollRef.current > PREFETCH_OLDER_PX && parent.scrollTop <= PREFETCH_OLDER_PX) {
        holdOlderRef.current = false
      }
      if (rememberTimer != null) window.clearTimeout(rememberTimer)
      rememberTimer = window.setTimeout(flushRemember, 120)
    }
    onScroll()
    parent.addEventListener('scroll', onUserScroll, { passive: true })
    parent.addEventListener('wheel', onWheel, { passive: true })
    parent.addEventListener('touchstart', onTouchStart, { passive: true })
    parent.addEventListener('touchmove', onTouchMove, { passive: true })
    return () => {
      if (rememberTimer != null) flushRemember()
      parent.removeEventListener('scroll', onUserScroll)
      parent.removeEventListener('wheel', onWheel)
      parent.removeEventListener('touchstart', onTouchStart)
      parent.removeEventListener('touchmove', onTouchMove)
    }
  }, [sessionId, scrollEpoch, hasMoreOlder, loadingOlder, sessionView])

  useEffect(() => {
    const root = rootRef.current
    const parent = scrollRef.current
    if (!root || !parent) return
    let deferredByResize = false
    const pin = () => {
      if (!stickToBottomRef.current) return
      if (root.closest('.is-resizing, .is-split-resizing')) {
        deferredByResize = true
        return
      }
      applyFollow(parent)
    }
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(pin)
    ro.observe(root)
    const onResizeEnd = () => {
      cachedPaddingBottomRef.current = Number.parseFloat(getComputedStyle(parent).paddingBottom) || 0
      if (!deferredByResize) return
      deferredByResize = false
      pin()
    }
    window.addEventListener('biu:split-resize-end', onResizeEnd)
    return () => {
      ro.disconnect()
      window.removeEventListener('biu:split-resize-end', onResizeEnd)
    }
  }, [sessionId, scrollEpoch, applyFollow])

  // 虚拟化模式下由 @tanstack/react-virtual 按视口动态挂载，不再把所有历史回合分帧全量塞入 DOM
  useEffect(() => {
    if (virtualize || revealStart <= 0) return
    if (holdOlderRef.current) return
    const parent = scrollRef.current
    const fast = parent
      ? shouldRevealFast({
          scrollTop: parent.scrollTop,
          scrollHeight: parent.scrollHeight,
          clientHeight: parent.clientHeight,
        })
      : true
    const bump = () => startTransition(() => setRevealStart((start) => bumpRevealStart(start)))
    if (fast) {
      const id = requestAnimationFrame(bump)
      return () => cancelAnimationFrame(id)
    }
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(bump, { timeout: 90 })
      return () => cancelIdleCallback(id)
    }
    const t = window.setTimeout(bump, 40)
    return () => clearTimeout(t)
  }, [virtualize, revealStart, totalTurns, sessionId, scrollEpoch])

  const lastNode = mountedTurns.at(-1)?.at(-1)
  const stickKey =
    lastNode?.kind === 'reply' && lastNode.streaming
      ? `${lastNode.id}:${Math.floor(streamingTailLength(lastNode) / 96)}:1`
      : `${mountedTurns.length}:${pending ? 1 : 0}:${error ?? ''}`

  useLayoutEffect(() => {
    const parent = scrollRef.current
    if (!parent) return
    const mem = recalledChatScroll(sessionId)
    if (sessionId && restoredForRef.current !== sessionId && mem?.kind === 'pin') {
      if (virtualize && virtualScrollToRef.current) {
        const idx = turnIndexContaining(nodesRef.current, mem.nodeId, turnsRef.current)
        if (idx >= 0) {
          virtualScrollToRef.current(idx, { align: 'start' })
          restoredForRef.current = sessionId
          stickToBottomRef.current = false
          prependHeightRef.current = parent.scrollHeight
          previousRevealStartRef.current = revealStart
          return
        }
      }
      if (restoreChatScroll(parent, mem)) {
        restoredForRef.current = sessionId
        stickToBottomRef.current = false
        prependHeightRef.current = parent.scrollHeight
        previousRevealStartRef.current = revealStart
        return
      }
      previousRevealStartRef.current = revealStart
      return
    }
    if (sessionId) restoredForRef.current = sessionId
    const revealedOlder = !virtualize && didRevealOlderTurns(previousRevealStartRef.current, revealStart)
    if (stickToBottomRef.current) {
      if (mountedTurns.length > 0) applyFollow(parent)
    } else if (revealedOlder && prependHeightRef.current) {
      const delta = parent.scrollHeight - prependHeightRef.current
      // 钉在顶上看更早内容时不要把 scrollTop 往下拽，否则会和上滑抢位置、抖死。
      if (delta && parent.scrollTop > PIN_TOP_SLACK_PX) parent.scrollTop += delta
    }
    prependHeightRef.current = parent.scrollHeight
    previousRevealStartRef.current = revealStart
  }, [stickKey, mountedTurns.length, revealStart, sessionId, virtualize, applyFollow])

  if (nodes.length === 0 && !pending && !error && !switchingSession) {
    return <div className="w-full" data-testid="chat-empty" />
  }

  if (nodes.length === 0 && switchingSession && !error) {
    return (
      <div
        className="biu-loading-delayed flex w-full flex-col gap-5 py-4"
        data-testid="chat-loading-skeleton"
        aria-busy="true"
        aria-live="polite"
      >
        <div className="flex justify-end">
          <div className="biu-skeleton-bar h-9 w-[52%] max-w-[320px] rounded-2xl" />
        </div>
        <div className="flex flex-col gap-2.5">
          <div className="biu-skeleton-bar h-3.5 w-[86%] rounded-md" />
          <div className="biu-skeleton-bar h-3.5 w-[74%] rounded-md" />
          <div className="biu-skeleton-bar h-3.5 w-[48%] rounded-md" />
        </div>
        <div className="flex justify-end">
          <div className="biu-skeleton-bar h-9 w-[38%] max-w-[240px] rounded-2xl" />
        </div>
        <div className="flex flex-col gap-2.5">
          <div className="biu-skeleton-bar h-3.5 w-[90%] rounded-md" />
          <div className="biu-skeleton-bar h-3.5 w-[64%] rounded-md" />
        </div>
        <span className="sr-only">正在加载对话</span>
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      className="w-full"
      data-chat-virtual={virtualize ? '1' : '0'}
      data-chat-reveal-start={virtualize ? 0 : revealStart}
      data-switching={switchingSession ? '1' : undefined}
      style={switchingSession ? { opacity: 'var(--biu-opacity-70)', transition: 'opacity var(--biu-duration-normal) var(--biu-ease-standard)' } : undefined}
    >
      {loadingOlder ? (
        <div className="mb-3 flex justify-center">
          <span className="inline-flex items-center gap-2 rounded-full bg-(--biu-color-bg-muted) px-3 py-1 text-[11.5px] text-(--biu-color-text-muted)">
            <span className="size-1.5 animate-pulse rounded-full bg-(--biu-color-text-subtle)" aria-hidden />
            加载更早消息
          </span>
        </div>
      ) : null}
      <ChatNodeList
        nodes={nodes}
        turns={mountedTurns}
        onInspect={onInspect}
        onFork={onFork}
        sessions={sessions}
        sessionId={sessionId ?? undefined}
        virtualize={virtualize}
        scrollRef={scrollRef}
        scrollEpoch={scrollEpoch}
        stickToBottomRef={stickToBottomRef}
        pending={pending}
        virtualScrollToRef={virtualScrollToRef}
      />
      {error ? (
        <div className="mt-4 rounded-xl bg-(--biu-color-danger-muted) px-3 py-2 text-sm text-(--biu-color-danger)">{error}</div>
      ) : null}
    </div>
  )
})
