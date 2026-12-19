import { test } from 'vitest'
import assert from 'node:assert/strict'
import { normalizeSessionGoal } from '@biu/types/session'
import {
  continuationPrompt,
  extractGoalVerify,
  formatGoalProgress,
  goalBudgetSummary,
  GOAL_VERIFY_MARKER,
  MAX_GOAL_TURNS,
  parseGoalSlash,
  splitGoalObjective,
} from './goal.ts'

test('parseGoalSlash extracts --verify in quoted / unquoted / = forms', () => {
  const quoted = parseGoalSlash('/goal 修好 CI --verify "npm test -- --run"')
  assert.equal(quoted?.kind, 'start')
  assert.equal(quoted && 'verify' in quoted ? quoted.verify : undefined, 'npm test -- --run')
  assert.equal(quoted && 'objective' in quoted ? quoted.objective : '', `修好 CI ${GOAL_VERIFY_MARKER}npm test -- --run`)

  const single = parseGoalSlash("/goal --verify 'pnpm lint' 清理告警")
  assert.deepEqual(single, { kind: 'start', objective: `清理告警 ${GOAL_VERIFY_MARKER}pnpm lint`, verify: 'pnpm lint' })

  const eq = parseGoalSlash('/goal 修 bug --verify=make test')
  assert.deepEqual(eq, { kind: 'start', objective: `修 bug ${GOAL_VERIFY_MARKER}make test`, verify: 'make test' })

  assert.deepEqual(extractGoalVerify('只写目标'), { objective: '只写目标' })
})

test('parseGoalSlash without --verify stays byte-identical to legacy behaviour', () => {
  assert.deepEqual(parseGoalSlash('/goal 修好 CI'), { kind: 'start', objective: '修好 CI' })
  // --verify with no objective falls back to raw text
  assert.deepEqual(parseGoalSlash('/goal --verify "npm test"'), { kind: 'start', objective: '--verify "npm test"' })
})

test('verify marker survives SessionGoal normalization and is split back out', () => {
  const slash = parseGoalSlash('/goal 让测试全绿 --verify "npx vitest run"')
  assert.ok(slash && slash.kind === 'start')
  const goal = normalizeSessionGoal({ id: 'g1', objective: slash.objective, status: 'pursuing', turns: 2 })
  assert.ok(goal)
  assert.deepEqual(splitGoalObjective(goal.objective), { objective: '让测试全绿', verify: 'npx vitest run' })
  assert.deepEqual(splitGoalObjective('无验证目标'), { objective: '无验证目标' })
})

test('continuationPrompt includes progress budget and verification evidence reminder', () => {
  const withVerify = continuationPrompt({
    id: 'goal-9',
    objective: `让测试全绿 ${GOAL_VERIFY_MARKER}npx vitest run`,
    status: 'pursuing',
    turns: 2,
  })
  assert.match(withVerify, /goal_id=goal-9/)
  assert.match(withVerify, new RegExp(`第 3/${MAX_GOAL_TURNS} 回合`))
  assert.match(withVerify, /`npx vitest run`/)
  assert.match(withVerify, /goal_complete/)
  assert.match(withVerify, /目标：让测试全绿$/)
  assert.doesNotMatch(withVerify, new RegExp(GOAL_VERIFY_MARKER))

  const plain = continuationPrompt({ id: 'goal-1', objective: '修 CI', status: 'pursuing', turns: 0 })
  assert.match(plain, /证据/)
  assert.match(plain, /goal_blocked/)
})

test('formatGoalProgress / goalBudgetSummary clamp cleanly', () => {
  assert.equal(formatGoalProgress({ turns: 0 }), `第 1/${MAX_GOAL_TURNS} 回合，剩余 ${MAX_GOAL_TURNS}`)
  assert.equal(formatGoalProgress({ turns: MAX_GOAL_TURNS }), `第 ${MAX_GOAL_TURNS}/${MAX_GOAL_TURNS} 回合，剩余 0`)
  assert.equal(formatGoalProgress({ turns: 99 }, 4), '第 4/4 回合，剩余 0')
  assert.match(goalBudgetSummary({ turns: MAX_GOAL_TURNS }), /回合上限/)
})
