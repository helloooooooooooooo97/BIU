/**
 * BIU 小岛核心视觉 IP：
 * - 真实 Agent 钓手模式（传入 `mascot`）：直接用 Canvas2D 以 512×512 高清渲染 BIU 原生 2D 矢量吉祥物（18 造型 × 11 色系弥散渐变 × 25 眼型 + 可爱眨眼帧），
 *   以面向镜头的 2.5D 纸片马力欧风立牌 + 地面柔和接触投影呈现在 3D 岛屿上，色彩丝滑通透、100% 还原 2D 头像颜值，且完整保留 Q 弹挤压/弹跳/眨眼/垂钓持竿动画
 * - 经典 NPC 模式（未传 `mascot`，如快艇船长 / 施工小 Biu）：保留圆润 3D 果冻团子造型与配饰帽
 */
import * as THREE from 'three'
import type { AgentMascot } from '../shared/types.ts'
import { AGENT_MASCOT_SWATCH } from '../shared/types.ts'
import { buildAgentMascotMesh, fallbackShapePath, type GrokGeoData } from './mascot-avatar.tsx'
import type { AtollMaterialLibrary } from './pbr-textures.ts'

export type BiuBlobHat = 'straw' | 'bucket' | 'goggles' | 'captain' | 'hardhat' | 'none'

export interface BiuBlobRig {
  /** 根容器（用于放置位置与朝向） */
  root: THREE.Group
  /** 弹性缩放容器（所有 Q 弹 squash & stretch 动画施加在此节点，底部原点 y=0 严丝合缝贴地） */
  squashGroup: THREE.Group
  /** 2.5D 吉祥物立牌水平朝向容器（每帧面向相机，确保 360° 环视始终露出正面五官） */
  billboardPivot: THREE.Group | null
  /** 身体网格 */
  bodyMesh: THREE.Mesh
  /** 左/右白眼节点（经典 3D 果冻模式使用） */
  leftEye: THREE.Object3D | null
  rightEye: THREE.Object3D | null
  /** 2.5D 吉祥物睁眼/闭眼高清贴图（零分配眨眼切换） */
  openSpriteTex: THREE.CanvasTexture | null
  blinkSpriteTex: THREE.CanvasTexture | null
  /** 2.5D 吉祥物材质（与 bodyMat 区分，保证不受夜海光照变灰发脏） */
  spriteMat: THREE.MeshBasicMaterial | null
  /** 右侧手臂/小鳍枢轴（用于握鱼竿或挥动施工小木锤） */
  rightArmPivot: THREE.Group
  /** 左侧手臂/小鳍枢轴 */
  leftArmPivot: THREE.Group
  /** 帽子挂点容器（经典 3D NPC 模式使用） */
  hatMount: THREE.Group
  /** 经典 3D 果冻主体材质 */
  bodyMat: THREE.MeshStandardMaterial
  /** 当前应用的吉祥物签名（用于检测变更与 GROK_GEO 加载完成后的热升级） */
  mascotKey: string
  /** 眨眼相位偏移 */
  blinkPhase: number
}

