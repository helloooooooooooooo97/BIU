import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  UNGROUPED_PROJECT_KEY,
  aggregateRaceGroupStatus,
  aggregateSessionsStatus,
  buildSidebarSections,
  countRaceGroupSessions,
  countSidebarGroupSessions,
  countWorktreeGroupSessions,
  folderNameFromPath,
  groupSessionsByProject,
  mostRecentAgentId,
  parseRaceBranchTopic,
  pipelineGroupKey,
  raceGroupKey,
  resolveSessionWorktreeMeta,
  summarizePipelineProgress,
  worktreeGroupKey,
} from './session-groups.ts'
import { buildWorktreePipelines, detectDependsOnCycle } from '@biu/types/session'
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

test('parseRaceBranchTopic strictly matches race/<topic>/<variant> and never misclassifies normal prefixes', () => {
  assert.equal(parseRaceBranchTopic('race/notices-ui/neon'), 'notices-ui')
  assert.equal(parseRaceBranchTopic('race/notices-ui/helium'), 'notices-ui')
  assert.equal(parseRaceBranchTopic('race/notices-ui/model/v2'), 'notices-ui')

  // Must NOT guess from normal prefixes or malformed race branches
  assert.equal(parseRaceBranchTopic('fix/sidebar-race-groups'), undefined)
  assert.equal(parseRaceBranchTopic('fix/sidebar-a'), undefined)
  assert.equal(parseRaceBranchTopic('feat/agents-v1'), undefined)
  assert.equal(parseRaceBranchTopic('feat/chat-more-prefs'), undefined)
  assert.equal(parseRaceBranchTopic('races/notices-ui/neon'), undefined)
  assert.equal(parseRaceBranchTopic('RACE/notices-ui/neon'), undefined)
  assert.equal(parseRaceBranchTopic('race/notices-ui'), undefined)
  assert.equal(parseRaceBranchTopic('race/notices-ui/'), undefined)
  assert.equal(parseRaceBranchTopic('race//neon'), undefined)
  assert.equal(parseRaceBranchTopic('race/notices-ui///'), undefined)
  assert.equal(parseRaceBranchTopic(''), undefined)
  assert.equal(parseRaceBranchTopic(undefined), undefined)
})

