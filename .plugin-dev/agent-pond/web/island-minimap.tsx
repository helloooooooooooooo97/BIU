/**
 * BIU 小岛 · 手绘海岛缩略小地图（IslandMiniMapWidget）+ 手绘全景世界地图（IslandWorldMapModal）
 * 灵感融合 QQ 企鹅小镇 × 动物森友会 × 摩尔庄园：
 * - 左下角直接采用真实手绘 3D 俯视卡通海岛缩略图 + 活蹦乱跳的果冻小 Biu 定位头像
 * - 点击展开 16:9 精致手绘全景世界地图，6 座手绘岛屿区域直接可点击，地标牌轻巧悬停在岛屿下方绝不遮挡建筑画面
 * - 严格零 backdrop-filter，保证 WebGL 视口 60fps 丝滑无掉帧
 */
import { useEffect, useState } from 'react'
import {
  BIU_TOWN_DISTRICTS,
  FISHING_COVE_MAP_META,
  type IslandScene,
  type TownDistrictSpec,
} from './atoll-layout.ts'
import { BIU_ISLAND_WORLD_MAP_DATA_URI } from './world-map-art.ts'

export interface IslandMapStats {
  pondCount: number
  totalHooked: number
  totalKept: number
  totalAnglers: number
}

/** 可爱 Q 弹的小 Biu 头像定位针（标示「你在这里」） */
function BiuBlobPinSvg({ size = 24 }: { size?: number }) {
  return (
    <svg viewBox="0 0 36 36" width={size} height={size} fill="none" aria-hidden="true">
      <defs>
        <radialGradient id="biuMapPinGrad" cx="35%" cy="28%" r="72%">
          <stop offset="0%" stopColor="#8efce4" />
          <stop offset="52%" stopColor="#20c997" />
          <stop offset="100%" stopColor="#0b7285" />
        </radialGradient>
      </defs>
      <path
        d="M18 3.5C26 3.5 32 9.5 32 18.2C32 26.5 26 32 18 32C10 32 4 26.5 4 18.2C4 9.5 10 3.5 18 3.5Z"
        fill="url(#biuMapPinGrad)"
        stroke="#fffbeb"
        strokeWidth="2.4"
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
    ? `${activeDistrict.emoji} ${activeDistrict.name}`
    : `${FISHING_COVE_MAP_META.emoji} ${FISHING_COVE_MAP_META.name}`
  const hereX = activeDistrict ? activeDistrict.mapX : FISHING_COVE_MAP_META.mapX
  const hereY = activeDistrict ? activeDistrict.mapY : FISHING_COVE_MAP_META.mapY

  return (
    <button
      type="button"
      className="ap3-minimap-card"
      onClick={onOpenWorldMap}
      title="点击展开 BIU 小岛手绘世界地图，前往不同地点"
      aria-label="打开 BIU 小岛世界地图"
    >
      <div className="ap3-minimap-sea">
        <img
          src={BIU_ISLAND_WORLD_MAP_DATA_URI}
          alt="BIU 小岛缩略地图"
          className="ap3-minimap-img"
          draggable={false}
        />

        {/* 当前位置脉冲光环 + 可爱小 Biu 定位点 */}
        <span
          className="ap3-minimap-here-pulse"
          style={{ left: `${hereX}%`, top: `${hereY}%` }}
        />
        <span
          className="ap3-minimap-avatar"
          style={{ left: `${hereX}%`, top: `${hereY}%` }}
        >
          <BiuBlobPinSvg size={19} />
        </span>

        {/* 迷你罗盘角标 */}
        <span className="ap3-minimap-compass" aria-hidden="true">🧭</span>

        {/* 若垂钓湾有待提竿鱼，右上角亮起轻量鱼获徽章 */}
        {stats.totalHooked > 0 && (
          <span
            className="ap3-minimap-fish-dot"
            title={`灵池垂钓湾有 ${stats.totalHooked} 条鱼待提竿`}
          >
            🐟 {stats.totalHooked}
          </span>
        )}
      </div>

      <div className="ap3-minimap-foot">
        <span className="ap3-minimap-loc">{currentLabel}</span>
        <span className="ap3-minimap-open-pill">🗺️ 展开</span>
      </div>
    </button>
  )
}

interface IslandWorldMapModalProps {
  open: boolean
  activeScene: IslandScene
  stats: IslandMapStats
  onClose: () => void
  onTravel: (scene: IslandScene) => void
}

type HoveredTarget =
  | { kind: 'fishing' }
  | { kind: 'construction'; district: TownDistrictSpec }

export function IslandWorldMapModal({
  open,
  activeScene,
  stats,
  onClose,
  onTravel,
}: IslandWorldMapModalProps) {
  const [hovered, setHovered] = useState<HoveredTarget | null>(null)

  useEffect(() => {
    if (!open) return
    setHovered(null)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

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

  return (
    <div
      className="ap-modal-backdrop ap3-wmap-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="BIU 小岛世界地图"
      onClick={onClose}
    >
      <div className="ap3-wmap-shell" onClick={(e) => e.stopPropagation()}>
        {/* 顶部航海卷轴标题栏 */}
        <header className="ap3-wmap-head">
          <div className="ap3-wmap-title">
            <span className="ap3-wmap-emblem" aria-hidden="true">
              <BiuBlobPinSvg size={28} />
            </span>
            <div>
              <h3>BIU 小岛 · 全景世界地图</h3>
              <p>已开业 1 处核心海域 · 5 处基础规划装修中 · 直接点击海岛乘艇前往</p>
            </div>
          </div>
          <div className="ap3-wmap-legend">
            <span className="ap3-wmap-leg is-open">✨ 已开业</span>
            <span className="ap3-wmap-leg is-wip">🚧 装修中</span>
            <button type="button" className="ap3-icon-btn" onClick={onClose} title="关闭地图 (Esc)">
              ✕
            </button>
          </div>
        </header>

        {/* 中部：16:9 精致手绘 BIU 小岛全景图 + 透明可点击海岛热区 + 底部轻巧地标名牌 */}
        <div className="ap3-wmap-canvas">
          <img
            src={BIU_ISLAND_WORLD_MAP_DATA_URI}
            alt="BIU 小岛全景手绘世界地图"
            className="ap3-wmap-art"
            draggable={false}
          />

          {/* 精致海图四边柔光内框 */}
          <div className="ap3-wmap-vignette" aria-hidden="true" />

          {/* 中心已开业主岛热区：🎣 灵池垂钓湾 */}
          <button
            type="button"
            className={`ap3-wmap-hotspot is-open is-hero${activeScene.kind === 'fishing' ? ' is-here' : ''}`}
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
                <BiuBlobPinSvg size={24} />
                <em>我在这里</em>
              </span>
            )}
            <span className="ap3-wmap-ribbon is-open">
              <span className="ap3-wmap-r-emoji">{FISHING_COVE_MAP_META.emoji}</span>
              <strong>{FISHING_COVE_MAP_META.name}</strong>
              <span className="ap3-wmap-badge is-open">已开业</span>
              {stats.totalHooked > 0 && (
                <span className="ap3-wmap-fish-chip">🐟 {stats.totalHooked}</span>
              )}
            </span>
          </button>

          {/* 四周 5 座规划中手绘小岛热区：🚧 装修中 */}
          {BIU_TOWN_DISTRICTS.map((dist) => {
            const isHere =
              activeScene.kind === 'construction' && activeScene.districtId === dist.id
            return (
              <button
                key={dist.id}
                type="button"
                className={`ap3-wmap-hotspot is-wip${isHere ? ' is-here' : ''}`}
                style={{
                  left: `${dist.mapX}%`,
                  top: `${dist.mapY}%`,
                }}
                onMouseEnter={() => setHovered({ kind: 'construction', district: dist })}
                onFocus={() => setHovered({ kind: 'construction', district: dist })}
                onClick={() => onTravel({ kind: 'construction', districtId: dist.id })}
              >
                <span className="ap3-wmap-halo" aria-hidden="true" />
                {isHere && (
                  <span className="ap3-wmap-here-avatar">
                    <BiuBlobPinSvg size={24} />
                    <em>我在这里</em>
                  </span>
                )}
                <span className="ap3-wmap-ribbon is-wip">
                  <span className="ap3-wmap-r-emoji">{dist.emoji}</span>
                  <strong>{dist.name}</strong>
                  <span className="ap3-wmap-badge is-wip">🚧 {dist.progress}%</span>
                </span>
              </button>
            )
          })}
        </div>

        {/* 底部地点规划简报与直达按钮 */}
        <footer className="ap3-wmap-foot">
          {preview.kind === 'fishing' ? (
            <>
              <div className="ap3-wmap-preview-info">
                <div className="ap3-wmap-preview-head">
                  <span>{FISHING_COVE_MAP_META.emoji}</span>
                  <strong>{FISHING_COVE_MAP_META.name}</strong>
                  <span className="ap3-wmap-badge is-open">✨ 已开业 · 核心海域</span>
                  <span className="ap3-wmap-stat-inline">
                    🏝️ {stats.pondCount} 池 · 🫧 {stats.totalAnglers} 钓手 · 🐟 {stats.totalHooked} 待提竿
                  </span>
                </div>
                <p>{FISHING_COVE_MAP_META.description}</p>
              </div>
              <button
                type="button"
                className="ap3-btn is-primary ap3-wmap-go"
                onClick={() => onTravel({ kind: 'fishing' })}
              >
                {isPreviewHere ? '✓ 当前就在这里' : '⛵ 乘艇返回灵池垂钓湾'}
              </button>
            </>
          ) : (
            <>
              <div className="ap3-wmap-preview-info">
                <div className="ap3-wmap-preview-head">
                  <span>{preview.district.emoji}</span>
                  <strong>{preview.district.name}</strong>
                  <span className="ap3-wmap-badge is-wip">🚧 装修中 {preview.district.progress}%</span>
                </div>
                <p>{preview.district.description}</p>
                <div className="ap3-wmap-plan-chips">
                  {preview.district.plannedFeatures.map((feat) => (
                    <span key={feat}>📐 {feat}</span>
                  ))}
                </div>
              </div>
              <button
                type="button"
                className="ap3-btn is-primary ap3-wmap-go"
                onClick={() =>
                  onTravel({ kind: 'construction', districtId: preview.district.id })
                }
              >
                {isPreviewHere ? '✓ 正在现场围观' : '⛵ 前往施工现场看看'}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  )
}
