/**
 * BIU 小岛核心视觉 IP：3D 珠光果冻小 Biu 与真实 Agent 吉祥物（18 造型 × 11 色系 × 25 眼型）共用程序化建模模块
 * - 当传入 BIU `/agents` 真实 `mascot` 时，直接解析 `window.GROK_GEO.shapes[shape].path` 与 `eyes[eye]` 生成 1:1 对应圆润枕形 3D 角色与渐变珠光贴图，做到「创建出来的头像是啥，游戏里的 Agent 就是啥」
 * - 当未传 `mascot`（如快艇船长 / 施工小 Biu 工匠）时，保持经典果冻团子造型与配饰帽
 * - 共享缓存几何体与贴图，60fps 下支持 Q 弹挤压拉伸（squash & stretch）与周期性可爱眨眼
 */
import * as THREE from 'three'
import type { AgentMascot, AgentMascotColor, AgentMascotShape } from '../shared/types.ts'
import { AGENT_MASCOT_SWATCH } from '../shared/types.ts'
import { buildAgentMascotMesh, fallbackShapePath, type GrokGeoShapeSpec } from './mascot-avatar.tsx'
import type { AtollMaterialLibrary } from './pbr-textures.ts'

export type BiuBlobHat = 'straw' | 'bucket' | 'goggles' | 'captain' | 'hardhat' | 'none'

export interface BiuBlobRig {
  /** 根容器（用于放置位置与朝向） */
  root: THREE.Group
  /** 弹性缩放容器（所有 Q 弹 squash & stretch 动画施加在此节点，底部原点 y=0 严丝合缝贴地） */
  squashGroup: THREE.Group
  /** 身体网格（支持运行时切换造型几何） */
  bodyMesh: THREE.Mesh
  /** 脸部眼睛挂点（用于周期性可爱眨眼与运行时热切换眼型） */
  facePivot: THREE.Group
  /** 左/右白眼节点（兼容旧动画眨眼控制） */
  leftEye: THREE.Object3D
  rightEye: THREE.Object3D
  /** 右侧手臂/小鳍枢轴（用于握鱼竿或挥动施工小木锤） */
  rightArmPivot: THREE.Group
  /** 左侧手臂/小鳍枢轴 */
  leftArmPivot: THREE.Group
  /** 帽子挂点容器（支持运行时热切换帽饰） */
  hatMount: THREE.Group
  /** 果冻主体材质（支持热切换极光主题色与渐变贴图） */
  bodyMat: THREE.MeshStandardMaterial
  /** 当前应用的吉祥物签名（用于检测变更与 GROK_GEO 加载完成后的热升级） */
  mascotKey: string
  /** 眨眼相位偏移 */
  blinkPhase: number
}

interface SharedBlobGeos {
  body: THREE.LatheGeometry
  eye: THREE.SphereGeometry
  cheek: THREE.SphereGeometry
  arm: THREE.CapsuleGeometry
  creel: THREE.LatheGeometry
  strawBrim: THREE.CylinderGeometry
  strawCrown: THREE.CylinderGeometry
  strawBand: THREE.TorusGeometry
  bucketBrim: THREE.CylinderGeometry
  bucketCrown: THREE.CylinderGeometry
  goggleStrap: THREE.TorusGeometry
  goggleRim: THREE.TorusGeometry
  goggleLens: THREE.CylinderGeometry
  capCrown: THREE.CylinderGeometry
  capVisor: THREE.BoxGeometry
  capBadge: THREE.SphereGeometry
  hardhatDome: THREE.SphereGeometry
  hardhatBrim: THREE.CylinderGeometry
  hardhatRidge: THREE.BoxGeometry
  hammerHandle: THREE.CylinderGeometry
  hammerHead: THREE.CylinderGeometry
}

let sharedBlobGeos: SharedBlobGeos | null = null
const mascotBodyGeoCache = new Map<string, { geo: THREE.BufferGeometry; frontZ: number; scale: number; centerX: number; centerY: number }>()
const mascotTextureCache = new Map<string, THREE.CanvasTexture>()
let sharedEyeWhiteMat: THREE.MeshStandardMaterial | null = null

