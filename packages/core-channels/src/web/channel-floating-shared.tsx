import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { getLocale, type Locale } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import type { ChannelMemberView } from '../shared/channel-types.ts'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export const PIN_STORAGE_KEY = 'channel.floatingSidebar.pinned'
export const HOVER_CLOSE_DELAY_MS = 160
export const MAX_RAIL_AVATARS = 6

/**
 * 视觉尺寸补偿常量：
 * StaticMascotMark 内置 viewBox（-15 -15 259 259）带有约 22% 留白且为异形轮廓，
 * 人类头像为满幅正圆，因此给 Agent 放大约 1.25x 放入同一光学格内，使两者视觉体量完全等大。
 */
export const RAIL_SLOT_PX = 24
export const RAIL_HUMAN_PX = 22
export const RAIL_AGENT_PX = 28

export const HEADER_SLOT_PX = 20
export const HEADER_HUMAN_PX = 20
export const HEADER_AGENT_PX = 25

export const ROW_SLOT_PX = 28
export const ROW_HUMAN_PX = 24
export const ROW_AGENT_PX = 30

export const PRIMARY_TABS: Array<{
  id: 'roster' | 'search' | 'pins' | 'saved' | 'summary'
  labelKey: string
  testId: string
}> = [
  { id: 'roster', labelKey: 'floating.tabRoster', testId: 'channel-quick-roster' },
  { id: 'search', labelKey: 'floating.tabSearch', testId: 'channel-quick-search' },
  { id: 'pins', labelKey: 'floating.tabPins', testId: 'channel-quick-pins' },
  { id: 'saved', labelKey: 'floating.tabSaved', testId: 'channel-quick-saved' },
  { id: 'summary', labelKey: 'floating.tabSummary', testId: 'channel-quick-summarize' },
]

export function readInitialPinned(): boolean {
  try {
    return readStorageString(PIN_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function writePinned(pinned: boolean) {
  try {
    writeStorageString(PIN_STORAGE_KEY, pinned ? '1' : '0')
  } catch {
    /* ignore */
  }
}

export function formatCompactTime(ts: number, locale: Locale = getLocale()): string {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  const hhmm = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
  if (sameDay) return hhmm
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`
}

export function RosterAvatar({
  avatar,
  seed,
  size = ROW_HUMAN_PX,
}: {
  avatar?: string
  seed: string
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

export function ChannelFloatingRail({
  visible,
  overflow,
  busyAgentIds,
  resolveAvatar,
  isOnline,
  onExpand,
  placement = 'rail',
  onMouseEnter,
  onMouseLeave,
}: {
  visible: ChannelMemberView[]
  overflow: number
  busyAgentIds: Set<string>
  resolveAvatar: (accountId?: string, serverAvatar?: string) => string | undefined
  isOnline: (accountId?: string) => boolean
  onExpand: () => void
  placement?: 'rail' | 'header'
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}) {
  const t = useT(CHANNELS_I18N_NS)
  const isHeader = placement === 'header'
  const isSingleRailItem = visible.length === 1 && overflow === 0
  const slotPx = isHeader ? HEADER_SLOT_PX : RAIL_SLOT_PX
  const humanPx = isHeader ? HEADER_HUMAN_PX : RAIL_HUMAN_PX
  const agentPx = isHeader ? HEADER_AGENT_PX : RAIL_AGENT_PX

  return (
    <button
      type="button"
      data-testid="channel-floating-rail"
      data-placement={placement}
      data-single={isSingleRailItem ? 'true' : 'false'}
      title={t('floating.railTitle')}
      aria-label={t('floating.railAria')}
      onClick={onExpand}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className={
        isHeader
          ? 'pointer-events-auto inline-flex cursor-pointer flex-row items-center rounded-full border-0 bg-transparent px-1 py-0.5 transition-colors'
          : isSingleRailItem
            ? 'pointer-events-auto flex cursor-pointer flex-col items-center rounded-full border-0 bg-transparent p-1 transition-all'
            : 'pointer-events-auto flex cursor-pointer flex-col items-center gap-2 rounded-full border border-(--biu-color-border-popover) bg-(--biu-color-bg-popover)/90 px-1.5 py-2 shadow-(--biu-shadow-popover) backdrop-blur-xl transition-all hover:bg-(--biu-color-bg-popover)'
      }
    >
      {visible.map((m, idx) => {
        const overlapClass = isHeader && idx > 0 ? '-ml-1' : ''
        return m.memberType === 'agent' ? (
          <span
            key={`rail:agent:${m.memberId}`}
            data-testid={`channel-floating-rail-agent-${m.memberId}`}
            className={`relative flex shrink-0 items-center justify-center overflow-visible ${overlapClass}`}
            style={{ width: slotPx, height: slotPx }}
            title={t('floating.railAgentTitle', { name: m.name })}
          >
            <SidebarMascot
              size={agentPx}
              agentId={m.memberId}
              identity={resolveSessionMascot(m.memberId, m.mascot)}
              busy={busyAgentIds.has(m.memberId)}
              animate={false}
              className="shrink-0"
              title=""
            />
          </span>
        ) : (
          <span
            key={`rail:account:${m.memberId}`}
            data-testid={`channel-floating-rail-account-${m.memberId}`}
            className={`relative flex shrink-0 items-center justify-center rounded-full ${
              isHeader ? 'ring-[1.5px] ring-(--biu-color-bg)' : ''
            } ${overlapClass}`}
            style={{ width: slotPx, height: slotPx }}
            title={m.name}
          >
            <RosterAvatar
              avatar={resolveAvatar(m.memberId, m.avatar)}
              seed={m.memberId}
              size={humanPx}
            />
            {isOnline(m.memberId) ? (
              <span
                className={`absolute rounded-full bg-emerald-500 ring-[1.5px] ${
                  isHeader
                    ? '-right-0.5 -bottom-0.5 size-[7px] ring-(--biu-color-bg)'
                    : `right-0 bottom-0 size-2 ${
                        isSingleRailItem ? 'ring-(--biu-color-bg)' : 'ring-(--biu-color-bg-popover)'
                      }`
                }`}
              />
            ) : null}
          </span>
        )
      })}
      {overflow > 0 ? (
        <span
          className={
            isHeader
              ? 'ml-1.5 text-[11px] font-semibold text-(--biu-color-text-muted) tabular-nums'
              : 'text-[10px] font-medium text-(--biu-color-text-subtle) tabular-nums'
          }
        >
          +{overflow}
        </span>
      ) : null}
    </button>
  )
}
