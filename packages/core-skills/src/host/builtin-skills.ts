import type { SkillRecord } from './store.ts'

export interface BuiltinSkillDef {
  readonly id: string
  readonly name: string
  readonly nameEn: string
  readonly description: string
  readonly descriptionEn: string
  readonly builtin: true
  readonly enabled: true
  readonly source: 'builtin'
  readonly tags: readonly string[]
  readonly emoji: string
  readonly notes: string
}

const BUILTIN_SKILL_TIMESTAMP = Date.UTC(2025, 0, 1)

const BIU_ORCHESTRATE_NOTES = `# BIU 多代理编排指南（biu-orchestrate）

本指南沉淀 BIU 工作台多代理协同、异步派活、Worktree 隔离、赛马（race）与流水线 DAG 编排的标准约定。

## 1. 适用时机

在以下场景中启用多代理编排，而不是把所有工作堆在单个上下文里串行执行：
- **并行开发**：任务可拆分为多个无文件重叠的独立模块或分片，同时推进。
- **委派独立子任务**：需要独立的调研、测试、审查、文档整理或定向修复。
- **方案赛马（Race）**：同一问题希望对比多种实现思路（例如极简方案 vs 完整方案、或不同模型对比）。
- **分棒流水线接力（DAG Pipeline）**：明确有上下游依赖的多阶段流程（如规划 → 实现 → 独立验收）。
- **跨模型协作**：按任务特性给不同子代理分配最合适的模型或模板（例如原生模型与 ACP 代理混编）。

## 2. Worktree 隔离铁律

- 凡是涉及修改代码的多代理任务，**每个写入型代理必须拥有独立的 Git worktree**，严禁多个写入型代理共享同一个工作目录。
- 所有新 worktree 统一基于最新 \`origin/main\` 创建在 \`.worktrees/<branch>\` 下（先 \`git fetch origin\` 确认基准最新）。
- **优先使用一等命令 \`biu spawn\`** 自动创建或复用 worktree 并绑定到新代理的 \`projectPath\`：
  \`\`\`bash
  biu spawn "实现模块 A" --worktree feat/module-a --model agy --prompt "你的任务说明" --json
  \`\`\`
- 只读调研/审查代理可以共享同一只读目录，但不得产生未提交改动。

## 3. 一等编排命令速查

| 动作 | 命令示例 | 说明 |
| :--- | :--- | :--- |
| 派新代理 | \`biu spawn "<title>" --worktree <branch> --model <preset> --template <id> --prompt "<task>" --json\` | 自动建/复用 worktree、创建代理并异步派发首条指令（需要同步等结果才加 \`--wait\`） |
| 给已有代理发指令 | \`biu send <agentId> "<prompt>" [--wait] [--json]\` | 默认异步入队（\`wait: false\`），复用 \`/agents\` 的权限与防环路校验 |
| 查看代理列表 | \`biu agents --json\` | 查看全部代理状态（\`working\` / \`waiting\` / \`idle\` / \`error\`）与基础信息 |
| 增量巡检进度 | \`biu action /agents/<id> progress --set afterSeq=<seq> --json\` | 按事件序号增量拉取该代理的最新输出与工具进展，避免全量刷屏 |
| 查看代理详情 | \`biu action /agents/<id> inspect --json\` | 检查代理当前生效配置、模型、工作目录与运行状态 |
| 取消正在运行的回合 | \`biu action /agents/<id> cancel --json\` | 中止失控或已过期的子代理当前回合 |
| 清理代理 | \`biu rm /agents/<id>\`（彻底清理加 \`--purge\`） | 默认软删除进回收站；确认不再需要历史轨迹时才加 \`--purge\` |

## 4. 异步派活原则

- **默认异步派发**：调用 \`biu spawn\` 或 \`biu send\` 时**默认不加 \`--wait\`**，先一口气把所有可并行的子任务全部派发出去，避免串行死等。
- **增量巡检**：派发完成后，通过 \`biu agents --json\` 查看全局状态，并对活跃子代理用 \`biu action /agents/<id> progress --set afterSeq=<seq>\` 增量跟进最新进展。
- 仅在确实需要立即拿回单个短任务结果作为下一步输入时，才显式使用 \`--wait\`。

## 5. 赛马模式约定（Race）

- 同题异解的并行探索统一使用分支前缀 \`race/<topic>/<variant>\`（例如 \`race/auth-refactor/minimal\`、\`race/auth-refactor/full\`）。
- 推荐直接传入 \`--race <topic>/<variant>\`（自动规范化为 \`--worktree race/<topic>/<variant>\`）：
  \`\`\`bash
  biu spawn "方案 A：极简实现" --race auth-refactor/minimal --model agy --prompt "..." --json
  biu spawn "方案 B：完整重构" --race auth-refactor/full --model claude-code --prompt "..." --json
  \`\`\`
- 遵循该前缀约定后，BIU 侧栏与工作台会自动将同一 \`<topic>\` 下的候选分支归组对比，方便选优合入。

## 6. 流水线 DAG 约定（dependsOn / handoffMode / pipelinePrompt）

- **同 worktree 铁律**：所有通过 \`dependsOn\` 相连的节点（包括只读规划棒）必须处于同一 \`projectPath\`（同一 worktree），否则不会成线也不会自动交接。
- **\`pipelineTitle\` 语义**：\`--pipeline-title\` 是整条流水线的共用名称，单棒名称写在 \`biu spawn "<单棒标题>"\` 的 \`<title>\` 参数里。
- 有先后依赖的多棒接力任务，通过代理配置字段声明有向无环图（DAG）：
  - \`dependsOn\`：声明前置上游代理 ID 数组，所有上游完成后才触发下游。
  - \`handoffMode\`：\`manual\`（默认，上游完成后等待人工或 Coordinator 确认再接棒）或 \`auto\`（上游完成后自动携带交接上下文唤醒下游）。
  - \`pipelinePrompt\`：预设下游接棒时的执行指令。
- 使用 \`biu spawn\` 编排流水线示例：
  \`\`\`bash
  biu spawn "第 2 棒：集成验收" --depends-on <upstreamId> --handoff-mode manual --prompt "基于上游产出执行验收" --json
  \`\`\`

## 7. 单人管 Git 原则

- **Worker 边界**：每个 Worker 代理只负责在自己的 worktree 与明确分配的文件边界内编码、运行局部测试并汇报结果。
- **严禁 Worker 操作共享 Git 历史**：Worker **禁止**自行 \`git rebase\`、\`git merge\` 到 \`main\`、\`git push\` 或创建/合并 PR，防止并发冲突与互相覆盖。
- **Coordinator 独占集成**：统一由 Coordinator（集成者）按依赖顺序合入各 Worker 分支、解决冲突、执行全量校验与回归测试，并统一提交 PR。

## 8. 禁止手动调用 \`biu notify\` / \`notify\`

- 常规任务进度汇报、阶段完成或等待输入时，**严禁手动调用 \`biu notify\` CLI 命令或 \`notify\` MCP 工具**。
- BIU 内置的 \`agent-state-notifier\` 会在代理进入完成、待确认或错误状态时自动推送通知；手动调用会产生重复告警噪音。

## 9. 防套娃边界

- 子代理收到明确的原子任务后应直接执行并向父代理回报结果，**不得无故二次派生孙代理**。
- BIU 在原生引擎与 ACP 跨进程回调链路均实施派生深度保护（**默认上限 3 层**，超限时服务端返回 403 \`AGENT_SPAWN_DEPTH_EXCEEDED\`），同时拦截自发与调用环路（\`AGENT_CALL_CYCLE_DETECTED\`）。
- 一旦触发深度上限或检测到环路拦截，应**立即停止继续派生并如实上报告知父代理**，由父代理决定后续调度。
`

