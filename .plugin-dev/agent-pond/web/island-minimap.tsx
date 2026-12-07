/**
 * BIU 小岛 · 深海星图风全景世界地图弹窗（IslandWorldMapModal）
 * - 与 3D 热带深海环礁和深松绿玻璃 HUD 100% 统一视觉语言（矢量等深线海图 + 发光环礁礁盘 + 虚线航路 + 罗盘）
 * - 零外部图片负担、零 backdrop-filter，瞬时渲染且支持昼/落日/夜光三套光影联动
 */
import { useEffect, useState } from 'react'
import {
  BIU_TOWN_DISTRICTS,
  FISHING_COVE_MAP_META,
  type IslandScene,
  type TownDistrictSpec,
  type WorldMood,
} from './atoll-layout.ts'

export interface IslandMapStats {
  pondCount: number
  totalHooked: number
  totalKept: number
  totalAnglers: number
}

/** 可爱 Q 弹的小 Biu 定位图标 */
function BiuBlobPinSvg({ size = 22 }: { size?: number }) {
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
        stroke="#ecfdf5"
        strokeWidth="2.2"
      />
      <ellipse cx="14" cy="18.2" rx="2.1" ry="4.4" transform="rotate(-8 14 18.2)" fill="#fff" />
      <ellipse cx="22.2" cy="17.2" rx="2.1" ry="4.4" transform="rotate(8 22.2 17.2)" fill="#fff" />
    </svg>
  )
}

const MAP_MOOD_PALETTE: Record<
  WorldMood,
  {
    seaDeep: string
    seaMid: string
    seaGlow: string
    gridLine: string
    routeLine: string
    reefHalo: string
    landFill: string
  }
