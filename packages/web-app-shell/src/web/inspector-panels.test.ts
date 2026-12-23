import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  inspectorCollectionMeta,
  inspectorPanelMatches,
  inspectorViewProps,
  inspectorTabCollectionPath,
  inspectorPlusPinRank,
  inspectorHomeRank,
  isInspectorHomeOffer,
  pruneOpenedForCollections,
  resolveInspectorTab,
} from './inspector-panels.ts'

test('inspector home lists all visible data collections in sidebar order with descriptions', () => {
  assert.equal(isInspectorHomeOffer('database:/data'), true)
  assert.equal(isInspectorHomeOffer('database:/channels'), true)
  assert.equal(isInspectorHomeOffer('database:/agents'), true)
  assert.equal(isInspectorHomeOffer('database:/pages'), true)
  assert.equal(isInspectorHomeOffer('database:/tags'), true)
  assert.equal(isInspectorHomeOffer('database:/plugins'), true)
  assert.equal(isInspectorHomeOffer('database:/skills'), true)
  assert.equal(isInspectorHomeOffer('database:/mcp'), true)
  assert.equal(isInspectorHomeOffer('database:/workspace-members'), true)
  assert.equal(isInspectorHomeOffer('database:/views'), true)
  assert.equal(isInspectorHomeOffer('database:/notices'), true)
  assert.equal(isInspectorHomeOffer('database:/comments'), true)
  assert.equal(isInspectorHomeOffer('database:/trash'), true)
  assert.equal(isInspectorHomeOffer('database:/tasks'), true)
  assert.equal(isInspectorHomeOffer('database:/editor-blocks'), true)
  assert.equal(isInspectorHomeOffer('traj'), false)
  assert.equal(isInspectorHomeOffer('usage'), false)
  assert.ok(inspectorHomeRank('database:/data') < inspectorHomeRank('database:/channels'))
  assert.ok(inspectorHomeRank('database:/channels') < inspectorHomeRank('database:/agents'))
  assert.ok(inspectorHomeRank('database:/agents') < inspectorHomeRank('database:/pages'))
  assert.ok(inspectorHomeRank('database:/pages') < inspectorHomeRank('database:/tags'))
  assert.ok(inspectorHomeRank('database:/tags') < inspectorHomeRank('database:/plugins'))
  assert.ok(inspectorHomeRank('database:/plugins') < inspectorHomeRank('database:/skills'))
  assert.ok(inspectorHomeRank('database:/skills') < inspectorHomeRank('database:/mcp'))
  assert.ok(inspectorHomeRank('database:/mcp') < inspectorHomeRank('database:/workspace-members'))
  assert.ok(inspectorHomeRank('database:/workspace-members') < inspectorHomeRank('database:/comments'))
  assert.ok(inspectorHomeRank('database:/comments') < inspectorHomeRank('database:/editor-blocks'))
  assert.ok(inspectorHomeRank('database:/editor-blocks') < inspectorHomeRank('database:/trash'))
  assert.equal(inspectorCollectionMeta('database:/editor-blocks').group, '系统数据')
  assert.equal(inspectorCollectionMeta('database:/editor-blocks').groupTone, 'system')
  assert.equal(inspectorCollectionMeta('database:/comments').group, '系统数据')
  assert.equal(inspectorCollectionMeta('database:/comments').groupTone, 'system')

  for (const id of [
    'database:/data',
    'database:/channels',
    'database:/agents',
    'database:/pages',
    'database:/tags',
    'database:/plugins',
    'database:/skills',
    'database:/mcp',
    'database:/workspace-members',
    'database:/trash',
  ]) {
    const meta = inspectorCollectionMeta(id)
    assert.ok(meta.path.startsWith('/'))
    assert.ok(meta.group.length > 0)
    assert.ok(meta.description.length > 10)
    assert.doesNotMatch(meta.description, /db_list|db_update|db_action/)
  }
})

test('inspector plus menu no longer pins retired trajectory or usage tabs', () => {
  assert.equal(inspectorPlusPinRank('usage'), inspectorPlusPinRank('database:/pages'))
  assert.equal(inspectorPlusPinRank('traj'), inspectorPlusPinRank('database:/pages'))
})

