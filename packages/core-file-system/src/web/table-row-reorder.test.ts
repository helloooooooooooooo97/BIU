import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { DbRecord } from '@biu/type-file-system'
import { sortRecordsBy } from '../query-logic.ts'
import {
  computeRowReorderPlan,
  isDescendantOrSelf,
  resolveRowDropTarget,
  type FlatRowEntry,
} from './table-row-reorder.ts'

function rec(id: string, title: string, extra: Record<string, unknown> = {}): DbRecord {
  return { id, title, ...extra }
}

function applyPatches(rows: DbRecord[], patches: Array<{ id: string; patch: Record<string, unknown> }>): DbRecord[] {
  const byId = new Map(patches.map((p) => [p.id, p.patch]))
  return rows.map((row) => {
    const p = byId.get(String(row.id))
    return p ? { ...row, ...p } : row
  })
}

test('flat list reorder uses lazy backfill on unranked rows and O(1) patch once ranked', () => {
  const rows = [rec('r1', 'Alpha'), rec('r2', 'Beta'), rec('r3', 'Gamma'), rec('r4', 'Delta')]
  const entries: FlatRowEntry[] = rows.map((row) => ({
    id: String(row.id),
    row,
    parentId: '',
    depth: 0,
    hasKids: false,
    expanded: false,
  }))

  // Move r4 before r2 -> expected order: r1, r4, r2, r3
  const drop = resolveRowDropTarget(entries, 'r4', 1, 0.2, 0, { treeOn: false, allowReparent: false })
  assert.ok(drop)
  assert.equal(drop.position, 'before')
  const plan = computeRowReorderPlan({
    entries,
    draggedId: 'r4',
    drop,
    siblingsForParent: () => rows,
  })
  assert.ok(plan)
  assert.equal(plan.parentChanged, false)
  // Lazy backfill only needs to touch r1 and r4 (r2, r3 stay empty and sort after!)
  assert.equal(plan.patches.length, 2)

  const after1 = sortRecordsBy(applyPatches(rows, plan.patches), [{ id: 's:sortOrder', field: 'sortOrder', dir: 'asc' }])
  assert.deepEqual(after1.map((r) => r.id), ['r1', 'r4', 'r2', 'r3'])

  // Now move r3 between r1 and r4 -> both r1 and r4 already have sortOrder, so O(1) single-row patch!
  const entries2: FlatRowEntry[] = after1.map((row) => ({
    id: String(row.id),
    row,
    parentId: '',
    depth: 0,
    hasKids: false,
    expanded: false,
  }))
  const drop2 = resolveRowDropTarget(entries2, 'r3', 1, 0.1, 0, { treeOn: false, allowReparent: false })
  assert.ok(drop2)
  const plan2 = computeRowReorderPlan({
    entries: entries2,
    draggedId: 'r3',
    drop: drop2,
    siblingsForParent: () => after1,
  })
  assert.ok(plan2)
  assert.equal(plan2.patches.length, 1)
  assert.equal(plan2.patches[0]!.id, 'r3')

  const after2 = sortRecordsBy(applyPatches(after1, plan2.patches), [{ id: 's:sortOrder', field: 'sortOrder', dir: 'asc' }])
  assert.deepEqual(after2.map((r) => r.id), ['r1', 'r3', 'r4', 'r2'])
})

