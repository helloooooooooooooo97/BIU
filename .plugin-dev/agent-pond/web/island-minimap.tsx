/**
 * BIU 环球钓场（BIU WORLD FISHERY）· 双级缩放航图组件
 * - 左下角缩略小地图（IslandMiniMapWidget）：聚焦中国舆图底图，实时展示 6 座中国钓场与脉冲小 Biu 头像
 * - 世界地图弹窗（IslandWorldMapModal）：支持「🇨🇳 聚焦中国」↔「🌍 全球航图」两档切换
 *   - 聚焦中国：铺开 6 座中国传奇钓场（海南·西沙玻璃海✨已开业 + 九寨沟/武汉长江/断桥残雪/黄河/赛里木湖🚧筹备中）
 *   - 全球航图：中国 6 站主锚点 + 7 处海外远航迷雾预告钓场（🔒 远航迷雾）
 * - 严格零 backdrop-filter，保证 macOS Chrome WebGL 视口锁定 60fps
 * - 键盘焦点陷阱与关闭快捷键由 useModalA11y 统一管理
 */
import { useEffect, useId, useRef, useState } from 'react'
import {
  BIU_TOWN_DISTRICTS,
  FISHING_COVE_MAP_META,
  isFisheryUnlocked,
  OVERSEAS_FOG_FISHERIES,
  type FisheryKey,
  type FisheryLocalDecorSpec,
  type FisheryLocalFishSpec,
  type IslandScene,
  type OverseasFogFisherySpec,
  type TownDistrictSpec,
  type TownLandmarkKey,
  type WorldMood,
} from './atoll-layout.ts'
import { useModalA11y } from './hooks/use-modal-a11y.ts'
import {
  BIU_CHINA_FISHERY_MAP_DATA_URI,
  BIU_ISLAND_WORLD_MAP_DATA_URI,
} from './world-map-art.ts'

export interface FisheryMapStats {
  pondCount: number
  hookedCount: number
  anglerCount: number
}

export interface IslandMapStats {
  pondCount: number
  totalHooked: number
  totalKept: number
  totalAnglers: number
  byFishery?: Partial<Record<FisheryKey, FisheryMapStats>>
}

function getFisheryStats(stats: IslandMapStats, key: FisheryKey): FisheryMapStats {
  const entry = stats.byFishery?.[key]
  if (entry) return entry
  if (key === 'xisha') {
    return {
      pondCount: stats.pondCount,
      hookedCount: stats.totalHooked,
      anglerCount: stats.totalAnglers,
    }
  }
  return { pondCount: 0, hookedCount: 0, anglerCount: 0 }
}

/** 可爱 Q 弹的小 Biu 头像定位针（标示「我在这里」） */
function BiuBlobPinSvg({ size = 22 }: { size?: number }) {
  const gradId = useId()
  return (
    <svg viewBox="0 0 36 36" width={size} height={size} fill="none" aria-hidden="true">
      <defs>
        <radialGradient id={gradId} cx="35%" cy="28%" r="72%">
          <stop offset="0%" stopColor="#8efce4" />
          <stop offset="52%" stopColor="#20c997" />
          <stop offset="100%" stopColor="#0b7285" />
        </radialGradient>
      </defs>
      <path
        d="M18 3.5C26 3.5 32 9.5 32 18.2C32 26.5 26 32 18 32C10 32 4 26.5 4 18.2C4 9.5 10 3.5 18 3.5Z"
        fill={`url(#${gradId})`}
        stroke="#fffbeb"
        strokeWidth="2.3"
      />
      <ellipse cx="14" cy="18.2" rx="2.1" ry="4.4" transform="rotate(-8 14 18.2)" fill="#fff" />
      <ellipse cx="22.2" cy="17.2" rx="2.1" ry="4.4" transform="rotate(8 22.2 17.2)" fill="#fff" />
      <circle cx="10.8" cy="21.5" r="1.9" fill="#fda4af" opacity="0.65" />
      <circle cx="25.4" cy="20.8" r="1.9" fill="#fda4af" opacity="0.65" />
    </svg>
  )
}

interface IslandMiniMapWidgetProps {
  activeScene: IslandScene
  stats: IslandMapStats
  onOpenWorldMap: () => void
}

