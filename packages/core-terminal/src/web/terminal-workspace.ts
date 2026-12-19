import { getWorkspaceEndpoint } from '@biu/web-client/workspace-transport'

/**
 * Real workspace ID for terminal session requests.
 * Never derived from the URL: `/w/<id>` is a workbench ID (e.g. `default`), not a workspace ID.
 * Returns undefined when unknown so the `x-biu-workspace-id` header / host active workspace applies.
 */
export function resolveTerminalWorkspaceId(): string | undefined {
  return getWorkspaceEndpoint().workspaceId?.trim() || undefined
}
