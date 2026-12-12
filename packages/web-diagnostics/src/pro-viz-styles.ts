import { ensureStyleTag } from '@biu/biu-ui/style-tag'

export const PRO_VIZ_STYLE_ID = 'biu-diag-viz-pro-style'

const PRO_VIZ_CSS = `
/* --- Multi-Chart Crosshair, Data Dots, Floating Tooltip & Anomaly Pins --- */
.biu-diag-chart-box.is-synced-hover{border-color:color-mix(in srgb,var(--biu-color-emphasis) 42%,var(--biu-color-border))}
.biu-viz-chart-tooltip{position:absolute;top:6px;z-index:4;pointer-events:none;min-width:168px;max-width:250px;padding:6px 8px;border-radius:7px;background:color-mix(in srgb,var(--biu-color-bg) 92%,transparent);backdrop-filter:blur(6px);border:var(--biu-stroke-width) solid var(--biu-color-border-strong);box-shadow:0 4px 14px rgba(0,0,0,.14);display:flex;flex-direction:column;gap:4px;font-size:10.5px;line-height:1.35;font-variant-numeric:tabular-nums}
.biu-viz-chart-tooltip.is-right{right:8px}
.biu-viz-chart-tooltip.is-left{left:40px}
.biu-viz-tooltip-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding-bottom:3px;border-bottom:var(--biu-stroke-width) solid var(--biu-color-border);font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-weight:600;color:var(--biu-color-text)}
.biu-viz-tooltip-idx{font-size:9.5px;font-weight:500;color:var(--biu-color-text-subtle)}
.biu-viz-tooltip-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.biu-viz-tooltip-series{display:inline-flex;align-items:center;gap:4px;color:var(--biu-color-text-muted);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.biu-viz-tooltip-vals{display:inline-flex;align-items:center;gap:5px;font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);white-space:nowrap}
.biu-viz-tooltip-delta{font-size:9.5px;color:var(--biu-color-text-subtle)}
.biu-viz-tooltip-delta.is-up{color:var(--biu-color-warning)}
.biu-viz-tooltip-delta.is-down{color:var(--biu-color-ok)}
.biu-viz-tooltip-pins{display:flex;flex-direction:column;gap:2px;padding-top:3px;border-top:var(--biu-stroke-width) solid var(--biu-color-border)}
.biu-viz-tooltip-pin{display:flex;align-items:center;gap:4px;font-size:10px;color:var(--biu-color-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.biu-viz-tooltip-pin.is-stall,.biu-viz-tooltip-pin.is-error{color:var(--biu-color-danger);font-weight:600}
.biu-viz-tooltip-pin.is-warn{color:var(--biu-color-warning);font-weight:600}

.biu-viz-pin-overlay{position:absolute;inset:0;pointer-events:none}
.biu-viz-pin-btn{position:absolute;top:1px;transform:translateX(-50%);pointer-events:auto;width:14px;height:14px;padding:0;border:0;background:transparent;cursor:pointer;display:inline-flex;align-items:flex-start;justify-content:center;color:var(--biu-color-danger);transition:transform .12s ease}
.biu-viz-pin-btn.is-warn{color:var(--biu-color-warning)}
.biu-viz-pin-btn:hover{transform:translateX(-50%) scale(1.2)}
.biu-viz-pin-btn:focus-visible{outline:2px solid var(--biu-color-emphasis-border);border-radius:3px}

.biu-viz-charts-syncbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;min-height:22px}

/* --- Interactive V8 CPU Icicle Flamegraph & Hotspots --- */
.biu-viz-cpu-shell{display:flex;flex-direction:column;gap:10px;min-width:0}
.biu-viz-cpu-legend{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--biu-color-text-muted)}
.biu-viz-cpu-swatch{width:10px;height:10px;border-radius:3px;flex:none;border:1px solid rgba(0,0,0,.12)}
.biu-viz-cpu-swatch.is-app{background:#e86a42}
.biu-viz-cpu-swatch.is-deps{background:#6366f1}
.biu-viz-cpu-swatch.is-node{background:#0d9488}
.biu-viz-cpu-swatch.is-idle{background:color-mix(in srgb,var(--biu-color-text-subtle) 28%,var(--biu-color-bg-muted))}

.biu-viz-cpu-detail-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:7px 10px;border-radius:8px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-subtle);font-size:11.5px;min-height:34px;font-variant-numeric:tabular-nums}
.biu-viz-cpu-detail-main{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
.biu-viz-cpu-detail-fn{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-weight:600;font-size:11.5px;color:var(--biu-color-text);word-break:break-all}
.biu-viz-cpu-detail-loc{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px;color:var(--biu-color-text-subtle);word-break:break-all}
.biu-viz-cpu-detail-metrics{display:inline-flex;align-items:center;gap:10px;flex-wrap:wrap;font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px}

.biu-viz-flame-stage{position:relative;border-radius:10px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg);padding:8px;overflow-x:hidden;overflow-y:auto;max-height:420px;display:flex;flex-direction:column;gap:2px;user-select:none}
.biu-viz-flame-row{position:relative;width:100%;height:21px;flex:none}
.biu-viz-flame-row.is-ancestor{opacity:.78}
.biu-viz-flame-bar{position:absolute;top:0;bottom:0;box-sizing:border-box;padding:0 5px;border-radius:3px;border:1px solid rgba(255,255,255,.16);display:flex;align-items:center;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:10.5px;font-weight:500;line-height:19px;cursor:pointer;text-align:left;transition:filter .08s ease,opacity .1s ease}
.biu-viz-flame-bar:hover{filter:brightness(1.08);z-index:2}
.biu-viz-flame-bar:focus-visible{outline:2px solid var(--biu-color-emphasis-border);z-index:3}
.biu-viz-flame-bar.is-app{background:linear-gradient(180deg,#ea6c45,#d95832);color:#fff}
.biu-viz-flame-bar.is-deps{background:linear-gradient(180deg,#686bf2,#5254d8);color:#fff}
.biu-viz-flame-bar.is-node{background:linear-gradient(180deg,#12998c,#0d7e73);color:#fff}
.biu-viz-flame-bar.is-idle{background:color-mix(in srgb,var(--biu-color-text-subtle) 20%,var(--biu-color-bg-subtle));color:var(--biu-color-text-muted);border-color:var(--biu-color-border)}
.biu-viz-flame-bar.is-ancestor-crumb{background:color-mix(in srgb,var(--biu-color-emphasis) 14%,var(--biu-color-bg-subtle));color:var(--biu-color-text);border-color:var(--biu-color-emphasis-border);font-weight:600}
.biu-viz-flame-bar.is-dimmed{opacity:.26}
.biu-viz-flame-bar.is-match{box-shadow:inset 0 0 0 1.5px #fbbf24,0 0 0 1px rgba(251,191,36,.45);z-index:2}
.biu-viz-flame-bar.is-selected{box-shadow:inset 0 0 0 2px #fff,0 0 0 1.5px var(--biu-color-emphasis);z-index:3}
.biu-viz-flame-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;pointer-events:none}

.biu-viz-hotspot-row{cursor:pointer}
.biu-viz-hotspot-row.is-selected{background:var(--biu-color-emphasis-muted)!important}
.biu-viz-hotspot-fn{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.biu-viz-share-wrap{display:flex;align-items:center;gap:6px;min-width:110px}
.biu-viz-share-track{flex:1;height:6px;border-radius:999px;background:var(--biu-color-bg-muted);overflow:hidden;min-width:56px}
.biu-viz-share-fill{height:100%;border-radius:999px;background:var(--biu-color-emphasis);transition:width .16s ease}
.biu-viz-share-fill.is-app{background:#e86a42}
.biu-viz-share-fill.is-deps{background:#6366f1}
.biu-viz-share-fill.is-node{background:#0d9488}
.biu-viz-share-fill.is-idle{background:var(--biu-color-text-subtle)}

/* --- Upgraded Slow / Hot SQL Explorer --- */
.biu-viz-sql-col{display:flex;flex-direction:column;gap:6px;min-width:260px;max-width:560px}
.biu-viz-sql-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.biu-viz-sql-actions{display:inline-flex;align-items:center;gap:4px;flex:none;flex-wrap:wrap}
.biu-viz-sql-share-row{display:flex;align-items:center;gap:8px;font-size:10.5px;color:var(--biu-color-text-subtle);font-variant-numeric:tabular-nums}
.biu-viz-sql-share-bar{flex:1;max-width:180px;height:5px;border-radius:999px;background:var(--biu-color-bg-muted);overflow:hidden}
.biu-viz-sql-share-fill{height:100%;border-radius:999px;background:linear-gradient(90deg,var(--biu-color-warning),var(--biu-color-danger))}
`

export function ensureProVizStyle(): void {
  ensureStyleTag(PRO_VIZ_STYLE_ID, PRO_VIZ_CSS)
}
