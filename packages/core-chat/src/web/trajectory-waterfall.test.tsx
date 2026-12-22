/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  bindSessionView,
  type SessionViewService,
  type SessionViewState,
  type TrajectoryRow,
} from '@biu/web-session-view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildRulerTicks,
  buildTrajectoryWaterfall,
  computeBarGeometry,
  filterWaterfallTurns,
  formatDurationMs,
} from './trajectory-waterfall.ts'
import { TrajectoryView } from './trajectory.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function sampleRows(): TrajectoryRow[] {
  const t0 = 1_700_000_000_000
  return [
    { id: 'tr-1', seq: 1, ts: t0, turn: 1, step: null, depth: 0, type: 'turn/start', summary: 'turn/start' },
    { id: 'tr-2', seq: 2, ts: t0 + 10, turn: 1, step: null, depth: 0, type: 'user/message', summary: 'Run checks' },
    { id: 'tr-3', seq: 3, ts: t0 + 20, turn: 1, step: 0, depth: 1, type: 'step/start', summary: 'step 0' },
    // Two concurrent overlapping tool calls: c1 [100..500] and c2 [150..850]
    { id: 'tr-4', seq: 4, ts: t0 + 100, turn: 1, step: 0, depth: 2, type: 'tool/call', callId: 'c1', summary: 'bash(npm test)' },
    { id: 'tr-5', seq: 5, ts: t0 + 150, turn: 1, step: 0, depth: 2, type: 'tool/call', callId: 'c2', summary: 'db_read(/agents)' },
    { id: 'tr-6', seq: 6, ts: t0 + 500, turn: 1, step: 0, depth: 2, type: 'tool/result', callId: 'c1', ok: true, summary: 'bash → ok: all green' },
    { id: 'tr-7', seq: 7, ts: t0 + 850, turn: 1, step: 0, depth: 2, type: 'tool/result', callId: 'c2', ok: false, summary: 'db_read → fail: timeout' },
    {
      id: 'tr-8',
      seq: 8,
      ts: t0 + 1400,
      turn: 1,
      step: 0,
      depth: 2,
      type: 'assistant/message',
      summary: 'Tests passed, db_read timed out.',
      usage: { inputTokens: 1200, outputTokens: 240, cacheReadTokens: 600 },
    },
    { id: 'tr-9', seq: 9, ts: t0 + 1410, turn: 1, step: 0, depth: 1, type: 'step/end', summary: 'step 0' },
    { id: 'tr-10', seq: 10, ts: t0 + 1420, turn: 1, step: null, depth: 0, type: 'turn/end', summary: 'end · complete' },
  ]
}

describe('buildTrajectoryWaterfall', () => {
  it('merges tool/call + tool/result pairs, absorbs turn/step markers, and preserves overlapping concurrent intervals', () => {
    const wf = buildTrajectoryWaterfall(sampleRows())
    expect(wf.turns).toHaveLength(1)
    expect(wf.hasTiming).toBe(true)
    expect(wf.scaleMs).toBe(1420)
    expect(wf.totalTools).toBe(2)
    expect(wf.totalLlm).toBe(1)
    expect(wf.totalErrors).toBe(1)

    const turn = wf.turns[0]!
    expect(turn.durationMs).toBe(1420)
    expect(turn.status).toBe('error')
    expect(turn.looseSpans).toHaveLength(1)
    expect(turn.looseSpans[0]?.kind).toBe('user')

    expect(turn.steps).toHaveLength(1)
    const step0 = turn.steps[0]!
    expect(step0.offsetMs).toBe(20)
    expect(step0.durationMs).toBe(1390)
    // Only 3 merged spans inside step 0: bash, db_read, LLM (no step/start, step/end, or duplicate tool rows)
    expect(step0.spans).toHaveLength(3)

    const [bashSpan, dbSpan, llmSpan] = step0.spans
    expect(bashSpan?.title).toBe('bash')
    expect(bashSpan?.callSeq).toBe(4)
    expect(bashSpan?.resultSeq).toBe(6)
    expect(bashSpan?.status).toBe('ok')
    expect(bashSpan?.offsetMs).toBe(100)
    expect(bashSpan?.durationMs).toBe(400)

    expect(dbSpan?.title).toBe('db_read')
    expect(dbSpan?.callSeq).toBe(5)
    expect(dbSpan?.resultSeq).toBe(7)
    expect(dbSpan?.status).toBe('error')
    expect(dbSpan?.offsetMs).toBe(150)
    expect(dbSpan?.durationMs).toBe(700)

    // Overlapping concurrent interval check: dbSpan started before bashSpan ended
    expect(dbSpan!.offsetMs!).toBeLessThan(bashSpan!.offsetMs! + bashSpan!.durationMs!)

    expect(llmSpan?.kind).toBe('llm')
    expect(llmSpan?.offsetMs).toBe(850)
    expect(llmSpan?.durationMs).toBe(550)
    expect(llmSpan?.usage?.inputTokens).toBe(1200)
  })

  it('degrades gracefully without NaN when legacy rows omit ts and ok', () => {
    const legacyRows: TrajectoryRow[] = [
      { id: 'tr-1', seq: 1, turn: 1, step: 0, depth: 2, type: 'tool/call', callId: 'legacy-1', summary: 'fs_read(a.ts)' },
      { id: 'tr-2', seq: 2, turn: 1, step: 0, depth: 2, type: 'tool/result', callId: 'legacy-1', summary: 'fs_read → fail: ENOENT' },
      { id: 'tr-3', seq: 3, turn: 1, step: 0, depth: 2, type: 'assistant/message', summary: 'file missing' },
    ]
    const wf = buildTrajectoryWaterfall(legacyRows)
    expect(wf.hasTiming).toBe(false)
    expect(wf.scaleMs).toBe(0)
    expect(wf.totalErrors).toBe(1)

    const toolSpan = wf.turns[0]!.steps[0]!.spans[0]!
    expect(toolSpan.status).toBe('error')
    expect(toolSpan.offsetMs).toBeUndefined()
    expect(toolSpan.durationMs).toBeUndefined()
    expect(computeBarGeometry(toolSpan.offsetMs, toolSpan.durationMs, wf.scaleMs)).toBeNull()
    expect(formatDurationMs(toolSpan.durationMs)).toBe('—')
    expect(buildRulerTicks(0).every((tick) => !tick.label.includes('NaN'))).toBe(true)
  })

  it('filters spans cleanly by tools, llm, and errors', () => {
    const wf = buildTrajectoryWaterfall(sampleRows())
    const toolsOnly = filterWaterfallTurns(wf.turns, 'tools')
    expect(toolsOnly[0]?.allSpans.map((s) => s.title)).toEqual(['bash', 'db_read'])

    const llmOnly = filterWaterfallTurns(wf.turns, 'llm')
    expect(llmOnly[0]?.allSpans.map((s) => s.kind)).toEqual(['llm'])

    const errorsOnly = filterWaterfallTurns(wf.turns, 'errors')
    expect(errorsOnly[0]?.allSpans.map((s) => s.title)).toEqual(['db_read'])
  })
})

