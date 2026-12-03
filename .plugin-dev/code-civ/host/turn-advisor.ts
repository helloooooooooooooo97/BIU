/** 文明指标与「下一回合」战略建议队列引擎。 */
import {
  type CivConfig,
  type CivEraId,
  type CivHexTile,
  type CivMetrics,
  type CivTurnAction,
  type CivUnit,
  type HexCoord,
  type RdEdge,
  type RdNode,
} from '../shared/types.ts'

const CAPITAL_COORD: HexCoord = { q: 0, r: 0 }

const ERA_LADDER: ReadonlyArray<{ id: CivEraId; label: string; minScience: number }> = [
  { id: 'cybernetic', label: '智脑时代', minScience: 18 },
  { id: 'automation', label: '自动化时代', minScience: 10 },
  { id: 'industrial', label: '工业时代', minScience: 5 },
  { id: 'classical', label: '古典时代', minScience: 2 },
  { id: 'pioneer', label: '开荒时代', minScience: 0 },
]

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}

function resolveEra(science: number): { era: CivEraId; eraLabel: string } {
  for (const tier of ERA_LADDER) {
    if (science >= tier.minScience) {
      return { era: tier.id, eraLabel: tier.label }
    }
  }
  return { era: 'pioneer', eraLabel: '开荒时代' }
}

