/**
 * 《文明：代码》简化版《文明 6》3D 沙盘场景构建器
 *
 * - buildCivStaticScene: 地形六边形、沙滩海岸、静谧深海、羊皮纸战争迷雾、小麦金丘陵、低模松林、
 *   双色城区国界线（y=0.032 / 0.044，仅外边界）、门禁石砌城墙（GPU STATIC_DRAW 一次上传）
 * - buildCivDynamicScene: 首都主城、四阶段演化建筑、蛮族缺陷营地与红色虚线阻塞箭头、
 *   门禁瞭望塔、奇观脚手架与金色贡献弧线、选中/悬停金框、Agent 棋子与白色虚线行进路径
 */

import {
  CIV_UNIT_ROLE_META,
  DISTRICT_PALETTE,
  HEX_DIRECTIONS,
  TILE_COLOR_PALETTE,
  hexKey,
  type BuildingStyleKey,
  type CivHexTile,
  type CivWorldSnapshot,
  type HexCoord,
  type RdNode,
} from '../shared/types.ts'
import { HEX_RADIUS, HexBatch, axialToWorld, type Vec3 } from './hex-engine.ts'

export type SceneLabel = {
  id: string
  kind: 'capital' | 'district' | 'node' | 'unit'
  coord: HexCoord
  anchor: Vec3
  title: string
  badge?: string
  tone?: 'neutral' | 'blue' | 'gold' | 'red' | 'green'
  progress?: number
  busy?: boolean
  priority: 'high' | 'normal' | 'low'
}

export type BuildCivSceneResult = {
  labels: SceneLabel[]
  anchorMap: Map<string, Vec3>
  tileByKey: Map<string, CivHexTile>
}

const SQRT3 = Math.sqrt(3)
const HEX_APOTHEM = (HEX_RADIUS * SQRT3) / 2

// ─── Deterministic Helpers ─────────────────────────────────────────────────────

function hashCoord(c: HexCoord): number {
  let n = Math.imul(c.q, 374761393) + Math.imul(c.r, 668265263)
  n = (n ^ (n >>> 13)) >>> 0
  n = Math.imul(n, 1274126177) >>> 0
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295
}

/** Right-handed Y rotation aligning local +X to XZ vector (dx, dz) */
function angleXZ(dx: number, dz: number): number {
  return Math.atan2(-dz, dx)
}

function isWaterBiome(biome: CivHexTile['biome']): boolean {
  return biome === 'ocean' || biome === 'coast'
}

function isLandTile(tile: CivHexTile): boolean {
  return tile.fog !== 'unexplored' && tile.biome !== 'fog' && !isWaterBiome(tile.biome)
}

function pickPaletteColor(colors: readonly string[], h: number): string {
  const idx = Math.min(colors.length - 1, Math.floor(h * colors.length))
  return colors[idx]
}

// ─── Hex Perimeter Border & Wall Helpers ───────────────────────────────────────

function addEdgeBar(
  batch: HexBatch,
  wx: number,
  wz: number,
  dirIdx: number,
  inset: number,
  y: number,
  length: number,
  height: number,
  thickness: number,
  color: string,
  opts?: { shade?: number; emissive?: number },
): void {
  const dirAng = -(dirIdx * Math.PI) / 3
  const nx = Math.cos(dirAng)
  const nz = Math.sin(dirAng)
  const dist = HEX_APOTHEM - inset
  const cx = wx + nx * dist
  const cz = wz + nz * dist
  // Edge tangent perpendicular to normal
  const ry = angleXZ(-nz, nx)
  batch.box(cx, y, cz, length, height, thickness, color, {
    ry,
    shade: opts?.shade,
    emissive: opts?.emissive,
  })
}

function addHexHighlightRing(
  batch: HexBatch,
  wx: number,
  wz: number,
  y: number,
  color: string,
  thickness: number,
  emissive: number,
  shade = 0.35,
): void {
  for (let i = 0; i < 6; i++) {
    addEdgeBar(batch, wx, wz, i, 0.08, y, HEX_RADIUS * 0.96, 0.022, thickness, color, {
      shade,
      emissive,
    })
  }
}

function addCrenellatedWallEdge(batch: HexBatch, wx: number, wz: number, dirIdx: number): void {
  const dirAng = -(dirIdx * Math.PI) / 3
  const nx = Math.cos(dirAng)
  const nz = Math.sin(dirAng)
  const tx = -nz
  const tz = nx
  const dist = HEX_APOTHEM - 0.28
  const cx = wx + nx * dist
  const cz = wz + nz * dist
  const ry = angleXZ(tx, tz)

  // Low stone defensive wall body
  batch.box(cx, 0.0, cz, HEX_RADIUS * 0.78, 0.26, 0.16, '#C8C1B6', { ry })
  // Top stone cap ledge
  batch.box(cx, 0.26, cz, HEX_RADIUS * 0.80, 0.05, 0.20, '#D7D0C4', { ry })
  // 3 crisp stone merlons along wall
  for (const offset of [-0.52, 0.0, 0.52]) {
    batch.box(cx + tx * offset, 0.31, cz + tz * offset, 0.24, 0.12, 0.18, '#E4DDD1', { ry })
  }
}

// ─── Biome Props (Static) ──────────────────────────────────────────────────────

function addPineTree(batch: HexBatch, x: number, z: number, scale: number, tint: string): void {
  batch.cyl(x, 0.0, z, 0.065 * scale, 0.22 * scale, '#6E4E35')
  batch.cone(x, 0.18 * scale, z, 0.28 * scale, 0.62 * scale, tint, { ry: scale * 2.1 })
}

function addForestGrove(batch: HexBatch, wx: number, wz: number, h: number, hasNode: boolean): void {
  const greens = ['#566F3A', '#4B6333', '#617C42'] as const
  if (hasNode) {
    // Tuck 2 compact pines behind the landmark so silhouette stays clean
    const offsets: Array<[number, number, number]> = [
      [-0.86, -0.78, 0.82],
      [0.84, -0.82, 0.78],
    ]
    offsets.forEach(([ox, oz, sc], idx) => {
      addPineTree(batch, wx + ox, wz + oz, sc, greens[(idx + Math.floor(h * 3)) % greens.length])
    })
    return
  }

  const offsets: Array<[number, number, number]> = [
    [-0.58, -0.42, 1.05],
    [0.52, -0.46, 0.96],
    [0.04, 0.06, 1.18],
    [-0.64, 0.44, 0.92],
    [0.58, 0.40, 1.02],
  ]
  offsets.forEach(([ox, oz, sc], idx) => {
    const jx = ((h * 17 + idx * 0.31) % 1 - 0.5) * 0.16
    const jz = ((h * 29 + idx * 0.47) % 1 - 0.5) * 0.16
    addPineTree(batch, wx + ox + jx, wz + oz + jz, sc, greens[(idx + Math.floor(h * 5)) % greens.length])
  })
}

function addWheatHills(batch: HexBatch, wx: number, wz: number, h: number, hasNode: boolean): void {
  if (hasNode) {
    // Subtle raised sandstone-wheat terrace beneath landmark
    batch.hex(wx, 0.0, wz, 1.24, 0.055, '#DEC066')
    return
  }
  // Low-poly golden wheat faceted hill dome (matching mockup)
  batch.cone(wx - 0.08, 0.0, wz - 0.04, 1.26, 0.58, '#DCBA5C', { ry: h * Math.PI })
  batch.cone(wx + 0.48, 0.0, wz + 0.34, 0.68, 0.34, '#CAA54A', { ry: h * Math.PI + 0.6 })
}

function addVolcanicCrags(batch: HexBatch, wx: number, wz: number, h: number, hasNode: boolean): void {
  if (hasNode) return
  batch.cone(wx - 0.25, 0.0, wz - 0.12, 0.58, 0.56, '#504741', { ry: h * 2.5 })
  batch.cone(wx + 0.44, 0.0, wz + 0.28, 0.42, 0.38, '#62564E', { ry: h * 4.1 })
}

// ─── Static Scene Builder (GPU STATIC_DRAW) ────────────────────────────────────

const PLAINS_COLORS = ['#96A454', '#8F9E4F', '#9BA959', '#92A051'] as const
const FOREST_COLORS = ['#8A9B4C', '#839447', '#8F9F50'] as const
const HILLS_COLORS = ['#D6B458', '#CFA94E', '#DCBC60'] as const
const PARCHMENT_COLORS = ['#E6D3AE', '#E0CB9F', '#D9C295'] as const
const OCEAN_COLORS = ['#1F455F', '#224A65', '#1D415A'] as const
const COAST_COLORS = ['#285573', '#2C5C7B', '#25506D'] as const