function getSharedEyeWhiteMat(): THREE.MeshStandardMaterial {
  if (!sharedEyeWhiteMat) {
    sharedEyeWhiteMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#ffffff',
      emissiveIntensity: 0.36,
      roughness: 0.14,
      metalness: 0.02,
    })
  }
  return sharedEyeWhiteMat
}

function getSharedBlobGeos(): SharedBlobGeos {
  if (sharedBlobGeos) return sharedBlobGeos

  // 软萌饱满略微上收的果冻团子轮廓（底平贴地 y=0，顶圆 y=0.855）
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.001, 0.0),
    new THREE.Vector2(0.24, 0.01),
    new THREE.Vector2(0.37, 0.12),
    new THREE.Vector2(0.41, 0.30),
    new THREE.Vector2(0.39, 0.50),
    new THREE.Vector2(0.32, 0.68),
    new THREE.Vector2(0.20, 0.80),
    new THREE.Vector2(0.08, 0.845),
    new THREE.Vector2(0.001, 0.855),
  ]
  const body = new THREE.LatheGeometry(pts, 20)
  body.computeVertexNormals()

  const eye = new THREE.SphereGeometry(0.068, 10, 8)
  eye.scale(0.64, 1.42, 0.42)

  const cheek = new THREE.SphereGeometry(0.042, 8, 6)
  cheek.scale(1.25, 0.72, 0.45)

  const arm = new THREE.CapsuleGeometry(0.058, 0.14, 5, 8)

  const creelPts = [
    new THREE.Vector2(0.001, 0),
    new THREE.Vector2(0.11, 0.02),
    new THREE.Vector2(0.15, 0.14),
    new THREE.Vector2(0.13, 0.28),
    new THREE.Vector2(0.10, 0.31),
  ]
  const creel = new THREE.LatheGeometry(creelPts, 10)

  sharedBlobGeos = {
    body,
    eye,
    cheek,
    arm,
    creel,
    strawBrim: new THREE.CylinderGeometry(0.46, 0.50, 0.04, 16),
    strawCrown: new THREE.CylinderGeometry(0.20, 0.26, 0.20, 14),
    strawBand: new THREE.TorusGeometry(0.245, 0.024, 6, 16),
    bucketBrim: new THREE.CylinderGeometry(0.32, 0.39, 0.08, 14),
    bucketCrown: new THREE.CylinderGeometry(0.21, 0.25, 0.19, 14),
    goggleStrap: new THREE.TorusGeometry(0.265, 0.024, 6, 18),
    goggleRim: new THREE.TorusGeometry(0.072, 0.018, 6, 12),
    goggleLens: new THREE.CylinderGeometry(0.062, 0.062, 0.022, 10),
    capCrown: new THREE.CylinderGeometry(0.25, 0.21, 0.15, 14),
    capVisor: new THREE.BoxGeometry(0.32, 0.032, 0.22),
    capBadge: new THREE.SphereGeometry(0.035, 8, 6),
    hardhatDome: new THREE.SphereGeometry(0.28, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.56),
    hardhatBrim: new THREE.CylinderGeometry(0.33, 0.35, 0.036, 14),
    hardhatRidge: new THREE.BoxGeometry(0.08, 0.07, 0.42),
    hammerHandle: new THREE.CylinderGeometry(0.024, 0.028, 0.42, 6),
    hammerHead: new THREE.CylinderGeometry(0.065, 0.065, 0.22, 8),
  }
  return sharedBlobGeos
}

// ============================================================================
// SVG 路径 -> 3D 圆润枕形吉祥物几何体 + 同步多色弥散珠光贴图
// ============================================================================

