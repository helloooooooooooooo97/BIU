import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  areWorkbenchTargetsEquivalent,
  buildSplitTreeFromDeclarativeLayout,
  buildWorkbenchLayoutView,
  formatWorkbenchSummary,
  formatWorkbenchWindowTarget,
  isWorkbenchKind,
  normalizeWorkbenchKind,
  normalizeWorkbenchWindowTarget,
  parseWorkbenchWindowTarget,
  WORKBENCH_KINDS,
  WORKBENCH_PRESETS,
  workbenchTargetCollectionPath,
  workbenchTargetFromTabAndDbPath,
  workbenchTargetToDbPath,
} from './index.ts'

describe('@biu/types/workbench', () => {
  test('parseWorkbenchWindowTarget handles all shorthand strings and routes', () => {
    assert.deepEqual(parseWorkbenchWindowTarget('/pages/abc'), { kind: 'record', path: '/pages/abc' })
    assert.deepEqual(parseWorkbenchWindowTarget('/pages/abc/'), { kind: 'record', path: '/pages/abc' })
    assert.deepEqual(parseWorkbenchWindowTarget('/pages'), { kind: 'collection', path: '/pages' })
    assert.deepEqual(parseWorkbenchWindowTarget('/pages?view=all'), {
      kind: 'collection',
      path: '/pages',
      viewId: 'all',
    })
    assert.deepEqual(parseWorkbenchWindowTarget('/pages/view:board'), {
      kind: 'collection',
      path: '/pages',
      viewId: 'board',
    })
    assert.deepEqual(parseWorkbenchWindowTarget('/database/pages/record/p%201'), {
      kind: 'record',
      path: '/pages/p 1',
    })
    assert.deepEqual(parseWorkbenchWindowTarget('/database/pages/view/board/record/p1'), {
      kind: 'record',
      path: '/pages/p1',
    })
    assert.deepEqual(parseWorkbenchWindowTarget('/database/pages/view/mine'), {
      kind: 'collection',
      path: '/pages',
      viewId: 'mine',
    })
    assert.deepEqual(parseWorkbenchWindowTarget('/database/pages'), { kind: 'collection', path: '/pages' })
    assert.deepEqual(parseWorkbenchWindowTarget('/database'), { kind: 'directory' })
    assert.deepEqual(parseWorkbenchWindowTarget('database:/pages::m8x2'), { kind: 'collection', path: '/pages' })

    assert.deepEqual(parseWorkbenchWindowTarget('terminal'), { kind: 'terminal' })
    assert.deepEqual(parseWorkbenchWindowTarget('terminal:term-1'), { kind: 'terminal', terminalId: 'term-1' })
    assert.deepEqual(parseWorkbenchWindowTarget('terminal::term-2'), { kind: 'terminal', terminalId: 'term-2' })
    assert.deepEqual(parseWorkbenchWindowTarget('plugin:agent-pond'), { kind: 'plugin', pluginId: 'agent-pond' })
    assert.deepEqual(parseWorkbenchWindowTarget('plugin:agent-pond?mode=compact'), {
      kind: 'plugin',
      pluginId: 'agent-pond',
      params: { mode: 'compact' },
    })
    assert.deepEqual(parseWorkbenchWindowTarget('home'), { kind: 'home' })
    assert.deepEqual(parseWorkbenchWindowTarget('catalog'), { kind: 'home' })
    assert.deepEqual(parseWorkbenchWindowTarget('directory'), { kind: 'directory' })
    assert.deepEqual(parseWorkbenchWindowTarget('observability'), { kind: 'observability' })
    assert.deepEqual(parseWorkbenchWindowTarget('observability?traceId=tr-1&tab=traces'), {
      kind: 'observability',
      traceId: 'tr-1',
      tab: 'traces',
    })
    assert.deepEqual(parseWorkbenchWindowTarget('observability:metrics'), {
      kind: 'observability',
      tab: 'metrics',
    })

    assert.equal(parseWorkbenchWindowTarget(''), null)
    assert.equal(parseWorkbenchWindowTarget('plugin:'), null)
    assert.equal(parseWorkbenchWindowTarget('not-a-valid-shorthand'), null)
  })

  test('normalizeWorkbenchWindowTarget validates and normalizes object inputs', () => {
    assert.deepEqual(normalizeWorkbenchWindowTarget({ kind: 'record', path: 'pages/p1' }), {
      kind: 'record',
      path: '/pages/p1',
    })
    assert.deepEqual(normalizeWorkbenchWindowTarget({ kind: 'record', path: '/database/pages/record/p1' }), {
      kind: 'record',
      path: '/pages/p1',
    })
    // Single-segment record path is invalid
    assert.equal(normalizeWorkbenchWindowTarget({ kind: 'record', path: '/pages' }), null)

    assert.deepEqual(normalizeWorkbenchWindowTarget({ kind: 'collection', path: 'pages?view=all' }), {
      kind: 'collection',
      path: '/pages',
      viewId: 'all',
    })
    assert.deepEqual(
      normalizeWorkbenchWindowTarget({
        kind: 'terminal',
        cwd: ' /tmp/repo ',
        launcher: 'claude',
        command: 'npm test',
      }),
      { kind: 'terminal', cwd: '/tmp/repo', launcher: 'claude', command: 'npm test' },
    )
    assert.deepEqual(normalizeWorkbenchWindowTarget({ kind: 'plugin', pluginId: 'plugin:foo', params: { a: 1 } }), {
      kind: 'plugin',
      pluginId: 'foo',
      params: { a: 1 },
    })
    assert.equal(normalizeWorkbenchWindowTarget({ kind: 'plugin', pluginId: '' }), null)
    assert.equal(normalizeWorkbenchWindowTarget({ kind: 'unknown' }), null)
  })

  test('dbPath conversion, reverse tab projection, and target equivalence', () => {
    const rec = { kind: 'record' as const, path: '/pages/p 1' }
    assert.equal(workbenchTargetToDbPath(rec), '/database/pages/record/p%201')
    assert.equal(workbenchTargetCollectionPath(rec), '/pages')
    assert.equal(formatWorkbenchWindowTarget(rec), '/pages/p 1')

    const col = { kind: 'collection' as const, path: '/pages', viewId: 'board' }
    assert.equal(workbenchTargetToDbPath(col), '/database/pages/view/board')
    assert.equal(workbenchTargetCollectionPath(col), '/pages')
    assert.equal(formatWorkbenchWindowTarget(col), '/pages?view=board')

    assert.equal(workbenchTargetToDbPath({ kind: 'terminal' }), null)

    assert.deepEqual(workbenchTargetFromTabAndDbPath('database:/pages::m1', '/database/pages/record/p1'), {
      kind: 'record',
      path: '/pages/p1',
    })
    assert.deepEqual(workbenchTargetFromTabAndDbPath('terminal::t1', undefined, { terminalId: 'term-9', cwd: '/app' }), {
      kind: 'terminal',
      terminalId: 'term-9',
      cwd: '/app',
    })
    assert.deepEqual(workbenchTargetFromTabAndDbPath('catalog'), { kind: 'home' })
    assert.deepEqual(workbenchTargetFromTabAndDbPath('directory'), { kind: 'directory' })
    assert.deepEqual(workbenchTargetFromTabAndDbPath('plugin:agent-pond::2'), {
      kind: 'plugin',
      pluginId: 'agent-pond',
    })

    assert.equal(
      areWorkbenchTargetsEquivalent({ kind: 'record', path: '/pages/p1' }, { kind: 'record', path: '/pages/p1' }),
      true,
    )
    assert.equal(
      areWorkbenchTargetsEquivalent({ kind: 'record', path: '/pages/p1' }, { kind: 'record', path: '/pages/p2' }),
      false,
    )
    assert.equal(
      areWorkbenchTargetsEquivalent(
        { kind: 'collection', path: '/pages', viewId: 'a' },
        { kind: 'collection', path: '/pages', viewId: 'b' },
      ),
      false,
    )
    assert.equal(areWorkbenchTargetsEquivalent({ kind: 'terminal' }, { kind: 'terminal' }), true)
    assert.equal(
      areWorkbenchTargetsEquivalent({ kind: 'terminal', terminalId: 't1' }, { kind: 'terminal', terminalId: 't2' }),
      false,
    )
  })

  test('WORKBENCH_PRESETS defines every WorkbenchKind with valid buildable defaultLayout', () => {
    for (const kind of WORKBENCH_KINDS) {
      assert.equal(isWorkbenchKind(kind), true)
      const preset = WORKBENCH_PRESETS[kind]
      assert.ok(preset)
      assert.equal(preset.kind, kind)
      assert.ok(preset.icon.length > 0)
      assert.ok(preset.preferredWindowKinds.length > 0)
      const built = buildSplitTreeFromDeclarativeLayout(preset.defaultLayout, (target, { index }) => {
        return `${formatWorkbenchWindowTarget(target)}::${index}`
      })
      assert.ok(built.opened.length >= 1)
      assert.ok(built.focusedLeafId.length > 0)
    }
    assert.equal(isWorkbenchKind('invalid'), false)
    assert.equal(normalizeWorkbenchKind('coding'), 'coding')
    assert.equal(normalizeWorkbenchKind('invalid', 'general'), 'general')
  })

  test('buildWorkbenchLayoutView and formatWorkbenchSummary project splitTree with positionHints', () => {
    const view = buildWorkbenchLayoutView({
      workbenchId: 'wb-coding',
      mode: 'independent',
      name: 'Coding',
      kind: 'coding',
      bind: {
        tab: 'database:/pages::1',
        opened: ['database:/pages::1', 'database:/pages::2', 'terminal::1'],
        pinned: ['database:/pages::1'],
        dbPaths: {
          'database:/pages::1': '/database/pages/record/p1',
          'database:/pages::2': '/database/pages/view/all',
        },
        splitTree: {
          kind: 'split',
          id: 's1',
          direction: 'row',
          ratio: 0.55,
          first: {
            kind: 'leaf',
            id: 'leaf-left',
            opened: ['database:/pages::1', 'database:/pages::2'],
            activeTab: 'database:/pages::1',
          },
          second: {
            kind: 'leaf',
            id: 'leaf-right',
            opened: ['terminal::1'],
            activeTab: 'terminal::1',
          },
        },
        focusedLeafId: 'leaf-left',
      },
      titles: {
        'database:/pages::1': 'Design Spec',
      },
    })

    assert.equal(view.workbenchId, 'wb-coding')
    assert.equal(view.focusedPaneId, 'leaf-left')
    assert.equal(view.panes.length, 2)
    assert.equal(view.panes[0]?.positionHint, 'left')
    assert.equal(view.panes[0]?.focused, true)
    assert.equal(view.panes[0]?.windows[0]?.title, 'Design Spec')
    assert.equal(view.panes[0]?.windows[0]?.pinned, true)
    assert.deepEqual(view.panes[0]?.windows[0]?.target, { kind: 'record', path: '/pages/p1' })
    assert.equal(view.panes[1]?.positionHint, 'right')
    assert.deepEqual(view.panes[1]?.windows[0]?.target, { kind: 'terminal' })

    const summary = formatWorkbenchSummary(view)
    assert.equal(summary, '2 panes: [left* active="/pages/p1" +1] | [right active="terminal"]')
  })
})
