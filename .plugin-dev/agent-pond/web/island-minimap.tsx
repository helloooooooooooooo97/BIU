/**
 * BIU 环球垂钓航海图 · 角落世界缩略小地图（IslandMiniMapWidget）+ 手绘真实世界全景航海图弹窗（IslandWorldMapModal）
 * - 展示 6 处真实世界传奇钓场：🇲🇻 马尔代夫（已开业）+ 🇨🇳 千岛湖 / 🇯🇵 濑户内海 / 🇳🇴 罗弗敦 / 🇬🇷 圣托里尼 / 🇺🇸 佛罗里达礁岛（勘探筹备中）
 * - 严格零 backdrop-filter，保证 macOS Chrome WebGL 视口锁定 60fps
 * - 键盘焦点陷阱与关闭快捷键由 useModalA11y 统一管理
 */
import { useEffect, useId, useRef, useState } from 'react'
import {
  BIU_TOWN_DISTRICTS,
  FISHING_COVE_MAP_META,
  type FisheryLocalDecorSpec,
  type FisheryLocalFishSpec,
  type IslandScene,
  type TownDistrictSpec,
  type TownLandmarkKey,
  type WorldMood,
} from './atoll-layout.ts'
import { useModalA11y } from './hooks/use-modal-a11y.ts'
import { BIU_ISLAND_WORLD_MAP_DATA_URI } from './world-map-art.ts'

export interface IslandMapStats {
  pondCount: number
  totalHooked: number
  totalKept: number
  totalAnglers: number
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

/** 左下角环球垂钓缩略小地图卡片 */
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
    ? `${activeDistrict.flag} ${activeDistrict.shortName}`
    : `${FISHING_COVE_MAP_META.flag} ${FISHING_COVE_MAP_META.shortName}`
  const hereX = activeDistrict ? activeDistrict.mapX : FISHING_COVE_MAP_META.mapX
  const hereY = activeDistrict ? activeDistrict.mapY : FISHING_COVE_MAP_META.mapY

