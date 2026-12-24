import type { MutableRefObject, ReactNode } from 'react'
import type { bindSessionView, SessionViewService, WorkbenchContentRoute } from '@biu/web-session-view'
import type { SlotsService } from '@biu/web-slots'
import type { InspectorFollowMode } from '../workbench-store.ts'

export type WorkbenchProps = {
  open: boolean
  width: number
  overlay?: boolean
  fullOverlay?: boolean
  onCloseOverlay?: () => void
  onCloseWorkbench?: () => void
  onWidthChange: (width: number) => void
  onWidthLive?: (width: number) => void
  useSessionView: ReturnType<typeof bindSessionView>
  sessionView: SessionViewService
  slots: SlotsService
  renderSlot: (name: string) => ReactNode
  collections?: Array<{ path: string }>
  leftHidden?: boolean
  onExpandSidebar?: () => void
  chatCollapsed?: boolean
  onExpandChat?: () => void
  locationPathname?: string
  locationSearch?: string
  primaryChatPathname?: string | null
  onNavigate?: (to: string, opts?: { replace?: boolean }) => void
  cornerDock?: ReactNode
}

export interface WorkbenchSharedRefs {
  readonly inspectorModeRef: MutableRefObject<InspectorFollowMode>
  readonly activeWorkbenchIdRef: MutableRefObject<string>
  readonly contextKeyRef: MutableRefObject<string>
  readonly tabRef: MutableRefObject<string>
  readonly openedRef: MutableRefObject<string[]>
  readonly pinnedRef: MutableRefObject<string[]>
  readonly workbenchesRef: MutableRefObject<Array<{ id: string }>>
  readonly agentIdRef: MutableRefObject<string | null>
  readonly hydratingRef: MutableRefObject<boolean>
  readonly urlHydratingRef: MutableRefObject<boolean>
  readonly pendingUrlContentRef: MutableRefObject<WorkbenchContentRoute | null>
  readonly openContentInFocusedLeafRef: MutableRefObject<(content: WorkbenchContentRoute) => void>
}