describe('TrajectoryView waterfall UI', () => {
  function makeMockService(rows: TrajectoryRow[]) {
    const fetchedSeqs: number[] = []
    const state = {
      agentId: 'agent-wf',
      sessions: [],
      nodes: [],
      trajectory: rows,
      focusCallId: null,
      trajectoryHasMore: false,
      trajectoryLoading: false,
    } as unknown as SessionViewState

    const service = {
      subscribe: () => () => undefined,
      get: () => state,
      fetchEventDetail: async (seq: number) => {
        fetchedSeqs.push(seq)
        if (seq === 4) {
          return { seq: 4, ts: 1_700_000_000_100, type: 'tool/call', id: 'c1', name: 'bash', arguments: '{"cmd":"npm test"}' }
        }
        if (seq === 6) {
          return { seq: 6, ts: 1_700_000_000_500, type: 'tool/result', id: 'c1', name: 'bash', ok: true, detail: 'PASS 42 tests' }
        }
        return { seq, ts: 1_700_000_000_850, type: 'tool/result', id: 'c2', name: 'db_read', ok: false, detail: 'timeout' }
      },
      fetchEventRequest: async () => ({ messages: [], toolsTokens: 0 }),
    } as unknown as SessionViewService

    return { service, fetchedSeqs }
  }

  it('renders waterfall ruler, merged tool spans with Call/Result detail switcher, filters, and raw mode toggle', async () => {
    const { service, fetchedSeqs } = makeMockService(sampleRows())
    const view = render(
      createElement(TrajectoryView, {
        sessionView: service,
        useSessionView: bindSessionView(service),
        renderSlot: () => null,
      }),
    )

    // Ruler renders 0s and max duration (1.42s)
    const ruler = view.getByTestId('traj-wf-ruler')
    expect(ruler.textContent).toContain('0s')
    expect(ruler.textContent).toContain('1.42s')

    // Merged tool spans render as single rows (not separate tool/call + tool/result rows)
    const bashRow = view.getByTestId('traj-span-span-tool-c1')
    const dbRow = view.getByTestId('traj-span-span-tool-c2')
    expect(bashRow.textContent).toContain('400ms')
    expect(dbRow.textContent).toContain('700ms')
    expect(dbRow.getAttribute('data-span-status')).toBe('error')

    // Clicking merged bash tool span opens detail panel with Call & Result tabs
    fireEvent.click(bashRow)
    await waitFor(() => {
      assert.ok(fetchedSeqs.includes(4))
      expect(view.getByTestId('traj-detail-pane').textContent).toContain('npm test')
    })

    const resultTab = view.getByTestId('traj-detail-tab-result')
    fireEvent.click(resultTab)
    await waitFor(() => {
      assert.ok(fetchedSeqs.includes(6))
      expect(view.getByTestId('traj-detail-pane').textContent).toContain('PASS 42 tests')
    })

    // Filter to Errors only: bash disappears, db_read remains
    fireEvent.click(view.getByTestId('traj-filter-errors'))
    expect(view.queryByTestId('traj-span-span-tool-c1')).toBeNull()
    expect(view.getByTestId('traj-span-span-tool-c2')).toBeTruthy()

    // Filter to LLM only
    fireEvent.click(view.getByTestId('traj-filter-llm'))
    expect(view.queryByTestId('traj-span-span-tool-c2')).toBeNull()
    expect(view.getByTestId('traj-span-span-llm-8')).toBeTruthy()

    // Toggle to Raw mode: shows raw turn/start & step/start events
    fireEvent.click(view.getByTestId('traj-mode-toggle'))
    const rawList = view.getByTestId('traj-raw-list')
    expect(rawList.textContent).toContain('turn/start')
    expect(rawList.textContent).toContain('step/start')
    expect(rawList.textContent).toContain('turn/end')
  })

  it('uses strictly global CSS color tokens and adds bottom clearance padding in trajectory.css', () => {
    const css = readFileSync(resolve(import.meta.dirname, './trajectory.css'), 'utf8')
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(css).not.toMatch(/\brgba?\(/)
    expect(css).toMatch(/\.traj-list\s*\{[^}]*padding-bottom:\s*64px/s)
  })
})
