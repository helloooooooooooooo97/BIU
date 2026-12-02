/** 夜间模式 3D 乐高微缩世界：原生 WebGL2 夜间乐高沙盘 + 零配置内部小人孵化 + 上下文直觉交互 + LOD 铭牌 + 雷达小地图。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  FARMER_ROLE_META,
  type AutomationMode,
  type FarmItem,
  type FarmItemKind,
  type FarmStatePayload,
  type FarmerRole,
} from '../shared/types.ts'
import {
  applyFarmStarterPreset,
  dispatchFarmAction,
  fetchFarmState,
  openAgentSession,
  openToolPlugin,
  revealCollectionInWorkbench,
  revealRecordInWorkbench,
  saveFarmConfigApi,
  spawnFarmAgent,
  updateFarmItemApi,
} from './api.ts'
import {
  LegoBatch,
  LegoRenderer,
  hexToRgb,
  type CameraState,
  type HitBox,
  type Particle,
  type Vec3,
} from './lego-engine.ts'
import {
  buildLegoFarmScene,
  type MinimapDot,
  type SceneDistrict,
  type SceneLabel,
} from './lego-scene.ts'
import { ConfigDrawer } from './modals/ConfigDrawer.tsx'
import { PlantModal } from './modals/PlantModal.tsx'
import { BugSprite, CropSprite, FarmerSprite, WellSprite } from './sprites.tsx'

type LabelMode = 'auto' | 'all' | 'off'

const ROLES: FarmerRole[] = ['scout', 'fixer', 'verifier', 'harvester']

const MODE_LABEL: Record<AutomationMode, string> = {
  manual: '手动',
  'semi-auto': '半自动',
  auto: '全自动',
}

const DEFAULT_CAMERA: CameraState = {
  yaw: 0.56,
  pitch: 0.62,
  distance: 92,
  targetX: 0,
  targetY: 0.4,
  targetZ: 2,
}

type FloatingPop = { id: number; targetKey: string; text: string; tone: 'good' | 'warn' | 'bad' | 'info' }

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

const WORLD_STYLES = `
.hf-world {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background:
    radial-gradient(1.5px 1.5px at 14% 18%, rgba(255, 255, 255, 0.72), transparent),
    radial-gradient(1.5px 1.5px at 78% 14%, rgba(186, 230, 253, 0.78), transparent),
    radial-gradient(1px 1px at 34% 26%, rgba(254, 240, 138, 0.68), transparent),
    radial-gradient(1.5px 1.5px at 62% 22%, rgba(255, 255, 255, 0.65), transparent),
    radial-gradient(1px 1px at 88% 32%, rgba(196, 181, 253, 0.75), transparent),
    radial-gradient(1.5px 1.5px at 22% 72%, rgba(186, 230, 253, 0.55), transparent),
    radial-gradient(1px 1px at 82% 68%, rgba(254, 240, 138, 0.6), transparent),
    radial-gradient(ellipse at 50% 0%, #151c42 0%, #0a0f28 52%, #050714 100%);
  color: #e2e8f0;
  font-size: 13px;
  user-select: none;
}
.hf-world.is-paused * { animation-play-state: paused !important; }

/* 全屏 3D 乐高画布容器 */
.hf-stage-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  width: 100%;
  overflow: hidden;
}
.hf-canvas {
  display: block;
  width: 100%;
  height: 100%;
  touch-action: none;
  cursor: grab;
}
.hf-canvas.is-grabbing { cursor: grabbing; }
.hf-canvas.is-hover { cursor: pointer; }
.hf-canvas.is-pixel { image-rendering: pixelated; image-rendering: crisp-edges; }

