import type { Context } from 'cordis'
import type { DatabaseUi } from '@biu/type-file-system/ui'
import { mcpChrome } from './chrome.tsx'

export const name = 'core-mcp-ui'
export const inject = ['databaseUi']

export function apply(ctx: Context) {
  const ui = ctx.get('databaseUi') as DatabaseUi
  ctx.effect(() => ui.decorate('/mcp', mcpChrome).dispose)
}

if (typeof document !== 'undefined') {
  const id = 'biu-mcp-ui-style'
  const style = document.getElementById(id) ?? document.createElement('style')
  style.id = id
  style.textContent = `
.mcp-tools-panel{display:flex;flex-direction:column;gap:12px}
.mcp-tools{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.mcp-tool{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:12px 14px;border:var(--biu-stroke-width) solid var(--biu-color-border);border-radius:10px;background:color-mix(in srgb,var(--biu-color-bg-faint) 40%,transparent);transition:border-color 120ms ease,background-color 120ms ease}
.mcp-tool:hover{border-color:color-mix(in srgb,var(--biu-color-border-strong,var(--biu-color-border)) 80%,transparent);background:color-mix(in srgb,var(--biu-color-bg-faint) 65%,transparent)}
.mcp-tool.is-blocked{opacity:.72}
.mcp-tool-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.mcp-tool-head{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.mcp-tool-name{font-family:var(--font-mono);font-size:var(--biu-font-size-3);font-weight:var(--biu-font-weight-semibold);color:var(--biu-color-text);overflow-wrap:anywhere}
.mcp-tool-desc{font-size:var(--biu-font-size-2);line-height:1.5;color:var(--biu-color-text-muted)}
.mcp-tool-dot{flex:0 0 auto;width:8px;height:8px;border-radius:50%;background:var(--biu-color-ok)}
.mcp-tool-actions{flex:0 0 auto;display:flex;align-items:center;gap:6px;padding-top:1px}
.mcp-tool-toggle{border:var(--biu-stroke-width) solid var(--biu-color-border);background:transparent;color:var(--biu-color-text-muted);border-radius:999px;padding:4px 10px;font:inherit;font-size:12px;font-weight:var(--biu-font-weight-semibold);cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease}
.mcp-tool-toggle:hover{color:var(--biu-color-text);background:var(--biu-color-bg-hover)}
.mcp-tool-toggle.is-on{color:var(--biu-color-ok);border-color:color-mix(in srgb,var(--biu-color-ok) 40%,transparent);background:color-mix(in srgb,var(--biu-color-ok) 12%,transparent)}
.mcp-tool-toggle.is-deny.is-on{color:var(--biu-color-danger);border-color:color-mix(in srgb,var(--biu-color-danger) 40%,transparent);background:color-mix(in srgb,var(--biu-color-danger) 12%,transparent)}
.mcp-tools-empty{margin:0;padding:20px 14px;border:var(--biu-stroke-width) dashed var(--biu-color-border);border-radius:10px;font-size:var(--biu-font-size-3);color:var(--biu-color-text-subtle)}
`
  if (!document.getElementById(id)) document.head.appendChild(style)
}