export function buildCivStaticScene(batch: HexBatch, snapshot: CivWorldSnapshot): void {
  batch.clear()

  const tileByKey = new Map<string, CivHexTile>()
  for (const tile of snapshot.tiles) {
    tileByKey.set(hexKey(tile.coord), tile)
  }

  const nodeById = new Map<string, RdNode>()
  for (const node of snapshot.graph.nodes) {
    nodeById.set(node.id, node)
  }

  // 1. Terrain hexes, beaches, sea, parchment Fog of War, and biome props
  for (const tile of snapshot.tiles) {
    const [wx, wz] = axialToWorld(tile.coord)
    const h = hashCoord(tile.coord)

    if (tile.fog === 'unexplored' || tile.biome === 'fog') {
      batch.hex(wx, -0.32, wz, HEX_RADIUS * 1.003, 0.25, pickPaletteColor(PARCHMENT_COLORS, h), {
        shade: 0.95,
      })
      continue
    }

    if (tile.biome === 'ocean') {
      batch.hex(wx, -0.34, wz, HEX_RADIUS * 1.005, 0.16, pickPaletteColor(OCEAN_COLORS, h), {
        shade: 0.65,
      })
      continue
    }

    if (tile.biome === 'coast') {
      batch.hex(wx, -0.34, wz, HEX_RADIUS * 1.005, 0.20, pickPaletteColor(COAST_COLORS, h), {
        shade: 0.65,
      })
      continue
    }

    // Coastal sandy beach shelf peeking underneath outer land tiles
    let touchesWater = false
    for (const d of HEX_DIRECTIONS) {
      const nb = tileByKey.get(hexKey({ q: tile.coord.q + d.q, r: tile.coord.r + d.r }))
      if (!nb || isWaterBiome(nb.biome)) {
        touchesWater = true
        break
      }
    }
    if (touchesWater) {
      batch.hex(wx, -0.26, wz, HEX_RADIUS * 1.045, 0.21, '#E5C891')
    }

    // Playable land hex top flush at y = 0.0 (zero Z-fighting with borders at 0.032/0.044)
    let landColor = pickPaletteColor(PLAINS_COLORS, h)
    if (tile.biome === 'capital') landColor = '#DFD5BE'
    else if (tile.biome === 'hills') landColor = pickPaletteColor(HILLS_COLORS, h)
    else if (tile.biome === 'forest') landColor = pickPaletteColor(FOREST_COLORS, h)
    else if (tile.biome === 'volcanic') landColor = '#786A5D'

    const tileNode = tile.nodeId ? nodeById.get(tile.nodeId) : undefined
    if (tileNode?.tileColor && TILE_COLOR_PALETTE[tileNode.tileColor]?.hex) {
      landColor = TILE_COLOR_PALETTE[tileNode.tileColor].hex
    }

    batch.hex(wx, -0.22, wz, HEX_RADIUS * 0.986, 0.22, landColor)

    const hasNode = Boolean(tile.nodeId) || tile.biome === 'capital'
    if (tile.biome === 'forest') {
      addForestGrove(batch, wx, wz, h, hasNode)
    } else if (tile.biome === 'hills') {
      addWheatHills(batch, wx, wz, h, hasNode)
    } else if (tile.biome === 'volcanic') {
      addVolcanicCrags(batch, wx, wz, h, hasNode)
    }
  }

  // 2. Crisp Civ VI Double-Line Territory Borders (ONLY on outer perimeter edges)
  for (const tile of snapshot.tiles) {
    if (!isLandTile(tile)) continue
    const [wx, wz] = axialToWorld(tile.coord)
    const node = tile.nodeId ? nodeById.get(tile.nodeId) : undefined

    let borderOuter = ''
    let borderInner = ''
    let mode: 'domain' | 'capital' | 'incident' | null = null

    if (tile.domainId) {
      const pal = DISTRICT_PALETTE[tile.districtColor ?? 'cobalt']
      borderOuter = pal.borderOuter
      borderInner = pal.borderInner
      mode = 'domain'
    } else if (tile.biome === 'capital') {
      borderOuter = '#4D4539'
      borderInner = '#EFE5CE'
      mode = 'capital'
    } else if (node && node.kind === 'incident' && node.stage !== 'done') {
      borderOuter = '#5E1A18'
      borderInner = '#B94038'
      mode = 'incident'
    }

    if (!mode) continue

    for (let dirIdx = 0; dirIdx < 6; dirIdx++) {
      const d = HEX_DIRECTIONS[dirIdx]
      const nb = tileByKey.get(hexKey({ q: tile.coord.q + d.q, r: tile.coord.r + d.r }))

      let isOuterEdge = false
      if (mode === 'domain') {
        isOuterEdge = !nb || nb.domainId !== tile.domainId
      } else if (mode === 'capital') {
        isOuterEdge = !nb || nb.biome !== 'capital'
      } else if (mode === 'incident') {
        isOuterEdge = true
      }

      if (!isOuterEdge) continue

      // Outer dark line at y=0.032, inner district saturated line at y=0.044
      addEdgeBar(batch, wx, wz, dirIdx, 0.055, 0.032, HEX_RADIUS * 1.00, 0.018, 0.068, borderOuter)
      addEdgeBar(batch, wx, wz, dirIdx, 0.132, 0.044, HEX_RADIUS * 0.91, 0.018, 0.078, borderInner)
    }

    // 3. Low stone defensive walls along outer edges of quality_gate tiles
    if (node && node.kind === 'quality_gate') {
      let wallsPlaced = 0
      for (let dirIdx = 0; dirIdx < 6 && wallsPlaced < 2; dirIdx++) {
        const d = HEX_DIRECTIONS[dirIdx]
        const nb = tileByKey.get(hexKey({ q: tile.coord.q + d.q, r: tile.coord.r + d.r }))
        const exposed = !nb || !isLandTile(nb) || nb.domainId !== tile.domainId
        if (exposed) {
          addCrenellatedWallEdge(batch, wx, wz, dirIdx)
          wallsPlaced++
        }
      }
      if (wallsPlaced === 0) {
        addCrenellatedWallEdge(batch, wx, wz, 2)
      }
    }
  }
}

// ─── Low-Poly Landmarks (Dynamic) ──────────────────────────────────────────────

function addCapitalKeep(batch: HexBatch, wx: number, wz: number, goldenAge: boolean): void {
  // White-stone plinth & cylindrical keep
  batch.cyl(wx, 0.0, wz, 0.78, 0.14, '#D6CFC0')
  batch.cyl(wx, 0.14, wz, 0.54, 0.96, '#ECE6DA')

  // 4 stone buttresses
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2 + Math.PI / 4
    batch.box(wx + Math.cos(a) * 0.48, 0.14, wz + Math.sin(a) * 0.48, 0.22, 0.82, 0.22, '#DFD8CA', {
      ry: -a,
    })
  }

  // Arched front gateway
  batch.box(wx, 0.14, wz + 0.52, 0.22, 0.34, 0.14, '#3D362F')

  // Upper parapet ring + 6 stone crenellations
  batch.cyl(wx, 1.06, wz, 0.62, 0.14, '#E2DBCE')
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3
    batch.box(wx + Math.cos(a) * 0.52, 1.20, wz + Math.sin(a) * 0.52, 0.18, 0.14, 0.14, '#F0EAE0', {
      ry: -a + Math.PI / 2,
    })
  }

  // Warm golden conical roof & finial
  batch.cone(wx, 1.20, wz, 0.60, 0.62, goldenAge ? '#DFB958' : '#CBA452', {
    shade: 0.35,
    emissive: goldenAge ? 0.14 : 0.0,
  })
  batch.cyl(wx, 1.80, wz, 0.045, 0.18, '#E3BE62', { shade: 0.35 })
}

function addScaffoldingFrame(batch: HexBatch, wx: number, wz: number, radius: number, height: number): void {
  const postCol = '#7E5430'
  const railCol = '#A6784A'
  const plankCol = '#C29763'
  const corners: Array<[number, number]> = [
    [-radius, -radius],
    [radius, -radius],
    [radius, radius],
    [-radius, radius],
  ]
  for (const [cx, cz] of corners) {
    batch.cyl(wx + cx, 0.0, wz + cz, 0.042, height, postCol)
  }
  // Two horizontal cross-rail tiers + walkway planks
  const tier1 = height * 0.40
  const tier2 = height * 0.80
  const span = radius * 2.10
  for (const ty of [tier1, tier2]) {
    batch.box(wx, ty, wz - radius, span, 0.048, 0.052, railCol)
    batch.box(wx, ty, wz + radius, span, 0.048, 0.052, railCol)
    batch.box(wx - radius, ty, wz, 0.052, 0.048, span, railCol)
    batch.box(wx + radius, ty, wz, 0.052, 0.048, span, railCol)
  }
  // Catwalk planks on front & right sides
  batch.box(wx, tier1 + 0.02, wz + radius + 0.07, span * 0.88, 0.032, 0.14, plankCol)
  batch.box(wx + radius + 0.07, tier2 + 0.02, wz, 0.14, 0.032, span * 0.82, plankCol)
  // Diagonal cross-braces for authentic timber construction look
  const diagLen = Math.hypot(span * 0.88, tier2 - tier1)
  const diagAngle = Math.atan2(tier2 - tier1, span * 0.88)
  batch.box(wx, (tier1 + tier2) * 0.5, wz - radius - 0.02, diagLen, 0.032, 0.032, postCol, { rz: diagAngle })
  batch.box(wx - radius - 0.02, (tier1 + tier2) * 0.5, wz, 0.032, 0.032, diagLen, postCol, { rx: diagAngle })
}

/**
 * Shared rhythmic hammer-strike envelope (0..1):
 * sharp impact peak at phase=0.55, quick decay, synced between worker arm swing & building renovation thump/sparks.
 */
function renovationStrikeBeat(time: number, phaseOffset = 0): {
  cycle: number
  armSwing: number
  impact: number
} {
  const speed = 2.15 // ~2.15 hammer strikes per second
  const cycle = (time * speed + phaseOffset) % 1
  // Smooth wind-up (0..0.48), snappy down-swing (0.48..0.58), brief hold & recoil (0.58..1.0)
  let armSwing: number
  if (cycle < 0.48) {
    const t = cycle / 0.48
    armSwing = -0.35 + 1.55 * (t * t * (3 - 2 * t)) // raise arm high up (+1.2 rad)
  } else if (cycle < 0.58) {
    const t = (cycle - 0.48) / 0.10
    armSwing = 1.20 - 1.75 * (t * t) // fast down-strike to -0.55 rad
  } else {
    const t = (cycle - 0.58) / 0.42
    armSwing = -0.55 + 0.20 * Math.sin(t * Math.PI) // subtle rebound settle
  }
  // Impact burst peaks immediately after strike (0.56..0.92)
  const impact =
    cycle >= 0.56 && cycle <= 0.94
      ? Math.pow(1 - (cycle - 0.56) / 0.38, 1.6)
      : 0
  return { cycle, armSwing, impact }
}

