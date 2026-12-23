import { readStorageString } from '@biu/web-client/client-storage'
import {
  buildSessionSpawnTree,
  countRaceGroupSessions,
  countSidebarGroupSessions,
  countWorktreeGroupSessions,
  resolveSpawnParentId,
  spawnGroupKey,
  type SessionListItem,
  type SessionPipelineLoopGroup,
  type SessionPipelineLoopIteration,
  type SessionPipelineStep,
  type SessionRaceGroup,
  type SessionSidebarGroup,
  type SessionSpawnTreeNode,
  type SessionWorktreeGroup,
  type SidebarSection,
} from '@biu/web-session-view'

/** Rollback flag key in client storage (set to `'0'` to disable unified flat virtualization). */
export const FLAT_SIDEBAR_STORAGE_KEY = 'biu:perf:flatSidebar'
/** Above this total visible row count in a section, render the entire tree in one flat virtualizer. */
export const FLAT_SIDEBAR_VIRTUAL_THRESHOLD = 40
export const FLAT_SIDEBAR_OVERSCAN = 6
export const FLAT_SIDEBAR_ROW_PX = 33
export const FLAT_SIDEBAR_GROUP_HEAD_PX = 32

export function isFlatSidebarVirtualizationEnabled(): boolean {
  return readStorageString(FLAT_SIDEBAR_STORAGE_KEY) !== '0'
}

export function isFlatSidebarForced(): boolean {
  return readStorageString(FLAT_SIDEBAR_STORAGE_KEY) === 'force'
}

type FlatSidebarGuideFields = {
  /** Ancestor `.sidebar-tree-branch.is-depth-{d}` guide depths (rendered when `.has-tree-guides` is on). */
  treeGuideDepths?: readonly number[]
  /** Ancestor `.sidebar-spawn-branch.is-spawn-guide-{d}` guide depths (always rendered for spawn trees). */
  spawnGuideDepths?: readonly number[]
}

export type FlatSidebarNode = FlatSidebarGuideFields &
  (
    | {
        kind: 'group-header'
        key: string
        depth: 0
        section: SidebarSection
        group: SessionSidebarGroup
        collapsed: boolean
        isTimeGroup: boolean
        totalCount: number
      }
    | {
        kind: 'race-header'
        key: string
        depth: number
        section: SidebarSection
        race: SessionRaceGroup
        collapsed: boolean
        totalCount: number
      }
    | {
        kind: 'worktree-header'
        key: string
        depth: number
        section: SidebarSection
        worktree: SessionWorktreeGroup
        collapsed: boolean
        totalCount: number
      }
    | {
        kind: 'pipeline-header'
        key: string
        depth: number
        section: SidebarSection
        worktree: SessionWorktreeGroup
        collapsed: boolean
        totalCount: number
      }
    | {
        kind: 'pipeline-loop-iter-header'
        key: string
        depth: number
        section: SidebarSection
        worktree: SessionWorktreeGroup
        loop: SessionPipelineLoopGroup
        iteration: SessionPipelineLoopIteration
        collapsed: boolean
      }
    | {
        kind: 'session-row'
        key: string
        depth: number
        rowKey: string
        session: SessionListItem
        pinnedShortcut?: boolean
        baseDepth: number
        spawnNode?: SessionSpawnTreeNode
        spawnCollapsed?: boolean
        spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>
        spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>
      }
    | {
        kind: 'pipeline-step-row'
        key: string
        depth: number
        rowKey: string
        worktree: SessionWorktreeGroup
        loop?: SessionPipelineLoopGroup
        iteration?: SessionPipelineLoopIteration
        step: SessionPipelineStep
      }
    | {
        kind: 'load-more'
        key: string
        depth: number
        groupKey: string
        remainingCount: number
      }
  )

