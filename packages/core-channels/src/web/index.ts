import { createElement, lazy, Suspense, type ComponentType } from 'react'
import type { Context } from 'cordis'
import { ChatBubbleLeftRightIcon } from '@heroicons/react/24/outline'
import { bindSessionView, type SessionViewService } from '@biu/web-session-view'
import type { SlotProps } from '@biu/web-slots'
import { bindProjectView, type ProjectViewService } from '@biu/web-slots/project-view'
import type { PickService } from '@biu/core-pick/web'
import type { DatabaseUi } from '@biu/type-file-system/ui'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { bindChannelRealtime, getChannelStoreState, loadChannels } from './channel-store.ts'
import { tChannels } from './locales/index.ts'

export const name = 'channels-ui'
export const inject = ['slots', 'sessionView', 'projectView']

function lazySlot<P extends object = SlotProps>(
  load: () => Promise<{ default: ComponentType<P> }>,
): ComponentType<P> {
  const Comp = lazy(load as () => Promise<{ default: ComponentType<Record<string, unknown>> }>)
  return function LazySlot(props: P) {
    return createElement(Suspense, { fallback: null }, createElement(Comp, props as Record<string, unknown>))
  }
}

const ChannelSidebarSections = lazySlot<SlotProps>(async () => ({
  default: (await import('./channel-sidebar.tsx')).ChannelSidebarSections as unknown as ComponentType<SlotProps>,
}))
const ChannelStage = lazySlot<SlotProps>(async () => ({
  default: (await import('./channel-view.tsx')).ChannelStage as unknown as ComponentType<SlotProps>,
}))

export function apply(ctx: Context) {
  const view = ctx.sessionView as SessionViewService
  const project = ctx.projectView as ProjectViewService
  const slotProps = {
    useSessionView: bindSessionView(view),
    sessionView: view,
    useProjectView: bindProjectView(project),
    projectView: project,
  }
  const props = () => slotProps
  ctx.inject(['snapshot'], (inner) => {
    const snap = inner.snapshot as { onMessage?: (type: string, handler: (payload: unknown) => void) => () => void }
    return bindChannelRealtime(snap)
  })

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      return onAppEvent('biu:open-channel', (detail) => {
        if (detail?.channelId !== '__latest__') return
        const resolveAndOpen = () => {
          const snap = getChannelStoreState()
          const targetId = snap.activeChannelId || snap.channels[0]?.id
          if (targetId) {
            emitAppEvent('biu:open-channel', { channelId: targetId })
          }
        }
        const snap = getChannelStoreState()
        if (snap.activeChannelId || snap.channels.length > 0) {
          resolveAndOpen()
        } else {
          void loadChannels().then(resolveAndOpen).catch(() => undefined)
        }
      })
    }, 'channels-ui.open-latest')
  }

  ctx.slots.place('chat-sidebar-channels', ChannelSidebarSections, { key: 'chat-channels-sidebar', order: 1, props })
  ctx.slots.place('channel-stage', ChannelStage, {
    key: 'chat-channel-stage',
    order: 1,
    children: { 'channel-message-embed': { kind: 'list' } },
    props: () => ({ ...slotProps, slots: ctx.slots, pick: ctx.get('pick') as PickService | undefined }),
  })

  ctx.inject(['databaseUi'], (inner) => {
    const ui = inner.databaseUi as DatabaseUi
    let disposed = false
    let members: { dispose: () => void } | undefined
    let channelChrome: { dispose: () => void } | undefined
    let channelView: { dispose: () => void } | undefined
    const ChannelRecordBody = (props: import('@biu/type-file-system/ui').FsContentProps) =>
      createElement(ChannelStage, {
        channelId: String(props.record.id),
        embed: true,
        readOnly: Boolean(props.readOnly),
        useSessionView: slotProps.useSessionView,
        sessionView: view,
        slots: ctx.slots,
      } as unknown as SlotProps)
    channelChrome = ui.decorate('/channels', { Content: ChannelRecordBody })
    channelView = ui.registerContentView('/channels', {
      id: 'chat',
      label: tChannels('view.channel'),
      plugin: 'core-channels',
      Icon: ChatBubbleLeftRightIcon,
      Body: ChannelRecordBody,
    })
    void import('./members-chrome.tsx').then((mod) => {
      if (disposed) return
      members = ui.decorate('/workspace-members', mod.membersChrome())
    })
    return () => {
      disposed = true
      channelView?.dispose()
      channelChrome?.dispose()
      members?.dispose()
    }
  })
}
