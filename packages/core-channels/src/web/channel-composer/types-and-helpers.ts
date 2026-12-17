import type { Range } from '@tiptap/core'
import { fetchMentionItems } from '@biu/core-editor/mention'
import type { PickService } from '@biu/core-pick/web'
import type { useT } from '@biu/public-i18n/react'
import type {
  ChannelAttachment,
  ChannelKind,
  ChannelMemberView,
  ChannelMention,
  ChannelMessageView,
} from '../../shared/channel-types.ts'
import {
  channelComposerExtensions,
  createChannelMentionSuggestionExtension,
  type ChannelMentionSuggestionHandlers,
} from '../channel-composer-tiptap.ts'
import { sendChannelMessage, uploadChannelAttachment } from '../channel-store.ts'

export const INPUT_DEBOUNCE_MS = 120
export const DRAFT_DEBOUNCE_MS = 300
export const PAGE_MENTION_DEBOUNCE_MS = 160
export const MAX_CHANNEL_ATTACHMENTS = 12
export const MAX_PAGE_MENTION_ITEMS = 6
export const MAX_BLOCK_MENTION_ITEMS = 6

export type PageMentionItem = Awaited<ReturnType<typeof fetchMentionItems>>[number]

export type MemberMentionOption = {
  section: 'member'
  kind: ChannelMention['kind']
  id: string
  label: string
  sub?: string
  avatar?: string
  mascot?: ChannelMemberView['mascot']
}

export type ResourceMentionOption = {
  section: 'page' | 'block'
  id: string
  label: string
  kindLabel: string
  sub?: string
}

export type UnifiedMentionOption = MemberMentionOption | ResourceMentionOption

export type MentionSession = {
  query: string
  range: Range
  command: (opt: UnifiedMentionOption) => void
}

export type ChannelComposerHandle = {
  focus: () => void
  setText: (text: string) => void
  uploadFiles: (files: FileList | File[]) => Promise<void>
  insertMention: (mention: ChannelMention) => void
}

export type ChannelComposerProps = {
  channelId: string
  threadRootId?: string | null
  isDm: boolean
  channelKind?: ChannelKind
  members: ChannelMemberView[]
  resolveAvatar: (accountId?: string, serverAvatar?: string) => string | undefined
  replyTo: ChannelMessageView | null
  onClearReplyTo: () => void
  onError: (message: string) => void
  pick?: PickService
  /** 嵌入记录详情页时跳过全局聚焦热键监听，避免抢占侧栏输入框焦点。 */
  embed?: boolean
}

export type ChannelComposerBundle = ReturnType<typeof createChannelComposerBundle>

type Translator = ReturnType<typeof useT>

/**
 * 与 clipboard-images.ts 一致：浏览器粘贴截图常同时把同一张图塞进 clipboardData.files 与 clipboardData.items
 * （两个 File 对象的 name / lastModified 不同），因此优先读 files，仅在 files 为空时回退 items，
 * 并按图片 type+size / 普通文件 type+size+name 去重，避免一次粘贴上传两张重复图片。
 */
export function collectClipboardFiles(clipboard: DataTransfer | null | undefined): File[] {
  if (!clipboard) return []
  const raw: Array<File | null | undefined> =
    clipboard.files && clipboard.files.length > 0
      ? Array.from(clipboard.files)
      : clipboard.items
        ? Array.from(clipboard.items).map((item) => (item.kind === 'file' ? item.getAsFile() : null))
        : []
  const files: File[] = []
  const seen = new Set<string>()
  for (const file of raw) {
    if (!file || file.size <= 0) continue
    const key = file.type.startsWith('image/')
      ? `${file.type}\0${file.size}`
      : `${file.type}\0${file.size}\0${file.name}`
    if (seen.has(key)) continue
    seen.add(key)
    files.push(file)
  }
  return files
}

export function createChannelComposerBundle(initialPlaceholder: string) {
  let current = initialPlaceholder
  let mentionHandlers: ChannelMentionSuggestionHandlers<PageMentionItem, UnifiedMentionOption> = {
    getItems: () => [],
    onCommand: () => {},
    onStart: () => {},
    onUpdate: () => {},
    onExit: () => {},
    onKeyDown: () => false,
  }
  const mentionExt = createChannelMentionSuggestionExtension<PageMentionItem, UnifiedMentionOption>({
    debounce: PAGE_MENTION_DEBOUNCE_MS,
    getHandlers: () => mentionHandlers,
  })
  return {
    setPlaceholder(next: string) {
      current = next
    },
    setMentionHandlers(next: ChannelMentionSuggestionHandlers<PageMentionItem, UnifiedMentionOption>) {
      mentionHandlers = next
    },
    extensions: channelComposerExtensions(() => current, [mentionExt]),
  }
}

