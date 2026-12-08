/**
 * BIU 环球钓场 · 海南西沙玻璃海 3D 沉浸式海底世界（world-underwater.ts）
 * - 专为「跳海潜水」打造的南海珊瑚花园生态：
 *   1. 多样化活体珊瑚礁群（鹿角珊瑚 / 桌形脑纹珊瑚 / 摇曳发光海葵 / 西沙巨型开合珍珠砗磲贝 / 沙滩五角海星）
 *   2. 68 株随暗流柔美摆动的翠绿海草与海带林
 *   3. 68 条中深层热带鱼群（蓝倒吊群 / 金黑蝴蝶鱼群 / 海葵小丑鱼 / 闪光沙丁鱼群）+ 2 只优雅划水绿海龟
 *   4. 14 道海底丁达尔阳光圣光柱 + 90 颗水下浮游光点（夜海变身荧光浮游生物）+ 24 颗潜水上升气泡
 * - 共享几何体与零 GC update() 循环，锁定 60fps 丝滑潜水体验。
 */
import * as THREE from 'three'
import { hashUnit, sampleTerrainHeight, type IslandPlacement, type WorldMood } from './atoll-layout.ts'
import type { AtollMaterialLibrary } from './pbr-textures.ts'

export interface XishaUnderwaterWorld {
  group: THREE.Group
  update: (
    time: number,
    dt: number,
    opts: {
      diverPos: THREE.Vector3
      isDiving: boolean
      underwaterBlend: number
      mood: WorldMood
    },
  ) => void
  dispose: () => void
}

const TAU = Math.PI * 2

interface ReefFishActor {
  root: THREE.Group
  tail: THREE.Object3D
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  baseY: number
  bobAmp: number
  bobFreq: number
  phase: number
  tailFreq: number
  prevX: number
  prevZ: number
}

interface SeaTurtleActor {
  root: THREE.Group
  flipperL: THREE.Group
  flipperR: THREE.Group
  homeX: number
  homeZ: number
  orbitRx: number
  orbitRz: number
  angle: number
  angularVel: number
  baseY: number
  phase: number
  prevX: number
  prevZ: number
}

interface ClamActor {
  upperShell: THREE.Group
  pearl: THREE.Mesh
  phase: number
}

interface SwayPlant {
  obj: THREE.Object3D
  baseRotX: number
  baseRotZ: number
  phase: number
  speed: number
  amp: number
}

interface GodRayShaft {
  mesh: THREE.Mesh
  baseX: number
  baseZ: number
  phase: number
  baseOpacity: number
}

interface BubbleParticle {
  mesh: THREE.Mesh
  ox: number
  oz: number
  phase: number
  speed: number
  radius: number
}

function mergeGeos(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const list = geos.map((g) => {
    const ni = g.index ? g.toNonIndexed() : g.clone()
    if (!ni.getAttribute('normal')) ni.computeVertexNormals()
    return ni
  })
  let totalVerts = 0
  for (const g of list) totalVerts += g.getAttribute('position').count
  const positions = new Float32Array(totalVerts * 3)
  const normals = new Float32Array(totalVerts * 3)
  let offset = 0
  for (const g of list) {
    const p = g.getAttribute('position') as THREE.BufferAttribute
    const n = g.getAttribute('normal') as THREE.BufferAttribute
    for (let i = 0; i < p.count; i += 1) {
      const idx = (offset + i) * 3
      positions[idx] = p.getX(i)
      positions[idx + 1] = p.getY(i)
      positions[idx + 2] = p.getZ(i)
      normals[idx] = n.getX(i)
      normals[idx + 1] = n.getY(i)
      normals[idx + 2] = n.getZ(i)
    }
    offset += p.count
    g.dispose()
  }
  const merged = new THREE.BufferGeometry()
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
  merged.computeBoundingSphere()
  return merged
}

function createOrganicRockGeo(radius: number, seed: number, squashY = 0.62): THREE.BufferGeometry {
  const geo = new THREE.IcosahedronGeometry(radius, 2)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i += 1) {
    const x = pos.getX(i)
    const y = pos.getY(i)
    const z = pos.getZ(i)
    const n =
      Math.sin(x * 3.1 + seed * 9.3) *
      Math.cos(y * 2.7 - seed * 6.1) *
      Math.sin(z * 3.3 + seed * 4.7)
    const k = 1 + n * 0.22
    pos.setXYZ(i, x * k, y * k * squashY, z * k)
  }
  geo.computeVertexNormals()
  return geo
}

function createStaghornCoralGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = []
  const branches: Array<[number, number, number, number]> = [
    [0.0, 0.78, 0.0, 0.065],
    [0.28, 0.64, 0.16, 0.052],
    [-0.3, 0.6, 0.14, 0.052],
    [0.14, 0.56, -0.26, 0.048],
    [-0.18, 0.52, -0.22, 0.048],
    [0.42, 0.44, -0.08, 0.042],
    [-0.4, 0.42, -0.06, 0.042],
  ]
  for (const [dx, dy, dz, r] of branches) {
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(dx * 0.45, dy * 0.55, dz * 0.45),
      new THREE.Vector3(dx, dy, dz),
    ])
    parts.push(new THREE.TubeGeometry(curve, 7, r, 6, false))
    const tip = new THREE.SphereGeometry(r * 1.15, 7, 6)
    tip.translate(dx, dy, dz)
    parts.push(tip)
  }
  return mergeGeos(parts)
}

function createTableCoralGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = []
  const stem = new THREE.CylinderGeometry(0.14, 0.22, 0.34, 8)
  stem.translate(0, 0.17, 0)
  parts.push(stem)
  const tiers: Array<[number, number, number, number]> = [
    [0, 0.36, 0, 0.68],
    [0.26, 0.52, 0.16, 0.46],
    [-0.24, 0.48, -0.18, 0.42],
  ]
  for (const [tx, ty, tz, rad] of tiers) {
    const disc = new THREE.CylinderGeometry(rad, rad * 0.76, 0.11, 14)
    disc.translate(tx, ty, tz)
    parts.push(disc)
  }
  return mergeGeos(parts)
}

function createStarfishGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = []
  const center = new THREE.SphereGeometry(0.11, 8, 6)
  center.scale(1, 0.42, 1)
  parts.push(center)
  for (let i = 0; i < 5; i += 1) {
    const a = (i / 5) * TAU
    const arm = new THREE.ConeGeometry(0.068, 0.32, 6)
    arm.rotateZ(-Math.PI * 0.5)
    arm.scale(1, 0.45, 1)
    arm.translate(0.17, 0, 0)
    arm.rotateY(a)
    parts.push(arm)
  }
  return mergeGeos(parts)
}

function createKelpClusterGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = []
  for (let i = 0; i < 5; i += 1) {
    const a = (i / 5) * TAU + i * 0.3
    const ox = Math.cos(a) * 0.14
    const oz = Math.sin(a) * 0.14
    const h = 0.95 + (i % 3) * 0.38
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(ox, 0, oz),
      new THREE.Vector3(ox + Math.cos(a) * 0.16, h * 0.42, oz + Math.sin(a) * 0.14),
      new THREE.Vector3(ox - Math.sin(a) * 0.14, h * 0.78, oz + Math.cos(a) * 0.16),
      new THREE.Vector3(ox + Math.cos(a) * 0.08, h, oz - Math.sin(a) * 0.08),
    ])
    const blade = new THREE.TubeGeometry(curve, 8, 0.036, 5, false)
    blade.scale(1.4, 1.0, 0.42)
    parts.push(blade)
  }
  return mergeGeos(parts)
}

function createReefFishBodyGeo(rx = 0.065, ry = 0.12, rz = 0.21): THREE.BufferGeometry {
  const geo = new THREE.SphereGeometry(1, 14, 10)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i += 1) {
    const x = pos.getX(i)
    const y = pos.getY(i)
    const z = pos.getZ(i)
    const taper = z < 0 ? 1 + z * 0.48 : 1 - z * 0.12
    pos.setXYZ(i, x * rx * Math.max(0.3, taper), y * ry * Math.max(0.35, taper), z * rz)
  }
  geo.computeVertexNormals()
  return geo
}

function createFishTailFinGeo(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0, 0)
  shape.lineTo(-0.14, 0.11)
  shape.quadraticCurveTo(-0.08, 0, -0.14, -0.11)
  shape.closePath()
  const geo = new THREE.ShapeGeometry(shape, 4)
  geo.rotateY(Math.PI * 0.5)
  return geo
}

