import { test } from 'vitest'
import assert from 'node:assert/strict'
import { isSessionCompactPoint, sessionCompactSummaryText } from '@biu/types/session'
import type { PostStepReq } from '@biu/types/agent-loop'
import {
  buildAcpCompactSummary,
  contextWindowTokens,
  mechanicalCompactText,
  resolveAcpContextWindowTokens,
  resolveAutoCompactThreshold,
  shouldAutoCompact,
} from './auto-compact.ts'

function step(patch: Partial<PostStepReq> = {}): PostStepReq {
  return {
    agentId: 's1',
    turn: 1,
    step: 0,
    text: '先改文件',
    inputTokens: 2400,
    contextWindowTokens: 200_000,
    toolCalls: [{ id: '1', name: 'bash', arguments: '{}' }],
    config: { autoCompactInputTokens: 1000 },
    ...patch,
  }
}

test('auto compact threshold is always on and cannot exceed the model window', () => {
  assert.equal(contextWindowTokens('200k'), 200_000)
  assert.equal(contextWindowTokens('1m'), 1_000_000)
  // 未配置：按上下文窗口的 80% 主动压缩
  assert.equal(resolveAutoCompactThreshold(undefined, 200_000), 160_000)
  assert.equal(resolveAutoCompactThreshold(0, 200_000), 160_000)
  assert.equal(resolveAutoCompactThreshold(undefined, 1_000_000), 800_000)
  assert.equal(resolveAutoCompactThreshold(80_000, 200_000), 80_000)
  assert.equal(resolveAutoCompactThreshold(400_000, 200_000), 200_000)
})

test('shouldAutoCompact and mechanicalCompactText respect threshold and compact points', () => {
  assert.equal(shouldAutoCompact(step()), true)
  assert.equal(shouldAutoCompact(step({ inputTokens: 1000 })), false)
  assert.equal(shouldAutoCompact(step({ toolCalls: [{ id: 'c', name: 'db_action', arguments: JSON.stringify({ path: '/agents/s1', action: 'compact', args: { text: '摘要' } }) }] })), false)
  assert.match(mechanicalCompactText([
    { type: 'user/message', text: '旧问题' },
    { type: 'assistant/message', text: '[自动压缩] 不要留下' },
    { type: 'tool/result', name: 'bash', detail: 'ok' },
  ]), /用户: 旧问题/)
  assert.doesNotMatch(mechanicalCompactText([{ type: 'assistant/message', text: '[自动压缩] 不要留下' }]), /自动压缩/)
})

test('isSessionCompactPoint and sessionCompactSummaryText handle system/compact and clear points', () => {
  assert.equal(isSessionCompactPoint({ type: 'system/compact', text: '摘要内容' }), true)
  assert.equal(sessionCompactSummaryText({ type: 'system/compact', text: '  摘要内容  ' }), '摘要内容')
  assert.equal(isSessionCompactPoint({ type: 'system/compact', text: '' }), true)
  assert.equal(sessionCompactSummaryText({ type: 'system/compact', text: '' }), '')

  // clear 动作绝不保留摘要文本（即使误带了 text 参数）
  const clearCall = {
    type: 'tool/call',
    name: 'db_action',
    arguments: JSON.stringify({ path: '/agents/a1', action: 'clear', args: { text: 'should be ignored' } }),
  }
  assert.equal(isSessionCompactPoint(clearCall), true)
  assert.equal(sessionCompactSummaryText(clearCall), '')
  assert.equal(
    sessionCompactSummaryText({ type: 'tool/call', name: 'context_clear', arguments: JSON.stringify({ text: 'ignored' }) }),
    '',
  )

  // partial tool/call 不算已落地的压缩点
  assert.equal(isSessionCompactPoint({ ...clearCall, partial: true }), false)
})

test('resolveAcpContextWindowTokens resolves reported size, Gemini/AGY/1m models, and 200k fallback', () => {
  assert.equal(resolveAcpContextWindowTokens({ preset: 'claude-code', command: 'claude' }, { reportedWindowTokens: 1_048_576 }), 1_048_576)
  // 忽略明显异常的极小上报窗口
  assert.equal(resolveAcpContextWindowTokens({ preset: 'claude-code', command: 'claude' }, { reportedWindowTokens: 100 }), 200_000)
  assert.equal(resolveAcpContextWindowTokens({ preset: 'gemini', command: 'gemini', args: ['--acp'] }), 1_000_000)
  assert.equal(resolveAcpContextWindowTokens({ preset: 'agy', command: 'agy', args: ['acp'] }), 1_000_000)
  assert.equal(resolveAcpContextWindowTokens({ preset: 'claude-code', command: 'npx', args: ['-y', '@zed-industries/claude-code-acp'] }), 200_000)
  assert.equal(
    resolveAcpContextWindowTokens({ preset: 'claude-code', command: 'claude', model: 'claude-sonnet-4[1m]' }),
    1_000_000,
  )
  assert.equal(
    resolveAcpContextWindowTokens({ preset: 'agy', command: 'agy', args: ['acp'], configOptions: { model: 'claude-opus-4' } }),
    200_000,
  )
  assert.equal(
    resolveAcpContextWindowTokens({ preset: 'cursor', command: 'cursor-agent', args: ['acp'] }, { currentModelId: 'gemini-2.5-pro' }),
    1_000_000,
  )
})

test('buildAcpCompactSummary builds deterministic local summary respecting prior compact & clear points', () => {
  const afterCompact = buildAcpCompactSummary([
    { type: 'user/message', text: 'very old msg' },
    { type: 'system/compact', text: '早期决策：采用 SQLite + ACP 进程池' },
    { type: 'user/message', text: '补齐 ACP 自动压缩' },
    { type: 'tool/result', name: 'edit_file', detail: 'updated runner.ts' },
    {
      type: 'content/edits',
      files: [{ path: 'packages/host-sessions/src/host/acp/runner.ts', added: 20, removed: 4 }],
    },
    { type: 'assistant/message', text: '已完成 ACP 自动压缩接线' },
  ])
  assert.ok(afterCompact.includes('早期决策：采用 SQLite + ACP 进程池'))
  assert.ok(afterCompact.includes('补齐 ACP 自动压缩'))
  assert.ok(afterCompact.includes('已完成 ACP 自动压缩接线'))
  assert.ok(afterCompact.includes('packages/host-sessions/src/host/acp/runner.ts (+20/-4)'))
  assert.ok(!afterCompact.includes('very old msg'))

  // 最近压缩点为 clear 时不携带旧摘要或旧消息
  const afterClear = buildAcpCompactSummary([
    { type: 'system/compact', text: '旧摘要必须消失' },
    { type: 'user/message', text: '清空前对话' },
    { type: 'system/compact', text: '' },
    { type: 'user/message', text: '清空后的新任务' },
    { type: 'assistant/message', text: '收到新任务' },
  ])
  assert.ok(!afterClear.includes('旧摘要必须消失'))
  assert.ok(!afterClear.includes('清空前对话'))
  assert.ok(afterClear.includes('清空后的新任务'))
  assert.ok(afterClear.includes('收到新任务'))
})
