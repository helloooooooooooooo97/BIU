import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  ArrowDownIcon,
  ArrowUturnLeftIcon,
  BellIcon,
  BellSlashIcon,
  BoltIcon,
  BookmarkIcon,
  BookmarkSquareIcon,
  ChatBubbleBottomCenterTextIcon,
  ChatBubbleLeftRightIcon,
  NewspaperIcon,
  CheckIcon,
  ChevronDoubleLeftIcon,
  ChevronDoubleRightIcon,
  ChevronRightIcon,
  ClockIcon,
  CpuChipIcon,
  DocumentIcon,
  DocumentPlusIcon,
  EllipsisHorizontalIcon,
  EyeIcon,
  FaceSmileIcon,
  HashtagIcon,
  LockClosedIcon,
  MagnifyingGlassIcon,
  MegaphoneIcon,
  PencilSquareIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Square2StackIcon,
  StarIcon,
  UserGroupIcon,
} from '@heroicons/react/16/solid'
import { Button } from '@biu/biu-ui'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { apiFetch } from '@biu/biu-ui/api-client'
import { resolveAssetUrl } from '@biu/biu-ui/workspace-transport'
import { onAppEvents } from '@biu/biu-ui/app-events'
import { ChatDockStack, ChatStage as BiuChatStage } from '@biu/biu-ui/chat-pane'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { PickChip, pickPreview, splitPickStream, type PickService } from '@biu/core-pick/web'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { bindSessionView, channelAppPath, sessionAppPath, type SessionViewService } from '@biu/web-session-view'
import type { SlotsService } from '@biu/web-slots'
import { ChannelMessageEmbeds } from './channel-message-embeds.tsx'
import type {
  ChannelAgentActivity,
  ChannelMemberView,
  ChannelMention,
  ChannelMessageView,
  ChannelSavedMessageView,
  ChannelSearchHit,
  ForumPostStatus,
} from '../shared/channel-types.ts'
import { ChannelComposer, type ChannelComposerHandle } from './channel-composer.tsx'
import { ChannelFloatingSidebar, type ChannelFloatingTab } from './channel-floating-sidebar.tsx'
import { ChannelMessageItem } from './channel-message-item.tsx'
import { ChannelRunInspector } from './channel-run-inspector.tsx'
import {
  ChannelForumBoard,
  ForumStatusBadge,
  getForumPostStatus,
  getForumPostTitle,
} from './channel-forum-view.tsx'
import { MarkdownBody } from './markdown.tsx'
import { useSharedWorkspaceMembers } from './workspace-members-cache.ts'
import {
  autoNameChannel,
  cancelChannelRun,
  decideChannelApproval,
  editChannelMessage,
  getChannelStoreState,
  loadChannelDetail,
  loadChannelMessagesAround,
  loadChannelPins,
  loadChannelThread,
  loadOlderChannelMessages,
  loadSavedChannelMessages,
  markChannelRead,
  openChannelRunTrace,
  openOrCreateDm,
  recallChannelMessage,
  renameChannel,
  saveChannelContentAsPage,
  searchChannelMessages,
  setActiveChannelId,
  setChannelThreadFollow,
  summarizeChannel,
  syncChannelToAgent,
  toggleChannelPinMessage,
  toggleChannelReaction,
  toggleChannelSaveMessage,
  updateChannelPreferences,
  updateForumPost,
  useChannelStore,
} from './channel-store.ts'

const EMPTY_MESSAGES: ChannelMessageView[] = []
const EMPTY_MEMBERS: ChannelMemberView[] = []
const EMPTY_ACTIVITIES: ChannelAgentActivity[] = []
/** 首帧仅挂载最新若干条消息填满视口，其余历史消息按帧渐进补挂，避免长频道首屏卡顿。 */
const CHANNEL_FIRST_PAINT_MESSAGES = 24
const CHANNEL_REVEAL_BATCH = 30
/** 嵌入记录详情页时采用按需窗口懒加载：首屏仅挂最近若干条，上滑接近顶部时分批展开并拉取更早消息。 */
const EMBED_INITIAL_MESSAGES = 12
const EMBED_REVEAL_BATCH = 16

