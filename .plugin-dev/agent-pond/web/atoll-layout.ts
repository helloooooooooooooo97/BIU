/** 灵池环礁 2.5D 大地图坐标排布、空沙洲开凿点生成与资产映射（纯函数，无 DOM 依赖）。 */
import type { PondConfig, PondMapPos, PondTemplateKey } from '../shared/types.ts'
import type { AtollAssetKey } from './atoll-assets.ts'

export const WORLD_CELL_X = 11.4
export const WORLD_CELL_Y = 8.4

export function hashUnit(str: string, salt = 0): number {
  let h = 2166136261 ^ salt
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 1000) / 1000
}

/** 网格坐标 -> 2.5D 连续世界坐标（带轻微自然有机错位，避免死板棋盘感）。 */
export function gridToWorld2D(pos: PondMapPos): [number, number] {
  const jx = (hashUnit(`ax:${pos.gx}:${pos.gz}`, 3) - 0.5) * 1.15
  const jy = (hashUnit(`ay:${pos.gx}:${pos.gz}`, 7) - 0.5) * 0.95
  // 奇偶行微微错排，呈现自然群岛菱形散落感
  const rowStagger = (Math.abs(pos.gz) % 2) * 2.4
  return [pos.gx * WORLD_CELL_X + rowStagger + jx, pos.gz * WORLD_CELL_Y + jy]
}

export function resolvePondPositions(ponds: readonly PondConfig[]): Map<string, PondMapPos> {
  const occupied = new Set<string>()
  const result = new Map<string, PondMapPos>()

  for (const p of ponds) {
    if (p.mapPos) {
      occupied.add(`${p.mapPos.gx},${p.mapPos.gz}`)
      result.set(p.id, p.mapPos)
    }
  }

  const defaults: PondMapPos[] = [
    { gx: -1, gz: 0 },
    { gx: 0, gz: 0 },
    { gx: 1, gz: 0 },
    { gx: 0, gz: -1 },
    { gx: -1, gz: -1 },
    { gx: 1, gz: -1 },
    { gx: 0, gz: 1 },
    { gx: -1, gz: 1 },
    { gx: 1, gz: 1 },
    { gx: -2, gz: 0 },
    { gx: 2, gz: 0 },
  ]

  for (const p of ponds) {
    if (result.has(p.id)) continue
    const free = defaults.find((d) => !occupied.has(`${d.gx},${d.gz}`)) ?? { gx: result.size, gz: 0 }
    occupied.add(`${free.gx},${free.gz}`)
    result.set(p.id, free)
  }
  return result
}

export function computeEmptyBuildSlots(pondPositions: Map<string, PondMapPos>): PondMapPos[] {
  const occupied = new Set<string>()
  for (const pos of pondPositions.values()) occupied.add(`${pos.gx},${pos.gz}`)

  const slots = new Map<string, PondMapPos>()
  const offsets: Array<[number, number]> = [
    [0, 1],
    [0, -1],
    [1, 0],
    [-1, 0],
    [1, -1],
    [-1, 1],
  ]
  for (const pos of pondPositions.values()) {
    for (const [dx, dy] of offsets) {
      const gx = pos.gx + dx
      const gz = pos.gz + dy
      if (Math.abs(gx) > 3 || Math.abs(gz) > 2) continue
      const k = `${gx},${gz}`
      if (!occupied.has(k) && !slots.has(k)) {
        slots.set(k, { gx, gz })
      }
    }
  }
  return [...slots.values()].slice(0, 6)
}

export function assetKeyForPond(templateKey: PondTemplateKey, pondId: string): AtollAssetKey {
  if (templateKey === 'requirement') return 'harbour'
  if (templateKey === 'solution') return 'workshop'
  if (templateKey === 'task') return 'shipyard'
  const cycle: AtollAssetKey[] = ['harbour', 'workshop', 'shipyard']
  return cycle[Math.floor(hashUnit(pondId, 11) * cycle.length)]
}
