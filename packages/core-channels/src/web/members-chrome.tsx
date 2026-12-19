import { useState, type CSSProperties } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChatBubbleLeftRightIcon, TrashIcon } from '@heroicons/react/24/outline'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { actionTone } from '@biu/biu-ui/tag-chip'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import type { CollectionActionInfo, DbRecord } from '@biu/type-file-system'
import { useT } from '@biu/public-i18n/react'
import { channelAppPath } from '@biu/web-session-view'
import { openOrCreateDm } from './channel-store.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

function tagStyle(tone: string): CSSProperties {
  return { '--biu-tag': tone } as CSSProperties
}

export function MemberIcon({ record, size = 16 }: { record: DbRecord; size?: number }) {
  const t = useT(CHANNELS_I18N_NS)
  const memberId = String(record.id ?? '').trim()
  const avatar = typeof record.avatar === 'string' ? record.avatar.trim() : ''
  const online = record.status === 'online'
  const dotSize = Math.max(5, Math.round(size * 0.3))

  return (
    <span
      className="relative inline-grid shrink-0 place-items-center"
      style={{ width: size, height: size }}
      data-testid={memberId ? `member-row-avatar-${memberId}` : 'member-row-avatar'}
      data-online={online ? 'true' : 'false'}
    >
      {avatar ? (
        <img
          src={avatar}
          alt=""
          className="rounded-full object-cover"
          style={{ width: size, height: size }}
        />
      ) : (
        <AiAvatar seed={memberId || 'biu-ai'} size={size} className="rounded-full" />
      )}
      {online ? (
        <span
          className="pointer-events-none absolute right-0 bottom-0 rounded-full bg-emerald-500 ring-1 ring-(--biu-color-bg)"
          style={{ width: dotSize, height: dotSize }}
          title={t('common.online')}
          aria-label={t('common.online')}
          data-testid={memberId ? `member-online-dot-${memberId}` : 'member-online-dot'}
        />
      ) : null}
    </span>
  )
}

export function MemberDmAction({
  actions = [],
  record,
  busy: actionBusy = false,
  run,
}: {
  actions?: CollectionActionInfo[]
  record: DbRecord
  busy?: boolean
  place?: 'row' | 'detail'
  run?: (action: CollectionActionInfo) => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const memberId = String(record.id ?? '').trim()
  if (!memberId) return null
  const label = String(record.title ?? t('common.thisMember'))
  const deleteAction = actions.find((a) => a.id === 'delete' && record.canRemove === true)

  return (
    <>
      <button
        type="button"
        className="fsdb-action-btn"
        style={tagStyle(actionTone('chat'))}
        title={t('membersChrome.dmTitle', { name: label })}
        aria-label={t('membersChrome.chatAria', { name: label })}
        data-testid={`member-dm-action-${memberId}`}
        disabled={busy || actionBusy}
        onClick={(event) => {
          event.stopPropagation()
          if (busy) return
          setBusy(true)
          void openOrCreateDm(memberId)
            .then((detail) => navigate(channelAppPath(detail.channel.id)))
            .catch(() => undefined)
            .finally(() => setBusy(false))
        }}
      >
        <ChatBubbleLeftRightIcon className="size-[14px] shrink-0" aria-hidden />
        <span>{busy ? t('membersChrome.opening') : t('membersChrome.chatBtn')}</span>
      </button>
      {deleteAction && run ? (
        <button
          type="button"
          className="fsdb-action-btn is-danger"
          style={tagStyle(actionTone(deleteAction.id, 'danger'))}
          title={`${deleteAction.label} ${label}`}
          aria-label={`${deleteAction.label} ${label}`}
          disabled={actionBusy}
          onClick={(event) => {
            event.stopPropagation()
            run(deleteAction)
          }}
        >
          <TrashIcon className="size-[14px] shrink-0" aria-hidden />
          <span>{deleteAction.label}</span>
        </button>
      ) : null}
    </>
  )
}

export function membersChrome(): CollectionChrome {
  return {
    Icon: MemberIcon,
    Actions: MemberDmAction,
  }
}
