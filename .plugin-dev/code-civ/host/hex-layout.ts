/** 确定性六边形沙盘布局与寻路引擎：轴坐标 (q, r) 城区聚类、海岸与羊皮纸战争迷雾环、邻接加成与 BFS 单位寻路。 */
import {
  HEX_DIRECTIONS,
  hexDistance,
  hexKey,
  hexNeighbors,
  type CivConfig,
  type CivDistrictSummary,
  type CivHexTile,
  type DistrictColorKey,
  type HexBiome,
  type HexCoord,
  type RdEdge,
  type RdNode,
} from '../shared/types.ts'

export type CivHexLayoutResult = {
  tiles: CivHexTile[]
  districts: CivDistrictSummary[]
  nodeCoords: Map<string, HexCoord>
}

const CAPITAL_COORD: HexCoord = { q: 0, r: 0 }
const CAPITAL_KEY = hexKey(CAPITAL_COORD)

function isValidCoord(c: unknown): c is HexCoord {
  if (!c || typeof c !== 'object') return false
  const obj = c as { q?: unknown; r?: unknown }
  return (
    typeof obj.q === 'number' &&
    typeof obj.r === 'number' &&
    Number.isFinite(obj.q) &&
    Number.isFinite(obj.r)
  )
}

function normalizeCoord(c: HexCoord): HexCoord {
  return { q: Math.round(c.q), r: Math.round(c.r) }
}

function hashCoord(q: number, r: number): number {
  let h = (q * 374761393 + r * 668265263) ^ 0x5bd1e995
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return (h ^ (h >>> 16)) >>> 0
}

/** 生成从圆心向外扩展的确定性六边形螺旋环坐标序列（不含 (0,0)）。 */
function hexSpiral(maxRadius: number): HexCoord[] {
  const result: HexCoord[] = []
  for (let radius = 1; radius <= maxRadius; radius++) {
    let q = HEX_DIRECTIONS[4]!.q * radius
    let r = HEX_DIRECTIONS[4]!.r * radius
    for (let side = 0; side < 6; side++) {
      const dir = HEX_DIRECTIONS[side]!
      for (let step = 0; step < radius; step++) {
        result.push({ q, r })
        q += dir.q
        r += dir.r
      }
    }
  }
  return result
}

function sectorDirectionOrder(domainCount: number): number[] {
  if (domainCount <= 1) return [0]
  if (domainCount === 2) return [0, 3]
  if (domainCount === 3) return [0, 2, 4]
  if (domainCount === 4) return [0, 1, 3, 4]
  return [0, 1, 2, 3, 4, 5]
}

function axialDot(a: HexCoord, b: HexCoord): number {
  const ax = a.q + a.r * 0.5
  const az = a.r * 0.8660254
  const bx = b.q + b.r * 0.5
  const bz = b.r * 0.8660254
  return ax * bx + az * bz
}

function pickTerrainBiome(coord: HexCoord, node?: RdNode): { biome: HexBiome; elevation: number } {
  if (node) {
    if (node.kind === 'incident') {
      if (node.stage !== 'done' && (node.priority === 'P0' || node.fused)) {
        return { biome: 'volcanic', elevation: 0.22 }
      }
      return { biome: 'hills', elevation: 0.22 }
    }
    if (node.kind === 'quality_gate') {
      return { biome: 'hills', elevation: 0.3 }
    }
    if (node.kind === 'milestone') {
      return { biome: 'hills', elevation: 0.32 }
    }
    if (node.kind === 'domain') {
      return { biome: 'plains', elevation: 0.22 }
    }
  }
  const h = hashCoord(coord.q, coord.r) % 100
  if (h < 68) return { biome: 'plains', elevation: 0.16 }
  if (h < 86) return { biome: 'hills', elevation: 0.25 }
  return { biome: 'forest', elevation: 0.19 }
}

