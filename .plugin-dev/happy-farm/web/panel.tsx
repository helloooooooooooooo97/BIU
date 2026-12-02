/** 开心农场主画布：空间共享超标签投影 + 游戏化 Agent Loop 控制台 + 工作台分屏穿透。 */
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

const ROLES: FarmerRole[] = ['scout', 'fixer', 'verifier', 'harvester']

const MODE_META: Record<AutomationMode, { label: string; hint: string }> = {
  manual: { label: '手动', hint: '实时投影数据；点按钮时唤醒 Agent' },
  'semi-auto': { label: '半自动', hint: '巡检可自动造虫；除虫/收获由人工点按放行' },
  auto: { label: '全自动', hint: 'database/change 自动流转 巡检→除虫→验收→收获（受冷却与熔断保护）' },
}

function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '未运行'
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

function cropArtFor(item: FarmItem): { emoji: string; label: string } {
  if (item.kind === 'bug') {
    if (item.stage === 'done') return { emoji: '✨', label: '已消灭' }
    if (item.fused) return { emoji: '🪲', label: '已熔断' }
    if (item.stage === 'verifying') return { emoji: '🧪', label: '待验收' }
    if (item.stage === 'active') return { emoji: '🐛', label: '捉虫中' }
    return { emoji: '🐛', label: '活虫' }
  }
  if (item.kind === 'issue') {
    if (item.stage === 'done') return { emoji: '🌾', label: '已成熟' }
    if (item.stage === 'verifying') return { emoji: '🌸', label: '待验收' }
    if (item.stage === 'active') return { emoji: '🌿', label: '生长中' }
    return { emoji: '🌱', label: '种子' }
  }
  if (item.perf?.passed === false) return { emoji: '🔥', label: '性能告警' }
  if (item.perf?.passed === true) return { emoji: '💧', label: '指标达标' }
  return { emoji: '🪣', label: '待检测' }
}