/**
 * In-place building renovation & active construction animation:
 * - Timber scaffolding with diagonal braces
 * - Rotating wooden jib crane hoisting stone/timber blocks up and down
 * - Billowing cartoon/Civ dust clouds rising around the footprint
 * - Hammer-synced golden sparks & wood chips
 * - Pulsing warm amber construction-zone ground ring
 */
function addBuildingRenovationEffects(
  batch: HexBatch,
  wx: number,
  wz: number,
  footprintRadius: number,
  buildingHeight: number,
  time: number,
  phaseOffset = 0,
  includeScaffolding = true,
): void {
  const { impact } = renovationStrikeBeat(time, phaseOffset)
  const scaffH = Math.max(1.05, Math.min(1.85, buildingHeight * 0.88))

  // 1. Timber scaffolding wrapping the building in place
  if (includeScaffolding) {
    addScaffoldingFrame(batch, wx, wz, footprintRadius, scaffH)
  }

  // 2. Pulsing warm amber construction-zone ground ring (8 dashed segments)
  const ringR = footprintRadius + 0.30
  const ringPulse = 0.16 + 0.16 * (0.5 + 0.5 * Math.sin(time * 3.4 + phaseOffset * 6))
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + time * 0.25
    const sx = wx + Math.cos(a) * ringR
    const sz = wz + Math.sin(a) * ringR
    batch.box(sx, 0.045, sz, 0.28, 0.022, 0.068, '#E4B34C', {
      ry: angleXZ(-Math.sin(a), Math.cos(a)),
      shade: 0.35,
      emissive: ringPulse,
    })
  }

  // 3. Animated Wooden Jib Crane on the back-right scaffolding corner
  const craneX = wx + footprintRadius * 0.96
  const craneZ = wz - footprintRadius * 0.82
  const mastH = scaffH + 0.72
  batch.cyl(craneX, 0.0, craneZ, 0.055, mastH, '#6E4625')
  // Crane swivel collar
  batch.cyl(craneX, mastH - 0.12, craneZ, 0.088, 0.12, '#B68942', { shade: 0.35 })

  const boomAngle = Math.PI * 0.85 + Math.sin(time * 0.85 + phaseOffset * 4) * 0.48
  const boomLen = 1.05
  const dirX = Math.cos(boomAngle)
  const dirZ = Math.sin(boomAngle)
  const boomRy = angleXZ(dirX, dirZ)
  // Horizontal jib beam + rear counterweight
  batch.box(
    craneX + dirX * (boomLen * 0.35),
    mastH - 0.06,
    craneZ + dirZ * (boomLen * 0.35),
    boomLen,
    0.065,
    0.065,
    '#9E6F42',
    { ry: boomRy },
  )
  batch.box(
    craneX - dirX * 0.22,
    mastH - 0.12,
    craneZ - dirZ * 0.22,
    0.18,
    0.14,
    0.16,
    '#7E776C',
    { ry: boomRy },
  )
  // Diagonal guy-wire strut from mast top to boom tip
  const tipX = craneX + dirX * (boomLen * 0.80)
  const tipZ = craneZ + dirZ * (boomLen * 0.80)
  batch.cyl(craneX, mastH, craneZ, 0.032, 0.24, '#6E4625')

  // Hoist rope smoothly lifting and lowering a stone/timber block
  const liftWave = 0.5 + 0.5 * Math.sin(time * 1.45 + phaseOffset * 5)
  const ropeLen = 0.28 + (1 - liftWave) * 0.56
  const ropeBottomY = Math.max(0.24, mastH - 0.06 - ropeLen)
  batch.cyl(tipX, ropeBottomY, tipZ, 0.016, Math.max(0.12, mastH - 0.06 - ropeBottomY), '#D8C7A4')
  // Hanging cargo crate / dressed stone block
  batch.box(tipX, Math.max(0.10, ropeBottomY - 0.18), tipZ, 0.22, 0.18, 0.22, '#DFD2BC', {
    ry: boomRy + Math.sin(time * 2.2) * 0.15,
  })
  batch.box(tipX, Math.max(0.14, ropeBottomY - 0.12), tipZ, 0.24, 0.03, 0.24, '#9B6C3E', {
    ry: boomRy + Math.sin(time * 2.2) * 0.15,
  })

  // 4. Billowing cartoon/Civ renovation dust clouds rising around the building
  const dustColors = ['#F2EAD9', '#E6DBC5', '#EDE3CE', '#DDD1B8'] as const
  const dustCount = 7
  for (let i = 0; i < dustCount; i++) {
    const life = (time * 0.72 + i / dustCount + phaseOffset) % 1
    const baseAng = (i / dustCount) * Math.PI * 2 + 0.4
    const radial = footprintRadius * 0.68 + life * 0.54
    const px = wx + Math.cos(baseAng) * radial
    const pz = wz + Math.sin(baseAng) * radial
    const py = 0.06 + life * (scaffH * 0.82)
    // Expand quickly then shrink away smoothly
    const radius = Math.sin(life * Math.PI) * (0.14 + (i % 3) * 0.035)
    if (radius > 0.025) {
      batch.sphere(px, py, pz, radius, dustColors[i % dustColors.length])
    }
  }

  // 5. Hammer-synced golden sparks & wood chips popping outward
  if (impact > 0.05) {
    const burstProgress = 1 - impact
    for (let i = 0; i < 5; i++) {
      const a = i * 1.25 + phaseOffset * 7 + Math.floor(time * 2.15) * 0.9
      const dist = 0.24 + burstProgress * 0.62
      const sx = wx + Math.cos(a) * (footprintRadius * 0.55 + dist * 0.45)
      const sz = wz + Math.sin(a) * (footprintRadius * 0.55 + dist * 0.45)
      const sy = 0.42 + Math.sin(burstProgress * Math.PI) * 0.58 + (i % 2) * 0.16
      const szSpark = 0.045 + impact * 0.055
      batch.box(
        sx,
        sy,
        sz,
        szSpark,
        szSpark,
        szSpark,
        i % 2 === 0 ? '#FFD466' : '#F3A847',
        {
          rx: burstProgress * 2.4,
          ry: a,
          shade: 0.35,
          emissive: 0.42 * impact,
        },
      )
    }
  }
}

function addClassicalHall(
  batch: HexBatch,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  d: number,
  roofColor: string,
  ry = 0,
): void {
  batch.box(x, y, z, w, h, d, '#ECE6DA', { ry })
  batch.gable(x, y + h, z, w * 1.08, h * 0.68, d * 1.12, roofColor, { ry })
}

function addBlockedMarker(batch: HexBatch, wx: number, y: number, wz: number, time: number): void {
  const bob = Math.sin(time * 2.4) * 0.04
  const py = y + bob
  // Clean crimson pause/lock shield marker
  batch.box(wx, py, wz, 0.44, 0.44, 0.12, '#B93830', { emissive: 0.15 })
  batch.box(wx - 0.08, py + 0.09, wz + 0.03, 0.09, 0.26, 0.10, '#F5EFE2')
  batch.box(wx + 0.08, py + 0.09, wz + 0.03, 0.09, 0.26, 0.10, '#F5EFE2')
}

function addCustomBuildingLandmark(
  batch: HexBatch,
  wx: number,
  wz: number,
  style: BuildingStyleKey,
  node: RdNode,
  tile: CivHexTile,
  time: number,
): number {
  const pal = DISTRICT_PALETTE[tile.districtColor ?? 'cobalt']
  const roofMain =
    node.kind === 'incident' && node.stage !== 'done'
      ? '#B94038'
      : node.kind === 'quality_gate' && node.gate?.passed === false
        ? '#B94038'
        : pal.roof
  const roofSecondary = '#C36B46'
  const isGold = node.stage === 'done'
  let topY = 1.65

  if (style === 'workshop') {
    // Timber & brick workshop with twin gabled sheds and tall kiln chimney
    batch.box(wx, 0.0, wz, 1.56, 0.10, 1.24, '#CFC5B3')
    batch.box(wx - 0.16, 0.10, wz + 0.04, 1.02, 0.56, 0.78, '#D7B996')
    batch.gable(wx - 0.16, 0.66, wz + 0.04, 1.10, 0.38, 0.86, roofSecondary)
    batch.box(wx + 0.44, 0.10, wz + 0.18, 0.46, 0.40, 0.50, '#E4D8C5')
    batch.gable(wx + 0.44, 0.50, wz + 0.18, 0.52, 0.26, 0.56, roofMain)
    // Tall brick chimney + brass cap
    batch.cyl(wx + 0.42, 0.10, wz - 0.34, 0.14, 1.38, '#9A543E')
    batch.cyl(wx + 0.42, 1.48, wz - 0.34, 0.17, 0.10, '#C89B49', { shade: 0.35 })
    topY = 1.72
  } else if (style === 'tower') {
    // Tall stone observatory / spire tower with conical roof
    batch.cyl(wx, 0.0, wz, 0.74, 0.14, '#CFC8BA')
    batch.cyl(wx, 0.14, wz, 0.48, 1.26, '#EAE3D6')
    batch.cyl(wx, 0.78, wz, 0.52, 0.10, '#D4CCB9')
    batch.cyl(wx, 1.40, wz, 0.56, 0.14, '#DDD5C5')
    batch.cone(wx, 1.54, wz, 0.54, 0.68, roofMain, { shade: 0.2 })
    batch.cyl(wx, 2.20, wz, 0.045, 0.20, isGold ? '#E2BD5A' : '#CFA84E', { shade: 0.35 })
    topY = 2.45
  } else if (style === 'dome') {
    // Classical rotunda pavilion with colonnade & layered dome
    batch.cyl(wx, 0.0, wz, 0.92, 0.14, '#D2CBB9')
    batch.cyl(wx, 0.14, wz, 0.72, 0.56, '#EFE9DD')
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3
      batch.cyl(wx + Math.cos(a) * 0.76, 0.14, wz + Math.sin(a) * 0.76, 0.075, 0.56, '#F5F0E6')
    }
    batch.cyl(wx, 0.70, wz, 0.80, 0.12, '#DFD7C8')
    // Stepped dome approximation
    batch.cyl(wx, 0.82, wz, 0.62, 0.24, roofMain, { shade: 0.25 })
    batch.cyl(wx, 1.06, wz, 0.46, 0.20, roofMain, { shade: 0.25 })
    batch.cone(wx, 1.26, wz, 0.32, 0.28, isGold ? '#E2BD5A' : '#D5AF54', { shade: 0.35 })
    topY = 1.70
  } else if (style === 'fortress') {
    // Crenellated stone keep with 4 corner turrets
    batch.box(wx, 0.0, wz, 1.44, 0.14, 1.44, '#C5BEB1')
    batch.box(wx, 0.14, wz, 1.06, 0.72, 1.06, '#DDD6C9')
    const corners: Array<[number, number]> = [
      [-0.50, -0.50],
      [0.50, -0.50],
      [0.50, 0.50],
      [-0.50, 0.50],
    ]
    for (const [cx, cz] of corners) {
      batch.cyl(wx + cx, 0.14, wz + cz, 0.21, 0.96, '#E6DFD2')
      batch.cone(wx + cx, 1.10, wz + cz, 0.24, 0.32, roofMain)
    }
    // Central banner mast
    batch.cyl(wx, 0.86, wz, 0.04, 0.74, '#6A4C32')
    batch.box(wx + 0.22, 1.36, wz, 0.44, 0.24, 0.04, roofMain, { emissive: 0.12 })
    topY = 1.76
  } else {
    // 'academy': Multi-hall classical academy cluster
    batch.box(wx, 0.0, wz, 1.58, 0.10, 1.34, '#D8D1C2', { ry: 0.15 })
    addClassicalHall(batch, wx - 0.30, 0.10, wz - 0.24, 0.86, 0.56, 0.58, roofMain, 0.22)
    addClassicalHall(batch, wx + 0.38, 0.10, wz - 0.06, 0.72, 0.48, 0.52, roofSecondary, -0.42)
    addClassicalHall(batch, wx - 0.04, 0.10, wz + 0.38, 0.68, 0.42, 0.46, roofMain, 0.08)
    batch.cyl(wx + 0.06, 0.10, wz + 0.02, 0.07, 0.46, '#E8E2D6')
    batch.cone(wx + 0.06, 0.56, wz + 0.02, 0.11, 0.20, '#D8B150', { shade: 0.35 })
    topY = 1.72
  }

  if (node.stage === 'blocked' || node.fused) {
    addBlockedMarker(batch, wx, topY + 0.06, wz, time)
    topY += 0.56
  }

  return topY
}

