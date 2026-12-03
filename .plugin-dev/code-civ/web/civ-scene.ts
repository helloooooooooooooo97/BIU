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
  BUILDING_STYLE_ROLE,
  CIV_ALERT_COLOR,
  CIV_BASE_BUILDINGS,
  CIV_UNIT_ROLE_META,
  DISTRICT_PALETTE,
  HEX_DIRECTIONS,
  ROLE_MOTIF_COLOR,
  hexKey,
  resolveBaseBuildingByRole,
  resolveBaseBuildingStyle,
  type BaseBuildingStyleKey,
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

const PLAINS_COLORS = ['#263B32', '#2B4237', '#23362D', '#293F35'] as const
const PLAZA_COLORS = ['#263040', '#2B3647', '#222B3A'] as const
const FOREST_COLORS = ['#1F3629', '#243E2F', '#1C3125'] as const
const HILLS_COLORS = ['#2E352E', '#353C33', '#293029'] as const
const BLUEPRINT_COLORS = ['#182438', '#1C2A40', '#1A273C'] as const
const BAY_OCEAN_COLORS = ['#0E2238', '#122A45', '#0C1D30'] as const
const BAY_COAST_COLORS = ['#132D47', '#173554', '#10263D'] as const

type TagNightPalette = {
  /** Subtle dark architectural hex surface fill tinted gently toward the bound base hue */
  fill: string
  /** Subtle dark outer framing stroke */
  borderOuter: string
  /** 1:1 bound base accent color (or crimson alert color) */
  accent: string
  /** Whether this node is currently in an alert/blocked state */
  isAlert: boolean
}