/** 左下角中国六大钓场缩略小地图卡片 */
export function IslandMiniMapWidget({
  activeScene,
  stats,
  onOpenWorldMap,
}: IslandMiniMapWidgetProps) {
  const activeDistrict =
    activeScene.kind === 'construction'
      ? BIU_TOWN_DISTRICTS.find((d) => d.id === activeScene.districtId) ?? null
      : null
  const currentLabel = activeDistrict
    ? `${activeDistrict.emoji} ${activeDistrict.shortName}`
    : `${FISHING_COVE_MAP_META.emoji} ${FISHING_COVE_MAP_META.shortName}`
  const hereX = activeDistrict ? activeDistrict.mapX : FISHING_COVE_MAP_META.mapX
  const hereY = activeDistrict ? activeDistrict.mapY : FISHING_COVE_MAP_META.mapY

  return (
    <button
      type="button"
      className="ap3-minimap-card"
      onClick={onOpenWorldMap}
      title="点击展开 BIU 环球钓场世界地图，畅游中国 6 大传奇钓场与全球航图"
      aria-label="打开 BIU 环球钓场世界地图"
    >
      <div className="ap3-minimap-sea">
        <img
          src={BIU_CHINA_FISHERY_MAP_DATA_URI}
          alt="BIU 环球钓场中国舆图缩略图"
          className="ap3-minimap-img"
          draggable={false}
        />

        {/* 其余 5 座中国钓场发光微点 */}
        {activeScene.kind !== 'fishing' && (
          <span
            className="ap3-minimap-dot is-open"
            style={{
              left: `${FISHING_COVE_MAP_META.mapX}%`,
              top: `${FISHING_COVE_MAP_META.mapY}%`,
            }}
            aria-hidden="true"
          />
        )}
        {BIU_TOWN_DISTRICTS.map((dist) => {
          if (activeDistrict?.id === dist.id) return null
          return (
            <span
              key={dist.id}
              className="ap3-minimap-dot is-open"
              style={{
                left: `${dist.mapX}%`,
                top: `${dist.mapY}%`,
                background: dist.accentColor,
              }}
              aria-hidden="true"
            />
          )
        })}

        {/* 当前所在钓场的脉冲光环 + 可爱小 Biu 头像定位点 */}
        <span
          className="ap3-minimap-pulse"
          style={{ left: `${hereX}%`, top: `${hereY}%` }}
          aria-hidden="true"
        />
        <span
          className="ap3-minimap-avatar"
          style={{ left: `${hereX}%`, top: `${hereY}%` }}
          aria-hidden="true"
        >
          <BiuBlobPinSvg size={18} />
        </span>

        {/* 迷你罗盘角标 */}
        <span className="ap3-minimap-compass" aria-hidden="true">
          🧭
        </span>

        {/* 全国钓场有待提竿鱼时亮起轻量鱼获角标 */}
        {stats.totalHooked > 0 && (
          <span
            className="ap3-minimap-fish-dot"
            title={`全国钓场共有 ${stats.totalHooked} 条鱼待提竿`}
          >
            🐟 {stats.totalHooked}
          </span>
        )}
      </div>

      <div className="ap3-minimap-foot">
        <span className="ap3-minimap-loc">{currentLabel}</span>
        <span className="ap3-minimap-open-pill">🌍 世界地图</span>
      </div>
    </button>
  )
}

interface IslandWorldMapModalProps {
  open: boolean
  activeScene: IslandScene
  stats: IslandMapStats
  mood?: WorldMood
  onClose: () => void
  onTravel: (scene: IslandScene) => void
}

type MapZoomLevel = 'china' | 'world'

type HoveredTarget =
  | { kind: 'fishing' }
  | { kind: 'construction'; district: TownDistrictSpec }
  | { kind: 'fog'; fog: OverseasFogFisherySpec }

type RibbonDock = 'bottom' | 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right'

/** 为中国六大相邻钓场分配错位停靠方向，确保 6 枚地标彩带 100% 零重叠 */
const DISTRICT_RIBBON_DOCK: Record<TownLandmarkKey, RibbonDock> = {
  jiuzhaigou: 'bottom-left',
  huanghe: 'top-right',
  wuhan: 'bottom-left',
  duanqiao: 'top-right',
  sailimu: 'bottom',
}