function addWorkItemLandmark(
  batch: HexBatch,
  wx: number,
  wz: number,
  node: RdNode,
  tile: CivHexTile,
  time: number,
): number {
  const pal = DISTRICT_PALETTE[tile.districtColor ?? 'cobalt']
  const roofMain = pal.roof
  const roofTerracotta = '#C36B46'

  const effectiveStage =
    node.stage === 'blocked'
      ? node.progress >= 0.7
        ? 'verifying'
        : node.progress >= 0.2
          ? 'active'
          : 'backlog'
      : node.stage

  let topY = 1.25

  if (effectiveStage === 'backlog') {
    // Wooden stakes & timber foundation
    batch.box(wx, 0.0, wz, 1.24, 0.08, 0.96, '#D2C7B2')
    const stakes: Array<[number, number]> = [
      [-0.56, -0.42],
      [0.56, -0.42],
      [0.56, 0.42],
      [-0.56, 0.42],
    ]
    for (const [sx, sz] of stakes) {
      batch.cyl(wx + sx, 0.08, wz + sz, 0.045, 0.34, '#7E5634')
    }
    // Stacked timber beams
    batch.box(wx - 0.18, 0.08, wz + 0.06, 0.64, 0.14, 0.20, '#9E7044', { ry: 0.18 })
    batch.box(wx + 0.22, 0.08, wz - 0.14, 0.52, 0.12, 0.18, '#B48454', { ry: -0.25 })
    batch.box(wx - 0.06, 0.22, wz - 0.02, 0.48, 0.10, 0.16, '#8B6038', { ry: 0.08 })
    topY = 0.95
  } else if (effectiveStage === 'active') {
    // Half-built brick/stone walls + visible roof rafters (scaffolding & renovation VFX attached dynamically)
    const { impact } = renovationStrikeBeat(time, hashCoord(tile.coord))
    const thumpY = impact * 0.035
    batch.box(wx, 0.0, wz, 1.36, 0.09, 1.08, '#D4CBB9')
    batch.box(wx, 0.09 + thumpY, wz, 0.98, 0.56, 0.74, '#DDD4C5')
    // Dark doorway cutout
    batch.box(wx, 0.09 + thumpY, wz + 0.37, 0.22, 0.34, 0.06, '#43372C')
    // Rising brick masonry courses & timber roof beams
    batch.box(wx - 0.02, 0.65 + thumpY, wz - 0.24, 0.94, 0.16, 0.22, '#BC7250')
    batch.box(wx + 0.28, 0.65 + thumpY, wz + 0.12, 0.34, 0.18, 0.44, '#C8805B')
    // Unfinished roof ridge beam & rafters
    batch.box(wx, 0.86 + thumpY, wz, 1.04, 0.06, 0.07, '#9C6D40')
    batch.box(wx - 0.32, 0.76 + thumpY, wz, 0.06, 0.14, 0.76, '#A87849')
    batch.box(wx + 0.32, 0.76 + thumpY, wz, 0.06, 0.14, 0.76, '#A87849')
    topY = 1.55
  } else if (effectiveStage === 'verifying') {
    // Completed white-stone & terracotta/blue-tiled hall
    batch.box(wx, 0.0, wz, 1.38, 0.10, 1.12, '#D5CEBF')
    addClassicalHall(batch, wx - 0.06, 0.10, wz - 0.04, 1.04, 0.56, 0.72, roofMain, 0.12)
    addClassicalHall(batch, wx + 0.46, 0.10, wz + 0.28, 0.46, 0.38, 0.44, roofTerracotta, -0.35)
    // Portico entrance
    batch.box(wx - 0.08, 0.10, wz + 0.34, 0.24, 0.32, 0.10, '#46382B')
    topY = 1.55
  } else {
    // 'done': Multi-building classical academy cluster (terracotta & cobalt pitched roofs!)
    batch.box(wx, 0.0, wz, 1.58, 0.10, 1.34, '#D8D1C2', { ry: 0.15 })
    addClassicalHall(batch, wx - 0.30, 0.10, wz - 0.24, 0.86, 0.56, 0.58, roofMain, 0.22)
    addClassicalHall(batch, wx + 0.38, 0.10, wz - 0.06, 0.72, 0.48, 0.52, roofTerracotta, -0.42)
    addClassicalHall(batch, wx - 0.04, 0.10, wz + 0.38, 0.68, 0.42, 0.46, roofMain, 0.08)
    // Tiny antique-gold courtyard finial
    batch.cyl(wx + 0.06, 0.10, wz + 0.02, 0.07, 0.46, '#E8E2D6')
    batch.cone(wx + 0.06, 0.56, wz + 0.02, 0.11, 0.20, '#D8B150', { shade: 0.35 })
    topY = 1.72
  }

  if (node.stage === 'blocked' || node.fused) {
    addBlockedMarker(batch, wx, topY + 0.06, wz, time)
    topY += 0.56
  }

  return topY
}

function addIncidentCamp(batch: HexBatch, wx: number, wz: number, node: RdNode, time: number): number {
  if (node.stage === 'done') {
    // Cleared peaceful outpost stone cairn
    batch.cyl(wx, 0.0, wz, 0.46, 0.10, '#C8C1B4')
    batch.cyl(wx, 0.10, wz, 0.05, 0.82, '#6A4C32')
    batch.box(wx + 0.16, 0.66, wz, 0.32, 0.20, 0.04, '#4A8B6F')
    return 1.20
  }

  // Charred earth circle
  batch.hex(wx, 0.0, wz, 0.96, 0.04, '#6E5A4C')

  // Dark crimson barbarian pavilion tent
  batch.cone(wx - 0.06, 0.04, wz + 0.04, 0.84, 0.28, '#5E1B1B', { ry: 0.35 })
  batch.cone(wx - 0.06, 0.16, wz + 0.04, 0.74, 0.86, '#7E2525', { ry: 0.35 })
  // Dark tent entrance cutout
  batch.box(wx + 0.24, 0.04, wz + 0.46, 0.26, 0.42, 0.22, '#2B1616', { ry: 0.45 })

  // 4 angled wooden tent poles / stakes
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2 + 0.5
    batch.cyl(wx - 0.06 + Math.cos(a) * 0.86, 0.0, wz + 0.04 + Math.sin(a) * 0.86, 0.035, 0.40, '#624226', {
      rx: Math.sin(a) * 0.28,
      rz: -Math.cos(a) * 0.28,
    })
  }

  // Tall flagpole + crisp fluttering crimson banner flag
  const fx = wx - 0.06
  const fz = wz + 0.04
  batch.cyl(fx, 0.92, fz, 0.04, 0.84, '#5D3E23')
  const flutter = Math.sin(time * 3.0) * 0.08
  batch.box(fx + 0.24, 1.44, fz, 0.48, 0.28, 0.045, '#C43830', { ry: flutter, emissive: 0.12 })
  batch.cyl(fx, 1.75, fz, 0.06, 0.07, '#CFA84E', { shade: 0.35 })

  return 1.98
}