test('tree reorder supports reordering children under the same parent', () => {
  const p1 = rec('p1', 'Parent 1', { sortOrder: 'V' })
  const c1 = rec('c1', 'Child 1', { parentId: 'p1', sortOrder: 'G' })
  const c2 = rec('c2', 'Child 2', { parentId: 'p1', sortOrder: 'V' })
  const c3 = rec('c3', 'Child 3', { parentId: 'p1', sortOrder: 'k' })
  const entries: FlatRowEntry[] = [
    { id: 'p1', row: p1, parentId: '', depth: 0, hasKids: true, expanded: true },
    { id: 'c1', row: c1, parentId: 'p1', depth: 1, hasKids: false, expanded: false },
    { id: 'c2', row: c2, parentId: 'p1', depth: 1, hasKids: false, expanded: false },
    { id: 'c3', row: c3, parentId: 'p1', depth: 1, hasKids: false, expanded: false },
  ]

  // Drag c3 before c1
  const drop = resolveRowDropTarget(entries, 'c3', 1, 0.1, 0, { treeOn: true, allowReparent: true })
  assert.ok(drop)
  assert.equal(drop.nextParentId, 'p1')
  assert.equal(drop.position, 'before')

  const plan = computeRowReorderPlan({
    entries,
    draggedId: 'c3',
    drop,
    parentKey: 'parentId',
    siblingsForParent: (pid) => (pid === 'p1' ? [c1, c2, c3] : [p1]),
  })
  assert.ok(plan)
  assert.equal(plan.parentChanged, false)
  assert.equal(plan.patches.length, 1)
  assert.equal(plan.patches[0]!.id, 'c3')

  const nextKids = sortRecordsBy(applyPatches([c1, c2, c3], plan.patches), [{ id: 's:sortOrder', field: 'sortOrder', dir: 'asc' }])
  assert.deepEqual(nextKids.map((r) => r.id), ['c3', 'c1', 'c2'])
})

test('tree reorder supports reparenting inside a node, inserting as first child of expanded parent, and outdenting', () => {
  const p1 = rec('p1', 'Parent 1', { sortOrder: 'G' })
  const c1 = rec('c1', 'Child 1', { parentId: 'p1', sortOrder: 'G' })
  const c2 = rec('c2', 'Child 2', { parentId: 'p1', sortOrder: 'V' })
  const p2 = rec('p2', 'Parent 2', { sortOrder: 'V' })
  const entries: FlatRowEntry[] = [
    { id: 'p1', row: p1, parentId: '', depth: 0, hasKids: true, expanded: true },
    { id: 'c1', row: c1, parentId: 'p1', depth: 1, hasKids: false, expanded: false },
    { id: 'c2', row: c2, parentId: 'p1', depth: 1, hasKids: false, expanded: false },
    { id: 'p2', row: p2, parentId: '', depth: 0, hasKids: false, expanded: false },
  ]

  // 1. Drop p2 inside p1 (ratioY = 0.5) -> becomes last child of p1
  const dropInside = resolveRowDropTarget(entries, 'p2', 0, 0.5, 0, { treeOn: true, allowReparent: true })
  assert.ok(dropInside)
  assert.equal(dropInside.position, 'inside')
  assert.equal(dropInside.nextParentId, 'p1')
  const planInside = computeRowReorderPlan({
    entries,
    draggedId: 'p2',
    drop: dropInside,
    parentKey: 'parentId',
    siblingsForParent: (pid) => (pid === 'p1' ? [c1, c2] : [p1, p2]),
  })
  assert.ok(planInside)
  assert.equal(planInside.parentChanged, true)
  assert.equal(planInside.patches[0]!.patch.parentId, 'p1')
  const kidsAfterInside = sortRecordsBy(
    applyPatches([c1, c2, p2], planInside.patches),
    [{ id: 's:sortOrder', field: 'sortOrder', dir: 'asc' }],
  )
  assert.deepEqual(kidsAfterInside.map((r) => r.id), ['c1', 'c2', 'p2'])

  // 2. Drop p2 on lower edge of expanded p1 (ratioY = 0.9) -> becomes FIRST child of p1
  const dropFirstChild = resolveRowDropTarget(entries, 'p2', 0, 0.9, 0, { treeOn: true, allowReparent: true })
  assert.ok(dropFirstChild)
  assert.equal(dropFirstChild.nextParentId, 'p1')
  const planFirstChild = computeRowReorderPlan({
    entries,
    draggedId: 'p2',
    drop: dropFirstChild,
    parentKey: 'parentId',
    siblingsForParent: (pid) => (pid === 'p1' ? [c1, c2] : [p1, p2]),
  })
  assert.ok(planFirstChild)
  const kidsAfterFirst = sortRecordsBy(
    applyPatches([c1, c2, p2], planFirstChild.patches),
    [{ id: 's:sortOrder', field: 'sortOrder', dir: 'asc' }],
  )
  assert.deepEqual(kidsAfterFirst.map((r) => r.id), ['p2', 'c1', 'c2'])

  // 3. Outdent c1 by dropping below last child c2 while pulling left (deltaX = -30) -> promoted to root after p1
  const dropOutdent = resolveRowDropTarget(entries, 'c1', 2, 0.9, -30, { treeOn: true, allowReparent: true })
  assert.ok(dropOutdent)
  assert.equal(dropOutdent.nextParentId, '')
  assert.equal(dropOutdent.indicatorDepth, 0)
  const planOutdent = computeRowReorderPlan({
    entries,
    draggedId: 'c1',
    drop: dropOutdent,
    parentKey: 'parentId',
    siblingsForParent: (pid) => (pid === 'p1' ? [c1, c2] : [p1, p2]),
  })
  assert.ok(planOutdent)
  assert.equal(planOutdent.parentChanged, true)
  assert.equal(planOutdent.patches[0]!.patch.parentId, '')
  const rootsAfterOutdent = sortRecordsBy(
    applyPatches([p1, p2, c1], planOutdent.patches),
    [{ id: 's:sortOrder', field: 'sortOrder', dir: 'asc' }],
  )
  assert.deepEqual(rootsAfterOutdent.map((r) => r.id), ['p1', 'c1', 'p2'])
})

