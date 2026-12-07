import { Fragment, memo, useCallback, useMemo } from 'react'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { PickChip, splitPickStream } from '@biu/core-pick/web'
import type { ChannelMention } from '../shared/channel-types.ts'
import { MarkdownBody } from '@biu/core-chat/markdown'
import { useSharedWorkspaceMembers } from './workspace-members-cache.ts'
import { formatChannelMessageMarkdown } from './channel-view-helpers.ts'

/** 渲染已发送的用户频道消息：无 Pick 芯片时直通 MarkdownBody；含 Pick 芯片时行内混排 PickChip 与 @ 提及。 */
export const ChannelMessageBody = memo(function ChannelMessageBody({
  text,
  mentions,
}: {
  text: string
  mentions: ChannelMention[]
}) {
  const parts = useMemo(() => splitPickStream(text), [text])
  const hasPick = parts.some((p) => p.type === 'pick')
  if (!hasPick) {
    return (
      <div className="chat-assistant-body">
        <MarkdownBody text={formatChannelMessageMarkdown(text, mentions)} />
      </div>
    )
  }
  const labels = [...new Set(mentions.map((m) => m.label.trim()).filter(Boolean))].sort((a, b) => b.length - a.length)
  const mentionRe =
    labels.length > 0
      ? new RegExp(`(@(?:${labels.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}))`, 'g')
      : null

  return (
    <div className="composer-tiptap is-readonly">
      {parts.map((part, index) => {
        if (part.type === 'pick') {
          return (
            <span key={`p${index}`} className="composer-inline-chip">
              <PickChip pick={part.ref} />
            </span>
          )
        }
        const lines = part.value.split('\n')
        return (
          <Fragment key={`t${index}`}>
            {lines.map((line, lineIndex) => {
              const tokens = mentionRe ? line.split(mentionRe) : [line]
              return (
                <Fragment key={lineIndex}>
                  {lineIndex > 0 ? <br /> : null}
                  {tokens.map((tok, tokIdx) =>
                    mentionRe && tokIdx % 2 === 1 ? (
                      <span
                        key={tokIdx}
                        className="inline-block rounded bg-(--biu-color-bg-muted) px-1 py-0.5 text-[0.92em] font-medium text-(--biu-color-text)"
                      >
                        {tok}
                      </span>
                    ) : (
                      <Fragment key={tokIdx}>{tok}</Fragment>
                    ),
                  )}
                </Fragment>
              )
            })}
          </Fragment>
        )
      })}
    </div>
  )
})

/** 与侧边栏账户及成员表完全一致的头像渲染（优先工作区头像，回退同 seed AiAvatar）。 */
export function MemberAvatar({
  avatar,
  seed,
  size = 18,
}: {
  avatar?: string
  seed?: string
  size?: number
}) {
  const clean = avatar?.trim()
  if (clean) {
    return (
      <img
        src={clean}
        alt=""
        className="shrink-0 rounded-full object-cover"
        style={{ width: size, height: size }}
      />
    )
  }
  return <AiAvatar seed={seed || 'biu-ai'} size={size} className="shrink-0 rounded-full" />
}

/** 实时同步当前工作区成员的头像、昵称与在线状态（复用全局单飞缓存，避免侧栏与舞台重复拉取）。 */
export function useLiveWorkspaceAvatars() {
  const workspaceProfile = useWorkspaceProfile()
  const { byId } = useSharedWorkspaceMembers()

  const resolveAvatar = useCallback(
    (accountId?: string, serverAvatar?: string): string | undefined => {
      const id = String(accountId ?? '').trim()
      if (id && workspaceProfile.accountId && id === workspaceProfile.accountId && workspaceProfile.hydrated) {
        return workspaceProfile.avatar?.trim() || undefined
      }
      const live = id ? byId.get(id)?.avatar : undefined
      if (live) return live
      return serverAvatar?.trim() || undefined
    },
    [byId, workspaceProfile.accountId, workspaceProfile.avatar, workspaceProfile.hydrated],
  )

  const isOnline = useCallback(
    (accountId?: string): boolean => {
      const id = String(accountId ?? '').trim()
      return Boolean(id && byId.get(id)?.online)
    },
    [byId],
  )

  return { resolveAvatar, isOnline }
}
