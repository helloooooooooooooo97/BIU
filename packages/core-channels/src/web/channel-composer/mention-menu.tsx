import { useEffect, useRef, type MutableRefObject } from 'react'
import { DocumentIcon, RectangleGroupIcon, UserGroupIcon } from '@heroicons/react/16/solid'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { useT } from '@biu/public-i18n/react'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { CHANNELS_I18N_NS } from '../locales/index.ts'
import type {
  MemberMentionOption,
  MentionSession,
  ResourceMentionOption,
  UnifiedMentionOption,
} from './types-and-helpers.ts'

function ComposerMemberAvatar({ avatar, seed }: { avatar?: string; seed: string }) {
  const clean = avatar?.trim()
  if (clean) {
    return <img src={clean} alt="" className="size-[18px] shrink-0 rounded-full object-cover" />
  }
  return <AiAvatar seed={seed || 'biu-ai'} size={18} className="shrink-0 rounded-full" />
}

type ChannelMentionMenuProps = {
  mentionSession: MentionSession | null
  mentionIdx: number
  onHoverIdx: (idx: number) => void
  mentionKeyboardNavRef: MutableRefObject<boolean>
  memberOptions: MemberMentionOption[]
  pageOptions: ResourceMentionOption[]
  blockOptions: ResourceMentionOption[]
  totalCount: number
  onPickOption: (opt: UnifiedMentionOption) => void
}

export function ChannelMentionMenu({
  mentionSession,
  mentionIdx,
  onHoverIdx,
  mentionKeyboardNavRef,
  memberOptions,
  pageOptions,
  blockOptions,
  totalCount,
  onPickOption,
}: ChannelMentionMenuProps) {
  const t = useT(CHANNELS_I18N_NS)
  const mentionMenuRef = useRef<HTMLDivElement>(null)

  // 键盘上下切换 @ 候选项时自动滚动弹层，保证当前高亮项始终可见
  useEffect(() => {
    if (!mentionKeyboardNavRef.current) return
    mentionKeyboardNavRef.current = false
    const menu = mentionMenuRef.current
    if (!menu) return
    if (mentionIdx === 0) {
      menu.scrollTop = 0
      return
    }
    const active = menu.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
    if (typeof active?.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' })
    }
  }, [mentionIdx, mentionKeyboardNavRef, mentionSession === null, totalCount])

  if (mentionSession === null || totalCount === 0) return null

  const groups = [
    { head: t('composer.mentionGroupMembers'), items: memberOptions, offset: 0 },
    { head: t('composer.mentionGroupPages'), items: pageOptions, offset: memberOptions.length },
    {
      head: t('composer.mentionGroupBlocks'),
      items: blockOptions,
      offset: memberOptions.length + pageOptions.length,
    },
  ] as const

  return (
    <div
      ref={mentionMenuRef}
      className="composer-slash"
      role="listbox"
      aria-label={t('composer.mentionMenuAria')}
      data-testid="channel-mention-menu"
    >
      {groups.map((group) =>
        group.items.length > 0 ? (
          <div key={group.head}>
            <div className="composer-slash-head">{group.head}</div>
            {group.items.map((opt, localIdx) => {
              const idx = group.offset + localIdx
              const key = opt.section === 'member' ? `${opt.kind}:${opt.id}` : `${opt.section}:${opt.id}`
              const desc =
                opt.section === 'member'
                  ? opt.sub
                  : opt.section === 'page'
                    ? opt.kindLabel
                    : opt.sub || opt.kindLabel
              return (
                <button
                  key={key}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIdx}
                  className={`composer-slash-item !flex items-center gap-2${idx === mentionIdx ? ' is-active' : ''}`}
                  onMouseEnter={() => {
                    mentionKeyboardNavRef.current = false
                    onHoverIdx(idx)
                  }}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    onPickOption(opt)
                  }}
                >
                  {opt.section === 'member' ? (
                    opt.kind === 'agent' ? (
                      <SidebarMascot
                        size={18}
                        sessionId={opt.id}
                        identity={resolveSessionMascot(opt.id, opt.mascot)}
                        animate={false}
                        title=""
                      />
                    ) : opt.kind === 'account' ? (
                      <ComposerMemberAvatar avatar={opt.avatar} seed={opt.id} />
                    ) : (
                      <UserGroupIcon className="size-4 shrink-0 text-(--biu-color-icon)" />
                    )
                  ) : opt.section === 'page' ? (
                    <DocumentIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  ) : (
                    <RectangleGroupIcon className="size-3.5 shrink-0 text-(--biu-color-icon)" />
                  )}
                  <span className="composer-slash-name !font-sans font-medium">
                    {opt.section === 'member' ? `@${opt.label}` : opt.label}
                  </span>
                  {desc ? <span className="composer-slash-desc ml-auto">{desc}</span> : null}
                </button>
              )
            })}
          </div>
        ) : null,
      )}
    </div>
  )
}
