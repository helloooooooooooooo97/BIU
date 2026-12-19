import type { SessionGoal } from '@biu/types/session'
import { normalizeSessionGoal } from '@biu/types/session'

export const MAX_GOAL_TURNS = 32
export const GOAL_CONTINUE_PREFIX = '【goal 续跑】'
/** 验证命令以该标记追加在 objective 末尾持久化（SessionGoal 无独立字段，保持存储兼容）。 */
export const GOAL_VERIFY_MARKER = '【验证】'
export const MAX_GOAL_VERIFY_CHARS = 1000

export type GoalSlash =
  | { kind: 'start'; objective: string; verify?: string }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'clear' }
  | { kind: 'status' }

export function newGoalId() {
  return `goal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function goalFromConfig(raw: unknown): SessionGoal | undefined {
  return normalizeSessionGoal(raw)
}

/**
 * 从 `/goal` 参数中抽出 `--verify "<cmd>"`（也支持 `'<cmd>'`、`` `<cmd>` ``、`--verify=<cmd>`、
 * 或不加引号时取到行尾）。返回剩余目标文本与验证命令。
 */
export function extractGoalVerify(rest: string): { objective: string; verify?: string } {
  const re = /(?:^|\s)--verify(?:=|\s+)(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|`([^`]*)`|(\S[\s\S]*))/
  const match = rest.match(re)
  if (!match) return { objective: rest.trim() }
  const quoted = match[1] !== undefined ? match[1].replace(/\\(.)/g, '$1') : (match[2] ?? match[3])
  const verify = (quoted ?? match[4] ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_GOAL_VERIFY_CHARS)
  const objective = `${rest.slice(0, match.index ?? 0)} ${rest.slice((match.index ?? 0) + match[0].length)}`
    .replace(/\s+/g, ' ')
    .trim()
  return verify ? { objective, verify } : { objective }
}

export function parseGoalSlash(text: string): GoalSlash | null {
  const trimmed = text.trim()
  const match = trimmed.match(/^\/goal(?:\s+([\s\S]*))?$/i)
  if (!match) return null
  const rest = (match[1] ?? '').trim()
  if (!rest) return { kind: 'status' }
  const head = rest.split(/\s+/, 1)[0]?.toLowerCase() ?? ''
  if (head === 'pause' && rest.slice(head.length).trim() === '') return { kind: 'pause' }
  if (head === 'resume' && rest.slice(head.length).trim() === '') return { kind: 'resume' }
  if (head === 'clear' && rest.slice(head.length).trim() === '') return { kind: 'clear' }
  const { objective, verify } = extractGoalVerify(rest)
  if (!verify) return { kind: 'start', objective: rest.slice(0, 4000) }
  if (!objective) return { kind: 'start', objective: rest.slice(0, 4000) }
  // 调用方直接把 objective 存进 SessionGoal；验证命令以标记嵌入，续跑时再拆出。
  const suffix = ` ${GOAL_VERIFY_MARKER}${verify}`
  return {
    kind: 'start',
    objective: `${objective.slice(0, Math.max(0, 4000 - suffix.length))}${suffix}`,
    verify,
  }
}

/** 拆出 objective 中嵌入的验证命令。 */
export function splitGoalObjective(objective: string): { objective: string; verify?: string } {
  const idx = objective.lastIndexOf(GOAL_VERIFY_MARKER)
  if (idx < 0) return { objective: objective.trim() }
  const verify = objective.slice(idx + GOAL_VERIFY_MARKER.length).trim()
  const head = objective.slice(0, idx).trim()
  if (!verify || !head) return { objective: objective.trim() }
  return { objective: head, verify }
}

/** 回合预算进度：`第 3/32 回合，剩余 29`。 */
export function formatGoalProgress(goal: Pick<SessionGoal, 'turns'>, maxTurns = MAX_GOAL_TURNS): string {
  const used = Math.max(0, Math.min(maxTurns, Math.floor(goal.turns || 0)))
  const current = Math.min(maxTurns, used + 1)
  return `第 ${current}/${maxTurns} 回合，剩余 ${Math.max(0, maxTurns - used)}`
}

/** 预算耗尽时写入 goal.summary 的说明。 */
export function goalBudgetSummary(goal: Pick<SessionGoal, 'turns'>, maxTurns = MAX_GOAL_TURNS): string {
  return `达到 ${Math.max(goal.turns, maxTurns)} 回合上限（${maxTurns}），目标未完成`
}

export function continuationPrompt(goal: SessionGoal) {
  const { objective, verify } = splitGoalObjective(goal.objective)
  const evidence = verify
    ? `完成前必须运行验证命令 \`${verify}\` 并确认通过，在 goal_complete 的 summary 中引用其关键输出作为证据；验证失败就继续修复，不要调用 goal_complete。`
    : '完成后必须调用 goal_complete，并在 summary 中列出可核验的证据（运行过的测试/命令及结果、改动的文件或页面）；不要只口头说做完。'
  return `${GOAL_CONTINUE_PREFIX} 目标尚未完成（goal_id=${goal.id}，${formatGoalProgress(goal)}）。对照已有证据继续推进，${evidence}确实无法推进时调用 goal_blocked 说明原因。目标：${objective}`
}

export function decideGoalContinuation(input: {
  goal: SessionGoal | undefined
  aborted: boolean
  inboxLength: number
}): 'continue' | 'stop' | 'budget' {
  if (input.aborted || input.inboxLength > 0) return 'stop'
  if (!input.goal || input.goal.status !== 'pursuing') return 'stop'
  if (input.goal.turns >= MAX_GOAL_TURNS) return 'budget'
  return 'continue'
}
