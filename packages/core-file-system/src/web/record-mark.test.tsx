// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { resetSessionBusyMap, syncSessionBusyMap } from '@biu/web-session-view'
import type { DbRecord } from '@biu/type-file-system'
import { AGENTS_COLLECTION_PATH } from './database-path.ts'
import { RecordMark } from './record-mark.tsx'

afterEach(() => {
  cleanup()
  resetSessionBusyMap()
})

function agentRecord(id: string): DbRecord {
  return {
    id,
    sourceId: id,
    tablePath: AGENTS_COLLECTION_PATH,
    title: `Agent ${id}`,
  }
}

test('RecordMark applies lightweight CSS breathing (.is-busy) only to running agents', () => {
  const { container } = render(
    <div>
      <div data-testid="row-a">
        <RecordMark record={agentRecord('agent-a')} />
      </div>
      <div data-testid="row-b">
        <RecordMark record={agentRecord('agent-b')} />
      </div>
    </div>,
  )

  const markA = () => container.querySelector('[data-testid="row-a"] .session-mascot-mark')
  const markB = () => container.querySelector('[data-testid="row-b"] .session-mascot-mark')

  assert.ok(markA())
  assert.ok(markB())
  assert.equal(markA()?.classList.contains('is-busy'), false)
  assert.equal(markA()?.getAttribute('data-busy'), null)
  assert.equal(markB()?.classList.contains('is-busy'), false)

  act(() => {
    syncSessionBusyMap({ 'agent-a': true })
  })

  assert.equal(markA()?.classList.contains('is-busy'), true)
  assert.equal(markA()?.getAttribute('data-busy'), 'true')
  assert.equal(markB()?.classList.contains('is-busy'), false)
  assert.equal(markB()?.getAttribute('data-busy'), null)

  act(() => {
    syncSessionBusyMap({})
  })

  assert.equal(markA()?.classList.contains('is-busy'), false)
  assert.equal(markA()?.getAttribute('data-busy'), null)
})