test('tree cycle guard blocks dropping a parent onto itself or any descendant', () => {
  const entries: FlatRowEntry[] = [
    { id: 'a', row: rec('a', 'A'), parentId: '', depth: 0, hasKids: true, expanded: true },
    { id: 'b', row: rec('b', 'B', { parentId: 'a' }), parentId: 'a', depth: 1, hasKids: true, expanded: true },
    { id: 'c', row: rec('c', 'C', { parentId: 'b' }), parentId: 'b', depth: 2, hasKids: false, expanded: false },
  ]

  assert.equal(isDescendantOrSelf(entries, 'a', 'a'), true)
  assert.equal(isDescendantOrSelf(entries, 'a', 'b'), true)
  assert.equal(isDescendantOrSelf(entries, 'a', 'c'), true)
  assert.equal(isDescendantOrSelf(entries, 'c', 'a'), false)

  assert.equal(resolveRowDropTarget(entries, 'a', 0, 0.5, 0, { treeOn: true, allowReparent: true }), null)
  assert.equal(resolveRowDropTarget(entries, 'a', 1, 0.5, 0, { treeOn: true, allowReparent: true }), null)
  assert.equal(resolveRowDropTarget(entries, 'a', 2, 0.5, 0, { treeOn: true, allowReparent: true }), null)
})

test('grouped tree view allows intra-group reordering and blocks cross-group drops', () => {
  const s1 = rec('s1', 'Shared Page', { updatedAt: 100 })
  const w1 = rec('w1', 'Workspace 1', { updatedAt: 300 })
  const w2 = rec('w2', 'Workspace 2', { updatedAt: 200 })
  const entries: FlatRowEntry[] = [
    { id: 's1', row: s1, parentId: '', depth: 0, hasKids: false, expanded: false, groupKey: 'shared' },
    { id: 'w1', row: w1, parentId: '', depth: 0, hasKids: false, expanded: false, groupKey: 'workspace' },
    { id: 'w2', row: w2, parentId: '', depth: 0, hasKids: false, expanded: false, groupKey: 'workspace' },
  ]

  // Cross-group drop (workspace -> shared) is rejected
  assert.equal(resolveRowDropTarget(entries, 'w2', 0, 0.2, 0, { treeOn: true, allowReparent: true }), null)

  // Intra-group drop (w2 before w1 inside workspace) succeeds
  const drop = resolveRowDropTarget(entries, 'w2', 1, 0.1, 0, { treeOn: true, allowReparent: true })
  assert.ok(drop)
  assert.equal(drop.position, 'before')
  const plan = computeRowReorderPlan({
    entries,
    draggedId: 'w2',
    drop,
    parentKey: 'parentId',
    siblingsForParent: () => [w1, w2],
  })
  assert.ok(plan)
  assert.equal(plan.patches.length, 1)
  const ordered = sortRecordsBy(applyPatches([w1, w2], plan.patches), [
    { id: 's:sortOrder', field: 'sortOrder', dir: 'asc' },
    { id: 's:updatedAt', field: 'updatedAt', dir: 'desc' },
  ])
  assert.deepEqual(ordered.map((r) => r.id), ['w2', 'w1'])
})