function addQualityGateTower(batch: HexBatch, wx: number, wz: number, node: RdNode): number {
  const passed = node.gate?.passed !== false
  const bannerColor = passed ? '#3B79C4' : '#B94038'

  // Stepped stone foundation
  batch.box(wx, 0.0, wz, 0.94, 0.14, 0.94, '#C5BEB2')
  // Stone watchtower shaft
  batch.box(wx, 0.14, wz, 0.68, 1.06, 0.68, '#DDD6CA')
  // Dark doorway & narrow embrasure window
  batch.box(wx, 0.14, wz + 0.34, 0.22, 0.36, 0.08, '#3B3530')
  batch.box(wx, 0.72, wz + 0.34, 0.10, 0.24, 0.08, '#3B3530')

  // Parapet cornice
  batch.box(wx, 1.20, wz, 0.82, 0.14, 0.82, '#CFC8BC')
  // 4 corner stone crenellations
  const offsets: Array<[number, number]> = [
    [-0.31, -0.31],
    [0.31, -0.31],
    [0.31, 0.31],
    [-0.31, 0.31],
  ]
  for (const [ox, oz] of offsets) {
    batch.box(wx + ox, 1.34, wz + oz, 0.20, 0.16, 0.20, '#E8E2D6')
  }

  // Shield banner on front + rooftop flag
  batch.box(wx, 0.76, wz + 0.38, 0.24, 0.30, 0.05, bannerColor, { emissive: passed ? 0.06 : 0.16 })
  batch.cyl(wx + 0.22, 1.34, wz - 0.18, 0.032, 0.50, '#6B4E34')
  batch.box(wx + 0.38, 1.60, wz - 0.18, 0.32, 0.20, 0.04, bannerColor, { emissive: passed ? 0.06 : 0.16 })

  return 1.96
}

function addMilestoneWonder(batch: HexBatch, wx: number, wz: number, node: RdNode): number {
  const finished = node.stage === 'done' || node.progress >= 1
  const p = finished ? 1 : Math.max(0.28, Math.min(0.98, node.progress || 0.35))
  const style = node.wonderStyle ?? 'obelisk'
  const goldColor = finished ? '#E2BD5A' : '#CFA950'
  const goldEmissive = finished ? 0.24 : 0.06

  // Grand stepped stone pedestal
  batch.box(wx, 0.0, wz, 1.32, 0.14, 1.32, '#CFC8BA')
  batch.box(wx, 0.14, wz, 1.02, 0.14, 1.02, '#E2DBCE')

  let topY = 2.35

  if (style === 'temple') {
    const colH = 0.52 + 0.42 * p
    const cols: Array<[number, number]> = [
      [-0.38, -0.32],
      [0.0, -0.32],
      [0.38, -0.32],
      [-0.38, 0.32],
      [0.0, 0.32],
      [0.38, 0.32],
    ]
    for (const [cx, cz] of cols) {
      batch.cyl(wx + cx, 0.28, wz + cz, 0.085, colH, '#F0EAE0')
    }
    batch.box(wx, 0.28 + colH, wz, 1.02, 0.12, 0.86, '#E8E1D4')
    if (p >= 0.65) {
      batch.gable(wx, 0.40 + colH, wz, 1.08, 0.48, 0.92, finished ? goldColor : '#DFD7C8', {
        shade: finished ? 0.35 : 0,
        emissive: finished ? goldEmissive : 0,
      })
    }
    topY = 0.98 + colH
  } else if (style === 'lighthouse') {
    const h1 = 0.60 + 0.50 * p
    batch.cyl(wx, 0.28, wz, 0.42, h1, '#ECE6DA')
    batch.cyl(wx, 0.28 + h1 * 0.45, wz, 0.44, 0.14, '#C89B49', { shade: 0.35 })
    batch.cyl(wx, 0.28 + h1, wz, 0.50, 0.12, '#DFD8CA')
    if (p >= 0.55) {
      batch.cyl(wx, 0.40 + h1, wz, 0.28, 0.34, '#F5E7B8', { emissive: finished ? 0.30 : 0.12 })
      batch.cone(wx, 0.74 + h1, wz, 0.36, 0.34, goldColor, { shade: 0.35, emissive: goldEmissive })
    }
    topY = 1.18 + h1
  } else {
    // Classic White-Stone & Antique-Gold Obelisk (matches mockup bottom-right!)
    const shaftH = 0.82 + 0.96 * p
    batch.box(wx, 0.28, wz, 0.50, shaftH * 0.58, 0.50, '#ECE6DA')
    batch.box(wx, 0.28 + shaftH * 0.56, wz, 0.38, shaftH * 0.46, 0.38, '#F2ECE2')
    batch.cone(wx, 0.28 + shaftH, wz, 0.28, 0.42, goldColor, {
      ry: Math.PI / 4,
      shade: 0.35,
      emissive: goldEmissive,
    })
    topY = 0.78 + shaftH
  }

  // Wooden scaffolding while Wonder is still under construction
  if (!finished) {
    addScaffoldingFrame(batch, wx, wz, 0.78, Math.min(1.38, topY * 0.62))
  }

  return topY + 0.18
}

// ─── Dashed Curved Relation Arrows & Paths ─────────────────────────────────────

function addDashedArc(
  batch: HexBatch,
  from: [number, number],
  to: [number, number],
  color: string,
  opts: {
    peakY: number
    startY?: number
    endY?: number
    segments: number
    dashLen: number
    thickness: number
    arrow?: boolean
    shade?: number
    emissive?: number
    phase?: number
  },
): void {
  const dx = to[0] - from[0]
  const dz = to[1] - from[1]
  const dist = Math.hypot(dx, dz)
  if (dist < 0.2) return

  // Trim endpoints slightly so arrows start/end cleanly at landmark rims
  const trimStart = Math.min(0.85, dist * 0.22)
  const trimEnd = Math.min(0.85, dist * 0.22)
  const ux = dx / dist
  const uz = dz / dist

  const sx = from[0] + ux * trimStart
  const sz = from[1] + uz * trimStart
  const ex = to[0] - ux * trimEnd
  const ez = to[1] - uz * trimEnd

  const startY = opts.startY ?? 0.34
  const endY = opts.endY ?? 0.34
  const phase = opts.phase ?? 0

  const sample = (t: number): Vec3 => {
    const x = sx + (ex - sx) * t
    const z = sz + (ez - sz) * t
    const base = startY + (endY - startY) * t
    const arc = 4 * t * (1 - t) * (opts.peakY - Math.max(startY, endY) * 0.5)
    return [x, base + Math.max(0, arc), z]
  }

  const segs = Math.max(3, opts.segments)
  const limit = opts.arrow ? segs - 1 : segs

  for (let i = 0; i < limit; i++) {
    const t = Math.min(0.95, (i + 0.5 + phase) / segs)
    const t0 = Math.max(0.0, t - 0.04)
    const t1 = Math.min(1.0, t + 0.04)
    const p = sample(t)
    const p0 = sample(t0)
    const p1 = sample(t1)

    const tx = p1[0] - p0[0]
    const ty = p1[1] - p0[1]
    const tz = p1[2] - p0[2]
    const horiz = Math.hypot(tx, tz) || 0.001
    const ry = angleXZ(tx, tz)
    const rz = Math.atan2(ty, horiz)

    batch.box(p[0], p[1], p[2], opts.dashLen, opts.thickness, opts.thickness, color, {
      ry,
      rz,
      shade: opts.shade,
      emissive: opts.emissive,
    })
  }

  if (opts.arrow) {
    const tip = sample(0.98)
    const prev = sample(0.86)
    const tx = tip[0] - prev[0]
    const tz = tip[2] - prev[2]
    const ry = angleXZ(tx, tz)
    // Cone points along +Y by default; tilt -90° around Z so apex points along local +X, then yaw by ry!
    batch.cone(tip[0], tip[1], tip[2], opts.thickness * 1.9, opts.dashLen * 1.25, color, {
      ry,
      rz: -Math.PI / 2,
      shade: opts.shade,
      emissive: opts.emissive,
    })
  }
}

function addWhiteDottedPath(batch: HexBatch, path: HexCoord[]): void {
  if (path.length < 2) return
  for (let s = 0; s < path.length - 1; s++) {
    const [x0, z0] = axialToWorld(path[s])
    const [x1, z1] = axialToWorld(path[s + 1])
    const dx = x1 - x0
    const dz = z1 - z0
    const ry = angleXZ(dx, dz)
    const dots = 6
    for (let i = 1; i <= dots; i++) {
      const t = i / (dots + 1)
      batch.box(x0 + dx * t, 0.056, z0 + dz * t, 0.22, 0.018, 0.085, '#F5EFE2', {
        ry,
        emissive: 0.12,
      })
    }
  }
}

// ─── Stylized Articulated Miniature Agent Characters ───────────────────────────

type CharacterPalette = {
  tunic: string
  trim: string
  pants: string
  boots: string
  hat: string
  hatAccent: string
  cape?: string
}

const ROLE_PALETTES: Record<keyof typeof CIV_UNIT_ROLE_META, CharacterPalette> = {
  builder: {
    tunic: '#2E629C',
    trim: '#D9A74A',
    pants: '#3E4858',
    boots: '#4A3321',
    hat: '#E3B042',
    hatAccent: '#FFF3C4',
  },
  fixer: {
    tunic: '#A52D2A',
    trim: '#D8B158',
    pants: '#3C3535',
    boots: '#3B281E',
    hat: '#6F7782',
    hatAccent: '#D93B34',
    cape: '#88201E',
  },
  qa: {
    tunic: '#B8892D',
    trim: '#2E5984',
    pants: '#394657',
    boots: '#473222',
    hat: '#2F5B88',
    hatAccent: '#E7C15D',
    cape: '#2C4E72',
  },
  scout: {
    tunic: '#2F7A5B',
    trim: '#C99E4C',
    pants: '#453D32',
    boots: '#4A3423',
    hat: '#246148',
    hatAccent: '#E4BA56',
    cape: '#255E47',
  },
  chronicler: {
    tunic: '#684592',
    trim: '#E0B956',
    pants: '#3D354B',
    boots: '#483326',
    hat: '#4C316E',
    hatAccent: '#E5BE5C',
    cape: '#533577',
  },
}