export interface FlattenSidebarSectionOptions {
  collapsedProjects: Readonly<Record<string, boolean>>
  sortMode: 'updated' | 'preserve'
  /** Optional per-group cap before emitting a `load-more` node. */
  perGroupLimit?: number
  /** Groups expanded past `perGroupLimit`. */
  expandedLimits?: Readonly<Record<string, number>>
}

function clampDepth(depth: number): number {
  return Math.min(5, Math.max(0, depth))
}

const EMPTY_GUIDES: readonly number[] = []

function appendGuideDepth(prev: readonly number[], depth: number): readonly number[] {
  const clamped = Math.min(5, Math.max(1, depth))
  if (prev.includes(clamped)) return prev
  return [...prev, clamped]
}

function guideFields(
  treeGuides: readonly number[],
  spawnGuides: readonly number[],
): FlatSidebarGuideFields {
  return {
    ...(treeGuides.length > 0 ? { treeGuideDepths: treeGuides } : {}),
    ...(spawnGuides.length > 0 ? { spawnGuideDepths: spawnGuides } : {}),
  }
}

/**
 * Flatten an entire `SidebarSection` (across flat, project/worktree, race, pipeline,
 * pipeline-loop, spawn-tree, and time-grouped modes) into a single ordered `FlatSidebarNode[]`
 * suitable for one unified `useCompilerSafeVirtualizer`.
 */
