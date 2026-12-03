/**
 * 《文明：代码》低眩光夜间硅谷湾区微缩沙盘（Nighttime Architectural Maquette）3D 场景构建器
 *
 * - buildCivStaticScene: 午夜暗蓝硅谷蓝图未开拓地块、夜色深松绿校园草坪与深炭岩广场、东/南午夜旧金山湾与微光帆船、
 *   西/北夜色圣克鲁兹丘陵与暗红杉棕榈林、带暖琥珀航标灯与桥面路灯的夜间金门大桥、月光太阳能板阵列、
 *   双色城区边界线（y=0.032 / 0.044，仅外边界）、现代夜色广场花坛护栏（GPU STATIC_DRAW 一次上传）
 * - buildCivDynamicScene: 5 大职业微缩奇观建筑（含容器进度发光映射）、缺陷营地与阻塞箭头、
 *   3D 视图滤镜（default / alerts / load / pipeline）、选中/悬停/拖拽光框、25 位科技专家棋子
 */

import {
  WONDER_BUILDING_META,
  resolveGreatPerson,
  type GreatPersonPropKind,
} from '../shared/great-people.ts'
import {
  BUILDING_STYLE_ROLE,
  CIV_UNIT_ROLE_META,
  DISTRICT_PALETTE,
  HEX_DIRECTIONS,
  ROLE_MOTIF_COLOR,
  TILE_COLOR_PALETTE,
  hexKey,
  type BuildingStyleKey,
  type CivHexTile,
  type CivUnitRole,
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

export type CivViewFilter = 'default' | 'alerts' | 'load' | 'pipeline'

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

/** Sleek modern nighttime architectural plaza planter bench & brushed-metal railing */
function addModernPlazaPlanterEdge(batch: HexBatch, wx: number, wz: number, dirIdx: number): void {
  const dirAng = -(dirIdx * Math.PI) / 3
  const nx = Math.cos(dirAng)
  const nz = Math.sin(dirAng)
  const tx = -nz
  const tz = nx
  const dist = HEX_APOTHEM - 0.28
  const cx = wx + nx * dist
  const cz = wz + nz * dist
  const ry = angleXZ(tx, tz)

  // Charcoal-slate architectural concrete planter base & crisp subtle slate-white coping trim
  batch.box(cx, 0.0, cz, HEX_RADIUS * 0.78, 0.16, 0.18, '#333D4D', { ry })
  batch.box(cx, 0.16, cz, HEX_RADIUS * 0.80, 0.035, 0.21, '#7B8CA0', { ry })
  // Brushed aluminum/glass architectural safety railing along outer lip
  batch.box(cx + nx * 0.06, 0.26, cz + nz * 0.06, HEX_RADIUS * 0.74, 0.03, 0.03, '#64748B', {
    ry,
    shade: 0.38,
  })
  // 3 manicured nighttime deep-pine campus boxwood shrubs tucked cleanly inside the planter
  for (const offset of [-0.46, 0.0, 0.46]) {
    batch.box(cx + tx * offset, 0.19, cz + tz * offset, 0.28, 0.11, 0.11, offset === 0 ? '#2E563B' : '#244730', {
      ry,
    })
  }
}

// ─── Nighttime Silicon Valley Biome & Scenic Props (Static) ────────────────────

function addPineTree(batch: HexBatch, x: number, z: number, scale: number, tint: string): void {
  batch.cyl(x, 0.0, z, 0.06 * scale, 0.24 * scale, '#4A3326')
  batch.cone(x, 0.20 * scale, z, 0.26 * scale, 0.68 * scale, tint, { ry: scale * 2.1 })
}

function addPalmTree(batch: HexBatch, x: number, y: number, z: number, scale = 1.0, tiltYaw = 0): void {
  const trunkH = 0.78 * scale
  batch.cyl(x, y, z, 0.042 * scale, trunkH, '#5C4D3C', { ry: tiltYaw, rx: 0.07 })
  const topY = y + trunkH - 0.04 * scale
  const topX = x + Math.sin(tiltYaw) * 0.05 * scale
  const topZ = z + Math.cos(tiltYaw) * 0.05 * scale
  for (let i = 0; i < 4; i++) {
    const a = tiltYaw + (i * Math.PI) / 2 + 0.35
    const fx = topX + Math.cos(a) * 0.19 * scale
    const fz = topZ + Math.sin(a) * 0.19 * scale
    batch.box(fx, topY, fz, 0.36 * scale, 0.04 * scale, 0.11 * scale, i % 2 === 0 ? '#244530' : '#1D3A28', {
      ry: angleXZ(Math.cos(a), Math.sin(a)),
      rz: -0.26,
    })
  }
}

function addForestGrove(batch: HexBatch, wx: number, wz: number, h: number, hasNode: boolean): void {
  const greens = ['#1F3B2B', '#274833', '#22402E'] as const
  if (hasNode) {
    // Tuck 2 compact dark redwoods behind the landmark so silhouette stays clean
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

function addSantaCruzHills(batch: HexBatch, wx: number, wz: number, h: number, hasNode: boolean): void {
  if (hasNode) {
    // Subtle raised dark charcoal-slate terrace beneath landmark
    batch.hex(wx, 0.0, wz, 1.24, 0.055, '#333C4B')
    return
  }
  // Nighttime Santa Cruz Mountains dark rolling low-poly hills
  batch.cone(wx - 0.08, 0.0, wz - 0.04, 1.26, 0.56, '#2E352B', { ry: h * Math.PI })
  batch.cone(wx + 0.48, 0.0, wz + 0.34, 0.68, 0.34, '#383D2E', { ry: h * Math.PI + 0.6 })
}

function addVolcanicCrags(batch: HexBatch, wx: number, wz: number, h: number, hasNode: boolean): void {
  if (hasNode) return
  batch.cone(wx - 0.25, 0.0, wz - 0.12, 0.58, 0.56, '#36302E', { ry: h * 2.5 })
  batch.cone(wx + 0.44, 0.0, wz + 0.28, 0.42, 0.38, '#463E3A', { ry: h * 4.1 })
}

function addBaySailboat(batch: HexBatch, x: number, y: number, z: number, yaw: number): void {
  const cos = Math.cos(yaw)
  const sin = Math.sin(yaw)
  // Moonlit sailboat hull + deep navy waterline trim
  batch.box(x, y, z, 0.52, 0.10, 0.18, '#CBD5E1', { ry: yaw })
  batch.box(x, y - 0.02, z, 0.54, 0.04, 0.19, '#1B3654', { ry: yaw })
  // Mast + soft moonlit triangular sail
  batch.cyl(x + cos * 0.03, y + 0.10, z - sin * 0.03, 0.016, 0.52, '#94A3B8')
  batch.cone(x + cos * 0.06, y + 0.14, z - sin * 0.06, 0.15, 0.46, '#DCE6F2', {
    ry: yaw,
    emissive: 0.14,
  })
  // Warm glowing cabin/mast navigation lantern twinkling on the midnight bay
  batch.sphere(x - cos * 0.14, y + 0.12, z + sin * 0.14, 0.045, '#FFD27A', {
    emissive: 0.72,
  })
}

function addSolarPanelArray(batch: HexBatch, x: number, y: number, z: number, yaw: number): void {
  const cos = Math.cos(yaw)
  const sin = Math.sin(yaw)
  // 2 dark brushed-aluminum support stanchions
  batch.cyl(x - cos * 0.32, y, z + sin * 0.32, 0.032, 0.24, '#475569', { shade: 0.38 })
  batch.cyl(x + cos * 0.32, y, z - sin * 0.32, 0.032, 0.24, '#475569', { shade: 0.38 })
  // Tilted dark photovoltaic panel with subtle moonlight specular (shade: 0.38)
  batch.box(x, y + 0.22, z, 0.96, 0.045, 0.54, '#182A3F', { ry: yaw, rx: 0.36, shade: 0.38 })
  batch.box(x, y + 0.20, z, 1.00, 0.025, 0.58, '#64748B', { ry: yaw, rx: 0.36, shade: 0.38 })
}

/**
 * Nighttime low-poly vermilion Golden Gate Bridge spanning the distant East/South San Francisco Bay horizon.
 * Features warm glowing amber aviation beacons atop both towers and tiny warm deck streetlights along the span.
 */
function addGoldenGateBridge(batch: HexBatch, cx: number, cz: number, yaw: number): void {
  const cos = Math.cos(yaw)
  const sin = Math.sin(yaw)
  // Helper transforming bridge-local (along span, height y, across deck) into world space
  const toW = (along: number, y: number, across: number): Vec3 => [
    cx + along * cos + across * sin,
    y,
    cz - along * sin + across * cos,
  ]

  const deckY = 0.72
  const spanHalf = 7.4
  const towerOffset = 3.2
  const towerH = 3.15
  const vermilion = '#A83828'
  const vermilionDark = '#8E2D1F'

  // Long vermilion bridge deck girder + dark night roadway surface
  const deckPos = toW(0, deckY, 0)
  batch.box(deckPos[0], deckPos[1], deckPos[2], spanHalf * 2, 0.16, 0.76, vermilion, { ry: yaw })
  const roadPos = toW(0, deckY + 0.15, 0)
  batch.box(roadPos[0], roadPos[1], roadPos[2], spanHalf * 2, 0.04, 0.56, '#2B3442', { ry: yaw })

  // Tiny warm golden-amber deck streetlights glowing along the span
  for (let i = -3; i <= 3; i++) {
    const lamp = toW(i * 2.05, deckY + 0.24, 0)
    batch.box(lamp[0], lamp[1], lamp[2], 0.14, 0.09, 0.14, '#FFD27A', {
      ry: yaw,
      emissive: 0.78,
    })
  }

  // Twin art-deco towers (North & South towers) + glowing warm amber aviation beacons
  for (const side of [-1, 1] as const) {
    const tx = side * towerOffset
    // Concrete bay pier footing
    const pier = toW(tx, -0.26, 0)
    batch.box(pier[0], pier[1], pier[2], 0.56, 0.44, 1.18, '#465160', { ry: yaw })

    // Left & right vertical art-deco tower legs + glowing warm amber aviation beacons at tops
    for (const legZ of [-0.36, 0.36] as const) {
      const leg = toW(tx, 0.16, legZ)
      batch.box(leg[0], leg[1], leg[2], 0.22, towerH, 0.20, vermilion, { ry: yaw })
      const beacon = toW(tx, 0.16 + towerH + 0.04, legZ)
      batch.sphere(beacon[0], beacon[1], beacon[2], 0.095, '#FFB347', { emissive: 0.90 })
    }

    // 3 stepped horizontal art-deco cross-braces
    for (const braceY of [1.45, 2.25, 3.05] as const) {
      const brace = toW(tx, braceY, 0)
      batch.box(brace[0], brace[1], brace[2], 0.18, 0.14, 0.78, vermilionDark, { ry: yaw })
    }
  }

  // Graceful segmented catenary suspension cables (center span + two outer approach spans)
  const addCableSeg = (a0: number, y0: number, a1: number, y1: number) => {
    const midA = (a0 + a1) * 0.5
    const midY = (y0 + y1) * 0.5
    const len = Math.hypot(a1 - a0, y1 - y0)
    const pitch = Math.atan2(y1 - y0, a1 - a0)
    for (const across of [-0.36, 0.36] as const) {
      const p = toW(midA, midY, across)
      batch.box(p[0], p[1], p[2], len, 0.055, 0.055, '#B84230', { ry: yaw, rz: pitch })
    }
  }

  const topY = 0.16 + towerH - 0.08
  // Center catenary (4 segments between -towerOffset and +towerOffset)
  const centerPts: Array<[number, number]> = [
    [-towerOffset, topY],
    [-towerOffset * 0.5, 1.62],
    [0, 1.10],
    [towerOffset * 0.5, 1.62],
    [towerOffset, topY],
  ]
  for (let i = 0; i < centerPts.length - 1; i++) {
    addCableSeg(centerPts[i][0], centerPts[i][1], centerPts[i + 1][0], centerPts[i + 1][1])
  }
  // Outer approach cables descending to deck ends
  addCableSeg(-spanHalf, deckY + 0.14, -towerOffset, topY)
  addCableSeg(towerOffset, topY, spanHalf, deckY + 0.14)
}

// ─── Static Scene Builder (GPU STATIC_DRAW) ────────────────────────────────────

const PLAINS_COLORS = ['#22382B', '#274031', '#1F3327', '#253C2E'] as const
const PLAZA_COLORS = ['#232B38', '#27303E', '#1F2733'] as const
const FOREST_COLORS = ['#1C3124', '#21392A', '#192C20'] as const
const HILLS_COLORS = ['#262C25', '#2E342A', '#222822'] as const
const BLUEPRINT_COLORS = ['#152033', '#19263B', '#172337'] as const
const BAY_OCEAN_COLORS = ['#0C1D30', '#10263D', '#0A192A'] as const
const BAY_COAST_COLORS = ['#10263D', '#132D47', '#0E2236'] as const

type TagNightPalette = {
  /** Subtle dark night-mode hex surface fill tinted toward the tag hue */
  fill: string
  /** Dark outer framing stroke */
  borderOuter: string
  /** Crisp luminous super-tag accent color */
  accent: string
}

/** Resolve Night Mode hex fill + luminous 5-super-tag accent for a node/building */
function resolveNodeTagNightPalette(node: RdNode): TagNightPalette {
  const isAlert =
    node.stage === 'blocked' ||
    Boolean(node.fused) ||
    node.gate?.passed === false ||
    (node.kind === 'incident' && node.stage !== 'done')

  const style = node.buildingStyle
  const tid = (node.tagId || '').toLowerCase()

  // #测试 (QA / tower / quality_gate)
  if (style === 'tower' || node.kind === 'quality_gate' || tid.includes('qa') || tid.includes('gate') || tid.includes('test')) {
    if (isAlert) {
      return { fill: '#2E1C20', borderOuter: '#6E1E1B', accent: '#C83E35' }
    }
    return { fill: '#1B2E28', borderOuter: '#1C543D', accent: '#3BA676' }
  }
  // #产品 (Product / dome)
  if (style === 'dome' || tid.includes('product')) {
    return { fill: '#2B261E', borderOuter: '#6D5723', accent: '#E5BE5C' }
  }
  // #设计 (Design / fortress)
  if (style === 'fortress' || tid.includes('design')) {
    return { fill: '#2D2022', borderOuter: '#6E3226', accent: '#E06D53' }
  }
  // #项目 (Project / academy / milestone)
  if (style === 'academy' || node.kind === 'milestone' || tid.includes('project') || tid.includes('milestone')) {
    return { fill: '#241F36', borderOuter: '#472E7A', accent: '#8B5CF6' }
  }
  // #开发 (Dev / workshop / work_item)
  if (style === 'workshop' || node.kind === 'work_item' || tid.includes('dev') || tid.includes('work')) {
    return { fill: '#1A273B', borderOuter: '#1D417B', accent: '#3B82F6' }
  }
  if (isAlert) {
    return { fill: '#2E1C20', borderOuter: '#6E1E1B', accent: '#C83E35' }
  }
  return { fill: '#232B38', borderOuter: '#334155', accent: '#E5BE5C' }
}

/** East/South half -> San Francisco Bay; West/North half -> Santa Cruz Mountains */
function isEastSouthBay(wx: number, wz: number): boolean {
  return wx + wz >= -1.0
}

export function buildCivStaticScene(batch: HexBatch, snapshot: CivWorldSnapshot): void {
  batch.clear()

  const tileByKey = new Map<string, CivHexTile>()
  let hasClaimedLand = false
  let maxTileRadius = 11.5

  for (const tile of snapshot.tiles) {
    tileByKey.set(hexKey(tile.coord), tile)
    if (isLandTile(tile)) hasClaimedLand = true
    const [tx, tz] = axialToWorld(tile.coord)
    const r = Math.hypot(tx, tz)
    if (r > maxTileRadius) maxTileRadius = r
  }

  const nodeById = new Map<string, RdNode>()
  for (const node of snapshot.graph.nodes) {
    nodeById.set(node.id, node)
  }

  const baySailCandidates: Array<[number, number]> = []

  // 1. Silicon Valley Bay Area terrain hexes: blueprint tiles, campus lawns/plazas, SF Bay & Santa Cruz Mountains
  for (const tile of snapshot.tiles) {
    const [wx, wz] = axialToWorld(tile.coord)
    const h = hashCoord(tile.coord)
    const eastSouth = isEastSouthBay(wx, wz)

    // Unclaimed / outer perimeter fog tiles -> clean light-blue-gray tech blueprint tiles (zero parchment!)
    if (tile.fog === 'unexplored' || tile.biome === 'fog') {
      batch.hex(wx, -0.32, wz, HEX_RADIUS * 1.002, 0.25, pickPaletteColor(BLUEPRINT_COLORS, h), {
        shade: 0.05,
      })
      continue
    }

    // Blank world central explorable zone -> clean light-blue-gray tech blueprint tiles
    if (!hasClaimedLand && tile.biome === 'coast') {
      batch.hex(wx, -0.28, wz, HEX_RADIUS * 0.992, 0.24, pickPaletteColor(BLUEPRINT_COLORS, h), {
        shade: 0.05,
      })
      continue
    }

    // Outer ocean / coast tiles split into East/South San Francisco Bay vs West/North Santa Cruz Mountains
    if (tile.biome === 'ocean' || tile.biome === 'coast') {
      if (eastSouth) {
        const isCoast = tile.biome === 'coast'
        batch.hex(
          wx,
          -0.34,
          wz,
          HEX_RADIUS * 1.005,
          isCoast ? 0.20 : 0.16,
          pickPaletteColor(isCoast ? BAY_COAST_COLORS : BAY_OCEAN_COLORS, h),
          { shade: 0.65 },
        )
        if (!isCoast) {
          baySailCandidates.push([wx, wz])
        }
      } else if (tile.biome === 'coast') {
        // Inland ring adjacent to campus -> crisp light-blue-gray tech blueprint expansion tile
        batch.hex(wx, -0.30, wz, HEX_RADIUS * 0.994, 0.24, pickPaletteColor(BLUEPRINT_COLORS, h), {
          shade: 0.05,
        })
      } else {
        // West/North outer tiles -> Nighttime Santa Cruz Mountains dark rolling foothills + redwoods & palms
        batch.hex(wx, -0.26, wz, HEX_RADIUS * 0.996, 0.26, pickPaletteColor(HILLS_COLORS, h))
        if (h < 0.55) {
          batch.cone(wx - 0.12, 0.0, wz - 0.06, 1.18, 0.52 + h * 0.25, '#2E352B', { ry: h * Math.PI })
          addPineTree(batch, wx + 0.55, wz + 0.28, 0.85, '#1F3B2B')
        } else if (h < 0.82) {
          addPineTree(batch, wx - 0.42, wz - 0.22, 0.96, '#1F3B2B')
          addPineTree(batch, wx + 0.36, wz + 0.26, 0.84, '#274833')
        } else {
          batch.cone(wx + 0.15, 0.0, wz - 0.12, 0.95, 0.42, '#383D2E', { ry: h * 3.1 })
          addPalmTree(batch, wx - 0.48, 0.0, wz + 0.32, 0.88, h * Math.PI * 2)
        }
      }
      continue
    }

    // Shoreline / campus edge shelf peeking underneath outer claimed land tiles
    let touchesBayWater = false
    let touchesOuterEdge = false
    for (const d of HEX_DIRECTIONS) {
      const nb = tileByKey.get(hexKey({ q: tile.coord.q + d.q, r: tile.coord.r + d.r }))
      if (!nb || isWaterBiome(nb.biome)) {
        touchesOuterEdge = true
        if (nb) {
          const [nx, nz] = axialToWorld(nb.coord)
          if (isEastSouthBay(nx, nz)) {
            touchesBayWater = true
            break
          }
        } else if (eastSouth) {
          touchesBayWater = true
          break
        }
      }
    }
    if (touchesBayWater) {
      // Muted night shoreline sand along midnight San Francisco Bay
      batch.hex(wx, -0.26, wz, HEX_RADIUS * 1.045, 0.21, '#4F4738')
    } else if (touchesOuterEdge) {
      // Crisp modern subtle slate-white walkway trim along inland campus rim
      batch.hex(wx, -0.25, wz, HEX_RADIUS * 1.032, 0.21, '#64748B')
    }

    // Playable claimed land hex top flush at y = 0.0 (zero Z-fighting with borders at 0.032/0.044)
    const tileNode = tile.nodeId ? nodeById.get(tile.nodeId) : undefined
    let landColor = pickPaletteColor(PLAINS_COLORS, h)
    if (tileNode) {
      landColor = resolveNodeTagNightPalette(tileNode).fill
    } else if (tile.biome === 'capital') {
      landColor = '#232B38'
    } else if (tile.biome === 'hills') {
      landColor = pickPaletteColor(HILLS_COLORS, h)
    } else if (tile.biome === 'forest') {
      landColor = pickPaletteColor(FOREST_COLORS, h)
    } else if (tile.biome === 'volcanic') {
      landColor = '#342E2C'
    }

    if (tileNode?.tileColor && TILE_COLOR_PALETTE[tileNode.tileColor]?.hex) {
      landColor = TILE_COLOR_PALETTE[tileNode.tileColor].hex
    }

    batch.hex(wx, -0.22, wz, HEX_RADIUS * 0.986, 0.22, landColor)

    const hasNode = Boolean(tile.nodeId) || tile.biome === 'capital'
    if (tile.biome === 'forest') {
      addForestGrove(batch, wx, wz, h, hasNode)
    } else if (tile.biome === 'hills') {
      addSantaCruzHills(batch, wx, wz, h, hasNode)
    } else if (tile.biome === 'volcanic') {
      addVolcanicCrags(batch, wx, wz, h, hasNode)
    }
  }

  // 2. Crisp Double-Line Territory Borders (ONLY on outer perimeter edges, y=0.032 & y=0.044)
  for (const tile of snapshot.tiles) {
    if (!isLandTile(tile)) continue
    const [wx, wz] = axialToWorld(tile.coord)
    const node = tile.nodeId ? nodeById.get(tile.nodeId) : undefined

    let borderOuter = ''
    let borderInner = ''
    let borderEmissive = 0.14
    let mode: 'tag' | 'domain' | 'capital' | 'incident' | null = null

    if (node) {
      const tagPal = resolveNodeTagNightPalette(node)
      borderOuter = tagPal.borderOuter
      borderInner = tagPal.accent
      borderEmissive = 0.34
      mode = 'tag'
    } else if (tile.domainId) {
      const pal = DISTRICT_PALETTE[tile.districtColor ?? 'cobalt']
      borderOuter = pal.borderOuter
      borderInner = pal.borderInner
      borderEmissive = 0.20
      mode = 'domain'
    } else if (tile.biome === 'capital') {
      borderOuter = '#334155'
      borderInner = '#94A3B8'
      borderEmissive = 0.18
      mode = 'capital'
    }

    if (!mode) continue

    for (let dirIdx = 0; dirIdx < 6; dirIdx++) {
      const d = HEX_DIRECTIONS[dirIdx]
      const nb = tileByKey.get(hexKey({ q: tile.coord.q + d.q, r: tile.coord.r + d.r }))

      let isOuterEdge = false
      if (mode === 'tag') {
        isOuterEdge = true
      } else if (mode === 'domain') {
        isOuterEdge = !nb || nb.domainId !== tile.domainId
      } else if (mode === 'capital') {
        isOuterEdge = !nb || nb.biome !== 'capital'
      } else if (mode === 'incident') {
        isOuterEdge = true
      }

      if (!isOuterEdge) continue

      // Outer dark framing line at y=0.032, inner luminous super-tag / district border inlay at y=0.044
      addEdgeBar(batch, wx, wz, dirIdx, 0.055, 0.032, HEX_RADIUS * 1.00, 0.018, 0.068, borderOuter)
      addEdgeBar(batch, wx, wz, dirIdx, 0.132, 0.044, HEX_RADIUS * 0.91, 0.018, 0.078, borderInner, {
        shade: 0.35,
        emissive: borderEmissive,
      })
    }

    // 3. Sleek modern architectural plaza planters & railings along outer edges of quality_gate tiles
    if (node && node.kind === 'quality_gate') {
      let edgesPlaced = 0
      for (let dirIdx = 0; dirIdx < 6 && edgesPlaced < 2; dirIdx++) {
        const d = HEX_DIRECTIONS[dirIdx]
        const nb = tileByKey.get(hexKey({ q: tile.coord.q + d.q, r: tile.coord.r + d.r }))
        const exposed = !nb || !isLandTile(nb) || nb.domainId !== tile.domainId
        if (exposed) {
          addModernPlazaPlanterEdge(batch, wx, wz, dirIdx)
          edgesPlaced++
        }
      }
      if (edgesPlaced === 0) {
        addModernPlazaPlanterEdge(batch, wx, wz, 2)
      }
    }
  }

  // 4. Distant Silicon Valley Scenic Landmarks (positioned safely outside active playfield)
  // 4a. 2-3 tiny low-poly white sailboats/yachts floating on San Francisco Bay
  if (baySailCandidates.length > 0) {
    const boatCount = Math.min(3, baySailCandidates.length)
    const step = Math.max(1, Math.floor(baySailCandidates.length / boatCount))
    for (let i = 0; i < boatCount; i++) {
      const [bx, bz] = baySailCandidates[(i * step) % baySailCandidates.length]!
      addBaySailboat(batch, bx + (i - 1) * 0.25, -0.17, bz + 0.18, 0.55 + i * 0.95)
    }
  } else {
    const bayR = maxTileRadius + 3.2
    addBaySailboat(batch, bayR * 0.72, -0.17, bayR * 0.42, 0.6)
    addBaySailboat(batch, bayR * 0.48, -0.17, bayR * 0.78, 1.4)
  }

  // 4b. Sleek low-poly vermilion Golden Gate Bridge spanning the distant East/South Bay horizon
  const bridgeDist = maxTileRadius + 7.5
  addGoldenGateBridge(batch, bridgeDist * 0.72, bridgeDist * 0.68, -Math.PI * 0.24)

  // 4c. 3 tiny tilted blue-gray solar panel arrays & California palm trees along the outer campus rim
  const rimDist = maxTileRadius + 3.8
  const solarPlacements: Array<[number, number, number]> = [
    [-rimDist * 0.86, rimDist * 0.36, 0.35],
    [-rimDist * 0.58, -rimDist * 0.78, -0.45],
    [rimDist * 0.38, -rimDist * 0.88, -0.15],
  ]
  for (const [sx, sz, yaw] of solarPlacements) {
    addSolarPanelArray(batch, sx, -0.26, sz, yaw)
  }

  const palmPlacements: Array<[number, number, number]> = [
    [-rimDist * 0.72, rimDist * 0.58, 0.4],
    [-rimDist * 0.92, -rimDist * 0.12, 1.8],
    [rimDist * 0.12, -rimDist * 0.94, 3.1],
    [rimDist * 0.86, -rimDist * 0.38, 4.7],
  ]
  for (const [px, pz, yaw] of palmPlacements) {
    addPalmTree(batch, px, -0.26, pz, 1.05, yaw)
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

function parseHexKeyCoord(key: string): HexCoord | null {
  if (!key) return null
  const parts = key.split(',')
  if (parts.length !== 2) return null
  const q = Number(parts[0])
  const r = Number(parts[1])
  if (!Number.isFinite(q) || !Number.isFinite(r)) return null
  return { q, r }
}

/**
 * In-place building renovation & active construction animation:
 * - Timber scaffolding with diagonal braces + role-colored pennant flag
 * - Rotating wooden jib crane hoisting stone/timber blocks up and down
 * - Subtle warm rising motes & role-accented hammer sparks
 * - Pulsing role-colored construction-zone ground ring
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
  accentRole?: CivUnitRole,
): void {
  const { impact } = renovationStrikeBeat(time, phaseOffset)
  const scaffH = Math.max(1.05, Math.min(1.85, buildingHeight * 0.88))
  const motif = accentRole ? ROLE_MOTIF_COLOR[accentRole] : { primary: '#C89B42', light: '#E4B34C', glow: '#FFD466' }

  // 1. Timber scaffolding wrapping the building in place + role-colored pennant flag
  if (includeScaffolding) {
    addScaffoldingFrame(batch, wx, wz, footprintRadius, scaffH)
    // Role-colored banner flag fluttering on front-left scaffolding post
    const flagX = wx - footprintRadius
    const flagZ = wz + footprintRadius
    batch.cyl(flagX, scaffH, flagZ, 0.024, 0.42, '#6A4728')
    const flutter = Math.sin(time * 3.8 + phaseOffset * 5) * 0.12
    batch.box(flagX + 0.16, scaffH + 0.24, flagZ, 0.30, 0.16, 0.032, motif.light, {
      ry: flutter,
      emissive: 0.18,
    })
  }

  // 2. Pulsing role-colored construction-zone ground ring (8 dashed segments)
  const ringR = footprintRadius + 0.30
  const ringPulse = 0.18 + 0.18 * (0.5 + 0.5 * Math.sin(time * 3.4 + phaseOffset * 6))
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + time * 0.25
    const sx = wx + Math.cos(a) * ringR
    const sz = wz + Math.sin(a) * ringR
    batch.box(sx, 0.045, sz, 0.28, 0.022, 0.068, motif.light, {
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
  // Crane swivel collar + glowing role lantern beacon on mast top
  batch.cyl(craneX, mastH - 0.12, craneZ, 0.088, 0.12, motif.light, { shade: 0.35 })
  batch.sphere(craneX, mastH + 0.20, craneZ, 0.055, motif.glow, { emissive: 0.42 })

  const boomAngle = Math.PI * 0.85 + Math.sin(time * 0.85 + phaseOffset * 4) * 0.48
  const boomLen = 1.05
  const dirX = Math.cos(boomAngle)
  const dirZ = Math.sin(boomAngle)
  const boomRy = angleXZ(dirX, dirZ)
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
  const tipX = craneX + dirX * (boomLen * 0.80)
  const tipZ = craneZ + dirZ * (boomLen * 0.80)
  batch.cyl(craneX, mastH, craneZ, 0.032, 0.22, '#6E4625')

  const liftWave = 0.5 + 0.5 * Math.sin(time * 1.45 + phaseOffset * 5)
  const ropeLen = 0.28 + (1 - liftWave) * 0.56
  const ropeBottomY = Math.max(0.24, mastH - 0.06 - ropeLen)
  batch.cyl(tipX, ropeBottomY, tipZ, 0.016, Math.max(0.12, mastH - 0.06 - ropeBottomY), '#D8C7A4')
  batch.box(tipX, Math.max(0.10, ropeBottomY - 0.18), tipZ, 0.22, 0.18, 0.22, '#DFD2BC', {
    ry: boomRy + Math.sin(time * 2.2) * 0.15,
  })
  batch.box(tipX, Math.max(0.14, ropeBottomY - 0.12), tipZ, 0.24, 0.03, 0.24, motif.primary, {
    ry: boomRy + Math.sin(time * 2.2) * 0.15,
  })

  // 4. Subtle role-tinted ascending construction motes
  const moteCount = 6
  for (let i = 0; i < moteCount; i++) {
    const life = (time * 0.95 + i / moteCount + phaseOffset) % 1
    const baseAng = (i / moteCount) * Math.PI * 2 + time * 0.35
    const radial = footprintRadius * 0.55 + life * 0.34
    const px = wx + Math.cos(baseAng) * radial
    const pz = wz + Math.sin(baseAng) * radial
    const py = 0.14 + life * (scaffH * 0.78)
    const size = Math.sin(life * Math.PI) * 0.052
    if (size > 0.012) {
      batch.box(px, py, pz, size, size * 0.7, size, i % 2 === 0 ? motif.glow : '#EBD49E', {
        ry: baseAng + life * 2.2,
        rz: life * 1.4,
        shade: 0.25,
        emissive: 0.24 * Math.sin(life * Math.PI),
      })
    }
  }

  // 5. Hammer-synced role-accented sparks popping cleanly from the renovation site
  if (impact > 0.05) {
    const burstProgress = 1 - impact
    for (let i = 0; i < 5; i++) {
      const a = i * 1.25 + phaseOffset * 7 + Math.floor(time * 2.15) * 0.9
      const dist = 0.18 + burstProgress * 0.46
      const sx = wx + Math.cos(a) * (footprintRadius * 0.48 + dist * 0.45)
      const sz = wz + Math.sin(a) * (footprintRadius * 0.48 + dist * 0.45)
      const sy = 0.36 + Math.sin(burstProgress * Math.PI) * 0.46 + (i % 2) * 0.12
      const szSpark = 0.032 + impact * 0.042
      batch.box(
        sx,
        sy,
        sz,
        szSpark,
        szSpark,
        szSpark,
        i % 2 === 0 ? '#FFD466' : motif.glow,
        {
          rx: burstProgress * 2.4,
          ry: a,
          shade: 0.35,
          emissive: 0.48 * impact,
        },
      )
    }
  }
}

/** Completion celebration VFX: expanding golden ring + 12 rising starlight sparkles (duration ~2.4s) */
function addCompletionCelebrationVfx(
  batch: HexBatch,
  wx: number,
  wz: number,
  ageSec: number,
  topY: number,
): void {
  const duration = 2.4
  if (ageSec < 0 || ageSec > duration) return
  const t = ageSec / duration
  const fade = Math.pow(1 - t, 1.4)

  // Expanding golden ground halo
  const ringR = 0.55 + t * 1.45
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 + t * 0.8
    const sx = wx + Math.cos(a) * ringR
    const sz = wz + Math.sin(a) * ringR
    batch.box(sx, 0.06, sz, 0.22 * fade, 0.025, 0.065 * fade, '#FFE07A', {
      ry: angleXZ(-Math.sin(a), Math.cos(a)),
      shade: 0.35,
      emissive: 0.55 * fade,
    })
  }

  // 12 rising golden starlight sparkles
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 + 0.25
    const spread = 0.28 + t * (0.85 + (i % 3) * 0.22)
    const sx = wx + Math.cos(a) * spread
    const sz = wz + Math.sin(a) * spread
    const sy = topY * 0.45 + Math.sin(t * Math.PI * 0.9) * (1.25 + (i % 4) * 0.22)
    const szStar = (0.048 + (i % 2) * 0.022) * fade
    if (szStar > 0.01) {
      batch.box(sx, sy, sz, szStar, szStar, szStar, i % 3 === 0 ? '#FFF4C2' : '#F4C64E', {
        rx: t * 5 + i,
        ry: a + t * 4,
        shade: 0.35,
        emissive: 0.65 * fade,
      })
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

function addRotatingGear(
  batch: HexBatch,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  angle: number,
  color: string,
): void {
  batch.cyl(cx, cy, cz, radius * 0.78, 0.06, color, { shade: 0.35 })
  batch.cyl(cx, cy + 0.05, cz, radius * 0.24, 0.05, '#594C3B', { shade: 0.3 })
  for (let i = 0; i < 8; i++) {
    const a = angle + (i * Math.PI) / 4
    batch.box(
      cx + Math.cos(a) * radius * 0.88,
      cy + 0.008,
      cz + Math.sin(a) * radius * 0.88,
      radius * 0.28,
      0.045,
      radius * 0.22,
      color,
      { ry: -a, shade: 0.35 },
    )
  }
}

function addCourtyardTree(batch: HexBatch, x: number, y: number, z: number, scale = 1): void {
  batch.cyl(x, y, z, 0.032 * scale, 0.14 * scale, '#6E4E35')
  batch.sphere(x, y + 0.10 * scale, z, 0.11 * scale, '#4F7442')
}

function addCustomBuildingLandmark(
  batch: HexBatch,
  wx: number,
  wz: number,
  style: BuildingStyleKey,
  node: RdNode,
  _tile: CivHexTile,
  time: number,
): number {
  const isAlert =
    (node.kind === 'incident' && node.stage !== 'done') ||
    node.gate?.passed === false ||
    node.stage === 'blocked'
  const progress = Math.max(0, Math.min(1, node.stage === 'done' ? 1 : (node.progress ?? 0)))
  const isComplete = node.stage === 'done' || progress >= 0.99
  // Lv.1 (backlog) -> Lv.2 (active/verifying) -> Lv.3 (done or progress >= 0.85)
  const level =
    node.stage === 'done' || progress >= 0.85
      ? 3
      : node.stage === 'active' || node.stage === 'verifying' || progress >= 0.25
        ? 2
        : 1
  let topY = 1.85

  if (style === 'dome') {
    // ── 1. 产品 · 灵感穹顶（Apple Park 飞船剧场） ───────────────────────────────
    // 双层阶梯圆形白石广场 + 3 簇低模圆形绿植
    batch.cyl(wx, 0.0, wz, 0.96, 0.09, '#DFD9CC')
    batch.cyl(wx, 0.09, wz, 0.84, 0.08, '#ECE7DC')
    for (let i = 0; i < 3; i++) {
      const a = i * ((Math.PI * 2) / 3) + 0.55
      addCourtyardTree(batch, wx + Math.cos(a) * 0.86, 0.09, wz + Math.sin(a) * 0.86, 0.85)
    }
    // 通透暖金玻璃中庭（辉光随进度 0..1 线性增强 + 0.4 Hz 轻柔呼吸）
    const glowBreath = 0.14 + 0.24 * progress + 0.06 * Math.sin(time * 0.4 * Math.PI * 2)
    batch.cyl(wx, 0.17, wz, 0.48, level >= 2 ? 0.54 : 0.40, '#F5D98E', {
      shade: 0.3,
      emissive: glowBreath,
    })
    // 6 根极简银白承重立柱
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3
      batch.cyl(wx + Math.cos(a) * 0.68, 0.17, wz + Math.sin(a) * 0.68, 0.042, level >= 2 ? 0.56 : 0.42, '#D7DDE2', {
        shade: 0.35,
      })
    }
    // 外挑银白环形屋檐 + 内圈发光灯槽
    const roofY = level >= 2 ? 0.72 : 0.58
    batch.cyl(wx, roofY, wz, 0.82, 0.10, '#E8ECEF', { shade: 0.36 })
    batch.cyl(wx, roofY + 0.09, wz, 0.58, 0.05, '#F5DF9B', {
      shade: 0.3,
      emissive: 0.16 + 0.26 * progress,
    })
    if (level >= 2) {
      batch.cyl(wx, roofY + 0.13, wz, 0.68, 0.07, '#D7DDE2', { shade: 0.38 })
    }
    // 顶部悬浮金色八面灵感棱晶（全完工点亮满额辉光）
    const prismBob = Math.sin(time * 1.8) * 0.08
    const prismY = roofY + 0.44 + prismBob
    const prismSpin = time * 0.85
    const prismTopEmissive = isComplete ? 0.68 : 0.20 + 0.26 * progress
    const prismBotEmissive = isComplete ? 0.54 : 0.14 + 0.22 * progress
    batch.cone(wx, prismY, wz, 0.18, 0.26, isComplete ? '#FFE07A' : '#E5BE5C', {
      ry: prismSpin,
      shade: 0.38,
      emissive: prismTopEmissive,
    })
    batch.cone(wx, prismY, wz, 0.18, 0.26, isComplete ? '#F2C652' : '#CFA340', {
      ry: prismSpin,
      rx: Math.PI,
      shade: 0.38,
      emissive: prismBotEmissive,
    })
    topY = prismY + 0.36
  } else if (style === 'fortress') {
    // ── 2. 设计 · 美学圣殿（卢浮宫水晶画室） ───────────────────────────────────
    // 宽大浅灰石砌露台
    batch.box(wx, 0.0, wz, 1.66, 0.10, 1.46, '#CFCBC2')
    // 错层叠加纯白包豪斯悬挑主楼 + 偏置副楼 + 暖白落地窗带（亮度随进度增强）
    batch.box(wx - 0.18, 0.10, wz - 0.16, 1.06, 0.54, 0.72, '#F5F2EB')
    batch.box(wx - 0.18, 0.26, wz + 0.21, 0.88, 0.22, 0.04, '#FFF2CC', {
      emissive: 0.14 + 0.38 * progress,
    })
    if (level >= 2) {
      batch.box(wx + 0.18, 0.58, wz - 0.06, 0.92, 0.38, 0.56, '#FAF8F3')
      batch.box(wx + 0.18, 0.68, wz + 0.23, 0.74, 0.16, 0.04, '#FFF2CC', {
        emissive: 0.18 + 0.40 * progress,
      })
    }
    // 庭院前广场发光斜角水晶金字塔（辉光随进度增强）
    const crystalGlow = 0.16 + 0.36 * progress + 0.06 * Math.sin(time * 1.6)
    batch.cone(wx - 0.34, 0.10, wz + 0.38, 0.34, 0.46, '#D9EEF7', {
      ry: Math.PI / 4,
      shade: 0.38,
      emissive: crystalGlow,
    })
    // 右前角红/黄/蓝三原色动态艺术风车雕塑
    const scX = wx + 0.56
    const scZ = wz + 0.42
    batch.cyl(scX, 0.10, scZ, 0.032, 0.78, '#7A7E85', { shade: 0.35 })
    const spin = time * 1.15
    const primaries = ['#D94E45', '#E9C24A', '#3772B8'] as const
    for (let i = 0; i < 3; i++) {
      const a = spin + (i * Math.PI * 2) / 3
      const bx = scX + Math.cos(a) * 0.17
      const bz = scZ + Math.sin(a) * 0.17
      batch.box(bx, 0.76 + (i - 1) * 0.06, bz, 0.20, 0.09, 0.05, primaries[i], {
        ry: -a,
        shade: 0.3,
        emissive: 0.16 + 0.16 * progress,
      })
    }
    topY = level >= 2 ? 1.38 : 1.12
  } else if (style === 'workshop') {
    // ── 3. 开发 · 黑客工坊（硅谷锻造厂） ───────────────────────────────────────
    batch.box(wx, 0.0, wz, 1.64, 0.10, 1.36, '#B9B3A8')
    // 陶红砖墙双坡主厂房
    batch.box(wx - 0.14, 0.10, wz + 0.06, 1.06, 0.62, 0.84, '#B35C44')
    batch.gable(wx - 0.14, 0.72, wz + 0.06, 1.14, 0.38, 0.92, '#454C56', { shade: 0.2 })
    // 暖光厂房窗格
    batch.box(wx - 0.14, 0.34, wz + 0.49, 0.72, 0.18, 0.04, '#F5CE7A', {
      emissive: 0.24 + 0.26 * progress,
    })
    // 侧墙深岩灰散热机柜阵列 + 6 颗状态灯按 Math.round(progress * 6) 逐颗亮绿
    batch.box(wx + 0.50, 0.10, wz + 0.14, 0.38, 0.66, 0.68, '#3B424C', { shade: 0.25 })
    const litGreenCount = Math.round(progress * 6)
    const isWorking = Boolean(node.busy) || node.stage === 'active'
    for (let i = 0; i < 6; i++) {
      const col = i % 2
      const row = Math.floor(i / 2)
      const isLitGreen = i < litGreenCount
      const isActiveSlot = !isLitGreen && isWorking && i === litGreenCount
      const blink = Math.sin(time * 4.2 + i * 1.15) > -0.15
      const ledColor = isLitGreen ? '#42D392' : isActiveSlot ? '#F2B84B' : '#334155'
      const ledEmissive = isLitGreen
        ? 0.58 + 0.10 * Math.sin(time * 3.0 + i)
        : isActiveSlot
          ? blink
            ? 0.48
            : 0.12
          : 0.05
      batch.box(
        wx + 0.70,
        0.22 + row * 0.17,
        wz - 0.04 + col * 0.26,
        0.04,
        0.065,
        0.10,
        ledColor,
        { emissive: ledEmissive },
      )
    }
    // 屋顶双咬合黄铜旋转齿轮（施工时加速反向旋转）
    if (level >= 2) {
      const gearMul = isWorking ? 1.8 : 1.0
      addRotatingGear(batch, wx - 0.34, 0.94, wz - 0.10, 0.24, time * 1.35 * gearMul, '#D8AE4E')
      addRotatingGear(batch, wx + 0.02, 0.94, wz + 0.08, 0.17, -time * 1.9 * gearMul + 0.3, '#C79B3E')
    }
    // 高耸砖砌烟囱 + 3 颗缓慢上升消散白蒸汽球
    const chX = wx + 0.46
    const chZ = wz - 0.40
    batch.cyl(chX, 0.10, chZ, 0.13, 1.38, '#9A543E')
    batch.cyl(chX, 1.48, chZ, 0.16, 0.09, '#D8AE4E', { shade: 0.35 })
    for (let i = 0; i < 3; i++) {
      const life = (time * 0.48 + i / 3) % 1
      const r = Math.sin(life * Math.PI) * 0.115
      if (r > 0.02) {
        batch.sphere(chX + Math.sin(life * 3 + i) * 0.08, 1.56 + life * 0.65, chZ - life * 0.10, r, '#CBD5E1')
      }
    }
    topY = 1.92
  } else if (style === 'tower') {
    // ── 4. 测试 · 守望灯塔（阿波罗测控塔） ────────────────────────────────────
    batch.hex(wx, 0.0, wz, 0.86, 0.16, '#C8C2B6')
    batch.cyl(wx, 0.16, wz, 0.52, 0.66, '#E6E0D4')
    batch.cyl(wx, 0.82, wz, 0.44, 0.64, '#2E5882', { shade: 0.25 })
    // 正面垂直三色质量状态灯柱（通过翠绿 / 待检琥珀 / 告警红闪）
    const isPassed = !isAlert && (node.gate?.passed === true || node.stage === 'done')
    const statusColor = isAlert ? '#E0453C' : isPassed ? '#3BA676' : '#E5BE5C'
    const statusPulse = isAlert
      ? 0.36 + 0.42 * Math.abs(Math.sin(time * 5.2))
      : isPassed
        ? 0.56
        : 0.40 + 0.08 * Math.sin(time * 2.4)
    batch.box(wx, 0.26, wz + 0.48, 0.11, 1.06, 0.08, statusColor, { emissive: statusPulse })
    // 塔顶暖白/青金玻璃观测舱
    batch.cyl(wx, 1.46, wz, 0.54, 0.10, '#D7D1C4')
    batch.cyl(wx, 1.56, wz, 0.36, 0.28, isAlert ? '#FCA5A5' : isPassed ? '#A7F3D0' : '#FFF0C4', {
      emissive: isAlert ? statusPulse * 0.8 : 0.44,
    })
    batch.cyl(wx, 1.84, wz, 0.46, 0.08, '#2E5882', { shade: 0.3 })
    // 360° 匀速巡扫双臂雷达天线 + 金色发光探头
    const radarAng = time * 1.45
    const rdx = Math.cos(radarAng)
    const rdz = Math.sin(radarAng)
    const radarRy = angleXZ(rdx, rdz)
    batch.cyl(wx, 1.92, wz, 0.05, 0.22, '#D8DEE6', { shade: 0.35 })
    batch.box(wx, 2.08, wz, 0.68, 0.06, 0.06, '#E2E7EE', { ry: radarRy, shade: 0.35 })
    batch.box(wx + rdx * 0.28, 2.04, wz + rdz * 0.28, 0.08, 0.22, 0.34, '#E8EDF2', {
      ry: radarRy,
      rz: 0.22,
      shade: 0.35,
    })
    batch.sphere(wx - rdx * 0.30, 2.07, wz - rdz * 0.30, 0.055, isAlert ? '#E0453C' : '#E5BE5C', {
      emissive: 0.58,
    })
    topY = 2.42
  } else {
    // ── 5. 项目 · 战略指挥塔（编年史要塞） ────────────────────────────────────
    batch.hex(wx, 0.0, wz, 0.94, 0.12, '#CFC8B9')
    batch.box(wx, 0.12, wz, 1.02, 0.68, 1.02, '#EAE3D5')
    // 四角对称皇紫尖顶角楼
    const corners: Array<[number, number]> = [
      [-0.50, -0.50],
      [0.50, -0.50],
      [0.50, 0.50],
      [-0.50, 0.50],
    ]
    for (const [cx, cz] of corners) {
      batch.cyl(wx + cx, 0.12, wz + cz, 0.18, 0.88, '#E3DCD0')
      batch.cone(wx + cx, 1.00, wz + cz, 0.22, 0.34, '#684592', { shade: 0.2 })
    }
    // 殿前微缩发光全息沙盘桌（亮度随整体进度渐亮）
    batch.box(wx, 0.12, wz + 0.66, 0.46, 0.16, 0.34, '#D6CFC1')
    batch.hex(wx, 0.28, wz + 0.66, 0.16, 0.05, '#7DD3FC', {
      emissive: 0.18 + 0.48 * progress + 0.08 * Math.sin(time * 2.2),
    })
    // 顶层钟楼露台 + 双环交错金色天体浑天仪（缓慢交错自转）
    batch.cyl(wx, 0.80, wz, 0.42, 0.28, '#EFE9DD')
    const armY = 1.38
    const a1 = time * 0.75
    const a2 = -time * 1.05
    const armRingEmissive = 0.16 + 0.20 * progress
    for (let i = 0; i < 8; i++) {
      const ang = a1 + (i * Math.PI) / 4
      batch.box(
        wx + Math.cos(ang) * 0.28,
        armY + Math.sin(ang) * 0.22,
        wz + Math.sin(ang) * 0.12,
        0.13,
        0.042,
        0.042,
        '#DFB958',
        { ry: -ang, rz: 0.45, shade: 0.38, emissive: armRingEmissive },
      )
      const ang2 = a2 + (i * Math.PI) / 4
      batch.box(
        wx + Math.sin(ang2) * 0.14,
        armY + Math.cos(ang2) * 0.22,
        wz + Math.cos(ang2) * 0.26,
        0.042,
        0.042,
        0.12,
        '#F0CE6E',
        { rx: ang2, shade: 0.38, emissive: armRingEmissive },
      )
    }
    batch.sphere(wx, armY - 0.05, wz, 0.08, '#7DD3FC', {
      shade: 0.35,
      emissive: 0.28 + 0.32 * progress,
    })
    // 侧塔紫金迎风大旗
    batch.cyl(wx + 0.50, 1.32, wz - 0.50, 0.025, 0.46, '#8B6538')
    batch.box(wx + 0.66, 1.56, wz - 0.50, 0.32, 0.18, 0.032, '#8B5CF6', {
      ry: Math.sin(time * 3.2) * 0.14,
      emissive: 0.24,
    })
    topY = 1.92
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

// ─── Sleek Sculpted Great People Figurines & 25 Signature Props ────────────────

type GreatPersonPropContext = {
  toWorld: (lx: number, ly: number, lz: number) => Vec3
  leftHand: Vec3
  rightHand: Vec3
  yaw: number
  rightArmSwing: number
  toolPitch: number
  accentColor: string
  time: number
  state: 'idle' | 'moving' | 'working'
}

function addGreatPersonProp(
  batch: HexBatch,
  prop: GreatPersonPropKind,
  ctx: GreatPersonPropContext,
): void {
  const { toWorld, leftHand, rightHand, yaw, rightArmSwing, toolPitch, accentColor, time, state } = ctx
  const sinY = Math.sin(yaw)
  const cosY = Math.cos(yaw)
  const activeEmissive = state === 'working' ? 0.38 : 0.24
  const floatBob = Math.sin(time * 2.6) * 0.025

  // Helper to offset along the angled right-hand tool axis
  const alongTool = (dist: number): Vec3 => [
    rightHand[0] + Math.sin(toolPitch) * dist * sinY,
    rightHand[1] + Math.cos(toolPitch) * dist,
    rightHand[2] + Math.sin(toolPitch) * dist * cosY,
  ]

  switch (prop) {
    // ── 1. 产品 (Product) ─────────────────────────────────────────────────────
    case 'iphone': {
      // Sleek metallic初代 touch-phone prototype with glowing sky-blue screen
      const p = alongTool(0.06)
      batch.box(p[0], p[1] - 0.06, p[2], 0.092, 0.165, 0.022, '#D2D8DF', {
        ry: yaw,
        rx: toolPitch - Math.PI * 0.42,
        shade: 0.36,
      })
      batch.box(p[0] + sinY * 0.012, p[1] - 0.052, p[2] + cosY * 0.012, 0.074, 0.128, 0.014, '#7CD4FF', {
        ry: yaw,
        rx: toolPitch - Math.PI * 0.42,
        emissive: activeEmissive + 0.12,
      })
      batch.sphere(p[0] + sinY * 0.014, p[1] - 0.055, p[2] + cosY * 0.014, 0.010, '#22262C')
      break
    }

    case 'wechat-bubbles': {
      // Twin emerald & crisp white chat bubbles hovering gracefully by right hand
      const b1 = toWorld(0.26, 0.64 + floatBob, 0.14)
      const b2 = toWorld(0.36, 0.54 - floatBob * 0.6, 0.22)
      batch.ellipsoid(b1[0], b1[1], b1[2], 0.115, 0.165, 0.065, '#3FB973', {
        ry: yaw,
        emissive: 0.24,
      })
      batch.cone(b1[0] - cosY * 0.06, b1[1] - 0.03, b1[2] + sinY * 0.06, 0.032, 0.06, '#3FB973', {
        ry: yaw,
        rx: Math.PI,
        rz: 0.4,
      })
      // Two tiny white dots on main bubble
      const d1 = toWorld(0.22, 0.71 + floatBob, 0.205)
      const d2 = toWorld(0.30, 0.71 + floatBob, 0.205)
      batch.sphere(d1[0], d1[1], d1[2], 0.016, '#F4FBF6', { emissive: 0.2 })
      batch.sphere(d2[0], d2[1], d2[2], 0.016, '#F4FBF6', { emissive: 0.2 })
      // Secondary pale-mint bubble
      batch.ellipsoid(b2[0], b2[1], b2[2], 0.088, 0.128, 0.052, '#E6F7EC', {
        ry: yaw,
        emissive: 0.16,
      })
      break
    }

    case 'yc-badge': {
      // Bright orange YC square badge with crisp white 'Y' monogram
      const p = alongTool(0.14)
      batch.cyl(rightHand[0], rightHand[1] - 0.04, rightHand[2], 0.014, 0.16, '#5A4A3A', {
        ry: yaw,
        rx: toolPitch * 0.35,
      })
      batch.box(p[0], p[1] - 0.02, p[2], 0.18, 0.18, 0.028, '#F26522', {
        ry: yaw,
        emissive: 0.24,
      })
      const front = (dx: number, dy: number): Vec3 => [
        p[0] + dx * cosY + 0.016 * sinY,
        p[1] + dy,
        p[2] - dx * sinY + 0.016 * cosY,
      ]
      const stem = front(0, 0.018)
      const leftArm = front(-0.028, 0.088)
      const rightArm = front(0.028, 0.088)
      batch.box(stem[0], stem[1], stem[2], 0.024, 0.072, 0.012, '#FFFFFF', { ry: yaw, emissive: 0.2 })
      batch.box(leftArm[0], leftArm[1], leftArm[2], 0.022, 0.068, 0.012, '#FFFFFF', {
        ry: yaw,
        rz: 0.52,
        emissive: 0.2,
      })
      batch.box(rightArm[0], rightArm[1], rightArm[2], 0.022, 0.068, 0.012, '#FFFFFF', {
        ry: yaw,
        rz: -0.52,
        emissive: 0.2,
      })
      break
    }

    case 'risk-compass': {
      // 4-dimensional Product Risk Compass (Value/Usability/Feasibility/Viability)
      const c = toWorld(0.22, 0.52, 0.16)
      batch.cyl(c[0], c[1], c[2], 0.125, 0.032, '#E5BE5C', { ry: yaw, shade: 0.36 })
      batch.cyl(c[0], c[1] + 0.024, c[2], 0.102, 0.016, '#232B36', { ry: yaw })
      const pipColors = ['#E5BE5C', '#4FC3F7', '#3BA676', '#E85C54'] as const
      for (let i = 0; i < 4; i++) {
        const a = (i * Math.PI) / 2
        const px = c[0] + Math.cos(a) * 0.076
        const pz = c[2] + Math.sin(a) * 0.076
        batch.sphere(px, c[1] + 0.034, pz, 0.015, pipColors[i], { emissive: 0.3 })
      }
      const needleAng = yaw + Math.sin(time * 1.8) * 0.75
      batch.box(c[0], c[1] + 0.042, c[2], 0.15, 0.012, 0.022, '#E85C54', {
        ry: needleAng,
        emissive: 0.26,
      })
      break
    }

    case 'airbnb-house': {
      // Miniature coral-roofed cozy homestay cottage held on palm
      const h = toWorld(0.24, 0.48, 0.15)
      batch.box(h[0], h[1], h[2], 0.18, 0.024, 0.16, '#D9D2C5', { ry: yaw })
      batch.box(h[0], h[1] + 0.024, h[2], 0.145, 0.115, 0.125, '#FAF6EE', { ry: yaw })
      batch.gable(h[0], h[1] + 0.139, h[2], 0.17, 0.095, 0.145, '#FF5A5F', {
        ry: yaw,
        emissive: 0.18,
      })
      batch.box(h[0] + sinY * 0.064, h[1] + 0.055, h[2] + cosY * 0.064, 0.048, 0.048, 0.014, '#FFE28A', {
        ry: yaw,
        emissive: 0.36,
      })
      batch.box(h[0] + cosY * 0.045, h[1] + 0.17, h[2] - sinY * 0.045, 0.028, 0.065, 0.028, '#D94B50', {
        ry: yaw,
      })
      break
    }

    // ── 2. 设计 (Design) ──────────────────────────────────────────────────────
    case 'metal-tablet': {
      // Anodized silver aluminum tablet in left hand + white precision stylus in right
      batch.box(leftHand[0], leftHand[1] - 0.02, leftHand[2], 0.20, 0.15, 0.016, '#DCE2E8', {
        ry: yaw + 0.22,
        rx: 0.35,
        shade: 0.38,
      })
      batch.box(leftHand[0] + sinY * 0.010, leftHand[1] - 0.008, leftHand[2] + cosY * 0.010, 0.172, 0.124, 0.012, '#F7FAFC', {
        ry: yaw + 0.22,
        rx: 0.35,
        emissive: 0.18,
      })
      batch.cyl(rightHand[0], rightHand[1] - 0.02, rightHand[2], 0.011, 0.24, '#FFFFFF', {
        ry: yaw,
        rx: toolPitch,
        shade: 0.3,
        emissive: 0.12,
      })
      break
    }

    case 'braun-grid': {
      // Dieter Rams minimalist Braun dial board (3 iconic colored knobs) + grid ruler
      batch.box(leftHand[0], leftHand[1] - 0.04, leftHand[2], 0.17, 0.21, 0.032, '#EAE6DC', {
        ry: yaw + 0.15,
      })
      const knobs: Array<[number, number, string]> = [
        [-0.042, 0.08, '#D9534F'],
        [0.0, 0.08, '#E6B84C'],
        [0.042, 0.08, '#2C3036'],
      ]
      for (const [kx, ky, kcol] of knobs) {
        const kp: Vec3 = [
          leftHand[0] + kx * cosY + 0.022 * sinY,
          leftHand[1] + ky,
          leftHand[2] - kx * sinY + 0.022 * cosY,
        ]
        batch.sphere(kp[0], kp[1], kp[2], 0.017, kcol, { shade: 0.3 })
      }
      // Minimalist metallic T-square grid ruler in right hand
      batch.box(rightHand[0], rightHand[1] - 0.04, rightHand[2], 0.034, 0.28, 0.014, '#C8CDD4', {
        ry: yaw,
        rx: toolPitch * 0.28,
        shade: 0.36,
      })
      batch.box(rightHand[0], rightHand[1] + 0.22, rightHand[2], 0.14, 0.026, 0.018, '#B2B8C0', {
        ry: yaw,
        shade: 0.36,
      })
      break
    }

    case 'norman-door': {
      // Miniature Norman Door beside feet + classic magnifying glass in right hand
      const dBase = toWorld(-0.33, 0.03, 0.08)
      batch.box(dBase[0], dBase[1], dBase[2], 0.24, 0.03, 0.12, '#CFC8BC', { ry: yaw })
      batch.box(dBase[0], dBase[1] + 0.03, dBase[2], 0.21, 0.42, 0.04, '#E8E3D8', { ry: yaw })
      batch.box(dBase[0], dBase[1] + 0.05, dBase[2], 0.15, 0.36, 0.052, '#3B79C4', { ry: yaw })
      // Brass pull handle on right side of door
      const handle = toWorld(-0.28, 0.20, 0.115)
      batch.box(handle[0], handle[1], handle[2], 0.018, 0.095, 0.028, '#E5BE5C', { ry: yaw, shade: 0.35 })
      // Magnifying glass in right hand
      batch.cyl(rightHand[0], rightHand[1] - 0.02, rightHand[2], 0.014, 0.16, '#4B3626', {
        ry: yaw,
        rx: toolPitch,
      })
      const lens = alongTool(0.20)
      batch.cyl(lens[0], lens[1] - 0.01, lens[2], 0.072, 0.022, '#E5BE5C', {
        ry: yaw,
        rx: toolPitch - Math.PI / 2,
        shade: 0.36,
      })
      batch.sphere(lens[0], lens[1] - 0.025, lens[2], 0.054, '#BCE6FA', { emissive: 0.26 })
      break
    }

    case 'figma-blocks': {
      // 5-color Figma geometric emblem + multiplayer cursor pennant
      const fColors = ['#F24E1E', '#FF7262', '#A259FF', '#1ABCFE', '#0ACF83'] as const
      const fOffsets: Array<[number, number]> = [
        [-0.032, 0.11],
        [0.032, 0.11],
        [-0.032, 0.055],
        [0.032, 0.055],
        [-0.032, 0.0],
      ]
      for (let i = 0; i < 5; i++) {
        const [ox, oy] = fOffsets[i]!
        const p = toWorld(-0.24 + ox, 0.54 + oy + floatBob, 0.16)
        batch.sphere(p[0], p[1], p[2], 0.030, fColors[i]!, { emissive: 0.24 })
      }
      // Multiplayer collaboration cursor pointer in right hand
      batch.cyl(rightHand[0], rightHand[1] - 0.06, rightHand[2], 0.013, 0.28, '#4A505C', {
        ry: yaw,
        rx: rightArmSwing * 0.25,
      })
      batch.cone(rightHand[0], rightHand[1] + 0.18, rightHand[2], 0.062, 0.145, '#A259FF', {
        ry: yaw,
        rz: -0.35,
        emissive: 0.28,
      })
      break
    }

    case 'origami-cube': {
      // Floating pure-white origami cube + minimalist black negative-space frame
      const frame = toWorld(-0.23, 0.46, 0.14)
      batch.box(frame[0], frame[1], frame[2], 0.21, 0.25, 0.022, '#1D1F23', { ry: yaw + 0.18 })
      batch.box(frame[0] + sinY * 0.008, frame[1] + 0.024, frame[2] + cosY * 0.008, 0.165, 0.20, 0.020, '#FAF8F3', {
        ry: yaw + 0.18,
        emissive: 0.14,
      })
      const cube = toWorld(0.24, 0.62 + floatBob, 0.15)
      batch.box(cube[0], cube[1], cube[2], 0.125, 0.125, 0.125, '#FAF8F4', {
        ry: time * 0.85,
        rx: 0.62,
        rz: 0.55,
        emissive: 0.16,
      })
      break
    }

    // ── 3. 开发 (Dev) ─────────────────────────────────────────────────────────
    case 'tux-git': {
      // Cute black-and-white Tux penguin beside Linus + red-gold Git branch fork in hand!
      const waddle = Math.sin(time * 2.4) * 0.07
      const tuxBase = toWorld(-0.35, 0.03, 0.10)
      // Orange webbed feet
      const lf = toWorld(-0.39, 0.03, 0.14)
      const rf = toWorld(-0.31, 0.03, 0.14)
      batch.ellipsoid(lf[0], lf[1], lf[2], 0.038, 0.032, 0.056, '#F28C28', { ry: yaw })
      batch.ellipsoid(rf[0], rf[1], rf[2], 0.038, 0.032, 0.056, '#F28C28', { ry: yaw })
      // Plump black penguin body + snowy-white belly
      batch.ellipsoid(tuxBase[0], tuxBase[1] + 0.025, tuxBase[2], 0.115, 0.28, 0.108, '#1B1F26', {
        ry: yaw,
        rz: waddle,
      })
      const belly = toWorld(-0.35, 0.06, 0.142)
      batch.ellipsoid(belly[0], belly[1], belly[2], 0.084, 0.21, 0.078, '#F8F9FA', {
        ry: yaw,
        rz: waddle,
      })
      // Cute black flippers
      const lw = toWorld(-0.46, 0.12, 0.10)
      const rw = toWorld(-0.24, 0.12, 0.10)
      batch.ellipsoid(lw[0], lw[1], lw[2], 0.028, 0.14, 0.048, '#1B1F26', { ry: yaw, rz: 0.36 + waddle })
      batch.ellipsoid(rw[0], rw[1], rw[2], 0.028, 0.14, 0.048, '#1B1F26', { ry: yaw, rz: -0.36 + waddle })
      // Round black head + eyes + bright orange beak
      const head = toWorld(-0.35, 0.275, 0.10)
      batch.sphere(head[0], head[1], head[2], 0.086, '#1B1F26')
      const eL = toWorld(-0.382, 0.355, 0.172)
      const eR = toWorld(-0.318, 0.355, 0.172)
      batch.sphere(eL[0], eL[1], eL[2], 0.021, '#FFFFFF')
      batch.sphere(eR[0], eR[1], eR[2], 0.021, '#FFFFFF')
      const pL = toWorld(-0.382, 0.360, 0.188)
      const pR = toWorld(-0.318, 0.360, 0.188)
      batch.sphere(pL[0], pL[1], pL[2], 0.010, '#14161A')
      batch.sphere(pR[0], pR[1], pR[2], 0.010, '#14161A')
      const beak = toWorld(-0.35, 0.335, 0.176)
      batch.cone(beak[0], beak[1], beak[2], 0.032, 0.068, '#F28C28', {
        ry: yaw,
        rx: Math.PI / 2,
      })

      // Red-gold Git branch fork held in Linus's right hand
      batch.cyl(rightHand[0], rightHand[1] - 0.06, rightHand[2], 0.018, 0.44, '#E5BE5C', {
        ry: yaw,
        rx: rightArmSwing * 0.24,
        shade: 0.36,
      })
      // Main branch commit node + bottom root node
      batch.sphere(rightHand[0], rightHand[1] + 0.02, rightHand[2], 0.038, '#F05032', { emissive: 0.34 })
      batch.sphere(rightHand[0], rightHand[1] + 0.36, rightHand[2], 0.042, '#F05032', { emissive: 0.36 })
      // Angled feature branch + golden-red tip node
      const branchRoot: Vec3 = [rightHand[0], rightHand[1] + 0.14, rightHand[2]]
      batch.cyl(branchRoot[0], branchRoot[1], branchRoot[2], 0.016, 0.24, '#F05032', {
        ry: yaw,
        rz: -0.58,
        emissive: 0.22,
      })
      const branchTip: Vec3 = [
        branchRoot[0] + Math.sin(0.58) * 0.23 * cosY,
        branchRoot[1] + Math.cos(0.58) * 0.23,
        branchRoot[2] - Math.sin(0.58) * 0.23 * sinY,
      ]
      batch.sphere(branchTip[0], branchTip[1] - 0.02, branchTip[2], 0.040, '#FFD466', {
        shade: 0.35,
        emissive: 0.38,
      })
      break
    }

    case 'cluster-cube': {
      // Glowing 2x2x2 blue distributed cluster cube array hovering over palm
      const c = toWorld(0.26, 0.62 + floatBob, 0.16)
      const spin = time * 1.05
      const step = 0.068
      for (let ix = -1; ix <= 1; ix += 2) {
        for (let iy = 0; iy <= 1; iy++) {
          for (let iz = -1; iz <= 1; iz += 2) {
            const rx = ix * step * 0.5
            const rz = iz * step * 0.5
            const wx = c[0] + rx * Math.cos(spin) - rz * Math.sin(spin)
            const wz = c[2] + rx * Math.sin(spin) + rz * Math.cos(spin)
            const lit = (ix + iy + iz + 4) % 2 === 0
            batch.box(wx, c[1] + iy * step, wz, 0.052, 0.052, 0.052, lit ? '#5CC8FF' : '#2C62A4', {
              ry: spin,
              emissive: lit ? 0.36 : 0.16,
            })
          }
        }
      }
      break
    }

    case 'unix-gopher': {
      // Silver Unix pipe in right hand + cute sky-blue Go Gopher beside Ken
      batch.cyl(rightHand[0], rightHand[1] - 0.08, rightHand[2], 0.032, 0.42, '#C8D0D9', {
        ry: yaw,
        rx: toolPitch * 0.35,
        shade: 0.38,
      })
      batch.cyl(rightHand[0], rightHand[1] + 0.30, rightHand[2], 0.048, 0.038, '#E0E6ED', {
        ry: yaw,
        shade: 0.38,
      })
      batch.cyl(rightHand[0], rightHand[1] - 0.08, rightHand[2], 0.048, 0.038, '#E0E6ED', {
        ry: yaw,
        shade: 0.38,
      })

      // Cute Go Gopher companion
      const g = toWorld(-0.34, 0.03, 0.11)
      batch.ellipsoid(g[0], g[1], g[2], 0.105, 0.30, 0.098, '#4FC3F7', { ry: yaw })
      // Cute round ears
      const earL = toWorld(-0.42, 0.27, 0.10)
      const earR = toWorld(-0.26, 0.27, 0.10)
      batch.sphere(earL[0], earL[1], earL[2], 0.028, '#4FC3F7')
      batch.sphere(earR[0], earR[1], earR[2], 0.028, '#4FC3F7')
      // Big friendly white eyes + dark pupils
      const geL = toWorld(-0.38, 0.22, 0.185)
      const geR = toWorld(-0.30, 0.22, 0.185)
      batch.sphere(geL[0], geL[1], geL[2], 0.028, '#FFFFFF')
      batch.sphere(geR[0], geR[1], geR[2], 0.028, '#FFFFFF')
      const gpL = toWorld(-0.38, 0.23, 0.208)
      const gpR = toWorld(-0.30, 0.23, 0.208)
      batch.sphere(gpL[0], gpL[1], gpL[2], 0.012, '#1A1E24')
      batch.sphere(gpR[0], gpR[1], gpR[2], 0.012, '#1A1E24')
      // Snout & tiny white buck teeth
      const snout = toWorld(-0.34, 0.155, 0.196)
      batch.ellipsoid(snout[0], snout[1], snout[2], 0.044, 0.044, 0.036, '#EFE2C8', { ry: yaw })
      const teeth = toWorld(-0.34, 0.125, 0.204)
      batch.box(teeth[0], teeth[1], teeth[2], 0.034, 0.032, 0.014, '#FFFFFF', { ry: yaw })
      break
    }

    case 'vr-prism': {
      // Hovering luminous 3D emerald wireframe-style octahedron prism
      const p = toWorld(0.25, 0.64 + floatBob, 0.16)
      const spin = time * 1.4
      batch.cone(p[0], p[1], p[2], 0.105, 0.145, '#42D392', {
        ry: spin,
        shade: 0.35,
        emissive: 0.36,
      })
      batch.cone(p[0], p[1], p[2], 0.105, 0.145, '#2CA872', {
        ry: spin,
        rx: Math.PI,
        shade: 0.35,
        emissive: 0.26,
      })
      batch.cyl(p[0], p[1] - 0.008, p[2], 0.125, 0.016, '#E5BE5C', {
        ry: -spin,
        shade: 0.38,
        emissive: 0.28,
      })
      break
    }

    case 'neural-orb': {
      // Luminous sapphire neural core orbited by glowing synaptic nodes
      const c = toWorld(0.25, 0.64 + floatBob, 0.16)
      batch.sphere(c[0], c[1] - 0.065, c[2], 0.072, '#78B0F0', { emissive: 0.36 })
      for (let i = 0; i < 5; i++) {
        const a = time * 1.35 + (i * Math.PI * 2) / 5
        const ox = Math.cos(a) * 0.135
        const oy = Math.sin(a * 1.5 + i) * 0.075
        const oz = Math.sin(a) * 0.135
        batch.sphere(c[0] + ox, c[1] + oy - 0.018, c[2] + oz, 0.022, i % 2 === 0 ? '#C4E4FF' : '#E5BE5C', {
          emissive: 0.44,
        })
      }
      break
    }

    // ── 4. 测试 (QA) ──────────────────────────────────────────────────────────
    case 'tdd-light': {
      // Red-Green-Blue TDD signal baton in right hand + green-check shield in left
      const p = toWorld(0.24, 0.44, 0.14)
      batch.box(p[0], p[1], p[2], 0.088, 0.26, 0.062, '#2B313B', { ry: yaw })
      const phase = Math.floor(time * 1.4) % 3
      const lights: Array<[number, string]> = [
        [0.19, '#E04F47'],
        [0.11, '#3BA676'],
        [0.03, '#4B9CE2'],
      ]
      lights.forEach(([ly, col], idx) => {
        batch.sphere(p[0] + sinY * 0.032, p[1] + ly, p[2] + cosY * 0.032, 0.026, col, {
          emissive: phase === idx ? 0.52 : 0.18,
        })
      })
      // Verification shield with emerald checkmark accent in left hand
      batch.ellipsoid(leftHand[0], leftHand[1] - 0.11, leftHand[2], 0.095, 0.22, 0.032, '#2E5580', {
        ry: yaw,
      })
      batch.box(leftHand[0] + sinY * 0.028, leftHand[1] - 0.02, leftHand[2] + cosY * 0.028, 0.095, 0.028, 0.018, '#3BA676', {
        ry: yaw,
        rz: 0.55,
        emissive: 0.34,
      })
      break
    }

    case 'testing-octopus': {
      // Cute red Testing Library Octopus companion beside Kent
      const bob = Math.sin(time * 2.8) * 0.025
      const o = toWorld(-0.34, 0.05 + bob, 0.12)
      batch.ellipsoid(o[0], o[1] + 0.06, o[2], 0.125, 0.21, 0.125, '#E85C54', {
        ry: yaw,
        emissive: 0.16,
      })
      for (let i = 0; i < 6; i++) {
        const a = yaw + (i * Math.PI) / 3
        const tx = o[0] + Math.cos(a) * 0.115
        const tz = o[2] + Math.sin(a) * 0.115
        batch.ellipsoid(tx, o[1] + 0.01, tz, 0.036, 0.085, 0.048, '#D14740', {
          ry: -a,
          rz: 0.45,
        })
      }
      const oeL = toWorld(-0.385, 0.18 + bob, 0.228)
      const oeR = toWorld(-0.295, 0.18 + bob, 0.228)
      batch.sphere(oeL[0], oeL[1], oeL[2], 0.025, '#FFFFFF')
      batch.sphere(oeR[0], oeR[1], oeR[2], 0.025, '#FFFFFF')
      const opL = toWorld(-0.385, 0.185 + bob, 0.248)
      const opR = toWorld(-0.295, 0.185 + bob, 0.248)
      batch.sphere(opL[0], opL[1], opL[2], 0.011, '#1A1C20')
      batch.sphere(opR[0], opR[1], opR[2], 0.011, '#1A1C20')
      break
    }

    case 'flamegraph': {
      // Luminous orange-red stepped Flamegraph lightboard
      const b = toWorld(0.24, 0.48, 0.15)
      batch.box(b[0], b[1], b[2], 0.24, 0.22, 0.024, '#242930', { ry: yaw })
      const tiers: Array<[number, number, string]> = [
        [0.025, 0.20, '#D94436'],
        [0.072, 0.16, '#F07832'],
        [0.118, 0.115, '#F4B042'],
        [0.164, 0.068, '#FFE07A'],
      ]
      for (const [ty, tw, col] of tiers) {
        batch.box(b[0] + sinY * 0.014, b[1] + ty, b[2] + cosY * 0.014, tw, 0.038, 0.014, col, {
          ry: yaw,
          emissive: 0.34,
        })
      }
      break
    }

    case 'honeycomb-probe': {
      // Golden hexagonal honeycomb observability probe
      batch.cyl(rightHand[0], rightHand[1] - 0.08, rightHand[2], 0.016, 0.40, '#4B3E5E', {
        ry: yaw,
        rx: rightArmSwing * 0.22,
      })
      const top: Vec3 = [rightHand[0], rightHand[1] + 0.32, rightHand[2]]
      const pulse = 0.26 + 0.14 * Math.sin(time * 2.8)
      batch.hex(top[0], top[1], top[2], 0.075, 0.045, '#E5BE5C', { ry: yaw, shade: 0.36, emissive: pulse })
      batch.hex(top[0] + cosY * 0.085, top[1] + 0.055, top[2] - sinY * 0.085, 0.058, 0.040, '#F5D678', {
        ry: yaw,
        shade: 0.36,
        emissive: pulse,
      })
      batch.hex(top[0] - cosY * 0.078, top[1] + 0.062, top[2] + sinY * 0.078, 0.054, 0.040, '#CFA340', {
        ry: yaw,
        shade: 0.36,
        emissive: pulse,
      })
      break
    }

    case 'apollo-stack': {
      // Iconic waist-high white Apollo code stack beside Margaret + gold Lunar Lander!
      const st = toWorld(-0.34, 0.03, 0.06)
      const stackTiers = 5
      for (let i = 0; i < stackTiers; i++) {
        const jitterX = (i % 2 === 0 ? 1 : -1) * 0.012
        const jitterRy = yaw + (i % 2 === 0 ? 0.08 : -0.07)
        const ty = st[1] + i * 0.13
        batch.box(st[0] + jitterX * cosY, ty, st[2] - jitterX * sinY, 0.19, 0.115, 0.15, i % 2 === 0 ? '#F5F2EA' : '#EBE6DA', {
          ry: jitterRy,
        })
        // Thin dark binder spine stripe
        batch.box(st[0] + jitterX * cosY, ty + 0.045, st[2] - jitterX * sinY, 0.196, 0.018, 0.154, '#4B5B70', {
          ry: jitterRy,
        })
      }

      // Miniature gold Lunar Lander hovering gracefully above right hand
      const lm = toWorld(0.26, 0.62 + floatBob, 0.14)
      // Gold foil octagonal descent stage
      batch.hex(lm[0], lm[1], lm[2], 0.095, 0.068, '#E5BE5C', { ry: time * 0.5, shade: 0.38, emissive: 0.24 })
      // Silver-white ascent cabin
      batch.box(lm[0], lm[1] + 0.068, lm[2], 0.105, 0.078, 0.095, '#E2E7EE', { ry: time * 0.5, shade: 0.35 })
      // Tiny dark cockpit window
      batch.box(lm[0] + sinY * 0.048, lm[1] + 0.095, lm[2] + cosY * 0.048, 0.045, 0.028, 0.014, '#243242', {
        ry: yaw,
      })
      // 4 angled gold landing legs
      for (let i = 0; i < 4; i++) {
        const a = time * 0.5 + (i * Math.PI) / 2 + Math.PI / 4
        batch.cyl(lm[0] + Math.cos(a) * 0.095, lm[1] - 0.055, lm[2] + Math.sin(a) * 0.095, 0.010, 0.095, '#CFA340', {
          rx: Math.sin(a) * 0.42,
          rz: -Math.cos(a) * 0.42,
          shade: 0.35,
        })
      }
      break
    }

    // ── 5. 项目 (Project) ─────────────────────────────────────────────────────
    case 'kanban-timer': {
      // 3-column colorful Kanban board in left hand + brass sprint timer in right
      const kb = toWorld(-0.23, 0.46, 0.15)
      batch.box(kb[0], kb[1], kb[2], 0.24, 0.20, 0.022, '#F2EFE6', { ry: yaw + 0.16 })
      const colColors = ['#5B8EC9', '#E5BE5C', '#3BA676'] as const
      for (let c = 0; c < 3; c++) {
        const cx = (c - 1) * 0.068
        for (let r = 0; r < 2; r++) {
          const card: Vec3 = [
            kb[0] + cx * cosY + 0.014 * sinY,
            kb[1] + 0.045 + r * 0.072,
            kb[2] - cx * sinY + 0.014 * cosY,
          ]
          batch.box(card[0], card[1], card[2], 0.048, 0.048, 0.012, colColors[c]!, {
            ry: yaw + 0.16,
            emissive: 0.16,
          })
        }
      }
      // Brass Sprint stopwatch in right hand
      const tm = toWorld(0.24, 0.52, 0.15)
      batch.cyl(tm[0], tm[1], tm[2], 0.088, 0.032, '#DFB958', { ry: yaw, rx: Math.PI / 2, shade: 0.36 })
      batch.cyl(tm[0] + sinY * 0.016, tm[1], tm[2] + cosY * 0.016, 0.068, 0.022, '#FAF7EF', {
        ry: yaw,
        rx: Math.PI / 2,
      })
      batch.box(tm[0] + sinY * 0.028, tm[1], tm[2] + cosY * 0.028, 0.056, 0.014, 0.014, '#C83E35', {
        ry: yaw,
        rz: -time * 2.2,
      })
      break
    }

    case 'wip-valve': {
      // Industrial pull-card slot board in left hand + red-gold WIP flow valve in right
      const sb = toWorld(-0.23, 0.46, 0.15)
      batch.box(sb[0], sb[1], sb[2], 0.20, 0.21, 0.024, '#324254', { ry: yaw + 0.16 })
      for (let i = 0; i < 3; i++) {
        batch.box(sb[0] + sinY * 0.014, sb[1] + 0.032 + i * 0.056, sb[2] + cosY * 0.014, 0.15, 0.032, 0.014, i === 1 ? '#E5BE5C' : '#F4EFE2', {
          ry: yaw + 0.16,
        })
      }
      // Circular red-gold WIP flow handwheel valve
      const v = toWorld(0.25, 0.54, 0.16)
      const spin = time * 1.1
      batch.cyl(v[0], v[1], v[2], 0.095, 0.024, '#D9534F', { ry: yaw, rx: Math.PI / 2, shade: 0.3 })
      batch.cyl(v[0], v[1], v[2], 0.032, 0.042, '#E5BE5C', { ry: yaw, rx: Math.PI / 2, shade: 0.36 })
      batch.box(v[0], v[1], v[2], 0.165, 0.020, 0.026, '#E5BE5C', { ry: yaw, rz: spin, shade: 0.35 })
      batch.box(v[0], v[1], v[2], 0.165, 0.020, 0.026, '#E5BE5C', {
        ry: yaw,
        rz: spin + Math.PI / 2,
        shade: 0.35,
      })
      break
    }

    case 'hourglass-book': {
      // Classical brass hourglass in right hand + crimson 'Mythical Man-Month' book in left
      const hg = toWorld(0.24, 0.46, 0.15)
      batch.cyl(hg[0], hg[1], hg[2], 0.072, 0.020, '#C89E48', { shade: 0.36 })
      batch.cyl(hg[0], hg[1] + 0.21, hg[2], 0.072, 0.020, '#C89E48', { shade: 0.36 })
      batch.cone(hg[0], hg[1] + 0.02, hg[2], 0.054, 0.098, '#F2D694', { emissive: 0.16 })
      batch.cone(hg[0], hg[1] + 0.21, hg[2], 0.054, 0.098, '#E6C275', { rx: Math.PI, emissive: 0.16 })
      // Crimson hardcover book in left hand
      batch.box(leftHand[0], leftHand[1] - 0.028, leftHand[2], 0.17, 0.046, 0.135, '#B83A32', { ry: yaw })
      batch.box(leftHand[0], leftHand[1] - 0.008, leftHand[2], 0.15, 0.024, 0.115, '#F5ECD6', { ry: yaw })
      batch.box(leftHand[0] - cosY * 0.082, leftHand[1] - 0.028, leftHand[2] + sinY * 0.082, 0.016, 0.048, 0.138, '#E5BE5C', {
        ry: yaw,
        shade: 0.35,
      })
      break
    }

    case 'velocity-dial': {
      // Engineering velocity dial in right hand + glowing node-topology plate in left
      const d = toWorld(0.24, 0.52, 0.15)
      batch.cyl(d[0], d[1], d[2], 0.105, 0.028, '#223044', { ry: yaw, rx: Math.PI / 2 })
      batch.cyl(d[0] + sinY * 0.012, d[1], d[2] + cosY * 0.012, 0.084, 0.020, '#7DD3FC', {
        ry: yaw,
        rx: Math.PI / 2,
        emissive: 0.28,
      })
      const sweep = -0.6 + Math.sin(time * 1.9) * 0.85
      batch.box(d[0] + sinY * 0.026, d[1], d[2] + cosY * 0.026, 0.078, 0.016, 0.014, '#E5BE5C', {
        ry: yaw,
        rz: sweep,
        emissive: 0.34,
      })
      // Mini topology plate in left hand
      batch.box(leftHand[0], leftHand[1] - 0.02, leftHand[2], 0.16, 0.026, 0.13, '#2B3A4E', { ry: yaw })
      batch.sphere(leftHand[0] - cosY * 0.04, leftHand[1] + 0.004, leftHand[2] + sinY * 0.04, 0.018, '#7DD3FC', {
        emissive: 0.36,
      })
      batch.sphere(leftHand[0] + cosY * 0.04, leftHand[1] + 0.004, leftHand[2] - sinY * 0.04, 0.018, '#E5BE5C', {
        emissive: 0.36,
      })
      break
    }

    case 'chronicle-quill': {
      // Ivory-and-gold calligraphy quill in right hand + forest-green chronicle notebook & wax seal in left
      batch.cone(rightHand[0], rightHand[1], rightHand[2], 0.026, 0.28, '#F7F3E8', {
        ry: yaw,
        rx: toolPitch,
      })
      batch.cone(rightHand[0], rightHand[1] - 0.03, rightHand[2], 0.014, 0.06, '#E5BE5C', {
        ry: yaw,
        rx: toolPitch + Math.PI,
        shade: 0.36,
      })
      batch.box(leftHand[0], leftHand[1] - 0.028, leftHand[2], 0.18, 0.044, 0.14, '#2F644C', { ry: yaw })
      batch.box(leftHand[0], leftHand[1] - 0.006, leftHand[2], 0.158, 0.022, 0.118, '#F5ECD6', { ry: yaw })
      batch.cyl(leftHand[0] + cosY * 0.04, leftHand[1] + 0.014, leftHand[2] - sinY * 0.04, 0.024, 0.016, accentColor, {
        shade: 0.35,
      })
      break
    }

    default: {
      const _exhaustive: never = prop
      void _exhaustive
      break
    }
  }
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
    personaId?: string
  },
): void {
  const persona = resolveGreatPerson(opts.personaId, role)
  const vis = persona.visual
  const cosY = Math.cos(opts.yaw)
  const sinY = Math.sin(opts.yaw)

  // Local-to-world transform: local +Z is character forward, +X is character right, +Y is up
  const toWorld = (lx: number, ly: number, lz: number): Vec3 => [
    x + lx * cosY + lz * sinY,
    y + ly,
    z - lx * sinY + lz * cosY,
  ]

  // Smooth continuous animations
  const walkCycle = opts.time * 7.4 + opts.phaseOffset * 6.28
  const idleBreath = Math.sin(opts.time * 2.2 + opts.phaseOffset * 5) * 0.012
  const strike = renovationStrikeBeat(opts.time, opts.phaseOffset)

  const stride = opts.state === 'moving' ? Math.sin(walkCycle) * 0.44 : 0
  const walkBounce = opts.state === 'moving' ? Math.abs(Math.sin(walkCycle)) * 0.045 : 0
  const torsoLean =
    opts.state === 'working'
      ? 0.12 + Math.max(0, -strike.armSwing) * 0.22
      : opts.state === 'moving'
        ? 0.08
        : 0
  const bodyY = walkBounce + idleBreath

  // 1. Sleek tabletop plinth + accent ring + warm gold selection halo
  if (opts.selected) {
    batch.cyl(x, y + 0.008, z, 0.40, 0.026, '#ECC96E', { shade: 0.35, emissive: 0.36 })
  }
  batch.cyl(x, y, z, 0.25, 0.028, '#4E4337', { shade: 0.25 })
  batch.cyl(x, y + 0.024, z, 0.22, 0.014, vis.accentColor, { shade: 0.34 })

  // 2. Sculpted Tapered Legs & Shoes (smooth non-LEGO organic silhouette)
  const drawLeg = (side: -1 | 1, swing: number) => {
    const hip = toWorld(side * 0.062, 0.41 + bodyY, 0)
    const legLen = 0.35
    const legPitch = Math.PI - swing * 0.62
    batch.cyl(hip[0], hip[1], hip[2], 0.050, legLen, vis.pantsColor, {
      ry: opts.yaw,
      rx: legPitch,
    })
    const fz = Math.sin(swing * 0.62) * 0.16
    const fy = Math.max(0.032, 0.036 + Math.max(0, Math.sin(swing)) * 0.035)
    const fp = toWorld(side * 0.062, fy, fz + 0.018)
    batch.ellipsoid(fp[0], fp[1], fp[2], 0.046, 0.064, 0.072, '#2B2725', { ry: opts.yaw })
  }
  drawLeg(-1, stride)
  drawLeg(1, -stride)

  // Smooth pelvis blend between legs & waist
  const hipBlend = toWorld(0, 0.35 + bodyY, 0)
  batch.ellipsoid(hipBlend[0], hipBlend[1], hipBlend[2], 0.122, 0.135, 0.096, vis.pantsColor, {
    ry: opts.yaw,
  })

  // 3. Sculpted Tapered Upper Torso (ellipsoid silhouette — zero boxy LEGO chest!)
  const chestPos = toWorld(0, 0.41 + bodyY, torsoLean * 0.04)
  batch.ellipsoid(chestPos[0], chestPos[1], chestPos[2], 0.146, 0.41, 0.114, vis.topColor, {
    ry: opts.yaw,
    rx: torsoLean,
  })
  // Subtle waist belt + accent clasp
  const beltPos = toWorld(0, 0.43 + bodyY, torsoLean * 0.03)
  batch.cyl(beltPos[0], beltPos[1], beltPos[2], 0.120, 0.032, '#282522', {
    ry: opts.yaw,
    rx: torsoLean,
  })
  const claspPos = toWorld(0, 0.436 + bodyY, 0.114 + torsoLean * 0.03)
  batch.box(claspPos[0], claspPos[1], claspPos[2], 0.046, 0.024, 0.016, vis.accentColor, {
    ry: opts.yaw,
    shade: 0.35,
  })
  // Refined collar & subtle chest accent badge
  const collarPos = toWorld(0, 0.77 + bodyY, torsoLean * 0.08)
  batch.cyl(collarPos[0], collarPos[1], collarPos[2], 0.066, 0.052, vis.topColor, {
    ry: opts.yaw,
    rx: torsoLean,
  })
  const lapelPos = toWorld(-0.056, 0.66 + bodyY, 0.108 + torsoLean * 0.07)
  batch.sphere(lapelPos[0], lapelPos[1], lapelPos[2], 0.018, vis.accentColor, {
    shade: 0.35,
    emissive: 0.16,
  })

  // Hoodie draped back collar & drawstrings when hairStyle === 'hood'
  if (vis.hairStyle === 'hood') {
    const hoodBack = toWorld(0, 0.72 + bodyY, -0.075 + torsoLean * 0.08)
    batch.ellipsoid(hoodBack[0], hoodBack[1], hoodBack[2], 0.145, 0.14, 0.115, vis.topColor, {
      ry: opts.yaw,
      rx: torsoLean,
    })
    for (const side of [-1, 1] as const) {
      const ds = toWorld(side * 0.036, 0.63 + bodyY, 0.112 + torsoLean * 0.07)
      batch.cyl(ds[0], ds[1], ds[2], 0.008, 0.12, '#ECE8DF', { ry: opts.yaw, rx: torsoLean })
    }
  }

  // 4. Sculpted Oval Head, Hair, Glasses, Beard & Headgear (~1.26–1.30 total height)
  const neckPos = toWorld(0, 0.79 + bodyY, torsoLean * 0.09)
  batch.cyl(neckPos[0], neckPos[1], neckPos[2], 0.044, 0.065, '#E9C49E')

  const headBaseY = 0.83 + bodyY
  const headPos = toWorld(0, headBaseY, torsoLean * 0.10)
  batch.ellipsoid(headPos[0], headPos[1], headPos[2], 0.126, 0.275, 0.126, '#F0CCA8')

  // Subtle dark eyes (skipped when covered by VR headset visor)
  if (vis.hairStyle !== 'vr') {
    for (const side of [-1, 1] as const) {
      const eye = toWorld(side * 0.042, headBaseY + 0.135, 0.112 + torsoLean * 0.10)
      batch.sphere(eye[0], eye[1], eye[2], 0.015, '#2A221D')
    }
  }

  // Optional refined glasses
  if (vis.glasses && vis.hairStyle !== 'vr') {
    for (const side of [-1, 1] as const) {
      const rim = toWorld(side * 0.046, headBaseY + 0.135, 0.120 + torsoLean * 0.10)
      batch.cyl(rim[0], rim[1], rim[2], 0.030, 0.014, '#24272E', {
        ry: opts.yaw,
        rx: Math.PI / 2,
        shade: 0.35,
      })
      const lens = toWorld(side * 0.046, headBaseY + 0.135, 0.124 + torsoLean * 0.10)
      batch.cyl(lens[0], lens[1], lens[2], 0.022, 0.008, '#DCEBF7', {
        ry: opts.yaw,
        rx: Math.PI / 2,
        emissive: 0.14,
      })
    }
    const bridge = toWorld(0, headBaseY + 0.146, 0.122 + torsoLean * 0.10)
    batch.box(bridge[0], bridge[1], bridge[2], 0.036, 0.010, 0.010, '#24272E', { ry: opts.yaw })
  }

  // Optional sculpted beard (e.g. Ken Thompson)
  if (vis.beard) {
    const beard = toWorld(0, headBaseY - 0.012, 0.050 + torsoLean * 0.10)
    batch.ellipsoid(beard[0], beard[1], beard[2], 0.112, 0.132, 0.095, vis.hairColor, {
      ry: opts.yaw,
    })
    const stache = toWorld(0, headBaseY + 0.088, 0.116 + torsoLean * 0.10)
    batch.ellipsoid(stache[0], stache[1], stache[2], 0.056, 0.028, 0.028, vis.hairColor, {
      ry: opts.yaw,
    })
  }

  // Sculpted hair / headgear per persona visual.hairStyle
  const crownY = headBaseY + 0.148
  if (vis.hairStyle === 'bald') {
    // Sleek sculpted dome (Jony Ive) — subtle soft side shadow contour
    const sideBack = toWorld(0, headBaseY + 0.12, -0.028 + torsoLean * 0.10)
    batch.ellipsoid(sideBack[0], sideBack[1], sideBack[2], 0.124, 0.115, 0.108, '#E6C09A', {
      ry: opts.yaw,
    })
  } else if (vis.hairStyle === 'short' || vis.hairStyle === 'hood') {
    const hairCrown = toWorld(0, crownY, -0.016 + torsoLean * 0.10)
    batch.ellipsoid(hairCrown[0], hairCrown[1], hairCrown[2], 0.132, 0.142, 0.132, vis.hairColor, {
      ry: opts.yaw,
    })
    const hairBack = toWorld(0, headBaseY + 0.095, -0.048 + torsoLean * 0.10)
    batch.ellipsoid(hairBack[0], hairBack[1], hairBack[2], 0.126, 0.145, 0.095, vis.hairColor, {
      ry: opts.yaw,
    })
  } else if (vis.hairStyle === 'silver') {
    // Distinguished swept-back silver hair
    const hairCrown = toWorld(0, crownY - 0.004, -0.018 + torsoLean * 0.10)
    batch.ellipsoid(hairCrown[0], hairCrown[1], hairCrown[2], 0.136, 0.152, 0.138, vis.hairColor, {
      ry: opts.yaw,
      shade: 0.15,
    })
    const hairBack = toWorld(0, headBaseY + 0.092, -0.052 + torsoLean * 0.10)
    batch.ellipsoid(hairBack[0], hairBack[1], hairBack[2], 0.130, 0.150, 0.100, vis.hairColor, {
      ry: opts.yaw,
      shade: 0.15,
    })
  } else if (vis.hairStyle === 'cap') {
    // Lean industrial workshop cap with visor brim & accent badge
    const capDome = toWorld(0, headBaseY + 0.185, -0.006 + torsoLean * 0.10)
    batch.ellipsoid(capDome[0], capDome[1], capDome[2], 0.142, 0.118, 0.145, vis.topColor, {
      ry: opts.yaw,
    })
    const brim = toWorld(0, headBaseY + 0.195, 0.088 + torsoLean * 0.10)
    batch.ellipsoid(brim[0], brim[1], brim[2], 0.122, 0.026, 0.092, '#1E2D40', { ry: opts.yaw })
    const badge = toWorld(0, headBaseY + 0.228, 0.132 + torsoLean * 0.10)
    batch.sphere(badge[0], badge[1], badge[2], 0.020, vis.accentColor, { shade: 0.35 })
  } else if (vis.hairStyle === 'vr') {
    // Short hair + futuristic VR headset visor with glowing accent strip
    const hairCrown = toWorld(0, crownY, -0.016 + torsoLean * 0.10)
    batch.ellipsoid(hairCrown[0], hairCrown[1], hairCrown[2], 0.132, 0.142, 0.132, vis.hairColor, {
      ry: opts.yaw,
    })
    const strap = toWorld(0, headBaseY + 0.142, torsoLean * 0.10)
    batch.cyl(strap[0], strap[1], strap[2], 0.134, 0.044, '#242830', { ry: opts.yaw })
    const visor = toWorld(0, headBaseY + 0.122, 0.098 + torsoLean * 0.10)
    batch.box(visor[0], visor[1], visor[2], 0.195, 0.088, 0.092, '#1E222A', {
      ry: opts.yaw,
      shade: 0.3,
    })
    const strip = toWorld(0, headBaseY + 0.152, 0.146 + torsoLean * 0.10)
    batch.box(strip[0], strip[1], strip[2], 0.156, 0.024, 0.014, vis.accentColor, {
      ry: opts.yaw,
      emissive: 0.42,
    })
  }

  // 5. Slender Tapered Arms + Signature Great Person Prop
  const rightArmSwing =
    opts.state === 'working'
      ? strike.armSwing
      : opts.state === 'moving'
        ? stride * 0.78
        : Math.sin(opts.time * 1.8 + opts.phaseOffset * 3) * 0.05
  const leftArmSwing =
    opts.state === 'working'
      ? 0.38
      : opts.state === 'moving'
        ? -stride * 0.78
        : -Math.sin(opts.time * 1.8 + opts.phaseOffset * 3) * 0.05

  const drawSlenderArm = (side: -1 | 1, swing: number): Vec3 => {
    const sh = toWorld(side * 0.144, 0.73 + bodyY, torsoLean * 0.07)
    const armLen = 0.25
    const rx = Math.PI - swing
    batch.cyl(sh[0], sh[1], sh[2], 0.034, armLen, vis.topColor, { ry: opts.yaw, rx })
    const dy = -Math.cos(swing) * armLen
    const dz = Math.sin(swing) * armLen
    const handPos: Vec3 = [sh[0] + dz * sinY, sh[1] + dy, sh[2] + dz * cosY]
    batch.sphere(handPos[0], handPos[1] - 0.032, handPos[2], 0.033, '#F0CCA8')
    return handPos
  }

  const leftHand = drawSlenderArm(-1, leftArmSwing)
  const rightHand = drawSlenderArm(1, rightArmSwing)
  const toolPitch = Math.PI * 0.5 - rightArmSwing

  addGreatPersonProp(batch, vis.prop, {
    toWorld,
    leftHand,
    rightHand,
    yaw: opts.yaw,
    rightArmSwing,
    toolPitch,
    accentColor: vis.accentColor,
    time: opts.time,
    state: opts.state,
  })
}

// ─── Dynamic Scene Builder ─────────────────────────────────────────────────────

/** Tracks one-shot walk start time per unit+path so moving Agents walk once and stop cleanly at destination. */
const unitWalkTracker = new Map<string, { pathKey: string; startTime: number }>()

export function buildCivDynamicScene(
  batch: HexBatch,
  snapshot: CivWorldSnapshot,
  opts: {
    selectedHexKey: string
    hoveredHexKey: string
    selectedUnitId?: string
    dragPreviewHexKey?: string
    dispatchPreviewPath?: HexCoord[]
    celebrations?: ReadonlyMap<string, number>
    showRelations: boolean
    viewFilter?: CivViewFilter
    time: number
  },
): BuildCivSceneResult {
  batch.clear()

  const viewFilter: CivViewFilter = opts.viewFilter ?? 'default'
  const tileByKey = new Map<string, CivHexTile>()
  const tileByNodeId = new Map<string, CivHexTile>()
  const nodeById = new Map<string, RdNode>()
  const anchorMap = new Map<string, Vec3>()
  const labels: SceneLabel[] = []

  // Track which nodes & tiles currently have an active unit working/dispatched to them
  const activeUnitNodeRole = new Map<string, CivUnitRole>()
  const activeUnitTileRole = new Map<string, CivUnitRole>()
  const renovatingTileKeys = new Set<string>()
  const loadHighlightKeys = new Set<string>()
  for (const unit of snapshot.units) {
    if (unit.state === 'working' || unit.state === 'moving') {
      const uKey = hexKey(unit.coord)
      if (unit.targetNodeId) activeUnitNodeRole.set(unit.targetNodeId, unit.role)
      activeUnitTileRole.set(uKey, unit.role)
      loadHighlightKeys.add(uKey)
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

  // 1. Node Landmarks (No forced Capital keep — pure freeform pioneering!)
  for (const tile of snapshot.tiles) {
    if (!isLandTile(tile)) continue
    const key = hexKey(tile.coord)
    const [wx, wz] = axialToWorld(tile.coord)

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
    const workingRole =
      activeUnitNodeRole.get(node.id) ??
      activeUnitTileRole.get(key) ??
      (node.buildingStyle ? BUILDING_STYLE_ROLE[node.buildingStyle] : undefined)
    const isRenovating =
      node.stage !== 'done' &&
      (activeUnitNodeRole.has(node.id) ||
        activeUnitTileRole.has(key) ||
        Boolean(node.busy) ||
        (node.kind === 'work_item' && node.stage === 'active'))

    if (isRenovating) {
      renovatingTileKeys.add(key)
      const footprintR =
        node.buildingStyle === 'academy' || node.buildingStyle === 'fortress' || node.buildingStyle === 'workshop'
          ? 0.86
          : node.kind === 'milestone'
            ? 0.82
            : 0.68
      addBuildingRenovationEffects(
        batch,
        wx,
        wz,
        footprintR,
        topY,
        opts.time,
        hashCoord(tile.coord),
        node.kind !== 'milestone',
        workingRole,
      )
      topY = Math.max(topY, 1.65)
    }

    // 3D View Filter: 'alerts' highlights blocked / failed / alert tiles with crimson pulse rings
    const isNodeAlert =
      node.stage === 'blocked' ||
      Boolean(node.fused) ||
      (node.kind === 'incident' && node.stage !== 'done') ||
      node.gate?.passed === false
    if (viewFilter === 'alerts' && isNodeAlert) {
      const alertPulse = 0.42 + 0.30 * Math.abs(Math.sin(opts.time * 4.2 + hashCoord(tile.coord) * 4))
      addHexHighlightRing(batch, wx, wz, 0.064, '#E0453C', 0.115, alertPulse, 0.35)
    }
    if (
      viewFilter === 'load' &&
      (node.busy || node.stage === 'active' || activeUnitNodeRole.has(node.id) || activeUnitTileRole.has(key))
    ) {
      loadHighlightKeys.add(key)
    }

    // Completion celebration sparkles when a node just finished!
    const celebStart = opts.celebrations?.get(node.id)
    if (celebStart !== undefined) {
      const age = opts.time - celebStart
      if (age >= 0 && age <= 2.4) {
        addCompletionCelebrationVfx(batch, wx, wz, age, topY)
      }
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
    if (viewFilter === 'alerts' && isNodeAlert) priority = 'high'
    if (viewFilter === 'load' && loadHighlightKeys.has(key)) priority = 'high'

    // Explicit 5-profession prefix on building labels (preserving exact '阻塞' badge when blocked)
    if (node.buildingStyle && node.stage !== 'blocked') {
      const profLabel = WONDER_BUILDING_META[node.buildingStyle]?.professionLabel
      if (profLabel) {
        badge = badge ? `${profLabel} · ${badge}` : profLabel
      }
    }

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

  // 2a. 3D View Filter 'load': bright cyan-gold activity rings for active running Agents & busy/active buildings
  if (viewFilter === 'load' && loadHighlightKeys.size > 0) {
    const loadPulse = 0.44 + 0.22 * (0.5 + 0.5 * Math.sin(opts.time * 3.6))
    for (const lKey of loadHighlightKeys) {
      const lCoord = tileByKey.get(lKey)?.coord ?? parseHexKeyCoord(lKey)
      if (!lCoord) continue
      const [lx, lz] = axialToWorld(lCoord)
      const lTile = tileByKey.get(lKey)
      const ringY = lTile && isLandTile(lTile) ? 0.064 : -0.085
      const ringColor = activeUnitTileRole.has(lKey) ? '#FCD34D' : '#67E8F9'
      addHexHighlightRing(batch, lx, lz, ringY, ringColor, 0.115, loadPulse, 0.35)
    }
  }

  // 2. Freeform Selected, Hovered & Drag-Preview Hex Highlight Frames (Night Mode theme + 5-tag accents!)
  if (opts.hoveredHexKey && opts.hoveredHexKey !== opts.selectedHexKey && opts.hoveredHexKey !== opts.dragPreviewHexKey) {
    const hovCoord = parseHexKeyCoord(opts.hoveredHexKey)
    if (hovCoord) {
      const [hx, hz] = axialToWorld(hovCoord)
      const hovTile = tileByKey.get(opts.hoveredHexKey)
      const ringY = hovTile && isLandTile(hovTile) ? 0.052 : -0.10
      addHexHighlightRing(batch, hx, hz, ringY, '#60A5FA', 0.082, 0.36, 0.35)
    }
  }
  if (opts.selectedHexKey) {
    const selCoord = parseHexKeyCoord(opts.selectedHexKey)
    if (selCoord) {
      const [sx, sz] = axialToWorld(selCoord)
      const selTile = tileByKey.get(opts.selectedHexKey)
      const selNode = selTile?.nodeId ? nodeById.get(selTile.nodeId) : undefined
      const selColor = selNode ? resolveNodeTagNightPalette(selNode).accent : '#E5BE5C'
      const ringY = selTile && isLandTile(selTile) ? 0.060 : -0.09
      addHexHighlightRing(batch, sx, sz, ringY, selColor, 0.108, 0.48, 0.35)
    }
  }
  if (opts.dragPreviewHexKey) {
    const dragCoord = parseHexKeyCoord(opts.dragPreviewHexKey)
    if (dragCoord) {
      const [dx, dz] = axialToWorld(dragCoord)
      const dragTile = tileByKey.get(opts.dragPreviewHexKey)
      const ringY = dragTile && isLandTile(dragTile) ? 0.068 : -0.08
      addHexHighlightRing(batch, dx, dz, ringY, '#6CE0A4', 0.125, 0.36, 0.35)
    }
  }
  if (opts.dispatchPreviewPath && opts.dispatchPreviewPath.length >= 2) {
    addWhiteDottedPath(batch, opts.dispatchPreviewPath)
  }

  // 3. Dashed Relation Arcs (blocks crimson arrows, contributes_to golden arcs, verified_by cyan links)
  const selectedTile = opts.selectedHexKey ? tileByKey.get(opts.selectedHexKey) : undefined
  const selectedNodeId = selectedTile?.nodeId
  const activeWonderId = snapshot.metrics.activeWonder?.milestoneId
  const isPipelineFilter = viewFilter === 'pipeline'
  const isAlertsFilter = viewFilter === 'alerts'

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
      if (!isAlertsFilter && !isPipelineFilter && !unresolved && !opts.showRelations && !touchesSelected) continue
      addDashedArc(batch, fromXZ, toXZ, '#E0453C', {
        peakY: 0.56,
        startY: 0.36,
        endY: 0.34,
        segments: 7,
        dashLen: 0.34,
        thickness: isAlertsFilter || isPipelineFilter ? 0.082 : 0.072,
        arrow: true,
        emissive: isAlertsFilter || isPipelineFilter ? 0.58 : 0.26,
      })
    } else if (edge.kind === 'contributes_to') {
      const isWonderFeed = Boolean(activeWonderId && edge.toId === activeWonderId)
      if (!isPipelineFilter && !opts.showRelations && !touchesSelected && !isWonderFeed) continue
      addDashedArc(batch, fromXZ, toXZ, '#F2C652', {
        peakY: 1.05,
        startY: 0.45,
        endY: 0.65,
        segments: 8,
        dashLen: 0.24,
        thickness: isPipelineFilter ? 0.064 : 0.052,
        arrow: isPipelineFilter,
        shade: 0.35,
        emissive: isPipelineFilter ? 0.54 : touchesSelected ? 0.30 : 0.16,
      })
    } else if (edge.kind === 'verified_by') {
      if (!isPipelineFilter && !opts.showRelations && !touchesSelected) continue
      addDashedArc(batch, fromXZ, toXZ, '#38BDF8', {
        peakY: 0.88,
        startY: 0.42,
        endY: 0.52,
        segments: 7,
        dashLen: 0.24,
        thickness: isPipelineFilter ? 0.062 : 0.052,
        arrow: isPipelineFilter,
        emissive: isPipelineFilter ? 0.52 : 0.22,
      })
    } else if (edge.kind === 'triggered_by') {
      if (!isPipelineFilter && !isAlertsFilter && !opts.showRelations && !touchesSelected) continue
      addDashedArc(batch, fromXZ, toXZ, '#F59E0B', {
        peakY: 0.72,
        startY: 0.42,
        endY: 0.42,
        segments: 6,
        dashLen: 0.24,
        thickness: isPipelineFilter || isAlertsFilter ? 0.062 : 0.054,
        arrow: true,
        emissive: isPipelineFilter || isAlertsFilter ? 0.50 : 0.20,
      })
    }
  }

  // 4. Stylized Articulated Agent Characters + Dotted Paths (walk ONCE smoothly to destination & stop!)
  const tileUnitCounts = new Map<string, number>()
  const activeUnitIds = new Set<string>()

  snapshot.units.forEach((unit, idx) => {
    activeUnitIds.add(unit.unitId)
    const isUnitSelected = Boolean(opts.selectedUnitId && opts.selectedUnitId === unit.unitId)

    let ux: number
    let uz: number
    let yaw = Math.PI * 0.12 + Math.sin(opts.time * 0.7 + idx * 1.9) * 0.14
    let isActivelyWalking = false
    let walkDestCoord = unit.coord

    if (unit.state === 'moving' && unit.path.length >= 2) {
      const pathKey = unit.path.map(hexKey).join('>')
      let tracked = unitWalkTracker.get(unit.unitId)
      if (!tracked || tracked.pathKey !== pathKey || opts.time < tracked.startTime) {
        tracked = { pathKey, startTime: opts.time }
        unitWalkTracker.set(unit.unitId, tracked)
      }
      const totalSegs = unit.path.length - 1
      const duration = Math.max(0.75, totalSegs * 0.55)
      const progress = Math.min(1, Math.max(0, (opts.time - tracked.startTime) / duration))
      walkDestCoord = unit.path[totalSegs]

      if (progress < 1) {
        isActivelyWalking = true
        const t = progress * progress * (3 - 2 * progress)
        const scaled = t * totalSegs
        const segIdx = Math.min(totalSegs - 1, Math.floor(scaled))
        const frac = scaled - segIdx
        const [x0, z0] = axialToWorld(unit.path[segIdx])
        const [x1, z1] = axialToWorld(unit.path[segIdx + 1])
        ux = x0 + (x1 - x0) * frac
        uz = z0 + (z1 - z0) * frac
        yaw = Math.atan2(x1 - x0, z1 - z0)
      } else {
        ux = 0
        uz = 0
      }
    } else {
      unitWalkTracker.delete(unit.unitId)
      ux = 0
      uz = 0
    }

    if (unit.path.length >= 2 && (isActivelyWalking || isUnitSelected)) {
      addWhiteDottedPath(batch, unit.path)
    }

    const standCoord = unit.state === 'moving' && unit.path.length >= 2 ? walkDestCoord : unit.coord
    const standKey = hexKey(standCoord)

    if (!isActivelyWalking) {
      const [bx, bz] = axialToWorld(standCoord)
      const slot = tileUnitCounts.get(standKey) ?? 0
      tileUnitCounts.set(standKey, slot + 1)

      const uTile = tileByKey.get(standKey)
      const crowded = Boolean(uTile?.nodeId) || uTile?.biome === 'capital'
      const workingOnSite = unit.state === 'working' || (crowded && renovatingTileKeys.has(standKey))
      if (crowded || slot > 0) {
        const angle = slot * 1.35 + 0.78
        const rad = crowded ? (workingOnSite ? 1.04 : 0.96) : 0.46
        ux = bx + Math.cos(angle) * rad
        uz = bz + Math.sin(angle) * rad
        if (workingOnSite && crowded) {
          // Face directly toward the building under renovation
          yaw = Math.atan2(bx - ux, bz - uz)
        }
      } else {
        ux = bx
        uz = bz
      }
    }

    const effectiveUnitState: 'idle' | 'moving' | 'working' = isActivelyWalking
      ? 'moving'
      : unit.state === 'working' || renovatingTileKeys.has(standKey)
        ? 'working'
        : 'idle'

    addAgentCharacter(batch, ux, 0, uz, unit.role, {
      selected: isUnitSelected,
      state: effectiveUnitState,
      yaw,
      time: opts.time,
      phaseOffset: idx * 0.19,
      personaId: unit.personaId,
    })

    const anchor: Vec3 = [ux, 1.56, uz]
    anchorMap.set(unit.unitId, anchor)
    const person = resolveGreatPerson(unit.personaId, unit.role)
    labels.push({
      id: unit.unitId,
      kind: 'unit',
      coord: standCoord,
      anchor,
      title: unit.title,
      badge: person.professionLabel,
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

  for (const trackedId of unitWalkTracker.keys()) {
    if (!activeUnitIds.has(trackedId)) {
      unitWalkTracker.delete(trackedId)
    }
  }

  return { labels, anchorMap, tileByKey }
}