test('groupSessionsByProject builds 4-level repo -> race -> worktree -> agent tree coexisting with 3-level regular worktrees', () => {
  const groups = groupSessionsByProject([
    item({
      id: 'main-ctrl',
      title: '控制中心',
      updatedAt: 600,
      project: {
        name: 'biu',
        path: '/Users/me/biu',
        repoRoot: '/Users/me/biu',
        isWorktree: false,
        branch: 'main',
        boundAt: 1,
      },
    }),
    item({
      id: 'neon-code',
      title: '编码 · Neon',
      updatedAt: 500,
      project: {
        name: 'race-notices-ui-neon',
        path: '/Users/me/biu/.worktrees/race-notices-ui-neon',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'race-notices-ui-neon',
        branch: 'race/notices-ui/neon',
        boundAt: 2,
      },
    }),
    item({
      id: 'neon-review',
      title: 'Review · Opus',
      updatedAt: 480,
      project: {
        name: 'race-notices-ui-neon',
        path: '/Users/me/biu/.worktrees/race-notices-ui-neon',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'race-notices-ui-neon',
        branch: 'race/notices-ui/neon',
        boundAt: 3,
      },
    }),
    item({
      id: 'helium-code',
      title: '编码 · Helium',
      updatedAt: 450,
      project: {
        name: 'race-notices-ui-helium',
        path: '/Users/me/biu/.worktrees/race-notices-ui-helium',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'race-notices-ui-helium',
        branch: 'race/notices-ui/helium',
        boundAt: 4,
      },
    }),
    item({
      id: 'helium-review',
      title: 'Review · Opus',
      updatedAt: 420,
      project: {
        name: 'race-notices-ui-helium',
        path: '/Users/me/biu/.worktrees/race-notices-ui-helium',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'race-notices-ui-helium',
        branch: 'race/notices-ui/helium',
        boundAt: 5,
      },
    }),
    item({
      id: 'regular-wt',
      title: '聊天与代理更多菜单补齐四项',
      updatedAt: 300,
      project: {
        name: 'feat-chat-more-prefs',
        path: '/Users/me/biu/.worktrees/feat-chat-more-prefs',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'feat-chat-more-prefs',
        branch: 'feat/chat-more-prefs',
        boundAt: 6,
      },
    }),
  ])

  assert.equal(groups.length, 1)
  const biu = groups[0]!
  assert.equal(biu.label, 'biu')
  assert.equal(countSidebarGroupSessions(biu), 6)
  assert.deepEqual(
    biu.sessions.map((s) => s.id),
    ['main-ctrl'],
  )

  // Level 2 Race group -> Level 3 Worktrees (FULL branch labels, never trimmed!) -> Level 4 Agents
  assert.equal(biu.races?.length, 1)
  const race = biu.races![0]!
  assert.equal(race.key, raceGroupKey('/Users/me/biu', 'notices-ui'))
  assert.equal(race.topic, 'notices-ui')
  assert.equal(race.label, 'notices-ui')
  assert.equal(countRaceGroupSessions(race), 4)
  assert.deepEqual(
    race.worktrees.map((wt) => ({
      key: wt.key,
      label: wt.label,
      sessionIds: wt.sessions.map((s) => s.id),
    })),
    [
      {
        key: worktreeGroupKey('/Users/me/biu', '/Users/me/biu/.worktrees/race-notices-ui-neon'),
        label: 'race/notices-ui/neon',
        sessionIds: ['neon-code', 'neon-review'],
      },
      {
        key: worktreeGroupKey('/Users/me/biu', '/Users/me/biu/.worktrees/race-notices-ui-helium'),
        label: 'race/notices-ui/helium',
        sessionIds: ['helium-code', 'helium-review'],
      },
    ],
  )

  // Regular worktree stays in 3-level structure (group.worktrees)
  assert.deepEqual(
    biu.worktrees?.map((wt) => ({
      label: wt.label,
      sessionIds: wt.sessions.map((s) => s.id),
    })),
    [
      {
        label: 'feat/chat-more-prefs',
        sessionIds: ['regular-wt'],
      },
    ],
  )
})

test('groupSessionsByProject never guesses races from shared fix/* or feat/* prefixes, and supports single-worktree race & explicit raceId', () => {
  const normalGroups = groupSessionsByProject([
    item({
      id: 'f1',
      updatedAt: 30,
      project: {
        name: 'fix-sidebar-a',
        path: '/repo/.worktrees/fix-sidebar-a',
        repoRoot: '/repo',
        isWorktree: true,
        worktreeName: 'fix-sidebar-a',
        branch: 'fix/sidebar-a',
        boundAt: 1,
      },
    }),
    item({
      id: 'f2',
      updatedAt: 20,
      project: {
        name: 'fix-sidebar-b',
        path: '/repo/.worktrees/fix-sidebar-b',
        repoRoot: '/repo',
        isWorktree: true,
        worktreeName: 'fix-sidebar-b',
        branch: 'fix/sidebar-b',
        boundAt: 2,
      },
    }),
    item({
      id: 'f3',
      updatedAt: 10,
      project: {
        name: 'feat-agents-1',
        path: '/repo/.worktrees/feat-agents-1',
        repoRoot: '/repo',
        isWorktree: true,
        worktreeName: 'feat-agents-1',
        branch: 'feat/agents-1',
        boundAt: 3,
      },
    }),
    item({
      id: 'f4',
      updatedAt: 5,
      project: {
        name: 'feat-agents-2',
        path: '/repo/.worktrees/feat-agents-2',
        repoRoot: '/repo',
        isWorktree: true,
        worktreeName: 'feat-agents-2',
        branch: 'feat/agents-2',
        boundAt: 4,
      },
    }),
  ])
  assert.equal(normalGroups[0]?.races, undefined)
  assert.equal(normalGroups[0]?.worktrees?.length, 4)

  // Single race/<topic>/<variant> worktree and explicit raceId both form predictable race groups
  const raceGroups = groupSessionsByProject([
    item({
      id: 'solo-a',
      updatedAt: 20,
      project: {
        name: 'solo-wt',
        path: '/repo/.worktrees/solo-wt',
        repoRoot: '/repo',
        isWorktree: true,
        worktreeName: 'solo-wt',
        branch: 'race/solo-topic/alpha',
        boundAt: 1,
      },
    }),
    item({
      id: 'solo-b',
      updatedAt: 15,
      project: {
        name: 'solo-wt',
        path: '/repo/.worktrees/solo-wt',
        repoRoot: '/repo',
        isWorktree: true,
        worktreeName: 'solo-wt',
        boundAt: 2,
      },
    }),
    item({
      id: 'explicit-1',
      updatedAt: 10,
      project: {
        name: 'exp-wt',
        path: '/repo/.worktrees/exp-wt',
        repoRoot: '/repo',
        isWorktree: true,
        worktreeName: 'exp-wt',
        branch: 'exp/custom-branch',
        raceId: 'bench-suite',
        boundAt: 3,
      },
    }),
  ])
  assert.deepEqual(
    raceGroups[0]?.races?.map((r) => ({
      topic: r.topic,
      worktreeLabels: r.worktrees.map((w) => w.label),
      counts: r.worktrees.map((w) => w.sessions.length),
    })),
    [
      { topic: 'solo-topic', worktreeLabels: ['race/solo-topic/alpha'], counts: [2] },
      { topic: 'bench-suite', worktreeLabels: ['exp/custom-branch'], counts: [1] },
    ],
  )
  assert.equal(raceGroups[0]?.worktrees, undefined)
})

