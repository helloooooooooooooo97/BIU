import './chat-dock.css'
import { memo, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  CircleStackIcon,
  ClockIcon,
  HashtagIcon,
  Square3Stack3DIcon,
  WrenchScrewdriverIcon,
} from '@heroicons/react/16/solid'
import type { SlotProps } from '@biu/web-slots'
import { bindSessionView, useSessionViewValue, type SessionViewService } from '@biu/web-session-view'
import { UsageInline } from './usage-inline.tsx'
import { MarkdownBody } from './markdown.tsx'
import { splitReplyForDisplay } from './reply-display.ts'
import { useT } from '@biu/public-i18n/react'
import { CHAT_I18N_NS } from './locales/index.ts'
import {
  extractLiveHud,
  formatDuration,
  getHudReplyId,
  listReplyNodes,
  liveStreamingReply,
  setHudReplyId,
  subscribeHudReplyId,
  turnBarHasMeta,
  turnBarStats,
  type TurnBarStats,
} from './live-hud.ts'

export function MetaItem({
  icon,
  value,
  title,
  stat,
}: {
  icon: ReactNode
  value: ReactNode
  title: string
  stat?: string
}) {
  return (
    <span className="chat-reply-meta-item" title={title} data-stat={stat}>
      <span className="chat-reply-meta-icon" aria-hidden>
        {icon}
      </span>
      <span className="chat-reply-meta-value">{value}</span>
    </span>
  )
}

export function TurnStatsMeta({
  stats,
  toolTestId,
}: {
  stats: TurnBarStats
  toolTestId?: string
}) {
  const t = useT(CHAT_I18N_NS)
  if (!turnBarHasMeta(stats)) return null
  return (
    <div className="chat-reply-meta">
      {stats.turn != null ? (
        <MetaItem icon={<HashtagIcon className="size-3" />} value={stats.turn} title={t('hud.turnTitle', { turn: stats.turn })} stat="turn" />
      ) : null}
      {stats.stepCount != null ? (
        <MetaItem
          icon={<Square3Stack3DIcon className="size-3" />}
          value={stats.stepCount}
          title={t('hud.stepsTitle', { count: stats.stepCount })}
          stat="step"
        />
      ) : null}
      <MetaItem
        icon={<WrenchScrewdriverIcon className="size-3" />}
        value={<span data-testid={toolTestId}>{stats.toolCount}</span>}
        title={t('hud.toolsTitle', { count: stats.toolCount })}
        stat="tools"
      />
      {stats.durationMs != null ? (
        <MetaItem
          icon={<ClockIcon className="size-3" />}
          value={formatDuration(stats.durationMs)}
          title={t('hud.durationTitle')}
          stat="duration"
        />
      ) : null}
      {stats.usage ? (
        <MetaItem icon={<CircleStackIcon className="size-3" />} value={<UsageInline usage={stats.usage} />} title={t('hud.tokenUsageTitle')} stat="usage" />
      ) : null}
    </div>
  )
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [active])
  return now
}

export function ChatLiveMetrics(props: { useSessionView: ReturnType<typeof bindSessionView> }) {
  const nodes = useSessionViewValue(props.useSessionView, (state) => state.nodes)
  const live = liveStreamingReply(nodes)
  const now = useNow(Boolean(live))
  if (!live) return null
  const stats = turnBarStats(live, now)
  if (!turnBarHasMeta(stats)) return null
  return (
    <div className="chat-dock-toolbar-mid" data-testid="chat-live-hud" aria-live="polite">
      <div className="chat-live-hud-metrics">
        <div className="chat-live-hud-metrics-body">
          <TurnStatsMeta stats={stats} toolTestId="chat-live-hud-tool" />
        </div>
      </div>
    </div>
  )
}

const ChatLiveHudBody = memo(function ChatLiveHudBody(props: SlotProps) {
  const sessionSource =
    (props.sessionView as SessionViewService | undefined) ??
    (props.useSessionView as ReturnType<typeof bindSessionView> | undefined)
  const nodes = useSessionViewValue(sessionSource, (state) => state.nodes)
  const agentStep = useSessionViewValue(sessionSource, (state) => state.agentStep)
  const replyId = useSyncExternalStore(subscribeHudReplyId, getHudReplyId, () => null)
  const hud = extractLiveHud(nodes, agentStep, replyId)
  const replies = listReplyNodes(nodes)
  const selected =
    (hud.replyId ? replies.find((row) => row.id === hud.replyId) : undefined) ?? replies.at(-1)

  useEffect(() => {
    const list = listReplyNodes(nodes)
    if (replyId && list.some((row) => row.id === replyId)) return
    if (!list.length) return
    setHudReplyId(null)
  }, [nodes, replyId])

  if (!selected) return null
  const { finalParts } = splitReplyForDisplay(selected)
  const text = finalParts
    .filter((part) => part.kind === 'assistant')
    .map((part) => part.text)
    .join('\n\n')
    .trim()
  if (!text) return null

  return (
    <div className="chat-live-hud" data-testid="chat-live-hud-flash-wrap" aria-live="polite">
      <div className="chat-live-hud-flash is-output" data-testid="chat-live-hud-flash">
        <MarkdownBody text={text} streaming={Boolean(selected.streaming)} />
      </div>
    </div>
  )
})

/**
 * Hidden by default (`.chat-live-hud` is permanently `display: none` in dock CSS).
 * Returns `null` before subscribing or rendering Markdown unless explicitly mounted with `visible`.
 */
export const ChatLiveHud = memo(function ChatLiveHud(props: SlotProps & { visible?: boolean }) {
  if (!props.visible) return null
  return <ChatLiveHudBody {...props} />
})
