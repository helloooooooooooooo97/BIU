import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  MAX_SPAWN_VISUAL_DEPTH,
  UNGROUPED_PROJECT_KEY,
  aggregateRaceGroupStatus,
  aggregateSessionsStatus,
  aggregateSpawnNodeDescendantsStatus,
  buildSessionSpawnTree,
  buildSidebarSections,
  collectSpawnAncestorIds,
  countRaceGroupSessions,
  countSidebarGroupSessions,
  countSidebarSectionSessions,
  countWorktreeGroupSessions,
  filterSidebarSessions,
  findSessionExpandKeys,
  flattenSessionSpawnTree,
  folderNameFromPath,
  groupSessionsByProject,
  mostRecentAgentId,
  parseRaceBranchTopic,
  pipelineGroupKey,
  raceGroupKey,
  resolveSessionWorktreeMeta,
  resolveSpawnParentId,
  spawnGroupKey,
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

test('buildSidebarSections lifts starred rows directly below the agents header while preserving them inside original project groups', () => {
  const sections = buildSidebarSections([
    item({ id: 'a', updatedAt: 2, pinned: true, project: { name: 'x', path: '/x', boundAt: 1 } }),
    item({ id: 'b', updatedAt: 9, project: { name: 'x', path: '/x', boundAt: 1 } }),
    item({ id: 'c', updatedAt: 5, pinned: true, project: { name: 'only-pinned', path: '/only-pinned', boundAt: 1 } }),
  ])
  assert.deepEqual(
    sections.map((section) => section.kind),
    ['project'],
  )
  assert.equal(sections[0]?.label, '代理')
  // Starred agents sit directly on section.sessions (ordered by recent activity)
  assert.deepEqual(
    sections[0]?.sessions?.map((row) => row.id),
    ['c', 'a'],
  )
  // Original project groups preserve starred agents in place so their spawn trees never become orphaned
  assert.deepEqual(
    sections[0]?.groups?.map((group) => group.key),
    ['/x', '/only-pinned'],
  )
  assert.deepEqual(
    sections[0]?.groups?.[0]?.sessions.map((row) => row.id),
    ['a', 'b'],
  )
  assert.deepEqual(
    sections[0]?.groups?.[1]?.sessions.map((row) => row.id),
    ['c'],
  )
  // Unique section count deduplicates agents appearing in both the top starred bar and project groups
  assert.equal(countSidebarSectionSessions(sections[0]!), 3)
})