/** 解析 GROK_GEO / fallback SVG 路径（支持 M / L / H / V / C / Q / Z）为 THREE.Shape */
function parseSvgPathToShape(d: string): THREE.Shape | null {
  const tokens = d.match(/[MLHVCQZmlhvcqz]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g)
  if (!tokens || tokens.length === 0) return null

  const shape = new THREE.Shape()
  let idx = 0
  let cmd = ''
  let cx = 0
  let cy = 0
  let sx = 0
  let sy = 0
  let started = false

  const nextNum = (): number => {
    const v = Number(tokens[idx++])
    return Number.isFinite(v) ? v : 0
  }

  while (idx < tokens.length) {
    const tk = tokens[idx]
    if (/^[MLHVCQZmlhvcqz]$/.test(tk)) {
      cmd = tk
      idx += 1
      if (cmd === 'Z' || cmd === 'z') {
        shape.closePath()
        cx = sx
        cy = sy
        continue
      }
    }
    if (!cmd) break

    if (cmd === 'M' || cmd === 'm') {
      const nx = nextNum()
      const ny = nextNum()
      cx = cmd === 'm' ? cx + nx : nx
      cy = cmd === 'm' ? cy + ny : ny
      sx = cx
      sy = cy
      shape.moveTo(cx, -cy)
      started = true
      cmd = cmd === 'm' ? 'l' : 'L'
    } else if (cmd === 'L' || cmd === 'l') {
      const nx = nextNum()
      const ny = nextNum()
      cx = cmd === 'l' ? cx + nx : nx
      cy = cmd === 'l' ? cy + ny : ny
      shape.lineTo(cx, -cy)
    } else if (cmd === 'H' || cmd === 'h') {
      const nx = nextNum()
      cx = cmd === 'h' ? cx + nx : nx
      shape.lineTo(cx, -cy)
    } else if (cmd === 'V' || cmd === 'v') {
      const ny = nextNum()
      cy = cmd === 'v' ? cy + ny : ny
      shape.lineTo(cx, -cy)
    } else if (cmd === 'C' || cmd === 'c') {
      const x1 = nextNum()
      const y1 = nextNum()
      const x2 = nextNum()
      const y2 = nextNum()
      const x = nextNum()
      const y = nextNum()
      const ax1 = cmd === 'c' ? cx + x1 : x1
      const ay1 = cmd === 'c' ? cy + y1 : y1
      const ax2 = cmd === 'c' ? cx + x2 : x2
      const ay2 = cmd === 'c' ? cy + y2 : y2
      const ax = cmd === 'c' ? cx + x : x
      const ay = cmd === 'c' ? cy + y : y
      shape.bezierCurveTo(ax1, -ay1, ax2, -ay2, ax, -ay)
      cx = ax
      cy = ay
    } else if (cmd === 'Q' || cmd === 'q') {
      const x1 = nextNum()
      const y1 = nextNum()
      const x = nextNum()
      const y = nextNum()
      const ax1 = cmd === 'q' ? cx + x1 : x1
      const ay1 = cmd === 'q' ? cy + y1 : y1
      const ax = cmd === 'q' ? cx + x : x
      const ay = cmd === 'q' ? cy + y : y
      shape.quadraticCurveTo(ax1, -ay1, ax, -ay)
      cx = ax
      cy = ay
    } else {
      idx += 1
    }
  }

  return started ? shape : null
}

