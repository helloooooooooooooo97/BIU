import { useSyncExternalStore } from 'react'
import { readWorkspaceProfile, subscribeWorkspaceProfile, type WorkspaceProfile } from '@biu/web-client/workspace-profile'

export function useWorkspaceProfile(): WorkspaceProfile {
  return useSyncExternalStore(subscribeWorkspaceProfile, readWorkspaceProfile, readWorkspaceProfile)
}
