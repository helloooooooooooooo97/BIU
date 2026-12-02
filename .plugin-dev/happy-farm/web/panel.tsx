/** 开心农场 2D 游戏化世界：草地木牌 + 农夫小屋 + 石砌水井 + 栅栏耕地 + 星露谷风快捷道具栏。 */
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
import { ConfigDrawer } from './modals/ConfigDrawer.tsx'
import { PlantModal } from './modals/PlantModal.tsx'
import { BugSprite, CropSprite, FarmerSprite, WellSprite } from './sprites.tsx'

type FarmTool = 'inspect' | 'plant' | 'bug' | 'fix' | 'water' | 'harvest'

const ROLES: FarmerRole[] = ['scout', 'fixer', 'verifier', 'harvester']

const TOOLS: Array<{ id: FarmTool; key: string; emoji: string; label: string; hint: string }> = [
  { id: 'inspect', key: '1', emoji: '👆', label: '查看', hint: '点地块看详情或打开真实页面，点农夫打开对话' },
  { id: 'plant', key: '2', emoji: '🌱', label: '播种', hint: '点任意空地种下 #Issue（新建或引入已有页面）' },
  { id: 'bug', key: '3', emoji: '🐛', label: '报虫', hint: '点任意空地记一条 #BUG 虫子' },
  { id: 'fix', key: '4', emoji: '🪓', label: '捉虫/干活', hint: '直接点虫子或作物地块，立刻派农夫 Agent 出动' },
  { id: 'water', key: '5', emoji: '💧', label: '浇水验收', hint: '点水井跑真实性能测试，或点待验收地块派验收农夫' },
  { id: 'harvest', key: '6', emoji: '🌾', label: '收获', hint: '点成熟作物或已消灭虫子，一键收获并生成复盘页' },
]

const MODE_LABEL: Record<AutomationMode, string> = {
  manual: '手动',
  'semi-auto': '半自动',
  auto: '全自动',
}

type FloatingPop = { id: number; targetKey: string; text: string; tone: 'good' | 'warn' | 'bad' | 'info' }

function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '未测'
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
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
    radial-gradient(circle at 18% 0%, rgba(126, 214, 128, .18), transparent 44%),
    radial-gradient(circle at 86% 6%, rgba(86, 188, 240, .14), transparent 38%),
    linear-gradient(180deg, #1b2c20 0%, #17251c 38%, #131f17 100%);
  color: #eef3ea;
  font-size: 13px;
  user-select: none;
}
.hf-world.is-paused * { animation-play-state: paused !important; }

