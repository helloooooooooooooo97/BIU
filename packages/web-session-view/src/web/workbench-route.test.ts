import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  buildAppPath,
  buildDbPathFromWorkbenchContent,
  isKnownAppPath,
  isSessionAppPath,
  isWorkbenchAppPath,
  parseAppPath,
  parseDbPathToWorkbenchContent,
  sessionWorkbenchPath,
  workbenchAppPath,
} from './session-route.ts'
import { captureLiveUiContext } from './live-ui-context.ts'

describe('workbench-first URL routes', () => {
  test('parses and builds independent workbench routes (/w/:wbId/...)', () => {
    assert.equal(workbenchAppPath('default'), '/w/default')
    assert.deepEqual(parseAppPath('/w/default'), { kind: 'workbench', workbenchId: 'default' })
    assert.deepEqual(parseAppPath('/home'), { kind: 'home' })
    assert.equal(isKnownAppPath('/home'), true)
    assert.equal(isWorkbenchAppPath('/w/default'), true)
    assert.equal(isKnownAppPath('/w/default'), true)
    assert.equal(workbenchAppPath('default', { collection: '/home' }), '/w/default/home')
    assert.equal(workbenchAppPath('default', { collection: '/directory' }), '/w/default/directory')
    assert.deepEqual(parseAppPath('/w/default/home'), {
      kind: 'workbench',
      workbenchId: 'default',
      content: { collection: '/home' },
    })
    assert.deepEqual(parseAppPath('/w/default/directory'), {
      kind: 'workbench',
      workbenchId: 'default',
      content: { collection: '/directory' },
    })

    const colUrl = workbenchAppPath('wb-1', { collection: '/pages' })
    assert.equal(colUrl, '/w/wb-1/pages')
    assert.deepEqual(parseAppPath(colUrl), {
      kind: 'workbench',
      workbenchId: 'wb-1',
      content: { collection: '/pages' },
    })

    const recUrl = workbenchAppPath('wb-1', { collection: '/pages', viewId: 'all', recordId: 'r-42' })
    assert.equal(recUrl, '/w/wb-1/pages/view/all/record/r-42')
    const parsedRec = parseAppPath(recUrl)
    assert.deepEqual(parsedRec, {
      kind: 'workbench',
      workbenchId: 'wb-1',
      content: { collection: '/pages', viewId: 'all', recordId: 'r-42' },
    })
    assert.equal(buildAppPath(parsedRec), recUrl)
  })

  test('parses and builds follow-mode session workbench routes (/agents/:sid/w/...)', () => {
    const url = sessionWorkbenchPath('s-9', { collection: '/pages', recordId: 'r-7' })
    assert.equal(url, '/agents/s-9/w/pages/record/r-7')
    assert.equal(isSessionAppPath(url), true)
    assert.equal(isWorkbenchAppPath(url), true)
    const parsed = parseAppPath(url)
    assert.deepEqual(parsed, {
      kind: 'session',
      sessionId: 's-9',
      view: 'chat',
      workbenchContent: { collection: '/pages', recordId: 'r-7' },
    })
    assert.equal(buildAppPath(parsed), url)
  })

  test('round-trips dbPath <-> WorkbenchContentRoute cleanly', () => {
    const content = parseDbPathToWorkbenchContent('/database/pages/view/v1/record/r9')
    assert.deepEqual(content, { collection: '/pages', viewId: 'v1', recordId: 'r9' })
    assert.equal(buildDbPathFromWorkbenchContent(content), '/database/pages/view/v1/record/r9')
    assert.equal(parseDbPathToWorkbenchContent('/database'), undefined)
  })

  test('captureLiveUiContext extracts focusPath from workbench URLs', () => {
    const origLocation = globalThis.location
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { pathname: '/w/default/pages/view/all/record/rec-123' },
    })
    try {
      const ctx = captureLiveUiContext({
        get: () => ({ sessionId: 's-1', sessions: [{ id: 's-1', title: 'Main' }] }),
      })
      assert.equal(ctx?.route, '/w/default/pages/view/all/record/rec-123')
      assert.equal(ctx?.focusPath, '/pages/rec-123')
    } finally {
      Object.defineProperty(globalThis, 'location', { configurable: true, value: origLocation })
    }
  })
})