/** 为全球航图 7 处海外迷雾钓场分配边角安全停靠方向，避免裁切或遮挡邻近航标 */
const OVERSEAS_FOG_DOCK: Record<string, RibbonDock> = {
  'fog-alaska': 'bottom-right',
  'fog-floridakeys': 'bottom',
  'fog-iceland': 'bottom-left',
  'fog-lofoten': 'bottom-right',
  'fog-santorini': 'bottom',
  'fog-setouchi': 'top-left',
  'fog-gbr': 'bottom-left',
}

interface PostcardPreviewData {
  fisheryKey: FisheryKey
  flag: string
  emoji: string
  name: string
  shortName: string
  region: string
  coordinates: string
  climateLabel: string
  mascotOutfit: string
  boatLabel: string
  description: string
  accentColor: string
  localFish: readonly FisheryLocalFishSpec[]
  localDecor: readonly FisheryLocalDecorSpec[]
  isOpen: boolean
  progress: number
  targetScene: IslandScene
}

export function IslandWorldMapModal({
  open,
  activeScene,
  stats,
  mood = 'atoll',
  onClose,
  onTravel,
}: IslandWorldMapModalProps) {
  const [mapZoom, setMapZoom] = useState<MapZoomLevel>('china')
  const [hovered, setHovered] = useState<HoveredTarget | null>(null)
  const [pinnedDistrict, setPinnedDistrict] = useState<TownDistrictSpec | null>(null)
  const [pinnedFog, setPinnedFog] = useState<OverseasFogFisherySpec | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)

  useModalA11y({ open, onClose, containerRef: dialogRef })

  useEffect(() => {
    if (!open) return
    setMapZoom('china')
    setHovered(null)
    setPinnedDistrict(null)
    setPinnedFog(null)
  }, [open])

  if (!open) return null

  const fallbackTarget: HoveredTarget =
    activeScene.kind === 'construction'
      ? {
          kind: 'construction',
          district:
            BIU_TOWN_DISTRICTS.find((d) => d.id === activeScene.districtId) ??
            BIU_TOWN_DISTRICTS[0],
        }
      : { kind: 'fishing' }

  const preview: HoveredTarget =
    mapZoom === 'world'
      ? hovered ?? (pinnedFog ? { kind: 'fog', fog: pinnedFog } : { kind: 'fishing' })
      : hovered && hovered.kind !== 'fog'
        ? hovered
        : pinnedDistrict
          ? { kind: 'construction', district: pinnedDistrict }
          : fallbackTarget

  const isPreviewHere =
    preview.kind === 'fishing'
      ? activeScene.kind === 'fishing'
      : preview.kind === 'construction'
        ? activeScene.kind === 'construction' &&
          activeScene.districtId === preview.district.id
        : false

  const card: PostcardPreviewData | null =
    preview.kind === 'fog'
      ? null
      : preview.kind === 'fishing'
        ? {
            fisheryKey: 'xisha',
            flag: FISHING_COVE_MAP_META.flag,
            emoji: FISHING_COVE_MAP_META.emoji,
            name: FISHING_COVE_MAP_META.name,
            shortName: FISHING_COVE_MAP_META.shortName,
            region: FISHING_COVE_MAP_META.region,
            coordinates: FISHING_COVE_MAP_META.coordinates,
            climateLabel: FISHING_COVE_MAP_META.climateLabel,
            mascotOutfit: FISHING_COVE_MAP_META.mascotOutfit,
            boatLabel: FISHING_COVE_MAP_META.boatLabel,
            description: FISHING_COVE_MAP_META.description,
            accentColor: FISHING_COVE_MAP_META.accentColor,
            localFish: FISHING_COVE_MAP_META.localFish,
            localDecor: FISHING_COVE_MAP_META.localDecor,
            isOpen: true,
            progress: 100,
            targetScene: { kind: 'fishing' },
          }
        : {
            fisheryKey: preview.district.key,
            flag: preview.district.flag,
            emoji: preview.district.emoji,
            name: preview.district.name,
            shortName: preview.district.shortName,
            region: preview.district.region,
            coordinates: preview.district.coordinates,
            climateLabel: preview.district.climateLabel,
            mascotOutfit: preview.district.mascotOutfit,
            boatLabel: preview.district.boatLabel,
            description: preview.district.description,
            accentColor: preview.district.accentColor,
            localFish: preview.district.localFish,
            localDecor: preview.district.localDecor,
            isOpen: isFisheryUnlocked(preview.district.key),
            progress: isFisheryUnlocked(preview.district.key) ? 100 : preview.district.progress,
            targetScene: { kind: 'construction', districtId: preview.district.id },
          }

  const xishaStats = getFisheryStats(stats, 'xisha')
  const cardStats: FisheryMapStats | null = card
    ? mapZoom === 'china'
      ? getFisheryStats(stats, card.fisheryKey)
      : {
          pondCount: stats.pondCount,
          hookedCount: stats.totalHooked,
          anglerCount: stats.totalAnglers,
        }
    : null

  const switchZoom = (next: MapZoomLevel) => {
    setMapZoom(next)
    setHovered(null)
    setPinnedDistrict(null)
    setPinnedFog(null)
  }

  return (
    <div
      className="ap-modal-backdrop ap3-wmap-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="BIU 环球钓场世界地图"
      data-mood={mood}
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        className="ap3-wmap-shell"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="ap3-wmap-head">
          <div className="ap3-wmap-title">
            <span className="ap3-wmap-emblem" aria-hidden="true">
              <BiuBlobPinSvg size={28} />
            </span>
            <div>
              <h3>
                BIU 环球钓场 · {mapZoom === 'china' ? '中国六大传奇钓场' : '全球远航迷雾航图'}
              </h3>
              <p>
                {mapZoom === 'china'
                  ? 'BIU WORLD FISHERY · 🇨🇳 海南·西沙玻璃海旗舰钓场已开业 · 其余 5 大中国钓场锁定筹备中'
                  : 'BIU WORLD FISHERY · 🇨🇳 西沙玻璃海已开业 · 其余国内及海外远航钓场暂未解锁 · 点击查看预告'}
              </p>
            </div>
          </div>

          <div className="ap3-wmap-zoom-tabs" role="group" aria-label="地图缩放层级切换">
            <button
              type="button"
              className={`ap3-wmap-zoom-btn${mapZoom === 'china' ? ' is-active' : ''}`}
              aria-pressed={mapZoom === 'china'}
              onClick={() => switchZoom('china')}
            >
              🇨🇳 聚焦中国
            </button>
            <button
              type="button"
              className={`ap3-wmap-zoom-btn${mapZoom === 'world' ? ' is-active' : ''}`}
              aria-pressed={mapZoom === 'world'}
              onClick={() => switchZoom('world')}
            >
              🌍 全球航图
            </button>
          </div>

          <div className="ap3-wmap-legend">
            <span className="ap3-wmap-leg is-open">✨ 西沙玻璃海已开业</span>
            <span className="ap3-wmap-leg is-fog">🔒 未解锁</span>
            <button
              type="button"
              className="ap3-icon-btn"
              onClick={onClose}
              title="关闭地图"
              aria-label="关闭世界地图"
            >
              ✕
            </button>
          </div>
        </header>

        {/* 中部：16:9 双级高清手绘底图（聚焦中国舆图 ↔ 全球远航航图） */}
        <div className={`ap3-wmap-canvas is-zoom-${mapZoom}`}>
          <img
            src={
              mapZoom === 'china'
                ? BIU_CHINA_FISHERY_MAP_DATA_URI
                : BIU_ISLAND_WORLD_MAP_DATA_URI
            }
            alt={
              mapZoom === 'china'
                ? 'BIU 环球钓场聚焦中国六大钓场手绘舆图'
                : 'BIU 环球钓场全球远航手绘地图'
            }
            className="ap3-wmap-art"
            draggable={false}
          />

          <div className="ap3-wmap-vignette" aria-hidden="true" />

          {mapZoom === 'china' ? (
            <>
              {/* 🇨🇳 已开业旗舰钓场：海南 · 西沙玻璃海 */}
              <button
                type="button"
                className={`ap3-wmap-hotspot is-open is-hero is-dock-bottom${activeScene.kind === 'fishing' ? ' is-here' : ''}`}
                style={{
                  left: `${FISHING_COVE_MAP_META.mapX}%`,
                  top: `${FISHING_COVE_MAP_META.mapY}%`,
                }}
                onMouseEnter={() => setHovered({ kind: 'fishing' })}
                onFocus={() => setHovered({ kind: 'fishing' })}
                onClick={() => onTravel({ kind: 'fishing' })}
              >
                <span className="ap3-wmap-halo" aria-hidden="true" />
                {activeScene.kind === 'fishing' && (
                  <span className="ap3-wmap-here-avatar">
                    <BiuBlobPinSvg size={20} />
                    <em>我在这里</em>
                  </span>
                )}
                <span className="ap3-wmap-ribbon is-open">
                  <span className="ap3-wmap-r-flag">{FISHING_COVE_MAP_META.flag}</span>
                  <strong>{FISHING_COVE_MAP_META.shortName}</strong>
                  {xishaStats.pondCount > 0 ? (
                    <span className="ap3-wmap-pond-chip">🏝️ {xishaStats.pondCount}池</span>
                  ) : (
                    <span className="ap3-wmap-badge is-open">✨ 已开业</span>
                  )}
                  {xishaStats.hookedCount > 0 && (
                    <span className="ap3-wmap-fish-chip">🐟 {xishaStats.hookedCount}</span>
                  )}
                </span>
              </button>

              {/* 🇨🇳 其余 5 座中国钓场（未解锁时显示锁定预览态，仅西沙玻璃海开放进入） */}
              {BIU_TOWN_DISTRICTS.map((dist) => {
                const unlocked = isFisheryUnlocked(dist.key)
                const isHere =
                  unlocked &&
                  activeScene.kind === 'construction' &&
                  activeScene.districtId === dist.id
                const isSelectedLocked =
                  !unlocked &&
                  ((hovered?.kind === 'construction' && hovered.district.id === dist.id) ||
                    pinnedDistrict?.id === dist.id)
                const dock = DISTRICT_RIBBON_DOCK[dist.key] ?? 'bottom'
                const herePosClass = dock === 'top-right' ? ' is-here-below' : ''
                const distStats = getFisheryStats(stats, dist.key)
                return (
                  <button
                    key={dist.id}
                    type="button"
                    className={`ap3-wmap-hotspot ${unlocked ? 'is-open' : 'is-fog'} is-dock-${dock}${isHere ? ' is-here' : ''}${isSelectedLocked ? ' is-selected-fog' : ''}${herePosClass}`}
                    style={{
                      left: `${dist.mapX}%`,
                      top: `${dist.mapY}%`,
                    }}
                    onMouseEnter={() => setHovered({ kind: 'construction', district: dist })}
                    onFocus={() => setHovered({ kind: 'construction', district: dist })}
                    onClick={() => {
                      if (unlocked) {
                        onTravel({ kind: 'construction', districtId: dist.id })
                      } else {
                        setPinnedDistrict(dist)
                        setHovered({ kind: 'construction', district: dist })
                      }
                    }}
                  >
                    <span
                      className={`ap3-wmap-halo${unlocked ? '' : ' is-fog'}`}
                      style={{ borderColor: isHere ? dist.accentColor : undefined }}
                      aria-hidden="true"
                    />
                    {isHere && (
                      <span className="ap3-wmap-here-avatar">
                        <BiuBlobPinSvg size={20} />
                        <em>我在这里</em>
                      </span>
                    )}
                    <span className={`ap3-wmap-ribbon ${unlocked ? 'is-open' : 'is-fog'}`}>
                      <span className="ap3-wmap-r-flag">{dist.emoji}</span>
                      <strong>{dist.shortName}</strong>
                      {unlocked ? (
                        <>
                          {distStats.pondCount > 0 ? (
                            <span className="ap3-wmap-pond-chip">🏝️ {distStats.pondCount}池</span>
                          ) : (
                            <span className="ap3-wmap-badge is-open">✨ 已开业</span>
                          )}
                          {distStats.hookedCount > 0 && (
                            <span className="ap3-wmap-fish-chip">🐟 {distStats.hookedCount}</span>
                          )}
                        </>
                      ) : (
                        <span className="ap3-wmap-badge is-fog">🔒 未解锁</span>
                      )}
                    </span>
                  </button>
                )
              })}
            </>
          ) : (
            <>
              {/* 🌍 全球航图模式：中国核心主锚点（点击一键切回聚焦中国 6 站） */}
              <button
                type="button"
                className="ap3-wmap-hotspot is-open is-hero is-dock-bottom-left is-here"
                style={{
                  left: `${FISHING_COVE_MAP_META.worldMapX}%`,
                  top: `${FISHING_COVE_MAP_META.worldMapY}%`,
                }}
                onMouseEnter={() => setHovered({ kind: 'fishing' })}
                onFocus={() => setHovered({ kind: 'fishing' })}
                onClick={() => switchZoom('china')}
              >
                <span className="ap3-wmap-halo" aria-hidden="true" />
                <span className="ap3-wmap-here-avatar">
                  <BiuBlobPinSvg size={20} />
                  <em>我在这里</em>
                </span>
                <span className="ap3-wmap-ribbon is-open">
                  <span className="ap3-wmap-r-flag">🇨🇳</span>
                  <strong>西沙玻璃海（中国6站）</strong>
                  {stats.pondCount > 0 ? (
                    <span className="ap3-wmap-pond-chip">🏝️ {stats.pondCount}池</span>
                  ) : (
                    <span className="ap3-wmap-badge is-open">✨ 已开业</span>
                  )}
                  {stats.totalHooked > 0 && (
                    <span className="ap3-wmap-fish-chip">🐟 {stats.totalHooked}</span>
                  )}
                </span>
              </button>

              {/* 🌍 7 处海外远航迷雾预告锚点 */}
              {OVERSEAS_FOG_FISHERIES.map((fog) => {
                const fogDock = OVERSEAS_FOG_DOCK[fog.id] ?? 'bottom'
                const isSelectedFog =
                  (hovered?.kind === 'fog' && hovered.fog.id === fog.id) ||
                  pinnedFog?.id === fog.id
                return (
                  <button
                    key={fog.id}
                    type="button"
                    className={`ap3-wmap-hotspot is-fog is-dock-${fogDock}${isSelectedFog ? ' is-selected-fog' : ''}`}
                    style={{
                      left: `${fog.worldMapX}%`,
                      top: `${fog.worldMapY}%`,
                    }}
                    onMouseEnter={() => setHovered({ kind: 'fog', fog })}
                    onFocus={() => setHovered({ kind: 'fog', fog })}
                    onClick={() => {
                      setPinnedFog(fog)
                      setHovered({ kind: 'fog', fog })
                    }}
                  >
                    <span className="ap3-wmap-halo is-fog" aria-hidden="true" />
                    <span className="ap3-wmap-ribbon is-fog">
                      <span className="ap3-wmap-r-flag">{fog.flag}</span>
                      <strong>{fog.shortName}</strong>
                      <span className="ap3-wmap-badge is-fog">🔒 远航迷雾</span>
                    </span>
                  </button>
                )
              })}
            </>
          )}
        </div>

        {/* 底部旅行明信片预览条：支持中国钓场详情与海外迷雾探索预告 */}
        <footer className="ap3-wmap-foot">
          {preview.kind === 'fog' ? (
            <>
              <div className="ap3-wmap-preview-info">
                <div className="ap3-wmap-preview-head">
                  <span className="ap3-wmap-preview-flag">{preview.fog.flag}</span>
                  <span>{preview.fog.emoji}</span>
                  <strong>{preview.fog.name}</strong>
                  <span className="ap3-wmap-badge is-fog">🔒 远航迷雾 · 敬请期待</span>
                  <span className="ap3-wmap-coord-pill">📍 {preview.fog.coordinates}</span>
                </div>

                <div className="ap3-wmap-meta-pills">
                  <span className="ap3-wmap-meta-pill is-region">{preview.fog.region}</span>
                  <span
                    className="ap3-wmap-meta-pill is-biome"
                    style={{ borderColor: `${preview.fog.accentColor}77` }}
                  >
                    🌤️ {preview.fog.climateLabel}
                  </span>
                </div>

                <p className="ap3-wmap-desc">{preview.fog.teaser}</p>

                <div className="ap3-wmap-fog-unlock">
                  <span>🧭 探索解锁条件：</span>
                  <strong>{preview.fog.unlockHint}</strong>
                </div>
              </div>

              <div className="ap3-wmap-foot-actions">
                <button
                  type="button"
                  className="ap3-btn is-primary ap3-wmap-go"
                  onClick={() => switchZoom('china')}
                >
                  🇨🇳 返回聚焦中国
                </button>
              </div>
            </>
          ) : (
            card && (
              <>
                <div className="ap3-wmap-preview-info">
                  <div className="ap3-wmap-preview-head">
                    <span className="ap3-wmap-preview-flag">{card.flag}</span>
                    <span>{card.emoji}</span>
                    <strong>{card.name}</strong>
                    <span className={`ap3-wmap-badge ${card.isOpen ? 'is-open' : 'is-fog'}`}>
                      {card.targetScene.kind === 'fishing'
                        ? '✨ 已开业 · 南海玻璃海旗舰'
                        : card.isOpen
                          ? '✨ 已开业 · 正式开竿迎客'
                          : '🔒 未解锁 · 筹备敬请期待'}
                    </span>
                    <span className="ap3-wmap-coord-pill">📍 {card.coordinates}</span>
                    {card.isOpen && (
                      <span className="ap3-wmap-stat-inline">
                        🏝️ {cardStats?.pondCount ?? 0} 池 · 🫧 {cardStats?.anglerCount ?? 0} 钓手 · 🐟{' '}
                        {cardStats?.hookedCount ?? 0} 待提竿
                      </span>
                    )}
                  </div>

                  <div className="ap3-wmap-meta-pills">
                    <span className="ap3-wmap-meta-pill is-region">{card.region}</span>
                    <span
                      className="ap3-wmap-meta-pill is-biome"
                      style={{ borderColor: `${card.accentColor}77` }}
                    >
                      🌤️ {card.climateLabel}
                    </span>
                    <span className="ap3-wmap-meta-pill is-outfit">{card.mascotOutfit}</span>
                    <span className="ap3-wmap-meta-pill is-boat">{card.boatLabel}</span>
                  </div>

                  <p className="ap3-wmap-desc">{card.description}</p>

                  <div className="ap3-wmap-postcard-rows">
                    <div className="ap3-wmap-chip-group">
                      <span className="ap3-wmap-group-label">🐟 当地特色鱼种</span>
                      {card.localFish.map((fish) => (
                        <span
                          key={fish.name}
                          className="ap3-wmap-fish-tag"
                          title={`${fish.name} · ${fish.trait}`}
                        >
                          {fish.emoji} {fish.name}
                        </span>
                      ))}
                    </div>
                    <div className="ap3-wmap-chip-group">
                      <span className="ap3-wmap-group-label">🎁 旅游伴手礼</span>
                      {card.localDecor.map((decor) => (
                        <span key={decor.name} className="ap3-wmap-decor-tag">
                          {decor.emoji} {decor.name}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="ap3-wmap-foot-actions">
                  {mapZoom === 'world' && (
                    <button
                      type="button"
                      className="ap3-btn is-primary ap3-wmap-go"
                      onClick={() => switchZoom('china')}
                    >
                      🇨🇳 展开中国 6 站
                    </button>
                  )}
                  {card.isOpen ? (
                    <button
                      type="button"
                      className={`ap3-btn ap3-wmap-go${isPreviewHere ? ' is-here-btn' : mapZoom === 'world' ? '' : ' is-primary'}`}
                      onClick={() => (isPreviewHere ? onClose() : onTravel(card.targetScene))}
                    >
                      {isPreviewHere ? '✓ 正在此钓场' : `⛵ 启航前往「${card.shortName}」`}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ap3-btn ap3-wmap-go"
                      disabled
                    >
                      🔒 暂未解锁
                    </button>
                  )}
                </div>
              </>
            )
          )}
        </footer>
      </div>
    </div>
  )
}
