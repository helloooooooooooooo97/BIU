import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  UNGROUPED_PROJECT_KEY,
  buildSidebarSections,
  countSidebarGroupSessions,
  folderNameFromPath,
  groupSessionsByProject,
  mostRecentAgentId,
  resolveSessionWorktreeMeta,
  worktreeGroupKey,
} from './session-groups.ts'
import type { SessionListItem } from './index.ts'

function item(partial: Partial<SessionListItem> & { id: string }): SessionListItem {
  return {
    title: partial.title ?? partial.id,
    eventCount: partial.eventCount ?? 1,
    updatedAt: partial.updatedAt ?? 0,
    ...partial,
  }
}

test('groupSessionsByProject groups by path and puts bare chats in Ungrouped', () => {
  const groups = groupSessionsByProject([
    item({ id: 'a', updatedAt: 10, project: { name: 'alpha', path: '/tmp/alpha', boundAt: 1 } }),
    item({ id: 'b', updatedAt: 20, project: { name: 'beta', path: '/tmp/beta', boundAt: 1 } }),
    item({ id: 'c', updatedAt: 30 }),
  ])
  assert.deepEqual(
    groups.map((group) => group.key),
    ['/tmp/beta', '/tmp/alpha', UNGROUPED_PROJECT_KEY],
  )
  assert.deepEqual(
    groups.at(-1)?.sessions.map((row) => row.id),
    ['c'],
  )
  assert.equal(groups.at(-1)?.kind, 'ungrouped')
})

test('project sidebar omits empty ungrouped row when no ungrouped agents exist', () => {
  const onlyProjects = groupSessionsByProject([
    item({ id: 'a', updatedAt: 2, project: { name: 'alpha', path: '/tmp/alpha', boundAt: 1 } }),
  ])
  assert.deepEqual(
    onlyProjects.map((group) => group.key),
    ['/tmp/alpha'],
  )

  const none = groupSessionsByProject([])
  assert.deepEqual(none, [])
})

test('sidebar order follows the latest user or assistant message, not later tool saves', () => {
  const groups = groupSessionsByProject([
    item({ id: 'tooling', title: '工具中', updatedAt: 90, lastMessageAt: 10 }),
    item({ id: 'just-sent', title: '刚发', updatedAt: 20, lastMessageAt: 40 }),
    item({ id: 'empty', title: '还没说话', updatedAt: 30 }),
  ])
  assert.deepEqual(
    groups[0]?.sessions.map((row) => row.id),
    ['just-sent', 'empty', 'tooling'],
  )
})

test('pinned rows sort first inside a project group', () => {
  const groups = groupSessionsByProject([
    item({ id: 'old', updatedAt: 10, project: { name: 'a', path: '/a', boundAt: 1 } }),
    item({ id: 'pin', updatedAt: 5, pinned: true, project: { name: 'a', path: '/a', boundAt: 1 } }),
    item({ id: 'new', updatedAt: 20, project: { name: 'a', path: '/a', boundAt: 1 } }),
  ])
  assert.deepEqual(
    groups[0]?.sessions.map((row) => row.id),
    ['pin', 'new', 'old'],
  )
})

test('folderNameFromPath takes the last segment', () => {
  assert.equal(folderNameFromPath('/Users/me/work/cordis-web/'), 'cordis-web')
  assert.equal(folderNameFromPath('C:\\repos\\demo'), 'demo')
})

test('mostRecentAgentId ignores pins and breaks ties by id', () => {
  assert.equal(
    mostRecentAgentId([
      item({ id: 'b', updatedAt: 5, pinned: true }),
      item({ id: 'a', updatedAt: 5 }),
      item({ id: 'c', updatedAt: 1 }),
    ]),
    'a',
  )
  assert.equal(mostRecentAgentId([]), undefined)
})

