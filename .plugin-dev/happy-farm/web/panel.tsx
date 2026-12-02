/** 乐高农场 3D 像素体素世界：原生 WebGL2 乐高沙盘 + 凸点塑料光影 + 360° 视角交互 + 乐高积木道具栏。 */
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
import { buildLegoFarmScene, type SceneLabel } from './lego-scene.ts'
import { ConfigDrawer } from './modals/ConfigDrawer.tsx'
import { PlantModal } from './modals/PlantModal.tsx'
import { BugSprite, CropSprite, FarmerSprite, WellSprite } from './sprites.tsx'

type FarmTool = 'inspect' | 'plant' | 'bug' | 'fix' | 'water' | 'harvest'

const ROLES: FarmerRole[] = ['scout', 'fixer', 'verifier', 'harvester']

const TOOLS: Array<{ id: FarmTool; key: string; emoji: string; label: string; hint: string; color: string }> = [
  { id: 'inspect', key: '1', emoji: '👆', label: '查看', hint: '点地块看详情或打开真实页面，点乐高小人进实时对话', color: '#38bdf8' },
  { id: 'plant', key: '2', emoji: '🌱', label: '播种', hint: '点空地积木种下 #Issue（新建或引入已有页面）', color: '#4ade80' },
  { id: 'bug', key: '3', emoji: '🐛', label: '报虫', hint: '点空地积木记一条 #BUG 乐高甲虫', color: '#f87171' },
  { id: 'fix', key: '4', emoji: '🪓', label: '捉虫/干活', hint: '直接点甲虫或作物地块，立刻派乐高农夫 Agent 出动', color: '#fb923c' },
  { id: 'water', key: '5', emoji: '💧', label: '浇水验收', hint: '点石砖水井跑真实性能测试，或点地块派验收农夫', color: '#38bdf8' },
  { id: 'harvest', key: '6', emoji: '🌾', label: '收获', hint: '点金色向日葵或胜利星，一键收获并写入复盘页', color: '#facc15' },
]

const MODE_LABEL: Record<AutomationMode, string> = {
  manual: '手动',
  'semi-auto': '半自动',
  auto: '全自动',
}