export const BUILTIN_SKILLS: readonly BuiltinSkillDef[] = Object.freeze([
  Object.freeze({
    id: 'biu-orchestrate',
    name: 'BIU 多代理编排指南',
    nameEn: 'BIU Multi-Agent Orchestration Guide',
    description: '多代理并行开发、worktree 隔离、异步派活、赛马（race）与流水线 DAG 编排规范（按需读取）',
    descriptionEn:
      'Multi-agent parallel development, worktree isolation, async dispatch, racing, and DAG pipeline conventions (read on demand)',
    builtin: true,
    enabled: true,
    source: 'builtin',
    tags: Object.freeze(['orchestration', 'builtin']),
    emoji: '🧭',
    notes: BIU_ORCHESTRATE_NOTES,
  }),
])

const BUILTIN_SKILL_BY_ID = new Map<string, BuiltinSkillDef>(
  BUILTIN_SKILLS.map((skill) => [skill.id, skill]),
)

export function getBuiltinSkill(id: string): BuiltinSkillDef | null {
  const key = String(id ?? '').trim()
  if (!key) return null
  return BUILTIN_SKILL_BY_ID.get(key) ?? null
}

export function isBuiltinSkill(id: string): boolean {
  return getBuiltinSkill(id) !== null
}

export function builtinSkillToRecord(def: BuiltinSkillDef): SkillRecord & { builtin: true } {
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    enabled: def.enabled,
    source: def.source,
    notes: def.notes,
    tags: [...def.tags],
    emoji: def.emoji,
    createdAt: BUILTIN_SKILL_TIMESTAMP,
    updatedAt: BUILTIN_SKILL_TIMESTAMP,
    builtin: true,
  }
}

export function builtinSkillRecords(): Array<SkillRecord & { builtin: true }> {
  return BUILTIN_SKILLS.map(builtinSkillToRecord)
}

export function createBuiltinReadOnlyError(
  id: string,
  op: 'update' | 'delete' | 'write',
): Error & { status: number } {
  const actionLabel =
    op === 'delete' ? '删除' : op === 'update' ? '修改' : '覆盖'
  const err = new Error(
    `内置只读技能 ${id} 不允许${actionLabel}；如需自定义请新建一条技能记录`,
  ) as Error & { status: number }
  err.status = 403
  return err
}
