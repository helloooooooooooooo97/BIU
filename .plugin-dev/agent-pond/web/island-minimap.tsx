/**
 * BIU 小岛 · 常驻角落小地图（IslandMiniMapWidget）+ 全岛交互世界地图（IslandWorldMapModal）
 * QQ 企鹅小镇 / 摩尔庄园式两层导航体验：
 * - 左下角常驻精简海图小地图，一眼看到「📍 你在这里」与各规划区分布，点击展开大地图
 * - 全景世界地图清晰展示 1 处已开业核心区（🎣 灵池垂钓湾）+ 5 处基础规划「🚧 装修中」地点
 * - 点击任意地点立即切场前往该地点的专属 3D 场景与专属功能界面（绝不混在同一片海里）
 */
import { useEffect, useState } from 'react'
import {
  BIU_TOWN_DISTRICTS,
  FISHING_COVE_MAP_META,
  type IslandScene,
  type TownDistrictSpec,
} from './atoll-layout.ts'

export interface IslandMapStats {
  pondCount: number
  totalHooked: number
  totalKept: number
  totalAnglers: number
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

  return (
    <button
      type="button"
      className="ap3-minimap-card"
      onClick={onOpenWorldMap}
      title="点击展开 BIU 小岛世界地图，切换前往不同地点"
      aria-label="打开 BIU 小岛世界地图"
    >
      <div className="ap3-minimap-sea">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="ap3-minimap-svg" aria-hidden="true">
          <defs>
            <radialGradient id="biuMiniSea" cx="50%" cy="54%" r="62%">
              <stop offset="0%" stopColor="#19828f" stopOpacity="0.95" />
              <stop offset="58%" stopColor="#0d4b63" stopOpacity="0.96" />
              <stop offset="100%" stopColor="#07283b" stopOpacity="1" />
            </radialGradient>
          </defs>
          <rect x="0" y="0" width="100" height="100" fill="url(#biuMiniSea)" />

          {/* 柔和海域等深圈 */}
          <ellipse cx="50" cy="56" rx="22" ry="16" fill="none" stroke="rgba(94,234,212,0.22)" strokeWidth="0.7" />
          <ellipse cx="50" cy="50" rx="40" ry="34" fill="none" stroke="rgba(125,211,252,0.14)" strokeWidth="0.6" strokeDasharray="2 2.5" />

          {/* 从灵池垂钓湾通往 5 处规划点的虚线航路 */}
          {BIU_TOWN_DISTRICTS.map((dist) => (
            <line
              key={`route-${dist.id}`}
              x1={FISHING_COVE_MAP_META.mapX}
              y1={FISHING_COVE_MAP_META.mapY}
              x2={dist.mapX}
              y2={dist.mapY}
              stroke="rgba(253,224,71,0.34)"
              strokeWidth="0.85"
              strokeDasharray="2.2 2.4"
            />
          ))}

          {/* 5 处装修中规划小岛缩略圆点 */}
          {BIU_TOWN_DISTRICTS.map((dist) => {
            const isHere = activeScene.kind === 'construction' && activeScene.districtId === dist.id
            return (
              <g key={dist.id}>
                <circle
                  cx={dist.mapX}
                  cy={dist.mapY}
                  r={isHere ? 5.6 : 4.2}
                  fill="rgba(245,158,11,0.28)"
                  stroke={isHere ? '#fde047' : 'rgba(253,224,71,0.58)'}
                  strokeWidth={isHere ? '1.3' : '0.8'}
                />
                <circle
                  cx={dist.mapX}
                  cy={dist.mapY}
                  r="2.1"
                  fill={isHere ? '#fef08a' : dist.accentColor}
                />
              </g>
            )
          })}

          {/* 中心已开业：灵池垂钓湾高亮碧绿岛屿点 */}
          <circle
            cx={FISHING_COVE_MAP_META.mapX}
            cy={FISHING_COVE_MAP_META.mapY}
            r={activeScene.kind === 'fishing' ? 9.5 : 7.2}
            fill="rgba(52,211,153,0.24)"
            stroke={activeScene.kind === 'fishing' ? '#6ee7b7' : 'rgba(110,231,183,0.65)'}
            strokeWidth={activeScene.kind === 'fishing' ? '1.5' : '0.9'}
          />
          <circle
            cx={FISHING_COVE_MAP_META.mapX}
            cy={FISHING_COVE_MAP_META.mapY}
            r="4.2"
            fill="#34d399"
            stroke="#ecfdf5"
            strokeWidth="1"
          />
        </svg>

        {/* 当前位置脉冲光圈 */}
        <span
          className="ap3-minimap-here-pulse"
          style={{
            left: `${activeDistrict ? activeDistrict.mapX : FISHING_COVE_MAP_META.mapX}%`,
            top: `${activeDistrict ? activeDistrict.mapY : FISHING_COVE_MAP_META.mapY}%`,
          }}
        />

        {/* 若垂钓湾有待提竿鱼，右上角亮起轻量鱼获提示点 */}
        {stats.totalHooked > 0 && (
          <span className="ap3-minimap-fish-dot" title={`灵池垂钓湾有 ${stats.totalHooked} 条鱼待提竿`}>
            🐟 {stats.totalHooked}
          </span>
        )}
      </div>

      <div className="ap3-minimap-foot">
        <span className="ap3-minimap-loc">{currentLabel}</span>
        <span className="ap3-minimap-open-pill">🗺️ 地图</span>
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
        {/* 顶部地图卷轴标题栏 */}
        <header className="ap3-wmap-head">
          <div className="ap3-wmap-title">
            <span className="ap3-wmap-emblem" aria-hidden="true">🗺️</span>
            <div>
              <h3>BIU 小岛 · 全景世界地图</h3>
              <p>已开放 1 处核心海域 · 5 处基础规划区装修中 · 点击任意岛屿立即乘艇前往</p>
            </div>
          </div>
          <div className="ap3-wmap-legend">
            <span className="ap3-wmap-leg is-open">● 已开业</span>
            <span className="ap3-wmap-leg is-wip">🚧 装修中</span>
            <button type="button" className="ap3-icon-btn" onClick={onClose} title="关闭地图 (Esc)">
              ✕
            </button>
          </div>
        </header>

        {/* 中部手绘风交互海岛大地图 */}
        <div className="ap3-wmap-canvas">
          <svg viewBox="0 0 800 440" preserveAspectRatio="xMidYMid slice" className="ap3-wmap-bg" aria-hidden="true">
            <defs>
              <radialGradient id="biuWorldSea" cx="50%" cy="54%" r="64%">
                <stop offset="0%" stopColor="#1ca3a8" />
                <stop offset="46%" stopColor="#0f6482" />
                <stop offset="100%" stopColor="#082e47" />
              </radialGradient>
              <radialGradient id="biuLagoonHalo" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#5eead4" stopOpacity="0.45" />
                <stop offset="65%" stopColor="#2dd4bf" stopOpacity="0.16" />
                <stop offset="100%" stopColor="#2dd4bf" stopOpacity="0" />
              </radialGradient>
            </defs>

            <rect x="0" y="0" width="800" height="440" fill="url(#biuWorldSea)" />

            {/* 海图经纬装饰线与海浪纹 */}
            <ellipse cx="400" cy="246" rx="160" ry="102" fill="url(#biuLagoonHalo)" />
            <ellipse cx="400" cy="224" rx="310" ry="184" fill="none" stroke="rgba(186,230,253,0.14)" strokeWidth="1.2" strokeDasharray="6 8" />
            <ellipse cx="400" cy="224" rx="215" ry="126" fill="none" stroke="rgba(186,230,253,0.12)" strokeWidth="1" />

            {/* 可爱装饰海浪线 */}
            <path d="M68 92 Q80 84 92 92 T116 92" fill="none" stroke="rgba(224,242,254,0.22)" strokeWidth="2" strokeLinecap="round" />
            <path d="M668 96 Q680 88 692 96 T716 96" fill="none" stroke="rgba(224,242,254,0.22)" strokeWidth="2" strokeLinecap="round" />
            <path d="M352 384 Q366 376 380 384 T408 384" fill="none" stroke="rgba(224,242,254,0.2)" strokeWidth="2" strokeLinecap="round" />
            <path d="M510 356 Q522 348 534 356 T558 356" fill="none" stroke="rgba(224,242,254,0.18)" strokeWidth="2" strokeLinecap="round" />

            {/* 从灵池垂钓湾放射到 5 处规划点的航海虚线 */}
            {BIU_TOWN_DISTRICTS.map((dist) => {
              const x1 = (FISHING_COVE_MAP_META.mapX / 100) * 800
              const y1 = (FISHING_COVE_MAP_META.mapY / 100) * 440
              const x2 = (dist.mapX / 100) * 800
              const y2 = (dist.mapY / 100) * 440
              const mx = (x1 + x2) * 0.5
              const my = (y1 + y2) * 0.5 - 16
              return (
                <path
                  key={`lane-${dist.id}`}
                  d={`M ${x1} ${y1} Q ${mx} ${my} ${x2} ${y2}`}
                  fill="none"
                  stroke="rgba(253,224,71,0.42)"
                  strokeWidth="2.2"
                  strokeDasharray="6 7"
                  strokeLinecap="round"
                />
              )
            })}

            {/* 5 座规划小岛底部的卡通沙滩轮廓 */}
            {BIU_TOWN_DISTRICTS.map((dist) => {
              const cx = (dist.mapX / 100) * 800
              const cy = (dist.mapY / 100) * 440
              return (
                <g key={`isle-${dist.id}`}>
                  <ellipse cx={cx} cy={cy + 8} rx="58" ry="30" fill="rgba(94,234,212,0.22)" />
                  <ellipse cx={cx} cy={cy + 5} rx="42" ry="20" fill="#e8cfa0" stroke="rgba(255,250,235,0.65)" strokeWidth="2" />
                  <ellipse cx={cx} cy={cy + 2} rx="31" ry="13" fill="#5da66b" />
                </g>
              )
            })}

            {/* 中心灵池垂钓湾：较大且丰饶的翡翠珊瑚环礁轮廓 */}
            <g>
              <ellipse cx="400" cy="252" rx="88" ry="44" fill="rgba(94,234,212,0.34)" />
              <ellipse cx="400" cy="248" rx="64" ry="30" fill="#f0d9a8" stroke="#fef9e7" strokeWidth="2.5" />
              <ellipse cx="394" cy="244" rx="46" ry="20" fill="#34b37a" />
              <ellipse cx="428" cy="252" rx="18" ry="9" fill="#5eead4" opacity="0.72" />
            </g>

            {/* 右下角航海罗盘装饰 */}
            <g transform="translate(744, 384)" opacity="0.65">
              <circle cx="0" cy="0" r="26" fill="rgba(7,34,46,0.5)" stroke="#fde68a" strokeWidth="1.2" />
              <polygon points="0,-20 5,-4 0,-8 -5,-4" fill="#fde047" />
              <polygon points="0,20 5,4 0,8 -5,4" fill="#94a3b8" />
              <polygon points="-20,0 -4,-5 -8,0 -4,5" fill="#94a3b8" />
              <polygon points="20,0 4,-5 8,0 4,5" fill="#94a3b8" />
              <text x="0" y="-29" textAnchor="middle" fill="#fef08a" fontSize="9" fontWeight="700">N</text>
            </g>
          </svg>

          {/* 节点 1（核心已开业）：🎣 灵池垂钓湾 */}
          <button
            type="button"
            className={`ap3-wmap-node is-open${activeScene.kind === 'fishing' ? ' is-here' : ''}`}
            style={{
              left: `${FISHING_COVE_MAP_META.mapX}%`,
              top: `${FISHING_COVE_MAP_META.mapY}%`,
            }}
            onMouseEnter={() => setHovered({ kind: 'fishing' })}
            onFocus={() => setHovered({ kind: 'fishing' })}
            onClick={() => onTravel({ kind: 'fishing' })}
          >
            {activeScene.kind === 'fishing' && (
              <span className="ap3-wmap-here-tag">📍 你在这里</span>
            )}
            <div className="ap3-wmap-node-top">
              <span className="ap3-wmap-node-emoji">{FISHING_COVE_MAP_META.emoji}</span>
              <strong>{FISHING_COVE_MAP_META.name}</strong>
              <span className="ap3-wmap-badge is-open">已开业</span>
            </div>
            <div className="ap3-wmap-node-sub">
              <span>🏝️ {stats.pondCount} 池</span>
              <span>🫧 {stats.totalAnglers} 钓手</span>
              {stats.totalHooked > 0 && (
                <span className="is-hot">🐟 {stats.totalHooked} 待提竿</span>
              )}
            </div>
          </button>

          {/* 节点 2~6（规划中）：5 处「🚧 装修中」地点 */}
          {BIU_TOWN_DISTRICTS.map((dist) => {
            const isHere =
              activeScene.kind === 'construction' && activeScene.districtId === dist.id
            return (
              <button
                key={dist.id}
                type="button"
                className={`ap3-wmap-node is-wip${isHere ? ' is-here' : ''}`}
                style={{
                  left: `${dist.mapX}%`,
                  top: `${dist.mapY}%`,
                }}
                onMouseEnter={() => setHovered({ kind: 'construction', district: dist })}
                onFocus={() => setHovered({ kind: 'construction', district: dist })}
                onClick={() => onTravel({ kind: 'construction', districtId: dist.id })}
              >
                {isHere && <span className="ap3-wmap-here-tag">📍 你在这里</span>}
                <div className="ap3-wmap-node-top">
                  <span className="ap3-wmap-node-emoji">{dist.emoji}</span>
                  <strong>{dist.name}</strong>
                  <span className="ap3-wmap-badge is-wip">🚧 {dist.progress}%</span>
                </div>
                <div className="ap3-wmap-node-sub">
                  <span>{dist.tagline}</span>
                </div>
              </button>
            )
          })}
        </div>

        {/* 底部地点简介与一键直达栏 */}
        <footer className="ap3-wmap-foot">
          {preview.kind === 'fishing' ? (
            <>
              <div className="ap3-wmap-preview-info">
                <div className="ap3-wmap-preview-head">
                  <span>{FISHING_COVE_MAP_META.emoji}</span>
                  <strong>{FISHING_COVE_MAP_META.name}</strong>
                  <span className="ap3-wmap-badge is-open">已开业 · 核心场所</span>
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
                  <span className="ap3-wmap-badge is-wip">🚧 基础规划 · 装修中 {preview.district.progress}%</span>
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
