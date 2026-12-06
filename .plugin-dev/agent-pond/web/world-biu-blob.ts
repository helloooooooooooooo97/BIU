/**
 * BIU 小岛核心视觉 IP：3D 珠光果冻小 Biu（Biu Blob Mascot）共用程序化建模模块
 * - 精准还原 BIU 品牌吉祥物的圆润果冻团子轮廓 + 标志性微微倾斜的双白椭圆大眼（支持周期性可爱眨眼）
 * - 支持 6 款迷你配饰帽（草帽 / 渔夫帽 / 潜水护目镜 / 船长帽 / 黄色施工安全帽 / 无帽）、竹编鱼篓与迷你木锤
 * - 共享静态几何体，60fps 下支持 Q 弹果冻挤压拉伸（squash & stretch）动画
 */
import * as THREE from 'three'
import type { AtollMaterialLibrary } from './pbr-textures.ts'

export type BiuBlobHat = 'straw' | 'bucket' | 'goggles' | 'captain' | 'hardhat' | 'none'

export interface BiuBlobRig {
  /** 根容器（用于放置位置与朝向） */
  root: THREE.Group
  /** 弹性缩放容器（所有 Q 弹 squash & stretch 动画施加在此节点，底部原点 y=0 严丝合缝贴地） */
  squashGroup: THREE.Group
  /** 左/右白眼节点（用于周期性可爱眨眼） */
  leftEye: THREE.Mesh
  rightEye: THREE.Mesh
  /** 右侧手臂/小鳍枢轴（用于握鱼竿或挥动施工小木锤） */
  rightArmPivot: THREE.Group
  /** 左侧手臂/小鳍枢轴 */
  leftArmPivot: THREE.Group
  /** 帽子挂点容器（支持运行时热切换帽饰） */
  hatMount: THREE.Group
  /** 果冻主体材质（支持热切换极光主题色） */
  bodyMat: THREE.MeshStandardMaterial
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

function getSharedBlobGeos(): SharedBlobGeos {
  if (sharedBlobGeos) return sharedBlobGeos

  // 软萌饱满略微上收的果冻团子轮廓（底平贴地 y=0，顶圆 y=0.84，宽 ~0.78m，远景极具辨识度）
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

  const arm = new THREE.CapsuleGeometry(0.062, 0.15, 5, 8)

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

export function createBiuBlobCharacter(opts: {
  color: string
  hat: BiuBlobHat
  mats: AtollMaterialLibrary
  scale?: number
  withCreel?: boolean
  withHammer?: boolean
  seed?: number
}): BiuBlobRig {
  const g = getSharedBlobGeos()
  const root = new THREE.Group()
  const squashGroup = new THREE.Group()
  root.add(squashGroup)

  const baseColor = new THREE.Color(opts.color || '#26d09c')
  const bodyMat = new THREE.MeshStandardMaterial({
    color: baseColor,
    emissive: baseColor.clone().multiplyScalar(0.22),
    emissiveIntensity: 0.65,
    roughness: 0.22,
    metalness: 0.06,
  })

  const bodyMesh = new THREE.Mesh(g.body, bodyMat)
  bodyMesh.castShadow = true
  bodyMesh.receiveShadow = true
  squashGroup.add(bodyMesh)

  // BIU 标志性微微歪头大白椭圆双眼（对应 brand-mascot.tsx 经典比例）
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

  // 微微泛粉红的可爱腮红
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

  // 肉嘟嘟果冻小手/小鳍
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
    leftEye,
    rightEye,
    rightArmPivot,
    leftArmPivot,
    hatMount,
    bodyMat,
    blinkPhase: (opts.seed ?? Math.random()) * 11.3,
  }
}

/** 驱动小 Biu 周期性可爱眨眼与 Q 弹呼吸缩放（零分配，60fps 友好） */
export function updateBiuBlobBlink(rig: BiuBlobRig, time: number): void {
  const cycle = (time + rig.blinkPhase) % 4.6
  const blink = cycle > 4.44 ? Math.max(0.12, Math.abs(Math.cos(((cycle - 4.44) / 0.16) * Math.PI))) : 1
  rig.leftEye.scale.y = blink
  rig.rightEye.scale.y = blink
}
