import { memo, useCallback, useMemo, useState } from 'react'
import { splitPickStream, type PickRef } from '@biu/core-pick/web'
import { RenderBoundary } from '@biu/biu-ui/render-boundary'
import { useT } from '@biu/public-i18n/react'
import { SlotOutlet, useSlotEntries, type SlotKind, type SlotsService } from '@biu/web-slots'
import { CHANNELS_I18N_NS } from './locales/index.ts'

export const CHANNEL_MESSAGE_EMBED_SLOT = 'channel-message-embed'

export type ChannelMessageEmbedProps = {
  pick: PickRef
  channelId: string
  messageId: string
  isDm?: boolean
  peerAccountId?: string
  peerName?: string
  channelName?: string
  compact?: boolean
}

const DEFAULT_VISIBLE_EMBEDS = 3
const RECORD_URL_RE = /(?:https?:\/\/[^\s<>()]+)?\/database\/(pages|editor-blocks)\/record\/([^\s<>()/?#]+)/g
const TRAILING_PUNCT_RE = /[.,;:!?）」。，；'"`]+$/

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function canonicalEmbedKey(ref: PickRef): string {
  if (Array.isArray(ref.cells) && ref.cells.length > 0) {
    return `range:${ref.path || ref.kind}:${ref.id}`
  }
  const path = String(ref.path ?? '').trim()
  if (path) {
    if (ref.kind === 'plugin' && ref.id) return `plugin:${path}:${ref.id}`
    return `path:${path}`
  }
  const route = String(ref.route ?? '').trim()
  if (route && (route.includes('/database/pages/record/') || route.includes('/database/editor-blocks/record/'))) {
    return `route:${route}`
  }
  return `${ref.kind}:${ref.id}`
}

function extractUrlPicksFromText(raw: string): PickRef[] {
  if (!raw || !raw.includes('/database/')) return []
  const out: PickRef[] = []
  const fenced = raw.split(/(```[\s\S]*?```)/g)
  for (let i = 0; i < fenced.length; i += 2) {
    const seg = fenced[i] ?? ''
    const inlined = seg.split(/(`[^`\n]+`)/g)
    for (let j = 0; j < inlined.length; j += 2) {
      const text = inlined[j] ?? ''
      RECORD_URL_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = RECORD_URL_RE.exec(text))) {
        const col = match[1] === 'editor-blocks' ? 'editor-blocks' : 'pages'
        const cleaned = (match[2] ?? '').replace(TRAILING_PUNCT_RE, '').trim()
        const id = safeDecode(cleaned).trim()
        if (!id) continue
        if (col === 'pages') {
          out.push({
            kind: 'page',
            id,
            label: id,
            path: `/pages/${id}`,
            route: `/database/pages/record/${encodeURIComponent(id)}`,
          })
        } else {
          out.push({
            kind: 'block',
            id,
            label: id,
            path: `/editor-blocks/${id}`,
            route: `/database/editor-blocks/record/${encodeURIComponent(id)}`,
          })
        }
      }
    }
  }
  return out
}

/** 从频道消息中提取全部可展开的引用（显式 Pick 芯片 + 粘贴的 BIU 记录链接），并按规范路径去重。 */
export function extractMessageEmbedPicks(text: string): PickRef[] {
  if (!text) return []
  const parts = splitPickStream(text)
  const raw: PickRef[] = []
  for (const part of parts) {
    if (part.type === 'pick') raw.push(part.ref)
    else raw.push(...extractUrlPicksFromText(part.value))
  }
  if (raw.length === 0) return []
  const seen = new Set<string>()
  const unique: PickRef[] = []
  for (const ref of raw) {
    const key = canonicalEmbedKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(ref)
  }
  return unique
}

const ChannelMessageEmbedsInner = memo(function ChannelMessageEmbedsInner({
  slots,
  picks,
  channelId,
  messageId,
  isDm,
  peerAccountId,
  peerName,
  channelName,
}: {
  slots: SlotsService
  picks: PickRef[]
  channelId: string
  messageId: string
  isDm?: boolean
  peerAccountId?: string
  peerName?: string
  channelName?: string
}) {
  const t = useT(CHANNELS_I18N_NS)
  const entries = useSlotEntries(slots, CHANNEL_MESSAGE_EMBED_SLOT)
  const [expandedAll, setExpandedAll] = useState(false)
  const renderSlot = useCallback(
    (name: string, options?: { kind?: SlotKind }) => <SlotOutlet slots={slots} name={name} kind={options?.kind} />,
    [slots],
  )

  const sorted = useMemo(
    () => [...entries].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
    [entries],
  )

  if (sorted.length === 0 || picks.length === 0) return null

  const visiblePicks = expandedAll ? picks : picks.slice(0, DEFAULT_VISIBLE_EMBEDS)
  const hiddenCount = picks.length - visiblePicks.length

  return (
    <div
      className="mt-2 flex max-w-[680px] flex-col gap-2 empty:hidden"
      data-testid={`channel-msg-embeds-${messageId}`}
    >
      {visiblePicks.map((pick) => {
        const pKey = canonicalEmbedKey(pick)
        return sorted.map((entry) => {
          const extra = entry.props?.() ?? {}
          return (
            <RenderBoundary key={`${pKey}:${entry.id}`} label={`${CHANNEL_MESSAGE_EMBED_SLOT}/${entry.id}`}>
              <entry.Component
                {...extra}
                renderSlot={renderSlot}
                pick={pick}
                channelId={channelId}
                messageId={messageId}
                isDm={isDm}
                peerAccountId={peerAccountId}
                peerName={peerName}
                channelName={channelName}
              />
            </RenderBoundary>
          )
        })
      })}
      {hiddenCount > 0 || (expandedAll && picks.length > DEFAULT_VISIBLE_EMBEDS) ? (
        <button
          type="button"
          className="self-start cursor-pointer rounded-md border-0 bg-(--biu-color-bg-muted)/70 px-2.5 py-1 text-[11.5px] font-medium text-(--biu-color-text-muted) transition-colors hover:bg-(--biu-color-bg-hover) hover:text-(--biu-color-text)"
          data-testid={`channel-msg-embeds-toggle-${messageId}`}
          onClick={() => setExpandedAll((v) => !v)}
        >
          {expandedAll ? t('embeds.collapse') : t('embeds.expandMore', { count: hiddenCount })}
        </button>
      ) : null}
    </div>
  )
})

export const ChannelMessageEmbeds = memo(function ChannelMessageEmbeds({
  slots,
  text,
  channelId,
  messageId,
  isDm,
  peerAccountId,
  peerName,
  channelName,
}: {
  slots?: SlotsService
  text: string
  channelId: string
  messageId: string
  isDm?: boolean
  peerAccountId?: string
  peerName?: string
  channelName?: string
}) {
  const picks = useMemo(() => extractMessageEmbedPicks(text), [text])
  if (!slots || picks.length === 0) return null
  return (
    <ChannelMessageEmbedsInner
      slots={slots}
      picks={picks}
      channelId={channelId}
      messageId={messageId}
      isDm={isDm}
      peerAccountId={peerAccountId}
      peerName={peerName}
      channelName={channelName}
    />
  )
})
