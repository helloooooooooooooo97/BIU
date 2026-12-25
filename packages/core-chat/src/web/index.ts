import { createElement, lazy, Suspense, type ComponentType } from 'react'
import type { Context } from 'cordis'
import { ArrowRightCircleIcon, ChatBubbleLeftRightIcon, SparklesIcon } from '@heroicons/react/16/solid'
import { TimelineGanttIcon } from '@biu/biu-ui/timeline-icon'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { bindSessionView, type SessionViewService } from '@biu/web-session-view'
import type { SlotProps } from '@biu/web-slots'
import { ChatSelectBubble } from './chat-select-bubble.tsx'
import { bindProjectView, type ProjectViewService } from '@biu/web-slots/project-view'
import type { PickService } from '@biu/core-pick/web'
import type { DatabaseUi, FsContentProps } from '@biu/type-file-system/ui'
import { CHAT_I18N_NS, tChat } from './locales/index.ts'
import {
  DEFAULT_AGENTS_COLLECTION_PATH,
  DEFAULT_AGENTS_VIEW_ID,
  VIEW_TEMPLATES_TAB_ID,
  setPendingViewTemplateSelection,
  viewTemplatesPaneId,
} from './view-templates-api.ts'
import { setPipelineTabTarget } from './pipeline-tab-target.ts'

export const name = 'chat-ui'
export const inject = ['slots', 'sessionView', 'projectView']

function lazySlot<P extends object = SlotProps>(
  load: () => Promise<{ default: ComponentType<P> }>,
): ComponentType<P> {
  const Comp = lazy(load as () => Promise<{ default: ComponentType<Record<string, unknown>> }>)
  return function LazySlot(props: P) {
    return createElement(Suspense, { fallback: null }, createElement(Comp, props as Record<string, unknown>))
  }
}

const ChatThread = lazySlot(async () => ({ default: (await import('./thread.tsx')).ChatThread }))
const ChatMessageOutline = lazySlot(async () => ({
  default: (await import('./message-outline.tsx')).ChatMessageOutline,
}))
const TrajectoryView = lazySlot(async () => ({ default: (await import('./trajectory.tsx')).TrajectoryView }))
const PipelineDagView = lazySlot(async () => ({ default: (await import('./pipeline-dag-view.tsx')).PipelineDagView }))
const ViewTemplatesPanel = lazySlot(async () => ({
  default: (await import('./view-templates-panel.tsx')).ViewTemplatesPanel,
}))
const HandoffCreateDialogHost = lazySlot(async () => ({
  default: (await import('./handoff-dialog.tsx')).HandoffCreateDialogHost,
}))
const ChatComposer = lazySlot(async () => ({ default: (await import('./composer-lazy-shell.tsx')).LazyChatComposerShell }))
const ChatConfigBanner = lazySlot(async () => ({ default: (await import('./config-banner.tsx')).ChatConfigBanner }))
const ApprovalsRail = lazySlot(async () => ({ default: (await import('./approvals.tsx')).ApprovalsRail }))
const SessionRecordChatSlot = lazySlot(async () => ({
  default: (await import('./sessions-chrome.tsx')).SessionRecordChat as unknown as ComponentType<SlotProps>,
}))

