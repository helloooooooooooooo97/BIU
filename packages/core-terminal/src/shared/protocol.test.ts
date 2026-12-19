import { describe, expect, test } from 'vitest'
import { formatBiuContextSnippet, parseBiuRouteContext } from './protocol.ts'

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
