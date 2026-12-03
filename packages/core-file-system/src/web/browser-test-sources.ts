import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const BROWSER_MODULE_FILES = [
  './browser.tsx',
  './use-browser-controller.ts',
  './browser-controller-helpers.ts',
  './browser-props-builders.ts',
  './browser-chrome-locks.ts',
  './use-browser-shell-chrome.ts',
  './use-browser-table-model.ts',
  './use-browser-detail-controller.ts',
  './use-browser-view-lifecycle.ts',
  './use-browser-table-bindings.ts',
  './use-browser-list-loader.ts',
  './use-browser-detail-loader.ts',
  './use-browser-mutations.ts',
  './use-browser-row-reorder.tsx',
  './use-browser-view-actions.ts',
  './browser-view-actions-ops.ts',
  './use-browser-view-crud.ts',
  './use-browser-table-nav.ts',
  './table-nav-clipboard.ts',
  './browser-record-stage.tsx',
  './browser-detail-stage.tsx',
  './browser-toolbar.tsx',
  './browser-toolbar-bulk.tsx',
  './browser-cell-renderer.tsx',
  './browser-row-controls.tsx',
  './browser-table-paint.tsx',
  './browser-overlays.tsx',
  './browser-header.tsx',
  './browser-dialogs.tsx',
  './browser-list-cache.ts',
] as const

let cachedSource: string | null = null

/** Reads the decomposed CollectionBrowser module suite for structural invariant tests. */
export function readBrowserModuleSource(): string {
  if (cachedSource === null) {
    cachedSource = BROWSER_MODULE_FILES.map((file) =>
      readFileSync(resolve(import.meta.dirname, file), 'utf8'),
    ).join('\n')
  }
  return cachedSource
}
