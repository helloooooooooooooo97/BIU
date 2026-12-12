import { ensureStyleTag } from '@biu/biu-ui/style-tag'

export const E2E_PRO_STYLE_ID = 'biu-diag-e2e-pro-style'

const E2E_PRO_CSS = `
.biu-e2e-pro-root{display:flex;flex-direction:column;gap:8px;min-width:0;min-height:0;flex:1;outline:none}

/* DevTools Recording Toolbar Strip */
.biu-e2e-rec-strip{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 10px;border-radius:9px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-subtle)}
.biu-e2e-rec-group{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.biu-e2e-rec-dot{width:8px;height:8px;border-radius:999px;background:var(--biu-color-danger,#ef4444);flex:none;box-shadow:0 0 0 2px color-mix(in srgb,var(--biu-color-danger,#ef4444) 24%,transparent);animation:biu-e2e-pulse 1.6s ease-in-out infinite}
.biu-e2e-rec-dot.is-paused{background:var(--biu-color-warning,#d97706);box-shadow:none;animation:none}
@keyframes biu-e2e-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.86)}}

.biu-diag-btn.is-rec-live{border-color:color-mix(in srgb,var(--biu-color-danger,#ef4444) 36%,var(--biu-color-border));background:color-mix(in srgb,var(--biu-color-danger,#ef4444) 8%,var(--biu-color-bg));color:var(--biu-color-text)}
.biu-diag-btn.is-rec-paused{border-color:color-mix(in srgb,var(--biu-color-warning,#d97706) 48%,var(--biu-color-border));background:color-mix(in srgb,var(--biu-color-warning,#d97706) 14%,var(--biu-color-bg));color:var(--biu-color-warning,#d97706);font-weight:600}
.biu-diag-btn.is-toggled{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600}

.biu-e2e-sql-pill{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-size:11px;max-width:440px}
.biu-e2e-sql-pill-text{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.biu-e2e-sql-pill-clear{display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;color:inherit;cursor:pointer;padding:0 2px;font-weight:700;font-size:12px;line-height:1}

/* Route Health Matrix */
.biu-e2e-matrix-card{display:flex;flex-direction:column;gap:6px;padding:9px 11px;border-radius:10px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-surface,var(--biu-color-bg))}
.biu-e2e-matrix-row{cursor:pointer;transition:background-color .1s ease}
.biu-e2e-matrix-row.is-active{background:var(--biu-color-emphasis-muted)!important}
.biu-e2e-matrix-p95-cell{display:flex;align-items:center;justify-content:flex-end;gap:8px;min-width:120px}
.biu-e2e-matrix-heat{width:54px;height:6px;border-radius:999px;background:var(--biu-color-bg-muted);overflow:hidden;flex:none}
.biu-e2e-matrix-heat-fill{height:100%;border-radius:999px;background:var(--biu-color-ok,#16a34a)}
.biu-e2e-matrix-heat-fill.is-warn{background:var(--biu-color-warning,#d97706)}
.biu-e2e-matrix-heat-fill.is-danger{background:var(--biu-color-danger,#ef4444)}

/* High-Density Resizable 3-Pane IDE Workspace */
.biu-diag-e2e-split.is-pro{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;align-items:stretch;min-width:0;min-height:0;flex:1}
@media (min-width:920px){
  .biu-diag-e2e-split.is-pro{grid-template-columns:var(--biu-e2e-left-w,310px) 8px minmax(0,1fr);gap:0}
  .biu-diag-e2e-split.is-pro.has-inspector{grid-template-columns:var(--biu-e2e-left-w,310px) 8px minmax(0,1fr)}
}
@media (min-width:1280px){
  .biu-diag-e2e-split.is-pro.has-inspector{grid-template-columns:var(--biu-e2e-left-w,310px) 8px minmax(0,1fr) minmax(310px,360px)}
}
@container (min-width:740px) and (max-width:1119px){
  .biu-diag-e2e-split.is-pro,.biu-diag-e2e-split.is-pro.has-inspector{grid-template-columns:var(--biu-e2e-left-w,300px) 8px minmax(0,1fr);gap:0}
  .biu-diag-e2e-split.is-pro.has-inspector > .biu-e2e-inspector-drawer{grid-column:1 / -1;margin-top:8px;margin-left:0}
}
@container (min-width:1120px){
  .biu-diag-e2e-split.is-pro{grid-template-columns:var(--biu-e2e-left-w,310px) 8px minmax(0,1fr);gap:0}
  .biu-diag-e2e-split.is-pro.has-inspector{grid-template-columns:var(--biu-e2e-left-w,310px) 8px minmax(0,1fr) minmax(310px,360px);gap:0}
  .biu-diag-e2e-split.is-pro.has-inspector > .biu-e2e-inspector-drawer{grid-column:auto;margin-top:0;margin-left:8px}
}
@container (max-width:739px){
  .biu-diag-e2e-split.is-pro,.biu-diag-e2e-split.is-pro.has-inspector{grid-template-columns:minmax(0,1fr);gap:8px}
  .biu-e2e-splitter{display:none!important}
  .biu-e2e-inspector-drawer{margin-left:0!important}
}

.biu-e2e-splitter{display:flex;align-items:center;justify-content:center;width:8px;cursor:col-resize;user-select:none;touch-action:none;position:relative}
.biu-e2e-splitter::after{content:'';width:2px;height:36px;border-radius:999px;background:var(--biu-color-border-strong);transition:background-color .12s ease,height .12s ease}
.biu-e2e-splitter:hover::after,.biu-e2e-splitter.is-dragging::after{background:var(--biu-color-emphasis);height:64px}

.biu-e2e-left-pane{display:flex;flex-direction:column;gap:6px;min-width:0;min-height:0;max-height:740px}
.biu-e2e-center-pane{display:flex;flex-direction:column;gap:8px;min-width:0;min-height:0;overflow:hidden}
.biu-e2e-inspector-drawer{display:flex;flex-direction:column;gap:8px;min-width:0;min-height:0;max-height:740px;overflow-y:auto;margin-left:8px;padding:10px 12px;border-radius:10px;border:var(--biu-stroke-width) solid var(--biu-color-border-strong);background:var(--biu-color-bg-subtle)}

/* Mini Phase Breakdown Sparkbar */
.biu-e2e-mini-breakdown{display:flex;width:100%;height:4px;border-radius:999px;overflow:hidden;background:var(--biu-color-bg-muted);gap:1px}
.biu-e2e-mini-seg{height:100%;min-width:2px}
.biu-e2e-mini-seg.is-wait{background:var(--biu-color-ink-gray,#94a3b8)}
.biu-e2e-mini-seg.is-auth{background:var(--biu-color-ink-purple,#8b5cf6)}
.biu-e2e-mini-seg.is-sql{background:var(--biu-color-warning,#d97706)}
.biu-e2e-mini-seg.is-llm-mcp{background:#ec4899}
.biu-e2e-mini-seg.is-outbound{background:var(--biu-color-emphasis,#2563eb)}

/* Sticky Interactive Ruler, Brush Zoom & Crosshair */
.biu-e2e-gantt-scroll{position:relative;display:flex;flex-direction:column;gap:8px;min-width:0;overflow-y:auto;max-height:660px;padding-right:2px}
.biu-diag-gantt-ruler.is-interactive{position:sticky;top:0;z-index:5;cursor:crosshair;user-select:none;touch-action:none;background:color-mix(in srgb,var(--biu-color-bg-subtle) 94%,var(--biu-color-bg));backdrop-filter:blur(6px)}
.biu-e2e-ruler-track{position:relative;display:flex;align-items:center;justify-content:space-between;width:100%;height:20px}
.biu-e2e-brush-overlay{position:absolute;top:0;bottom:0;background:color-mix(in srgb,var(--biu-color-emphasis) 22%,transparent);border-left:1.5px solid var(--biu-color-emphasis);border-right:1.5px solid var(--biu-color-emphasis);border-radius:3px;pointer-events:none}

.biu-e2e-crosshair-overlay{position:absolute;top:0;bottom:0;left:0;right:0;pointer-events:none;z-index:4;display:grid;grid-template-columns:minmax(150px,220px) minmax(0,1fr);gap:8px;padding:0 8px}
.biu-e2e-crosshair-track{position:relative;width:100%;height:100%}
.biu-e2e-crosshair-line{position:absolute;top:0;bottom:0;width:1px;background:color-mix(in srgb,var(--biu-color-emphasis) 75%,transparent);pointer-events:none}
.biu-e2e-crosshair-pill{position:absolute;top:2px;transform:translateX(-50%);padding:1px 5px;border-radius:4px;background:var(--biu-color-emphasis);color:#fff;font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:10px;font-weight:600;white-space:nowrap;box-shadow:var(--biu-shadow-sm)}

.biu-e2e-hover-tooltip{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:5px 9px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-emphasis-border);background:color-mix(in srgb,var(--biu-color-bg) 96%,var(--biu-color-emphasis));font-size:11px;font-variant-numeric:tabular-nums}

/* Critical Path Highlighting & Dimming */
.biu-diag-gantt-bar.is-critical{outline:2px solid var(--biu-color-warning,#f59e0b);outline-offset:1px;box-shadow:0 0 0 3px color-mix(in srgb,var(--biu-color-warning,#f59e0b) 22%,transparent);z-index:1}
.biu-diag-gantt-row.is-dimmed{opacity:.48;transition:opacity .14s ease}
.biu-diag-gantt-row.is-dimmed:hover{opacity:.88}

/* Inspector Timing Share Bar & SQL Drawer */
.biu-e2e-share-bar{width:100%;height:5px;border-radius:999px;background:var(--biu-color-bg-muted);overflow:hidden}
.biu-e2e-share-fill{height:100%;border-radius:999px;background:var(--biu-color-emphasis)}
.biu-e2e-sql-card{display:flex;flex-direction:column;gap:7px;padding:8px 9px;border-radius:8px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg)}
`

export function ensureE2eProStyles(): void {
  ensureStyleTag(E2E_PRO_STYLE_ID, E2E_PRO_CSS)
}