export function flattenSidebarSectionNodes(
  section: SidebarSection,
  opts: FlattenSidebarSectionOptions,
): FlatSidebarNode[] {
  const { collapsedProjects, sortMode, perGroupLimit, expandedLimits } = opts
  const out: FlatSidebarNode[] = []

  const pushSessionRows = (
    rowKey: string,
    sessions: SessionListItem[],
    baseDepth: number,
    spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
    spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
    flatOnly = false,
    pinnedShortcut = false,
    treeGuides: readonly number[] = EMPTY_GUIDES,
    spawnGuides: readonly number[] = EMPTY_GUIDES,
  ) => {
    if (!sessions.length) return
    const hasAnySpawnLink =
      !flatOnly &&
      sessions.some(
        (item) =>
          Boolean(resolveSpawnParentId(item)) ||
          Boolean(spawnedWorktreesByParent?.[item.id]?.length) ||
          Boolean(spawnedRacesByParent?.[item.id]?.length),
      )

    if (!hasAnySpawnLink) {
      const cap =
        typeof perGroupLimit === 'number' && perGroupLimit > 0
          ? expandedLimits?.[rowKey] ?? perGroupLimit
          : undefined
      const limit = cap !== undefined && sessions.length > cap ? cap : sessions.length
      const guides = guideFields(treeGuides, spawnGuides)
      for (let i = 0; i < limit; i += 1) {
        const session = sessions[i]!
        out.push({
          kind: 'session-row',
          key: `${rowKey}:${session.id}`,
          depth: clampDepth(baseDepth),
          rowKey,
          session,
          ...(pinnedShortcut ? { pinnedShortcut: true } : {}),
          baseDepth,
          ...guides,
        })
      }
      if (limit < sessions.length) {
        out.push({
          kind: 'load-more',
          key: `${rowKey}:load-more`,
          depth: clampDepth(baseDepth),
          groupKey: rowKey,
          remainingCount: sessions.length - limit,
          ...guides,
        })
      }
      return
    }

    const spawnTree = buildSessionSpawnTree(sessions, {
      sortMode,
      spawnedWorktreesByParent,
      spawnedRacesByParent,
    })

    const visitTree = (nodes: readonly SessionSpawnTreeNode[], curSpawnGuides: readonly number[]) => {
      const guides = guideFields(treeGuides, curSpawnGuides)
      for (const node of nodes) {
        const item = node.session
        const hasSubtree =
          node.children.length > 0 ||
          Boolean(node.races?.length) ||
          Boolean(node.worktrees?.length)
        const spawnCollapsed = hasSubtree && Boolean(collapsedProjects[spawnGroupKey(item.id)])
        out.push({
          kind: 'session-row',
          key: `${rowKey}:${item.id}`,
          depth: clampDepth(baseDepth + node.visualDepth),
          rowKey,
          session: item,
          ...(pinnedShortcut ? { pinnedShortcut: true } : {}),
          baseDepth,
          spawnNode: node,
          spawnCollapsed,
          spawnedWorktreesByParent,
          spawnedRacesByParent,
          ...guides,
        })
        if (!hasSubtree || spawnCollapsed) continue
        const guideDepth = Math.min(5, Math.max(1, baseDepth + node.visualDepth + 1))
        const nextSpawnGuides = appendGuideDepth(curSpawnGuides, guideDepth)
        if (node.children.length > 0) {
          visitTree(node.children, nextSpawnGuides)
        }
        if (node.races?.length) {
          for (const race of node.races) {
            pushRaceGroup(race, guideDepth, spawnedWorktreesByParent, spawnedRacesByParent, treeGuides, nextSpawnGuides)
          }
        }
        if (node.worktrees?.length) {
          for (const wt of node.worktrees) {
            pushWorktreeGroup(wt, guideDepth, spawnedWorktreesByParent, spawnedRacesByParent, treeGuides, nextSpawnGuides)
          }
        }
      }
    }

    visitTree(spawnTree, spawnGuides)
  }

  const pushWorktreeGroup = (
    wt: SessionWorktreeGroup,
    rawDepth: number,
    spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
    spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
    treeGuides: readonly number[] = EMPTY_GUIDES,
    spawnGuides: readonly number[] = EMPTY_GUIDES,
  ) => {
    const depth = Math.min(5, Math.max(1, rawDepth))
    const collapsed = Boolean(collapsedProjects[wt.key])
    const totalCount = countWorktreeGroupSessions(wt)
    const isPipelineWt = Boolean(wt.isPipeline || wt.pipeline || wt.pipelineLoop)
    out.push({
      kind: isPipelineWt ? 'pipeline-header' : 'worktree-header',
      key: wt.key,
      depth,
      section,
      worktree: wt,
      collapsed,
      totalCount,
      ...guideFields(treeGuides, spawnGuides),
    })
    if (collapsed) return

    const childSessionDepth = clampDepth(depth + 1)
    const childTreeGuides = appendGuideDepth(treeGuides, childSessionDepth)
    if (isPipelineWt) {
      if (wt.pipelineLoop) {
        const loop = wt.pipelineLoop
        const iterDepth = childSessionDepth
        const stepDepth = clampDepth(iterDepth + 1)
        const stepTreeGuides = appendGuideDepth(childTreeGuides, stepDepth)
        for (const iter of loop.iterations) {
          const iterCollapsed =
            iter.key in collapsedProjects ? Boolean(collapsedProjects[iter.key]) : !iter.isLatest
          out.push({
            kind: 'pipeline-loop-iter-header',
            key: iter.key,
            depth: iterDepth,
            section,
            worktree: wt,
            loop,
            iteration: iter,
            collapsed: iterCollapsed,
            ...guideFields(childTreeGuides, spawnGuides),
          })
          if (!iterCollapsed) {
            for (const step of iter.steps) {
              out.push({
                kind: 'pipeline-step-row',
                key: `${iter.key}:${step.session.id}`,
                depth: stepDepth,
                rowKey: iter.key,
                worktree: wt,
                loop,
                iteration: iter,
                step,
                ...guideFields(stepTreeGuides, spawnGuides),
              })
            }
          }
        }
      } else if (wt.pipeline) {
        const stepDepth = childSessionDepth
        for (const step of wt.pipeline.steps) {
          out.push({
            kind: 'pipeline-step-row',
            key: `${wt.key}:${step.session.id}`,
            depth: stepDepth,
            rowKey: wt.key,
            worktree: wt,
            step,
            ...guideFields(childTreeGuides, spawnGuides),
          })
        }
      }
      if (wt.sessions.length > 0) {
        pushSessionRows(
          wt.key,
          wt.sessions,
          childSessionDepth,
          spawnedWorktreesByParent,
          spawnedRacesByParent,
          false,
          false,
          childTreeGuides,
          spawnGuides,
        )
      }
      return
    }

    if (wt.sessions.length > 0) {
      pushSessionRows(
        wt.key,
        wt.sessions,
        childSessionDepth,
        spawnedWorktreesByParent,
        spawnedRacesByParent,
        false,
        false,
        childTreeGuides,
        spawnGuides,
      )
    }
  }

  const pushRaceGroup = (
    race: SessionRaceGroup,
    rawDepth: number,
    spawnedWorktreesByParent?: Readonly<Record<string, SessionWorktreeGroup[]>>,
    spawnedRacesByParent?: Readonly<Record<string, SessionRaceGroup[]>>,
    treeGuides: readonly number[] = EMPTY_GUIDES,
    spawnGuides: readonly number[] = EMPTY_GUIDES,
  ) => {
    const depth = Math.min(5, Math.max(1, rawDepth))
    const collapsed = Boolean(collapsedProjects[race.key])
    const totalCount = countRaceGroupSessions(race)
    out.push({
      kind: 'race-header',
      key: race.key,
      depth,
      section,
      race,
      collapsed,
      totalCount,
      ...guideFields(treeGuides, spawnGuides),
    })
    if (collapsed) return
    const wtDepth = Math.min(5, depth + 1)
    const childTreeGuides = appendGuideDepth(treeGuides, wtDepth)
    for (const wt of race.worktrees) {
      pushWorktreeGroup(wt, wtDepth, spawnedWorktreesByParent, spawnedRacesByParent, childTreeGuides, spawnGuides)
    }
  }

  if (section.sessions?.length) {
    if (section.groups) {
      pushSessionRows('pinned', section.sessions, 0, undefined, undefined, true, true)
    } else {
      pushSessionRows(section.kind === 'pinned' ? 'pinned' : 'flat', section.sessions, 0)
    }
  }

  if (section.groups?.length) {
    const groupChildTreeGuides = appendGuideDepth(EMPTY_GUIDES, 1)
    for (const group of section.groups) {
      const collapsed = Boolean(collapsedProjects[group.key])
      const isTimeGroup = group.key.startsWith('time:')
      const totalCount = countSidebarGroupSessions(group)
      out.push({
        kind: 'group-header',
        key: group.key,
        depth: 0,
        section,
        group,
        collapsed,
        isTimeGroup,
        totalCount,
      })
      if (collapsed) continue
      if (group.sessions.length > 0) {
        pushSessionRows(
          group.key,
          group.sessions,
          1,
          group.spawnedWorktreesByParent,
          group.spawnedRacesByParent,
          false,
          false,
          groupChildTreeGuides,
          EMPTY_GUIDES,
        )
      }
      if (group.races?.length) {
        for (const race of group.races) {
          pushRaceGroup(
            race,
            1,
            group.spawnedWorktreesByParent,
            group.spawnedRacesByParent,
            groupChildTreeGuides,
            EMPTY_GUIDES,
          )
        }
      }
      if (group.worktrees?.length) {
        for (const wt of group.worktrees) {
          pushWorktreeGroup(
            wt,
            1,
            group.spawnedWorktreesByParent,
            group.spawnedRacesByParent,
            groupChildTreeGuides,
            EMPTY_GUIDES,
          )
        }
      }
    }
  }

  return out
}

export function estimateFlatSidebarNodeSize(node: FlatSidebarNode): number {
  if (
    node.kind === 'group-header' ||
    node.kind === 'race-header' ||
    node.kind === 'worktree-header' ||
    node.kind === 'pipeline-header' ||
    node.kind === 'pipeline-loop-iter-header'
  ) {
    return FLAT_SIDEBAR_GROUP_HEAD_PX
  }
  return FLAT_SIDEBAR_ROW_PX
}