> = {
  atoll: {
    seaDeep: '#05273a',
    seaMid: '#0a4a63',
    seaGlow: '#158a99',
    gridLine: 'rgba(125, 226, 220, 0.12)',
    routeLine: 'rgba(110, 231, 183, 0.42)',
    reefHalo: '#2dd4bf',
    landFill: '#1b6b59',
  },
  sunset: {
    seaDeep: '#111d34',
    seaMid: '#1f3b56',
    seaGlow: '#b86b4b',
    gridLine: 'rgba(253, 224, 171, 0.12)',
    routeLine: 'rgba(251, 191, 36, 0.44)',
    reefHalo: '#f59e0b',
    landFill: '#3b6654',
  },
  night: {
    seaDeep: '#031120',
    seaMid: '#07223a',
    seaGlow: '#0d4e66',
    gridLine: 'rgba(94, 234, 212, 0.11)',
    routeLine: 'rgba(56, 189, 248, 0.42)',
    reefHalo: '#22d3ee',
    landFill: '#114d48',
  },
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

export function IslandWorldMapModal({
  open,
  activeScene,
  stats,
  mood = 'night',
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

  const pal = MAP_MOOD_PALETTE[mood] ?? MAP_MOOD_PALETTE.night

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

  const cx = FISHING_COVE_MAP_META.mapX * 10
  const cy = FISHING_COVE_MAP_META.mapY * 5.6

  return (
    <div
      className="ap-modal-backdrop ap3-wmap-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="BIU 小岛世界地图"
      onClick={onClose}
    >
      <div className="ap3-wmap-shell" onClick={(e) => e.stopPropagation()}>
        <header className="ap3-wmap-head">
          <div className="ap3-wmap-title">
            <span className="ap3-wmap-emblem" aria-hidden="true">
              <BiuBlobPinSvg size={26} />
            </span>
            <div>
              <h3>BIU 小岛 · 海域星图</h3>
              <p>已开业 1 处核心海域 · 5 处规划岛屿装修中 · 点击岛屿乘艇前往</p>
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

        {/* 中部：深海等深线环礁矢量海图（与 3D 场景同源美学） */}
        <div className="ap3-wmap-canvas" style={{ background: pal.seaDeep }}>
          <svg
            className="ap3-wmap-svg"
            viewBox="0 0 1000 560"
            preserveAspectRatio="xMidYMid slice"
            aria-hidden="true"
          >
            <defs>
              <radialGradient id="wmapOceanBg" cx="50%" cy="54%" r="68%">
                <stop offset="0%" stopColor={pal.seaGlow} stopOpacity="0.58" />
                <stop offset="48%" stopColor={pal.seaMid} stopOpacity="0.88" />
                <stop offset="100%" stopColor={pal.seaDeep} stopOpacity="1" />
              </radialGradient>
              <radialGradient id="wmapHeroReef" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#6ee7b7" stopOpacity="0.55" />
                <stop offset="55%" stopColor={pal.reefHalo} stopOpacity="0.22" />
                <stop offset="100%" stopColor={pal.reefHalo} stopOpacity="0" />
              </radialGradient>
              <radialGradient id="wmapWipReef" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.32" />
                <stop offset="65%" stopColor="#0ea5e9" stopOpacity="0.1" />
                <stop offset="100%" stopColor="#0ea5e9" stopOpacity="0" />
              </radialGradient>
            </defs>

            {/* 深海渐变底 */}
            <rect x="0" y="0" width="1000" height="560" fill="url(#wmapOceanBg)" />

            {/* 经纬航海细网格 */}
            {[160, 330, 500, 670, 840].map((x) => (
              <line key={`vx-${x}`} x1={x} y1="0" x2={x} y2="560" stroke={pal.gridLine} strokeWidth="1" />
            ))}
            {[112, 224, 336, 448].map((y) => (
              <line key={`hy-${y}`} x1="0" y1={y} x2="1000" y2={y} stroke={pal.gridLine} strokeWidth="1" />
            ))}

            {/* 同心大洋等深线环 */}
            <ellipse cx={cx} cy={cy} rx="420" ry="235" fill="none" stroke={pal.gridLine} strokeWidth="1.2" strokeDasharray="6 8" />
            <ellipse cx={cx} cy={cy} rx="290" ry="165" fill="none" stroke={pal.gridLine} strokeWidth="1.2" />
            <ellipse cx={cx} cy={cy} rx="155" ry="96" fill="none" stroke="rgba(110, 231, 183, 0.22)" strokeWidth="1.5" />

            {/* 从中心灵池垂钓湾发散至 5 座规划岛屿的航海虚线 */}
            {BIU_TOWN_DISTRICTS.map((dist) => {
              const dx = dist.mapX * 10
              const dy = dist.mapY * 5.6
              const mx = (cx + dx) * 0.5
              const my = (cy + dy) * 0.5 - 18
              return (
                <path
                  key={`route-${dist.id}`}
                  d={`M ${cx} ${cy} Q ${mx} ${my} ${dx} ${dy}`}
                  fill="none"
                  stroke={pal.routeLine}
                  strokeWidth="1.8"
                  strokeDasharray="5 7"
                />
              )
            })}

            {/* 中心核心环礁：灵池垂钓湾（发光珊瑚浅滩 + 岛屿轮廓 + 环礁沙洲） */}
            <g transform={`translate(${cx}, ${cy})`}>
              <ellipse cx="0" cy="0" rx="126" ry="82" fill="url(#wmapHeroReef)" />
              <ellipse cx="0" cy="0" rx="88" ry="56" fill="none" stroke="rgba(110, 231, 183, 0.42)" strokeWidth="1.5" />
              <ellipse cx="-26" cy="-10" rx="34" ry="22" fill="#c7ba8b" opacity="0.9" />
              <ellipse cx="-26" cy="-12" rx="26" ry="15" fill={pal.landFill} />
              <ellipse cx="30" cy="12" rx="28" ry="18" fill="#c7ba8b" opacity="0.88" />
              <ellipse cx="30" cy="10" rx="21" ry="12" fill={pal.landFill} />
              <ellipse cx="4" cy="-24" rx="22" ry="14" fill="#c7ba8b" opacity="0.85" />
              <ellipse cx="4" cy="-25" rx="16" ry="9" fill="#22866c" />
            </g>

            {/* 四周 5 座规划中小岛礁盘 */}
            {BIU_TOWN_DISTRICTS.map((dist) => {
              const dx = dist.mapX * 10
              const dy = dist.mapY * 5.6
              return (
                <g key={`isle-${dist.id}`} transform={`translate(${dx}, ${dy})`}>
                  <ellipse cx="0" cy="0" rx="76" ry="50" fill="url(#wmapWipReef)" />
                  <ellipse cx="0" cy="0" rx="48" ry="31" fill="none" stroke={dist.accentColor} strokeOpacity="0.34" strokeWidth="1.3" strokeDasharray="4 4" />
                  <ellipse cx="0" cy="0" rx="32" ry="20" fill="#a89e78" opacity="0.72" />
                  <ellipse cx="0" cy="-2" rx="23" ry="13" fill="#1e4b49" />
                </g>
              )
            })}

            {/* 右下角极简航海罗盘装饰 */}
            <g transform="translate(932, 496)" opacity="0.48">
              <circle cx="0" cy="0" r="30" fill="none" stroke="#99f6e4" strokeWidth="1.2" />
              <circle cx="0" cy="0" r="22" fill="none" stroke="#99f6e4" strokeWidth="0.7" strokeDasharray="2 3" />
              <path d="M0 -26 L5 0 L0 26 L-5 0 Z" fill="#5eead4" opacity="0.75" />
              <path d="M-26 0 L0 -4 L26 0 L0 4 Z" fill="#99f6e4" opacity="0.45" />
              <text x="0" y="-33" textAnchor="middle" fill="#ccfbf1" fontSize="9" fontWeight="700">
                N
              </text>
            </g>
          </svg>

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
                <BiuBlobPinSvg size={20} />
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

          {/* 四周 5 座规划中岛屿热区 */}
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
                    <BiuBlobPinSvg size={20} />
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

        {/* 底部地点简报与直达按钮 */}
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
