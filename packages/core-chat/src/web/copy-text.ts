import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { tChat } from './locales/index.ts'

export async function copyText(text: string) {
  const next = text.replace(/\u00a0/g, ' ').replace(/\s+$/g, '')
  if (!next) return false
  return copyTextToClipboard(next)
}

export function markCopyDone(button: HTMLButtonElement, restore: () => void) {
  button.classList.add('is-done')
  const copied = tChat('copy.copied')
  button.title = copied
  button.setAttribute('aria-label', copied)
  window.setTimeout(() => {
    button.classList.remove('is-done')
    const copyLabel = tChat('copy.copy')
    button.title = copyLabel
    button.setAttribute('aria-label', copyLabel)
    restore()
  }, 1400)
}