/* 顶部游戏 HUD */
.hf-hud {
  z-index: 10;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px 8px;
  background: linear-gradient(180deg, rgba(12,20,14,.72) 0%, rgba(12,20,14,0) 100%);
}
.hf-signpost {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 5px 12px;
  border-radius: 12px;
  background: linear-gradient(180deg, #5d3e24, #462d18);
  border: 2px solid #8a603b;
  box-shadow: 0 4px 0 rgba(22, 12, 5, .55), inset 0 1px 0 rgba(255,235,195,.24);
  cursor: pointer;
  color: #fff6e5;
  transition: transform .12s;
}
.hf-signpost:hover { transform: translateY(-1px); }
.hf-sign-title { font-size: 14px; font-weight: 800; letter-spacing: .02em; }
.hf-sign-sub {
  font-size: 11px;
  color: #f3d7a8;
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
.hf-wood-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 999px;
  background: rgba(15, 25, 18, .72);
  border: 1px solid rgba(154, 210, 158, .22);
  color: #d9eadb;
  font-size: 12px;
  font-weight: 600;
}
.hf-wood-pill.is-danger { border-color: rgba(240, 102, 86, .55); color: #ff9c8f; background: rgba(68, 22, 18, .75); }
.hf-wood-pill.is-gold { border-color: rgba(246, 201, 88, .5); color: #ffd977; }

.hf-mode-switch {
  display: inline-flex;
  padding: 2px;
  border-radius: 999px;
  background: rgba(12, 20, 14, .75);
  border: 1px solid rgba(164, 214, 168, .24);
}
.hf-mode-seg {
  border: 0;
  background: transparent;
  color: #9fb8a3;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.hf-mode-seg.is-on { background: #3f9c54; color: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.35); }
.hf-mode-seg.is-on.is-auto { background: #d48c1c; }

.hf-hud-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 10px;
  border-radius: 9px;
  border: 1px solid rgba(255, 232, 188, .26);
  background: linear-gradient(180deg, #4b6d49, #365236);
  color: #f4faee;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 2px 0 rgba(10,20,12,.5);
  transition: transform .1s, filter .12s;
}
.hf-hud-btn:hover:not(:disabled) { filter: brightness(1.12); transform: translateY(-1px); }
.hf-hud-btn:disabled { opacity: .55; cursor: not-allowed; }
.hf-hud-btn.is-amber {
  background: linear-gradient(180deg, #b87828, #8a5618);
  border-color: rgba(255, 224, 150, .4);
}

/* 可滚动草地世界 */
.hf-meadow {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 16px 98px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  background-image:
    radial-gradient(rgba(148, 224, 146, .08) 1.5px, transparent 1.5px),
    radial-gradient(rgba(96, 178, 102, .06) 1.5px, transparent 1.5px);
  background-size: 28px 28px;
  background-position: 0 0, 14px 14px;
}

/* 上方村庄区：农夫小屋 + 水井 + 农具棚 */
.hf-village {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}
.hf-hut {
  position: relative;
  padding: 10px 12px;
  border-radius: 14px;
  background: linear-gradient(180deg, rgba(44, 66, 46, .72), rgba(28, 44, 31, .78));
  border: 2px solid rgba(145, 196, 138, .22);
  box-shadow: 0 6px 16px rgba(0,0,0,.22), inset 0 1px 0 rgba(255,255,255,.07);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.hf-hut-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.hf-hut-title {
  font-size: 12px;
  font-weight: 700;
  color: #d6f0d2;
  display: flex;
  align-items: center;
  gap: 5px;
}
.hf-mini-link {
  border: 0;
  background: rgba(0,0,0,.25);
  color: #bdd7bf;
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  cursor: pointer;
}
.hf-mini-link:hover { background: rgba(0,0,0,.42); color: #fff; }

/* 农夫队列 */
.hf-farmers-yard {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
}
.hf-farmer-spot {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 5px 4px;
  border-radius: 10px;
  border: 1px solid rgba(255,255,255,.08);
  background: rgba(15, 26, 18, .45);
  color: #e6f2e5;
  cursor: pointer;
  transition: transform .12s, border-color .15s, background .15s;
}
.hf-farmer-spot:hover { transform: translateY(-2px); border-color: rgba(140, 224, 148, .5); background: rgba(24, 42, 28, .7); }
.hf-farmer-spot.is-unbound { opacity: .62; border-style: dashed; }
.hf-farmer-spot.is-busy { border-color: #6fe382; box-shadow: 0 0 12px rgba(111,227,130,.28); }
.hf-farmer-svg { width: 38px; height: 38px; display: block; }
.hf-farmer-svg.is-compact { width: 30px; height: 30px; }
.hf-farmer-svg.is-working { animation: hf-hop .75s ease-in-out infinite; }
.hf-farmer-role { font-size: 10px; color: #a7c9aa; }
.hf-farmer-name {
  font-size: 11px;
  font-weight: 600;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 石砌水井区 */
.hf-wells-yard {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: stretch;
}
.hf-well-spot {
  position: relative;
  flex: 1 1 110px;
  min-width: 108px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 6px 8px;
  border-radius: 11px;
  border: 1px solid rgba(112, 198, 245, .28);
  background: radial-gradient(circle at 50% 35%, rgba(78, 195, 255, .14), rgba(14, 24, 28, .55));
  color: #e8f6ff;
  cursor: pointer;
  transition: transform .12s, border-color .15s;
}
.hf-well-spot:hover { transform: translateY(-2px); border-color: rgba(126, 214, 255, .65); }
.hf-well-spot.is-alarm {
  border-color: rgba(240, 98, 83, .65);
  background: radial-gradient(circle at 50% 35%, rgba(240, 98, 83, .2), rgba(36, 16, 16, .62));
}
.hf-well-spot.is-add {
  flex: 0 0 84px;
  justify-content: center;
  border-style: dashed;
  border-color: rgba(130, 196, 224, .32);
  background: rgba(14, 24, 28, .28);
  color: #9ec4d6;
}
.hf-well-name {
  font-size: 11px;
  font-weight: 600;
  text-align: center;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hf-well-metric { font-size: 10px; color: #9ad8f8; }
.hf-well-spot.is-alarm .hf-well-metric { color: #ff9c8f; }

/* 农具棚挂架 */
.hf-tools-rack {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.hf-rack-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px;
  border-radius: 9px;
  border: 1px solid rgba(214, 174, 120, .3);
  background: linear-gradient(180deg, rgba(84, 58, 36, .65), rgba(56, 38, 22, .75));
  color: #f8e9d2;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: transform .1s, filter .12s;
}
.hf-rack-item:hover { transform: translateY(-1px); filter: brightness(1.14); }

/* 开局引导牌 */
.hf-welcome-board {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 14px;
  border-radius: 14px;
  background: linear-gradient(135deg, rgba(72, 118, 66, .45), rgba(50, 82, 92, .38));
  border: 2px dashed rgba(158, 228, 152, .45);
}

/* 栅栏农田主区域 */
.hf-fence-wrap {
  position: relative;
  padding: 14px;
  border-radius: 18px;
  background:
    linear-gradient(180deg, rgba(35, 62, 34, .78), rgba(26, 46, 27, .86));
  border: 3px solid #6e4a2b;
  box-shadow:
    inset 0 0 0 2px rgba(246, 212, 156, .14),
    0 10px 26px rgba(0, 0, 0, .32);
}
.hf-fence-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}
.hf-fence-title {
  font-size: 13px;
  font-weight: 800;
  color: #e9f5df;
  display: flex;
  align-items: center;
  gap: 7px;
}
.hf-tool-tip {
  font-size: 11px;
  color: #c7e0c2;
  padding: 2px 9px;
  border-radius: 999px;
  background: rgba(12, 24, 14, .52);
  border: 1px solid rgba(154, 214, 150, .2);
}

.hf-soil-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
  gap: 12px;
}

/* 2.5D 立体棕土耕地格 */
.hf-tile {
  position: relative;
  min-height: 138px;
  padding: 8px 8px 10px;
  border-radius: 14px;
  border: 2px solid #765031;
  background:
    repeating-linear-gradient(
      -12deg,
      rgba(52, 30, 14, .34) 0px,
      rgba(52, 30, 14, .34) 7px,
      rgba(94, 59, 31, .28) 7px,
      rgba(94, 59, 31, .28) 14px
    ),
    linear-gradient(180deg, #5c3c22 0%, #492e19 100%);
  box-shadow:
    0 5px 0 #311e10,
    inset 0 2px 0 rgba(255, 224, 180, .14);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: space-between;
  cursor: pointer;
  color: #fff6e8;
  transition: transform .12s, box-shadow .12s, border-color .15s, filter .15s;
}
.hf-tile:hover {
  transform: translateY(-3px);
  box-shadow: 0 8px 0 #311e10, 0 10px 20px rgba(0,0,0,.35);
  border-color: #b48453;
}
.hf-tile.is-selected {
  border-color: #8bf297;
  box-shadow: 0 5px 0 #264f2c, 0 0 0 3px rgba(139, 242, 151, .28);
}
.hf-tile.is-bug {
  border-color: #a64938;
  background:
    repeating-linear-gradient(
      -12deg,
      rgba(68, 22, 16, .42) 0px,
      rgba(68, 22, 16, .42) 7px,
      rgba(98, 48, 30, .32) 7px,
      rgba(98, 48, 30, .32) 14px
    ),
    linear-gradient(180deg, #5c3424 0%, #442318 100%);
}
.hf-tile.is-fused {
  border-color: #ff5442;
  box-shadow: 0 5px 0 #591610, 0 0 16px rgba(255, 84, 66, .38);
}
.hf-tile.is-ripe {
  border-color: #f4c64b;
  box-shadow: 0 5px 0 #664a10, 0 0 18px rgba(244, 198, 75, .28);
}
.hf-tile.is-damp {
  filter: saturate(1.12);
  border-color: #54b8ed;
}
.hf-tile.is-empty {
  border-style: dashed;
  border-color: rgba(164, 126, 86, .45);
  background:
    repeating-linear-gradient(
      -12deg,
      rgba(44, 28, 15, .28) 0px,
      rgba(44, 28, 15, .28) 7px,
      rgba(72, 47, 26, .22) 7px,
      rgba(72, 47, 26, .22) 14px
    ),
    rgba(56, 37, 21, .52);
  box-shadow: 0 3px 0 rgba(28, 17, 9, .65);
  justify-content: center;
  gap: 4px;
  color: rgba(232, 212, 184, .62);
}
.hf-tile.is-empty:hover {
  border-color: #7ee88f;
  color: #bdf7c6;
}

.hf-tile-top {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  font-size: 10px;
}
.hf-tile-tag {
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(15, 10, 6, .55);
  font-weight: 700;
  color: #f6e7cc;
}
.hf-tile-tag.is-p0 { background: #c43025; color: #fff; }
.hf-tile-tag.is-p1 { background: #b86a17; color: #fff; }
.hf-tile-tag.is-ripe { background: #d49617; color: #1d1203; }
.hf-tile-tag.is-verify { background: #2679ad; color: #fff; }

.hf-sprite-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 72px;
  height: 66px;
}
.hf-sprite { width: 62px; height: 62px; display: block; }
.hf-well-spot .hf-sprite { width: 48px; height: 48px; }
.hf-sprite.is-bug-anim { animation: hf-bug-wiggle 1.8s ease-in-out infinite; }
.hf-sprite.is-fused-anim { animation: hf-bug-shake .55s ease-in-out infinite; }
.hf-sprite.is-ripe { animation: hf-ripe-bob 1.6s ease-in-out infinite; }
.hf-sprite.is-well-run { animation: hf-hop .5s ease-in-out infinite; }

.hf-tile-worker {
  position: absolute;
  right: -18px;
  bottom: 0;
  pointer-events: none;
}

.hf-tile-plate {
  width: 100%;
  padding: 3px 6px;
  border-radius: 7px;
  background: rgba(24, 14, 7, .74);
  border: 1px solid rgba(226, 184, 130, .24);
  text-align: center;
}
.hf-tile-name {
  font-size: 11px;
  font-weight: 700;
  color: #fff6e6;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hf-tile-bar {
  margin-top: 3px;
  height: 4px;
  border-radius: 999px;
  background: rgba(255,255,255,.12);
  overflow: hidden;
}
.hf-tile-bar > i {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, #56c968, #ffe066);
  transition: width .35s ease;
}
.hf-tile.is-bug .hf-tile-bar > i { background: linear-gradient(90deg, #ef5946, #f4b740); }

/* 飘字反馈 */
.hf-pop {
  position: absolute;
  left: 50%;
  top: 12px;
  transform: translateX(-50%);
  z-index: 25;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
  pointer-events: none;
  box-shadow: 0 4px 12px rgba(0,0,0,.4);
  animation: hf-float-up 1.5s ease-out forwards;
}
.hf-pop.is-good { background: #369e4d; color: #fff; }
.hf-pop.is-info { background: #2984bd; color: #fff; }
.hf-pop.is-warn { background: #c47d1c; color: #fff; }
.hf-pop.is-bad { background: #c93b2f; color: #fff; }

/* 选中地块悬浮操作卡 */
.hf-inspector-card {
  position: absolute;
  right: 14px;
  bottom: 84px;
  z-index: 30;
  width: min(330px, calc(100% - 28px));
  padding: 12px 14px;
  border-radius: 14px;
  background: rgba(18, 28, 21, .95);
  border: 2px solid rgba(154, 212, 148, .38);
  box-shadow: 0 16px 36px rgba(0,0,0,.55);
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
.hf-inspector-title { font-size: 14px; font-weight: 700; line-height: 1.35; }
.hf-inspector-meta { display: flex; flex-wrap: wrap; gap: 5px; font-size: 11px; color: #b6d1b9; }
.hf-inspector-chip { padding: 2px 7px; border-radius: 6px; background: rgba(255,255,255,.08); }
.hf-inspector-actions { display: flex; flex-wrap: wrap; gap: 6px; }

/* 底部悬浮游戏道具栏 + 跑马灯 */
.hf-bottom-dock {
  position: absolute;
  left: 50%;
  bottom: 10px;
  transform: translateX(-50%);
  z-index: 28;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  max-width: calc(100% - 20px);
  pointer-events: none;
}
.hf-ticker {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  padding: 3px 10px;
  border-radius: 999px;
  background: rgba(12, 20, 14, .82);
  border: 1px solid rgba(150, 204, 150, .24);
  font-size: 11px;
  color: #cfe6cf;
  cursor: pointer;
}
.hf-ticker-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 380px; }

.hf-hotbar {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 8px;
  border-radius: 16px;
  background: linear-gradient(180deg, rgba(68, 45, 25, .94), rgba(46, 30, 16, .96));
  border: 2px solid #96683f;
  box-shadow: 0 10px 26px rgba(0,0,0,.5), inset 0 1px 0 rgba(255, 232, 188, .22);
}
.hf-slot {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1px;
  min-width: 56px;
  padding: 5px 7px;
  border-radius: 10px;
  border: 1.5px solid rgba(255, 224, 178, .14);
  background: rgba(24, 15, 8, .55);
  color: #e6d6bf;
  cursor: pointer;
  transition: transform .1s, border-color .12s, background .12s;
}
.hf-slot:hover { transform: translateY(-2px); border-color: rgba(255, 224, 178, .45); }
.hf-slot.is-equipped {
  transform: translateY(-4px);
  border-color: #ffe066;
  background: linear-gradient(180deg, rgba(132, 92, 34, .85), rgba(84, 54, 18, .92));
  color: #fff;
  box-shadow: 0 0 14px rgba(255, 224, 102, .35);
}
.hf-slot-key {
  position: absolute;
  left: 4px;
  top: 2px;
  font-size: 9px;
  opacity: .65;
}
.hf-slot-emoji { font-size: 18px; line-height: 1.1; }
.hf-slot-label { font-size: 10px; font-weight: 700; white-space: nowrap; }

/* 日志浮窗 */
.hf-log-popover {
  position: absolute;
  left: 14px;
  bottom: 84px;
  z-index: 30;
  width: min(380px, calc(100% - 28px));
  max-height: 280px;
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  background: rgba(16, 24, 18, .96);
  border: 1.5px solid rgba(150, 206, 150, .3);
  box-shadow: 0 14px 36px rgba(0,0,0,.55);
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
  border-radius: 7px;
  background: rgba(255,255,255,.04);
}
.hf-log-row.is-good { color: #8ee89c; }
.hf-log-row.is-warn { color: #f6c958; }
.hf-log-row.is-bad { color: #ff8e7e; }

/* 共用按钮 & 弹窗/抽屉样式 */
.hf-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid rgba(255,255,255,.16);
  background: rgba(255,255,255,.07);
  color: #eef3ea;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.hf-btn:hover:not(:disabled) { background: rgba(255,255,255,.14); }
.hf-btn:disabled { opacity: .5; cursor: not-allowed; }
.hf-btn.is-primary { background: rgba(74, 188, 96, .26); border-color: rgba(112, 232, 132, .55); color: #9bf2a9; }
.hf-btn.is-danger { background: rgba(226, 78, 62, .25); border-color: rgba(246, 114, 98, .55); color: #ffa094; }
.hf-btn.is-info { background: rgba(58, 162, 224, .25); border-color: rgba(108, 202, 250, .5); color: #96dcff; }
.hf-btn.is-sm { padding: 3px 8px; font-size: 11px; }
.hf-icon-btn {
  border: 0;
  background: transparent;
  color: #b4c7b7;
  cursor: pointer;
  font-size: 14px;
  padding: 3px 6px;
  border-radius: 6px;
}
.hf-icon-btn:hover { background: rgba(255,255,255,.1); color: #fff; }
.hf-muted { color: #9bb3a0; font-size: 11px; }

.hf-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(0,0,0,.58);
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
  background: var(--biu-color-bg, #151a17);
  border: 1px solid rgba(154, 210, 158, .22);
  box-shadow: 0 20px 50px rgba(0,0,0,.5);
  color: var(--biu-color-text, #eceef0);
}
.hf-drawer {
  width: min(560px, 92vw);
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--biu-color-bg, #151a17);
  border-left: 1px solid rgba(154, 210, 158, .22);
  box-shadow: -12px 0 36px rgba(0,0,0,.45);
  color: var(--biu-color-text, #eceef0);
}
.hf-modal-head, .hf-modal-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid rgba(255,255,255,.08);
}
.hf-modal-foot { border-bottom: 0; border-top: 1px solid rgba(255,255,255,.08); justify-content: flex-end; }
.hf-modal-title { font-size: 14px; font-weight: 700; }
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
  border: 1px solid rgba(255,255,255,.12);
  background: rgba(255,255,255,.04);
  color: #a8b7ad;
  font-size: 12px;
  cursor: pointer;
}
.hf-seg-btn.is-active { background: rgba(87,201,106,.2); border-color: rgba(87,201,106,.55); color: #8ee89c; font-weight: 600; }
.hf-seg-btn.is-active.is-danger { background: rgba(232,85,63,.2); border-color: rgba(232,85,63,.55); color: #ff9c8f; }
.hf-seg-btn.is-active.is-info { background: rgba(63,168,232,.2); border-color: rgba(63,168,232,.55); color: #8ad6ff; }
.hf-field { display: flex; flex-direction: column; gap: 5px; font-size: 12px; }
.hf-field > span { color: #a7b9ac; font-size: 11px; }
.hf-field input, .hf-field select, .hf-field textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid rgba(255,255,255,.14);
  background: rgba(0,0,0,.28);
  color: #f0f4f1;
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
  border: 1px solid rgba(255,255,255,.1);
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
  color: #eef3ea;
  font-size: 12px;
  cursor: pointer;
  text-align: left;
}
.hf-record-opt:hover { background: rgba(255,255,255,.06); }
.hf-record-opt.is-selected { background: rgba(87,201,106,.2); color: #8ee89c; }
.hf-empty-mini { padding: 24px; text-align: center; color: #b2cab5; font-size: 13px; }
.hf-error { padding: 7px 10px; border-radius: 7px; background: rgba(232,85,63,.18); color: #ff9c8d; font-size: 12px; }
.hf-cfg-section { display: flex; flex-direction: column; gap: 8px; padding-bottom: 12px; border-bottom: 1px solid rgba(255,255,255,.08); }
.hf-cfg-section h4 { margin: 0; font-size: 13px; }
.hf-cfg-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.hf-hint { margin: 0; font-size: 11px; color: #9eb3a3; line-height: 1.45; }
.hf-farmer-cfg-list { display: flex; flex-direction: column; gap: 8px; }
.hf-farmer-cfg-card {
  padding: 10px;
  border-radius: 10px;
  border: 1px solid rgba(255,255,255,.09);
  background: rgba(255,255,255,.03);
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
  border: 1px solid rgba(255,255,255,.12);
  background: rgba(255,255,255,.04);
  color: #a9bdb0;
  font-size: 12px;
  cursor: pointer;
}
.hf-chip.is-picked { border-color: rgba(87,201,106,.55); background: rgba(87,201,106,.2); color: #8ee89c; }

@keyframes hf-bug-wiggle {
  0%, 100% { transform: rotate(0deg) translateY(0); }
  25% { transform: rotate(-6deg) translateY(-2px); }
  75% { transform: rotate(6deg) translateY(1px); }
}
@keyframes hf-bug-shake {
  0%, 100% { transform: translateX(0); }
  25% { transform: translateX(-3px) rotate(-4deg); }
  75% { transform: translateX(3px) rotate(4deg); }
}
@keyframes hf-ripe-bob {
  0%, 100% { transform: translateY(0) scale(1); }
  50% { transform: translateY(-4px) scale(1.04); }
}
@keyframes hf-hop {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-4px); }
}
@keyframes hf-float-up {
  0% { opacity: 0; transform: translate(-50%, 6px) scale(.9); }
  18% { opacity: 1; transform: translate(-50%, -4px) scale(1); }
  100% { opacity: 0; transform: translate(-50%, -28px) scale(1); }
}
`

export function FarmPanel({ active = true }: { active?: boolean }) {
  const [state, setState] = useState<FarmStatePayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [tool, setTool] = useState<FarmTool>('inspect')
  const [selectedPath, setSelectedPath] = useState<string>('')
  const [busyKey, setBusyKey] = useState<string>('')
  const [pops, setPops] = useState<FloatingPop[]>([])
  const [plantKind, setPlantKind] = useState<FarmItemKind | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const [logOpen, setLogOpen] = useState(false)
  const popSeq = useRef(0)

  const spawnPop = useCallback((targetKey: string, text: string, tone: FloatingPop['tone'] = 'good') => {
    const id = ++popSeq.current
    setPops((prev) => [...prev.slice(-12), { id, targetKey, text, tone }])
    window.setTimeout(() => {
      setPops((prev) => prev.filter((item) => item.id !== id))
    }, 1550)
  }, [])

  const refresh = useCallback(async (bootstrap = false) => {
    try {
      const next = await fetchFarmState(bootstrap)
      setState(next)
    } catch (err) {
      spawnPop('hud', String(err instanceof Error ? err.message : err), 'bad')
    } finally {
      setLoading(false)
    }
  }, [spawnPop])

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

  // 键盘数字键 1-6 切换道具（仅当前标签激活且无弹窗/输入框焦点时生效）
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
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, plantKind, configOpen])

  const fieldItems = useMemo(() => {
    if (!state) return []
    // 活虫与高优任务排前，已完成的排后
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

  async function runAction(
    targetKey: string,
    payload: Parameters<typeof dispatchFarmAction>[0],
    optimisticLabel: string,
  ) {
    setBusyKey(targetKey)
    try {
      const res = await dispatchFarmAction(payload)
      spawnPop(targetKey, res.ok ? optimisticLabel : res.message, res.ok ? 'good' : 'warn')
      await refresh(false)
    } catch (err) {
      spawnPop(targetKey, String(err instanceof Error ? err.message : err), 'bad')
    } finally {
      setBusyKey('')
    }
  }

  async function handleTileClick(item: FarmItem) {
    if (tool === 'inspect') {
      if (selectedPath === item.path) {
        revealRecordInWorkbench(item.collection, item.recordId)
      } else {
        setSelectedPath(item.path)
      }
      return
    }
    if (tool === 'fix') {
      if (item.fused) {
        await runAction(item.path, { action: 'reset-fuse', targetPath: item.path }, '🔓 已解除熔断！')
        return
      }
      await runAction(item.path, { action: 'fix', targetPath: item.path }, '🪓 农夫出动！')
      return
    }
    if (tool === 'water') {
      await runAction(item.path, { action: 'verify', targetPath: item.path }, '💧 浇水验收中！')
      return
    }
    if (tool === 'harvest') {
      await runAction(item.path, { action: 'harvest', targetPath: item.path }, '🌾 丰收写入复盘！')
      return
    }
    setSelectedPath(item.path)
  }

  function handleEmptyTileClick() {
    if (tool === 'bug') {
      setPlantKind('bug')
      return
    }
    if (tool === 'water') {
      setPlantKind('perf')
      return
    }
    setPlantKind('issue')
  }

  async function handleWellClick(well: FarmItem) {
    if (tool === 'inspect') {
      setSelectedPath(well.path)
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
    )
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
      spawnPop('hud', res.created.length ? '✨ 体验水井与种子已种下！' : '体验预设已存在', 'good')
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
        <div className="hf-empty-mini">🌾 正在进入开心农场…</div>
      </div>
    )
  }

  if (!state) {
    return (
      <div className="hf-world">
        <style>{WORLD_STYLES}</style>
        <div className="hf-empty-mini">
          农场加载失败，请确认开心农场插件已启用。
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
  const minSlots = Math.max(9, Math.ceil((fieldItems.length + 2) / 3) * 3)
  const emptyCount = Math.max(2, minSlots - fieldItems.length)
  const activeToolMeta = TOOLS.find((t) => t.id === tool)!
  const projectLabel = state.config.project.name || '未绑定项目（点此绑定目录）'
  const projectSub = state.config.project.cwd || `默认写入 ${state.config.project.defaultCollection}`
  const isEmptyFarm = fieldItems.length === 0 && state.perfs.length === 0
  const latestLog = state.logs[0]

  return (
    <div className={`hf-world${active ? '' : ' is-paused'}`} data-testid="happy-farm-panel">
      <style>{WORLD_STYLES}</style>

      {/* 顶部游戏 HUD */}
      <header className="hf-hud">
        <button
          type="button"
          className="hf-signpost"
          title="点击绑定或切换当前农场的目标项目 / 目录"
          onClick={() => setConfigOpen(true)}
        >
          <span style={{ fontSize: 20 }}>🏡</span>
          <div style={{ textAlign: 'left', minWidth: 0 }}>
            <div className="hf-sign-title">
              开心农场 · {projectLabel}
            </div>
            <div className="hf-sign-sub">{projectSub}</div>
          </div>
        </button>

        <div className="hf-hud-pills">
          <span className={`hf-wood-pill${activeBugs > 0 ? ' is-danger' : ''}`}>🐛 活虫 {activeBugs}</span>
          <span className={`hf-wood-pill${ripeCount > 0 ? ' is-gold' : ''}`}>🌾 可收 {ripeCount}</span>
          <span className="hf-wood-pill">💧 水井 {state.perfs.length}</span>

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
            onClick={() => void runAction('scout', { action: 'scout' }, '🔭 巡检农夫出发！')}
          >
            {busyKey === 'scout' ? '巡田中…' : '🔭 巡田'}
          </button>
          <button type="button" className="hf-hud-btn" onClick={() => setConfigOpen(true)}>
            ⚙️ 规则
          </button>
        </div>

        {pops
          .filter((p) => p.targetKey === 'hud' || p.targetKey === 'scout')
          .map((p) => (
            <div key={p.id} className={`hf-pop is-${p.tone}`} style={{ top: 52 }}>
              {p.text}
            </div>
          ))}
      </header>

      {/* 主草地世界 */}
      <div className="hf-meadow">
        {isEmptyFarm ? (
          <div className="hf-welcome-board">
            <div>
              <strong>🌾 欢迎来到你的自循环农场！先点左上角木牌绑定目标项目目录，再选道具点土块就能玩</strong>
              <div className="hf-hint">
                或者先种下体验预设：会自动创建 1 口真实可测的性能水井 + 1 颗 Issue 种子，点水井即可体验「浇水实测 → 超阈值生虫 → 派农夫修复」。
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="hf-hud-btn is-amber"
                disabled={busyKey === 'preset'}
                onClick={() => void handlePreset()}
              >
                {busyKey === 'preset' ? '开垦中…' : '✨ 一键种下体验预设'}
              </button>
              <button type="button" className="hf-hud-btn" onClick={() => setConfigOpen(true)}>
                📂 绑定项目目录
              </button>
            </div>
          </div>
        ) : null}

        {/* 上方村庄区：农夫小屋 + 水井 + 农具棚 */}
        <div className="hf-village">
          {/* 农夫小屋 */}
          <section className="hf-hut">
            <div className="hf-hut-head">
              <div className="hf-hut-title">🧑‍🌾 农夫小屋（点小人进实时对话）</div>
              <button type="button" className="hf-mini-link" onClick={() => setConfigOpen(true)}>
                换农夫
              </button>
            </div>
            <div className="hf-farmers-yard">
              {ROLES.map((role) => {
                const meta = FARMER_ROLE_META[role]
                const binding = state.config.farmers[role]
                const agent = state.agents.find((a) => a.id === binding.agentId)
                return (
                  <button
                    key={role}
                    type="button"
                    className={`hf-farmer-spot${agent ? '' : ' is-unbound'}${agent?.busy ? ' is-busy' : ''}`}
                    title={agent ? `打开「${agent.title}」的实时会话` : `点击为「${meta.label}」绑定 Agent`}
                    onClick={() => (agent ? openAgentSession(agent.id) : setConfigOpen(true))}
                  >
                    <FarmerSprite role={role} busy={agent?.busy} />
                    <span className="hf-farmer-role">{meta.emoji} {meta.label}</span>
                    <span className="hf-farmer-name">{agent ? agent.title : '待招募'}</span>
                  </button>
                )
              })}
            </div>
          </section>

          {/* 村庄水井区（#性能测试） */}
          <section className="hf-hut">
            <div className="hf-hut-head">
              <div className="hf-hut-title">💧 性能水井（拿水瓢点水井即实测）</div>
              <button
                type="button"
                className="hf-mini-link"
                onClick={() => revealRecordInWorkbench('/tags', state.config.tags.perfTagId)}
              >
                #{state.config.tags.perfTagId}
              </button>
            </div>
            <div className="hf-wells-yard">
              {state.perfs.map((well) => {
                const running = well.busy || busyKey === well.path
                const snap = well.perf
                const alarm = snap?.passed === false
                return (
                  <button
                    key={well.stampId}
                    type="button"
                    className={`hf-well-spot${alarm ? ' is-alarm' : ''}`}
                    title={tool === 'inspect' ? '点开水井详情' : '点击立即打水执行性能命令'}
                    onClick={() => void handleWellClick(well)}
                  >
                    {pops
                      .filter((p) => p.targetKey === well.path)
                      .map((p) => (
                        <div key={p.id} className={`hf-pop is-${p.tone}`}>
                          {p.text}
                        </div>
                      ))}
                    <WellSprite passed={snap?.passed ?? null} running={running} />
                    <span className="hf-well-name">{well.title}</span>
                    <span className="hf-well-metric">
                      {running
                        ? '采集中…'
                        : snap?.latest != null
                          ? `${snap.latest}${snap.threshold ? ` / ${snap.threshold}` : ''}`
                          : fmtTime(snap?.lastRunAt)}
                    </span>
                  </button>
                )
              })}
              <button
                type="button"
                className="hf-well-spot is-add"
                onClick={() => setPlantKind('perf')}
              >
                <span style={{ fontSize: 20 }}>+</span>
                <span style={{ fontSize: 11 }}>挖新水井</span>
              </button>
            </div>
          </section>

          {/* 农具棚（联动插件） */}
          <section className="hf-hut">
            <div className="hf-hut-head">
              <div className="hf-hut-title">🧰 农具棚（一键呼出插件）</div>
              <button
                type="button"
                className="hf-mini-link"
                onClick={() => revealCollectionInWorkbench('/plugins')}
              >
                插件库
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
                    onClick={() => openToolPlugin(p)}
                  >
                    <span>{p.running ? '🟢' : '⚪'}</span>
                    <span>{p.name}</span>
                  </button>
                ))
              )}
            </div>
          </section>
        </div>

        {/* 主耕地农田（栅栏包围的 2.5D 土块） */}
        <section className="hf-fence-wrap">
          <div className="hf-fence-head">
            <div className="hf-fence-title">
              <span>🟫 农田耕地</span>
              <button
                type="button"
                className="hf-mini-link"
                onClick={() => revealRecordInWorkbench('/tags', state.config.tags.bugTagId)}
              >
                #{state.config.tags.bugTagId}
              </button>
              <button
                type="button"
                className="hf-mini-link"
                onClick={() => revealRecordInWorkbench('/tags', state.config.tags.issueTagId)}
              >
                #{state.config.tags.issueTagId}
              </button>
            </div>
            <div className="hf-tool-tip">
              当前手持：{activeToolMeta.emoji} <strong>{activeToolMeta.label}</strong> — {activeToolMeta.hint}
            </div>
          </div>

          <div className="hf-soil-grid">
            {fieldItems.map((item) => {
              const isSelected = selectedPath === item.path
              const isBusy = item.busy || busyKey === item.path
              const isRipe = item.stage === 'done'
              const isVerify = item.stage === 'verifying'
              const workerRole: FarmerRole = isVerify ? 'verifier' : 'fixer'
              return (
                <button
                  key={item.stampId}
                  type="button"
                  className={`hf-tile${item.kind === 'bug' ? ' is-bug' : ''}${item.fused ? ' is-fused' : ''}${isRipe ? ' is-ripe' : ''}${isVerify ? ' is-damp' : ''}${isSelected ? ' is-selected' : ''}`}
                  onClick={() => void handleTileClick(item)}
                >
                  {pops
                    .filter((p) => p.targetKey === item.path)
                    .map((p) => (
                      <div key={p.id} className={`hf-pop is-${p.tone}`}>
                        {p.text}
                      </div>
                    ))}

                  <div className="hf-tile-top">
                    <span
                      className={`hf-tile-tag${item.fused || item.severity === 'P0' ? ' is-p0' : item.severity === 'P1' ? ' is-p1' : isRipe ? ' is-ripe' : isVerify ? ' is-verify' : ''}`}
                    >
                      {item.fused ? '🚨 熔断' : item.status}
                    </span>
                    <span className="hf-tile-tag">
                      {item.kind === 'bug' ? item.severity || 'BUG' : item.table}
                    </span>
                  </div>

                  <div className="hf-sprite-stage">
                    {item.kind === 'bug' ? (
                      <BugSprite severity={item.severity} fused={item.fused} stage={item.stage} />
                    ) : (
                      <CropSprite stage={item.stage} />
                    )}
                    {isBusy ? (
                      <div className="hf-tile-worker" title="农夫正在这块地干活">
                        <FarmerSprite role={workerRole} busy compact />
                      </div>
                    ) : null}
                  </div>

                  <div className="hf-tile-plate">
                    <div className="hf-tile-name" title={item.title}>
                      {item.title}
                    </div>
                    <div className="hf-tile-bar">
                      <i style={{ width: `${Math.round(item.progress * 100)}%` }} />
                    </div>
                  </div>
                </button>
              )
            })}

            {Array.from({ length: emptyCount }, (_, idx) => (
              <button
                key={`empty-${idx}`}
                type="button"
                className="hf-tile is-empty"
                onClick={handleEmptyTileClick}
              >
                <span style={{ fontSize: 22 }}>
                  {tool === 'bug' ? '🐛' : tool === 'water' ? '💧' : '🌱'}
                </span>
                <span style={{ fontSize: 11, fontWeight: 600 }}>
                  {tool === 'bug' ? '点此报虫' : tool === 'water' ? '点此挖水井' : '点此种地 / 引入页面'}
                </span>
              </button>
            ))}
          </div>
        </section>
      </div>

      {/* 选中地块 / 水井悬浮详情卡 */}
      {selectedItem ? (
        <aside className="hf-inspector-card">
          <div className="hf-inspector-top">
            <div>
              <div className="hf-inspector-title">
                {selectedItem.kind === 'bug' ? '🐛 ' : selectedItem.kind === 'perf' ? '💧 ' : '🌱 '}
                {selectedItem.title}
              </div>
              <div className="hf-muted">{selectedItem.path}</div>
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
            <div className="hf-hint" style={{ color: '#ffb5a8' }}>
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
                      '🪓 农夫出发！',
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
                className="hf-btn is-sm"
                onClick={() => openAgentSession(selectedItem.sessionId!)}
              >
                🤖 看会话
              </button>
            ) : null}
          </div>
        </aside>
      ) : null}

      {/* 农事日志浮窗 */}
      {logOpen ? (
        <aside className="hf-log-popover">
          <div className="hf-modal-head" style={{ padding: '8px 12px' }}>
            <span className="hf-modal-title" style={{ fontSize: 12 }}>
              📜 农事循环日志（{state.logs.length}）
            </span>
            <button type="button" className="hf-icon-btn" onClick={() => setLogOpen(false)}>
              ✕
            </button>
          </div>
          <div className="hf-log-list">
            {state.logs.length === 0 ? (
              <div className="hf-muted" style={{ padding: 12, textAlign: 'center' }}>
                暂无记录，选把工具点块地试试吧！
              </div>
            ) : (
              state.logs.slice(0, 25).map((log) => (
                <div key={log.id} className={`hf-log-row is-${log.tone}`}>
                  <span>
                    <span className="hf-muted" style={{ marginRight: 5 }}>
                      {fmtTime(log.at)}
                    </span>
                    {log.text}
                  </span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    {log.targetPath ? (
                      <button
                        type="button"
                        className="hf-mini-link"
                        onClick={() => {
                          const slash = log.targetPath!.indexOf('/', 1)
                          if (slash > 0) {
                            revealRecordInWorkbench(
                              log.targetPath!.slice(0, slash),
                              log.targetPath!.slice(slash + 1),
                            )
                          }
                        }}
                      >
                        记录
                      </button>
                    ) : null}
                    {log.sessionId ? (
                      <button
                        type="button"
                        className="hf-mini-link"
                        onClick={() => openAgentSession(log.sessionId!)}
                      >
                        会话
                      </button>
                    ) : null}
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>
      ) : null}

      {/* 底部悬浮：跑马灯 + 星露谷风快捷道具栏 */}
      <div className="hf-bottom-dock">
        <button type="button" className="hf-ticker" onClick={() => setLogOpen((v) => !v)}>
          <span>📜</span>
          <span className="hf-ticker-text">
            {latestLog ? `${fmtTime(latestLog.at)} ${latestLog.text}` : '点击数字键 1-6 切工具，直接点地块或水井开玩'}
          </span>
          <span className="hf-muted">{logOpen ? '收起' : `全部(${state.logs.length})`}</span>
        </button>

        <nav className="hf-hotbar" aria-label="农场道具栏">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`hf-slot${tool === t.id ? ' is-equipped' : ''}`}
              title={`[${t.key}] ${t.label}：${t.hint}`}
              onClick={() => setTool(t.id)}
            >
              <span className="hf-slot-key">{t.key}</span>
              <span className="hf-slot-emoji">{t.emoji}</span>
              <span className="hf-slot-label">{t.label}</span>
            </button>
          ))}
        </nav>
      </div>

      {plantKind ? (
        <PlantModal
          initialKind={plantKind}
          collections={state.collections}
          onClose={() => setPlantKind(null)}
          onPlanted={(msg) => {
            spawnPop('hud', msg, 'good')
            void refresh(false)
          }}
        />
      ) : null}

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