  return (
    <button
      type="button"
      className="ap3-minimap-card"
      onClick={onOpenWorldMap}
      title="点击展开 BIU 环球垂钓航海图，前往全球 6 大传奇钓场"
      aria-label="打开 BIU 环球垂钓航海图"
    >
      <div className="ap3-minimap-sea">
        <img
          src={BIU_ISLAND_WORLD_MAP_DATA_URI}
          alt="BIU 环球垂钓航海图缩略图"
          className="ap3-minimap-img"
          draggable={false}
        />

        {/* 其余 5 处全球钓场发光微点，让小地图同样充满航海生命力 */}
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
              className="ap3-minimap-dot is-wip"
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

        {/* 马尔代夫主钓场有待提竿鱼时亮起轻量鱼获角标 */}
        {stats.totalHooked > 0 && (
          <span
            className="ap3-minimap-fish-dot"
            title={`马尔代夫珊瑚环礁有 ${stats.totalHooked} 条鱼待提竿`}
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

type HoveredTarget =
  | { kind: 'fishing' }
  | { kind: 'construction'; district: TownDistrictSpec }

type RibbonDock = 'bottom' | 'bottom-left' | 'top-right'

/** 为东亚相邻钓场与高纬度钓场分配错位停靠方向，确保 6 枚地标彩带零重叠、不遮挡手绘建筑 */
const DISTRICT_RIBBON_DOCK: Record<TownLandmarkKey, RibbonDock> = {
  qiandaohu: 'bottom-left',
  setouchi: 'top-right',
  lofoten: 'bottom',
  santorini: 'bottom',
  floridakeys: 'bottom',
}

/** 提炼超紧凑地名用于海图地标彩带（如「千岛湖 · 烟雨江南湾」→「千岛湖」） */
function mapRibbonTitle(fullName: string): string {
  const idx = fullName.indexOf(' · ')
  return idx > 0 ? fullName.slice(0, idx) : fullName
}

interface PostcardPreviewData {
  flag: string
  emoji: string
  name: string
  shortName: string
  region: string
  coordinates: string
  climateLabel: string
  mascotOutfit: string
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
  const [hovered, setHovered] = useState<HoveredTarget | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)

  useModalA11y({ open, onClose, containerRef: dialogRef })

  useEffect(() => {
    if (!open) return
    setHovered(null)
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

  const preview = hovered ?? fallbackTarget
  const isPreviewHere =
    preview.kind === 'fishing'
      ? activeScene.kind === 'fishing'
      : activeScene.kind === 'construction' &&
        activeScene.districtId === preview.district.id

  const card: PostcardPreviewData =
    preview.kind === 'fishing'
      ? {
          flag: FISHING_COVE_MAP_META.flag,
          emoji: FISHING_COVE_MAP_META.emoji,
          name: FISHING_COVE_MAP_META.name,
          shortName: FISHING_COVE_MAP_META.shortName,
          region: FISHING_COVE_MAP_META.region,
          coordinates: FISHING_COVE_MAP_META.coordinates,
          climateLabel: FISHING_COVE_MAP_META.climateLabel,
          mascotOutfit: FISHING_COVE_MAP_META.mascotOutfit,
          description: FISHING_COVE_MAP_META.description,
          accentColor: FISHING_COVE_MAP_META.accentColor,
          localFish: FISHING_COVE_MAP_META.localFish,
          localDecor: FISHING_COVE_MAP_META.localDecor,
          isOpen: true,
          progress: 100,
          targetScene: { kind: 'fishing' },
        }
      : {
          flag: preview.district.flag,
          emoji: preview.district.emoji,
          name: preview.district.name,
          shortName: preview.district.shortName,
          region: preview.district.region,
          coordinates: preview.district.coordinates,
          climateLabel: preview.district.climateLabel,
          mascotOutfit: preview.district.mascotOutfit,
          description: preview.district.description,
          accentColor: preview.district.accentColor,
          localFish: preview.district.localFish,
          localDecor: preview.district.localDecor,
          isOpen: false,
          progress: preview.district.progress,
          targetScene: { kind: 'construction', districtId: preview.district.id },
        }

  return (
    <div
      className="ap-modal-backdrop ap3-wmap-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="BIU 小岛世界地图"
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
              <h3>BIU 环球垂钓航海图</h3>
              <p>
                已开航 1 处传奇钓场（🇲🇻 马尔代夫）· 5 处全球特色钓场筹备勘探中 ·
                点击任意钓场立即启航
              </p>
            </div>
          </div>
          <div className="ap3-wmap-legend">
            <span className="ap3-wmap-leg is-open">✨ 已开业</span>
            <span className="ap3-wmap-leg is-wip">🚧 筹备中</span>
            <button
              type="button"
              className="ap3-icon-btn"
              onClick={onClose}
              title="关闭地图 (Esc)"
              aria-label="关闭世界地图"
            >
              ✕
            </button>
          </div>
        </header>

        {/* 中部：16:9 手绘真实世界航海底图 + 6 处透明发光区域热区（绝不遮挡手绘地标与金色航线） */}
        <div className="ap3-wmap-canvas">
          <img
            src={BIU_ISLAND_WORLD_MAP_DATA_URI}
            alt="BIU 环球垂钓航海图手绘底图"
            className="ap3-wmap-art"
            draggable={false}
          />

          <div className="ap3-wmap-vignette" aria-hidden="true" />

          {/* 已开航传奇主钓场热区：🇲🇻 马尔代夫 · 珊瑚环礁 */}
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
              <strong>{mapRibbonTitle(FISHING_COVE_MAP_META.name)}</strong>
              <span className="ap3-wmap-badge is-open">已开业</span>
              {stats.totalHooked > 0 && (
                <span className="ap3-wmap-fish-chip">🐟 {stats.totalHooked}</span>
              )}
            </span>
          </button>

          {/* 5 处全球筹备勘探特色钓场热区 */}
          {BIU_TOWN_DISTRICTS.map((dist) => {
            const isHere =
              activeScene.kind === 'construction' && activeScene.districtId === dist.id
            const dock = DISTRICT_RIBBON_DOCK[dist.key] ?? 'bottom'
            const herePosClass =
              dist.key === 'setouchi'
                ? ' is-here-below'
                : dist.key === 'lofoten'
                  ? ' is-here-side'
                  : ''
            return (
              <button
                key={dist.id}
                type="button"
                className={`ap3-wmap-hotspot is-wip is-dock-${dock}${isHere ? ' is-here' : ''}${herePosClass}`}
                style={{
                  left: `${dist.mapX}%`,
                  top: `${dist.mapY}%`,
                }}
                onMouseEnter={() => setHovered({ kind: 'construction', district: dist })}
                onFocus={() => setHovered({ kind: 'construction', district: dist })}
                onClick={() => onTravel({ kind: 'construction', districtId: dist.id })}
              >
                <span
                  className="ap3-wmap-halo"
                  style={{ borderColor: isHere ? dist.accentColor : undefined }}
                  aria-hidden="true"
                />
                {isHere && (
                  <span className="ap3-wmap-here-avatar">
                    <BiuBlobPinSvg size={20} />
                    <em>我在这里</em>
                  </span>
                )}
                <span className="ap3-wmap-ribbon is-wip">
                  <span className="ap3-wmap-r-flag">{dist.flag}</span>
                  <strong>{mapRibbonTitle(dist.name)}</strong>
                  <span className="ap3-wmap-badge is-wip">🚧 {dist.progress}%</span>
                </span>
              </button>
            )
          })}
        </div>

        {/* 底部旅行明信片简报与启航直达按钮 */}
        <footer className="ap3-wmap-foot">
          <div className="ap3-wmap-preview-info">
            <div className="ap3-wmap-preview-head">
              <span className="ap3-wmap-preview-flag">{card.flag}</span>
              <span>{card.emoji}</span>
              <strong>{card.name}</strong>
              {card.isOpen ? (
                <span className="ap3-wmap-badge is-open">✨ 已开业 · 印度洋旗舰</span>
              ) : (
                <span className="ap3-wmap-badge is-wip">🚧 筹备勘探中 {card.progress}%</span>
              )}
              <span className="ap3-wmap-coord-pill">📍 {card.coordinates}</span>
              {card.isOpen && (
                <span className="ap3-wmap-stat-inline">
                  🏝️ {stats.pondCount} 池 · 🫧 {stats.totalAnglers} 钓手 · 🐟 {stats.totalHooked}{' '}
                  待提竿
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
                <span className="ap3-wmap-group-label">🏡 本地限定装饰</span>
                {card.localDecor.map((decor) => (
                  <span key={decor.name} className="ap3-wmap-decor-tag">
                    {decor.emoji} {decor.name}
                  </span>
                ))}
              </div>
            </div>
          </div>

          <button
            type="button"
            className={`ap3-btn ap3-wmap-go${isPreviewHere ? ' is-here-btn' : ' is-primary'}`}
            onClick={() => (isPreviewHere ? onClose() : onTravel(card.targetScene))}
          >
            {isPreviewHere ? '✓ 正在此钓场' : `⛵ 启航前往「${card.shortName}」`}
          </button>
        </footer>
      </div>
    </div>
  )
}