function getMascotBodyGeo(shapeName: AgentMascotShape): {
  geo: THREE.BufferGeometry
  frontZ: number
  scale: number
  centerX: number
  centerY: number
} {
  const grokGeo = typeof window !== 'undefined' ? window.GROK_GEO : undefined
  const spec: GrokGeoShapeSpec | undefined = grokGeo?.shapes?.[shapeName]
  const cacheKey = `${shapeName}:${spec ? 'grok' : 'fallback'}`
  const cached = mascotBodyGeoCache.get(cacheKey)
  if (cached) return cached

  const pathStr = spec?.path || fallbackShapePath(shapeName)
  const parsed = parseSvgPathToShape(pathStr)
  if (!parsed) {
    const g = getSharedBlobGeos()
    return { geo: g.body, frontZ: 0.36, scale: 0.82 / 228, centerX: 114.27, centerY: 114.27 }
  }

  // 采样光滑轮廓并略微降采样（避免 4000 字符复杂路径产生过多微小三角面）
  const rawPts = parsed.getSpacedPoints(72)
  const smoothShape = new THREE.Shape()
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const p of rawPts) {
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.y < minY) minY = p.y
    if (p.y > maxY) maxY = p.y
  }
  const spanX = Math.max(1, maxX - minX)
  const spanY = Math.max(1, maxY - minY)
  const targetSize = 0.72
  const normScale = targetSize / Math.max(spanX, spanY)
  const cx = (minX + maxX) * 0.5
  const cy = minY

  for (let i = 0; i < rawPts.length; i += 1) {
    const nx = (rawPts[i].x - cx) * normScale
    const ny = (rawPts[i].y - cy) * normScale
    if (i === 0) smoothShape.moveTo(nx, ny)
    else smoothShape.lineTo(nx, ny)
  }
  smoothShape.closePath()

  // 圆润饱满枕形 3D 挤出：保留 100% 2D 轮廓辨识度，同时拥有 Q 弹立体的圆鼓前后弧面
  const depth = 0.22
  const bevelThickness = 0.14
  const bevelSize = 0.065
  const geo = new THREE.ExtrudeGeometry(smoothShape, {
    depth,
    bevelEnabled: true,
    bevelThickness,
    bevelSize,
    bevelSegments: 5,
    curveSegments: 16,
  })
  geo.computeBoundingBox()
  const bb = geo.boundingBox!
  const midX = (bb.min.x + bb.max.x) * 0.5
  const midZ = (bb.min.z + bb.max.z) * 0.5
  // 底部严格贴地 y=0，X/Z 居中
  geo.translate(-midX, -bb.min.y, -midZ)
  geo.computeBoundingBox()
  const bb2 = geo.boundingBox!

  // 重新映射 UV 至 [0..1, 0..1]，让 BIU 同款多色弥散渐变贴图严丝合缝贴合全身
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  const uv = geo.getAttribute('uv') as THREE.BufferAttribute
  const w = Math.max(0.001, bb2.max.x - bb2.min.x)
  const h = Math.max(0.001, bb2.max.y - bb2.min.y)
  for (let i = 0; i < pos.count; i += 1) {
    const u = (pos.getX(i) - bb2.min.x) / w
    const v = (pos.getY(i) - bb2.min.y) / h
    uv.setXY(i, u, v)
  }
  uv.needsUpdate = true
  geo.computeVertexNormals()

  const result = {
    geo,
    frontZ: bb2.max.z,
    scale: normScale,
    centerX: cx,
    centerY: -cy, // 转回 SVG 正 Y 坐标基准
  }
  mascotBodyGeoCache.set(cacheKey, result)
  return result
}

/** 绘制与 2D `AgentMascotAvatar` 100% 同源的 4 光团径向渐变 CanvasTexture */
function getMascotGradientTexture(color: AgentMascotColor, shape: AgentMascotShape): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null
  const key = `${color}:${shape}`
  const existing = mascotTextureCache.get(key)
  if (existing) return existing

  const canvas = document.createElement('canvas')
  canvas.width = 128
  canvas.height = 128
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const mesh = buildAgentMascotMesh(color, shape)
  const baseGrad = ctx.createLinearGradient(0, 0, 128, 128)
  baseGrad.addColorStop(0, mesh.baseA)
  baseGrad.addColorStop(1, mesh.baseB)
  ctx.fillStyle = baseGrad
  ctx.fillRect(0, 0, 128, 128)

  for (const orb of mesh.orbs) {
    const ox = (orb.cx / 100) * 128
    const oy = (orb.cy / 100) * 128
    const r = (orb.r / 100) * 128
    const g = ctx.createRadialGradient(ox, oy, 0, ox, oy, r)
    g.addColorStop(0, orb.color)
    g.addColorStop(0.55, orb.color + '88')
    g.addColorStop(1, orb.color + '00')
    ctx.globalAlpha = orb.opacity
    ctx.fillStyle = g
    ctx.fillRect(0, 0, 128, 128)
  }
  ctx.globalAlpha = 1

  // 左上柔光珠光高光
  const sheen = ctx.createRadialGradient(42, 34, 4, 42, 34, 86)
  sheen.addColorStop(0, 'rgba(255,255,255,0.42)')
  sheen.addColorStop(0.45, 'rgba(255,255,255,0.08)')
  sheen.addColorStop(1, 'rgba(0,0,0,0.16)')
  ctx.fillStyle = sheen
  ctx.fillRect(0, 0, 128, 128)

  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.needsUpdate = true
  mascotTextureCache.set(key, tex)
  return tex
}