test('inspector only offers session panels when a session is selected, while session-independent workbench tabs always match', () => {
  const extra = { centerKinds: ['session'], requiresSession: true }
  assert.equal(inspectorPanelMatches(extra, 's1'), true)
  assert.equal(inspectorPanelMatches(extra, null), false)

  const standaloneTab = { requiresSession: false }
  assert.equal(inspectorPanelMatches(standaloneTab, null), true)
  assert.equal(inspectorPanelMatches(standaloneTab, 's1'), true)
})

test('session inspector can add a database pane', () => {
  assert.equal(
    inspectorPanelMatches({ requiresSession: true, centerKinds: ['session'], repeatable: true }, 's1'),
    true,
  )
  assert.equal(
    inspectorPanelMatches({ requiresSession: true, centerKinds: ['session'] }, null),
    false,
  )
})

test('page panels never appear in the session inspector', () => {
  assert.equal(inspectorPanelMatches({ centerKinds: ['collection-view', 'record'] }, 's1'), false)
  assert.equal(inspectorPanelMatches({ centerKinds: ['task'] }, 's1'), false)
  assert.equal(inspectorPanelMatches({ common: true, action: 'add-view' }, 's1'), false)
  assert.equal(inspectorPanelMatches({ common: true }, 's1'), false)
})

test('inspector does not auto-open the first available tab', () => {
  assert.equal(resolveInspectorTab('', ['script', 'reports']), '')
  assert.equal(resolveInspectorTab('script', ['script', 'reports']), '')
  assert.equal(resolveInspectorTab('gone', ['script', 'reports']), '')
})

test('inspector selects a hanging tab instead of showing an empty pane', () => {
  assert.equal(resolveInspectorTab('', ['script', 'reports'], ['reports', 'script']), 'reports')
  assert.equal(resolveInspectorTab('gone', ['script', 'reports'], ['script']), 'script')
  assert.equal(resolveInspectorTab('script', ['script', 'reports'], ['script']), 'script')
  assert.equal(resolveInspectorTab('database::a1', ['database'], ['database::a1']), 'database::a1')
})

test('inspector keeps the restored tab even before its panel is listed', () => {
  assert.equal(
    resolveInspectorTab('database:/tasks', ['traj'], ['database:/pages', 'database:/tasks']),
    'database:/tasks',
  )
  assert.equal(
    resolveInspectorTab('database:/tasks', [], ['database:/pages', 'database:/tasks']),
    'database:/tasks',
  )
})

test('legacy untagged panels stay out of the inspector', () => {
  assert.equal(inspectorPanelMatches({}, 's1'), false)
  assert.equal(inspectorPanelMatches({ requiresSession: true }, null), false)
  assert.equal(inspectorPanelMatches({ requiresSession: true }, 's1'), true)
})

test('inspector view props drop tab chrome and databaseUi', () => {
  const next = inspectorViewProps({
    tabId: 'database',
    tabLabel: '数据库',
    Tab: () => null,
    tabIcon: () => null,
    databaseUi: { boom: true },
    useSnapshot: 1,
    paneId: 'x',
    sessionView: { fetchEventDetail: true },
    repeatable: true,
  })
  assert.deepEqual(next, { paneId: 'x', sessionView: { fetchEventDetail: true } })
})

test('opened database tabs drop when the collection is gone', () => {
  assert.equal(inspectorTabCollectionPath('database:/pages'), '/pages')
  assert.equal(inspectorTabCollectionPath('database:/pages::a1'), '/pages')
  assert.equal(inspectorTabCollectionPath('traj'), null)
  assert.deepEqual(
    pruneOpenedForCollections(['database:/pages', 'traj', 'database:/tasks::x'], [{ path: '/tasks' }]),
    ['traj', 'database:/tasks::x'],
  )
  assert.deepEqual(
    pruneOpenedForCollections(['database:/pages'], undefined),
    ['database:/pages'],
  )
})

test('automations collection belongs to system group and is ranked with system tables', () => {
  const meta = inspectorCollectionMeta('database:/automations', '自动化', '', 'zh-CN')
  assert.equal(meta.path, '/automations')
  assert.equal(meta.groupTone, 'system')
  assert.equal(meta.label, '自动化')
  assert.ok(inspectorHomeRank('database:/automations') > inspectorHomeRank('database:/views'))
  assert.ok(inspectorHomeRank('database:/automations') < inspectorHomeRank('database:/notices'))
})