interface SharedBlobGeos {
  body: THREE.LatheGeometry
  spritePlane: THREE.PlaneGeometry
  contactShadow: THREE.CircleGeometry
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
let sharedContactShadowMat: THREE.MeshBasicMaterial | null = null
const mascotSpriteCache = new Map<string, { openTex: THREE.CanvasTexture; blinkTex: THREE.CanvasTexture }>()
const scratchCamLocal = new THREE.Vector3()

function getSharedBlobGeos(): SharedBlobGeos {
  if (sharedBlobGeos) return sharedBlobGeos

  // 软萌饱满略微上收的果冻团子轮廓（经典 NPC 使用）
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

  // 2.5D 高清吉祥物立牌（宽 1.04m × 高 1.04m，底边自然落于 y=0）
  const spritePlane = new THREE.PlaneGeometry(1.04, 1.04)
  spritePlane.translate(0, 0.50, 0)

  const contactShadow = new THREE.CircleGeometry(0.34, 20)
  contactShadow.rotateX(-Math.PI * 0.5)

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
    spritePlane,
    contactShadow,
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

function getSharedContactShadowMat(): THREE.MeshBasicMaterial {
  if (!sharedContactShadowMat) {
    sharedContactShadowMat = new THREE.MeshBasicMaterial({
      color: '#04121c',
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    })
  }
  return sharedContactShadowMat
}

// ============================================================================
// 512×512 高清 2D 矢量吉祥物 Canvas 渲染器（睁眼帧 + 可爱眨眼帧，与侧栏 2D 头像 100% 同画质）
// ============================================================================

function drawMascotFrameCanvas(
  mascot: AgentMascot,
  grokGeo: GrokGeoData | undefined,
  blinking: boolean,
): THREE.CanvasTexture | null {
  if (typeof document === 'undefined' || typeof Path2D === 'undefined') return null
  const SIZE = 512
  const canvas = document.createElement('canvas')
  canvas.width = SIZE
  canvas.height = SIZE
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const shapeSpec = grokGeo?.shapes?.[mascot.shape]
  const pathStr = shapeSpec?.path || fallbackShapePath(mascot.shape)
  const vb = grokGeo?.viewBox ?? { minX: -15, minY: -15, width: 259, height: 259 }
  const mesh = buildAgentMascotMesh(mascot.color, mascot.shape)

  const pad = 26
  const scale = (SIZE - pad * 2) / Math.max(vb.width, vb.height)
  const offsetX = pad - vb.minX * scale
  const offsetY = pad - vb.minY * scale

  const bodyPath = new Path2D(pathStr)

  ctx.save()
  ctx.translate(offsetX, offsetY)
  ctx.scale(scale, scale)

  // 1. 柔和外轮廓微光（在深色夜海与亮色沙滩上均清晰通透）
  ctx.save()
  ctx.shadowColor = 'rgba(4, 16, 28, 0.46)'
  ctx.shadowBlur = 16
  ctx.shadowOffsetY = 6
  ctx.fillStyle = mesh.baseA
  ctx.fill(bodyPath)
  ctx.restore()

  // 2. 严格裁剪至吉祥物本体轮廓，逐层绘制 BIU 同款 4 光团弥散珠光渐变
  ctx.save()
  ctx.clip(bodyPath)

  const baseGrad = ctx.createLinearGradient(vb.minX, vb.minY, vb.minX + vb.width, vb.minY + vb.height)
  baseGrad.addColorStop(0, mesh.baseA)
  baseGrad.addColorStop(1, mesh.baseB)
  ctx.fillStyle = baseGrad
  ctx.fillRect(vb.minX, vb.minY, vb.width, vb.height)

  for (const orb of mesh.orbs) {
    const ox = vb.minX + (orb.cx / 100) * vb.width
    const oy = vb.minY + (orb.cy / 100) * vb.height
    const r = (orb.r / 100) * Math.max(vb.width, vb.height)
    const g = ctx.createRadialGradient(ox, oy, 0, ox, oy, r)
    g.addColorStop(0, orb.color)
    g.addColorStop(0.46, `${orb.color}73`)
    g.addColorStop(1, `${orb.color}00`)
    ctx.globalAlpha = orb.opacity
    ctx.fillStyle = g
    ctx.fillRect(vb.minX, vb.minY, vb.width, vb.height)
  }
  ctx.globalAlpha = 1

  // 3. 左上丝滑珠光高光 + 底部轻柔体积暗角
  const gx = vb.minX + vb.width * 0.34
  const gy = vb.minY + vb.height * 0.28
  const gr = Math.max(vb.width, vb.height) * 0.66
  const sheen = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr)
  sheen.addColorStop(0, 'rgba(255, 255, 255, 0.48)')
  sheen.addColorStop(0.42, 'rgba(255, 255, 255, 0.10)')
  sheen.addColorStop(0.78, 'rgba(0, 0, 0, 0.06)')
  sheen.addColorStop(1, 'rgba(0, 0, 0, 0.22)')
  ctx.fillStyle = sheen
  ctx.fillRect(vb.minX, vb.minY, vb.width, vb.height)

  // 4. 精致内描边高光，提升 2D 绘本感
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)'
  ctx.lineWidth = 4.5
  ctx.stroke(bodyPath)
  ctx.restore()