function formatSentAt(ts: number) {
  if (!ts) return ''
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

function calendarDayKey(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

function formatDayDivider(ts: number): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  const todayKey = calendarDayKey(now.getTime())
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  const targetKey = calendarDayKey(ts)
  if (targetKey === todayKey) return '今天'
  if (targetKey === calendarDayKey(yesterday.getTime())) return '昨天'
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * 将群聊正文预处理为富文本 Markdown：
 * - 在代码块外保留单换行（Shift+Enter）；
 * - 将显式 @提及（及 @所有人）渲染为醒目的行内胶囊标签。
 */
export function formatChannelMessageMarkdown(text: string, mentions: ChannelMention[] = []): string {
  if (!text) return ''
  const labels = [...new Set(mentions.map((m) => m.label.trim()).filter(Boolean))].sort((a, b) => b.length - a.length)
  const segments = text.split(/(```[\s\S]*?```)/g)
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg // fenced code block untouched
      const inlineParts = seg.split(/(`[^`\n]+`)/g)
      return inlineParts
        .map((part, pIdx) => {
          if (pIdx % 2 === 1) return part // inline code untouched
          let out = part
          if (labels.length > 0) {
            const pattern = labels.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
            const re = new RegExp(`(^|[\\s(（])@(${pattern})(?=$|[\\s)），。！？,.!?:：])`, 'g')
            out = out.replace(
              re,
              (_m, lead: string, label: string) =>
                `${lead}<span class="inline-block rounded bg-(--biu-color-bg-muted) px-1 py-0.5 text-[0.92em] font-medium text-(--biu-color-text)">@${escapeHtmlText(label)}</span>`,
            )
          }
          // Preserve single newlines inside paragraphs while leaving blank lines intact
          return out.replace(/([^\n])\n(?!\n)/g, '$1  \n')
        })
        .join('')
    })
    .join('')
}

/** 渲染已发送的用户频道消息：无 Pick 芯片时直通 MarkdownBody；含 Pick 芯片时行内混排 PickChip 与 @ 提及。 */
const ChannelMessageBody = memo(function ChannelMessageBody({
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
function useLiveWorkspaceAvatars() {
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

export const ChannelStage = memo(function ChannelStage({
  channelId,
  embed = false,
  readOnly = false,
  leftHidden,
  expandSidebar,
  inspectorOpen,
  toggleInspector,
  rightToggleTitle,
  useSessionView,
  sessionView,
  slots,
  pick,
}: {
  channelId: string
  embed?: boolean
  readOnly?: boolean
  leftHidden?: boolean
  expandSidebar?: () => void
  inspectorOpen?: boolean
  toggleInspector?: () => void
  rightToggleTitle?: string
  useSessionView?: ReturnType<typeof bindSessionView>
  sessionView?: SessionViewService
  slots?: SlotsService
  pick?: PickService
}) {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const [embedThreadRootId, setEmbedThreadRootId] = useState<string | null>(null)
  const [embedTraceId, setEmbedTraceId] = useState<string | null>(null)
  const activeThreadRootId = embed ? embedThreadRootId : searchParams.get('thread') || null
  const activeTraceId = embed ? embedTraceId : searchParams.get('trace') || null
  const detail = useChannelStore((s) => s.details[channelId])
  const activeThread = useChannelStore((s) => (activeThreadRootId ? s.threads[activeThreadRootId] : undefined))
  const activeTraceRun = useChannelStore((s) => (activeTraceId ? s.runs[activeTraceId] : undefined))
  const typingUsersRaw = useChannelStore((s) => s.typingByChannel[channelId])
  const workspaceProfile = useWorkspaceProfile()
  const { resolveAvatar, isOnline } = useLiveWorkspaceAvatars()
  const [loading, setLoading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [lightboxImage, setLightboxImage] = useState<{ url: string; name: string } | null>(null)
  const [replyTo, setReplyTo] = useState<ChannelMessageView | null>(null)
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null)
  const [recalledDrafts, setRecalledDrafts] = useState<Record<string, string>>({})
  const [editingDraft, setEditingDraft] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)
  const [error, setError] = useState('')
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false)
  const [msgMenu, setMsgMenu] = useState<{ msg: ChannelMessageView; top: number; left: number } | null>(null)
  const [floatingTab, setFloatingTab] = useState<ChannelFloatingTab | null>(null)
  const [pinnedMessages, setPinnedMessages] = useState<ChannelMessageView[]>([])
  const [savedMessages, setSavedMessages] = useState<ChannelSavedMessageView[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [searchSenderId, setSearchSenderId] = useState('')
  const [searchHits, setSearchHits] = useState<ChannelSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null)
  const [reactPickerMsgId, setReactPickerMsgId] = useState<string | null>(null)
  const [summaryState, setSummaryState] = useState<{
    loading: boolean
    summary: string
    messageCount: number
    scopeLabel: string
    error: string
  }>({ loading: false, summary: '', messageCount: 0, scopeLabel: '近期消息', error: '' })
  const [savedPageNotice, setSavedPageNotice] = useState<{ id: string; title: string } | null>(null)
  const [typingTick, setTypingTick] = useState(0)
  const [agentCard, setAgentCard] = useState<ChannelMemberView | null>(null)
  const [decidingApproval, setDecidingApproval] = useState<string | null>(null)
  const [namingTitle, setNamingTitle] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [syncedMsgIds, setSyncedMsgIds] = useState<Record<string, boolean>>({})
  const [togglingThreadFollow, setTogglingThreadFollow] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [unreadDividerSeq, setUnreadDividerSeq] = useState<number | null>(null)
  const [pendingNewCount, setPendingNewCount] = useState(0)
  const [revealLimit, setRevealLimit] = useState(() => (embed ? EMBED_INITIAL_MESSAGES : CHANNEL_FIRST_PAINT_MESSAGES))

  const scrollRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<ChannelComposerHandle>(null)
  const summaryReqIdRef = useRef(0)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const headerMenuRef = useRef<HTMLDivElement>(null)
  const nearBottomRef = useRef(true)
  const prevMsgCountRef = useRef(0)
  const prevLastMsgIdRef = useRef('')
  const unreadAnchorCapturedRef = useRef('')

  useEffect(() => {
    if (embed) return
    setActiveChannelId(channelId)
    return () => setActiveChannelId(null)
  }, [channelId, embed])

  useEffect(() => {
    let cancelled = false
    const hasCached = Boolean(getChannelStoreState().details[channelId])
    setLoading(!hasCached)
    setError('')
    setReplyTo(null)
    setEmbedThreadRootId(null)
    setEmbedTraceId(null)
    setUnreadDividerSeq(null)
    setPendingNewCount(0)
    setRevealLimit(embed ? EMBED_INITIAL_MESSAGES : CHANNEL_FIRST_PAINT_MESSAGES)
    setEditingMsgId(null)
    setHeaderMenuOpen(false)
    setMsgMenu(null)
    setFloatingTab(null)
    summaryReqIdRef.current += 1
    setSummaryState({ loading: false, summary: '', messageCount: 0, scopeLabel: '近期消息', error: '' })
    nearBottomRef.current = true
    prevMsgCountRef.current = 0
    prevLastMsgIdRef.current = ''
    unreadAnchorCapturedRef.current = ''
    void loadChannelDetail(channelId).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [channelId])

  useEffect(() => {
    if (!activeThreadRootId) return
    setReplyTo(null)
    setMsgMenu(null)
    void loadChannelThread(channelId, activeThreadRootId)
  }, [channelId, activeThreadRootId])

  useEffect(() => {
    if (!headerMenuOpen && !msgMenu) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (headerMenuOpen && headerMenuRef.current && target && !headerMenuRef.current.contains(target)) {
        setHeaderMenuOpen(false)
      }
      if (msgMenu) {
        const el = target instanceof Element ? target.closest('[data-testid="channel-msg-more-menu"]') : null
        if (!el) setMsgMenu(null)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setHeaderMenuOpen(false)
        setMsgMenu(null)
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [headerMenuOpen, msgMenu])

  const mainMessages = detail?.messages ?? EMPTY_MESSAGES
  const threadRootMessage = useMemo(() => {
    if (!activeThreadRootId) return null
    return activeThread?.root ?? mainMessages.find((m) => m.id === activeThreadRootId) ?? null
  }, [activeThread?.root, activeThreadRootId, mainMessages])
  const threadReplies = activeThread?.replies ?? EMPTY_MESSAGES
  const isThreadFollowed = useMemo(() => {
    if (!activeThreadRootId) return false
    if (typeof activeThread?.following === 'boolean') return activeThread.following
    if (typeof threadRootMessage?.threadSummary?.following === 'boolean') {
      return threadRootMessage.threadSummary.following
    }
    return Boolean(detail?.channel.threads?.some((t) => t.rootId === activeThreadRootId))
  }, [activeThread?.following, activeThreadRootId, detail?.channel.threads, threadRootMessage?.threadSummary?.following])
  const messages = useMemo(() => {
    if (!activeThreadRootId) return mainMessages
    return threadRootMessage ? [threadRootMessage, ...threadReplies] : threadReplies
  }, [activeThreadRootId, mainMessages, threadReplies, threadRootMessage])
  const threadCrumbTitle = useMemo(() => {
    const postTitle = String(threadRootMessage?.meta?.postTitle ?? '').trim()
    if (postTitle) return postTitle.length > 32 ? `${postTitle.slice(0, 32)}…` : postTitle
    const raw = (threadRootMessage?.text ?? '')
      .replace(/[#>*`[\]()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!raw) return '讨论串'
    return raw.length > 26 ? `${raw.slice(0, 26)}…` : raw
  }, [threadRootMessage?.meta?.postTitle, threadRootMessage?.text])
  const members = detail?.members ?? EMPTY_MEMBERS
  const activities = detail?.activities ?? EMPTY_ACTIVITIES
  const channel = detail?.channel
  const myAccountId = detail?.myAccountId || workspaceProfile.accountId || ''
  const pinnedMessageCount = useMemo(
    () => mainMessages.reduce((acc, m) => (m.pinnedAt && !m.deletedAt ? acc + 1 : acc), 0),
    [mainMessages],
  )

  const visibleMessages = useMemo(() => {
    if (activeThreadRootId || messages.length <= revealLimit) return messages
    return messages.slice(messages.length - revealLimit)
  }, [activeThreadRootId, messages, revealLimit])

  useEffect(() => {
    if (embed || activeThreadRootId || revealLimit >= messages.length) return
    const bump = () => setRevealLimit((cur) => Math.min(messages.length, cur + CHANNEL_REVEAL_BATCH))
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(bump)
      return () => cancelAnimationFrame(id)
    }
    const timer = window.setTimeout(bump, 16)
    return () => window.clearTimeout(timer)
  }, [activeThreadRootId, embed, messages.length, revealLimit])

  const activeTypingUsers = useMemo(() => {
    void typingTick
    const now = Date.now()
    return (typingUsersRaw ?? []).filter((t) => now - t.ts < 4500 && t.accountId !== myAccountId)
  }, [myAccountId, typingTick, typingUsersRaw])

  useEffect(() => {
    if (!activeTypingUsers.length) return
    const timer = window.setTimeout(() => setTypingTick((n) => n + 1), 1500)
    return () => window.clearTimeout(timer)
  }, [activeTypingUsers])

  const jumpToMessage = useCallback(
    async (targetMsgId: string) => {
      if (!targetMsgId) return
      setRevealLimit(Number.MAX_SAFE_INTEGER)
      const exists = messages.some((m) => m.id === targetMsgId)
      if (!exists) {
        await loadChannelMessagesAround(channelId, targetMsgId)
      }
      setHighlightedMsgId(targetMsgId)
      requestAnimationFrame(() => {
        const node = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape ? CSS.escape(targetMsgId) : targetMsgId}"]`)
        if (typeof node?.scrollIntoView === 'function') {
          node.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
      })
      window.setTimeout(() => {
        setHighlightedMsgId((cur) => (cur === targetMsgId ? null : cur))
      }, 2400)
    },
    [channelId, messages],
  )

  const targetMsgParam = embed ? null : searchParams.get('msg')
  useEffect(() => {
    if (embed || !targetMsgParam || !detail || detail.channel.id !== channelId) return
    void jumpToMessage(targetMsgParam)
    const next = new URLSearchParams(searchParams)
    next.delete('msg')
    next.delete('trace')
    setSearchParams(next, { replace: true })
  }, [channelId, detail, embed, jumpToMessage, searchParams, setSearchParams, targetMsgParam])

  useEffect(() => {
    if (floatingTab !== 'search') return
    const q = searchQuery.trim()
    if (!q) {
      setSearchHits([])
      setSearching(false)
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = window.setTimeout(() => {
      void searchChannelMessages({
        q,
        channelId,
        ...(searchSenderId ? { senderId: searchSenderId } : {}),
        limit: 25,
      })
        .then((hits) => {
          if (!cancelled) setSearchHits(hits)
        })
        .finally(() => {
          if (!cancelled) setSearching(false)
        })
    }, 150)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [channelId, floatingTab, searchQuery, searchSenderId])

  const openPinsPanel = useCallback(() => {
    setFloatingTab('pins')
    void loadChannelPins(channelId).then(setPinnedMessages)
  }, [channelId])

  const openSavedPanel = useCallback(() => {
    setFloatingTab('saved')
    void loadSavedChannelMessages().then(setSavedMessages)
  }, [])

  const openThread = useCallback(
    (rootMsgId: string) => {
      if (embed) {
        setEmbedThreadRootId(rootMsgId)
        setEmbedTraceId(null)
        void loadChannelThread(channelId, rootMsgId)
        return
      }
      const next = new URLSearchParams(searchParams)
      next.set('thread', rootMsgId)
      next.delete('trace')
      setSearchParams(next)
      void loadChannelThread(channelId, rootMsgId)
    },
    [channelId, embed, searchParams, setSearchParams],
  )

  const closeThread = useCallback(() => {
    if (embed) {
      setEmbedThreadRootId(null)
      setEmbedTraceId(null)
      return
    }
    const next = new URLSearchParams(searchParams)
    next.delete('thread')
    next.delete('trace')
    setSearchParams(next)
  }, [embed, searchParams, setSearchParams])

  const openTrace = useCallback(
    (runId: string) => {
      if (!runId) return
      openChannelRunTrace(channelId, runId)
      if (embed) {
        setEmbedTraceId(runId)
        return
      }
      const next = new URLSearchParams(searchParams)
      next.set('trace', runId)
      setSearchParams(next)
    },
    [channelId, embed, searchParams, setSearchParams],
  )

  const closeTrace = useCallback(() => {
    if (embed) {
      setEmbedTraceId(null)
      return
    }
    const next = new URLSearchParams(searchParams)
    next.delete('trace')
    setSearchParams(next)
  }, [embed, searchParams, setSearchParams])

  const handleSummarize = useCallback(
    (unreadOnly = false) => {
      const reqId = ++summaryReqIdRef.current
      setFloatingTab('summary')
      setSummaryState({
        loading: true,
        summary: '',
        messageCount: 0,
        scopeLabel: unreadOnly ? '未读消息' : '近期消息',
        error: '',
      })
      void summarizeChannel(channelId, unreadOnly)
        .then((res) => {
          if (summaryReqIdRef.current !== reqId) return
          setSummaryState({
            loading: false,
            summary: res.summary,
            messageCount: res.messageCount,
            scopeLabel: res.scopeLabel,
            error: '',
          })
        })
        .catch((err) => {
          if (summaryReqIdRef.current !== reqId) return
          setSummaryState((prev) => ({
            ...prev,
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          }))
        })
    },
    [channelId],
  )

  const handleSaveMessageAsPage = useCallback(
    async (msg: ChannelMessageView) => {
      setError('')
      try {
        const chTitle = channel?.name || '聊天'
        const title = `${chTitle} · ${msg.senderName} 的发言沉淀`
        let md = `> 来源：聊天「#${chTitle}」 · 发送人：${msg.senderName}\n\n${msg.text}\n`
        if (msg.threadSummary && msg.threadSummary.replyCount > 0) {
          const thread = await loadChannelThread(channelId, msg.id)
          if (thread?.replies.length) {
            md += `\n## 讨论串回复（${thread.replies.length} 条）\n\n`
            for (const r of thread.replies) {
              if (r.deletedAt) continue
              md += `- **${r.senderName}**：${r.text}\n`
            }
          }
        }
        const created = await saveChannelContentAsPage(title, md)
        setSavedPageNotice(created)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [channel?.name, channelId],
  )

  // 进入频道后捕获一次未读游标用于渲染「以下是新消息」分割线，并上报已读
  useEffect(() => {
    if (!detail || detail.channel.id !== channelId || activeThreadRootId) return
    if (unreadAnchorCapturedRef.current !== channelId) {
      unreadAnchorCapturedRef.current = channelId
      const lastRead = detail.channel.lastReadSeq ?? 0
      const hasUnread =
        (detail.channel.unreadCount ?? 0) > 0 &&
        mainMessages.some((m) => !m.ephemeralTo && !m.deletedAt && m.seq > lastRead && m.senderId !== myAccountId)
      setUnreadDividerSeq(hasUnread ? lastRead : null)
    }
    const latestSeq = mainMessages.at(-1)?.seq ?? 0
    if (latestSeq > 0 && nearBottomRef.current && ((detail.channel.unreadCount ?? 0) > 0 || latestSeq > (detail.channel.lastReadSeq ?? 0))) {
      void markChannelRead(channelId, latestSeq)
    }
  }, [activeThreadRootId, channelId, detail, mainMessages, myAccountId])

  const getScrollContainer = useCallback(() => {
    const stage = scrollRef.current
    if (!embed) return stage
    return stage?.closest<HTMLElement>('.fsdb-right-body') ?? stage
  }, [embed])

  const embedPrependingRef = useRef(false)

  // 智能滚动：仅首次加载、自己在底部或自己刚发消息时滚到底部；往上翻历史时显示「N 条新消息」胶囊
  useEffect(() => {
    const el = getScrollContainer()
    const lastMsg = messages.at(-1)
    const lastId = lastMsg?.id ?? ''
    const isInitialLoad = prevMsgCountRef.current === 0 && messages.length > 0
    const appendedAtEnd = Boolean(lastId) && lastId !== prevLastMsgIdRef.current && messages.length > prevMsgCountRef.current
    const sentByMe = Boolean(lastMsg && myAccountId && lastMsg.senderType === 'account' && lastMsg.senderId === myAccountId)

    prevMsgCountRef.current = messages.length
    prevLastMsgIdRef.current = lastId

    if (!el || embedPrependingRef.current) return
    if (isInitialLoad || sentByMe || nearBottomRef.current) {
      el.scrollTop = el.scrollHeight
      nearBottomRef.current = true
      setPendingNewCount((n) => (n === 0 ? n : 0))
      if (
        !activeThreadRootId &&
        lastMsg?.seq &&
        ((detail?.channel.unreadCount ?? 0) > 0 || lastMsg.seq > (detail?.channel.lastReadSeq ?? 0))
      ) {
        void markChannelRead(channelId, lastMsg.seq)
      }
    } else if (appendedAtEnd) {
      setPendingNewCount((n) => n + 1)
    }
  }, [activeThreadRootId, channelId, detail?.channel.lastReadSeq, detail?.channel.unreadCount, getScrollContainer, messages, activities.length, myAccountId])

  useEffect(() => {
    if (!embed) return
    const stage = scrollRef.current
    const scroller = getScrollContainer()
    if (!stage || !scroller || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (embedPrependingRef.current) return
      if (nearBottomRef.current) {
        scroller.scrollTop = scroller.scrollHeight
      }
    })
    ro.observe(stage)
    return () => ro.disconnect()
  }, [channelId, embed, getScrollContainer])

  const handleLoadOlder = useCallback(async () => {
    const el = getScrollContainer()
    if (embed && !activeThreadRootId && revealLimit < messages.length) {
      const prevHeight = el?.scrollHeight ?? 0
      const prevTop = el?.scrollTop ?? 0
      nearBottomRef.current = false
      embedPrependingRef.current = true
      setRevealLimit((cur) => Math.min(messages.length, cur + EMBED_REVEAL_BATCH))
      if (el) {
        requestAnimationFrame(() => {
          const delta = el.scrollHeight - prevHeight
          if (delta > 0) el.scrollTop = prevTop + delta
          embedPrependingRef.current = false
        })
      } else {
        embedPrependingRef.current = false
      }
      return
    }
    if (loadingOlder || !detail?.hasMoreMessages) return
    const prevHeight = el?.scrollHeight ?? 0
    const prevTop = el?.scrollTop ?? 0
    nearBottomRef.current = false
    embedPrependingRef.current = true
    setLoadingOlder(true)
    try {
      const res = await loadOlderChannelMessages(channelId)
      if (res.added > 0) {
        if (embed) setRevealLimit((cur) => cur + res.added)
        if (el) {
          requestAnimationFrame(() => {
            const delta = el.scrollHeight - prevHeight
            if (delta > 0) el.scrollTop = prevTop + delta
            embedPrependingRef.current = false
          })
        } else {
          embedPrependingRef.current = false
        }
      } else {
        embedPrependingRef.current = false
      }
    } finally {
      setLoadingOlder(false)
    }
  }, [activeThreadRootId, channelId, detail?.hasMoreMessages, embed, getScrollContainer, loadingOlder, messages.length, revealLimit])

  useEffect(() => {
    const el = getScrollContainer()
    if (!el) return
    let lastTop = el.scrollTop
    const onScroll = () => {
      const top = el.scrollTop
      const scrollingUp = top < lastTop - 1
      lastTop = top
      const distToBottom = el.scrollHeight - top - el.clientHeight
      const near = embed ? (!scrollingUp && distToBottom < 48) : distToBottom < 120
      if (scrollingUp && embed) {
        nearBottomRef.current = false
      } else if (near || !embed) {
        nearBottomRef.current = near
      }
      if (near && pendingNewCount > 0) {
        setPendingNewCount(0)
        const latestSeq = messages.at(-1)?.seq ?? 0
        if (latestSeq > 0) void markChannelRead(channelId, latestSeq)
      }
      const hasHiddenLocal = embed && !activeThreadRootId && revealLimit < messages.length
      if (embed) {
        if (scrollingUp && (hasHiddenLocal || (detail?.hasMoreMessages && !loadingOlder))) {
          const stageEl = scrollRef.current
          if (stageEl && stageEl.getBoundingClientRect().top >= el.getBoundingClientRect().top - 240) {
            void handleLoadOlder()
          }
        }
      } else if (top < 60 && detail?.hasMoreMessages && !loadingOlder) {
        void handleLoadOlder()
      }
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [activeThreadRootId, channelId, detail?.hasMoreMessages, embed, getScrollContainer, handleLoadOlder, loadingOlder, messages, pendingNewCount, revealLimit])

  const scrollToBottom = useCallback(() => {
    const el = getScrollContainer()
    if (el) {
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
      } else {
        el.scrollTop = el.scrollHeight
      }
    }
    nearBottomRef.current = true
    setPendingNewCount(0)
    const latestSeq = messages.at(-1)?.seq ?? 0
    if (latestSeq > 0) void markChannelRead(channelId, latestSeq)
  }, [channelId, getScrollContainer, messages])

  const handleDrop = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragOver(false)
    if (event.dataTransfer?.files?.length) {
      void composerRef.current?.uploadFiles(event.dataTransfer.files)
    }
  }, [])

  const commitEditMessage = useCallback(
    async (msgId: string) => {
      const next = editingDraft.trim()
      if (!next || savingEdit) return
      setSavingEdit(true)
      setError('')
      try {
        await editChannelMessage(channelId, msgId, next)
        setEditingMsgId(null)
        setEditingDraft('')
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setSavingEdit(false)
      }
    },
    [channelId, editingDraft, savingEdit],
  )

  const handleRecallMessage = useCallback(
    async (target: ChannelMessageView) => {
      setError('')
      const originalText = target.text?.trim() ? target.text : ''
      const isOwnText =
        Boolean(originalText) &&
        target.senderType === 'account' &&
        Boolean(myAccountId) &&
        target.senderId === myAccountId
      try {
        await recallChannelMessage(channelId, target.id)
        if (isOwnText) {
          setRecalledDrafts((prev) => ({ ...prev, [target.id]: originalText }))
        }
        if (editingMsgId === target.id) setEditingMsgId(null)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [channelId, editingMsgId, myAccountId],
  )

  const memberById = useMemo(() => {
    const map = new Map<string, ChannelMemberView>()
    for (const m of members) map.set(`${m.memberType}:${m.memberId}`, m)
    return map
  }, [members])

  const clearReplyTo = useCallback(() => setReplyTo(null), [])

  const handleAgentClick = useCallback(
    (agentId: string) => {
      const member = memberById.get(`agent:${agentId}`)
      if (!member) return
      if (member.isOwn) {
        void sessionView?.load(agentId, { view: 'chat' })
        navigate(sessionAppPath(agentId))
        return
      }
      setAgentCard(member)
      setFloatingTab('agent-card')
    },
    [memberById, navigate, sessionView],
  )

  const handleApproval = useCallback(async (approvalId: string, allow: boolean) => {
    setDecidingApproval(approvalId)
    try {
      await decideChannelApproval(approvalId, allow)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDecidingApproval(null)
    }
  }, [])

  const handleCancelEdit = useCallback(() => setEditingMsgId(null), [])
  const handleToggleReactPicker = useCallback(
    (msgId: string) => setReactPickerMsgId((cur) => (cur === msgId ? null : msgId)),
    [],
  )
  const handleCloseReactPicker = useCallback(() => setReactPickerMsgId(null), [])
  const handleOpenMsgMenu = useCallback(
    (msg: ChannelMessageView, top: number, left: number) =>
      setMsgMenu((cur) => (cur?.msg.id === msg.id ? null : { msg, top, left })),
    [],
  )
  const handleReeditRecalled = useCallback((draft: string) => {
    composerRef.current?.setText(draft)
  }, [])
  const renderMemberAvatar = useCallback(
    (avatar: string | undefined, seed: string, size: number) => (
      <MemberAvatar avatar={avatar} seed={seed} size={size} />
    ),
    [],
  )
  const renderChannelMessageBody = useCallback(
    (msg: ChannelMessageView) => <ChannelMessageBody text={msg.text} mentions={msg.mentions} />,
    [],
  )
  const handleCloseAgentCard = useCallback(() => setAgentCard(null), [])
  const handleInsertMention = useCallback((mention: ChannelMention) => {
    composerRef.current?.insertMention(mention)
  }, [])
  const handleOpenDm = useCallback(
    (targetAccountId: string) => {
      void openOrCreateDm(targetAccountId)
        .then((res) => navigate(channelAppPath(res.channel.id)))
        .catch((err) => setError(err instanceof Error ? err.message : String(err)))
    },
    [navigate],
  )
  const handleLeftChannel = useCallback(() => {
    setFloatingTab(null)
    navigate('/')
  }, [navigate])
  const handleJumpFromSidebar = useCallback(
    (msgId: string) => {
      if (activeThreadRootId || activeTraceId) closeThread()
      void jumpToMessage(msgId)
    },
    [activeThreadRootId, activeTraceId, closeThread, jumpToMessage],
  )
  const handleUnpinMessage = useCallback(
    (msgId: string) => {
      void toggleChannelPinMessage(channelId, msgId).then(() =>
        setPinnedMessages((prev) => prev.filter((x) => x.id !== msgId)),
      )
    },
    [channelId],
  )
  const handleJumpToSaved = useCallback(
    (item: ChannelSavedMessageView) => {
      if (item.channelId === channelId) {
        if (activeThreadRootId || activeTraceId) closeThread()
        void jumpToMessage(item.message.id)
      } else {
        navigate(`${channelAppPath(item.channelId)}?msg=${encodeURIComponent(item.message.id)}`)
      }
    },
    [activeThreadRootId, activeTraceId, channelId, closeThread, jumpToMessage, navigate],
  )
  const handleUnsaveMessage = useCallback((item: ChannelSavedMessageView) => {
    void toggleChannelSaveMessage(item.channelId, item.message.id).then(() =>
      setSavedMessages((prev) => prev.filter((x) => x.message.id !== item.message.id)),
    )
  }, [])
  const handleSummarizeFromSidebar = useCallback(
    (unreadOnly?: boolean) => handleSummarize(Boolean(unreadOnly)),
    [handleSummarize],
  )
  const handleSaveSummaryAsPage = useCallback(() => {
    const title = `${channel?.name || '聊天'} · ${summaryState.scopeLabel}总结`
    void saveChannelContentAsPage(title, summaryState.summary)
      .then((created) => {
        setSavedPageNotice(created)
      })
      .catch((err) =>
        setSummaryState((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        })),
      )
  }, [channel?.name, summaryState.scopeLabel, summaryState.summary])
  const handleToggleChannelPinned = useCallback(() => {
    void updateChannelPreferences(channelId, { pinned: !channel?.pinned }).catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    )
  }, [channel?.pinned, channelId])
  const handleToggleChannelMuted = useCallback(() => {
    void updateChannelPreferences(channelId, { muted: !channel?.muted }).catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    )
  }, [channel?.muted, channelId])

  const isDm = channel?.kind === 'dm'
  const isAnnouncement = channel?.kind === 'announcement'
  const isForum = channel?.kind === 'forum'
  const isReadOnlyMember = !isAnnouncement && channel?.canPost === false
  const canPostAnnouncement = !isAnnouncement || (channel?.canPost ?? Boolean(detail?.canManageMembers))
  const activeForumPostStatus = isForum && activeThreadRootId ? getForumPostStatus(threadRootMessage) : null
  const canManageActiveForumPost =
    isForum &&
    Boolean(threadRootMessage) &&
    (Boolean(detail?.canManageMembers) ||
      (threadRootMessage?.senderType === 'account' &&
        Boolean(myAccountId) &&
        threadRootMessage.senderId === myAccountId))
  const [updatingForumStatus, setUpdatingForumStatus] = useState(false)
  const peerAvatar = resolveAvatar(channel?.peerAccountId, channel?.peerAvatar)
  const peerOnline = isDm && isOnline(channel?.peerAccountId)

  const handleUpdateActiveForumStatus = async (nextStatus: ForumPostStatus) => {
    if (!activeThreadRootId || updatingForumStatus) return
    setUpdatingForumStatus(true)
    setError('')
    try {
      await updateForumPost(channelId, activeThreadRootId, { postStatus: nextStatus })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setUpdatingForumStatus(false)
    }
  }

  const handleAutoName = async () => {
    if (isDm || namingTitle) return
    setNamingTitle(true)
    try {
      await autoNameChannel(channelId)
    } catch {
      /* ignore */
    } finally {
      setNamingTitle(false)
    }
  }

  const commitTitleEdit = async () => {
    setEditingTitle(false)
    const next = titleDraft.trim()
    if (!next || next === (channel?.name ?? '').trim()) return
    try {
      await renameChannel(channelId, next)
    } catch {
      /* ignore */
    }
  }

  return (
    <div
      className={embed ? 'chat-pane chat-pane-embed flex min-w-0 flex-col' : 'flex min-h-0 flex-1 flex-col overflow-hidden'}
      data-testid={embed ? 'channel-record-chat' : 'channel-stage'}
    >
      {/* 顶部栏：与 BIU 数据面包屑一致的扁平头部，支持 聊天 / 讨论串 / 执行详情 多级面包屑；嵌入记录详情页时仅在讨论串或执行详情子视图展示返回面包屑 */}
      {!embed || activeThreadRootId || activeTraceId ? (
      <header className={embed ? 'chat-view-header !px-0' : 'chat-view-header'} data-biu-ignore>
        <div className="chat-view-header-left min-w-0">
          {!embed && leftHidden ? (
            <button
              type="button"
              className="chat-view-header-expand"
              title="展开左侧边栏"
              aria-label="展开左侧边栏"
              onClick={expandSidebar}
            >
              <ChevronDoubleRightIcon className="size-4" />
            </button>
          ) : null}

          <nav
            className="group/title flex min-w-0 items-center gap-1"
            aria-label="聊天面包屑"
            data-testid="channel-breadcrumb"
          >
            {activeThreadRootId || activeTraceId ? (
              <>
                <button
                  type="button"
                  data-testid="channel-breadcrumb-parent"
                  className="inline-flex h-7 max-w-[200px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 text-[13.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
                  title={`返回 ${channel?.name ?? '聊天'}`}
                  onClick={closeThread}
                >
                  {isDm ? (
                    <MemberAvatar avatar={peerAvatar} seed={channel?.peerAccountId || channelId} size={16} />
                  ) : isAnnouncement ? (
                    <MegaphoneIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                  ) : isForum ? (
                    <NewspaperIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                  ) : (
                    <HashtagIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                  )}
                  <span className="truncate">{channel?.name ?? '聊天'}</span>
                </button>
                <span className="shrink-0 select-none text-[13px] text-(--biu-color-text-subtle)" aria-hidden>
                  /
                </span>
                {activeThreadRootId ? (
                  activeTraceId ? (
                    <>
                      <button
                        type="button"
                        data-testid="channel-breadcrumb-thread"
                        className="inline-flex h-7 max-w-[220px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1.5 text-[13.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
                        title={`返回 ${threadCrumbTitle}`}
                        onClick={closeTrace}
                      >
                        <ChatBubbleBottomCenterTextIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                        <span className="truncate">{threadCrumbTitle}</span>
                      </button>
                      <span className="shrink-0 select-none text-[13px] text-(--biu-color-text-subtle)" aria-hidden>
                        /
                      </span>
                    </>
                  ) : (
                    <>
                      <span
                        className="inline-flex min-w-0 items-center gap-1.5 px-1 text-[13.5px] font-semibold text-(--biu-color-text)"
                        data-testid="channel-thread-crumb"
                      >
                        <ChatBubbleBottomCenterTextIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                        <span className="truncate">{threadCrumbTitle}</span>
                        {activeForumPostStatus ? <ForumStatusBadge status={activeForumPostStatus} /> : null}
                        <span className="shrink-0 text-[11.5px] font-normal text-(--biu-color-text-subtle) tabular-nums">
                          {threadReplies.length} 条回复
                        </span>
                      </span>
                      {canManageActiveForumPost && activeForumPostStatus ? (
                        <div className="ml-1 inline-flex shrink-0 items-center gap-1" data-testid="forum-thread-status-actions">
                          <button
                            type="button"
                            disabled={updatingForumStatus}
                            data-testid="forum-thread-toggle-resolved"
                            className="inline-flex h-6 cursor-pointer items-center rounded-md border-0 bg-(--biu-color-bg-muted) px-2 text-[11.5px] font-medium text-(--biu-color-text) transition-colors hover:bg-(--biu-color-bg-hover) disabled:opacity-50"
                            onClick={() =>
                              void handleUpdateActiveForumStatus(activeForumPostStatus === 'resolved' ? 'open' : 'resolved')
                            }
                          >
                            {activeForumPostStatus === 'resolved' ? '重开' : '标为已解决'}
                          </button>
                          <button
                            type="button"
                            disabled={updatingForumStatus}
                            data-testid="forum-thread-toggle-closed"
                            className="inline-flex h-6 cursor-pointer items-center rounded-md border-0 bg-transparent px-2 text-[11.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text) disabled:opacity-50"
                            onClick={() =>
                              void handleUpdateActiveForumStatus(activeForumPostStatus === 'closed' ? 'open' : 'closed')
                            }
                          >
                            {activeForumPostStatus === 'closed' ? '重新打开' : '关闭帖子'}
                          </button>
                        </div>
                      ) : null}
                      <button
                        type="button"
                        disabled={togglingThreadFollow}
                        data-testid="channel-thread-follow-btn"
                        aria-pressed={isThreadFollowed}
                        title={
                          isThreadFollowed
                            ? '已关注：会显示在左侧边栏该聊天下方（点击取消关注）'
                            : '关注讨论串后，会固定显示在左侧边栏该聊天下方'
                        }
                        className={`ml-1 inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border-0 px-2 text-[11.5px] font-medium transition-colors disabled:opacity-50 ${
                          isThreadFollowed
                            ? 'bg-(--biu-color-bg-muted) text-(--biu-color-text) hover:bg-(--biu-color-bg-hover)'
                            : 'bg-transparent text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)'
                        }`}
                        onClick={() => {
                          if (!activeThreadRootId || togglingThreadFollow) return
                          setTogglingThreadFollow(true)
                          setError('')
                          void setChannelThreadFollow(channelId, activeThreadRootId, !isThreadFollowed)
                            .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                            .finally(() => setTogglingThreadFollow(false))
                        }}
                      >
                        {isThreadFollowed ? <BellIcon className="size-3 shrink-0" /> : <BellSlashIcon className="size-3 shrink-0 opacity-75" />}
                        <span>{isThreadFollowed ? '已关注' : '关注'}</span>
                      </button>
                    </>
                  )
                ) : null}
                {activeTraceId ? (
                  <span
                    className="inline-flex min-w-0 items-center gap-1.5 px-1 text-[13.5px] font-semibold text-(--biu-color-text)"
                    data-testid="channel-trace-crumb"
                  >
                    <CpuChipIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                    <span className="truncate">
                      {activeTraceRun?.agentName ? `执行详情 · ${activeTraceRun.agentName}` : '执行详情'}
                    </span>
                  </span>
                ) : null}
              </>
            ) : (
              <>
                <span className="inline-flex shrink-0 items-center">
                  {isDm ? (
                    <span className="relative inline-flex shrink-0">
                      <MemberAvatar avatar={peerAvatar} seed={channel?.peerAccountId || channelId} size={18} />
                      {peerOnline ? (
                        <span
                          className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-emerald-500 ring-[1.5px] ring-(--biu-color-bg)"
                          title="在线"
                          aria-label="在线"
                        />
                      ) : null}
                    </span>
                  ) : isAnnouncement ? (
                    <MegaphoneIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                  ) : isForum ? (
                    <NewspaperIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                  ) : (
                    <HashtagIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" aria-hidden />
                  )}
                </span>
                {!isDm && editingTitle ? (
                  <input
                    ref={titleInputRef}
                    className="chat-view-session-title is-editing pointer-events-auto"
                    value={titleDraft}
                    aria-label="聊天名称"
                    data-testid="channel-title-input"
                    size={Math.max(4, titleDraft.length)}
                    autoFocus
                    onChange={(event) => setTitleDraft(event.target.value)}
                    onBlur={() => void commitTitleEdit()}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        setEditingTitle(false)
                        return
                      }
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        void commitTitleEdit()
                      }
                    }}
                  />
                ) : (
                  <span
                    className={`truncate text-[14px] font-semibold text-(--biu-color-text)${!isDm && detail?.canManageMembers ? ' cursor-text rounded px-1 hover:bg-(--biu-color-bg-hover)' : ''}`}
                    data-testid="channel-title"
                    title={!isDm && detail?.canManageMembers ? '点击重命名' : channel?.name}
                    onClick={() => {
                      if (isDm || !detail?.canManageMembers || !channel) return
                      setTitleDraft(channel.name)
                      setEditingTitle(true)
                    }}
                  >
                    {channel?.name ? (
                      channel.name
                    ) : loading ? (
                      <span className="biu-skeleton-bar inline-block h-4 w-24 align-middle rounded-md" aria-label="加载中" />
                    ) : (
                      '聊天'
                    )}
                  </span>
                )}
                {!isDm && channel ? (
                  <button
                    type="button"
                    className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-(--biu-color-text-subtle) opacity-0 transition-opacity hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text) group-hover/title:opacity-100 focus-visible:opacity-100"
                    title="根据聊天内容自动命名"
                    aria-label="根据聊天内容自动命名"
                    data-testid="channel-auto-name"
                    disabled={namingTitle}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void handleAutoName()}
                  >
                    <SparklesIcon aria-hidden className="size-3.5" />
                  </button>
                ) : null}
                {channel?.topic ? (
                  <span
                    className="ml-1 hidden truncate text-[12px] font-normal text-(--biu-color-text-subtle) md:inline"
                    title={channel.topic}
                  >
                    · {channel.topic}
                  </span>
                ) : null}
              </>
            )}
          </nav>
        </div>

        {!embed ? (
        <div className="chat-view-header-right shrink-0">
          <button
            type="button"
            className={`inline-flex h-[var(--biu-size-control-md)] cursor-pointer items-center gap-1 rounded-[6px] border-0 bg-transparent px-2 text-[12px] font-medium transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)${floatingTab === 'search' ? ' bg-(--biu-color-bg-hover) text-(--biu-color-text)' : ' text-(--biu-color-text-muted)'}`}
            title="在右侧面板搜索本聊天记录"
            aria-label="搜索聊天记录"
            data-testid="channel-search-toggle"
            onClick={() => setFloatingTab((cur) => (cur === 'search' ? null : 'search'))}
          >
            <MagnifyingGlassIcon className="size-3.5 shrink-0" />
          </button>
          <div ref={headerMenuRef} className="relative">
            <button
              type="button"
              className={`inline-flex h-[var(--biu-size-control-md)] cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent px-2 text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)${headerMenuOpen ? ' bg-(--biu-color-bg-hover) text-(--biu-color-text)' : ''}`}
              title="更多功能"
              aria-label="更多功能"
              data-testid="channel-more-menu-btn"
              onClick={() => setHeaderMenuOpen((v) => !v)}
            >
              <EllipsisHorizontalIcon className="size-4 shrink-0" />
            </button>
            {headerMenuOpen ? (
              <div
                className="absolute top-[calc(100%+4px)] right-0 z-50 w-44 rounded-[var(--biu-radius-popover)] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) p-1 shadow-(--biu-shadow-popover)"
                role="menu"
                data-testid="channel-header-menu"
              >
                <button
                  type="button"
                  role="menuitem"
                  data-testid="channel-summarize-btn"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    setHeaderMenuOpen(false)
                    handleSummarize(false)
                  }}
                >
                  <SparklesIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  <span>AI 总结要点</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="channel-pins-btn"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    setHeaderMenuOpen(false)
                    openPinsPanel()
                  }}
                >
                  <BookmarkIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  <span className="flex-1">置顶消息</span>
                  {pinnedMessageCount > 0 ? (
                    <span className="text-[11px] text-(--biu-color-text-subtle) tabular-nums">
                      {pinnedMessageCount}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="channel-saved-btn"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    setHeaderMenuOpen(false)
                    openSavedPanel()
                  }}
                >
                  <StarIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  <span>我的收藏</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="channel-manage-members"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    setHeaderMenuOpen(false)
                    setFloatingTab('manage')
                  }}
                >
                  <UserGroupIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  <span>成员与设置</span>
                </button>
              </div>
            ) : null}
          </div>
          {toggleInspector ? (
            <button
              type="button"
              className={`chat-view-header-expand${inspectorOpen && !rightToggleTitle ? ' is-active' : ''}`}
              title={rightToggleTitle ?? (inspectorOpen ? '收起工作台' : '打开工作台')}
              aria-label={rightToggleTitle ?? (inspectorOpen ? '收起工作台' : '打开工作台')}
              data-testid={rightToggleTitle ? 'chat-pane-collapse' : 'inspector-toggle'}
              onClick={toggleInspector}
            >
              {inspectorOpen ? (
                <ChevronDoubleRightIcon className="size-4" />
              ) : (
                <ChevronDoubleLeftIcon className="size-4" />
              )}
            </button>
          ) : null}
        </div>
        ) : null}
      </header>
      ) : null}

      {/* 一键存为 BIU 页面的成功提示条 */}
      {savedPageNotice ? (
        <div
          className="flex items-center justify-between gap-3 border-b border-emerald-500/30 bg-emerald-500/10 px-4 py-1.5 text-[12px] text-emerald-400"
          data-testid="channel-saved-page-toast"
        >
          <span className="truncate">已保存为页面「{savedPageNotice.title}」</span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              className="cursor-pointer border-0 bg-transparent p-0 font-medium text-emerald-300 underline"
              onClick={() => {
                const targetId = savedPageNotice.id
                setSavedPageNotice(null)
                window.dispatchEvent(
                  new CustomEvent('biu:inspector-reveal', {
                    detail: { collection: '/pages', recordId: targetId, unique: true },
                  }),
                )
              }}
            >
              打开页面
            </button>
            <button
              type="button"
              className="cursor-pointer border-0 bg-transparent p-0 text-emerald-300/80 hover:text-emerald-200"
              aria-label="关闭提示"
              onClick={() => setSavedPageNotice(null)}
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      {/* 主对话舞台：与 AgentMainPanels 完全相同的居中舞台 + 底部悬浮胶囊输入栏 */}
      <div
        className={`${embed ? 'relative flex min-w-0 w-full flex-1 flex-col' : 'relative flex min-h-0 w-full flex-1 flex-col overflow-hidden'}${dragOver ? ' ring-2 ring-inset ring-(--biu-color-icon-active)' : ''}`}
        data-testid={embed ? undefined : 'agent-center'}
        data-has-floating-rail={!embed && (members.length > 0 || floatingTab !== null) ? 'true' : undefined}
        onDragOver={(e) => {
          if (readOnly) return
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault()
            setDragOver(true)
          }
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={readOnly ? undefined : handleDrop}
      >
        {dragOver ? (
          <div className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-xl border-2 border-dashed border-(--biu-color-border) bg-(--biu-color-bg)/85 text-[14px] font-medium text-(--biu-color-text)">
            松开鼠标即可上传图片或文件到当前聊天
          </div>
        ) : null}
        <div className={embed ? 'flex min-w-0 flex-1 flex-col' : 'absolute inset-0 z-1 flex min-h-0 overflow-hidden'}>
          <div className={embed ? 'relative flex min-w-0 flex-1 flex-col' : 'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'}>
            {activeTraceId ? (
              <div
                className={embed ? 'flex min-w-0 flex-col py-3' : 'flex min-h-0 flex-1 flex-col overflow-y-auto px-[var(--biu-pad-page)] py-3'}
                data-testid="channel-stage-trace"
              >
                <div className={embed ? 'flex min-w-0 w-full flex-col' : 'mx-auto flex min-h-0 w-full max-w-[920px] flex-1 flex-col'}>
                  <ChannelRunInspector channelId={channelId} runId={activeTraceId} />
                </div>
              </div>
            ) : (
            <>
            <BiuChatStage variant={embed ? 'pane' : 'center'} stageRef={scrollRef}>
              {isForum && !activeThreadRootId && channel ? (
                <ChannelForumBoard
                  channelId={channelId}
                  channel={channel}
                  messages={mainMessages}
                  members={members}
                  myAccountId={myAccountId}
                  canManage={Boolean(detail?.canManageMembers)}
                  resolveAvatar={resolveAvatar}
                  onOpenPost={openThread}
                  onError={setError}
                />
              ) : (
              <div className="chat-node-list pt-2" data-testid="channel-messages">
                {isAnnouncement && !activeThreadRootId ? (
                  <div
                    className="mb-3 flex items-center gap-2 rounded-[10px] border border-(--biu-color-border) bg-(--biu-color-bg-subtle) px-3 py-2 text-[12px] text-(--biu-color-text-muted)"
                    data-testid="channel-announcement-banner"
                  >
                    <MegaphoneIcon className="size-4 shrink-0 text-(--biu-color-icon-active)" aria-hidden />
                    <span>
                      公告频道 · 仅群主或管理员可发布顶层公告，成员可在单条公告下添加表情回应或展开讨论串。
                    </span>
                  </div>
                ) : null}

                {!activeThreadRootId && (detail?.hasMoreMessages || (embed && revealLimit < messages.length)) ? (
                  <div className="mb-3 flex justify-center">
                    <button
                      type="button"
                      disabled={loadingOlder}
                      data-testid="channel-load-older"
                      className="cursor-pointer rounded-full border-0 bg-(--biu-color-bg-subtle) px-3 py-1 text-[12px] text-(--biu-color-text-muted) hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text) disabled:opacity-50"
                      onClick={() => void handleLoadOlder()}
                    >
                      {loadingOlder ? '加载更早消息中…' : '加载更早消息'}
                    </button>
                  </div>
                ) : null}

                {loading && visibleMessages.length === 0 ? (
                  <div
                    className="biu-loading-delayed flex flex-col gap-5 py-3"
                    data-testid="channel-loading-skeleton"
                    aria-busy="true"
                    aria-live="polite"
                  >
                    {[
                      { name: 'w-20', line1: 'w-[76%]', line2: 'w-[48%]' },
                      { name: 'w-24', line1: 'w-[84%]', line2: 'w-[62%]' },
                      { name: 'w-16', line1: 'w-[68%]', line2: '' },
                      { name: 'w-24', line1: 'w-[80%]', line2: 'w-[54%]' },
                    ].map((row, idx) => (
                      <div key={idx} className="flex items-start gap-3">
                        <div className="biu-skeleton-bar size-8 shrink-0 rounded-full" />
                        <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">
                          <div className="flex items-center gap-2">
                            <div className={`biu-skeleton-bar h-3 ${row.name} rounded-md`} />
                            <div className="biu-skeleton-bar h-2.5 w-10 rounded-md opacity-70" />
                          </div>
                          <div className={`biu-skeleton-bar h-3.5 ${row.line1} rounded-md`} />
                          {row.line2 ? <div className={`biu-skeleton-bar h-3.5 ${row.line2} rounded-md`} /> : null}
                        </div>
                      </div>
                    ))}
                    <span className="sr-only">正在加载聊天记录</span>
                  </div>
                ) : null}

                {(() => {
                  let prevDayKey = ''
                  let shownUnreadDivider = false
                  const visibleCount = visibleMessages.length
                  const liveTailStart = Math.max(0, visibleCount - 8)
                  return visibleMessages.map((msg, idx) => {
                    const dayKey = calendarDayKey(msg.createdAt)
                    const showDayDivider = Boolean(dayKey) && dayKey !== prevDayKey
                    if (dayKey) prevDayKey = dayKey

                    const showUnreadDivider =
                      !shownUnreadDivider &&
                      unreadDividerSeq !== null &&
                      !msg.ephemeralTo &&
                      !msg.deletedAt &&
                      msg.seq > unreadDividerSeq &&
                      msg.senderId !== myAccountId
                    if (showUnreadDivider) shownUnreadDivider = true

                    const isEditing = editingMsgId === msg.id
                    const approvalId = msg.meta?.kind === 'approval' ? msg.meta.approvalId : undefined
                    const isThreadRootCard = Boolean(activeThreadRootId) && msg.id === activeThreadRootId
                    return (
                      <ChannelMessageItem
                        key={msg.id}
                        msg={msg}
                        channelId={channelId}
                        channelKind={channel?.kind}
                        channelName={channel?.name}
                        channelPeerAccountId={channel?.peerAccountId}
                        isDm={isDm}
                        isAnnouncement={isAnnouncement}
                        isForum={isForum}
                        activeThreadRootId={activeThreadRootId}
                        threadRepliesCount={isThreadRootCard ? threadReplies.length : 0}
                        myAccountId={myAccountId}
                        canManageMembers={Boolean(detail?.canManageMembers)}
                        members={members}
                        slots={slots}
                        showDayDivider={showDayDivider}
                        dayDividerLabel={showDayDivider ? formatDayDivider(msg.createdAt) : ''}
                        showUnreadDivider={showUnreadDivider}
                        sentLabel={formatSentAt(msg.createdAt)}
                        threadLastReplyLabel={
                          !activeThreadRootId && msg.threadSummary && msg.threadSummary.replyCount > 0
                            ? formatSentAt(msg.threadSummary.lastReplyAt)
                            : ''
                        }
                        isHighlighted={highlightedMsgId === msg.id}
                        isEditing={isEditing}
                        editingDraft={isEditing ? editingDraft : ''}
                        savingEdit={isEditing ? savingEdit : false}
                        recalledDraft={msg.deletedAt ? recalledDrafts[msg.id] : undefined}
                        reactPickerOpen={reactPickerMsgId === msg.id}
                        decidingApproval={Boolean(approvalId && decidingApproval === approvalId)}
                        skipPaint={idx < liveTailStart && !isEditing && highlightedMsgId !== msg.id && reactPickerMsgId !== msg.id}
                        resolveAvatar={resolveAvatar}
                        renderAvatar={renderMemberAvatar}
                        renderMessageBody={renderChannelMessageBody}
                        onOpenThread={openThread}
                        onOpenTrace={openTrace}
                        onAgentClick={handleAgentClick}
                        onApproval={handleApproval}
                        onEditingDraftChange={setEditingDraft}
                        onCancelEdit={handleCancelEdit}
                        onCommitEdit={commitEditMessage}
                        onToggleReactPicker={handleToggleReactPicker}
                        onCloseReactPicker={handleCloseReactPicker}
                        onRecallMessage={handleRecallMessage}
                        onOpenMsgMenu={handleOpenMsgMenu}
                        onReeditRecalled={handleReeditRecalled}
                        onOpenLightbox={setLightboxImage}
                      />
                    )
                  })
                })()}
              </div>
              )}
            </BiuChatStage>

            {/* 底部悬浮胶囊发送栏：完全复用 .chat-composer-dock + .composer-stack + .composer-pill */}
            {!(isForum && !activeThreadRootId && activities.length === 0 && !error) &&
            !(readOnly && activities.length === 0 && activeTypingUsers.length === 0 && !error) ? (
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
                        onClick={scrollToBottom}
                      >
                        <ArrowDownIcon className="size-3.5" />
                        <span>{pendingNewCount} 条新消息</span>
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
                            title="点击查看实时执行过程"
                            onClick={() => openTrace(act.runId)}
                          >
                            <span>{act.agentName}</span>
                            <span className="ml-2 font-normal text-(--biu-color-text-muted)">
                              {act.stepLabel}
                              {act.queueCount > 0 ? ` · 排队 ${act.queueCount}` : ''}
                            </span>
                          </button>
                          {act.canCancel ? (
                            <div className="composer-goal-actions">
                              <button
                                type="button"
                                className="composer-stop"
                                title="中止本次回复"
                                aria-label={`中止 ${act.agentName}`}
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
                    <div
                      className="px-2 text-[12px] text-(--biu-color-text-subtle)"
                      data-testid="channel-typing-indicator"
                    >
                      {activeTypingUsers.map((u) => u.accountName).join('、')} 正在输入…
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
                      <span>当前为只读权限（查看者 / 访客），无法发送消息</span>
                    </div>
                  ) : isAnnouncement && !activeThreadRootId && !canPostAnnouncement ? (
                    <div
                      className="pointer-events-auto flex items-center justify-center gap-2 rounded-full border border-(--biu-color-border) bg-(--biu-color-bg-subtle)/95 px-4 py-2.5 text-[12.5px] text-(--biu-color-text-muted) shadow-xs backdrop-blur-md"
                      data-testid="channel-announcement-readonly-bar"
                    >
                      <MegaphoneIcon className="size-4 shrink-0 text-(--biu-color-icon)" aria-hidden />
                      <span>仅群主或管理员可发布公告 · 点击任意公告下的讨论串图标可参与讨论</span>
                    </div>
                  ) : isForum && activeThreadRootId && activeForumPostStatus === 'closed' ? (
                    <div
                      className="pointer-events-auto flex items-center justify-between gap-3 rounded-full border border-(--biu-color-border) bg-(--biu-color-bg-subtle)/95 px-4 py-2 text-[12.5px] text-(--biu-color-text-muted) shadow-xs backdrop-blur-md"
                      data-testid="forum-post-closed-bar"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <LockClosedIcon className="size-3.5 shrink-0" aria-hidden />
                        <span>该帖子已关闭，暂时无法新增回复</span>
                      </span>
                      {canManageActiveForumPost ? (
                        <Button
                          variant="secondary"
                          className="h-7 shrink-0 px-3 text-[12px]"
                          disabled={updatingForumStatus}
                          onClick={() => void handleUpdateActiveForumStatus('open')}
                        >
                          重新打开
                        </Button>
                      ) : null}
                    </div>
                  ) : (
                    <ChannelComposer
                      ref={composerRef}
                      channelId={channelId}
                      threadRootId={activeThreadRootId}
                      isDm={isDm}
                      channelKind={channel?.kind}
                      members={members}
                      resolveAvatar={resolveAvatar}
                      replyTo={replyTo}
                      onClearReplyTo={clearReplyTo}
                      onError={setError}
                      pick={embed ? undefined : pick}
                      embed={embed}
                    />
                  )}
                </div>
              </ChatDockStack>
            </div>
            ) : null}
            </>
            )}
          </div>
        </div>

        {/* 聊天窗内部右侧悬浮控制面板：收起为等大头像轨，原地承载 成员 / 搜索 / 置顶 / 收藏 / 总结 / 管理 / 名片（零中心弹窗） */}
        {!embed && (members.length > 0 || floatingTab !== null) ? (
          <ChannelFloatingSidebar
            channelId={channelId}
            channel={channel}
            isDm={isDm}
            members={members}
            messages={mainMessages}
            activities={activities}
            myAccountId={myAccountId}
            canManageMembers={Boolean(detail?.canManageMembers)}
            pinnedMessageCount={pinnedMessageCount}
            useSessionView={useSessionView}
            activeTab={floatingTab}
            onChangeTab={setFloatingTab}
            inspectedAgentCard={agentCard}
            onCloseAgentCard={handleCloseAgentCard}
            resolveAvatar={resolveAvatar}
            isOnline={isOnline}
            onMention={handleInsertMention}
            onAgentClick={handleAgentClick}
            onOpenDm={handleOpenDm}
            onLeftChannel={handleLeftChannel}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            searchSenderId={searchSenderId}
            onSearchSenderChange={setSearchSenderId}
            searchHits={searchHits}
            searching={searching}
            onJumpToMessage={handleJumpFromSidebar}
            pinnedMessages={pinnedMessages}
            onOpenPins={openPinsPanel}
            onUnpinMessage={handleUnpinMessage}
            savedMessages={savedMessages}
            onOpenSaved={openSavedPanel}
            onJumpToSavedMessage={handleJumpToSaved}
            onUnsaveMessage={handleUnsaveMessage}
            summaryState={summaryState}
            onSummarize={handleSummarizeFromSidebar}
            onSaveSummaryAsPage={handleSaveSummaryAsPage}
            onToggleChannelPinned={handleToggleChannelPinned}
            onToggleChannelMuted={handleToggleChannelMuted}
          />
        ) : null}
      </div>

      {/* 单条消息「⋯ 更多」浮动菜单（Portal 渲染，避免被 .chat-user-card overflow:hidden 裁切） */}
      {msgMenu
        ? (() => {
            const targetMsg = msgMenu.msg
            const mIsAgent = targetMsg.senderType === 'agent'
            const mIsSelf =
              targetMsg.senderType === 'account' &&
              !targetMsg.ephemeralTo &&
              Boolean(myAccountId) &&
              targetMsg.senderId === myAccountId
            const mCanEdit = mIsSelf && !targetMsg.deletedAt
            const mCanRecall = !targetMsg.ephemeralTo && !targetMsg.deletedAt && (mIsSelf || Boolean(detail?.canManageMembers))
            const mIsOwnAgent = mIsAgent && Boolean(memberById.get(`agent:${targetMsg.senderId}`)?.isOwn)
            return createPortal(
              <div
                data-testid="channel-msg-more-menu"
                role="menu"
                style={{ top: msgMenu.top, left: msgMenu.left }}
                className="fixed z-50 w-44 rounded-[var(--biu-radius-popover)] border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover) p-1 shadow-(--biu-shadow-popover)"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    setMsgMenu(null)
                    setReplyTo(targetMsg)
                    composerRef.current?.focus()
                  }}
                >
                  <ArrowUturnLeftIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  <span>引用回复</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    setMsgMenu(null)
                    if (targetMsg.text.trim()) void navigator.clipboard?.writeText(targetMsg.text)
                  }}
                >
                  <Square2StackIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  <span>复制内容</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid={`channel-msg-pin-${targetMsg.id}`}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    setMsgMenu(null)
                    void toggleChannelPinMessage(channelId, targetMsg.id)
                  }}
                >
                  <BookmarkIcon className={`size-3.5 shrink-0 ${targetMsg.pinnedAt ? 'text-amber-500' : 'text-(--biu-color-icon)'}`} />
                  <span>{targetMsg.pinnedAt ? '取消置顶' : '置顶消息'}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid={`channel-msg-save-${targetMsg.id}`}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    setMsgMenu(null)
                    void toggleChannelSaveMessage(channelId, targetMsg.id)
                  }}
                >
                  <StarIcon className={`size-3.5 shrink-0 ${targetMsg.savedByMe ? 'text-amber-400' : 'text-(--biu-color-icon)'}`} />
                  <span>{targetMsg.savedByMe ? '取消收藏' : '收藏消息'}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid={`channel-msg-to-page-${targetMsg.id}`}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                  onClick={() => {
                    setMsgMenu(null)
                    void handleSaveMessageAsPage(targetMsg)
                  }}
                >
                  <DocumentPlusIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  <span>存为页面</span>
                </button>
                {mIsOwnAgent ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid={`channel-msg-sync-${targetMsg.id}`}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                    onClick={() => {
                      setMsgMenu(null)
                      void syncChannelToAgent(channelId, targetMsg.senderId, targetMsg.id)
                        .then(() => {
                          setSyncedMsgIds((prev) => ({ ...prev, [targetMsg.id]: true }))
                          window.setTimeout(() => {
                            setSyncedMsgIds((prev) => ({ ...prev, [targetMsg.id]: false }))
                          }, 1800)
                        })
                        .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                    }}
                  >
                    {syncedMsgIds[targetMsg.id] ? (
                      <CheckIcon className="size-3.5 shrink-0 text-emerald-500" />
                    ) : (
                      <BookmarkSquareIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                    )}
                    <span>{syncedMsgIds[targetMsg.id] ? '已同步到 1v1' : '同步到 1v1'}</span>
                  </button>
                ) : null}
                {mCanEdit ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid={`channel-msg-edit-${targetMsg.id}`}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-text) hover:bg-(--biu-color-bg-popover-hover)"
                    onClick={() => {
                      setMsgMenu(null)
                      setEditingMsgId(targetMsg.id)
                      setEditingDraft(targetMsg.text)
                    }}
                  >
                    <PencilSquareIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                    <span>编辑</span>
                  </button>
                ) : null}
                {mCanRecall ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid={`channel-msg-recall-${targetMsg.id}`}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] text-(--biu-color-danger) hover:bg-(--biu-color-bg-popover-hover)"
                    onClick={() => {
                      setMsgMenu(null)
                      void handleRecallMessage(targetMsg)
                    }}
                  >
                    <ArrowUturnLeftIcon className="size-3.5 shrink-0" />
                    <span>撤回消息</span>
                  </button>
                ) : null}
              </div>,
              document.body,
            )
          })()
        : null}

      {/* 图片大图预览 Lightbox */}
      {lightboxImage
        ? createPortal(
            <div
              className="biu-float-overlay"
              onClick={() => setLightboxImage(null)}
              data-testid="channel-image-lightbox"
            >
              <div
                className="relative flex max-h-[90vh] max-w-[90vw] flex-col items-center gap-2"
                onClick={(e) => e.stopPropagation()}
              >
                <img
                  src={resolveAssetUrl(lightboxImage.url)}
                  alt={lightboxImage.name}
                  className="max-h-[82vh] max-w-[88vw] rounded-lg object-contain shadow-2xl"
                />
                <div className="flex items-center gap-3 text-[12px] text-white/90">
                  <span className="max-w-md truncate">{lightboxImage.name}</span>
                  <a
                    href={resolveAssetUrl(lightboxImage.url)}
                    download={lightboxImage.name}
                    className="underline hover:text-white"
                  >
                    下载原图
                  </a>
                  <button
                    type="button"
                    className="cursor-pointer rounded bg-white/15 px-2 py-0.5 text-white hover:bg-white/25"
                    onClick={() => setLightboxImage(null)}
                  >
                    关闭
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}

    </div>
  )
})