function cubeRound(qf: number, rf: number): HexCoord {
  const sf = -qf - rf
  let rq = Math.round(qf)
  let rr = Math.round(rf)
  const rs = Math.round(sf)

  const qDiff = Math.abs(rq - qf)
  const rDiff = Math.abs(rr - rf)
  const sDiff = Math.abs(rs - sf)

  if (qDiff > rDiff && qDiff > sDiff) {
    rq = -rr - rs
  } else if (rDiff > sDiff) {
    rr = -rq - rs
  }
  return { q: rq === 0 ? 0 : rq, r: rr === 0 ? 0 : rr }
}

/** 直线轴坐标插值（BFS 不可达时的优雅降级路径）。 */
function axialLine(from: HexCoord, to: HexCoord): HexCoord[] {
  const dist = hexDistance(from, to)
  if (dist <= 0) return [from]
  const path: HexCoord[] = []
  for (let i = 0; i <= dist; i++) {
    const t = i / dist
    const pt = cubeRound(from.q + (to.q - from.q) * t, from.r + (to.r - from.r) * t)
    const prev = path[path.length - 1]
    if (!prev || prev.q !== pt.q || prev.r !== pt.r) {
      path.push(pt)
    }
  }
  return path
}

/** 在可通行陆地/浅滩六边形上执行 BFS 寻路，不可达时回退为轴坐标直线。 */
export function findHexPath(
  from: HexCoord,
  to: HexCoord,
  tiles: readonly CivHexTile[],
): HexCoord[] {
  const start = normalizeCoord(from)
  const goal = normalizeCoord(to)
  const startKey = hexKey(start)
  const goalKey = hexKey(goal)
  if (startKey === goalKey) return [start]

  const passable = new Set<string>([startKey, goalKey])
  for (const tile of tiles) {
    if (tile.biome !== 'ocean' && tile.biome !== 'fog') {
      passable.add(hexKey(tile.coord))
    }
  }

  const queue: HexCoord[] = [start]
  const visited = new Set<string>([startKey])
  const parent = new Map<string, HexCoord>()

  let head = 0
  while (head < queue.length) {
    const curr = queue[head++]!
    const currKey = hexKey(curr)
    if (currKey === goalKey) {
      const path: HexCoord[] = []
      let step: HexCoord | undefined = curr
      while (step) {
        path.push(step)
        const sk = hexKey(step)
        if (sk === startKey) break
        step = parent.get(sk)
      }
      return path.reverse()
    }
    for (const next of hexNeighbors(curr)) {
      const nk = hexKey(next)
      if (visited.has(nk) || !passable.has(nk)) continue
      visited.add(nk)
      parent.set(nk, curr)
      queue.push(next)
    }
  }

  return axialLine(start, goal)
}

