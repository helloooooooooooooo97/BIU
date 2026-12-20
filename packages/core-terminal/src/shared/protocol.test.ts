import { describe, expect, test } from 'vitest'
import {
  AGENT_TERMINAL_SESSION_PREFIX,
  buildAgentTerminalPaneId,
  buildAgentTerminalSessionId,
  extractAgentIdFromTerminalPaneId,
  formatBiuContextSnippet,
  parseBiuRouteContext,
} from './protocol.ts'

describe('parseBiuRouteContext', () => {
  test('/w/<workbenchId> never yields a workspaceId', () => {
    const ctx = parseBiuRouteContext('/w/default')
    expect(ctx.workspaceId).toBeUndefined()
    expect(ctx.workbenchId).toBe('default')
  })

  test('/w/<workbenchId>/pages/record/<id> strips the prefix and keeps recordPath', () => {
    const ctx = parseBiuRouteContext('/w/default/pages/record/r-1')
    expect(ctx.workspaceId).toBeUndefined()
    expect(ctx.workbenchId).toBe('default')
    expect(ctx.recordPath).toBe('/pages/r-1')
  })

  test('non-workbench routes have no ids', () => {
    const ctx = parseBiuRouteContext('/pages/record/r-1?x=1#h')
    expect(ctx.workspaceId).toBeUndefined()
    expect(ctx.workbenchId).toBeUndefined()
    expect(ctx.recordPath).toBe('/pages/r-1')
  })

  test('snippet does not report the workbench id as workspace', () => {
    const snippet = formatBiuContextSnippet({ route: '/w/default/pages/record/r-1' })
    expect(snippet).not.toContain('workspace:')
    expect(snippet).toContain('record: /pages/r-1')
    expect(formatBiuContextSnippet({ route: '/w/default', workspaceId: 'ws-1' })).toContain('workspace: ws-1')
  })
})

describe('agent terminal deterministic ID helpers', () => {
  test('builds sanitized agent session and pane IDs with 96-char cap and empty fallback', () => {
    expect(AGENT_TERMINAL_SESSION_PREFIX).toBe('agent-')
    expect(buildAgentTerminalSessionId('sess-42')).toBe('agent-sess-42')
    expect(buildAgentTerminalSessionId('  foo/bar:baz?1  ')).toBe('agent-foo_bar_baz_1')
    expect(buildAgentTerminalSessionId('   ')).toBe('')
    expect(buildAgentTerminalSessionId('')).toBe('')
    const longId = buildAgentTerminalSessionId('a'.repeat(120))
    expect(longId.length).toBe(96)
    expect(longId.startsWith('agent-')).toBe(true)

    expect(buildAgentTerminalPaneId('sess-42')).toBe('terminal::agent-sess-42')
    expect(buildAgentTerminalPaneId('')).toBe('terminal')
  })

  test('extracts agentId from terminal::agent-<id> and agent-<id> while rejecting non-agent IDs', () => {
    expect(extractAgentIdFromTerminalPaneId('terminal::agent-sess-42')).toBe('sess-42')
    expect(extractAgentIdFromTerminalPaneId('agent-sess-42')).toBe('sess-42')
    expect(extractAgentIdFromTerminalPaneId('terminal::agent-agent-1')).toBe('agent-1')
    expect(extractAgentIdFromTerminalPaneId('  terminal::agent-  abc  ')).toBe('abc')
    expect(extractAgentIdFromTerminalPaneId('terminal::agent-')).toBeUndefined()
    expect(extractAgentIdFromTerminalPaneId('agent-')).toBeUndefined()
    expect(extractAgentIdFromTerminalPaneId('terminal::pane-1')).toBeUndefined()
    expect(extractAgentIdFromTerminalPaneId('terminal')).toBeUndefined()
    expect(extractAgentIdFromTerminalPaneId('')).toBeUndefined()
    expect(extractAgentIdFromTerminalPaneId(null)).toBeUndefined()
    expect(extractAgentIdFromTerminalPaneId(undefined)).toBeUndefined()
  })
})