export function revokeObjectUrlSafe(url: string) {
  try {
    URL.revokeObjectURL(url)
  } catch {
    /* ignore in environments without revokeObjectURL */
  }
}

export async function uploadChannelFileList(
  channelId: string,
  files: File[],
  onUploaded: (uploaded: ChannelAttachment, blobUrl?: string) => void,
  onError: (message: string) => void,
) {
  for (const file of files) {
    try {
      const uploaded = await uploadChannelAttachment(channelId, file)
      const blobUrl =
        uploaded.kind === 'image' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(file)
          : undefined
      onUploaded(uploaded, blobUrl)
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    }
  }
}

export async function sendChannelMessageSafe(
  channelId: string,
  payload: Parameters<typeof sendChannelMessage>[1],
  onSent: () => void,
  onError: (message: string) => void,
) {
  try {
    await sendChannelMessage(channelId, payload)
    onSent()
  } catch (err) {
    onError(err instanceof Error ? err.message : String(err))
  }
}

export function toResourceOptions(
  pageMentions: PageMentionItem[],
  section: 'page' | 'block',
  limit: number,
): ResourceMentionOption[] {
  return pageMentions
    .filter((item) => (section === 'block' ? item.kind === 'block' : item.kind !== 'block'))
    .slice(0, limit)
    .map((item) => ({
      section,
      id: item.id,
      label: item.label,
      kindLabel: item.kindLabel,
      ...(item.sub ? { sub: item.sub } : {}),
    }))
}

export function resolveComposerPlaceholder(
  t: Translator,
  opts: {
    channelKind?: ChannelKind
    isDm: boolean
    members: ChannelMemberView[]
    threadRootId?: string | null
  },
): string {
  const hasAgents = opts.members.some((m) => m.memberType === 'agent')
  if (opts.threadRootId) {
    if (opts.channelKind === 'forum') {
      return hasAgents ? t('composer.placeholderThreadForumAgents') : t('composer.placeholderThreadForum')
    }
    return hasAgents ? t('composer.placeholderThreadAgents') : t('composer.placeholderThread')
  }
  if (opts.isDm) return t('composer.placeholderDm')
  if (opts.channelKind === 'announcement') {
    return hasAgents ? t('composer.placeholderAnnouncementAgents') : t('composer.placeholderAnnouncement')
  }
  return hasAgents ? t('composer.placeholderChannelAgents') : t('composer.placeholderChannel')
}

export function buildMemberMentionOptions(
  t: Translator,
  opts: {
    members: ChannelMemberView[]
    mentionQuery: string
    resolveAvatar: (accountId?: string, serverAvatar?: string) => string | undefined
  },
): MemberMentionOption[] {
  const agents = opts.members.filter((m) => m.memberType === 'agent')
  const humans = opts.members.filter((m) => m.memberType === 'account')
  const base: MemberMentionOption[] = []
  if (agents.length > 0) {
    base.push({
      section: 'member',
      kind: 'everyone',
      id: 'everyone',
      label: t('mention.everyone'),
      sub: t('composer.mentionEveryoneSub', { count: agents.length }),
    })
  }
  for (const a of agents) {
    base.push({
      section: 'member',
      kind: 'agent',
      id: a.memberId,
      label: a.name,
      sub: a.ownerName ? t('composer.agentOwnedBy', { owner: a.ownerName }) : t('common.agent'),
      mascot: a.mascot,
    })
  }
  for (const h of humans) {
    base.push({
      section: 'member',
      kind: 'account',
      id: h.memberId,
      label: h.name,
      sub: t('common.member'),
      avatar: opts.resolveAvatar(h.memberId, h.avatar),
    })
  }
  if (!opts.mentionQuery) return base
  const q = opts.mentionQuery.toLowerCase()
  return base.filter(
    (opt) => opt.label.toLowerCase().includes(q) || (opt.sub?.toLowerCase().includes(q) ?? false),
  )
}
