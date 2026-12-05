import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom'
import { OVERLAY_Z, overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'

type Open = {
  panel: HTMLElement
  onDoc: (event: Event) => void
  stopAutoUpdate: () => void
  rafId: number | null
  closed: boolean
}

let open: Open | null = null

export function closeMathPop() {
  if (!open) return
  open.closed = true
  if (open.rafId != null) cancelAnimationFrame(open.rafId)
  document.removeEventListener('pointerdown', open.onDoc, true)
  open.stopAutoUpdate()
  open.panel.remove()
  open = null
}

function mathVisual(anchor: Element) {
  return anchor.querySelector('.katex-display, .katex') ?? anchor
}

function viewportBoundary() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return undefined
  if (document.documentElement.clientHeight > 0 && document.documentElement.clientWidth > 0) return undefined
  return { x: 0, y: 0, width: window.innerWidth || 1280, height: window.innerHeight || 800 }
}

/** 点公式后在下方弹出 LaTeX 输入，不用浏览器 prompt。 */
export function openMathPop(args: { anchor: Element; latex: string; onCommit: (next: string) => void }) {
  closeMathPop()
  const panel = document.createElement('div')
  panel.className = 'page-math-pop'
  panel.dataset.testid = 'page-math-pop'
  const input = document.createElement('textarea')
  input.className = 'page-math-pop-input'
  input.value = args.latex
  input.rows = args.latex.includes('\n') || args.latex.length > 48 ? 3 : 1
  input.setAttribute('aria-label', 'LaTeX')
  input.spellcheck = false
  panel.appendChild(input)
  panel.style.zIndex = String(overlayZ(OVERLAY_Z.expandLift, args.anchor))
  ;(overlayPortalRoot(args.anchor) ?? document.body).appendChild(panel)

  const finish = (commit: boolean) => {
    const next = input.value
    closeMathPop()
    if (commit) args.onCommit(next)
  }
  input.addEventListener('keydown', (event) => {
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      finish(false)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      finish(true)
    }
  })
  const onDoc = (event: Event) => {
    const target = event.target
    if (target instanceof Node && panel.contains(target)) return
    finish(true)
  }

  const state: Open = {
    panel,
    onDoc,
    stopAutoUpdate: () => undefined,
    rafId: null,
    closed: false,
  }
  open = state

  const reference = mathVisual(args.anchor)
  const updatePosition = () => {
    if (state.closed) return
    if (!args.anchor.isConnected) {
      closeMathPop()
      return
    }
    const target = mathVisual(args.anchor)
    const rootBoundary = viewportBoundary()
    void computePosition(target, panel, {
      placement: 'bottom',
      strategy: 'fixed',
      middleware: [
        offset(6),
        flip({ padding: 8, ...(rootBoundary ? { rootBoundary } : {}) }),
        shift({ padding: 8, ...(rootBoundary ? { rootBoundary } : {}) }),
        size({
          padding: 8,
          ...(rootBoundary ? { rootBoundary } : {}),
          apply({ availableHeight, elements }) {
            elements.floating.style.maxHeight = `${Math.max(80, Math.round(availableHeight))}px`
          },
        }),
      ],
    }).then(({ x, y }) => {
      if (state.closed) return
      panel.style.left = `${Math.round(x)}px`
      panel.style.top = `${Math.round(y)}px`
    })
  }

  state.stopAutoUpdate = autoUpdate(reference, panel, updatePosition)
  state.rafId = requestAnimationFrame(() => {
    state.rafId = null
    if (!state.closed) document.addEventListener('pointerdown', onDoc, true)
  })
  input.focus()
  input.select()
}
