import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mergeInspectorBind, mergeSessionConfig, normalizeInspectorBind, normalizeSessionConfig } from './index.ts'

test('normalizeSessionConfig folds legacy tags into tag and drops tags', () => {
  const next = normalizeSessionConfig({
    title: 'A',
    tags: ['host-ui', 'bug', 'host-ui'],
    tag: { tags: ['host-ui'], values: { 'host-ui': { n: 1 } } },
  })
  assert.equal(next && 'tags' in next, false)
  assert.deepEqual(next?.tag, { tags: ['host-ui', 'bug'], values: { 'host-ui': { n: 1 } } })
})

test('normalizeSessionConfig keeps skipLlmImages', () => {
  assert.equal(normalizeSessionConfig({ skipLlmImages: true })?.skipLlmImages, true)
  assert.equal(normalizeSessionConfig({ skipLlmImages: false })?.skipLlmImages, undefined)
  const cleared = mergeSessionConfig({ skipLlmImages: true, pinned: true }, { skipLlmImages: false })
  assert.equal(cleared?.skipLlmImages, undefined)
  assert.equal(cleared?.pinned, true)
})

test('normalizeSessionConfig keeps omitImageSeqs and empty patch clears them', () => {
  assert.deepEqual(normalizeSessionConfig({ omitImageSeqs: [3, 3, -1, 1.5, 0] })?.omitImageSeqs, [3, 0])
  const merged = mergeSessionConfig({ omitImageSeqs: [1], pinned: true }, { omitImageSeqs: [2, 1] })
  assert.deepEqual(merged?.omitImageSeqs, [2, 1])
  const cleared = mergeSessionConfig({ omitImageSeqs: [1], pinned: true }, { omitImageSeqs: [] })
  assert.equal(cleared?.omitImageSeqs, undefined)
  assert.equal(cleared?.pinned, true)
})

test('mergeSessionConfig still accepts tags patches as 标签 ids', () => {
  const next = mergeSessionConfig({ pinned: true }, { tags: ['lab'] } as never)
  assert.equal(next && 'tags' in next, false)
  assert.deepEqual(next?.tag, { tags: ['lab'], values: {} })
})

test('normalizeSessionConfig and mergeSessionConfig preserve and normalize locale', () => {
  assert.equal(normalizeSessionConfig({ locale: 'en-GB' })?.locale, 'en-US')
  assert.equal(normalizeSessionConfig({ locale: 'zh_Hans' })?.locale, 'zh-CN')
  assert.equal(normalizeSessionConfig({ locale: 'system' })?.locale, undefined)
  const merged = mergeSessionConfig({ pinned: true }, { locale: 'en' })
  assert.equal(merged?.locale, 'en-US')
  const cleared = mergeSessionConfig(merged, { locale: null })
  assert.equal(cleared?.locale, undefined)
})

test('normalizeInspectorBind and mergeInspectorBind support V2 splitTree, focusedLeafId, and windowMeta backward-compatibly', () => {
  // V1 legacy bind stays 100% unchanged
  const v1 = normalizeInspectorBind({
    tab: 'database:/pages',
    opened: ['database:/pages', 'terminal'],
    pinned: ['database:/pages'],
    dbPaths: { 'database:/pages': '/database/pages/record/p1' },
  })
  assert.deepEqual(v1, {
    tab: 'database:/pages',
    opened: ['database:/pages', 'terminal'],
    pinned: ['database:/pages'],
    dbPaths: { 'database:/pages': '/database/pages/record/p1' },
  })
  assert.equal('splitTree' in (v1 ?? {}), false)

  // V2 bind preserves splitTree, focusedLeafId, and windowMeta
  const v2 = normalizeInspectorBind({
    tab: 'terminal',
    opened: ['database:/pages', 'terminal'],
    dbPaths: { 'database:/pages': '/database/pages/record/p1' },
    splitTree: {
      kind: 'split',
      id: 's1',
      direction: 'row',
      ratio: 0.6,
      first: { kind: 'leaf', id: 'leaf-l', opened: ['database:/pages'], activeTab: 'database:/pages' },
      second: { kind: 'leaf', id: 'leaf-r', opened: ['terminal'], activeTab: 'terminal' },
    },
    focusedLeafId: 'leaf-r',
    windowMeta: { terminal: { terminalId: 't-1', cwd: '/repo' } },
  })
  assert.equal(v2?.splitTree?.kind, 'split')
  assert.equal(v2?.focusedLeafId, 'leaf-r')
  assert.deepEqual(v2?.windowMeta, { terminal: { terminalId: 't-1', cwd: '/repo' } })

  // Merging legacy opened-only patch reconciles splitTree automatically
  const reconciled = mergeInspectorBind(v2, { opened: ['database:/pages', 'observability'], tab: 'observability' })
  assert.equal(reconciled?.splitTree?.kind, 'leaf')
  assert.deepEqual(
    reconciled?.splitTree?.kind === 'leaf' ? reconciled.splitTree.opened : [],
    ['database:/pages', 'observability'],
  )
  assert.equal(reconciled?.focusedLeafId, 'leaf-l')
})