test('buildSidebarSections keeps starred rows inside the agents section without a duplicate favorites section', () => {
  const sections = buildSidebarSections([
    item({ id: 'a', updatedAt: 2, pinned: true, project: { name: 'x', path: '/x', boundAt: 1 } }),
    item({ id: 'b', updatedAt: 9, project: { name: 'x', path: '/x', boundAt: 1 } }),
  ])
  assert.deepEqual(
    sections.map((section) => section.kind),
    ['project'],
  )
  assert.equal(sections[0]?.label, '代理')
  assert.deepEqual(
    sections[0]?.groups?.map((group) => group.key),
    ['/x'],
  )
  assert.deepEqual(
    sections[0]?.groups?.[0]?.sessions.map((row) => row.id),
    ['a', 'b'],
  )
})

test('buildSidebarSections returns a single agents section when nothing is starred', () => {
  const sections = buildSidebarSections([item({ id: 'a', updatedAt: 2 })])
  assert.deepEqual(
    sections.map((section) => section.kind),
    ['project'],
  )
  assert.equal(sections[0]?.label, '代理')
})

test('groupSessionsByProject builds a 3-level repo -> worktree -> sessions tree and aggregates multiple sessions per worktree', () => {
  const groups = groupSessionsByProject([
    item({
      id: 'wt-1a',
      updatedAt: 50,
      project: {
        name: 'fix-agent-scroll',
        path: '/Users/me/biu/.worktrees/fix-agent-scroll',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'fix-agent-scroll',
        branch: 'fix/agent-scroll',
        boundAt: 1,
      },
    }),
    item({
      id: 'wt-1b',
      updatedAt: 10,
      pinned: true,
      project: {
        name: 'fix-agent-scroll',
        path: '/Users/me/biu/.worktrees/fix-agent-scroll/',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'fix-agent-scroll',
        branch: 'fix/agent-scroll',
        boundAt: 2,
      },
    }),
    item({
      id: 'wt-sibling',
      updatedAt: 40,
      project: {
        name: 'biu-perf',
        path: '/Users/me/biu-perf',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'biu-perf',
        branch: 'fix/tab-switch-perf',
        boundAt: 3,
      },
    }),
    item({
      id: 'main-2',
      updatedAt: 25,
      project: {
        name: 'biu',
        path: '/Users/me/biu',
        repoRoot: '/Users/me/biu',
        isWorktree: false,
        branch: 'main',
        boundAt: 4,
      },
    }),
    item({
      id: 'main-1',
      updatedAt: 30,
      pinned: true,
      project: {
        name: 'biu',
        path: '/Users/me/biu',
        repoRoot: '/Users/me/biu',
        isWorktree: false,
        branch: 'main',
        boundAt: 5,
      },
    }),
    item({
      id: 'other',
      updatedAt: 20,
      project: { name: 'notes', path: '/Users/me/notes', boundAt: 6 },
    }),
  ])

  assert.deepEqual(
    groups.map((g) => ({
      key: g.key,
      label: g.label,
      path: g.path,
      total: countSidebarGroupSessions(g),
    })),
    [
      { key: '/Users/me/biu', label: 'biu', path: '/Users/me/biu', total: 5 },
      { key: '/Users/me/notes', label: 'notes', path: '/Users/me/notes', total: 1 },
    ],
  )
  // Level 1 direct sessions contain only main-repo sessions (pinned first, then recent)
  assert.deepEqual(
    groups[0]?.sessions.map((s) => s.id),
    ['main-1', 'main-2'],
  )
  // Level 2 linked worktrees aggregate sessions by worktree path and sort by latest activity
  assert.deepEqual(
    groups[0]?.worktrees?.map((wt) => ({
      key: wt.key,
      label: wt.label,
      path: wt.path,
      sessionIds: wt.sessions.map((s) => s.id),
    })),
    [
      {
        key: worktreeGroupKey('/Users/me/biu', '/Users/me/biu/.worktrees/fix-agent-scroll'),
        label: 'fix/agent-scroll',
        path: '/Users/me/biu/.worktrees/fix-agent-scroll',
        sessionIds: ['wt-1b', 'wt-1a'],
      },
      {
        key: worktreeGroupKey('/Users/me/biu', '/Users/me/biu-perf'),
        label: 'fix/tab-switch-perf',
        path: '/Users/me/biu-perf',
        sessionIds: ['wt-sibling'],
      },
    ],
  )
  // Non-git directories remain flat 2-level groups with no worktrees array
  assert.equal(groups[1]?.worktrees, undefined)
  // Original session project paths remain intact
  assert.equal(groups[0]?.worktrees?.[0]?.sessions[1]?.project?.path, '/Users/me/biu/.worktrees/fix-agent-scroll')
  assert.equal(groups[0]?.worktrees?.[1]?.sessions[0]?.project?.path, '/Users/me/biu-perf')
})