/** 在 3D 角色正脸位置构建与 `GROK_GEO.eyes[eye]` 对应的白眼网格 */
function populateMascotEyes(
  facePivot: THREE.Group,
  mascot: AgentMascot,
  bodyInfo: { frontZ: number; scale: number; centerX: number; centerY: number },
): { leftEye: THREE.Object3D; rightEye: THREE.Object3D } {
  while (facePivot.children.length > 0) {
    const ch = facePivot.children[0]
    facePivot.remove(ch)
    ch.traverse((n: THREE.Object3D) => {
      if (n instanceof THREE.Mesh && n.userData.__ownedEyeGeo) {
        n.geometry.dispose()
      }
    })
  }

  const eyeMat = getSharedEyeWhiteMat()
  const grokGeo = typeof window !== 'undefined' ? window.GROK_GEO : undefined
  const frame =
    grokGeo?.eyes?.[Math.min(Math.max(0, mascot.eye | 0), (grokGeo?.eyes?.length ?? 1) - 1)] ??
    grokGeo?.eyes?.[0]

  if (grokGeo && frame && frame.length >= 2) {
    const shapeSpec = grokGeo.shapes?.[mascot.shape]
    const face = shapeSpec?.face ?? {}
    const Re = grokGeo.Re ?? 114.27
    const fx = face.x ?? 0
    const fy = face.y ?? 0
    const sx = (face.sx ?? 1) * 1.18
    const sy = face.sy ?? 1

    const buildEyeMesh = (poly: number[][]): THREE.Mesh => {
      const sh = new THREE.Shape()
      let cx = 0
      let cy = 0
      const mapped: Array<[number, number]> = []
      for (const [px, py] of poly) {
        const tx = Re + fx + (px - Re) * sx
        const ty = Re + fy + (py - Re) * sy
        const wx = (tx - bodyInfo.centerX) * bodyInfo.scale
        const wy = (bodyInfo.centerY - ty) * bodyInfo.scale + 0.065
        mapped.push([wx, wy])
        cx += wx
        cy += wy
      }
      cx /= Math.max(1, mapped.length)
      cy /= Math.max(1, mapped.length)
      for (let i = 0; i < mapped.length; i += 1) {
        const [wx, wy] = mapped[i]
        if (i === 0) sh.moveTo(wx - cx, wy - cy)
        else sh.lineTo(wx - cx, wy - cy)
      }
      sh.closePath()
      const eGeo = new THREE.ExtrudeGeometry(sh, {
        depth: 0.018,
        bevelEnabled: true,
        bevelThickness: 0.008,
        bevelSize: 0.004,
        bevelSegments: 2,
      })
      const mesh = new THREE.Mesh(eGeo, eyeMat)
      mesh.userData.__ownedEyeGeo = true
      mesh.position.set(cx, cy, bodyInfo.frontZ + 0.004)
      return mesh
    }

    const leftEye = buildEyeMesh(frame[0])
    const rightEye = buildEyeMesh(frame[1])
    facePivot.add(leftEye, rightEye)
    return { leftEye, rightEye }
  }

  // 回退标准白椭圆大眼
  const g = getSharedBlobGeos()
  const leftEye = new THREE.Mesh(g.eye, eyeMat)
  leftEye.position.set(-0.115, 0.44, bodyInfo.frontZ + 0.006)
  leftEye.rotation.set(-0.06, -0.14, 0.08)
  const rightEye = new THREE.Mesh(g.eye, eyeMat)
  rightEye.position.set(0.115, 0.46, bodyInfo.frontZ + 0.006)
  rightEye.rotation.set(-0.06, 0.14, -0.08)
  facePivot.add(leftEye, rightEye)
  return { leftEye, rightEye }
}

