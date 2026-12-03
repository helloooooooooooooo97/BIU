/** 🪐 BIU 研发基地 · 乐高星球：双批处理 60fps WebGL2 夜间乐高星球 + 拖拽小人派单 + Shift 框选并发派单 + 实时遥测气泡 + Web Audio 乐高音效 + 火箭发射/跟拍/透视 + 雷达 FOV 视锥。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  FARMER_ROLE_META,
  type AutomationMode,
  type FarmActiveTask,
  type FarmItem,
  type FarmItemKind,
  type FarmStatePayload,
  type FarmerRole,
} from '../shared/types.ts'
import {
  applyFarmStarterPreset,
  batchDispatchFarmAction,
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
import { legoAudio } from './lego-audio.ts'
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
  buildLegoPlanetDynamic,
  buildLegoPlanetStatic,
  type MinimapDot,
  type SceneDistrict,
  type SceneLabel,
} from './lego-scene.ts'
import { ConfigDrawer } from './modals/ConfigDrawer.tsx'
import { PlantModal } from './modals/PlantModal.tsx'
import { BugSprite, CropSprite, FarmerSprite, WellSprite } from './sprites.tsx'

type LabelMode = 'auto' | 'all' | 'off'

const ROLES: FarmerRole[] = ['scout', 'fixer', 'verifier', 'harvester']

const ROLE_SHORT_LABEL: Record<FarmerRole, string> = {
  scout: '巡检',
  fixer: '除虫',
  verifier: '验收',
  harvester: '收获',
}

const MODE_LABEL: Record<AutomationMode, string> = {
  manual: '手动',
  'semi-auto': '半自动',
  auto: '全自动',
}

const DEFAULT_CAMERA: CameraState = {
  yaw: 0.56,
  pitch: 0.62,
  distance: 96,
  targetX: 0,
  targetY: 0.4,
  targetZ: 1,
}

const ROCKET_LAUNCH_DURATION_MS = 4500

type FloatingPop = { id: number; targetKey: string; text: string; tone: 'good' | 'warn' | 'bad' | 'info' }

type MarqueeRect = {
  startX: number
  startY: number
  curX: number
  curY: number
}

type MinifigDragState = {
  role: FarmerRole
  agentId?: string
  label: string
  x: number
  y: number
  dropTargetId: string
  dropTargetTitle: string
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

function formatElapsedTimer(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec))
  const mm = Math.floor(clamped / 60)
  const ss = clamped % 60
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
}

function formatTelemetryLine(task: FarmActiveTask | undefined, fallback?: string): string {
  if (task) {
    const tool = task.toolName?.trim()
    const summary = task.stepSummary?.trim()
    if (tool && summary) return `${tool} · ${summary}`
    if (tool) return tool
    if (summary) return summary
  }
  return fallback?.trim() || ''
}

const WORLD_STYLES = `
.hf-world {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: radial-gradient(ellipse at 50% 0%, #182548 0%, #0d1528 52%, #070b18 100%);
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
.hf-canvas.is-marquee { cursor: crosshair; }
.hf-canvas.is-drop-ready { cursor: copy; }
.hf-canvas.is-pixel { image-rendering: pixelated; image-rendering: crisp-edges; }

/* Shift+左键 框选半透明青色选框 */
.hf-marquee-box {
  position: absolute;
  z-index: 14;
  pointer-events: none;
  border: 1.5px solid #22d3ee;
  border-radius: 6px;
  background: rgba(34, 211, 238, 0.16);
  box-shadow: 0 0 0 1px rgba(103, 232, 249, 0.25) inset, 0 8px 24px rgba(34, 211, 238, 0.22);
}

/* 拖拽乐高小人跟随幽灵徽章 */
.hf-drag-ghost {
  position: absolute;
  z-index: 24;
  pointer-events: none;
  transform: translate(14px, -50%);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 999px;
  background: rgba(10, 15, 28, 0.94);
  border: 1.5px solid rgba(255, 209, 102, 0.7);
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(8px);
  color: #f8fafc;
  font-size: 11px;
  font-weight: 800;
  white-space: nowrap;
}
.hf-drag-ghost.is-target {
  border-color: #34d399;
  background: rgba(6, 78, 59, 0.92);
  color: #d1fae5;
  box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.35), 0 12px 28px rgba(0, 0, 0, 0.6);
}

/* 3D 投影悬浮标签层（支持相机距离 LOD + 实时 Agent 遥测气泡） */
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
  max-width: 196px;
  padding: 3px 8px;
  border-radius: 7px;
  background: rgba(10, 15, 28, 0.86);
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
  max-width: 204px;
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
  box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.34), 0 8px 20px rgba(0, 0, 0, 0.55);
  z-index: 22;
}
.hf-tag3d.is-drop-target {
  border-color: #34d399;
  background: rgba(6, 78, 59, 0.92);
  box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.45), 0 10px 24px rgba(16, 185, 129, 0.35);
  z-index: 24;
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
  max-width: 122px;
}
.hf-tag3d.is-district .hf-tag3d-title { max-width: 148px; }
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
.hf-tag3d-telemetry {
  display: flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(34, 211, 238, 0.14);
  border: 1px solid rgba(34, 211, 238, 0.3);
  color: #a5f3fc;
  font-size: 10px;
  font-weight: 600;
}
.hf-tag3d-dot {
  flex: none;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #22d3ee;
  box-shadow: 0 0 6px #22d3ee;
  animation: hf-pulse-dot 1.2s ease-in-out infinite;
}
.hf-tag3d-tel-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 118px;
}
.hf-tag3d-timer {
  flex: none;
  font-variant-numeric: tabular-nums;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 9px;
  font-weight: 800;
  color: #fde047;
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
  border-radius: 12px;
  background: rgba(14, 22, 38, 0.66);
  border: 1px solid rgba(148, 210, 255, 0.22);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.08);
  backdrop-filter: blur(16px);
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
.hf-planet-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 8px;
  background: linear-gradient(135deg, rgba(139, 92, 246, 0.26), rgba(34, 211, 238, 0.2));
  border: 1px solid rgba(167, 139, 250, 0.55);
  backdrop-filter: blur(8px);
  color: #f5f3ff;
  font-size: 12px;
  font-weight: 800;
  cursor: pointer;
  transition: border-color .14s, transform .12s, box-shadow .14s;
}
.hf-planet-badge:hover {
  border-color: #ffd166;
  box-shadow: 0 0 14px rgba(167, 139, 250, 0.42);
}
.hf-planet-badge.is-launching {
  border-color: #fb923c;
  background: linear-gradient(135deg, rgba(249, 115, 22, 0.34), rgba(250, 204, 21, 0.26));
  color: #fef08a;
}
.hf-planet-xp-bar {
  width: 28px;
  height: 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.16);
  overflow: hidden;
}
.hf-planet-xp-bar > i {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, #22d3ee, #fde047);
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

/* 框选并发派单浮动操作条 */
.hf-batch-bar {
  position: absolute;
  left: 50%;
  bottom: 92px;
  transform: translateX(-50%);
  z-index: 25;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 12px;
  background: rgba(8, 22, 38, 0.94);
  border: 1.5px solid rgba(34, 211, 238, 0.65);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.58), 0 0 18px rgba(34, 211, 238, 0.22);
  backdrop-filter: blur(12px);
}
.hf-batch-count {
  font-size: 12px;
  font-weight: 800;
  color: #a5f3fc;
  padding: 0 4px;
}

