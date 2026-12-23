/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { cleanup, render, waitFor } from '@testing-library/react'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import type { SessionViewService, SessionViewState } from '@biu/web-session-view'
import type { SessionProjectMeta } from '@biu/web-slots/project-view'
import { afterEach, test, vi } from 'vitest'

let capturedTargetProject: SessionProjectMeta | undefined
let capturedOnTargetProjectChange: ((project: SessionProjectMeta | undefined) => void) | undefined

vi.mock('./approvals.tsx', () => ({
  ApprovalsRail: (props: {
    targetSession?: { project?: SessionProjectMeta } | null
    onTargetProjectChange?: (project: SessionProjectMeta | undefined) => void
  }) => {
    capturedTargetProject = props.targetSession?.project
    capturedOnTargetProjectChange = props.onTargetProjectChange
    return null
  },
}))

const { SessionRecordChat } = await import('./sessions-chrome.tsx')

afterEach(() => {
  cleanup()
  capturedTargetProject = undefined
  capturedOnTargetProjectChange = undefined
  vi.restoreAllMocks()
})

test('SessionRecordChat preserves worktreeStatus, targetBranch, aheadCount, and raceId from record and detail fetch', async () => {
  const fullProject: SessionProjectMeta = {
    name: 'feat-dot',
    path: '/repo/biu/.worktrees/feat-dot',
    boundAt: 10,
    repoRoot: '/repo/biu',
    isWorktree: true,
    worktreeName: 'feat-dot',
    branch: 'race/dot/a',
    raceId: 'dot',
    worktreeStatus: 'unmerged',
    targetBranch: 'origin/main',
    aheadCount: 2,
  }

  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    // Detail endpoint returns same path without worktreeStatus/targetBranch/aheadCount
    return new Response(
      JSON.stringify({
        events: [],
        hasMore: false,
        project: {
          name: 'feat-dot',
          path: '/repo/biu/.worktrees/feat-dot',
          boundAt: 10,
          repoRoot: '/repo/biu',
          isWorktree: true,
          worktreeName: 'feat-dot',
          branch: 'race/dot/a',
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })

  const setProjectMeta = vi.fn()
  const state = {
    agentId: 'sess-wt',
    sessions: [
      {
        id: 'sess-wt',
        title: 'WT',
        eventCount: 0,
        updatedAt: 0,
        project: fullProject,
      },
    ],
    nodes: [],
    trajectory: [],
    inbox: [],
    switchingSession: false,
    hasMoreOlder: false,
    loadingOlder: false,
    agentStates: {},
  } as unknown as SessionViewState
  const sessionView = {
    subscribe: () => () => undefined,
    get: () => state,
    setProjectMeta,
  } as unknown as SessionViewService

  render(
    createElement(
      MemoryRouter,
      null,
      createElement(SessionRecordChat, {
        path: '/agents',
        record: { id: 'sess-wt', project: fullProject },
        field: 'content',
        spec: { type: 'file' },
        value: null,
        schema: { fields: { ...REQUIRED_RECORD_FIELDS } },
        sessionView,
      }),
    ),
  )

  await waitFor(() => {
    assert.deepEqual(capturedTargetProject, fullProject)
  })

  // Callback preserves full metadata when forwarding to sessionView
  const mergedProject: SessionProjectMeta = {
    ...fullProject,
    worktreeStatus: 'merged',
    aheadCount: undefined,
  }
  capturedOnTargetProjectChange?.(mergedProject)
  assert.deepEqual(setProjectMeta.mock.calls[0]?.[0], mergedProject)
})
