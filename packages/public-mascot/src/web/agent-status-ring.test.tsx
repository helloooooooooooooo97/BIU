/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import {
  AgentStatusRing,
  resolveMascotStatus,
  resolveStatusRingMetrics,
  type AgentActivityState,
} from './agent-status-ring.tsx'
import { GrokBotAvatar } from './grok-bot-avatar.tsx'
import type { GrokCharacterLike } from './grok-bot-types.ts'
import { SidebarMascot } from './sidebar-mascot.tsx'
import { StaticMascotMark } from './static-mascot-mark.tsx'

afterEach(() => {
  cleanup()
})

describe('resolveMascotStatus', () => {
  it('resolves legacy busy flag when status is omitted and prefers explicit status otherwise', () => {
    expect(resolveMascotStatus(undefined, undefined)).toBe('idle')
    expect(resolveMascotStatus(undefined, false)).toBe('idle')
    expect(resolveMascotStatus(undefined, true)).toBe('working')
    expect(resolveMascotStatus('idle', true)).toBe('idle')
    expect(resolveMascotStatus('working', false)).toBe('working')
    expect(resolveMascotStatus('waiting', false)).toBe('waiting')
    expect(resolveMascotStatus('review', true)).toBe('review')
    expect(resolveMascotStatus('error', false)).toBe('error')
  })
})

describe('AgentStatusRing', () => {
  it('renders null for idle state (zero DOM overhead)', () => {
    const avatarView = render(<AgentStatusRing status="idle" size={18} />)
    expect(avatarView.container.innerHTML).toBe('')

    const miniView = render(<AgentStatusRing status="idle" variant="mini" />)
    expect(miniView.container.innerHTML).toBe('')
  })

  it('renders working state with faint track and 220deg rounded orbital arc', () => {
    const { container } = render(<AgentStatusRing status="working" size={18} className="extra-ring" />)
    const ring = container.querySelector('.sidebar-mascot-status.agent-status-ring.is-working.extra-ring')
    expect(ring).not.toBeNull()
    expect(ring?.getAttribute('data-agent-status')).toBe('working')
    expect(ring?.getAttribute('aria-hidden')).toBe('true')

    const svg = ring?.querySelector('svg')
    expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24')

    const track = ring?.querySelector('.agent-status-ring-track')
    const arc = ring?.querySelector('.agent-status-ring-arc')
    expect(track?.getAttribute('r')).toBe('10.6')
    expect(track?.getAttribute('stroke-opacity')).toBe('0.18')
    expect(track?.getAttribute('stroke-width')).toBe('1.75')
    expect(track?.getAttribute('vector-effect')).toBeNull()
    expect(arc?.getAttribute('r')).toBe('10.6')
    expect(arc?.getAttribute('stroke-width')).toBe('1.85')
    expect(arc?.getAttribute('stroke-linecap')).toBe('round')
    expect(arc?.getAttribute('stroke-dasharray')).toBe('40.7 25.9')
    expect(arc?.getAttribute('vector-effect')).toBeNull()
  })

  it('renders waiting state with static dual symmetric dashed arcs and no ripple ring', () => {
    const { container } = render(<AgentStatusRing status="waiting" size={28} />)
    const ring = container.querySelector('.sidebar-mascot-status.agent-status-ring.is-waiting')
    expect(ring).not.toBeNull()
    expect(ring?.getAttribute('data-agent-status')).toBe('waiting')

    const arcs = ring?.querySelector('.agent-status-ring-arcs')
    const ripple = ring?.querySelector('.agent-status-ring-ripple')
    expect(arcs?.getAttribute('stroke-width')).toBe('1.9')
    expect(arcs?.getAttribute('stroke-linecap')).toBe('round')
    expect(arcs?.getAttribute('stroke-dasharray')).toBe('22.2 11.1')
    expect(arcs?.getAttribute('vector-effect')).toBeNull()
    expect(ripple).toBeNull()
  })

  it('renders review state with full 360deg sweep ring', () => {
    const { container } = render(<AgentStatusRing status="review" size={24} />)
    const ring = container.querySelector('.sidebar-mascot-status.agent-status-ring.is-review')
    expect(ring).not.toBeNull()
    expect(ring?.getAttribute('data-agent-status')).toBe('review')

    const sweep = ring?.querySelector('.agent-status-ring-sweep')
    expect(sweep?.getAttribute('r')).toBe('10.6')
    expect(sweep?.getAttribute('stroke-width')).toBe('1.8')
    expect(sweep?.getAttribute('stroke-dasharray')).toBe('66.6')
  })

  it('renders error state with crisp static full ring', () => {
    const { container } = render(<AgentStatusRing status="error" size={24} />)
    const ring = container.querySelector('.sidebar-mascot-status.agent-status-ring.is-error')
    expect(ring).not.toBeNull()
    expect(ring?.getAttribute('data-agent-status')).toBe('error')

    const solid = ring?.querySelector('.agent-status-ring-solid')
    expect(solid?.getAttribute('r')).toBe('10.6')
    expect(solid?.getAttribute('stroke-width')).toBe('1.85')
  })

  it('renders variant="mini" with default 12px sizing, custom size, and compact 2.2 stroke-width', () => {
    const states: Exclude<AgentActivityState, 'idle'>[] = ['working', 'waiting', 'review', 'error']
    for (const state of states) {
      cleanup()
      const { container } = render(<AgentStatusRing status={state} variant="mini" />)
      const ring = container.querySelector('.sidebar-mascot-status.agent-status-ring.is-mini') as HTMLElement | null
      expect(ring).not.toBeNull()
      expect(ring?.getAttribute('data-agent-status')).toBe(state)
      expect(ring?.getAttribute('data-ring-variant')).toBe('mini')
      expect(ring?.style.width).toBe('12px')
      expect(ring?.style.height).toBe('12px')

      const primaryCircle =
        ring?.querySelector('.agent-status-ring-arc') ??
        ring?.querySelector('.agent-status-ring-arcs') ??
        ring?.querySelector('.agent-status-ring-sweep') ??
        ring?.querySelector('.agent-status-ring-solid')
      expect(primaryCircle?.getAttribute('stroke-width')).toBe('2.2')
    }

    cleanup()
    const custom = render(<AgentStatusRing status="working" variant="mini" size={16} />)
    const ring = custom.container.querySelector('.agent-status-ring.is-mini') as HTMLElement | null
    expect(ring?.style.width).toBe('16px')
    expect(ring?.style.height).toBe('16px')
  })
})

