import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { ensureLocaleLoaded, getLocale } from '@biu/public-i18n'
import { RenderBoundary } from '@biu/biu-ui/render-boundary'
import { CordisProvider } from '@biu/web-slots'
import { parseSharePath } from '@biu/core-file-system/share-snapshot'
import { ShareRoot } from '@biu/core-file-system/share-page'
import { applyStoredTheme } from '@biu/web-app-shell/theme'
import { applyPagePrefs } from '@biu/core-file-system/page-width'
import { bootShareRuntime, loadSharePagePlugins } from './share-plugins.ts'
import { shareChromeFor } from './share-chrome.ts'

export function isShareHref(pathname = window.location.pathname) {
  return Boolean(parseSharePath(pathname))
}

/** LAN share route. Boot blockEditor so page blocks can register. */
export function mountShareApp(el: HTMLElement) {
  const locale = getLocale()
  document.documentElement.lang = locale
  void ensureLocaleLoaded(locale)
  document.documentElement.classList.add('share')
  applyStoredTheme()
  applyPagePrefs()
  const shareCtx = bootShareRuntime()
  createRoot(el).render(
    <CordisProvider ctx={shareCtx}>
      <BrowserRouter>
        <RenderBoundary label="share-root">
          <ShareRoot chromeFor={shareChromeFor} loadPlugins={loadSharePagePlugins} />
        </RenderBoundary>
      </BrowserRouter>
    </CordisProvider>,
  )
}