const FARM_STYLES = `
.hf-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--biu-color-bg, #111315);
  color: var(--biu-color-text, #eceef0);
  font-size: 13px;
}
.hf-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--biu-color-border, rgba(255,255,255,.08));
  background: linear-gradient(180deg, rgba(64,170,96,.08) 0%, transparent 100%);
}
.hf-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.hf-brand-title {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: .01em;
}
.hf-pill-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.1));
  background: var(--biu-color-surface, rgba(255,255,255,.04));
  color: var(--biu-color-muted, #9aa4af);
}
.hf-pill-badge.is-ok { color: #57c96a; border-color: rgba(87,201,106,.35); background: rgba(87,201,106,.1); }
.hf-pill-badge.is-warn { color: #f0b52c; border-color: rgba(240,181,44,.35); background: rgba(240,181,44,.1); }
.hf-pill-badge.is-danger { color: #f16b5b; border-color: rgba(241,107,91,.35); background: rgba(241,107,91,.12); }

.hf-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.hf-mode-group {
  display: inline-flex;
  border-radius: 8px;
  padding: 2px;
  background: var(--biu-color-surface, rgba(255,255,255,.05));
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.08));
}
.hf-mode-btn {
  border: 0;
  background: transparent;
  color: var(--biu-color-muted, #9aa4af);
  padding: 4px 9px;
  border-radius: 6px;
  font-size: 12px;
  cursor: pointer;
  transition: background .15s, color .15s;
}
.hf-mode-btn.is-active {
  background: rgba(87,201,106,.18);
  color: #6fe382;
  font-weight: 600;
}
.hf-mode-btn.is-active.is-auto {
  background: rgba(240,181,44,.18);
  color: #f4c24d;
}

.hf-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.12));
  background: var(--biu-color-surface, rgba(255,255,255,.04));
  color: var(--biu-color-text, #eceef0);
  font-size: 12px;
  cursor: pointer;
  transition: background .15s, border-color .15s, transform .1s;
}
.hf-btn:hover:not(:disabled) {
  background: rgba(255,255,255,.09);
  border-color: rgba(255,255,255,.22);
}
.hf-btn:disabled { opacity: .5; cursor: not-allowed; }
.hf-btn.is-primary {
  background: rgba(87,201,106,.18);
  border-color: rgba(87,201,106,.45);
  color: #7ee88f;
  font-weight: 600;
}
.hf-btn.is-primary:hover:not(:disabled) { background: rgba(87,201,106,.26); }
.hf-btn.is-danger {
  background: rgba(232,85,63,.16);
  border-color: rgba(232,85,63,.42);
  color: #ff8c7b;
}
.hf-btn.is-info {
  background: rgba(63,168,232,.16);
  border-color: rgba(63,168,232,.4);
  color: #7ac9f8;
}
.hf-btn.is-sm { padding: 3px 8px; font-size: 11px; border-radius: 6px; }
.hf-icon-btn {
  border: 0;
  background: transparent;
  color: var(--biu-color-muted, #9aa4af);
  cursor: pointer;
  font-size: 14px;
  padding: 4px 6px;
  border-radius: 6px;
}
.hf-icon-btn:hover { background: rgba(255,255,255,.08); color: var(--biu-color-text, #fff); }

.hf-toast {
  padding: 6px 14px;
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid var(--biu-color-border, rgba(255,255,255,.08));
  background: rgba(87,201,106,.12);
  color: #8ee89c;
}
.hf-toast.is-err { background: rgba(232,85,63,.14); color: #ff9c8d; }

.hf-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.hf-kpi-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
  gap: 8px;
}
.hf-kpi {
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.08));
  background: var(--biu-color-surface, rgba(255,255,255,.03));
  display: flex;
  flex-direction: column;
  gap: 2px;
  cursor: pointer;
  text-align: left;
  transition: border-color .15s, background .15s;
}
.hf-kpi:hover { border-color: rgba(255,255,255,.2); }
.hf-kpi.is-active { border-color: rgba(87,201,106,.5); background: rgba(87,201,106,.07); }
.hf-kpi-label { font-size: 11px; color: var(--biu-color-muted, #9aa4af); }
.hf-kpi-val { font-size: 19px; font-weight: 700; display: flex; align-items: baseline; gap: 6px; }
.hf-kpi-sub { font-size: 11px; font-weight: 400; color: var(--biu-color-muted, #9aa4af); }

.hf-onboard {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px dashed rgba(87,201,106,.45);
  background: linear-gradient(135deg, rgba(87,201,106,.09), rgba(63,168,232,.05));
}

.hf-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.hf-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.hf-section-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
}
.hf-tag-link {
  border: 0;
  background: rgba(255,255,255,.06);
  color: var(--biu-color-muted, #9aa4af);
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  cursor: pointer;
}
.hf-tag-link:hover { color: var(--biu-color-text, #fff); background: rgba(255,255,255,.12); }

.hf-plot-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(235px, 1fr));
  gap: 10px;
}
.hf-plot {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border-radius: 12px;
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.09));
  background:
    radial-gradient(circle at 85% 18%, rgba(87,201,106,.09), transparent 55%),
    var(--biu-color-surface, rgba(255,255,255,.03));
  transition: border-color .15s, transform .15s;
}
.hf-plot:hover { border-color: rgba(255,255,255,.22); }
.hf-plot.is-bug {
  background:
    radial-gradient(circle at 85% 18%, rgba(232,85,63,.12), transparent 58%),
    var(--biu-color-surface, rgba(255,255,255,.03));
}
.hf-plot.is-fused { border-color: rgba(241,107,91,.65); box-shadow: inset 0 0 0 1px rgba(241,107,91,.25); }
.hf-plot.is-done { opacity: .82; }
.hf-plot.is-perf {
  background:
    radial-gradient(circle at 85% 18%, rgba(63,168,232,.12), transparent 58%),
    var(--biu-color-surface, rgba(255,255,255,.03));
}
.hf-plot.is-empty {
  justify-content: center;
  align-items: center;
  min-height: 116px;
  border-style: dashed;
  background: transparent;
  cursor: pointer;
  color: var(--biu-color-muted, #9aa4af);
}
.hf-plot.is-empty:hover { border-color: rgba(87,201,106,.5); color: #7ee88f; }

.hf-plot-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.hf-plot-title-btn {
  border: 0;
  padding: 0;
  margin: 0;
  background: transparent;
  color: var(--biu-color-text, #eceef0);
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
  line-height: 1.35;
  word-break: break-word;
}
.hf-plot-title-btn:hover { text-decoration: underline; }
.hf-art-badge {
  flex-shrink: 0;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 20px;
  background: rgba(0,0,0,.22);
  border: 1px solid rgba(255,255,255,.07);
}
.hf-art-badge.is-wiggle { animation: hf-wiggle 1.8s ease-in-out infinite; }
.hf-art-badge.is-bob { animation: hf-bob 1.6s ease-in-out infinite; }
.hf-art-badge.is-busy { box-shadow: 0 0 0 2px rgba(87,201,106,.45); }

.hf-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--biu-color-muted, #9aa4af);
}
.hf-chip-mini {
  padding: 1px 6px;
  border-radius: 5px;
  background: rgba(255,255,255,.06);
  font-size: 11px;
}
.hf-chip-mini.is-p0 { background: rgba(232,85,63,.22); color: #ff8e7e; }
.hf-chip-mini.is-p1 { background: rgba(240,181,44,.2); color: #f6c958; }
.hf-chip-mini.is-ok { background: rgba(87,201,106,.18); color: #7ee88f; }
.hf-chip-mini.is-busy { background: rgba(63,168,232,.2); color: #7ac9f8; }

.hf-progress {
  height: 5px;
  border-radius: 999px;
  background: rgba(255,255,255,.08);
  overflow: hidden;
}
.hf-progress > i {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #49b963, #7de890);
  transition: width .35s ease;
}
.hf-progress.is-bug > i { background: linear-gradient(90deg, #e8553f, #f0b52c); }
.hf-progress.is-perf > i { background: linear-gradient(90deg, #3fa8e8, #63d9b8); }
.hf-progress.is-perf-bad > i { background: linear-gradient(90deg, #e8553f, #ff8b6b); }

.hf-summary-line {
  font-size: 11px;
  color: var(--biu-color-muted, #9aa4af);
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.hf-plot-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: auto;
  padding-top: 2px;
}

.hf-two-col {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 12px;
}
.hf-panel-box {
  padding: 11px 12px;
  border-radius: 12px;
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.08));
  background: var(--biu-color-surface, rgba(255,255,255,.025));
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.hf-farmer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  background: rgba(255,255,255,.03);
}
.hf-tool-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.hf-log-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 170px;
  overflow-y: auto;
}
.hf-log-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  padding: 4px 7px;
  border-radius: 6px;
  background: rgba(255,255,255,.025);
}
.hf-log-row.is-good { color: #8ee89c; }
.hf-log-row.is-warn { color: #f6c958; }
.hf-log-row.is-bad { color: #ff8e7e; }
.hf-muted { color: var(--biu-color-muted, #9aa4af); font-size: 11px; }

/* Modals & Drawer */
.hf-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(0,0,0,.55);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.hf-modal-backdrop.is-drawer {
  justify-content: flex-end;
  padding: 0;
}
.hf-modal {
  width: min(520px, 100%);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  background: var(--biu-color-bg, #15181c);
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.14));
  box-shadow: 0 20px 50px rgba(0,0,0,.45);
}
.hf-drawer {
  width: min(560px, 92vw);
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--biu-color-bg, #15181c);
  border-left: 1px solid var(--biu-color-border, rgba(255,255,255,.12));
  box-shadow: -12px 0 36px rgba(0,0,0,.4);
}
.hf-modal-head, .hf-modal-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--biu-color-border, rgba(255,255,255,.08));
}
.hf-modal-foot {
  border-bottom: 0;
  border-top: 1px solid var(--biu-color-border, rgba(255,255,255,.08));
  justify-content: flex-end;
}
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
.hf-seg-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}
.hf-seg-row.is-subtle { grid-template-columns: repeat(2, 1fr); }
.hf-seg-btn {
  padding: 7px 8px;
  border-radius: 8px;
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.1));
  background: var(--biu-color-surface, rgba(255,255,255,.03));
  color: var(--biu-color-muted, #9aa4af);
  font-size: 12px;
  cursor: pointer;
}
.hf-seg-btn.is-active {
  background: rgba(87,201,106,.16);
  border-color: rgba(87,201,106,.45);
  color: #7ee88f;
  font-weight: 600;
}
.hf-seg-btn.is-active.is-danger {
  background: rgba(232,85,63,.16);
  border-color: rgba(232,85,63,.45);
  color: #ff8e7e;
}
.hf-seg-btn.is-active.is-info {
  background: rgba(63,168,232,.16);
  border-color: rgba(63,168,232,.45);
  color: #7ac9f8;
}
.hf-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
}
.hf-field > span { color: var(--biu-color-muted, #9aa4af); font-size: 11px; }
.hf-field input, .hf-field select, .hf-field textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.14));
  background: rgba(0,0,0,.22);
  color: var(--biu-color-text, #eceef0);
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
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.1));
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
  color: var(--biu-color-text, #eceef0);
  font-size: 12px;
  cursor: pointer;
  text-align: left;
}
.hf-record-opt:hover { background: rgba(255,255,255,.06); }
.hf-record-opt.is-selected { background: rgba(87,201,106,.18); color: #8ee89c; }
.hf-empty-mini { padding: 14px; text-align: center; color: var(--biu-color-muted, #9aa4af); font-size: 12px; }
.hf-error {
  padding: 7px 10px;
  border-radius: 7px;
  background: rgba(232,85,63,.16);
  color: #ff9c8d;
  font-size: 12px;
}
.hf-cfg-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--biu-color-border, rgba(255,255,255,.07));
}
.hf-cfg-section h4 { margin: 0; font-size: 13px; }
.hf-cfg-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.hf-hint { margin: 0; font-size: 11px; color: var(--biu-color-muted, #9aa4af); line-height: 1.45; }
.hf-farmer-cfg-list { display: flex; flex-direction: column; gap: 8px; }
.hf-farmer-cfg-card {
  padding: 10px;
  border-radius: 10px;
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.08));
  background: rgba(255,255,255,.025);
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
  border: 1px solid var(--biu-color-border, rgba(255,255,255,.1));
  background: rgba(255,255,255,.03);
  color: var(--biu-color-muted, #9aa4af);
  font-size: 12px;
  cursor: pointer;
}
.hf-chip.is-picked {
  border-color: rgba(87,201,106,.5);
  background: rgba(87,201,106,.16);
  color: #8ee89c;
}

@keyframes hf-wiggle {
  0%, 100% { transform: rotate(0deg) translateY(0); }
  25% { transform: rotate(-6deg) translateY(-1px); }
  75% { transform: rotate(6deg) translateY(1px); }
}
@keyframes hf-bob {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-3px); }
}
`