export function computeMetricsAndTurnQueue(
  graph: { nodes: readonly RdNode[]; edges: readonly RdEdge[] },
  tiles: readonly CivHexTile[],
  units: readonly CivUnit[],
  config: CivConfig,
  turnNumber: number,
  options?: { chronicledIds?: ReadonlySet<string> },
): { metrics: CivMetrics; turnQueue: CivTurnAction[] } {
  const { nodes, edges } = graph
  const nodeById = new Map<string, RdNode>(nodes.map((n) => [n.id, n]))
  const coordByNodeId = new Map<string, HexCoord>()
  for (const tile of tiles) {
    if (tile.nodeId) coordByNodeId.set(tile.nodeId, tile.coord)
  }

  // 1. Compute Civilization Metrics
  const doneWorkItems = nodes.filter((n) => n.kind === 'work_item' && n.stage === 'done').length
  const doneMilestones = nodes.filter((n) => n.kind === 'milestone' && n.stage === 'done').length
  const science = doneWorkItems + doneMilestones * 3

  const activeP0 = nodes.filter(
    (n) => n.kind === 'incident' && n.stage !== 'done' && n.priority === 'P0',
  ).length
  const activeP1 = nodes.filter(
    (n) => n.kind === 'incident' && n.stage !== 'done' && n.priority === 'P1',
  ).length
  const failedGates = nodes.filter(
    (n) => n.kind === 'quality_gate' && n.gate?.passed === false,
  ).length
  const fusedCount = nodes.filter((n) => n.fused && n.stage !== 'done').length

  const stability = clamp(
    100 - activeP0 * 22 - activeP1 * 8 - failedGates * 12 - fusedCount * 18,
    0,
    100,
  )

  const maxConcurrent = Math.max(1, config.safety.maxConcurrent)
  const activeNodes = nodes.filter(
    (n) =>
      (n.kind === 'work_item' || n.kind === 'incident') &&
      (n.stage === 'active' || n.stage === 'verifying'),
  ).length
  const workingUnits = units.filter((u) => u.state === 'working' || u.state === 'moving').length
  const blockedNodes = nodes.filter((n) => n.stage === 'blocked').length

  const concurrencyRatio = Math.min(1, Math.max(activeNodes, workingUnits) / maxConcurrent)
  const production = clamp(
    Math.round(35 + concurrencyRatio * 45 + Math.min(20, doneWorkItems * 5) - blockedNodes * 15),
    0,
    100,
  )

  const goldenAge = stability >= 85 && science >= 3
  const { era, eraLabel } = resolveEra(science)

  // Compute activeWonder from milestones + contributes_to edges
  const contributorsByMilestone = new Map<string, RdNode[]>()
  for (const edge of edges) {
    if (edge.kind !== 'contributes_to') continue
    const contributor = nodeById.get(edge.fromId)
    if (!contributor) continue
    const list = contributorsByMilestone.get(edge.toId) ?? []
    list.push(contributor)
    contributorsByMilestone.set(edge.toId, list)
  }

  const milestones = nodes.filter((n) => n.kind === 'milestone')
  const inProgressMilestones = milestones
    .filter((m) => m.stage !== 'done')
    .sort((a, b) => (b.progress !== a.progress ? b.progress - a.progress : a.id.localeCompare(b.id)))
  const featuredMilestone = inProgressMilestones[0] ?? milestones[0]

  let activeWonder: CivMetrics['activeWonder']
  if (featuredMilestone) {
    const contributors = contributorsByMilestone.get(featuredMilestone.id) ?? []
    const doneCount = contributors.filter((n) => n.stage === 'done').length
    const totalCount = contributors.length
    activeWonder = {
      milestoneId: featuredMilestone.id,
      title: featuredMilestone.title,
      progress: featuredMilestone.progress,
      doneCount,
      totalCount,
    }
  }

  const metrics: CivMetrics = {
    era,
    eraLabel,
    turn: Math.max(1, Math.round(turnNumber || 1)),
    science,
    production,
    stability,
    goldenAge,
    ...(activeWonder ? { activeWonder } : {}),
  }

  // 2. Compute Prioritized Turn Queue
  const actions: CivTurnAction[] = []
  const chronicled = options?.chronicledIds
  const coordOf = (nodeId: string): HexCoord => coordByNodeId.get(nodeId) ?? CAPITAL_COORD
  const busyPenalty = (node: RdNode): number => (node.busy ? -35 : 0)

  for (const node of nodes) {
    if (node.kind === 'domain') continue

    // Fused node must be reset first
    if (node.fused && node.stage !== 'done') {
      actions.push({
        id: `reset_fuse:${node.id}`,
        nodeId: node.id,
        coord: coordOf(node.id),
        urgency: 90 + node.blockingIds.length * 6 + (node.priority === 'P0' ? 4 : 0),
        category: 'reset_fuse',
        title: `解除熔断：${node.title}`,
        reason: `连续重试 ${node.retries}/${config.safety.maxRetries} 次已触发熔断，需复核后重置`,
        ctaLabel: '🔓 解除熔断',
        dispatch: { action: 'reset-fuse', targetNodeId: node.id },
      })
      continue
    }

    // 1. Unblock: non-done node blocking downstream items (highest priority!)
    if (
      (node.kind === 'incident' || node.kind === 'work_item') &&
      node.stage !== 'done' &&
      node.blockingIds.length > 0
    ) {
      const blockedCount = node.blockingIds.length
      const firstBlocked = nodeById.get(node.blockingIds[0]!)
      const prioBoost = node.priority === 'P0' ? 14 : node.priority === 'P1' ? 7 : 2
      const isIncident = node.kind === 'incident'
      actions.push({
        id: `unblock:${node.id}`,
        nodeId: node.id,
        coord: coordOf(node.id),
        urgency: 100 + blockedCount * 15 + prioBoost + busyPenalty(node),
        category: 'unblock',
        title: `解阻：${node.title}`,
        reason: `正阻塞 ${blockedCount} 项下游工作${firstBlocked ? `（如「${firstBlocked.title}」）` : ''}，优先打通主线`,
        ctaLabel: isIncident ? '⚔️ 派消防官解阻' : '🏗️ 优先打通前置',
        dispatch: isIncident
          ? { action: 'fix', targetNodeId: node.id, role: 'fixer' }
          : { action: 'build', targetNodeId: node.id, role: 'builder' },
      })
      continue
    }

    // 2. Defend Gate: failed quality_gate (or unmeasured gate with command)
    if (node.kind === 'quality_gate') {
      if (node.gate?.passed === false) {
        actions.push({
          id: `defend_gate:${node.id}`,
          nodeId: node.id,
          coord: coordOf(node.id),
          urgency: 92 + busyPenalty(node),
          category: 'defend_gate',
          title: `守卫门禁：${node.title}`,
          reason: `门禁指标 ${node.gate.latest ?? '异常'} 超出阈值 ${node.gate.threshold ?? '基线'}，城墙防线告警`,
          ctaLabel: '🛡️ 复测门禁',
          dispatch: {
            action: 'run-gate',
            targetNodeId: node.id,
            role: 'qa',
            spawnIncidentOnFail: true,
          },
        })
      } else if (node.gate?.passed === null && node.gate.command) {
        actions.push({
          id: `defend_gate:${node.id}`,
          nodeId: node.id,
          coord: coordOf(node.id),
          urgency: 38 + busyPenalty(node),
          category: 'defend_gate',
          title: `巡检门禁：${node.title}`,
          reason: '尚无最新门禁读数，建议执行一次基线校验',
          ctaLabel: '🛡️ 运行门禁',
          dispatch: {
            action: 'run-gate',
            targetNodeId: node.id,
            role: 'qa',
            spawnIncidentOnFail: true,
          },
        })
      }
      continue
    }

    // 3. Complete Wonder: done milestone ready to chronicle
    if (node.kind === 'milestone') {
      if ((node.stage === 'done' || node.progress >= 1) && !chronicled?.has(node.id)) {
        actions.push({
          id: `complete_wonder:${node.id}`,
          nodeId: node.id,
          coord: coordOf(node.id),
          urgency: 44 + busyPenalty(node),
          category: 'complete_wonder',
          title: `奇观纪事：${node.title}`,
          reason: '里程碑奇观已达标落成，适合派遣史官沉淀架构复盘与纪事',
          ctaLabel: '📜 史官复盘',
          dispatch: { action: 'chronicle', targetNodeId: node.id, role: 'chronicler' },
        })
      }
      continue
    }

    // 4. Verifying nodes -> QA verify
    if (node.stage === 'verifying') {
      const prioBoost = node.priority === 'P0' ? 8 : node.priority === 'P1' ? 4 : 0
      actions.push({
        id: `verify:${node.id}`,
        nodeId: node.id,
        coord: coordOf(node.id),
        urgency: 70 + prioBoost + busyPenalty(node),
        category: 'verify',
        title: `待验收：${node.title}`,
        reason:
          node.gateIds.length > 0
            ? `关联 ${node.gateIds.length} 道验收门禁，请质检官回归验证并交付`
            : '已完成开发/修复，等待质检官回归验收',
        ctaLabel: '🛡️ 派质检官验收',
        dispatch: { action: 'verify', targetNodeId: node.id, role: 'qa' },
      })
      continue
    }

    // 5. Unresolved Incident -> Fixer
    if (node.kind === 'incident' && node.stage !== 'done') {
      const base = node.priority === 'P0' ? 86 : node.priority === 'P1' ? 74 : 62
      actions.push({
        id: `fix_incident:${node.id}`,
        nodeId: node.id,
        coord: coordOf(node.id),
        urgency: base + busyPenalty(node),
        category: 'fix_incident',
        title: `清剿缺陷：${node.title}`,
        reason: `${node.priority} 级缺陷正在削弱帝国稳定度${node.failureSummary ? `（${node.failureSummary.slice(0, 32)}）` : ''}`,
        ctaLabel: '⚔️ 派消防官修复',
        dispatch: { action: 'fix', targetNodeId: node.id, role: 'fixer' },
      })
      continue
    }

    // 6. Unblocked backlog / idle-active work_item -> Builder
    if (node.kind === 'work_item' && node.stage === 'backlog') {
      const prioBoost = node.priority === 'P0' ? 10 : node.priority === 'P1' ? 5 : 0
      const wonderBoost = node.milestoneId ? 4 : 0
      actions.push({
        id: `build:${node.id}`,
        nodeId: node.id,
        coord: coordOf(node.id),
        urgency: 56 + prioBoost + wonderBoost + busyPenalty(node),
        category: 'build',
        title: `建设需求：${node.title}`,
        reason: node.milestoneId
          ? `${node.priority} 级未阻塞需求，推进后可直接拉升世界奇观进度`
          : `${node.priority} 级待规划需求，可立即派遣建造者开工`,
        ctaLabel: '🏗️ 派建造者构建',
        dispatch: { action: 'build', targetNodeId: node.id, role: 'builder' },
      })
      continue
    }

    if (node.kind === 'work_item' && node.stage === 'active' && !node.busy) {
      const prioBoost = node.priority === 'P0' ? 8 : node.priority === 'P1' ? 4 : 0
      actions.push({
        id: `build:${node.id}`,
        nodeId: node.id,
        coord: coordOf(node.id),
        urgency: 46 + prioBoost,
        category: 'build',
        title: `继续推进：${node.title}`,
        reason: '需求处于开发中且当前无活跃单位值守，可续派建造者推进至待验收',
        ctaLabel: '🏗️ 续派建造者',
        dispatch: { action: 'build', targetNodeId: node.id, role: 'builder' },
      })
    }
  }

  // Fallback Scout action when queue is light or empty
  if (actions.length < 3) {
    actions.push({
      id: 'scout:capital',
      coord: CAPITAL_COORD,
      urgency: actions.length === 0 ? 50 : 20,
      category: 'scout',
      title: '派遣斥候巡检疆域',
      reason: '扫描代码库改动、未闭环页面与门禁基线，拨开战争迷雾',
      ctaLabel: '🔭 派遣斥候',
      dispatch: { action: 'scout', role: 'scout' },
    })
  }

  actions.sort((a, b) => (b.urgency !== a.urgency ? b.urgency - a.urgency : a.id.localeCompare(b.id)))

  return { metrics, turnQueue: actions }
}