test('aggregateSessionsStatus and aggregateRaceGroupStatus prioritize waiting > error > working > review > idle', () => {
  const s1 = item({ id: 'a' })
  const s2 = item({ id: 'b' })
  const s3 = item({ id: 'c' })
  const race = {
    worktrees: [
      { key: 'wt1', label: 'race/t/1', path: '/wt1', sessions: [s1, s2], updatedAt: 1 },
      { key: 'wt2', label: 'race/t/2', path: '/wt2', sessions: [s3], updatedAt: 1 },
    ],
  }

  assert.equal(aggregateSessionsStatus([s1, s2], undefined), 'idle')
  assert.equal(aggregateRaceGroupStatus(race, {}), 'idle')
  assert.equal(aggregateRaceGroupStatus(race, { c: 'review' }), 'review')
  assert.equal(aggregateRaceGroupStatus(race, { a: 'review', c: 'working' }), 'working')
  assert.equal(aggregateRaceGroupStatus(race, { a: 'working', b: 'error', c: 'review' }), 'error')
  assert.equal(aggregateRaceGroupStatus(race, { a: 'error', b: 'working', c: 'waiting' }), 'waiting')
})

test('same-worktree DAG splits multiple independent pipelines, keeps isolated agents standalone, and ignores cross-worktree edges', () => {
  const wtA = {
    name: 'wt-a',
    path: '/repo/.worktrees/wt-a',
    repoRoot: '/repo',
    isWorktree: true,
    worktreeName: 'wt-a',
    branch: 'feat/wt-a',
    boundAt: 1,
  }
  const wtB = {
    name: 'wt-b',
    path: '/repo/.worktrees/wt-b',
    repoRoot: '/repo',
    isWorktree: true,
    worktreeName: 'wt-b',
    branch: 'feat/wt-b',
    boundAt: 2,
  }
  const mainRepo = {
    name: 'repo',
    path: '/repo',
    repoRoot: '/repo',
    isWorktree: false,
    branch: 'main',
    boundAt: 3,
  }

  const groups = groupSessionsByProject([
    // Pipeline 1 in wt-a: p1-a -> p1-b -> p1-c (linear 1->1->1)
    item({ id: 'p1-a', title: '设计方案', updatedAt: 100, project: wtA }),
    item({ id: 'p1-b', title: '编码实现', updatedAt: 200, project: wtA, dependsOn: ['p1-a'] }),
    item({ id: 'p1-c', title: '测试验收', updatedAt: 300, project: wtA, dependsOn: ['p1-b'] }),
    // Pipeline 2 in wt-a: p2-x -> p2-y (separate component in the SAME worktree)
    item({ id: 'p2-x', title: '文档初稿', pipelineTitle: '文档发布流', updatedAt: 50, project: wtA }),
    item({ id: 'p2-y', title: '文档校对', updatedAt: 60, project: wtA, dependsOn: ['p2-x'] }),
    // Isolated agent in wt-a with cross-worktree dependency on wt-b -> edge ignored, stays standalone
    item({ id: 'solo-a', title: '独立调试', updatedAt: 40, project: wtA, dependsOn: ['wtb-1'] }),
    // Agent in wt-b depending on p1-a (cross-worktree) -> ignored, stays standalone in wt-b
    item({ id: 'wtb-1', title: '另一 worktree', updatedAt: 80, project: wtB, dependsOn: ['p1-a'] }),
    // Agent in main repo depending on p1-a (main vs linked worktree) -> ignored, stays standalone in main
    item({ id: 'main-1', title: '主仓助手', updatedAt: 90, project: mainRepo, dependsOn: ['p1-a'] }),
  ])

  assert.equal(groups.length, 1)
  const repo = groups[0]!
  assert.equal(countSidebarGroupSessions(repo), 8)
  // Main repo agent stayed standalone (no pipeline)
  assert.equal(repo.pipelines, undefined)
  assert.deepEqual(
    repo.sessions.map((s) => s.id),
    ['main-1'],
  )

  const wtGroupA = repo.worktrees?.find((w) => w.path === '/repo/.worktrees/wt-a')
  const wtGroupB = repo.worktrees?.find((w) => w.path === '/repo/.worktrees/wt-b')
  assert.ok(wtGroupA)
  assert.ok(wtGroupB)

  // wt-a has 2 independent pipelines + 1 standalone agent = 6 total
  assert.equal(countWorktreeGroupSessions(wtGroupA), 6)
  assert.deepEqual(
    wtGroupA.sessions.map((s) => s.id),
    ['solo-a'],
  )
  assert.equal(wtGroupA.pipelines?.length, 2)
  assert.equal(wtGroupA.pipelines?.[0]?.key, pipelineGroupKey('/repo/.worktrees/wt-a', 'p1-a'))
  assert.equal(wtGroupA.pipelines?.[0]?.label, '设计方案')
  assert.deepEqual(
    wtGroupA.pipelines?.[0]?.steps.map((s) => ({ id: s.session.id, layer: s.layer })),
    [
      { id: 'p1-a', layer: 1 },
      { id: 'p1-b', layer: 2 },
      { id: 'p1-c', layer: 3 },
    ],
  )
  assert.equal(wtGroupA.pipelines?.[1]?.key, pipelineGroupKey('/repo/.worktrees/wt-a', 'p2-x'))
  assert.equal(wtGroupA.pipelines?.[1]?.label, '文档发布流')
  assert.deepEqual(
    wtGroupA.pipelines?.[1]?.steps.map((s) => ({ id: s.session.id, layer: s.layer })),
    [
      { id: 'p2-x', layer: 1 },
      { id: 'p2-y', layer: 2 },
    ],
  )

  // wt-b cross-worktree edge was ignored, so wtb-1 stayed standalone with no pipeline
  assert.equal(wtGroupB.pipelines, undefined)
  assert.deepEqual(
    wtGroupB.sessions.map((s) => s.id),
    ['wtb-1'],
  )
})