test('groupSessionsByProject gracefully falls back for legacy /.worktrees/ paths without repoRoot', () => {
  const groups = groupSessionsByProject([
    item({
      id: 'wt-legacy-1',
      updatedAt: 20,
      project: { name: 'fix-scroll', path: '/Users/me/biu/.worktrees/fix-scroll', boundAt: 1 },
    }),
    item({
      id: 'wt-legacy-2',
      updatedAt: 15,
      project: { name: 'fix-queue', path: '/Users/me/biu/.worktrees/fix-queue', boundAt: 2 },
    }),
    item({
      id: 'win-wt',
      updatedAt: 10,
      project: { name: 'feat-a', path: 'C:\\repos\\demo\\.worktrees\\feat-a', boundAt: 3 },
    }),
  ])

  assert.deepEqual(
    groups.map((g) => ({
      key: g.key,
      label: g.label,
      path: g.path,
      directCount: g.sessions.length,
      worktreeLabels: g.worktrees?.map((wt) => wt.label),
      totalCount: countSidebarGroupSessions(g),
    })),
    [
      {
        key: '/Users/me/biu',
        label: 'biu',
        path: '/Users/me/biu',
        directCount: 0,
        worktreeLabels: ['fix-scroll', 'fix-queue'],
        totalCount: 2,
      },
      {
        key: 'C:\\repos\\demo',
        label: 'demo',
        path: 'C:\\repos\\demo',
        directCount: 0,
        worktreeLabels: ['feat-a'],
        totalCount: 1,
      },
    ],
  )
})

test('resolveSessionWorktreeMeta resolves branch label, detached fallback, bare repo label, and plain dirs', () => {
  assert.deepEqual(
    resolveSessionWorktreeMeta({
      name: 'fix-scroll',
      path: '/Users/me/biu/.worktrees/fix-scroll',
      repoRoot: '/Users/me/biu',
      isWorktree: true,
      worktreeName: 'fix-scroll',
      branch: 'fix/agent-scroll',
      boundAt: 1,
    }),
    {
      groupKey: '/Users/me/biu',
      worktreePath: '/Users/me/biu/.worktrees/fix-scroll',
      isWorktree: true,
      worktreeName: 'fix-scroll',
      branch: 'fix/agent-scroll',
      worktreeLabel: 'fix/agent-scroll',
    },
  )

  assert.deepEqual(
    resolveSessionWorktreeMeta({
      name: 'detached',
      path: '/Users/me/biu/.worktrees/detached',
      repoRoot: '/Users/me/biu',
      isWorktree: true,
      worktreeName: 'detached',
      boundAt: 1,
    }),
    {
      groupKey: '/Users/me/biu',
      worktreePath: '/Users/me/biu/.worktrees/detached',
      isWorktree: true,
      worktreeName: 'detached',
      worktreeLabel: 'detached',
    },
  )

  assert.deepEqual(
    resolveSessionWorktreeMeta({
      name: 'biu',
      path: '/Users/me/biu',
      repoRoot: '/Users/me/biu',
      isWorktree: false,
      branch: 'main',
      boundAt: 1,
    }),
    {
      groupKey: '/Users/me/biu',
      worktreePath: '/Users/me/biu',
      isWorktree: false,
      branch: 'main',
    },
  )

  // Bare repo worktree strips .git suffix for group label
  const bareGroups = groupSessionsByProject([
    item({
      id: 'bare-wt',
      updatedAt: 1,
      project: {
        name: 'wt-1',
        path: '/Users/me/wt-1',
        repoRoot: '/Users/me/biu.git',
        isWorktree: true,
        worktreeName: 'wt-1',
        boundAt: 1,
      },
    }),
  ])
  assert.equal(bareGroups[0]?.label, 'biu')
  assert.equal(bareGroups[0]?.worktrees?.[0]?.label, 'wt-1')
})
