/**
 * Copy plain text to the clipboard with an automatic `document.execCommand('copy')`
 * fallback for non-secure HTTP LAN origins (e.g. `http://172.16.x.x:3141`) where
 * `navigator.clipboard` is undefined or rejected by the browser.
 */
function copyViaExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false
  const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const container = prevActive?.closest?.('[role="dialog"]') ?? document.body
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '0'
  area.style.left = '-9999px'
  area.style.opacity = '0'
  area.style.pointerEvents = 'none'
  container.appendChild(area)
  try {
    area.focus()
    area.select()
    area.setSelectionRange(0, text.length)
    return typeof document.execCommand === 'function' && document.execCommand('copy') === true
  } catch {
    return false
  } finally {
    area.remove()
    if (prevActive && prevActive.isConnected) {
      try {
        prevActive.focus({ preventScroll: true })
      } catch {
        /* ignore */
      }
    }
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      /* fall back to execCommand for HTTP LAN / unfocused contexts */
    }
  }
  return copyViaExecCommand(text)
}
