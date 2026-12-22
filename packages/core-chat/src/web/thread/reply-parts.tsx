import { memo, useMemo, useState, type ReactNode } from 'react'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import {
  ArrowRightCircleIcon,
  CheckIcon,
  ClockIcon,
  CircleStackIcon,
  LanguageIcon,
  Square2StackIcon,
  Square3Stack3DIcon,
  WrenchScrewdriverIcon,
} from '@heroicons/react/16/solid'
import type { SessionRuntime } from '@biu/types/session'
import {
  formatTokens,
  type ChatNode,
  type ChatReplyPart,
  type ChatStepStat,
  type TrajectoryUsage,
} from '@biu/web-session-view'
import { pickDomAttrs, pickPreview } from '@biu/core-pick/web'
import { useT } from '@biu/public-i18n/react'
import type { TranslateFn } from '@biu/public-i18n'
import { ForkGlyph } from '../fork-glyph.tsx'
import { formatDuration } from '../live-hud.ts'
import { MetaItem } from '../live-hud.tsx'
import { CHAT_I18N_NS } from '../locales/index.ts'
import { MarkdownBody } from '../markdown.tsx'
import { splitReplyForDisplay } from '../reply-display.ts'
import { StreamingPlainText } from '../stream-smooth.tsx'
import { ToolCard } from '../tool-card.tsx'
import { UsageInline } from '../usage-inline.tsx'

function stepLabel(step: number) {
  return `Step ${step + 1}`
}

/**
 * ACP 模式下 runner 会为单回合包一层合成 step: 0，若无真实多步则隐藏重复的 .chat-step-bar。
 * native 及未显式标记 runtime 的老会话保持原样渲染。
 */
export function shouldShowStepBars(
  node: Extract<ChatNode, { kind: 'reply' }>,
  runtime?: SessionRuntime,
): boolean {
  if (runtime !== 'acp') return true
  if ((node.steps?.length ?? 0) > 1 || (node.stepCount ?? 0) > 1) return true
  const distinctSteps = new Set<number>()
  for (const part of node.parts) {
    if (part.step == null) continue
    distinctSteps.add(part.step)
    if (distinctSteps.size > 1) return true
  }
  return false
}

const StepBar = memo(function StepBar({ stat, replyId }: { stat: ChatStepStat; replyId: string }) {
  const t = useT(CHAT_I18N_NS)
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
          title={t('thread.stepTokenUsage')}
        />
        <MetaItem icon={<WrenchScrewdriverIcon className="size-3" />} value={stat.toolCount} title={t('thread.stepTools', { count: stat.toolCount })} />
        <MetaItem
          icon={<LanguageIcon className="size-3" />}
          value={formatTokens(stat.messageChars)}
          title={t('thread.stepMessageChars', { chars: formatTokens(stat.messageChars) })}
        />
        {stat.durationMs != null ? (
          <MetaItem
            icon={<ClockIcon className="size-3" />}
            value={formatDuration(stat.durationMs)}
            title={t('thread.stepDuration')}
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
  t,
}: {
  parts: ChatReplyPart[]
  stepMap: Map<number, ChatStepStat>
  onInspect: (callId: string) => void
  showSteps: boolean
  replyId: string
  streaming: boolean
  t: TranslateFn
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
      const partStreaming = streaming && Boolean(part.streaming)
      elements.push(
        <div
          key={part.id}
          className="chat-think-body text-[length:var(--biu-font-size-3)] leading-5 text-(--biu-color-text-subtle)"
          data-testid="chat-think"
          {...pickDomAttrs('message', part.id, pickPreview(part.text) || 'think')}
        >
          <div className="mb-1 text-[length:var(--biu-font-size-2)] font-medium tracking-wide">{t('thread.thinking')}</div>
          {part.text ? (
            <StreamingPlainText
              text={part.text}
              streaming={partStreaming}
              className="whitespace-pre-wrap"
              paragraphClassName="chat-think-para"
            />
          ) : partStreaming ? (
            <span className="chat-stream-pending-dot" aria-hidden="true" />
          ) : null}
        </div>,
      )
    } else if (part.kind === 'assistant') {
      const partStreaming = streaming && Boolean(part.streaming)
      elements.push(
        <div
          key={part.id}
          className="chat-assistant-body"
          {...pickDomAttrs('message', part.id, pickPreview(part.text) || 'assistant')}
        >
          {part.text ? (
            <MarkdownBody text={part.text} streaming={partStreaming} />
          ) : partStreaming ? (
            <span className="chat-stream-pending-dot" aria-hidden="true" />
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
  const t = useT(CHAT_I18N_NS)
  return <>{renderReplyPartList({ parts, stepMap, onInspect, showSteps, replyId, streaming, t })}</>
})

export const ReplyParts = memo(function ReplyParts({
  node,
  onInspect,
  expanded,
  runtime,
}: {
  node: Extract<ChatNode, { kind: 'reply' }>
  onInspect: (callId: string) => void
  /** true：展开渲染 Details；false：条件卸载折叠中的思考/工具节点，避免挂载上千隐藏 DOM */
  expanded: boolean
  runtime?: SessionRuntime
}) {
  const stepMap = useMemo(() => new Map((node.steps ?? []).map((item) => [item.step, item])), [node.steps])
  const streaming = Boolean(node.streaming)
  const split = useMemo(() => (streaming ? null : splitReplyForDisplay(node)), [node, streaming])
  const allowStepBars = useMemo(() => shouldShowStepBars(node, runtime), [node, runtime])

  // 流式中结构还在变，整段展开渲染
  if (streaming || !split) {
    return (
      <ReplyPartList
        parts={node.parts}
        stepMap={stepMap}
        onInspect={onInspect}
        showSteps={allowStepBars}
        replyId={node.id}
        streaming={streaming}
      />
    )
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
            showSteps={allowStepBars}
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
        showSteps={expanded && allowStepBars}
        replyId={node.id}
        streaming={streaming}
      />
    </>
  )
})

export function ReplyActions({
  text,
  onFork,
  onHandoff,
}: {
  text: string
  onFork: () => void | Promise<void>
  onHandoff?: () => void
}) {
  const t = useT(CHAT_I18N_NS)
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
      <div className="chat-reply-actions" role="group" aria-label={t('thread.turnActions')}>
        {text.trim() ? (
          <>
            <button
              type="button"
              className={`chat-assistant-action${copied ? ' is-done' : ''}`}
              title={copied ? t('copy.copied') : t('copy.copy')}
              aria-label={copied ? t('copy.copied') : t('thread.copyReply')}
              onClick={() => void copy()}
            >
              {copied ? <CheckIcon className="size-3.5" /> : <Square2StackIcon className="size-3.5" />}
            </button>
            <button
              type="button"
              className="chat-assistant-action"
              title={t('thread.forkAgent')}
              aria-label={t('thread.forkAgent')}
              disabled={forkBusy}
              onClick={() => void fork()}
            >
              <ForkGlyph className="size-3.5" />
            </button>
            {onHandoff ? (
              <button
                type="button"
                className="chat-assistant-action"
                title={t('thread.handoffAgent')}
                aria-label={t('thread.handoffAgent')}
                data-testid="reply-action-handoff"
                onClick={onHandoff}
              >
                <ArrowRightCircleIcon className="size-3.5" />
              </button>
            ) : null}
          </>
        ) : null}
      </div>
    </>
  )
}