function addAgentCharacter(
  batch: HexBatch,
  x: number,
  y: number,
  z: number,
  role: keyof typeof CIV_UNIT_ROLE_META,
  opts: {
    selected: boolean
    state: 'idle' | 'moving' | 'working'
    yaw: number
    time: number
    phaseOffset: number
  },
): void {
  const pal = ROLE_PALETTES[role]
  const cosY = Math.cos(opts.yaw)
  const sinY = Math.sin(opts.yaw)

  // Local-to-world transform: local +Z is character forward, +X is character right, +Y is up
  const toWorld = (lx: number, ly: number, lz: number): Vec3 => [
    x + lx * cosY + lz * sinY,
    y + ly,
    z - lx * sinY + lz * cosY,
  ]

  // Animation parameters by state
  const walkCycle = opts.time * 7.2 + opts.phaseOffset * 6.28
  const idleBreath = Math.sin(opts.time * 2.4 + opts.phaseOffset * 5) * 0.014
  const strike = renovationStrikeBeat(opts.time, opts.phaseOffset)

  const stride = opts.state === 'moving' ? Math.sin(walkCycle) * 0.52 : 0
  const walkBounce = opts.state === 'moving' ? Math.abs(Math.sin(walkCycle)) * 0.055 : 0
  const torsoLean =
    opts.state === 'working'
      ? 0.14 + Math.max(0, -strike.armSwing) * 0.24
      : opts.state === 'moving'
        ? 0.08
        : 0
  const bodyY = walkBounce + idleBreath

  // 1. Sleek bronze miniature stand + golden selection halo
  if (opts.selected) {
    batch.cyl(x, y + 0.008, z, 0.44, 0.032, '#ECC96E', { shade: 0.35, emissive: 0.36 })
  }
  batch.cyl(x, y, z, 0.30, 0.038, '#5E4B39', { shade: 0.25 })
  batch.cyl(x, y + 0.034, z, 0.27, 0.016, '#876F54', { shade: 0.3 })

  // 2. Articulated Boots & Legs
  const leftLegHip = toWorld(-0.085, 0.33 + bodyY, 0)
  const rightLegHip = toWorld(0.085, 0.33 + bodyY, 0)
  // Legs hang down from hip (rx = Math.PI points +Y downward; +/- stride swings forward/back)
  const drawLeg = (hip: Vec3, swing: number) => {
    const rx = Math.PI - swing
    // Thigh/trouser
    batch.cyl(hip[0], hip[1], hip[2], 0.058, 0.22, pal.pants, { ry: opts.yaw, rx })
    // Lower boot at leg tip
    const footLx = 0
    const footDy = -Math.cos(swing) * 0.25
    const footDz = Math.sin(swing) * 0.25
    const fx = hip[0] + footLx * cosY + footDz * sinY
    const fy = Math.max(y + 0.04, hip[1] + footDy - 0.05)
    const fz = hip[2] - footLx * sinY + footDz * cosY
    batch.box(fx, fy, fz, 0.105, 0.095, 0.15, pal.boots, { ry: opts.yaw })
  }
  drawLeg(leftLegHip, stride)
  drawLeg(rightLegHip, -stride)

  // 3. Layered Tunic Torso, Waist Belt, Collar & Role Back Gear (Cape / Backpack)
  const waist = toWorld(0, 0.32 + bodyY, 0)
  // Tunic skirt / lower coat flare
  batch.cyl(waist[0], waist[1], waist[2], 0.175, 0.14, pal.tunic, { ry: opts.yaw, rx: torsoLean * 0.4 })
  // Upper chest torso
  const chest = toWorld(0, 0.44 + bodyY, torsoLean * 0.04)
  batch.box(chest[0], chest[1], chest[2], 0.30, 0.32, 0.20, pal.tunic, { ry: opts.yaw, rx: torsoLean })
  // Leather belt & gleaming brass buckle
  const belt = toWorld(0, 0.43 + bodyY, torsoLean * 0.02)
  batch.box(belt[0], belt[1], belt[2], 0.315, 0.065, 0.215, '#4A3322', { ry: opts.yaw, rx: torsoLean })
  const buckle = toWorld(0, 0.435 + bodyY, 0.11 + torsoLean * 0.02)
  batch.box(buckle[0], buckle[1], buckle[2], 0.075, 0.055, 0.03, '#E5BE5C', {
    ry: opts.yaw,
    rx: torsoLean,
    shade: 0.35,
  })
  // Chest trim / apron / collar scarf
  const collar = toWorld(0, 0.72 + bodyY, torsoLean * 0.08)
  batch.cyl(collar[0], collar[1], collar[2], 0.125, 0.055, pal.trim, { ry: opts.yaw, rx: torsoLean })

  // Shoulder pauldrons
  for (const side of [-1, 1] as const) {
    const sh = toWorld(side * 0.175, 0.66 + bodyY, torsoLean * 0.08)
    batch.sphere(sh[0], sh[1], sh[2], 0.072, role === 'fixer' ? '#6D7682' : pal.tunic, {
      shade: role === 'fixer' ? 0.3 : 0,
    })
  }

  // Cape or Scout Backpack
  if (role === 'scout') {
    const pack = toWorld(0, 0.48 + bodyY, -0.14 + torsoLean * 0.04)
    batch.box(pack[0], pack[1], pack[2], 0.22, 0.24, 0.13, '#7C5332', { ry: opts.yaw, rx: torsoLean })
    const roll = toWorld(0, 0.72 + bodyY, -0.14 + torsoLean * 0.06)
    batch.cyl(roll[0], roll[1], roll[2], 0.055, 0.24, '#D6C29F', { ry: opts.yaw, rz: Math.PI / 2 })
  } else if (pal.cape) {
    const capeSway = opts.state === 'moving' ? 0.28 + Math.sin(walkCycle) * 0.08 : 0.12
    const capeTop = toWorld(0, 0.71 + bodyY, -0.10 + torsoLean * 0.06)
    batch.box(capeTop[0], capeTop[1], capeTop[2], 0.26, 0.40, 0.04, pal.cape, {
      ry: opts.yaw,
      rx: Math.PI + capeSway,
    })
  }

  // 4. Rounded Head, Eyes & Distinct Role Headgear
  const headCenterY = 0.78 + bodyY
  const headPos = toWorld(0, headCenterY, torsoLean * 0.12)
  // Cute rounded clay-peach head (radius 0.165 -> height 0.33, center at headCenterY + 0.165)
  batch.sphere(headPos[0], headPos[1], headPos[2], 0.165, '#F2CCA6')

  // Crisp expressive eyes facing forward (+Z)
  for (const side of [-1, 1] as const) {
    const eye = toWorld(side * 0.058, headCenterY + 0.155, 0.142 + torsoLean * 0.12)
    batch.sphere(eye[0], eye[1], eye[2], 0.024, '#2A221D')
  }

  // Distinct Role Headgear
  const hatBaseY = headCenterY + 0.23
  const hatPos = toWorld(0, hatBaseY, torsoLean * 0.12)
  if (role === 'builder') {
    // Engineer's golden hard hat: brim + rounded dome + bright headlamp gem
    batch.cyl(hatPos[0], hatPos[1], hatPos[2], 0.215, 0.036, pal.hat, { shade: 0.3 })
    batch.ellipsoid(hatPos[0], hatPos[1] + 0.015, hatPos[2], 0.175, 0.19, 0.185, pal.hat, { shade: 0.3 })
    const lamp = toWorld(0, hatBaseY + 0.075, 0.165 + torsoLean * 0.12)
    batch.sphere(lamp[0], lamp[1], lamp[2], 0.036, pal.hatAccent, { emissive: 0.35 })
  } else if (role === 'fixer') {
    // Knight/vanguard steel helmet + golden brow band + tall crimson plume crest
    batch.ellipsoid(hatPos[0], hatPos[1] - 0.01, hatPos[2], 0.18, 0.20, 0.185, pal.hat, { shade: 0.35 })
    batch.cyl(hatPos[0], hatPos[1] + 0.02, hatPos[2], 0.185, 0.035, pal.trim, { shade: 0.35 })
    const crest = toWorld(0, hatBaseY + 0.14, -0.02 + torsoLean * 0.12)
    batch.box(crest[0], crest[1], crest[2], 0.048, 0.14, 0.26, pal.hatAccent, { ry: opts.yaw })
  } else if (role === 'qa') {
    // Inspector's navy beret / officer cap + gold visor + feather
    batch.cyl(hatPos[0], hatPos[1], hatPos[2], 0.195, 0.075, pal.hat)
    const visor = toWorld(0, hatBaseY, 0.12 + torsoLean * 0.12)
    batch.box(visor[0], visor[1], visor[2], 0.22, 0.028, 0.12, '#1E2A38', { ry: opts.yaw })
    const badge = toWorld(0, hatBaseY + 0.035, 0.175 + torsoLean * 0.12)
    batch.sphere(badge[0], badge[1], badge[2], 0.028, pal.hatAccent, { shade: 0.35 })
  } else if (role === 'scout') {
    // Ranger's brimmed pointed hat + jaunty golden feather
    batch.cyl(hatPos[0], hatPos[1], hatPos[2], 0.23, 0.032, pal.hat)
    batch.cone(hatPos[0], hatPos[1] + 0.025, hatPos[2], 0.16, 0.26, pal.hat, { rx: -0.14, ry: opts.yaw })
    const feather = toWorld(0.14, hatBaseY + 0.05, 0.02 + torsoLean * 0.12)
    batch.box(feather[0], feather[1], feather[2], 0.032, 0.18, 0.06, pal.hatAccent, { ry: opts.yaw, rz: -0.35 })
  } else {
    // Chronicler's scholar mortarboard + gold tassel
    batch.cyl(hatPos[0], hatPos[1], hatPos[2], 0.155, 0.07, pal.hat)
    batch.box(hatPos[0], hatPos[1] + 0.07, hatPos[2], 0.34, 0.032, 0.34, pal.hat, { ry: opts.yaw + Math.PI / 4 })
    const tassel = toWorld(0.16, hatBaseY + 0.01, 0.08 + torsoLean * 0.12)
    batch.cyl(tassel[0], tassel[1], tassel[2], 0.022, 0.08, pal.hatAccent, { shade: 0.35 })
  }

  // 5. Articulated Arms + Handheld Role Tools
  const rightArmSwing =
    opts.state === 'working'
      ? strike.armSwing
      : opts.state === 'moving'
        ? stride * 0.85
        : Math.sin(opts.time * 1.8 + opts.phaseOffset * 3) * 0.06
  const leftArmSwing =
    opts.state === 'working'
      ? 0.42 // hold blueprint / shield / tome steadily forward
      : opts.state === 'moving'
        ? -stride * 0.85
        : -Math.sin(opts.time * 1.8 + opts.phaseOffset * 3) * 0.06

  const drawArmWithHand = (side: -1 | 1, swing: number): Vec3 => {
    const sh = toWorld(side * 0.195, 0.68 + bodyY, torsoLean * 0.08)
    const armLen = 0.27
    // rx = Math.PI - swing rotates +Y downward and forward (+Z) by `swing` radians
    const rx = Math.PI - swing
    batch.cyl(sh[0], sh[1], sh[2], 0.048, armLen, pal.tunic, { ry: opts.yaw, rx })
    // Compute world position of the hand at the tip of the arm
    const dy = -Math.cos(swing) * armLen
    const dz = Math.sin(swing) * armLen
    const handPos: Vec3 = [sh[0] + dz * sinY, sh[1] + dy, sh[2] + dz * cosY]
    batch.sphere(handPos[0], handPos[1] - 0.042, handPos[2], 0.046, '#F2CCA6')
    return handPos
  }

  const leftHand = drawArmWithHand(-1, leftArmSwing)
  const rightHand = drawArmWithHand(1, rightArmSwing)

  // Right-hand primary tool (rotates naturally with rightArmSwing!)
  const toolPitch = Math.PI * 0.5 - rightArmSwing
  if (role === 'builder') {
    // Heavy forge / carpenter hammer swinging toward the building
    batch.cyl(rightHand[0], rightHand[1], rightHand[2], 0.024, 0.36, '#7C512D', { ry: opts.yaw, rx: toolPitch })
    const headDist = 0.33
    const hx = rightHand[0] + Math.sin(toolPitch) * headDist * sinY
    const hy = rightHand[1] + Math.cos(toolPitch) * headDist
    const hz = rightHand[2] + Math.sin(toolPitch) * headDist * cosY
    batch.box(hx, hy - 0.045, hz, 0.10, 0.09, 0.22, '#6E7782', {
      ry: opts.yaw,
      rx: toolPitch - Math.PI / 2,
      shade: 0.35,
    })
    // Rolled parchment blueprint in left hand
    batch.cyl(leftHand[0], leftHand[1] - 0.02, leftHand[2], 0.036, 0.24, '#EFE5CC', {
      ry: opts.yaw,
      rx: Math.PI / 3,
      rz: 0.3,
    })
  } else if (role === 'fixer') {
    // Gleaming iron broadsword / heavy wrench
    batch.cyl(rightHand[0], rightHand[1], rightHand[2], 0.022, 0.12, '#5C3B22', { ry: opts.yaw, rx: toolPitch })
    const bladeDist = 0.12
    const bx = rightHand[0] + Math.sin(toolPitch) * bladeDist * sinY
    const by = rightHand[1] + Math.cos(toolPitch) * bladeDist
    const bz = rightHand[2] + Math.sin(toolPitch) * bladeDist * cosY
    batch.box(bx, by, bz, 0.042, 0.38, 0.095, '#C5CDD6', {
      ry: opts.yaw,
      rx: toolPitch,
      shade: 0.4,
      emissive: opts.state === 'working' ? 0.15 : 0.04,
    })
  } else if (role === 'qa') {
    // Golden inspection staff + blue kite shield in left hand
    batch.cyl(rightHand[0], rightHand[1], rightHand[2], 0.020, 0.36, '#C89E44', {
      ry: opts.yaw,
      rx: toolPitch,
      shade: 0.35,
    })
    const tipDist = 0.36
    const tx = rightHand[0] + Math.sin(toolPitch) * tipDist * sinY
    const ty = rightHand[1] + Math.cos(toolPitch) * tipDist
    const tz = rightHand[2] + Math.sin(toolPitch) * tipDist * cosY
    batch.sphere(tx, ty - 0.04, tz, 0.068, '#9CD5E8', { emissive: 0.22 })
    // Left-hand shield
    batch.box(leftHand[0], leftHand[1] - 0.12, leftHand[2], 0.20, 0.26, 0.048, '#2F5B88', { ry: opts.yaw })
    batch.box(leftHand[0], leftHand[1] - 0.07, leftHand[2], 0.10, 0.14, 0.062, '#E5BE5C', {
      ry: opts.yaw,
      shade: 0.35,
    })
  } else if (role === 'scout') {
    // Tall wooden lantern staff with warm glowing amber lantern
    batch.cyl(rightHand[0], rightHand[1] - 0.14, rightHand[2], 0.022, 0.62, '#6E4B2B', {
      ry: opts.yaw,
      rx: rightArmSwing * 0.25,
    })
    const lanternY = rightHand[1] + 0.44
    batch.sphere(rightHand[0], lanternY, rightHand[2], 0.062, '#F7D26B', { emissive: 0.45 })
  } else {
    // Chronicler: white feather quill in right hand + open parchment book in left hand
    batch.box(rightHand[0], rightHand[1], rightHand[2], 0.028, 0.26, 0.055, '#F5F0E4', {
      ry: opts.yaw,
      rx: toolPitch,
    })
    batch.box(leftHand[0], leftHand[1] - 0.03, leftHand[2], 0.22, 0.045, 0.17, '#7C4B2C', { ry: opts.yaw })
    batch.box(leftHand[0], leftHand[1] + 0.01, leftHand[2], 0.19, 0.024, 0.14, '#F5ECD6', { ry: opts.yaw })
  }
}