  // 5. 精致外轮廓细边，防止深色主题下边缘发虚
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)'
  ctx.lineWidth = 2.4
  ctx.stroke(bodyPath)

  // 6. 绘制精确五官（睁眼帧直接使用 GROK_GEO.eyes[eye]，眨眼帧画可爱弯弯闭眼线）
  const frame =
    grokGeo?.eyes?.[Math.min(Math.max(0, mascot.eye | 0), (grokGeo?.eyes?.length ?? 1) - 1)] ??
    grokGeo?.eyes?.[0]

  if (grokGeo && frame && frame.length >= 2) {
    const face = shapeSpec?.face ?? {}
    const Re = grokGeo.Re ?? 114.27
    const fx = face.x ?? 0
    const fy = face.y ?? 0
    const sx = (face.sx ?? 1) * 1.18
    const sy = face.sy ?? 1

    ctx.save()
    ctx.translate(Re + fx, Re + fy)
    ctx.scale(sx, sy)
    ctx.translate(-Re, -Re)

    for (const poly of [frame[0], frame[1]]) {
      if (!poly || poly.length < 3) continue
      if (blinking) {
        let minX = Infinity
        let maxX = -Infinity
        let sumY = 0
        for (const [px, py] of poly) {
          if (px < minX) minX = px
          if (px > maxX) maxX = px
          sumY += py
        }
        const cy = sumY / poly.length
        const cx = (minX + maxX) * 0.5
        const hw = Math.max(8, (maxX - minX) * 0.48)
        ctx.beginPath()
        ctx.moveTo(cx - hw, cy + 2)
        ctx.quadraticCurveTo(cx, cy - 6, cx + hw, cy + 2)
        ctx.strokeStyle = '#ffffff'
        ctx.lineWidth = 6.5
        ctx.lineCap = 'round'
        ctx.stroke()
      } else {
        ctx.beginPath()
        ctx.moveTo(poly[0][0], poly[0][1])
        for (let i = 1; i < poly.length; i += 1) {
          ctx.lineTo(poly[i][0], poly[i][1])
        }
        ctx.closePath()
        ctx.strokeStyle = 'rgba(15, 23, 42, 0.24)'
        ctx.lineWidth = 3.2
        ctx.stroke()
        ctx.fillStyle = '#ffffff'
        ctx.fill()
      }
    }
    ctx.restore()
  } else {
    // 无 GROK_GEO 时的回退可爱大眼
    for (const cx of [91, 151]) {
      if (blinking) {
        ctx.beginPath()
        ctx.moveTo(cx - 12, 121)
        ctx.quadraticCurveTo(cx, 113, cx + 12, 121)
        ctx.strokeStyle = '#ffffff'
        ctx.lineWidth = 6
        ctx.lineCap = 'round'
        ctx.stroke()
      } else {
        ctx.beginPath()
        ctx.ellipse(cx, 119, 13, 18, 0, 0, Math.PI * 2)
        ctx.strokeStyle = 'rgba(15, 23, 42, 0.24)'
        ctx.lineWidth = 3
        ctx.stroke()
        ctx.fillStyle = '#ffffff'
        ctx.fill()
      }
    }
  }

  ctx.restore()

  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.generateMipmaps = true
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.anisotropy = 4
  tex.needsUpdate = true
  return tex
}