const DEFAULT_CAMERA: CameraState = {
  yaw: 0.62,
  pitch: 0.64,
  distance: 31,
  targetX: 0,
  targetY: 0.4,
  targetZ: 0.6,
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
  background: linear-gradient(180deg, #4faae8 0%, #83caf6 46%, #c7eaff 100%);
  color: #f8fafc;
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

/* 3D 投影悬浮标签层 */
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
  max-width: 148px;
  padding: 3px 7px;
  border-radius: 7px;
  background: rgba(18, 25, 34, 0.84);
  border: 2px solid rgba(255, 255, 255, 0.24);
  box-shadow: 0 3px 0 rgba(0, 0, 0, 0.38), 0 6px 14px rgba(0, 0, 0, 0.22);
  color: #f8fafc;
  font-size: 11px;
  line-height: 1.2;
  will-change: transform;
  transition: border-color .12s, background .12s;
}
.hf-tag3d.is-muted {
  opacity: 0.78;
  background: rgba(24, 32, 42, 0.68);
  border-style: dashed;
}
.hf-tag3d.is-hover {
  border-color: #fde047;
  background: rgba(14, 22, 32, 0.95);
  z-index: 20;
}
.hf-tag3d.is-selected {
  border-color: #4ade80;
  box-shadow: 0 3px 0 #14532d, 0 0 0 2px rgba(74, 222, 128, 0.35);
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
  max-width: 104px;
}
.hf-tag3d-badge {
  flex: none;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 9px;
  font-weight: 800;
  background: rgba(255, 255, 255, 0.14);
  color: #e2e8f0;
}
.hf-tag3d-badge.is-p0, .hf-tag3d-badge.is-alarm { background: #dc2626; color: #fff; }
.hf-tag3d-badge.is-p1 { background: #ea580c; color: #fff; }
.hf-tag3d-badge.is-ripe { background: #eab308; color: #1c1917; }
.hf-tag3d-badge.is-verify { background: #0284c7; color: #fff; }
.hf-tag3d-bar {
  width: 100%;
  height: 3px;
  border-radius: 2px;
  background: rgba(255, 255, 255, 0.16);
  overflow: hidden;
}
.hf-tag3d-bar > i {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, #4ade80, #facc15);
}

/* 顶部乐高积木 HUD */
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
  padding: 6px 13px;
  border-radius: 10px;
  background: linear-gradient(180deg, #e12d24 0%, #bf1f18 100%);
  border: 2px solid #ff6b63;
  box-shadow: 0 4px 0 #7f1410, 0 8px 18px rgba(0, 0, 0, 0.28);
  cursor: pointer;
  color: #fff;
  transition: transform .1s, filter .12s;
}
.hf-signpost:hover { transform: translateY(-1px); filter: brightness(1.06); }
.hf-signpost:active { transform: translateY(2px); box-shadow: 0 2px 0 #7f1410; }
.hf-lego-stud-mark {
  display: grid;
  grid-template-columns: repeat(2, 8px);
  gap: 3px;
  padding: 4px;
  border-radius: 6px;
  background: #facc15;
  box-shadow: inset 0 -2px 0 #ca8a04;
}
.hf-lego-stud-mark > i {
  display: block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #fde047;
  box-shadow: 0 1px 0 #a16207, inset 0 1px 0 #fef9c3;
}
.hf-sign-title { font-size: 14px; font-weight: 900; letter-spacing: .02em; text-shadow: 0 1px 0 rgba(0,0,0,.3); }
.hf-sign-sub {
  font-size: 11px;
  color: #fee2e2;
  max-width: 210px;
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
  background: rgba(18, 25, 36, 0.86);
  border: 2px solid rgba(255, 255, 255, 0.2);
  box-shadow: 0 3px 0 rgba(0, 0, 0, 0.36);
  color: #f1f5f9;
  font-size: 12px;
  font-weight: 700;
}
.hf-brick-pill.is-danger { background: #b91c1c; border-color: #fca5a5; color: #fff; box-shadow: 0 3px 0 #7f1d1d; }
.hf-brick-pill.is-gold { background: #ca8a04; border-color: #fef08a; color: #fff; box-shadow: 0 3px 0 #854d0e; }

.hf-mode-switch {
  display: inline-flex;
  padding: 2px;
  border-radius: 9px;
  background: rgba(15, 23, 34, 0.88);
  border: 2px solid rgba(255, 255, 255, 0.2);
  box-shadow: 0 3px 0 rgba(0, 0, 0, 0.35);
}
.hf-mode-seg {
  border: 0;
  background: transparent;
  color: #cbd5e1;
  padding: 3px 9px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
}
.hf-mode-seg.is-on { background: #22c55e; color: #052e16; box-shadow: 0 1px 0 #15803d; }
.hf-mode-seg.is-on.is-auto { background: #facc15; color: #422006; box-shadow: 0 1px 0 #a16207; }

.hf-hud-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 11px;
  border-radius: 8px;
  border: 2px solid #60a5fa;
  background: linear-gradient(180deg, #2563eb 0%, #1d4ed8 100%);
  color: #fff;
  font-size: 12px;
  font-weight: 800;
  cursor: pointer;
  box-shadow: 0 3px 0 #1e3a8a, 0 5px 12px rgba(0, 0, 0, 0.22);
  transition: transform .1s, filter .12s;
}
.hf-hud-btn:hover:not(:disabled) { filter: brightness(1.08); transform: translateY(-1px); }
.hf-hud-btn:active:not(:disabled) { transform: translateY(2px); box-shadow: 0 1px 0 #1e3a8a; }
.hf-hud-btn:disabled { opacity: .55; cursor: not-allowed; }
.hf-hud-btn.is-amber {
  background: linear-gradient(180deg, #f59e0b 0%, #d97706 100%);
  border-color: #fde68a;
  box-shadow: 0 3px 0 #92400e;
}
.hf-hud-btn.is-green {
  background: linear-gradient(180deg, #22c55e 0%, #16a34a 100%);
  border-color: #86efac;
  box-shadow: 0 3px 0 #14532d;
}
.hf-hud-btn.is-dark {
  background: rgba(18, 25, 36, 0.88);
  border-color: rgba(255, 255, 255, 0.25);
  box-shadow: 0 3px 0 rgba(0, 0, 0, 0.45);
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
  background: rgba(18, 26, 38, 0.92);
  border: 2px solid #facc15;
  box-shadow: 0 4px 0 #854d0e, 0 14px 30px rgba(0, 0, 0, 0.35);
}

/* 左下角 3D 视角与像素风控制条 */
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
  background: rgba(15, 23, 34, 0.88);
  border: 2px solid rgba(255, 255, 255, 0.2);
  box-shadow: 0 4px 0 rgba(0, 0, 0, 0.38);
}
.hf-cam-btn {
  border: 0;
  background: rgba(255, 255, 255, 0.08);
  color: #e2e8f0;
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  transition: background .12s, color .12s;
}
.hf-cam-btn:hover { background: rgba(255, 255, 255, 0.18); color: #fff; }
.hf-cam-btn.is-on { background: #facc15; color: #422006; box-shadow: 0 2px 0 #a16207; }
.hf-cam-hint {
  font-size: 10px;
  font-weight: 600;
  color: rgba(15, 23, 42, 0.82);
  background: rgba(255, 255, 255, 0.72);
  padding: 2px 8px;
  border-radius: 999px;
}

/* 飘字反馈 */
.hf-pop {
  position: absolute;
  left: 0;
  top: 0;
  z-index: 25;
  padding: 4px 10px;
  border-radius: 8px;
  border: 2px solid rgba(255, 255, 255, 0.5);
  font-size: 11px;
  font-weight: 800;
  white-space: nowrap;
  pointer-events: none;
  box-shadow: 0 4px 0 rgba(0, 0, 0, 0.35);
  animation: hf-float-up 1.55s ease-out forwards;
}
.hf-pop.is-hud { left: 50%; top: 58px; }
.hf-pop.is-good { background: #16a34a; color: #fff; }
.hf-pop.is-info { background: #0284c7; color: #fff; }
.hf-pop.is-warn { background: #d97706; color: #fff; }
.hf-pop.is-bad { background: #dc2626; color: #fff; }

/* 底部悬浮乐高积木道具栏 + 跑马灯 */
.hf-bottom-dock {
  position: absolute;
  left: 50%;
  bottom: 12px;
  transform: translateX(-50%);
  z-index: 22;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  max-width: calc(100% - 24px);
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
  background: rgba(15, 23, 34, 0.88);
  border: 2px solid rgba(255, 255, 255, 0.2);
  font-size: 11px;
  font-weight: 600;
  color: #e2e8f0;
  cursor: pointer;
  box-shadow: 0 3px 0 rgba(0, 0, 0, 0.35);
}
.hf-ticker-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 340px; }

.hf-hotbar {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 13px;
  background: linear-gradient(180deg, #1e293b 0%, #0f172a 100%);
  border: 2px solid #475569;
  box-shadow: 0 5px 0 #020617, 0 12px 26px rgba(0, 0, 0, 0.42);
}
.hf-slot {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1px;
  min-width: 58px;
  padding: 5px 7px;
  border-radius: 8px;
  border: 2px solid rgba(255, 255, 255, 0.14);
  background: #334155;
  box-shadow: 0 3px 0 #1e293b;
  color: #e2e8f0;
  cursor: pointer;
  transition: transform .1s, border-color .12s, background .12s;
}
.hf-slot:hover { transform: translateY(-2px); border-color: rgba(255, 255, 255, 0.45); }
.hf-slot.is-equipped {
  transform: translateY(-5px);
  border-color: #fef08a;
  background: linear-gradient(180deg, #eab308 0%, #ca8a04 100%);
  color: #1c1917;
  box-shadow: 0 5px 0 #854d0e, 0 0 16px rgba(250, 204, 21, 0.45);
}
.hf-slot-key {
  position: absolute;
  left: 4px;
  top: 2px;
  font-size: 9px;
  font-weight: 800;
  opacity: .75;
}
.hf-slot-emoji { font-size: 17px; line-height: 1.1; }
.hf-slot-label { font-size: 10px; font-weight: 800; white-space: nowrap; }

/* 选中地块悬浮操作卡 */
.hf-inspector-card {
  position: absolute;
  right: 14px;
  bottom: 92px;
  z-index: 26;
  width: min(334px, calc(100% - 28px));
  padding: 12px 14px;
  border-radius: 12px;
  background: rgba(15, 23, 34, 0.94);
  border: 2px solid #4ade80;
  box-shadow: 0 5px 0 #14532d, 0 16px 36px rgba(0, 0, 0, 0.48);
  backdrop-filter: blur(8px);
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
.hf-inspector-chip { padding: 2px 7px; border-radius: 6px; background: rgba(255, 255, 255, 0.1); }
.hf-inspector-actions { display: flex; flex-wrap: wrap; gap: 6px; }

/* 农具棚浮窗 */
.hf-shed-popover {
  position: absolute;
  right: 14px;
  top: 58px;
  z-index: 28;
  width: min(300px, calc(100% - 28px));
  padding: 12px;
  border-radius: 12px;
  background: rgba(15, 23, 34, 0.95);
  border: 2px solid #facc15;
  box-shadow: 0 5px 0 #854d0e, 0 16px 34px rgba(0, 0, 0, 0.45);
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
  border: 2px solid rgba(250, 204, 21, 0.35);
  background: #334155;
  color: #f8fafc;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  box-shadow: 0 2px 0 #0f172a;
}
.hf-rack-item:hover { filter: brightness(1.12); transform: translateY(-1px); }

/* 日志浮窗 */
.hf-log-popover {
  position: absolute;
  left: 14px;
  bottom: 86px;
  z-index: 28;
  width: min(370px, calc(100% - 28px));
  max-height: 270px;
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  background: rgba(15, 23, 34, 0.95);
  border: 2px solid #38bdf8;
  box-shadow: 0 5px 0 #0c4a6e, 0 14px 36px rgba(0, 0, 0, 0.48);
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
.hf-log-row.is-bad { color: #fca5a5; }

/* 无 WebGL2 时的轻量乐高砖块降级网格 */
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
  background: #6f4627;
  border: 2px solid #9a673e;
  box-shadow: 0 4px 0 #3f2410;
  color: #fff;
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
  border: 1.5px solid rgba(255, 255, 255, 0.18);
  background: rgba(255, 255, 255, 0.09);
  color: #f1f5f9;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}
.hf-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.16); }
.hf-btn:disabled { opacity: .5; cursor: not-allowed; }
.hf-btn.is-primary { background: rgba(34, 197, 94, 0.28); border-color: #4ade80; color: #bbf7d0; }
.hf-btn.is-danger { background: rgba(239, 68, 68, 0.28); border-color: #f87171; color: #fecaca; }
.hf-btn.is-info { background: rgba(56, 189, 248, 0.26); border-color: #38bdf8; color: #bae6fd; }
.hf-btn.is-sm { padding: 3px 8px; font-size: 11px; }
.hf-icon-btn {
  border: 0;
  background: transparent;
  color: #cbd5e1;
  cursor: pointer;
  font-size: 14px;
  padding: 3px 6px;
  border-radius: 6px;
}
.hf-icon-btn:hover { background: rgba(255, 255, 255, 0.12); color: #fff; }
.hf-muted { color: #94a3b8; font-size: 11px; }

.hf-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(2, 6, 23, 0.58);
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
  background: var(--biu-color-bg, #151b24);
  border: 2px solid rgba(250, 204, 21, 0.35);
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
  color: var(--biu-color-text, #eceef0);
}
.hf-drawer {
  width: min(560px, 92vw);
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--biu-color-bg, #151b24);
  border-left: 2px solid rgba(250, 204, 21, 0.3);
  box-shadow: -12px 0 36px rgba(0, 0, 0, 0.45);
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
.hf-seg-btn.is-active { background: rgba(34, 197, 94, 0.22); border-color: #4ade80; color: #86efac; font-weight: 700; }
.hf-seg-btn.is-active.is-danger { background: rgba(239, 68, 68, 0.22); border-color: #f87171; color: #fecaca; }
.hf-seg-btn.is-active.is-info { background: rgba(56, 189, 248, 0.22); border-color: #38bdf8; color: #bae6fd; }
.hf-field { display: flex; flex-direction: column; gap: 5px; font-size: 12px; }
.hf-field > span { color: #94a3b8; font-size: 11px; }
.hf-field input, .hf-field select, .hf-field textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(0, 0, 0, 0.32);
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
.hf-record-opt.is-selected { background: rgba(34, 197, 94, 0.24); color: #86efac; }
.hf-empty-mini { padding: 36px; text-align: center; color: #0f172a; font-size: 14px; font-weight: 700; }
.hf-error { padding: 7px 10px; border-radius: 7px; background: rgba(239, 68, 68, 0.22); color: #fecaca; font-size: 12px; }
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
.hf-chip.is-picked { border-color: #4ade80; background: rgba(34, 197, 94, 0.24); color: #86efac; }

@keyframes hf-float-up {
  0% { opacity: 0; transform: translate(-50%, 6px) scale(.9); }
  16% { opacity: 1; transform: translate(-50%, -6px) scale(1.04); }
  100% { opacity: 0; transform: translate(-50%, -34px) scale(1); }
}
`

export function FarmPanel({ active = true }: { active?: boolean }) {
  const [state, setState] = useState<FarmStatePayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [tool, setTool] = useState<FarmTool>('inspect')
  const [selectedPath, setSelectedPath] = useState<string>('')
  const [hoveredId, setHoveredId] = useState<string>('')
  const [busyKey, setBusyKey] = useState<string>('')
  const [pops, setPops] = useState<FloatingPop[]>([])
  const [plantKind, setPlantKind] = useState<FarmItemKind | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const [logOpen, setLogOpen] = useState(false)
  const [shedOpen, setShedOpen] = useState(false)
  const [pixelMode, setPixelMode] = useState(false)
  const [showLabels, setShowLabels] = useState(true)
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

  const camRef = useRef<CameraState>({ ...DEFAULT_CAMERA })
  const targetCamRef = useRef<CameraState>({ ...DEFAULT_CAMERA })
  const dragRef = useRef<{
    active: boolean
    mode: 'orbit' | 'pan'
    startX: number
    startY: number
    lastX: number
    lastY: number
    moved: number
  }>({ active: false, mode: 'orbit', startX: 0, startY: 0, lastX: 0, lastY: 0, moved: 0 })

  const burstBricks = useCallback((targetKey: string, hexPalette: string[], count = 16) => {
    const anchor = anchorMapRef.current.get(targetKey) ?? [0, 1.5, 0]
    for (let i = 0; i < count; i++) {
      const hex = hexPalette[i % hexPalette.length]!
      const [r, g, b] = hexToRgb(hex)
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.5
      const speed = 2.2 + Math.random() * 3.8
      particlesRef.current.push({
        x: anchor[0] + (Math.random() - 0.5) * 0.8,
        y: Math.max(0.6, anchor[1] - 0.7),
        z: anchor[2] + (Math.random() - 0.5) * 0.8,
        vx: Math.cos(angle) * speed,
        vy: 3.6 + Math.random() * 4.2,
        vz: Math.sin(angle) * speed,
        rotY: Math.random() * Math.PI * 2,
        vRot: (Math.random() - 0.5) * 10,
        size: 0.24 + Math.random() * 0.2,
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
      }, 1600)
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

  // 键盘数字键 1-6 切换乐高道具
  useEffect(() => {
    if (!active || plantKind || configOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isEditableTarget(event.target)) return
      const match = TOOLS.find((t) => t.key === event.key)
      if (match) {
        event.preventDefault()
        setTool(match.id)
      } else if (event.key === 'Escape') {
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
    const rank = (item: FarmItem) => {
      if (item.fused) return 0
      if (item.kind === 'bug' && item.stage !== 'done') return 1
      if (item.kind === 'issue' && item.stage !== 'done') return 2
      return 3
    }
    return [...state.bugs, ...state.issues].sort((a, b) => rank(a) - rank(b))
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

  // 计算当前静态标签元数据列表（避免每帧触发 React 重渲染，60fps 只更新 DOM transform）
  const sceneLabels = useMemo<SceneLabel[]>(() => {
    if (!state) return []
    const tempBatch = new LegoBatch()
    const built = buildLegoFarmScene(tempBatch, {
      state,
      fieldItems,
      hoveredId,
      selectedPath,
      busyKey,
      equippedTool: tool,
      time: 0,
    })
    return built.labels
  }, [state, fieldItems, hoveredId, selectedPath, busyKey, tool])

  // 用 ref 向 60fps 渲染循环传递最新快照
  const frameInputsRef = useRef({
    state,
    fieldItems,
    hoveredId,
    selectedPath,
    busyKey,
    tool,
    pixelMode,
    active,
    pops,
  })
  frameInputsRef.current = {
    state,
    fieldItems,
    hoveredId,
    selectedPath,
    busyKey,
    tool,
    pixelMode,
    active,
    pops,
  }

  // 初始化 WebGL2 渲染器 + 60fps 动画循环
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
      const k = 1 - Math.exp(-12 * dt)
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
        if (p.y < 0.16) {
          p.y = 0.16
          p.vy = Math.abs(p.vy) * 0.42
          p.vx *= 0.72
          p.vz *= 0.72
        }
      }

      // 3. 构建本帧乐高场景 & 渲染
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
        equippedTool: inp.tool,
        time: elapsed,
      })
      anchorMapRef.current = built.anchorMap
      renderer.render(batchRef.current, parts, cam)

      // 4. 投影 3D 锚点并直接更新 2D 标签 DOM（零 React 重渲染）
      for (const lbl of built.labels) {
        const el = labelElsRef.current.get(lbl.id)
        if (!el) continue
        const proj = renderer.project(lbl.anchor)
        if (!proj.visible) {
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
      palette: string[] = ['#facc15', '#4ade80', '#38bdf8'],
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

  const handleTileClick = useCallback(
    async (item: FarmItem) => {
      if (tool === 'inspect') {
        if (selectedPath === item.path) {
          revealRecordInWorkbench(item.collection, item.recordId)
        } else {
          setSelectedPath(item.path)
          burstBricks(item.path, ['#4ade80', '#facc15'], 10)
        }
        return
      }
      if (tool === 'fix') {
        if (item.fused) {
          await runAction(item.path, { action: 'reset-fuse', targetPath: item.path }, '🔓 已解除熔断！', [
            '#facc15',
            '#ffffff',
          ])
          return
        }
        await runAction(item.path, { action: 'fix', targetPath: item.path }, '🪓 乐高农夫出动！', [
          '#f97316',
          '#facc15',
          '#ef4444',
        ])
        return
      }
      if (tool === 'water') {
        await runAction(item.path, { action: 'verify', targetPath: item.path }, '💧 浇水验收中！', [
          '#38bdf8',
          '#7dd3fc',
          '#ffffff',
        ])
        return
      }
      if (tool === 'harvest') {
        await runAction(item.path, { action: 'harvest', targetPath: item.path }, '🌾 丰收写入复盘！', [
          '#facc15',
          '#fde047',
          '#4ade80',
        ])
        return
      }
      setSelectedPath(item.path)
    },
    [burstBricks, runAction, selectedPath, tool],
  )

  const handleEmptyTileClick = useCallback(() => {
    if (tool === 'bug') {
      setPlantKind('bug')
      return
    }
    if (tool === 'water') {
      setPlantKind('perf')
      return
    }
    setPlantKind('issue')
  }, [tool])

  const handleWellClick = useCallback(
    async (well: FarmItem) => {
      if (tool === 'inspect') {
        setSelectedPath(well.path)
        burstBricks(well.path, ['#38bdf8', '#bae6fd'], 10)
        return
      }
      if (!well.perf?.command) {
        setSelectedPath(well.path)
        spawnPop(well.path, '请先点详情配置测试命令', 'warn')
        return
      }
      await runAction(
        well.path,
        { action: 'run-perf', targetPath: well.path, spawnBugOnFail: true },
        '💧 浇水实测通过！',
        ['#38bdf8', '#7dd3fc', '#4ade80'],
      )
    },
    [burstBricks, runAction, spawnPop, tool],
  )

  const handleHitClick = useCallback(
    (hit: HitBox) => {
      if (hit.kind === 'plot' && hit.payload) {
        void handleTileClick(hit.payload as FarmItem)
        return
      }
      if (hit.kind === 'empty') {
        burstBricks(hit.id, ['#4ade80', '#facc15'], 12)
        handleEmptyTileClick()
        return
      }
      if (hit.kind === 'well' && hit.payload) {
        void handleWellClick(hit.payload as FarmItem)
        return
      }
      if (hit.kind === 'empty-well') {
        burstBricks(hit.id, ['#38bdf8', '#ffffff'], 12)
        setPlantKind('perf')
        return
      }
      if (hit.kind === 'farmer' && hit.payload) {
        const { agent } = hit.payload as { role: FarmerRole; agent?: { id: string } }
        burstBricks(hit.id, ['#facc15', '#38bdf8'], 10)
        if (agent) {
          openAgentSession(agent.id)
        } else {
          setConfigOpen(true)
        }
        return
      }
      if (hit.kind === 'shed') {
        burstBricks(hit.id, ['#facc15', '#f97316'], 10)
        setShedOpen((v) => !v)
        return
      }
      if (hit.kind === 'barn') {
        burstBricks(hit.id, ['#ef4444', '#ffffff'], 10)
        setConfigOpen(true)
      }
    },
    [burstBricks, handleEmptyTileClick, handleTileClick, handleWellClick],
  )

  // 画布鼠标/触控轨道旋转、平移、缩放与点击拾取
  function onCanvasPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    e.currentTarget.setPointerCapture(e.pointerId)
    const isPan = e.button === 2 || e.button === 1 || e.shiftKey
    dragRef.current = {
      active: true,
      mode: isPan ? 'pan' : 'orbit',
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
        tgt.yaw -= dx * 0.0085
        tgt.pitch = clamp(tgt.pitch + dy * 0.0065, 0.3, 1.38)
      } else {
        const panScale = tgt.distance * 0.0014
        const cos = Math.cos(tgt.yaw)
        const sin = Math.sin(tgt.yaw)
        tgt.targetX = clamp(tgt.targetX - (dx * cos + dy * sin) * panScale, -16, 16)
        tgt.targetZ = clamp(tgt.targetZ - (-dx * sin + dy * cos) * panScale, -14, 16)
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
    const wasClick = dragRef.current.active && dragRef.current.moved < 6 && e.button === 0
    dragRef.current.active = false
    setIsDragging(false)

    if (wasClick && canvasRef.current && rendererRef.current) {
      const rect = canvasRef.current.getBoundingClientRect()
      const hit = rendererRef.current.pick(e.clientX - rect.left, e.clientY - rect.top, batchRef.current.hitBoxes)
      if (hit) {
        handleHitClick(hit)
      } else {
        setSelectedPath('')
        setShedOpen(false)
      }
    }
  }

  function onCanvasWheel(e: React.WheelEvent<HTMLCanvasElement>) {
    const tgt = targetCamRef.current
    tgt.distance = clamp(tgt.distance + e.deltaY * 0.024, 13, 52)
  }

  function applyCameraPreset(preset: 'iso' | 'top' | 'reset') {
    if (preset === 'iso') {
      targetCamRef.current = { ...DEFAULT_CAMERA }
    } else if (preset === 'top') {
      targetCamRef.current = { yaw: 0, pitch: 1.32, distance: 34, targetX: 0, targetY: 0, targetZ: 0.5 }
    } else {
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
      burstBricks(item.path, ['#4ade80', '#facc15'], 14)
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
      burstBricks('barn', ['#facc15', '#4ade80', '#38bdf8', '#ef4444'], 26)
      spawnPop('hud', res.created.length ? '🧱 体验水井与乐高种子已拼装！' : '体验预设已存在', 'good')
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
        <div className="hf-empty-mini">🧱 正在拼装 3D 乐高农场…</div>
      </div>
    )
  }

  if (!state) {
    return (
      <div className="hf-world">
        <style>{WORLD_STYLES}</style>
        <div className="hf-empty-mini">
          乐高农场加载失败，请确认插件已启用。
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
  const activeToolMeta = TOOLS.find((t) => t.id === tool)!
  const projectLabel = state.config.project.name || '未绑定项目（点此绑定目录）'
  const projectSub = state.config.project.cwd || `默认写入 ${state.config.project.defaultCollection}`
  const isEmptyFarm = fieldItems.length === 0 && state.perfs.length === 0
  const latestLog = state.logs[0]

  return (
    <div className={`hf-world${active ? '' : ' is-paused'}`} data-testid="happy-farm-panel">
      <style>{WORLD_STYLES}</style>

      {/* 顶部乐高积木 HUD */}
      <header className="hf-hud">
        <button
          type="button"
          className="hf-signpost"
          title="点击绑定或切换当前农场的目标项目 / 目录"
          onClick={() => setConfigOpen(true)}
        >
          <span className="hf-lego-stud-mark" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </span>
          <div style={{ textAlign: 'left', minWidth: 0 }}>
            <div className="hf-sign-title">乐高农场 · {projectLabel}</div>
            <div className="hf-sign-sub">{projectSub}</div>
          </div>
        </button>

        <div className="hf-hud-pills">
          <span className={`hf-brick-pill${activeBugs > 0 ? ' is-danger' : ''}`}>🐛 活虫 {activeBugs}</span>
          <span className={`hf-brick-pill${ripeCount > 0 ? ' is-gold' : ''}`}>🌾 可收 {ripeCount}</span>
          <span className="hf-brick-pill">💧 水井 {state.perfs.length}</span>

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
              void runAction('scout', { action: 'scout' }, '🔭 乐高巡检员出发！', ['#38bdf8', '#facc15'])
            }
          >
            {busyKey === 'scout' ? '巡田中…' : '🔭 巡田'}
          </button>
          <button type="button" className="hf-hud-btn is-dark" onClick={() => setShedOpen((v) => !v)}>
            🧰 农具棚 ({linkedPlugins.length})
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

      {/* 开局空农场引导牌 */}
      {isEmptyFarm ? (
        <div className="hf-welcome-board">
          <div>
            <strong>🧱 欢迎来到 3D 乐高农场！拖拽旋转沙盘，点空地积木或一键拼装体验预设</strong>
            <div className="hf-hint">
              自动创建 1 口真实可测的乐高水井 + 1 颗 Issue 乐高种子，体验「浇水实测 → 超阈值生虫 → 乐高农夫除虫」。
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="hf-hud-btn is-amber"
              disabled={busyKey === 'preset'}
              onClick={() => void handlePreset()}
            >
              {busyKey === 'preset' ? '拼装中…' : '✨ 一键种下体验预设'}
            </button>
            <button type="button" className="hf-hud-btn is-green" onClick={() => setConfigOpen(true)}>
              📂 绑定项目目录
            </button>
          </div>
        </div>
      ) : null}

      {/* 主 3D 乐高沙盘视口（或无 WebGL2 降级砖块网格） */}
      {webglFailed ? (
        <div className="hf-fallback">
          <div className="hf-brick-pill">当前环境不支持 WebGL2，已自动切换为乐高像素砖块视图</div>
          <div className="hf-fallback-grid">
            {fieldItems.map((item) => (
              <button
                key={item.stampId}
                type="button"
                className="hf-fallback-card"
                onClick={() => void handleTileClick(item)}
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
            <button type="button" className="hf-fallback-card" onClick={handleEmptyTileClick}>
              <span style={{ fontSize: 22 }}>+</span>
              <span>点此种地 / 引入页面</span>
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

          {/* 3D 投影悬浮标签与飘字层 */}
          <div className="hf-overlay-layer">
            {showLabels
              ? sceneLabels.map((lbl) => {
                  const isHover = hoveredId === lbl.id
                  const isSel = selectedPath && (lbl.id === `plot:${selectedPath}` || lbl.id === `well:${selectedPath}`)
                  return (
                    <div
                      key={lbl.id}
                      ref={(el) => {
                        if (el) labelElsRef.current.set(lbl.id, el)
                        else labelElsRef.current.delete(lbl.id)
                      }}
                      className={`hf-tag3d${lbl.muted ? ' is-muted' : ''}${isHover ? ' is-hover' : ''}${isSel ? ' is-selected' : ''}`}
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
                })
              : null}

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

          {/* 左下角：3D 视角预设 & 乐高像素风开关 */}
          <div className="hf-cam-dock">
            <div className="hf-cam-row">
              <button
                type="button"
                className={`hf-cam-btn${pixelMode ? ' is-on' : ''}`}
                title="一键切换复古 3D 乐高像素渲染滤镜"
                onClick={() => setPixelMode((v) => !v)}
              >
                🧱 像素风
              </button>
              <button
                type="button"
                className={`hf-cam-btn${showLabels ? ' is-on' : ''}`}
                title="显示或隐藏 3D 地块悬浮铭牌"
                onClick={() => setShowLabels((v) => !v)}
              >
                🏷️ 铭牌
              </button>
              <button type="button" className="hf-cam-btn" onClick={() => applyCameraPreset('iso')}>
                🎥 45°
              </button>
              <button type="button" className="hf-cam-btn" onClick={() => applyCameraPreset('top')}>
                🗺️ 俯视
              </button>
              <button type="button" className="hf-cam-btn" onClick={() => applyCameraPreset('reset')}>
                🔄 重置
              </button>
            </div>
            <div className="hf-cam-hint">左键拖拽 360° 旋转 · 滚轮缩放 · 右键/Shift 拖拽平移</div>
          </div>
        </div>
      )}

      {/* 农具棚联动插件浮窗 */}
      {shedOpen ? (
        <aside className="hf-shed-popover">
          <div className="hf-inspector-top">
            <div>
              <div className="hf-inspector-title">🧰 乐高农具棚（一键呼出插件）</div>
              <div className="hf-muted">点选已挂载的工作区插件或管理空间标签</div>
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
                  onClick={() => (agent ? openAgentSession(agent.id) : setConfigOpen(true))}
                >
                  <FarmerSprite role={role} compact />
                  <span>{agent ? agent.title : `${meta.label}·待招募`}</span>
                </button>
              )
            })}
          </div>
        </aside>
      ) : null}

      {/* 选中地块 / 水井悬浮操作卡 */}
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
            <div className="hf-hint" style={{ color: '#fca5a5' }}>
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
              onClick={() => revealRecordInWorkbench(selectedItem.collection, selectedItem.recordId)}
            >
              📄 打开源页面
            </button>

            {selectedItem.kind === 'perf' ? (
              <button
                type="button"
                className="hf-btn is-sm is-info"
                disabled={busyKey === selectedItem.path || !selectedItem.perf?.command}
                onClick={() =>
                  void runAction(
                    selectedItem.path,
                    { action: 'run-perf', targetPath: selectedItem.path, spawnBugOnFail: true },
                    '💧 浇水实测通过！',
                    ['#38bdf8', '#7dd3fc', '#4ade80'],
                  )
                }
              >
                💧 浇水实测
              </button>
            ) : selectedItem.fused ? (
              <button
                type="button"
                className="hf-btn is-sm is-danger"
                onClick={() =>
                  void runAction(
                    selectedItem.path,
                    { action: 'reset-fuse', targetPath: selectedItem.path },
                    '🔓 已解除熔断！',
                    ['#facc15', '#ffffff'],
                  )
                }
              >
                🔓 解除熔断
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="hf-btn is-sm is-primary"
                  disabled={busyKey === selectedItem.path}
                  onClick={() =>
                    void runAction(
                      selectedItem.path,
                      { action: 'fix', targetPath: selectedItem.path },
                      '🪓 乐高农夫出发！',
                      ['#f97316', '#facc15'],
                    )
                  }
                >
                  🪓 派农夫
                </button>
                <button
                  type="button"
                  className="hf-btn is-sm is-info"
                  disabled={busyKey === selectedItem.path}
                  onClick={() =>
                    void runAction(
                      selectedItem.path,
                      { action: 'verify', targetPath: selectedItem.path },
                      '💧 验收中！',
                      ['#38bdf8', '#ffffff'],
                    )
                  }
                >
                  💧 验收
                </button>
                <button
                  type="button"
                  className="hf-btn is-sm"
                  disabled={busyKey === selectedItem.path}
                  onClick={() =>
                    void runAction(
                      selectedItem.path,
                      { action: 'harvest', targetPath: selectedItem.path },
                      '🌾 已收获！',
                      ['#facc15', '#4ade80'],
                    )
                  }
                >
                  🌾 收获
                </button>
              </>
            )}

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
                💬 打开会话
              </button>
            ) : null}
          </div>
        </aside>
      ) : null}

      {/* 活动日志浮窗 */}
      {logOpen ? (
        <aside className="hf-log-popover">
          <div className="hf-modal-head" style={{ padding: '8px 12px' }}>
            <strong style={{ fontSize: 12 }}>📜 乐高农场实时日志（{state.logs.length}）</strong>
            <button type="button" className="hf-icon-btn" onClick={() => setLogOpen(false)}>
              ✕
            </button>
          </div>
          <div className="hf-log-list">
            {state.logs.length === 0 ? (
              <div className="hf-muted" style={{ padding: 12, textAlign: 'center' }}>
                暂无记录，点选乐高积木开始干活吧！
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

      {/* 底部悬浮乐高道具栏 + 实时跑马灯 */}
      <div className="hf-bottom-dock">
        <button
          type="button"
          className="hf-ticker"
          title="点击查看完整农场日志"
          onClick={() => setLogOpen((v) => !v)}
        >
          <span>{activeToolMeta.emoji}</span>
          <span className="hf-ticker-text">
            {latestLog ? latestLog.text : `${activeToolMeta.label}：${activeToolMeta.hint}`}
          </span>
          <span className="hf-muted">日志 ({state.logs.length})</span>
        </button>

        <nav className="hf-hotbar" aria-label="乐高农场道具栏">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`hf-slot${tool === t.id ? ' is-equipped' : ''}`}
              title={`${t.label}（快捷键 ${t.key}）：${t.hint}`}
              onClick={() => setTool(t.id)}
            >
              <span className="hf-slot-key">{t.key}</span>
              <span className="hf-slot-emoji">{t.emoji}</span>
              <span className="hf-slot-label">{t.label}</span>
            </button>
          ))}
        </nav>
      </div>

      {/* 播种 / 报虫 / 挖水井弹窗 */}
      {plantKind ? (
        <PlantModal
          initialKind={plantKind}
          collections={state.collections}
          onClose={() => setPlantKind(null)}
          onPlanted={(msg) => {
            spawnPop('hud', msg, 'good')
            burstBricks('barn', ['#4ade80', '#facc15', '#38bdf8'], 20)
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