describe('StaticMascotMark status ring integration', () => {
  const identity = { shape: 'blob' as const, color: 'cyan' as const, eye: 0 }

  it('supports backward-compatible busy prop and emits data-agent-status', () => {
    const { container, rerender } = render(<StaticMascotMark identity={identity} size={18} />)
    const root = () => container.querySelector('.sidebar-mascot')

    expect(root()?.getAttribute('data-agent-status')).toBe('idle')
    expect(root()?.getAttribute('data-busy')).toBeNull()
    expect(root()?.classList.contains('is-busy')).toBe(false)
    expect(root()?.querySelector('.sidebar-mascot-status')).toBeNull()

    rerender(<StaticMascotMark identity={identity} size={18} busy />)
    expect(root()?.getAttribute('data-agent-status')).toBe('working')
    expect(root()?.getAttribute('data-busy')).toBe('true')
    expect(root()?.classList.contains('is-busy')).toBe(true)
    const statusEl = root()?.querySelector('.sidebar-mascot-status')
    expect(statusEl?.classList.contains('agent-status-ring')).toBe(true)
    expect(statusEl?.classList.contains('is-working')).toBe(true)
    expect(statusEl?.getAttribute('data-agent-status')).toBe('working')
  })

  it('renders all 5 explicit status states without pulsing mascot body on non-working states', () => {
    const states: AgentActivityState[] = ['idle', 'working', 'waiting', 'review', 'error']
    for (const status of states) {
      cleanup()
      const { container } = render(<StaticMascotMark identity={identity} size={24} status={status} />)
      const root = container.querySelector('.sidebar-mascot')
      expect(root?.getAttribute('data-agent-status')).toBe(status)
      expect(root?.classList.contains('is-busy')).toBe(status === 'working')

      const ring = root?.querySelector('.sidebar-mascot-status.agent-status-ring')
      if (status === 'idle') {
        expect(ring).toBeNull()
      } else {
        expect(ring).not.toBeNull()
        expect(ring?.classList.contains(`is-${status}`)).toBe(true)
        expect(ring?.getAttribute('data-agent-status')).toBe(status)
      }
    }
  })
})