function StageChatMessageOutline(props: SlotProps) {
  return createElement(ChatMessageOutline, {
    useSessionView: props.useSessionView as ReturnType<typeof bindSessionView>,
    sessionView: props.sessionView as SessionViewService | undefined,
  })
}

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
  ctx.slots.place('root-overlays', ChatSelectBubble, { key: 'chat-select-bubble', order: 12 })
  ctx.slots.place('root-overlays', HandoffCreateDialogHost, {
    key: 'handoff-create-dialog',
    order: 18,
    props,
  })
  ctx.slots.place('stage', ChatThread, { key: 'chat-thread', order: 1, props })
  ctx.slots.place('stage-aside', StageChatMessageOutline, { key: 'chat-outline', order: 1, props })
  ctx.slots.place('chat-split-pane', SessionRecordChatSlot, {
    key: 'chat-split-pane',
    order: 1,
    props: () => ({
      sessionView: view,
      slots: ctx.slots,
      snapshot: ctx.get('snapshot') as
        | {
            onMessage?: (type: string, handler: (payload: unknown) => void) => () => void
            subscribeAgent?: (agentId: string) => () => void
          }
        | undefined,
    }),
  })
  ctx.slots.place('trajectory', TrajectoryView, { key: 'trajectory', order: 1, props })
  ctx.slots.place('workbench-tabs', TrajectoryView, {
    key: 'trajectory',
    order: 20,
    props: () => ({
      ...slotProps,
      tabId: 'trajectory',
      tabLabel: tChat('traj.tabLabel'),
      tabLabelKey: `${CHAT_I18N_NS}:traj.tabLabel`,
      tabDescription: tChat('traj.tabDescription'),
      tabDescriptionKey: `${CHAT_I18N_NS}:traj.tabDescription`,
      tabIcon: TimelineGanttIcon,
      tabLeadingMascot: true,
      centerKinds: ['session'],
      requiresSession: true,
      ensureTrajectory: true,
      focusOnCall: true,
    }),
  })
  ctx.slots.place('workbench-tabs', PipelineDagView, {
    key: 'pipeline',
    order: 24,
    props: () => ({
      ...slotProps,
      tabId: 'pipeline',
      tabLabel: tChat('pipeline.tabLabel'),
      tabLabelKey: `${CHAT_I18N_NS}:pipeline.tabLabel`,
      tabDescription: tChat('pipeline.tabDescription'),
      tabDescriptionKey: `${CHAT_I18N_NS}:pipeline.tabDescription`,
      tabIcon: ArrowRightCircleIcon,
      repeatable: true,
      requiresSession: false,
    }),
  })
  ctx.slots.place('workbench-tabs', ViewTemplatesPanel, {
    key: VIEW_TEMPLATES_TAB_ID,
    order: 26,
    props: () => ({
      ...slotProps,
      tabId: VIEW_TEMPLATES_TAB_ID,
      tabLabel: tChat('viewTemplates.tabLabel'),
      tabLabelKey: `${CHAT_I18N_NS}:viewTemplates.tabLabel`,
      tabDescription: tChat('viewTemplates.tabDescription'),
      tabDescriptionKey: `${CHAT_I18N_NS}:viewTemplates.tabDescription`,
      tabIcon: SparklesIcon,
      repeatable: true,
      requiresSession: false,
    }),
  })
  ctx.effect(() => {
    return onAppEvent('biu:open-view-templates', (detail) => {
      const collectionPath = detail?.collectionPath?.trim() || DEFAULT_AGENTS_COLLECTION_PATH
      const viewId = detail?.viewId?.trim() || DEFAULT_AGENTS_VIEW_ID
      const paneId = viewTemplatesPaneId(collectionPath, viewId)
      if (detail?.templateId?.trim()) {
        setPendingViewTemplateSelection(paneId, detail.templateId.trim())
      }
      const viewName = detail?.viewName?.trim() || viewId
      emitAppEvent('biu:inspector-caption', {
        id: paneId,
        label: tChat('viewTemplates.caption', { view: viewName }),
      })
      emitAppEvent('biu:workbench-open')
      emitAppEvent('biu:workbench-tab', {
        tabId: paneId,
        focus: true,
        ...(detail?.split ? { split: detail.split } : {}),
      })
    })
  }, 'chat-ui.view-templates-tab-open')
  ctx.effect(() => {
    return onAppEvent('biu:open-pipeline-tab', (detail) => {
      const rootId = detail?.rootAgentId?.trim()
      const loopRunId = detail?.loopRunId?.trim()
      if (!rootId && !loopRunId) return
      const paneId = loopRunId ? `pipeline::loop:${loopRunId}` : `pipeline::${rootId}`
      setPipelineTabTarget(paneId, {
        ...(rootId ? { rootAgentId: rootId } : {}),
        ...(loopRunId ? { loopRunId } : {}),
        ...(typeof detail.iteration === 'number' ? { iteration: detail.iteration } : {}),
      })
      emitAppEvent('biu:inspector-caption', {
        id: paneId,
        label: detail.title?.trim() || tChat('pipeline.tabLabel'),
      })
      emitAppEvent('biu:workbench-open')
      emitAppEvent('biu:workbench-tab', {
        tabId: paneId,
        focus: true,
        ...(detail.split ? { split: detail.split } : {}),
      })
    })
  }, 'chat-ui.pipeline-tab-open')
  ctx.slots.place('composer', ChatComposer, {
    key: 'chat',
    order: 10,
    props: () => ({ ...slotProps, pick: ctx.get('pick') as PickService | undefined }),
  })
  ctx.slots.place('dock', ChatConfigBanner, { key: 'chat-config-banner', order: 1 })
  ctx.slots.place('dock', ApprovalsRail, { key: 'approvals', order: 5, props })
  ctx.inject(['databaseUi'], (inner) => {
    const ui = inner.databaseUi as DatabaseUi
    let disposed = false
    let sessions: { dispose: () => void } | undefined
    let chatView: { dispose: () => void } | undefined
    void import('./sessions-chrome.tsx').then((mod) => {
      if (disposed) return
      const snapshot = ctx.get('snapshot') as
        | {
            onMessage?: (type: string, handler: (payload: unknown) => void) => () => void
            subscribeAgent?: (agentId: string) => () => void
          }
        | undefined
      const renderAgentChat = (props: FsContentProps) =>
        createElement(mod.SessionRecordChat, {
          ...props,
          sessionView: view,
          slots: ctx.slots,
          snapshot,
        })
      sessions = ui.decorate('/agents', { ...mod.sessionsChrome({ snapshot }), Content: renderAgentChat })
      chatView = ui.registerContentView('/agents', {
        id: 'chat',
        label: mod.chatViewLabel(),
        plugin: 'core-chat',
        Icon: ChatBubbleLeftRightIcon,
        Body: renderAgentChat,
      })
    })
    return () => {
      disposed = true
      chatView?.dispose()
      sessions?.dispose()
    }
  })
}