function getMascotSpriteTextures(
  mascot: AgentMascot,
): { openTex: THREE.CanvasTexture; blinkTex: THREE.CanvasTexture } | null {
  const grokGeo = typeof window !== 'undefined' ? window.GROK_GEO : undefined
  const key = `${mascot.shape}:${mascot.color}:${mascot.eye}:${grokGeo ? '1' : '0'}`
  const cached = mascotSpriteCache.get(key)
  if (cached) return cached

  const openTex = drawMascotFrameCanvas(mascot, grokGeo, false)
  const blinkTex = drawMascotFrameCanvas(mascot, grokGeo, true)
  if (!openTex || !blinkTex) return null

  const entry = { openTex, blinkTex }
  mascotSpriteCache.set(key, entry)
  return entry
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

  const pair = getMascotSpriteTextures(mascot)
  if (pair && rig.spriteMat) {
    rig.openSpriteTex = pair.openTex
    rig.blinkSpriteTex = pair.blinkTex
    rig.spriteMat.map = pair.openTex
    rig.spriteMat.needsUpdate = true
  }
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
  const bodyMat = new THREE.MeshStandardMaterial({
    color: baseColor,
    emissive: baseColor.clone().multiplyScalar(0.22),
    emissiveIntensity: 0.62,
    roughness: 0.22,
    metalness: 0.06,
  })

  // === 分支 A：真实 Agent 钓手 -> 512×512 高清 2.5D 矢量吉祥物立牌（100% 还原 2D 颜值，拒绝丑陋棱角建模） ===
  if (mascot) {
    const billboardPivot = new THREE.Group()
    squashGroup.add(billboardPivot)

    const pair = getMascotSpriteTextures(mascot)
    const spriteMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      map: pair?.openTex ?? null,
      transparent: true,
      alphaTest: 0.06,
      side: THREE.DoubleSide,
      toneMapped: false,
    })
    const bodyMesh = new THREE.Mesh(g.spritePlane, spriteMat)
    bodyMesh.renderOrder = 2
    billboardPivot.add(bodyMesh)

    // 柔和接地接触投影圆片，让 2.5D 立牌自然融于 3D 栈桥/礁石/沙滩
    const shadowDisc = new THREE.Mesh(g.contactShadow, getSharedContactShadowMat())
    shadowDisc.position.y = 0.014
    root.add(shadowDisc)

    // 保留右侧隐形持竿枢轴（不画突兀 3D 肉球手臂，让 3D 竹钓竿自然从吉祥物侧方探出）
    const leftArmPivot = new THREE.Group()
    leftArmPivot.position.set(-0.34, 0.34, 0.04)
    squashGroup.add(leftArmPivot)

    const rightArmPivot = new THREE.Group()
    rightArmPivot.position.set(0.32, 0.34, 0.08)
    squashGroup.add(rightArmPivot)

    const hatMount = new THREE.Group()
    hatMount.position.set(0, 0.96, 0)
    squashGroup.add(hatMount)

    if (opts.scale && opts.scale !== 1) {
      root.scale.setScalar(opts.scale)
    }

    const grokReady = typeof window !== 'undefined' && Boolean(window.GROK_GEO)
    return {
      root,
      squashGroup,
      billboardPivot,
      bodyMesh,
      leftEye: null,
      rightEye: null,
      openSpriteTex: pair?.openTex ?? null,
      blinkSpriteTex: pair?.blinkTex ?? null,
      spriteMat,
      rightArmPivot,
      leftArmPivot,
      hatMount,
      bodyMat,
      mascotKey: `${mascot.shape}:${mascot.color}:${mascot.eye}:${grokReady ? '1' : '0'}`,
      blinkPhase: (opts.seed ?? Math.random()) * 11.3,
    }
  }

  // === 分支 B：经典 3D 果冻小 Biu NPC（快艇船长 / 施工小 Biu 工匠） ===
  const bodyMesh = new THREE.Mesh(g.body, bodyMat)
  bodyMesh.castShadow = true
  bodyMesh.receiveShadow = true
  squashGroup.add(bodyMesh)

  const eyeMat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    emissive: '#ffffff',
    emissiveIntensity: 0.35,
    roughness: 0.12,
  })
  const leftEye = new THREE.Mesh(g.eye, eyeMat)
  leftEye.position.set(-0.115, 0.44, 0.365)
  leftEye.rotation.set(-0.08, -0.22, 0.11)
  squashGroup.add(leftEye)

  const rightEye = new THREE.Mesh(g.eye, eyeMat)
  rightEye.position.set(0.115, 0.47, 0.365)
  rightEye.rotation.set(-0.08, 0.22, -0.09)
  squashGroup.add(rightEye)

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

  const leftArmPivot = new THREE.Group()
  leftArmPivot.position.set(-0.37, 0.34, 0.08)
  const leftArm = new THREE.Mesh(g.arm, bodyMat)
  leftArm.position.set(-0.04, -0.05, 0.06)
  leftArm.rotation.set(0.4, 0, 0.65)
  leftArm.castShadow = true
  leftArmPivot.add(leftArm)
  squashGroup.add(leftArmPivot)

  const rightArmPivot = new THREE.Group()
  rightArmPivot.position.set(0.37, 0.34, 0.08)
  const rightArm = new THREE.Mesh(g.arm, bodyMat)
  rightArm.position.set(0.04, -0.05, 0.06)
  rightArm.rotation.set(0.4, 0, -0.65)
  rightArm.castShadow = true
  rightArmPivot.add(rightArm)
  squashGroup.add(rightArmPivot)

  if (opts.withCreel) {
    const creel = new THREE.Mesh(g.creel, opts.mats.wood)
    creel.position.set(0, 0.20, -0.38)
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
  hatMount.position.set(0, 0.78, 0)
  squashGroup.add(hatMount)
  populateBiuBlobHat(hatMount, opts.hat, opts.mats)

  if (opts.scale && opts.scale !== 1) {
    root.scale.setScalar(opts.scale)
  }

  return {
    root,
    squashGroup,
    billboardPivot: null,
    bodyMesh,
    leftEye,
    rightEye,
    openSpriteTex: null,
    blinkSpriteTex: null,
    spriteMat: null,
    rightArmPivot,
    leftArmPivot,
    hatMount,
    bodyMat,
    mascotKey: '',
    blinkPhase: (opts.seed ?? Math.random()) * 11.3,
  }
}