export function populateBiuBlobHat(
  mount: THREE.Group,
  hat: BiuBlobHat,
  mats: AtollMaterialLibrary,
): void {
  while (mount.children.length > 0) {
    mount.remove(mount.children[0])
  }
  if (hat === 'none') return
  const g = getSharedBlobGeos()

  if (hat === 'straw') {
    const strawMat = new THREE.MeshStandardMaterial({ color: '#f4d378', roughness: 0.72, metalness: 0.02 })
    const ribbonMat = new THREE.MeshStandardMaterial({ color: '#e85d4a', roughness: 0.55 })
    const brim = new THREE.Mesh(g.strawBrim, strawMat)
    brim.castShadow = true
    mount.add(brim)
    const crown = new THREE.Mesh(g.strawCrown, strawMat)
    crown.position.y = 0.10
    crown.castShadow = true
    mount.add(crown)
    const band = new THREE.Mesh(g.strawBand, ribbonMat)
    band.rotation.x = Math.PI * 0.5
    band.position.y = 0.03
    mount.add(band)
    return
  }

  if (hat === 'bucket') {
    const hatMat = new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.65 })
    const bandMat = new THREE.MeshStandardMaterial({ color: '#14b8a6', roughness: 0.5 })
    const brim = new THREE.Mesh(g.bucketBrim, hatMat)
    brim.position.y = 0.01
    brim.castShadow = true
    mount.add(brim)
    const crown = new THREE.Mesh(g.bucketCrown, hatMat)
    crown.position.y = 0.11
    crown.castShadow = true
    mount.add(crown)
    const band = new THREE.Mesh(g.strawBand, bandMat)
    band.rotation.x = Math.PI * 0.5
    band.position.y = 0.05
    mount.add(band)
    return
  }

  if (hat === 'goggles') {
    const strapMat = new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.6 })
    const rimMat = new THREE.MeshStandardMaterial({ color: '#f59e0b', roughness: 0.35, metalness: 0.25 })
    const lensMat = new THREE.MeshStandardMaterial({
      color: '#38bdf8',
      emissive: '#0ea5e9',
      emissiveIntensity: 0.35,
      roughness: 0.15,
      metalness: 0.2,
    })
    const strap = new THREE.Mesh(g.goggleStrap, strapMat)
    strap.rotation.x = Math.PI * 0.5
    strap.position.y = -0.05
    mount.add(strap)
    for (const dir of [-1, 1]) {
      const rim = new THREE.Mesh(g.goggleRim, rimMat)
      rim.position.set(dir * 0.095, -0.03, 0.26)
      mount.add(rim)
      const lens = new THREE.Mesh(g.goggleLens, lensMat)
      lens.rotation.x = Math.PI * 0.5
      lens.position.set(dir * 0.095, -0.03, 0.265)
      mount.add(lens)
    }
    return
  }

  if (hat === 'captain') {
    const whiteMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.45 })
    const navyMat = new THREE.MeshStandardMaterial({ color: '#1e3a5f', roughness: 0.5 })
    const goldMat = new THREE.MeshStandardMaterial({ color: '#fbbf24', roughness: 0.28, metalness: 0.65 })
    const crown = new THREE.Mesh(g.capCrown, whiteMat)
    crown.position.y = 0.09
    crown.castShadow = true
    mount.add(crown)
    const band = new THREE.Mesh(g.strawBand, navyMat)
    band.rotation.x = Math.PI * 0.5
    band.position.y = 0.03
    mount.add(band)
    const visor = new THREE.Mesh(g.capVisor, navyMat)
    visor.position.set(0, 0.015, 0.22)
    visor.rotation.x = 0.15
    mount.add(visor)
    const badge = new THREE.Mesh(g.capBadge, goldMat)
    badge.position.set(0, 0.095, 0.24)
    mount.add(badge)
    return
  }

  // 'hardhat' — 装修小 Biu 工匠亮黄安全帽
  const yellowMat = new THREE.MeshStandardMaterial({
    color: '#facc15',
    emissive: '#ca8a04',
    emissiveIntensity: 0.12,
    roughness: 0.28,
    metalness: 0.08,
  })
  const dome = new THREE.Mesh(g.hardhatDome, yellowMat)
  dome.position.y = -0.02
  dome.castShadow = true
  mount.add(dome)
  const brim = new THREE.Mesh(g.hardhatBrim, yellowMat)
  brim.position.set(0, -0.01, 0.04)
  brim.castShadow = true
  mount.add(brim)
  const ridge = new THREE.Mesh(g.hardhatRidge, mats.stucco)
  ridge.position.set(0, 0.23, 0)
  mount.add(ridge)
}

