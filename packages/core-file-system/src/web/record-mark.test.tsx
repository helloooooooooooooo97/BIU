// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, test } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { applyHostAgentState, clearAgentStatusesForTests } from '@biu/web-client/agent-status'
import type { DbRecord } from '@biu/type-file-system'
import { RecordTitle } from './browser-row-title.tsx'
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

test('RecordMark forwards normalized pixel size to custom collection Icon', () => {
  const seenSizes: Array<number | undefined> = []
  const ProbeIcon = ({ size }: { record: DbRecord; size?: number }) => {
    seenSizes.push(size)
    return <span data-testid="probe-icon" data-size={String(size)} />
  }

  const { rerender } = render(<RecordMark record={{ id: 'r-1' }} Icon={ProbeIcon} size="sm" />)
  rerender(<RecordMark record={{ id: 'r-1' }} Icon={ProbeIcon} size="lg" />)

  assert.deepEqual(seenSizes, [16, 32])
})

test('table RecordTitle keeps orbital status ring unclipped for active and waiting agents', () => {
  act(() => {
    applyHostAgentState({
      agentId: 'agent-table-1',
      revision: 1,
      state: 'working',
      engine: { kind: 'native' },
      updatedAt: 300,
    })
  })

  const { container } = render(
    <RecordTitle
      row={agentRecord('agent-table-1')}
      label="运行中代理"
      treeOn={false}
      collapsed
      onToggleCollapsed={() => undefined}
      pick={{}}
      onOpenSplit={() => undefined}
      onOpenRow={() => undefined}
      onWriteEmoji={() => undefined}
      toolsArmed
    />,
  )

  const titleHost = container.querySelector('.fsdb-title-host')
  const iconWrap = titleHost?.querySelector('.fsdb-table-record-icon')
  const iconBtn = iconWrap?.querySelector('button.fsdb-table-emoji-btn')
  const recordMark = iconBtn?.querySelector('.fsdb-record-mark.is-sm')
  const mascot = recordMark?.querySelector('.sidebar-mascot')
  const ring = mascot?.querySelector('.sidebar-mascot-status.agent-status-ring.is-working')
  assert.ok(titleHost, 'renders .fsdb-title-host')
  assert.ok(iconWrap, 'renders .fsdb-table-record-icon')
  assert.ok(iconBtn, 'renders .fsdb-table-emoji-btn')
  assert.ok(recordMark, 'renders .fsdb-record-mark.is-sm')
  assert.ok(mascot, 'renders .sidebar-mascot inside .fsdb-record-mark')
  assert.ok(ring, 'renders orbital working status ring inside table title cell')

  act(() => {
    applyHostAgentState({
      agentId: 'agent-table-1',
      revision: 2,
      state: 'waiting',
      engine: { kind: 'native' },
      updatedAt: 400,
    })
  })
  assert.ok(
    mascot.querySelector('.sidebar-mascot-status.agent-status-ring.is-waiting .agent-status-ring-arcs'),
    'renders waiting dual-arc ring inside table title cell',
  )
  assert.equal(
    mascot.querySelector('.sidebar-mascot-status.agent-status-ring.is-waiting .agent-status-ring-ripple'),
    null,
    'does not render waiting ripple ring',
  )

  const fsdbCss = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(fsdbCss, /\.fsdb-page \.fsdb-title-host:has\(\.sidebar-mascot\)\{[^}]*overflow:visible/)
  assert.match(fsdbCss, /\.fsdb-page \.fsdb-table-record-icon\{[^}]*overflow:visible/)
  assert.match(fsdbCss, /\.fsdb-page \.fsdb-table-emoji-btn\{[^}]*overflow:visible/)
  assert.match(fsdbCss, /\.fsdb-record-mark:has\(\.sidebar-mascot\)\{overflow:visible\}/)
  assert.match(fsdbCss, /\.fsdb-page \.tasks-table th,\.fsdb-page \.tasks-table td\{[^}]*padding:4px 6px/)
  assert.match(fsdbCss, /\.fsdb-page \.tasks-queue-item-title:has\(\.sidebar-mascot\)\{[^}]*overflow:visible/)
  assert.match(fsdbCss, /\.fsdb-page \.tasks-table:not\(\.is-wrap\) \.fsdb-ref-chip:has\(\.sidebar-mascot\)\{[^}]*overflow:visible/)
  assert.match(fsdbCss, /\.fsdb-page \.fsdb-title-host \.fsdb-record-mark \.sidebar-mascot \.agent-status-ring-svg[^{]*\{[^}]*width:100%;height:100%;color:inherit/)
  assert.match(fsdbCss, /\.fsdb-crumb \.sidebar-mascot \.agent-status-ring-svg[^{]*\{[^}]*width:100%;height:100%;color:inherit/)
  assert.match(fsdbCss, /\.fsdb-ref-mark \.sidebar-mascot \.agent-status-ring-svg[^{]*\{[^}]*width:100%;height:100%;color:inherit/)
})
