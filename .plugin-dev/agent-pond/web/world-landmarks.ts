/**
 * BIU 环球钓场 · 🇨🇳 中国 5 大电影级东方微缩山水 3D 场景路由模块
 *
 * 彻底破除圆形海岛底座、发光圆环围栏与工地路障，从开阔湖面/江面 y = 0 向上雕琢真实山水：
 * - 西部与北方 3 大钓场（`./china-scenes-west.ts`）：
 *   - `'jiuzhaigou'` 💧 四川 · 九寨沟：珍珠滩钙华彩池与秋日彩林
 *   - `'huanghe'`    🐉 陕晋 · 黄河钓场：壶口大峡谷、古水车与跃龙门
 *   - `'sailimu'`    💎 新疆 · 赛里木湖：蓝宝石圣湖、哈萨克毡房与天山雪峰
 * - 华中与华东 2 大钓场（`./china-scenes-east.ts`）：
 *   - `'wuhan'`      🌉 湖北 · 武汉长江：双岸夹江、30m 双层大桥小火车、5 层黄鹤楼与赛博江城
 *   - `'duanqiao'`   ❄️ 杭州 · 断桥残雪：跨水白堤半雪石拱断桥、三潭印月石塔与水墨西湖
 */
import type { IslandPlacement, TownLandmarkKey } from './atoll-layout.ts'
import { buildChinaScenicEast, type ChinaEastKey } from './china-scenes-east.ts'
import { buildChinaScenicWest, type ChinaWestKey } from './china-scenes-west.ts'
import type { AtollMaterialLibrary } from './pbr-textures.ts'
import type { AnimatedIslandHandle } from './world-islands.ts'

function isWestKey(key: TownLandmarkKey | undefined): key is ChinaWestKey {
  return key === 'jiuzhaigou' || key === 'huanghe' || key === 'sailimu'
}

function isEastKey(key: TownLandmarkKey | undefined): key is ChinaEastKey {
  return key === 'wuhan' || key === 'duanqiao'
}

export function buildTownDistrictIsland(
  placement: IslandPlacement,
  _allIslands: readonly IslandPlacement[],
  mats: AtollMaterialLibrary,
): AnimatedIslandHandle {
  const key = placement.landmarkKey
  const handle = isWestKey(key)
    ? buildChinaScenicWest(key, mats)
    : isEastKey(key)
      ? buildChinaScenicEast(key, mats)
      : buildChinaScenicEast('duanqiao', mats)

  // 将调用方传入的 placement 身份与世界偏移同步到场景句柄（不叠加任何圆岛底座、围栏或路障）
  handle.id = placement.id
  handle.kind = placement.kind
  handle.placement = placement
  handle.group.position.set(placement.x, 0, placement.z)

  if (placement.x !== 0 || placement.z !== 0) {
    handle.dockTip.x += placement.x
    handle.dockTip.z += placement.z
    handle.labelAnchor.x += placement.x
    handle.labelAnchor.z += placement.z
  }

  handle.hitMesh.userData = {
    islandId: placement.id,
    kind: placement.kind,
    landmarkKey: placement.landmarkKey,
  }

  return handle
}