export function applyBiuBlobMascot(rig: BiuBlobRig, mascot: AgentMascot): void {
  const grokReady = typeof window !== 'undefined' && Boolean(window.GROK_GEO)
  const nextKey = `${mascot.shape}:${mascot.color}:${mascot.eye}:${grokReady ? '1' : '0'}`
  if (rig.mascotKey === nextKey) return
  rig.mascotKey = nextKey

  const bodyInfo = getMascotBodyGeo(mascot.shape)
  rig.bodyMesh.geometry = bodyInfo.geo

  const tex = getMascotGradientTexture(mascot.color, mascot.shape)
  const swatchHex = AGENT_MASCOT_SWATCH[mascot.color] ?? '#22d3ee'
  const baseColor = new THREE.Color(swatchHex)
  if (tex) {
    rig.bodyMat.map = tex
    rig.bodyMat.color.set('#ffffff')
  } else {
    rig.bodyMat.map = null
    rig.bodyMat.color.copy(baseColor)
  }
  rig.bodyMat.emissive.copy(baseColor).multiplyScalar(0.24)
  rig.bodyMat.needsUpdate = true

  const eyes = populateMascotEyes(rig.facePivot, mascot, bodyInfo)
  rig.leftEye = eyes.leftEye
  rig.rightEye = eyes.rightEye
}