test('topological layering handles 1->N fan-out, N->1 fan-in, diamond DAG, cycle detection, and defensive cycle breaking', () => {
  // Diamond: root -> (left, right) -> merge
  const diamond = buildWorktreePipelines(
    [
      { id: 'merge', title: '合并', dependsOn: ['left', 'right'], createdAt: 4 },
      { id: 'right', title: '右支', dependsOn: ['root'], createdAt: 3 },
      { id: 'left', title: '左支', dependsOn: ['root'], createdAt: 2 },
      { id: 'root', title: '起点', createdAt: 1 },
    ],
    '/wt',
  )
  assert.equal(diamond.pipelines.length, 1)
  assert.equal(diamond.pipelines[0]!.hadCycle, false)
  assert.deepEqual(
    diamond.pipelines[0]!.nodes.map((n) => ({ id: n.id, layer: n.layer, deps: n.dependsOn })),
    [
      { id: 'root', layer: 1, deps: [] },
      { id: 'left', layer: 2, deps: ['root'] },
      { id: 'right', layer: 2, deps: ['root'] },
      { id: 'merge', layer: 3, deps: ['left', 'right'] },
    ],
  )

  // Cycle detection: self-loop, 2-cycle, 3-cycle, valid edge
  const depsMap = new Map<string, string[]>([
    ['a', []],
    ['b', ['a']],
    ['c', ['b']],
  ])
  assert.ok(detectDependsOnCycle('a', ['a'], depsMap), 'self-loop rejected')
  assert.ok(detectDependsOnCycle('a', ['b'], depsMap), '2-cycle a->b->a rejected')
  assert.ok(detectDependsOnCycle('a', ['c'], depsMap), '3-cycle a->b->c->a rejected')
  assert.equal(detectDependsOnCycle('d', ['a', 'c'], depsMap), null, 'valid fan-in accepted')

  // Defensive cycle breaking in buildWorktreePipelines never infinite-loops
  const cyclic = buildWorktreePipelines(
    [
      { id: 'x', title: 'X', dependsOn: ['z'], createdAt: 1 },
      { id: 'y', title: 'Y', dependsOn: ['x'], createdAt: 2 },
      { id: 'z', title: 'Z', dependsOn: ['y'], createdAt: 3 },
    ],
    '/wt-cyc',
  )
  assert.equal(cyclic.pipelines.length, 1)
  assert.equal(cyclic.pipelines[0]!.hadCycle, true)
  assert.equal(cyclic.pipelines[0]!.nodes.length, 3)
  assert.deepEqual(
    cyclic.pipelines[0]!.nodes.map((n) => n.layer),
    [1, 2, 3],
  )
})

