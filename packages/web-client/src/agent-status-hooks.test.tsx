import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import {
  applyHostAgentState,
  applyHostAgentStateBatch,
  clearAgentStatusesForTests,
  useAgentCoarseState,
  useAgentStatus,
  useWaitingAgentCount,
} from './agent-status.ts'

afterEach(() => {
  cleanup()
  clearAgentStatusesForTests()
})

test('PERF-11: useAgentStatus, useAgentCoarseState, and useWaitingAgentCount isolate React re-renders per agentId', async () => {
  const renders = { aCoarse: 0, bCoarse: 0, aFull: 0, waiting: 0 }

  function AgentCoarseBadge({ id, counterKey }: { id: string; counterKey: 'aCoarse' | 'bCoarse' }) {
    renders[counterKey] += 1
    const coarse = useAgentCoarseState(id)
    return <span data-testid={`coarse-${id}`}>{coarse?.state ?? 'none'}:{coarse?.summary ?? ''}</span>
  }

  function AgentFullStep({ id }: { id: string }) {
    renders.aFull += 1
    const full = useAgentStatus(id)
    return <span data-testid={`full-${id}`}>{full?.step ?? -1}</span>
  }

  function WaitingCounter() {
    renders.waiting += 1
    const count = useWaitingAgentCount()
    return <span data-testid="waiting-count">{count}</span>
  }

  const view = render(
    <>
      <AgentCoarseBadge id="ag-a" counterKey="aCoarse" />
      <AgentCoarseBadge id="ag-b" counterKey="bCoarse" />
      <AgentFullStep id="ag-a" />
      <WaitingCounter />
    </>,
  )

  assert.deepEqual(renders, { aCoarse: 1, bCoarse: 1, aFull: 1, waiting: 1 })

  // Start ag-a working -> ONLY ag-a coarse & full re-render; ag-b and waiting counter stay at 1
  await act(async () => {
    applyHostAgentState({
      agentId: 'ag-a',
      revision: 1,
      state: 'working',
      step: 1,
      engine: { kind: 'native' },
      updatedAt: 100,
    })
  })
  assert.deepEqual(renders, { aCoarse: 2, bCoarse: 1, aFull: 2, waiting: 1 })
  assert.equal(view.getByTestId('coarse-ag-a').textContent, 'working:Working')
  assert.equal(view.getByTestId('full-ag-a').textContent, '1')

  // Step tick on ag-a -> ONLY aFull re-renders; aCoarse, bCoarse, and waiting stay untouched
  await act(async () => {
    applyHostAgentState({
      agentId: 'ag-a',
      revision: 2,
      state: 'working',
      step: 2,
      engine: { kind: 'native' },
      updatedAt: 200,
    })
  })
  assert.deepEqual(renders, { aCoarse: 2, bCoarse: 1, aFull: 3, waiting: 1 })
  assert.equal(view.getByTestId('full-ag-a').textContent, '2')

  // Batch transition ag-b -> waiting: ONLY bCoarse & waiting counter re-render; ag-a components stay untouched
  await act(async () => {
    applyHostAgentStateBatch([{ agentId: 'ag-b', revision: 1, state: 'waiting', waitingCount: 2 }])
  })
  assert.deepEqual(renders, { aCoarse: 2, bCoarse: 2, aFull: 3, waiting: 2 })
  assert.equal(view.getByTestId('coarse-ag-b').textContent, 'waiting:Waiting for 2 approvals')
  assert.equal(view.getByTestId('waiting-count').textContent, '1')
})