export function createBiuBlobCharacter(opts: {
  color: string
  hat: BiuBlobHat
  mats: AtollMaterialLibrary
  mascot?: AgentMascot
  scale?: number
  withCreel?: boolean
  withHammer?: boolean
  seed?: number
}): BiuBlobRig {
  const g = getSharedBlobGeos()
  const root = new THREE.Group()
  const squashGroup = new THREE.Group()
  root.add(squashGroup)

  const mascot = opts.mascot
  const resolvedHex = mascot ? AGENT_MASCOT_SWATCH[mascot.color] ?? opts.color : opts.color || '#26d09c'
  const baseColor = new THREE.Color(resolvedHex)
  const mascotTex = mascot ? getMascotGradientTexture(mascot.color, mascot.shape) : null
  const bodyMat = new THREE.MeshStandardMaterial({
    color: mascotTex ? '#ffffff' : baseColor,
    map: mascotTex,
    emissive: baseColor.clone().multiplyScalar(0.24),
    emissiveIntensity: 0.62,
    roughness: 0.22,
    metalness: 0.06,
  })

  const bodyInfo = mascot ? getMascotBodyGeo(mascot.shape) : null
  const bodyMesh = new THREE.Mesh(bodyInfo ? bodyInfo.geo : g.body, bodyMat)
  bodyMesh.castShadow = true
  bodyMesh.receiveShadow = true
  squashGroup.add(bodyMesh)

  const facePivot = new THREE.Group()
  squashGroup.add(facePivot)

  let leftEye: THREE.Object3D
  let rightEye: THREE.Object3D
  if (mascot && bodyInfo) {
    const eyes = populateMascotEyes(facePivot, mascot, bodyInfo)
    leftEye = eyes.leftEye
    rightEye = eyes.rightEye
  } else {
    const eyeMat = getSharedEyeWhiteMat()
    const le = new THREE.Mesh(g.eye, eyeMat)
    le.position.set(-0.115, 0.44, 0.365)
    le.rotation.set(-0.08, -0.22, 0.11)
    facePivot.add(le)
    const re = new THREE.Mesh(g.eye, eyeMat)
    re.position.set(0.115, 0.47, 0.365)
    re.rotation.set(-0.08, 0.22, -0.09)
    facePivot.add(re)
    leftEye = le
    rightEye = re

    // 非吉祥物经典小 Biu 保留可爱腮红
    const cheekMat = new THREE.MeshStandardMaterial({
      color: '#fda4af',
      emissive: '#fb7185',
      emissiveIntensity: 0.18,
      roughness: 0.45,
    })
    for (const dir of [-1, 1]) {
      const cheek = new THREE.Mesh(g.cheek, cheekMat)
      cheek.position.set(dir * 0.20, 0.34, 0.34)
      squashGroup.add(cheek)
    }
  }

  // 肉嘟嘟小手/小鳍（使用对应主色材质以便持竿自然贴合）
  const armMat = mascot
    ? new THREE.MeshStandardMaterial({
        color: baseColor,
        emissive: baseColor.clone().multiplyScalar(0.18),
        emissiveIntensity: 0.48,
        roughness: 0.26,
        metalness: 0.06,
      })
    : bodyMat

  const leftArmPivot = new THREE.Group()
  leftArmPivot.position.set(-0.37, 0.34, 0.04)
  const leftArm = new THREE.Mesh(g.arm, armMat)
  leftArm.position.set(-0.04, -0.05, 0.06)
  leftArm.rotation.set(0.4, 0, 0.65)
  leftArm.castShadow = true
  leftArmPivot.add(leftArm)
  squashGroup.add(leftArmPivot)

  const rightArmPivot = new THREE.Group()
  rightArmPivot.position.set(0.37, 0.34, 0.04)
  const rightArm = new THREE.Mesh(g.arm, armMat)
  rightArm.position.set(0.04, -0.05, 0.06)
  rightArm.rotation.set(0.4, 0, -0.65)
  rightArm.castShadow = true
  rightArmPivot.add(rightArm)
  squashGroup.add(rightArmPivot)

  if (opts.withCreel) {
    const creel = new THREE.Mesh(g.creel, opts.mats.wood)
    creel.position.set(0, 0.18, -(bodyInfo ? bodyInfo.frontZ + 0.08 : 0.38))
    creel.rotation.x = -0.18
    creel.castShadow = true
    squashGroup.add(creel)
  }

  if (opts.withHammer) {
    const hammerGroup = new THREE.Group()
    hammerGroup.position.set(0.08, 0.02, 0.14)
    const handle = new THREE.Mesh(g.hammerHandle, opts.mats.darkWood)
    handle.position.y = 0.16
    handle.castShadow = true
    hammerGroup.add(handle)
    const head = new THREE.Mesh(g.hammerHead, opts.mats.wood)
    head.rotation.z = Math.PI * 0.5
    head.position.y = 0.35
    head.castShadow = true
    hammerGroup.add(head)
    rightArmPivot.add(hammerGroup)
  }

  const hatMount = new THREE.Group()
  hatMount.position.set(0, 0.80, 0)
  squashGroup.add(hatMount)
  // 真实 Agent 吉祥物不戴遮挡头顶造型的帽子，保持与创建头像 1:1 一致
  if (!mascot && opts.hat !== 'none') {
    populateBiuBlobHat(hatMount, opts.hat, opts.mats)
  }

  if (opts.scale && opts.scale !== 1) {
    root.scale.setScalar(opts.scale)
  }

  const grokReady = typeof window !== 'undefined' && Boolean(window.GROK_GEO)
  const mascotKey = mascot ? `${mascot.shape}:${mascot.color}:${mascot.eye}:${grokReady ? '1' : '0'}` : ''

  return {
    root,
    squashGroup,
    bodyMesh,
    facePivot,
    leftEye,
    rightEye,
    rightArmPivot,
    leftArmPivot,
    hatMount,
    bodyMat,
    mascotKey,
    blinkPhase: (opts.seed ?? Math.random()) * 11.3,
  }
}

/** 驱动小 Biu / 3D 吉祥物周期性可爱眨眼（零分配，60fps 友好） */
export function updateBiuBlobBlink(rig: BiuBlobRig, time: number): void {
  const cycle = (time + rig.blinkPhase) % 4.6
  const blink = cycle > 4.44 ? Math.max(0.12, Math.abs(Math.cos(((cycle - 4.44) / 0.16) * Math.PI))) : 1
  rig.leftEye.scale.y = blink
  rig.rightEye.scale.y = blink
}