/* 3D 投影悬浮标签层（支持相机距离 LOD） */
.hf-overlay-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  z-index: 6;
}
.hf-tag3d {
  position: absolute;
  left: 0;
  top: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  max-width: 158px;
  padding: 3px 8px;
  border-radius: 7px;
  background: rgba(10, 15, 28, 0.84);
  border: 1px solid rgba(148, 163, 184, 0.28);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.48);
  backdrop-filter: blur(6px);
  color: #f1f5f9;
  font-size: 11px;
  line-height: 1.2;
  will-change: transform, opacity;
  transition: border-color .14s, background .14s, opacity .18s;
}
.hf-tag3d.is-district {
  max-width: 190px;
  padding: 5px 11px;
  border-radius: 999px;
  background: rgba(10, 15, 28, 0.9);
  border: 1px solid rgba(250, 204, 21, 0.35);
  font-size: 12px;
  letter-spacing: .02em;
}
.hf-tag3d.is-muted {
  opacity: 0.72;
  background: rgba(15, 23, 42, 0.68);
  border-style: dashed;
}
.hf-tag3d.is-hover {
  border-color: #ffd166;
  background: rgba(11, 17, 30, 0.96);
  z-index: 20;
}
.hf-tag3d.is-selected {
  border-color: #34d399;
  box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.32), 0 8px 20px rgba(0, 0, 0, 0.55);
  z-index: 22;
}
.hf-tag3d-row {
  display: flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
}
.hf-tag3d-title {
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 112px;
}
.hf-tag3d.is-district .hf-tag3d-title { max-width: 140px; }
.hf-tag3d-badge {
  flex: none;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 9px;
  font-weight: 800;
  background: rgba(148, 163, 184, 0.18);
  color: #cbd5e1;
}
.hf-tag3d-badge.is-p0, .hf-tag3d-badge.is-alarm { background: rgba(244, 63, 94, 0.88); color: #fff; }
.hf-tag3d-badge.is-p1 { background: rgba(249, 115, 22, 0.88); color: #fff; }
.hf-tag3d-badge.is-ripe { background: rgba(250, 204, 21, 0.9); color: #1c1917; }
.hf-tag3d-badge.is-verify { background: rgba(34, 211, 238, 0.25); color: #67e8f9; border: 1px solid rgba(34, 211, 238, 0.45); }
.hf-tag3d-bar {
  width: 100%;
  height: 3px;
  border-radius: 2px;
  background: rgba(255, 255, 255, 0.12);
  overflow: hidden;
}
.hf-tag3d-bar > i {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, #22d3ee, #ffd166);
}

/* 顶部暗夜微磨砂 HUD */
.hf-hud {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 15;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  pointer-events: none;
}
.hf-hud > * { pointer-events: auto; }

.hf-signpost {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 6px 12px;
  border-radius: 10px;
  background: rgba(11, 17, 30, 0.84);
  border: 1px solid rgba(148, 163, 184, 0.24);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.42);
  backdrop-filter: blur(10px);
  cursor: pointer;
  color: #f1f5f9;
  transition: border-color .14s, background .14s;
}
.hf-signpost:hover { border-color: rgba(255, 209, 102, 0.55); background: rgba(15, 23, 42, 0.94); }
.hf-lego-stud-mark {
  display: grid;
  grid-template-columns: repeat(2, 7px);
  gap: 3px;
  padding: 4px;
  border-radius: 6px;
  background: #b5261e;
  box-shadow: inset 0 -2px 0 #7d1814;
}
.hf-lego-stud-mark > i {
  display: block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #ffd166;
  box-shadow: 0 1px 0 #92400e;
}
.hf-sign-title { font-size: 13px; font-weight: 800; letter-spacing: .01em; }
.hf-sign-sub {
  font-size: 11px;
  color: #94a3b8;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hf-hud-pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.hf-brick-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 8px;
  background: rgba(11, 17, 30, 0.84);
  border: 1px solid rgba(148, 163, 184, 0.22);
  backdrop-filter: blur(8px);
  color: #cbd5e1;
  font-size: 12px;
  font-weight: 700;
}
.hf-brick-pill.is-danger {
  background: rgba(244, 63, 94, 0.22);
  border-color: rgba(244, 63, 94, 0.55);
  color: #fda4af;
}
.hf-brick-pill.is-gold {
  background: rgba(250, 204, 21, 0.16);
  border-color: rgba(250, 204, 21, 0.45);
  color: #fde047;
}
.hf-brick-pill.is-cyan {
  background: rgba(34, 211, 238, 0.14);
  border-color: rgba(34, 211, 238, 0.4);
  color: #67e8f9;
}

.hf-mode-switch {
  display: inline-flex;
  padding: 2px;
  border-radius: 8px;
  background: rgba(11, 17, 30, 0.86);
  border: 1px solid rgba(148, 163, 184, 0.24);
  backdrop-filter: blur(8px);
}
.hf-mode-seg {
  border: 0;
  background: transparent;
  color: #94a3b8;
  padding: 4px 9px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
}
.hf-mode-seg.is-on { background: rgba(52, 211, 153, 0.22); color: #6ee7b7; }
.hf-mode-seg.is-on.is-auto { background: rgba(255, 209, 102, 0.24); color: #ffd166; }

.hf-hud-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid rgba(148, 163, 184, 0.26);
  background: rgba(15, 23, 42, 0.86);
  backdrop-filter: blur(8px);
  color: #e2e8f0;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  transition: border-color .12s, background .12s, color .12s;
}
.hf-hud-btn:hover:not(:disabled) { border-color: rgba(226, 232, 240, 0.45); background: rgba(30, 41, 59, 0.94); color: #fff; }
.hf-hud-btn:disabled { opacity: .5; cursor: not-allowed; }
.hf-hud-btn.is-amber {
  background: rgba(245, 158, 11, 0.2);
  border-color: rgba(251, 191, 36, 0.5);
  color: #fde68a;
}
.hf-hud-btn.is-cyan {
  background: rgba(34, 211, 238, 0.16);
  border-color: rgba(34, 211, 238, 0.45);
  color: #67e8f9;
}
.hf-hud-btn.is-green {
  background: rgba(52, 211, 153, 0.18);
  border-color: rgba(52, 211, 153, 0.48);
  color: #6ee7b7;
}

/* 开局引导悬浮条 */
.hf-welcome-board {
  position: absolute;
  top: 64px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 16;
  width: min(680px, calc(100% - 28px));
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 12px;
  background: rgba(11, 17, 30, 0.92);
  border: 1px solid rgba(255, 209, 102, 0.45);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(10px);
}

/* 左下角 3D 视角与 LOD 控制条 */
.hf-cam-dock {
  position: absolute;
  left: 14px;
  bottom: 14px;
  z-index: 18;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
}
.hf-cam-row {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 10px;
  background: rgba(11, 17, 30, 0.86);
  border: 1px solid rgba(148, 163, 184, 0.22);
  backdrop-filter: blur(8px);
}
.hf-cam-btn {
  border: 0;
  background: transparent;
  color: #94a3b8;
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  transition: background .12s, color .12s;
}
.hf-cam-btn:hover { background: rgba(255, 255, 255, 0.1); color: #f8fafc; }
.hf-cam-btn.is-on { background: rgba(255, 209, 102, 0.22); color: #ffd166; }
.hf-cam-hint {
  font-size: 10px;
  font-weight: 600;
  color: #94a3b8;
  background: rgba(11, 17, 30, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.16);
  padding: 2px 8px;
  border-radius: 999px;
}

/* 右下角交互式雷达小地图 */
.hf-minimap {
  position: absolute;
  right: 14px;
  bottom: 14px;
  z-index: 20;
  width: 176px;
  padding: 6px;
  border-radius: 10px;
  background: rgba(10, 15, 28, 0.88);
  border: 1px solid rgba(148, 163, 184, 0.26);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.52);
  backdrop-filter: blur(10px);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.hf-minimap-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10px;
  font-weight: 700;
  color: #94a3b8;
}
.hf-minimap-board {
  position: relative;
  width: 162px;
  height: 112px;
  border-radius: 7px;
  background: radial-gradient(circle at 50% 50%, #17273b 0%, #0b1322 100%);
  border: 1px solid rgba(148, 163, 184, 0.18);
  overflow: hidden;
  cursor: crosshair;
}
.hf-minimap-zone {
  position: absolute;
  border-radius: 4px;
  border: 1px dashed rgba(148, 163, 184, 0.22);
  pointer-events: none;
}
.hf-minimap-dot {
  position: absolute;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  pointer-events: none;
}
.hf-minimap-dot.is-pulse {
  box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.22);
}
.hf-minimap-cam {
  position: absolute;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 1.5px solid #f8fafc;
  box-shadow: 0 0 8px rgba(248, 250, 252, 0.55);
  transform: translate(-50%, -50%);
  pointer-events: none;
}
.hf-minimap-cam::after {
  content: '';
  position: absolute;
  left: 50%;
  bottom: 50%;
  width: 26px;
  height: 22px;
  transform: translateX(-50%);
  background: linear-gradient(180deg, rgba(34, 211, 238, 0.04) 0%, rgba(34, 211, 238, 0.42) 100%);
  clip-path: polygon(50% 100%, 4% 0%, 96% 0%);
  pointer-events: none;
}

/* 飘字反馈 */
.hf-pop {
  position: absolute;
  left: 0;
  top: 0;
  z-index: 25;
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.3);
  font-size: 11px;
  font-weight: 800;
  white-space: nowrap;
  pointer-events: none;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
  animation: hf-float-up 1.55s ease-out forwards;
}
.hf-pop.is-hud { left: 50%; top: 58px; }
.hf-pop.is-good { background: rgba(22, 163, 74, 0.92); color: #fff; }
.hf-pop.is-info { background: rgba(2, 132, 199, 0.92); color: #fff; }
.hf-pop.is-warn { background: rgba(217, 119, 6, 0.92); color: #fff; }
.hf-pop.is-bad { background: rgba(225, 29, 72, 0.92); color: #fff; }

/* 底部居中：街区快速跳转栏 + 快捷操作 + 实时跑马灯 */
.hf-bottom-dock {
  position: absolute;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  z-index: 22;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  max-width: calc(100% - 380px);
  pointer-events: none;
}
.hf-ticker {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  padding: 3px 11px;
  border-radius: 999px;
  background: rgba(11, 17, 30, 0.84);
  border: 1px solid rgba(148, 163, 184, 0.22);
  backdrop-filter: blur(8px);
  font-size: 11px;
  font-weight: 600;
  color: #cbd5e1;
  cursor: pointer;
}
.hf-ticker-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 320px; }

.hf-district-bar {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  border-radius: 12px;
  background: rgba(10, 15, 28, 0.9);
  border: 1px solid rgba(148, 163, 184, 0.24);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.52);
  backdrop-filter: blur(10px);
}
.hf-district-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: #cbd5e1;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
  transition: background .12s, border-color .12s, color .12s;
}
.hf-district-btn:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
.hf-district-btn.is-active {
  background: rgba(34, 211, 238, 0.16);
  border-color: rgba(34, 211, 238, 0.45);
  color: #67e8f9;
}
.hf-district-sep { width: 1px; height: 18px; background: rgba(148, 163, 184, 0.2); margin: 0 2px; }
.hf-district-count {
  padding: 0 5px;
  border-radius: 999px;
  font-size: 10px;
  background: rgba(148, 163, 184, 0.18);
  color: #e2e8f0;
}

/* 选中地块悬浮操作卡 */
.hf-inspector-card {
  position: absolute;
  right: 14px;
  bottom: 162px;
  z-index: 26;
  width: min(338px, calc(100% - 28px));
  padding: 12px 14px;
  border-radius: 12px;
  background: rgba(11, 17, 30, 0.94);
  border: 1px solid rgba(52, 211, 153, 0.5);
  box-shadow: 0 16px 36px rgba(0, 0, 0, 0.58);
  backdrop-filter: blur(12px);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.hf-inspector-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.hf-inspector-title { font-size: 14px; font-weight: 800; line-height: 1.35; display: flex; align-items: center; gap: 6px; }
.hf-inspector-meta { display: flex; flex-wrap: wrap; gap: 5px; font-size: 11px; color: #cbd5e1; }
.hf-inspector-chip { padding: 2px 7px; border-radius: 6px; background: rgba(255, 255, 255, 0.08); }
.hf-inspector-actions { display: flex; flex-wrap: wrap; gap: 6px; }

/* 农具棚浮窗 */
.hf-shed-popover {
  position: absolute;
  right: 14px;
  top: 58px;
  z-index: 28;
  width: min(312px, calc(100% - 28px));
  padding: 12px;
  border-radius: 12px;
  background: rgba(11, 17, 30, 0.95);
  border: 1px solid rgba(255, 209, 102, 0.42);
  box-shadow: 0 16px 34px rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(12px);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.hf-tools-rack { display: flex; flex-wrap: wrap; gap: 6px; }
.hf-rack-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px;
  border-radius: 8px;
  border: 1px solid rgba(255, 209, 102, 0.3);
  background: rgba(30, 41, 59, 0.85);
  color: #f1f5f9;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
}
.hf-rack-item:hover { filter: brightness(1.14); }

/* 日志浮窗 */
.hf-log-popover {
  position: absolute;
  left: 14px;
  bottom: 84px;
  z-index: 28;
  width: min(370px, calc(100% - 28px));
  max-height: 270px;
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  background: rgba(11, 17, 30, 0.95);
  border: 1px solid rgba(34, 211, 238, 0.4);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(12px);
  overflow: hidden;
}
.hf-log-list {
  flex: 1;
  overflow-y: auto;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.hf-log-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  padding: 4px 7px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.05);
}
.hf-log-row.is-good { color: #86efac; }
.hf-log-row.is-warn { color: #fde047; }
.hf-log-row.is-bad { color: #fda4af; }

/* 无 WebGL2 时的轻量降级网格 */
.hf-fallback {
  flex: 1;
  overflow-y: auto;
  padding: 68px 16px 96px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.hf-fallback-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px;
}
.hf-fallback-card {
  padding: 10px;
  border-radius: 10px;
  background: rgba(30, 41, 59, 0.85);
  border: 1px solid rgba(148, 163, 184, 0.28);
  color: #f1f5f9;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}
.hf-sprite { width: 32px; height: 32px; display: block; flex: none; }
.hf-farmer-svg { width: 28px; height: 28px; display: block; }
.hf-farmer-svg.is-compact { width: 22px; height: 22px; }

/* 共用按钮 & 弹窗/抽屉样式 */
.hf-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid rgba(148, 163, 184, 0.24);
  background: rgba(255, 255, 255, 0.07);
  color: #f1f5f9;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}
.hf-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.14); }
.hf-btn:disabled { opacity: .5; cursor: not-allowed; }
.hf-btn.is-primary { background: rgba(52, 211, 153, 0.2); border-color: rgba(52, 211, 153, 0.5); color: #6ee7b7; }
.hf-btn.is-danger { background: rgba(244, 63, 94, 0.22); border-color: rgba(244, 63, 94, 0.55); color: #fda4af; }
.hf-btn.is-info { background: rgba(34, 211, 238, 0.18); border-color: rgba(34, 211, 238, 0.48); color: #67e8f9; }
.hf-btn.is-sm { padding: 3px 8px; font-size: 11px; }
.hf-icon-btn {
  border: 0;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  font-size: 14px;
  padding: 3px 6px;
  border-radius: 6px;
}
.hf-icon-btn:hover { background: rgba(255, 255, 255, 0.1); color: #fff; }
.hf-muted { color: #94a3b8; font-size: 11px; }

.hf-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(2, 6, 23, 0.65);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.hf-modal-backdrop.is-drawer { justify-content: flex-end; padding: 0; }
.hf-modal {
  width: min(520px, 100%);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  background: var(--biu-color-bg, #0f172a);
  border: 1px solid rgba(148, 163, 184, 0.28);
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.65);
  color: var(--biu-color-text, #eceef0);
}
.hf-drawer {
  width: min(560px, 92vw);
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--biu-color-bg, #0f172a);
  border-left: 1px solid rgba(148, 163, 184, 0.24);
  box-shadow: -12px 0 36px rgba(0, 0, 0, 0.55);
  color: var(--biu-color-text, #eceef0);
}
.hf-modal-head, .hf-modal-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.hf-modal-foot { border-bottom: 0; border-top: 1px solid rgba(255, 255, 255, 0.08); justify-content: flex-end; }
.hf-modal-title { font-size: 14px; font-weight: 800; }
.hf-modal-body, .hf-drawer-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.hf-seg-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.hf-seg-row.is-subtle { grid-template-columns: repeat(2, 1fr); }
.hf-seg-btn {
  padding: 7px 8px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  color: #cbd5e1;
  font-size: 12px;
  cursor: pointer;
}
.hf-seg-btn.is-active { background: rgba(52, 211, 153, 0.2); border-color: #34d399; color: #6ee7b7; font-weight: 700; }
.hf-seg-btn.is-active.is-danger { background: rgba(244, 63, 94, 0.22); border-color: #f43f5e; color: #fda4af; }
.hf-seg-btn.is-active.is-info { background: rgba(34, 211, 238, 0.2); border-color: #22d3ee; color: #67e8f9; }
.hf-field { display: flex; flex-direction: column; gap: 5px; font-size: 12px; }
.hf-field > span { color: #94a3b8; font-size: 11px; }
.hf-field input, .hf-field select, .hf-field textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(0, 0, 0, 0.35);
  color: #f1f5f9;
  font-size: 12px;
  font-family: inherit;
}
.hf-grid-2 { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
.hf-grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
.hf-span-2 { grid-column: span 2; }
.hf-record-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 180px;
  overflow-y: auto;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.1);
}
.hf-record-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #f1f5f9;
  font-size: 12px;
  cursor: pointer;
  text-align: left;
}
.hf-record-opt:hover { background: rgba(255, 255, 255, 0.08); }
.hf-record-opt.is-selected { background: rgba(52, 211, 153, 0.22); color: #6ee7b7; }
.hf-empty-mini { padding: 36px; text-align: center; color: #cbd5e1; font-size: 14px; font-weight: 700; }
.hf-error { padding: 7px 10px; border-radius: 7px; background: rgba(244, 63, 94, 0.22); color: #fda4af; font-size: 12px; }
.hf-cfg-section { display: flex; flex-direction: column; gap: 8px; padding-bottom: 12px; border-bottom: 1px solid rgba(255, 255, 255, 0.08); }
.hf-cfg-section h4 { margin: 0; font-size: 13px; }
.hf-cfg-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.hf-hint { margin: 0; font-size: 11px; color: #cbd5e1; line-height: 1.45; }
.hf-farmer-cfg-list { display: flex; flex-direction: column; gap: 8px; }
.hf-farmer-cfg-card {
  padding: 10px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.04);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.hf-farmer-cfg-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.hf-toggle { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; cursor: pointer; }
.hf-chip-pool { display: flex; flex-wrap: wrap; gap: 6px; }
.hf-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  color: #cbd5e1;
  font-size: 12px;
  cursor: pointer;
}
.hf-chip.is-picked { border-color: #34d399; background: rgba(52, 211, 153, 0.2); color: #6ee7b7; }

@keyframes hf-float-up {
  0% { opacity: 0; transform: translate(-50%, 6px) scale(.9); }
  16% { opacity: 1; transform: translate(-50%, -6px) scale(1.04); }
  100% { opacity: 0; transform: translate(-50%, -34px) scale(1); }
}
`

export function FarmPanel({ active = true }: { active?: boolean }) {
  const [state, setState] = useState<FarmStatePayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [selectedPath, setSelectedPath] = useState<string>('')
  const [hoveredId, setHoveredId] = useState<string>('')
  const [busyKey, setBusyKey] = useState<string>('')
  const [pops, setPops] = useState<FloatingPop[]>([])
  const [plantKind, setPlantKind] = useState<FarmItemKind | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const [logOpen, setLogOpen] = useState(false)
  const [shedOpen, setShedOpen] = useState(false)
  const [pixelMode, setPixelMode] = useState(false)
  const [labelMode, setLabelMode] = useState<LabelMode>('auto')
  const [activeDistrict, setActiveDistrict] = useState<SceneDistrict['id']>('overview')
  const [isDragging, setIsDragging] = useState(false)
  const [webglFailed, setWebglFailed] = useState(false)

  const popSeq = useRef(0)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const rendererRef = useRef<LegoRenderer | null>(null)
  const batchRef = useRef<LegoBatch>(new LegoBatch())
  const particlesRef = useRef<Particle[]>([])
  const anchorMapRef = useRef<Map<string, Vec3>>(new Map())
  const labelElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const popElsRef = useRef<Map<number, HTMLDivElement>>(new Map())
  const minimapCamRef = useRef<HTMLDivElement | null>(null)

  const camRef = useRef<CameraState>({ ...DEFAULT_CAMERA })
  const targetCamRef = useRef<CameraState>({ ...DEFAULT_CAMERA })
  const dragRef = useRef<{
    active: boolean
    mode: 'orbit' | 'pan'
    button: number
    startX: number
    startY: number
    lastX: number
    lastY: number
    moved: number
  }>({ active: false, mode: 'orbit', button: 0, startX: 0, startY: 0, lastX: 0, lastY: 0, moved: 0 })

  const burstBricks = useCallback((targetKey: string, hexPalette: string[], count = 16) => {
    const anchor = anchorMapRef.current.get(targetKey) ?? [0, 1.5, 0]
    for (let i = 0; i < count; i++) {
      const hex = hexPalette[i % hexPalette.length]!
      const [r, g, b] = hexToRgb(hex)
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.5
      const speed = 2.4 + Math.random() * 4.2
      particlesRef.current.push({
        x: anchor[0] + (Math.random() - 0.5) * 0.8,
        y: Math.max(0.6, anchor[1] - 0.7),
        z: anchor[2] + (Math.random() - 0.5) * 0.8,
        vx: Math.cos(angle) * speed,
        vy: 3.8 + Math.random() * 4.4,
        vz: Math.sin(angle) * speed,
        rotY: Math.random() * Math.PI * 2,
        vRot: (Math.random() - 0.5) * 10,
        size: 0.24 + Math.random() * 0.22,
        r,
        g,
        b,
        life: 0.85 + Math.random() * 0.45,
        maxLife: 1.3,
      })
    }
  }, [])

  const spawnPop = useCallback(
    (targetKey: string, text: string, tone: FloatingPop['tone'] = 'good') => {
      const id = ++popSeq.current
      setPops((prev) => [...prev.slice(-12), { id, targetKey, text, tone }])
      window.setTimeout(() => {
        setPops((prev) => prev.filter((item) => item.id !== id))
      }, 1700)
    },
    [],
  )

  const refresh = useCallback(
    async (bootstrap = false) => {
      try {
        const next = await fetchFarmState(bootstrap)
        setState(next)
      } catch (err) {
        spawnPop('hud', String(err instanceof Error ? err.message : err), 'bad')
      } finally {
        setLoading(false)
      }
    },
    [spawnPop],
  )

  useEffect(() => {
    void refresh(true)
  }, [refresh])

  useEffect(() => {
    const onDbChange = () => {
      if (active) void refresh(false)
    }
    window.addEventListener('fsdb:change', onDbChange)
    return () => window.removeEventListener('fsdb:change', onDbChange)
  }, [active, refresh])

  useEffect(() => {
    if (!active) return
    void refresh(false)
    const timer = window.setInterval(() => void refresh(false), 5000)
    return () => window.clearInterval(timer)
  }, [active, refresh])

  // Escape 关闭浮窗
  useEffect(() => {
    if (!active || plantKind || configOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isEditableTarget(event.target)) return
      if (event.key === 'Escape') {
        setSelectedPath('')
        setLogOpen(false)
        setShedOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, plantKind, configOpen])

  const fieldItems = useMemo(() => {
    if (!state) return []
    return [...state.bugs, ...state.issues]
  }, [state])

  const selectedItem = useMemo(() => {
    if (!state || !selectedPath) return null
    return [...state.bugs, ...state.issues, ...state.perfs].find((item) => item.path === selectedPath) ?? null
  }, [state, selectedPath])

  const linkedPlugins = useMemo(() => {
    if (!state) return []
    const wanted = new Set(state.config.toolPlugins)
    return state.plugins.filter((p) => wanted.has(p.id))
  }, [state])

  // 计算静态场景元数据（标签列表 + 街区 + 小地图点位 + 岛屿边界）
  const sceneMeta = useMemo<{
    labels: SceneLabel[]
    districts: SceneDistrict[]
    minimapDots: MinimapDot[]
    islandBounds: { minX: number; maxX: number; minZ: number; maxZ: number }
  }>(() => {
    if (!state) {
      return {
        labels: [],
        districts: [],
        minimapDots: [],
        islandBounds: { minX: -50, maxX: 54, minZ: -34, maxZ: 34 },
      }
    }
    const tempBatch = new LegoBatch()
    const built = buildLegoFarmScene(tempBatch, {
      state,
      fieldItems,
      hoveredId,
      selectedPath,
      busyKey,
      equippedTool: 'inspect',
      time: 0,
    })
    return {
      labels: built.labels,
      districts: built.districts,
      minimapDots: built.minimapDots,
      islandBounds: built.islandBounds,
    }
  }, [state, fieldItems, hoveredId, selectedPath, busyKey])

  const frameInputsRef = useRef({
    state,
    fieldItems,
    hoveredId,
    selectedPath,
    busyKey,
    pixelMode,
    labelMode,
    active,
    pops,
    islandBounds: sceneMeta.islandBounds,
  })
  frameInputsRef.current = {
    state,
    fieldItems,
    hoveredId,
    selectedPath,
    busyKey,
    pixelMode,
    labelMode,
    active,
    pops,
    islandBounds: sceneMeta.islandBounds,
  }

  // 初始化 WebGL2 渲染器 + 60fps 动画循环 + LOD 投影 + 小地图相机准星同步
  useEffect(() => {
    if (!state || webglFailed) return
    const canvas = canvasRef.current
    if (!canvas) return

    let renderer: LegoRenderer
    try {
      renderer = new LegoRenderer(canvas)
    } catch {
      setWebglFailed(true)
      return
    }
    rendererRef.current = renderer

    const ro = new ResizeObserver(() => {
      const rect = canvas.getBoundingClientRect()
      renderer.resize(rect.width, rect.height)
    })
    ro.observe(canvas)
    const rect0 = canvas.getBoundingClientRect()
    renderer.resize(rect0.width, rect0.height)

    let rafId = 0
    let lastTs = performance.now()
    const startTs = lastTs

    const tick = (now: number) => {
      rafId = window.requestAnimationFrame(tick)
      const dt = Math.min(0.05, (now - lastTs) / 1000)
      lastTs = now
      const inp = frameInputsRef.current
      if (!inp.active || !inp.state) return

      // 1. 阻尼相机平滑插值
      const cam = camRef.current
      const tgt = targetCamRef.current
      const k = 1 - Math.exp(-11 * dt)
      cam.yaw += (tgt.yaw - cam.yaw) * k
      cam.pitch += (tgt.pitch - cam.pitch) * k
      cam.distance += (tgt.distance - cam.distance) * k
      cam.targetX += (tgt.targetX - cam.targetX) * k
      cam.targetY += (tgt.targetY - cam.targetY) * k
      cam.targetZ += (tgt.targetZ - cam.targetZ) * k

      // 2. 更新 3D 乐高积木粒子物理
      const parts = particlesRef.current
      for (let i = parts.length - 1; i >= 0; i--) {
        const p = parts[i]!
        p.life -= dt
        if (p.life <= 0) {
          parts.splice(i, 1)
          continue
        }
        p.vy -= 14.5 * dt
        p.x += p.vx * dt
        p.y += p.vy * dt
        p.z += p.vz * dt
        p.rotY += p.vRot * dt
        if (p.y < 0.18) {
          p.y = 0.18
          p.vy = Math.abs(p.vy) * 0.42
          p.vx *= 0.72
          p.vz *= 0.72
        }
      }

      // 3. 构建本帧夜间乐高场景 & 渲染
      renderer.setPixelStyle(inp.pixelMode)
      const rect = canvas.getBoundingClientRect()
      renderer.resize(rect.width, rect.height)

      const elapsed = (now - startTs) / 1000
      const built = buildLegoFarmScene(batchRef.current, {
        state: inp.state,
        fieldItems: inp.fieldItems,
        hoveredId: inp.hoveredId,
        selectedPath: inp.selectedPath,
        busyKey: inp.busyKey,
        equippedTool: 'inspect',
        time: elapsed,
      })
      anchorMapRef.current = built.anchorMap
      renderer.render(batchRef.current, parts, cam)

      // 4. 投影 3D 锚点并执行「零文字墙」任天堂 LOD 策略（默认只显街区标牌 + 悬停/选中 + 正在运行/熔断气泡）
      const dist = cam.distance
      for (const lbl of built.labels) {
        const el = labelElsRef.current.get(lbl.id)
        if (!el) continue
        const proj = renderer.project(lbl.anchor)
        const isHoverOrSel =
          inp.hoveredId === lbl.id ||
          Boolean(inp.selectedPath && (lbl.id === `plot:${inp.selectedPath}` || lbl.id === `well:${inp.selectedPath}`))

        let show = proj.visible
        if (show && inp.labelMode === 'off') {
          show = isHoverOrSel
        } else if (show && inp.labelMode === 'auto') {
          if (lbl.kind === 'district') {
            show = dist > 46
          } else if (!isHoverOrSel) {
            // 彻底杜绝 30+ 铭牌堆叠成文字墙：非悬停/非选中状态下仅显示正在运行或告警的高优气泡
            show = lbl.priority === 'high'
          }
        } else if (show && inp.labelMode === 'all') {
          if (lbl.kind === 'district') show = dist > 46
        }

        if (!show) {
          el.style.opacity = '0'
        } else {
          el.style.opacity = ''
          el.style.transform = `translate3d(${proj.x.toFixed(1)}px, ${proj.y.toFixed(1)}px, 0) translate(-50%, -100%)`
        }
      }

      // 5. 投影 3D 飘字位置
      for (const pop of inp.pops) {
        if (pop.targetKey === 'hud' || pop.targetKey === 'scout') continue
        const el = popElsRef.current.get(pop.id)
        if (!el) continue
        const anchor = built.anchorMap.get(pop.targetKey)
        if (!anchor) continue
        const proj = renderer.project(anchor)
        el.style.left = `${proj.x.toFixed(1)}px`
        el.style.top = `${Math.max(54, proj.y - 12).toFixed(1)}px`
      }

      // 6. 同步雷达小地图相机准星与实时朝向扇形锥
      const camDot = minimapCamRef.current
      if (camDot) {
        const b = inp.islandBounds
        const u = clamp((cam.targetX - b.minX) / Math.max(1, b.maxX - b.minX), 0.04, 0.96)
        const v = clamp((cam.targetZ - b.minZ) / Math.max(1, b.maxZ - b.minZ), 0.04, 0.96)
        const deg = (-cam.yaw * 180) / Math.PI
        camDot.style.left = `${(u * 100).toFixed(1)}%`
        camDot.style.top = `${(v * 100).toFixed(1)}%`
        camDot.style.transform = `translate(-50%, -50%) rotate(${deg.toFixed(1)}deg)`
      }
    }

    rafId = window.requestAnimationFrame(tick)
    return () => {
      window.cancelAnimationFrame(rafId)
      ro.disconnect()
      renderer.dispose()
      rendererRef.current = null
    }
  }, [Boolean(state), webglFailed])

  const runAction = useCallback(
    async (
      targetKey: string,
      payload: Parameters<typeof dispatchFarmAction>[0],
      optimisticLabel: string,
      palette: string[] = ['#ffd166', '#22d3ee', '#34d399'],
    ) => {
      setBusyKey(targetKey)
      burstBricks(targetKey, palette, 18)
      try {
        const res = await dispatchFarmAction(payload)
        spawnPop(targetKey, res.ok ? optimisticLabel : res.message, res.ok ? 'good' : 'warn')
        await refresh(false)
      } catch (err) {
        spawnPop(targetKey, String(err instanceof Error ? err.message : err), 'bad')
      } finally {
        setBusyKey('')
      }
    },
    [burstBricks, refresh, spawnPop],
  )

  /** 上下文一键智能派单（右键/快捷按钮：无需切换工具栏，按实体当前阶段自动执行最合理的动作） */
  const smartDispatchItem = useCallback(
    async (item: FarmItem) => {
      if (item.kind === 'perf') {
        if (!item.perf?.command) {
          setSelectedPath(item.path)
          spawnPop(item.path, '请先点详情配置测试命令', 'warn')
          return
        }
        await runAction(
          item.path,
          { action: 'run-perf', targetPath: item.path, spawnBugOnFail: true },
          '💧 压测水井通过！',
          ['#22d3ee', '#7dd3fc', '#34d399'],
        )
        return
      }
      if (item.fused) {
        await runAction(item.path, { action: 'reset-fuse', targetPath: item.path }, '🔓 已解除熔断！', [
          '#ffd166',
          '#ffffff',
        ])
        return
      }
      if (item.stage === 'verifying') {
        await runAction(item.path, { action: 'verify', targetPath: item.path }, '💧 已派验收小人！', [
          '#22d3ee',
          '#e0f2fe',
        ])
        return
      }
      if (item.stage === 'done') {
        await runAction(item.path, { action: 'harvest', targetPath: item.path }, '🌾 已收获写入复盘！', [
          '#facc15',
          '#34d399',
        ])
        return
      }
      await runAction(item.path, { action: 'fix', targetPath: item.path }, '🪓 乐高小人自动出动！', [
        '#f97316',
        '#ffd166',
        '#f43f5e',
      ])
    },
    [runAction, spawnPop],
  )

  const handleSpawnMinifig = useCallback(
    async (role: FarmerRole, fresh = false) => {
      const key = fresh ? 'spawn-pad' : `farmer:${role}`
      setBusyKey(key)
      burstBricks(key, ['#22d3ee', '#ffd166', '#34d399'], 20)
      try {
        const res = await spawnFarmAgent(role, fresh)
        spawnPop(key, res.message, res.ok ? 'good' : 'warn')
        await refresh(false)
      } catch (err) {
        spawnPop(key, String(err instanceof Error ? err.message : err), 'bad')
      } finally {
        setBusyKey('')
      }
    },
    [burstBricks, refresh, spawnPop],
  )

  const handleHitClick = useCallback(
    (hit: HitBox, isQuickAction: boolean) => {
      if ((hit.kind === 'plot' || hit.kind === 'well') && hit.payload) {
        const item = hit.payload as FarmItem
        if (isQuickAction) {
          void smartDispatchItem(item)
        } else {
          // 左键点选即高亮并在右侧分屏联动打开源页面，保留左侧 3D 乐高全景常驻！
          setSelectedPath(item.path)
          burstBricks(item.path, ['#2ce8f5', '#fbd000'], 10)
          revealRecordInWorkbench(item.collection, item.recordId)
        }
        return
      }
      if (hit.kind === 'empty-bug') {
        burstBricks(hit.id, ['#f43f5e', '#ffd166'], 12)
        setPlantKind('bug')
        return
      }
      if (hit.kind === 'empty-issue' || hit.kind === 'empty') {
        burstBricks(hit.id, ['#34d399', '#ffd166'], 12)
        setPlantKind('issue')
        return
      }
      if (hit.kind === 'empty-well') {
        burstBricks(hit.id, ['#22d3ee', '#e0f2fe'], 12)
        setPlantKind('perf')
        return
      }
      if (hit.kind === 'spawn-pad') {
        void handleSpawnMinifig('fixer', true)
        return
      }
      if (hit.kind === 'farmer' && hit.payload) {
        const { role, agent } = hit.payload as { role: FarmerRole; agent?: { id: string } }
        if (agent) {
          burstBricks(hit.id, ['#22d3ee', '#ffd166'], 10)
          openAgentSession(agent.id)
        } else {
          // 零配置：点击未孵化的小人直接内部自动创建！
          void handleSpawnMinifig(role, false)
        }
        return
      }
      if (hit.kind === 'shed') {
        burstBricks(hit.id, ['#ffd166', '#f97316'], 10)
        setShedOpen((v) => !v)
        return
      }
      if (hit.kind === 'barn') {
        burstBricks(hit.id, ['#b5261e', '#ffd166'], 10)
        setConfigOpen(true)
      }
    },
    [burstBricks, handleSpawnMinifig, selectedPath, smartDispatchItem],
  )

  function onCanvasPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    e.currentTarget.setPointerCapture(e.pointerId)
    const isPan = e.button === 2 || e.button === 1 || e.shiftKey
    dragRef.current = {
      active: true,
      mode: isPan ? 'pan' : 'orbit',
      button: e.button,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: 0,
    }
    setIsDragging(true)
  }

  function onCanvasPointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current
    const renderer = rendererRef.current
    if (!canvas || !renderer) return

    if (dragRef.current.active) {
      const dx = e.clientX - dragRef.current.lastX
      const dy = e.clientY - dragRef.current.lastY
      dragRef.current.lastX = e.clientX
      dragRef.current.lastY = e.clientY
      dragRef.current.moved += Math.hypot(dx, dy)

      const tgt = targetCamRef.current
      if (dragRef.current.mode === 'orbit') {
        tgt.yaw -= dx * 0.0075
        tgt.pitch = clamp(tgt.pitch + dy * 0.006, 0.28, 1.42)
      } else {
        const panScale = tgt.distance * 0.0014
        const cos = Math.cos(tgt.yaw)
        const sin = Math.sin(tgt.yaw)
        tgt.targetX = clamp(tgt.targetX - (dx * cos + dy * sin) * panScale, -56, 58)
        tgt.targetZ = clamp(tgt.targetZ - (-dx * sin + dy * cos) * panScale, -40, 44)
      }
      return
    }

    const rect = canvas.getBoundingClientRect()
    const hit = renderer.pick(e.clientX - rect.left, e.clientY - rect.top, batchRef.current.hitBoxes)
    const nextId = hit?.id ?? ''
    if (nextId !== hoveredId) {
      setHoveredId(nextId)
    }
  }

  function onCanvasPointerUp(e: React.PointerEvent<HTMLCanvasElement>) {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const wasShortClick = dragRef.current.active && dragRef.current.moved < 6
    const btn = dragRef.current.button
    dragRef.current.active = false
    setIsDragging(false)

    if (wasShortClick && (btn === 0 || btn === 2) && canvasRef.current && rendererRef.current) {
      const rect = canvasRef.current.getBoundingClientRect()
      const hit = rendererRef.current.pick(e.clientX - rect.left, e.clientY - rect.top, batchRef.current.hitBoxes)
      if (hit) {
        handleHitClick(hit, btn === 2)
      } else if (btn === 0) {
        setSelectedPath('')
        setShedOpen(false)
      }
    }
  }

  function onCanvasWheel(e: React.WheelEvent<HTMLCanvasElement>) {
    const tgt = targetCamRef.current
    tgt.distance = clamp(tgt.distance + e.deltaY * 0.045, 16, 148)
  }

  function flyToDistrict(d: SceneDistrict) {
    setActiveDistrict(d.id)
    targetCamRef.current = {
      yaw: d.id === 'overview' ? DEFAULT_CAMERA.yaw : 0.42,
      pitch: d.id === 'overview' ? 0.66 : 0.64,
      distance: d.distance,
      targetX: d.cx,
      targetY: 0.4,
      targetZ: d.cz,
    }
  }

  function onMinimapClick(e: React.MouseEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect()
    const u = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1)
    const v = clamp((e.clientY - rect.top) / Math.max(1, rect.height), 0, 1)
    const b = sceneMeta.islandBounds
    targetCamRef.current.targetX = b.minX + u * (b.maxX - b.minX)
    targetCamRef.current.targetZ = b.minZ + v * (b.maxZ - b.minZ)
    if (targetCamRef.current.distance > 78) {
      targetCamRef.current.distance = 52
    }
  }

  function applyCameraPreset(preset: 'iso' | 'top' | 'reset') {
    if (preset === 'top') {
      targetCamRef.current = { yaw: 0, pitch: 1.38, distance: 112, targetX: 0, targetY: 0, targetZ: 2 }
    } else {
      setActiveDistrict('overview')
      targetCamRef.current = { ...DEFAULT_CAMERA }
    }
  }

  async function handleModeChange(mode: AutomationMode) {
    if (!state || state.config.mode === mode) return
    setBusyKey(`mode:${mode}`)
    try {
      await saveFarmConfigApi({ mode })
      spawnPop('hud', `切换为「${MODE_LABEL[mode]}」模式`, 'info')
      await refresh(false)
    } catch (err) {
      spawnPop('hud', String(err instanceof Error ? err.message : err), 'bad')
    } finally {
      setBusyKey('')
    }
  }

  async function handleQuickStatus(item: FarmItem, nextStatus: string) {
    setBusyKey(`st:${item.path}`)
    try {
      await updateFarmItemApi({ path: item.path, tagId: item.tagId, values: { 状态: nextStatus } })
      burstBricks(item.path, ['#34d399', '#ffd166'], 14)
      spawnPop(item.path, `状态 → ${nextStatus}`, 'good')
      await refresh(false)
    } catch (err) {
      spawnPop(item.path, String(err instanceof Error ? err.message : err), 'bad')
    } finally {
      setBusyKey('')
    }
  }

  async function handlePreset() {
    setBusyKey('preset')
    try {
      const res = await applyFarmStarterPreset()
      setState(res.state)
      burstBricks('barn', ['#ffd166', '#34d399', '#22d3ee', '#f43f5e'], 28)
      spawnPop('hud', res.created.length ? '🧱 体验水井与乐高建筑蓝图已拼装！' : '体验预设已存在', 'good')
    } catch (err) {
      spawnPop('hud', String(err instanceof Error ? err.message : err), 'bad')
    } finally {
      setBusyKey('')
    }
  }

  if (loading && !state) {
    return (
      <div className="hf-world">
        <style>{WORLD_STYLES}</style>
        <div className="hf-empty-mini">🌙 正在点亮夜间 3D 乐高世界…</div>
      </div>
    )
  }

  if (!state) {
    return (
      <div className="hf-world">
        <style>{WORLD_STYLES}</style>
        <div className="hf-empty-mini">
          乐高世界加载失败，请确认插件已启用。
          <div style={{ marginTop: 10 }}>
            <button type="button" className="hf-hud-btn" onClick={() => void refresh(true)}>
              重新进入
            </button>
          </div>
        </div>
      </div>
    )
  }

  const activeBugs = state.bugs.filter((b) => b.stage !== 'done').length
  const ripeCount =
    state.issues.filter((i) => i.stage === 'done').length + state.bugs.filter((b) => b.stage === 'done').length
  const dutyAgents = ROLES.filter((r) => Boolean(state.config.farmers[r]?.agentId)).length
  const busyWorkers = Math.max(
    state.runtime.activeTasks?.length ?? 0,
    ROLES.filter((r) => {
      const id = state.config.farmers[r]?.agentId
      return Boolean(id && state.agents.some((a) => a.id === id && a.busy))
    }).length,
  )
  const projectLabel = state.config.project.name || 'BIU 研发基地 · 乐高星球'
  const projectSub = state.config.project.cwd || `自动写入 ${state.config.project.defaultCollection} · 零配置自动孵化小人`
  const isEmptyFarm = fieldItems.length === 0 && state.perfs.length === 0
  const latestLog = state.logs[0]
  const bounds = sceneMeta.islandBounds
  const labelModeLabel = labelMode === 'auto' ? '智能LOD' : labelMode === 'all' ? '全显' : '隐藏'

  return (
    <div className={`hf-world${active ? '' : ' is-paused'}`} data-testid="happy-farm-panel">
      <style>{WORLD_STYLES}</style>

      {/* 顶部暗夜微磨砂 HUD */}
      <header className="hf-hud">
        <button
          type="button"
          className="hf-signpost"
          title="点击绑定目标项目目录或查看规则"
          onClick={() => setConfigOpen(true)}
        >
          <span className="hf-lego-stud-mark" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </span>
          <div style={{ textAlign: 'left', minWidth: 0 }}>
            <div className="hf-sign-title">🪐 {projectLabel}</div>
            <div className="hf-sign-sub">{projectSub}</div>
          </div>
        </button>

        <div className="hf-hud-pills">
          <span className={`hf-brick-pill${activeBugs > 0 ? ' is-danger' : ''}`}>🐛 活虫 {activeBugs}</span>
          <span className={`hf-brick-pill${ripeCount > 0 ? ' is-gold' : ''}`}>🏗️ 完工 {ripeCount}</span>
          <span className={`hf-brick-pill${busyWorkers > 0 ? ' is-cyan' : ''}`}>
            🧑‍🌾 值守 {dutyAgents} · 活跃 {busyWorkers}
          </span>

          <div className="hf-mode-switch" title="切换自循环自动化档位">
            {(['manual', 'semi-auto', 'auto'] as AutomationMode[]).map((m) => (
              <button
                key={m}
                type="button"
                className={`hf-mode-seg${state.config.mode === m ? ' is-on' : ''}${m === 'auto' ? ' is-auto' : ''}`}
                disabled={busyKey.startsWith('mode:')}
                onClick={() => void handleModeChange(m)}
              >
                {MODE_LABEL[m]}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="hf-hud-btn is-amber"
            disabled={busyKey === 'scout'}
            onClick={() =>
              void runAction('scout', { action: 'scout' }, '🔭 巡检小人已出发！', ['#22d3ee', '#ffd166'])
            }
          >
            {busyKey === 'scout' ? '巡检中…' : '🔭 巡检'}
          </button>
          <button
            type="button"
            className="hf-hud-btn is-cyan"
            disabled={busyKey === 'spawn-pad'}
            onClick={() => void handleSpawnMinifig('fixer', true)}
          >
            + 孵化小人
          </button>
          <button type="button" className="hf-hud-btn" onClick={() => setShedOpen((v) => !v)}>
            🧰 工坊 ({linkedPlugins.length})
          </button>
          <button type="button" className="hf-hud-btn" onClick={() => setConfigOpen(true)}>
            ⚙️ 规则
          </button>
        </div>
      </header>

      {/* HUD 级飘字 */}
      {pops
        .filter((p) => p.targetKey === 'hud' || p.targetKey === 'scout')
        .map((p) => (
          <div key={p.id} className={`hf-pop is-hud is-${p.tone}`}>
            {p.text}
          </div>
        ))}

      {/* 开局空沙盘引导牌 */}
      {isEmptyFarm ? (
        <div className="hf-welcome-board">
          <div>
            <strong>🌙 夜间多街区 3D 乐高世界已就绪 · 无需手动绑 Agent，点任务即可自动孵化小人干活</strong>
            <div className="hf-hint">
              右键任意虫子/任务/水井一键派单；点击各街区空基座新建记录；或一键拼装体验预设点亮沙盘。
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="hf-hud-btn is-amber"
              disabled={busyKey === 'preset'}
              onClick={() => void handlePreset()}
            >
              {busyKey === 'preset' ? '拼装中…' : '✨ 一键拼装体验预设'}
            </button>
            <button type="button" className="hf-hud-btn is-green" onClick={() => setPlantKind('issue')}>
              + 新建任务建筑
            </button>
          </div>
        </div>
      ) : null}

      {/* 主 3D 乐高沙盘视口 */}
      {webglFailed ? (
        <div className="hf-fallback">
          <div className="hf-brick-pill">当前环境不支持 WebGL2，已自动切换为夜间砖块列表视图</div>
          <div className="hf-fallback-grid">
            {fieldItems.map((item) => (
              <button
                key={item.stampId}
                type="button"
                className="hf-fallback-card"
                onClick={() => setSelectedPath(item.path)}
              >
                {item.kind === 'bug' ? (
                  <BugSprite severity={item.severity} fused={item.fused} stage={item.stage} />
                ) : (
                  <CropSprite stage={item.stage} />
                )}
                <strong style={{ fontSize: 12 }}>{item.title}</strong>
                <span className="hf-muted">{item.status}</span>
              </button>
            ))}
            <button type="button" className="hf-fallback-card" onClick={() => setPlantKind('issue')}>
              <span style={{ fontSize: 22 }}>+</span>
              <span>点此新建任务 / 引入页面</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="hf-stage-wrap">
          <canvas
            ref={canvasRef}
            className={`hf-canvas${isDragging ? ' is-grabbing' : hoveredId ? ' is-hover' : ''}${pixelMode ? ' is-pixel' : ''}`}
            onPointerDown={onCanvasPointerDown}
            onPointerMove={onCanvasPointerMove}
            onPointerUp={onCanvasPointerUp}
            onPointerCancel={onCanvasPointerUp}
            onWheel={onCanvasWheel}
            onContextMenu={(e) => e.preventDefault()}
          />

          {/* 3D 投影悬浮标签与飘字层（带相机距离 LOD） */}
          <div className="hf-overlay-layer">
            {sceneMeta.labels.map((lbl) => {
              const isHover = hoveredId === lbl.id
              const isSel = selectedPath && (lbl.id === `plot:${selectedPath}` || lbl.id === `well:${selectedPath}`)
              return (
                <div
                  key={lbl.id}
                  ref={(el) => {
                    if (el) labelElsRef.current.set(lbl.id, el)
                    else labelElsRef.current.delete(lbl.id)
                  }}
                  className={`hf-tag3d${lbl.kind === 'district' ? ' is-district' : ''}${lbl.muted ? ' is-muted' : ''}${isHover ? ' is-hover' : ''}${isSel ? ' is-selected' : ''}`}
                >
                  <div className="hf-tag3d-row">
                    {lbl.badge ? (
                      <span className={`hf-tag3d-badge${lbl.badgeTone ? ` is-${lbl.badgeTone}` : ''}`}>
                        {lbl.badge}
                      </span>
                    ) : null}
                    <span className="hf-tag3d-title">{lbl.title}</span>
                  </div>
                  {typeof lbl.progress === 'number' ? (
                    <div className="hf-tag3d-bar">
                      <i style={{ width: `${Math.round(lbl.progress * 100)}%` }} />
                    </div>
                  ) : null}
                </div>
              )
            })}

            {pops
              .filter((p) => p.targetKey !== 'hud' && p.targetKey !== 'scout')
              .map((p) => (
                <div
                  key={p.id}
                  ref={(el) => {
                    if (el) popElsRef.current.set(p.id, el)
                    else popElsRef.current.delete(p.id)
                  }}
                  className={`hf-pop is-${p.tone}`}
                >
                  {p.text}
                </div>
              ))}
          </div>

          {/* 左下角：视角与 LOD 开关 */}
          <div className="hf-cam-dock">
            <div className="hf-cam-row">
              <button
                type="button"
                className={`hf-cam-btn${pixelMode ? ' is-on' : ''}`}
                title="一键切换复古乐高像素滤镜"
                onClick={() => setPixelMode((v) => !v)}
              >
                🧱 像素
              </button>
              <button
                type="button"
                className={`hf-cam-btn${labelMode !== 'off' ? ' is-on' : ''}`}
                title="切换铭牌显示：智能LOD（远景只看灯火与告警）/ 全显 / 隐藏"
                onClick={() =>
                  setLabelMode((m) => (m === 'auto' ? 'all' : m === 'all' ? 'off' : 'auto'))
                }
              >
                🏷️ {labelModeLabel}
              </button>
              <button type="button" className="hf-cam-btn" onClick={() => applyCameraPreset('top')}>
                🗺️ 顶视
              </button>
              <button type="button" className="hf-cam-btn" onClick={() => applyCameraPreset('reset')}>
                🔄 全局
              </button>
            </div>
            <div className="hf-cam-hint">左键选/拖拽旋转 · 右键实体一键派小人 · 右键拖拽平移 · 滚轮缩放</div>
          </div>

          {/* 右下角：交互式雷达小地图 */}
          <div className="hf-minimap">
            <div className="hf-minimap-head">
              <span>📡 街区雷达</span>
              <span>点此飞越</span>
            </div>
            <div className="hf-minimap-board" onClick={onMinimapClick}>
              {/* 4 个街区示意框 */}
              <div className="hf-minimap-zone" style={{ left: '26%', top: '8%', width: '28%', height: '24%' }} />
              <div className="hf-minimap-zone" style={{ left: '62%', top: '8%', width: '32%', height: '26%' }} />
              <div
                className="hf-minimap-zone"
                style={{ left: '8%', top: '44%', width: '34%', height: '46%', borderColor: 'rgba(244,63,94,0.35)' }}
              />
              <div
                className="hf-minimap-zone"
                style={{ left: '48%', top: '44%', width: '44%', height: '46%', borderColor: 'rgba(52,211,153,0.32)' }}
              />
              {sceneMeta.minimapDots.map((dot) => {
                const u = clamp((dot.x - bounds.minX) / Math.max(1, bounds.maxX - bounds.minX), 0.04, 0.96)
                const v = clamp((dot.z - bounds.minZ) / Math.max(1, bounds.maxZ - bounds.minZ), 0.04, 0.96)
                return (
                  <span
                    key={dot.id}
                    className={`hf-minimap-dot${dot.pulse ? ' is-pulse' : ''}`}
                    style={{ left: `${(u * 100).toFixed(1)}%`, top: `${(v * 100).toFixed(1)}%`, background: dot.color }}
                  />
                )
              })}
              <div ref={minimapCamRef} className="hf-minimap-cam" style={{ left: '50%', top: '50%' }} />
            </div>
          </div>
        </div>
      )}

      {/* 农具工坊浮窗 */}
      {shedOpen ? (
        <aside className="hf-shed-popover">
          <div className="hf-inspector-top">
            <div>
              <div className="hf-inspector-title">🧰 乐高农具工坊</div>
              <div className="hf-muted">呼出工作区插件、管理标签或直达乐高小人会话</div>
            </div>
            <button type="button" className="hf-icon-btn" onClick={() => setShedOpen(false)}>
              ✕
            </button>
          </div>
          <div className="hf-tools-rack">
            {linkedPlugins.length === 0 ? (
              <button type="button" className="hf-rack-item" onClick={() => setConfigOpen(true)}>
                + 去配置挂载插件
              </button>
            ) : (
              linkedPlugins.map((p) => (
                <button key={p.id} type="button" className="hf-rack-item" onClick={() => openToolPlugin(p)}>
                  <span>{p.running ? '🟢' : '⚪'}</span>
                  <span>{p.name}</span>
                </button>
              ))
            )}
          </div>
          <div className="hf-inspector-actions" style={{ borderTop: '1px solid rgba(255,255,255,.1)', paddingTop: 8 }}>
            <button
              type="button"
              className="hf-btn is-sm"
              onClick={() => revealRecordInWorkbench('/tags', state.config.tags.bugTagId)}
            >
              #{state.config.tags.bugTagId}
            </button>
            <button
              type="button"
              className="hf-btn is-sm"
              onClick={() => revealRecordInWorkbench('/tags', state.config.tags.issueTagId)}
            >
              #{state.config.tags.issueTagId}
            </button>
            <button
              type="button"
              className="hf-btn is-sm"
              onClick={() => revealRecordInWorkbench('/tags', state.config.tags.perfTagId)}
            >
              #{state.config.tags.perfTagId}
            </button>
            <button
              type="button"
              className="hf-btn is-sm is-info"
              onClick={() => revealCollectionInWorkbench('/plugins')}
            >
              插件库
            </button>
          </div>
          <div className="hf-inspector-actions" style={{ borderTop: '1px solid rgba(255,255,255,.1)', paddingTop: 8 }}>
            {ROLES.map((role) => {
              const meta = FARMER_ROLE_META[role]
              const binding = state.config.farmers[role]
              const agent = state.agents.find((a) => a.id === binding.agentId)
              return (
                <button
                  key={role}
                  type="button"
                  className="hf-btn is-sm"
                  onClick={() => (agent ? openAgentSession(agent.id) : void handleSpawnMinifig(role, false))}
                >
                  <FarmerSprite role={role} compact />
                  <span>{agent ? agent.title : `孵化·${meta.label}`}</span>
                </button>
              )
            })}
          </div>
        </aside>
      ) : null}

      {/* 选中实体悬浮上下文操作卡 */}
      {selectedItem ? (
        <aside className="hf-inspector-card">
          <div className="hf-inspector-top">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              {selectedItem.kind === 'bug' ? (
                <BugSprite severity={selectedItem.severity} fused={selectedItem.fused} stage={selectedItem.stage} />
              ) : selectedItem.kind === 'perf' ? (
                <WellSprite passed={selectedItem.perf?.passed ?? null} running={selectedItem.busy} />
              ) : (
                <CropSprite stage={selectedItem.stage} />
              )}
              <div style={{ minWidth: 0 }}>
                <div className="hf-inspector-title">{selectedItem.title}</div>
                <div className="hf-muted">{selectedItem.path}</div>
              </div>
            </div>
            <button type="button" className="hf-icon-btn" onClick={() => setSelectedPath('')}>
              ✕
            </button>
          </div>

          <div className="hf-inspector-meta">
            <span className="hf-inspector-chip">状态：{selectedItem.status}</span>
            <span className="hf-inspector-chip">来源表：{selectedItem.table}</span>
            {selectedItem.assignee ? <span className="hf-inspector-chip">🧑‍🌾 {selectedItem.assignee}</span> : null}
            {selectedItem.retries > 0 ? (
              <span className="hf-inspector-chip">
                重试 {selectedItem.retries}/{state.config.safety.maxRetries}
              </span>
            ) : null}
          </div>

          {selectedItem.failureSummary ? (
            <div className="hf-hint" style={{ color: '#fda4af' }}>
              失败摘要：{selectedItem.failureSummary}
            </div>
          ) : null}

          {selectedItem.kind === 'perf' && selectedItem.perf ? (
            <div className="hf-hint">
              命令：<code>{selectedItem.perf.command || '(未配置)'}</code>
              <br />
              指标：{selectedItem.perf.metric} = {selectedItem.perf.latest ?? '—'}（阈值 ≤{' '}
              {selectedItem.perf.threshold ?? '无'}）
            </div>
          ) : null}

          <div className="hf-inspector-actions">
            <button
              type="button"
              className="hf-btn is-sm is-primary"
              disabled={busyKey === selectedItem.path}
              onClick={() => void smartDispatchItem(selectedItem)}
            >
              {selectedItem.kind === 'perf'
                ? '💧 立即压测'
                : selectedItem.fused
                  ? '🔓 解除熔断'
                  : selectedItem.stage === 'verifying'
                    ? '💧 派小人验收'
                    : selectedItem.stage === 'done'
                      ? '🌾 收获复盘'
                      : '🪓 派小人处理'}
            </button>

            <button
              type="button"
              className="hf-btn is-sm"
              onClick={() => revealRecordInWorkbench(selectedItem.collection, selectedItem.recordId)}
            >
              📄 打开源页面
            </button>

            {selectedItem.kind !== 'perf' && !selectedItem.fused && selectedItem.stage !== 'verifying' ? (
              <button
                type="button"
                className="hf-btn is-sm is-info"
                disabled={busyKey === selectedItem.path}
                onClick={() =>
                  void runAction(
                    selectedItem.path,
                    { action: 'verify', targetPath: selectedItem.path },
                    '💧 验收小人出发！',
                    ['#22d3ee', '#ffffff'],
                  )
                }
              >
                💧 验收
              </button>
            ) : null}

            {selectedItem.kind === 'bug' && selectedItem.stage === 'active' ? (
              <button
                type="button"
                className="hf-btn is-sm"
                onClick={() => void handleQuickStatus(selectedItem, state.config.tags.bugStates.verifying)}
              >
                标待验收
              </button>
            ) : null}

            {selectedItem.sessionId ? (
              <button
                type="button"
                className="hf-btn is-sm is-info"
                onClick={() => openAgentSession(selectedItem.sessionId!)}
              >
                💬 小人会话
              </button>
            ) : null}
          </div>
        </aside>
      ) : null}

      {/* 活动日志浮窗 */}
      {logOpen ? (
        <aside className="hf-log-popover">
          <div className="hf-modal-head" style={{ padding: '8px 12px' }}>
            <strong style={{ fontSize: 12 }}>📜 乐高世界实时日志（{state.logs.length}）</strong>
            <button type="button" className="hf-icon-btn" onClick={() => setLogOpen(false)}>
              ✕
            </button>
          </div>
          <div className="hf-log-list">
            {state.logs.length === 0 ? (
              <div className="hf-muted" style={{ padding: 12, textAlign: 'center' }}>
                暂无记录，右键任意虫子/建筑即可自动孵化小人开工！
              </div>
            ) : (
              state.logs.map((log) => (
                <div key={log.id} className={`hf-log-row is-${log.tone}`}>
                  <span>{log.text}</span>
                  {log.sessionId ? (
                    <button
                      type="button"
                      className="hf-btn is-sm"
                      onClick={() => openAgentSession(log.sessionId!)}
                    >
                      会话
                    </button>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </aside>
      ) : null}

      {/* 底部居中：街区飞越导航条 + 快捷新建 + 实时日志跑马灯 */}
      <div className="hf-bottom-dock">
        <button
          type="button"
          className="hf-ticker"
          title="点击查看完整运行日志"
          onClick={() => setLogOpen((v) => !v)}
        >
          <span>📡</span>
          <span className="hf-ticker-text">
            {latestLog ? latestLog.text : '右键任意地块一键派小人（自动孵化内部 Agent） · 点击雷达小地图飞越街区'}
          </span>
          <span className="hf-muted">日志 ({state.logs.length})</span>
        </button>

        <nav className="hf-district-bar" aria-label="街区快速飞越">
          {sceneMeta.districts.map((d) => (
            <button
              key={d.id}
              type="button"
              className={`hf-district-btn${activeDistrict === d.id ? ' is-active' : ''}`}
              onClick={() => flyToDistrict(d)}
            >
              <span>{d.emoji}</span>
              <span>{d.label}</span>
              <span className="hf-district-count">{d.count}</span>
            </button>
          ))}
          <span className="hf-district-sep" />
          <button type="button" className="hf-district-btn" onClick={() => setPlantKind('issue')}>
            <span>+ 建任务</span>
          </button>
          <button type="button" className="hf-district-btn" onClick={() => setPlantKind('bug')}>
            <span>+ 报虫</span>
          </button>
        </nav>
      </div>

      {/* 新建任务 / 报虫 / 挖水井弹窗 */}
      {plantKind ? (
        <PlantModal
          initialKind={plantKind}
          collections={state.collections}
          onClose={() => setPlantKind(null)}
          onPlanted={(msg) => {
            spawnPop('hud', msg, 'good')
            burstBricks('barn', ['#34d399', '#ffd166', '#22d3ee'], 20)
            void refresh(false)
          }}
        />
      ) : null}

      {/* 规则与项目绑定配置抽屉 */}
      {configOpen ? (
        <ConfigDrawer
          config={state.config}
          tags={state.availableTags}
          agents={state.agents}
          plugins={state.plugins}
          collections={state.collections}
          onClose={() => setConfigOpen(false)}
          onSaved={(msg) => {
            spawnPop('hud', msg, 'good')
            void refresh(false)
          }}
        />
      ) : null}
    </div>
  )
}
