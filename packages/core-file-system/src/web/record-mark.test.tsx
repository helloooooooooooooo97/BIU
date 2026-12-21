// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { applyHostAgentState, clearAgentStatusesForTests } from '@biu/web-client/agent-status'
import type { DbRecord } from '@biu/type-file-system'
import { AGENTS_COLLECTION_PATH } from './database-path.ts'
import { CrumbItemGlyph } from './nav-glyphs.tsx'
import { RecordMark } from './record-mark.tsx'

afterEach(() => {
  cleanup()
  clearAgentStatusesForTests()
})

function agentRecord(id: string): DbRecord {
  return {
    id,
    sourceId: id,
    tablePath: AGENTS_COLLECTION_PATH,
    title: `Agent ${id}`,
  }
}

test('RecordMark applies lightweight CSS breathing (.is-busy) only to active agents', () => {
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
    applyHostAgentState({
      agentId: 'agent-a',
      revision: 1,
      state: 'working',
      engine: { kind: 'native' },
      updatedAt: 100,
    })
  })

  assert.equal(markA()?.classList.contains('is-busy'), true)
  assert.equal(markA()?.getAttribute('data-busy'), 'true')
  assert.equal(markB()?.classList.contains('is-busy'), false)
  assert.equal(markB()?.getAttribute('data-busy'), null)

  act(() => {
    applyHostAgentState({
      agentId: 'agent-a',
      revision: 2,
      state: 'idle',
      engine: { kind: 'native' },
      updatedAt: 200,
    })
  })

  assert.equal(markA()?.classList.contains('is-busy'), false)
  assert.equal(markA()?.getAttribute('data-busy'), null)
})

test('CrumbItemGlyph for /agents record subscribes to live agent status even without mascot payload', () => {
  const { container } = render(
    <div data-testid="crumb-agent">
      <CrumbItemGlyph kind="record" collection={AGENTS_COLLECTION_PATH} recordId="agent-tab-1" />
    </div>,
  )

  const mark = () => container.querySelector('[data-testid="crumb-agent"] .session-mascot-mark')
  assert.ok(mark(), 'renders AgentRecordMascot for /agents record crumb/tab')
  assert.equal(mark()?.classList.contains('is-busy'), false)
  assert.equal(mark()?.querySelector('.sidebar-mascot-status'), null)

  act(() => {
    applyHostAgentState({
      agentId: 'agent-tab-1',
      revision: 1,
      state: 'working',
      engine: { kind: 'native' },
      updatedAt: 100,
    })
  })

  assert.equal(mark()?.classList.contains('is-busy'), true)
  assert.equal(mark()?.getAttribute('data-busy'), 'true')
  assert.ok(mark()?.querySelector('.sidebar-mascot-status'))

  act(() => {
    applyHostAgentState({
      agentId: 'agent-tab-1',
      revision: 2,
      state: 'idle',
      engine: { kind: 'native' },
      updatedAt: 200,
    })
  })

  assert.equal(mark()?.classList.contains('is-busy'), false)
  assert.equal(mark()?.querySelector('.sidebar-mascot-status'), null)
})