/** 驱动 2.5D 吉祥物立牌水平朝向相机，保证 360° 环视始终露出精致正面头像（零分配） */
export function updateBiuBlobBillboard(rig: BiuBlobRig, cameraWorldPos: THREE.Vector3): void {
  if (!rig.billboardPivot) return
  scratchCamLocal.copy(cameraWorldPos)
  rig.squashGroup.worldToLocal(scratchCamLocal)
  rig.billboardPivot.rotation.y = Math.atan2(scratchCamLocal.x, scratchCamLocal.z)
}

/** 驱动小 Biu / 2.5D 吉祥物周期性可爱眨眼（零分配，60fps 友好） */
export function updateBiuBlobBlink(rig: BiuBlobRig, time: number): void {
  const cycle = (time + rig.blinkPhase) % 4.6
  if (rig.spriteMat && rig.openSpriteTex && rig.blinkSpriteTex) {
    const isClosed = cycle > 4.46
    const targetTex = isClosed ? rig.blinkSpriteTex : rig.openSpriteTex
    if (rig.spriteMat.map !== targetTex) {
      rig.spriteMat.map = targetTex
      rig.spriteMat.needsUpdate = true
    }
    return
  }
  const blink = cycle > 4.44 ? Math.max(0.12, Math.abs(Math.cos(((cycle - 4.44) / 0.16) * Math.PI))) : 1
  if (rig.leftEye) rig.leftEye.scale.y = blink
  if (rig.rightEye) rig.rightEye.scale.y = blink
}