export function createXishaUnderwaterWorld(
  islands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
): XishaUnderwaterWorld {
  const group = new THREE.Group()
  group.name = 'xisha-underwater-world'

  const trackedGeos: THREE.BufferGeometry[] = []
  const trackedMats: THREE.Material[] = []
  const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => {
    trackedGeos.push(g)
    return g
  }
  const trackMat = <T extends THREE.Material>(m: T): T => {
    trackedMats.push(m)
    return m
  }

  const staghornGeo = trackGeo(createStaghornCoralGeo())
  const tableCoralGeo = trackGeo(createTableCoralGeo())
  const starfishGeo = trackGeo(createStarfishGeo())
  const kelpGeo = trackGeo(createKelpClusterGeo())
  const reefRockGeo = trackGeo(createOrganicRockGeo(0.68, 3.1, 0.54))
  const anemoneBaseGeo = trackGeo(new THREE.CylinderGeometry(0.18, 0.26, 0.22, 10))
  const anemoneTentacleGeo = trackGeo(new THREE.CapsuleGeometry(0.032, 0.26, 4, 8))
  const clamShellGeo = trackGeo(new THREE.SphereGeometry(0.42, 14, 10, 0, TAU, 0, Math.PI * 0.5))
  const pearlGeo = trackGeo(new THREE.SphereGeometry(0.085, 14, 12))

  // 鲜明通透的热带活体珊瑚材质（挂载西沙珊瑚礁法线贴图，近景质感细腻）
  const makeCoralMat = (hex: string, emissiveHex: string, emissiveIntensity = 0.22) => {
    const m = new THREE.MeshStandardMaterial({
      color: hex,
      emissive: emissiveHex,
      emissiveIntensity,
      roughness: 0.62,
      metalness: 0.04,
    })
    if (mats.coralRock.normalMap) {
      m.normalMap = mats.coralRock.normalMap
      m.normalScale = new THREE.Vector2(0.72, 0.72)
    }
    return trackMat(m)
  }

  const coralMats = [
    makeCoralMat('#ff6b6b', '#e11d48', 0.24), // 珊瑚红
    makeCoralMat('#fb923c', '#ea580c', 0.22), // 蜜桃橙
    makeCoralMat('#f472b6', '#db2777', 0.25), // 霓虹粉
    makeCoralMat('#a78bfa', '#7c3aed', 0.26), // 薰衣草紫
    makeCoralMat('#2dd4bf', '#0d9488', 0.24), // 翡翠薄荷
    makeCoralMat('#fbbf24', '#d97706', 0.22), // 珊瑚金
  ]
  const rockMat = trackMat(mats.coralRock.clone())
  rockMat.color.set('#6b8896')
  const kelpMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#22a67a',
      emissive: '#0d6e58',
      emissiveIntensity: 0.22,
      roughness: 0.68,
      side: THREE.DoubleSide,
    }),
  )
  const anemoneMats = [
    makeCoralMat('#f9a8d4', '#ec4899', 0.45),
    makeCoralMat('#5eead4', '#14b8a6', 0.45),
  ]
  const clamShellMat = makeCoralMat('#d9d4c7', '#7c8b96', 0.12)
  const clamMantleMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#38bdf8',
      emissive: '#2563eb',
      emissiveIntensity: 0.68,
      roughness: 0.24,
    }),
  )
  const pearlMat = trackMat(
    new THREE.MeshPhysicalMaterial({
      color: '#fffef8',
      emissive: '#e0f2fe',
      emissiveIntensity: 0.55,
      roughness: 0.08,
      metalness: 0.12,
      clearcoat: 1.0,
    }),
  )
  const starfishMats = [
    makeCoralMat('#ff7a45', '#c2410c', 0.25),
    makeCoralMat('#fb7185', '#be123c', 0.25),
  ]

  const swayPlants: SwayPlant[] = []
  const clams: ClamActor[] = []
  const anemoneSites: Array<{ x: number; y: number; z: number }> = []

  // --------------------------------------------------------------------------
  // 1. 沿环礁浅滩与海床分布 46 处热带珊瑚礁、海葵、巨型砗磲贝、海星与 68 株海草林
  // --------------------------------------------------------------------------
  const anchors = islands.length > 0 ? islands : [{ x: 0, z: 0, radius: 6.5, shoalRadius: 11.5 } as IslandPlacement]

  // 1a. 46 处珊瑚礁群（优先环绕小岛珊瑚斜坡与开阔海底，严格位于水下 -4.5 .. -0.75m）
  let placedCorals = 0
  for (let i = 0; i < 96 && placedCorals < 46; i += 1) {
    const anchor = anchors[i % anchors.length]
    const ang = hashUnit(`uw-ca:${i}`, 11) * TAU
    const ringBias = i % 3 === 0 ? 1.15 + hashUnit(`uw-cr:${i}`, 19) * 1.4 : 0.92 + hashUnit(`uw-cr:${i}`, 29) * 0.72
    const dist = anchor.radius + ringBias * 5.8
    const x = anchor.x + Math.cos(ang) * dist
    const z = anchor.z + Math.sin(ang) * dist
    const gy = sampleTerrainHeight(x, z, islands)
    if (gy > -0.75 || gy < -4.75) continue

    const cluster = new THREE.Group()
    cluster.position.set(x, gy - 0.06, z)
    cluster.rotation.y = ang * 1.7

    // 珊瑚礁岩底座
    const rockSc = 0.75 + hashUnit(`uw-rs:${i}`, 37) * 0.95
    const rock = new THREE.Mesh(reefRockGeo, rockMat)
    rock.scale.set(rockSc, rockSc * 0.65, rockSc * 0.88)
    cluster.add(rock)

    // 鹿角珊瑚 + 桌形珊瑚混搭
    const primaryMat = coralMats[placedCorals % coralMats.length]
    const accentMat = coralMats[(placedCorals + 2) % coralMats.length]
    const stag = new THREE.Mesh(staghornGeo, primaryMat)
    const stagSc = 0.82 + hashUnit(`uw-ss:${i}`, 43) * 0.68
    stag.position.set(0.18, 0.14, 0.1)
    stag.scale.setScalar(stagSc)
    cluster.add(stag)

    if (placedCorals % 2 === 0) {
      const table = new THREE.Mesh(tableCoralGeo, accentMat)
      table.position.set(-0.32, 0.08, -0.18)
      table.scale.setScalar(0.72 + (placedCorals % 3) * 0.22)
      cluster.add(table)
    }

    // 每隔 4 处添加一簇荧光摇曳海葵（吸引小丑鱼！）
    if (placedCorals % 4 === 1 && anemoneSites.length < 10) {
      const aneGroup = new THREE.Group()
      aneGroup.position.set(0.42, 0.16, -0.24)
      const aneMat = anemoneMats[anemoneSites.length % anemoneMats.length]
      const base = new THREE.Mesh(anemoneBaseGeo, aneMat)
      base.position.y = 0.08
      aneGroup.add(base)
      for (let t = 0; t < 7; t += 1) {
        const ta = (t / 7) * TAU
        const tent = new THREE.Mesh(anemoneTentacleGeo, aneMat)
        tent.position.set(Math.cos(ta) * 0.11, 0.26, Math.sin(ta) * 0.11)
        tent.rotation.set(Math.sin(ta) * 0.35, 0, -Math.cos(ta) * 0.35)
        aneGroup.add(tent)
      }
      cluster.add(aneGroup)
      swayPlants.push({
        obj: aneGroup,
        baseRotX: 0,
        baseRotZ: 0,
        phase: placedCorals * 1.1,
        speed: 1.9,
        amp: 0.1,
      })
      anemoneSites.push({ x: x + 0.42, y: gy + 0.3, z: z - 0.24 })
    }

    // 6 只西沙标志性巨型开合珍珠砗磲贝
    if (placedCorals % 7 === 2 && clams.length < 6) {
      const clamGroup = new THREE.Group()
      clamGroup.position.set(-0.55, 0.12, 0.45)
      clamGroup.rotation.y = ang
      const lowerShell = new THREE.Mesh(clamShellGeo, clamShellMat)
      lowerShell.rotation.x = Math.PI
      lowerShell.scale.set(1.2, 0.55, 0.95)
      clamGroup.add(lowerShell)
      const mantle = new THREE.Mesh(
        trackGeo(new THREE.SphereGeometry(0.32, 10, 8)),
        clamMantleMat,
      )
      mantle.scale.set(1.18, 0.25, 0.85)
      mantle.position.y = 0.04
      clamGroup.add(mantle)
      const pearl = new THREE.Mesh(pearlGeo, pearlMat)
      pearl.position.set(0, 0.1, 0.04)
      clamGroup.add(pearl)
      const upperPivot = new THREE.Group()
      upperPivot.position.set(0, 0.02, -0.34)
      const upperShell = new THREE.Mesh(clamShellGeo, clamShellMat)
      upperShell.position.set(0, 0, 0.34)
      upperShell.scale.set(1.2, 0.52, 0.95)
      upperPivot.add(upperShell)
      upperPivot.rotation.x = -0.52
      clamGroup.add(upperPivot)
      cluster.add(clamGroup)
      clams.push({ upperShell: upperPivot, pearl, phase: clams.length * 1.4 })
    }

    group.add(cluster)
    placedCorals += 1
  }

  // 1b. 16 颗海床五角海星 + 68 株摇曳海草森林
  for (let i = 0; i < 16; i += 1) {
    const anchor = anchors[i % anchors.length]
    const ang = hashUnit(`uw-st-a:${i}`, 53) * TAU
    const dist = anchor.radius + 3.2 + hashUnit(`uw-st-r:${i}`, 61) * 11.5
    const x = anchor.x + Math.cos(ang) * dist
    const z = anchor.z + Math.sin(ang) * dist
    const gy = sampleTerrainHeight(x, z, islands)
    if (gy > -0.65) continue
    const star = new THREE.Mesh(starfishGeo, starfishMats[i % starfishMats.length])
    star.position.set(x, gy + 0.05, z)
    star.rotation.y = ang * 2.1
    star.scale.setScalar(0.85 + hashUnit(`uw-st-s:${i}`, 67) * 0.55)
    group.add(star)
  }

  let placedKelp = 0
  for (let i = 0; i < 120 && placedKelp < 68; i += 1) {
    const anchor = anchors[i % anchors.length]
    const ang = hashUnit(`uw-ka:${i}`, 71) * TAU
    const dist = anchor.radius + 2.6 + hashUnit(`uw-kr:${i}`, 79) * 15.5
    const x = anchor.x + Math.cos(ang) * dist
    const z = anchor.z + Math.sin(ang) * dist
    const gy = sampleTerrainHeight(x, z, islands)
    if (gy > -1.05) continue
    const kelp = new THREE.Mesh(kelpGeo, kelpMat)
    kelp.position.set(x, gy - 0.04, z)
    const sc = 0.85 + hashUnit(`uw-ks:${i}`, 83) * 0.85
    kelp.scale.set(sc, sc * (0.9 + (i % 3) * 0.25), sc)
    kelp.rotation.y = ang
    group.add(kelp)
    swayPlants.push({
      obj: kelp,
      baseRotX: 0,
      baseRotZ: 0,
      phase: hashUnit(`uw-kp:${i}`, 89) * TAU,
      speed: 1.25 + (i % 4) * 0.18,
      amp: 0.13,
    })
    placedKelp += 1
  }

  // --------------------------------------------------------------------------
  // 2. 西沙中深层大鱼群（68 条热带鱼：蓝倒吊 + 金黑蝴蝶鱼 + 小丑鱼 + 闪光沙丁鱼群）
  // --------------------------------------------------------------------------
  const tangBodyGeo = trackGeo(createReefFishBodyGeo(0.068, 0.14, 0.22))
  const butterflyBodyGeo = trackGeo(createReefFishBodyGeo(0.052, 0.18, 0.19))
  const clownBodyGeo = trackGeo(createReefFishBodyGeo(0.058, 0.092, 0.165))
  const sardineBodyGeo = trackGeo(createReefFishBodyGeo(0.032, 0.052, 0.16))
  const fishTailGeo = trackGeo(createFishTailFinGeo())
  const stripeGeo = trackGeo(new THREE.BoxGeometry(0.125, 0.17, 0.046))

  const tangBlueMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#1d4ed8',
      emissive: '#2563eb',
      emissiveIntensity: 0.35,
      roughness: 0.22,
      metalness: 0.18,
    }),
  )
  const tangYellowMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#facc15',
      emissive: '#eab308',
      emissiveIntensity: 0.42,
      roughness: 0.24,
      side: THREE.DoubleSide,
    }),
  )
  const butterflyGoldMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#fde047',
      emissive: '#ca8a04',
      emissiveIntensity: 0.36,
      roughness: 0.22,
    }),
  )
  const fishDarkMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#0f172a',
      roughness: 0.35,
    }),
  )
  const clownOrangeMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#ff6b2b',
      emissive: '#ea580c',
      emissiveIntensity: 0.36,
      roughness: 0.25,
    }),
  )
  const clownWhiteMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#f1f5f9',
      emissiveIntensity: 0.28,
      roughness: 0.25,
    }),
  )
  const sardineSilverMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#bae6fd',
      emissive: '#38bdf8',
      emissiveIntensity: 0.46,
      roughness: 0.12,
      metalness: 0.65,
      side: THREE.DoubleSide,
    }),
  )

  const reefFish: ReefFishActor[] = []
  const pushReefFish = (
    root: THREE.Group,
    tail: THREE.Object3D,
    cfg: Omit<ReefFishActor, 'root' | 'tail' | 'prevX' | 'prevZ'>,
  ) => {
    const ix = cfg.homeX + Math.cos(cfg.angle) * cfg.orbitRx
    const iz = cfg.homeZ + Math.sin(cfg.angle) * cfg.orbitRz
    root.position.set(ix, cfg.baseY, iz)
    group.add(root)
    reefFish.push({ ...cfg, root, tail, prevX: ix, prevZ: iz })
  }

  // 2a. 24 条深浅层宝蓝黄尾「蓝倒吊」群
  for (let i = 0; i < 24; i += 1) {
    const anchor = anchors[i % anchors.length]
    const root = new THREE.Group()
    root.scale.setScalar(0.9 + hashUnit(`uw-tb:${i}`, 7) * 0.45)
    root.add(new THREE.Mesh(tangBodyGeo, tangBlueMat))
    const tail = new THREE.Mesh(fishTailGeo, tangYellowMat)
    tail.position.set(0, 0, -0.2)
    root.add(tail)
    const school = Math.floor(i / 6)
    const rx = anchor.radius + 4.8 + (school % 2) * 3.4 + (i % 3) * 0.55
    const rz = anchor.radius + 3.8 + (school % 2) * 2.8 + (i % 2) * 0.55
    pushReefFish(root, tail, {
      homeX: anchor.x,
      homeZ: anchor.z,
      orbitRx: rx,
      orbitRz: rz,
      angle: ((school * 1.65) + (i % 6) * 0.14) % TAU,
      angularVel: (school % 2 === 0 ? 1 : -1) * (0.16 + (school % 3) * 0.03),
      baseY: -1.45 - (i % 4) * 0.48,
      bobAmp: 0.16,
      bobFreq: 1.5,
      phase: i * 0.65,
      tailFreq: 7.4,
    })
  }

  // 2b. 16 条金黑条纹「热带蝴蝶鱼」群
  for (let i = 0; i < 16; i += 1) {
    const anchor = anchors[i % anchors.length]
    const root = new THREE.Group()
    root.scale.setScalar(0.92 + hashUnit(`uw-bf:${i}`, 13) * 0.42)
    root.add(new THREE.Mesh(butterflyBodyGeo, butterflyGoldMat))
    const band = new THREE.Mesh(stripeGeo, fishDarkMat)
    band.position.set(0, 0, 0.02)
    band.scale.set(0.92, 1.0, 1.0)
    root.add(band)
    const tail = new THREE.Mesh(fishTailGeo, butterflyGoldMat)
    tail.position.set(0, 0, -0.18)
    root.add(tail)
    const school = Math.floor(i / 4)
    pushReefFish(root, tail, {
      homeX: anchor.x + ((i % 2) - 0.5) * 3.2,
      homeZ: anchor.z + ((school % 2) - 0.5) * 3.2,
      orbitRx: anchor.radius + 5.6 + (i % 4) * 0.75,
      orbitRz: anchor.radius + 4.4 + (i % 3) * 0.65,
      angle: (school * 1.9 + (i % 4) * 0.18) % TAU,
      angularVel: (school % 2 === 0 ? -1 : 1) * 0.145,
      baseY: -1.8 - (i % 3) * 0.52,
      bobAmp: 0.2,
      bobFreq: 1.35,
      phase: i * 0.9,
      tailFreq: 6.8,
    })
  }

  // 2c. 10 条围绕发光海葵嬉戏的「橙白小丑鱼」
  for (let i = 0; i < 10; i += 1) {
    const site =
      anemoneSites.length > 0
        ? anemoneSites[i % anemoneSites.length]
        : { x: 8.0, y: -2.4, z: 8.0 }
    const root = new THREE.Group()
    root.scale.setScalar(0.88 + (i % 3) * 0.16)
    root.add(new THREE.Mesh(clownBodyGeo, clownOrangeMat))
    const stripe = new THREE.Mesh(stripeGeo, clownWhiteMat)
    stripe.scale.set(0.96, 0.62, 0.85)
    root.add(stripe)
    const tail = new THREE.Mesh(fishTailGeo, clownOrangeMat)
    tail.position.set(0, 0, -0.15)
    root.add(tail)
    pushReefFish(root, tail, {
      homeX: site.x,
      homeZ: site.z,
      orbitRx: 0.75 + (i % 2) * 0.38,
      orbitRz: 0.68 + (i % 3) * 0.28,
      angle: (i * 1.25) % TAU,
      angularVel: (i % 2 === 0 ? 1 : -1) * 0.68,
      baseY: Math.min(-0.95, site.y + 0.45 + (i % 2) * 0.22),
      bobAmp: 0.14,
      bobFreq: 2.3,
      phase: i * 1.1,
      tailFreq: 9.2,
    })
  }

  // 2d. 18 条同步编队银蓝「闪光沙丁鱼风暴」
  for (let i = 0; i < 18; i += 1) {
    const root = new THREE.Group()
    root.scale.setScalar(0.95 + (i % 3) * 0.14)
    root.add(new THREE.Mesh(sardineBodyGeo, sardineSilverMat))
    const tail = new THREE.Mesh(fishTailGeo, sardineSilverMat)
    tail.position.set(0, 0, -0.14)
    tail.scale.setScalar(0.68)
    root.add(tail)
    const lane = i % 3
    const row = Math.floor(i / 3)
    pushReefFish(root, tail, {
      homeX: anchors[0].x + 2.5,
      homeZ: anchors[0].z + 3.0,
      orbitRx: 11.2 + lane * 0.65,
      orbitRz: 8.6 + lane * 0.55,
      angle: (row * 0.11 + lane * 0.04) % TAU,
      angularVel: 0.24,
      baseY: -1.55 - (lane - 1) * 0.28,
      bobAmp: 0.12,
      bobFreq: 1.9,
      phase: i * 0.22,
      tailFreq: 10.5,
    })
  }

  // --------------------------------------------------------------------------
  // 3. 2 只治愈系「西沙绿海龟」（悠然划水伴游！）
  // --------------------------------------------------------------------------
  const turtleShellMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#3f7d58',
      emissive: '#1e4d34',
      emissiveIntensity: 0.18,
      roughness: 0.42,
      metalness: 0.08,
    }),
  )
  const turtleRimMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#c4a35a',
      roughness: 0.5,
    }),
  )
  const turtleSkinMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#6ea877',
      emissive: '#2f6342',
      emissiveIntensity: 0.16,
      roughness: 0.54,
    }),
  )
  const turtleEyeMat = trackMat(new THREE.MeshStandardMaterial({ color: '#0f172a', roughness: 0.1 }))

  const shellGeo = trackGeo(new THREE.SphereGeometry(0.54, 18, 12, 0, TAU, 0, Math.PI * 0.58))
  shellGeo.scale(0.86, 0.52, 1.15)
  const bellyGeo = trackGeo(new THREE.CylinderGeometry(0.42, 0.36, 0.08, 14))
  bellyGeo.scale(0.9, 1, 1.2)
  const headGeo = trackGeo(new THREE.SphereGeometry(0.15, 12, 10))
  headGeo.scale(0.85, 0.78, 1.15)
  const frontFlipperGeo = trackGeo(new THREE.SphereGeometry(0.24, 12, 8))
  frontFlipperGeo.scale(2.1, 0.16, 0.58)
  frontFlipperGeo.translate(0.32, 0, 0)
  const rearFlipperGeo = trackGeo(new THREE.SphereGeometry(0.14, 10, 6))
  rearFlipperGeo.scale(1.1, 0.16, 0.75)

  const turtles: SeaTurtleActor[] = []
  for (let t = 0; t < 2; t += 1) {
    const tRoot = new THREE.Group()
    tRoot.scale.setScalar(t === 0 ? 1.15 : 0.96)

    const shell = new THREE.Mesh(shellGeo, turtleShellMat)
    tRoot.add(shell)
    const rim = new THREE.Mesh(
      trackGeo(new THREE.TorusGeometry(0.47, 0.045, 8, 22)),
      turtleRimMat,
    )
    rim.rotation.x = Math.PI * 0.5
    rim.scale.set(0.86, 1.15, 1)
    rim.position.y = 0.02
    tRoot.add(rim)
    const belly = new THREE.Mesh(bellyGeo, turtleRimMat)
    belly.position.y = -0.02
    tRoot.add(belly)

    const head = new THREE.Mesh(headGeo, turtleSkinMat)
    head.position.set(0, 0.04, 0.68)
    tRoot.add(head)
    for (const sx of [-0.085, 0.085]) {
      const eye = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.028, 8, 6)), turtleEyeMat)
      eye.position.set(sx, 0.08, 0.78)
      tRoot.add(eye)
    }

    const flipperL = new THREE.Group()
    flipperL.position.set(0.36, 0.02, 0.28)
    flipperL.add(new THREE.Mesh(frontFlipperGeo, turtleSkinMat))
    tRoot.add(flipperL)

    const flipperR = new THREE.Group()
    flipperR.position.set(-0.36, 0.02, 0.28)
    const rfMesh = new THREE.Mesh(frontFlipperGeo, turtleSkinMat)
    rfMesh.scale.x = -1
    flipperR.add(rfMesh)
    tRoot.add(flipperR)

    for (const sx of [-0.24, 0.24]) {
      const rear = new THREE.Mesh(rearFlipperGeo, turtleSkinMat)
      rear.position.set(sx, -0.01, -0.56)
      rear.rotation.y = sx > 0 ? -0.45 : 0.45
      tRoot.add(rear)
    }

    const anchor = anchors[t % anchors.length]
    const rx = anchor.radius + 7.4 + t * 2.8
    const rz = anchor.radius + 5.8 + t * 2.2
    const startAng = t * 3.1 + 0.8
    const ix = anchor.x + Math.cos(startAng) * rx
    const iz = anchor.z + Math.sin(startAng) * rz
    const baseY = t === 0 ? -1.95 : -2.65
    tRoot.position.set(ix, baseY, iz)
    group.add(tRoot)

    turtles.push({
      root: tRoot,
      flipperL,
      flipperR,
      homeX: anchor.x,
      homeZ: anchor.z,
      orbitRx: rx,
      orbitRz: rz,
      angle: startAng,
      angularVel: (t === 0 ? 1 : -1) * 0.085,
      baseY,
      phase: t * 2.4,
      prevX: ix,
      prevZ: iz,
    })
  }

  // --------------------------------------------------------------------------
  // 4. 14 道海底丁达尔阳光圣光柱 + 90 颗水下浮游光点 + 24 颗潜水上升气泡
  //    （仅在潜水/水下视角显影，平时完全不干扰水面清澈观感！）
  // --------------------------------------------------------------------------
  const diveFxGroup = new THREE.Group()
  diveFxGroup.visible = false
  group.add(diveFxGroup)

  const godRayGeo = trackGeo(new THREE.CylinderGeometry(0.45, 2.15, 5.2, 12, 1, true))
  const godRayMats: THREE.MeshBasicMaterial[] = []
  const godRays: GodRayShaft[] = []
  for (let i = 0; i < 14; i += 1) {
    const a = (i / 14) * TAU + 0.35
    const r = 4.5 + (i % 4) * 5.8
    const rayMat = trackMat(
      new THREE.MeshBasicMaterial({
        color: '#a5f3fc',
        transparent: true,
        opacity: 0.09,
        side: THREE.DoubleSide,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    )
    godRayMats.push(rayMat)
    const mesh = new THREE.Mesh(godRayGeo, rayMat)
    const bx = Math.cos(a) * r
    const bz = Math.sin(a) * r
    mesh.position.set(bx, -2.35, bz)
    mesh.rotation.set(0.14, a, -0.18)
    diveFxGroup.add(mesh)
    godRays.push({
      mesh,
      baseX: bx,
      baseZ: bz,
      phase: i * 1.17,
      baseOpacity: 0.065 + (i % 3) * 0.025,
    })
  }

  // 90 颗围绕潜水员循环包裹的水下浮游微粒（白天如微光尘埃，夜海变荧光浮游生物！）
  const moteCount = 90
  const motePositions = new Float32Array(moteCount * 3)
  const moteSeeds = new Float32Array(moteCount * 3)
  for (let i = 0; i < moteCount; i += 1) {
    moteSeeds[i * 3] = (hashUnit(`uw-mx:${i}`, 101) - 0.5) * 20
    moteSeeds[i * 3 + 1] = hashUnit(`uw-my:${i}`, 103) * 4.4
    moteSeeds[i * 3 + 2] = (hashUnit(`uw-mz:${i}`, 107) - 0.5) * 20
    motePositions[i * 3] = moteSeeds[i * 3]
    motePositions[i * 3 + 1] = -0.3 - moteSeeds[i * 3 + 1]
    motePositions[i * 3 + 2] = moteSeeds[i * 3 + 2]
  }
  const moteGeo = trackGeo(new THREE.BufferGeometry())
  const motePosAttr = new THREE.BufferAttribute(motePositions, 3)
  moteGeo.setAttribute('position', motePosAttr)
  const moteMat = trackMat(
    new THREE.PointsMaterial({
      color: '#ccf9ff',
      size: 0.085,
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  )
  const motePoints = new THREE.Points(moteGeo, moteMat)
  motePoints.frustumCulled = false
  diveFxGroup.add(motePoints)

  // 24 颗潜水上升透明气泡
  const bubbleGeo = trackGeo(new THREE.SphereGeometry(0.052, 10, 8))
  const bubbleMat = trackMat(
    new THREE.MeshPhysicalMaterial({
      color: '#e0faff',
      emissive: '#7dd3fc',
      emissiveIntensity: 0.25,
      roughness: 0.05,
      transparent: true,
      opacity: 0.52,
      clearcoat: 1.0,
      depthWrite: false,
    }),
  )
  const bubbles: BubbleParticle[] = []
  for (let i = 0; i < 24; i += 1) {
    const mesh = new THREE.Mesh(bubbleGeo, bubbleMat)
    diveFxGroup.add(mesh)
    bubbles.push({
      mesh,
      ox: (hashUnit(`uw-bx:${i}`, 113) - 0.5) * 3.8,
      oz: (hashUnit(`uw-bz:${i}`, 127) - 0.5) * 3.8,
      phase: hashUnit(`uw-bp:${i}`, 131),
      speed: 0.26 + hashUnit(`uw-bs:${i}`, 137) * 0.22,
      radius: 0.45 + hashUnit(`uw-br:${i}`, 139) * 0.95,
    })
  }

  return {
    group,
    update(time, dt, opts) {
      const step = Math.min(Math.max(dt, 0.001), 0.05)

      // 1. 海草与海葵随海底洋流柔美摆动
      for (let i = 0; i < swayPlants.length; i += 1) {
        const p = swayPlants[i]
        p.obj.rotation.x = p.baseRotX + Math.sin(time * p.speed + p.phase) * p.amp
        p.obj.rotation.z = p.baseRotZ + Math.cos(time * (p.speed * 0.85) + p.phase) * p.amp
      }

      // 2. 西沙巨型砗磲贝缓缓呼吸开合 + 珍珠柔光
      for (let i = 0; i < clams.length; i += 1) {
        const c = clams[i]
        const openWave = 0.5 + 0.5 * Math.sin(time * 0.55 + c.phase)
        c.upperShell.rotation.x = -0.22 - openWave * 0.48
        c.pearl.scale.setScalar(0.92 + openWave * 0.16)
      }

      // 3. 68 条中深层热带鱼群巡游
      for (let i = 0; i < reefFish.length; i += 1) {
        const f = reefFish[i]
        f.angle += f.angularVel * step
        const nx = f.homeX + Math.cos(f.angle) * f.orbitRx
        const nz = f.homeZ + Math.sin(f.angle) * f.orbitRz
        const floorY = sampleTerrainHeight(nx, nz, islands) + 0.38
        const ny = Math.max(floorY, Math.min(-0.42, f.baseY + Math.sin(time * f.bobFreq + f.phase) * f.bobAmp))
        const vx = nx - f.prevX
        const vz = nz - f.prevZ
        if (vx * vx + vz * vz > 1e-8) {
          f.root.rotation.y = Math.atan2(vx, vz)
        }
        f.root.position.set(nx, ny, nz)
        f.tail.rotation.y = Math.sin(time * f.tailFreq + f.phase) * 0.42
        f.prevX = nx
        f.prevZ = nz
      }

      // 4. 2 只绿海龟优雅划水巡航
      for (let i = 0; i < turtles.length; i += 1) {
        const t = turtles[i]
        t.angle += t.angularVel * step
        const nx = t.homeX + Math.cos(t.angle) * t.orbitRx
        const nz = t.homeZ + Math.sin(t.angle) * t.orbitRz
        const floorY = sampleTerrainHeight(nx, nz, islands) + 0.65
        const ny = Math.max(floorY, Math.min(-0.75, t.baseY + Math.sin(time * 0.72 + t.phase) * 0.28))
        const vx = nx - t.prevX
        const vz = nz - t.prevZ
        if (vx * vx + vz * vz > 1e-8) {
          t.root.rotation.y = Math.atan2(vx, vz)
        }
        t.root.position.set(nx, ny, nz)
        // 真实海龟划水拍鳍动作（慢抬快压）
        const stroke = Math.sin(time * 2.15 + t.phase)
        t.flipperL.rotation.z = stroke * 0.42
        t.flipperL.rotation.y = -0.15 + Math.cos(time * 2.15 + t.phase) * 0.24
        t.flipperR.rotation.z = -stroke * 0.42
        t.flipperR.rotation.y = 0.15 - Math.cos(time * 2.15 + t.phase) * 0.24
        t.root.rotation.x = Math.cos(time * 2.15 + t.phase) * 0.08
        t.prevX = nx
        t.prevZ = nz
      }

      // 5. 潜水专属特效（海底丁达尔光柱 + 浮游微粒 + 上升气泡）
      const uw = opts.underwaterBlend
      diveFxGroup.visible = uw > 0.02
      if (uw > 0.02) {
        const rayColor =
          opts.mood === 'night'
            ? '#38f9d7'
            : opts.mood === 'sunset'
              ? '#fed7aa'
              : '#a5f3fc'
        const rayStrength = opts.mood === 'night' ? 0.55 : opts.mood === 'sunset' ? 0.85 : 1.0
        for (let i = 0; i < godRays.length; i += 1) {
          const r = godRays[i]
          const pulse = 0.68 + 0.32 * Math.sin(time * 0.9 + r.phase)
          godRayMats[i].color.set(rayColor)
          godRayMats[i].opacity = r.baseOpacity * pulse * uw * rayStrength
          r.mesh.position.x = opts.diverPos.x + r.baseX + Math.sin(time * 0.45 + r.phase) * 0.6
          r.mesh.position.z = opts.diverPos.z + r.baseZ + Math.cos(time * 0.38 + r.phase) * 0.6
        }

        // 浮游微粒环绕潜水员 20m 立方体无限循环
        moteMat.color.set(opts.mood === 'night' ? '#38f9d7' : '#d6fbff')
        moteMat.opacity = (opts.mood === 'night' ? 0.82 : 0.48) * uw
        const span = 20
        const half = 10
        for (let i = 0; i < moteCount; i += 1) {
          const sx = moteSeeds[i * 3] + Math.sin(time * 0.35 + i) * 0.45
          const sy = moteSeeds[i * 3 + 1]
          const sz = moteSeeds[i * 3 + 2] + Math.cos(time * 0.3 + i) * 0.45
          const dx = ((((sx - opts.diverPos.x) % span) + span + half) % span) - half
          const dz = ((((sz - opts.diverPos.z) % span) + span + half) % span) - half
          motePositions[i * 3] = opts.diverPos.x + dx
          motePositions[i * 3 + 1] = -0.25 - ((sy + time * 0.08) % 4.2)
          motePositions[i * 3 + 2] = opts.diverPos.z + dz
        }
        motePosAttr.needsUpdate = true

        // 24 颗潜水气泡从潜水员身旁袅袅升向海面
        for (let i = 0; i < bubbles.length; i += 1) {
          const b = bubbles[i]
          const u = (time * b.speed + b.phase) % 1
          const startY = Math.min(-0.35, opts.diverPos.y - 0.15)
          const by = startY + u * Math.max(0.4, -0.08 - startY)
          const wobbleX = Math.sin(time * 3.4 + i * 2.1) * 0.12
          const wobbleZ = Math.cos(time * 2.9 + i * 1.7) * 0.12
          b.mesh.position.set(
            opts.diverPos.x + b.ox * 0.65 + wobbleX,
            by,
            opts.diverPos.z + b.oz * 0.65 + wobbleZ,
          )
          const sc = b.radius * Math.sin(u * Math.PI) * uw
          b.mesh.scale.setScalar(sc > 0.03 ? sc : 0.001)
        }
      }
    },
    dispose() {
      for (const g of trackedGeos) g.dispose()
      for (const m of trackedMats) m.dispose()
    },
  }
}