test('buildSidebarSections returns a single agents section with no pinned list when nothing is pinned', () => {
  const sections = buildSidebarSections([item({ id: 'a', updatedAt: 2 })])
  assert.deepEqual(
    sections.map((section) => section.kind),
    ['project'],
  )
  assert.equal(sections[0]?.label, '代理')
  assert.equal(sections[0]?.sessions, undefined)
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

test('any worktree with same-worktree dependsOn merges disconnected chains into ONE unified DAG, while isolated worktrees stay plain', () => {
  const wtPipe = {
    name: 'pipeline-wt-a',
    path: '/repo/.worktrees/pipeline-wt-a',
    repoRoot: '/repo',
    isWorktree: true,
    worktreeName: 'pipeline-wt-a',
    branch: 'pipeline/wt-a',
    boundAt: 1,
  }
  const wtFeat = {
    name: 'feat-wt-b',
    path: '/repo/.worktrees/feat-wt-b',
    repoRoot: '/repo',
    isWorktree: true,
    worktreeName: 'feat-wt-b',
    branch: 'feat/wt-b',
    boundAt: 2,
  }
  const wtPlain = {
    name: 'feat-plain-solo',
    path: '/repo/.worktrees/feat-plain-solo',
    repoRoot: '/repo',
    isWorktree: true,
    worktreeName: 'feat-plain-solo',
    branch: 'feat/plain-solo',
    boundAt: 3,
  }
  const wtPipeEmpty = {
    name: 'pipeline-empty',
    path: '/repo/.worktrees/pipeline-empty',
    repoRoot: '/repo',
    isWorktree: true,
    worktreeName: 'pipeline-empty',
    branch: 'pipeline/empty',
    boundAt: 4,
  }
  const mainRepo = {
    name: 'repo',
    path: '/repo',
    repoRoot: '/repo',
    isWorktree: false,
    branch: 'main',
    boundAt: 5,
  }

  const groups = groupSessionsByProject([
    // Chain 1 in pipeline/wt-a: p1-a -> p1-b -> p1-c
    item({ id: 'p1-a', title: '设计方案', updatedAt: 100, project: wtPipe }),
    item({ id: 'p1-b', title: '编码实现', updatedAt: 200, project: wtPipe, dependsOn: ['p1-a'] }),
    item({ id: 'p1-c', title: '测试验收', updatedAt: 300, project: wtPipe, dependsOn: ['p1-b'] }),
    // Chain 2 in the SAME pipeline/wt-a: p2-x -> p2-y (must merge into the SAME single DAG, NOT split!)
    item({ id: 'p2-x', title: '文档初稿', pipelineTitle: '文档发布流', updatedAt: 50, project: wtPipe }),
    item({ id: 'p2-y', title: '文档校对', updatedAt: 60, project: wtPipe, dependsOn: ['p2-x'] }),
    // Isolated agent in pipeline/wt-a with cross-worktree dep -> edge ignored, stays standalone
    item({ id: 'solo-a', title: '独立调试', updatedAt: 40, project: wtPipe, dependsOn: ['wtb-1'] }),
    // Ordinary branch feat/wt-b WITH same-worktree dependsOn -> recognized as 1 unified pipeline!
    item({ id: 'wtb-1', title: '普通任务1', updatedAt: 80, project: wtFeat }),
    item({ id: 'wtb-2', title: '普通任务2', updatedAt: 85, project: wtFeat, dependsOn: ['wtb-1'] }),
    // Ordinary branch feat/plain-solo WITHOUT same-worktree dependsOn (only cross-worktree dep) -> stays plain worktree
    item({ id: 'plain-1', title: '独立任务1', updatedAt: 70, project: wtPlain }),
    item({ id: 'plain-2', title: '独立任务2', updatedAt: 75, project: wtPlain, dependsOn: ['wtb-1'] }),
    // pipeline/ branch without dependsOn yet -> preserves isPipeline visual flag, keeps session standalone
    item({ id: 'pe-1', title: '初始化中', updatedAt: 65, project: wtPipeEmpty }),
    // Main repo depending on p1-a -> stays standalone
    item({ id: 'main-1', title: '主仓助手', updatedAt: 90, project: mainRepo, dependsOn: ['p1-a'] }),
  ])

  assert.equal(groups.length, 1)
  const repo = groups[0]!
  assert.equal(countSidebarGroupSessions(repo), 12)
  assert.deepEqual(
    repo.sessions.map((s) => s.id),
    ['main-1'],
  )

  const wtGroupPipe = repo.worktrees?.find((w) => w.path === '/repo/.worktrees/pipeline-wt-a')
  const wtGroupFeat = repo.worktrees?.find((w) => w.path === '/repo/.worktrees/feat-wt-b')
  const wtGroupPlain = repo.worktrees?.find((w) => w.path === '/repo/.worktrees/feat-plain-solo')
  const wtGroupPipeEmpty = repo.worktrees?.find((w) => w.path === '/repo/.worktrees/pipeline-empty')
  assert.ok(wtGroupPipe)
  assert.ok(wtGroupFeat)
  assert.ok(wtGroupPlain)
  assert.ok(wtGroupPipeEmpty)

  // pipeline/wt-a has isPipeline=true, 1 unified DAG (5 steps across 2 parallel lanes) + 1 standalone = 6 total
  assert.equal(wtGroupPipe.isPipeline, true)
  assert.equal(countWorktreeGroupSessions(wtGroupPipe), 6)
  assert.deepEqual(
    wtGroupPipe.sessions.map((s) => s.id),
    ['solo-a'],
  )
  assert.ok(wtGroupPipe.pipeline)
  assert.equal(wtGroupPipe.pipeline.label, 'pipeline/wt-a')
  assert.equal(wtGroupPipe.pipeline.steps.length, 5)
  const layersById = Object.fromEntries(wtGroupPipe.pipeline.steps.map((s) => [s.session.id, s.layer]))
  assert.deepEqual(layersById, {
    'p1-a': 1,
    'p2-x': 1,
    'p1-b': 2,
    'p2-y': 2,
    'p1-c': 3,
  })

  // feat/wt-b HAS same-worktree dependsOn -> promoted to 1 unified pipeline (no branch-name gate)
  assert.equal(wtGroupFeat.isPipeline, true)
  assert.ok(wtGroupFeat.pipeline)
  assert.equal(wtGroupFeat.pipeline.label, 'feat/wt-b')
  assert.deepEqual(
    wtGroupFeat.pipeline.steps.map((s) => ({ id: s.session.id, layer: s.layer })),
    [
      { id: 'wtb-1', layer: 1 },
      { id: 'wtb-2', layer: 2 },
    ],
  )
  assert.deepEqual(wtGroupFeat.sessions, [])
  assert.equal(wtGroupFeat.pipelineLoop, undefined)

  // feat/plain-solo has NO same-worktree dependsOn or loopRunId -> stays plain worktree
  assert.equal(wtGroupPlain.isPipeline, undefined)
  assert.equal(wtGroupPlain.pipeline, undefined)
  assert.equal(wtGroupPlain.pipelineLoop, undefined)
  assert.deepEqual(
    wtGroupPlain.sessions.map((s) => s.id),
    ['plain-2', 'plain-1'],
  )

  // pipeline/empty has no dependsOn/loopRunId yet -> preserves isPipeline visual marker with standalone session
  assert.equal(wtGroupPipeEmpty.isPipeline, true)
  assert.equal(wtGroupPipeEmpty.pipeline, undefined)
  assert.equal(wtGroupPipeEmpty.pipelineLoop, undefined)
  assert.deepEqual(
    wtGroupPipeEmpty.sessions.map((s) => s.id),
    ['pe-1'],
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
    name: 'pipeline-demo',
    path: '/repo/.worktrees/pipeline-demo',
    repoRoot: '/repo',
    isWorktree: true,
    branch: 'pipeline/demo',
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

  const wtGroup = groups[0]!.worktrees![0]!
  assert.equal(wtGroup.isPipeline, true)
  assert.equal(countWorktreeGroupSessions(wtGroup), 3)
  const pipeline = wtGroup.pipeline!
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
})

test('loop sessions group into 1 authoritative pipelineLoop sorted descending on both pipeline/ and feat/* branches, while plain branches without loopRunId stay plain', () => {
  const wtPipeLoop = {
    name: 'pipeline-dag-loop',
    path: '/repo/.worktrees/pipeline-dag-loop',
    repoRoot: '/repo',
    isWorktree: true,
    branch: 'pipeline/dag-loop',
    boundAt: 1,
  }
  const wtFeatLoop = {
    name: 'feat-loop',
    path: '/repo/.worktrees/feat-loop',
    repoRoot: '/repo',
    isWorktree: true,
    branch: 'feat/agent-templates',
    boundAt: 2,
  }
  const wtPlain = {
    name: 'feat-plain',
    path: '/repo/.worktrees/feat-plain',
    repoRoot: '/repo',
    isWorktree: true,
    branch: 'feat/plain',
    boundAt: 3,
  }
  const loopMeta = {
    loopRunId: 'loop-1',
    iteration: 2,
    maxIterations: 5,
    loopMode: 'auto' as const,
    status: 'running' as const,
    currentIteration: 2,
  }

  const groups = groupSessionsByProject([
    item({ id: 'r1-a', title: '规划', project: wtPipeLoop, updatedAt: 10, loopRunId: 'loop-1', loopIteration: 1, loopMeta: { ...loopMeta, iteration: 1 }, lastTurnEndReason: 'complete' }),
    item({ id: 'r1-b', title: '编码', project: wtPipeLoop, updatedAt: 20, dependsOn: ['r1-a'], loopRunId: 'loop-1', loopIteration: 1, loopMeta: { ...loopMeta, iteration: 1 }, lastTurnEndReason: 'complete' }),
    item({ id: 'r2-a', title: '规划', project: wtPipeLoop, updatedAt: 30, loopRunId: 'loop-1', loopIteration: 2, loopMeta, lastTurnEndReason: 'complete' }),
    item({ id: 'r2-b', title: '编码', project: wtPipeLoop, updatedAt: 40, dependsOn: ['r2-a'], loopRunId: 'loop-1', loopIteration: 2, loopMeta }),
    // Ordinary feat/* branch carrying loopRunId groups into its own pipelineLoop too
    item({ id: 'fl-1', title: '分析', project: wtFeatLoop, updatedAt: 50, loopRunId: 'loop-x', loopIteration: 1, lastTurnEndReason: 'complete' }),
    item({ id: 'fl-2', title: '实现', project: wtFeatLoop, updatedAt: 55, dependsOn: ['fl-1'], loopRunId: 'loop-x', loopIteration: 1 }),
    // Plain branch with no dependsOn / no loopRunId stays plain
    item({ id: 'f1', title: '普通', project: wtPlain, updatedAt: 60 }),
  ])

  const repo = groups[0]!
  assert.equal(countSidebarGroupSessions(repo), 7)
  const pipeWt = repo.worktrees!.find((w) => w.branch === 'pipeline/dag-loop')!
  assert.equal(pipeWt.isPipeline, true)
  assert.equal(pipeWt.pipeline, undefined)
  assert.ok(pipeWt.pipelineLoop)
  assert.equal(pipeWt.pipelineLoop.label, 'pipeline/dag-loop')
  assert.equal(pipeWt.pipelineLoop.iterations.length, 2)
  assert.deepEqual(
    pipeWt.pipelineLoop.iterations.map((it) => ({ iter: it.iteration, latest: it.isLatest, ids: it.steps.map((s) => s.session.id) })),
    [
      { iter: 2, latest: true, ids: ['r2-a', 'r2-b'] },
      { iter: 1, latest: false, ids: ['r1-a', 'r1-b'] },
    ],
  )
  assert.equal(countWorktreeGroupSessions(pipeWt), 4)

  const featLoopWt = repo.worktrees!.find((w) => w.branch === 'feat/agent-templates')!
  assert.equal(featLoopWt.isPipeline, true)
  assert.equal(featLoopWt.pipeline, undefined)
  assert.ok(featLoopWt.pipelineLoop)
  assert.equal(featLoopWt.pipelineLoop.label, 'feat/agent-templates')
  assert.deepEqual(
    featLoopWt.pipelineLoop.iterations.map((it) => ({ iter: it.iteration, latest: it.isLatest, ids: it.steps.map((s) => s.session.id) })),
    [{ iter: 1, latest: true, ids: ['fl-1', 'fl-2'] }],
  )
  assert.equal(countWorktreeGroupSessions(featLoopWt), 2)

  const plainWt = repo.worktrees!.find((w) => w.branch === 'feat/plain')!
  assert.equal(plainWt.isPipeline, undefined)
  assert.equal(plainWt.pipeline, undefined)
  assert.equal(plainWt.pipelineLoop, undefined)
  assert.deepEqual(plainWt.sessions.map((s) => s.id), ['f1'])
})

test('race/<topic>/<variant> worktrees orthogonally support inner pipeline, inner Loop, and plain isolated variants', () => {
  const wtRacePipe = {
    name: 'race-ui-alpha',
    path: '/repo/.worktrees/race-ui-alpha',
    repoRoot: '/repo',
    isWorktree: true,
    worktreeName: 'race-ui-alpha',
    branch: 'race/ui/alpha',
    boundAt: 1,
  }
  const wtRaceLoop = {
    name: 'race-ui-beta',
    path: '/repo/.worktrees/race-ui-beta',
    repoRoot: '/repo',
    isWorktree: true,
    worktreeName: 'race-ui-beta',
    branch: 'race/ui/beta',
    boundAt: 2,
  }
  const wtRacePlain = {
    name: 'race-ui-gamma',
    path: '/repo/.worktrees/race-ui-gamma',
    repoRoot: '/repo',
    isWorktree: true,
    worktreeName: 'race-ui-gamma',
    branch: 'race/ui/gamma',
    boundAt: 3,
  }
  const loopMeta = {
    loopRunId: 'race-loop-1',
    iteration: 2,
    maxIterations: 4,
    loopMode: 'auto' as const,
    status: 'running' as const,
    currentIteration: 2,
  }

  const groups = groupSessionsByProject([
    // race/ui/alpha: 3-step pipeline + 1 standalone
    item({ id: 'ra-1', title: '设计', project: wtRacePipe, updatedAt: 10, lastTurnEndReason: 'complete' }),
    item({ id: 'ra-2', title: '编码', project: wtRacePipe, updatedAt: 20, dependsOn: ['ra-1'] }),
    item({ id: 'ra-3', title: '验证', project: wtRacePipe, updatedAt: 30, dependsOn: ['ra-2'] }),
    item({ id: 'ra-solo', title: '旁路笔记', project: wtRacePipe, updatedAt: 15 }),
    // race/ui/beta: 2-round Loop
    item({ id: 'rb-r1-1', title: '规划R1', project: wtRaceLoop, updatedAt: 40, loopRunId: 'race-loop-1', loopIteration: 1, loopMeta: { ...loopMeta, iteration: 1 }, lastTurnEndReason: 'complete' }),
    item({ id: 'rb-r1-2', title: '编码R1', project: wtRaceLoop, updatedAt: 45, dependsOn: ['rb-r1-1'], loopRunId: 'race-loop-1', loopIteration: 1, loopMeta: { ...loopMeta, iteration: 1 }, lastTurnEndReason: 'complete' }),
    item({ id: 'rb-r2-1', title: '规划R2', project: wtRaceLoop, updatedAt: 50, loopRunId: 'race-loop-1', loopIteration: 2, loopMeta, lastTurnEndReason: 'complete' }),
    item({ id: 'rb-r2-2', title: '编码R2', project: wtRaceLoop, updatedAt: 55, dependsOn: ['rb-r2-1'], loopRunId: 'race-loop-1', loopIteration: 2, loopMeta }),
    // race/ui/gamma: plain isolated agents
    item({ id: 'rg-1', title: '单兵方案', project: wtRacePlain, updatedAt: 25 }),
  ])

  assert.equal(groups.length, 1)
  const repo = groups[0]!
  assert.equal(repo.worktrees, undefined)
  assert.equal(repo.races?.length, 1)
  const race = repo.races![0]!
  assert.equal(race.topic, 'ui')
  assert.equal(countRaceGroupSessions(race), 9)
  assert.equal(countSidebarGroupSessions(repo), 9)

  const alpha = race.worktrees.find((w) => w.branch === 'race/ui/alpha')!
  assert.equal(alpha.isPipeline, true)
  assert.ok(alpha.pipeline)
  assert.equal(alpha.pipeline.label, 'race/ui/alpha')
  assert.deepEqual(
    alpha.pipeline.steps.map((s) => ({ id: s.session.id, layer: s.layer })),
    [
      { id: 'ra-1', layer: 1 },
      { id: 'ra-2', layer: 2 },
      { id: 'ra-3', layer: 3 },
    ],
  )
  assert.deepEqual(alpha.sessions.map((s) => s.id), ['ra-solo'])

  const beta = race.worktrees.find((w) => w.branch === 'race/ui/beta')!
  assert.equal(beta.isPipeline, true)
  assert.equal(beta.pipeline, undefined)
  assert.ok(beta.pipelineLoop)
  assert.equal(beta.pipelineLoop.label, 'race/ui/beta')
  assert.deepEqual(
    beta.pipelineLoop.iterations.map((it) => ({ iter: it.iteration, latest: it.isLatest, ids: it.steps.map((s) => s.session.id) })),
    [
      { iter: 2, latest: true, ids: ['rb-r2-1', 'rb-r2-2'] },
      { iter: 1, latest: false, ids: ['rb-r1-1', 'rb-r1-2'] },
    ],
  )

  const gamma = race.worktrees.find((w) => w.branch === 'race/ui/gamma')!
  assert.equal(gamma.isPipeline, undefined)
  assert.equal(gamma.pipeline, undefined)
  assert.equal(gamma.pipelineLoop, undefined)
  assert.deepEqual(gamma.sessions.map((s) => s.id), ['rg-1'])

  // Race status aggregation respects blocked downstream inside alpha and latest loop iteration inside beta
  assert.equal(
    aggregateRaceGroupStatus(race, {
      'ra-1': 'idle',
      'ra-2': 'working',
      'ra-3': 'error', // blocked by ra-2 -> must NOT escalate race to error
      'rb-r2-1': 'idle',
      'rb-r2-2': 'review',
      'rg-1': 'idle',
    }),
    'working',
  )
})

test('filterSidebarSessions keeps pinned agents visible across all status, starred, and quick filters, and filters them once unpinned', () => {
  const sessions: SessionListItem[] = [
    item({ id: 'pin-idle', title: '置顶空闲', pinned: true, updatedAt: 10 }),
    item({ id: 'pin-work', title: '置顶运行', pinned: true, updatedAt: 20 }),
    item({ id: 'reg-work', title: '普通运行', pinned: false, updatedAt: 30 }),
    item({ id: 'reg-wait', title: '普通待确认', pinned: false, updatedAt: 40 }),
    item({ id: 'reg-idle', title: '普通空闲', pinned: false, updatedAt: 50 }),
  ]
  const states = {
    'pin-idle': 'idle',
    'pin-work': 'working',
    'reg-work': 'working',
    'reg-wait': 'waiting',
    'reg-idle': 'idle',
  } as const

  // status: busy -> keeps pinned idle + working/waiting
  assert.deepEqual(
    filterSidebarSessions(sessions, states, { status: 'busy' }).map((s) => s.id),
    ['pin-idle', 'pin-work', 'reg-work', 'reg-wait'],
  )

  // status: nonIdle -> keeps pinned idle + non-idle
  assert.deepEqual(
    filterSidebarSessions(sessions, states, { status: 'nonIdle' }).map((s) => s.id),
    ['pin-idle', 'pin-work', 'reg-work', 'reg-wait'],
  )

  // status: idle -> keeps pinned working + idle
  assert.deepEqual(
    filterSidebarSessions(sessions, states, { status: 'idle' }).map((s) => s.id),
    ['pin-idle', 'pin-work', 'reg-idle'],
  )

  // starred: starred + status: busy -> both pinned agents stay visible regardless of idle state
  assert.deepEqual(
    filterSidebarSessions(sessions, states, { status: 'busy', starred: 'starred' }).map((s) => s.id),
    ['pin-idle', 'pin-work'],
  )

  // quickFilter: working -> keeps pinned idle + working
  assert.deepEqual(
    filterSidebarSessions(sessions, states, { quickFilter: 'working' }).map((s) => s.id),
    ['pin-idle', 'pin-work', 'reg-work'],
  )

  // quickFilter: attention -> keeps pinned idle/working + waiting/error/review
  assert.deepEqual(
    filterSidebarSessions(sessions, states, { quickFilter: 'attention' }).map((s) => s.id),
    ['pin-idle', 'pin-work', 'reg-wait'],
  )

  // Once unpinned, pin-idle is governed by the active filter again
  const afterUnpin = sessions.map((s) => (s.id === 'pin-idle' ? { ...s, pinned: false } : s))
  assert.deepEqual(
    filterSidebarSessions(afterUnpin, states, { status: 'busy' }).map((s) => s.id),
    ['pin-work', 'reg-work', 'reg-wait'],
  )
  assert.deepEqual(
    filterSidebarSessions(afterUnpin, states, { quickFilter: 'attention' }).map((s) => s.id),
    ['pin-work', 'reg-wait'],
  )
  assert.deepEqual(
    filterSidebarSessions(afterUnpin, states, { starred: 'starred' }).map((s) => s.id),
    ['pin-work'],
  )
})

test('groupSessionsByProject propagates worktree delivery status, targetBranch, aheadCount, and repoRoot', async () => {
  const { sessionsEqual } = await import('./session-state-helpers.ts')
  const baseSessions: SessionListItem[] = [
    {
      id: 'wt-s1',
      title: 'First agent in unmerged worktree',
      eventCount: 1,
      updatedAt: 200,
      project: {
        name: 'feat-merge',
        path: '/Users/me/biu/.worktrees/feat-merge',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'feat-merge',
        branch: 'feat/merge-status',
        boundAt: 1,
      },
    },
    {
      id: 'wt-s2',
      title: 'Second agent carries live status',
      eventCount: 2,
      updatedAt: 300,
      project: {
        name: 'feat-merge',
        path: '/Users/me/biu/.worktrees/feat-merge',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'feat-merge',
        branch: 'feat/merge-status',
        worktreeStatus: 'unmerged',
        targetBranch: 'origin/main',
        aheadCount: 3,
        boundAt: 2,
      },
    },
    {
      id: 'wt-merged',
      title: 'Merged worktree agent',
      eventCount: 1,
      updatedAt: 150,
      project: {
        name: 'fix-done',
        path: '/Users/me/biu/.worktrees/fix-done',
        repoRoot: '/Users/me/biu',
        isWorktree: true,
        worktreeName: 'fix-done',
        branch: 'fix/done',
        worktreeStatus: 'merged',
        targetBranch: 'origin/main',
        boundAt: 3,
      },
    },
  ]

  const groups = groupSessionsByProject(baseSessions)
  assert.equal(groups.length, 1)
  const wts = groups[0]!.worktrees!
  assert.equal(wts.length, 2)

  const unmergedWt = wts.find((w) => w.branch === 'feat/merge-status')!
  assert.equal(unmergedWt.repoRoot, '/Users/me/biu')
  assert.equal(unmergedWt.worktreeStatus, 'unmerged')
  assert.equal(unmergedWt.targetBranch, 'origin/main')
  assert.equal(unmergedWt.aheadCount, 3)

  const mergedWt = wts.find((w) => w.branch === 'fix/done')!
  assert.equal(mergedWt.worktreeStatus, 'merged')
  assert.equal(mergedWt.targetBranch, 'origin/main')
  assert.equal(mergedWt.aheadCount, undefined)

  // sessionsEqual detects changes to worktreeStatus / targetBranch / aheadCount
  const changed = baseSessions.map((item) =>
    item.id === 'wt-s2'
      ? { ...item, project: { ...item.project!, worktreeStatus: 'merged' as const, aheadCount: undefined } }
      : item,
  )
  assert.equal(sessionsEqual(baseSessions, changed), false)
})

test('buildSessionSpawnTree nests single and multi-level spawned children, caps visual depth, and falls back when parent is missing', () => {
  const sessions: SessionListItem[] = [
    item({ id: 'root', title: 'Root', updatedAt: 10 }),
    item({
      id: 'c1',
      title: 'Child 1',
      updatedAt: 20,
      createdByAgent: { kind: 'agent', agentId: 'root', name: 'Root' },
    }),
    item({ id: 'c2', title: 'Child 2', updatedAt: 30, spawnedBy: 'c1' }),
    item({ id: 'c3', title: 'Child 3', updatedAt: 40, spawnedBy: 'c2' }),
    item({ id: 'c4', title: 'Child 4', updatedAt: 50, spawnedBy: 'c3' }),
    item({ id: 'c5', title: 'Child 5', updatedAt: 60, spawnedBy: 'c4' }),
    item({
      id: 'orphan',
      title: 'Orphan',
      updatedAt: 25,
      createdByAgent: { kind: 'agent', agentId: 'deleted-parent', name: 'Gone' },
    }),
  ]

  const tree = buildSessionSpawnTree(sessions)
  assert.deepEqual(
    tree.map((n) => n.session.id),
    ['root', 'orphan'],
    'root bubbles above orphan because its spawned descendant c5 is newer (60 > 25)',
  )
  assert.equal(tree[0]!.descendantCount, 5)
  assert.equal(tree[0]!.depth, 0)
  assert.equal(tree[0]!.visualDepth, 0)

  const flat = flattenSessionSpawnTree(tree)
  assert.deepEqual(
    flat.map((r) => ({ id: r.node.session.id, depth: r.node.depth, visualDepth: r.node.visualDepth })),
    [
      { id: 'root', depth: 0, visualDepth: 0 },
      { id: 'c1', depth: 1, visualDepth: 1 },
      { id: 'c2', depth: 2, visualDepth: 2 },
      { id: 'c3', depth: 3, visualDepth: 3 },
      { id: 'c4', depth: 4, visualDepth: MAX_SPAWN_VISUAL_DEPTH },
      { id: 'c5', depth: 5, visualDepth: MAX_SPAWN_VISUAL_DEPTH },
      { id: 'orphan', depth: 0, visualDepth: 0 },
    ],
  )
  assert.deepEqual(collectSpawnAncestorIds(tree, 'c3'), ['root', 'c1', 'c2'])

  // Collapsing c1 hides c2..c5 from flattened output
  const collapsed = flattenSessionSpawnTree(tree, { [spawnGroupKey('c1')]: true })
  assert.deepEqual(
    collapsed.map((r) => r.node.session.id),
    ['root', 'c1', 'orphan'],
  )
})

test('buildSessionSpawnTree breaks self-loops, mutual cycles, and lasso cycles without dropping sessions', () => {
  const selfLoop = item({ id: 'self', spawnedBy: 'self', updatedAt: 100 })
  assert.equal(resolveSpawnParentId(selfLoop), undefined)

  const cyclicSessions: SessionListItem[] = [
    selfLoop,
    item({ id: 'a', spawnedBy: 'b', updatedAt: 50 }),
    item({ id: 'b', spawnedBy: 'a', updatedAt: 40 }),
    item({ id: 'x', spawnedBy: 'y', updatedAt: 30 }),
    item({ id: 'y', spawnedBy: 'z', updatedAt: 20 }),
    item({ id: 'z', spawnedBy: 'x', updatedAt: 10 }),
    item({ id: 'tail', spawnedBy: 'y', updatedAt: 5 }),
  ]

  const tree = buildSessionSpawnTree(cyclicSessions)
  const flatIds = flattenSessionSpawnTree(tree).map((r) => r.node.session.id)
  assert.equal(flatIds.length, cyclicSessions.length, 'every cyclic node must appear exactly once')
  assert.deepEqual(new Set(flatIds), new Set(cyclicSessions.map((s) => s.id)))
})

test('groupSessionsByProject preserves full worktree, pipeline, and race groups and attaches spawned subgroups under their visible parent', () => {
  const mainProj = { name: 'biu', path: '/repo/biu', repoRoot: '/repo/biu', isWorktree: false, branch: 'main', boundAt: 1 }
  const wtChildOnly = {
    name: 'feat-indent',
    path: '/repo/biu/.worktrees/feat-indent',
    repoRoot: '/repo/biu',
    isWorktree: true,
    worktreeName: 'feat-indent',
    branch: 'feat/sidebar-indent',
    worktreeStatus: 'unmerged' as const,
    targetBranch: 'origin/main',
    aheadCount: 2,
    boundAt: 2,
  }
  const wtNested = {
    name: 'feat-sub',
    path: '/repo/biu/.worktrees/feat-sub',
    repoRoot: '/repo/biu',
    isWorktree: true,
    worktreeName: 'feat-sub',
    branch: 'feat/sub-task',
    boundAt: 3,
  }
  const wtManual = {
    name: 'feat-manual',
    path: '/repo/biu/.worktrees/feat-manual',
    repoRoot: '/repo/biu',
    isWorktree: true,
    worktreeName: 'feat-manual',
    branch: 'feat/manual',
    boundAt: 4,
  }
  const wtOrphan = {
    name: 'fix-orphan',
    path: '/repo/biu/.worktrees/fix-orphan',
    repoRoot: '/repo/biu',
    isWorktree: true,
    worktreeName: 'fix-orphan',
    branch: 'fix/orphan',
    boundAt: 5,
  }
  const wtRaceA = {
    name: 'race-ui-a',
    path: '/repo/biu/.worktrees/race-ui-a',
    repoRoot: '/repo/biu',
    isWorktree: true,
    worktreeName: 'race-ui-a',
    branch: 'race/ui/a',
    boundAt: 6,
  }
  const wtRaceB = {
    name: 'race-ui-b',
    path: '/repo/biu/.worktrees/race-ui-b',
    repoRoot: '/repo/biu',
    isWorktree: true,
    worktreeName: 'race-ui-b',
    branch: 'race/ui/b',
    boundAt: 7,
  }
  const wtPipe = {
    name: 'pipe-ci',
    path: '/repo/biu/.worktrees/pipe-ci',
    repoRoot: '/repo/biu',
    isWorktree: true,
    worktreeName: 'pipe-ci',
    branch: 'pipeline/ci',
    boundAt: 8,
  }

  const sessions: SessionListItem[] = [
    item({ id: 'lead', title: 'Lead', project: mainProj, updatedAt: 10 }),
    item({ id: 'same-dir-child', title: 'Same Dir Child', project: mainProj, spawnedBy: 'lead', updatedAt: 25 }),
    item({ id: 'child-wt', title: 'Child WT', project: wtChildOnly, spawnedBy: 'lead', updatedAt: 50 }),
    item({ id: 'grand-wt', title: 'Grand WT', project: wtNested, spawnedBy: 'child-wt', updatedAt: 60 }),
    item({ id: 'human-manual', title: 'Human Manual', project: wtManual, updatedAt: 35 }),
    item({ id: 'orphan-wt', title: 'Orphan WT', project: wtOrphan, spawnedBy: 'missing-parent', updatedAt: 20 }),
    item({ id: 'race-a', title: 'Race A', project: wtRaceA, spawnedBy: 'lead', updatedAt: 45 }),
    item({ id: 'race-b', title: 'Race B', project: wtRaceB, spawnedBy: 'lead', updatedAt: 46 }),
    item({ id: 'pipe-1', title: 'Pipe 1', project: wtPipe, spawnedBy: 'lead', updatedAt: 30 }),
    item({ id: 'pipe-2', title: 'Pipe 2', project: wtPipe, dependsOn: ['pipe-1'], spawnedBy: 'lead', updatedAt: 32 }),
    item({ id: 'pipe-3', title: 'Pipe 3', project: wtPipe, dependsOn: ['pipe-2'], spawnedBy: 'lead', updatedAt: 34 }),
  ]

  const groups = groupSessionsByProject(sessions)
  assert.equal(groups.length, 1)
  const biu = groups[0]!
  assert.equal(countSidebarGroupSessions(biu), sessions.length, 'total count must match without duplication')

  // Only main-repo sessions stay in biu.sessions (worktree sessions are never stripped out of their worktree groups)
  assert.deepEqual(
    new Set(biu.sessions.map((s) => s.id)),
    new Set(['lead', 'same-dir-child']),
  )

  // Spawned worktrees & race groups stay intact and attach beneath their visible parent agent
  assert.deepEqual(
    biu.spawnedWorktreesByParent?.lead?.map((wt) => ({
      branch: wt.branch,
      status: wt.worktreeStatus,
      ahead: wt.aheadCount,
      standalone: wt.sessions.map((s) => s.id),
      pipeline: wt.pipeline?.steps.map((s) => s.session.id),
    })),
    [
      { branch: 'feat/sidebar-indent', status: 'unmerged', ahead: 2, standalone: ['child-wt'], pipeline: undefined },
      { branch: 'pipeline/ci', status: undefined, ahead: undefined, standalone: [], pipeline: ['pipe-1', 'pipe-2', 'pipe-3'] },
    ],
  )
  assert.deepEqual(
    biu.spawnedWorktreesByParent?.['child-wt']?.map((wt) => ({
      branch: wt.branch,
      standalone: wt.sessions.map((s) => s.id),
    })),
    [{ branch: 'feat/sub-task', standalone: ['grand-wt'] }],
  )
  assert.deepEqual(
    biu.spawnedRacesByParent?.lead?.map((r) => ({
      topic: r.topic,
      branches: r.worktrees.map((w) => w.branch),
    })),
    [{ topic: 'ui', branches: ['race/ui/b', 'race/ui/a'] }],
  )

  // Unowned / orphaned worktrees stay at repository top-level
  assert.deepEqual(
    biu.worktrees?.map((wt) => wt.branch),
    ['feat/manual', 'fix/orphan'],
  )
  assert.equal(biu.races, undefined)

  // Spawn tree builds descendant counts and aggregated status across direct children + attached worktrees/races
  const spawnTree = buildSessionSpawnTree(biu.sessions, {
    spawnedWorktreesByParent: biu.spawnedWorktreesByParent,
    spawnedRacesByParent: biu.spawnedRacesByParent,
  })
  assert.equal(spawnTree.length, 1)
  const leadNode = spawnTree[0]!
  assert.equal(leadNode.session.id, 'lead')
  assert.equal(leadNode.descendantCount, 8) // same-dir-child + child-wt + grand-wt + race-a + race-b + pipe-1..3
  assert.equal(
    aggregateSpawnNodeDescendantsStatus(
      leadNode,
      { 'grand-wt': 'working' },
      undefined,
      biu.spawnedWorktreesByParent,
      biu.spawnedRacesByParent,
    ),
    'working',
  )

  // findSessionExpandKeys resolves full expansion chain for nested worktree-under-worktree and pipeline steps
  const sections = buildSidebarSections(sessions)
  assert.deepEqual(findSessionExpandKeys(sections, 'grand-wt'), {
    expandKeys: [
      '/repo/biu',
      spawnGroupKey('lead'),
      worktreeGroupKey('/repo/biu', '/repo/biu/.worktrees/feat-indent'),
      spawnGroupKey('child-wt'),
      worktreeGroupKey('/repo/biu', '/repo/biu/.worktrees/feat-sub'),
    ],
    iterKeys: [],
  })
  assert.deepEqual(findSessionExpandKeys(sections, 'pipe-3'), {
    expandKeys: [
      '/repo/biu',
      spawnGroupKey('lead'),
      worktreeGroupKey('/repo/biu', '/repo/biu/.worktrees/pipe-ci'),
    ],
    iterKeys: [],
  })

  // Cycle protection across worktrees: cyclic worktrees stay at repo top-level without vanishing
  const cycA = { name: 'cyc-a', path: '/repo/c/.worktrees/cyc-a', repoRoot: '/repo/c', isWorktree: true, branch: 'feat/cyc-a', boundAt: 1 }
  const cycB = { name: 'cyc-b', path: '/repo/c/.worktrees/cyc-b', repoRoot: '/repo/c', isWorktree: true, branch: 'feat/cyc-b', boundAt: 2 }
  const cyclicGroups = groupSessionsByProject([
    item({ id: 'ca', project: cycA, spawnedBy: 'cb', updatedAt: 20 }),
    item({ id: 'cb', project: cycB, spawnedBy: 'ca', updatedAt: 10 }),
  ])
  assert.equal(countSidebarGroupSessions(cyclicGroups[0]!), 2)
  assert.equal(cyclicGroups[0]!.worktrees?.length, 1, 'one worktree breaks the cycle and anchors at top level')
})

test('groupSessionsByProject keeps worktree delivery status across sibling sessions even if one lacks it', () => {
  const groups = groupSessionsByProject([
    item({
      id: 'wt-selected',
      updatedAt: 20,
      project: {
        name: 'feat-dot',
        path: '/repo/biu/.worktrees/feat-dot',
        repoRoot: '/repo/biu',
        isWorktree: true,
        worktreeName: 'feat-dot',
        branch: 'feat/dot',
        boundAt: 1,
      },
    }),
    item({
      id: 'wt-sibling',
      updatedAt: 10,
      project: {
        name: 'feat-dot',
        path: '/repo/biu/.worktrees/feat-dot',
        repoRoot: '/repo/biu',
        isWorktree: true,
        worktreeName: 'feat-dot',
        branch: 'feat/dot',
        boundAt: 1,
        worktreeStatus: 'dirty',
        targetBranch: 'origin/main',
      },
    }),
  ])
  const wt = groups[0]?.worktrees?.[0]
  assert.equal(wt?.worktreeStatus, 'dirty')
  assert.equal(wt?.targetBranch, 'origin/main')
})

test('groupSessionsByProject does not leak stale aheadCount from an unmerged sibling onto a merged worktree', () => {
  const groups = groupSessionsByProject([
    item({
      id: 'wt-merged',
      updatedAt: 20,
      project: {
        name: 'feat-dot',
        path: '/repo/biu/.worktrees/feat-dot',
        repoRoot: '/repo/biu',
        isWorktree: true,
        worktreeName: 'feat-dot',
        branch: 'feat/dot',
        boundAt: 1,
        worktreeStatus: 'merged',
        targetBranch: 'origin/main',
      },
    }),
    item({
      id: 'wt-stale-unmerged',
      updatedAt: 10,
      project: {
        name: 'feat-dot',
        path: '/repo/biu/.worktrees/feat-dot',
        repoRoot: '/repo/biu',
        isWorktree: true,
        worktreeName: 'feat-dot',
        branch: 'feat/dot',
        boundAt: 1,
        worktreeStatus: 'unmerged',
        targetBranch: 'origin/main',
        aheadCount: 3,
      },
    }),
  ])
  const wt = groups[0]?.worktrees?.[0]
  assert.equal(wt?.worktreeStatus, 'merged')
  assert.equal(wt?.targetBranch, 'origin/main')
  assert.equal(wt?.aheadCount, undefined)
})
