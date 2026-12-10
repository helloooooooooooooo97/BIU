import { ensureStyleTag } from '@biu/biu-ui/style-tag'

const STYLE_ID = 'biu-settings-diagnostics-style'

const STYLE_CSS = `
.biu-diag-root{display:flex;flex-direction:column;gap:14px;color:var(--biu-color-text);font-size:12.5px;line-height:1.45;min-width:0}
.biu-diag-head{display:flex;flex-direction:column;gap:10px;padding-bottom:12px;border-bottom:var(--biu-stroke-width) solid var(--biu-color-border-strong)}
.biu-diag-head-top{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}
.biu-diag-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.biu-diag-health{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:600;border:var(--biu-stroke-width) solid transparent}
.biu-diag-health-dot{width:7px;height:7px;border-radius:999px;background:currentColor;flex:none}
.biu-diag-health.is-ok{color:var(--biu-color-ok);background:color-mix(in srgb,var(--biu-color-ok) 13%,transparent);border-color:color-mix(in srgb,var(--biu-color-ok) 32%,transparent)}
.biu-diag-health.is-warn{color:var(--biu-color-warning);background:color-mix(in srgb,var(--biu-color-warning) 14%,transparent);border-color:color-mix(in srgb,var(--biu-color-warning) 36%,transparent)}
.biu-diag-health.is-danger{color:var(--biu-color-danger);background:color-mix(in srgb,var(--biu-color-danger) 14%,transparent);border-color:color-mix(in srgb,var(--biu-color-danger) 36%,transparent)}

.biu-diag-runtime-badges{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.biu-diag-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;color:var(--biu-color-text-muted);background:var(--biu-color-bg-subtle);border:var(--biu-stroke-width) solid var(--biu-color-border);font-variant-numeric:tabular-nums}
.biu-diag-pill-label{color:var(--biu-color-text-subtle)}
.biu-diag-pill-val{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);color:var(--biu-color-text);font-weight:500}

.biu-diag-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.biu-diag-controls{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.biu-diag-seg{display:inline-flex;align-items:center;padding:2px;border-radius:8px;background:var(--biu-color-bg-subtle);border:var(--biu-stroke-width) solid var(--biu-color-border);gap:2px}
.biu-diag-seg-btn{padding:3px 8px;border-radius:6px;border:0;background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:11.5px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.biu-diag-seg-btn:hover{color:var(--biu-color-text)}
.biu-diag-seg-btn.is-active{background:var(--biu-color-bg);color:var(--biu-color-text);font-weight:600;box-shadow:var(--biu-shadow-sm)}
.biu-diag-select-label{font-size:11.5px;color:var(--biu-color-text-subtle);margin-right:2px}

.biu-diag-btn{display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-surface,transparent);color:var(--biu-color-text);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,border-color .12s ease}
.biu-diag-btn:hover:not(:disabled){background:var(--biu-color-bg-hover)}
.biu-diag-btn.is-primary{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600}
.biu-diag-btn.is-danger{border-color:color-mix(in srgb,var(--biu-color-danger) 42%,transparent);color:var(--biu-color-danger)}
.biu-diag-btn.is-danger:hover:not(:disabled){background:color-mix(in srgb,var(--biu-color-danger) 10%,transparent)}
.biu-diag-btn:disabled{opacity:.48;cursor:not-allowed}
.biu-diag-btn svg{width:13px;height:13px;flex:none}
.biu-diag-spin{animation:biu-diag-rotate 1s linear infinite}
@keyframes biu-diag-rotate{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}

.biu-diag-banner{display:flex;flex-direction:column;gap:4px;padding:9px 11px;border-radius:9px;font-size:12px;border:var(--biu-stroke-width) solid var(--biu-color-border)}
.biu-diag-banner.is-warn{background:color-mix(in srgb,var(--biu-color-warning) 10%,transparent);border-color:color-mix(in srgb,var(--biu-color-warning) 35%,transparent);color:var(--biu-color-text)}
.biu-diag-banner.is-danger{background:color-mix(in srgb,var(--biu-color-danger) 10%,transparent);border-color:color-mix(in srgb,var(--biu-color-danger) 35%,transparent);color:var(--biu-color-danger)}
.biu-diag-banner.is-info{background:var(--biu-color-bg-subtle);border-color:var(--biu-color-emphasis-border);color:var(--biu-color-emphasis)}
.biu-diag-banner-title{display:flex;align-items:center;gap:6px;font-weight:600}
.biu-diag-banner-list{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:2px}

.biu-diag-tabs{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.biu-diag-tab{display:inline-flex;align-items:center;gap:5px;padding:5px 11px;border-radius:8px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:12px;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease}
.biu-diag-tab:hover{color:var(--biu-color-text);background:var(--biu-color-bg-hover-weak)}
.biu-diag-tab.is-active{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600}
.biu-diag-tab-count{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 5px;border-radius:999px;font-size:10.5px;background:var(--biu-color-bg-muted);color:var(--biu-color-text-muted);font-variant-numeric:tabular-nums}
.biu-diag-tab.is-active .biu-diag-tab-count{background:color-mix(in srgb,var(--biu-color-emphasis) 18%,transparent);color:var(--biu-color-emphasis)}

.biu-diag-section{display:flex;flex-direction:column;gap:10px;min-width:0}
.biu-diag-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.biu-diag-section-title{margin:0;font-size:13px;font-weight:600;color:var(--biu-color-text)}
.biu-diag-muted{color:var(--biu-color-text-subtle);font-size:11.5px}

.biu-diag-grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:10px}
.biu-diag-grid-4{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px}
.biu-diag-grid-5{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:8px}
.biu-diag-grid-3{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px}

.biu-diag-card{display:flex;flex-direction:column;gap:8px;padding:11px 12px;border-radius:10px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-subtle);min-width:0}
.biu-diag-card.is-flat{background:var(--biu-color-surface,transparent)}
.biu-diag-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.biu-diag-card-label{font-size:11.5px;font-weight:600;color:var(--biu-color-text-muted)}
.biu-diag-kpi-val{font-size:18px;font-weight:650;letter-spacing:-0.02em;color:var(--biu-color-text);font-variant-numeric:tabular-nums;line-height:1.2}
.biu-diag-kpi-val.is-ok{color:var(--biu-color-ok)}
.biu-diag-kpi-val.is-warn{color:var(--biu-color-warning)}
.biu-diag-kpi-val.is-danger{color:var(--biu-color-danger)}
.biu-diag-kpi-sub{display:flex;flex-wrap:wrap;gap:6px 10px;font-size:11px;color:var(--biu-color-text-subtle);font-variant-numeric:tabular-nums}
.biu-diag-kpi-sub strong{color:var(--biu-color-text);font-weight:600}

.biu-diag-chart-box{display:flex;flex-direction:column;gap:6px}
.biu-diag-chart-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;flex-wrap:wrap}
.biu-diag-chart-legend{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--biu-color-text-muted);font-variant-numeric:tabular-nums}
.biu-diag-chart-legend-item{display:inline-flex;align-items:center;gap:4px}
.biu-diag-swatch{width:8px;height:8px;border-radius:2px;flex:none}
.biu-diag-chart-stage{position:relative;height:112px;border-radius:8px;background:var(--biu-color-bg);border:var(--biu-stroke-width) solid var(--biu-color-border);overflow:hidden}
.biu-diag-chart-svg{display:block;width:100%;height:100%}
.biu-diag-chart-yaxis{position:absolute;top:4px;bottom:4px;left:6px;display:flex;flex-direction:column;justify-content:space-between;pointer-events:none;font-size:10px;color:var(--biu-color-text-subtle);font-variant-numeric:tabular-nums}
.biu-diag-chart-xaxis{display:flex;align-items:center;justify-content:space-between;font-size:10.5px;color:var(--biu-color-text-subtle);font-variant-numeric:tabular-nums}
.biu-diag-chart-empty{display:flex;align-items:center;justify-content:center;height:100%;font-size:11.5px;color:var(--biu-color-text-subtle)}

.biu-diag-table-wrap{width:100%;overflow-x:auto;border-radius:10px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-surface,transparent)}
.biu-diag-table{width:100%;border-collapse:collapse;font-size:11.5px;font-variant-numeric:tabular-nums}
.biu-diag-table th{padding:7px 9px;text-align:left;font-weight:600;font-size:11px;color:var(--biu-color-text-subtle);background:var(--biu-color-bg-subtle);border-bottom:var(--biu-stroke-width) solid var(--biu-color-border);white-space:nowrap}
.biu-diag-table th.is-num,.biu-diag-table td.is-num{text-align:right}
.biu-diag-table td{padding:7px 9px;border-bottom:var(--biu-stroke-width) solid var(--biu-color-border);vertical-align:middle}
.biu-diag-table tr:last-child td{border-bottom:0}
.biu-diag-table tbody tr:hover{background:var(--biu-color-bg-hover-weak)}
.biu-diag-th-btn{display:inline-flex;align-items:center;gap:3px;padding:0;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer}
.biu-diag-th-btn.is-active{color:var(--biu-color-emphasis)}

.biu-diag-code{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px;color:var(--biu-color-text);word-break:break-all}
.biu-diag-sql-cell{display:flex;align-items:flex-start;gap:6px;min-width:220px;max-width:420px}
.biu-diag-sql-text{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px;line-height:1.4;color:var(--biu-color-text);word-break:break-word}
.biu-diag-copy-btn{display:inline-flex;align-items:center;gap:3px;padding:2px 6px;border-radius:5px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg);color:var(--biu-color-text-muted);font:inherit;font-size:10.5px;cursor:pointer;flex:none}
.biu-diag-copy-btn:hover{background:var(--biu-color-bg-hover);color:var(--biu-color-text)}
.biu-diag-copy-btn.is-copied{border-color:color-mix(in srgb,var(--biu-color-ok) 45%,transparent);color:var(--biu-color-ok)}

.biu-diag-tag{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:999px;font-size:10.5px;font-weight:600;border:var(--biu-stroke-width) solid var(--biu-color-border);color:var(--biu-color-text-muted);white-space:nowrap}
.biu-diag-tag.is-ok{color:var(--biu-color-ok);border-color:color-mix(in srgb,var(--biu-color-ok) 35%,transparent);background:color-mix(in srgb,var(--biu-color-ok) 10%,transparent)}
.biu-diag-tag.is-warn{color:var(--biu-color-warning);border-color:color-mix(in srgb,var(--biu-color-warning) 35%,transparent);background:color-mix(in srgb,var(--biu-color-warning) 10%,transparent)}
.biu-diag-tag.is-danger{color:var(--biu-color-danger);border-color:color-mix(in srgb,var(--biu-color-danger) 35%,transparent);background:color-mix(in srgb,var(--biu-color-danger) 10%,transparent)}
.biu-diag-tag.is-accent{color:var(--biu-color-emphasis);border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted)}

.biu-diag-input{padding:5px 9px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-input,var(--biu-color-bg));color:var(--biu-color-text);font:inherit;font-size:12px;outline:none;min-width:180px}
.biu-diag-input:focus{border-color:var(--biu-color-emphasis-border)}

.biu-diag-trace-list{display:flex;flex-direction:column;gap:8px}
.biu-diag-trace-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-surface,transparent)}
.biu-diag-trace-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;cursor:pointer;background:transparent;border:0;padding:0;width:100%;text-align:left;color:inherit;font:inherit}
.biu-diag-trace-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.biu-diag-waterfall{display:flex;width:100%;height:10px;border-radius:999px;overflow:hidden;background:var(--biu-color-bg-muted)}
.biu-diag-wf-auth{background:var(--biu-color-ink-purple)}
.biu-diag-wf-sql{background:var(--biu-color-warning)}
.biu-diag-wf-outbound{background:var(--biu-color-emphasis)}
.biu-diag-wf-compress{background:var(--biu-color-ink-blue)}
.biu-diag-wf-other{background:var(--biu-color-ink-gray)}
.biu-diag-wf-legend{display:flex;align-items:center;gap:12px;flex-wrap:wrap;font-size:11px;color:var(--biu-color-text-muted);font-variant-numeric:tabular-nums}
.biu-diag-topsql-list{display:flex;flex-direction:column;gap:5px;padding-top:6px;border-top:var(--biu-stroke-width) solid var(--biu-color-border)}
.biu-diag-topsql-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:5px 7px;border-radius:7px;background:var(--biu-color-bg-subtle)}

.biu-diag-progress{width:100%;height:7px;border-radius:999px;overflow:hidden;background:var(--biu-color-bg-muted)}
.biu-diag-progress-fill{height:100%;border-radius:999px;background:var(--biu-color-emphasis);transition:width .2s ease}
.biu-diag-progress-fill.is-warn{background:var(--biu-color-warning)}
.biu-diag-progress-fill.is-danger{background:var(--biu-color-danger)}

.biu-diag-timeline{display:flex;flex-direction:column;gap:8px}
.biu-diag-stall-item{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:10px;border:var(--biu-stroke-width) solid var(--biu-color-border);border-left:3px solid var(--biu-color-warning);background:var(--biu-color-bg-subtle)}
.biu-diag-stall-item.is-critical{border-left-color:var(--biu-color-danger)}
.biu-diag-chips{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.biu-diag-chip{padding:1px 6px;border-radius:5px;background:var(--biu-color-bg);border:var(--biu-stroke-width) solid var(--biu-color-border);font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:10.5px;color:var(--biu-color-text-muted)}

.biu-diag-empty{padding:20px 12px;text-align:center;color:var(--biu-color-text-subtle);border:var(--biu-stroke-width) dashed var(--biu-color-border);border-radius:10px;font-size:12px}
.biu-diag-kv-list{display:flex;flex-direction:column;gap:5px}
.biu-diag-kv{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;font-variant-numeric:tabular-nums}
.biu-diag-kv-key{color:var(--biu-color-text-muted)}
.biu-diag-kv-val{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);color:var(--biu-color-text);font-weight:500}
.biu-diag-insights-list{display:flex;flex-direction:column;gap:7px}
.biu-diag-insight-item{display:flex;flex-direction:column;gap:4px;padding:9px 11px;border-radius:9px;border:var(--biu-stroke-width) solid var(--biu-color-border);border-left:3px solid var(--biu-color-emphasis);background:var(--biu-color-bg-subtle)}
.biu-diag-insight-item.is-warn{border-left-color:var(--biu-color-warning)}
.biu-diag-insight-item.is-critical{border-left-color:var(--biu-color-danger)}
.biu-diag-insight-head{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-weight:600;font-size:12px}
.biu-diag-insight-detail{font-size:11.5px;color:var(--biu-color-text-muted);word-break:break-word}

.biu-diag-log-list{display:flex;flex-direction:column;gap:6px}
.biu-diag-log-item{display:flex;flex-direction:column;gap:5px;padding:9px 11px;border-radius:9px;border:var(--biu-stroke-width) solid var(--biu-color-border);border-left:3px solid var(--biu-color-border-strong);background:var(--biu-color-surface,transparent);min-width:0}
.biu-diag-log-item.is-error{border-left-color:var(--biu-color-danger)}
.biu-diag-log-item.is-warn{border-left-color:var(--biu-color-warning)}
.biu-diag-log-item.is-info{border-left-color:var(--biu-color-emphasis)}
.biu-diag-log-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.biu-diag-log-msg{font-size:12px;line-height:1.45;color:var(--biu-color-text);word-break:break-word;white-space:pre-wrap}
.biu-diag-trace-link{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:6px;border:var(--biu-stroke-width) solid var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:10.5px;cursor:pointer;transition:background-color .12s ease}
.biu-diag-trace-link:hover{background:color-mix(in srgb,var(--biu-color-emphasis) 20%,transparent)}
.biu-diag-stack{margin:2px 0 0;padding:8px 10px;border-radius:7px;background:var(--biu-color-bg-subtle);border:var(--biu-stroke-width) solid var(--biu-color-border);font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px;line-height:1.45;color:var(--biu-color-text-muted);overflow-x:auto;white-space:pre-wrap;word-break:break-word;max-height:240px}
`

export function ensureDiagnosticsStyle(): void {
  ensureStyleTag(STYLE_ID, STYLE_CSS)
}