/* 左下角 3D 视角、透视、跟拍、音效与 LOD 控制条 */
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
  flex-wrap: wrap;
  align-items: center;
  gap: 3px;
  padding: 4px;
  border-radius: 10px;
  background: rgba(11, 17, 30, 0.88);
  border: 1px solid rgba(148, 163, 184, 0.22);
  backdrop-filter: blur(8px);
}
.hf-cam-btn {
  border: 0;
  background: transparent;
  color: #94a3b8;
  padding: 4px 7px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
  transition: background .12s, color .12s;
}
.hf-cam-btn:hover { background: rgba(255, 255, 255, 0.1); color: #f8fafc; }
.hf-cam-btn.is-on { background: rgba(255, 209, 102, 0.22); color: #ffd166; }
.hf-cam-btn.is-xray { background: rgba(34, 211, 238, 0.24); color: #67e8f9; }
.hf-cam-btn.is-follow { background: rgba(52, 211, 153, 0.24); color: #6ee7b7; }
.hf-cam-btn.is-rocket { background: rgba(249, 115, 22, 0.28); color: #fdba74; }
.hf-cam-hint {
  font-size: 10px;
  font-weight: 600;
  color: #94a3b8;
  background: rgba(11, 17, 30, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.16);
  padding: 2px 8px;
  border-radius: 999px;
}

/* 右下角交互式雷达小地图（含 60fps 实时 FOV 方向视锥） */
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
.hf-minimap-fov {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 52px;
  height: 52px;
  transform: translate(-50%, -50%);
  transform-origin: center center;
  pointer-events: none;
  will-change: transform;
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
  max-width: calc(100% - 420px);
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
  border-radius: 999px;
  background: rgba(14, 22, 38, 0.66);
  border: 1px solid rgba(148, 210, 255, 0.22);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.44), inset 0 1px 0 rgba(255, 255, 255, 0.08);
  backdrop-filter: blur(16px);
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

/* 左侧可折叠 4 阶段工作流 Pipeline 磨砂卡（Concept C） */
.hf-pipeline-card {
  position: absolute;
  left: 14px;
  top: 66px;
  z-index: 16;
  width: 224px;
  max-height: calc(100% - 210px);
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px;
  border-radius: 14px;
  background: rgba(14, 22, 38, 0.66);
  border: 1px solid rgba(148, 210, 255, 0.22);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.08);
  backdrop-filter: blur(16px);
  color: #e2e8f0;
}
.hf-pipeline-pill {
  position: absolute;
  left: 14px;
  top: 66px;
  z-index: 16;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: 999px;
  background: rgba(14, 22, 38, 0.68);
  border: 1px solid rgba(148, 210, 255, 0.24);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.36);
  backdrop-filter: blur(16px);
  color: #e2e8f0;
  font-size: 11px;
  font-weight: 800;
  cursor: pointer;
}
.hf-pipeline-pill:hover { border-color: rgba(56, 189, 248, 0.6); color: #fff; }
.hf-pipeline-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.hf-pipeline-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: .04em;
  color: #cbd5e1;
}
.hf-pipeline-stages {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 4px;
}
.hf-stage-tab {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  padding: 4px 7px;
  border-radius: 8px;
  border: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(255, 255, 255, 0.04);
  color: #cbd5e1;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  transition: border-color .14s, background .14s;
}
.hf-stage-tab:hover { background: rgba(255, 255, 255, 0.09); color: #fff; }
.hf-stage-tab.is-active {
  background: rgba(34, 211, 238, 0.16);
  border-color: rgba(34, 211, 238, 0.48);
  color: #ecfeff;
}
.hf-stage-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
}
.hf-stage-dot.is-todo { background: #fb7185; box-shadow: 0 0 8px rgba(251, 113, 133, 0.85); }
.hf-stage-dot.is-active { background: #fbbf24; box-shadow: 0 0 8px rgba(251, 191, 36, 0.85); }
.hf-stage-dot.is-verifying { background: #38bdf8; box-shadow: 0 0 8px rgba(56, 189, 248, 0.85); }
.hf-stage-dot.is-done { background: #34d399; box-shadow: 0 0 8px rgba(52, 211, 153, 0.85); }
.hf-pipeline-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  max-height: 220px;
}
.hf-pipeline-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 7px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: rgba(255, 255, 255, 0.04);
  color: #e2e8f0;
  font-size: 11px;
  text-align: left;
  cursor: pointer;
  transition: background .12s, border-color .12s;
}
.hf-pipeline-item:hover { background: rgba(56, 189, 248, 0.12); border-color: rgba(56, 189, 248, 0.34); }
.hf-pipeline-item.is-selected {
  background: rgba(34, 211, 238, 0.18);
  border-color: rgba(34, 211, 238, 0.56);
  color: #fff;
}
.hf-pipeline-item-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 700;
  min-width: 0;
}
.hf-pipeline-item-tag {
  flex: none;
  font-size: 9px;
  font-weight: 800;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(148, 163, 184, 0.18);
  color: #cbd5e1;
}
.hf-pipeline-item-tag.is-p0 { background: rgba(244, 63, 94, 0.32); color: #fda4af; }
.hf-pipeline-item-tag.is-busy { background: rgba(34, 211, 238, 0.26); color: #67e8f9; }

/* 选中地块悬浮操作卡（Concept C 暗夜磨砂 + 发光主 CTA） */
.hf-inspector-card {
  position: absolute;
  right: 14px;
  bottom: 162px;
  z-index: 26;
  width: min(352px, calc(100% - 28px));
  padding: 13px 14px;
  border-radius: 14px;
  background: rgba(14, 22, 38, 0.72);
  border: 1px solid rgba(56, 189, 248, 0.42);
  box-shadow: 0 18px 40px rgba(0, 0, 0, 0.52), inset 0 1px 0 rgba(255, 255, 255, 0.09);
  backdrop-filter: blur(18px);
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.hf-inspector-progress {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.09);
  overflow: hidden;
}
.hf-inspector-progress > i {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #22d3ee, #34d399, #fde047);
  box-shadow: 0 0 10px rgba(34, 211, 238, 0.65);
  transition: width .24s ease;
}
.hf-cta-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 13px;
  border-radius: 999px;
  border: 1px solid rgba(103, 232, 249, 0.68);
  background: linear-gradient(135deg, rgba(6, 182, 212, 0.88), rgba(16, 185, 129, 0.88));
  color: #04131c;
  font-size: 12px;
  font-weight: 900;
  cursor: pointer;
  box-shadow: 0 0 18px rgba(34, 211, 238, 0.36);
  transition: transform .12s, filter .14s, box-shadow .14s;
}
.hf-cta-primary:hover:not(:disabled) {
  filter: brightness(1.1);
  transform: translateY(-1px);
  box-shadow: 0 0 22px rgba(34, 211, 238, 0.55);
}
.hf-cta-primary:disabled { opacity: .55; cursor: not-allowed; }
.hf-cta-primary.is-danger {
  border-color: rgba(253, 164, 175, 0.72);
  background: linear-gradient(135deg, rgba(244, 63, 94, 0.9), rgba(249, 115, 22, 0.9));
  color: #fff;
  box-shadow: 0 0 18px rgba(244, 63, 94, 0.38);
}
.hf-cta-primary.is-gold {
  border-color: rgba(254, 240, 138, 0.78);
  background: linear-gradient(135deg, rgba(250, 204, 21, 0.94), rgba(245, 158, 11, 0.92));
  color: #1c1917;
  box-shadow: 0 0 18px rgba(250, 204, 21, 0.4);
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
.hf-inspector-chip.is-live { background: rgba(34, 211, 238, 0.16); border: 1px solid rgba(34, 211, 238, 0.4); color: #a5f3fc; }
.hf-inspector-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.hf-sparkline {
  display: inline-flex;
  align-items: flex-end;
  gap: 2px;
  height: 16px;
  margin-left: 6px;
  vertical-align: middle;
}
.hf-sparkline > i {
  display: block;
  width: 4px;
  border-radius: 2px 2px 0 0;
  background: #22d3ee;
}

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
@keyframes hf-pulse-dot {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.75); }
}
`

export function FarmPanel({ active = true }: { active?: boolean }) {
  const [state, setState] = useState<FarmStatePayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [selectedPath, setSelectedPath] = useState<string>('')
  const [selectedPaths, setSelectedPaths] = useState<string[]>([])
  const [hoveredId, setHoveredId] = useState<string>('')
  const [busyKey, setBusyKey] = useState<string>('')
  const [pops, setPops] = useState<FloatingPop[]>([])
  const [plantKind, setPlantKind] = useState<FarmItemKind | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const [logOpen, setLogOpen] = useState(false)
  const [shedOpen, setShedOpen] = useState(false)
  const [pipelineOpen, setPipelineOpen] = useState(true)
  const [pipelineStage, setPipelineStage] = useState<'todo' | 'active' | 'verifying' | 'done'>('todo')
  const [pixelMode, setPixelMode] = useState(false)
  const [xrayMode, setXrayMode] = useState(false)
  const [followRole, setFollowRole] = useState<FarmerRole | null>(null)
  const [rocketLaunching, setRocketLaunching] = useState(false)
  const [muted, setMuted] = useState<boolean>(() => legoAudio.isMuted())
  const [labelMode, setLabelMode] = useState<LabelMode>('auto')
  const [activeDistrict, setActiveDistrict] = useState<SceneDistrict['id']>('overview')
  const [isDragging, setIsDragging] = useState(false)
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null)
  const [minifigDrag, setMinifigDrag] = useState<MinifigDragState | null>(null)
  const [webglFailed, setWebglFailed] = useState(false)
  const [liveNow, setLiveNow] = useState<number>(() => Date.now())

  const popSeq = useRef(0)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const rendererRef = useRef<LegoRenderer | null>(null)
  const staticBatchRef = useRef<LegoBatch>(new LegoBatch())
  const dynamicBatchRef = useRef<LegoBatch>(new LegoBatch())
  const uploadedStaticKeyRef = useRef<string>('')
  const particlesRef = useRef<Particle[]>([])
  const anchorMapRef = useRef<Map<string, Vec3>>(new Map())
  const labelElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const popElsRef = useRef<Map<number, HTMLDivElement>>(new Map())
  const minimapCamRef = useRef<HTMLDivElement | null>(null)
  const minimapFovRef = useRef<SVGSVGElement | null>(null)

  const rocketLaunchRef = useRef<{ active: boolean; startedAt: number; durationMs: number; lastSparkAt: number }>({
    active: false,
    startedAt: 0,
    durationMs: ROCKET_LAUNCH_DURATION_MS,
    lastSparkAt: 0,
  })
  const prevMilestoneRef = useRef<number | null>(null)
  const prevAlertCountRef = useRef<number | null>(null)

  const camRef = useRef<CameraState>({ ...DEFAULT_CAMERA })
  const targetCamRef = useRef<CameraState>({ ...DEFAULT_CAMERA })
  const dragRef = useRef<{
    active: boolean
    mode: 'orbit' | 'pan' | 'marquee' | 'minifig-drag'
    button: number
    startX: number
    startY: number
    lastX: number
    lastY: number
    moved: number
    minifig?: { role: FarmerRole; agentId?: string; label: string }
    dropHit?: HitBox | null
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

  const triggerRocketLaunch = useCallback(
    (reason?: string) => {
      const now = performance.now()
      rocketLaunchRef.current = {
        active: true,
        startedAt: now,
        durationMs: ROCKET_LAUNCH_DURATION_MS,
        lastSparkAt: now,
      }
      setRocketLaunching(true)
      legoAudio.playRocketLaunch()
      burstBricks('rocket', ['#ff5e1a', '#ffd166', '#22d3ee', '#ffffff'], 32)
      spawnPop('hud', reason || '🚀 里程碑乐高火箭点火升空！', 'good')
    },
    [burstBricks, spawnPop],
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

  // 实时遥测气泡 1s 计时器（仅在有活跃任务时运行）
  const activeTaskCount = state?.runtime.activeTasks?.length ?? 0
  useEffect(() => {
    if (!active || activeTaskCount === 0) return
    setLiveNow(Date.now())
    const timer = window.setInterval(() => setLiveNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active, activeTaskCount])

  // 里程碑晋升自动触发火箭发射庆祝
  const milestoneCount = state?.runtime.planet?.milestoneCount
  const planetLevelVal = state?.runtime.planet?.level
  useEffect(() => {
    if (typeof milestoneCount !== 'number') return
    if (prevMilestoneRef.current === null) {
      prevMilestoneRef.current = milestoneCount
      return
    }
    if (milestoneCount > prevMilestoneRef.current) {
      prevMilestoneRef.current = milestoneCount
      triggerRocketLaunch(`🎉 乐高星球晋升 Lv.${planetLevelVal ?? milestoneCount + 1}！里程碑火箭升空！`)
    } else {
      prevMilestoneRef.current = milestoneCount
    }
  }, [milestoneCount, planetLevelVal, triggerRocketLaunch])

  // 新增熔断/水井告警时播放克制提示警报音
  const alertCount = useMemo(() => {
    if (!state) return 0
    return state.runtime.fusedCount + state.perfs.filter((w) => w.perf?.passed === false).length
  }, [state])
  useEffect(() => {
    if (!state) return
    if (prevAlertCountRef.current === null) {
      prevAlertCountRef.current = alertCount
      return
    }
    if (alertCount > prevAlertCountRef.current) {
      legoAudio.playAlarm()
    }
    prevAlertCountRef.current = alertCount
  }, [alertCount, state])

  // Escape 关闭浮窗 / 清除框选 / 退出跟拍
  useEffect(() => {
    if (!active || plantKind || configOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isEditableTarget(event.target)) return
      if (event.key === 'Escape') {
        setSelectedPath('')
        setSelectedPaths([])
        setFollowRole(null)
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

  const activeTaskByPath = useMemo(() => {
    const map = new Map<string, FarmActiveTask>()
    for (const task of state?.runtime.activeTasks ?? []) {
      map.set(task.path, task)
    }
    return map
  }, [state?.runtime.activeTasks])

  const activeTaskByRole = useMemo(() => {
    const map = new Map<FarmerRole, FarmActiveTask>()
    if (!state) return map
    for (const task of state.runtime.activeTasks ?? []) {
      if (!map.has(task.role)) map.set(task.role, task)
      for (const role of ROLES) {
        if (!map.has(role) && state.config.farmers[role]?.agentId === task.agentId) {
          map.set(role, task)
        }
      }
    }
    return map
  }, [state])

  const selectedPathSet = useMemo(() => new Set(selectedPaths), [selectedPaths])

  // 静态结构签名：仅当地形结构或 X-Ray 模式变化时才重建静态乐高星球并上传 STATIC VBO
  const staticKey = useMemo(() => {
    if (!state) return ''
    const bugKeys = state.bugs.map((b) => b.recordId || b.path).join('|')
    const issueKeys = state.issues.map((i) => i.recordId || i.path).join('|')
    return `${xrayMode ? '1' : '0'}::${state.bugs.length}:${bugKeys}::${state.issues.length}:${issueKeys}::${state.perfs.length}`
  }, [state, xrayMode])

  const dropTargetId = minifigDrag?.dropTargetId ?? ''

  // 计算场景元数据（使用轻量 buildLegoPlanetDynamic 避免在 React 渲染中重复拼装 5000+ 静态积木）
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
    const built = buildLegoPlanetDynamic(tempBatch, {
      state,
      fieldItems,
      hoveredId,
      selectedPath,
      selectedPaths,
      dropTargetId,
      busyKey,
      equippedTool: 'inspect',
      time: 0,
      xrayMode,
      rocketLaunchProgress: rocketLaunching ? 0.1 : 0,
    })
    return {
      labels: built.labels,
      districts: built.districts,
      minimapDots: built.minimapDots,
      islandBounds: built.islandBounds,
    }
  }, [state, fieldItems, hoveredId, selectedPath, selectedPaths, dropTargetId, busyKey, xrayMode, rocketLaunching])

  const frameInputsRef = useRef({
    state,
    fieldItems,
    hoveredId,
    selectedPath,
    selectedPaths,
    selectedPathSet,
    dropTargetId,
    busyKey,
    pixelMode,
    xrayMode,
    followRole,
    labelMode,
    active,
    pops,
    staticKey,
    islandBounds: sceneMeta.islandBounds,
  })
  frameInputsRef.current = {
    state,
    fieldItems,
    hoveredId,
    selectedPath,
    selectedPaths,
    selectedPathSet,
    dropTargetId,
    busyKey,
    pixelMode,
    xrayMode,
    followRole,
    labelMode,
    active,
    pops,
    staticKey,
    islandBounds: sceneMeta.islandBounds,
  }

  // 初始化 WebGL2 渲染器 + 静态/动态双批处理 60fps 渲染循环 + 跟拍相机 + LOD 投影 + 雷达 FOV 视锥同步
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
    uploadedStaticKeyRef.current = ''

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

      // 1. 静态星球批处理：仅在结构或 X-Ray 模式变化时重建并上传 STATIC_DRAW VBO
      if (uploadedStaticKeyRef.current !== inp.staticKey) {
        buildLegoPlanetStatic(staticBatchRef.current, {
          state: inp.state,
          xrayMode: inp.xrayMode,
          fieldItems: inp.fieldItems,
        })
        renderer.setStaticBatch(staticBatchRef.current)
        uploadedStaticKeyRef.current = inp.staticKey
      }

      // 2. 里程碑火箭发射平滑进度 0 -> 1 (~4.5s) + 尾焰积木粒子
      let rocketLaunchProgress = 0
      const rl = rocketLaunchRef.current
      if (rl.active) {
        const raw = (now - rl.startedAt) / rl.durationMs
        if (raw >= 1) {
          rl.active = false
          rocketLaunchProgress = 0
          setRocketLaunching(false)
        } else {
          rocketLaunchProgress = clamp(raw, 0, 1)
          if (raw > 0.04 && raw < 0.72 && now - rl.lastSparkAt > 120) {
            rl.lastSparkAt = now
            const rAnchor = anchorMapRef.current.get('rocket')
            if (rAnchor) {
              const palette = ['#ff5e1a', '#ffd166', '#22d3ee', '#ffffff']
              for (let i = 0; i < 4; i++) {
                const [r, g, b] = hexToRgb(palette[i % palette.length]!)
                const ang = Math.random() * Math.PI * 2
                const spd = 1.6 + Math.random() * 2.8
                particlesRef.current.push({
                  x: rAnchor[0] + (Math.random() - 0.5) * 0.9,
                  y: Math.max(2.6, rAnchor[1] - 4.2),
                  z: rAnchor[2] + (Math.random() - 0.5) * 0.9,
                  vx: Math.cos(ang) * spd,
                  vy: 1.0 + Math.random() * 2.2,
                  vz: Math.sin(ang) * spd,
                  rotY: Math.random() * Math.PI * 2,
                  vRot: (Math.random() - 0.5) * 12,
                  size: 0.22 + Math.random() * 0.18,
                  r,
                  g,
                  b,
                  life: 0.55 + Math.random() * 0.35,
                  maxLife: 0.9,
                })
              }
            }
          }
        }
      }

      // 3. 更新 3D 乐高积木粒子物理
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

      // 4. 每帧仅重建动态乐高批处理 & 更新跟拍相机目标
      renderer.setPixelStyle(inp.pixelMode)
      const rect = canvas.getBoundingClientRect()
      renderer.resize(rect.width, rect.height)

      const elapsed = (now - startTs) / 1000
      const built = buildLegoPlanetDynamic(dynamicBatchRef.current, {
        state: inp.state,
        fieldItems: inp.fieldItems,
        hoveredId: inp.hoveredId,
        selectedPath: inp.selectedPath,
        selectedPaths: inp.selectedPathSet,
        dropTargetId: inp.dropTargetId,
        busyKey: inp.busyKey,
        equippedTool: 'inspect',
        time: elapsed,
        xrayMode: inp.xrayMode,
        rocketLaunchProgress,
      })
      anchorMapRef.current = built.anchorMap

      // 跟拍乐高小人：平滑追踪活跃小人绕星球行走
      if (inp.followRole) {
        const fAnchor = built.anchorMap.get(`farmer:${inp.followRole}`)
        if (fAnchor) {
          targetCamRef.current.targetX = fAnchor[0]
          targetCamRef.current.targetY = Math.max(0.4, fAnchor[1] - 2.1)
          targetCamRef.current.targetZ = fAnchor[2]
        }
      }

      // 5. 阻尼相机平滑插值 & WebGL2 双批处理渲染
      const cam = camRef.current
      const tgt = targetCamRef.current
      const k = 1 - Math.exp(-11 * dt)
      cam.yaw += (tgt.yaw - cam.yaw) * k
      cam.pitch += (tgt.pitch - cam.pitch) * k
      cam.distance += (tgt.distance - cam.distance) * k
      cam.targetX += (tgt.targetX - cam.targetX) * k
      cam.targetY += (tgt.targetY - cam.targetY) * k
      cam.targetZ += (tgt.targetZ - cam.targetZ) * k

      renderer.render(dynamicBatchRef.current, parts, cam)

      // 6. 投影 3D 锚点并执行「零文字墙」LOD 策略
      const dist = cam.distance
      for (const lbl of built.labels) {
        const el = labelElsRef.current.get(lbl.id)
        if (!el) continue
        const proj = renderer.project(lbl.anchor)
        const itemPath = lbl.id.startsWith('plot:')
          ? lbl.id.slice(5)
          : lbl.id.startsWith('well:')
            ? lbl.id.slice(5)
            : ''
        const isHoverOrSel =
          inp.hoveredId === lbl.id ||
          inp.dropTargetId === lbl.id ||
          Boolean(inp.selectedPath && itemPath === inp.selectedPath) ||
          Boolean(itemPath && inp.selectedPathSet.has(itemPath)) ||
          Boolean(inp.followRole && lbl.id === `farmer:${inp.followRole}`)

        let show = proj.visible
        if (show && inp.labelMode === 'off') {
          show = isHoverOrSel
        } else if (show && inp.labelMode === 'auto') {
          if (lbl.kind === 'district') {
            show = dist > 46
          } else if (!isHoverOrSel) {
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

      // 7. 投影 3D 飘字位置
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

      // 8. 同步雷达小地图相机准星 + 60fps 实时 FOV 方向视锥（eye 位于 +sin(yaw),+cos(yaw)，朝向 -sin(yaw),-cos(yaw) -> 旋转 -yaw）
      const camDot = minimapCamRef.current
      if (camDot) {
        const b = inp.islandBounds
        const u = clamp((cam.targetX - b.minX) / Math.max(1, b.maxX - b.minX), 0.04, 0.96)
        const v = clamp((cam.targetZ - b.minZ) / Math.max(1, b.maxZ - b.minZ), 0.04, 0.96)
        camDot.style.left = `${(u * 100).toFixed(1)}%`
        camDot.style.top = `${(v * 100).toFixed(1)}%`
      }
      const fovEl = minimapFovRef.current
      if (fovEl) {
        fovEl.style.transform = `translate(-50%, -50%) rotate(${(-cam.yaw).toFixed(3)}rad)`
      }
    }

    rafId = window.requestAnimationFrame(tick)
    return () => {
      window.cancelAnimationFrame(rafId)
      ro.disconnect()
      uploadedStaticKeyRef.current = ''
      renderer.setStaticBatch(null)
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
      if (payload.action === 'run-perf' || payload.action === 'verify') {
        legoAudio.playWater()
      } else {
        legoAudio.playDispatch()
      }
      try {
        const res = await dispatchFarmAction(payload)
        if (res.ok) {
          if (payload.action === 'harvest' || payload.action === 'run-perf' || payload.action === 'reset-fuse') {
            legoAudio.playSuccess()
          }
        } else {
          legoAudio.playAlarm()
        }
        spawnPop(targetKey, res.ok ? optimisticLabel : res.message, res.ok ? 'good' : 'warn')
        await refresh(false)
      } catch (err) {
        legoAudio.playAlarm()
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
          legoAudio.playAlarm()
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

  /** 选中并平滑将 3D 镜头飞越聚焦到指定地块或压测水井 */
  const focusItemIn3D = useCallback((item: FarmItem) => {
    legoAudio.playBrickClick()
    setFollowRole(null)
    setSelectedPaths([])
    setSelectedPath(item.path)
    const anchor = anchorMapRef.current.get(item.path)
    if (anchor) {
      targetCamRef.current = {
        ...targetCamRef.current,
        targetX: anchor[0],
        targetY: Math.max(0.4, anchor[1] * 0.25),
        targetZ: anchor[2],
        distance: 44,
        pitch: 0.62,
      }
    }
  }, [])

  /** ⚡ 一键智能推进：按优先级挑出最需要处理的任务（熔断 > 压测告警 > P0 虫 > 待处理 > 待验收 > 可收获）并直接聚焦派单 */
  const handleQuickAdvance = useCallback(async () => {
    if (!state) return
    const all = [...state.bugs, ...state.issues, ...state.perfs]
    const next =
      state.bugs.find((b) => b.fused) ??
      state.perfs.find((p) => p.perf?.passed === false && Boolean(p.perf?.command)) ??
      state.bugs.find((b) => b.stage === 'todo' && b.severity === 'P0') ??
      all.find((i) => i.kind !== 'perf' && i.stage === 'todo') ??
      all.find((i) => i.kind !== 'perf' && i.stage === 'verifying') ??
      all.find((i) => i.kind !== 'perf' && i.stage === 'done') ??
      state.perfs.find((p) => Boolean(p.perf?.command))
    if (!next) {
      spawnPop('hud', '当前没有待推进的任务，点 + 新建或拼装预设吧！', 'info')
      return
    }
    focusItemIn3D(next)
    await smartDispatchItem(next)
  }, [state, focusItemIn3D, smartDispatchItem, spawnPop])

  /** 拖拽乐高小人空降到目标地块/水井直接派单 */
  const handleMinifigDropDispatch = useCallback(
    async (worker: { role: FarmerRole; agentId?: string; label: string }, targetHit: HitBox) => {
      const item = targetHit.payload as FarmItem | undefined
      if (!item) return

      if (targetHit.kind === 'well' || item.kind === 'perf') {
        if (!item.perf?.command) {
          legoAudio.playAlarm()
          setSelectedPath(item.path)
          spawnPop(item.path, '请先点详情配置压测命令', 'warn')
          return
        }
        await runAction(
          item.path,
          {
            action: 'run-perf',
            targetPath: item.path,
            agentId: worker.agentId,
            role: worker.role,
            spawnBugOnFail: true,
          },
          `💧 ${worker.label} 压测水井完成！`,
          ['#22d3ee', '#7dd3fc', '#34d399'],
        )
        return
      }

      let action: 'fix' | 'verify' | 'harvest' | 'reset-fuse' = 'fix'
      let popLabel = `👷 ${worker.label} 空降开工！`
      let palette = ['#f97316', '#ffd166', '#22d3ee']

      if (worker.role === 'verifier') {
        action = 'verify'
        popLabel = `💧 ${worker.label} 空降验收！`
        palette = ['#22d3ee', '#e0f2fe', '#34d399']
      } else if (worker.role === 'harvester') {
        action = 'harvest'
        popLabel = `🌾 ${worker.label} 空降收获复盘！`
        palette = ['#facc15', '#34d399']
      } else if (item.fused) {
        action = 'reset-fuse'
        popLabel = `🔓 ${worker.label} 解除熔断！`
        palette = ['#ffd166', '#ffffff']
      } else if (item.stage === 'verifying') {
        action = 'verify'
        popLabel = `💧 ${worker.label} 空降验收！`
        palette = ['#22d3ee', '#e0f2fe']
      } else if (item.stage === 'done') {
        action = 'harvest'
        popLabel = `🌾 ${worker.label} 空降收获！`
        palette = ['#facc15', '#34d399']
      }

      await runAction(
        item.path,
        {
          action,
          targetPath: item.path,
          agentId: worker.agentId,
          role: worker.role,
        },
        popLabel,
        palette,
      )
    },
    [runAction, spawnPop],
  )

  /** Shift 框选后并发派单 */
  const handleBatchDispatch = useCallback(async () => {
    if (selectedPaths.length === 0) return
    const targets = [...selectedPaths]
    setBusyKey('batch-fix')
    legoAudio.playDispatch()
    for (const path of targets.slice(0, 8)) {
      burstBricks(path, ['#22d3ee', '#ffd166', '#f97316'], 10)
    }
    try {
      const res = await batchDispatchFarmAction(targets)
      if (res.ok) {
        legoAudio.playSuccess()
        spawnPop(
          'hud',
          res.message || `⚡ 已并发派出 ${res.dispatchedCount ?? targets.length} 个乐高任务！`,
          'good',
        )
        setSelectedPaths([])
      } else {
        legoAudio.playAlarm()
        spawnPop('hud', res.message || '并发派单未成功', 'warn')
      }
      await refresh(false)
    } catch (err) {
      legoAudio.playAlarm()
      spawnPop('hud', String(err instanceof Error ? err.message : err), 'bad')
    } finally {
      setBusyKey('')
    }
  }, [burstBricks, refresh, selectedPaths, spawnPop])

  const handleSpawnMinifig = useCallback(
    async (role: FarmerRole, fresh = false) => {
      const key = fresh ? 'spawn-pad' : `farmer:${role}`
      setBusyKey(key)
      legoAudio.playDispatch()
      burstBricks(key, ['#22d3ee', '#ffd166', '#34d399'], 20)
      try {
        const res = await spawnFarmAgent(role, fresh)
        if (res.ok) legoAudio.playSuccess()
        else legoAudio.playAlarm()
        spawnPop(key, res.message, res.ok ? 'good' : 'warn')
        await refresh(false)
      } catch (err) {
        legoAudio.playAlarm()
        spawnPop(key, String(err instanceof Error ? err.message : err), 'bad')
      } finally {
        setBusyKey('')
      }
    },
    [burstBricks, refresh, spawnPop],
  )

  const toggleFollowRole = useCallback(
    (explicitRole?: FarmerRole) => {
      if (explicitRole) {
        setFollowRole((prev) => {
          const next = prev === explicitRole ? null : explicitRole
          if (next) {
            targetCamRef.current.distance = Math.min(targetCamRef.current.distance, 34)
            targetCamRef.current.pitch = clamp(targetCamRef.current.pitch, 0.42, 0.72)
            spawnPop('hud', `🎥 跟拍「${ROLE_SHORT_LABEL[next]}」乐高小人`, 'info')
          } else {
            spawnPop('hud', '🎥 已退出跟拍视角', 'info')
          }
          return next
        })
        return
      }

      if (followRole) {
        setFollowRole(null)
        spawnPop('hud', '🎥 已退出跟拍视角', 'info')
        return
      }

      // 自动挑选最活跃的乐高小人（正在执行任务 -> 忙碌小人 -> 已绑定值守小人 -> fixer）
      const activeTaskRole = state?.runtime.activeTasks?.[0]?.role
      const busyBoundRole = state
        ? ROLES.find((r) => {
            const aid = state.config.farmers[r]?.agentId
            return Boolean(aid && state.agents.some((a) => a.id === aid && a.busy))
          })
        : undefined
      const boundRole = state ? ROLES.find((r) => Boolean(state.config.farmers[r]?.agentId)) : undefined
      const chosen: FarmerRole = activeTaskRole ?? busyBoundRole ?? boundRole ?? 'fixer'
      setFollowRole(chosen)
      targetCamRef.current.distance = Math.min(targetCamRef.current.distance, 34)
      targetCamRef.current.pitch = clamp(targetCamRef.current.pitch, 0.42, 0.72)
      spawnPop('hud', `🎥 已锁定跟拍「${ROLE_SHORT_LABEL[chosen]}」乐高小人`, 'info')
    },
    [followRole, spawnPop, state],
  )

  const handleHitClick = useCallback(
    (hit: HitBox, isQuickAction: boolean) => {
      if ((hit.kind === 'plot' || hit.kind === 'well') && hit.payload) {
        const item = hit.payload as FarmItem
        if (isQuickAction) {
          void smartDispatchItem(item)
        } else {
          // 左键点选即高亮并在右侧分屏联动打开源页面，保留左侧 3D 乐高星球常驻！
          legoAudio.playBrickClick()
          setSelectedPath(item.path)
          burstBricks(item.path, ['#2ce8f5', '#fbd000'], 10)
          revealRecordInWorkbench(item.collection, item.recordId)
        }
        return
      }
      if (hit.kind === 'rocket' || hit.id === 'rocket') {
        triggerRocketLaunch('🚀 里程碑乐高火箭点火升空！')
        return
      }
      if (hit.kind === 'empty-bug') {
        legoAudio.playBrickClick()
        burstBricks(hit.id, ['#f43f5e', '#ffd166'], 12)
        setPlantKind('bug')
        return
      }
      if (hit.kind === 'empty-issue' || hit.kind === 'empty') {
        legoAudio.playBrickClick()
        burstBricks(hit.id, ['#34d399', '#ffd166'], 12)
        setPlantKind('issue')
        return
      }
      if (hit.kind === 'empty-well') {
        legoAudio.playBrickClick()
        burstBricks(hit.id, ['#22d3ee', '#e0f2fe'], 12)
        setPlantKind('perf')
        return
      }
      if (hit.kind === 'spawn-pad') {
        void handleSpawnMinifig('fixer', true)
        return
      }
      if (hit.kind === 'farmer' && hit.payload) {
        const { role, agent } = hit.payload as { role: FarmerRole; agent?: { id: string; title?: string } }
        if (isQuickAction) {
          legoAudio.playBrickClick()
          toggleFollowRole(role)
          return
        }
        if (agent) {
          legoAudio.playBrickClick()
          burstBricks(hit.id, ['#22d3ee', '#ffd166'], 10)
          openAgentSession(agent.id)
        } else {
          // 零配置：点击未孵化的小人直接内部自动创建！
          void handleSpawnMinifig(role, false)
        }
        return
      }
      if (hit.kind === 'shed') {
        legoAudio.playBrickClick()
        burstBricks(hit.id, ['#ffd166', '#f97316'], 10)
        setShedOpen((v) => !v)
        return
      }
      if (hit.kind === 'barn') {
        legoAudio.playBrickClick()
        burstBricks(hit.id, ['#b5261e', '#ffd166'], 10)
        setConfigOpen(true)
      }
    },
    [burstBricks, handleSpawnMinifig, smartDispatchItem, toggleFollowRole, triggerRocketLaunch],
  )

  function pickPlotsInMarquee(rect: MarqueeRect): string[] {
    const renderer = rendererRef.current
    if (!renderer) return []
    const minX = Math.min(rect.startX, rect.curX)
    const maxX = Math.max(rect.startX, rect.curX)
    const minY = Math.min(rect.startY, rect.curY)
    const maxY = Math.max(rect.startY, rect.curY)
    const matched: string[] = []
    const seen = new Set<string>()
    for (const hit of dynamicBatchRef.current.hitBoxes) {
      if (hit.kind !== 'plot' || !hit.payload) continue
      const item = hit.payload as FarmItem
      if (seen.has(item.path)) continue
      const center: Vec3 = [
        (hit.min[0] + hit.max[0]) * 0.5,
        (hit.min[1] + hit.max[1]) * 0.5,
        (hit.min[2] + hit.max[2]) * 0.5,
      ]
      const projCenter = renderer.project(center)
      const projAnchor = renderer.project(hit.anchor)
      const hitCenter =
        projCenter.visible &&
        projCenter.x >= minX &&
        projCenter.x <= maxX &&
        projCenter.y >= minY &&
        projCenter.y <= maxY
      const hitAnchor =
        projAnchor.visible &&
        projAnchor.x >= minX &&
        projAnchor.x <= maxX &&
        projAnchor.y >= minY &&
        projAnchor.y <= maxY
      if (hitCenter || hitAnchor) {
        seen.add(item.path)
        matched.push(item.path)
      }
    }
    return matched
  }

  function onCanvasPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    legoAudio.unlock()
    e.currentTarget.setPointerCapture(e.pointerId)
    const rect = e.currentTarget.getBoundingClientRect()
    const localX = e.clientX - rect.left
    const localY = e.clientY - rect.top

    // Shift + 左键：开启青色框选模式
    if (e.button === 0 && e.shiftKey) {
      dragRef.current = {
        active: true,
        mode: 'marquee',
        button: e.button,
        startX: localX,
        startY: localY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: 0,
      }
      setMarquee({ startX: localX, startY: localY, curX: localX, curY: localY })
      setIsDragging(true)
      return
    }

    // 左键按在乐高小人上：开启拖拽小人派单模式（若未移动则退化为普通点击）
    if (e.button === 0 && rendererRef.current) {
      const hit = rendererRef.current.pick(localX, localY, dynamicBatchRef.current.hitBoxes)
      if (hit?.kind === 'farmer' && hit.payload) {
        const { role, agent } = hit.payload as { role: FarmerRole; agent?: { id: string; title?: string } }
        const label = agent?.title || `${ROLE_SHORT_LABEL[role]}小人`
        dragRef.current = {
          active: true,
          mode: 'minifig-drag',
          button: e.button,
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          moved: 0,
          minifig: { role, agentId: agent?.id, label },
          dropHit: null,
        }
        setIsDragging(true)
        return
      }
    }

    const isPan = e.button === 2 || e.button === 1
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
    const rect = canvas.getBoundingClientRect()
    const localX = e.clientX - rect.left
    const localY = e.clientY - rect.top

    if (dragRef.current.active) {
      const dx = e.clientX - dragRef.current.lastX
      const dy = e.clientY - dragRef.current.lastY
      dragRef.current.lastX = e.clientX
      dragRef.current.lastY = e.clientY
      dragRef.current.moved += Math.hypot(dx, dy)

      if (dragRef.current.mode === 'marquee') {
        const nextRect: MarqueeRect = {
          startX: dragRef.current.startX,
          startY: dragRef.current.startY,
          curX: localX,
          curY: localY,
        }
        setMarquee(nextRect)
        if (dragRef.current.moved >= 8) {
          setSelectedPaths(pickPlotsInMarquee(nextRect))
        }
        return
      }

      if (dragRef.current.mode === 'minifig-drag' && dragRef.current.minifig) {
        if (dragRef.current.moved >= 6) {
          const hit = renderer.pick(localX, localY, dynamicBatchRef.current.hitBoxes)
          const validDrop = hit && (hit.kind === 'plot' || hit.kind === 'well') && hit.payload ? hit : null
          const prevDropId = dragRef.current.dropHit?.id ?? ''
          const nextDropId = validDrop?.id ?? ''
          if (nextDropId && nextDropId !== prevDropId) {
            legoAudio.playHover()
          }
          dragRef.current.dropHit = validDrop
          const dropItem = validDrop?.payload as FarmItem | undefined
          setMinifigDrag({
            role: dragRef.current.minifig.role,
            agentId: dragRef.current.minifig.agentId,
            label: dragRef.current.minifig.label,
            x: localX,
            y: localY,
            dropTargetId: nextDropId,
            dropTargetTitle: dropItem?.title ?? '',
          })
        }
        return
      }

      const tgt = targetCamRef.current
      if (dragRef.current.mode === 'orbit') {
        tgt.yaw -= dx * 0.0075
        tgt.pitch = clamp(tgt.pitch + dy * 0.006, 0.28, 1.42)
      } else {
        // 手动平移时自动退出跟拍锁定
        if (dragRef.current.moved >= 6 && followRole) {
          setFollowRole(null)
        }
        const panScale = tgt.distance * 0.0014
        const cos = Math.cos(tgt.yaw)
        const sin = Math.sin(tgt.yaw)
        tgt.targetX = clamp(tgt.targetX - (dx * cos + dy * sin) * panScale, -56, 58)
        tgt.targetZ = clamp(tgt.targetZ - (-dx * sin + dy * cos) * panScale, -40, 44)
      }
      return
    }

    const hit = renderer.pick(localX, localY, dynamicBatchRef.current.hitBoxes)
    const nextId = hit?.id ?? ''
    if (nextId !== hoveredId) {
      if (nextId) legoAudio.playHover()
      setHoveredId(nextId)
    }
  }

  function onCanvasPointerUp(e: React.PointerEvent<HTMLCanvasElement>) {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const drag = dragRef.current
    const wasActive = drag.active
    const mode = drag.mode
    const moved = drag.moved
    const btn = drag.button
    const draggedMinifig = drag.minifig
    const dropHit = drag.dropHit

    drag.active = false
    drag.minifig = undefined
    drag.dropHit = null
    setIsDragging(false)
    setMinifigDrag(null)

    if (!wasActive) return

    if (mode === 'marquee') {
      const rect = canvasRef.current?.getBoundingClientRect()
      const finalMarquee: MarqueeRect | null = rect
        ? {
            startX: drag.startX,
            startY: drag.startY,
            curX: e.clientX - rect.left,
            curY: e.clientY - rect.top,
          }
        : marquee
      setMarquee(null)
      if (finalMarquee && moved >= 8) {
        const picked = pickPlotsInMarquee(finalMarquee)
        setSelectedPaths(picked)
        if (picked.length > 0) {
          legoAudio.playBrickClick()
          spawnPop('hud', `⚡ 已框选 ${picked.length} 个地块，可一键并发派单`, 'info')
        }
      }
      return
    }

    if (mode === 'minifig-drag' && draggedMinifig && moved >= 6) {
      if (dropHit && (dropHit.kind === 'plot' || dropHit.kind === 'well')) {
        void handleMinifigDropDispatch(draggedMinifig, dropHit)
      }
      return
    }

    if (moved < 6 && (btn === 0 || btn === 2) && canvasRef.current && rendererRef.current) {
      const rect = canvasRef.current.getBoundingClientRect()
      const hit = rendererRef.current.pick(e.clientX - rect.left, e.clientY - rect.top, dynamicBatchRef.current.hitBoxes)
      if (hit) {
        handleHitClick(hit, btn === 2)
      } else if (btn === 0) {
        setSelectedPath('')
        setSelectedPaths([])
        setShedOpen(false)
      }
    }
  }

  function onCanvasWheel(e: React.WheelEvent<HTMLCanvasElement>) {
    const tgt = targetCamRef.current
    tgt.distance = clamp(tgt.distance + e.deltaY * 0.045, 16, 152)
  }

  function flyToDistrict(d: SceneDistrict) {
    legoAudio.playBrickClick()
    setFollowRole(null)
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
    legoAudio.playBrickClick()
    setFollowRole(null)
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
    legoAudio.playBrickClick()
    setFollowRole(null)
    if (preset === 'top') {
      targetCamRef.current = { yaw: 0, pitch: 1.38, distance: 114, targetX: 0, targetY: 0, targetZ: 1 }
    } else {
      setActiveDistrict('overview')
      targetCamRef.current = { ...DEFAULT_CAMERA }
    }
  }

  async function handleModeChange(mode: AutomationMode) {
    if (!state || state.config.mode === mode) return
    legoAudio.playBrickClick()
    setBusyKey(`mode:${mode}`)
    try {
      await saveFarmConfigApi({ mode })
      spawnPop('hud', `切换为「${MODE_LABEL[mode]}」模式`, 'info')
      await refresh(false)
    } catch (err) {
      legoAudio.playAlarm()
      spawnPop('hud', String(err instanceof Error ? err.message : err), 'bad')
    } finally {
      setBusyKey('')
    }
  }

  async function handleQuickStatus(item: FarmItem, nextStatus: string) {
    setBusyKey(`st:${item.path}`)
    try {
      await updateFarmItemApi({ path: item.path, tagId: item.tagId, values: { 状态: nextStatus } })
      legoAudio.playSuccess()
      burstBricks(item.path, ['#34d399', '#ffd166'], 14)
      spawnPop(item.path, `状态 → ${nextStatus}`, 'good')
      await refresh(false)
    } catch (err) {
      legoAudio.playAlarm()
      spawnPop(item.path, String(err instanceof Error ? err.message : err), 'bad')
    } finally {
      setBusyKey('')
    }
  }

  async function handlePreset() {
    setBusyKey('preset')
    legoAudio.playDispatch()
    try {
      const res = await applyFarmStarterPreset()
      setState(res.state)
      legoAudio.playSuccess()
      burstBricks('barn', ['#ffd166', '#34d399', '#22d3ee', '#f43f5e'], 28)
      spawnPop('hud', res.created.length ? '🧱 乐高星球体验水井与研发舱已拼装！' : '体验预设已存在', 'good')
    } catch (err) {
      legoAudio.playAlarm()
      spawnPop('hud', String(err instanceof Error ? err.message : err), 'bad')
    } finally {
      setBusyKey('')
    }
  }

  if (loading && !state) {
    return (
      <div className="hf-world">
        <style>{WORLD_STYLES}</style>
        <div className="hf-empty-mini">🪐 正在点亮 BIU 研发基地 · 乐高星球…</div>
      </div>
    )
  }

  if (!state) {
    return (
      <div className="hf-world">
        <style>{WORLD_STYLES}</style>
        <div className="hf-empty-mini">
          乐高星球加载失败，请确认插件已启用。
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
  const planet = state.runtime.planet ?? {
    level: 1,
    xp: 0,
    nextLevelXp: 50,
    resolvedTotal: ripeCount,
    milestoneCount: 0,
  }
  const xpRatio = planet.nextLevelXp > 0 ? clamp(planet.xp / planet.nextLevelXp, 0, 1) : 1
  const projectLabel = state.config.project.name || 'BIU 研发基地 · 乐高星球'
  const projectSub = state.config.project.cwd || `自动写入 ${state.config.project.defaultCollection} · 零配置自动孵化小人`
  const isEmptyFarm = fieldItems.length === 0 && state.perfs.length === 0
  const latestLog = state.logs[0]
  const bounds = sceneMeta.islandBounds
  const labelModeLabel = labelMode === 'auto' ? '智能LOD' : labelMode === 'all' ? '全显' : '隐藏'
  const selectedActiveTask = selectedItem ? activeTaskByPath.get(selectedItem.path) : undefined

  const marqueeStyle = marquee
    ? {
        left: `${Math.min(marquee.startX, marquee.curX)}px`,
        top: `${Math.min(marquee.startY, marquee.curY)}px`,
        width: `${Math.abs(marquee.curX - marquee.startX)}px`,
        height: `${Math.abs(marquee.curY - marquee.startY)}px`,
      }
    : null

  return (
    <div className={`hf-world${active ? '' : ' is-paused'}`} data-testid="happy-farm-panel">
      <style>{WORLD_STYLES}</style>

      {/* 顶部暗夜微磨砂 HUD */}
      <header className="hf-hud">
        <button
          type="button"
          className="hf-signpost"
          title="点击绑定目标项目目录或查看规则"
          onClick={() => {
            legoAudio.playBrickClick()
            setConfigOpen(true)
          }}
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
          <button
            type="button"
            className={`hf-planet-badge${rocketLaunching ? ' is-launching' : ''}`}
            title={`星球等级 Lv.${planet.level} · 经验 ${planet.xp}/${planet.nextLevelXp} · 已闭环 ${planet.resolvedTotal} · 里程碑 ${planet.milestoneCount}（点击发射庆祝火箭）`}
            onClick={() => triggerRocketLaunch(`🚀 BIU 乐高星球 Lv.${planet.level} 纪念火箭升空！`)}
          >
            <span>🪐 Lv.{planet.level}</span>
            <span className="hf-planet-xp-bar" aria-hidden="true">
              <i style={{ width: `${Math.round(xpRatio * 100)}%` }} />
            </span>
          </button>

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
          <button
            type="button"
            className="hf-hud-btn"
            onClick={() => {
              legoAudio.playBrickClick()
              setShedOpen((v) => !v)
            }}
          >
            🧰 工坊 ({linkedPlugins.length})
          </button>
          <button
            type="button"
            className="hf-hud-btn"
            onClick={() => {
              legoAudio.playBrickClick()
              setConfigOpen(true)
            }}
          >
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

      {/* 左侧可折叠 4 阶段工作流 Pipeline 磨砂卡（Concept C：点任意条目直接飞越聚焦 3D 地块） */}
      {!isEmptyFarm ? (() => {
        const allItems = [...state.bugs, ...state.issues, ...state.perfs]
        const stageBuckets: Record<'todo' | 'active' | 'verifying' | 'done', FarmItem[]> = {
          todo: allItems.filter((i) => (i.kind !== 'perf' && (i.stage === 'todo' || i.fused))),
          active: allItems.filter((i) => (i.kind !== 'perf' && i.stage === 'active' && !i.fused) || i.busy || activeTaskByPath.has(i.path)),
          verifying: allItems.filter((i) => (i.kind !== 'perf' && i.stage === 'verifying') || (i.kind === 'perf' && i.perf?.passed === false)),
          done: allItems.filter((i) => i.kind !== 'perf' && i.stage === 'done'),
        }
        const stageMeta: Array<{ key: 'todo' | 'active' | 'verifying' | 'done'; label: string }> = [
          { key: 'todo', label: '待处理' },
          { key: 'active', label: '干活中' },
          { key: 'verifying', label: '待验收' },
          { key: 'done', label: '可收获' },
        ]
        const activeList = stageBuckets[pipelineStage]
        const totalPending = stageBuckets.todo.length + stageBuckets.verifying.length + stageBuckets.done.length
        return pipelineOpen ? (
          <aside className="hf-pipeline-card" aria-label="4 阶段任务流水线">
            <div className="hf-pipeline-head">
              <span className="hf-pipeline-title">📋 流水线 · {allItems.length}</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="hf-btn is-sm is-info"
                  style={{ padding: '2px 7px', fontSize: 10 }}
                  title="自动挑出最高优任务并聚焦派单"
                  disabled={Boolean(busyKey)}
                  onClick={() => void handleQuickAdvance()}
                >
                  ⚡ 推进
                </button>
                <button
                  type="button"
                  className="hf-icon-btn"
                  title="折叠流水线"
                  onClick={() => {
                    legoAudio.playBrickClick()
                    setPipelineOpen(false)
                  }}
                >
                  −
                </button>
              </div>
            </div>

            <div className="hf-pipeline-stages">
              {stageMeta.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  className={`hf-stage-tab${pipelineStage === s.key ? ' is-active' : ''}`}
                  onClick={() => {
                    legoAudio.playBrickClick()
                    setPipelineStage(s.key)
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <i className={`hf-stage-dot is-${s.key}`} aria-hidden="true" />
                    <span>{s.label}</span>
                  </span>
                  <span style={{ fontSize: 10, opacity: 0.85 }}>{stageBuckets[s.key].length}</span>
                </button>
              ))}
            </div>

            <div className="hf-pipeline-list">
              {activeList.length === 0 ? (
                <div className="hf-muted" style={{ padding: '8px 4px', textAlign: 'center' }}>
                  该阶段暂无条目
                </div>
              ) : (
                activeList.slice(0, 12).map((item) => {
                  const isBusy = item.busy || activeTaskByPath.has(item.path)
                  const isSel = selectedPath === item.path
                  return (
                    <button
                      key={item.stampId}
                      type="button"
                      className={`hf-pipeline-item${isSel ? ' is-selected' : ''}`}
                      onClick={() => focusItemIn3D(item)}
                    >
                      <span className="hf-pipeline-item-title">
                        {item.kind === 'bug' ? '🐛 ' : item.kind === 'perf' ? '💧 ' : '🧱 '}
                        {item.title}
                      </span>
                      <span
                        className={`hf-pipeline-item-tag${
                          item.fused || item.severity === 'P0' ? ' is-p0' : isBusy ? ' is-busy' : ''
                        }`}
                      >
                        {item.fused ? '熔断' : isBusy ? '干活中' : item.severity || item.status}
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          </aside>
        ) : (
          <button
            type="button"
            className="hf-pipeline-pill"
            onClick={() => {
              legoAudio.playBrickClick()
              setPipelineOpen(true)
            }}
          >
            <span>📋 流水线</span>
            <span className="hf-district-count">{totalPending}</span>
          </button>
        )
      })() : null}

      {/* 开局空沙盘引导牌 */}
      {isEmptyFarm ? (
        <div className="hf-welcome-board">
          <div>
            <strong>🪐 BIU 研发基地 · 乐高星球已就绪 · 无需手动绑 Agent，点任务即可自动孵化小人干活</strong>
            <div className="hf-hint">
              右键任意虫子/任务/水井一键派单；拖拽小人到地块空降开工；Shift+左键框选并发派单；或一键拼装体验预设点亮星球。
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
            <button
              type="button"
              className="hf-hud-btn is-green"
              onClick={() => {
                legoAudio.playBrickClick()
                setPlantKind('issue')
              }}
            >
              + 新建任务研发舱
            </button>
          </div>
        </div>
      ) : null}

      {/* 主 3D 乐高星球视口 */}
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
            className={`hf-canvas${
              marquee
                ? ' is-marquee'
                : minifigDrag?.dropTargetId
                  ? ' is-drop-ready'
                  : isDragging
                    ? ' is-grabbing'
                    : hoveredId
                      ? ' is-hover'
                      : ''
            }${pixelMode ? ' is-pixel' : ''}`}
            onPointerDown={onCanvasPointerDown}
            onPointerMove={onCanvasPointerMove}
            onPointerUp={onCanvasPointerUp}
            onPointerCancel={onCanvasPointerUp}
            onWheel={onCanvasWheel}
            onContextMenu={(e) => e.preventDefault()}
          />

          {/* Shift + 左键 框选半透明青色选框 */}
          {marqueeStyle ? <div className="hf-marquee-box" style={marqueeStyle} /> : null}

          {/* 拖拽乐高小人空降派单实时跟随指示 */}
          {minifigDrag ? (
            <div
              className={`hf-drag-ghost${minifigDrag.dropTargetId ? ' is-target' : ''}`}
              style={{ left: `${minifigDrag.x}px`, top: `${minifigDrag.y}px` }}
            >
              <span>{minifigDrag.dropTargetId ? '🎯' : '👷'}</span>
              <span>
                {minifigDrag.dropTargetId
                  ? `松手空降：${minifigDrag.label} → ${minifigDrag.dropTargetTitle}`
                  : `拖拽 ${minifigDrag.label} 到 Bug / 任务 / 水井派单`}
              </span>
            </div>
          ) : null}

          {/* 3D 投影悬浮标签、实时 Agent 遥测气泡与飘字层（带相机距离 LOD） */}
          <div className="hf-overlay-layer">
            {sceneMeta.labels.map((lbl) => {
              const isHover = hoveredId === lbl.id
              const itemPath = lbl.id.startsWith('plot:')
                ? lbl.id.slice(5)
                : lbl.id.startsWith('well:')
                  ? lbl.id.slice(5)
                  : ''
              const farmerRole = lbl.id.startsWith('farmer:') ? (lbl.id.slice(7) as FarmerRole) : null
              const isSel =
                Boolean(selectedPath && itemPath === selectedPath) ||
                Boolean(itemPath && selectedPathSet.has(itemPath)) ||
                Boolean(followRole && farmerRole === followRole)
              const isDrop = Boolean(dropTargetId && dropTargetId === lbl.id)

              const matchedTask = itemPath
                ? activeTaskByPath.get(itemPath)
                : farmerRole
                  ? activeTaskByRole.get(farmerRole)
                  : undefined
              const telText = formatTelemetryLine(matchedTask, lbl.telemetry)
              const liveElapsed =
                matchedTask?.startedAt
                  ? Math.max(matchedTask.elapsedSec ?? 0, Math.floor((liveNow - matchedTask.startedAt) / 1000))
                  : typeof lbl.elapsedSec === 'number'
                    ? lbl.elapsedSec
                    : undefined
              const showTelemetry = Boolean(telText || liveElapsed !== undefined)

              return (
                <div
                  key={lbl.id}
                  ref={(el) => {
                    if (el) labelElsRef.current.set(lbl.id, el)
                    else labelElsRef.current.delete(lbl.id)
                  }}
                  className={`hf-tag3d${lbl.kind === 'district' ? ' is-district' : ''}${lbl.muted ? ' is-muted' : ''}${isHover ? ' is-hover' : ''}${isSel ? ' is-selected' : ''}${isDrop ? ' is-drop-target' : ''}`}
                >
                  <div className="hf-tag3d-row">
                    {lbl.badge ? (
                      <span className={`hf-tag3d-badge${lbl.badgeTone ? ` is-${lbl.badgeTone}` : ''}`}>
                        {lbl.badge}
                      </span>
                    ) : null}
                    <span className="hf-tag3d-title">{lbl.title}</span>
                  </div>
                  {showTelemetry ? (
                    <div className="hf-tag3d-telemetry">
                      <span className="hf-tag3d-dot" aria-hidden="true" />
                      {telText ? <span className="hf-tag3d-tel-text">{telText}</span> : null}
                      {liveElapsed !== undefined ? (
                        <span className="hf-tag3d-timer">{formatElapsedTimer(liveElapsed)}</span>
                      ) : null}
                    </div>
                  ) : null}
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

          {/* 框选批量并发派单浮动操作条 */}
          {selectedPaths.length > 0 ? (
            <div className="hf-batch-bar" role="region" aria-label="框选批量派单">
              <span className="hf-batch-count">已框选 {selectedPaths.length} 个地块</span>
              <button
                type="button"
                className="hf-btn is-sm is-info"
                disabled={busyKey === 'batch-fix'}
                onClick={() => void handleBatchDispatch()}
              >
                {busyKey === 'batch-fix' ? '派单中…' : `⚡ 并发派单 (${selectedPaths.length})`}
              </button>
              <button
                type="button"
                className="hf-icon-btn"
                title="取消框选 (Esc)"
                onClick={() => {
                  legoAudio.playBrickClick()
                  setSelectedPaths([])
                }}
              >
                ✕
              </button>
            </div>
          ) : null}

          {/* 左下角：透视、跟拍、火箭发射、像素、LOD、视角与音效控制条 */}
          <div className="hf-cam-dock">
            <div className="hf-cam-row">
              <button
                type="button"
                className={`hf-cam-btn${xrayMode ? ' is-xray' : ''}`}
                title="工程透视 X-Ray 模式：压暗装饰与地形，垂直光柱高亮故障、熔断与忙碌任务"
                onClick={() => {
                  legoAudio.playBrickClick()
                  setXrayMode((v) => !v)
                }}
              >
                📡 透视
              </button>
              <button
                type="button"
                className={`hf-cam-btn${followRole ? ' is-follow' : ''}`}
                title="跟拍活跃乐高小人绕星球巡航（也可右键任意小人跟拍）"
                onClick={() => {
                  legoAudio.playBrickClick()
                  toggleFollowRole()
                }}
              >
                {followRole ? `🎥 跟拍·${ROLE_SHORT_LABEL[followRole]}` : '🎥 跟拍'}
              </button>
              <button
                type="button"
                className={`hf-cam-btn${rocketLaunching ? ' is-rocket' : ''}`}
                title="点燃 BIU 指挥高台乐高里程碑火箭！"
                onClick={() => triggerRocketLaunch('🚀 里程碑乐高火箭点火升空！')}
              >
                🚀 发射火箭
              </button>
              <button
                type="button"
                className={`hf-cam-btn${pixelMode ? ' is-on' : ''}`}
                title="一键切换复古乐高像素滤镜"
                onClick={() => {
                  legoAudio.playBrickClick()
                  setPixelMode((v) => !v)
                }}
              >
                🧱 像素
              </button>
              <button
                type="button"
                className={`hf-cam-btn${labelMode !== 'off' ? ' is-on' : ''}`}
                title="切换铭牌显示：智能LOD（远景只看灯火与告警）/ 全显 / 隐藏"
                onClick={() => {
                  legoAudio.playBrickClick()
                  setLabelMode((m) => (m === 'auto' ? 'all' : m === 'all' ? 'off' : 'auto'))
                }}
              >
                🏷️ {labelModeLabel}
              </button>
              <button type="button" className="hf-cam-btn" onClick={() => applyCameraPreset('top')}>
                🗺️ 顶视
              </button>
              <button type="button" className="hf-cam-btn" onClick={() => applyCameraPreset('reset')}>
                🔄 全局
              </button>
              <button
                type="button"
                className={`hf-cam-btn${!muted ? ' is-on' : ''}`}
                title={muted ? '开启乐高音效' : '静音乐高音效'}
                aria-label={muted ? '开启乐高音效' : '静音乐高音效'}
                onClick={() => setMuted(legoAudio.toggleMute())}
              >
                {muted ? '🔇' : '🔊'}
              </button>
            </div>
            <div className="hf-cam-hint">
              左键选/旋转 · Shift+左键框选 · 拖小人空降派单 · 右键实体派单/平移 · 滚轮缩放
            </div>
          </div>

          {/* 右下角：交互式雷达小地图（含 60fps 实时 FOV 方向视锥） */}
          <div className="hf-minimap">
            <div className="hf-minimap-head">
              <span>📡 星球雷达</span>
              <span>点此飞越</span>
            </div>
            <div className="hf-minimap-board" onClick={onMinimapClick}>
              {/* 4 个主题分区示意框 */}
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
              <div ref={minimapCamRef} className="hf-minimap-cam" style={{ left: '50%', top: '50%' }}>
                <svg
                  ref={minimapFovRef}
                  className="hf-minimap-fov"
                  viewBox="0 0 52 52"
                  aria-hidden="true"
                >
                  <defs>
                    <radialGradient id="hf-fov-grad" cx="50%" cy="50%" r="50%">
                      <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.62" />
                      <stop offset="70%" stopColor="#22d3ee" stopOpacity="0.22" />
                      <stop offset="100%" stopColor="#22d3ee" stopOpacity="0" />
                    </radialGradient>
                  </defs>
                  <path
                    d="M 26 26 L 13 3 A 26 26 0 0 1 39 3 Z"
                    fill="url(#hf-fov-grad)"
                    stroke="rgba(103, 232, 249, 0.45)"
                    strokeWidth="0.9"
                  />
                  <line x1="26" y1="26" x2="26" y2="8" stroke="rgba(224, 242, 254, 0.65)" strokeWidth="1" />
                </svg>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 农具工坊浮窗 */}
      {shedOpen ? (
        <aside className="hf-shed-popover">
          <div className="hf-inspector-top">
            <div>
              <div className="hf-inspector-title">🧰 乐高工具工坊</div>
              <div className="hf-muted">呼出工作区插件、管理标签或直达/跟拍乐高小人会话</div>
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
                <button
                  key={p.id}
                  type="button"
                  className="hf-rack-item"
                  onClick={() => {
                    legoAudio.playBrickClick()
                    openToolPlugin(p)
                  }}
                >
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
            {selectedActiveTask ? (
              <span className="hf-inspector-chip is-live">
                ⚡ {formatTelemetryLine(selectedActiveTask, '执行中')} ·{' '}
                {formatElapsedTimer(
                  Math.max(
                    selectedActiveTask.elapsedSec ?? 0,
                    Math.floor((liveNow - selectedActiveTask.startedAt) / 1000),
                  ),
                )}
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
              指标：{selectedItem.perf.metric} = {selectedItem.perf.latest ?? '—'}
              {selectedItem.perf.trend === 'up' ? ' ↑' : selectedItem.perf.trend === 'down' ? ' ↓' : ''}（阈值 ≤{' '}
              {selectedItem.perf.threshold ?? '无'}）
              {selectedItem.perf.history && selectedItem.perf.history.length > 1 ? (
                <span className="hf-sparkline" title={`近期采样：${selectedItem.perf.history.join(' → ')}`}>
                  {(() => {
                    const hist = selectedItem.perf.history!
                    const maxV = Math.max(...hist, 1)
                    const minV = Math.min(...hist, 0)
                    const span = Math.max(maxV - minV, 1)
                    return hist.map((val, idx) => (
                      <i
                        key={idx}
                        style={{ height: `${Math.max(20, Math.round(((val - minV) / span) * 100))}%` }}
                      />
                    ))
                  })()}
                </span>
              ) : null}
            </div>
          ) : null}

          {typeof selectedItem.progress === 'number' ? (
            <div className="hf-inspector-progress" title={`当前进度 ${Math.round(selectedItem.progress * 100)}%`}>
              <i style={{ width: `${Math.max(8, Math.round(selectedItem.progress * 100))}%` }} />
            </div>
          ) : null}

          <div className="hf-inspector-actions">
            <button
              type="button"
              className={`hf-cta-primary${
                selectedItem.fused
                  ? ' is-danger'
                  : selectedItem.stage === 'done'
                    ? ' is-gold'
                    : ''
              }`}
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
                      ? '🌾 一键收获复盘'
                      : '⚡ 派小人处理'}
            </button>

            <button
              type="button"
              className="hf-btn is-sm"
              onClick={() => {
                legoAudio.playBrickClick()
                revealRecordInWorkbench(selectedItem.collection, selectedItem.recordId)
              }}
            >
              📄 打开源页面
            </button>

            {selectedActiveTask ? (
              <button
                type="button"
                className="hf-btn is-sm is-info"
                onClick={() => {
                  legoAudio.playBrickClick()
                  toggleFollowRole(selectedActiveTask.role)
                }}
              >
                🎥 跟拍小人
              </button>
            ) : null}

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
            <strong style={{ fontSize: 12 }}>📜 乐高星球实时日志（{state.logs.length}）</strong>
            <button type="button" className="hf-icon-btn" onClick={() => setLogOpen(false)}>
              ✕
            </button>
          </div>
          <div className="hf-log-list">
            {state.logs.length === 0 ? (
              <div className="hf-muted" style={{ padding: 12, textAlign: 'center' }}>
                暂无记录，右键任意虫子/研发舱即可自动孵化小人开工！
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
          onClick={() => {
            legoAudio.playBrickClick()
            setLogOpen((v) => !v)
          }}
        >
          <span>📡</span>
          <span className="hf-ticker-text">
            {latestLog ? latestLog.text : '拖拽小人到地块空降派单 · Shift+左键框选并发派单 · 点雷达小地图飞越星球'}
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
          <button
            type="button"
            className="hf-district-btn"
            onClick={() => {
              legoAudio.playBrickClick()
              setPlantKind('issue')
            }}
          >
            <span>+ 建任务</span>
          </button>
          <button
            type="button"
            className="hf-district-btn"
            onClick={() => {
              legoAudio.playBrickClick()
              setPlantKind('bug')
            }}
          >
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
            legoAudio.playSuccess()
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
            legoAudio.playSuccess()
            spawnPop('hud', msg, 'good')
            void refresh(false)
          }}
        />
      ) : null}
    </div>
  )
}
