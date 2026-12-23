import { createRoot } from 'react-dom/client'
import { installGlobalWorkspaceTransport, syncWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { ExportPrintView } from '@biu/web-app-shell/export-print'

export function isExportPrintHref(pathname = typeof window !== 'undefined' ? window.location.pathname : '/'): boolean {
  const clean = (pathname.split(/[?#]/)[0] || '/').replace(/\/+$/, '') || '/'
  return clean === '/export-print'
}

export function mountExportPrintApp(el: HTMLElement): void {
  installGlobalWorkspaceTransport()
  void syncWorkspaceEndpoint()
  createRoot(el).render(<ExportPrintView />)
}