// ─── Dynamic Scene Builder ─────────────────────────────────────────────────────

export function buildCivDynamicScene(
  batch: HexBatch,
  snapshot: CivWorldSnapshot,
  opts: {
    selectedHexKey: string
    hoveredHexKey: string
    selectedUnitId?: string
    showRelations: boolean
    time: number
  },
): BuildCivSceneResult {
  batch.clear()

  const tileByKey = new Map<string, CivHexTile>()
  const tileByNodeId = new Map<string, CivHexTile>()
  const nodeById = new Map<string, RdNode>()
  const anchorMap = new Map<string, Vec3>()
  const labels: SceneLabel[] = []

  // Track which nodes & tiles currently have an active unit working/dispatched to them
  const activeUnitNodeIds = new Set<string>()
  const activeUnitTileKeys = new Set<string>()
  for (const unit of snapshot.units) {
    if (unit.state === 'working' || unit.state === 'moving') {
      if (unit.targetNodeId) activeUnitNodeIds.add(unit.targetNodeId)
      activeUnitTileKeys.add(hexKey(unit.coord))
    }
  }

  for (const node of snapshot.graph.nodes) {
    nodeById.set(node.id, node)
  }

  for (const tile of snapshot.tiles) {
    const key = hexKey(tile.coord)
    tileByKey.set(key, tile)
    if (tile.nodeId) {
      tileByNodeId.set(tile.nodeId, tile)
    }
  }

  // 1. Capital & Node Landmarks
  for (const tile of snapshot.tiles) {
    if (!isLandTile(tile)) continue
    const key = hexKey(tile.coord)
    const [wx, wz] = axialToWorld(tile.coord)

    if (tile.biome === 'capital' && tile.coord.q === 0 && tile.coord.r === 0) {
      addCapitalKeep(batch, wx, wz, snapshot.metrics.goldenAge)
      const anchor: Vec3 = [wx, 2.30, wz]
      anchorMap.set('capital', anchor)
      anchorMap.set(key, anchor)
      labels.push({
        id: 'capital',
        kind: 'capital',
        coord: tile.coord,
        anchor,
        title: snapshot.config.project.name || '主仓库',
        badge: snapshot.metrics.eraLabel,
        tone: snapshot.metrics.goldenAge ? 'gold' : 'neutral',
        priority: 'high',
      })
    }

    if (!tile.nodeId) continue
    const node = nodeById.get(tile.nodeId)
    if (!node) continue

    let topY = 1.4
    if (node.kind === 'milestone') {
      topY = addMilestoneWonder(batch, wx, wz, node)
    } else if (node.buildingStyle) {
      topY = addCustomBuildingLandmark(batch, wx, wz, node.buildingStyle, node, tile, opts.time)
    } else if (node.kind === 'work_item') {
      topY = addWorkItemLandmark(batch, wx, wz, node, tile, opts.time)
    } else if (node.kind === 'incident') {
      topY = addIncidentCamp(batch, wx, wz, node, opts.time)
    } else if (node.kind === 'quality_gate') {
      topY = addQualityGateTower(batch, wx, wz, node)
    } else {
      // domain marker stone obelisk if a domain itself occupies a tile
      batch.cyl(wx, 0.0, wz, 0.34, 0.14, '#D6CFC0')
      batch.box(wx, 0.14, wz, 0.34, 0.68, 0.34, '#ECE6DA')
      topY = 1.1
    }

    // In-place building renovation & construction VFX while task is active / being worked on until done
    const isRenovating =
      node.stage !== 'done' &&
      (activeUnitNodeIds.has(node.id) ||
        activeUnitTileKeys.has(key) ||
        Boolean(node.busy) ||
        ((node.kind === 'work_item' || node.kind === 'incident') && node.stage === 'active'))

    if (isRenovating) {
      const footprintR =
        node.buildingStyle === 'academy' || node.buildingStyle === 'fortress' || node.buildingStyle === 'workshop'
          ? 0.90
          : node.kind === 'milestone'
            ? 0.84
            : 0.72
      addBuildingRenovationEffects(
        batch,
        wx,
        wz,
        footprintR,
        topY,
        opts.time,
        hashCoord(tile.coord),
        node.kind !== 'milestone',
      )
      topY = Math.max(topY, 1.72)
    }

    const anchor: Vec3 = [wx, topY + 0.24, wz]
    anchorMap.set(node.id, anchor)
    anchorMap.set(key, anchor)

    const isSelected = opts.selectedHexKey === key
    let badge: string | undefined
    let tone: SceneLabel['tone'] = 'neutral'
    let priority: SceneLabel['priority'] = 'normal'

    if (node.kind === 'incident') {
      badge = node.fused ? '熔断' : node.priority
      tone = node.stage === 'done' ? 'green' : 'red'
      priority = node.stage === 'done' ? 'low' : 'high'
    } else if (node.kind === 'milestone') {
      badge = `${Math.round((node.stage === 'done' ? 1 : node.progress) * 100)}%`
      tone = 'gold'
      priority = 'high'
    } else if (node.kind === 'quality_gate') {
      badge = node.gate?.passed === false ? '告警' : node.gate?.passed === true ? '达标' : '待检'
      tone = node.gate?.passed === false ? 'red' : 'blue'
      priority = node.gate?.passed === false ? 'high' : 'normal'
    } else if (node.kind === 'work_item') {
      badge = node.fused ? '熔断' : node.stage === 'blocked' ? '阻塞' : node.statusText
      tone =
        node.stage === 'blocked' || node.fused
          ? 'red'
          : node.stage === 'done'
            ? 'green'
            : node.stage === 'verifying'
              ? 'gold'
              : 'blue'
      priority =
        node.stage === 'blocked' || node.fused || node.busy
          ? 'high'
          : node.stage === 'active' || node.stage === 'verifying'
            ? 'normal'
            : 'low'
    }

    if (isSelected) priority = 'high'

    labels.push({
      id: node.id,
      kind: 'node',
      coord: tile.coord,
      anchor,
      title: node.title,
      badge,
      tone,
      progress: node.progress,
      busy: node.busy,
      priority,
    })
  }

  // District summary labels
  for (const dist of snapshot.districts) {
    const [dx, dz] = axialToWorld(dist.center)
    const anchor: Vec3 = [dx, 1.55, dz]
    anchorMap.set(dist.id, anchor)
    const distTone: SceneLabel['tone'] =
      dist.activeIncidents > 0
        ? 'red'
        : dist.color === 'cobalt'
          ? 'blue'
          : dist.color === 'emerald'
            ? 'green'
            : dist.color === 'ochre'
              ? 'gold'
              : 'neutral'
    labels.push({
      id: dist.id,
      kind: 'district',
      coord: dist.center,
      anchor,
      title: dist.title,
      badge: dist.activeIncidents > 0 ? `!${dist.activeIncidents}` : `${dist.doneCount}/${dist.nodeCount}`,
      tone: distTone,
      priority: 'normal',
    })
  }

  // 2. Selected & Hovered Hex Golden Highlight Frames
  if (opts.hoveredHexKey && opts.hoveredHexKey !== opts.selectedHexKey) {
    const hovTile = tileByKey.get(opts.hoveredHexKey)
    if (hovTile && isLandTile(hovTile)) {
      const [hx, hz] = axialToWorld(hovTile.coord)
      addHexHighlightRing(batch, hx, hz, 0.052, '#EFE2B6', 0.075, 0.14, 0.25)
    }
  }
  if (opts.selectedHexKey) {
    const selTile = tileByKey.get(opts.selectedHexKey)
    if (selTile && isLandTile(selTile)) {
      const [sx, sz] = axialToWorld(selTile.coord)
      addHexHighlightRing(batch, sx, sz, 0.060, '#E8C45E', 0.105, 0.24, 0.35)
    }
  }

  // 3. Dashed Relation Arcs (blocks crimson arrows, contributes_to golden arcs, verified_by cyan links)
  const selectedTile = opts.selectedHexKey ? tileByKey.get(opts.selectedHexKey) : undefined
  const selectedNodeId = selectedTile?.nodeId
  const activeWonderId = snapshot.metrics.activeWonder?.milestoneId

  for (const edge of snapshot.graph.edges) {
    if (edge.kind === 'belongs_to') continue
    const fromTile = tileByNodeId.get(edge.fromId)
    const toTile = tileByNodeId.get(edge.toId)
    if (!fromTile || !toTile) continue
    if (hexKey(fromTile.coord) === hexKey(toTile.coord)) continue

    const fromNode = nodeById.get(edge.fromId)
    const touchesSelected =
      Boolean(selectedNodeId) && (edge.fromId === selectedNodeId || edge.toId === selectedNodeId)
    const fromXZ = axialToWorld(fromTile.coord)
    const toXZ = axialToWorld(toTile.coord)

    if (edge.kind === 'blocks') {
      const unresolved = !fromNode || fromNode.stage !== 'done'
      if (!unresolved && !opts.showRelations && !touchesSelected) continue
      addDashedArc(batch, fromXZ, toXZ, '#C83E35', {
        peakY: 0.56,
        startY: 0.36,
        endY: 0.34,
        segments: 7,
        dashLen: 0.34,
        thickness: 0.072,
        arrow: true,
        emissive: 0.14,
      })
    } else if (edge.kind === 'contributes_to') {
      const isWonderFeed = Boolean(activeWonderId && edge.toId === activeWonderId)
      if (!opts.showRelations && !touchesSelected && !isWonderFeed) continue
      addDashedArc(batch, fromXZ, toXZ, '#D8AF4E', {
        peakY: 1.05,
        startY: 0.45,
        endY: 0.65,
        segments: 8,
        dashLen: 0.24,
        thickness: 0.052,
        arrow: false,
        shade: 0.35,
        emissive: touchesSelected ? 0.20 : 0.08,
      })
    } else if (edge.kind === 'verified_by') {
      if (!opts.showRelations && !touchesSelected) continue
      addDashedArc(batch, fromXZ, toXZ, '#4AA4B6', {
        peakY: 0.88,
        startY: 0.42,
        endY: 0.52,
        segments: 7,
        dashLen: 0.24,
        thickness: 0.052,
        arrow: false,
        emissive: 0.12,
      })
    } else if (edge.kind === 'triggered_by') {
      if (!opts.showRelations && !touchesSelected) continue
      addDashedArc(batch, fromXZ, toXZ, '#D27A3E', {
        peakY: 0.72,
        startY: 0.42,
        endY: 0.42,
        segments: 6,
        dashLen: 0.24,
        thickness: 0.054,
        arrow: true,
        emissive: 0.10,
      })
    }
  }

  // 4. Stylized Articulated Agent Characters + Dotted Paths (only while moving or selected)
  const tileUnitCounts = new Map<string, number>()

  snapshot.units.forEach((unit, idx) => {
    const isUnitSelected = Boolean(opts.selectedUnitId && opts.selectedUnitId === unit.unitId)
    if (unit.path.length >= 2 && (unit.state === 'moving' || isUnitSelected)) {
      addWhiteDottedPath(batch, unit.path)
    }

    let ux: number
    let uz: number
    let yaw = Math.PI * 0.12 + Math.sin(opts.time * 0.7 + idx * 1.9) * 0.14

    if (unit.state === 'moving' && unit.path.length >= 2) {
      // Smooth tabletop march interpolation along unit.path, facing forward along segment
      const totalSegs = unit.path.length - 1
      const cycle = ((opts.time * 0.65 + idx * 0.23) % 1) * totalSegs
      const segIdx = Math.min(totalSegs - 1, Math.floor(cycle))
      const frac = cycle - segIdx
      const [x0, z0] = axialToWorld(unit.path[segIdx])
      const [x1, z1] = axialToWorld(unit.path[segIdx + 1])
      ux = x0 + (x1 - x0) * frac
      uz = z0 + (z1 - z0) * frac
      yaw = Math.atan2(x1 - x0, z1 - z0)
    } else {
      const [bx, bz] = axialToWorld(unit.coord)
      const uKey = hexKey(unit.coord)
      const slot = tileUnitCounts.get(uKey) ?? 0
      tileUnitCounts.set(uKey, slot + 1)

      const uTile = tileByKey.get(uKey)
      const crowded = Boolean(uTile?.nodeId) || uTile?.biome === 'capital'
      if (crowded || slot > 0) {
        const angle = slot * 1.35 + 0.78
        const rad = crowded ? (unit.state === 'working' ? 1.06 : 0.98) : 0.48
        ux = bx + Math.cos(angle) * rad
        uz = bz + Math.sin(angle) * rad
        if (unit.state === 'working' && crowded) {
          // Face directly toward the building under renovation
          yaw = Math.atan2(bx - ux, bz - uz)
        }
      } else {
        ux = bx
        uz = bz
      }
    }

    addAgentCharacter(batch, ux, 0, uz, unit.role, {
      selected: isUnitSelected,
      state: unit.state,
      yaw,
      time: opts.time,
      phaseOffset: idx * 0.19,
    })

    const anchor: Vec3 = [ux, 1.56, uz]
    anchorMap.set(unit.unitId, anchor)
    labels.push({
      id: unit.unitId,
      kind: 'unit',
      coord: unit.coord,
      anchor,
      title: unit.title,
      badge: CIV_UNIT_ROLE_META[unit.role].shortLabel,
      tone:
        unit.role === 'fixer'
          ? 'red'
          : unit.role === 'qa'
            ? 'gold'
            : unit.role === 'scout'
              ? 'green'
              : 'blue',
      busy: unit.state !== 'idle',
      priority: unit.state !== 'idle' || isUnitSelected ? 'high' : 'normal',
    })
  })

  return { labels, anchorMap, tileByKey }
}
