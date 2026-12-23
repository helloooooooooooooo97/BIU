import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { describe, expect, it, vi } from 'vitest'
import {
  ProjectViewService,
  normalizeSessionProjectMeta,
  type SessionProjectMeta,
} from './project-view.ts'

describe('ProjectViewService worktree metadata preservation', () => {
  it('normalizeSessionProjectMeta preserves worktreeStatus, targetBranch, aheadCount, and raceId', () => {
    const input: SessionProjectMeta = {
      name: 'feat-status',
      path: '/repo/biu/.worktrees/feat-status',
      boundAt: 123,
      repoRoot: '/repo/biu',
      isWorktree: true,
      worktreeName: 'feat-status',
      branch: 'race/ui/alpha',
      raceId: 'ui',
      worktreeStatus: 'unmerged',
      targetBranch: 'origin/main',
      aheadCount: 3,
    }
    assert.deepEqual(normalizeSessionProjectMeta(input), input)

    const sanitized = normalizeSessionProjectMeta({
      ...input,
      worktreeStatus: 'bogus' as SessionProjectMeta['worktreeStatus'],
      aheadCount: -2,
    })
    assert.equal(sanitized?.worktreeStatus, undefined)
    assert.equal(sanitized?.aheadCount, undefined)
    assert.equal(sanitized?.targetBranch, 'origin/main')
    assert.equal(sanitized?.raceId, 'ui')
  })

  it('attachSession retains delivery status fields and notifies subscribers on status changes', async () => {
    const ctx = new Context()
    const service = new ProjectViewService(ctx)
    const listener = vi.fn()
    service.subscribe(listener)

    const initial: SessionProjectMeta = {
      name: 'feat-status',
      path: '/repo/biu/.worktrees/feat-status',
      boundAt: 10,
      repoRoot: '/repo/biu',
      isWorktree: true,
      worktreeName: 'feat-status',
      branch: 'feat/status',
      raceId: 'status-race',
      worktreeStatus: 'unmerged',
      targetBranch: 'origin/main',
      aheadCount: 2,
    }

    await service.attachSession('agent-1', initial)
    assert.deepEqual(service.get().project, initial)
    assert.equal(listener.mock.calls.length, 1)

    // Identical re-attach is a no-op
    await service.attachSession('agent-1', { ...initial })
    assert.equal(listener.mock.calls.length, 1)

    // Updating only worktreeStatus / aheadCount notifies subscribers
    const merged: SessionProjectMeta = {
      ...initial,
      worktreeStatus: 'merged',
      aheadCount: undefined,
    }
    await service.attachSession('agent-1', merged)
    assert.equal(service.get().project?.worktreeStatus, 'merged')
    assert.equal(service.get().project?.targetBranch, 'origin/main')
    assert.equal(service.get().project?.aheadCount, undefined)
    assert.equal(service.get().project?.raceId, 'status-race')
    assert.equal(listener.mock.calls.length, 2)
  })
})