export function buildCivHexLayout(
  graph: { nodes: readonly RdNode[]; edges: readonly RdEdge[] },
  config: CivConfig,
): CivHexLayoutResult {
  const nodes = [...graph.nodes]
  const nodeById = new Map<string, RdNode>(nodes.map((n) => [n.id, n]))
  const domains = nodes
    .filter((n) => n.kind === 'domain')
    .sort((a, b) => a.id.localeCompare(b.id))
  const milestones = nodes
    .filter((n) => n.kind === 'milestone')
    .sort((a, b) => a.id.localeCompare(b.id))

  const nodeCoords = new Map<string, HexCoord>()
  const coordToNodeId = new Map<string, string>()
  const landCoords = new Map<string, { coord: HexCoord; domainId?: string }>()

  const claimHex = (coord: HexCoord, nodeId?: string, domainId?: string): HexCoord => {
    const clean = normalizeCoord(coord)
    const key = hexKey(clean)
    if (nodeId) {
      nodeCoords.set(nodeId, clean)
      coordToNodeId.set(key, nodeId)
    }
    const existing = landCoords.get(key)
    landCoords.set(key, {
      coord: clean,
      domainId: domainId ?? existing?.domainId,
    })
    return clean
  }

  const isNodeSlotFree = (coord: HexCoord): boolean => {
    const key = hexKey(coord)
    return !coordToNodeId.has(key)
  }

  // 1. Claim land tiles for any user-placed native Agents first (auto-promoting ocean/fog -> land)
  for (const placed of config.placedUnits ?? []) {
    if (isValidCoord(placed?.coord)) {
      claimHex(placed.coord)
    }
  }

  // 2. Apply user pinnedCoords first (including (0, 0) — fully freeform!)
  const pinned = config.pinnedCoords ?? {}
  for (const [nodeId, rawCoord] of Object.entries(pinned)) {
    const node = nodeById.get(nodeId)
    if (!node || !isValidCoord(rawCoord)) continue
    const clean = normalizeCoord(rawCoord)
    if (!isNodeSlotFree(clean)) continue
    const domId = node.kind === 'domain' ? node.id : node.domainId
    claimHex(clean, node.id, domId)
  }

  const spiralCoords = hexSpiral(10)

  const pickNearestFree = (origin: HexCoord, preferDir?: HexCoord): HexCoord => {
    if (isNodeSlotFree(origin)) return origin
    const candidates: HexCoord[] = []
    for (const offset of spiralCoords) {
      const c = { q: origin.q + offset.q, r: origin.r + offset.r }
      if (isNodeSlotFree(c)) {
        candidates.push(c)
        if (candidates.length >= 24) break
      }
    }
    candidates.sort((a, b) => {
      const da = hexDistance(a, origin)
      const db = hexDistance(b, origin)
      if (da !== db) return da - db
      if (preferDir) {
        const alignA = axialDot(a, preferDir)
        const alignB = axialDot(b, preferDir)
        if (Math.abs(alignA - alignB) > 1e-4) return alignB - alignA
      }
      if (a.q !== b.q) return a.q - b.q
      return a.r - b.r
    })
    return candidates[0] ?? { q: origin.q + 1, r: origin.r }
  }

  // 3. Place each Domain anchor in its own 60°-quantized sector and cluster its member nodes tightly
  const dirOrder = sectorDirectionOrder(domains.length)
  const domainAnchorById = new Map<string, HexCoord>()
  const domainDirById = new Map<string, HexCoord>()
  const domainTilesById = new Map<string, HexCoord[]>()

  const registerDomainTile = (domainId: string, coord: HexCoord) => {
    const list = domainTilesById.get(domainId) ?? []
    const key = hexKey(coord)
    if (!list.some((c) => hexKey(c) === key)) {
      list.push(coord)
    }
    domainTilesById.set(domainId, list)
  }

  for (let i = 0; i < domains.length; i++) {
    const dom = domains[i]!
    const dirIdx = dirOrder[i % dirOrder.length]!
    const dir = HEX_DIRECTIONS[dirIdx]!
    const ringStep = 2 + Math.floor(i / dirOrder.length) * 2
    const targetAnchor: HexCoord = { q: dir.q * ringStep, r: dir.r * ringStep }
    const existing = nodeCoords.get(dom.id)
    const anchor = existing ?? claimHex(pickNearestFree(targetAnchor, dir), dom.id, dom.id)
    domainAnchorById.set(dom.id, anchor)
    domainDirById.set(dom.id, dir)
    registerDomainTile(dom.id, anchor)

    // Ensure a lush connecting land tile between Capital and the Domain sector
    const bridge: HexCoord = { q: dir.q, r: dir.r }
    const bridgeKey = hexKey(bridge)
    if (!landCoords.has(bridgeKey)) {
      landCoords.set(bridgeKey, { coord: bridge, domainId: dom.id })
      registerDomainTile(dom.id, bridge)
    }
  }

  // Collect domain members (excluding domain itself & milestone)
  const memberOrderWeight = (n: RdNode): number => {
    if (n.kind === 'work_item') return 0
    if (n.kind === 'quality_gate') return 1
    if (n.kind === 'incident') return 2
    return 3
  }

  for (const dom of domains) {
    const anchor = domainAnchorById.get(dom.id)!
    const dir = domainDirById.get(dom.id)!
    const members = nodes
      .filter((n) => n.kind !== 'domain' && n.kind !== 'milestone' && n.domainId === dom.id)
      .sort((a, b) => {
        const wa = memberOrderWeight(a)
        const wb = memberOrderWeight(b)
        if (wa !== wb) return wa - wb
        return a.id.localeCompare(b.id)
      })

    for (const member of members) {
      const existing = nodeCoords.get(member.id)
      if (existing) {
        registerDomainTile(dom.id, existing)
        continue
      }
      const placedInDomain = domainTilesById.get(dom.id) ?? [anchor]
      const frontierMap = new Map<string, HexCoord>()
      for (const tileCoord of placedInDomain) {
        for (const nb of hexNeighbors(tileCoord)) {
          const nk = hexKey(nb)
          if (!isNodeSlotFree(nb)) continue
          // Prefer not to steal another domain's claimed bridge/land tile
          const owner = landCoords.get(nk)?.domainId
          if (owner && owner !== dom.id) continue
          frontierMap.set(nk, nb)
        }
      }

      const candidates = [...frontierMap.values()]
      candidates.sort((a, b) => {
        const distAnchorA = hexDistance(a, anchor)
        const distAnchorB = hexDistance(b, anchor)
        if (distAnchorA !== distAnchorB) return distAnchorA - distAnchorB

        // Incidents sit slightly toward the outer edge of the district; work items & gates cluster tight
        const distCapA = hexDistance(a, CAPITAL_COORD)
        const distCapB = hexDistance(b, CAPITAL_COORD)
        if (member.kind === 'incident' && distCapA !== distCapB) {
          return distCapB - distCapA
        }

        const alignA = axialDot(a, dir)
        const alignB = axialDot(b, dir)
        if (Math.abs(alignA - alignB) > 1e-4) return alignB - alignA

        if (a.q !== b.q) return a.q - b.q
        return a.r - b.r
      })

      const chosen = candidates[0] ?? pickNearestFree(anchor, dir)
      claimHex(chosen, member.id, dom.id)
      registerDomainTile(dom.id, chosen)
    }
  }

  // 4. Place unassigned non-milestone nodes in clean spiral around Capital (rings 1-2+)
  const unassigned = nodes
    .filter((n) => n.kind !== 'domain' && n.kind !== 'milestone' && !nodeCoords.has(n.id))
    .sort((a, b) => a.id.localeCompare(b.id))

  for (const node of unassigned) {
    let chosen: HexCoord | undefined
    // First try spiral coords that don't belong to a specific domain
    for (const c of spiralCoords) {
      if (!isNodeSlotFree(c)) continue
      if (landCoords.get(hexKey(c))?.domainId) continue
      chosen = c
      break
    }
    if (!chosen) {
      chosen = pickNearestFree(CAPITAL_COORD)
    }
    claimHex(chosen, node.id, undefined)
  }

  // 5. Place Milestones on prominent coastal/scenic hexes near their contributing districts
  const contributorsByMilestone = new Map<string, RdNode[]>()
  for (const edge of graph.edges) {
    if (edge.kind !== 'contributes_to') continue
    const contributor = nodeById.get(edge.fromId)
    if (!contributor) continue
    const list = contributorsByMilestone.get(edge.toId) ?? []
    list.push(contributor)
    contributorsByMilestone.set(edge.toId, list)
  }

  for (let i = 0; i < milestones.length; i++) {
    const ms = milestones[i]!
    if (nodeCoords.has(ms.id)) continue

    const contributors = contributorsByMilestone.get(ms.id) ?? []
    const refCoords: HexCoord[] = []
    for (const c of contributors) {
      const cc = nodeCoords.get(c.id)
      if (cc) refCoords.push(cc)
    }
    if (ms.domainId) {
      const dc = nodeCoords.get(ms.domainId)
      if (dc) refCoords.push(dc)
    }

    let centroid: HexCoord
    if (refCoords.length > 0) {
      const avgQ = refCoords.reduce((acc, c) => acc + c.q, 0) / refCoords.length
      const avgR = refCoords.reduce((acc, c) => acc + c.r, 0) / refCoords.length
      centroid = cubeRound(avgQ, avgR)
    } else {
      const dir = HEX_DIRECTIONS[(i * 2 + 1) % 6]!
      centroid = { q: dir.q * 2, r: dir.r * 2 }
    }

    // Search coastal perimeter candidates adjacent to existing land tiles
    const coastalCandidates = new Map<string, HexCoord>()
    for (const entry of landCoords.values()) {
      for (const nb of hexNeighbors(entry.coord)) {
        const nk = hexKey(nb)
        if (landCoords.has(nk) || !isNodeSlotFree(nb)) continue
        coastalCandidates.set(nk, nb)
      }
    }

    const sortedCoastal = [...coastalCandidates.values()].sort((a, b) => {
      const da = hexDistance(a, centroid)
      const db = hexDistance(b, centroid)
      if (da !== db) return da - db
      // Prefer scenic coastal hexes with more ocean-facing open edges
      const openA = hexNeighbors(a).filter((nb) => !landCoords.has(hexKey(nb))).length
      const openB = hexNeighbors(b).filter((nb) => !landCoords.has(hexKey(nb))).length
      if (openA !== openB) return openB - openA
      if (a.q !== b.q) return a.q - b.q
      return a.r - b.r
    })

    const chosen = sortedCoastal[0] ?? pickNearestFree(centroid)
    claimHex(chosen, ms.id, ms.domainId)
  }

  // 6. Surround claimed land with Ring 1 coast, Ring 2 ocean, Ring 3 fog.
  //    When the world is completely blank (zero nodes & zero placed units), generate an open blank sea/canvas
  //    grid so users can hover, click, or drag-drop onto any (q, r) to pioneer their very first land tile!
  const coastSet = new Map<string, HexCoord>()
  const oceanSet = new Map<string, HexCoord>()
  const fogSet = new Map<string, HexCoord>()

  if (landCoords.size === 0) {
    coastSet.set(CAPITAL_KEY, CAPITAL_COORD)
    for (const c of hexSpiral(2)) {
      coastSet.set(hexKey(c), c)
    }
    for (const c of hexSpiral(4)) {
      const k = hexKey(c)
      if (!coastSet.has(k)) oceanSet.set(k, c)
    }
    for (const c of hexSpiral(5)) {
      const k = hexKey(c)
      if (!coastSet.has(k) && !oceanSet.has(k)) fogSet.set(k, c)
    }
  } else {
    for (const entry of landCoords.values()) {
      for (const nb of hexNeighbors(entry.coord)) {
        const nk = hexKey(nb)
        if (!landCoords.has(nk) && !coastSet.has(nk)) {
          coastSet.set(nk, nb)
        }
      }
    }

    for (const coord of coastSet.values()) {
      for (const nb of hexNeighbors(coord)) {
        const nk = hexKey(nb)
        if (!landCoords.has(nk) && !coastSet.has(nk) && !oceanSet.has(nk)) {
          oceanSet.set(nk, nb)
        }
      }
    }

    for (const coord of oceanSet.values()) {
      for (const nb of hexNeighbors(coord)) {
        const nk = hexKey(nb)
        if (!landCoords.has(nk) && !coastSet.has(nk) && !oceanSet.has(nk) && !fogSet.has(nk)) {
          fogSet.set(nk, nb)
        }
      }
    }
  }

  // Precompute passed quality gates linked via verified_by
  const verifiedByPassedGate = new Set<string>()
  for (const edge of graph.edges) {
    if (edge.kind !== 'verified_by') continue
    const gateNode = nodeById.get(edge.toId)
    if (gateNode?.kind === 'quality_gate' && gateNode.gate?.passed === true) {
      verifiedByPassedGate.add(edge.fromId)
    }
  }

  const domainColorById = new Map<string, DistrictColorKey>()
  for (const dom of domains) {
    domainColorById.set(dom.id, dom.districtColor ?? 'cobalt')
  }

  // 8. Build CivHexTile[] with adjacency bonuses & threat/shield signals
  const tiles: CivHexTile[] = []

  for (const [key, entry] of landCoords.entries()) {
    const nodeId = coordToNodeId.get(key)
    const node = nodeId ? nodeById.get(nodeId) : undefined
    const domainId = entry.domainId ?? (node?.kind === 'domain' ? node.id : node?.domainId)
    const districtColor = domainId ? domainColorById.get(domainId) : undefined
    const { biome, elevation } = pickTerrainBiome(entry.coord, node)

    let shielded = false
    const threatenedBy: string[] = []
    let bonusScore = 0

    if (node?.kind === 'quality_gate' && node.gate?.passed === true) {
      shielded = true
    }
    if (nodeId && verifiedByPassedGate.has(nodeId)) {
      shielded = true
    }

    for (const nb of hexNeighbors(entry.coord)) {
      const nbNodeId = coordToNodeId.get(hexKey(nb))
      if (!nbNodeId) continue
      const nbNode = nodeById.get(nbNodeId)
      if (!nbNode) continue

      if (nbNode.kind === 'quality_gate' && nbNode.gate?.passed === true) {
        shielded = true
      }
      if (
        nbNode.kind === 'incident' &&
        nbNode.stage !== 'done' &&
        (nbNode.priority === 'P0' || nbNode.fused)
      ) {
        if (!threatenedBy.includes(nbNode.id)) threatenedBy.push(nbNode.id)
      }
      if (
        nbNode.kind === 'domain' ||
        nbNode.kind === 'milestone' ||
        (nbNode.kind === 'work_item' && nbNode.stage === 'done')
      ) {
        bonusScore += 1
      }
    }

    const blockedBy = node ? [...node.blockedByIds] : []
    if (shielded) bonusScore += 2
    bonusScore -= threatenedBy.length * 2
    bonusScore -= blockedBy.length

    tiles.push({
      coord: entry.coord,
      biome,
      fog: 'visible',
      elevation,
      ...(domainId ? { domainId } : {}),
      ...(districtColor ? { districtColor } : {}),
      ...(nodeId ? { nodeId } : {}),
      adjacency: {
        shielded,
        threatenedBy,
        blockedBy,
        bonusScore,
      },
    })
  }

  for (const coord of coastSet.values()) {
    tiles.push({
      coord,
      biome: 'coast',
      fog: 'visible',
      elevation: 0,
      adjacency: { shielded: false, threatenedBy: [], blockedBy: [], bonusScore: 0 },
    })
  }

  for (const coord of oceanSet.values()) {
    tiles.push({
      coord,
      biome: 'ocean',
      fog: 'discovered',
      elevation: 0,
      adjacency: { shielded: false, threatenedBy: [], blockedBy: [], bonusScore: 0 },
    })
  }

  for (const coord of fogSet.values()) {
    tiles.push({
      coord,
      biome: 'fog',
      fog: 'unexplored',
      elevation: 0.04,
      adjacency: { shielded: false, threatenedBy: [], blockedBy: [], bonusScore: 0 },
    })
  }

  // Deterministic ordering of tiles by (r, q)
  tiles.sort((a, b) => (a.coord.r !== b.coord.r ? a.coord.r - b.coord.r : a.coord.q - b.coord.q))

  // 9. Compute CivDistrictSummary[]
  const districts: CivDistrictSummary[] = domains.map((dom) => {
    const members = nodes.filter((n) => n.kind !== 'domain' && n.domainId === dom.id)
    const domTiles = tiles.filter((t) => t.domainId === dom.id)
    const center = nodeCoords.get(dom.id) ?? domainAnchorById.get(dom.id) ?? CAPITAL_COORD
    const activeIncidents = members.filter((n) => n.kind === 'incident' && n.stage !== 'done').length
    const doneCount = members.filter((n) => n.stage === 'done').length
    const shielded =
      members.some((n) => n.kind === 'quality_gate' && n.gate?.passed === true) ||
      domTiles.some((t) => t.adjacency.shielded)

    return {
      id: dom.id,
      recordId: dom.recordId,
      title: dom.title,
      ...(dom.codeDir ? { codeDir: dom.codeDir } : {}),
      color: dom.districtColor ?? 'cobalt',
      center,
      nodeCount: members.length,
      activeIncidents,
      doneCount,
      shielded,
    }
  })

  return { tiles, districts, nodeCoords }
}
