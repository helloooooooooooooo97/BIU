import { lazy, memo, Suspense, type RefObject } from 'react'
import '@biu/core-chat/composer.css'
import { ArrowDownIcon, EyeIcon, LockClosedIcon, MegaphoneIcon } from '@heroicons/react/16/solid'
import { Button } from '@biu/biu-ui'
import { ChatDockStack } from '@biu/biu-ui/chat-pane'
import type { PickService } from '@biu/core-pick/web'
import { useT } from '@biu/public-i18n/react'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import type {
  ChannelAgentActivity,
  ChannelKind,
  ChannelMemberView,
  ChannelMessageView,
  ForumPostStatus,
} from '../shared/channel-types.ts'
import type { ChannelComposerHandle } from './channel-composer.tsx'
import { cancelChannelRun } from './channel-store.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

const ChannelComposer = lazy(() =>
  import('./channel-composer.tsx').then((m) => ({ default: m.ChannelComposer })),
)

export const ChannelViewDock = memo(function ChannelViewDock({
  channelId,
  channelKind,
  embed,
  readOnly,
  isDm,
  isAnnouncement,
  isForum,
  isReadOnlyMember,
  canPostAnnouncement,
  activeThreadRootId,
  activeForumPostStatus,
  canManageActiveForumPost,
  updatingForumStatus,
  pendingNewCount,
  activities,
  activeTypingUsers,
  error,
  members,
  resolveAvatar,
  replyTo,
  composerRef,
  pick,
  onScrollToBottom,
  onOpenTrace,
  onUpdateActiveForumStatus,
  onClearReplyTo,
  onError,
}: {
  channelId: string
  channelKind: ChannelKind | undefined
  embed: boolean
  readOnly: boolean
  isDm: boolean
  isAnnouncement: boolean
  isForum: boolean
  isReadOnlyMember: boolean
  canPostAnnouncement: boolean
  activeThreadRootId: string | null
  activeForumPostStatus: ForumPostStatus | null
  canManageActiveForumPost: boolean
  updatingForumStatus: boolean
  pendingNewCount: number
  activities: ChannelAgentActivity[]
  activeTypingUsers: Array<{ accountId: string; accountName: string; ts: number }>
  error: string
  members: ChannelMemberView[]
  resolveAvatar: (accountId?: string, serverAvatar?: string) => string | undefined
  replyTo: ChannelMessageView | null
  composerRef: RefObject<ChannelComposerHandle | null>
  pick?: PickService
  onScrollToBottom: () => void
  onOpenTrace: (runId: string) => void
  onUpdateActiveForumStatus: (status: ForumPostStatus) => void
  onClearReplyTo: () => void
  onError: (msg: string) => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  if (isForum && !activeThreadRootId && activities.length === 0 && !error) return null
  if (readOnly && activities.length === 0 && activeTypingUsers.length === 0 && !error) return null

  return (
    <div
      className={
        embed
          ? 'chat-pane-embed-composer'
          : 'chat-composer-dock pointer-events-none absolute inset-x-0 bottom-0 bg-transparent px-[var(--biu-pad-page)] pb-[calc(1rem+5px)]'
      }
      data-testid={embed ? 'channel-record-composer' : undefined}
    >
      <ChatDockStack>
        <div className="composer-stack" data-biu-ignore>
          {!embed && pendingNewCount > 0 && !(isForum && !activeThreadRootId) ? (
            <div className="pointer-events-auto flex justify-center">
              <button
                type="button"
                data-testid="channel-new-messages-pill"
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-(--biu-color-emphasis-border) bg-(--biu-color-bg) px-3 py-1 text-[12px] font-medium text-(--biu-color-emphasis) shadow-sm hover:bg-(--biu-color-emphasis-muted)"
                onClick={onScrollToBottom}
              >
                <ArrowDownIcon className="size-3.5" />
                <span>{t('dock.pendingNew', { count: pendingNewCount })}</span>
              </button>
            </div>
          ) : null}

          {/* 忙碌/排队状态条（Slack 模式：主聊天流不吐字，点击在页面内通过面包屑查看实时执行过程） */}
          {activities.length > 0 ? (
            <div className="space-y-1.5" data-testid="channel-busy-bar">
              {activities.map((act) => (
                <div key={act.runId} className="composer-goal is-pursuing">
                  <span className="composer-goal-mark" aria-hidden>
                    <SidebarMascot
                      size={18}
                      sessionId={act.agentId}
                      identity={resolveSessionMascot(act.agentId, act.agentMascot)}
                      busy
                      animate={false}
                      title=""
                    />
                  </span>
                  <button
                    type="button"
                    className="composer-goal-text cursor-pointer border-0 bg-transparent p-0 text-left hover:underline"
                    title={t('dock.viewTraceTitle')}
                    onClick={() => onOpenTrace(act.runId)}
                  >
                    <span>{act.agentName}</span>
                    <span className="ml-2 font-normal text-(--biu-color-text-muted)">
                      {act.stepLabel}
                      {act.queueCount > 0 ? t('dock.queueCount', { count: act.queueCount }) : ''}
                    </span>
                  </button>
                  {act.canCancel ? (
                    <div className="composer-goal-actions">
                      <button
                        type="button"
                        className="composer-stop"
                        title={t('dock.stopReplyTitle')}
                        aria-label={t('dock.stopAgentAria', { name: act.agentName })}
                        onClick={() => void cancelChannelRun(channelId, act.runId)}
                      >
                        <span className="composer-stop-square" aria-hidden />
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          {activeTypingUsers.length > 0 ? (
            <div className="px-2 text-[12px] text-(--biu-color-text-subtle)" data-testid="channel-typing-indicator">
              {t('dock.typingIndicator', {
                names: activeTypingUsers.map((u) => u.accountName).join(t('common.listSep')),
              })}
            </div>
          ) : null}

          {error ? (
            <div className="scfg-error !mb-0" role="alert">
              {error}
            </div>
          ) : null}

          {readOnly || (isForum && !activeThreadRootId) ? null : isReadOnlyMember ? (
            <div
              className="pointer-events-auto flex items-center justify-center gap-2 rounded-full border border-(--biu-color-border) bg-(--biu-color-bg-subtle)/95 px-4 py-2.5 text-[12.5px] text-(--biu-color-text-muted) shadow-xs backdrop-blur-md"
              data-testid="channel-readonly-member-bar"
            >
              <EyeIcon className="size-4 shrink-0 text-(--biu-color-icon)" aria-hidden />
              <span>{t('dock.readOnlyMember')}</span>
            </div>
          ) : isAnnouncement && !activeThreadRootId && !canPostAnnouncement ? (
            <div
              className="pointer-events-auto flex items-center justify-center gap-2 rounded-full border border-(--biu-color-border) bg-(--biu-color-bg-subtle)/95 px-4 py-2.5 text-[12.5px] text-(--biu-color-text-muted) shadow-xs backdrop-blur-md"
              data-testid="channel-announcement-readonly-bar"
            >
              <MegaphoneIcon className="size-4 shrink-0 text-(--biu-color-icon)" aria-hidden />
              <span>{t('dock.announcementReadOnly')}</span>
            </div>
          ) : isForum && activeThreadRootId && activeForumPostStatus === 'closed' ? (
            <div
              className="pointer-events-auto flex items-center justify-between gap-3 rounded-full border border-(--biu-color-border) bg-(--biu-color-bg-subtle)/95 px-4 py-2 text-[12.5px] text-(--biu-color-text-muted) shadow-xs backdrop-blur-md"
              data-testid="forum-post-closed-bar"
            >
              <span className="inline-flex items-center gap-1.5">
                <LockClosedIcon className="size-3.5 shrink-0" aria-hidden />
                <span>{t('dock.forumPostClosed')}</span>
              </span>
              {canManageActiveForumPost ? (
                <Button
                  variant="secondary"
                  className="h-7 shrink-0 px-3 text-[12px]"
                  disabled={updatingForumStatus}
                  onClick={() => onUpdateActiveForumStatus('open')}
                >
                  {t('dock.reopenPost')}
                </Button>
              ) : null}
            </div>
          ) : (
            <Suspense fallback={<div className="channel-composer-loading" style={{ minHeight: 52 }} />}>
              <ChannelComposer
                ref={composerRef}
                channelId={channelId}
                threadRootId={activeThreadRootId}
                isDm={isDm}
                channelKind={channelKind}
                members={members}
                resolveAvatar={resolveAvatar}
                replyTo={replyTo}
                onClearReplyTo={onClearReplyTo}
                onError={onError}
                pick={embed ? undefined : pick}
                embed={embed}
              />
            </Suspense>
          )}
        </div>
      </ChatDockStack>
    </div>
  )
})