describe('SidebarMascot and GrokBotAvatar zero-RAF discipline', () => {
  it('mounts GrokBotAvatar only for working (or legacy busy), keeping waiting/review/error/idle on StaticMascotMark', () => {
    const identity = { shape: 'hex' as const, color: 'blue' as const, eye: 0 }

    for (const status of ['idle', 'waiting', 'review', 'error'] as const) {
      cleanup()
      const { container } = render(<SidebarMascot identity={identity} size={24} status={status} />)
      expect(container.querySelector('.session-mascot-mark')).not.toBeNull()
      expect(container.querySelector('.grok-bot-avatar')).toBeNull()
      expect(container.querySelector('.sidebar-mascot')?.getAttribute('data-agent-status')).toBe(status)
    }

    cleanup()
    const workingView = render(<SidebarMascot identity={identity} size={24} status="working" />)
    expect(workingView.container.querySelector('.grok-bot-avatar')).not.toBeNull()
    expect(workingView.container.querySelector('.sidebar-mascot')?.getAttribute('data-agent-status')).toBe('working')

    cleanup()
    const legacyBusyView = render(<SidebarMascot identity={identity} size={24} busy />)
    expect(legacyBusyView.container.querySelector('.grok-bot-avatar')).not.toBeNull()
    expect(legacyBusyView.container.querySelector('.sidebar-mascot')?.getAttribute('data-agent-status')).toBe('working')
  })

  it('keeps GrokBotAvatar paused for review/error/waiting/idle and unpaused only for working', async () => {
    const setPausedCalls: boolean[] = []
    const prevGeo = window.GROK_GEO
    const prevChar = window.GrokCharacter

    class FakeGrokCharacter implements GrokCharacterLike {
      paused = true
      last = 0
      _raf = 0
      _tick() {}
      setState() {}
      setMode() {}
      setShape() {}
      setColor() {}
      setPaused(v: boolean) {
        this.paused = v
        setPausedCalls.push(v)
      }
      destroy() {}
    }

    window.GROK_GEO = {} as typeof window.GROK_GEO
    window.GrokCharacter = FakeGrokCharacter as unknown as typeof window.GrokCharacter

    try {
      const view = render(<GrokBotAvatar shape="blob" color="cyan" size={30} status="review" />)
      await waitFor(() => {
        expect(setPausedCalls.length).toBeGreaterThan(0)
      })
      expect(setPausedCalls.at(-1)).toBe(true)
      expect(view.container.querySelector('.sidebar-mascot')?.getAttribute('data-agent-status')).toBe('review')
      expect(view.container.querySelector('.agent-status-ring.is-review')).not.toBeNull()

      view.rerender(<GrokBotAvatar shape="blob" color="cyan" size={30} status="error" />)
      await waitFor(() => {
        expect(view.container.querySelector('.agent-status-ring.is-error')).not.toBeNull()
      })
      expect(setPausedCalls.at(-1)).toBe(true)

      view.rerender(<GrokBotAvatar shape="blob" color="cyan" size={30} status="working" />)
      await waitFor(() => {
        expect(setPausedCalls.at(-1)).toBe(false)
      })
      expect(view.container.querySelector('.agent-status-ring.is-working')).not.toBeNull()

      view.rerender(<GrokBotAvatar shape="blob" color="cyan" size={30} status="idle" />)
      await waitFor(() => {
        expect(setPausedCalls.at(-1)).toBe(true)
      })
      expect(view.container.querySelector('.sidebar-mascot-status')).toBeNull()
    } finally {
      window.GROK_GEO = prevGeo
      window.GrokCharacter = prevChar
    }
  })
})

