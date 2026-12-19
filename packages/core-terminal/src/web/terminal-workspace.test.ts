// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { resetWorkspaceEndpoint, setWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { resolveTerminalWorkspaceId } from './terminal-workspace.ts'

beforeEach(() => {
  window.history.replaceState(null, '', '/w/default')
})
afterEach(() => {
  resetWorkspaceEndpoint()
})

describe('resolveTerminalWorkspaceId', () => {
  test('uses the real endpoint workspaceId, not the /w/<workbenchId> path segment', () => {
    setWorkspaceEndpoint({ mode: 'local', origin: '', workspaceId: ' ws-real ' })
    expect(window.location.pathname).toBe('/w/default')
    expect(resolveTerminalWorkspaceId()).toBe('ws-real')
  })

  test('returns undefined (never "default") when no workspace is set', () => {
    setWorkspaceEndpoint({ mode: 'local', origin: '', workspaceId: '' })
    expect(resolveTerminalWorkspaceId()).toBeUndefined()
  })
})