/** 1:1 建筑 ↔ 色彩强绑定解析（琥珀金=产品基地，钴蓝=研发基地，青翠绿=测试基地；警示红仅用于异常状态） */
function resolveNodeTagNightPalette(node: RdNode): TagNightPalette {
  const isAlert =
    node.stage === 'blocked' ||
    Boolean(node.fused) ||
    node.gate?.passed === false ||
    (node.kind === 'incident' && node.stage !== 'done')

  const baseStyle = resolveBaseBuildingStyle(node.buildingStyle, node.kind)
  const spec = CIV_BASE_BUILDINGS[baseStyle]

  if (isAlert) {
    return {
      fill: CIV_ALERT_COLOR.darkFill,
      borderOuter: CIV_ALERT_COLOR.borderOuter,
      accent: CIV_ALERT_COLOR.color,
      isAlert: true,
    }
  }

  return {
    fill: spec.darkFill,
    borderOuter: spec.borderOuter,
    accent: spec.color,
    isAlert: false,
  }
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

  // 2. Restrained Architectural Tile Framing (Zero rainbow neon borders! Focus stays 100% on the 3 base silhouettes)
  for (const tile of snapshot.tiles) {
    if (!isLandTile(tile)) continue
    const [wx, wz] = axialToWorld(tile.coord)
    const node = tile.nodeId ? nodeById.get(tile.nodeId) : undefined

    if (node) {
      const tagPal = resolveNodeTagNightPalette(node)
      // Subtle recessed architectural bevel along tile rim; crimson edge ONLY on alert
      const rimColor = tagPal.isAlert ? tagPal.accent : tagPal.borderOuter
      const rimEmissive = tagPal.isAlert ? 0.34 : 0.05
      const rimThickness = tagPal.isAlert ? 0.064 : 0.036
      for (let dirIdx = 0; dirIdx < 6; dirIdx++) {
        addEdgeBar(batch, wx, wz, dirIdx, 0.06, 0.018, HEX_RADIUS * 0.96, 0.014, rimThickness, rimColor, {
          shade: 0.25,
          emissive: rimEmissive,
        })
      }
      continue
    }

    if (tile.domainId) {
      const pal = DISTRICT_PALETTE[tile.districtColor ?? 'cobalt']
      for (let dirIdx = 0; dirIdx < 6; dirIdx++) {
        const d = HEX_DIRECTIONS[dirIdx]
        const nb = tileByKey.get(hexKey({ q: tile.coord.q + d.q, r: tile.coord.r + d.r }))
        if (nb && nb.domainId === tile.domainId) continue
        addEdgeBar(batch, wx, wz, dirIdx, 0.06, 0.018, HEX_RADIUS * 0.96, 0.014, 0.042, pal.borderOuter, {
          shade: 0.2,
          emissive: 0.06,
        })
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
  style: BaseBuildingStyleKey,
  node: RdNode,
  _tile: CivHexTile,
  time: number,
): number {
  const isAlert =
    (node.kind === 'incident' && node.stage !== 'done') ||
    node.gate?.passed === false ||
    node.stage === 'blocked' ||
    Boolean(node.fused)
  const progress = Math.max(0, Math.min(1, node.stage === 'done' ? 1 : (node.progress ?? 0)))
  const isComplete = node.stage === 'done' || progress >= 0.99
  const spec = CIV_BASE_BUILDINGS[style]
  const boundColor = isAlert ? CIV_ALERT_COLOR.color : spec.color
  const boundLight = isAlert ? CIV_ALERT_COLOR.lightColor : spec.lightColor
  let topY = 2.0

  if (style === 'dome') {
    // ── ① 产品基地（琥珀金 · 宽大圆顶核心枢纽） ───────────────────────────────
    // 宽大双层圆形深岩基座 + 琥珀金环绕底座光圈（强绑定色）
    batch.cyl(wx, 0.0, wz, 1.32, 0.10, '#262C38')
    batch.cyl(wx, 0.09, wz, 1.24, 0.045, boundColor, { shade: 0.36, emissive: isAlert ? 0.45 : 0.24 })
    batch.cyl(wx, 0.13, wz, 1.08, 0.08, '#323B4B')

    // 暖金发光玻璃中庭鼓身（辉光随进度增强 + 柔缓呼吸）
    const glowBreath = 0.22 + 0.24 * progress + 0.05 * Math.sin(time * 2.2)
    batch.cyl(wx, 0.21, wz, 0.86, 0.44, boundLight, {
      shade: 0.3,
      emissive: isAlert ? 0.38 + 0.25 * Math.abs(Math.sin(time * 4.8)) : glowBreath,
    })

    // 6 根深钛灰结构立柱环绕中庭
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3
      batch.cyl(wx + Math.cos(a) * 0.94, 0.21, wz + Math.sin(a) * 0.94, 0.055, 0.48, '#2C3748', {
        shade: 0.35,
      })
    }

    // 醒目宽大金色穹顶 + 赤道发光金属环带（俯视一眼即认：宽、圆、金）
    batch.cyl(wx, 0.64, wz, 1.04, 0.10, boundColor, { shade: 0.38, emissive: 0.26 })
    batch.ellipsoid(wx, 0.56, wz, 0.96, 1.02, 0.96, isAlert ? '#C83A4B' : spec.roofColor, {
      shade: 0.38,
      emissive: 0.16 + 0.14 * progress,
    })
    batch.cyl(wx, 1.06, wz, 0.54, 0.06, boundLight, { shade: 0.38, emissive: 0.32 })

    // 顶部悬浮旋转金色八面体核心信标
    const prismBob = Math.sin(time * 1.9) * 0.08
    const prismY = 1.88 + prismBob
    const prismSpin = time * 0.9
    const prismEmissive = isComplete ? 0.66 : 0.34 + 0.24 * progress
    batch.cone(wx, prismY, wz, 0.22, 0.32, boundLight, {
      ry: prismSpin,
      shade: 0.38,
      emissive: prismEmissive,
    })
    batch.cone(wx, prismY, wz, 0.22, 0.32, boundColor, {
      ry: prismSpin,
      rx: Math.PI,
      shade: 0.38,
      emissive: prismEmissive * 0.8,
    })
    topY = prismY + 0.40
  } else if (style === 'workshop') {
    // ── ② 研发基地（钴蓝 · 硬朗双体科技工坊 / 算力中心） ──────────────────────
    // 规整矩形深蓝灰基台 + 钴蓝底边发光线（强绑定色）
    batch.box(wx, 0.0, wz, 1.92, 0.10, 1.56, '#232F42')
    batch.box(wx, 0.09, wz, 1.96, 0.04, 1.60, boundColor, { shade: 0.36, emissive: isAlert ? 0.45 : 0.22 })

    // 左侧宽厚主研发楼 + 醒目钴蓝平顶盖板 + 水平发光蓝玻璃窗带
    batch.box(wx - 0.30, 0.13, wz + 0.06, 1.14, 0.72, 1.06, '#2B3B54')
    batch.box(wx - 0.30, 0.85, wz + 0.06, 1.22, 0.12, 1.14, boundColor, {
      shade: 0.38,
      emissive: 0.24 + 0.12 * progress,
    })
    const winEmissive = 0.28 + 0.26 * progress
    batch.box(wx - 0.30, 0.46, wz + 0.60, 0.92, 0.18, 0.04, boundLight, { emissive: winEmissive })
    batch.box(wx - 0.30, 0.46, wz - 0.48, 0.92, 0.18, 0.04, boundLight, { emissive: winEmissive })

    // 右侧更高一截的算力核心塔楼 + 钴蓝发光顶冠
    batch.box(wx + 0.52, 0.13, wz - 0.08, 0.66, 1.26, 0.88, '#1F2D44', { shade: 0.25 })
    batch.box(wx + 0.52, 1.39, wz - 0.08, 0.74, 0.11, 0.96, boundColor, {
      shade: 0.38,
      emissive: 0.32 + 0.14 * progress,
    })
    // 塔楼顶层发光天线柱
    batch.cyl(wx + 0.52, 1.50, wz - 0.08, 0.036, 0.28, '#94A3B8', { shade: 0.35 })
    batch.sphere(wx + 0.52, 1.76, wz - 0.08, 0.062, boundLight, { emissive: 0.56 })

    // 算力塔侧面 6 颗进度灯柱（按进度逐颗点亮）
    const litCount = Math.round(progress * 6)
    const isWorking = Boolean(node.busy) || node.stage === 'active'
    for (let i = 0; i < 6; i++) {
      const col = i % 2
      const row = Math.floor(i / 2)
      const isLit = i < litCount
      const isActiveSlot = !isLit && isWorking && i === litCount
      const blink = Math.sin(time * 4.2 + i * 1.15) > -0.15
      const ledColor = isAlert ? CIV_ALERT_COLOR.color : isLit ? boundLight : isActiveSlot ? '#F5B749' : '#334155'
      const ledEmissive = isAlert
        ? 0.42 + 0.28 * Math.abs(Math.sin(time * 4.8))
        : isLit
          ? 0.56
          : isActiveSlot
            ? blink
              ? 0.50
              : 0.12
            : 0.06
      batch.box(
        wx + 0.86,
        0.30 + row * 0.30,
        wz - 0.24 + col * 0.32,
        0.04,
        0.11,
        0.18,
        ledColor,
        { emissive: ledEmissive },
      )
    }

    // 主楼屋顶双咬合金属旋转散热涡轮（开发中加速运转）
    const gearMul = isWorking ? 1.8 : 0.85
    addRotatingGear(batch, wx - 0.48, 0.98, wz - 0.08, 0.24, time * 1.25 * gearMul, boundLight)
    addRotatingGear(batch, wx - 0.12, 0.98, wz + 0.16, 0.18, -time * 1.75 * gearMul + 0.3, '#CBD5E1')
    topY = 1.88
  } else {
    // ── ③ 测试基地（青翠绿 · 细高测控灯塔与 360° 扫描雷达） ───────────────────
    const isPassed = !isAlert && (node.gate?.passed === true || node.stage === 'done')
    const statusPulse = isAlert
      ? 0.42 + 0.42 * Math.abs(Math.sin(time * 5.0))
      : isPassed
        ? 0.56
        : 0.36 + 0.10 * Math.sin(time * 2.4)

    // 六边形深岩基座 + 翠绿发光底座外环
    batch.hex(wx, 0.0, wz, 1.02, 0.14, '#1F2E32')
    batch.hex(wx, 0.12, wz, 1.08, 0.045, boundColor, { shade: 0.36, emissive: isAlert ? statusPulse : 0.28 })

    // 明显高出另外两种建筑的细高阶梯测控塔身（俯视一眼即认：细、高、绿）
    batch.cyl(wx, 0.16, wz, 0.56, 0.86, '#263A3E', { shade: 0.25 })
    batch.cyl(wx, 1.02, wz, 0.64, 0.10, boundColor, { shade: 0.38, emissive: 0.30 })
    batch.cyl(wx, 1.12, wz, 0.42, 0.86, '#1E3136', { shade: 0.28 })

    // 四面贯通全高的垂直翠绿状态灯柱（任意旋转角度都极清晰，失败即闪警示红）
    for (let i = 0; i < 4; i++) {
      const a = (i * Math.PI) / 2
      batch.box(wx + Math.cos(a) * 0.44, 0.24, wz + Math.sin(a) * 0.44, 0.10, 1.66, 0.10, boundColor, {
        emissive: statusPulse,
      })
    }

    // 顶层高悬通透翠绿灯舱 + 外挑金属观测檐
    batch.cyl(wx, 1.96, wz, 0.58, 0.10, '#2B4247', { shade: 0.35 })
    batch.cyl(wx, 2.06, wz, 0.38, 0.32, boundLight, {
      emissive: isAlert ? statusPulse * 0.9 : 0.54,
    })
    batch.cyl(wx, 2.38, wz, 0.52, 0.09, boundColor, { shade: 0.38, emissive: 0.34 })

    // 360° 匀速巡扫双臂雷达天线 + 顶部发光探针
    const radarAng = time * 1.55
    const rdx = Math.cos(radarAng)
    const rdz = Math.sin(radarAng)
    const radarRy = angleXZ(rdx, rdz)
    batch.cyl(wx, 2.47, wz, 0.055, 0.24, '#CBD5E1', { shade: 0.35 })
    batch.box(wx, 2.66, wz, 0.84, 0.065, 0.065, '#E2E8F0', { ry: radarRy, shade: 0.35 })
    batch.box(wx + rdx * 0.34, 2.62, wz + rdz * 0.34, 0.09, 0.26, 0.40, boundColor, {
      ry: radarRy,
      rz: 0.22,
      shade: 0.36,
      emissive: 0.36,
    })
    batch.sphere(wx - rdx * 0.38, 2.66, wz - rdz * 0.38, 0.072, boundLight, {
      emissive: 0.68,
    })
    topY = 2.95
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

// ─── Minimalist Architectural Agent Pawn (Color-Bound to Base) ────────────────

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
  const base = resolveBaseBuildingByRole(role)
  const hoverBob =
    opts.state === 'moving'
      ? Math.abs(Math.sin(opts.time * 7.2 + opts.phaseOffset * 6.28)) * 0.08
      : opts.state === 'working'
        ? Math.sin(opts.time * 4.5 + opts.phaseOffset * 5) * 0.04
        : Math.sin(opts.time * 2.0 + opts.phaseOffset * 4) * 0.02

  if (opts.selected) {
    batch.cyl(x, y + 0.01, z, 0.38, 0.028, base.lightColor, { shade: 0.35, emissive: 0.48 })
  }
  // Clean plinth + bound-color luminous ring
  batch.cyl(x, y, z, 0.24, 0.04, '#232E3F', { shade: 0.25 })
  batch.cyl(x, y + 0.036, z, 0.21, 0.024, base.color, { shade: 0.36, emissive: 0.34 })
  // Sleek tapered chess-pawn body
  batch.cyl(x, y + 0.06 + hoverBob, z, 0.14, 0.44, '#2C3A4E', { shade: 0.3 })
  batch.cyl(x, y + 0.42 + hoverBob, z, 0.16, 0.07, base.color, { shade: 0.36, emissive: 0.36 })
  // Luminous core sphere head
  batch.sphere(x, y + 0.56 + hoverBob, z, 0.13, base.lightColor, {
    shade: 0.38,
    emissive: opts.state === 'working' ? 0.62 : 0.38,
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

    const baseStyle = resolveBaseBuildingStyle(node.buildingStyle, node.kind)
    const baseSpec = CIV_BASE_BUILDINGS[baseStyle]
    let topY = addCustomBuildingLandmark(batch, wx, wz, baseStyle, node, tile, opts.time)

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

    // Bind label tone strictly to the 3 base colors (gold / blue / green), red ONLY on alert
    if (isNodeAlert) {
      tone = 'red'
    } else if (baseStyle === 'dome') {
      tone = 'gold'
    } else if (baseStyle === 'tower') {
      tone = 'green'
    } else {
      tone = 'blue'
    }

    if (node.stage !== 'blocked') {
      badge = badge ? `${baseSpec.shortLabel} · ${badge}` : baseSpec.name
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

    const anchor: Vec3 = [ux, 1.15, uz]
    anchorMap.set(unit.unitId, anchor)
    const unitBase = resolveBaseBuildingByRole(unit.role)
    labels.push({
      id: unit.unitId,
      kind: 'unit',
      coord: standCoord,
      anchor,
      title: unit.title,
      badge: unitBase.shortLabel,
      tone:
        unitBase.style === 'dome'
          ? 'gold'
          : unitBase.style === 'tower'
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