test('summarizePipelineProgress computes prereq counts and prevents blocked downstream from triggering error/working status', () => {
  const wt = {
    name: 'wt',
    path: '/repo/.worktrees/wt',
    repoRoot: '/repo',
    isWorktree: true,
    branch: 'race/demo/neon',
    boundAt: 1,
  }
  const groups = groupSessionsByProject([
    item({
      id: 'a1',
      title: '前端',
      project: wt,
      updatedAt: 10,
      lastTurnEndReason: 'complete',
    }),
    item({
      id: 'a2',
      title: '后端',
      project: wt,
      updatedAt: 20,
    }),
    item({
      id: 'merge',
      title: '联调验收',
      project: wt,
      updatedAt: 30,
      dependsOn: ['a1', 'a2'],
    }),
  ])

  // Coexists inside Racing group (repo -> race -> worktree -> pipeline)
  const race = groups[0]!.races![0]!
  assert.equal(countRaceGroupSessions(race), 3)
  const pipeline = race.worktrees[0]!.pipelines![0]!
  assert.ok(pipeline)

  // Even if blocked downstream `merge` somehow holds an error or working state, it must NOT escalate status!
  const prog = summarizePipelineProgress(pipeline, { a1: 'idle', a2: 'working', merge: 'error' })
  assert.equal(prog.completedCount, 1)
  assert.equal(prog.totalCount, 3)
  assert.equal(prog.status, 'working', 'blocked downstream error must not override upstream working')
  const mergeSt = prog.stepStatuses.get('merge')!
  assert.equal(mergeSt.blocked, true)
  assert.equal(mergeSt.prereqCompleted, 1)
  assert.equal(mergeSt.prereqTotal, 2)
  assert.equal(mergeSt.effectiveState, 'idle')

  // Race status aggregation also respects blocked downstream
  assert.equal(aggregateRaceGroupStatus(race, { a1: 'idle', a2: 'working', merge: 'error' }), 'working')
})
