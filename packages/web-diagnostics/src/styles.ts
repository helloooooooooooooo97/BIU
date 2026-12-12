import { ensureStyleTag } from '@biu/biu-ui/style-tag'

const STYLE_ID = 'biu-settings-diagnostics-style'

const STYLE_CSS = `
.biu-diag-root{display:flex;flex-direction:column;gap:14px;color:var(--biu-color-text);font-size:12.5px;line-height:1.45;min-width:0;font-variant-numeric:tabular-nums}
.biu-diag-root.is-workbench{width:100%;height:100%;overflow:hidden;display:flex;flex-direction:column;gap:0;padding:0;background:var(--biu-color-bg);box-sizing:border-box;container-type:inline-size}

.biu-diag-ide-topbar{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:42px;padding:0 12px;flex:none;background:color-mix(in srgb,var(--biu-color-bg-subtle) 78%,var(--biu-color-bg));border-bottom:var(--biu-stroke-width) solid var(--biu-color-border-strong);box-sizing:border-box}
.biu-diag-ide-topbar-left{display:flex;align-items:stretch;gap:8px;min-width:0;flex:1;overflow-x:auto;scrollbar-width:none}
.biu-diag-ide-topbar-left::-webkit-scrollbar{display:none}
.biu-diag-ide-brand{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--biu-color-text-muted);white-space:nowrap;align-self:center}
.biu-diag-ide-tabs{display:inline-flex;align-items:stretch;gap:2px;min-height:41px}
.biu-diag-ide-tab{position:relative;display:inline-flex;align-items:center;gap:5px;padding:0 9px;border:0;background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:11.5px;font-weight:500;white-space:nowrap;cursor:pointer;transition:color .14s ease,background-color .14s ease}
.biu-diag-ide-tab:hover{color:var(--biu-color-text);background:color-mix(in srgb,var(--biu-color-bg-hover-weak) 82%,transparent)}
.biu-diag-ide-tab.is-active{color:var(--biu-color-emphasis);font-weight:600}
.biu-diag-ide-tab.is-active::after{content:'';position:absolute;left:6px;right:6px;bottom:0;height:2px;border-radius:2px 2px 0 0;background:var(--biu-color-emphasis)}
.biu-diag-ide-tab.is-active .biu-diag-tab-count{background:color-mix(in srgb,var(--biu-color-emphasis) 18%,transparent);color:var(--biu-color-emphasis)}

.biu-diag-ide-topbar-right{display:inline-flex;align-items:center;gap:5px;flex:none;padding:4px 0}
.biu-diag-ide-divider{width:1px;height:16px;background:var(--biu-color-border-strong);opacity:.7;margin:0 2px;flex:none}
.biu-diag-ide-topbar .biu-diag-health{align-self:center;flex:none;padding:2px 8px;font-size:11px}
.biu-diag-ide-topbar .biu-diag-seg{padding:1.5px;border-radius:7px}
.biu-diag-ide-topbar .biu-diag-seg-btn{padding:2px 6px;font-size:11px;border-radius:5px}
.biu-diag-ide-topbar .biu-diag-btn{padding:3px 8px;font-size:11px;border-radius:6px;height:25px;box-sizing:border-box}
.biu-diag-ide-topbar .biu-diag-btn.is-icon-only{padding:3px 6px}
@container (max-width:860px){
  .biu-diag-ide-topbar{flex-wrap:wrap;padding:4px 10px;gap:4px 8px}
  .biu-diag-ide-tabs{min-height:32px}
  .biu-diag-ide-topbar-right{flex-wrap:wrap}
}

.biu-diag-ide-body{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:14px 18px;display:flex;flex-direction:column;gap:12px;box-sizing:border-box}
.biu-diag-ide-body>*{flex-shrink:0}
.biu-diag-ide-body>.biu-diag-section{flex:1 0 auto}

.biu-diag-health-strip{display:flex;flex-direction:column;gap:6px;padding:6px 10px;border-radius:8px;font-size:11.5px;border:var(--biu-stroke-width) solid var(--biu-color-border)}
.biu-diag-health-strip.is-warn{background:color-mix(in srgb,var(--biu-color-warning) 10%,transparent);border-color:color-mix(in srgb,var(--biu-color-warning) 34%,transparent);color:var(--biu-color-text)}
.biu-diag-health-strip.is-danger{background:color-mix(in srgb,var(--biu-color-danger) 10%,transparent);border-color:color-mix(in srgb,var(--biu-color-danger) 36%,transparent);color:var(--biu-color-danger)}
.biu-diag-health-strip-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.biu-diag-health-strip-main{display:flex;align-items:center;gap:6px;min-width:0;flex:1;overflow:hidden}
.biu-diag-health-strip-title{display:inline-flex;align-items:center;gap:5px;font-weight:600;white-space:nowrap;flex:none}
.biu-diag-health-strip-preview{color:var(--biu-color-text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.biu-diag-health-strip.is-danger .biu-diag-health-strip-preview{color:color-mix(in srgb,var(--biu-color-danger) 85%,var(--biu-color-text))}
.biu-diag-health-strip-toggle{display:inline-flex;align-items:center;gap:3px;padding:1px 7px;border-radius:5px;border:var(--biu-stroke-width) solid color-mix(in srgb,currentColor 24%,var(--biu-color-border));background:color-mix(in srgb,var(--biu-color-bg) 68%,transparent);color:inherit;font:inherit;font-size:11px;font-weight:500;cursor:pointer;white-space:nowrap;flex:none;transition:background-color .12s ease}
.biu-diag-health-strip-toggle:hover{background:var(--biu-color-bg)}

.biu-diag-ide-statusbar{height:26px;min-height:26px;flex:none;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 12px;background:color-mix(in srgb,var(--biu-color-bg-subtle) 88%,var(--biu-color-bg));border-top:var(--biu-stroke-width) solid var(--biu-color-border-strong);font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px;color:var(--biu-color-text-muted);font-variant-numeric:tabular-nums;overflow-x:auto;scrollbar-width:none;white-space:nowrap;box-sizing:border-box}
.biu-diag-ide-statusbar::-webkit-scrollbar{display:none}
.biu-diag-statusbar-group{display:inline-flex;align-items:center;gap:8px;min-width:0}
.biu-diag-statusbar-item{display:inline-flex;align-items:center;gap:4px}
.biu-diag-statusbar-sep{width:1px;height:11px;background:var(--biu-color-border-strong);opacity:.65;flex:none}
.biu-diag-statusbar-key{color:var(--biu-color-text-subtle);font-family:var(--biu-font-sans,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif);font-size:10.5px}
.biu-diag-statusbar-val{color:var(--biu-color-text);font-weight:500}
.biu-diag-statusbar-val.is-ok{color:var(--biu-color-ok)}
.biu-diag-statusbar-val.is-warn{color:var(--biu-color-warning);font-weight:600}
.biu-diag-statusbar-val.is-danger{color:var(--biu-color-danger);font-weight:600}
.biu-diag-statusbar-updated{display:inline-flex;align-items:center;gap:4px;color:var(--biu-color-text-subtle);font-size:10.5px}
.biu-diag-statusbar-updated svg{width:11px;height:11px;flex:none}

.biu-diag-head{display:flex;flex-direction:column;gap:10px;padding-bottom:12px;border-bottom:var(--biu-stroke-width) solid var(--biu-color-border-strong)}
.biu-diag-head-top{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}
.biu-diag-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.biu-diag-health{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:600;border:var(--biu-stroke-width) solid transparent;letter-spacing:0.01em}
.biu-diag-health-dot{width:7px;height:7px;border-radius:999px;background:currentColor;flex:none}
.biu-diag-health.is-ok .biu-diag-health-dot,.biu-diag-health.is-pulsing .biu-diag-health-dot{animation:biu-diag-pulse 2.2s ease-in-out infinite}
@keyframes biu-diag-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.42;transform:scale(.85)}}
.biu-diag-health.is-ok{color:var(--biu-color-ok);background:color-mix(in srgb,var(--biu-color-ok) 13%,transparent);border-color:color-mix(in srgb,var(--biu-color-ok) 32%,transparent)}
.biu-diag-health.is-warn{color:var(--biu-color-warning);background:color-mix(in srgb,var(--biu-color-warning) 14%,transparent);border-color:color-mix(in srgb,var(--biu-color-warning) 36%,transparent)}
.biu-diag-health.is-danger{color:var(--biu-color-danger);background:color-mix(in srgb,var(--biu-color-danger) 14%,transparent);border-color:color-mix(in srgb,var(--biu-color-danger) 36%,transparent)}

.biu-diag-runtime-badges{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.biu-diag-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;color:var(--biu-color-text-muted);background:var(--biu-color-bg-subtle);border:var(--biu-stroke-width) solid var(--biu-color-border);font-variant-numeric:tabular-nums}
.biu-diag-pill-label{color:var(--biu-color-text-subtle)}
.biu-diag-pill-val{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);color:var(--biu-color-text);font-weight:500}

.biu-diag-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.biu-diag-controls{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.biu-diag-seg{display:inline-flex;align-items:center;padding:2px;border-radius:8px;background:var(--biu-color-bg-subtle);border:var(--biu-stroke-width) solid color-mix(in srgb,var(--biu-color-border) 82%,var(--biu-color-border-strong));gap:2px}
.biu-diag-seg-btn{padding:3px 8px;border-radius:6px;border:0;background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:11.5px;cursor:pointer;font-variant-numeric:tabular-nums;transition:background-color .12s ease,color .12s ease}
.biu-diag-seg-btn:hover{color:var(--biu-color-text)}
.biu-diag-seg-btn.is-active{background:var(--biu-color-bg);color:var(--biu-color-text);font-weight:600;box-shadow:var(--biu-shadow-sm)}
.biu-diag-select-label{font-size:11.5px;color:var(--biu-color-text-subtle);margin-right:2px}

.biu-diag-btn{display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:7px;border:var(--biu-stroke-width) solid color-mix(in srgb,var(--biu-color-border) 82%,var(--biu-color-border-strong));background:var(--biu-color-surface,transparent);color:var(--biu-color-text);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,border-color .12s ease,color .12s ease}
.biu-diag-btn:hover:not(:disabled){background:var(--biu-color-bg-hover)}
.biu-diag-btn.is-primary{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted);color:var(--biu-color-emphasis);font-weight:600}
.biu-diag-btn.is-primary:hover:not(:disabled){background:color-mix(in srgb,var(--biu-color-emphasis) 18%,transparent)}
.biu-diag-btn.is-danger{border-color:color-mix(in srgb,var(--biu-color-danger) 42%,transparent);color:var(--biu-color-danger)}
.biu-diag-btn.is-danger:hover:not(:disabled){background:color-mix(in srgb,var(--biu-color-danger) 10%,transparent)}
.biu-diag-btn:disabled{opacity:.48;cursor:not-allowed}
.biu-diag-btn svg{width:13px;height:13px;flex:none}
.biu-diag-spin{animation:biu-diag-rotate 1s linear infinite}
@keyframes biu-diag-rotate{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}

.biu-diag-btn:focus-visible,.biu-diag-seg-btn:focus-visible,.biu-diag-tab:focus-visible,.biu-diag-ide-tab:focus-visible,.biu-diag-copy-btn:focus-visible,.biu-diag-trace-head:focus-visible,.biu-diag-e2e-item:focus-visible,.biu-diag-gantt-row:focus-visible,.biu-diag-chevron-btn:focus-visible,.biu-diag-trace-link:focus-visible,.biu-diag-health-strip-toggle:focus-visible,.biu-diag-th-btn:focus-visible{outline:2px solid var(--biu-color-emphasis-border);outline-offset:1px}
.biu-diag-input:focus-visible,.biu-diag-select:focus-visible{outline:2px solid var(--biu-color-emphasis-border);outline-offset:0;border-color:var(--biu-color-emphasis-border)}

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
.biu-diag-section-title{margin:0;font-size:13px;font-weight:600;letter-spacing:-0.01em;color:var(--biu-color-text)}
.biu-diag-muted{color:var(--biu-color-text-subtle);font-size:11.5px}

.biu-diag-grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:10px}
.biu-diag-grid-4{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px}
.biu-diag-grid-5{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:8px}
.biu-diag-grid-3{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px}

.biu-diag-card{display:flex;flex-direction:column;gap:8px;padding:11px 12px;border-radius:10px;border:var(--biu-stroke-width) solid color-mix(in srgb,var(--biu-color-border) 84%,var(--biu-color-border-strong));background:var(--biu-color-bg-subtle);min-width:0}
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

.biu-diag-table-wrap{width:100%;overflow-x:auto;border-radius:10px;border:var(--biu-stroke-width) solid color-mix(in srgb,var(--biu-color-border) 84%,var(--biu-color-border-strong));background:var(--biu-color-surface,transparent)}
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
.biu-diag-copy-btn{display:inline-flex;align-items:center;gap:3px;padding:2px 6px;border-radius:5px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg);color:var(--biu-color-text-muted);font:inherit;font-size:10.5px;cursor:pointer;flex:none;transition:background-color .12s ease,color .12s ease}
.biu-diag-copy-btn:hover{background:var(--biu-color-bg-hover);color:var(--biu-color-text)}
.biu-diag-copy-btn.is-copied{border-color:color-mix(in srgb,var(--biu-color-ok) 45%,transparent);color:var(--biu-color-ok)}

.biu-diag-tag{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:999px;font-size:10.5px;font-weight:600;border:var(--biu-stroke-width) solid var(--biu-color-border);color:var(--biu-color-text-muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.biu-diag-tag.is-ok{color:var(--biu-color-ok);border-color:color-mix(in srgb,var(--biu-color-ok) 35%,transparent);background:color-mix(in srgb,var(--biu-color-ok) 10%,transparent)}
.biu-diag-tag.is-warn{color:var(--biu-color-warning);border-color:color-mix(in srgb,var(--biu-color-warning) 35%,transparent);background:color-mix(in srgb,var(--biu-color-warning) 10%,transparent)}
.biu-diag-tag.is-danger{color:var(--biu-color-danger);border-color:color-mix(in srgb,var(--biu-color-danger) 35%,transparent);background:color-mix(in srgb,var(--biu-color-danger) 10%,transparent)}
.biu-diag-tag.is-accent{color:var(--biu-color-emphasis);border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted)}

.biu-diag-input{padding:5px 9px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-input,var(--biu-color-bg));color:var(--biu-color-text);font:inherit;font-size:12px;outline:none;min-width:180px;transition:border-color .12s ease}
.biu-diag-input:focus{border-color:var(--biu-color-emphasis-border)}

.biu-diag-trace-list{display:flex;flex-direction:column;gap:8px}
.biu-diag-trace-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:var(--biu-stroke-width) solid color-mix(in srgb,var(--biu-color-border) 84%,var(--biu-color-border-strong));background:var(--biu-color-surface,transparent)}
.biu-diag-trace-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;cursor:pointer;background:transparent;border:0;padding:0;width:100%;text-align:left;color:inherit;font:inherit;border-radius:6px}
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

.biu-diag-e2e-split{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;align-items:start;min-width:0}
@media (min-width:920px){.biu-diag-e2e-split{grid-template-columns:minmax(270px,340px) minmax(0,1fr)}}
@container (min-width:740px){.biu-diag-e2e-split{grid-template-columns:minmax(260px,330px) minmax(0,1fr)}}
@container (max-width:739px){.biu-diag-e2e-split{grid-template-columns:minmax(0,1fr)}}

.biu-diag-e2e-pane{display:flex;flex-direction:column;gap:8px;min-width:0;border-radius:10px;border:var(--biu-stroke-width) solid color-mix(in srgb,var(--biu-color-border) 84%,var(--biu-color-border-strong));background:var(--biu-color-surface,transparent);padding:10px}
.biu-diag-e2e-list{display:flex;flex-direction:column;gap:6px;max-height:680px;overflow-y:auto;padding-right:2px}
.biu-diag-e2e-group-label{font-size:11px;font-weight:600;color:var(--biu-color-text-subtle);padding:4px 2px 2px;display:flex;align-items:center;justify-content:space-between;gap:6px}
.biu-diag-e2e-item{display:flex;flex-direction:column;gap:5px;padding:8px 10px;border-radius:8px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-subtle);text-align:left;cursor:pointer;color:inherit;font:inherit;width:100%;transition:border-color .12s ease,background-color .12s ease}
.biu-diag-e2e-item:hover{background:var(--biu-color-bg-hover-weak)}
.biu-diag-e2e-item.is-selected{border-color:var(--biu-color-emphasis-border);background:var(--biu-color-emphasis-muted)}
.biu-diag-e2e-item.is-error{border-left:3px solid var(--biu-color-danger)}
.biu-diag-e2e-item-top{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.biu-diag-e2e-route-name{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11.5px;font-weight:600;color:var(--biu-color-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.biu-diag-e2e-item-meta{display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:10.5px;color:var(--biu-color-text-subtle);font-variant-numeric:tabular-nums}

.biu-diag-select{padding:5px 8px;border-radius:7px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg-input,var(--biu-color-bg));color:var(--biu-color-text);font:inherit;font-size:11.5px;outline:none;max-width:220px;transition:border-color .12s ease}
.biu-diag-select:focus{border-color:var(--biu-color-emphasis-border)}

.biu-diag-gantt{display:flex;flex-direction:column;gap:8px;min-width:0}
.biu-diag-gantt-ruler{display:grid;grid-template-columns:minmax(150px,220px) minmax(0,1fr);gap:8px;align-items:center;padding:4px 8px;border-radius:7px;background:var(--biu-color-bg-subtle);border:var(--biu-stroke-width) solid var(--biu-color-border);font-size:10.5px;color:var(--biu-color-text-subtle);font-variant-numeric:tabular-nums}
.biu-diag-gantt-ticks{position:relative;display:flex;align-items:center;justify-content:space-between;width:100%}
.biu-diag-gantt-layer{display:flex;flex-direction:column;gap:4px}
.biu-diag-gantt-layer-title{font-size:10.5px;font-weight:600;letter-spacing:.02em;text-transform:uppercase;color:var(--biu-color-text-subtle);padding:2px 4px 0}
.biu-diag-gantt-row{display:grid;grid-template-columns:minmax(150px,220px) minmax(0,1fr);gap:8px;align-items:center;padding:5px 8px;border-radius:7px;border:var(--biu-stroke-width) solid transparent;cursor:pointer;transition:background-color .1s ease,border-color .1s ease;min-width:0}
.biu-diag-gantt-row:hover{background:var(--biu-color-bg-hover-weak)}
.biu-diag-gantt-row.is-selected{background:var(--biu-color-emphasis-muted);border-color:var(--biu-color-emphasis-border)}
.biu-diag-gantt-row.is-span{padding-top:3px;padding-bottom:3px}
.biu-diag-gantt-label{display:flex;align-items:center;gap:5px;min-width:0;overflow:hidden}
.biu-diag-gantt-label.is-nested{padding-left:16px}
.biu-diag-gantt-name{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px;color:var(--biu-color-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.biu-diag-gantt-track{position:relative;height:18px;border-radius:5px;background:
  linear-gradient(to right,transparent 24.8%,var(--biu-color-border) 25%,transparent 25.2%,transparent 49.8%,var(--biu-color-border) 50%,transparent 50.2%,transparent 74.8%,var(--biu-color-border) 75%,transparent 75.2%),
  var(--biu-color-bg-subtle);overflow:hidden}
.biu-diag-gantt-row.is-span .biu-diag-gantt-track{height:14px}
.biu-diag-gantt-bar{position:absolute;top:2px;bottom:2px;border-radius:4px;min-width:4px;display:flex;align-items:center;padding:0 5px;box-sizing:border-box;font-size:10px;font-weight:600;color:#fff;white-space:nowrap;overflow:hidden;font-variant-numeric:tabular-nums}
.biu-diag-gantt-bar.is-route{background:var(--biu-color-emphasis)}
.biu-diag-gantt-bar.is-fetch{background:var(--biu-color-ink-blue,var(--biu-color-emphasis))}
.biu-diag-gantt-bar.is-agent{background:var(--biu-color-ink-purple,#8b5cf6)}
.biu-diag-gantt-bar.is-error{background:var(--biu-color-danger)!important}
.biu-diag-gantt-bar.is-kind-auth,.biu-diag-swatch.is-kind-auth{background:var(--biu-color-ink-purple,#8b5cf6)}
.biu-diag-gantt-bar.is-kind-sql,.biu-diag-swatch.is-kind-sql{background:var(--biu-color-warning,#d97706)}
.biu-diag-gantt-bar.is-kind-outbound,.biu-diag-swatch.is-kind-outbound{background:var(--biu-color-emphasis,#2563eb)}
.biu-diag-gantt-bar.is-kind-llm,.biu-diag-swatch.is-kind-llm{background:#ec4899}
.biu-diag-gantt-bar.is-kind-mcp,.biu-diag-swatch.is-kind-mcp{background:#14b8a6}
.biu-diag-gantt-bar.is-kind-subprocess,.biu-diag-swatch.is-kind-subprocess{background:#f97316}
.biu-diag-gantt-bar.is-kind-compress,.biu-diag-swatch.is-kind-compress{background:var(--biu-color-ink-blue,#0ea5e9)}
.biu-diag-gantt-bar.is-kind-ws,.biu-diag-swatch.is-kind-ws{background:var(--biu-color-ok,#16a34a)}
.biu-diag-gantt-bar.is-kind-storage,.biu-diag-swatch.is-kind-storage{background:#a855f7}
.biu-diag-gantt-bar.is-kind-handler,.biu-diag-swatch.is-kind-handler{background:var(--biu-color-ink-gray,#64748b)}
.biu-diag-gantt-dur{position:absolute;right:6px;top:50%;transform:translateY(-50%);font-size:10px;font-weight:600;color:var(--biu-color-text-muted);font-variant-numeric:tabular-nums;pointer-events:none;background:color-mix(in srgb,var(--biu-color-bg) 82%,transparent);padding:0 4px;border-radius:3px}
.biu-diag-chevron-btn{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--biu-color-text-muted);cursor:pointer;flex:none}
.biu-diag-chevron-btn:hover{background:var(--biu-color-bg-hover);color:var(--biu-color-text)}

.biu-diag-inspector{display:flex;flex-direction:column;gap:8px;padding:11px 12px;border-radius:9px;border:var(--biu-stroke-width) solid var(--biu-color-border-strong);background:var(--biu-color-bg-subtle);min-width:0}
.biu-diag-inspector-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:6px 12px}
`

export function ensureDiagnosticsStyle(): void {
  ensureStyleTag(STYLE_ID, STYLE_CSS)
}