describe('agent-status-ring CSS safeguards', () => {
  it('defines reduced-motion and page-hidden pauses, GPU-promotes working ring, and uses smooth linear spin', () => {
    const ringCss = readFileSync(resolve(import.meta.dirname, './agent-status-ring.css'), 'utf8')
    expect(ringCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/)
    expect(ringCss).toContain('agent-status-ring-spin 1.15s linear infinite')
    expect(ringCss).not.toContain('steps(12, end)')
    expect(ringCss).toContain('animation-play-state: paused')
    expect(ringCss).toContain('will-change: transform')
    expect(ringCss).toContain('backface-visibility: hidden')
    expect(ringCss).toContain('translateZ(0) rotate(0deg)')
    expect(ringCss).toContain('translateZ(0) rotate(360deg)')
    expect(ringCss).toContain('contain: layout style')
    expect(ringCss).not.toContain('contain: strict')
    expect(ringCss).toContain('agent-status-ring-sweep 0.45s cubic-bezier(0.22, 1, 0.36, 1) forwards')
    expect(ringCss).not.toContain('agent-status-ring-breathe')
    expect(ringCss).not.toContain('agent-status-ring-ripple')

    const cornerCss = readFileSync(resolve(import.meta.dirname, './brand-corner.css'), 'utf8')
    expect(cornerCss).not.toContain('session-mascot-pulse')
    expect(cornerCss).not.toMatch(/\.session-mascot-mark\.is-busy/)
  })

  it('scales ring outset and stroke proportionally so large hero mascots never overlap the ring', () => {
    // Small sidebar sizes preserve the exact CSS default (inset: -3px, strokeScale: 1)
    expect(resolveStatusRingMetrics(16)).toEqual({ insetPx: 3, strokeScale: 1 })
    expect(resolveStatusRingMetrics(18)).toEqual({ insetPx: 3, strokeScale: 1 })
    expect(resolveStatusRingMetrics(16, true)).toEqual({ insetPx: 0, strokeScale: 1 })

    // Verify clear positive gap between mascot outer radius and ring inner stroke across all sizes
    const ringRatio = 10.6 / 12
    for (const size of [16, 20, 24, 32, 48, 56, 64, 78]) {
      const { insetPx, strokeScale } = resolveStatusRingMetrics(size)
      const mascotRadius = size / 2
      const ringCenterRadius = (mascotRadius + insetPx) * ringRatio
      const strokeHalf = (1.85 * strokeScale) / 2
      const ringInnerRadius = ringCenterRadius - strokeHalf
      expect(ringInnerRadius, `ring overlaps mascot at size=${size}px`).toBeGreaterThan(mascotRadius)
    }

    // 56px hero mascot + 11px ring outset fits cleanly in the 78px detail title slot
    const heroMetrics = resolveStatusRingMetrics(56)
    expect(heroMetrics.insetPx).toBe(11)
    expect(56 + heroMetrics.insetPx * 2).toBe(78)

    const smallView = render(<AgentStatusRing status="review" size={16} />)
    const smallRing = smallView.container.querySelector('.agent-status-ring') as HTMLElement
    expect(smallRing.getAttribute('data-ring-inset')).toBe('3')
    expect(smallRing.style.inset).toBe('')
    cleanup()

    const heroView = render(<AgentStatusRing status="review" size={56} />)
    const heroRing = heroView.container.querySelector('.agent-status-ring') as HTMLElement
    expect(heroRing.getAttribute('data-ring-inset')).toBe('11')
    expect(heroRing.style.top).toBe('-11px')
    expect(heroRing.style.right).toBe('-11px')
    const heroCircle = heroRing.querySelector('.agent-status-ring-sweep')
    expect(heroCircle?.getAttribute('stroke-width')).toBe('1.8')
    expect(heroCircle?.getAttribute('vector-effect')).toBeNull()

    // Detail hero CSS must not force mascot svg to 78px!important
    const fsdbCss = readFileSync(
      resolve(import.meta.dirname, '../../../core-file-system/src/web/fsdb.css'),
      'utf8',
    )
    expect(fsdbCss).not.toMatch(/\.fsdb-detail-title-icon\s+\.sidebar-mascot\s*>\s*svg\{[^}]*78px!important/)
    expect(fsdbCss).toMatch(/\.fsdb-detail-title-icon\s+\.sidebar-mascot\s*>\s*svg\{width:56px;height:56px\}/)
  })
})