export function FarmPanel({ active = true }: { active?: boolean }) {
  const [state, setState] = useState<FarmStatePayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [busyKey, setBusyKey] = useState<string>('')
  const [toast, setToast] = useState<{ text: string; err?: boolean } | null>(null)
  const [filterSection, setFilterSection] = useState<'all' | 'bug' | 'issue' | 'perf'>('all')
  const [plantKind, setPlantKind] = useState<FarmItemKind | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const toastTimer = useRef<number | null>(null)

  const showToast = useCallback((text: string, err = false) => {
    setToast({ text, err })
    if (toastTimer.current) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), 4200)
  }, [])

  const refresh = useCallback(async (bootstrap = false) => {
    try {
      const next = await fetchFarmState(bootstrap)
      setState(next)
    } catch (err) {
      showToast(String(err instanceof Error ? err.message : err), true)
    } finally {
      setLoading(false)
    }
  }, [showToast])

  useEffect(() => {
    void refresh(true)
  }, [refresh])

  // 监听工作台数据库变更事件（右侧分屏改完页面或标签后农场立即同步）
  useEffect(() => {
    const onDbChange = () => {
      if (active) void refresh(false)
    }
    window.addEventListener('fsdb:change', onDbChange)
    return () => window.removeEventListener('fsdb:change', onDbChange)
  }, [active, refresh])

  // 标签页可见时每 5 秒同步一次 Agent 忙碌状态与外部变更；切走后暂停
  useEffect(() => {
    if (!active) return
    void refresh(false)
    const timer = window.setInterval(() => {
      void refresh(false)
    }, 5000)
    return () => window.clearInterval(timer)
  }, [active, refresh])

  async function handleModeChange(mode: AutomationMode) {
    if (!state || state.config.mode === mode) return
    setBusyKey(`mode:${mode}`)
    try {
      await saveFarmConfigApi({ mode })
      showToast(`已切换为「${MODE_META[mode].label}」模式`)
      await refresh(false)
    } catch (err) {
      showToast(String(err instanceof Error ? err.message : err), true)
    } finally {
      setBusyKey('')
    }
  }

  async function handleDispatch(
    key: string,
    payload: Parameters<typeof dispatchFarmAction>[0],
  ) {
    setBusyKey(key)
    try {
      const res = await dispatchFarmAction(payload)
      showToast(res.message, !res.ok)
      await refresh(false)
    } catch (err) {
      showToast(String(err instanceof Error ? err.message : err), true)
    } finally {
      setBusyKey('')
    }
  }

  async function handleQuickStatus(item: FarmItem, nextStatus: string) {
    setBusyKey(`status:${item.path}`)
    try {
      await updateFarmItemApi({ path: item.path, tagId: item.tagId, values: { 状态: nextStatus } })
      showToast(`「${item.title}」状态已更新为 ${nextStatus}`)
      await refresh(false)
    } catch (err) {
      showToast(String(err instanceof Error ? err.message : err), true)
    } finally {
      setBusyKey('')
    }
  }

  async function handlePreset() {
    setBusyKey('preset')
    try {
      const res = await applyFarmStarterPreset()
      setState(res.state)
      showToast(
        res.created.length
          ? `已创建 ${res.created.length} 条体验记录，可直接点「💧 浇水」运行真实性能检查`
          : '体验预设记录已存在',
      )
    } catch (err) {
      showToast(String(err instanceof Error ? err.message : err), true)
    } finally {
      setBusyKey('')
    }
  }

  const stats = useMemo(() => {
    const bugs = state?.bugs ?? []
    const issues = state?.issues ?? []
    const perfs = state?.perfs ?? []
    const activeBugs = bugs.filter((b) => b.stage !== 'done').length
    const activeIssues = issues.filter((i) => i.stage !== 'done').length
    const perfPass = perfs.filter((p) => p.perf?.passed === true).length
    const boundFarmers = ROLES.filter((r) => Boolean(state?.config.farmers[r]?.agentId)).length
    return { activeBugs, totalBugs: bugs.length, activeIssues, totalIssues: issues.length, perfPass, totalPerfs: perfs.length, boundFarmers }
  }, [state])

  const linkedPlugins = useMemo(() => {
    if (!state) return []
    const wanted = new Set(state.config.toolPlugins)
    return state.plugins.filter((p) => wanted.has(p.id))
  }, [state])

  if (loading && !state) {
    return (
      <div className="hf-root">
        <style>{FARM_STYLES}</style>
        <div className="hf-empty-mini">正在同步空间共享标签与农田状态…</div>
      </div>
    )
  }

  if (!state) {
    return (
      <div className="hf-root">
        <style>{FARM_STYLES}</style>
        <div className="hf-empty-mini">
          加载农场状态失败，请确认开心农场插件 Host 已启动。
          <div style={{ marginTop: 8 }}>
            <button type="button" className="hf-btn is-primary" onClick={() => void refresh(true)}>
              重试加载
            </button>
          </div>
        </div>
      </div>
    )
  }

  const isEmptyFarm = state.bugs.length === 0 && state.issues.length === 0 && state.perfs.length === 0

  return (
    <div className="hf-root" data-testid="happy-farm-panel">
      <style>{FARM_STYLES}</style>

      <header className="hf-topbar">
        <div className="hf-brand">
          <span className="hf-brand-title">🌾 开心农场</span>
          <span className={`hf-pill-badge${state.tagsReady ? ' is-ok' : ' is-warn'}`}>
            {state.tagsReady ? '● 空间标签已就绪' : '● 待初始化标签'}
          </span>
          {state.runtime.fusedCount > 0 ? (
            <span className="hf-pill-badge is-danger">🚨 熔断 {state.runtime.fusedCount}</span>
          ) : null}
        </div>

        <div className="hf-actions">
          <div className="hf-mode-group" title={MODE_META[state.config.mode].hint}>
            {(['manual', 'semi-auto', 'auto'] as AutomationMode[]).map((m) => (
              <button
                key={m}
                type="button"
                className={`hf-mode-btn${state.config.mode === m ? ' is-active' : ''}${m === 'auto' ? ' is-auto' : ''}`}
                disabled={busyKey.startsWith('mode:')}
                onClick={() => void handleModeChange(m)}
              >
                {MODE_META[m].label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="hf-btn"
            disabled={busyKey === 'scout'}
            onClick={() => void handleDispatch('scout', { action: 'scout' })}
          >
            {busyKey === 'scout' ? '巡检中…' : '🔭 巡检'}
          </button>
          <button type="button" className="hf-btn is-primary" onClick={() => setPlantKind('issue')}>
            + 引入数据
          </button>
          <button type="button" className="hf-btn" onClick={() => setConfigOpen(true)}>
            ⚙️ 配置
          </button>
        </div>
      </header>

      {toast ? (
        <div className={`hf-toast${toast.err ? ' is-err' : ''}`}>
          <span>{toast.text}</span>
          <button type="button" className="hf-icon-btn" onClick={() => setToast(null)}>
            ✕
          </button>
        </div>
      ) : null}

      <div className="hf-scroll">
        {/* KPI 过滤条 */}
        <div className="hf-kpi-strip">
          <button
            type="button"
            className={`hf-kpi${filterSection === 'all' ? ' is-active' : ''}`}
            onClick={() => setFilterSection('all')}
          >
            <span className="hf-kpi-label">全部地块</span>
            <span className="hf-kpi-val">
              {stats.totalBugs + stats.totalIssues + stats.totalPerfs}
              <span className="hf-kpi-sub">跨表实时收集</span>
            </span>
          </button>
          <button
            type="button"
            className={`hf-kpi${filterSection === 'bug' ? ' is-active' : ''}`}
            onClick={() => setFilterSection('bug')}
          >
            <span className="hf-kpi-label">🐛 虫害田（#{state.config.tags.bugTagId}）</span>
            <span className="hf-kpi-val">
              {stats.activeBugs}
              <span className="hf-kpi-sub">/ {stats.totalBugs} 条</span>
            </span>
          </button>
          <button
            type="button"
            className={`hf-kpi${filterSection === 'issue' ? ' is-active' : ''}`}
            onClick={() => setFilterSection('issue')}
          >
            <span className="hf-kpi-label">🌱 作物田（#{state.config.tags.issueTagId}）</span>
            <span className="hf-kpi-val">
              {stats.activeIssues}
              <span className="hf-kpi-sub">/ {stats.totalIssues} 条</span>
            </span>
          </button>
          <button
            type="button"
            className={`hf-kpi${filterSection === 'perf' ? ' is-active' : ''}`}
            onClick={() => setFilterSection('perf')}
          >
            <span className="hf-kpi-label">💧 性能水井（#{state.config.tags.perfTagId}）</span>
            <span className="hf-kpi-val">
              {stats.perfPass}
              <span className="hf-kpi-sub">/ {stats.totalPerfs} 达标</span>
            </span>
          </button>
        </div>

        {/* 空农场引导条 */}
        {isEmptyFarm ? (
          <div className="hf-onboard">
            <div>
              <strong>农田还是空的——任意页面或业务记录贴上空间标签即可自动长出来</strong>
              <div className="hf-hint">
                你可以直接点「+ 引入数据」把已有页面贴上 #{state.config.tags.bugTagId} / #{state.config.tags.issueTagId}，或一键加载示例水井体验真实压测与自循环。
              </div>
            </div>
            <div className="hf-actions">
              <button
                type="button"
                className="hf-btn is-primary"
                disabled={busyKey === 'preset'}
                onClick={() => void handlePreset()}
              >
                {busyKey === 'preset' ? '创建中…' : '✨ 一键种下体验预设'}
              </button>
              <button
                type="button"
                className="hf-btn"
                onClick={() => revealCollectionInWorkbench('/tags')}
              >
                查看 /tags 标签表
              </button>
            </div>
          </div>
        ) : null}

        {/* 🐛 虫害田 */}
        {filterSection === 'all' || filterSection === 'bug' ? (
          <section className="hf-section">
            <div className="hf-section-head">
              <div className="hf-section-title">
                <span>🐛 虫害田</span>
                <button
                  type="button"
                  className="hf-tag-link"
                  onClick={() => revealRecordInWorkbench('/tags', state.config.tags.bugTagId)}
                >
                  #{state.config.tags.bugTagId} · 打开标签定义
                </button>
              </div>
              <button type="button" className="hf-btn is-sm is-danger" onClick={() => setPlantKind('bug')}>
                + 报虫
              </button>
            </div>

            <div className="hf-plot-grid">
              {state.bugs.map((bug) => {
                const art = cropArtFor(bug)
                const isBusy = bug.busy || busyKey === `fix:${bug.path}` || busyKey === `verify:${bug.path}`
                return (
                  <article
                    key={bug.stampId}
                    className={`hf-plot is-bug${bug.fused ? ' is-fused' : ''}${bug.stage === 'done' ? ' is-done' : ''}`}
                  >
                    <div className="hf-plot-top">
                      <button
                        type="button"
                        className="hf-plot-title-btn"
                        title={`在工作台打开 ${bug.path}`}
                        onClick={() => revealRecordInWorkbench(bug.collection, bug.recordId)}
                      >
                        {bug.title}
                      </button>
                      <div
                        className={`hf-art-badge${bug.stage !== 'done' ? ' is-wiggle' : ''}${isBusy ? ' is-busy' : ''}`}
                        title={art.label}
                      >
                        {art.emoji}
                      </div>
                    </div>

                    <div className="hf-meta-row">
                      <span className={`hf-chip-mini${bug.severity === 'P0' ? ' is-p0' : bug.severity === 'P1' ? ' is-p1' : ''}`}>
                        {bug.severity || 'P1'}
                      </span>
                      <span className="hf-chip-mini">{bug.status}</span>
                      <span className="hf-chip-mini">{bug.table}</span>
                      {bug.retries > 0 ? (
                        <span className={`hf-chip-mini${bug.fused ? ' is-p0' : ''}`}>
                          重试 {bug.retries}/{state.config.safety.maxRetries}
                        </span>
                      ) : null}
                      {isBusy ? <span className="hf-chip-mini is-busy">运行中</span> : null}
                    </div>

                    <div className="hf-progress is-bug">
                      <i style={{ width: `${Math.round(bug.progress * 100)}%` }} />
                    </div>

                    {bug.failureSummary ? <div className="hf-summary-line">{bug.failureSummary}</div> : null}

                    <div className="hf-plot-foot">
                      {bug.fused ? (
                        <button
                          type="button"
                          className="hf-btn is-sm is-danger"
                          disabled={busyKey === `reset:${bug.path}`}
                          onClick={() => void handleDispatch(`reset:${bug.path}`, { action: 'reset-fuse', targetPath: bug.path })}
                        >
                          🔓 解除熔断
                        </button>
                      ) : bug.stage === 'todo' || bug.stage === 'active' ? (
                        <button
                          type="button"
                          className="hf-btn is-sm is-primary"
                          disabled={isBusy}
                          onClick={() => void handleDispatch(`fix:${bug.path}`, { action: 'fix', targetPath: bug.path })}
                        >
                          🪓 派农夫除虫
                        </button>
                      ) : bug.stage === 'verifying' ? (
                        <button
                          type="button"
                          className="hf-btn is-sm is-info"
                          disabled={isBusy}
                          onClick={() => void handleDispatch(`verify:${bug.path}`, { action: 'verify', targetPath: bug.path })}
                        >
                          💧 浇水验收
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="hf-btn is-sm"
                          disabled={busyKey === `harvest:${bug.path}`}
                          onClick={() => void handleDispatch(`harvest:${bug.path}`, { action: 'harvest', targetPath: bug.path })}
                        >
                          🌾 收获复盘
                        </button>
                      )}

                      {bug.stage === 'active' ? (
                        <button
                          type="button"
                          className="hf-btn is-sm"
                          onClick={() => void handleQuickStatus(bug, state.config.tags.bugStates.verifying)}
                        >
                          标待验收
                        </button>
                      ) : null}

                      {bug.sessionId ? (
                        <button
                          type="button"
                          className="hf-btn is-sm"
                          onClick={() => openAgentSession(bug.sessionId!)}
                        >
                          🤖 看会话
                        </button>
                      ) : null}
                    </div>
                  </article>
                )
              })}

              <button type="button" className="hf-plot is-empty" onClick={() => setPlantKind('bug')}>
                <span style={{ fontSize: 20 }}>🐛</span>
                <span>报一条新 BUG / 引入已有页面</span>
              </button>
            </div>
          </section>
        ) : null}

        {/* 🌱 作物田 */}
        {filterSection === 'all' || filterSection === 'issue' ? (
          <section className="hf-section">
            <div className="hf-section-head">
              <div className="hf-section-title">
                <span>🌱 作物田</span>
                <button
                  type="button"
                  className="hf-tag-link"
                  onClick={() => revealRecordInWorkbench('/tags', state.config.tags.issueTagId)}
                >
                  #{state.config.tags.issueTagId} · 打开标签定义
                </button>
              </div>
              <button type="button" className="hf-btn is-sm is-primary" onClick={() => setPlantKind('issue')}>
                + 播种 Issue
              </button>
            </div>

            <div className="hf-plot-grid">
              {state.issues.map((issue) => {
                const art = cropArtFor(issue)
                const isBusy = issue.busy || busyKey === `fix:${issue.path}` || busyKey === `verify:${issue.path}`
                return (
                  <article
                    key={issue.stampId}
                    className={`hf-plot${issue.stage === 'done' ? ' is-done' : ''}`}
                  >
                    <div className="hf-plot-top">
                      <button
                        type="button"
                        className="hf-plot-title-btn"
                        title={`在工作台打开 ${issue.path}`}
                        onClick={() => revealRecordInWorkbench(issue.collection, issue.recordId)}
                      >
                        {issue.title}
                      </button>
                      <div
                        className={`hf-art-badge${issue.stage === 'done' ? ' is-bob' : ''}${isBusy ? ' is-busy' : ''}`}
                        title={art.label}
                      >
                        {art.emoji}
                      </div>
                    </div>

                    <div className="hf-meta-row">
                      <span className={`hf-chip-mini${issue.priority === '高' ? ' is-p1' : ''}`}>
                        {issue.priority || '中'}优先
                      </span>
                      <span className="hf-chip-mini">{issue.status}</span>
                      <span className="hf-chip-mini">{issue.table}</span>
                      {issue.assignee ? <span className="hf-chip-mini">🧑‍🌾 {issue.assignee}</span> : null}
                    </div>

                    <div className="hf-progress">
                      <i style={{ width: `${Math.round(issue.progress * 100)}%` }} />
                    </div>

                    <div className="hf-plot-foot">
                      {issue.stage === 'todo' || issue.stage === 'active' ? (
                        <button
                          type="button"
                          className="hf-btn is-sm is-primary"
                          disabled={isBusy}
                          onClick={() => void handleDispatch(`fix:${issue.path}`, { action: 'fix', targetPath: issue.path })}
                        >
                          🪓 派农夫推进
                        </button>
                      ) : issue.stage === 'verifying' ? (
                        <button
                          type="button"
                          className="hf-btn is-sm is-info"
                          disabled={isBusy}
                          onClick={() => void handleDispatch(`verify:${issue.path}`, { action: 'verify', targetPath: issue.path })}
                        >
                          💧 浇水验收
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="hf-btn is-sm is-primary"
                          disabled={busyKey === `harvest:${issue.path}`}
                          onClick={() => void handleDispatch(`harvest:${issue.path}`, { action: 'harvest', targetPath: issue.path })}
                        >
                          🌾 收获沉淀
                        </button>
                      )}

                      {issue.sessionId ? (
                        <button
                          type="button"
                          className="hf-btn is-sm"
                          onClick={() => openAgentSession(issue.sessionId!)}
                        >
                          🤖 看会话
                        </button>
                      ) : null}
                    </div>
                  </article>
                )
              })}

              <button type="button" className="hf-plot is-empty" onClick={() => setPlantKind('issue')}>
                <span style={{ fontSize: 20 }}>🌱</span>
                <span>播一颗 Issue 种子 / 贴标已有页面</span>
              </button>
            </div>
          </section>
        ) : null}

        {/* 💧 性能水井区 */}
        {filterSection === 'all' || filterSection === 'perf' ? (
          <section className="hf-section">
            <div className="hf-section-head">
              <div className="hf-section-title">
                <span>💧 性能水井（真实命令采样，超阈值自动生虫）</span>
                <button
                  type="button"
                  className="hf-tag-link"
                  onClick={() => revealRecordInWorkbench('/tags', state.config.tags.perfTagId)}
                >
                  #{state.config.tags.perfTagId} · 打开标签定义
                </button>
              </div>
              <button type="button" className="hf-btn is-sm is-info" onClick={() => setPlantKind('perf')}>
                + 建水井
              </button>
            </div>

            <div className="hf-plot-grid">
              {state.perfs.map((perf) => {
                const art = cropArtFor(perf)
                const running = perf.busy || busyKey === `perf:${perf.path}`
                const snap = perf.perf
                const pct =
                  snap?.latest != null && snap.threshold && snap.threshold > 0
                    ? Math.min(100, Math.round((snap.latest / snap.threshold) * 100))
                    : snap?.passed === true
                      ? 100
                      : 30
                return (
                  <article key={perf.stampId} className="hf-plot is-perf">
                    <div className="hf-plot-top">
                      <button
                        type="button"
                        className="hf-plot-title-btn"
                        title={`在工作台打开 ${perf.path}`}
                        onClick={() => revealRecordInWorkbench(perf.collection, perf.recordId)}
                      >
                        {perf.title}
                      </button>
                      <div className={`hf-art-badge${running ? ' is-busy' : ''}`} title={art.label}>
                        {art.emoji}
                      </div>
                    </div>

                    <div className="hf-meta-row">
                      <span className={`hf-chip-mini${snap?.passed === true ? ' is-ok' : snap?.passed === false ? ' is-p0' : ''}`}>
                        {snap?.metric || '耗时(ms)'}: {snap?.latest != null ? snap.latest : '—'}
                      </span>
                      {snap?.threshold != null ? (
                        <span className="hf-chip-mini">阈值 ≤ {snap.threshold}</span>
                      ) : null}
                      <span className="hf-chip-mini">{fmtTime(snap?.lastRunAt)}</span>
                    </div>

                    <div className={`hf-progress ${snap?.passed === false ? 'is-perf-bad' : 'is-perf'}`}>
                      <i style={{ width: `${pct}%` }} />
                    </div>

                    {snap?.command ? (
                      <div className="hf-summary-line">
                        <code>{snap.command}</code>
                      </div>
                    ) : (
                      <div className="hf-summary-line">未配置命令（点击标题在页面标签里填写「命令或目标」）</div>
                    )}

                    <div className="hf-plot-foot">
                      <button
                        type="button"
                        className="hf-btn is-sm is-info"
                        disabled={running || !snap?.command}
                        onClick={() =>
                          void handleDispatch(`perf:${perf.path}`, {
                            action: 'run-perf',
                            targetPath: perf.path,
                            spawnBugOnFail: true,
                          })
                        }
                      >
                        {running ? '采样中…' : '💧 浇水实测'}
                      </button>
                      <button
                        type="button"
                        className="hf-btn is-sm"
                        onClick={() => revealRecordInWorkbench(perf.collection, perf.recordId)}
                      >
                        打开详情
                      </button>
                    </div>
                  </article>
                )
              })}

              <button type="button" className="hf-plot is-empty" onClick={() => setPlantKind('perf')}>
                <span style={{ fontSize: 20 }}>💧</span>
                <span>新增性能测试 / 质检水井</span>
              </button>
            </div>
          </section>
        ) : null}

        {/* 农夫营地 & 农具棚 */}
        <div className="hf-two-col">
          <div className="hf-panel-box">
            <div className="hf-section-head">
              <div className="hf-section-title">🧑‍🌾 农夫营地（{stats.boundFarmers}/4 已绑定）</div>
              <button type="button" className="hf-btn is-sm" onClick={() => setConfigOpen(true)}>
                分配岗位
              </button>
            </div>
            {ROLES.map((role) => {
              const meta = FARMER_ROLE_META[role]
              const binding = state.config.farmers[role]
              const agent = state.agents.find((a) => a.id === binding.agentId)
              return (
                <div key={role} className="hf-farmer-row">
                  <div>
                    <strong>
                      {meta.emoji} {meta.label}
                    </strong>{' '}
                    <span className="hf-muted">
                      {agent ? `${agent.emoji ? `${agent.emoji} ` : ''}${agent.title}` : '未绑定 Agent'}
                    </span>
                  </div>
                  <div className="hf-actions">
                    {agent?.busy ? <span className="hf-chip-mini is-busy">干活中</span> : null}
                    {agent ? (
                      <button
                        type="button"
                        className="hf-btn is-sm"
                        onClick={() => openAgentSession(agent.id)}
                      >
                        打开会话
                      </button>
                    ) : (
                      <button type="button" className="hf-btn is-sm" onClick={() => setConfigOpen(true)}>
                        去绑定
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          <div className="hf-panel-box">
            <div className="hf-section-head">
              <div className="hf-section-title">🧰 农具棚（联动已有插件）</div>
              <button
                type="button"
                className="hf-btn is-sm"
                onClick={() => revealCollectionInWorkbench('/plugins')}
              >
                全部插件
              </button>
            </div>
            <div className="hf-tool-grid">
              {linkedPlugins.length === 0 ? (
                <span className="hf-muted">可在「⚙️ 配置」中勾选要快捷联动的插件</span>
              ) : (
                linkedPlugins.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="hf-btn is-sm"
                    title={p.running && p.tabId ? `在工作台打开 ${p.name}` : `在 /plugins 查看 ${p.name}`}
                    onClick={() => openToolPlugin(p)}
                  >
                    <span>{p.running ? '🟢' : '⚪'}</span>
                    <span>{p.name}</span>
                  </button>
                ))
              )}
            </div>

            <div className="hf-section-head" style={{ marginTop: 6 }}>
              <div className="hf-section-title">📜 循环日志</div>
              <span className="hf-muted">{state.logs.length} 条</span>
            </div>
            <div className="hf-log-list">
              {state.logs.length === 0 ? (
                <div className="hf-muted">暂无循环日志，点击「巡检」「浇水」或「派农夫」即可启动</div>
              ) : (
                state.logs.slice(0, 16).map((log) => (
                  <div key={log.id} className={`hf-log-row is-${log.tone}`}>
                    <span>
                      <span className="hf-muted" style={{ marginRight: 6 }}>
                        {fmtTime(log.at)}
                      </span>
                      {log.text}
                    </span>
                    <div className="hf-actions">
                      {log.targetPath ? (
                        <button
                          type="button"
                          className="hf-tag-link"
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
                          看记录
                        </button>
                      ) : null}
                      {log.sessionId ? (
                        <button
                          type="button"
                          className="hf-tag-link"
                          onClick={() => openAgentSession(log.sessionId!)}
                        >
                          看会话
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>

      {plantKind ? (
        <PlantModal
          initialKind={plantKind}
          collections={state.collections}
          onClose={() => setPlantKind(null)}
          onPlanted={(msg) => {
            showToast(msg)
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
          onClose={() => setConfigOpen(false)}
          onSaved={(msg) => {
            showToast(msg)
            void refresh(false)
          }}
        />
      ) : null}
    </div>
  )
}
